#!/usr/bin/env node
/**
 * State regression checks against the compiled frontend, without a browser.
 * Run `yarn typecheck` first, then `node scripts/test-state.mjs`.
 * Only Theia's host services and browser storage are replaced; PiesState itself
 * is the same compiled class used by the application.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const statePath = fileURLToPath(new URL('../theia-extension/lib/browser/pies-state.js', import.meta.url));
const requireFromState = createRequire(statePath);
let compiled;
try { compiled = readFileSync(statePath, 'utf8'); }
catch (error) { throw new Error('Build the extension before running state tests: yarn typecheck', { cause: error }); }

const clone = value => JSON.parse(JSON.stringify(value));
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const A = 'file:///workspace/first.pies';
const B = 'file:///workspace/second.pies';
const initialText = 'x + y = 10\nx - y = 2';

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function analysisFor(request) {
    return {
        uri: request.uri, version: request.version, diagnostics: [],
        variables: [{ name: 'x', initial: 1 }, { name: 'y', initial: 1 }],
        parameters: [], functions: [], equations: [],
        structural: { equations: 2, unknowns: 2, matched: 2, status: 'structurally_square' },
        timing: { totalMs: 1, parseMs: 1, cachedStatements: 0, statements: 2 }
    };
}

function resultFor(request, values = { x: 6, y: 4 }) {
    return {
        uri: request.uri, version: request.version, columns: Object.keys(values), rows: [values],
        success: true, message: 'Solved', residualNorm: 0, elapsedMs: 1
    };
}

function createHarness({ trusted = true, storage = new Map(), browser = {} } = {}) {
    class Emitter {
        listeners = new Set();
        event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
        fire(value) { for (const listener of this.listeners) { listener(value); } }
    }
    const exports = {};
    const dependencies = {
        '@theia/core/shared/inversify': { inject: () => () => {}, injectable: () => target => target },
        '@theia/core/lib/common/event': { Emitter },
        '@theia/editor/lib/browser': { EditorManager: class {} },
        '@theia/workspace/lib/browser/workspace-trust-service': { WorkspaceTrustService: class {} },
        '../common/pies-protocol': { PiesService: Symbol('PiesService') },
        './pies-solve-status': requireFromState('./pies-solve-status')
    };
    vm.runInNewContext(compiled, {
        exports,
        require(name) {
            assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency in state tests: ${name}`);
            return dependencies[name];
        },
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
        Error, console, setTimeout: browser.setTimeout || setTimeout, clearTimeout,
        Blob: browser.Blob || Blob, URL: browser.URL || URL, document: browser.document
    }, { filename: statePath });
    const state = new exports.PiesState();
    const calls = { analyze: [], solve: [], script: [], namespace: [], cancel: 0, trust: 0 };
    const documents = new Map();
    const editorFor = (uri, text = initialText) => {
        if (documents.has(uri)) { return documents.get(uri); }
        const document = { version: 1, text, reads: 0, getText() { this.reads++; return this.text; } };
        const path = new URL(uri).pathname;
        const editor = { isDisposed: false, editor: { uri: { toString: () => uri, path: { toString: () => path, base: path.split('/').at(-1) } }, document,
            executeEdits(edits) { document.lastEdits = clone(edits); document.text = edits[0].newText; document.version++; state.documentChanged(); }
        } };
        documents.set(uri, editor);
        return editor;
    };
    state.editors = { currentEditor: editorFor(A) };
    Object.defineProperty(state.editors, 'all', { get: () => [...documents.values()] });
    state.trust = { requestWorkspaceTrust: async () => { calls.trust++; return trusted; } };
    state.service = {
        analyze: async request => { calls.analyze.push(clone(request)); return analysisFor(request); },
        solve: async request => { calls.solve.push(clone(request)); return resultFor(request); },
        runScript: async (code, request) => { calls.script.push({ code, request: request && clone(request) }); return { output: 'Script done', symbols: [] }; },
        updateNamespace: async code => { calls.namespace.push(code); return { output: 'Namespace done', symbols: [] }; },
        cancel: async () => { calls.cancel++; }
    };
    return {
        state, calls, documents, storage, solverSettingsError: exports.solverSettingsError,
        get document() { return state.editors.currentEditor.editor.document; },
        edit(text) { const document = this.document; document.text = text; document.version++; state.documentChanged(); },
        open(uri, text) { state.editors.currentEditor = editorFor(uri, text); state.documentChanged(); }
    };
}

/**
 * Model-level undo semantics, including the open edit group that Monaco keeps
 * between undo stops. This lets assertions inspect restored document content,
 * rather than merely counting calls to the API used by PiesState.
 */
