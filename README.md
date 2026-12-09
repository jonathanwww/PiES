# PiES — engineering equations in Eclipse Theia

PiES is an equation workbench built on **Eclipse Theia 1.75**, with a standalone Python engine and a versioned API for independently registered workbench modules. Write equations, inspect unknowns and parameters, set guesses/bounds/units, solve parameter sweeps, plot results, and use Python functions in the same workspace.

The application uses Theia with the standalone `pies_core` Python engine. The former Qt application and its launch instructions have been removed. The supported Qt-free `EqSys`/`Results` scripting API remains available; see the [scripting contract](docs/scripting-api.md) and [migration notes](docs/theia-migration.md).

## Quick start

Requirements: **Node.js 22.12 or newer** (24 recommended), **Yarn Classic 1.22**, and **Python 3.10 or newer**. Native dependencies may require the platform's development tools (Xcode Command Line Tools on macOS; a C/C++ toolchain on Linux/Windows).

```sh
yarn install
yarn setup:python
yarn build
yarn start
```

Open **http://127.0.0.1:3000**. PiES opens the examples workspace. Use the **PiES** menu to open an example or any of the seven workbench panels. Use **PiES → Save Project…** and **Open Project…** for portable `.pies-project` archives containing worksheets, source drafts, settings and results. **F9** solves the active worksheet; **Shift+F9** stops the current calculation. Live analysis works in Restricted Mode; solving and Python execution require trusting the workspace through Theia.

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

Only **lists** create parameter sweeps. Tuples and NumPy arrays remain fixed data: `p := np.array([1, 2])` with `x = np.sum(p)` produces one solution, `x = 3`. Use `list(array)` to request a sweep explicitly. Fixed arrays stay available to equations but are omitted from scalar result-table columns. A namespace name takes precedence over a colliding parameter name, with an analysis warning.

The syntax mode is explicit. PiES does not guess whether `x = 1` is an equation or a parameter.

## Workbench panels

Equations use Theia's central editor. The seven independent panels can be moved and resized using Theia's docking layout, and reopened from the **PiES** menu.

The existing blue bottom status bar contains **Solve system**, equation/unknown counts, readiness, and the **solver settings** gear. The Solve system label stays fixed; its color and the adjacent status text indicate readiness. **Stop** appears during execution. Checking runs automatically after edits, object changes and namespace/script updates; no refresh is needed. Green means ready or solved, amber means checking/running or structural warnings, and red means blocking errors or a failed solve. Red failures can be retried; syntax errors must be fixed first. Least squares can attempt non-square systems, so an unequal count is a warning rather than proof that no solution exists. Hover the status for details, or click an issue count to open Problems. A failed background check offers retry from the status text.

Encoding, line-ending, indentation, language and formatter indicators are omitted from the bar; Problems, cursor position, notifications and workspace trust remain available. Solver settings apply together on **Save** and mark previous results stale. **Solve dependency blocks separately** is off by default. Enable it to solve dependency-ordered blocks of structurally square equality systems; other systems explicitly fall back to whole-system solving. The complete residual is still verified. Elapsed time, current run/block and completed result rows update during calculation; Graph identifies a failed block.

A sweep count appears when syntax alone establishes it. **PiES → Preview Parameter Sweep** explicitly evaluates parameters when a dynamic count is needed; it requires execution trust. Typing never executes parameter code for a preview.

| Panel | Use |
| --- | --- |
| **Objects** | Variables, Parameters, and Functions tabs; search attributes, sort, select across pages, and edit individually or with **Update selected**. Variables support guesses, bounds, and units; parameters and functions support units. |
| **Results** | Select, rename, or delete runs; retain each run’s chosen columns, sort the complete dataset, and fetch pages of rows and columns from storage. Export all or chosen columns to CSV, or select a solution to reuse its values as initial guesses. |
| **Plot** | Choose horizontal and vertical axes for the selected result run. |
| **Graph** | Inspect equation–unknown connections and failed-block context in a bounded, searchable view. |
| **Namespace** | Edit Python functions and constants in Monaco, then **Apply namespace** to make them available to equations. |
| **Script** | Run Python against the current equation system and result history using a separate Monaco editor. |
| **Output** | Read solver, script, and namespace messages; the latest 200 messages are retained until cleared. |

Results include residual verification; optimizer completion alone does not count as a successful solve. Datasets live in a project-scoped SQLite store (default `.pies-data/results.sqlite`) and survive worker restarts. Panels fetch bounded pages; CSV export streams all requested rows to a chosen local file. Results are marked stale when their equations or settings change. Object metadata, Python drafts, solver settings and column preferences are scoped to the current project. Use a portable archive to transfer them with the worksheets and results; see the [project workflow](docs/project-workflow.md).

## Python scripting

Namespace and script execution is explicit and separate from live analysis. **Ctrl/⌘+Enter** applies the namespace or runs the script from its editor. Scripts receive the current `EqSys` and `Results` objects and can update metadata, edit equations, and manipulate named result entries. Each run has fresh global bindings: temporary assignments do not become solver constants. Use the Namespace editor or `EqSys.namespace['name'] = value` for persistent exports. Referenced mutable Python objects still have normal Python mutation semantics. Results are loaded lazily when a script accesses their data, rather than copying all history into every request. Script equation changes support Undo; if the worksheet changed while a script ran, its proposed changes are offered in a separate worksheet.

See the [supported scripting API and examples](docs/scripting-api.md) for the available methods and compatibility boundaries. Treat a worksheet's Python code as a program you run locally.

## Extending PiES or using the engine alone

