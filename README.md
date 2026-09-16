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

Open **http://127.0.0.1:3000**. PiES opens the examples workspace. Use the **PiES** menu to open an example, and **F9** to solve the active worksheet. **Shift+F9** stops a solve. The PiES panel provides variables, results, plots, dependencies, and Python namespace/script tools. Live analysis works in Restricted Mode; solving and Python execution require trusting the workspace through Theia.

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

## Python, units, and results

The Python panel's **namespace** defines functions/constants used by equations; run Update Namespace to apply changes. The **script** runs against the current `EqSys` and `Results` objects. Namespace/script execution is explicit and separate from live analysis. Treat a worksheet's Python code as a program you run locally.

Variable guesses, lower/upper bounds, and units are editable in the Variables tab. Results include residual verification; a completed optimizer is not automatically reported as a successful equation solve. Result history supports comparing runs, exporting CSV, plotting, and reusing values as starting guesses.

## Large documents

The live analyzer targets **at least 5,000 equations**. It analyzes versioned document snapshots outside the UI process, caches parsed statements, and uses sparse graph matching. The client debounces edits, queues only the newest pending snapshot, and rejects stale diagnostics. Tables paginate, diagnostics are capped in the editor, and graph drawing is bounded independently of total system size.

```sh
yarn test
yarn benchmark
node scripts/generate-stress.mjs
```

`yarn test` compiles the extension, then runs Python core, frontend state, and process bridge tests. Individual suites are available as `test:core`, `test:state`, and `test:service` (the latter two require the compiled extension).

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
