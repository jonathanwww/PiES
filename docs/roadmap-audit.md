# PiES functionality, architecture and roadmap audit

## Implementation update — 2026-09-23

The user authorized groups **1–4** of the accumulated plan, with block solving exposed as a setting, and explicitly deferred groups **5–6**. The update below supersedes the old status findings. The complete **2026-09-16** source/issue audit remains preserved afterward; phrases such as “current defect” in that historical section refer to commit `e8bd62f`, not today's implementation. The GitHub issue counts and contents were last researched on that earlier date and were not rechecked for this implementation update.

| Authorized group | Implemented | Boundary / remaining qualification |
| --- | --- | --- |
| **1. Correctness and compatibility** | Timeouts terminate owned Python workers; queued requests reject and a fresh process can start. Settings ranges agree. Lists sweep; fixed tuples/arrays do not. Script bindings are fresh; persistent exports use `EqSys.namespace`. Namespace names win collisions with a warning. | User code still has ordinary Python permissions and mutable-reference semantics. A hard reset loses live namespace state; prior committed dataset rows remain stored. |
| **2. Modular foundation** | Standalone `Engine` API/CLI and installable Qt-free package; separate analysis, grid, namespace, solver, job, dataset and project services. Versioned module SDK, immutable snapshots, focused subscriptions, revision checks, contributed tab registration, template and mock. Built-in panels use the same API. | Host state still coordinates editor/workbench behavior. Existing compatibility adapters intentionally access internal document helpers. No claim of arbitrary hot-installable modules or complete elimination of coordination code. |
| **3. Saving and large results** | Portable `.pies-project` source/data archives, project-scoped drafts/settings/metadata, SQLite datasets, page queries, storage-side sorting, streamed CSV, retained result columns and lazy Script datasets. | Archives save source and supported data, not arbitrary live Python objects or installed environments. Explicit NumPy `.data` access still materializes the requested matrix. |
| **4. Solving workflow** | Off-by-default **Solve dependency blocks separately** setting; dependency-ordered SCC execution; bounds and whole-system residual validation; explicit fallback. Elapsed/run/block progress, arriving rows, failed-block context, static and explicitly requested dynamic sweep previews. Fixed **Solve system** label retained. | Block execution applies to structurally square equalities. Other systems fall back; Newton's own square/equality restriction still applies. Previewing dynamic parameters executes them and may repeat stateful effects when Solve runs later. |

User-facing instructions: [project workflow](project-workflow.md). Developer contracts: [module API](module-api.md), [headless engine](headless-engine.md), [scripting API](scripting-api.md). The [current parity table](feature-parity.md) is the current source of truth for implemented versus deferred behavior.

### Deferred by request

Group 5 remains deferred: detached windows, regex Objects search, Output error badges, cross-worksheet guess reuse, Graph source navigation, advanced plotting and Python completion/signature/type services. Group 6 remains deferred: indexed/generated equations and collections, broader units, parallel sweeps/caches/further incremental semantics, environment/package management, extra numerical families, complex/differential systems, packaged desktop distribution and runtime installation of modules without a rebuild.

### Verification for this update

Primary execution evidence includes Python core/compatibility/storage/project/wire tests and actual Node/Python integration. New checks cover fixed arrays, fresh Script bindings, collision precedence, coupled block order, fallback/failure, dataset paging during an active solve, guarded mutations, project isolation, archive round-trip without executing sources, and malformed-request recovery. A warmed-worker timeout test uses a 60 ms limit against a delayed 400 ms file write; the process is killed, the file does not appear, queued work rejects and a new worker starts cleanly. This specifically replaces the old reproduced timeout defect.

The standalone wheel was built and used outside the repository to solve a model without importing Qt. A local 5,000-equation sparse-chain probe measured about 201 ms cold analysis and 30 ms after one edit (4,999 cached statements); optional 5,000-block Newton execution completed in about 1.55 s with maximum residual `4.55e-13`. These are single local observations, excluding browser overhead, not guarantees for dense systems or expensive user functions. Existing 5,000-equation regression tests remain required.

