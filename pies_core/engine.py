"""Versioned public, headless PiES API.

Only plain request/response dictionaries cross this boundary. Service classes and
legacy scripting facades remain implementation details. An Engine is one project
session; use separate instances for independent projects. Calls are synchronous;
job events and cancel() support a caller-managed worker thread/process.
Python execution is serialized across threads in one process to protect captured
stdout/stderr. Use separate processes for concurrent independent calculations.
"""
from __future__ import annotations
from copy import deepcopy
from .runtime import Runtime
from .project import ProjectStore
from .validation import validate_document, validate_solve_request

API_VERSION = 1


class Engine:
    api_version = API_VERSION

    def __init__(self, *, result_store=None, project_id=None):
        self._runtime = Runtime(result_store=result_store, project_id=project_id)
        self._owns_store = result_store is None

    def analyze(self, document):
        """Analyze a snapshot without executing worksheet or namespace code."""
        return deepcopy(self._runtime.analyze(self._document(document)))

    def solve(self, document, *, on_event=None, **settings):
        """Solve a snapshot; replies contain at most 100 preview rows.

        Use list_results()/result_page() to retrieve any persisted dataset.
        on_event receives detached progress, block-status and row snapshots.
        """
        request = validate_solve_request(self._document({**self._document(document), **settings}))
        listener = (lambda event: on_event(deepcopy(event))) if on_event is not None else None
        return deepcopy(self._runtime.solve(request, on_event=listener))

    def update_namespace(self, code):
        return deepcopy(self._runtime.update_namespace({"code": code}))

    def run_script(self, code, *, document=None):
        request = {"code": code}
        if document is not None:
            request["document"] = self._document(document)
        return deepcopy(self._runtime.run_script(request))

    def preview_sweep(self, document):
        """Explicitly execute parameters to count dynamic sweeps."""
        return deepcopy(self._runtime.preview_sweep(self._document(document)))

    def cancel(self):
        return self._runtime.cancel()

    def list_results(self):
        return self._runtime.result_store.list(preview_limit=0)

    def result_page(self, dataset_id, *, offset=0, limit=100, columns=None, sort=None):
        return self._runtime.result_store.page(dataset_id, offset=offset, limit=limit, columns=columns, sort=sort)

    def rename_result(self, dataset_id, name):
        with self._runtime._state_lock:
            self._runtime._require_idle()
            return self._runtime.result_store.rename(dataset_id, name)

    def delete_result(self, dataset_id):
        with self._runtime._state_lock:
            self._runtime._require_idle()
            return self._runtime.result_store.delete(dataset_id)

    def set_result_columns(self, dataset_id, columns):
        return self._runtime.result_store.update_columns(dataset_id, columns)

    def export_result_csv(self, dataset_id, path, *, columns=None, sort=None):
        return self._runtime.result_store.export_csv(dataset_id, path, columns=columns, sort=sort)

    def save_project(self, path, manifest):
        with self._runtime._state_lock:
            self._runtime._require_idle()
            return ProjectStore(self._runtime.result_store).save(path, manifest)

    def load_project(self, path):
        with self._runtime._state_lock:
            self._runtime._require_idle()
            loaded = ProjectStore(self._runtime.result_store).load(path)
            self._runtime.select_project(loaded["manifest"]["projectId"])
            return loaded["manifest"]

    def close(self):
        if self._owns_store:
            self._runtime.result_store.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _document(self, document):
        request = {"text": document} if isinstance(document, str) else deepcopy(document)
        request = validate_document(request, default_uri="untitled:pies", default_version=0)
        if request.get("projectId", self._runtime.project_id) != self._runtime.project_id:
            raise ValueError("Document belongs to a different project session.")
        return request
