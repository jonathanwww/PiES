# Theia migration

## Architecture

Theia supplies the workbench, files, editor models, undo/redo, layout, preferences, and Problems view. The PiES extension supplies the engineering panels and equation-language behavior. A per-connection Node service starts two independent persistent Python workers: one for analysis, one for explicit execution. Long solves therefore do not block live validation.

The backend remains independent of the UI: `language.py` owns parsing, `analysis.py` owns semantic/structural checks, `compatibility.py` owns the legacy scripting adapters, and `runtime.py` coordinates explicit execution and solving. Node process lifecycle is isolated in `python-worker.ts`; `pies-service.ts` routes typed RPC requests. UI modules separately implement Objects, Results, Python/Output, and Plot/Graph. Seven native Theia widgets share document state without importing Qt.

`analyze` accepts the complete document and its version, syntax mode, and object metadata. Parsing caches statements by their content; source ranges are rebuilt for the current document. Semantic state is derived from a document snapshot rather than a sequence of add/remove line signals. Diagnostics and the variable table refer to the same document version. An invalid or incomplete expression is not silently dropped to manufacture a supposedly valid solve.

Analysis never evaluates user code. The execution worker owns the Python namespace, results, and solver. After an explicit namespace update, only symbol metadata is sent to the analysis worker. Numerical cancellation is cooperative between residual calls, with process termination as a fallback for an unresponsive user function. The fallback clears execution state and asks the user to update the namespace again.

## Feature contract

The public Qt repository's README described features that were not all wired up. This port distinguishes implemented behavior from those intentions:

| Capability | Port approach |
| --- | --- |
| Equation editing, colors, errors, completions, hover | Native Theia Monaco editor, PiES providers, source-ranged Problems |
| `=` equations and `:=` parameters | Canonical `.pies` syntax |
| Existing `==` equations and `=` parameters | Explicit `.pies-python` mode |
| Objects and settings | Variables/Parameters/Functions, sorting, attribute search, multi-selection and bulk edits; metadata persists by document/symbol |
| Python namespace/functions | Explicit Update Namespace in execution worker |
| Parameter sweeps | Cartesian product of list-valued parameters |
| Numerical solving | Sparse SciPy least squares and residual verification |
| Stop | Cooperative cancellation plus process fallback |
| Results, CSV, plots, dependencies | Separate native panels; complete sweep grid, chosen columns, named history, reuse guesses; bounded rendering |
| Live structural checking | Equation/unknown graph matching; does not prove existence or uniqueness |
| Scripting | Qt-free compatibility adapters for object attributes, source mutation, grids, blocking and named results; see [supported contract](scripting-api.md) |
| Algebraic rearrangement, differential-equation solver | Not provided by the old active solver and not introduced by this UI migration |

The current runtime is designed for real-valued algebraic systems. Strict inequalities and disequalities require different semantics and must be diagnosed rather than interpreted as Boolean residuals. Arbitrary dynamically generated equation collections and complex-valued solving need explicit language/runtime extensions; they are not inferred from Python syntax alone.

Unit checking is necessarily limited by known metadata and the behavior of custom Python functions. Unknown dimensional behavior must not be advertised as validated. A structural match is only an upper bound on numerical rank; duplicate/dependent/inconsistent equations can still fail numerical verification.

## Verification

Tested on 2026-09-16, macOS 26.5.2 ARM64, Node.js 24, Python 3.12.14, Theia 1.75.0 and Electron 42.8.1.

- Browser and Electron development builds and TypeScript compilation pass.
- 52 Python tests cover syntax, recovery, units, sparse matching, numerical results, namespace isolation, cancellation, legacy scripting, source mutations, result history, object references and invalid-data recovery.
- 26 frontend state tests exercise the compiled state with mocked Theia services and an Undo model double: stale versions/documents, edit coalescing, bulk metadata, script conflicts, result history, hidden-source Undo groups, workspace trust, repeated-Stop races and complete CSV exports beyond visible pages.
- 11 service integration checks exercise the actual Node/Python bridge, including 5,000 equations, edit/delete/undo snapshots, solves, namespace propagation, script history/source/metadata round trips, invalid-data rollback and analysis while cancelling a solve.
- 6 Objects and 6 Results checks cover filtering/sorting, selection, numerical edge cases, and actual React rendering at 5,000 objects and 5,000 columns. Rendering remains bounded by pagination.
- Interactive browser testing confirmed syntax highlighting, 5,000 equations/unknowns with zero unmatched entries, incomplete-expression diagnostics and undo recovery, paginated variable/results rendering, and a successful numerical solve. The small welcome example returned `x = 6`, `y = 4`, residual zero.
- Native file search opened the legacy syntax and parameter-sweep examples. The three-load sweep returned three solutions with maximum residual 2.84 × 10^-14, and the plot showed `right` against `load`. Applying a custom Python function and running a script confirmed access to that function, current worksheet variables and solved result rows.

The checked-in stress worksheet has 5,000 equations, 5,000 scalar unknowns and 9,999 graph edges. It combines short dependency chains and coupled pairs with a known solution. Measurements on this machine:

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

## Operational scope

The development launchers run locally and preserve the legacy Qt source. Electron development builds and browser builds are separate targets. Installer packaging, signing, auto-updates, public hosting, authentication, and migration of arbitrary Qt scripting internals are separate distribution work.
