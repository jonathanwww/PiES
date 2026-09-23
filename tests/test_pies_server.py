"""Exercise actual JSON-lines concurrency, validation and project isolation."""
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from pies_core.project import ProjectStore
from pies_core.storage import ResultStore

ROOT = Path(__file__).resolve().parents[1]


class ServerProtocolTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="pies-server-test-")
        self.addCleanup(self.folder.cleanup)
        self.database = Path(self.folder.name) / "results.sqlite"
        environment = {**os.environ, "PIES_RESULT_STORE": str(self.database), "PIES_PROJECT_ID": "test-project"}
        self.process = subprocess.Popen([sys.executable, "-m", "pies_core.server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1, cwd=ROOT, env=environment)
        self.messages = queue.Queue()
        self.buffer = []
        self.counter = 0
        def read():
            for line in self.process.stdout:
                try:
                    self.messages.put(json.loads(line))
                except Exception as error:
                    self.messages.put({"protocolError": str(error), "line": line})
        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()
        self.addCleanup(self.stop)
        self.assertTrue(self.request("health")["result"]["ready"])

    def stop(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.reader.join(timeout=1)
        self.process.stdout.close()
        self.process.stderr.close()

    def send(self, method, params=None):
        self.counter += 1
        self.process.stdin.write(json.dumps({"id": self.counter, "method": method, "params": {} if params is None else params}) + "\n")
        self.process.stdin.flush()
        return self.counter

    def receive(self, predicate, timeout=15):
        for index, message in enumerate(self.buffer):
            if predicate(message):
                return self.buffer.pop(index)
        deadline = time.monotonic() + timeout
        while True:
            try:
                message = self.messages.get(timeout=max(0.001, deadline - time.monotonic()))
            except queue.Empty:
                self.fail("Worker did not send the expected reply before the timeout")
            self.assertNotIn("protocolError", message)
            if predicate(message):
                return message
            self.buffer.append(message)
            if time.monotonic() > deadline:
                self.fail("Worker did not send the expected reply before the timeout")

    def response(self, identifier):
        return self.receive(lambda message: message.get("id") == identifier)

    def request(self, method, params=None):
        return self.response(self.send(method, params))

    @staticmethod
    def document(text="x=2", **overrides):
        return {"uri": "file:///worker.pies", "version": 1, "text": text, "projectId": "test-project", **overrides}

    def test_bad_requests_do_not_reserve_solver_or_poison_next_request(self):
        for params in ([1], {"text": "x=2"}, self.document(version=True), self.document(tolerance=2), self.document(maxIterations=2.5), self.document(variables={"x": []}), self.document(configuration=-1), self.document(projectId="different-project")):
            with self.subTest(params=params):
                self.assertIn("error", self.request("solve", params))
                self.assertFalse(self.request("health")["result"]["busy"])
        result = self.request("solve", self.document())["result"]
        self.assertTrue(result["success"], result)
        self.assertAlmostEqual(result["rows"][0]["x"], 2)

    def test_live_rows_are_readable_before_completion_and_mutations_are_blocked(self):
        self.request("updateNamespace", {"code": "import time\ndef slow(x):\n    time.sleep(0.015)\n    return x"})
        solve_id = self.send("solve", self.document("a := list(range(1,21))\nslow(x) = a", jobId="stream-test"))
        row_event = self.receive(lambda message: message.get("event", {}).get("kind") == "row")["event"]
        self.assertEqual(row_event["jobId"], "stream-test")
        self.assertFalse(any(message.get("id") == solve_id for message in self.buffer))
        self.assertTrue(self.request("health")["result"]["busy"])
        identifier = row_event["datasetId"]
        page = self.request("resultPage", {"datasetId": identifier, "limit": 1})["result"]
        self.assertEqual(len(page["rows"]), 1)
        self.assertAlmostEqual(page["rows"][0]["x"], 1)
        for method, params in (("renameResult", {"datasetId": identifier, "name": "changed"}), ("deleteResult", {"datasetId": identifier}), ("loadProject", {"path": "missing-project.pies-project"}), ("saveProject", {"path": "unused", "manifest": {"projectId": "test-project"}})):
            with self.subTest(method=method):
                response = self.request(method, params)
                self.assertIn("Stop the calculation", response["error"]["message"])
        self.assertTrue(self.request("cancel")["result"]["cancelled"])
        result = self.response(solve_id)["result"]
        self.assertFalse(result["success"])
        self.assertIn("cancelled", result["message"])
        self.assertGreaterEqual(result["rowCount"], 1)
        self.assertFalse(self.request("health")["result"]["busy"])

    def test_cross_project_rows_and_mutations_are_rejected(self):
        store = ResultStore(self.database, project_id="foreign-project")
        try:
            store.create({"id": "foreign-id", "name": "Foreign result", "created": 1, "projectId": "foreign-project", "result": {"uri": "file:///foreign.pies", "version": 1, "columns": ["x"], "rows": [{"x": 123}], "success": True, "message": "", "residualNorm": 0, "elapsedMs": 1}})
        finally:
            store.close()
        self.assertEqual(self.request("listResults")["result"], [])
        for method, params in (("resultPage", {"datasetId": "foreign-id"}), ("renameResult", {"datasetId": "foreign-id", "name": "changed"}), ("deleteResult", {"datasetId": "foreign-id"})):
            self.assertIn("error", self.request(method, params))

    def test_analysis_does_not_execute_and_explicit_preview_does(self):
        self.request("updateNamespace", {"code": "calls=0\ndef make_grid():\n    global calls\n    calls += 1\n    print('parameter call')\n    return [1,2,3]"})
        document = self.document("a := make_grid()\nx = a")
        analysis = self.request("analyze", document)["result"]
        self.assertIsNone(analysis["sweep"]["count"])
        script = self.request("runScript", {"code": "print(calls)", "document": None})["result"]
        self.assertEqual(script["output"], "0\n")
        preview = self.request("previewSweep", document)["result"]
        self.assertEqual(preview["count"], 3)
        self.assertEqual(preview["output"], "parameter call\n")
        self.assertEqual(self.request("runScript", {"code": "print(calls)"})["result"]["output"], "1\n")

    def test_project_load_resets_old_namespace_without_executing_new_sources(self):
        self.request("updateNamespace", {"code": "old_export = 42"})
        archive = Path(self.folder.name) / "portable.pies-project"
        source_store = ResultStore(project_id="source-project")
        try:
            ProjectStore(source_store).save(archive, {"schemaVersion": 1, "projectId": "source-project", "name": "Portable", "documents": [self.document("x=2")], "namespaceCode": "raise RuntimeError('must not execute')", "scriptCode": "raise RuntimeError('must not execute')", "solverSettings": {}, "results": [], "columnPreferences": {}})
        finally:
            source_store.close()
        loaded = self.request("loadProject", {"path": str(archive)})["result"]
        self.assertNotEqual(loaded["projectId"], "test-project")
        self.assertIn("must not execute", loaded["namespaceCode"])
        script = self.request("runScript", {"code": "print('old_export' in globals())"})["result"]
        self.assertEqual(script["output"], "False\n")
        self.assertNotIn("error", script)


if __name__ == "__main__":
    unittest.main()
