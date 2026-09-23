"""Explicit Python namespace execution, independent of editors and solvers."""
from __future__ import annotations
import contextlib
import inspect
import io
import math
import traceback
from .analysis import SCIENTIFIC_FUNCTIONS


def scientific_namespace():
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


class NamespaceService:
    @staticmethod
    def symbols(namespace):
        result = []
        for name, value in namespace.items():
            if name.startswith("_") or name in ("EqSys", "Results"):
                continue
            item = {"name": name, "kind": "function" if callable(value) else "module" if inspect.ismodule(value) else "constant"}
            if callable(value):
                try:
                    item["signature"] = str(inspect.signature(value))
                except (TypeError, ValueError):
                    pass
            result.append(item)
        return sorted(result, key=lambda item: item["name"])

    @staticmethod
    def execute(code, namespace, filename):
        output = io.StringIO()
        error = None
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            try:
                exec(compile(code, filename, "exec"), namespace)
            except Exception:
                error = traceback.format_exc()
        return {"output": output.getvalue(), **({"error": error} if error else {})}

    def update(self, code):
        candidate = scientific_namespace()
        return candidate, self.execute(code, candidate, "<PiES namespace>")

    def script(self, code, namespace, eqsys, results):
        # Fresh bindings on each run. Persistent exports are deliberate writes
        # through EqSys.namespace (or the Namespace editor). Referenced Python
        # objects retain ordinary Python mutation semantics; this is not a sandbox.
        globals_ = {**namespace, "EqSys": eqsys, "Results": results}
        return self.execute(code, globals_, "<PiES script>")
