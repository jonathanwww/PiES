"""Explicit Python namespace execution, independent of editors and solvers."""
from __future__ import annotations
import contextlib
import inspect
import io
import math
import threading
import traceback
from .analysis import SCIENTIFIC_FUNCTIONS


# Python's stream redirection is process-global. Execution sessions in one
# process share this gate; separate worker processes still execute independently.
execution_lock = threading.RLock()


@contextlib.contextmanager
def capture_output(output):
    with execution_lock, contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
        yield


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
    def validate(namespace):
        if not isinstance(namespace, dict) or any(not isinstance(name, str) for name in namespace):
            raise ValueError("Namespace bindings must have text names.")

    @staticmethod
    def repair(namespace):
        """Discard malformed script exports while retaining valid Python changes."""
        invalid = [name for name in namespace if not isinstance(name, str)]
        for name in invalid:
            del namespace[name]
        return ["Namespace bindings with non-text names were discarded."] if invalid else []

    @staticmethod
    def symbols(namespace):
        NamespaceService.validate(namespace)
        result = []
        for name, value in list(namespace.items()):
            if name.startswith("_") or name in ("EqSys", "Results"):
                continue
            item = {"name": name, "kind": "function" if callable(value) else "module" if inspect.ismodule(value) else "constant"}
            if callable(value):
                try:
                    item["signature"] = str(inspect.signature(value))
                except Exception:
                    # Signatures are optional display metadata. Custom Python
                    # callables may fail during introspection and remain usable.
                    pass
            result.append(item)
        return sorted(result, key=lambda item: item["name"])

    @staticmethod
    def execute(code, namespace, filename):
        output = io.StringIO()
        error = None
        with capture_output(output):
            try:
                exec(compile(code, filename, "exec"), namespace)
            except Exception:
                error = traceback.format_exc()
        return {"output": output.getvalue(), **({"error": error} if error else {})}

    def update(self, code):
        candidate = scientific_namespace()
        response = self.execute(code, candidate, "<PiES namespace>")
        if "error" not in response:
            try:
                self.validate(candidate)
            except ValueError as error:
                response["error"] = str(error)
        return candidate, response

    def script(self, code, namespace, eqsys, results):
        # Fresh bindings on each run. Persistent exports are deliberate writes
        # through EqSys.namespace (or the Namespace editor). Referenced Python
        # objects retain ordinary Python mutation semantics; this is not a sandbox.
        globals_ = {**namespace, "EqSys": eqsys, "Results": results}
        return self.execute(code, globals_, "<PiES script>")