function attachUndoModel(h, uri = A) {
    const editor = h.documents.get(uri).editor;
    const document = editor.document;
    const undo = [], redo = [];
    let open;
    const assign = text => { document.text = text; document.version++; h.state.documentChanged(); };
    const close = () => { if (open) { undo.push(open); open = undefined; } };
    const replace = text => {
        if (!open) { open = { before: document.text, after: text }; }
        else { open.after = text; }
        redo.length = 0;
        assign(text);
    };
    const range = () => {
        const lines = document.text.split(/\r\n|\n|\r/);
        return { startLineNumber: 1, startColumn: 1, endLineNumber: lines.length, endColumn: lines.at(-1).length + 1 };
    };
    document.textEditorModel = {
        getFullModelRange: range,
        pushStackElement: close,
        pushEditOperations(_selection, edits, cursorState) {
            assert.equal(edits.length, 1, 'Replace the source as one model edit');
            assert.deepEqual(clone(edits[0].range), range(), 'Use the model’s full UTF-16 range');
            replace(edits[0].text);
            return cursorState([]);
        },
        applyEdits() { assert.fail('Direct applyEdits bypasses the undo stack'); }
    };
    editor.executeEdits = () => assert.fail('A model-backed source must not use the visible editor fallback');
    return {
        type: replace,
        undo() {
            close();
            const entry = undo.pop();
            assert.ok(entry, 'An undo entry should exist');
            redo.push(entry); assign(entry.before);
        },
        redo() {
            const entry = redo.pop();
            assert.ok(entry, 'A redo entry should exist');
            undo.push(entry); assign(entry.after);
        }
    };
}

test('render getters do not materialize a 5,000-equation document', async () => {
    const h = createHarness();
    h.edit(Array.from({ length: 5000 }, (_, index) => `x_${index} = ${index}`).join('\n'));
    await h.state.analyzeActive();
    await h.state.solve();
    h.document.reads = 0;
    for (let index = 0; index < 5000; index++) {
        void h.state.activeDocument;
        void h.state.documentName;
        void h.state.analysisCurrent;
        void h.state.currentResult;
        void h.state.resultsStale;
        void h.state.solveStatus;
        h.state.variable({ name: `x_${index}`, initial: 1 });
    }
    assert.equal(h.document.reads, 0, 'Rendering must use document metadata, not getText()');
});

test('an edit rejects an old analysis without bypassing the editor debounce', async () => {
    const h = createHarness();
    const pending = deferred();
    h.state.service.analyze = request => { h.calls.analyze.push(clone(request)); return pending.promise; };
    const analyzing = h.state.analyzeActive();
    h.edit('x + y = 12\nx - y = 2');
    pending.resolve(analysisFor(h.calls.analyze[0]));
    await analyzing;
    assert.equal(h.state.analysis, undefined);
    assert.equal(h.state.analysisCurrent, false);
    assert.equal(h.calls.analyze.length, 1, 'documentChanged must wait for the editor contribution to request analysis');
    assert.equal(h.state.analyzing, false);
});

test('rapid debounced edits queue only the latest snapshot with one analysis in flight', async () => {
    const h = createHarness();
    const requests = [];
    let active = 0, peak = 0;
    h.state.service.analyze = request => {
        const item = { request: clone(request), ...deferred() };
        requests.push(item); active++; peak = Math.max(peak, active);
        return item.promise.finally(() => { active--; });
    };
    const promises = [h.state.analyzeActive()];
    h.edit('x = 2'); promises.push(h.state.analyzeActive());
    h.edit('x = 3'); promises.push(h.state.analyzeActive());
    assert.equal(requests.length, 1);
    requests[0].resolve(analysisFor(requests[0].request));
    await nextTurn();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].request.text, 'x = 3');
    assert.equal(h.state.analysis, undefined, 'Intermediate old versions must never be published');
    h.edit('x = 4'); promises.push(h.state.analyzeActive());
    h.edit('x = 5'); promises.push(h.state.analyzeActive());
    requests[1].resolve(analysisFor(requests[1].request));
    await nextTurn();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].request.text, 'x = 5');
    requests[2].resolve(analysisFor(requests[2].request));
    await Promise.all(promises);
    assert.equal(peak, 1);
    assert.equal(h.state.analysis.version, h.document.version);
    assert.equal(h.state.analysisCurrent, true);
});

test('switching documents rejects a response even when both document versions match', async () => {
    const h = createHarness();
    const pending = deferred();
    const request = h.state.activeRequest;
    h.state.service.analyze = () => pending.promise;
    const analyzing = h.state.analyzeActive();
    h.open(B);
    pending.resolve(analysisFor(request));
    await analyzing;
    assert.equal(h.state.analysis, undefined);
    assert.equal(h.state.analysisCurrent, false);
});

