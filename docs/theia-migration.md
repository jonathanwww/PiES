# Theia migration

## Architecture

Theia supplies the workbench, files, editor models, undo/redo, layout, preferences, and Problems view. The PiES extension supplies the engineering panels and equation-language behavior. A per-connection Node service starts two independent persistent Python workers: one for analysis, one for explicit execution. Long solves therefore do not block live validation.

The standalone `pies-core` package exposes a versioned public `Engine` and CLI without Qt or Theia. `language.py` owns parsing; `analysis.py` semantic/structural checks; `grid.py` parameter evaluation and static sweep counts; `namespace.py` explicit Python execution; `solving.py` numerical methods and SCC blocks; `jobs.py` progress envelopes; `storage.py` SQLite datasets; `project.py` portable archives; and `compatibility.py` legacy script adapters. `runtime.py` coordinates these services. See the [headless API](headless-engine.md).

Node process lifecycle stays in `python-worker.ts`; `pies-service.ts` hosts project-scoped jobs and the typed RPC boundary. Wire requests are validated before a solve reserves the worker. Read-only result pages remain available during a calculation, while destructive history and project changes are guarded. Dataset IDs and the active project scope are checked by the store.

UI modules use the versioned `PiesModuleApi`, immutable snapshots, focused subscriptions and explicit actions with source revisions. The seven built-in tabs register through `PiesPanelContribution`; contributors add tabs without editing a central renderer. `PiesState` remains a Theia host coordinator behind this API. Module authors can use the [template and mock](module-api.md), without importing host state or Python internals. Modules currently ship in the application build; runtime installation remains deferred.

`analyze` accepts the complete document and its version, syntax mode, and object metadata. Parsing caches statements by their content; source ranges are rebuilt for the current document. Semantic state is derived from a document snapshot rather than a sequence of add/remove line signals. Diagnostics and the variable table refer to the same document version. An invalid or incomplete expression is not silently dropped to manufacture a supposedly valid solve.

Analysis never evaluates user code. The execution worker owns the Python namespace, results, and solver. After an explicit namespace update, only symbol metadata is sent to the analysis worker. Numerical cancellation is cooperative between residual calls, with process termination as a fallback for an unresponsive user function. The fallback clears execution state and asks the user to update the namespace again. Request timeouts also terminate the owned worker and reject queued requests, rather than merely hiding still-running work. Previously committed rows remain in SQLite.

## Feature contract

The public Qt repository's README described features that were not all wired up. This port distinguishes implemented behavior from those intentions:

| Capability | Port approach |
| --- | --- |
| Equation editing, colors, errors, completions, hover | Native Theia Monaco editor, PiES providers, source-ranged Problems |
| `=` equations and `:=` parameters | Canonical `.pies` syntax |
| Existing `==` equations and `=` parameters | Explicit `.pies-python` mode |
| Objects and settings | Variables/Parameters/Functions, sorting, attribute search, multi-selection and bulk edits; metadata persists by document/symbol |
| Python namespace/functions | Explicit Apply namespace in the execution worker; fresh Script bindings and intentional `EqSys.namespace` exports |
| Parameter sweeps | Cartesian list-valued parameters; fixed tuples/arrays; non-executing static preview or explicit Preview Parameter Sweep |
| Numerical solving | Sparse least squares or Newton; optional dependency blocks, off by default; full residual verification and explicit fallback |
| Progress | Elapsed time, current run/block, completed rows and failed-block context |
| Stop | Cooperative cancellation plus process fallback |
| Results, CSV, plots, dependencies | Separate API-based panels; SQLite pages and storage-side sorting; retained columns; streamed CSV; guesses in the original worksheet |
| Project persistence | Portable source/data archives, project-scoped drafts/settings, isolated imports and explicit source execution |
| Live structural checking | Equation/unknown graph matching; does not prove existence or uniqueness |
| Scripting | Qt-free compatibility adapters for object attributes, source mutation, grids, blocking and named results; see [supported contract](scripting-api.md) |
| Algebraic rearrangement, differential-equation solver | Not provided by the old active solver and not introduced by this UI migration |

