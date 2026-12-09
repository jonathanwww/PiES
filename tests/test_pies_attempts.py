"""Validity follows the original row through paging, persistence and interchange."""
import csv
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from pies_core import Engine
from pies_core.project import ProjectStore
from pies_core.storage import ResultStore


class AttemptTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="pies-attempt-test-")
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.store = ResultStore(self.path / "data.sqlite", project_id="attempts")
        self.addCleanup(self.store.close)
        self.engine = Engine(result_store=self.store)

    def test_failed_attempt_status_survives_sort_reopen_archive_and_csv(self):
        result = self.engine.solve("a := [1,-1,4]\nx**2 = a")
        self.assertFalse(result["success"])
        self.assertEqual([item["status"] for item in result["rowOutcomes"]], ["valid", "failed", "valid"])
        identifier = result["datasetId"]
        self.store.close()
        self.store = ResultStore(self.path / "data.sqlite", project_id="attempts")
        self.addCleanup(self.store.close)
        page = self.store.page(identifier, columns=["x"], sort={"column": "a", "direction": "ascending"})
        self.assertEqual(page["indices"], [1, 0, 2])
        self.assertEqual(page["rowOutcomes"][0]["status"], "failed")
        self.assertAlmostEqual(page["rowOutcomes"][0]["residualNorm"], 1)
        target = self.path / "attempts.csv"
        self.store.export_csv(identifier, target, sort={"column": "a", "direction": "ascending"})
        with target.open(newline="") as stream:
            exported = list(csv.DictReader(stream))
        self.assertEqual([row["_pies_status"] for row in exported], ["failed", "valid", "valid"])
        self.assertTrue(exported[0]["_pies_message"])
        archive = self.path / "attempts.pies-project"
        manifest = {"schemaVersion": 1, "projectId": "attempts", "documents": [], "results": self.store.list()}
        projects = ProjectStore(self.store)
        projects.save(archive, manifest)
        with zipfile.ZipFile(archive) as saved:
            self.assertEqual(json.loads(saved.read("manifest.json"))["schemaVersion"], 2)
        loaded = projects.load(archive)["manifest"]
        restored = self.store.page(loaded["results"][0]["id"], sort={"column": "a", "direction": "ascending"})
        self.assertEqual(restored["rows"], [{"a": -1, "x": 0}, {"a": 1, "x": 1}, {"a": 4, "x": 2}])
        self.assertEqual(restored["rowOutcomes"], page["rowOutcomes"])

    def test_outcome_cardinality_and_validation_are_atomic(self):
        identifier = self.engine.solve("x=2")["datasetId"]
        for outcomes in ([], [{"status": "valid"}, {"status": "valid"}], [{"status": "valid", "residualNorm": float("nan")}], [{"status": "made-up"}]):
            with self.subTest(outcomes=outcomes), self.assertRaises(ValueError):
                self.store.append(identifier, [{"x": 9}], outcomes=outcomes)
            self.assertEqual(self.store.page(identifier)["rowCount"], 1)
            self.assertEqual(self.store.page(identifier)["rowOutcomes"][0]["status"], "valid")

    def test_old_project_rows_load_as_unverified_and_csv_names_do_not_collide(self):
        self.store.create({"id": "legacy", "name": "Legacy", "result": {"columns": ["_pies_status"], "rows": [{"_pies_status": "user value"}]}})
        entry = self.store.get("legacy")
        manifest = {"schemaVersion": 1, "projectId": "attempts", "documents": [], "results": [entry], "datasets": [{"id": "legacy", "file": "results/0.jsonl"}]}
        archive = self.path / "old.pies-project"
        with zipfile.ZipFile(archive, "w") as saved:
            saved.writestr("manifest.json", json.dumps(manifest))
            saved.writestr("results/0.jsonl", '{"_pies_status":"user value"}\n')
        loaded = ProjectStore(self.store).load(archive)["manifest"]
        identifier = loaded["results"][0]["id"]
        self.assertEqual(self.store.page(identifier)["rowOutcomes"], [{"status": "unverified"}])
        target = self.path / "legacy.csv"
        self.store.export_csv(identifier, target)
        with target.open(newline="") as stream:
            row = next(csv.DictReader(stream))
        self.assertEqual(row["_pies_status"], "user value")
        self.assertEqual(row["_pies_status_1"], "unverified")

    def test_import_cannot_change_scope_or_rollback_a_callers_transaction(self):
        self.engine.solve("x=2")
        archive = self.path / "nested.pies-project"
        projects = ProjectStore(self.store)
        projects.save(archive, {"schemaVersion": 1, "projectId": "attempts", "documents": [], "results": self.store.list()})
        self.store.begin()
        identifier = self.store.list()[0]["id"]
        self.store.rename(identifier, "Caller edit")
        with self.assertRaisesRegex(RuntimeError, "already active"):
            projects.load(archive)
        self.assertEqual(self.store.project_id, "attempts")
        self.assertEqual(self.store.get(identifier)["name"], "Caller edit")
        self.store.rollback()
        self.assertNotEqual(self.store.get(identifier)["name"], "Caller edit")


if __name__ == "__main__":
    unittest.main()
