"""Whole-document semantic analysis independent of any UI or Python execution."""

from __future__ import annotations

import ast
import math
import time
from collections import deque
from dataclasses import dataclass

from .grid import sweep_preview
from .language import Parsed, Statement, logical_statements, parse_statement, utf16_len


SCIENTIFIC_FUNCTIONS = {
    "sin", "cos", "tan", "asin", "acos", "atan", "arcsin", "arccos", "arctan", "atan2",
    "sinh", "cosh", "tanh", "exp", "log", "log10", "log2", "sqrt", "abs", "min", "max",
    "sum", "pow", "round", "floor", "ceil", "linspace", "logspace", "range", "list", "tuple",
    "float", "int", "len", "enumerate", "zip",
}
BUILTIN_SYMBOLS = {name: {"name": name, "kind": "function"} for name in SCIENTIFIC_FUNCTIONS}
BUILTIN_SYMBOLS.update({name: {"name": name, "kind": "constant"} for name in ("pi", "e", "inf", "np", "math")})


@dataclass
class Document:
    analysis: dict
    statements: list[tuple[Statement, Parsed]]
    parameters: dict[str, Parsed]
    equations: list[tuple[Statement, Parsed]]
    unknowns: list[str]


def maximum_matching(adjacency: list[list[int]], variable_count: int) -> tuple[int, list[int]]:
    """Hopcroft–Karp on adjacency lists; iterative DFS avoids stack-depth limits."""
    pair_left = [-1] * len(adjacency)
    pair_right = [-1] * variable_count
    infinity = len(adjacency) + 1
    matched = 0
    while True:
        distances = [0 if pair_left[u] < 0 else infinity for u in range(len(adjacency))]
        queue = deque(u for u in range(len(adjacency)) if pair_left[u] < 0)
        shortest = infinity
        while queue:
            u = queue.popleft()
            if distances[u] >= shortest:
                continue
            for v in adjacency[u]:
                other = pair_right[v]
                if other < 0:
                    shortest = distances[u] + 1
                elif distances[other] == infinity:
                    distances[other] = distances[u] + 1
                    queue.append(other)
        if shortest == infinity:
            break
        cursor = [0] * len(adjacency)
        progress = 0
        for root in range(len(adjacency)):
            if pair_left[root] >= 0:
                continue
            stack = [root]
            parent: dict[int, tuple[int, int]] = {}
            found = False
            while stack and not found:
                u = stack[-1]
                descended = False
                while cursor[u] < len(adjacency[u]):
                    v = adjacency[u][cursor[u]]
                    cursor[u] += 1
                    other = pair_right[v]
                    if other < 0:
                        if distances[u] + 1 != shortest:
                            continue
                        pair_left[u], pair_right[v] = v, u
                        while u in parent:
                            previous, previous_v = parent[u]
                            pair_left[previous], pair_right[previous_v] = previous_v, previous
                            u = previous
                        matched += 1
                        progress += 1
                        found = True
                        break
                    if distances[other] == distances[u] + 1:
                        parent[other] = (u, v)
                        stack.append(other)
                        descended = True
                        break
                if not found and not descended:
                    distances[u] = infinity
                    stack.pop()
        if not progress:
            break
    return matched, pair_left


