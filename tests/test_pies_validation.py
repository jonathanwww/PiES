"""Shared acceptance and defaults across the headless, worker and project APIs."""

from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from pies_core import Engine
from pies_core.project import validate_manifest
from pies_core.server import validate_request
from pies_core.solving import validate_settings
from pies_core.validation import DEFAULT_SOLVER_SETTINGS


ROOT = Path(__file__).resolve().parents[1]


def document(**changes):
    return {"uri": "file:///contract.pies", "version": 1, "text": "x=2", **changes}


def manifest(documents=None, **changes):
    return {"schemaVersion": 2, "projectId": "contract", "documents": documents or [], "results": [], **changes}


class BoundaryValidationTests(unittest.TestCase):
    def setUp(self):
        self.engine = Engine(project_id="contract")
        self.addCleanup(self.engine.close)
        self.session = SimpleNamespace(project_id="contract", busy=False)

    def boundaries(self):
        return {
            "engine": self.engine.analyze,
            "worker": lambda doc: validate_request({"method": "analyze", "params": doc}, self.session),
            "archive": lambda doc: validate_manifest(manifest([doc])),
        }

    def test_document_shape_and_metadata_rejection_agree(self):
        cases = [
            document(text=None), document(uri=""), document(uri=1),
            document(version=True), document(version=-1), document(version=1.5),
            document(version=None), document(syntax="unknown"), document(syntax=None),
        ]
        for kind in ("variables", "parameters", "functions"):
            for metadata in (None, [], {"x": []}, {"": {}}, {1: {}}, {"x": {"unit": None}}, {"x": {"unit": 1}}):
                cases.append(document(**{kind: metadata}))
            for key in ("initial", "lower", "upper"):
                for value in (True, False, "2", float("nan"), float("inf"), -float("inf"), 10 ** 400):
                    cases.append(document(**{kind: {"x": {key: value}}}))
        for case in cases:
            for boundary, accept in self.boundaries().items():
                with self.subTest(boundary=boundary, document=case), self.assertRaises(ValueError):
                    accept(deepcopy(case))

    def test_valid_metadata_and_semantic_bounds_are_accepted_by_all_boundaries(self):
        cases = [
            document(),
            document(variables={"x": {"initial": 2, "lower": None, "upper": None, "unit": ""}}),
            document(variables={"x": {"initial": 2.5, "lower": 0, "upper": 10}}),
            document(parameters={"p": {"unit": "m"}}, functions={"f": {"unit": "m"}}),
            document(variables={"x": {"initial": None}}),
            document(variables={"x": {"initial": 2, "lower": 3, "upper": 1}}),
        ]
        for index, case in enumerate(cases):
            case["uri"] = f"file:///accepted-{index}.pies"
            for boundary, accept in self.boundaries().items():
                with self.subTest(boundary=boundary, document=case):
                    accept(deepcopy(case))
        analysis = self.engine.analyze(cases[-1])
        self.assertTrue(any(item["code"] == "variable-bounds" for item in analysis["diagnostics"]))

    def test_shorthand_is_an_explicit_boundary_choice(self):
        analysis = self.engine.analyze("x=2")
        self.assertEqual((analysis["uri"], analysis["version"]), ("untitled:pies", 0))
        self.assertEqual(self.engine.analyze({"text": "x=2"})["uri"], "untitled:pies")
        with self.assertRaises(ValueError):
            validate_request({"method": "analyze", "params": {"text": "x=2"}}, self.session)
        with self.assertRaises(ValueError):
            validate_manifest(manifest([{"text": "x=2"}]))
        loaded = validate_manifest(manifest([{"text": "x=2", "uri": "file:///archive.pies"}]))
        self.assertEqual(loaded["documents"][0]["version"], 0)
        self.assertEqual(loaded["documents"][0]["syntax"], "pies")
        with self.assertRaises(ValueError):
            validate_request({"method": "analyze", "params": {"text": "x=2", "uri": "file:///worker.pies"}}, self.session)

    def test_script_and_preview_documents_use_the_same_metadata_rules(self):
        bad = document(variables={"x": {"initial": True}})
        for operation in (
            lambda: self.engine.run_script("print('never runs')", document=bad),
            lambda: self.engine.preview_sweep(bad),
            lambda: validate_request({"method": "runScript", "params": {"code": "pass", "document": bad}}, self.session),
            lambda: validate_request({"method": "previewSweep", "params": bad}, self.session),
        ):
            with self.assertRaises(ValueError):
                operation()

    def test_solver_settings_defaults_and_overrides_agree(self):
        canonical = {"method": "least_squares", "tolerance": 1e-8, "maxIterations": 200, "blockSolving": False}
        self.assertEqual(dict(DEFAULT_SOLVER_SETTINGS), canonical)
        for supplied in ({}, {"maxIterations": 1000}, {"method": "newton", "tolerance": 1e-14, "maxIterations": 100000, "blockSolving": True}):
            expected = {**canonical, **supplied}
            with self.subTest(settings=supplied):
                with patch.object(self.engine._runtime, "solve", return_value={"success": True}) as solve:
                    self.engine.solve(document(), **supplied)
                received = solve.call_args.args[0]
                self.assertEqual({key: received[key] for key in canonical}, expected)
                _, request = validate_request({"method": "solve", "params": document(**supplied)}, self.session)
                self.assertEqual({key: request[key] for key in canonical}, expected)
                self.assertEqual(validate_manifest(manifest(solverSettings=supplied))["solverSettings"], expected)
                self.assertEqual(validate_settings(supplied), tuple(expected.values()))
        self.assertEqual(validate_manifest(manifest())["solverSettings"], canonical)

    def test_invalid_settings_fail_before_engine_creates_a_result(self):
        cases = [
            {"method": "unknown"}, {"tolerance": True}, {"tolerance": float("nan")},
            {"tolerance": float("inf")}, {"tolerance": 1e-15}, {"tolerance": 2},
            {"maxIterations": True}, {"maxIterations": 2.5}, {"maxIterations": 0},
            {"maxIterations": 100001}, {"blockSolving": "true"}, {"blockSolving": None},
        ]
        for settings in cases:
            operations = {
                "engine": lambda: self.engine.solve(document(), **settings),
                "worker": lambda: validate_request({"method": "solve", "params": document(**settings)}, self.session),
                "archive": lambda: validate_manifest(manifest(solverSettings=settings)),
                "solver": lambda: validate_settings(settings),
            }
            for boundary, operation in operations.items():
                with self.subTest(boundary=boundary, settings=settings), self.assertRaises(ValueError):
                    operation()
        self.assertEqual(self.engine.list_results(), [])
        self.assertTrue(self.engine.solve("x=2")["success"])

    def test_solve_envelope_validation_agrees_before_execution(self):
        for extra in ({"jobId": ""}, {"jobId": 1}, {"configuration": True}, {"configuration": -1}):
            with self.subTest(extra=extra):
                with self.assertRaises(ValueError):
                    self.engine.solve(document(**extra))
                with self.assertRaises(ValueError):
                    validate_request({"method": "solve", "params": document(**extra)}, self.session)
        self.assertEqual(self.engine.list_results(), [])

    def test_worker_modes_apply_the_contract_on_the_wire(self):
        requests = [
            {"id": 1, "method": "analyze", "params": document(variables={"x": {"initial": True}})},
            {"id": 2, "method": "analyze", "params": document(parameters={"p": {"unit": 1}})},
            {"id": 3, "method": "analyze", "params": document()},
        ]
        with tempfile.TemporaryDirectory() as folder:
            for mode in ("analysis", "execution"):
                with self.subTest(mode=mode):
                    completed = subprocess.run(
                        [sys.executable, "-m", "pies_core.server"],
                        input="".join(json.dumps(request) + "\n" for request in requests),
                        text=True, capture_output=True, timeout=15, cwd=ROOT,
                        env={**os.environ, "PIES_WORKER_MODE": mode, "PIES_PROJECT_ID": "contract", "PIES_RESULT_STORE": str(Path(folder) / f"{mode}.sqlite")},
                    )
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    replies = {reply["id"]: reply for reply in map(json.loads, completed.stdout.splitlines())}
                    self.assertIn("error", replies[1])
                    self.assertIn("error", replies[2])
                    self.assertEqual(replies[3]["result"]["variables"][0]["name"], "x")


if __name__ == "__main__":
    unittest.main()
