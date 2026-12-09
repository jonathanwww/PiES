"""Explicit Python execution and sparse numerical solving for the PiES service."""

from __future__ import annotations

import io
import os
import sys
import threading

from .analysis import Analyzer
from .compatibility import EquationSystemFacade, MetadataObject
from .grid import ParameterService
from .jobs import JobEvents, SolveCancelled
from .namespace import NamespaceService, capture_output, execution_lock, scientific_namespace
from .results import ResultService
from .solving import SolverService
from .storage import ResultStore


class Runtime:
    def __init__(self, result_store=None, project_id=None) -> None:
        if result_store is not None:
            if project_id is not None and project_id != result_store.project_id:
                raise ValueError("The requested project must match the supplied result store's project.")
            project_id = result_store.project_id
        elif project_id is None:
            project_id = "default"
        self.project_id = project_id
        self.analyzer = Analyzer()
        self.namespace_service = NamespaceService()
        self.parameter_service = ParameterService()
        self.solver_service = SolverService(self.parameter_service)
        self.namespace = scientific_namespace()
        self._current_request = {"uri": "untitled:pies", "version": 0, "text": ""}
        self.result_store = result_store if result_store is not None else ResultStore(os.getenv("PIES_RESULT_STORE"), project_id=project_id)
        self.result_service = ResultService(self.result_store)
        self._script_results = None
        self.eqsys = EquationSystemFacade(self)
        self._metadata_by_uri: dict[str, dict[str, dict]] = {}
        self._unit_metadata_by_uri: dict[str, dict[str, dict]] = {}
        self._active_uri: str | None = None
        self.cancel_event = threading.Event()
        self._state_lock = threading.RLock()
        self.busy = False
        self._sync_symbols()

    def select_project(self, project_id: str) -> None:
        """Reset executable session state when opening a different project.

        Project archives contain source text only. Restoring source never executes
        a namespace or script as a side effect of opening a project.
        """
        with self._state_lock:
            self._require_idle()
            self.project_id = project_id
            self.result_store.project_id = project_id
            self.analyzer = Analyzer()
            self.namespace = scientific_namespace()
            self._current_request = {"uri": "untitled:pies", "version": 0, "text": ""}
            self._metadata_by_uri.clear()
            self._unit_metadata_by_uri.clear()
            self._active_uri = None
            self.eqsys = EquationSystemFacade(self)
            self.result_service = ResultService(self.result_store)
            self._script_results = None
            self.cancel_event.clear()
            self._sync_symbols()

    @property
    def results(self):
        """Construct the mutable compatibility view only for explicit scripting."""
        if self._script_results is None:
            from .compatibility import ResultsFacade
            self._script_results = ResultsFacade(self, self.result_service)
        return self._script_results

    def symbols(self) -> list[dict]:
        return self.namespace_service.symbols(self.namespace)

    def _sync_symbols(self) -> list[dict]:
        symbols = self.symbols()
        self.analyzer.configure_namespace(symbols)
        return symbols

    def configure_namespace(self, params: dict) -> dict:
        with self._state_lock:
            self._require_idle()
            self.analyzer.configure_namespace(params.get("symbols", []))
            return {"ready": True}

    def analyze(self, request: dict) -> dict:
        with self._state_lock:
            self._require_idle()
            request = self._with_metadata(request)
            document = self.analyzer.document(request)
            self._activate_document(request, document)
            return document.analysis

    def _remember_metadata(self) -> None:
        if self._active_uri is not None:
            stored = self._metadata_by_uri.setdefault(self._active_uri, {})
            stored.update(self._variable_metadata())
            unit_metadata = self._unit_metadata_by_uri.setdefault(self._active_uri, {"parameters": {}, "functions": {}})
            for kind in ("parameters", "functions"):
                unit_metadata[kind].update({name: {"unit": str(value.get("unit") or "")} for name, value in getattr(self.eqsys, kind).items()})

    def _variable_metadata(self) -> dict:
        return {name: {key: value[key] for key in ("name", "initial", "lower", "upper", "unit") if key in value}
                for name, value in self.eqsys.variables.items()}

    def _activate_document(self, request: dict, document) -> None:
        """Replace the script-facing snapshot, retaining metadata only by URI."""
        self._active_uri = request.get("uri", "untitled:pies")
        self._current_request = dict(request)
        self._metadata_by_uri[self._active_uri] = {name: dict(value) for name, value in request["variables"].items()}
        self._unit_metadata_by_uri[self._active_uri] = {kind: {name: dict(value) for name, value in request.get(kind, {}).items()} for kind in ("parameters", "functions")}
        self.eqsys._load(request, document)
        self._remember_metadata()

    def _with_metadata(self, request: dict) -> dict:
        self._remember_metadata()
        uri = request.get("uri", "untitled:pies")
        merged = {name: dict(value) for name, value in self._metadata_by_uri.get(uri, {}).items()}
        for name, value in (request.get("variables") or {}).items():
            merged.setdefault(name, {}).update(value)
        units = {}
        for kind in ("parameters", "functions"):
            units[kind] = {name: dict(value) for name, value in self._unit_metadata_by_uri.get(uri, {}).get(kind, {}).items()}
            for name, value in (request.get(kind) or {}).items():
                units[kind].setdefault(name, {}).update(value)
        return {**request, "variables": merged, **units}

    def _refresh_current_document(self) -> None:
        # Do not reapply the old request's metadata over changes from scripts.
        request = {key: value for key, value in self._current_request.items() if key not in ("variables", "parameters", "functions")}
        request = self._with_metadata(request)
        self._sync_symbols()
        self._activate_document(request, self.analyzer.document(request))

    def _replace_document_text(self, text: str) -> None:
        self._current_request = {**self._current_request, "text": text}
        self._refresh_current_document()

    def _repair_script_metadata(self, previous: dict) -> list[str]:
        """Contain invalid raw-dictionary edits so they cannot break JSON replies."""
        errors = []
        for kind in ("variables", "functions"):
            collection = getattr(self.eqsys, kind)
            if not isinstance(collection, dict):
                collection = {name: MetadataObject(value, self.eqsys) for name, value in previous[kind].items()}
                setattr(self.eqsys, kind, collection)
                errors.append(f"Invalid EqSys.{kind} replacement was discarded.")
            for name, value in list(collection.items()):
                defaults = ({"name": name, "initial": 1.0, "lower": None, "upper": None, "unit": ""}
                            if kind == "variables" else {"name": name, "unit": ""})
                try:
                    if not isinstance(name, str) or not isinstance(value, dict):
                        raise ValueError("expected named metadata records")
                    clean = MetadataObject(defaults, self.eqsys)
                    clean.update({key: value[key] for key in defaults if key in value})
                    # Keep Python-only extension attributes in memory. Wire
                    # output projects just the declared metadata fields.
                    if isinstance(value, MetadataObject):
                        dict.update(value, clean)
                    else:
                        collection[name] = MetadataObject({**value, **clean}, self.eqsys)
                except (TypeError, ValueError, OverflowError) as error:
                    if not isinstance(name, str):
                        del collection[name]
                    else:
                        collection[name] = MetadataObject(previous[kind].get(name, defaults), self.eqsys)
                    errors.append(f"Invalid {kind} metadata for '{name}' was discarded: {error}.")
        return errors

    def _require_idle(self) -> None:
        if self.busy:
            raise RuntimeError("A solve is running. Stop it before changing the namespace or running a script.")

    def update_namespace(self, params: dict) -> dict:
        self._require_idle()
        with execution_lock, self._state_lock:
            self._require_idle()
            candidate, response = self.namespace_service.update(params.get("code", ""))
            # Namespace updates are atomic: retain the old working one on failure.
            if "error" not in response:
                self.namespace = candidate
            return {**response, "symbols": self._sync_symbols()}

    def run_script(self, params: dict) -> dict:
        self._require_idle()
        # Acquire the process execution gate before an instance lock so nested
        # calls cannot deadlock against another session waiting to capture output.
        with execution_lock, self._state_lock:
            self._require_idle()
            self.cancel_event.clear()
            if "document" in params and params["document"] is not None:
                if not isinstance(params["document"], dict):
                    raise ValueError("The script document must be an analysis request.")
                request = self._with_metadata(params["document"])
                self._activate_document(request, self.analyzer.document(request))
            if "results" in params:
                self.results.import_history(params["results"])
            original_text = self.eqsys.text
            original_metadata = {kind: {name: dict(value) for name, value in getattr(self.eqsys, kind).items()} for kind in ("variables", "functions")}
            output = io.StringIO()
            error = None
            with capture_output(output):
                try:
                    with self.results.transaction():
                        executed = self.namespace_service.script(params.get("code", ""), self.namespace, self.eqsys, self.results)
                        output.write(executed["output"])
                        if "error" in executed:
                            error = "Script stopped; changes made before the error were retained.\n" + executed["error"]
                        repair_errors = self.namespace_service.repair(self.namespace)
                        repair_errors.extend(self._repair_script_metadata(original_metadata))
                        if repair_errors:
                            error = (error + "\n" if error else "") + " ".join(repair_errors) + " Other script changes were retained."
                        self._remember_metadata()
                        self._refresh_current_document()
                        response = self._script_response(original_text)
                except Exception as history_error:
                    error = (error + "\n" if error else "") + f"Result edits were discarded because script changes could not be finalized: {history_error}. Other script changes were retained."
                    response = self._script_response(original_text)
            response.update(output=output.getvalue(), results=self.results.export_history(preview_limit=100 if "results" in params else 0))
            if error:
                response["error"] = error
            return response

    def _script_response(self, original_text):
        response = {"symbols": self._sync_symbols(), "variables": self._variable_metadata(),
                    "parameters": {name: {"unit": value.get("unit", "")} for name, value in self.eqsys.parameters.items()},
                    "functions": {name: {"unit": value.get("unit", "")} for name, value in self.eqsys.functions.items()}}
        if self.eqsys.text != original_text:
            response["document"] = {"uri": self.eqsys.uri, "version": self.eqsys.version, "text": self.eqsys.text,
                                    "syntax": self._current_request.get("syntax", "pies")}
        return response

    def preview_sweep(self, request: dict) -> dict:
        """Explicit execution only: evaluate parameter values to count runs.

        Hosts must apply the same trust/timeout boundary as Script and Solve.
        Ordinary analysis uses a separate, strictly static preview.
        """
        self._require_idle()
        with execution_lock, self._state_lock:
            self._require_idle()
            self.cancel_event.clear()
            request = self._with_metadata(request)
            document = self.analyzer.document(request)
            errors = [item["message"] for item in document.analysis["diagnostics"] if item["severity"] == "error"]
            if errors:
                raise ValueError("Fix document errors before previewing: " + "; ".join(errors[:5]))
            output = io.StringIO()
            with capture_output(output):
                runs = self._parameter_runs(document)
            return {"count": len(runs), "exact": True, "output": output.getvalue(),
                    "uri": request.get("uri", "untitled:pies"), "version": request.get("version", 0)}

    def begin_solve(self) -> None:
        with self._state_lock:
            self._require_idle()
            self.cancel_event.clear()
            self.busy = True

    def cancel(self) -> dict:
        self.cancel_event.set()
        return {"cancelled": True}

    def _check_cancelled(self) -> None:
        if self.cancel_event.is_set():
            raise SolveCancelled("Solve cancelled.")

    def solve(self, request: dict, *, reserved: bool = False, on_event=None) -> dict:
        if not reserved:
            self.begin_solve()
        output = io.StringIO()
        dataset = self.result_service.begin_solve(request)
        result = dataset.result
        def forward(event):
            if event["kind"] == "blocks" and dataset.dataset_id is None:
                event["dataset"] = dataset.start()
            if dataset.dataset_id is not None:
                event["datasetId"] = dataset.dataset_id
            if on_event:
                on_event(event)
        events = JobEvents(request, forward)
        try:
            with capture_output(output):
                events.emit("progress", phase="preparing", run=0, block=0)
                self._solve(request, result, events, dataset.append)
        except SolveCancelled:
            result.update(success=False, message="Solve cancelled; namespace and completed grid rows were preserved.")
        except Exception as error:
            result.update(success=False, message=f"{type(error).__name__}: {error}")
        finally:
            try:
                dataset.finish(elapsed_ms=events.elapsed_ms, output=output.getvalue())
            finally:
                with self._state_lock:
                    self.busy = False
        return result

    def _parameter_runs(self, document, limit: int = 10000, *, grid_only: bool = False):
        # Compatibility adapter for EqSys.grid; all evaluation lives in one service.
        return self.parameter_service.runs(document, self.namespace, self._check_cancelled, limit, grid_only=grid_only)

    def _solve(self, request: dict, result: dict, events, append_row) -> None:
        self._check_cancelled()
        request = self._with_metadata(request)
        document = self.analyzer.document(request)
        self._activate_document(request, document)
        errors = [item["message"] for item in document.analysis["diagnostics"] if item["severity"] == "error"]
        if errors:
            raise ValueError("Fix document errors before solving: " + "; ".join(errors[:5]))
        if not document.equations:
            raise ValueError("The document has no equations.")
        self.solver_service.solve(document, self.namespace, request, result, self._check_cancelled, events, append_row)

    def health(self) -> dict:
        import scipy
        import numpy

        return {"python": sys.version.split()[0], "ready": True, "numpy": numpy.__version__, "scipy": scipy.__version__, "busy": self.busy}
