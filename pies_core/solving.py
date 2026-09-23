"""Sparse numerical solvers and optional dependency-block execution.

This service consumes analyzed documents and plain settings. It knows nothing
about Theia, text editors, scripting compatibility facades or result storage.
"""
from __future__ import annotations
import math
from collections import deque
from .analysis import maximum_matching
from .jobs import SolveCancelled


def validate_settings(request):
    method = request.get("method", "least_squares")
    if method not in ("least_squares", "newton"):
        raise ValueError("Unknown solver method.")
    tolerance = request.get("tolerance", 1e-8)
    iterations = request.get("maxIterations", 500)
    block_solving = request.get("blockSolving", False)
    if isinstance(tolerance, bool) or not isinstance(tolerance, (float, int)) or not math.isfinite(tolerance) or not 1e-14 <= tolerance <= 1:
        raise ValueError("Tolerance must be between 1e-14 and 1.")
    if isinstance(iterations, bool) or not isinstance(iterations, int) or not 1 <= iterations <= 100000:
        raise ValueError("maxIterations must be an integer between 1 and 100000.")
    if not isinstance(block_solving, bool):
        raise ValueError("blockSolving must be a boolean.")
    return method, tolerance, iterations, block_solving


def dependency_blocks(document):
    """Match equations to owned variables, condense SCCs and order dependencies.

    Structurally square equalities only. Non-square systems and constraints
    explicitly retain the whole-system strategy, with a reported reason.
    """
    import numpy as np
    from scipy import sparse
    from scipy.sparse.csgraph import connected_components

    count = len(document.unknowns)
    if any(parsed.operator != "==" for _, parsed in document.equations):
        return None, "Block solving requires equality equations; using the whole system for constraints."
    if len(document.equations) != count or not count:
        return None, "Block solving requires a square system; using the whole system."
    indices = {name: index for index, name in enumerate(document.unknowns)}
    adjacency = [sorted(indices[name] for name in parsed.names if name in indices) for _, parsed in document.equations]
    matched, owners = maximum_matching(adjacency, count)
    if matched != count:
        return None, "No complete structural matching exists; using the whole system."
    equations_by_variable = {variable: equation for equation, variable in enumerate(owners)}
    edges = {(equations_by_variable[variable], equation) for equation, names in enumerate(adjacency)
             for variable in names if equations_by_variable[variable] != equation}
    rows, cols = zip(*edges) if edges else ([], [])
    graph = sparse.csr_matrix((np.ones(len(edges)), (rows, cols)), shape=(count, count))
    component_count, labels = connected_components(graph, directed=True, connection="strong")
    members = [[] for _ in range(component_count)]
    for equation, label in enumerate(labels):
        members[label].append(equation)
    downstream = [set() for _ in members]
    indegrees = [0] * len(members)
    for source, target in edges:
        source, target = labels[source], labels[target]
        if source != target and target not in downstream[source]:
            downstream[source].add(target)
            indegrees[target] += 1
    queue = deque(sorted((i for i, n in enumerate(indegrees) if not n), key=lambda i: members[i][0]))
    blocks = []
    while queue:
        component = queue.popleft()
        eqs = members[component]
        blocks.append({"id": f"block-{len(blocks) + 1}", "equationIndices": eqs,
                       "variableIndices": sorted(owners[equation] for equation in eqs),
                       "equations": [document.analysis["equations"][equation]["id"] for equation in eqs],
                       "variables": [document.unknowns[owners[equation]] for equation in eqs], "status": "pending"})
        for target in sorted(downstream[component]):
            indegrees[target] -= 1
            if not indegrees[target]:
                queue.append(target)
    return blocks, None


