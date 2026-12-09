# PiES → Theia feature parity

Updated **2026-09-23** for the modular-core/project/solve-workflow update. The original reference remains public Qt commit `e26804039e6a2de213bca52cd2fc54f26f12658b`. The earlier **2026-09-16** audit of application commit `e8bd62f` is preserved in the [historical roadmap audit](roadmap-audit.md); its listed defects and gaps are historical, not the current status below. This document does not claim complete legacy compatibility.

## Seven independent panels

The original dock wiring (`view/dock.py` at the reference Qt commit) defined Script, Plot and Output on the left, and Objects, Namespace, Graph and Results on the right. That historical source was deleted from the current tree on 2026-09-23. All seven are separate native Theia widgets with side buttons and **PiES → Open …** commands. Their components use the public module API and focused subscriptions; registration uses a contribution registry instead of a central rendering switch. Panels dock inside Theia; detached native windows remain deferred.

| Panel | Current implementation | Remaining difference |
| --- | --- | --- |
| **Objects** | Variables/Parameters/Functions, attribute search, sorting, individual and bulk guesses/bounds/units, selection across pages. | Literal-word search, not regex. Unit errors are diagnosed after editing. |
| **Script** | Separate Monaco editor, explicit Run, supported `EqSys`/`Results` adapters, worksheet edits with Undo, lazy dataset access. Fresh bindings each run; persistent exports use `EqSys.namespace`. | Arbitrary Qt/private APIs are unsupported. Fresh bindings are not deep isolation of mutable Python objects. |
| **Namespace** | Separate editor, explicit Apply, available symbols and project-scoped drafts. A failed update preserves the working namespace. | Package management and richer export controls remain deferred. |
| **Output** | Independent timestamped log, errors and Clear; latest 200 messages. | No error badge on the side button. |
| **Results** | Project-scoped SQLite datasets, rename/delete, retained per-run columns, sorted server pages, row selection, all/chosen-column streamed CSV and script data edits. Completed rows arrive while solving. | Guess reuse still requires the result's worksheet URI. Explicit NumPy access can materialize a large dataset. |
| **Plot** | Actual results, axis selectors and bounded pages of up to 500 solutions via the result API. | Pan/zoom, chart export and multiple curves remain deferred. The old sine-wave demo itself is not a parity objective. |
| **Graph** | Bounded, searchable equation–unknown connections, current block information and failed-block context. | No node-to-source navigation or full alternative graph layouts. |

Primary implementations: [panel contributions](../theia-extension/src/browser/pies-built-in-panels.tsx), [module SDK](module-api.md), [Objects](../theia-extension/src/browser/pies-objects.tsx), [Python/Output](../theia-extension/src/browser/pies-python.tsx), [Results](../theia-extension/src/browser/pies-results.tsx), [Plot/Graph](../theia-extension/src/browser/pies-visuals.tsx).

The native blue bottom bar contains the fixed **Solve system** label, readiness color, counts, settings and Stop. Elapsed time and run/block progress appear beside it. Checking is automatic. Outline was intentionally removed at the user's request.

## Correctness and migration rules

| Previously identified issue | Current behavior |
| --- | --- |
| Timed-out requests continued running Python | Timeout kills that owned worker and rejects its queued requests. The next request starts a fresh worker; Namespace must be reapplied. A delayed-file-write test verifies that work cannot continue after timeout. |
| Settings form accepted values the solver rejected | Both accept tolerance `1e-14…1` and integer iterations `1…100000`; invalid requests cannot leave the worker busy. |
| Fixed tuples/arrays became accidental sweeps | Only lists sweep. Tuples and NumPy arrays, including multidimensional arrays, stay fixed data. Use `list(array)` for an explicit sweep. Fixed arrays do not become scalar result columns. |
| Temporary Script assignments changed future equations | Every run gets fresh bindings. Explicit `EqSys.namespace` exports persist; referenced mutable objects keep normal Python semantics. |
| Namespace/parameter collisions reversed old results | Namespace values take precedence, matching the legacy rule; analysis warns about the collision. |

For example, `p := np.array([1, 2])` followed by `x = np.sum(p)` now yields one solution, `x = 3`. The equivalent legacy dialect uses `p = …` and `x == …`.

