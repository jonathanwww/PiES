"""Disk-backed result datasets, independent of the UI and numerical engine.

Only metadata and requested pages cross the engine boundary. Rows are validated
as plain JSON values and committed as each sweep finishes, so readers can inspect
a running calculation without retaining its complete matrix in memory.
"""

from __future__ import annotations

import copy
import csv
import json
import math
import os
import sqlite3
import tempfile
import threading
import time
import uuid
from itertools import tee
from collections.abc import Iterable
from pathlib import Path


MAX_PAGE_SIZE = 2000


def plain_cell(value):
    if hasattr(value, "item"):
        value = value.item()
    if value is None:
        return ""
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Result cells must be finite numbers or strings.")
    if not isinstance(value, (str, int, float)):
        raise ValueError(f"Unsupported result cell type {type(value).__name__}; use finite real numbers or strings.")
    return value


def validate_columns(columns):
    if not isinstance(columns, list) or any(not isinstance(name, str) or not name.strip() for name in columns) or len(set(columns)) != len(columns):
        raise ValueError("Result variables must have unique, nonempty string names.")


def row_outcome(value=None):
    """Unverified is explicit: imported/script values are not numerical proofs."""
    if value is None:
        return {"status": "unverified"}
    if not isinstance(value, dict) or value.get("status") not in ("valid", "failed", "unverified"):
        raise ValueError("A row outcome needs a valid, failed, or unverified status.")
    result = {"status": value["status"]}
    if "residualNorm" in value:
        residual = value["residualNorm"]
        if isinstance(residual, bool) or not isinstance(residual, (int, float)) or not math.isfinite(residual) or residual < 0:
            raise ValueError("Row residuals must be finite nonnegative numbers.")
        result["residualNorm"] = residual
    if "message" in value:
        if not isinstance(value["message"], str):
            raise ValueError("A row diagnostic must be text.")
        result["message"] = value["message"]
    return result


def _json(value):
    return json.dumps(value, allow_nan=False, separators=(",", ":"), ensure_ascii=False)