test('solve receives the whole latest document rather than the last analyzed version', async () => {
    const h = createHarness();
    await h.state.analyzeActive();
    const latest = 'x + y = 18\nx - y = 4\n# This third line has not been analyzed yet';
    h.edit(latest);
    assert.equal(h.state.analysisCurrent, false);
    await h.state.solve();
    assert.equal(h.calls.solve.length, 1);
    assert.equal(h.calls.solve[0].text, latest);
    assert.equal(h.calls.solve[0].version, h.document.version);
    assert.equal(h.state.resultsStale, false);
});

test('editing during a solve and changing guesses mark saved results stale', async () => {
    const h = createHarness();
    const pending = deferred();
    let captured;
    h.state.service.solve = request => { captured = clone(request); return pending.promise; };
    const solving = h.state.solve();
    await nextTurn();
    h.edit('x + y = 14\nx - y = 2');
    pending.resolve(resultFor(captured));
    await solving;
    assert.equal(h.state.history.length, 1);
    assert.equal(h.state.resultsStale, true);
    h.state.service.solve = async request => resultFor(request);
    await h.state.solve();
    assert.equal(h.state.resultsStale, false);
    h.state.updateVariable('x', { initial: 20 });
    assert.equal(h.state.resultsStale, true);
    await h.state.analyzeActive();
});

test('solver settings update atomically, notify once and stale results without reanalyzing', async () => {
    const h = createHarness();
    await h.state.analyzeActive();
    await h.state.solve();
    assert.equal(h.state.resultsStale, false);
    const analysis = h.state.analysis;
    const analyzed = h.calls.analyze.length;
    let notifications = 0;
    h.state.onDidChange(() => { notifications++; });
    h.state.updateSolverSettings({ method: 'newton', tolerance: 1e-6, maxIterations: 350 });
    assert.equal(notifications, 1);
    assert.equal(h.state.resultsStale, true);
    assert.equal(h.state.analysisCurrent, true, 'Solver settings do not invalidate equation checks');
    assert.equal(h.state.analysis, analysis);
    assert.equal(h.calls.analyze.length, analyzed);
    h.state.updateSolverSettings({});
    h.state.updateSolverSettings({ tolerance: 1e-6 });
    assert.equal(notifications, 1, 'Unchanged values should not notify or invalidate history');
    assert.equal(h.solverSettingsError({ method: 'newton', tolerance: 1e-6, maxIterations: 350 }), '');
    await h.state.solve();
    const request = h.calls.solve.at(-1);
    assert.equal(request.method, 'newton');
    assert.equal(request.tolerance, 1e-6);
    assert.equal(request.maxIterations, 350);
    assert.equal(h.state.resultsStale, false);
});

test('invalid solver settings reject the whole patch without notifications or stale results', async () => {
    const h = createHarness();
    await h.state.solve();
    let notifications = 0;
    h.state.onDidChange(() => { notifications++; });
    const invalid = [
        { method: 'other' }, { method: undefined },
        ...[0, -1, NaN, Infinity, -Infinity, '1e-6', undefined].map(tolerance => ({ tolerance })),
        ...[0, -1, 2.5, NaN, Infinity, '100', undefined, Number.MAX_SAFE_INTEGER + 1].map(maxIterations => ({ maxIterations }))
    ];
    for (const patch of invalid) {
        const proposed = { method: 'least_squares', tolerance: 1e-8, maxIterations: 200, ...patch };
        const message = h.solverSettingsError(proposed);
        assert.ok(message, `Reject ${String(Object.values(patch)[0])}`);
        assert.throws(() => h.state.updateSolverSettings({ tolerance: 1e-6, ...patch }), { message });
        assert.equal(h.state.method, 'least_squares');
        assert.equal(h.state.tolerance, 1e-8, 'A valid field alongside an invalid one must not be applied');
        assert.equal(h.state.maxIterations, 200);
        assert.equal(h.state.resultsStale, false);
    }
    assert.equal(notifications, 0);
    assert.equal(h.calls.analyze.length, 0);
});

test('settings changed during a solve make its captured configuration stale', async () => {
    const h = createHarness();
    const pending = deferred();
    let request;
    h.state.service.solve = value => { request = clone(value); return pending.promise; };
    const solving = h.state.solve(); await nextTurn();
    h.state.updateSolverSettings({ tolerance: 1e-5 });
    assert.equal(request.tolerance, 1e-8);
    pending.resolve(resultFor(request));
    await solving;
    assert.equal(h.state.resultsStale, true);
    assert.equal(h.state.latestSolveStatus.configurationMatches, false);
});