The current runtime is designed for real-valued algebraic systems. Strict inequalities and disequalities require different semantics and must be diagnosed rather than interpreted as Boolean residuals. Arbitrary dynamically generated equation collections and complex-valued solving need explicit language/runtime extensions; they are not inferred from Python syntax alone.

Unit checking is necessarily limited by known metadata and the behavior of custom Python functions. Unknown dimensional behavior must not be advertised as validated. A structural match is only an upper bound on numerical rank; duplicate/dependent/inconsistent equations can still fail numerical verification.

## Verification

### Modular-core update — 2026-09-23

The browser and Electron development builds, extension TypeScript compilation and module-template compilation passed for this update. The final `yarn test` run passed 87 Python tests, 106 Node tests and 11 real-worker smoke checks (204 total). The actual Node/Python smoke workload with 5,000 equations observed 706 ms cold analysis and 97 ms for an edit. This is a separate measurement from the in-process sparse-chain probe below; it includes the process bridge but excludes editor debounce and browser rendering.

Python tests exercise the public Engine API, fixed array compatibility, namespace precedence, fresh Script bindings, optional block order/failure/fallback, persistent datasets, archive validation and actual JSON-lines worker concurrency. Node tests exercise contributed modules, immutable snapshots, focused updates and stale edit rejection. The new `yarn test:platform-service` runs actual workers for job progress, pages while solving, CSV/project round-trip, project isolation, malformed settings and timeout recovery. Existing suites continue covering source edits/Undo and the 5,000-equation requirement.

A standalone wheel built with the bundled packaging runtime was imported outside the repository and solved a model without importing Qt. An actual timeout probe killed a warmed worker before a delayed file write, rejected queued work and restarted with a clean namespace. A sparse 5,000-equation chain measured approximately 201 ms cold analysis and 30 ms for one edit with 4,999 cache hits; 5,000-block Newton execution finished in approximately 1.55 s with maximum residual `4.55e-13`. These are local in-process samples, excluding Theia rendering and transport.

A fresh live-browser walkthrough on **2026-09-23** could not be completed: the development sandbox rejected the local server's port binding with `EPERM`. The earlier graphical observations below remain historical. Automated worker/module tests and build checks do not replace this outstanding interactive verification.

This update's source and execution checks supersede the corresponding gaps in the [2026-09-16 audit](roadmap-audit.md). They do not constitute a fresh run of the original Qt GUI or establish universal script/numerical compatibility. The historical counts and graphical observations below are preserved as earlier evidence, not silently relabeled as current measurements.

### Historical verification — 2026-09-16

Tested on 2026-09-16, macOS 26.5.2 ARM64, Node.js 24, Python 3.12.14, Theia 1.75.0 and Electron 42.8.1.

- Browser and Electron development builds and TypeScript compilation pass.
- 52 Python tests cover syntax, recovery, units, sparse matching, numerical results, namespace isolation, cancellation, legacy scripting, source mutations, result history, object references and invalid-data recovery.
- 26 frontend state tests exercise the compiled state with mocked Theia services and an Undo model double: stale versions/documents, edit coalescing, bulk metadata, script conflicts, result history, hidden-source Undo groups, workspace trust, repeated-Stop races and complete CSV exports beyond visible pages.
- 11 service integration checks exercise the actual Node/Python bridge, including 5,000 equations, edit/delete/undo snapshots, solves, namespace propagation, script history/source/metadata round trips, invalid-data rollback and analysis while cancelling a solve.
- 6 Objects and 6 Results checks cover filtering/sorting, selection, numerical edge cases, and actual React rendering at 5,000 objects and 5,000 columns. Rendering remains bounded by pagination.
- Interactive browser testing confirmed syntax highlighting, 5,000 equations/unknowns with zero unmatched entries, incomplete-expression diagnostics and undo recovery, paginated variable/results rendering, and a successful numerical solve. The small welcome example returned `x = 6`, `y = 4`, residual zero.
- Native file search opened the legacy syntax and parameter-sweep examples. The three-load sweep returned three solutions with maximum residual 2.84 × 10^-14, and the plot showed `right` against `load`. Applying a custom Python function and running a script confirmed access to that function, current worksheet variables and solved result rows.

