"""Persistent paging, safe project round-trips and lazy script result access."""

import csv
import json
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from pies_core.compatibility import ResultsFacade
from pies_core.project import ProjectStore
from pies_core.results import ResultService
from pies_core.storage import ResultStore


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name)
        self.store = ResultStore(self.path / "history.sqlite", project_id="project-a")
        self.addCleanup(self.directory.cleanup)
        self.addCleanup(self.store.close)

    def dataset(self, identifier="first", count=5):
        return self.store.create({"id": identifier, "name": identifier, "created": 1,
            "result": {"uri": "file:///original/model.pies", "version": 3, "columns": ["x", "label"],
                       "rows": [{"x": index, "label": f"row {index}"} for index in range(count)],
                       "success": True, "residualNorm": 0, "elapsedMs": 10, "message": "Solved"}})

    def manifest(self):
        return {"schemaVersion": 1, "projectId": "project-a", "name": "Example",
                "documents": [{"uri": "file:///original/model.pies", "text": "x=2", "syntax": "pies", "version": 3,
                               "variables": {"x": {"initial": 4, "unit": "meter"}}}],
                "namespaceCode": "raise Exception('must never execute on load')", "scriptCode": "print('saved script')",
                "solverSettings": {"method": "least_squares", "tolerance": 1e-8, "maxIterations": 200, "blockSolving": True},
                "results": self.store.list(), "selectedResultId": "first", "columnPreferences": {"first": ["x"]}}

    def test_rows_persist_across_restarts_history_is_metadata_only(self):
        entry = self.dataset(count=5000)
        self.assertEqual(entry["result"]["rowCount"], 5000)
        self.assertEqual(entry["result"]["rows"], [])
        self.store.close()
        self.store = ResultStore(self.path / "history.sqlite", project_id="project-a")
        self.addCleanup(self.store.close)
        self.assertEqual(self.store.list()[0]["result"]["rows"], [])
        page = self.store.page("first", offset=4998, limit=2, columns=["x"])
        self.assertEqual(page["rows"], [{"x": 4998}, {"x": 4999}])
        self.assertEqual(page["indices"], [4998, 4999])

    def test_sort_is_global_and_reuse_indices_are_original_row_indices(self):
        self.dataset(count=1000)
        page = self.store.page("first", offset=10, limit=2, columns=["x"], sort={"column": "x", "direction": "descending"})
        self.assertEqual(page["rows"], [{"x": 989}, {"x": 988}])
        self.assertEqual(page["indices"], [989, 988])
        for options in ({"limit": 2001}, {"offset": -1}, {"columns": ["missing"]}, {"sort": {"column": "x", "direction": "DROP TABLE datasets"}}):
            with self.assertRaises(ValueError):
                self.store.page("first", **options)

    def test_csv_streams_every_row_and_preserves_csv_quoting(self):
        self.dataset(count=5000)
        self.store.append("first", [{"x": 5000, "label": 'comma, quote " and\nnew line'}])
        target = self.path / "results.csv"
        exported = self.store.export_csv("first", target, columns=["label", "x"], sort={"column": "x", "direction": "descending"})
        with target.open(newline="") as stream:
            rows = list(csv.DictReader(stream))
        self.assertEqual(exported["rowCount"], 5001)
        self.assertEqual(len(rows), 5001)
        self.assertEqual(rows[0], {"label": 'comma, quote " and\nnew line', "x": "5000", "_pies_status": "unverified", "_pies_residual": "", "_pies_message": ""})
        self.assertEqual(rows[-1]["x"], "0")

    def test_project_scopes_cannot_read_or_mutate_each_other(self):
        self.dataset()
        self.store.project_id = "project-b"
        self.assertEqual(self.store.list(), [])
        for operation in (lambda: self.store.get("first"), lambda: self.store.delete("first"),
                          lambda: self.store.page("first"), lambda: self.store.rename("first", "bad")):
            with self.assertRaises(KeyError):
                operation()
        self.dataset(identifier="second")
        self.store.import_history([])
        self.store.project_id = "project-a"
        self.assertEqual(len(self.store.list()), 1)

    def test_atomic_rows_and_script_transactions_rollback_without_copying(self):
        self.dataset()
        with self.assertRaisesRegex(ValueError, "finite"):
            self.store.append("first", [{"x": 9}, {"x": float("nan")}])
        self.assertEqual(self.store.get("first")["result"]["rowCount"], 5)
        self.store.begin()
        self.store.delete("first")
        self.dataset(identifier="temporary")
        self.store.rollback()
        self.assertEqual([entry["id"] for entry in self.store.list()], ["first"])

    def test_legacy_result_ids_can_repeat_in_different_projects(self):
        self.dataset(identifier="legacy-id", count=3)
        envelope = self.store.get("legacy-id", preview_limit=3)
        envelope.pop("projectId")
        envelope["result"].pop("datasetId")
        self.store.project_id = "project-b"
        self.store.import_history([envelope])
        self.assertEqual(self.store.list()[0]["id"], "legacy-id")
        self.store.append("legacy-id", [{"x": 99}])
        self.assertEqual(self.store.get("legacy-id")["result"]["rowCount"], 4)
        self.store.project_id = "project-a"
        self.assertEqual(self.store.get("legacy-id")["result"]["rowCount"], 3)

    def test_first_storage_schema_migrates_without_losing_rows(self):
        legacy = self.path / "old.sqlite"
        envelope = {"id": "original", "name": "Original", "projectId": "project-a", "result": {"columns": ["x"]}}
        with sqlite3.connect(legacy) as connection:
            connection.execute("CREATE TABLE datasets(id TEXT PRIMARY KEY,envelope TEXT,row_count INTEGER,ordinal INTEGER)")
            connection.execute("CREATE TABLE result_rows(dataset_id TEXT,row_index INTEGER,payload TEXT)")
            connection.execute("INSERT INTO datasets VALUES(?,?,?,?)", ("original", json.dumps(envelope), 1, 1))
            connection.execute("INSERT INTO result_rows VALUES(?,?,?)", ("original", 0, '{"x":42}'))
        store = ResultStore(legacy, project_id="project-a")
        self.addCleanup(store.close)
        self.assertEqual(store.page("original")["rows"], [{"x": 42}])
        store.project_id = "project-b"
        store.create({**envelope, "projectId": "project-b"})
        self.assertEqual(store.page("original")["rows"], [])

    def test_project_round_trip_is_portable_remaps_ids_and_never_executes(self):
        self.dataset(count=2500)
        self.store.update_columns("first", ["x"])
        project = ProjectStore(self.store)
        target = self.path / "model.pies-project"
        project.save(target, self.manifest())
        imported = project.load(target)["manifest"]
        result = imported["results"][0]
        self.assertNotEqual(imported["projectId"], "project-a")
        self.assertNotEqual(result["id"], "first")
        self.assertEqual(result["result"]["rowCount"], 2500)
        self.assertEqual(imported["selectedResultId"], result["id"])
        self.assertEqual(imported["columnPreferences"], {result["id"]: ["x"]})
        self.assertEqual(result["visibleColumns"], ["x"])
        self.assertEqual(imported["documents"][0]["variables"]["x"]["initial"], 4)
        self.assertTrue(imported["documents"][0]["uri"].startswith("pies-project:/"))
        self.assertEqual(imported["documents"][0]["projectId"], imported["projectId"])
        self.assertEqual(result["result"]["projectId"], imported["projectId"])
        self.assertEqual(result["result"]["uri"], imported["documents"][0]["uri"])
        self.assertEqual(imported["namespaceCode"], self.manifest()["namespaceCode"])
        self.assertEqual(self.store.page(result["id"], offset=2499)["rows"][0]["x"], 2499)
        # Importing a project does not remove any earlier project data.
        self.store.project_id = "project-a"
        self.assertEqual(self.store.get("first")["result"]["rowCount"], 2500)

    def test_bad_archive_rolls_back_all_imported_data_and_keeps_original_scope(self):
        self.dataset()
        project = ProjectStore(self.store)
        target = self.path / "broken.pies-project"
        manifest = self.manifest()
        manifest["datasets"] = [{"id": "first", "file": "results/0.jsonl"}]
        with zipfile.ZipFile(target, "w") as archive:
            archive.writestr("manifest.json", json.dumps(manifest))
            archive.writestr("results/0.jsonl", '{"x":1}\n{"x":NaN}\n')
        with self.assertRaisesRegex(ValueError, "finite"):
            project.load(target)
        self.assertEqual(self.store.project_id, "project-a")
        self.assertEqual([entry["id"] for entry in self.store.list()], ["first"])
        self.assertEqual(self.store._connection.execute("SELECT COUNT(*) FROM datasets_v2").fetchone()[0], 1)

    def test_archive_paths_and_schema_are_validated_before_import(self):
        self.dataset()
        project = ProjectStore(self.store)
        target = self.path / "unsafe.pies-project"
        manifest = self.manifest()
        manifest["datasets"] = [{"id": "first", "file": "../escape.py"}]
        with zipfile.ZipFile(target, "w") as archive:
            archive.writestr("manifest.json", json.dumps(manifest))
            archive.writestr("../escape.py", "danger")
        with self.assertRaisesRegex(ValueError, "paths"):
            project.load(target)
        manifest["solverSettings"]["tolerance"] = 2
        target.write_text("keep this previous file")
        with self.assertRaisesRegex(ValueError, "tolerance"):
            project.save(target, manifest)
        self.assertEqual(target.read_text(), "keep this previous file")

    def test_scripts_do_not_materialize_history_and_numpy_edits_touch_one_dataset(self):
        self.dataset(count=3000)
        self.dataset(identifier="second", count=2500)
        runtime = SimpleNamespace(project_id="project-a", eqsys=SimpleNamespace(uri="file:///model.pies", version=0))
        facade = ResultsFacade(runtime, ResultService(self.store))
        with patch.object(self.store, "iter_rows", side_effect=AssertionError("Unexpected eager read")):
            facade.begin_transaction()
            facade.rename_entry("first", "Renamed")
            history = facade.finish_transaction()
            self.assertTrue(all(entry["result"]["rows"] == [] for entry in history))
        facade.begin_transaction()
        facade.entries["Renamed"].data[:, 0] *= 2
        self.assertIsNone(facade.entries["second"]._loaded_data)
        facade.finish_transaction()
        self.assertEqual(self.store.page("first", offset=2999)["rows"][0]["x"], 5998)
        self.assertTrue(all(entry._loaded_data is None for entry in facade.entries.values()))

    def test_normal_script_add_commit_appends_directly_without_materializing(self):
        runtime = SimpleNamespace(project_id="project-a", eqsys=SimpleNamespace(uri="file:///model.pies", version=0))
        facade = ResultsFacade(runtime, ResultService(self.store))
        facade.begin_transaction()
        name = facade.create_entry(["x"])
        with patch.object(self.store, "iter_rows", side_effect=AssertionError("Unexpected eager read")):
            for index in range(20):
                facade.add_results(name, ["x"], [index])
                facade.commit_results(name)
            history = facade.finish_transaction()
        self.assertEqual(history[0]["result"]["rowCount"], 20)
        self.assertEqual(self.store.page(history[0]["id"])["rows"][-1], {"x": 19})

    def test_script_can_swap_dataset_names_without_loading_rows(self):
        self.dataset("first", 3)
        self.dataset("second", 4)
        runtime = SimpleNamespace(project_id="project-a")
        facade = ResultsFacade(runtime, ResultService(self.store))
        facade.begin_transaction()
        facade.rename_entry("first", "Temporary")
        facade.rename_entry("second", "first")
        facade.rename_entry("Temporary", "second")
        facade.finish_transaction()
        self.assertEqual(self.store.get("first")["name"], "second")
        self.assertEqual(self.store.get("second")["name"], "first")


if __name__ == "__main__":
    unittest.main()