test('latest solve status follows the active worksheet, independent of selected history', async () => {
    const h = createHarness();
    await h.state.solve();
    const first = h.state.currentResult;
    await h.state.solve();
    const latest = h.state.currentResult;
    h.state.selectResult(first.id);
    assert.equal(h.state.currentResult, first);
    assert.equal(h.state.latestSolveStatus.result, latest.result);
    assert.equal(h.state.latestSolveStatus.configurationMatches, true);
    h.open(B);
    assert.equal(h.state.latestSolveStatus, undefined, 'An unrelated worksheet must not inherit a solve status');
    await h.state.solve();
    h.open(A);
    assert.equal(h.state.latestSolveStatus.result, latest.result);
    h.edit('x = 3');
    assert.equal(h.state.latestSolveStatus.configurationMatches, false);
    h.open('file:///workspace/plain.py');
    assert.equal(h.state.latestSolveStatus, undefined);
});

test('validation errors belong to the current document snapshot and clear after a successful retry', async () => {
    const h = createHarness();
    h.state.service.analyze = async () => { throw new Error('Analysis worker unavailable'); };
    await h.state.analyzeActive();
    assert.equal(h.state.validationError, 'Analysis worker unavailable');
    h.open(B);
    assert.equal(h.state.validationError, '');
    await h.state.analyzeActive();
    assert.equal(h.state.validationError, 'Analysis worker unavailable');
    h.edit('x = 3');
    assert.equal(h.state.validationError, '', 'Old validation errors disappear immediately when typing');
    await h.state.analyzeActive();
    h.state.service.analyze = async request => analysisFor(request);
    await h.state.analyzeActive();
    assert.equal(h.state.validationError, '');
    assert.equal(h.state.analysisCurrent, true);
    h.state.error = 'A Python execution error';
    assert.equal(h.state.validationError, '', 'Execution failures are not equation-validation failures');
});

test('solve transport errors are scoped to document version and solver configuration', async () => {
    const h = createHarness();
    await h.state.solve();
    h.state.service.solve = async () => { throw new Error('Execution worker unavailable'); };
    await h.state.solve();
    assert.equal(h.state.solveError, 'Execution worker unavailable');
    assert.equal(h.state.history.length, 1, 'Transport failures do not fabricate a numerical result');
    h.open(B);
    assert.equal(h.state.solveError, '');
    h.open(A);
    assert.equal(h.state.solveError, 'Execution worker unavailable');
    h.edit('x = 3');
    assert.equal(h.state.solveError, '');
    await h.state.solve();
    h.state.updateSolverSettings({ method: 'newton' });
    assert.equal(h.state.solveError, '');
    await h.state.solve();
    assert.equal(h.state.solveError, 'Execution worker unavailable');
    h.state.service.solve = async request => resultFor(request);
    await h.state.solve();
    assert.equal(h.state.solveError, '');
});

test('shared solve status reflects automatic checks, settings and the latest solve failure', async () => {
    const h = createHarness();
    assert.equal(h.state.solveStatus.kind, 'checking');
    await h.state.analyzeActive();
    assert.equal(h.state.solveStatus.kind, 'ready');
    assert.equal(h.state.solveStatus.canSolve, true);
    await h.state.solve();
    assert.equal(h.state.solveStatus.kind, 'solved');
    h.state.updateSolverSettings({ tolerance: 1e-5 });
    assert.equal(h.state.solveStatus.kind, 'ready', 'Changed settings require a new solve, not new equation checks');
    h.state.service.solve = async () => { throw new Error('Worker crashed'); };
    await h.state.solve();
    assert.equal(h.state.solveStatus.kind, 'failed');
    assert.equal(h.state.solveStatus.detail, 'Worker crashed');
    h.edit('x = 3');
    assert.equal(h.state.solveStatus.kind, 'checking');
    h.state.service.analyze = async () => { throw new Error('Check unavailable'); };
    await h.state.analyzeActive();
    assert.equal(h.state.solveStatus.kind, 'invalid');
    assert.equal(h.state.solveStatus.detail, 'Check unavailable');
    assert.equal(h.state.solveStatus.canSolve, false);
    h.open('file:///workspace/plain.py');
    assert.equal(h.state.solveStatus.kind, 'no-document');
});

test('variable settings are isolated by URI and persist across state instances', async () => {
    const h = createHarness();
    h.state.updateVariable('x', { initial: 5, unit: 'm' });
    await h.state.analyzeActive();
    h.open(B); await h.state.analyzeActive();
    assert.equal(h.state.variable({ name: 'x', initial: 1 }).initial, 1);
    assert.equal(h.state.activeRequest.variables.x, undefined);
    h.state.updateVariable('x', { initial: 9, lower: 0 });
    await h.state.analyzeActive();
    h.open(A); await h.state.analyzeActive();
    assert.deepEqual(clone(h.state.variable({ name: 'x', initial: 1 })), { name: 'x', initial: 5, unit: 'm' });
    const reopened = createHarness({ storage: h.storage });
    assert.equal(reopened.state.activeRequest.variables.x.initial, 5);
    reopened.open(B);
    assert.equal(reopened.state.activeRequest.variables.x.initial, 9);
    assert.equal(reopened.state.activeRequest.variables.x.unit, undefined);
});

