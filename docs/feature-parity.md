# PiES → Theia feature parity

Updated 2026-09-16 after implementing the four requested parity areas. The original reference is public PiES commit `e26804039e6a2de213bca52cd2fc54f26f12658b`. The first Theia port at `c7c490b` supplied the equation editor and solver but had gaps in Objects, scripting, independent panels, and the results grid. The current working implementation closes those gaps within the explicit scripting contract below.

## Seven independent panels

The original [dock wiring](../view/dock.py) defines **Script, Plot, Output on the left** and **Objects, Namespace, Graph, Results on the right**. The port now registers all seven as separate native Theia widgets, each with its own side button and **PiES → Open …** command. Panels can be moved between Theia dock areas and used together. Existing layouts are retained; saved panel order may differ from a new workspace. Independent native OS floating windows are not provided.

| Panel | Current implementation | Remaining difference |
| --- | --- | --- |
| **Objects** | Variables, Parameters and Functions; search across attributes; sorting; individual edits; multi-selection; select all matching objects across pages; one bulk update for guesses, bounds and units. Parameter/function units are editable. | Functions are those called by the worksheet; Namespace shows available Python symbols. |
| **Script** | Monaco Python editor, Run and keyboard shortcut; supported `EqSys`/`Results` compatibility API; real worksheet changes with Undo; named history access. Original bundled script runs unchanged. | Supported adapter, not arbitrary Qt/QObject internals or every former private solver API. See [contract](scripting-api.md). |
| **Namespace** | Separate Monaco Python editor, Apply, unapplied-change indication, available symbols. Failed updates preserve the previous working namespace. | Old environment/code is not automatically imported. Additional libraries can be installed in the selected Python environment. |
| **Output** | Independent cumulative console, timestamps, errors, Clear; retains the latest 200 messages. | No reproduction of the old colored side-button notification. |
| **Results** | Named history; rename/delete; full solution-by-variable grid; choose visible columns; sort; row/column pagination; select a solution and reuse its guesses; all/chosen-column CSV; script-created and edited datasets. No 20-run history cap. | History is in-memory session state. A portable saved project format remains separate work. |
| **Plot** | Select axes and plot actual result rows, independently of Results. | The old panel plotted a demo sine wave. Its slider and PyQtGraph pan/zoom are not reproduced. |
| **Graph** | Paginated equation–unknown dependencies, filtering and source navigation. | No old block/status graph modes. Their original refresh wiring was commented out; script-level structural blocking is now available. |

Primary implementations: [widget registration](../theia-extension/src/browser/pies-widget.tsx), [Objects](../theia-extension/src/browser/pies-objects.tsx), [Python/Output](../theia-extension/src/browser/pies-python.tsx), [Results](../theia-extension/src/browser/pies-results.tsx), [Plot/Graph](../theia-extension/src/browser/pies-visuals.tsx).

## Scripting compatibility

The port now supports the original public workflows represented by the bundled script and core model methods:

- Object attributes such as `.starting_guess`, `.lower_bound`, `.upper_bound`, `.unit`, plus the current dictionary notation.
- Equation/parameter insertion, replacement and deletion; actual worksheet text updates in either supported dialect.
- `EqSys.functions`, `EqSys.grid.get_grid()`, grid changes, and structural `EqSys.blocking()`.
- `Results.entries`, NumPy entry data, create/rename/delete/add/commit, and complete frontend history round trips.
- Captured output, partial changes before an exception, and explicit errors for invalid result data. Concurrent editor changes are preserved with a separate proposed worksheet for review.

[The scripting reference](scripting-api.md) defines exact behavior and limits. [The runnable example](../examples/legacy-script.py) demonstrates metadata and derived datasets after solving the parameter sweep. Undo reverses a script's **worksheet text change**, not its Python globals, object metadata or result history.

## Editing, solving and scale

| Capability | Status |
| --- | --- |
| Editing, colors, completion, hover, Undo and diagnostics | Theia/Monaco plus source-ranged analysis and Problems; no Qt line-event counters. |
| Canonical and legacy syntax | `.pies`: `=` equations / `:=` parameters. `.pies-python`: `==` equations / `=` parameters. `.py` is not automatically an equation document. |
| 5,000-equation checking | Automated analysis and process-bridge checks; cached statement parsing and sparse graph matching. Current full Python runtime observation: 252 ms cold; 80 ms median / 84 ms p95 for one-expression edits. Excludes debounce, transport, rendering and solving. |
| Large Objects and Results views | Objects render 50 rows per page. Results default to 25 rows × 8 columns; maximum 50 × 12. Column chooser renders 40 items per page. Tests render a 5,000-object view and a 5,000-column × 200-row dataset to verify bounded output. |
| Solve / Stop | Sparse least squares and Newton; residual verification; separate analysis/execution workers; cancellation with process fallback. |
| Sweeps | Cartesian lists/tuples/1-D arrays and dependent parameters; maximum 10,000 combinations, independent of equation count. |
| Units | Metadata for variables, parameters and functions; conservative static checks. No automatic numeric unit conversion or general proof of custom-function dimensions. |
| Files | Native Theia open/save/search. Object metadata and Python input text persist in browser storage by workspace/document as appropriate. |

See [migration measurements](theia-migration.md#verification) and [raw current runtime timings](benchmark-5000-compatibility.json). The 5,000-equation example does not guarantee performance for arbitrary dense graphs or expensive nonlinear functions. Structural matching does not prove numerical rank, feasibility or uniqueness.

## Remaining scope

These are not included in the four completed areas:

- Live run/block progress and a pre-solve sweep-count preview.
- Portable session/project saving that includes history, Python state and metadata.
- Advanced block graph UI, extra solver plug-ins, residual-transform editors, complex or differential-equation solving.
- Signed installers, auto-updates, public multi-user hosting, and desktop GUI verification outside the development sandbox.

The original README described several unfinished controls. File-menu callbacks, graph refresh/block wiring, solver Edit/Transform, About and Check for updates were missing or commented out. The original Stop handler did not interrupt the synchronous solve. These claims should not be treated as working features that must share an identical implementation.

Numerical implementation differs intentionally: the port solves an assembled sparse system rather than the old block solver. The UI exposes least squares and Newton, not the former minimization/comparison wrappers. Current defaults are tolerance `1e-8` and 200 iterations. CoolProp is available; the old default namespace's `autograd.numpy` requires installing Autograd separately.

## Scope and evidence

This is a source and execution audit of the preserved Qt repository and local Theia port as of 2026-09-16. It excludes unpublished PiES versions, external reviews and claims inferred only from labels. The original Qt GUI was not rerun.

| Evidence | Weight and limits |
| --- | --- |
| Original signal wiring, callbacks and model methods | Primary evidence; high confidence about which controls are connected, not proof that every legacy runtime case works. |
| Current implementation plus automated core/state/rendering/process tests | Primary implementation and execution evidence for the checked contracts. Not proof of every third-party script or numerical system. |
| Interactive browser checks | Primary evidence for the exercised panel, bulk-edit, solve, table, Python and source-edit workflows. |
| Original README and TODOs | Intent only; excluded as proof of working functionality. |

Primary legacy sources: [app wiring](../app.py), [Objects](../view/widgets/object_table.py), [Results](../view/widgets/results.py), [equation model](../eqsys/equationsystem.py), [result manager](../eqsys/solve/result.py), [solver interface](../eqsys/solve/solver_interface.py), [controller](../controller/controller.py), [menus](../view/menu.py).