The original Qt GUI was not rerun. Historical browser and platform limitations remain dated in [migration verification](theia-migration.md#verification); implementation and automated tests should not be presented as a new full graphical walkthrough.

## Historical audit — 2026-09-16 (superseded status snapshot)

Reviewed on **2026-09-16** against Theia application commit **`e8bd62f`** and preserved Qt baseline **`e26804039e6a2de213bca52cd2fc54f26f12658b`**. This review changes documentation only.

Historical-source note: the Qt application was deleted from the current tree on 2026-09-23. Qt paths shown in inline code below identify source examined at the audit baseline, rather than files available in the current checkout. The dated findings are retained as historical evidence.

### Assessment

All seven original panels are present, and the main Objects, Script and Results workflows are implemented. Exact behavior is not fully compatible. The most consequential gaps are fixed-array parameter semantics, block-by-block numerical execution, live solve progress, complete project persistence and large-result storage. Two current defects also need correction: worker timeouts and inconsistent solver-settings validation.

The old roadmap contains unfinished ideas as well as tasks that the port now addresses. A closed issue, README claim or visible control was not counted as proof that the feature worked. The original Qt GUI was not rerun.

### Working legacy behavior still missing or changed

| Capability | Original evidence | Current behavior and consequence |
| --- | --- | --- |
| **Fixed arrays/tuples as parameters** | Parameter classification (`eqsys/equationsystem.py`) treated only lists as sweep axes. An isolated probe of unchanged legacy helpers confirmed arrays/tuples could remain fixed data. | [Sweep expansion](../pies_core/runtime.py) turns tuples and 1-D NumPy arrays into sweep values; 2-D parameter arrays are rejected. This can silently change one intended calculation into several different calculations. Fixed arrays in Namespace still work. **Compatibility fix needed.** |
| **Block-by-block solving** | Solver interface (`eqsys/solve/solver_interface.py`) computed dependency blocks, solved each and passed values to later blocks. An unchanged-method probe confirmed separate ordered blocks for `x == 2` and `y == x + 1`. | [Runtime](../pies_core/runtime.py) solves the whole assembled sparse system. [Compatibility](../pies_core/compatibility.py) exposes structural blocking for inspection, but that does not execute blocks. This is a missing strategy and failure-localization capability, not evidence that the same equations are generally unsolvable. |
| **Live solve progress** | Controller (`controller/controller.py`), elapsed timer (`view/widgets/statusbar.py`), solver (`eqsys/solve/solver_interface.py`) and results (`eqsys/solve/result.py`) connect elapsed time, current run/block and completed-row updates. | The [protocol](../theia-extension/src/common/pies-protocol.ts) returns a completed result without streaming progress. The shared status bar shows busy state, but no running elapsed timer, completed/total runs, block progress or arriving result rows. Keep the button label fixed while adding progress beside it. |
| **Pre-solve sweep count** | Top bar (`view/widgets/topbar.py`) connected system changes to a run-count preview. | Counts currently cover equations and unknowns. A sweep preview needs safe static counting or explicit preflight; it should not execute arbitrary parameter code on every keystroke. |
| **Script globals** | Python panel (`view/widgets/python.py`) supplied fresh `EqSys`/`Results` globals to each run. | [Runtime](../pies_core/runtime.py) executes Script in the persistent namespace. Temporary script variables can affect later equation interpretation. The supported public adapter exists, but arbitrary Qt/private APIs are not compatible. |
| **Namespace/parameter collisions** | Old solver (`eqsys/solve/solver_interface.py`) let namespace values override parameters. | [Current runtime](../pies_core/runtime.py) gives worksheet parameters precedence, with an [analysis warning](../pies_core/analysis.py). Namespace `a=10` plus parameter `a=2` changes from 10 to 2. This needs an explicit migration policy, not an accidental merge-order dependency. |
| **Results selection behavior** | Qt Results (`view/widgets/results.py`) retained hidden columns per table and matched selected values to current variable names. | [Results](../theia-extension/src/browser/pies-results.tsx) resets chosen columns when switching entries; [state](../theia-extension/src/browser/pies-state.ts) restricts guess reuse to the original worksheet URI. Rename/delete, row selection, sorting, full/chosen-column CSV and script-created datasets are present. |
| **Detached panels** | Dock controls (`view/dock.py`) supported floating and re-docking native windows. | All seven [Theia widgets](../theia-extension/src/browser/pies-widget.tsx) dock independently inside the app, but do not opt into extraction to separate windows. |
| **Objects regex search** | Qt table (`view/widgets/object_table.py`) filtered using regular expressions. | [Objects](../theia-extension/src/browser/pies-objects.tsx) searches literal words. Tabs, sorting, metadata editing and bulk changes are present. Invalid units are diagnosed after editing rather than rejected before committing the cell. |
| **Output notification** | Window (`view/window.py`) colored the Output side button red for error output. | The [log](../theia-extension/src/browser/pies-state.ts) retains the latest 200 messages but has no equivalent side-button badge. |
| **Additional solver helpers** | Numerical wrappers (`eqsys/solve/solvers.py`) include minimization and solver comparison; an isolated minimization probe succeeded. | Current numerical choices are least squares and Newton. The old GUI selector only changed its label, so additional wrappers are missing backend capability, not a lost working GUI selector. |
| **Plot interactions** | Qt Plot (`view/widgets/plot.py`) was a sine-wave demo with a slider and PyQtGraph interactions. | [Theia Plot](../theia-extension/src/browser/pies-visuals.tsx) plots actual result rows with axis selectors, but lacks interactive pan/zoom, export and richer scientific-chart controls. Restoring the demo itself has little product value. |

#### Concrete parameter compatibility example

Legacy worksheet:

```python
p = np.array([1, 2])
x == np.sum(p)
```

Current canonical equivalent:

```text
p := np.array([1, 2])
x = np.sum(p)
```

The legacy helper probe evaluated one solution, `x = 3`. The current runtime produced two runs, `x = 1` and `x = 2`. A tuple has the same difference; a 2-D array previously usable as fixed data is rejected. Defining `p` in Namespace preserves the fixed-array calculation in the current app. These probes establish the specific semantic difference, not full execution parity of the old GUI.

### Current defects, separate from missing features

1. **A request timeout leaves Python running.** [PythonWorker.request](../theia-extension/src/node/python-worker.ts) removes the pending request and rejects its promise without stopping the process. [Service cleanup](../theia-extension/src/node/pies-service.ts) clears the active operation, so subsequent Stop has no active job to cancel. A fresh isolated probe used a harmless 500 ms sleep and a shortened 60 ms request timeout: rejection occurred after 62 ms, the next health request waited another 451 ms, and the script's later assignment was present. The probe worker was disposed. Production solve and Python-execution limits are longer; the lifecycle defect is the same.
2. **Settings validation differs between UI and backend.** [Frontend validation](../theia-extension/src/browser/pies-state.ts) accepts any finite positive tolerance and positive safe-integer iteration count. [Runtime validation](../pies_core/runtime.py) permits tolerance only from `1e-14` to `1`, and iterations from `1` to `100000`. For example, tolerance `2` or `100001` iterations passes the form's validator but is rejected by Solve. Both backend failures were reproduced. Use one shared contract for the accepted ranges.

The earlier settings-notification defect is **fixed**: `updateSolverSettings` atomically validates, increments the configuration revision and notifies consumers. It should not remain on the unresolved list. Normal Stop and forced-process fallback also exist; their success does not cover the timeout path above.

### Original TODO list

The public list currently contains **one open issue and 21 closed issues**. The open [Roadmap #24](https://github.com/jonathanwww/PiES/issues/24), opened 2023-08-04, is the main wishlist. Its requests map to the port as follows; this review does not change GitHub issue statuses.

| Roadmap area | Implemented now | Still missing or partial |
| --- | --- | --- |
| Theia migration / GUI refactor | Seven native panels, Monaco editors, shared native bottom controls, separate Python backend. | Shared coordinator still owns many features; desktop graphical startup outside the sandbox and packaged distribution remain unverified. |
| Parameter caching / dependencies | Parameters are reevaluated; missing parameter dependencies are diagnosed rather than invented as unknowns. | Collision controls are limited; fixed-data versus sweep semantics need correction. Legacy parameter-value caching was commented out, so it is not a working cache to restore. |
| Namespace and unit updates | Symbol snapshots, object metadata and conservative AST unit checks. | Dependency-directed semantic invalidation, complete dimensional inference and numerical unit conversion. |
| Indexed/generated unknowns | Scripts can generate explicit scalar-name equation text. Known namespace arrays can be indexed. | Unknowns such as `x[i]`, vectors and matrices of unknowns. |
| Equation collections / language expansion | Scalar equations, parameters, multiline expressions and two explicit file dialects. | Native lists/generators of equations, namespace equation collections, decorated equation-system functions, tuple declarations and multiple semicolon-separated worksheet statements. Ordinary Python scripts may use normal Python syntax. |
| Parameter iterables | List/comprehension/tuple/1-D-array sweeps with a 10,000-run cap. Scalar reductions over generators can work. | General iterable/generator sweep values and unambiguous fixed-array parameters. Sweep support is not equation-generation support. |
| Efficient widgets | Bounded Objects and Results rendering; paged column chooser and memoized result sorting. | Narrow per-entity updates; bounded dataset memory, paged transfer and streamed export. |
| Save/load | Normal worksheet files; browser-stored object metadata and Python drafts. | A portable project containing namespace/script sources, metadata, solver options and result history. Python draft keys are global to the browser origin, not workspace-scoped. Solver options and results are session-only. |
| Preferences / operators | Working solver settings and extension-selected `.pies` / `.pies-python` dialects. | General application preferences and configurable operator mappings. |
| Package / namespace tooling | Explicit Namespace Apply, symbol list and selected Python environment. | In-app package/environment management, explicit namespace export controls and richer live inspection. |
| Stop solver | Ordinary cancellation with process fallback. | Correct timeout cleanup. Forced termination necessarily loses execution-process state and now triggers reanalysis. |
| Function cache / fast residuals | Cached parsing and compiled expressions; sparse Jacobian structure. | Deterministic-function memoization and optimized residual kernels. Caching must specify purity and invalidation because user functions may be stateful. |
| Multicore solving | Separate analysis and execution processes preserve responsiveness. | Parallel parameter runs or numerical function evaluation; sweep execution is serial. |
| Differential equations | Real scalar algebraic residual solving. | ODE/DAE models, integration and related decorators. General complex solving is also unsupported, but was not established as working in the Qt pipeline. |
| Diagnostics / editor assistance | Source diagnostics, Problems, PiES completion/hover and bracket handling. | Python semantic completion, lint/type checking, argument hints and equation calltips. Monaco Python coloring is not a Python language service. |
| Blocking / graph | Sparse structural matching, script-accessible blocks, paginated dependency graph. | Block-by-block numerical execution, failed-block feedback and graph status modes. Node-to-source navigation would also improve the current graph. |
| Plotting | Basic chart of actual result data. | Pan/zoom, export, multiple curves and broader scientific-plot workflows. |

Selected closed issues reinforce scope, not completion: [#18](https://github.com/jonathanwww/PiES/issues/18) requested an equation generator; [#23](https://github.com/jonathanwww/PiES/issues/23) described graph modes, physics and refresh work; [#22](https://github.com/jonathanwww/PiES/issues/22) described result data/tabs; [#17](https://github.com/jonathanwww/PiES/issues/17) requested complete-state saving; [#14](https://github.com/jonathanwww/PiES/issues/14) supplied a blocking-ambiguity example without a resolution explanation. All 21 closed titles were screened; only these five closed issue bodies were inspected.

Several apparent omissions were never established as working old features: file-menu save/load callbacks and graph refresh/mode callbacks were commented out; settings tabs were empty; solver Edit/Transform actions were disconnected. The old Help dialog pointed to a nonexistent text path. Its Stop used QThread exit without interrupting numerical computation. README claims of general equation collections, complex or correct inequality solving do not outweigh those implementation limits. Current `<=`/`>=` feasibility checks, source diagnostics and real-results plotting improve on those areas.

### Scale and code separation

A fresh local `Runtime.analyze` observation on a **5,000-equation sparse chain** measured **243 ms cold**, then **71.8 ms median / 76.4 ms p95** over 15 one-expression edits, with 4,999 parsed statements reused per edit. This includes Python analysis but excludes RPC transport, the 180 ms debounce, browser rendering and numerical solving. Confidence is high for this measured case and moderate for generalizing to other sparse documents; it establishes no bound for dense graphs or expensive functions. [Earlier saved measurements](benchmark-5000-compatibility.json) are a separate run.

The old line-count bookkeeping has been replaced. However, [statement caching](../pies_core/language.py) is only one stage: [analysis](../pies_core/analysis.py) still scans the document, rebuilds name/dependency relationships, checks units and performs structural matching for each snapshot. Further incremental work should be driven by measurements, while preserving the 5,000-equation checks.

| Boundary | Current separation | Remaining coupling |
| --- | --- | --- |
| Panels | [Objects](../theia-extension/src/browser/pies-objects.tsx), [Results](../theia-extension/src/browser/pies-results.tsx), [Python/Output](../theia-extension/src/browser/pies-python.tsx), [Plot/Graph](../theia-extension/src/browser/pies-visuals.tsx) are separate components and widget instances. | Every widget listens to broad shared notifications; some child components also subscribe. Unrelated events can rebuild Objects data. Sharing editor components is reasonable and is not itself a modularity problem. |
| State | [PiesState](../theia-extension/src/browser/pies-state.ts) supplies explicit actions and current snapshots. | Analysis scheduling, execution, object settings, persistence, history, CSV and editor edits remain together. Split by responsibility before expanding these features. |
| Workbench / language | [Contribution](../theia-extension/src/browser/pies-contribution.ts), [status bar](../theia-extension/src/browser/pies-status-bar.ts) and [status derivation](../theia-extension/src/browser/pies-solve-status.ts) are separate. | Workbench commands and language providers still share the main contribution class. |
| Process boundary | [Service](../theia-extension/src/node/pies-service.ts) and [worker](../theia-extension/src/node/python-worker.ts) separate orchestration from process lifecycle. | Timeout/cancel behavior needs one consistent operation lifecycle. |
| Python | [Language](../pies_core/language.py), [analysis](../pies_core/analysis.py), [runtime](../pies_core/runtime.py) and [compatibility](../pies_core/compatibility.py) are separate modules. | Runtime combines namespace, scripting, sweeps and numerical solving; compatibility calls private mutation helpers. A solver service and explicit document/result operations would provide clearer boundaries. |

**Result rendering is bounded; storage is not.** Complete history remains in browser memory and is sent with Script requests. The compatibility adapter copies result envelopes/data and builds NumPy matrices. CSV is assembled in memory too. A 10,000-row sweep limit combined with 5,000 columns is still a large dataset. Persisted datasets referenced by ID, paged retrieval and streamed export would address this without changing the panel UI.

### Recommended implementation order

1. **Correctness:** stop timed-out workers, align settings bounds, and distinguish fixed arrays/tuples from sweep axes. Specify migration behavior for namespace collisions and Script globals.
2. **Daily workflow:** add portable project saving with workspace-scoped drafts and a result-storage service; retain each result's column choices. These also create useful module boundaries.
3. **Long solves:** restore block execution where appropriate, publish elapsed/run/block progress and completed rows, then show sweep preflight counts and failed-block context. Preserve the fixed Solve system label.
4. **Authoring:** implement indexed/generated equations with explicit semantics, and connect Python language assistance. Keep the 5,000-equation regression checks.
5. **Secondary parity and polish:** detached windows, regex search, Output badge, richer plotting, graph source navigation and distributable desktop builds. Prioritize these according to actual usage.

### Search boundaries and evidence quality

Search question: what implemented Qt functionality, current defects, and original planned capabilities remain absent or materially different in the local Theia port?

Coverage: the preserved baseline and local port through `e8bd62f`; original app/controller/model/widget wiring; current language/runtime/bridge/panel code and existing tests; the public open/closed GitHub issue lists, all of Roadmap #24, all 21 closed titles and the five selected closed issue bodies linked above. Searches followed feature names and their callbacks (solve, blocks, results, parameters, namespace, Script, save/load, graph, plot, settings, timeout and caching). Issue text was read on 2026-09-16. No additional date or language filter was applied; the repository and its issue tracker define scope.

Excluded: unpublished branches/releases, external reviews, derivative tutorials, unsupported README claims as implementation proof, and full inspection of the other 16 closed issue bodies. The original Qt GUI, a fresh end-to-end browser walkthrough and a full automated suite were not rerun for this audit. The live workspace was left intact; no user examples were changed. Earlier automated and browser results are prior evidence, distinguished from the fresh isolated probes.

| Evidence | Type and weight | Independence and limits |
| --- | --- | --- |
| Preserved Qt callbacks and model code | Primary implementation; high confidence about connected behavior and missing handlers. | All are parts of one implementation, not independent confirmations. Does not prove every legacy runtime case. |
| Current source and existing tests | Primary implementation plus prior execution evidence; high for checked contracts. | Tests and implementation concern the same system; coverage is not universal equivalence. |
| Fresh timeout, settings, fixed-parameter, blocking and minimization probes | Primary execution evidence; high for the reported cases. | Isolated helper/process tests, not a complete legacy GUI run. Timeout was shortened to reproduce the lifecycle behavior. |
| Fresh 5,000-equation analysis observation | Primary local performance measurement; high for that sample, moderate for broader inference. | One sparse workload/environment; excludes browser and solving time. |
| GitHub Roadmap #24 and selected original issues | Primary evidence of author intent; high for what was requested, no weight as proof of implementation. | Same project/author context, not independent validation. Closed status is not a feature test. |
| Original README | Descriptive project claims; low implementation weight without source or execution support. | Same-project documentation, with aspirational claims. |

The [feature-parity summary](feature-parity.md) records what is already present. Outline removal, the stable Solve system label and shared bottom controls were requested changes, not regressions.
