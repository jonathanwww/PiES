"""Validated JSON-lines workers with separate static-analysis and execution modes.

Solves run in a thread so cancellation, progress and dataset page reads remain
available while SciPy works. Executable edits and destructive history operations
are serialized by the session. Project loads restore data, never execute code.
"""
from __future__ import annotations

import json
import os
import sys
import threading

from .validation import validate_document, validate_solve_request


DOCUMENT_METHODS = {"analyze", "solve", "previewSweep"}
IDLE_METHODS = {"saveProject", "loadProject", "renameResult", "deleteResult"}


def invalid_constant(value):
    raise ValueError(f"Non-finite JSON number {value} is not supported.")


def validate_request(message, runtime):
    if not isinstance(message, dict):
        raise ValueError("A request must be an object.")
    method = message.get("method")
    if not isinstance(method, str):
        raise ValueError("A request method must be text.")
    params = message.get("params", {})
    if not isinstance(params, dict):
        raise ValueError("Request parameters must be an object.")
    if method in DOCUMENT_METHODS:
        params = validate_document(params)
    if method in ("updateNamespace", "runScript"):
        if not isinstance(params.get("code"), str):
            raise ValueError("Python source code must be text.")
        if method == "runScript" and params.get("document") is not None:
            params = {**params, "document": validate_document(params["document"])}
    document = (params.get("document") or {}) if method == "runScript" else params
    if method in ("solve", "previewSweep", "runScript") and document.get("projectId", runtime.project_id) != runtime.project_id:
        raise ValueError("The worksheet does not belong to the active project session.")
    if method == "solve":
        params = validate_solve_request(params)
    if method in IDLE_METHODS and runtime.busy:
        raise ValueError("Stop the calculation before changing result history or saving/opening a project.")
    if method == "saveProject":
        manifest = params.get("manifest")
        if not isinstance(manifest, dict) or manifest.get("projectId") != runtime.result_store.project_id:
            raise ValueError("Project identity does not match the active session.")
    return method, params


def analysis_main() -> None:
    """Static checks need neither an executable namespace nor a result database."""
    from .analysis import Analyzer

    analyzer = Analyzer()
    for line in sys.stdin:
        message = None
        try:
            message = json.loads(line, parse_constant=invalid_constant)
            if not isinstance(message, dict) or not isinstance(message.get("params", {}), dict):
                raise ValueError("An analysis request must contain an object and object parameters.")
            params = message.get("params", {})
            if message.get("method") == "analyze":
                result = analyzer.analyze(validate_document(params))
            elif message.get("method") == "configureNamespace":
                symbols = params.get("symbols", [])
                if not isinstance(symbols, list):
                    raise ValueError("Namespace symbols must be a list.")
                analyzer.configure_namespace(symbols)
                result = {"ready": True}
            else:
                raise ValueError("The analysis worker supports only static analysis and symbol configuration.")
            response = {"id": message.get("id"), "result": result}
        except Exception as error:
            response = {"id": message.get("id") if isinstance(message, dict) else None,
                        "error": {"message": f"{type(error).__name__}: {error}"}}
        sys.stdout.write(json.dumps(response, allow_nan=False) + "\n")
        sys.stdout.flush()


def main() -> None:
    if os.getenv("PIES_WORKER_MODE") == "analysis":
        analysis_main()
        return
    from .runtime import Runtime
    from .project import ProjectStore

    protocol_output = sys.stdout
    writer_lock = threading.Lock()
    runtime = Runtime(project_id=os.getenv("PIES_PROJECT_ID", "default"))
    projects = ProjectStore(runtime.result_store)
    workers = []

    def write(response):
        with writer_lock:
            protocol_output.write(json.dumps(response, allow_nan=False) + "\n")
            protocol_output.flush()

    def load_project(params):
        manifest = projects.load(params["path"])["manifest"]
        runtime.select_project(manifest["projectId"])
        return manifest

    methods = {
        "analyze": runtime.analyze,
        "configureNamespace": runtime.configure_namespace,
        "updateNamespace": runtime.update_namespace,
        "runScript": runtime.run_script,
        "previewSweep": runtime.preview_sweep,
        "listResults": lambda params: runtime.result_store.list(),
        "resultPage": lambda params: runtime.result_store.page(params["datasetId"], offset=params.get("offset", 0), limit=params.get("limit", 200), columns=params.get("columns"), sort=params.get("sort")),
        "renameResult": lambda params: runtime.result_store.rename(params["datasetId"], params["name"]),
        "deleteResult": lambda params: runtime.result_store.delete(params["datasetId"]),
        "setResultColumns": lambda params: runtime.result_store.update_columns(params["datasetId"], params["columns"]),
        "exportResult": lambda params: runtime.result_store.export_csv(params["datasetId"], params["path"], columns=params.get("columns")),
        "saveProject": lambda params: projects.save(params["path"], params["manifest"]),
        "loadProject": load_project,
        "cancel": lambda params: runtime.cancel(),
        "health": lambda params: runtime.health(),
    }

    def dispatch(message, *, reserved=False):
        request_id = message.get("id")
        started = False
        try:
            method, params = validate_request(message, runtime)
            if method == "solve":
                started = True
                result = runtime.solve(params, reserved=reserved, on_event=lambda event: write({"event": event}))
            elif method in methods:
                result = methods[method](params)
            else:
                raise ValueError(f"Unknown method: {method}")
            write({"id": request_id, "result": result})
        except Exception as error:
            if reserved and not started:
                with runtime._state_lock:
                    runtime.busy = False
            write({"id": request_id, "error": {"message": f"{type(error).__name__}: {error}"}})

    try:
        for line in sys.stdin:
            message = None
            reserved = False
            try:
                message = json.loads(line, parse_constant=invalid_constant)
                method, _ = validate_request(message, runtime)
                if method == "solve":
                    runtime.begin_solve()
                    reserved = True
                    worker = threading.Thread(target=dispatch, args=(message,), kwargs={"reserved": True}, daemon=False)
                    worker.start()
                    workers = [thread for thread in workers if thread.is_alive()] + [worker]
                else:
                    dispatch(message)
            except Exception as error:
                if reserved:
                    with runtime._state_lock:
                        runtime.busy = False
                write({"id": message.get("id") if isinstance(message, dict) else None,
                       "error": {"message": f"{type(error).__name__}: {error}"}})
    finally:
        for worker in workers:
            worker.join()
        runtime.result_store.close()


if __name__ == "__main__":
    main()
