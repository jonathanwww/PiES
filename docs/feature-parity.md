# PiES → Theia feature parity

Updated 2026-09-16 against application commit `e8bd62f`. The original reference is public PiES commit `e26804039e6a2de213bca52cd2fc54f26f12658b`. The first Theia port at `c7c490b` supplied the equation editor and solver but had gaps in Objects, scripting, independent panels, and the results grid. Those four areas now have their main workflows, with the remaining differences below and a detailed [roadmap and gap audit](roadmap-audit.md). This is not a claim of complete legacy compatibility.

## Seven independent panels

The original [dock wiring](../view/dock.py) defines **Script, Plot, Output on the left** and **Objects, Namespace, Graph, Results on the right**. The port now registers all seven as separate native Theia widgets, each with its own side button and **PiES → Open …** command. Panels can be moved between Theia dock areas and used together. Existing layouts are retained; saved panel order may differ from a new workspace. Independent native OS floating windows are not provided.

| Panel | Current implementation | Remaining difference |
| --- | --- | --- |
| **Objects** | Variables, Parameters and Functions; search across attributes; sorting; individual edits; multi-selection; select all matching objects across pages; one bulk update for guesses, bounds and units. Parameter/function units are editable. Functions are those called by the worksheet, as in Qt; Namespace shows available Python symbols. | Search uses literal words, whereas the legacy table accepted regular expressions. Invalid unit metadata is diagnosed after editing rather than rejected before committing the cell. |
| **Script** | Monaco Python editor, Run and keyboard shortcut; supported `EqSys`/`Results` compatibility API; real worksheet changes with Undo; named history access. Original bundled script runs unchanged. | Supported adapter, not arbitrary Qt/private APIs. Script globals persist between runs; the old Script editor supplied fresh globals. See [contract](scripting-api.md). |
| **Namespace** | Separate Monaco Python editor, Apply, unapplied-change indication, available symbols. Failed updates preserve the previous working namespace. | Old environment/code is not automatically imported. Additional libraries can be installed in the selected Python environment. |
| **Output** | Independent cumulative console, timestamps, errors, Clear; retains the latest 200 messages. | No reproduction of the old colored side-button notification. |
| **Results** | Named history; rename/delete; full solution-by-variable grid; choose visible columns; sort; row/column pagination; select a solution and reuse its guesses; all/chosen-column CSV; script-created and edited datasets. No 20-run history cap. | History is in-memory session state. Column choices reset when switching runs. Guess reuse requires the original worksheet URI; the old panel matched names across worksheets. |
| **Plot** | Select axes and plot actual result rows, independently of Results. | The old panel plotted a demo sine wave. Its slider and PyQtGraph pan/zoom are not reproduced. |
| **Graph** | Paginated equation–unknown dependencies and filtering. | No node-to-source navigation or old block/status graph modes. Their original refresh wiring was commented out; script-level structural blocking is available. |

Primary implementations: [widget registration](../theia-extension/src/browser/pies-widget.tsx), [Objects](../theia-extension/src/browser/pies-objects.tsx), [Python/Output](../theia-extension/src/browser/pies-python.tsx), [Results](../theia-extension/src/browser/pies-results.tsx), [Plot/Graph](../theia-extension/src/browser/pies-visuals.tsx).

Shared solve controls are now in Theia's native bottom status bar. The enlarged button always reads **Solve system**; color indicates status. Counts and settings remain available across panels, and checking runs automatically. Outline was removed at the user's request and is not a missing parity item.

## Scripting compatibility

The port now supports the original public workflows represented by the bundled script and core model methods:

- Object attributes such as `.starting_guess`, `.lower_bound`, `.upper_bound`, `.unit`, plus the current dictionary notation.
- Equation/parameter insertion, replacement and deletion; actual worksheet text updates in either supported dialect.
- `EqSys.functions`, `EqSys.grid.get_grid()`, grid changes, and structural `EqSys.blocking()`.
- `Results.entries`, NumPy entry data, create/rename/delete/add/commit, and complete frontend history round trips.
- Captured output, partial changes before an exception, and explicit errors for invalid result data. Concurrent editor changes are preserved with a separate proposed worksheet for review.

[The scripting reference](scripting-api.md) defines exact behavior and limits. [The runnable example](../examples/legacy-script.py) demonstrates metadata and derived datasets after solving the parameter sweep. Undo reverses a script's **worksheet text change**, not its Python globals, object metadata or result history.

Two further migration differences require attention:

