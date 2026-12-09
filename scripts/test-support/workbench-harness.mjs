import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { createCompiledModuleLoader } from './compiled-module-loader.mjs';

const require = createRequire(import.meta.url);
const { PiesServiceImpl } = require('../../theia-extension/lib/node/pies-service.js');

/** Real SDK → frontend domains → Node host → Python/SQLite. Only editor/DI/trust are adapters. */
export function workbench(storePath) {
    const notifications = new EventEmitter();
    const local = new Map();
    const documents = new Map();
    class Emitter {
        listeners = new Set();
        event = listener => {
            this.listeners.add(listener);
            return { dispose: () => this.listeners.delete(listener) };
        };
        fire(value) { for (const listener of [...this.listeners]) { listener(value); } }
    }
    const load = createCompiledModuleLoader({
        root: new URL('../../theia-extension/lib/', import.meta.url),
        globals: {
            localStorage: { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value) },
            Error, console, setTimeout, clearTimeout, Blob, URL,
        },
        mocks: {
            '@theia/core/shared/inversify': { inject: () => () => {}, injectable: () => type => type, postConstruct: () => () => {} },
            '@theia/core/lib/common/event': { Emitter },
            '@theia/editor/lib/browser': { EditorManager: class {} },
            '@theia/workspace/lib/browser/workspace-trust-service': { WorkspaceTrustService: class {} },
        },
    });
    const { PiesState } = load(fileURLToPath(new URL('../../theia-extension/lib/browser/pies-state.js', import.meta.url)));
    const { PiesModuleHostAdapter } = load(fileURLToPath(new URL('../../theia-extension/lib/browser/module-sdk/host-adapter.js', import.meta.url)));
    const state = new PiesState();
    const service = new PiesServiceImpl({ onJobEvent: event => {
        state.jobs.acceptJobEvent(event);
        notifications.emit(event.kind, event);
    } }, storePath);
    state.service = service;
    state.trust = { requestWorkspaceTrust: async () => true };
    state.editors = { currentEditor: undefined };
    Object.defineProperty(state.editors, 'all', { get: () => [...documents.values()] });
    const api = new PiesModuleHostAdapter();
    api.state = state;
    api.initialize();
    return {
        state, service, api, notifications,
        open(uri, text, version = 1) {
            const document = { text, version, getText() { return this.text; } };
            const pathname = new URL(uri).pathname;
            const editor = { isDisposed: false, editor: {
                uri: { toString: () => uri, path: { toString: () => pathname, base: pathname.split('/').at(-1) } },
                document,
                executeEdits(edits) {
                    document.text = edits[0].newText;
                    document.version++;
                    state.worksheet.documentChanged();
                },
            } };
            documents.set(uri, editor);
            state.editors.currentEditor = editor;
            state.worksheet.documentChanged();
        },
        async edit(text) {
            await api.documents.replaceText(text, api.documents.snapshot().active);
            await state.worksheet.analyzeActive();
        },
        async solve() {
            await state.worksheet.analyzeActive();
            await api.jobs.solve(api.documents.snapshot().active);
            return api.results.snapshot().current;
        },
        dispose() {
            api.dispose();
            state.results.resetForProject([]);
            service.dispose();
        },
    };
}
