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
from types import SimpleNamespace

from .analysis import Analyzer, SCIENTIFIC_FUNCTIONS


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
        self.results = SimpleNamespace(columns=[], rows=[])
        self.eqsys = SimpleNamespace(variables={}, parameters={}, namespace=self.namespace, equations=[])
        self._metadata_by_uri: dict[str, dict[str, dict]] = {}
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
            analysis = self.analyzer.analyze(request)
            self._activate_document(request, analysis)
            return analysis

    def _remember_metadata(self) -> None:
        if self._active_uri is not None:
            stored = self._metadata_by_uri.setdefault(self._active_uri, {})
            stored.update({name: dict(value) for name, value in self.eqsys.variables.items()})

    def _activate_document(self, request: dict, analysis: dict) -> None:
        """Replace the script-facing snapshot, retaining metadata only by URI."""
        self._active_uri = request.get("uri", "untitled:pies")
        self._metadata_by_uri[self._active_uri] = {name: dict(value) for name, value in request["variables"].items()}
        self.eqsys.uri = self._active_uri
        self.eqsys.version = request.get("version", 0)
        # Removed variables disappear from EqSys, but their guesses/units stay in
        # this document's metadata cache so undo/retyping can restore them.
        self.eqsys.variables = {item["name"]: dict(item) for item in analysis["variables"]}
        self.eqsys.parameters = {item["name"]: item["expression"] for item in analysis["parameters"]}
        self.eqsys.equations = analysis["equations"]
        self._remember_metadata()

    def _with_metadata(self, request: dict) -> dict:
        self._remember_metadata()
        uri = request.get("uri", "untitled:pies")
        merged = {name: dict(value) for name, value in self._metadata_by_uri.get(uri, {}).items()}
        for name, value in (request.get("variables") or {}).items():
            merged.setdefault(name, {}).update(value)
        return {**request, "variables": merged}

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
            if "document" in params and params["document"] is not None:
                if not isinstance(params["document"], dict):
                    raise ValueError("The script document must be an analysis request.")
                request = self._with_metadata(params["document"])
                analysis = self.analyzer.analyze(request)
                self._activate_document(request, analysis)
            output = io.StringIO()
            error = None
            self.namespace.update({"EqSys": self.eqsys, "Results": self.results})
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                try:
                    exec(compile(params.get("code", ""), "<PiES script>", "exec"), self.namespace)
                except Exception:
                    error = traceback.format_exc()
            self._remember_metadata()
            return {"output": output.getvalue(), "symbols": self._sync_symbols(),
                    "variables": {name: dict(value) for name, value in self.eqsys.variables.items()},
                    **({"error": error} if error else {})}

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
            self.results.columns = list(result["columns"])
            self.results.rows = list(result["rows"])
            with self._state_lock:
                self.busy = False
        return result

    def _parameter_runs(self, document, limit: int = 10000):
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
        for name in order:
            expanded = []
            for row in runs:
                self._check_cancelled()
                values = eval(document.parameters[name].right, {**self.namespace, **row})
                if isinstance(values, np.ndarray):
                    if values.ndim != 1:
                        raise ValueError(f"Grid '{name}' must be one-dimensional.")
                    values = values.tolist()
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
        return runs

    def _solve(self, request: dict, result: dict) -> None:
        import numpy as np
        from scipy import sparse
        from scipy.optimize import least_squares

        self._check_cancelled()
        request = self._with_metadata(request)
        document = self.analyzer.document(request)
        analysis = document.analysis
        self._activate_document(request, analysis)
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
