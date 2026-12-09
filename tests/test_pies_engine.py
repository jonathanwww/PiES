"""Public engine contract, compatibility policy and block execution regressions."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

import numpy as np

from pies_core import Engine
from pies_core.analysis import Analyzer
from pies_core.solving import dependency_blocks, validate_settings
from pies_core.storage import ResultStore


class EngineTests(unittest.TestCase):
    def setUp(self):
        self.engine = Engine()
        self.addCleanup(self.engine.close)

    def test_fixed_data_and_explicit_sweeps(self):
        for data in ("(1, 2)", "np.array([1, 2])", "np.array([[1,2],[3,4]])"):
            result = self.engine.solve(f"p := {data}\nx = np.sum(p)")
            self.assertTrue(result["success"], result)
            self.assertEqual(result["rowCount"], 1)
            self.assertEqual(result["columns"], ["x"])
            self.assertAlmostEqual(result["rows"][0]["x"], 10 if "[[" in data else 3)
        result = self.engine.solve("p := list(np.array([1, 2]))\nx = p")
        self.assertEqual(result["rowCount"], 2)
        self.assertEqual([round(row["x"]) for row in result["rows"]], [1, 2])

    def test_namespace_collision_uses_legacy_precedence(self):
        self.engine.update_namespace("a = 10")
        document = "a := 2\nb := a + 1\nx = b"
        analysis = self.engine.analyze(document)
        self.assertTrue(any(item["code"] == "namespace-shadow" for item in analysis["diagnostics"]))
        result = self.engine.solve(document)
        self.assertTrue(result["success"], result)
        self.assertAlmostEqual(result["rows"][0]["x"], 11)

    def test_script_bindings_are_temporary_and_exports_explicit(self):
        script = self.engine.run_script("temporary = 13\nEqSys.namespace['persistent'] = 17", document="x = 1")
        self.assertNotIn("error", script)
        script = self.engine.run_script("print('temporary' in globals())\nprint(persistent)")
        self.assertEqual(script["output"], "False\n17\n")
        analysis = self.engine.analyze("temporary = persistent")
        self.assertEqual([value["name"] for value in analysis["variables"]], ["temporary"])

    def test_block_order_coupled_component_and_progress(self):
        events = []
        text = "z = x + y\nx + y = a\nx - y = 2\na = 8"
        result = self.engine.solve({"text": text, "uri": "file:///blocks.pies", "version": 4, "jobId": "job-test"}, blockSolving=True, on_event=events.append)
        self.assertTrue(result["success"], result)
        self.assertEqual([len(block["variables"]) for block in result["blocks"]], [1, 2, 1])
        self.assertAlmostEqual(result["rows"][0]["z"], 8)
        self.assertTrue(all(block["status"] == "solved" for block in result["blocks"]))
        self.assertEqual([event["block"] for event in events if event["kind"] == "progress" and event["phase"] == "solving"], [1, 2, 3])
        self.assertTrue(all(event["jobId"] == "job-test" and event["version"] == 4 for event in events))
        self.assertEqual(len([event for event in events if event["kind"] == "row"]), 1)

    def test_block_sweeps_and_newton(self):
        result = self.engine.solve("a := [2, 4]\nx = a\ny = x + 3", blockSolving=True, method="newton")
        self.assertTrue(result["success"], result)
        self.assertEqual([round(row["y"]) for row in result["rows"]], [5, 7])

    def test_failed_block_preserves_context(self):
        result = self.engine.solve("x**2 = -1\ny = x + 1", blockSolving=True)
        self.assertFalse(result["success"])
        self.assertEqual(result["failedBlock"], "block-1")
        self.assertEqual([block["status"] for block in result["blocks"]], ["failed", "blocked"])

    def test_equation_execution_failure_reports_failed_block(self):
        result = self.engine.solve("x = math.sqrt(-1)\ny = x + 1", blockSolving=True)
        self.assertFalse(result["success"])
        self.assertEqual(result["failedBlock"], "block-1")
        self.assertEqual([block["status"] for block in result["blocks"]], ["failed", "blocked"])
        self.assertIn("Line 1", result["message"])

    def test_non_finite_residuals_cannot_satisfy_equations_or_constraints(self):
        for operator in ("=", "<=", ">="):
            for expression in ("np.sqrt(-1)", "np.inf", "-np.inf"):
                with self.subTest(operator=operator, expression=expression):
                    with np.errstate(invalid="ignore"):
                        result = self.engine.solve(f"{expression} {operator} x")
                    self.assertFalse(result["success"])
                    self.assertIn("Line 1: Non-finite residual.", result["message"])
                    self.assertEqual(result["rowCount"], 0)

    def test_equations_and_constraints_still_require_real_scalars(self):
        for operator in ("=", "<=", ">="):
            for expression in ("np.array([1, 2])", "1j"):
                with self.subTest(operator=operator, expression=expression):
                    result = self.engine.solve(f"{expression} {operator} x")
                    self.assertFalse(result["success"])
                    self.assertIn("Line 1: Each equation must evaluate to a real scalar.", result["message"])
                    self.assertEqual(result["rowCount"], 0)

    def test_block_fallback_is_explicit(self):
        for text in ("x = 1\nx = 2", "x >= 2\nx <= 3"):
            result = self.engine.solve(text, blockSolving=True)
            self.assertFalse(result["blockSolving"])
            self.assertIn("whole system", result["blockFallback"])
            self.assertIn(result["blockFallback"], result["message"])

    def test_newton_accepts_convergence_on_last_allowed_step(self):
        for block_solving in (False, True):
            with self.subTest(block_solving=block_solving):
                result = self.engine.solve("x = 2\ny = x + 1", method="newton", maxIterations=1, blockSolving=block_solving)
                self.assertTrue(result["success"], result)
                self.assertLessEqual(result["residualNorm"], 1e-8)
                self.assertAlmostEqual(result["rows"][0]["y"], 3)
        limited = self.engine.solve("x**2 = 4", method="newton", maxIterations=1)
        self.assertFalse(limited["success"])
        self.assertIn("iteration limit", limited["message"])

    def test_supplied_result_store_sets_default_engine_project(self):
        store = ResultStore(project_id="stored-project")
        self.addCleanup(store.close)
        with Engine(result_store=store) as engine:
            result = engine.solve({"text": "x = 2", "projectId": "stored-project"})
            self.assertTrue(result["success"], result)
            self.assertEqual(result["projectId"], "stored-project")
            self.assertEqual(engine.list_results()[0]["projectId"], "stored-project")
        self.assertEqual(len(store.list()), 1, "Closing the engine must not close an externally owned store")
        with Engine(result_store=store, project_id="stored-project") as engine:
            self.assertEqual(len(engine.list_results()), 1)
        with self.assertRaisesRegex(ValueError, "must match"):
            Engine(result_store=store, project_id="different-project")
        self.assertEqual(store.project_id, "stored-project")
        self.assertEqual(len(store.list()), 1, "Rejected construction must not change the store or its history")

    def test_default_is_whole_system(self):
        result = self.engine.solve("x = 1\ny = x + 1")
        self.assertTrue(result["success"])
        self.assertFalse(result["blockSolving"])
        self.assertEqual(result["blocks"], [])

    def test_snapshots_are_copies(self):
        document = {"uri": "file:///immutable.pies", "version": 1, "text": "x = 1"}
        analysis = self.engine.analyze(document)
        analysis["variables"][0]["initial"] = 987
        self.assertEqual(self.engine.analyze(document)["variables"][0]["initial"], 1)

    def test_live_rows_remain_in_dataset_with_bounded_reply(self):
        events = []
        result = self.engine.solve("a := list(range(125))\nx = a", on_event=events.append)
        self.assertTrue(result["success"], result)
        self.assertEqual(result["rowCount"], 125)
        self.assertEqual(len(result["rows"]), 100)
        self.assertEqual(len([event for event in events if event["kind"] == "row"]), 125)
        page = self.engine.result_page(result["datasetId"], offset=120, limit=5)
        self.assertEqual(len(page["rows"]), 5)
        self.assertAlmostEqual(page["rows"][-1]["x"], 124)
        script = self.engine.run_script("print(len(Results.rows))")
        self.assertEqual(script["output"], "125\n")

    def test_cli_requires_no_gui(self):
        completed = subprocess.run([sys.executable, "-m", "pies_core.cli", "solve", "-", "--block-solving"], input="x = 2\ny = x + 1", text=True, capture_output=True, cwd=Path(__file__).resolve().parents[1], timeout=30)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertAlmostEqual(json.loads(completed.stdout)["rows"][0]["y"], 3)


class StructuralServiceTests(unittest.TestCase):
    def test_sweep_preview_never_executes_code(self):
        analyzer = Analyzer()
        analyzer.configure_namespace([{"name": "danger", "kind": "function"}])
        self.assertEqual(analyzer.analyze({"text": "a := [danger(), danger()]\nb := [1,2,3]\nx = a+b"})["sweep"], {"count": 6, "exact": True})
        self.assertEqual(analyzer.analyze({"text": "a := danger()\nx = a"})["sweep"]["count"], None)
        self.assertEqual(analyzer.analyze({"text": "a := [1,2]\nb := 2*a\nx = b"})["sweep"]["count"], 2)
        self.assertEqual(analyzer.analyze({"text": "a := (1,2)\nx = sum(a)"})["sweep"]["count"], 1)

    def test_5000_block_chain_has_no_recursion_or_dense_graph(self):
        document = Analyzer().document({"text": "x0 = 1\n" + "\n".join(f"x{i}=x{i-1}+1" for i in range(1, 5000))})
        blocks, reason = dependency_blocks(document)
        self.assertIsNone(reason)
        self.assertEqual(len(blocks), 5000)
        self.assertEqual(blocks[0]["variables"], ["x0"])
        self.assertEqual(blocks[-1]["variables"], ["x4999"])

    def test_settings_reject_values_the_ui_must_not_accept(self):
        for request in ({"tolerance": 2}, {"tolerance": 1e-15}, {"tolerance": True}, {"maxIterations": 100001}, {"maxIterations": 2.5}, {"maxIterations": True}, {"blockSolving": "true"}):
            with self.subTest(request=request), self.assertRaises(ValueError):
                validate_settings(request)
        self.assertEqual(validate_settings({"tolerance": 1e-14, "maxIterations": 100000, "blockSolving": True})[1:], (1e-14, 100000, True))


if __name__ == "__main__":
    unittest.main()