class SolverService:
    def __init__(self, parameters):
        self.parameters = parameters

    def solve(self, document, namespace, request, result, check_cancelled, events, append_row):
        import numpy as np
        from scipy import sparse

        method, tolerance, iterations, use_blocks = validate_settings(request)
        if method == "newton" and any(parsed.operator != "==" for _, parsed in document.equations):
            raise ValueError("Newton supports equality equations only; use least_squares for constraints.")
        unknowns = document.unknowns
        index = {name: i for i, name in enumerate(unknowns)}
        variables = document.analysis["variables"]
        initial = np.array([item["initial"] for item in variables], dtype=float)
        lower = np.array([-np.inf if item["lower"] is None else item["lower"] for item in variables], dtype=float)
        upper = np.array([np.inf if item["upper"] is None else item["upper"] for item in variables], dtype=float)
        row_indices, column_indices = [], []
        for row, (_, parsed) in enumerate(document.equations):
            for name in parsed.names:
                if name in index:
                    row_indices.append(row)
                    column_indices.append(index[name])
        sparsity = sparse.csr_matrix((np.ones(len(row_indices)), (row_indices, column_indices)), shape=(len(document.equations), len(unknowns)))
        runs = self.parameters.runs(document, namespace, check_cancelled)
        # Result cells remain scalar. Fixed data arrays stay in the equation
        # environment rather than becoming accidental parameter sweeps.
        scalar_parameters = [name for name in document.parameters if all(isinstance(row[name], (str, int, float, np.number)) and not isinstance(row[name], complex) for row in runs)]
        result["columns"] = scalar_parameters + unknowns
        blocks, fallback = dependency_blocks(document) if use_blocks else (None, None)
        result["blockSolving"] = bool(blocks)
        if fallback:
            result["blockFallback"] = fallback
        result["blocks"] = self._public_blocks(blocks) if blocks else []
        events.emit("blocks", blocks=result["blocks"], message=fallback or "", totalRuns=len(runs), totalBlocks=len(blocks) if blocks else 1)
        result["totalRuns"] = len(runs)
        success, messages, maximum_residual = True, [], 0.0
        for run_number, parameter_values in enumerate(runs, start=1):
            check_cancelled()
            environment = {**parameter_values, **namespace}
            solution = initial.copy()
            # Unknown values are never namespace values (enforced by analysis).
            environment.update(zip(unknowns, solution))
            numerical_success = True
            numerical_message = ""
            active_blocks = blocks or [{"id": "whole-system", "equationIndices": list(range(len(document.equations))), "variableIndices": list(range(len(unknowns))), "status": "pending"}]
            for block in active_blocks:
                block["status"] = "pending"
            if blocks:
                events.emit("blocks", blocks=self._public_blocks(blocks), run=run_number, totalRuns=len(runs), totalBlocks=len(blocks))
            for block_number, block in enumerate(active_blocks, start=1):
                check_cancelled()
                block["status"] = "running"
                variable_indices = block["variableIndices"]
                names = [unknowns[i] for i in variable_indices]
                eqs = [document.equations[i] for i in block["equationIndices"]]
                residual = self._residual(eqs, names, environment, check_cancelled)
                events.emit("progress", phase="solving", run=run_number, totalRuns=len(runs), block=block_number,
                            totalBlocks=len(active_blocks), blockId=block["id"], message=fallback or "")
                try:
                    outcome, ok, message = self._numerical(method, residual, solution[variable_indices], lower[variable_indices], upper[variable_indices], sparsity[block["equationIndices"], :][:, variable_indices], tolerance, iterations)
                    solution[variable_indices] = outcome
                    environment.update(zip(names, outcome))
                    values = residual(outcome)
                    norm = float(np.max(np.abs(values))) if values.size else 0.0
                    ok = ok and math.isfinite(norm) and norm <= tolerance
                    block["status"] = "solved" if ok else "failed"
                except SolveCancelled:
                    block["status"] = "cancelled"
                    if blocks:
                        for following in active_blocks[block_number:]:
                            following["status"] = "cancelled"
                        result["blocks"] = self._public_blocks(blocks)
                        events.emit("blocks", blocks=result["blocks"], run=run_number, totalRuns=len(runs))
                    raise
                except Exception:
                    block["status"] = "failed"
                    if blocks:
                        for following in active_blocks[block_number:]:
                            following["status"] = "blocked"
                        result["failedBlock"] = block["id"]
                        result["blocks"] = self._public_blocks(blocks)
                        events.emit("blocks", blocks=result["blocks"], failedBlock=block["id"], run=run_number, totalRuns=len(runs))
                    raise
                numerical_success = numerical_success and ok
                numerical_message = message
                if not ok:
                    if blocks:
                        result["failedBlock"] = block["id"]
                        for following in active_blocks[block_number:]:
                            following["status"] = "blocked"
                    break
            if blocks:
                result["blocks"] = self._public_blocks(blocks)
                events.emit("blocks", blocks=result["blocks"], run=run_number, totalRuns=len(runs), **({"failedBlock": result["failedBlock"]} if "failedBlock" in result else {}))
            # Always verify the entire system, including inter-block dependencies.
            values = self._residual(document.equations, unknowns, environment, check_cancelled)(solution)
            norm = float(np.max(np.abs(values))) if values.size else 0.0
            maximum_residual = max(maximum_residual, norm)
            run_success = numerical_success and math.isfinite(norm) and norm <= tolerance
            success = success and run_success
            row = {name: parameter_values[name].item() if isinstance(parameter_values[name], np.generic) else parameter_values[name] for name in scalar_parameters}
            row.update({name: float(value) for name, value in zip(unknowns, solution)})
            result["residualNorm"] = maximum_residual
            append_row(row)
            events.emit("row", row=row, rowIndex=run_number - 1, columns=result["columns"], run=run_number,
                        totalRuns=len(runs), success=run_success, residualNorm=norm, datasetId=result.get("datasetId"))
            if not run_success:
                messages.append(f"Run {run_number}: residual {norm:.3g} (required <= {tolerance:.3g}). {numerical_message}")
        result["success"] = success
        result["message"] = (f"Solved {len(runs)} run(s); maximum residual {maximum_residual:.3g}. Feasibility was verified; uniqueness is not guaranteed."
                             if success else "One or more runs did not satisfy the equations. " + " ".join(messages[:5]))
        if fallback:
            result["message"] += " " + fallback

    @staticmethod
    def _public_blocks(blocks):
        return [{key: block[key] for key in ("id", "equations", "variables", "status")} for block in blocks]

    @staticmethod
    def _residual(equations, names, environment, check_cancelled):
        import numpy as np
        def residual(x):
            check_cancelled()
            environment.update(zip(names, x))
            values = []
            for item, parsed in equations:
                check_cancelled()
                try:
                    value = eval(parsed.left, environment) - eval(parsed.right, environment)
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
        return residual

    def _numerical(self, method, residual, initial, lower, upper, sparsity, tolerance, iterations):
        from scipy.optimize import least_squares
        if not len(initial):
            return initial, True, ""
        if method == "newton":
            return self.newton(residual, initial, lower, upper, sparsity, tolerance, iterations)
        options = {"bounds": (lower, upper), "ftol": tolerance, "xtol": tolerance, "gtol": tolerance, "max_nfev": iterations}
        if len(initial) > 1:
            options.update(jac_sparsity=sparsity, tr_solver="lsmr")
        outcome = least_squares(residual, initial, **options)
        return outcome.x, bool(outcome.success), str(outcome.message)

    def newton(self, residual, initial, lower, upper, sparsity, tolerance, iterations):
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
                candidate_norm = float(np.max(np.abs(residual(candidate))))
                if candidate_norm < norm:
                    x = candidate
                    improved = True
                    # A successful final allowed step is still convergence.
                    # Waiting for the next loop would falsely report a limit.
                    if candidate_norm <= tolerance:
                        return x, True, "Newton converged."
                    break
                damping *= 0.5
            if not improved:
                return x, False, "Newton stopped because no decreasing step was found."
        return x, False, "Newton iteration limit reached."
