"""JSON-lines worker. Invoke with ``python -m pies_core.server``.

User stdout/stderr is captured; protocol writes retain the original stream.
Solves run in a thread so cancellation can be received while SciPy is working.
"""

from __future__ import annotations

import json
import sys
import threading

from .runtime import Runtime


def main() -> None:
    protocol_output = sys.stdout
    writer_lock = threading.Lock()
    runtime = Runtime()

    def write(response: dict) -> None:
        with writer_lock:
            protocol_output.write(json.dumps(response, allow_nan=False, default=str) + "\n")
            protocol_output.flush()

    methods = {
        "analyze": runtime.analyze,
        "configureNamespace": runtime.configure_namespace,
        "updateNamespace": runtime.update_namespace,
        "runScript": runtime.run_script,
        "cancel": lambda params: runtime.cancel(),
        "health": lambda params: runtime.health(),
    }

    def dispatch(message: dict, *, reserved: bool = False) -> None:
        request_id = message.get("id")
        try:
            method = message.get("method")
            params = message.get("params") or {}
            if method == "solve":
                result = runtime.solve(params, reserved=reserved)
            elif method in methods:
                result = methods[method](params)
            else:
                raise ValueError(f"Unknown method: {method}")
            write({"id": request_id, "result": result})
        except Exception as error:
            write({"id": request_id, "error": {"message": f"{type(error).__name__}: {error}"}})

    for line in sys.stdin:
        message = None
        try:
            message = json.loads(line)
            if not isinstance(message, dict):
                raise ValueError("A request must be an object.")
            if message.get("method") == "solve":
                runtime.begin_solve()
                threading.Thread(target=dispatch, args=(message,), kwargs={"reserved": True}, daemon=False).start()
            else:
                dispatch(message)
        except Exception as error:
            write({"id": message.get("id") if isinstance(locals().get("message"), dict) else None,
                   "error": {"message": f"{type(error).__name__}: {error}"}})


if __name__ == "__main__":
    main()
