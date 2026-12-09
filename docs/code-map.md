# Finding your way around the code

Start a new panel with the [module-author guide](module-api.md) and the template in
`templates/pies-module`. Panels use `PiesModuleApi`; they do not need to understand
Theia injection, worker processes, or the internal application state.

## Frontend

The active frontend is TypeScript and React in `theia-extension/src/browser`.

| Area | Responsibility |
| --- | --- |
| `module-sdk/` | Public panel API, immutable snapshots, subscriptions, registration, and mock host. |
| `pies-objects.tsx`, `pies-results.tsx`, `pies-python.tsx` | Panel entry points and composition. |
| `panels/` | Focused controls, tables, state hooks, plots, graph, and Monaco editor lifecycle. |
| `pies-state.ts` | Wires internal state domains to Theia services and a shared change event. |
| `pies-contribution.ts` | Host commands, menus, shortcuts, worksheet creation, and panel layout. |
| `language/` | Editor subscriptions, debounced analysis, diagnostics, completion, and hover. |
| `pies-project-contribution.ts` | File dialogs, portable projects, project boundaries, and streamed export. |

Rendering, collection state, and validation have separate homes. For example,
Objects search/sort/validation rules are in `panels/objects-model.ts`, selection
and editing state are in `panels/use-objects.ts`, and table markup is in
`panels/objects-table.tsx`. Results follows the same pattern with a run hook,
controls, a column chooser, and a paged grid.

## Internal application state

`PiesState` composes these classes in `browser/state/`. Host integrations use the
appropriate domain; the SDK adapter keeps this organization private to the host.

| File | Owns |
| --- | --- |
| `documents.ts` | Active editor snapshots, saved documents, and undoable script edits. |
| `analysis.ts` | Analysis queue, accepted snapshot, and validation errors. |
| `objects.ts` | Guesses, bounds, units, validation, and merging script metadata. |
| `worksheet.ts` | Sequences source/metadata capture, edits, invalidation, and analysis requests. |
| `settings.ts` | Solver settings and their validation. |
| `jobs.ts` | Solve, cancel, sweep previews, and worker progress. |
| `python.ts` | Namespace/script drafts and explicit execution. |
| `results.ts` | Result history, selection, pages, column preferences, and export actions. |
| `projects.ts` | Project switching, preference migration, and manifest assembly. |
| `session.ts` | Project identity, operation locking, output, trust, and change notification. |

Dependencies are explicit constructor arguments. `WorksheetCoordinator` joins
Documents snapshots and Objects metadata into detached, frozen analysis requests.
It owns update/check sequencing. Documents, Objects, and Analysis have no
references to each other or to the coordinator. Deferred getters are restricted
to Theia services supplied after construction, rather than circular domain wiring.

Each domain owns `resetForProject`; callers must not assign another domain's
backing fields. Results owns history acceptance, cache invalidation, selection,
live refresh, and dataset revision checks. Objects owns metadata updates and
guess values. The coordinator authorizes reuse and invalidates analysis. Session
tokens include a project generation, so leaving and
returning to the same project does not revive an old asynchronous action. Check
the token after awaited work before publishing either values or errors.

Several invariants matter when changing these classes:

- Live analysis never executes user Python. Only the latest matching document
  version and analysis sequence may become current.
- Execution rechecks the project and document after asynchronous trust approval.
  Operation numbers discard responses from cancelled or superseded work.
- Reading a status or panel snapshot must not read the full editor buffer.
- Script edits use the editor's undo stack. If the document changed during a run,
  the proposed edits remain available for review instead of replacing newer text.
- Saved results can outlive the current equations and settings. Staleness is
  explicit, and large results are fetched in bounded pages.

## Backend and Python

`theia-extension/src/node/pies-service.ts` implements the TypeScript RPC backend.
`python-worker.ts` manages JSON-lines communication with Python processes.
`pies_core/` contains the Python analysis, numerical solving, scripting, and
result/project storage implementation. The TypeScript protocol is declared in
`theia-extension/src/common/pies-protocol.ts`.

`validation.py` owns Python document/metadata contracts and solver defaults.
Engine, worker, and archive adapters use it with explicit URI/version shorthand
rules. `results.py` owns result creation and the lifecycle of each solve's dataset;
`storage.py` owns durable rows and queries. Ordinary solves use these services
directly. `ResultsFacade` is constructed only when scripting needs its mutable
dictionary and NumPy interface, and delegates dataset creation to the same result
service. Runtime still coordinates executable namespace, worksheet metadata, and
the `EqSys` adapter; it is not a plugin container.

## Making a change

Put a change in the area that owns the behavior. Add a domain action and expose it
through the SDK when a new panel needs host behavior; keep host state out of the
panel. Extract a component or helper when it has a distinct responsibility, not
just to meet a line-count target.

Run `yarn format` and `yarn test` from the repository root. Formatting covers the
active extension and module template, using a 100-column target, four-space
indentation, and single quotes. The test command checks formatting before
compiling and running the regression suites. Long literal text can exceed the
target; dense statements and JSX should not be compressed onto one line.

The frontend regression harness loads real compiled local modules in an isolated
VM and supplies explicit Theia/browser mocks. See
`scripts/test-support/compiled-module-loader.mjs`; adding an internal file should
not require copying production behavior into a test stub.

`yarn test:workflow` runs the complete SDK → state → Node → Python/SQLite path,
including edit, solve, script failure, cancellation, worker failure, project save,
database reopening, and project isolation. Only Theia's editor/DI/trust adapters
are replaced. It is a backend integration gate, not a mounted-browser test.

`yarn build && yarn test:browser` runs a headless Chrome acceptance workflow through
the actual Theia application, Monaco typing, object/result panels, solver settings,
and project save/open dialogs. It creates its own workspace, database, configuration
and browser profile. `yarn test:ci` combines regressions, the browser build and this
test; `.github/workflows/quality.yml` runs that gate for pushes and pull requests.
See the README for browser installation and artifact paths.