The generated stress worksheet used for those historical measurements had 5,000 equations, 5,000 scalar unknowns and 9,999 graph edges. Editable examples may subsequently change; regression fixtures and generated test inputs define the checked cases. It combines short dependency chains and coupled pairs with a known solution. Measurements on this machine:

| Operation | Observed time |
| --- | ---: |
| Cold Python analysis | 228 ms |
| One-expression edits, 15 samples | 54 ms median; 67 ms p95 |
| Cold analysis through Node process bridge | 671 ms |
| Single edit through Node process bridge | 113 ms |
| Numerical solve invoked in browser | 1.47 s; maximum residual 1.88 × 10^-12 |

Python analysis timings exclude worker startup, the 180 ms editor debounce, transport, rendering and solving. Each single-expression edit reused 4,999 parsed equations. Full document scans and structural matching still run for every snapshot: this is cached parsing with sparse analysis, not a fully incremental semantic graph. These local observations establish the 5,000-equation example; they are not guarantees for dense graphs, expensive functions or arbitrary nonlinear systems. The table above records the initial port. Raw analysis measurements are in [benchmark-5000.json](benchmark-5000.json); reproduce the analyzer-only check with `yarn benchmark`.

After adding compatibility, an in-process `Runtime.analyze` check (including adapter/metadata synchronization) measured **252 ms cold; 80 ms median / 84 ms p95** across 15 one-expression edits, each reusing 4,999 statements. It excludes startup, transport, editor debounce/rendering and solving. [Raw runtime timings and source hashes](benchmark-5000-compatibility.json) distinguish this measurement from the narrower analyzer benchmark. The final process-bridge smoke test observed 752 ms cold and 116 ms for an edit; these are individual observations, not latency guarantees.

The browser was restarted successfully after rebuilding. The macOS development sandbox prevented filesystem watchers from starting, so external file-change detection was not verified there; editor changes, saving, analysis and solving worked. Electron's build, native-module loading and FFmpeg checks pass. Its graphical process aborted in macOS application registration before app JavaScript ran, so **desktop GUI startup is unverified** in this environment. Test `yarn start:desktop` in a normal terminal before distribution.

The four parity areas added after the first port are documented in [feature parity](feature-parity.md) and the [scripting API](scripting-api.md). Browser verification exercised bulk guesses/bounds, three-row sweep results, sorting, column visibility, naming, selected-row guess reuse, simultaneous Script/Results panels and the unchanged original bundled script. Script-driven source insertion and single-action Undo were verified in Monaco, result renames appeared in the UI, and Output was docked alongside Script and Results, then returned to its left-side button. A final reload verified Theia-registered Python buffers without the temporary-model resolution errors found during development.

## Project and module workflow

Use **PiES → Save Project…** for a `.pies-project` archive and **Open Project…** to import it into separate project resources. **Open Project Worksheet…** chooses another worksheet; **Use Workspace Project** switches back to the filesystem project. Archive opening restores sources, metadata/settings and datasets without executing Python or overwriting source files. Namespace/Script drafts are project-scoped. See [project workflow](project-workflow.md) for exact commands and limitations.

The **Solve dependency blocks separately** checkbox in Solver settings defaults to off. It applies to structurally square equality systems; constraints, non-square models and incomplete matchings report a whole-system fallback. Full residual verification remains mandatory. Static analysis never evaluates parameter calls for a count; the explicit **Preview Parameter Sweep** command does, subject to execution trust. The bottom-bar button continues to say **Solve system** throughout.

Groups 5 and 6 of the accumulated plan were deliberately deferred: extra panel features and language services, indexed/generated equations, more extensive unit support, caching/parallelism, environment tooling, additional solver families, desktop packaging and runtime-installable modules are outside this update.

## Operational scope

The development launchers run the current Theia application locally. The former Qt application, its dependencies and launch instructions were removed on 2026-09-23; historical comparisons above describe the earlier source baseline. The supported Qt-free `EqSys`/`Results` scripting adapters remain in `pies_core`. Electron development builds and browser builds are separate targets. Installer packaging, signing, auto-updates, public hosting and authentication are separate distribution work. Arbitrary Qt scripting internals remain unsupported.
