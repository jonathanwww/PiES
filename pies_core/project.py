"""Portable, data-only PiES projects with atomic writes and bounded row import.

The archive contains JSON and JSON-lines, never executable Python objects or a
pickled session. Loading restores source text; executing that text is a separate
explicit operation performed by the application's execution service.
"""

from __future__ import annotations

import copy
import json
import math
import os
import tempfile
import uuid
import zipfile
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

from .storage import ResultStore, _json, validate_columns


MAX_MANIFEST_BYTES = 64 * 1024 * 1024
MAX_ARCHIVE_BYTES = 8 * 1024 * 1024 * 1024
MAX_ROW_BYTES = 8 * 1024 * 1024


def _text(value, field):
    if not isinstance(value, str):
        raise ValueError(f"Project {field} must be text.")


def validate_manifest(value):
    if not isinstance(value, dict) or value.get("schemaVersion") != 1:
        raise ValueError("Unsupported PiES project format; expected schemaVersion 1.")
    manifest = copy.deepcopy(value)
    for key in ("projectId", "name", "namespaceCode", "scriptCode"):
        manifest.setdefault(key, "")
        _text(manifest[key], key)
    documents = manifest.get("documents")
    if not isinstance(documents, list) or len(documents) > 10000:
        raise ValueError("Project documents must be a list with at most 10,000 worksheets.")
    uris = set()
    for document in documents:
        if not isinstance(document, dict):
            raise ValueError("Every worksheet must be a document object.")
        for key in ("uri", "text"):
            _text(document.get(key), f"document {key}")
        if not document["uri"] or document["uri"] in uris:
            raise ValueError("Worksheet URIs must be nonempty and unique.")
        uris.add(document["uri"])
        if document.get("syntax", "pies") not in ("pies", "python"):
            raise ValueError("A worksheet syntax must be pies or python.")
        version = document.get("version", 0)
        if isinstance(version, bool) or not isinstance(version, int) or version < 0:
            raise ValueError("Worksheet versions must be nonnegative integers.")
        for kind in ("variables", "parameters", "functions"):
            objects = document.get(kind, {})
            if not isinstance(objects, dict):
                raise ValueError(f"Worksheet {kind} metadata must be an object.")
            for name, metadata in objects.items():
                if not isinstance(name, str) or not name or not isinstance(metadata, dict):
                    raise ValueError("Worksheet metadata needs named objects.")
                if "unit" in metadata and not isinstance(metadata["unit"], str):
                    raise ValueError("Object units must be text.")
                for key in ("initial", "lower", "upper"):
                    number = metadata.get(key)
                    if number is not None and (isinstance(number, bool) or not isinstance(number, (int, float)) or not math.isfinite(number)):
                        raise ValueError("Object guesses and bounds must be finite numbers or null.")
    settings = manifest.get("solverSettings", {})
    if not isinstance(settings, dict):
        raise ValueError("Solver settings must be an object.")
    if settings.get("method", "least_squares") not in ("least_squares", "newton"):
        raise ValueError("Unknown solver method in project.")
    tolerance = settings.get("tolerance", 1e-8)
    if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float)) or not 1e-14 <= tolerance <= 1:
        raise ValueError("Solver tolerance must be between 1e-14 and 1.")
    iterations = settings.get("maxIterations", 1000)
    if isinstance(iterations, bool) or not isinstance(iterations, int) or not 1 <= iterations <= 100000:
        raise ValueError("Solver iterations must be between 1 and 100,000.")
    if "blockSolving" in settings and not isinstance(settings["blockSolving"], bool):
        raise ValueError("Block solving must be true or false.")
    manifest["solverSettings"] = {"method": "least_squares", "tolerance": 1e-8, "maxIterations": 1000, "blockSolving": False, **settings}
    results = manifest.get("results", [])
    if not isinstance(results, list) or len(results) > 10000:
        raise ValueError("Project results must be a list with at most 10,000 datasets.")
    ids, names = set(), set()
    for envelope in results:
        if not isinstance(envelope, dict) or not isinstance(envelope.get("result"), dict):
            raise ValueError("Each result must contain dataset metadata.")
        identifier, name = envelope.get("id"), envelope.get("name")
        if not isinstance(identifier, str) or not identifier or identifier in ids:
            raise ValueError("Project result IDs must be unique strings.")
        if not isinstance(name, str) or not name.strip() or name in names:
            raise ValueError("Project result names must be unique nonempty strings.")
        ids.add(identifier)
        names.add(name)
        created = envelope.get("created", 0)
        if isinstance(created, bool) or not isinstance(created, (int, float)) or not math.isfinite(created) or created < 0:
            raise ValueError("Result creation times must be finite nonnegative numbers.")
        if "configuration" in envelope and (isinstance(envelope["configuration"], bool) or not isinstance(envelope["configuration"], int) or envelope["configuration"] < 0):
            raise ValueError("Result configuration versions must be nonnegative integers.")
        result = envelope["result"]
        validate_columns(result.get("columns", []))
        for field in ("uri", "message", "output"):
            if field in result:
                _text(result[field], f"result {field}")
        version = result.get("version", 0)
        if isinstance(version, bool) or not isinstance(version, int) or version < 0:
            raise ValueError("Result document versions must be nonnegative integers.")
        if "success" in result and not isinstance(result["success"], bool):
            raise ValueError("Result success must be true or false.")
        for field in ("residualNorm", "elapsedMs"):
            number = result.get(field, 0)
            if isinstance(number, bool) or not isinstance(number, (int, float)) or not math.isfinite(number) or number < 0:
                raise ValueError("Result residuals and elapsed times must be finite nonnegative numbers.")
        if not isinstance(result.get("rows", []), list):
            raise ValueError("Result row previews must be a list.")
        count = result.get("rowCount", len(result.get("rows", [])))
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise ValueError("Result row counts must be nonnegative integers.")
        result["rowCount"] = count
        if "visibleColumns" in envelope:
            validate_columns(envelope["visibleColumns"])
            if any(column not in result["columns"] for column in envelope["visibleColumns"]):
                raise ValueError("Result visible columns must belong to the dataset.")
    preferences = manifest.get("columnPreferences", {})
    if not isinstance(preferences, dict):
        raise ValueError("Result column preferences must be an object.")
    for identifier, columns in preferences.items():
        if identifier not in ids:
            raise ValueError("Column preferences refer to an unknown result.")
        validate_columns(columns)
        available = next(entry["result"]["columns"] for entry in results if entry["id"] == identifier)
        if any(column not in available for column in columns):
            raise ValueError("Column preferences contain an unknown result column.")
    selected = manifest.get("selectedResultId")
    if selected is not None and selected not in ids:
        raise ValueError("The selected result is not in this project.")
    # Reject all non-JSON values and non-finite numbers, even in extension fields.
    _json(manifest)
    return manifest


