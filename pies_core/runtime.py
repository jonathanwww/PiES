"""Explicit Python execution and sparse numerical solving for the PiES service."""

from __future__ import annotations

import contextlib
import inspect
import io
import math
import sys
import threading
import time
import traceback
from collections import deque

from .analysis import Analyzer, SCIENTIFIC_FUNCTIONS
from .compatibility import EquationSystemFacade, MetadataObject, ResultsFacade


class SolveCancelled(Exception):
    pass


def scientific_namespace() -> dict:
    import numpy as np

    namespace = {"np": np, "math": math, "pi": math.pi, "e": math.e, "inf": math.inf}
    for name in SCIENTIFIC_FUNCTIONS:
        if hasattr(np, name):
            namespace[name] = getattr(np, name)
    namespace.update({"abs": abs, "min": min, "max": max, "sum": sum, "pow": pow, "round": round,
                      "range": range, "list": list, "tuple": tuple, "float": float, "int": int,
                      "len": len, "enumerate": enumerate, "zip": zip,
                      "asin": np.arcsin, "acos": np.arccos, "atan": np.arctan, "atan2": np.arctan2})
    return namespace


class Runtime:
    def __init__(self) -> None:
        self.analyzer = Analyzer()
        self.namespace = scientific_namespace()
        self._current_request = {"uri": "untitled:pies", "version": 0, "text": ""}
        self.results = ResultsFacade(self)
        self.eqsys = EquationSystemFacade(self)
        self._metadata_by_uri: dict[str, dict[str, dict]] = {}
        self._unit_metadata_by_uri: dict[str, dict[str, dict]] = {}
        self._active_uri: str | None = None
        self.cancel_event = threading.Event()
        self._state_lock = threading.Lock()
        self.busy = False
        self._sync_symbols()

    def symbols(self) -> list[dict]:
        result = []
        for name, value in self.namespace.items():
            if name.startswith("_") or name in ("EqSys", "Results"):
                continue
            kind = "function" if callable(value) else "module" if inspect.ismodule(value) else "constant"
            item = {"name": name, "kind": kind}
            if callable(value):
                try:
                    item["signature"] = str(inspect.signature(value))
                except (TypeError, ValueError):
                    pass
            result.append(item)
        return sorted(result, key=lambda item: item["name"])

    def _sync_symbols(self) -> list[dict]:
        symbols = self.symbols()
        self.analyzer.configure_namespace(symbols)
        return symbols

    def configure_namespace(self, params: dict) -> dict:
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
        with self._state_lock:
            self._require_idle()
            output = io.StringIO()
            candidate = scientific_namespace()
            error = None
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                try:
                    exec(compile(params.get("code", ""), "<PiES namespace>", "exec"), candidate)
                except Exception:
                    error = traceback.format_exc()
            # Namespace updates are atomic: retain the old working one on failure.
            if error is None:
                self.namespace = candidate
                self.eqsys.namespace = candidate
            return {"output": output.getvalue(), "symbols": self._sync_symbols(), **({"error": error} if error else {})}

    def run_script(self, params: dict) -> dict:
        with self._state_lock:
            self._require_idle()
            self.cancel_event.clear()
            if "document" in params and params["document"] is not None:
                if not isinstance(params["document"], dict):
                    raise ValueError("The script document must be an analysis request.")
                request = self._with_metadata(params["document"])
                self._activate_document(request, self.analyzer.document(request))
            if "results" in params:
                self.results.import_history(params["results"])
            original_results = self.results.export_history()
            original_text = self.eqsys.text
            original_metadata = {kind: {name: dict(value) for name, value in getattr(self.eqsys, kind).items()} for kind in ("variables", "functions")}
            output = io.StringIO()
            error = None
            self.namespace.update({"EqSys": self.eqsys, "Results": self.results})
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                try:
                    exec(compile(params.get("code", ""), "<PiES script>", "exec"), self.namespace)
                except Exception:
                    error = "Script stopped; changes made before the error were retained.\n" + traceback.format_exc()
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                metadata_errors = self._repair_script_metadata(original_metadata)
                if metadata_errors:
                    error = (error + "\n" if error else "") + " ".join(metadata_errors) + " Other script changes were retained."
                self._remember_metadata()
                self._refresh_current_document()
            try:
                exported_results = self.results.export_history()
            except Exception as history_error:
                self.results.import_history(original_results)
                exported_results = original_results
                error = (error + "\n" if error else "") + f"Result edits were discarded because they could not be exported: {history_error}. Other script changes were retained."
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                symbols = self._sync_symbols()
            response = {"output": output.getvalue(), "symbols": symbols,
                    "variables": self._variable_metadata(),
                    "parameters": {name: {"unit": value.get("unit", "")} for name, value in self.eqsys.parameters.items()},
                    "functions": {name: {"unit": value.get("unit", "")} for name, value in self.eqsys.functions.items()},
                    "results": exported_results,
                    **({"error": error} if error else {})}
            if self.eqsys.text != original_text:
                response["document"] = {"uri": self.eqsys.uri, "version": self.eqsys.version, "text": self.eqsys.text,
                                        "syntax": self._current_request.get("syntax", "pies")}
            return response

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

    def solve(self, request: dict, *, reserved: bool = False) -> dict:
        if not reserved:
            self.begin_solve()
        started = time.perf_counter()
        output = io.StringIO()
        result = {"uri": request.get("uri", "untitled:pies"), "version": request.get("version", 0),
                  "columns": [], "rows": [], "success": False, "message": "", "residualNorm": 0.0}
        try:
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                self._solve(request, result)
        except SolveCancelled:
            result.update(success=False, message="Solve cancelled; namespace and completed grid rows were preserved.")
        except Exception as error:
            result.update(success=False, message=f"{type(error).__name__}: {error}")
        finally:
            result["elapsedMs"] = (time.perf_counter() - started) * 1000
            result["output"] = output.getvalue()
            self.results.record_solve(result)
            with self._state_lock:
                self.busy = False
        return result

    def _parameter_runs(self, document, limit: int = 10000, *, grid_only: bool = False):
        """Expand lists in dependency order, evaluating dependents per grid row."""
        import numpy as np

        parameter_names = set(document.parameters)
        dependencies = {name: set(parsed.names) & parameter_names for name, parsed in document.parameters.items()}
        dependents = {name: [] for name in parameter_names}
        degree = {name: len(deps) for name, deps in dependencies.items()}
        for name, deps in dependencies.items():
            for dep in deps:
                dependents[dep].append(name)
        queue = deque(name for name in document.parameters if degree[name] == 0)
        order = []
        while queue:
            name = queue.popleft()
            order.append(name)
            for dependent in dependents[name]:
                degree[dependent] -= 1
                if degree[dependent] == 0:
                    queue.append(dependent)
        if len(order) != len(document.parameters):
            raise ValueError("Cyclic parameter dependencies.")
        runs = [{}]
        grid_names = set()
        for name in order:
            expanded = []
            for row in runs:
                self._check_cancelled()
                values = eval(document.parameters[name].right, {**self.namespace, **row})
                if isinstance(values, np.ndarray):
                    if values.ndim != 1:
                        raise ValueError(f"Grid '{name}' must be one-dimensional.")
                    values = values.tolist()
                if isinstance(values, (list, tuple)):
                    grid_names.add(name)
                if not isinstance(values, (list, tuple)):
                    values = [values]
                if not values:
                    raise ValueError(f"Grid '{name}' has no values.")
                for value in values:
                    if not isinstance(value, (str, int, float, np.number)) or isinstance(value, complex):
                        raise ValueError(f"Parameter '{name}' must evaluate to real numbers, strings, or lists of these.")
                    value = value.item() if isinstance(value, np.generic) else value
                    if isinstance(value, (int, float)) and not math.isfinite(value):
                        raise ValueError(f"Parameter '{name}' has a non-finite value.")
                    expanded.append({**row, name: value})
                    if len(expanded) > limit:
                        raise ValueError(f"Grid exceeds the {limit:,}-run limit.")
            runs = expanded
        return [{name: value for name, value in row.items() if name in grid_names} for row in runs] if grid_only else runs

    def _solve(self, request: dict, result: dict) -> None:
        import numpy as np
        from scipy import sparse
        from scipy.optimize import least_squares

        self._check_cancelled()
        request = self._with_metadata(request)
        document = self.analyzer.document(request)
        analysis = document.analysis
        self._activate_document(request, document)
        errors = [item["message"] for item in analysis["diagnostics"] if item["severity"] == "error"]
        if errors:
            raise ValueError("Fix document errors before solving: " + "; ".join(errors[:5]))
        if not document.equations:
            raise ValueError("The document has no equations.")
        method = request.get("method", "least_squares")
        if method not in ("least_squares", "newton"):
            raise ValueError("Unknown solver method.")
        if method == "newton" and any(parsed.operator != "==" for _, parsed in document.equations):
            raise ValueError("Newton supports equality equations only; use least_squares for constraints.")
        tolerance = float(request.get("tolerance", 1e-8))
        iterations = int(request.get("maxIterations", 500))
        if not math.isfinite(tolerance) or not 1e-14 <= tolerance <= 1:
            raise ValueError("Tolerance must be between 1e-14 and 1.")
        if iterations < 1 or iterations > 100000:
            raise ValueError("maxIterations must be between 1 and 100000.")
        unknowns = document.unknowns
        index = {name: i for i, name in enumerate(unknowns)}
        variables = analysis["variables"]
        x0 = np.array([item["initial"] for item in variables], dtype=float)
        lower = np.array([-np.inf if item["lower"] is None else item["lower"] for item in variables], dtype=float)
        upper = np.array([np.inf if item["upper"] is None else item["upper"] for item in variables], dtype=float)
        row_indices, column_indices = [], []
        for row, (_, parsed) in enumerate(document.equations):
            for name in parsed.names:
                if name in index:
                    row_indices.append(row)
                    column_indices.append(index[name])
        sparsity = sparse.csr_matrix((np.ones(len(row_indices)), (row_indices, column_indices)), shape=(len(document.equations), len(unknowns)))
        runs = self._parameter_runs(document)
        result["columns"] = list(document.parameters) + unknowns
        success = True
        messages = []
        maximum_residual = 0.0
        for run_number, parameter_values in enumerate(runs, start=1):
            self._check_cancelled()
            environment = {**self.namespace, **parameter_values}

            def residual(x):
                self._check_cancelled()
                environment.update(zip(unknowns, x))
                values = []
                for item, parsed in document.equations:
                    self._check_cancelled()
                    try:
                        left = eval(parsed.left, environment)
                        right = eval(parsed.right, environment)
                        value = left - right
                        if isinstance(value, complex) or np.ndim(value) != 0:
                            raise ValueError("Each equation must evaluate to a real scalar.")
                        value = float(value)
                        if parsed.operator == "<=":
                            value = max(0.0, value)
                        elif parsed.operator == ">=":
                            value = max(0.0, -value)
                        if not math.isfinite(value):
                            raise ValueError("Non-finite residual.")
                        values.append(value)
                    except SolveCancelled:
                        raise
                    except Exception as error:
                        raise ValueError(f"Line {item.line + 1}: {error}") from error
                return np.asarray(values)

            numerical_success = True
            numerical_message = ""
            if not unknowns:
                solution = x0
            elif method == "newton":
                solution, numerical_success, numerical_message = self._newton(residual, x0, lower, upper, sparsity, tolerance, iterations)
            else:
                options = {"bounds": (lower, upper), "ftol": tolerance, "xtol": tolerance, "gtol": tolerance, "max_nfev": iterations}
                if len(unknowns) > 1:
                    options["jac_sparsity"] = sparsity
                    options["tr_solver"] = "lsmr"
                outcome = least_squares(residual, x0, **options)
                solution = outcome.x
                numerical_success = bool(outcome.success)
                numerical_message = str(outcome.message)
            residual_values = residual(solution)
            norm = float(np.max(np.abs(residual_values))) if residual_values.size else 0.0
            maximum_residual = max(maximum_residual, norm)
            feasible = math.isfinite(norm) and norm <= tolerance
            run_success = numerical_success and feasible
            success = success and run_success
            row = dict(parameter_values)
            row.update({name: float(value) for name, value in zip(unknowns, solution)})
            result["rows"].append(row)
            result["residualNorm"] = maximum_residual
            if not run_success:
                messages.append(f"Run {run_number}: residual {norm:.3g} (required <= {tolerance:.3g}). {numerical_message}")
        result["success"] = success
        result["message"] = (f"Solved {len(runs)} run(s); maximum residual {maximum_residual:.3g}. Feasibility was verified; uniqueness is not guaranteed."
                             if success else "One or more runs did not satisfy the equations. " + " ".join(messages[:5]))

    def _newton(self, residual, initial, lower, upper, sparsity, tolerance, iterations):
        import numpy as np
        from scipy import sparse
        from scipy.sparse.linalg import lsmr

        if sparsity.shape[0] != sparsity.shape[1]:
            raise ValueError("Newton requires equal numbers of equations and unknowns.")
        # Color columns with disjoint affected rows. One residual evaluation per
        # color forms the Jacobian without allocating a dense n-by-n matrix.
        columns = sparsity.tocsc()
        colors = [-1] * len(initial)
        groups: list[list[int]] = []
        for column in range(len(initial)):
            forbidden = set()
            for row in columns.indices[columns.indptr[column]:columns.indptr[column + 1]]:
                forbidden.update(colors[other] for other in sparsity.indices[sparsity.indptr[row]:sparsity.indptr[row + 1]] if colors[other] >= 0)
            color = 0
            while color in forbidden:
                color += 1
            colors[column] = color
            if color == len(groups):
                groups.append([])
            groups[color].append(column)

        def jacobian_at(x, baseline):
            steps = np.sqrt(np.finfo(float).eps) * np.maximum(1.0, np.abs(x))
            steps = np.where(x + steps <= upper, steps, -steps)
            steps = np.maximum(np.minimum(x + steps, upper), lower) - x
            if np.any(steps == 0):
                raise ValueError("Variable bounds leave no room for a finite difference step.")
            data = np.empty_like(columns.data)
            for group in groups:
                probe = x.copy()
                probe[group] += steps[group]
                difference = residual(probe) - baseline
                for column in group:
                    start, end = columns.indptr[column:column + 2]
                    rows = columns.indices[start:end]
                    data[start:end] = difference[rows] / steps[column]
            return sparse.csc_matrix((data, columns.indices, columns.indptr), shape=columns.shape).tocsr()

        x = initial.copy()
        for _ in range(iterations):
            values = residual(x)
            norm = float(np.max(np.abs(values)))
            if norm <= tolerance:
                return x, True, "Newton converged."
            jacobian = jacobian_at(x, values)
            step = lsmr(jacobian, -values, atol=min(tolerance, 1e-10), btol=min(tolerance, 1e-10))[0]
            improved = False
            damping = 1.0
            for _ in range(20):
                candidate = np.clip(x + damping * step, lower, upper)
                if np.max(np.abs(residual(candidate))) < norm:
                    x = candidate
                    improved = True
                    break
                damping *= 0.5
            if not improved:
                return x, False, "Newton stopped because no decreasing step was found."
        return x, False, "Newton iteration limit reached."

    def health(self) -> dict:
        import scipy
        import numpy

        return {"python": sys.version.split()[0], "ready": True, "numpy": numpy.__version__, "scipy": scipy.__version__, "busy": self.busy}
