"""Ownership regressions for script transactions, callbacks and execution streams."""

import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from pies_core import Engine
from pies_core.storage import ResultStore


CREATE_ROW = """name = Results.create_entry(['a'])
Results.add_results(name, ['a'], [42])
Results.commit_results(name)
"""


class ScriptLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "results.sqlite"
        self.store = ResultStore(self.path)
        self.addCleanup(self.store.close)
        self.engine = Engine(result_store=self.store)

    def reopen(self):
        self.store.close()
        self.store = ResultStore(self.path)
        self.addCleanup(self.store.close)
        return self.store

    def test_invalid_namespace_export_preserves_valid_changes_and_later_durability(self):
        response = self.engine.run_script(
            CREATE_ROW + "EqSys.namespace['kept'] = 7\nEqSys.namespace[1] = 2",
            document="x=1",
        )
        self.assertIn("non-text names were discarded", response["error"])
        self.assertEqual(self.engine.run_script("print(kept)")["output"], "7\n")
        solved = self.engine.solve("x=2")
        self.assertTrue(solved["success"], solved)
        self.assertEqual(len(self.engine.list_results()), 2)
        reopened = self.reopen()
        self.assertEqual(len(reopened.list()), 2)
        self.assertEqual(reopened.page(solved["datasetId"])["rows"], [{"x": 2.0}])
        scripted = next(entry for entry in reopened.list() if entry["id"] != solved["datasetId"])
        self.assertEqual(reopened.page(scripted["id"])["rows"], [{"a": 42}])

    def test_ordinary_script_error_commits_valid_partial_edits(self):
        response = self.engine.run_script(CREATE_ROW + "raise ValueError('user mistake')")
        self.assertIn("changes made before the error were retained", response["error"])
        identifier = response["results"][0]["id"]
        self.assertEqual(self.reopen().page(identifier)["rows"], [{"a": 42}])

    def test_postprocessing_failure_rolls_back_and_does_not_capture_later_solve(self):
        with patch.object(self.engine._runtime, "_refresh_current_document", side_effect=ValueError("refresh failed")):
            response = self.engine.run_script(CREATE_ROW)
        self.assertIn("Result edits were discarded", response["error"])
        self.assertIn("refresh failed", response["error"])
        self.assertEqual(response["results"], [])
        self.assertNotIn("error", self.engine.run_script("print('ready')"))
        solved = self.engine.solve("x=2")
        self.assertTrue(solved["success"], solved)
        reopened = self.reopen()
        self.assertEqual(len(reopened.list()), 1)
        self.assertEqual(reopened.page(solved["datasetId"])["rows"], [{"x": 2.0}])

    def test_script_interruption_rolls_back_and_restores_streams(self):
        stdout, stderr = sys.stdout, sys.stderr
        with self.assertRaises(SystemExit):
            self.engine.run_script(CREATE_ROW + "raise SystemExit(7)")
        self.assertIs(sys.stdout, stdout)
        self.assertIs(sys.stderr, stderr)
        self.assertEqual(self.engine.list_results(), [])
        self.assertNotIn("error", self.engine.run_script("print('ready')"))

    def test_invalid_namespace_update_and_replacement_keep_working_bindings(self):
        self.engine.update_namespace("kept = 7")
        response = self.engine.update_namespace("globals()[1] = 2")
        self.assertIn("text names", response["error"])
        response = self.engine.run_script("EqSys.namespace = {1: 2}")
        self.assertIn("text names", response["error"])
        self.assertEqual(self.engine.run_script("print(kept)")["output"], "7\n")

    def test_callable_signature_failure_does_not_poison_namespace(self):
        response = self.engine.run_script("""class F:
    @property
    def __signature__(self):
        raise RuntimeError('no signature')
    def __call__(self, x):
        return x + 1
EqSys.namespace['f'] = F()
""")
        self.assertNotIn("error", response)
        self.assertEqual(self.engine.run_script("print(f(2))")["output"], "3\n")

    def test_reading_numpy_data_preserves_validity_and_content_revision(self):
        result = self.engine.solve("a := [1, 2]\nx=a")
        before = self.engine.result_page(result["datasetId"])
        response = self.engine.run_script("entry = next(iter(Results.entries.values()))\nprint(entry.data.shape)")
        self.assertNotIn("error", response)
        after = self.engine.result_page(result["datasetId"])
        self.assertEqual(after["rows"], before["rows"])
        self.assertEqual(after["rowOutcomes"], before["rowOutcomes"])
        self.assertTrue(all(row["status"] == "valid" for row in after["rowOutcomes"]))
        self.assertEqual(after["contentRevision"], before["contentRevision"])

    def test_numpy_data_edit_invalidates_outcomes_and_changes_content_revision(self):
        result = self.engine.solve("a := [1, 2]\nx=a")
        before = self.engine.result_page(result["datasetId"])
        response = self.engine.run_script("entry = next(iter(Results.entries.values()))\nentry.data[0, 1] = 99")
        self.assertNotIn("error", response)
        after = self.engine.result_page(result["datasetId"])
        self.assertEqual(after["rows"][0]["x"], 99)
        self.assertTrue(all(row["status"] == "unverified" for row in after["rowOutcomes"]))
        self.assertGreater(after["contentRevision"], before["contentRevision"])


