import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createCompiledModuleLoader } from './test-support/compiled-module-loader.mjs';

const require = createRequire(import.meta.url);
const URI = require('@theia/core/lib/common/uri').default;
const root = new URL('../theia-extension/lib/', import.meta.url);
const position = { lineNumber: 1, column: 3 };

function event() {
    const handlers = new Set();
    return {
        subscribe(handler) {
            handlers.add(handler);
            return { dispose: () => handlers.delete(handler) };
        },
        fire(value) {
            for (const handler of handlers) {
                handler(value);
            }
        },
        connect(handler) {
            handlers.add(handler);
        },
        disconnect(handler) {
            handlers.delete(handler);
        },
        get size() {
            return handlers.size;
        },
    };
}

class DisposableCollection {
    items = [];
    push(item) {
        this.items.push(item);
    }
    dispose() {
        for (const item of this.items.splice(0)) {
            item.dispose();
        }
    }
}

function fixture() {
    const providers = [];
    const timers = new Map();
    let nextTimer = 0;
    const register = (language, provider) => {
        const entry = { language, provider, disposed: false };
        providers.push(entry);
        return {
            dispose: () => {
                entry.disposed = true;
            },
        };
    };
    const load = createCompiledModuleLoader({
        root,
        globals: {
            setTimeout: (callback) => {
                const id = ++nextTimer;
                timers.set(id, callback);
                return id;
            },
            clearTimeout: (id) => timers.delete(id),
        },
        mocks: {
            '@theia/core/lib/common': { DisposableCollection },
            '@theia/core/lib/common/uri': { __esModule: true, default: URI },
            '@theia/core/shared/vscode-languageserver-protocol': {
                DiagnosticSeverity: { Error: 1, Warning: 2, Information: 3 },
            },
            '@theia/monaco-editor-core': {
                Range: class {
                    constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
                        Object.assign(this, {
                            startLineNumber,
                            startColumn,
                            endLineNumber,
                            endColumn,
                        });
                    }
                },
                languages: {
                    CompletionItemKind: { Function: 1, Variable: 2, Constant: 3 },
                    registerCompletionItemProvider: register,
                    registerHoverProvider: register,
                },
            },
            [fileURLToPath(new URL('browser/pies-language.js', root))]: {
                registerPiesLanguages: () => ({ dispose() {} }),
            },
        },
    });
    const { PiesEditorLanguage } = load(new URL('browser/language/editor-language.js', root));
    const { PiesLanguageSymbols } = load(new URL('browser/language/language-symbols.js', root));
    const changed = event();
    const content = event();
    const created = event();
    const current = event();
    const active = event();
    const widget = {
        id: 'worksheet',
        disposed: event(),
        editor: {
            uri: new URI('file:///worksheet.pies'),
            document: { version: 1 },
            setLanguage(value) {
                this.language = value;
            },
            onDocumentContentChanged: content.subscribe,
        },
    };
    const editors = {
        all: [widget],
        currentEditor: widget,
        activeEditor: widget,
        onCreated: created.subscribe,
        onCurrentEditorChanged: current.subscribe,
        onActiveEditorChanged: active.subscribe,
    };
    const state = {
        analysis: { analysis: undefined },
        worksheet: {
            analysisCurrent: false,
            invalidations: 0,
            requests: 0,
            documentChanged() {
                this.invalidations++;
                this.analysisCurrent = false;
            },
            async analyzeActive() {
                this.requests++;
            },
        },
        onDidChange: changed.subscribe,
    };
    const markers = [];
    const service = new PiesEditorLanguage(editors, state, {
        setMarkers: (uri, owner, values) => markers.push({ uri: uri.toString(), owner, values }),
    });
    service.initialize();
    service.start();
    return {
        service,
        state,
        widget,
        editors,
        changed,
        content,
        created,
        current,
        active,
        markers,
        providers,
        timers,
        symbols: new PiesLanguageSymbols(),
        flush() {
            const pending = [...timers.values()];
            timers.clear();
            pending.forEach((callback) => callback());
        },
    };
}

function analysis(overrides = {}) {
    return {
        uri: 'file:///worksheet.pies',
        version: 1,
        functions: [],
        variables: [],
        parameters: [],
        diagnostics: [],
        ...overrides,
    };
}

function model(word, version = 1, uri = 'file:///worksheet.pies') {
    return {
        uri: new URI(uri),
        getVersionId: () => version,
        getWordUntilPosition: () => ({ word, startColumn: 1, endColumn: word.length + 1 }),
        getWordAtPosition: () => ({ word, startColumn: 1, endColumn: word.length + 1 }),
    };
}