test('script receives current edited text and merges metadata into its original document', async () => {
    const h = createHarness();
    h.state.updateVariable('x', { initial: 2, lower: 0, unit: 'm' });
    await h.state.analyzeActive();
    h.edit('x + y = 24\nx - y = 2');
    h.state.setScriptCode('EqSys.variables["x"]["initial"] = 17');
    const pending = deferred();
    let captured;
    h.state.service.runScript = (code, request) => { captured = { code, request: clone(request) }; return pending.promise; };
    const running = h.state.runScript();
    await nextTurn();
    assert.equal(captured.request.text, h.document.text);
    assert.equal(captured.request.version, h.document.version);
    assert.equal(captured.request.variables.x.initial, 2);
    assert.equal(captured.code, h.state.scriptCode);
    h.open(B);
    pending.resolve({ output: 'Updated x', symbols: [], variables: { x: { initial: 17, upper: 100 } } });
    await running;
    assert.equal(h.state.variable({ name: 'x', initial: 1 }).initial, 1);
    h.open(A);
    assert.deepEqual(clone(h.state.activeRequest.variables.x), { initial: 17, lower: 0, unit: 'm', upper: 100 });
    await h.state.solve();
    assert.equal(h.calls.solve[0].variables.x.initial, 17, 'The next solve must preserve script changes');
});

test('Restricted Mode allows analysis but blocks solve, script and namespace execution', async () => {
    const h = createHarness({ trusted: false });
    await h.state.analyzeActive();
    assert.equal(h.state.analysisCurrent, true);
    assert.equal(h.calls.trust, 0, 'Read-only analysis should not ask for execution trust');
    await h.state.solve();
    await h.state.runScript();
    await h.state.updateNamespace();
    assert.equal(h.calls.solve.length, 0);
    assert.equal(h.calls.script.length, 0);
    assert.equal(h.calls.namespace.length, 0);
    assert.equal(h.calls.trust, 3);
    assert.match(h.state.error, /Restricted Mode/);
    assert.equal(h.state.busy, undefined);
    h.edit('x = 7'); await h.state.analyzeActive();
    assert.equal(h.state.analysisCurrent, true);
});

test('canceled solve completion cannot overwrite a newer run or clear its busy state', async () => {
    const h = createHarness();
    const requests = [];
    h.state.service.solve = request => { const item = { request: clone(request), ...deferred() }; requests.push(item); return item.promise; };
    const first = h.state.solve(); await nextTurn();
    await h.state.cancel();
    assert.equal(h.calls.cancel, 1);
    assert.equal(h.state.busy, undefined);
    assert.equal(h.state.output, 'Calculation stopped.');
    h.edit('x + y = 20\nx - y = 2');
    const second = h.state.solve(); await nextTurn();
    requests[0].resolve(resultFor(requests[0].request, { x: 6, y: 4 }));
    await first;
    assert.equal(h.state.history.length, 0);
    assert.equal(h.state.busy, 'solve');
    requests[1].resolve(resultFor(requests[1].request, { x: 11, y: 9 }));
    await second;
    assert.equal(h.state.history.length, 1);
    assert.equal(h.state.currentResult.result.rows[0].x, 11);
    assert.equal(h.state.resultsStale, false);
    assert.equal(h.state.busy, undefined);
});

test('forced Stop clears namespace symbols and automatically rechecks the active worksheet', async () => {
    const h = createHarness();
    await h.state.analyzeActive();
    await h.state.solve();
    h.state.appliedNamespaceCode = 'def square(x): return x*x';
    h.state.symbols = [{ name: 'square', kind: 'function' }];
    const pending = deferred();
    h.state.service.solve = () => pending.promise;
    h.state.service.cancel = async () => { throw new Error('Python stopped. Update your namespace.'); };
    const solving = h.state.solve(); await nextTurn();
    const checked = h.calls.analyze.length;
    await h.state.cancel();
    assert.equal(h.state.appliedNamespaceCode, undefined);
    assert.equal(h.state.symbols.length, 0);
    assert.equal(h.calls.analyze.length, checked + 1, 'The cleared namespace requires a new automatic check');
    assert.equal(h.state.analysisCurrent, true);
    assert.equal(h.state.resultsStale, true, 'Saved results used the namespace that was reset');
    assert.equal(h.state.latestSolveStatus.configurationMatches, false);
    assert.match(h.state.error, /Update your namespace/);
    pending.resolve(resultFor(h.state.activeRequest));
    await solving;
    assert.equal(h.state.history.length, 1, 'Canceled completion must not replace the saved run');
});