The [scripting contract](scripting-api.md) retains attribute aliases, equation/parameter insertion/deletion, legacy AST input, grid inspection and changes, structural blocking, and named result operations. Text changes support editor Undo; Undo does not reverse metadata, result transactions or arbitrary Python effects. Invalid result edits roll back in storage without duplicating history; valid earlier source/metadata edits can still be returned after a script error.

## Solving, projects and scale

| Capability | Status |
| --- | --- |
| Editing and checking | Native Monaco colors, completion, hover, Undo and source-ranged Problems; no Qt line counters. Canonical `.pies` and explicit `.pies-python` dialects remain supported. |
| Whole-system solving | Sparse least squares or Newton, with final residual verification. Feasibility does not establish uniqueness. |
| Optional block execution | **Solver settings → Solve dependency blocks separately**, off by default. Matching/SCC blocks are solved in dependency order for structurally square equalities. Other structures explicitly fall back to whole-system solving. Bounds and full-system validation still apply. |
| Progress | Elapsed clock, sweep run/block progress, completed result rows and failed-block context. |
| Sweep preview | Static counts without execution where possible. **Preview Parameter Sweep** explicitly evaluates dynamic parameters under execution trust. Maximum 10,000 combinations. |
| Project persistence | **Save Project…**, **Open Project…**, **Open Project Worksheet…**, **Use Workspace Project**. Portable archives include worksheets, Python source drafts, supported metadata, solver settings, datasets and column preferences. Loading never executes sources or overwrites original worksheets. |
| Session isolation | Drafts/settings are project-scoped; stored rows and dataset operations enforce project identity. Imported projects start with a fresh Python namespace. |
| Large result access | Database-backed IDs, bounded table/plot pages and streamed CSV. Normal Script requests transfer metadata rather than full row history. |
| 5,000-equation checking | Cached statement parsing and sparse matching remain tested. Semantic scans still rebuild each snapshot. A 2026-09-23 sparse-chain observation measured 201 ms cold and 30 ms for one edit with 4,999 cache hits; a 5,000-block Newton solve took 1.55 s. These are local samples, not general guarantees. |
| Units | Metadata and conservative static dimension checks; no general inference or automatic numerical conversion. |

See [project workflow](project-workflow.md), [headless engine](headless-engine.md), and the dated [verification record](theia-migration.md#verification).

## Module and engine boundaries

The standalone `pies-core` package exposes the public `Engine` API and CLI with no Qt/Theia dependency. Parsing, analysis, parameter evaluation, namespace execution, numerical solving, job events, datasets and project archives have focused services. Runtime coordinates these and the legacy script adapters.

Frontend modules use the versioned `PiesModuleApi`, immutable snapshots and relevant subscriptions. Commands validate source revisions before mutations. A contributed tab supplies its metadata and renderer; module authors receive a template and mock API. The Theia host still coordinates editor lifecycle and actions; this is an explicit adapter boundary, not a claim that all orchestration has vanished. Runtime-installable third-party modules without rebuilding are deferred.

## Deferred groups 5 and 6

The requested scope intentionally excludes detached windows, regex search, Output badges, cross-worksheet guess reuse, source navigation from Graph, advanced plotting, and Python semantic language assistance. It also excludes indexed/generated equation systems, richer unit inference/conversion, function caches, parallel sweeps, package management, additional solver families, complex/ODE/DAE systems and distributable desktop installers. The existing desktop build is distinct from verification of its GUI outside the development sandbox.

Some old controls were never established as working: File callbacks and graph refresh wiring were commented out, solver Edit/Transform was disconnected, and the GUI solver selector changed its label rather than connecting all backend wrappers. Closed issue status or README prose is evidence of intent, not working implementation. The original Qt GUI was not rerun for this update.

## Evidence

Current source, Python regression tests, actual Node/Python worker tests and standalone wheel execution are primary evidence for the contracts above. They do not establish compatibility with every third-party script or numerical model. Historical browser and original-code observations are dated separately in [migration notes](theia-migration.md) and the [roadmap audit](roadmap-audit.md).
