# Building PiES modules

PiES modules use a versioned public frontend API and register their own panels. The existing Objects, Results, Plot, Graph, Script, Namespace and Output panels use this same API. They do not import the application coordinator or Python worker.

## Boundaries

`module-sdk/api.ts` is the data-only contract. `host-adapter.ts` is the single adapter between that contract and Theia's application state. Each capability publishes stable immutable snapshots; nested arrays and records are copied and frozen before modules receive them. The adapter compares relevant source fields before publishing. Output messages and job progress do not notify Object or Analysis subscribers. Panel headers and errors subscribe independently from panel content.

The host still coordinates editor and trust integration. Modules must not import `PiesState`, `PiesService`, worker classes, another panel's implementation, or mutable editor models to manipulate equations. Host implementations may be reorganized without changing module code.

| Capability | Read | Explicit operations |
|---|---|---|
| `documents` | Active URI/version, display name, project ID; read current equation text and metadata on demand | Replace worksheet text with revision checking and editor Undo |
| `analysis` | Diagnostics, objects, equations, structure, safe sweep estimate, whether the check is current | Analysis runs automatically after equation and object changes |
| `objects` | Metadata for an object, metadata revision | Validated bulk or individual metadata changes |
| `jobs` | Busy state, error, progress, blocks and failed block | Solve a specified document revision; cancel |
| `results` | Dataset metadata and selected run; bounded result pages | Select, rename, delete, persist chosen columns, reuse row values, export |
| `python` | Project-scoped source drafts, applied namespace state, available symbols | Update drafts; execute Namespace or Script |
| `output` | Bounded calculation log and latest output | Clear log |

## Read, subscribe, act

```tsx
import { PiesModuleApi, usePiesSnapshot } from '@pies/theia-extension/lib/browser/module-sdk';

function MyModule({ api }: { api: PiesModuleApi }) {
    const document = usePiesSnapshot(api.documents);
    const analysis = usePiesSnapshot(api.analysis);
    // Keep this version with the UI action. The host rejects obsolete edits.
    const expected = document.active;
    const updateGuess = async () => {
        if (expected) {
            await api.objects.update('variables', ['temperature'], { initial: 300 }, expected);
        }
    };
    // Render UI and handle action failures with an explanatory message.
}
```

Outside React, use `source.snapshot()` and `source.subscribe(listener)`. Dispose every subscription when the module is closed. `usePiesSnapshot` handles subscription cleanup automatically. Do not mutate snapshots or cache a document revision indefinitely. A document revision includes the required project ID as well as URI and version, so identical filenames and versions in another project cannot accept an old action. After any asynchronous work, use the revision captured for the operation; do not silently substitute the newest document.

`documents.replaceText(text, expected)` routes changes through the editor's Undo stack. Python-generated changes use the same host behavior; if the worksheet changed while a script was running, the user receives a separate proposed worksheet instead of losing edits.

## Results and memory

A result entry identifies its `datasetId`, columns, row count and solve summary. Its `rows` field is a bounded compatibility preview and can be empty. Never assume it contains the entire dataset.

```ts
const page = await api.results.page(datasetId, {
    offset: 100, limit: 25, columns: ['pressure', 'temperature'],
    sort: { column: 'pressure', direction: 'ascending' }
});
// Sorting happens across the complete dataset before paging.
// page.indices[i] is the original solution index, needed for reuse actions.
```

Pages are capped at 500 rows. Request only the columns displayed and cancel/ignore late responses when switching datasets or query parameters. Include `results.snapshot().revision` in the page cache/query key: scripts may change values while retaining the same dataset ID and row count. The built-in Results table renders at most 50 rows and 12 columns, and the Plot module reads at most 500 rows and two columns per page. Export uses the backend dataset rather than assembling a complete CSV in browser memory. Selected columns are saved per result entry and included in saved projects.

## Registering a module

Copy [the complete module template](../templates/pies-module). It contains a separate package manifest, TypeScript configuration and a compiling sample panel.

```tsx
export default new ContainerModule(bind => {
    registerPiesPanel(bind, {
        kind: 'acme-sensitivity', id: 'acme:sensitivity', label: 'Sensitivity',
        icon: 'beaker', area: 'right', rank: 160,
        render: ({ api }) => <SensitivityPanel api={api} />
    });
});
```

The helper contributes a widget factory and panel definition. The registry supplies side tabs, menu commands and restored-layout initialization. Panel kinds and IDs must be globally unique; duplicates fail clearly. Keep hooks inside React components rather than calling hooks in the `render` registration callback. The context also supplies host commands and Monaco resource services for modules that embed editors.

Add the module package to the workspace and to each application's dependencies, then rebuild that application. This is independently developed **build-time** extension packaging. Installing arbitrary extensions into an already running application is outside the current scope. Extension packages share the application process and are trusted application code; immutable snapshots are an API boundary, not a security sandbox.

## Testing and compatibility

Import `createMockPiesApi` from `@pies/theia-extension/lib/browser/module-sdk/mock`. Supply document, analysis and result metadata, and keep complete fake datasets in its `datasets` seed. The returned `channels` can publish changes during tests and `calls` records explicit actions. It does not execute Python or pretend a calculation succeeded.

`yarn test:modules` exercises the real adapter's immutable snapshots, focused subscriptions and revision rejection, global fake dataset paging, and third-party panel registration. The existing object/result rendering tests also run against the mock API, including 5,000 objects and 5,000 result columns. Compile the template with `node_modules/.bin/tsc -p templates/pies-module/tsconfig.json --noEmit`.

`api.version` is currently `1`. Additive optional fields may extend v1. Removing or changing operation semantics requires a major API version and a migration note. The API uses plain transport-compatible values; modules should not rely on implementation classes or undocumented fields. Python scripting compatibility is documented separately in [scripting-api.md](scripting-api.md).
