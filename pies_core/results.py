"""Core result creation and solve-dataset lifecycle, independent of scripting.

The repository owns durable rows and provenance. A solve owns one mutable result
summary and a bounded preview; scripting adapters may create datasets through the
same naming policy without participating in ordinary solve bookkeeping.
"""
from __future__ import annotations

from copy import deepcopy
import time
import uuid


class ResultService:
    def __init__(self, store):
        self.store = store
        self.base_name = "Entry"

    def create(self, result, *, reserved_names=()):
        """Create a dataset, respecting both persisted and pending script names."""
        names = self.store.names() | set(reserved_names)
        number = 1
        while f"{self.base_name} {number}" in names:
            number += 1
        envelope = {
            "id": str(uuid.uuid4()),
            "name": f"{self.base_name} {number}",
            "created": int(time.time() * 1000),
            "projectId": self.store.project_id,
            "configuration": result.get("configuration", 0),
            "result": result,
        }
        return self.store.create(envelope)

    def begin_solve(self, request):
        return SolveDataset(self, request)


class SolveDataset:
    """Own persisted attempts and the matching preview for one calculation.

    The solver updates numerical fields in ``result``. Only this session appends
    rows/outcomes, allocates the dataset, and publishes final storage metadata.
    """

    PREVIEW_LIMIT = 100

    def __init__(self, service, request):
        self._service = service
        self._dataset_id = None
        self.result = {
            "uri": request.get("uri", "untitled:pies"),
            "version": request.get("version", 0),
            "configuration": request.get("configuration", 0),
            "projectId": service.store.project_id,
            "columns": [], "rows": [], "rowOutcomes": [], "rowCount": 0,
            "elapsedMs": 0, "success": False, "message": "", "residualNorm": 0.0,
        }

    @property
    def dataset_id(self):
        return self._dataset_id

    def start(self):
        """Allocate once, when columns are known; return metadata for the live event."""
        if self._dataset_id is not None:
            raise RuntimeError("This solve already has a result dataset.")
        metadata = self._service.create(self.result)
        self._dataset_id = metadata["id"]
        self.result["datasetId"] = self._dataset_id
        return metadata

    def append(self, row, outcome):
        if self._dataset_id is None:
            self.start()
        self._service.store.append(self._dataset_id, [row], outcomes=[outcome])
        self.result["rowCount"] += 1
        if len(self.result["rows"]) < self.PREVIEW_LIMIT:
            self.result["rows"].append(deepcopy(row))
            self.result["rowOutcomes"].append(deepcopy(outcome))

    def finish(self, *, elapsed_ms, output):
        """Persist success, failure or cancellation, including failures before streaming."""
        self.result.update(elapsedMs=elapsed_ms, output=output)
        metadata = (self.start() if self._dataset_id is None
                    else self._service.store.finalize(self._dataset_id, self.result))
        stored = metadata["result"]
        self.result.update(datasetId=metadata["id"], rowCount=stored["rowCount"],
                           contentRevision=stored["contentRevision"])
