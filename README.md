# PiES

**PiES** is a scientific equation workbench built on **Eclipse Theia** and a standalone Python solver engine (**`pies_core`**). Write algebraic equations, inspect unknowns and parameters, set initial guesses/bounds/units, run parameter sweeps, plot results, and script workflows in Python.

> Looking for the older PyQt desktop version? It is preserved on the [`legacy-qt`](../../tree/legacy-qt) branch.

---

## Features

- **Equation Workbench** — Live syntax & structural checking (scales to 5,000+ equations), sparse solving, optional dependency-block solving, and residual verification.
- **7 Dockable Panels** — **Objects** (variables, parameters, functions), **Results** (SQLite-backed paginated tables & CSV export), **Plot**, **Graph**, **Namespace**, **Script**, and **Output**.
- **Parameter Sweeps & Scripting** — Automatic Cartesian sweeps for list parameters, plus a built-in Python scripting environment (`EqSys` / `Results`).
- **Portable Projects** — Save and share worksheets, settings, drafts, and results in a single `.pies-project` archive.
- **Standalone Python Engine** — Use `pies_core` headlessly from Python or the CLI without Theia.
- **Modular Panel SDK** — Add custom panels via `PiesPanelContribution` and the versioned `PiesModuleApi`.

---

## Quick Start

**Requirements:** Node.js `>= 22.12` (24 recommended), Yarn `1.22`, Python `>= 3.10`, and native build tools (Xcode Command Line Tools on macOS; C/C++ toolchain on Linux/Windows).

```bash
yarn install
yarn setup:python
yarn build
yarn start
```

Then open **http://127.0.0.1:3000** (press **F9** to solve, **Shift+F9** to stop).

- **macOS launcher:** After building, you can double-click `Start PiES.command` in Finder to start PiES and open your browser automatically.
- **Desktop app (Electron dev build):** `yarn build:desktop && yarn start:desktop`
- **Configuration:** Set `PIES_PORT` to change the port, or `PIES_PYTHON` to point to a custom Python executable.

---

## Equation Syntax

Use `.pies` files (`:=` for parameters, `=` for equations). Any undefined symbol automatically becomes an unknown, and list-valued parameters trigger a parameter sweep:

```text
# Parameters & Cartesian sweep
load := [100, 200, 300]

# Equations
left + right = load
left = 2 * right
```

Legacy Python-style worksheets (`=` assignment, `==` equations) are supported using the `.pies-python` extension.

---

## Headless Engine & CLI

`pies_core` works independently of Theia:

```bash
python -m pip install .
pies-core solve examples/welcome.pies --block-solving
```

```python
from pies_core import Engine

with Engine() as engine:
    result = engine.solve("a := 10\nx + y = a\nx = 2 * y")
    print(result["success"], result["rows"])
```

---

## Development & Testing

```bash
yarn test          # Formatting check, TypeScript build, Python + Node + worker tests
yarn test:browser  # End-to-end Puppeteer browser workflow test (requires yarn build)
yarn test:ci       # Full CI gate (test + build + browser test)
yarn format        # Auto-format TypeScript/React sources with Prettier
yarn benchmark     # Cold & incremental analysis benchmark
```

---

## Repository Structure

| Path | Description |
| --- | --- |
| `pies_core/` | Standalone Python engine (parsing, analysis, sparse/block solving, SQLite storage, CLI) |
| `theia-extension/` | Theia/Monaco language integration, 7 workbench panels, module SDK, and Node RPC host |
| `browser-app/`, `electron-app/` | Theia browser and Electron desktop application targets |
| `examples/` | Sample `.pies` and `.pies-python` worksheets |
| `tests/`, `scripts/` | Python unit tests, Node/worker integration tests, and build/test helpers |
| `templates/pies-module/` | Starter template for custom PiES panels |

---

## Documentation

- [Code Map](docs/code-map.md) — Architecture overview of frontend state, backend workers, and tests
- [Scripting API](docs/scripting-api.md) — Supported `EqSys` and `Results` scripting interface
- [Headless Engine API](docs/headless-engine.md) — Using `pies_core` directly from Python/CLI
- [Module API](docs/module-api.md) — Building custom workbench panels
- [Project Workflow](docs/project-workflow.md) & [Project Format](docs/project-format.md) — `.pies-project` archives
- [Feature Parity](docs/feature-parity.md) & [Theia Migration Notes](docs/theia-migration.md)