test('editor changes debounce analysis and service disposal releases every listener and provider', () => {
    const f = fixture();
    assert.equal(f.widget.editor.language, 'pies');
    f.content.fire();
    f.content.fire();
    assert.equal(f.timers.size, 1);
    assert.equal(f.state.worksheet.requests, 0);
    f.flush();
    assert.equal(f.state.worksheet.requests, 1);
    f.service.opened(f.widget);
    assert.equal(f.timers.size, 1, 'Reopening an active worksheet still schedules analysis');
    f.service.dispose();
    assert.equal(f.timers.size, 0);
    for (const signal of [
        f.content,
        f.created,
        f.current,
        f.active,
        f.changed,
        f.widget.disposed,
    ]) {
        assert.equal(signal.size, 0);
    }
    assert.equal(f.providers.length, 4);
    assert.ok(f.providers.every((provider) => provider.disposed));
    f.content.fire();
    assert.equal(f.timers.size, 0);
});

test('diagnostics are version checked, bounded and cleared immediately when text changes', () => {
    const f = fixture();
    const diagnostics = Array.from({ length: 301 }, (_, index) => ({
        range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
        message: `Issue ${index}`,
        code: 'test',
        severity: 'warning',
    }));
    f.state.analysis.analysis = analysis({ version: 2, diagnostics });
    f.state.worksheet.analysisCurrent = true;
    f.changed.fire();
    assert.equal(f.markers.length, 0, 'An obsolete document version must not get markers');
    f.state.analysis.analysis = analysis({ diagnostics });
    f.changed.fire();
    assert.equal(f.markers.at(-1).owner, 'pies');
    assert.equal(f.markers.at(-1).values.length, 301);
    assert.equal(f.markers.at(-1).values[0].severity, 2);
    assert.equal(f.markers.at(-1).values.at(-1).code, 'diagnostic-limit');
    f.content.fire();
    assert.equal(f.markers.at(-1).values.length, 0);
    f.service.dispose();
});

test('completion stays bounded for large worksheets and reports unfinished prefix matches', () => {
    const f = fixture();
    f.symbols.update(
        analysis({
            variables: Array.from({ length: 5000 }, (_, index) => ({
                name: `x_${String(index).padStart(4, '0')}`,
                initial: 1,
            })),
        }),
    );
    const broad = f.symbols.complete(model('X_'), position);
    assert.equal(broad.suggestions.length, 100);
    assert.equal(broad.incomplete, true);
    assert.equal(broad.suggestions[0].label, 'x_0000');
    const narrow = f.symbols.complete(model('x_499'), position);
    assert.equal(narrow.suggestions.length, 10);
    assert.equal(narrow.incomplete, false);
    assert.equal(narrow.suggestions.at(-1).label, 'x_4999');
    f.service.dispose();
});

test('hover uses matching versions and escapes worksheet text; snapshots are bounded', () => {
    const f = fixture();
    f.symbols.update(analysis({ parameters: [{ name: 'load', expression: '2 * [3]' }] }));
    assert.equal(f.symbols.hover(model('load', 2), position), undefined);
    assert.match(f.symbols.hover(model('load'), position).contents[0].value, /2 \\\* \\\[3\\\]/);
    for (let index = 0; index < 20; index++) {
        f.symbols.update(analysis({ uri: `file:///other-${index}.pies`, functions: ['sin'] }));
    }
    assert.equal(f.symbols.complete(model('load'), position).suggestions.length, 0);
    f.symbols.remove('file:///other-19.pies');
    assert.equal(
        f.symbols.complete(model('sin', 1, 'file:///other-19.pies'), position).suggestions.length,
        0,
    );
    f.service.dispose();
});

test('closing a worksheet removes its markers and symbol lookup', () => {
    const f = fixture();
    f.state.analysis.analysis = analysis({
        functions: ['sin'],
        diagnostics: [
            {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                message: 'Issue',
                severity: 'error',
            },
        ],
    });
    f.state.worksheet.analysisCurrent = true;
    f.changed.fire();
    const completion = f.providers.find(
        (item) => item.language === 'pies' && item.provider.provideCompletionItems,
    ).provider;
    assert.equal(completion.provideCompletionItems(model('sin'), position).suggestions.length, 1);
    f.widget.disposed.fire();
    assert.equal(f.markers.at(-1).values.length, 0);
    assert.equal(completion.provideCompletionItems(model('sin'), position).suggestions.length, 0);
    assert.equal(f.content.size, 0);
    f.service.dispose();
});