class Analyzer:
    def __init__(self) -> None:
        self.symbols = dict(BUILTIN_SYMBOLS)
        self.last_document: Document | None = None
        self._unit_registry = None

    def configure_namespace(self, symbols: list[dict]) -> None:
        self.symbols = dict(BUILTIN_SYMBOLS)
        self.symbols.update({item["name"]: dict(item) for item in symbols if isinstance(item, dict) and isinstance(item.get("name"), str)})

    def analyze(self, request: dict) -> dict:
        return self.document(request).analysis

    def document(self, request: dict) -> Document:
        started = time.perf_counter()
        text = request.get("text", "")
        syntax = request.get("syntax", "pies")
        if syntax not in ("pies", "python"):
            raise ValueError("syntax must be 'pies' or 'python'")
        parsed_started = time.perf_counter()
        before = parse_statement.cache_info().hits
        statements = [(item, parse_statement(item.text, syntax)) for item in logical_statements(text)]
        cached = parse_statement.cache_info().hits - before
        parse_ms = (time.perf_counter() - parsed_started) * 1000
        diagnostics: list[dict] = []

        def report(item: Statement, message: str, code: str, severity: str = "error") -> None:
            diagnostics.append({"range": item.range, "severity": severity, "message": message, "code": code})

        parameters: dict[str, Parsed] = {}
        parameter_items: dict[str, Statement] = {}
        equations: list[tuple[Statement, Parsed]] = []
        seen_equations: dict[str, Statement] = {}
        all_names: set[str] = set()
        functions: set[str] = set()
        for item, parsed in statements:
            if parsed.kind == "invalid":
                report(item, parsed.error, "syntax")
                continue
            if parsed.kind == "equation":
                all_names.update(parsed.names)
            functions.update(parsed.calls)
            if parsed.kind == "parameter":
                if parsed.name in parameters:
                    report(item, f"Parameter '{parsed.name}' is declared more than once.", "duplicate-parameter")
                else:
                    parameters[parsed.name] = parsed
                    parameter_items[parsed.name] = item
                if parsed.name in self.symbols:
                    report(item, f"Namespace or built-in symbol '{parsed.name}' takes precedence over this parameter (legacy compatibility).", "namespace-shadow", "warning")
            elif parsed.canonical in seen_equations:
                report(item, "Duplicate equation; retained in the document and excluded from solving.", "duplicate-equation", "warning")
            else:
                seen_equations[parsed.canonical] = item
                equations.append((item, parsed))

        known = set(self.symbols) | set(parameters)
        call_roots = {call.split(".", 1)[0] for call in functions}
        unknowns = sorted(all_names - known - call_roots)
        unknown_set = set(unknowns)
        for item, parsed in statements:
            if parsed.kind == "invalid":
                continue
            for function in parsed.calls:
                root = function.split(".", 1)[0]
                symbol = self.symbols.get(root)
                if symbol is None and root not in parameters:
                    report(item, f"Unknown function '{function}'. Define it in the namespace and update the namespace.", "unknown-function")
                elif "." not in function and symbol and symbol.get("kind") not in ("function", "builtin_function_or_method", "type", "ufunc", "callable"):
                    report(item, f"'{function}' is not a callable namespace symbol.", "not-callable")
            for name in parsed.subscripts:
                if name in unknown_set:
                    report(item, f"Indexed unknown '{name}' is not supported. Define the array in the namespace or use scalar unknown names.", "indexed-unknown")
            if parsed.kind == "parameter":
                missing = set(parsed.names) - known
                if missing:
                    report(item, "Parameters cannot depend on unknowns: " + ", ".join(sorted(missing)) + ".", "parameter-unknown")

        # Kahn's algorithm detects cycles without evaluating parameter expressions.
        parameter_names = set(parameters)
        dependencies = {name: set(parsed.names) & parameter_names for name, parsed in parameters.items()}
        dependents: dict[str, list[str]] = {name: [] for name in parameters}
        remaining = {name: len(deps) for name, deps in dependencies.items()}
        for name, deps in dependencies.items():
            for dep in deps:
                dependents[dep].append(name)
        queue = deque(name for name, count in remaining.items() if count == 0)
        while queue:
            name = queue.popleft()
            for dependent in dependents[name]:
                remaining[dependent] -= 1
                if remaining[dependent] == 0:
                    queue.append(dependent)
        for name, count in remaining.items():
            if count:
                report(parameter_items[name], f"Parameter '{name}' has a cyclic or cycle-dependent definition.", "parameter-cycle")

        metadata = request.get("variables") or {}
        variables = []
        for name in unknowns:
            raw = metadata.get(name, {})
            entry = {"name": name, "initial": raw.get("initial", 1.0), "lower": raw.get("lower"), "upper": raw.get("upper"), "unit": raw.get("unit", "")}
            variables.append(entry)
            try:
                initial = float(entry["initial"])
                lower = -math.inf if entry["lower"] is None else float(entry["lower"])
                upper = math.inf if entry["upper"] is None else float(entry["upper"])
                if not math.isfinite(initial) or math.isnan(lower) or math.isnan(upper) or not lower < upper or not lower <= initial <= upper:
                    raise ValueError()
            except (TypeError, ValueError):
                item = next(item for item, parsed in statements if name in parsed.names)
                report(item, f"Invalid initial value or bounds for '{name}'; require lower < upper and lower <= initial <= upper.", "variable-bounds")

        index = {name: i for i, name in enumerate(unknowns)}
        equality_equations = [(item, parsed) for item, parsed in equations if parsed.operator == "=="]
        adjacency = [[index[name] for name in parsed.names if name in index] for _, parsed in equality_equations]
        matched, _ = maximum_matching(adjacency, len(unknowns))
        eq_count, var_count = len(equality_equations), len(unknowns)
        inequalities = len(equations) - eq_count
        if inequalities:
            status = "constraints_present"
        elif eq_count == var_count == matched:
            status = "structurally_square"
        elif matched < min(eq_count, var_count):
            status = "structurally_singular"
        elif eq_count < var_count:
            status = "underdetermined"
        else:
            status = "overdetermined"
        if equations and status not in ("structurally_square", "constraints_present"):
            report(equations[0][0], f"System is {status.replace('_', ' ')}: {eq_count} equality equations, {var_count} unknowns, {matched} matched. Structural checks do not prove numerical solvability.", "structure", "warning")
        if inequalities:
            report(equations[0][0], "<= and >= use zero-when-satisfied hinge residuals. Structural matching counts equality equations only; feasibility is checked after solving.", "inequality-semantics", "information")
        parameter_metadata = request.get("parameters") or {}
        function_metadata = request.get("functions") or {}
        self._check_units(statements, parameters, metadata, parameter_metadata, function_metadata, report)
        analysis = {
            "uri": request.get("uri", "untitled:pies"), "version": request.get("version", 0),
            "diagnostics": diagnostics, "variables": variables,
            "parameters": [{"name": name, "expression": parsed.expression, "range": parameter_items[name].range,
                            "unit": parameter_metadata.get(name, {}).get("unit", "")} for name, parsed in parameters.items()],
            "functions": sorted(functions),
            "functionDetails": [{"name": name, "unit": function_metadata.get(name, {}).get("unit", ""),
                                 **({"signature": self.symbols[name]["signature"]} if name in self.symbols and "signature" in self.symbols[name] else {})}
                                for name in sorted(functions)],
            "equations": [{"id": f"equation-{item.line}-{i}", "text": item.text, "range": item.range, "variables": sorted(set(parsed.names) & unknown_set)} for i, (item, parsed) in enumerate(equations)],
            "sweep": sweep_preview(parameters, self.symbols),
            "structural": {"equations": len(equations), "unknowns": var_count, "matched": matched, "status": status},
            "timing": {"totalMs": (time.perf_counter() - started) * 1000, "parseMs": parse_ms, "cachedStatements": cached, "statements": len(statements)},
        }
        document = Document(analysis, statements, parameters, equations, unknowns)
        self.last_document = document
        return document

    def _check_units(self, statements, parameters, metadata, parameter_metadata, function_metadata, report) -> None:
        units = {name: data.get("unit") for name, data in metadata.items() if data.get("unit")}
        units.update({name: data.get("unit") for name, data in parameter_metadata.items() if data.get("unit")})
        units.update({name: data.get("unit") for name, data in function_metadata.items() if data.get("unit")})
        units.update({name: data.get("unit") for name, data in self.symbols.items() if data.get("unit")})
        if not units:
            return
        try:
            import pint
        except ImportError:
            if statements:
                report(statements[0][0], "Install Pint to check configured units.", "units-unavailable", "warning")
            return
        if self._unit_registry is None:
            self._unit_registry = pint.UnitRegistry()
        registry = self._unit_registry
        known = {}
        for name, unit in units.items():
            try:
                known[name] = registry.Unit(unit)
            except Exception:
                item = next((item for item, parsed in statements if name in parsed.names), statements[0][0] if statements else None)
                if item:
                    report(item, f"Unknown unit '{unit}' for '{name}'.", "unit-name")
        dimensionless = registry.dimensionless

        def unit_of(node):
            if isinstance(node, ast.Expression):
                return unit_of(node.body)
            if isinstance(node, ast.Constant):
                return dimensionless if isinstance(node.value, (int, float)) and node.value != 0 else None
            if isinstance(node, ast.Name):
                return known.get(node.id, dimensionless if node.id in ("pi", "e") else None)
            if isinstance(node, ast.UnaryOp):
                return unit_of(node.operand)
            if isinstance(node, ast.BinOp):
                left, right = unit_of(node.left), unit_of(node.right)
                if left is None or right is None:
                    return None
                if isinstance(node.op, (ast.Add, ast.Sub)):
                    if left.dimensionality != right.dimensionality:
                        raise ValueError(f"Cannot add/subtract {left} and {right}.")
                    return left
                if isinstance(node.op, ast.Mult):
                    return left * right
                if isinstance(node.op, ast.Div):
                    return left / right
                if isinstance(node.op, ast.Pow) and isinstance(node.right, ast.Constant):
                    return left ** node.right.value
            if isinstance(node, ast.Call):
                name = ast.unparse(node.func)
                if name in function_metadata and function_metadata[name].get("unit"):
                    return known.get(name)
                if not isinstance(node.func, ast.Name) or not node.args:
                    return None
                arg = unit_of(node.args[0])
                if arg is None:
                    return None
                if name == "sqrt":
                    return arg ** 0.5
                if name == "abs":
                    return arg
                if name in ("sin", "cos", "tan", "exp", "log", "log10", "log2"):
                    if arg.dimensionality:
                        raise ValueError(f"{name} requires a dimensionless argument, received {arg}.")
                    return dimensionless
                return known.get(name)
            return None

        # Infer parameter units only from static syntax; never invoke their functions.
        for _ in range(min(len(parameters), 20)):
            changed = False
            for name, parsed in parameters.items():
                if name not in known:
                    try:
                        unit = unit_of(parsed.expression_tree)
                    except ValueError:
                        continue
                    if unit is not None:
                        known[name] = unit
                        changed = True
            if not changed:
                break
        for item, parsed in statements:
            if parsed.kind != "equation":
                continue
            try:
                left, right = unit_of(parsed.left_tree), unit_of(parsed.right_tree)
                if left is not None and right is not None and left.dimensionality != right.dimensionality:
                    raise ValueError(f"Equation sides have incompatible dimensions: {left} and {right}.")
            except (ValueError, TypeError) as error:
                report(item, str(error), "unit-mismatch", "warning")
