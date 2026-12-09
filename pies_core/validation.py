"""Domain request contracts shared by headless, worker and archive boundaries.

Transport adapters decide whether URI/version shorthand is allowed. Metadata and
solver semantics are identical after that normalization. Invalid numeric bounds
relationships remain analysis diagnostics, so incomplete worksheets can be read.
"""

from __future__ import annotations

import math
from types import MappingProxyType


DEFAULT_SOLVER_SETTINGS = MappingProxyType({
    "method": "least_squares",
    "tolerance": 1e-8,
    "maxIterations": 200,
    "blockSolving": False,
})


def _finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def validate_document(document, *, default_uri=None, default_version=None):
    """Return a shallow normalized snapshot, preserving extension fields.

    Omitted defaults require explicit URI/version values. Callers retaining a
    snapshot own its nested metadata and make defensive copies at their boundary.
    """
    if not isinstance(document, dict) or not isinstance(document.get("text"), str):
        raise ValueError("A worksheet request needs source text.")
    uri = document.get("uri", default_uri)
    if not isinstance(uri, str) or not uri:
        raise ValueError("A worksheet URI must be nonempty text.")
    version = document.get("version", default_version)
    if isinstance(version, bool) or not isinstance(version, int) or version < 0:
        raise ValueError("A worksheet version must be a nonnegative integer.")
    syntax = document.get("syntax", "pies")
    if syntax not in ("pies", "python"):
        raise ValueError("Worksheet syntax must be pies or python.")
    for kind in ("variables", "parameters", "functions"):
        objects = document.get(kind, {})
        if not isinstance(objects, dict):
            raise ValueError(f"Worksheet {kind} metadata must be an object.")
        for name, metadata in objects.items():
            if not isinstance(name, str) or not name or not isinstance(metadata, dict):
                raise ValueError("Worksheet metadata must contain named objects.")
            if "unit" in metadata and not isinstance(metadata["unit"], str):
                raise ValueError("Object units must be text.")
            for key in ("initial", "lower", "upper"):
                value = metadata.get(key)
                if value is not None and not _finite_number(value):
                    raise ValueError("Object guesses and bounds must be finite numbers or null.")
    return {**document, "uri": uri, "version": version, "syntax": syntax}


def normalize_settings(settings):
    """Validate numerical choices and fill the same defaults at every boundary."""
    if not isinstance(settings, dict):
        raise ValueError("Solver settings must be an object.")
    normalized = {**DEFAULT_SOLVER_SETTINGS, **settings}
    if normalized["method"] not in ("least_squares", "newton"):
        raise ValueError("Unknown solver method.")
    tolerance = normalized["tolerance"]
    if not _finite_number(tolerance) or not 1e-14 <= tolerance <= 1:
        raise ValueError("Solver tolerance must be between 1e-14 and 1.")
    iterations = normalized["maxIterations"]
    if isinstance(iterations, bool) or not isinstance(iterations, int) or not 1 <= iterations <= 100000:
        raise ValueError("maxIterations must be an integer between 1 and 100000.")
    if not isinstance(normalized["blockSolving"], bool):
        raise ValueError("blockSolving must be a boolean.")
    return normalized


def validate_settings(request):
    """Compatibility tuple consumed by the numerical solver."""
    settings = normalize_settings(request)
    return tuple(settings[key] for key in DEFAULT_SOLVER_SETTINGS)


def validate_solve_request(request):
    request = normalize_settings(request)
    if "jobId" in request and (not isinstance(request["jobId"], str) or not request["jobId"]):
        raise ValueError("A calculation ID must be nonempty text.")
    configuration = request.get("configuration", 0)
    if isinstance(configuration, bool) or not isinstance(configuration, int) or configuration < 0:
        raise ValueError("Configuration revision must be a nonnegative integer.")
    return {**request, "configuration": configuration}
