"""UI-independent progress envelopes for one calculation snapshot."""
from __future__ import annotations
import time


class SolveCancelled(Exception):
    pass


class JobEvents:
    def __init__(self, request, listener=None):
        self.request = request
        self.listener = listener
        self.started = time.perf_counter()

    @property
    def elapsed_ms(self):
        return (time.perf_counter() - self.started) * 1000

    def emit(self, kind, **values):
        event = {"kind": kind, "jobId": self.request.get("jobId", ""),
                 "uri": self.request.get("uri", "untitled:pies"), "version": self.request.get("version", 0),
                 "elapsedMs": self.elapsed_ms, **({"projectId": self.request["projectId"]} if "projectId" in self.request else {}), **values}
        if self.listener:
            self.listener(event)
        return event