for (const stopFails of [false, true]) {
    test(`repeated Stop shares one ${stopFails ? 'failed' : 'successful'} cancellation and leaves the next solve protected`, async () => {
        const h = createHarness();
        const requests = [], stopping = deferred();
        h.state.appliedNamespaceCode = 'previous namespace';
        h.state.service.solve = request => {
            const item = { request: clone(request), ...deferred() };
            requests.push(item); return item.promise;
        };
        h.state.service.cancel = () => { h.calls.cancel++; return stopping.promise; };
        const firstRun = h.state.solve(); await nextTurn();
        const firstStop = h.state.cancel(), secondStop = h.state.cancel();
        assert.equal(firstStop, secondStop, 'Repeated Stop must join the existing cancellation');
        assert.equal(h.calls.cancel, 1);
        assert.equal(h.state.busy, 'solve', 'The execution stays busy until Stop settles');
        await h.state.solve();
        assert.equal(requests.length, 1, 'Do not start another execution during cancellation');
        if (stopFails) { stopping.reject(new Error('Python stopped. Update your namespace.')); }
        else { stopping.resolve(); }
        await Promise.all([firstStop, secondStop]);
        assert.equal(h.state.busy, undefined);
        if (stopFails) {
            assert.equal(h.state.appliedNamespaceCode, undefined, 'A worker reset invalidates the applied namespace');
            assert.match(h.state.error, /Update your namespace/);
            assert.equal(h.state.logs.at(-1).error, true);
        }
        else { assert.equal(h.state.output, 'Calculation stopped.'); }

        h.edit('x = 42');
        const nextRun = h.state.solve(); await nextTurn();
        assert.equal(requests.length, 2);
        requests[0].reject(new Error('Late completion of the canceled operation'));
        await firstRun;
        assert.equal(h.state.busy, 'solve', 'The old operation cannot clear a newer busy state');
        assert.equal(h.state.error, '', 'The old operation cannot overwrite the new run’s status');
        assert.equal(h.state.history.length, 0);
        requests[1].resolve(resultFor(requests[1].request, { x: 42 }));
        await nextRun;
        assert.equal(h.state.currentResult.result.rows[0].x, 42);
        assert.equal(h.state.history.length, 1);
        assert.equal(h.state.busy, undefined);
        await h.state.cancel();
        assert.equal(h.calls.cancel, 1, 'Stop while idle must not reach the service');
    });
}

for (const [method, serviceMethod] of [['runScript', 'runScript'], ['updateNamespace', 'updateNamespace']]) {
    test(`canceled ${method} completion cannot replace output, symbols or variable metadata`, async () => {
        const h = createHarness();
        const pending = deferred();
        h.state.service[serviceMethod] = () => pending.promise;
        const running = h.state[method](); await nextTurn();
        await h.state.cancel();
        pending.resolve({ output: 'Obsolete output', symbols: [{ name: 'obsolete', kind: 'function' }], variables: { x: { initial: 999 } } });
        await running;
        assert.equal(h.state.output, 'Calculation stopped.');
        assert.equal(h.state.symbols.length, 0);
        assert.equal(h.state.variable({ name: 'x', initial: 1 }).initial, 1);
        assert.equal(h.state.busy, undefined);
    });
}

test('successful analysis does not erase a Python execution error', async () => {
    const h = createHarness();
    h.state.service.updateNamespace = async () => ({ output: '', symbols: [], error: 'Missing module: example' });
    await h.state.updateNamespace();
    assert.equal(h.state.analysisCurrent, true);
    assert.equal(h.state.error, 'Missing module: example');
});

test('simultaneous solve requests awaiting trust start only one execution', async () => {
    const h = createHarness();
    const trust = deferred(), calculation = deferred();
    h.state.trust.requestWorkspaceTrust = () => trust.promise;
    h.state.service.solve = request => { h.calls.solve.push(clone(request)); return calculation.promise; };
    const first = h.state.solve(), second = h.state.solve();
    trust.resolve(true); await nextTurn();
    assert.equal(h.calls.solve.length, 1);
    calculation.resolve(resultFor(h.calls.solve[0]));
    await Promise.all([first, second]);
    assert.equal(h.state.history.length, 1);
});

test('bulk metadata updates 5,000 objects with one analysis request and persists all kinds per URI', async () => {
    const h = createHarness();
    const names = Array.from({ length: 5000 }, (_, i) => `x_${i}`);
    h.state.updateObjects('variables', names, { initial: 3, lower: 0, unit: 'm' });
    await nextTurn();
    assert.equal(h.calls.analyze.length, 1);
    assert.equal(Object.keys(h.calls.analyze[0].variables).length, 5000);
    assert.equal(h.state.objectMetadata('variables', 'x_4999').initial, 3);
    h.state.updateObjects('parameters', ['length'], { unit: 'm' });
    await nextTurn();
    h.state.updateObjects('functions', ['distance'], { unit: 'm' });
    await nextTurn();
    h.open(B);
    assert.equal(h.state.objectMetadata('parameters', 'length').unit, undefined);
    const restored = createHarness({ storage: h.storage });
    assert.equal(restored.state.objectMetadata('functions', 'distance').unit, 'm');
    assert.equal(restored.state.activeRequest.parameters.length.unit, 'm');
});

