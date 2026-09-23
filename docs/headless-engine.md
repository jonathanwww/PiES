# Standalone PiES engine (API v1)

The `pies-core` Python package has no Qt or Theia dependency. Install the repository with `python -m pip install .`, or install optional property functions with `python -m pip install '.[thermodynamics]'`. The preserved original Qt application has its own legacy dependencies; it is not imported by the core package.

```python
from pies_core import Engine

with Engine() as engine:
    document = {"uri": "file:///model.pies", "version": 1,
                "text": "a := [1, 2]\nx = a\ny = x + 1"}
    analysis = engine.analyze(document)  # Never evaluates Python calls.
    result = engine.solve(document, blockSolving=True, on_event=print)
    datasets = engine.list_results()
    page = engine.result_page(result["datasetId"], offset=0, limit=100)
```

The command line supports `pies-core analyze model.pies` and `pies-core solve model.pies --block-solving`. The default method is sparse least squares. Newton is available with `--method newton` for square equality systems.

## Service boundaries

`engine.py` is the public project-session API. `analysis.py` parses and analyzes snapshots without executing them; `grid.py` owns parameter evaluation and safe sweep-size previews; `solving.py` owns numerical methods and dependency blocks; `namespace.py` owns explicit Python execution; `jobs.py` owns progress envelopes; `storage.py` owns persistent datasets. `runtime.py` coordinates these services and the legacy script adapters. No service depends on Theia or a panel.

Engine methods accept plain snapshot dictionaries. Responses are copies; a caller cannot change engine state by mutating an analysis response. A session is intended for one project. With no supplied store, the default project is `default`. When `result_store` is supplied and `project_id` is omitted, the engine derives its project identity from that store. An explicit mismatching `project_id` raises `ValueError` without changing the store; the engine does not silently switch a shared store to another project. The caller retains ownership of a supplied store. Calculations use snapshot URI/version and optional jobId; on_event reports progress, block status, and each completed row. Call `cancel()` from another thread for cooperative cancellation. Uninterruptible native/Python calls require process termination by the host; the Theia worker provides that boundary.

Solve replies contain at most 100 preview rows. `rowCount` reports the full size, and `datasetId` identifies the authoritative data. Fetch further pages explicitly. `result_page(..., sort={"column": "x", "direction": "ascending"})` sorts in storage. The public API also provides `rename_result`, `delete_result`, `set_result_columns` and streamed `export_result_csv`. `save_project(path, manifest)` saves a portable archive; `load_project(path)` returns restored source/settings/result metadata in a new isolated session, without executing its Python sources. Script execution has lazy access to stored datasets, rather than receiving a copy of all result history.

## Compatibility decisions

- A worksheet parameter evaluating to a **list** creates a sweep. A **tuple or NumPy array is fixed data**, preserving the original PiES behavior. Write `list(array)` or `list(tuple_value)` to explicitly sweep those values. Fixed arrays are available to expressions but excluded from scalar result-table columns.
- A namespace name takes precedence over a worksheet parameter with the same name, preserving original PiES precedence. Analysis warns about the collision. Rename one side to avoid ambiguity.
- Each Script run receives fresh global bindings, including a view of the scientific namespace and the `EqSys`/`Results` facades. Assignments such as `x = 2` in Script do not export a solver constant or persist into the next Script run. Use the Namespace editor or `EqSys.namespace['x'] = 2` for an intentional persistent export. Existing mutable Python objects retain ordinary shared-reference mutation semantics; scripts are trusted Python, not a security sandbox.
- Namespace editor updates replace the namespace atomically; a failed update retains the previous working namespace.

## Block solving

`blockSolving` defaults to `False`. When enabled for a structurally square equality system, maximum matching assigns variables to equations, strongly connected components identify coupled blocks, and a topological order solves their dependencies first. Each block respects variable bounds and the selected numerical method. The complete system's residual is checked after every run; structural matching never promises numerical rank or uniqueness.

For non-square systems, constraints, or incomplete structural matching, the engine explicitly reports `blockFallback` and uses whole-system solving. A failed block reports its identifier and marks dependent work as blocked. A result is successful only if the numerical solver succeeds and every residual satisfies the tolerance.

Static sweep previews inspect syntax only. Calls and values whose shape depends on execution produce an unknown count, with an explanation; pressing Solve evaluates parameters and reports the actual count. Editing a worksheet never evaluates its parameter code merely to show a run count.