class ProjectStore:
    def __init__(self, result_store: ResultStore):
        self.results = result_store

    def save(self, path, manifest):
        manifest = copy.deepcopy(manifest)
        manifest.setdefault("schemaVersion", 1)
        manifest.setdefault("projectId", self.results.project_id)
        if manifest["projectId"] != self.results.project_id:
            raise ValueError("Only the active project can be saved.")
        # UI metadata never supplies the authoritative dataset rows.
        manifest["results"] = [self.results.get(entry["id"]) for entry in manifest.get("results", self.results.list())]
        manifest = validate_manifest(manifest)
        manifest["datasets"] = [{"id": entry["id"], "file": f"results/{index}.jsonl"} for index, entry in enumerate(manifest["results"])]
        destination = Path(path).expanduser().resolve()
        if not destination.parent.is_dir():
            raise ValueError("Choose an existing folder for the PiES project.")
        descriptor, temporary = tempfile.mkstemp(prefix=f".{destination.name}.", suffix=".tmp", dir=destination.parent)
        os.close(descriptor)
        try:
            with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("manifest.json", _json(manifest))
                for dataset in manifest["datasets"]:
                    with archive.open(dataset["file"], "w", force_zip64=True) as stream:
                        for row in self.results.iter_rows(dataset["id"]):
                            stream.write((_json(row) + "\n").encode("utf-8"))
            with open(temporary, "rb") as stream:
                os.fsync(stream.fileno())
            os.replace(temporary, destination)
        finally:
            Path(temporary).unlink(missing_ok=True)
        manifest.pop("datasets", None)
        return {"path": str(destination), "manifest": manifest}

    def load(self, path, *, project_id=None):
        """Import an archive into a fresh project; never overwrite its source files."""
        source = Path(path).expanduser().resolve()
        previous_project = self.results.project_id
        destination_project = project_id or str(uuid.uuid4())
        try:
            uuid.UUID(destination_project)
        except (ValueError, TypeError, AttributeError) as error:
            raise ValueError("Imported project IDs must be UUIDs.") from error
        with zipfile.ZipFile(source, "r") as archive:
            members = archive.infolist()
            names = [member.filename for member in members]
            if len(names) != len(set(names)) or "manifest.json" not in names:
                raise ValueError("Project archive must have one unique manifest.json.")
            manifest_info = archive.getinfo("manifest.json")
            if manifest_info.file_size > MAX_MANIFEST_BYTES or sum(member.file_size for member in members) > MAX_ARCHIVE_BYTES:
                raise ValueError("Project archive exceeds the supported size limit.")
            manifest = validate_manifest(json.loads(archive.read("manifest.json")))
            datasets = manifest.pop("datasets", None)
            if not isinstance(datasets, list) or len(datasets) != len(manifest["results"]):
                raise ValueError("Project archive is missing result data files.")
            by_id = {entry["id"]: entry for entry in manifest["results"]}
            data_files = {}
            for index, dataset in enumerate(datasets):
                if not isinstance(dataset, dict) or dataset.get("id") not in by_id:
                    raise ValueError("Project contains an unknown result data file.")
                identifier, filename = dataset["id"], dataset.get("file")
                if identifier in data_files or filename != f"results/{index}.jsonl" or filename not in names:
                    raise ValueError("Project result data paths are invalid or duplicated.")
                data_files[identifier] = filename
            if set(names) != {"manifest.json", *data_files.values()}:
                raise ValueError("Project contains unexpected files.")
            uri_map = {}
            for index, document in enumerate(manifest["documents"]):
                original_uri = document["uri"]
                filename = Path(unquote(urlparse(original_uri).path)).name or f"Worksheet-{index + 1}.pies"
                if not filename.endswith((".pies", ".pies-python")):
                    filename += ".pies-python" if document.get("syntax") == "python" else ".pies"
                document.setdefault("originalUri", original_uri)
                document["projectId"] = destination_project
                document["uri"] = uri_map[original_uri] = f"pies-project:/{destination_project}/{index}/{quote(filename, safe='')}"
            self.results.project_id = destination_project
            self.results.begin()
            imported, remap = [], {}
            try:
                for original in reversed(manifest["results"]):
                    entry = copy.deepcopy(original)
                    old_id = entry["id"]
                    entry["id"] = remap[old_id] = str(uuid.uuid4())
                    entry["projectId"] = destination_project
                    entry["result"]["projectId"] = destination_project
                    if entry["result"].get("uri") in uri_map:
                        entry["result"]["uri"] = uri_map[entry["result"]["uri"]]
                    expected_count = entry["result"]["rowCount"]
                    entry["result"].update(rows=[], rowCount=0, datasetId=entry["id"])
                    self.results.create(entry)
                    with archive.open(data_files[old_id], "r") as stream:
                        def rows():
                            while True:
                                line = stream.readline(MAX_ROW_BYTES + 1)
                                if not line:
                                    return
                                if len(line) > MAX_ROW_BYTES:
                                    raise ValueError("A project result row exceeds the supported size limit.")
                                yield json.loads(line)
                        self.results.append(entry["id"], rows())
                    stored = self.results.get(entry["id"])
                    if stored["result"]["rowCount"] != expected_count:
                        raise ValueError("A project result row count does not match its data file.")
                    imported.insert(0, stored)
                self.results.commit()
            except Exception:
                self.results.rollback()
                self.results.project_id = previous_project
                raise
        manifest["projectId"] = destination_project
        manifest["results"] = imported
        manifest["columnPreferences"] = {remap[identifier]: columns for identifier, columns in manifest.get("columnPreferences", {}).items()}
        if manifest.get("selectedResultId"):
            manifest["selectedResultId"] = remap[manifest["selectedResultId"]]
        return {"path": str(source), "manifest": manifest}