Tabs register through `PiesPanelContribution` and consume the versioned `PiesModuleApi`. They read immutable snapshots, subscribe to relevant changes and request validated actions; built-in panels use this same interface. New modules do not need to import `PiesState` or edit a central rendering switch. See the [module-author guide and mock/template](docs/module-api.md).

For changes to the host itself, the [code map](docs/code-map.md) explains the frontend, state domains, backend, and the lifecycle rules covered by regression tests.

The Python package is independently installable with `python -m pip install .` and exposes `from pies_core import Engine`. `pies-core solve model.pies --block-solving` runs without Theia or Qt. Analysis, parameter evaluation, namespace execution, solving, jobs and result/project storage are separate services. See the [headless engine API](docs/headless-engine.md).

## Large documents

The live analyzer targets **at least 5,000 equations**. It analyzes versioned document snapshots outside the UI process, caches parsed statements, and uses sparse graph matching. The client debounces edits, queues only the newest pending snapshot, and rejects stale diagnostics. Tables paginate, diagnostics are capped in the editor, and graph drawing is bounded independently of total system size.

```sh
yarn test
yarn benchmark
node scripts/generate-stress.mjs
```

`yarn test` checks source formatting, compiles the extension, then runs the regression suites:

- `yarn test:core` — Python parsing, analysis, numerical solving, and scripting.
- `yarn test:state` — stale snapshots, metadata, source edits/Undo, execution, and cancellation.
- `yarn test:language` — editor subscriptions, diagnostics, completion, hover, and cleanup.
- `yarn test:solve-status` — readiness, solver restrictions, structural warnings and stale-result colors.
- `yarn test:status-bar` — shared controls, keyboard activation, settings lifecycle and native status items.
- `yarn test:objects` — bounded rendering, search, sorting, selection, and bulk editing.
- `yarn test:results` — row/column pagination, sorting, selection, and reusable values.
- `yarn test:service` — Python process bridge and integration smoke tests.
- `yarn test:modules` — module registration, snapshot isolation, focused subscriptions and mock-host behavior.
- `yarn test:platform-service` — jobs, live pages, project/CSV workflows, isolation and worker timeout recovery.
- `yarn test:workflow` — the real SDK/state/Node/Python path through edits, failures, cancellation, durable reopening, and project isolation.
- `yarn test:browser` — a separate mounted Theia/Monaco acceptance check through typing, validation, object/settings edits, solving, result reuse, and portable project save/open.

Run `yarn typecheck` before individual Node regression suites; they use the compiled extension. For the browser check, run `yarn build` first and install Chrome with `yarn puppeteer browsers install chrome`, or set `PUPPETEER_EXECUTABLE_PATH` to an existing Chrome executable. The browser check creates and removes an isolated workspace, database, configuration and Chrome profile; it does not edit `examples/` or your project data. Screenshots and logs are written to `.pies-data/browser-test/` (override with `PIES_BROWSER_ARTIFACTS`).

`yarn test:ci` runs the regression suites, builds the browser application, then runs the browser check. The GitHub Actions quality workflow runs this gate for pushes and pull requests and uploads browser evidence. Local tests require permission to start a localhost server and launch Chrome. The browser check covers one workflow; desktop/Electron packaging, other browsers and comprehensive visual/accessibility behavior are separate verification work.

The stress generator creates a worksheet for interactive testing; pass `--force` to replace the checked-in example. The Python benchmark measures cold analysis and repeated one-equation edits. The service smoke test includes worker/serialization overhead. Results and limitations are recorded in [migration notes](docs/theia-migration.md).

### Formatting contributions

Run `yarn format` after changing TypeScript or React components. The pinned Prettier version formats the active extension and module template with four-space indentation and a 100-column target. `yarn format:check` verifies the same files without editing them and runs first in `yarn test`. Generated code, dependencies, Python source and example worksheets are outside this command's scope. Keep UI components and state services focused on one responsibility; formatting alone does not make a large component easier to maintain.

For a module copied outside `templates/pies-module`, format its source explicitly with `yarn prettier --write 'path/to/module/src/**/*.{ts,tsx}'` from the repository root, or add its source directory to both formatting scripts.

## Repository layout

| Path | Responsibility |
| --- | --- |
| `browser-app/`, `electron-app/` | Theia application targets |
| `theia-extension/src/browser/` | Native Theia/Monaco language integration and engineering panels |
| `theia-extension/src/node/` | Per-connection Python process bridge, cancellation, lifecycle |
| `theia-extension/src/common/` | Typed UI/backend protocol |
| `pies_core/` | Standalone engine API, parsing, analysis, parameter/namespace/solver services, jobs, SQLite datasets and portable projects |
| `theia-extension/src/browser/module-sdk/` | Public module API, registration contracts, host adapter, hooks and test mock |
| `examples/` | Canonical and legacy worksheets and Python namespace example |
| `tests/` | Numerical, language, and regression tests |

The editor currently connects to PiES through Theia's typed RPC service. It uses native Monaco language providers and Theia's Problems view; it does not claim to implement LSP. The Python core is independent of the editor and can be wrapped in LSP later without changing the solver.

## Deliberately deferred

This update implements correctness fixes, module/core separation, project/result storage and the solve workflow. Detached windows, regex Objects search, Output badges, cross-worksheet guess reuse, advanced plotting and Python language assistance remain deferred. Indexed/generated equations, broader unit conversion, parallel sweeps, package management, additional numerical families and distributable desktop installers are also outside this update. See the dated [roadmap audit](docs/roadmap-audit.md) for the remaining scope.