class ResultStore:
    """A small SQLite repository. ``path`` makes history survive worker restarts.

    A caller can explicitly open a transaction around Script changes. Nested
    operations use savepoints; invalid edits roll back without copying history.
    """

    def __init__(self, path: str | os.PathLike | None = None, *, project_id="default"):
        self._temporary = path is None
        if path is None:
            handle, path = tempfile.mkstemp(prefix="pies-results-", suffix=".sqlite")
            os.close(handle)
        self.path = Path(path).expanduser().resolve()
        self.project_id = project_id
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._connection = sqlite3.connect(str(self.path), check_same_thread=False, isolation_level=None)
        self._connection.execute("PRAGMA journal_mode=WAL")
        self._connection.execute("PRAGMA foreign_keys=ON")
        self._connection.executescript("""
            CREATE TABLE IF NOT EXISTS datasets_v2 (
                project_id TEXT NOT NULL, id TEXT NOT NULL, envelope TEXT NOT NULL,
                row_count INTEGER NOT NULL DEFAULT 0, ordinal INTEGER NOT NULL,
                PRIMARY KEY(project_id, id)
            );
            CREATE TABLE IF NOT EXISTS result_rows_v2 (
                project_id TEXT NOT NULL, dataset_id TEXT NOT NULL,
                row_index INTEGER NOT NULL, payload TEXT NOT NULL,
                PRIMARY KEY(project_id, dataset_id, row_index),
                FOREIGN KEY(project_id, dataset_id) REFERENCES datasets_v2(project_id, id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS result_outcomes_v1 (
                project_id TEXT NOT NULL, dataset_id TEXT NOT NULL,
                row_index INTEGER NOT NULL, outcome TEXT NOT NULL,
                PRIMARY KEY(project_id, dataset_id, row_index),
                FOREIGN KEY(project_id, dataset_id, row_index)
                    REFERENCES result_rows_v2(project_id, dataset_id, row_index) ON DELETE CASCADE
            );
        """)
        # Migrate the first development schema once. IDs are now scoped by
        # project, so legacy clients can reuse their own stable entry IDs.
        if self._connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='datasets'").fetchone():
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                if self._connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='datasets'").fetchone():
                    self._connection.execute("INSERT OR IGNORE INTO datasets_v2 SELECT COALESCE(json_extract(envelope,'$.projectId'),'default'),id,envelope,row_count,ordinal FROM datasets")
                    self._connection.execute("INSERT OR IGNORE INTO result_rows_v2 SELECT COALESCE(json_extract(d.envelope,'$.projectId'),'default'),r.dataset_id,r.row_index,r.payload FROM result_rows r JOIN datasets d ON d.id=r.dataset_id")
                    self._connection.execute("DROP TABLE result_rows")
                    self._connection.execute("DROP TABLE datasets")
                self._connection.execute("COMMIT")
            except Exception:
                self._connection.execute("ROLLBACK")
                raise
        self._transaction = False

    def close(self):
        with self._lock:
            connection = getattr(self, "_connection", None)
            if connection is not None:
                connection.close()
                self._connection = None
                if self._temporary:
                    for suffix in ("", "-wal", "-shm"):
                        Path(str(self.path) + suffix).unlink(missing_ok=True)

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def begin(self):
        with self._lock:
            if self._transaction:
                raise RuntimeError("A result edit transaction is already active.")
            self._connection.execute("SAVEPOINT script_results")
            self._transaction = True

    def commit(self):
        with self._lock:
            if self._transaction:
                self._connection.execute("RELEASE SAVEPOINT script_results")
                self._transaction = False

    def rollback(self):
        with self._lock:
            if self._transaction:
                self._connection.execute("ROLLBACK TO SAVEPOINT script_results")
                self._connection.execute("RELEASE SAVEPOINT script_results")
                self._transaction = False

    def _record(self, dataset_id):
        record = self._connection.execute("SELECT envelope,row_count FROM datasets_v2 WHERE project_id=? AND id=?", (self.project_id, dataset_id)).fetchone()
        if record is None:
            raise KeyError(f"No result dataset '{dataset_id}'.")
        envelope = json.loads(record[0])
        if envelope.get("projectId", "default") != self.project_id:
            raise KeyError(f"No result dataset '{dataset_id}' in this project.")
        envelope["result"].update(datasetId=dataset_id, rowCount=record[1], rows=[], rowOutcomes=[])
        envelope["result"].setdefault("contentRevision", 0)
        return envelope

    def get(self, dataset_id, *, preview_limit=0):
        with self._lock:
            envelope = self._record(dataset_id)
            if preview_limit:
                page = self.page(dataset_id, limit=preview_limit)
                envelope["result"].update(rows=page["rows"], rowOutcomes=page["rowOutcomes"])
            return envelope

    def list(self, *, project_id=None, preview_limit=0):
        with self._lock:
            project_id = self.project_id if project_id is None else project_id
            if project_id != self.project_id:
                raise ValueError("Result history can only be read for the active project.")
            identifiers = [row[0] for row in self._connection.execute(
                "SELECT id FROM datasets_v2 WHERE project_id=? ORDER BY ordinal DESC, id", (project_id,))]
            entries = [self.get(identifier, preview_limit=preview_limit) for identifier in identifiers]
            return entries

    def names(self):
        with self._lock:
            return {row[0] for row in self._connection.execute(
                "SELECT json_extract(envelope,'$.name') FROM datasets_v2 WHERE project_id=?", (self.project_id,))}

    def _name_exists(self, name, except_id=None):
        return self._connection.execute(
            "SELECT 1 FROM datasets_v2 WHERE project_id=? AND json_extract(envelope,'$.name')=? AND id!=? LIMIT 1",
            (self.project_id, name, except_id or ""),
        ).fetchone() is not None

    def create(self, envelope):
        """Create one dataset and optionally import rows from an older client."""
        envelope = copy.deepcopy(envelope)
        identifier = envelope.setdefault("id", str(uuid.uuid4()))
        if not isinstance(identifier, str) or not identifier or len(identifier) > 512:
            raise ValueError("A result dataset needs a nonempty string ID.")
        name = envelope.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("A result entry name must be a nonempty string.")
        envelope.setdefault("created", int(time.time() * 1000))
        if envelope.get("projectId", self.project_id) != self.project_id:
            raise ValueError("Cannot create results in another project.")
        envelope["projectId"] = self.project_id
        result = envelope.setdefault("result", {})
        validate_columns(result.setdefault("columns", []))
        rows = result.pop("rows", [])
        outcomes = result.pop("rowOutcomes", None)
        if not isinstance(rows, list):
            raise ValueError("Result rows must be a list.")
        result.update(datasetId=identifier, rowCount=0, rows=[], contentRevision=0)
        encoded = _json(envelope)
        with self._lock:
            self._connection.execute("SAVEPOINT create_dataset")
            try:
                if self._name_exists(name):
                    raise ValueError(f"Entry '{name}' already exists.")
                ordinal = self._connection.execute("SELECT COALESCE(MAX(ordinal),0)+1 FROM datasets_v2").fetchone()[0]
                self._connection.execute("INSERT INTO datasets_v2(project_id,id,envelope,ordinal) VALUES(?,?,?,?)", (self.project_id, identifier, encoded, ordinal))
                self.append(identifier, rows, outcomes=outcomes)
                self._connection.execute("RELEASE SAVEPOINT create_dataset")
            except Exception:
                self._connection.execute("ROLLBACK TO SAVEPOINT create_dataset")
                self._connection.execute("RELEASE SAVEPOINT create_dataset")
                raise
            return self._record(identifier)

    def append(self, dataset_id, rows: Iterable[dict], *, outcomes=None):
        """Append values and their provenance atomically, with matching cardinality."""
        outcome_iterator = iter(outcomes) if outcomes is not None else None
        missing = object()
        with self._lock:
            envelope = self._record(dataset_id)
            columns = envelope["result"]["columns"]
            start = envelope["result"]["rowCount"]
            self._connection.execute("SAVEPOINT append_rows")
            try:
                count = 0
                for count, row in enumerate(rows, 1):
                    if not isinstance(row, dict):
                        raise ValueError("A result row must be a mapping of column names to values.")
                    clean = {name: plain_cell(row.get(name, "")) for name in columns}
                    self._connection.execute("INSERT INTO result_rows_v2 VALUES(?,?,?,?)", (self.project_id, dataset_id, start + count - 1, _json(clean)))
                    outcome = next(outcome_iterator, missing) if outcome_iterator is not None else None
                    if outcome is missing:
                        raise ValueError("Result rows and outcomes must have the same length.")
                    if outcome is not None:
                        self._connection.execute("INSERT INTO result_outcomes_v1 VALUES(?,?,?,?)", (self.project_id, dataset_id, start + count - 1, _json(row_outcome(outcome))))
                if outcome_iterator is not None and next(outcome_iterator, missing) is not missing:
                    raise ValueError("Result rows and outcomes must have the same length.")
                self._connection.execute("UPDATE datasets_v2 SET row_count=? WHERE project_id=? AND id=?", (start + count, self.project_id, dataset_id))
                self._connection.execute("RELEASE SAVEPOINT append_rows")
            except Exception:
                self._connection.execute("ROLLBACK TO SAVEPOINT append_rows")
                self._connection.execute("RELEASE SAVEPOINT append_rows")
                raise
            return self._record(dataset_id)

    def append_records(self, dataset_id, records):
        # append consumes a value and outcome together, keeping tee's buffer bounded.
        values, outcomes = tee(records)
        return self.append(dataset_id, (item["values"] for item in values),
                           outcomes=(item["outcome"] for item in outcomes))

    def replace_rows(self, dataset_id, columns, rows: Iterable[dict], *, outcomes=None):
        validate_columns(columns)
        with self._lock:
            self._connection.execute("SAVEPOINT replace_rows")
            try:
                self._connection.execute("DELETE FROM result_rows_v2 WHERE project_id=? AND dataset_id=?", (self.project_id, dataset_id))
                self._connection.execute("UPDATE datasets_v2 SET row_count=0 WHERE project_id=? AND id=?", (self.project_id, dataset_id))
                self.finalize(dataset_id, {"columns": columns})
                self.append(dataset_id, rows, outcomes=outcomes)
                envelope = self._record(dataset_id)
                envelope["result"]["contentRevision"] += 1
                self._connection.execute("UPDATE datasets_v2 SET envelope=? WHERE project_id=? AND id=?", (_json(envelope), self.project_id, dataset_id))
                self._connection.execute("RELEASE SAVEPOINT replace_rows")
            except Exception:
                self._connection.execute("ROLLBACK TO SAVEPOINT replace_rows")
                self._connection.execute("RELEASE SAVEPOINT replace_rows")
                raise

    def finalize(self, dataset_id, result_updates):
        with self._lock:
            envelope = self._record(dataset_id)
            old_columns = envelope["result"]["columns"]
            updates = {key: value for key, value in result_updates.items() if key not in ("datasetId", "rowCount", "rows", "rowOutcomes", "contentRevision")}
            if "columns" in updates:
                validate_columns(updates["columns"])
                if envelope["result"]["rowCount"] and updates["columns"] != old_columns:
                    raise ValueError("Use replace_rows when changing the columns of a populated result.")
            envelope["result"].update(updates)
            self._connection.execute("UPDATE datasets_v2 SET envelope=? WHERE project_id=? AND id=?", (_json(envelope), self.project_id, dataset_id))
            return self._record(dataset_id)

    def update_metadata(self, dataset_id, updates):
        with self._lock:
            envelope = self._record(dataset_id)
            envelope.update({key: copy.deepcopy(value) for key, value in updates.items() if key not in ("id", "result", "projectId")})
            if not isinstance(envelope.get("name"), str) or not envelope["name"].strip():
                raise ValueError("A result entry name must be a nonempty string.")
            if self._name_exists(envelope["name"], except_id=dataset_id):
                raise ValueError(f"Entry '{envelope['name']}' already exists.")
            self._connection.execute("UPDATE datasets_v2 SET envelope=? WHERE project_id=? AND id=?", (_json(envelope), self.project_id, dataset_id))
            return self._record(dataset_id)

    def rename(self, dataset_id, name):
        return self.update_metadata(dataset_id, {"name": name})

    def update_columns(self, dataset_id, columns):
        validate_columns(columns)
        available = self.get(dataset_id)["result"]["columns"]
        if any(name not in available for name in columns):
            raise ValueError("Visible columns must belong to this result.")
        return self.update_metadata(dataset_id, {"visibleColumns": columns})

    def delete(self, dataset_id):
        with self._lock:
            self._record(dataset_id)
            self._connection.execute("DELETE FROM datasets_v2 WHERE project_id=? AND id=?", (self.project_id, dataset_id))

    def _selection(self, dataset_id, columns, sort):
        envelope = self._record(dataset_id)
        available = envelope["result"]["columns"]
        if columns is None:
            columns = available
        validate_columns(columns)
        if any(name not in available for name in columns):
            raise ValueError("Requested columns must belong to this result.")
        order, parameters = "row_index ASC", []
        if sort:
            column = sort.get("column")
            direction = {"ascending": "asc", "descending": "desc"}.get(sort.get("direction"), sort.get("direction", "asc"))
            if column not in available or direction not in ("asc", "desc"):
                raise ValueError("Sort needs a result column and an asc or desc direction.")
            # The JSON path is a bound value, never executable SQL.
            order = "json_extract(payload, ?) " + direction.upper() + ", row_index ASC"
            parameters = ["$." + json.dumps(column)]
        return envelope, list(columns), order, parameters

    def page(self, dataset_id, offset=0, limit=200, columns=None, sort=None):
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise ValueError("Result page offset must be a nonnegative integer.")
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_PAGE_SIZE:
            raise ValueError(f"Result page size must be between 1 and {MAX_PAGE_SIZE}.")
        with self._lock:
            envelope, columns, order, parameters = self._selection(dataset_id, columns, sort)
            records = self._connection.execute(
                f"SELECT row_index,payload,(SELECT outcome FROM result_outcomes_v1 a WHERE a.project_id=r.project_id AND a.dataset_id=r.dataset_id AND a.row_index=r.row_index) FROM result_rows_v2 r WHERE project_id=? AND dataset_id=? ORDER BY {order} LIMIT ? OFFSET ?",
                [self.project_id, dataset_id, *parameters, limit, offset],
            )
            indices, rows, outcomes = [], [], []
            for index, payload, outcome in records:
                row = json.loads(payload)
                indices.append(index)
                rows.append({name: row.get(name, "") for name in columns})
                outcomes.append(row_outcome(json.loads(outcome) if outcome else None))
            return {"datasetId": dataset_id, "columns": columns, "rows": rows, "rowOutcomes": outcomes, "contentRevision": envelope["result"]["contentRevision"], "indices": indices, "rowCount": envelope["result"]["rowCount"], "offset": offset}

    def iter_rows(self, dataset_id, *, columns=None, sort=None, batch_size=500):
        """Explicit bulk consumers iterate bounded pages (CSV, Python arrays)."""
        for record in self.iter_records(dataset_id, columns=columns, sort=sort, batch_size=batch_size):
            yield record["values"]

    def iter_records(self, dataset_id, *, columns=None, sort=None, batch_size=500):
        """Stream values and outcomes together so archives/exports cannot detach them."""
        if not isinstance(batch_size, int) or not 1 <= batch_size <= MAX_PAGE_SIZE:
            raise ValueError(f"Row batch size must be between 1 and {MAX_PAGE_SIZE}.")
        with self._lock:
            _, columns, order, parameters = self._selection(dataset_id, columns, sort)
            cursor = self._connection.execute(
                f"SELECT payload,(SELECT outcome FROM result_outcomes_v1 a WHERE a.project_id=r.project_id AND a.dataset_id=r.dataset_id AND a.row_index=r.row_index) FROM result_rows_v2 r WHERE project_id=? AND dataset_id=? ORDER BY {order}", [self.project_id, dataset_id, *parameters])
        try:
            while True:
                with self._lock:
                    batch = cursor.fetchmany(batch_size)
                if not batch:
                    return
                for payload, outcome in batch:
                    row = json.loads(payload)
                    yield {"values": {name: row.get(name, "") for name in columns}, "outcome": row_outcome(json.loads(outcome) if outcome else None)}
        finally:
            with self._lock:
                cursor.close()

    def export_csv(self, dataset_id, path, columns=None, sort=None):
        """Stream all selected rows to a sibling temp file, then atomically save."""
        with self._lock:
            _, columns, _, _ = self._selection(dataset_id, columns, sort)
        status_columns = []
        for base in ("_pies_status", "_pies_residual", "_pies_message"):
            name, suffix = base, 1
            while name in columns or name in status_columns:
                name = f"{base}_{suffix}"
                suffix += 1
            status_columns.append(name)
        destination = Path(path).expanduser().resolve()
        if not destination.parent.is_dir():
            raise ValueError("Choose an existing folder for the CSV file.")
        descriptor, temporary = tempfile.mkstemp(prefix=f".{destination.name}.", suffix=".tmp", dir=destination.parent)
        count = 0
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8", newline="") as stream:
                writer = csv.DictWriter(stream, fieldnames=[*columns, *status_columns])
                writer.writeheader()
                for record in self.iter_records(dataset_id, columns=columns, sort=sort):
                    outcome = record["outcome"]
                    writer.writerow({**record["values"], **dict(zip(status_columns, (outcome["status"], outcome.get("residualNorm", ""), outcome.get("message", ""))))})
                    count += 1
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, destination)
        finally:
            Path(temporary).unlink(missing_ok=True)
        return {"path": str(destination), "rowCount": count}

    def import_history(self, history):
        """Replace history from a legacy client. Metadata-only entries retain rows."""
        if not isinstance(history, list):
            raise ValueError("Result history must be a list.")
        identifiers = [entry.get("id") for entry in history]
        names = [entry.get("name") for entry in history]
        if any(not isinstance(value, str) or not value for value in identifiers) or len(set(identifiers)) != len(identifiers):
            raise ValueError("Result entries must have unique IDs; use Results.create_entry() to create an independent copy.")
        if any(not isinstance(value, str) or not value.strip() for value in names) or len(set(names)) != len(names):
            raise ValueError("Result entry names must be unique nonempty strings.")
        with self._lock:
            self._connection.execute("SAVEPOINT import_history")
            try:
                existing = {entry["id"] for entry in self.list()}
                for identifier in existing - set(identifiers):
                    self.delete(identifier)
                for envelope in reversed(history):
                    identifier = envelope["id"]
                    result = envelope.get("result", {})
                    if identifier in existing:
                        self.update_metadata(identifier, envelope)
                        if not result.get("datasetId"):
                            self.replace_rows(identifier, result.get("columns", []), result.get("rows", []), outcomes=result.get("rowOutcomes"))
                        self.finalize(identifier, result)
                    else:
                        if result.get("datasetId") and result.get("rowCount", 0) > len(result.get("rows", [])):
                            raise ValueError("A missing dataset cannot be restored from a partial row preview.")
                        self.create(envelope)
                self._connection.execute("RELEASE SAVEPOINT import_history")
            except Exception:
                self._connection.execute("ROLLBACK TO SAVEPOINT import_history")
                self._connection.execute("RELEASE SAVEPOINT import_history")
                raise