- **Fixed parameter arrays and tuples:** Qt treated only lists as sweeps. The port expands tuples and one-dimensional NumPy arrays as sweeps too, and rejects two-dimensional parameter arrays. For example, a fixed array `[1, 2]` whose sum was 3 can now produce two runs with 1 and 2. Defining fixed arrays in Namespace works, but worksheet-parameter compatibility is incomplete.
- **Name collisions:** Qt merged the namespace over parameter values; the port gives worksheet parameters precedence and emits a warning. The same colliding names can therefore produce different numerical results.

## Editing, solving and scale

| Capability | Status |
| --- | --- |
| Editing, colors, completion, hover, Undo and diagnostics | Theia/Monaco plus source-ranged analysis and Problems; no Qt line-event counters. |
| Canonical and legacy syntax | `.pies`: `=` equations / `:=` parameters. `.pies-python`: `==` equations / `=` parameters. `.py` is not automatically an equation document. |
| 5,000-equation checking | Automated analysis and process-bridge checks; cached statement parsing and sparse graph matching. Fresh full Python runtime observation: 243 ms cold; 71.8 ms median / 76.4 ms p95 over 15 one-expression edits of a sparse chain. Excludes debounce, transport, rendering and solving. Semantic analysis still rebuilds each snapshot. |
| Large Objects and Results views | Objects render 50 rows per page. Results default to 25 rows × 8 columns; maximum 50 × 12. Column chooser renders 40 items per page. Tests render a 5,000-object view and a 5,000-column × 200-row dataset to verify bounded output. |
| Solve / Stop | Sparse least squares and Newton; residual verification; separate analysis/execution workers; normal cancellation with process fallback. A request timeout still leaves its Python work running; see the audit. |
| Sweeps | Cartesian lists/tuples/1-D arrays and dependent parameters; maximum 10,000 combinations, independent of equation count. |
| Units | Metadata for variables, parameters and functions; conservative static checks. No automatic numeric unit conversion or general proof of custom-function dimensions. |
| Files | Native Theia open/save/search. Object metadata is keyed by document URI in browser storage. Namespace and Script drafts use browser-origin keys shared across workspaces; solver settings and result history are session-only. |

See [migration measurements](theia-migration.md#verification), [the earlier saved runtime measurements](benchmark-5000-compatibility.json), and [the fresh audit observations](roadmap-audit.md#scale-and-code-separation). The 5,000-equation example does not guarantee performance for arbitrary dense graphs or expensive nonlinear functions. Structural matching does not prove numerical rank, feasibility or uniqueness.

## Remaining scope

The main remaining gaps include:

- Block-by-block numerical execution, live run/block progress, an elapsed timer, streamed result rows and a pre-solve sweep-count preview.
- Portable session/project saving that includes history, Python state and metadata.
- Advanced block graph UI, extra solver plug-ins, residual-transform editors, complex or differential-equation solving.
- Signed installers, auto-updates, public multi-user hosting, and desktop GUI verification outside the development sandbox.

The original README described several unfinished controls. File-menu callbacks, graph refresh/block wiring, solver Edit/Transform, About and Check for updates were missing or commented out. The original Stop handler did not interrupt the synchronous computation inside its QThread. These claims should not be treated as working features that must share an identical implementation.

Numerical implementation differs: the port solves an assembled sparse system rather than the old block solver. The UI exposes least squares and Newton. The original minimization/comparison helpers are absent, but its GUI solver selector only changed its label, so this is a backend gap rather than a lost working selector. Current defaults are tolerance `1e-8` and 200 iterations. Python environment dependencies are not automatically migrated from Qt.

## Scope and evidence

This is a source and execution audit of the preserved Qt repository and local Theia port as of 2026-09-16. It excludes unpublished PiES versions, external reviews and claims inferred only from labels. The original Qt GUI was not rerun.

| Evidence | Weight and limits |
| --- | --- |
| Original signal wiring, callbacks and model methods | Primary evidence; high confidence about which controls are connected, not proof that every legacy runtime case works. |
| Current implementation plus automated core/state/rendering/process tests | Primary implementation and execution evidence for the checked contracts. Not proof of every third-party script or numerical system. |
| Interactive browser checks | Primary evidence for the exercised panel, bulk-edit, solve, table, Python and source-edit workflows. |
| Original README and TODOs | Intent only; excluded as proof of working functionality. |

Primary legacy sources: [app wiring](../app.py), [Objects](../view/widgets/object_table.py), [Results](../view/widgets/results.py), [equation model](../eqsys/equationsystem.py), [result manager](../eqsys/solve/result.py), [solver interface](../eqsys/solve/solver_interface.py), [controller](../controller/controller.py), [menus](../view/menu.py).

The [architecture and roadmap audit](roadmap-audit.md) records remaining coupling, the original GitHub roadmap, compatibility differences, and reproduced timeout and settings-validation defects. The successful normal-path Stop tests do not cover the timeout case.