class EventOwnershipTests(unittest.TestCase):
    def test_listener_edits_cannot_change_result_rows_columns_or_blocks(self):
        def edit(event):
            if event["kind"] == "row":
                event["row"]["x"] = 123456
                event["columns"][:] = ["wrong"]
            if event["kind"] == "blocks":
                for block in event["blocks"]:
                    block["variables"][:] = ["wrong"]
                    block["status"] = "wrong"
                if "dataset" in event:
                    event["dataset"]["result"]["columns"][:] = ["wrong"]

        with Engine() as engine:
            result = engine.solve("x=2\ny=x+1", blockSolving=True, on_event=edit)
            self.assertTrue(result["success"], result)
            self.assertEqual(result["rows"], [{"x": 2.0, "y": 3.0}])
            self.assertEqual(result["columns"], ["x", "y"])
            self.assertEqual([block["variables"] for block in result["blocks"]], [["x"], ["y"]])
            self.assertTrue(all(block["status"] == "solved" for block in result["blocks"]))
            self.assertEqual(engine.result_page(result["datasetId"])["rows"], result["rows"])


class ExecutionStreamTests(unittest.TestCase):
    def test_independent_threaded_sessions_serialize_capture_and_restore_streams(self):
        first_entered, second_entered = threading.Event(), threading.Event()
        second_attempted, release = threading.Event(), threading.Event()
        stdout, stderr = sys.stdout, sys.stderr
        with Engine() as first, Engine() as second:
            # Inject coordination objects only; execution uses the public API.
            first._runtime.namespace.update(entered=first_entered, release=release)
            second._runtime.namespace["entered"] = second_entered

            def run_second():
                second_attempted.set()
                return second.run_script("entered.set()\nprint('B-first')\nprint('B-last')")

            with ThreadPoolExecutor(max_workers=2) as threads:
                future_a = threads.submit(first.run_script, "print('A-first')\nentered.set()\nrelease.wait(5)\nprint('A-last')")
                try:
                    self.assertTrue(first_entered.wait(5))
                    future_b = threads.submit(run_second)
                    self.assertTrue(second_attempted.wait(5))
                    self.assertFalse(second_entered.wait(0.05), "Concurrent sessions must wait before redirecting global streams")
                finally:
                    release.set()
                result_a, result_b = future_a.result(timeout=5), future_b.result(timeout=5)
            self.assertEqual(result_a["output"], "A-first\nA-last\n")
            self.assertEqual(result_b["output"], "B-first\nB-last\n")
        self.assertIs(sys.stdout, stdout)
        self.assertIs(sys.stderr, stderr)

    def test_busy_session_rejects_scripts_without_waiting_for_capture_gate(self):
        entered, release = threading.Event(), threading.Event()
        with Engine() as engine:
            def pause(event):
                if event["kind"] == "progress" and event.get("phase") == "preparing":
                    entered.set()
                    release.wait(5)

            with ThreadPoolExecutor(max_workers=2) as threads:
                solve = threads.submit(engine.solve, "x=2", on_event=pause)
                try:
                    self.assertTrue(entered.wait(5))
                    rejected = threads.submit(engine.run_script, "print('must not run')")
                    with self.assertRaisesRegex(RuntimeError, "solve is running"):
                        rejected.result(timeout=1)
                    engine.cancel()
                finally:
                    release.set()
                self.assertFalse(solve.result(timeout=5)["success"])


if __name__ == "__main__":
    unittest.main()
