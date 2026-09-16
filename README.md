# PiES — engineering equations in Eclipse Theia

PiES is an equation workbench built on **Eclipse Theia 1.75**, with a separate Python analysis and numerical execution service. Write equations, inspect unknowns and parameters, set guesses/bounds/units, solve parameter sweeps, plot results, and use Python functions in the same workspace.

The original Qt application remains in `app.py`, `view/`, `controller/`, and `eqsys/`. The Theia application does **not** import Qt or use the old line counters. See [the original documentation](docs/legacy-qt.md) and [migration notes](docs/theia-migration.md).

## Quick start

Requirements: **Node.js 22.12 or newer** (24 recommended), **Yarn Classic 1.22**, and **Python 3.10 or newer**. Native dependencies may require the platform's development tools (Xcode Command Line Tools on macOS; a C/C++ toolchain on Linux/Windows).

```sh
yarn install
yarn setup:python
yarn build
yarn start
```

Open **http://127.0.0.1:3000**. PiES opens the examples workspace. Use the **PiES** menu to open an example or any of the seven workbench panels. **F9** solves the active worksheet; **Shift+F9** stops the current calculation. Live analysis works in Restricted Mode; solving and Python execution require trusting the workspace through Theia.

To use another port, set `PIES_PORT`. To select a Python environment, set `PIES_PYTHON` to its executable. The default is the repository's `.venv` created by `yarn setup:python`.

### Desktop target

```sh
yarn build:desktop
yarn start:desktop
```

The desktop and browser targets use the same PiES extension and local Python core. These commands run a development Electron application; they do not create signed installers. The desktop build passes, but its graphical launch still needs verification outside the development sandbox; see [verification notes](docs/theia-migration.md#verification). A browser deployment still needs a Python backend. The provided launcher binds to localhost: this is a local development application, not an authenticated multi-user hosting configuration.

## Worksheet syntax

Use `.pies` for the equation notation:

```text
# Parameters use :=; equations use =.
load := 120
left + right = load
left = 2 * right
```

Names not defined as parameters or in the namespace become unknowns. Expressions support Python arithmetic, function calls, and indexing of known namespace values; unknowns are scalar symbols. Bracketed expressions may span lines. A list-valued parameter creates a Cartesian parameter sweep:

```text
load := [100, 200, 300]
left + right = load
left = 2 * right
```

Existing worksheets using Python assignment/comparison notation should use `.pies-python`:

```python
load = [100, 200, 300]
left + right == load
left == 2 * right
```

The syntax mode is explicit. PiES does not guess whether `x = 1` is an equation or a parameter.

## Workbench panels

Equations use Theia's central editor. The seven independent panels can be moved and resized using Theia's docking layout, and reopened from the **PiES** menu.

The existing blue bottom status bar contains **Solve system**, equation/unknown counts, readiness, and the **solver settings** gear. The Solve system label stays fixed; its color and the adjacent status text indicate readiness. **Stop** appears during execution. Checking runs automatically after edits, object changes and namespace/script updates; no refresh is needed. Green means ready or solved, amber means checking/running or structural warnings, and red means blocking errors or a failed solve. Red failures can be retried; syntax errors must be fixed first. Least squares can attempt non-square systems, so an unequal count is a warning rather than proof that no solution exists. Hover the status for details, or click an issue count to open Problems. A failed background check offers retry from the status text.

Encoding, line-ending, indentation, language and formatter indicators are omitted from the bar; Problems, cursor position, notifications and workspace trust remain available. Solver settings apply together on **Save** and mark previous results stale.

| Panel | Use |
| --- | --- |
| **Objects** | Variables, Parameters, and Functions tabs; search attributes, sort, select across pages, and edit individually or with **Update selected**. Variables support guesses, bounds, and units; parameters and functions support units. |
| **Results** | Select, rename, or delete runs; choose columns, sort solutions, and page through rows and columns. Export all or chosen columns to CSV, or select a solution to reuse its values as initial guesses. |
| **Plot** | Choose horizontal and vertical axes for the selected result run. |
| **Graph** | Inspect equation–unknown connections in a bounded, searchable view. |
| **Namespace** | Edit Python functions and constants in Monaco, then **Apply namespace** to make them available to equations. |
| **Script** | Run Python against the current equation system and result history using a separate Monaco editor. |
| **Output** | Read solver, script, and namespace messages; the latest 200 messages are retained until cleared. |

Results include residual verification; optimizer completion alone does not count as a successful solve. Saved runs remain available for the current session and are marked when their equations or settings have changed. Object settings are stored per worksheet URI; namespace and script source are stored locally in the browser.

## Python scripting

Namespace and script execution is explicit and separate from live analysis. **Ctrl/⌘+Enter** applies the namespace or runs the script from its editor. Scripts receive the current `EqSys` and `Results` objects and can update metadata, edit equations, and manipulate named result entries. Script equation changes support Undo; if the worksheet changed while a script ran, its proposed changes are offered in a separate worksheet.

See the [supported scripting API and examples](docs/scripting-api.md) for the available methods and compatibility boundaries. Treat a worksheet's Python code as a program you run locally.

## Large documents

The live analyzer targets **at least 5,000 equations**. It analyzes versioned document snapshots outside the UI process, caches parsed statements, and uses sparse graph matching. The client debounces edits, queues only the newest pending snapshot, and rejects stale diagnostics. Tables paginate, diagnostics are capped in the editor, and graph drawing is bounded independently of total system size.

```sh
yarn test
yarn benchmark
node scripts/generate-stress.mjs
```

`yarn test` compiles the extension, then runs the regression suites:

- `yarn test:core` — Python parsing, analysis, numerical solving, and scripting.
- `yarn test:state` — stale snapshots, metadata, source edits/Undo, execution, and cancellation.
- `yarn test:solve-status` — readiness, solver restrictions, structural warnings and stale-result colors.
- `yarn test:status-bar` — shared controls, keyboard activation, settings lifecycle and native status items.
- `yarn test:objects` — bounded rendering, search, sorting, selection, and bulk editing.
- `yarn test:results` — row/column pagination, sorting, selection, and reusable values.
- `yarn test:service` — Python process bridge and integration smoke tests.

Run `yarn typecheck` before invoking an individual suite other than `test:core`; those suites use the compiled extension. Frontend regression tests use host/model doubles and do not replace graphical application checks.

The stress generator creates a worksheet for interactive testing; pass `--force` to replace the checked-in example. The Python benchmark measures cold analysis and repeated one-equation edits. The service smoke test includes worker/serialization overhead. Results and limitations are recorded in [migration notes](docs/theia-migration.md).

## Repository layout

| Path | Responsibility |
| --- | --- |
| `browser-app/`, `electron-app/` | Theia application targets |
| `theia-extension/src/browser/` | Native Theia/Monaco language integration and engineering panels |
| `theia-extension/src/node/` | Per-connection Python process bridge, cancellation, lifecycle |
| `theia-extension/src/common/` | Typed UI/backend protocol |
| `pies_core/` | Qt-free parsing, analysis, runtime, and solver |
| `examples/` | Canonical and legacy worksheets and Python namespace example |
| `tests/` | Numerical, language, and regression tests |

The editor currently connects to PiES through Theia's typed RPC service. It uses native Monaco language providers and Theia's Problems view; it does not claim to implement LSP. The Python core is independent of the editor and can be wrapped in LSP later without changing the solver.