test('the non-Monaco editor fallback updates the original source after switching views', async () => {
    const h = createHarness();
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.runScript(); await nextTurn();
    h.open(B);
    pending.resolve({ output: 'Updated', symbols: [], document: { uri: A, version: 1, text: 'x = 5\ny = 7' } });
    await run;
    assert.equal(h.documents.get(A).editor.document.text, 'x = 5\ny = 7');
    assert.equal(h.documents.get(A).editor.document.lastEdits.length, 1);
    assert.equal(h.document.text, initialText);
});

for (const hidden of [false, true]) {
    test(`script replacement in a ${hidden ? 'hidden' : 'visible'} Monaco source is one undo group separate from surrounding typing`, async () => {
        const h = createHarness();
        const model = attachUndoModel(h);
        const source = h.document;
        const typedBefore = initialText + '\r\n# Temperature 🧮';
        const proposed = 'x = 5\r\ny = 7\r\n# Updated 🧮';
        const typedAfter = proposed + '\r\n# Continued typing';
        model.type(typedBefore); // Deliberately leave this undo group open.
        const version = source.version;
        const pending = deferred();
        h.state.service.runScript = () => pending.promise;
        const run = h.state.runScript(); await nextTurn();
        if (hidden) { h.open(B); }
        pending.resolve({ output: 'Updated', symbols: [], document: { uri: A, version, text: proposed } });
        await run;
        assert.equal(source.text, proposed);
        assert.equal(h.state.pendingDocumentChange, undefined);
        model.type(typedAfter);
        model.undo(); assert.equal(source.text, proposed, 'Undo subsequent typing independently');
        model.undo(); assert.equal(source.text, typedBefore, 'One Undo restores the entire pre-script source');
        model.undo(); assert.equal(source.text, initialText, 'Earlier typing remains a separate undo step');
        model.redo(); assert.equal(source.text, typedBefore);
        model.redo(); assert.equal(source.text, proposed, 'One Redo restores the entire script replacement');
        model.redo(); assert.equal(source.text, typedAfter);
        if (hidden) { assert.equal(h.document.text, initialText, 'The foreground worksheet is untouched'); }
    });
}

test('a conflicted script proposal does not enter the Monaco source undo history', async () => {
    const h = createHarness();
    const model = attachUndoModel(h);
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.runScript(); await nextTurn();
    model.type('x = 99');
    pending.resolve({ output: '', symbols: [], document: { uri: A, version: 1, text: 'x = 5' } });
    await run;
    assert.equal(h.document.text, 'x = 99');
    assert.equal(h.state.pendingDocumentChange.text, 'x = 5');
    model.undo(); assert.equal(h.document.text, initialText, 'Undo removes only the user’s edit');
    model.redo(); assert.equal(h.document.text, 'x = 99', 'Redo must not apply the rejected proposal');
});

test('script source conflicts retain proposed changes and preserve newer user edits', async () => {
    const h = createHarness();
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.runScript(); await nextTurn();
    h.edit('x = 99');
    pending.resolve({ output: 'Updated', symbols: [], document: { uri: A, version: 1, text: 'x = 5' } });
    await run;
    assert.equal(h.document.text, 'x = 99');
    assert.equal(h.state.pendingDocumentChange.text, 'x = 5');
    assert.match(h.state.error, /worksheet changed/i);
});

test('scripts round-trip result history, partial source changes and errors together', async () => {
    const h = createHarness();
    await h.state.solve();
    const original = clone(h.state.history[0]);
    h.state.service.runScript = async (code, document, entries) => {
        assert.equal(entries[0].id, original.id);
        return { output: 'Before failure', error: 'Later statement failed', symbols: [],
            document: { uri: A, version: document.version, text: 'x = 3' },
            results: [{ ...original, name: 'Renamed in Python' }],
            parameters: { scale: { unit: 'm' } } };
    };
    await h.state.runScript();
    assert.equal(h.document.text, 'x = 3');
    assert.equal(h.state.history[0].name, 'Renamed in Python');
    assert.equal(h.state.objectMetadata('parameters', 'scale').unit, 'm');
    assert.match(h.state.error, /Later statement failed/);
    assert.equal(h.state.logs.at(-1).error, true);
});

