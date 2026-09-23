"""Parameter dependency evaluation and non-executing sweep previews."""
from __future__ import annotations

import ast
import math
from collections import deque


def parameter_order(parameters):
    names = set(parameters)
    dependencies = {name: set(parsed.names) & names for name, parsed in parameters.items()}
    dependents = {name: [] for name in parameters}
    degrees = {name: len(deps) for name, deps in dependencies.items()}
    for name, deps in dependencies.items():
        for dependency in deps:
            dependents[dependency].append(name)
    queue = deque(name for name in parameters if not degrees[name])
    order = []
    while queue:
        name = queue.popleft()
        order.append(name)
        for dependent in dependents[name]:
            degrees[dependent] -= 1
            if not degrees[dependent]:
                queue.append(dependent)
    if len(order) != len(parameters):
        raise ValueError("Cyclic parameter dependencies.")
    return order


def sweep_preview(parameters, namespace_names=()):
    """Count only syntax with known container shape. Never call/eval user code.

    Calls and dependent expressions are deliberately unknown; Solve reports the
    actual count after explicit parameter evaluation. Literal lists have a fixed
    length even when their cells contain expressions.
    """
    shapes = {}
    count = 1
    namespace_names = set(namespace_names)
    try:
        for name in parameter_order(parameters):
            if name in namespace_names:
                return {"count": None, "exact": False, "reason": "A namespace value determines the sweep size."}
            node = parameters[name].expression_tree.body
            if isinstance(node, ast.List):
                if any(isinstance(value, ast.Starred) for value in node.elts):
                    raise ValueError()
                count *= len(node.elts)
                # Each selected grid value may itself be a list, so a dependent
                # alias has no safely known shape without inspecting its cells.
                shapes[name] = "scalar" if all(isinstance(value, ast.Constant) for value in node.elts) else "unknown"
            elif isinstance(node, (ast.Constant, ast.Tuple, ast.Dict, ast.Set)):
                shapes[name] = "scalar" if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) else "fixed"
            elif isinstance(node, ast.Name) and shapes.get(node.id) in ("scalar", "fixed"):
                shapes[name] = shapes[node.id]
            elif isinstance(node, (ast.BinOp, ast.UnaryOp)) and all(
                isinstance(part, (ast.Expression, ast.BinOp, ast.UnaryOp, ast.operator, ast.unaryop, ast.Load))
                or isinstance(part, ast.Constant) and isinstance(part.value, (int, float))
                or isinstance(part, ast.Name) and shapes.get(part.id) == "scalar"
                for part in ast.walk(node)
            ):
                shapes[name] = "scalar"
            else:
                raise ValueError()
        return {"count": count, "exact": True}
    except ValueError:
        return {"count": None, "exact": False, "reason": "The run count will be known after parameter evaluation when Solve is started."}


class ParameterService:
    def runs(self, document, namespace, check_cancelled, limit=10000, *, grid_only=False):
        """Lists sweep; tuples and NumPy arrays remain fixed legacy data values."""
        import numpy as np

        runs = [{}]
        grid_names = set()
        for name in parameter_order(document.parameters):
            expanded = []
            for row in runs:
                check_cancelled()
                # Preserve legacy collision precedence: explicitly exported
                # namespace names override worksheet parameters.
                values = namespace[name] if name in namespace else eval(document.parameters[name].right, {**row, **namespace})
                if isinstance(values, list) and name not in namespace:
                    grid_names.add(name)
                    choices = values
                else:
                    choices = [values]
                if not choices:
                    raise ValueError(f"Grid '{name}' has no values.")
                for value in choices:
                    if isinstance(value, np.generic):
                        value = value.item()
                    if isinstance(value, complex):
                        raise ValueError(f"Parameter '{name}' must be real-valued.")
                    if isinstance(value, (int, float)) and not math.isfinite(value):
                        raise ValueError(f"Parameter '{name}' has a non-finite value.")
                    if isinstance(value, np.ndarray) and (np.iscomplexobj(value) or np.issubdtype(value.dtype, np.number) and not np.all(np.isfinite(value))):
                        raise ValueError(f"Parameter '{name}' must contain finite real values.")
                    expanded.append({**row, name: value})
                    if len(expanded) > limit:
                        raise ValueError(f"Grid exceeds the {limit:,}-run limit.")
            runs = expanded
        return [{name: value for name, value in row.items() if name in grid_names} for row in runs] if grid_only else runs