test('concurrent manual metadata wins over a late script response', async () => {
    const h = createHarness();
    h.state.updateObjects('variables', ['x'], { initial: 1 }); await nextTurn();
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.runScript(); await nextTurn();
    h.state.updateObjects('variables', ['x'], { initial: 99 });
    pending.resolve({ output: '', symbols: [], variables: { x: { initial: 5, unit: 'm' } } });
    await run;
    assert.equal(h.state.objectMetadata('variables', 'x').initial, 99);
    assert.equal(h.state.objectMetadata('variables', 'x').unit, 'm');
});

test('history does not silently discard older runs and output accumulates until cleared', async () => {
    const h = createHarness();
    for (let i = 0; i < 25; i++) { await h.state.solve(); }
    assert.equal(h.state.history.length, 25);
    assert.equal(h.state.logs.length, 25);
    h.state.clearOutput();
    assert.equal(h.state.logs.length, 0);
    assert.equal(h.state.history.length, 25);
});

test('CSV exports chosen or all columns across the complete selected run with correct quoting', async () => {
    const blobs = new Map();
    const downloads = [], cleanup = [], revoked = [];
    let nextUrl = 0;
    const h = createHarness({ browser: {
        // Use a real Blob so byte encoding and the MIME type are exercised.
        Blob,
        URL: {
            createObjectURL(blob) {
                const url = `blob:pies-export-${++nextUrl}`;
                blobs.set(url, blob);
                return url;
            },
            revokeObjectURL(url) { revoked.push(url); blobs.delete(url); }
        },
        document: {
            createElement(tag) {
                assert.equal(tag, 'a');
                return { href: '', download: '', click() {
                    assert.ok(blobs.has(this.href), 'Download must refer to a live result Blob');
                    downloads.push({ href: this.href, filename: this.download });
                } };
            }
        },
        setTimeout(callback, milliseconds) { cleanup.push({ callback, milliseconds }); return cleanup.length; }
    } });
    const valueColumn = 'velocity, m/s';
    const textColumn = 'operator "note"';
    const labels = ['comma, text', 'say "hello"', 'two\nlines', 'CRLF\r\ninside', '', 'Δ pressure ⚙'];
    const quotedLabels = ['"comma, text"', '"say ""hello"""', '"two\nlines"', '"CRLF\r\ninside"', '""', '"Δ pressure ⚙"'];
    // Seventy-three rows exceeds even the table's largest 50-row page. The
    // scrambled values make accidental sorting or truncation visible.
    const rows = Array.from({ length: 73 }, (_, index) => ({
        [valueColumn]: (index * 7) % 73,
        [textColumn]: labels[index] ?? `row ${index}`,
        ...(index === 72 ? { unused: 0 } : {})
    }));
    const result = { ...resultFor(h.state.activeRequest), columns: [valueColumn, textColumn, 'unused'], rows };
    h.state.history = [
        { id: 'newest', name: 'Different run', created: 2, configuration: 0, result: resultFor(h.state.activeRequest, { unrelated: 9999 }) },
        { id: 'selected', name: 'Sweep "quoted" / final', created: 1, configuration: 0, result }
    ];
    h.state.selectResult('selected');

    // Explicit column order is honored; unknown column names are ignored.
    h.state.exportCsv([textColumn, 'not-in-this-run', valueColumn]);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].filename, 'Sweep--quoted----final.csv');
    const chosenBlob = blobs.get(downloads[0].href);
    assert.equal(chosenBlob.type, 'text/csv;charset=utf-8;');
    const expectedChosen = ['"operator ""note""","velocity, m/s"', ...rows.map((row, index) =>
        `${quotedLabels[index] ?? `"row ${index}"`},"${row[valueColumn]}"`
    )].join('\r\n');
    assert.equal(await chosenBlob.text(), expectedChosen, 'Chosen-column export must retain every row and its original order');

    h.state.exportCsv();
    assert.equal(downloads.length, 2);
    const expectedAll = ['"velocity, m/s","operator ""note""","unused"', ...rows.map((row, index) =>
        `"${row[valueColumn]}",${quotedLabels[index] ?? `"row ${index}"`},${index === 72 ? '"0"' : '""'}`
    )].join('\r\n');
    assert.equal(await blobs.get(downloads[1].href).text(), expectedAll, 'Full export must use source-column order and preserve empty/zero cells');
    assert.equal(cleanup.length, 2);
    assert.equal(revoked.length, 0, 'URLs must remain available when the download starts');
    for (const timer of cleanup) {
        assert.ok(timer.milliseconds > 0);
        timer.callback();
    }
    assert.deepEqual(revoked, downloads.map(download => download.href));
    assert.equal(blobs.size, 0, 'Completed download URLs should be released');

    h.state.history = [];
    h.state.selectedResultId = undefined;
    h.state.exportCsv();
    assert.equal(downloads.length, 2, 'No result should mean no download');
});
