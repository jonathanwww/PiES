#!/usr/bin/env node
/**
 * State regression checks against the compiled frontend, without a browser.
 * Run `yarn typecheck` first, then `node scripts/test-state.mjs`.
 * Only Theia's host services and browser storage are replaced; PiesState itself
 * is the same compiled class used by the application.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCompiledModuleLoader } from './test-support/compiled-module-loader.mjs';
import { pythonPath, root } from './python.mjs';

const statePath = fileURLToPath(new URL('../theia-extension/lib/browser/pies-state.js', import.meta.url));
try { readFileSync(statePath, 'utf8'); }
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

async function createHarness({ trusted = true, storage = new Map(), browser = {}, projectId = 'test-project' } = {}) {
    class Emitter {
        listeners = new Set();
        event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
        fire(value) { for (const listener of this.listeners) { listener(value); } }
    }
    const mocks = {
        '@theia/core/shared/inversify': { inject: () => () => {}, injectable: () => target => target },
        '@theia/core/lib/common/event': { Emitter },
        '@theia/editor/lib/browser': { EditorManager: class {} },
        '@theia/workspace/lib/browser/workspace-trust-service': { WorkspaceTrustService: class {} },
        [fileURLToPath(new URL('../theia-extension/lib/common/pies-protocol.js', import.meta.url))]: { PiesService: Symbol('PiesService') }
    };
    const globals = {
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
        Error, console, setTimeout: browser.setTimeout || setTimeout, clearTimeout,
        Blob: browser.Blob || Blob, URL: browser.URL || URL, document: browser.document
    };
    const load = createCompiledModuleLoader({
        root: new URL('../theia-extension/lib/', import.meta.url),
        globals,
        mocks
    });
    const exports = load(statePath);
    const state = new exports.PiesState();
    const calls = { analyze: [], solve: [], script: [], namespace: [], cancel: 0, trust: 0, project: [], pages: [], columns: [] };
    const datasets = new Map();
    const metadata = entry => { const result = clone(entry); delete result.allRows; return result; };
    const documents = new Map();
    const editorFor = (uri, text = initialText) => {
        if (documents.has(uri)) { return documents.get(uri); }
        const document = { version: 1, text, reads: 0, getText() { this.reads++; return this.text; } };
        const path = new URL(uri).pathname;
        const editor = { isDisposed: false, editor: { uri: { toString: () => uri, path: { toString: () => path, base: path.split('/').at(-1) } }, document,
            executeEdits(edits) { document.lastEdits = clone(edits); document.text = edits[0].newText; document.version++; state.worksheet.documentChanged(); }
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
        runScript: async (code, request, ...extra) => { calls.script.push({ code, request: request && clone(request), extra }); return { output: 'Script done', symbols: [] }; },
        updateNamespace: async code => { calls.namespace.push(code); return { output: 'Namespace done', symbols: [] }; },
        cancel: async () => { calls.cancel++; },
        selectProject: async id => { calls.project.push(id); return [...datasets.values()].filter(entry => entry.projectId === id).map(metadata); },
        listResults: async () => [...datasets.values()].filter(entry => entry.projectId === state.session.projectId).map(metadata),
        resultPage: async (datasetId, query) => {
            calls.pages.push({ datasetId, query: clone(query) });
            const entry = datasets.get(datasetId);
            assert.ok(entry, 'Request an existing dataset');
            const columns = query.columns || entry.result.columns;
            const source = entry.allRows || entry.result.rows;
            const indices = source.map((_row, index) => index);
            if (query.sort) {
                const { column, direction } = query.sort;
                indices.sort((a, b) => (source[a][column] - source[b][column]) * (direction === 'descending' ? -1 : 1));
            }
            const chosen = indices.slice(query.offset, query.offset + query.limit);
            return { datasetId, columns, indices: chosen, rows: chosen.map(index => Object.fromEntries(columns.map(column => [column, source[index][column]]))), rowCount: source.length, offset: query.offset };
        },
        setResultColumns: async (datasetId, columns) => { calls.columns.push({ datasetId, columns: clone(columns) }); datasets.get(datasetId).visibleColumns = [...columns]; }
    };
    await state.projects.switchProject(projectId);
    return {
        state, calls, documents, storage, datasets, solverSettingsError: exports.solverSettingsError,
        get document() { return state.editors.currentEditor.editor.document; },
        edit(text) { const document = this.document; document.text = text; document.version++; state.worksheet.documentChanged(); },
        open(uri, text) { state.editors.currentEditor = editorFor(uri, text); state.worksheet.documentChanged(); }
    };
}

async function applyNamespace(h, code, symbols = []) {
    h.state.python.setNamespaceCode(code);
    h.state.service.updateNamespace = async () => ({ output: '', symbols });
    await h.state.python.updateNamespace();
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
    const assign = text => { document.text = text; document.version++; h.state.worksheet.documentChanged(); };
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
    const h = await createHarness();
    h.edit(Array.from({ length: 5000 }, (_, index) => `x_${index} = ${index}`).join('\n'));
    await h.state.worksheet.analyzeActive();
    await h.state.jobs.solve();
    h.document.reads = 0;
    for (let index = 0; index < 5000; index++) {
        void h.state.documents.activeDocument;
        void h.state.documents.documentName;
        void h.state.worksheet.analysisCurrent;
        void h.state.results.currentResult;
        void h.state.results.resultsStale;
        void h.state.jobs.solveStatus;
        h.state.worksheet.variable({ name: `x_${index}`, initial: 1 });
    }
    assert.equal(h.document.reads, 0, 'Rendering must use document metadata, not getText()');
});

test('an edit rejects an old analysis without bypassing the editor debounce', async () => {
    const h = await createHarness();
    const pending = deferred();
    h.state.service.analyze = request => { h.calls.analyze.push(clone(request)); return pending.promise; };
    const analyzing = h.state.worksheet.analyzeActive();
    h.edit('x + y = 12\nx - y = 2');
    pending.resolve(analysisFor(h.calls.analyze[0]));
    await analyzing;
    assert.equal(h.state.analysis.analysis, undefined);
    assert.equal(h.state.worksheet.analysisCurrent, false);
    assert.equal(h.calls.analyze.length, 1, 'documentChanged must wait for the editor contribution to request analysis');
    assert.equal(h.state.analysis.analyzing, false);
});

test('rapid debounced edits queue only the latest snapshot with one analysis in flight', async () => {
    const h = await createHarness();
    const requests = [];
    let active = 0, peak = 0;
    h.state.service.analyze = request => {
        const item = { request: clone(request), ...deferred() };
        requests.push(item); active++; peak = Math.max(peak, active);
        return item.promise.finally(() => { active--; });
    };
    const promises = [h.state.worksheet.analyzeActive()];
    h.edit('x = 2'); promises.push(h.state.worksheet.analyzeActive());
    h.edit('x = 3'); promises.push(h.state.worksheet.analyzeActive());
    assert.equal(requests.length, 1);
    requests[0].resolve(analysisFor(requests[0].request));
    await nextTurn();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].request.text, 'x = 3');
    assert.equal(h.state.analysis.analysis, undefined, 'Intermediate old versions must never be published');
    h.edit('x = 4'); promises.push(h.state.worksheet.analyzeActive());
    h.edit('x = 5'); promises.push(h.state.worksheet.analyzeActive());
    requests[1].resolve(analysisFor(requests[1].request));
    await nextTurn();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].request.text, 'x = 5');
    requests[2].resolve(analysisFor(requests[2].request));
    await Promise.all(promises);
    assert.equal(peak, 1);
    assert.equal(h.state.analysis.analysis.version, h.document.version);
    assert.equal(h.state.worksheet.analysisCurrent, true);
});

test('switching documents rejects a response even when both document versions match', async () => {
    const h = await createHarness();
    const pending = deferred();
    const request = h.state.worksheet.captureRequest();
    h.state.service.analyze = () => pending.promise;
    const analyzing = h.state.worksheet.analyzeActive();
    h.open(B);
    pending.resolve(analysisFor(request));
    await analyzing;
    assert.equal(h.state.analysis.analysis, undefined);
    assert.equal(h.state.worksheet.analysisCurrent, false);
});

test('solve receives the whole latest document rather than the last analyzed version', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    const latest = 'x + y = 18\nx - y = 4\n# This third line has not been analyzed yet';
    h.edit(latest);
    assert.equal(h.state.worksheet.analysisCurrent, false);
    await h.state.jobs.solve();
    assert.equal(h.calls.solve.length, 1);
    assert.equal(h.calls.solve[0].text, latest);
    assert.equal(h.calls.solve[0].version, h.document.version);
    assert.equal(h.state.results.resultsStale, false);
});

test('editing during a solve and changing guesses mark saved results stale', async () => {
    const h = await createHarness();
    const pending = deferred();
    let captured;
    h.state.service.solve = request => { captured = clone(request); return pending.promise; };
    const solving = h.state.jobs.solve();
    await nextTurn();
    h.edit('x + y = 14\nx - y = 2');
    pending.resolve(resultFor(captured));
    await solving;
    assert.equal(h.state.results.history.length, 1);
    assert.equal(h.state.results.resultsStale, true);
    h.state.service.solve = async request => resultFor(request);
    await h.state.jobs.solve();
    assert.equal(h.state.results.resultsStale, false);
    await h.state.worksheet.analyzeActive();
    h.state.worksheet.updateVariable('x', { initial: 20 });
    assert.equal(h.state.results.resultsStale, true);
    await h.state.worksheet.analyzeActive();
});

test('frontend initial and project-reset defaults match the Python solver contract', async () => {
    const canonical = JSON.parse(execFileSync(pythonPath(), [
        '-c', 'import json; from pies_core.validation import DEFAULT_SOLVER_SETTINGS; print(json.dumps(dict(DEFAULT_SOLVER_SETTINGS)))'
    ], { cwd: root, encoding: 'utf8', env: { ...process.env, PYTHONPATH: root }, timeout: 10000 }));
    const h = await createHarness();
    assert.deepEqual(clone(h.state.settings.solverSettings), canonical);
    h.state.settings.updateSolverSettings({ maxIterations: canonical.maxIterations + 1 });
    await h.state.projects.switchProject('fresh-defaults-project');
    assert.deepEqual(clone(h.state.settings.solverSettings), canonical);
});

test('solver settings update atomically, notify once and stale results without reanalyzing', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    await h.state.jobs.solve();
    assert.equal(h.state.results.resultsStale, false);
    const analysis = h.state.analysis.analysis;
    const analyzed = h.calls.analyze.length;
    let notifications = 0;
    h.state.onDidChange(() => { notifications++; });
    h.state.settings.updateSolverSettings({ method: 'newton', tolerance: 1e-6, maxIterations: 350 });
    assert.equal(notifications, 1);
    assert.equal(h.state.results.resultsStale, true);
    assert.equal(h.state.worksheet.analysisCurrent, true, 'Solver settings do not invalidate equation checks');
    assert.equal(h.state.analysis.analysis, analysis);
    assert.equal(h.calls.analyze.length, analyzed);
    h.state.settings.updateSolverSettings({});
    h.state.settings.updateSolverSettings({ tolerance: 1e-6 });
    assert.equal(notifications, 1, 'Unchanged values should not notify or invalidate history');
    assert.equal(h.solverSettingsError({ method: 'newton', tolerance: 1e-6, maxIterations: 350 }), '');
    await h.state.jobs.solve();
    const request = h.calls.solve.at(-1);
    assert.equal(request.method, 'newton');
    assert.equal(request.tolerance, 1e-6);
    assert.equal(request.maxIterations, 350);
    assert.equal(h.state.results.resultsStale, false);
});

test('invalid solver settings reject the whole patch without notifications or stale results', async () => {
    const h = await createHarness();
    await h.state.jobs.solve();
    let notifications = 0;
    h.state.onDidChange(() => { notifications++; });
    const invalid = [
        { method: 'other' }, { method: undefined },
        ...[0, -1, 1e-15, 2, NaN, Infinity, -Infinity, '1e-6', undefined].map(tolerance => ({ tolerance })),
        ...[0, -1, 2.5, 100001, NaN, Infinity, '100', undefined, Number.MAX_SAFE_INTEGER + 1].map(maxIterations => ({ maxIterations })),
        ...['yes', 0, null].map(blockSolving => ({ blockSolving }))
    ];
    for (const patch of invalid) {
        const proposed = { method: 'least_squares', tolerance: 1e-8, maxIterations: 200, ...patch };
        const message = h.solverSettingsError(proposed);
        assert.ok(message, `Reject ${String(Object.values(patch)[0])}`);
        assert.throws(() => h.state.settings.updateSolverSettings({ tolerance: 1e-6, ...patch }), { message });
        assert.equal(h.state.settings.method, 'least_squares');
        assert.equal(h.state.settings.tolerance, 1e-8, 'A valid field alongside an invalid one must not be applied');
        assert.equal(h.state.settings.maxIterations, 200);
        assert.equal(h.state.results.resultsStale, false);
    }
    assert.equal(notifications, 0);
    assert.equal(h.calls.analyze.length, 0);
});

test('settings changed during a solve make its captured configuration stale', async () => {
    const h = await createHarness();
    const pending = deferred();
    let request;
    h.state.service.solve = value => { request = clone(value); return pending.promise; };
    const solving = h.state.jobs.solve(); await nextTurn();
    h.state.settings.updateSolverSettings({ tolerance: 1e-5 });
    assert.equal(request.tolerance, 1e-8);
    pending.resolve(resultFor(request));
    await solving;
    assert.equal(h.state.results.resultsStale, true);
    assert.equal(h.state.results.latestSolveStatus.configurationMatches, false);
});

test('latest solve status follows the active worksheet, independent of selected history', async () => {
    const h = await createHarness();
    await h.state.jobs.solve();
    const first = h.state.results.currentResult;
    await h.state.jobs.solve();
    const latest = h.state.results.currentResult;
    h.state.results.selectResult(first.id);
    assert.equal(h.state.results.currentResult.id, first.id);
    assert.equal(h.state.results.latestSolveStatus.result, latest.result);
    assert.equal(h.state.results.latestSolveStatus.configurationMatches, true);
    h.open(B);
    assert.equal(h.state.results.latestSolveStatus, undefined, 'An unrelated worksheet must not inherit a solve status');
    await h.state.jobs.solve();
    h.open(A);
    assert.equal(h.state.results.latestSolveStatus.result, latest.result);
    h.edit('x = 3');
    assert.equal(h.state.results.latestSolveStatus.configurationMatches, false);
    h.open('file:///workspace/plain.py');
    assert.equal(h.state.results.latestSolveStatus, undefined);
});

test('validation errors belong to the current document snapshot and clear after a successful retry', async () => {
    const h = await createHarness();
    h.state.service.analyze = async () => { throw new Error('Analysis worker unavailable'); };
    await h.state.worksheet.analyzeActive();
    assert.equal(h.state.worksheet.validationError, 'Analysis worker unavailable');
    h.open(B);
    assert.equal(h.state.worksheet.validationError, '');
    await h.state.worksheet.analyzeActive();
    assert.equal(h.state.worksheet.validationError, 'Analysis worker unavailable');
    h.edit('x = 3');
    assert.equal(h.state.worksheet.validationError, '', 'Old validation errors disappear immediately when typing');
    await h.state.worksheet.analyzeActive();
    h.state.service.analyze = async request => analysisFor(request);
    await h.state.worksheet.analyzeActive();
    assert.equal(h.state.worksheet.validationError, '');
    assert.equal(h.state.worksheet.analysisCurrent, true);
    h.state.session.error = 'A Python execution error';
    assert.equal(h.state.worksheet.validationError, '', 'Execution failures are not equation-validation failures');
});

test('solve transport errors are scoped to document version and solver configuration', async () => {
    const h = await createHarness();
    await h.state.jobs.solve();
    h.state.service.solve = async () => { throw new Error('Execution worker unavailable'); };
    await h.state.jobs.solve();
    assert.equal(h.state.jobs.solveError, 'Execution worker unavailable');
    assert.equal(h.state.results.history.length, 1, 'Transport failures do not fabricate a numerical result');
    h.open(B);
    assert.equal(h.state.jobs.solveError, '');
    h.open(A);
    assert.equal(h.state.jobs.solveError, 'Execution worker unavailable');
    h.edit('x = 3');
    assert.equal(h.state.jobs.solveError, '');
    await h.state.jobs.solve();
    h.state.settings.updateSolverSettings({ method: 'newton' });
    assert.equal(h.state.jobs.solveError, '');
    await h.state.jobs.solve();
    assert.equal(h.state.jobs.solveError, 'Execution worker unavailable');
    h.state.service.solve = async request => resultFor(request);
    await h.state.jobs.solve();
    assert.equal(h.state.jobs.solveError, '');
});

test('shared solve status reflects automatic checks, settings and the latest solve failure', async () => {
    const h = await createHarness();
    assert.equal(h.state.jobs.solveStatus.kind, 'checking');
    await h.state.worksheet.analyzeActive();
    assert.equal(h.state.jobs.solveStatus.kind, 'ready');
    assert.equal(h.state.jobs.solveStatus.canSolve, true);
    await h.state.jobs.solve();
    assert.equal(h.state.jobs.solveStatus.kind, 'solved');
    h.state.settings.updateSolverSettings({ tolerance: 1e-5 });
    assert.equal(h.state.jobs.solveStatus.kind, 'ready', 'Changed settings require a new solve, not new equation checks');
    h.state.service.solve = async () => { throw new Error('Worker crashed'); };
    await h.state.jobs.solve();
    assert.equal(h.state.jobs.solveStatus.kind, 'failed');
    assert.equal(h.state.jobs.solveStatus.detail, 'Worker crashed');
    h.edit('x = 3');
    assert.equal(h.state.jobs.solveStatus.kind, 'checking');
    h.state.service.analyze = async () => { throw new Error('Check unavailable'); };
    await h.state.worksheet.analyzeActive();
    assert.equal(h.state.jobs.solveStatus.kind, 'invalid');
    assert.equal(h.state.jobs.solveStatus.detail, 'Check unavailable');
    assert.equal(h.state.jobs.solveStatus.canSolve, false);
    h.open('file:///workspace/plain.py');
    assert.equal(h.state.jobs.solveStatus.kind, 'no-document');
});

test('variable settings are isolated by URI and persist across state instances', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    h.state.worksheet.updateVariable('x', { initial: 5, unit: 'm' });
    await h.state.worksheet.analyzeActive();
    h.open(B); await h.state.worksheet.analyzeActive();
    assert.equal(h.state.worksheet.variable({ name: 'x', initial: 1 }).initial, 1);
    assert.equal(h.state.worksheet.captureRequest().variables.x, undefined);
    h.state.worksheet.updateVariable('x', { initial: 9, lower: 0 });
    await h.state.worksheet.analyzeActive();
    h.open(A); await h.state.worksheet.analyzeActive();
    assert.deepEqual(clone(h.state.worksheet.variable({ name: 'x', initial: 1 })), { name: 'x', initial: 5, unit: 'm' });
    const reopened = await createHarness({ storage: h.storage });
    assert.equal(reopened.state.worksheet.captureRequest().variables.x.initial, 5);
    reopened.open(B);
    assert.equal(reopened.state.worksheet.captureRequest().variables.x.initial, 9);
    assert.equal(reopened.state.worksheet.captureRequest().variables.x.unit, undefined);
});

test('script receives current edited text and merges metadata into its original document', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    h.state.worksheet.updateVariable('x', { initial: 2, lower: 0, unit: 'm' });
    await h.state.worksheet.analyzeActive();
    h.edit('x + y = 24\nx - y = 2');
    h.state.python.setScriptCode('EqSys.variables["x"]["initial"] = 17');
    const pending = deferred();
    let captured;
    h.state.service.runScript = (code, request) => { captured = { code, request: clone(request) }; return pending.promise; };
    const running = h.state.python.runScript();
    await nextTurn();
    assert.equal(captured.request.text, h.document.text);
    assert.equal(captured.request.version, h.document.version);
    assert.equal(captured.request.variables.x.initial, 2);
    assert.equal(captured.code, h.state.python.scriptCode);
    h.open(B);
    pending.resolve({ output: 'Updated x', symbols: [], variables: { x: { initial: 17, upper: 100 } } });
    await running;
    assert.equal(h.state.worksheet.variable({ name: 'x', initial: 1 }).initial, 1);
    h.open(A);
    assert.deepEqual(clone(h.state.worksheet.captureRequest().variables.x), { initial: 17, lower: 0, unit: 'm', upper: 100 });
    await h.state.jobs.solve();
    assert.equal(h.calls.solve[0].variables.x.initial, 17, 'The next solve must preserve script changes');
});

test('Restricted Mode allows analysis but blocks solve, script and namespace execution', async () => {
    const h = await createHarness({ trusted: false });
    await h.state.worksheet.analyzeActive();
    assert.equal(h.state.worksheet.analysisCurrent, true);
    assert.equal(h.calls.trust, 0, 'Read-only analysis should not ask for execution trust');
    await h.state.jobs.solve();
    await h.state.python.runScript();
    await h.state.python.updateNamespace();
    assert.equal(h.calls.solve.length, 0);
    assert.equal(h.calls.script.length, 0);
    assert.equal(h.calls.namespace.length, 0);
    assert.equal(h.calls.trust, 3);
    assert.match(h.state.session.error, /Restricted Mode/);
    assert.equal(h.state.session.busy, undefined);
    h.edit('x = 7'); await h.state.worksheet.analyzeActive();
    assert.equal(h.state.worksheet.analysisCurrent, true);
});

test('canceled solve completion cannot overwrite a newer run or clear its busy state', async () => {
    const h = await createHarness();
    const requests = [];
    h.state.service.solve = request => { const item = { request: clone(request), ...deferred() }; requests.push(item); return item.promise; };
    const first = h.state.jobs.solve(); await nextTurn();
    await h.state.jobs.cancel();
    assert.equal(h.calls.cancel, 1);
    assert.equal(h.state.session.busy, undefined);
    assert.equal(h.state.session.output, 'Calculation stopped.');
    h.edit('x + y = 20\nx - y = 2');
    const second = h.state.jobs.solve(); await nextTurn();
    requests[0].resolve(resultFor(requests[0].request, { x: 6, y: 4 }));
    await first;
    assert.equal(h.state.results.history.length, 0);
    assert.equal(h.state.session.busy, 'solve');
    requests[1].resolve(resultFor(requests[1].request, { x: 11, y: 9 }));
    await second;
    assert.equal(h.state.results.history.length, 1);
    assert.equal(h.state.results.currentResult.result.rows[0].x, 11);
    assert.equal(h.state.results.resultsStale, false);
    assert.equal(h.state.session.busy, undefined);
});

test('forced Stop clears namespace symbols and automatically rechecks the active worksheet', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    await h.state.jobs.solve();
    await applyNamespace(h, 'def square(x): return x*x', [{ name: 'square', kind: 'function' }]);
    const pending = deferred();
    h.state.service.solve = () => pending.promise;
    h.state.service.cancel = async () => { throw new Error('Python stopped. Update your namespace.'); };
    const solving = h.state.jobs.solve(); await nextTurn();
    const checked = h.calls.analyze.length;
    await h.state.jobs.cancel();
    assert.equal(h.state.python.appliedNamespaceCode, undefined);
    assert.equal(h.state.python.symbols.length, 0);
    assert.equal(h.calls.analyze.length, checked + 1, 'The cleared namespace requires a new automatic check');
    assert.equal(h.state.worksheet.analysisCurrent, true);
    assert.equal(h.state.results.resultsStale, true, 'Saved results used the namespace that was reset');
    assert.equal(h.state.results.latestSolveStatus.configurationMatches, false);
    assert.match(h.state.session.error, /Update your namespace/);
    pending.resolve(resultFor(h.state.worksheet.captureRequest()));
    await solving;
    assert.equal(h.state.results.history.length, 1, 'Canceled completion must not replace the saved run');
});

for (const stopFails of [false, true]) {
    test(`repeated Stop shares one ${stopFails ? 'failed' : 'successful'} cancellation and leaves the next solve protected`, async () => {
        const h = await createHarness();
        const requests = [], stopping = deferred();
        await applyNamespace(h, 'previous namespace');
        h.state.service.solve = request => {
            const item = { request: clone(request), ...deferred() };
            requests.push(item); return item.promise;
        };
        h.state.service.cancel = () => { h.calls.cancel++; return stopping.promise; };
        const firstRun = h.state.jobs.solve(); await nextTurn();
        const firstStop = h.state.jobs.cancel(), secondStop = h.state.jobs.cancel();
        assert.equal(firstStop, secondStop, 'Repeated Stop must join the existing cancellation');
        assert.equal(h.calls.cancel, 1);
        assert.equal(h.state.session.busy, 'solve', 'The execution stays busy until Stop settles');
        await h.state.jobs.solve();
        assert.equal(requests.length, 1, 'Do not start another execution during cancellation');
        if (stopFails) { stopping.reject(new Error('Python stopped. Update your namespace.')); }
        else { stopping.resolve(); }
        await Promise.all([firstStop, secondStop]);
        assert.equal(h.state.session.busy, undefined);
        if (stopFails) {
            assert.equal(h.state.python.appliedNamespaceCode, undefined, 'A worker reset invalidates the applied namespace');
            assert.match(h.state.session.error, /Update your namespace/);
            assert.equal(h.state.session.logs.at(-1).error, true);
        }
        else { assert.equal(h.state.session.output, 'Calculation stopped.'); }

        h.edit('x = 42');
        const nextRun = h.state.jobs.solve(); await nextTurn();
        assert.equal(requests.length, 2);
        requests[0].reject(new Error('Late completion of the canceled operation'));
        await firstRun;
        assert.equal(h.state.session.busy, 'solve', 'The old operation cannot clear a newer busy state');
        assert.equal(h.state.session.error, '', 'The old operation cannot overwrite the new run’s status');
        assert.equal(h.state.results.history.length, 0);
        requests[1].resolve(resultFor(requests[1].request, { x: 42 }));
        await nextRun;
        assert.equal(h.state.results.currentResult.result.rows[0].x, 42);
        assert.equal(h.state.results.history.length, 1);
        assert.equal(h.state.session.busy, undefined);
        await h.state.jobs.cancel();
        assert.equal(h.calls.cancel, 1, 'Stop while idle must not reach the service');
    });
}

for (const [method, serviceMethod] of [['runScript', 'runScript'], ['updateNamespace', 'updateNamespace']]) {
    test(`canceled ${method} completion cannot replace output, symbols or variable metadata`, async () => {
        const h = await createHarness();
        const pending = deferred();
        h.state.service[serviceMethod] = () => pending.promise;
        const running = h.state.python[method](); await nextTurn();
        await h.state.jobs.cancel();
        pending.resolve({ output: 'Obsolete output', symbols: [{ name: 'obsolete', kind: 'function' }], variables: { x: { initial: 999 } } });
        await running;
        assert.equal(h.state.session.output, 'Calculation stopped.');
        assert.equal(h.state.python.symbols.length, 0);
        assert.equal(h.state.worksheet.variable({ name: 'x', initial: 1 }).initial, 1);
        assert.equal(h.state.session.busy, undefined);
    });
}

test('successful analysis does not erase a Python execution error', async () => {
    const h = await createHarness();
    h.state.service.updateNamespace = async () => ({ output: '', symbols: [], error: 'Missing module: example' });
    await h.state.python.updateNamespace();
    assert.equal(h.state.worksheet.analysisCurrent, true);
    assert.equal(h.state.session.error, 'Missing module: example');
});

test('simultaneous solve requests awaiting trust start only one execution', async () => {
    const h = await createHarness();
    const trust = deferred(), calculation = deferred();
    h.state.trust.requestWorkspaceTrust = () => trust.promise;
    h.state.service.solve = request => { h.calls.solve.push(clone(request)); return calculation.promise; };
    const first = h.state.jobs.solve(), second = h.state.jobs.solve();
    trust.resolve(true); await nextTurn();
    assert.equal(h.calls.solve.length, 1);
    calculation.resolve(resultFor(h.calls.solve[0]));
    await Promise.all([first, second]);
    assert.equal(h.state.results.history.length, 1);
});

test('bulk metadata updates 5,000 objects with one analysis request and persists all kinds per URI', async () => {
    const h = await createHarness();
    const names = Array.from({ length: 5000 }, (_, i) => `x_${i}`);
    h.state.service.analyze = async request => {
        h.calls.analyze.push(clone(request));
        return { ...analysisFor(request), variables: names.map(name => ({ name, initial: 1 })),
            parameters: [{ name: 'length' }], functionDetails: [{ name: 'distance' }] };
    };
    await h.state.worksheet.analyzeActive();
    h.calls.analyze.length = 0;
    h.state.worksheet.updateObjects('variables', names, { initial: 3, lower: 0, unit: 'm' });
    await nextTurn();
    assert.equal(h.calls.analyze.length, 1);
    assert.equal(Object.keys(h.calls.analyze[0].variables).length, 5000);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x_4999').initial, 3);
    h.state.worksheet.updateObjects('parameters', ['length'], { unit: 'm' });
    await nextTurn();
    h.state.worksheet.updateObjects('functions', ['distance'], { unit: 'm' });
    await nextTurn();
    h.open(B);
    assert.equal(h.state.worksheet.objectMetadata('parameters', 'length').unit, undefined);
    const restored = await createHarness({ storage: h.storage });
    assert.equal(restored.state.worksheet.objectMetadata('functions', 'distance').unit, 'm');
    assert.equal(restored.state.worksheet.captureRequest().parameters.length.unit, 'm');
});

test('the non-Monaco editor fallback updates the original source after switching views', async () => {
    const h = await createHarness();
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.python.runScript(); await nextTurn();
    h.open(B);
    pending.resolve({ output: 'Updated', symbols: [], document: { uri: A, version: 1, text: 'x = 5\ny = 7' } });
    await run;
    assert.equal(h.documents.get(A).editor.document.text, 'x = 5\ny = 7');
    assert.equal(h.documents.get(A).editor.document.lastEdits.length, 1);
    assert.equal(h.document.text, initialText);
});

for (const hidden of [false, true]) {
    test(`script replacement in a ${hidden ? 'hidden' : 'visible'} Monaco source is one undo group separate from surrounding typing`, async () => {
        const h = await createHarness();
        const model = attachUndoModel(h);
        const source = h.document;
        const typedBefore = initialText + '\r\n# Temperature 🧮';
        const proposed = 'x = 5\r\ny = 7\r\n# Updated 🧮';
        const typedAfter = proposed + '\r\n# Continued typing';
        model.type(typedBefore); // Deliberately leave this undo group open.
        const version = source.version;
        const pending = deferred();
        h.state.service.runScript = () => pending.promise;
        const run = h.state.python.runScript(); await nextTurn();
        if (hidden) { h.open(B); }
        pending.resolve({ output: 'Updated', symbols: [], document: { uri: A, version, text: proposed } });
        await run;
        assert.equal(source.text, proposed);
        assert.equal(h.state.documents.pendingDocumentChange, undefined);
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
    const h = await createHarness();
    const model = attachUndoModel(h);
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.python.runScript(); await nextTurn();
    model.type('x = 99');
    pending.resolve({ output: '', symbols: [], document: { uri: A, version: 1, text: 'x = 5' } });
    await run;
    assert.equal(h.document.text, 'x = 99');
    assert.equal(h.state.documents.pendingDocumentChange.text, 'x = 5');
    model.undo(); assert.equal(h.document.text, initialText, 'Undo removes only the user’s edit');
    model.redo(); assert.equal(h.document.text, 'x = 99', 'Redo must not apply the rejected proposal');
});

test('script source conflicts retain proposed changes and preserve newer user edits', async () => {
    const h = await createHarness();
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.python.runScript(); await nextTurn();
    h.edit('x = 99');
    pending.resolve({ output: 'Updated', symbols: [], document: { uri: A, version: 1, text: 'x = 5' } });
    await run;
    assert.equal(h.document.text, 'x = 99');
    assert.equal(h.state.documents.pendingDocumentChange.text, 'x = 5');
    assert.match(h.state.session.error, /worksheet changed/i);
});

test('scripts round-trip result history, partial source changes and errors together', async () => {
    const h = await createHarness();
    await h.state.jobs.solve();
    const original = clone(h.state.results.history[0]);
    h.state.service.runScript = async (code, document, ...extra) => {
        assert.deepEqual(extra, [], 'Script execution must not resend any result history');
        return { output: 'Before failure', error: 'Later statement failed', symbols: [],
            document: { uri: A, version: document.version, text: 'x = 3' },
            results: [{ ...original, name: 'Renamed in Python' }],
            parameters: { scale: { unit: 'm' } } };
    };
    await h.state.python.runScript();
    assert.equal(h.document.text, 'x = 3');
    assert.equal(h.state.results.history[0].name, 'Renamed in Python');
    assert.equal(h.state.worksheet.objectMetadata('parameters', 'scale').unit, 'm');
    assert.match(h.state.session.error, /Later statement failed/);
    assert.equal(h.state.session.logs.at(-1).error, true);
});

test('concurrent manual metadata wins over a late script response', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    h.state.worksheet.updateObjects('variables', ['x'], { initial: 1 }); await nextTurn();
    const pending = deferred();
    h.state.service.runScript = () => pending.promise;
    const run = h.state.python.runScript(); await nextTurn();
    h.state.worksheet.updateObjects('variables', ['x'], { initial: 99 });
    pending.resolve({ output: '', symbols: [], variables: { x: { initial: 5, unit: 'm' } } });
    await run;
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').initial, 99);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').unit, 'm');
});

test('history does not silently discard older runs and output accumulates until cleared', async () => {
    const h = await createHarness();
    for (let i = 0; i < 25; i++) { await h.state.jobs.solve(); }
    assert.equal(h.state.results.history.length, 25);
    assert.equal(h.state.session.logs.length, 25);
    h.state.session.clearOutput();
    assert.equal(h.state.session.logs.length, 0);
    assert.equal(h.state.results.history.length, 25);
});

test('CSV exports chosen or all columns across the complete selected run with correct quoting', async () => {
    const blobs = new Map();
    const downloads = [], cleanup = [], revoked = [];
    let nextUrl = 0;
    const h = await createHarness({ browser: {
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
    const result = { ...resultFor(h.state.worksheet.captureRequest()), columns: [valueColumn, textColumn, 'unused'], rows };
    h.state.results.replaceHistory([
        { id: 'newest', name: 'Different run', created: 2, configuration: 0, result: resultFor(h.state.worksheet.captureRequest(), { unrelated: 9999 }) },
        { id: 'selected', name: 'Sweep "quoted" / final', created: 1, configuration: 0, result }
    ]);
    h.state.results.selectResult('selected');

    // Explicit column order is honored; unknown column names are ignored.
    h.state.results.exportCsv([textColumn, 'not-in-this-run', valueColumn]);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].filename, 'Sweep--quoted----final.csv');
    const chosenBlob = blobs.get(downloads[0].href);
    assert.equal(chosenBlob.type, 'text/csv;charset=utf-8;');
    const expectedChosen = ['"operator ""note""","velocity, m/s","_pies_status","_pies_residual","_pies_message"', ...rows.map((row, index) =>
        `${quotedLabels[index] ?? `"row ${index}"`},"${row[valueColumn]}","unverified","",""`
    )].join('\r\n');
    assert.equal(await chosenBlob.text(), expectedChosen, 'Chosen-column export must retain every row and its original order');

    h.state.results.exportCsv();
    assert.equal(downloads.length, 2);
    const expectedAll = ['"velocity, m/s","operator ""note""","unused","_pies_status","_pies_residual","_pies_message"', ...rows.map((row, index) =>
        `"${row[valueColumn]}",${quotedLabels[index] ?? `"row ${index}"`},${index === 72 ? '"0"' : '""'},"unverified","",""`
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

    h.state.results.replaceHistory([]);
    h.state.results.exportCsv();
    assert.equal(downloads.length, 2, 'No result should mean no download');
});

function installDataset(h, id = 'dataset-1', rowCount = 1000) {
    const entry = { id, projectId: h.state.session.projectId, name: id, created: 1, configuration: h.state.objects.objectRevision,
        result: { ...resultFor(h.state.worksheet.captureRequest()), datasetId: id, rows: [], rowCount },
        allRows: Array.from({ length: rowCount }, (_, index) => ({ x: index, y: index + 1 })) };
    h.datasets.set(id, entry);
    return entry;
}

test('project drafts, metadata and solver choices are isolated and restored without executing Python', async () => {
    const h = await createHarness({ projectId: 'project-a' });
    await h.state.worksheet.analyzeActive();
    h.state.python.setNamespaceCode('constant = 42'); h.state.python.setScriptCode('print(constant)');
    h.state.worksheet.updateVariable('x', { initial: 42 }); await nextTurn();
    h.state.settings.updateSolverSettings({ blockSolving: true, tolerance: 1e-5 });
    await h.state.projects.switchProject('project-b');
    assert.notEqual(h.state.python.namespaceCode, 'constant = 42');
    assert.notEqual(h.state.python.scriptCode, 'print(constant)');
    assert.equal(h.state.settings.blockSolving, false);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').initial, undefined);
    h.state.python.setNamespaceCode('constant = 9'); h.state.python.setScriptCode('print(9)');
    await h.state.projects.switchProject('project-a');
    assert.equal(h.state.python.namespaceCode, 'constant = 42');
    assert.equal(h.state.python.scriptCode, 'print(constant)');
    assert.equal(h.state.settings.blockSolving, true);
    assert.equal(h.state.settings.tolerance, 1e-5);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').initial, 42);
    assert.equal(h.calls.namespace.length + h.calls.script.length, 0, 'Opening a project must not execute its saved source');
    const reopened = await createHarness({ projectId: 'project-a', storage: h.storage });
    assert.equal(reopened.state.python.scriptCode, 'print(constant)');
    assert.equal(reopened.state.settings.blockSolving, true);
});

test('block solving is explicit, persisted and passed to each solve request', async () => {
    const h = await createHarness();
    await h.state.jobs.solve();
    assert.equal(h.calls.solve.at(-1).blockSolving, false);
    h.state.settings.updateSolverSettings({ blockSolving: true });
    assert.equal(h.state.results.resultsStale, true);
    await h.state.jobs.solve();
    assert.equal(h.calls.solve.at(-1).blockSolving, true);
    assert.equal(h.state.projects.projectManifest('Test').solverSettings.blockSolving, true);
});

test('metadata validates a complete patch before changing any object or sending analysis', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    const before = clone(h.state.worksheet.captureRequest().variables);
    const requests = h.calls.analyze.length;
    let notifications = 0;
    h.state.onDidChange(() => notifications++);
    for (const patch of [{ initial: NaN }, { initial: null }, { lower: Infinity }, { lower: 3, upper: 2 }, { name: 'renamed' }, { unit: 17 }]) {
        assert.throws(() => h.state.worksheet.updateObjects('variables', ['x', 'y'], patch));
        assert.deepEqual(clone(h.state.worksheet.captureRequest().variables), before);
    }
    assert.throws(() => h.state.worksheet.updateObjects('variables', ['x', 'missing'], { initial: 2 }), /no longer exist/);
    assert.equal(h.calls.analyze.length, requests);
    assert.equal(notifications, 0);
});

test('stale analysis cannot authorize object edits in another worksheet', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    h.open(B, 'z=1');
    assert.throws(() => h.state.worksheet.updateObjects('variables', ['x'], { initial: 99 }), /worksheet|check|analysis/i);
    assert.equal(h.state.worksheet.captureRequest().variables.x, undefined);
});

test('result history stays metadata-only, pages are bounded and cached, and column choices survive project switches', async () => {
    const h = await createHarness();
    installDataset(h, 'large', 5000);
    await h.state.results.refreshResults();
    assert.equal(h.state.results.currentResult.result.rows.length, 0);
    assert.equal(h.state.results.currentResult.result.rowCount, 5000);
    const query = { offset: -3, limit: 5000, columns: ['x'], sort: { column: 'x', direction: 'descending' } };
    const first = await h.state.results.resultPage('large', query);
    assert.equal(first.rows.length, 500);
    assert.equal(first.rows[0].x, 4999);
    assert.equal(first.indices[0], 4999);
    await h.state.results.resultPage('large', query);
    assert.equal(h.calls.pages.length, 1, 'Repeated renders share a bounded dataset page');
    await h.state.results.setResultColumns('large', ['y', 'missing']);
    assert.deepEqual(clone(h.state.results.resultColumns('large')), ['y']);
    assert.deepEqual(h.calls.columns, [{ datasetId: 'large', columns: ['y'] }]);
    await h.state.projects.switchProject('other-project');
    assert.equal(h.state.results.history.length, 0);
    await h.state.projects.switchProject('test-project');
    assert.deepEqual(clone(h.state.results.resultColumns('large')), ['y']);
    assert.equal(h.state.projects.projectManifest('Saved').results[0].result.rows.length, 0);
});

test('Script mutation invalidates cached result pages without sending existing history', async () => {
    const h = await createHarness();
    const entry = installDataset(h, 'edited', 1000);
    await h.state.results.refreshResults();
    assert.equal((await h.state.results.resultPage('edited', { offset: 0, limit: 1 })).rows[0].x, 0);
    h.state.service.runScript = async (_code, _document, ...extra) => {
        assert.deepEqual(extra, [], 'Dataset history must remain in the backend');
        entry.allRows[0].x = 42;
        const metadata = clone(entry); delete metadata.allRows;
        return { output: '', symbols: [], results: [metadata] };
    };
    await h.state.python.runScript();
    assert.equal((await h.state.results.resultPage('edited', { offset: 0, limit: 1 })).rows[0].x, 42);
});

test('deleting a result removes its persisted column preferences from project manifests', async () => {
    const h = await createHarness();
    installDataset(h, 'deleted');
    await h.state.results.refreshResults();
    await h.state.results.setResultColumns('deleted', ['x']);
    h.state.service.deleteResult = async id => h.datasets.delete(id);
    await h.state.results.deleteResult('deleted');
    const manifest = h.state.projects.projectManifest('After deletion');
    assert.equal(manifest.results.length, 0);
    assert.deepEqual(clone(manifest.columnPreferences), {});
});

test('paged guess reuse cannot overwrite source edited while the page is loading', async () => {
    const h = await createHarness();
    installDataset(h, 'reused');
    await h.state.worksheet.analyzeActive(); await h.state.results.refreshResults();
    const page = deferred();
    h.state.service.resultPage = () => page.promise;
    const reusing = h.state.results.reuseResultGuesses('reused', 10);
    h.edit('x=99');
    page.resolve({ datasetId: 'reused', columns: ['x', 'y'], rows: [{ x: 10, y: 11 }], indices: [10], rowCount: 1000, offset: 10 });
    await assert.rejects(reusing, /worksheet|project changed/i);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').initial, undefined);
    assert.equal(h.document.text, 'x=99');
});

for (const action of ['solve', 'runScript', 'updateNamespace']) {
    test(`${action} rejects an obsolete worksheet snapshot after trust is granted`, async () => {
        const h = await createHarness();
        const trust = deferred();
        h.state.trust.requestWorkspaceTrust = () => trust.promise;
        const running = (action === 'solve' ? h.state.jobs : h.state.python)[action]();
        h.edit('x=99');
        trust.resolve(true); await running;
        assert.equal(h.calls.solve.length + h.calls.script.length + h.calls.namespace.length, 0);
        assert.match(h.state.session.error, /worksheet changed/i);
    });
}

test('worker timeout reset clears namespace state, invalidates results and lets the rejected job release busy state', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive(); await h.state.jobs.solve();
    await applyNamespace(h, 'temporary=3', [{ name: 'temporary', kind: 'constant' }]);
    const operation = deferred();
    h.state.service.runScript = () => operation.promise;
    const running = h.state.python.runScript(); await nextTurn();
    const checked = h.calls.analyze.length;
    h.state.jobs.acceptJobEvent({ kind: 'reset', projectId: h.state.session.projectId, message: 'Python timed out and was stopped.' });
    await nextTurn();
    assert.equal(h.state.python.appliedNamespaceCode, undefined);
    assert.equal(h.state.python.symbols.length, 0);
    assert.equal(h.state.results.resultsStale, true);
    assert.equal(h.calls.analyze.length, checked + 1);
    operation.reject(new Error('Python timed out and was stopped. Apply Namespace again.'));
    await running;
    assert.equal(h.state.session.busy, undefined);
    assert.match(h.state.session.error, /timed out/);
});

test('project save/open reserves the session so calculations cannot start until it finishes', async () => {
    const h = await createHarness();
    const pending = deferred();
    const saving = h.state.session.withProjectOperation(() => pending.promise);
    assert.equal(h.state.session.busy, 'project');
    await Promise.all([h.state.jobs.solve(), h.state.python.runScript(), h.state.python.updateNamespace(), h.state.jobs.previewSweep()]);
    assert.equal(h.calls.solve.length + h.calls.script.length + h.calls.namespace.length, 0);
    assert.equal(h.calls.trust, 0, 'A busy project operation must block execution before asking for trust');
    await assert.rejects(h.state.session.withProjectOperation(async () => undefined), /current operation/);
    pending.resolve('saved');
    assert.equal(await saving, 'saved');
    assert.equal(h.state.session.busy, undefined);
    await h.state.jobs.solve();
    assert.equal(h.calls.solve.length, 1);
});

test('Script-deleted datasets also remove saved column preferences', async () => {
    const h = await createHarness();
    installDataset(h, 'script-deleted');
    await h.state.results.refreshResults();
    await h.state.results.setResultColumns('script-deleted', ['x']);
    h.state.service.runScript = async () => ({ output: '', symbols: [], results: [] });
    await h.state.python.runScript();
    assert.equal(h.state.results.history.length, 0);
    assert.deepEqual(clone(h.state.projects.projectManifest('After script').columnPreferences), {});
});

for (const method of ['renameResult', 'deleteResult']) {
    test(`${method} completion cannot change another project with the same legacy dataset ID`, async () => {
        const h = await createHarness({ projectId: 'project-a' });
        installDataset(h, 'shared-id');
        await h.state.results.refreshResults();
        const pending = deferred();
        h.state.service[method] = () => pending.promise;
        const changing = method === 'renameResult' ? h.state.results.renameResult('shared-id', 'Renamed in A') : h.state.results.deleteResult('shared-id');
        const other = { ...clone(h.datasets.get('shared-id')), projectId: 'project-b', name: 'Project B result' };
        h.datasets.set('shared-id', other);
        await h.state.projects.switchProject('project-b');
        pending.resolve();
        await changing.catch(error => assert.match(error.message, /project|changed/i));
        assert.equal(h.state.results.history.length, 1);
        assert.equal(h.state.results.history[0].name, 'Project B result');
    });
}

test('captured project identity rejects an action even when worksheet URI and version are unchanged', async () => {
    const h = await createHarness({ projectId: 'project-a' });
    const expected = clone(h.state.documents.activeDocument);
    await h.state.projects.switchProject('project-b');
    assert.equal(h.state.documents.activeDocument.uri, expected.uri);
    assert.equal(h.state.documents.activeDocument.version, expected.version);
    await h.state.jobs.solve(expected);
    assert.equal(h.calls.solve.length, 0);
    assert.match(h.state.session.error, /worksheet|project changed/i);
    await assert.rejects(h.state.worksheet.replaceDocumentText('x=999', expected), /worksheet|project changed/i);
    assert.equal(h.document.text, initialText);
});

test('existing global drafts migrate once into the first project and remain as backups', async () => {
    const storage = new Map([
        ['pies:namespace', JSON.stringify('old_constant=42')], ['pies:script', JSON.stringify('print("old script")')],
        ['pies:variables', JSON.stringify({ [A]: { x: { initial: 42 } } })]
    ]);
    const first = await createHarness({ storage, projectId: 'first-project' });
    assert.equal(first.state.python.namespaceCode, 'old_constant=42');
    assert.equal(first.state.python.scriptCode, 'print("old script")');
    assert.equal(first.state.worksheet.objectMetadata('variables', 'x').initial, 42);
    assert.equal(JSON.parse(storage.get('pies:drafts-migrated')), true);
    assert.equal(JSON.parse(storage.get('pies:namespace')), 'old_constant=42', 'Keep the old value as a backup');
    const other = await createHarness({ storage, projectId: 'other-project' });
    assert.notEqual(other.state.python.namespaceCode, 'old_constant=42');
    assert.notEqual(other.state.python.scriptCode, 'print("old script")');
    assert.equal(other.state.worksheet.objectMetadata('variables', 'x').initial, undefined);
    assert.equal(first.calls.namespace.length + other.calls.namespace.length, 0);
});

test('live solve selects its dataset immediately, then respects manual selection during that job', async () => {
    const h = await createHarness();
    installDataset(h, 'previous', 1);
    await h.state.results.refreshResults();
    assert.equal(h.state.results.currentResult.id, 'previous');
    const pending = deferred();
    let request;
    h.state.service.solve = value => { request = clone(value); return pending.promise; };
    const solving = h.state.jobs.solve(); await nextTurn();
    const { allRows: _rows, ...entry } = installDataset(h, 'live', 1);
    entry.result.elapsedMs = 0;
    const event = { kind: 'blocks', jobId: request.jobId, projectId: h.state.session.projectId, uri: request.uri, version: request.version,
        datasetId: 'live', dataset: entry, elapsedMs: 10, blocks: [] };
    h.state.jobs.acceptJobEvent(event);
    assert.equal(h.state.results.currentResult.id, 'live', 'First rows must be visible before the solve promise completes');
    h.state.results.selectResult('previous');
    h.state.jobs.acceptJobEvent({ ...event, elapsedMs: 20 });
    assert.equal(h.state.results.currentResult.id, 'previous', 'Later notifications must not repeatedly steal user selection');
    pending.resolve(entry.result);
    await solving;
});

test('workspace document filter excludes old archive sources from analysis, solving and every manifest input', async () => {
    const h = await createHarness({ projectId: 'workspace-project' });
    const remembered = 'pies-project:/old-archive/0/remembered.pies';
    const openArchive = 'pies-project:/old-archive/1/open.pies';
    const additionalArchive = 'pies-project:/old-archive/2/additional.pies';
    const additionalWorkspace = 'file:///workspace/additional.pies';
    h.open(remembered, 'remembered=1'); await h.state.worksheet.analyzeActive();
    h.documents.delete(remembered); // Keep only its remembered analysis snapshot.
    h.open(openArchive, 'old=1');
    const oldRevision = clone(h.state.documents.activeDocument);
    h.state.worksheet.setProjectDocumentFilter(uri => uri.startsWith('file:///workspace/'));
    assert.equal(h.state.documents.activeDocument, undefined);
    assert.equal(h.state.worksheet.captureRequest(), undefined);
    assert.equal(h.state.worksheet.analysisCurrent, false);
    const checked = h.calls.analyze.length;
    await h.state.worksheet.analyzeActive();
    assert.equal(h.calls.analyze.length, checked, 'The excluded editor must not be sent for analysis');
    await h.state.jobs.solve(); await h.state.jobs.solve(oldRevision);
    assert.equal(h.calls.solve.length, 0, 'An old archive editor cannot solve in the workspace project');
    await assert.rejects(h.state.worksheet.replaceDocumentText('old=99', oldRevision), /worksheet|project/i);
    assert.equal(h.document.text, 'old=1');
    const manifest = h.state.projects.projectManifest('Workspace', [
        { uri: additionalArchive, version: 1, syntax: 'pies', text: 'old_extra=1' },
        { uri: additionalWorkspace, version: 1, syntax: 'pies', text: 'allowed=2' }
    ]);
    assert.deepEqual(clone(manifest.documents.map(document => document.uri)).sort(), [A, additionalWorkspace].sort(),
        'Filter remembered, additional and open documents, including inactive editors');
});

test('new archive project cannot re-export workspace or previous archive editors', async () => {
    const h = await createHarness({ projectId: 'workspace-project' });
    const oldArchive = 'pies-project:/old-archive/0/model.pies';
    const currentArchive = 'pies-project:/current-archive/0/model.pies';
    const currentAdditional = 'pies-project:/current-archive/1/extra.pies';
    h.open(oldArchive, 'old=1'); await h.state.worksheet.analyzeActive();
    await h.state.projects.switchProject('current-archive');
    h.state.worksheet.setProjectDocumentFilter(uri => uri.startsWith('pies-project:/current-archive/'));
    await h.state.jobs.solve();
    assert.equal(h.calls.solve.length, 0);
    h.open(currentArchive, 'current=2'); await h.state.worksheet.analyzeActive();
    await h.state.jobs.solve();
    assert.equal(h.calls.solve.length, 1);
    assert.equal(h.calls.solve[0].uri, currentArchive);
    const manifest = h.state.projects.projectManifest('Current archive', [
        { uri: B, version: 1, syntax: 'pies', text: 'workspace=1' },
        { uri: oldArchive, version: 1, syntax: 'pies', text: 'old=1' },
        { uri: currentAdditional, version: 1, syntax: 'pies', text: 'current_extra=2' }
    ]);
    assert.deepEqual(clone(manifest.documents.map(document => document.uri)).sort(), [currentArchive, currentAdditional].sort());
    assert.ok(manifest.documents.every(document => document.projectId === 'current-archive'));
});

test('changing the project document filter rejects an analysis response already in flight', async () => {
    const h = await createHarness();
    const archiveUri = 'pies-project:/old-archive/0/model.pies';
    h.open(archiveUri, 'x=1');
    const request = clone(h.state.worksheet.captureRequest());
    const pending = deferred();
    h.state.service.analyze = () => pending.promise;
    const checking = h.state.worksheet.analyzeActive();
    h.state.worksheet.setProjectDocumentFilter(uri => uri.startsWith('file:///workspace/'));
    pending.resolve(analysisFor(request));
    await checking;
    assert.equal(h.state.worksheet.analysisCurrent, false);
    assert.equal(h.state.analysis.analysis, undefined);
    assert.equal(h.state.worksheet.captureRequest(), undefined);
});

test('cancellation invalidates a completed solve still awaiting result history', async () => {
    const h = await createHarness();
    const pendingHistory = deferred();
    const entry = installDataset(h, 'finishing');
    let lists = 0;
    h.state.service.solve = async () => entry.result;
    h.state.service.listResults = () => ++lists === 1 ? pendingHistory.promise : Promise.resolve([]);
    const solving = h.state.jobs.solve();
    await nextTurn();
    assert.equal(lists, 1);
    await h.state.jobs.cancel();
    const stoppedLogs = clone(h.state.session.logs);
    pendingHistory.resolve([entry]);
    await solving;
    assert.equal(h.state.session.output, 'Calculation stopped.');
    assert.deepEqual(clone(h.state.session.logs), stoppedLogs, 'An obsolete solve must not append successful output');
    assert.equal(h.state.results.history.length, 0, 'An obsolete solve must not replace the cancellation history snapshot');
    assert.equal(h.state.results.selectedResultId, undefined);
    assert.equal(h.state.session.busy, undefined);
});

test('project reset discards a pending script proposal along with its source snapshots', async () => {
    const h = await createHarness({ projectId: 'project-a' });
    const original = clone(h.state.worksheet.captureRequest());
    h.edit('x = 100');
    h.state.documents.applyScriptDocument({ ...original, text: 'x = 99' }, original);
    assert.equal(h.state.documents.pendingDocumentChange.text, 'x = 99');
    await h.state.projects.switchProject('project-b');
    assert.equal(h.state.documents.pendingDocumentChange, undefined);
    await h.state.projects.switchProject('project-a');
    assert.equal(h.state.documents.pendingDocumentChange, undefined, 'Returning to A must not restore an unreviewed session proposal');
});

for (const returnToA of [false, true]) {
    test(`late column save failure cannot affect a ${returnToA ? 'new visit to A' : 'different project'}`, async () => {
        const h = await createHarness({ projectId: 'project-a' });
        installDataset(h, 'columns');
        await h.state.results.refreshResults();
        const saving = deferred();
        h.state.service.setResultColumns = () => saving.promise;
        const changed = h.state.results.setResultColumns('columns', ['x']);
        await h.state.projects.switchProject('project-b');
        if (returnToA) { await h.state.projects.switchProject('project-a'); }
        const manifest = clone(h.state.projects.projectManifest('Current'));
        saving.reject(new Error('Old visit failed to save columns'));
        await changed;
        assert.equal(h.state.session.error, '');
        assert.deepEqual(clone(h.state.projects.projectManifest('Current')), manifest);
    });
}

for (const method of ['renameResult', 'deleteResult', 'refreshResults', 'resultPage']) {
    test(`${method} rejects or ignores completion from an earlier visit to the same project`, async () => {
        const h = await createHarness({ projectId: 'project-a' });
        const original = installDataset(h, 'revisited');
        await h.state.results.refreshResults();
        const pending = deferred();
        h.state.service[method === 'refreshResults' ? 'listResults' : method] = () => pending.promise;
        const completion = method === 'renameResult' ? h.state.results.renameResult('revisited', 'Obsolete rename')
            : method === 'deleteResult' ? h.state.results.deleteResult('revisited')
            : method === 'resultPage' ? h.state.results.resultPage('revisited', { offset: 0, limit: 1 })
            : h.state.results.refreshResults();
        await h.state.projects.switchProject('project-b');
        h.datasets.set('revisited', { ...original, name: 'Current visit' });
        await h.state.projects.switchProject('project-a');
        pending.resolve(method === 'refreshResults' ? [original] : method === 'resultPage'
            ? { datasetId: 'revisited', columns: ['x'], rows: [{ x: 999 }], indices: [0], rowCount: 1, offset: 0 }
            : undefined);
        if (method === 'refreshResults') { await completion; }
        else { await assert.rejects(completion, /project changed/i); }
        assert.equal(h.state.results.currentResult.name, 'Current visit');
        assert.equal(h.state.session.error, '');
    });
}

for (const method of ['solve', 'runScript', 'updateNamespace']) {
    test(`${method} cannot start after a trust prompt spans A→B→A`, async () => {
        const h = await createHarness({ projectId: 'project-a' });
        const trust = deferred();
        h.state.trust.requestWorkspaceTrust = () => trust.promise;
        const running = (method === 'solve' ? h.state.jobs : h.state.python)[method]();
        await h.state.projects.switchProject('project-b');
        await h.state.projects.switchProject('project-a');
        trust.resolve(true);
        await running;
        assert.equal(h.calls.solve.length + h.calls.script.length + h.calls.namespace.length, 0);
        assert.equal(h.state.session.error, '');
        assert.equal(h.state.session.busy, undefined);
    });
}

test('guess reuse rejects a failed attempt even when its numerical cells are finite', async () => {
    const h = await createHarness();
    installDataset(h, 'failed-attempt');
    await h.state.worksheet.analyzeActive();
    await h.state.results.refreshResults();
    h.state.service.resultPage = async () => ({ datasetId: 'failed-attempt', columns: ['x', 'y'],
        rows: [{ x: 12, y: 13 }], rowOutcomes: [{ status: 'failed', residualNorm: 1, message: 'No solution' }],
        indices: [0], rowCount: 1, offset: 0 });
    await assert.rejects(h.state.results.reuseResultGuesses('failed-attempt', 0), /failed result row/i);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').initial, undefined);
});

test('guess reuse rejects an in-flight page when the script replaces the same dataset', async () => {
    const h = await createHarness();
    const entry = installDataset(h, 'replaced');
    entry.result.contentRevision = 1;
    await h.state.worksheet.analyzeActive();
    await h.state.results.refreshResults();
    const loading = deferred();
    h.state.service.resultPage = () => loading.promise;
    const reusing = h.state.results.reuseResultGuesses('replaced', 0);
    h.state.results.replaceHistory([{ ...entry, result: { ...entry.result, contentRevision: 2 } }]);
    loading.resolve({ datasetId: 'replaced', columns: ['x', 'y'], rows: [{ x: 100, y: 101 }],
        contentRevision: 1, rowOutcomes: [{ status: 'valid' }], indices: [0], rowCount: 1, offset: 0 });
    await assert.rejects(reusing, /result contents changed/i);
    assert.equal(h.state.worksheet.objectMetadata('variables', 'x').initial, undefined);
});

test('fallback CSV preserves failed-row metadata without overwriting a user status column', async () => {
    let blob;
    const h = await createHarness({ browser: {
        URL: { createObjectURL(value) { blob = value; return 'blob:test'; }, revokeObjectURL() {} },
        document: { createElement() { return { click() {} }; } },
        setTimeout() { return 1; }
    } });
    h.state.results.replaceHistory([{ id: 'csv-outcomes', name: 'Outcomes', created: 1, configuration: 1,
        result: { ...resultFor(h.state.worksheet.captureRequest()), columns: ['_pies_status', 'x'],
            rows: [{ _pies_status: 'user value', x: 0 }],
            rowOutcomes: [{ status: 'failed', residualNorm: 1, message: 'No solution' }] }
    }]);
    h.state.results.exportCsv();
    assert.equal(await blob.text(), '"_pies_status","x","_pies_status_1","_pies_residual","_pies_message"\r\n"user value","0","failed","1","No solution"');
});

test('analysis consumes a detached immutable request without consulting the active editor', async () => {
    const h = await createHarness();
    const standalone = new h.state.analysis.constructor(h.state.session);
    const source = { projectId: h.state.session.projectId, uri: A, version: 8, syntax: 'pies', text: 'x=2',
        variables: { x: { initial: 2, unit: 'm' } }, parameters: {}, functions: {} };
    h.open(B, 'x=500');
    const pending = deferred();
    let sent;
    h.state.service.analyze = request => { sent = request; return pending.promise; };
    const checking = standalone.analyze(source);
    source.text = 'x=99';
    source.variables.x.initial = 99;
    assert.equal(sent.text, 'x=2');
    assert.equal(sent.variables.x.initial, 2);
    assert.ok(Object.isFrozen(sent));
    assert.ok(Object.isFrozen(sent.variables));
    assert.ok(Object.isFrozen(sent.variables.x));
    assert.throws(() => { sent.variables.x.initial = 123; }, /read only|readonly|assign/i);
    pending.resolve(analysisFor(sent));
    await checking;
    assert.equal(standalone.isCurrent({ uri: A, version: 8 }), true);
    assert.equal(standalone.isCurrent(h.state.documents.activeDocument), false);
    assert.equal(h.document.text, 'x=500');
});

test('metadata owner can validate and persist a URI independently of editors or analysis scheduling', async () => {
    const h = await createHarness();
    const metadata = new h.state.objects.constructor(h.state.session);
    const checked = analysisFor({ uri: A, version: 1 });
    metadata.applyPatch(checked, 'variables', ['x', 'y'], { initial: 4, unit: 'm' });
    h.open(B, 'z=10');
    assert.equal(metadata.snapshot(A).variables.x.initial, 4);
    assert.equal(Object.keys(metadata.snapshot(B).variables).length, 0);
    const detached = metadata.snapshot(A);
    detached.variables.x.initial = 99;
    assert.equal(metadata.snapshot(A).variables.x.initial, 4);
    assert.equal(h.calls.analyze.length, 0, 'Only the coordinator schedules checks');
    assert.equal(h.document.text, 'z=10');
    const persisted = JSON.parse(h.storage.get('pies:project:test-project:variables'));
    assert.equal(persisted[A].y.unit, 'm');
});

test('coordinator joins immutable source and metadata while Documents captures source only', async () => {
    const h = await createHarness();
    await h.state.worksheet.analyzeActive();
    h.state.worksheet.updateVariable('x', { initial: 2, unit: 'm' });
    await h.state.worksheet.analyzeActive();
    const source = h.state.documents.captureSource();
    const snapshot = h.state.worksheet.captureRequest();
    assert.equal(source.variables, undefined);
    assert.equal(snapshot.variables.x.initial, 2);
    assert.ok(Object.isFrozen(snapshot.variables.x));
    h.state.worksheet.updateVariable('x', { initial: 7 });
    h.edit('x=100');
    await h.state.worksheet.analyzeActive();
    assert.equal(snapshot.text, initialText);
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.variables.x.initial, 2);
    const latest = h.state.worksheet.captureRequest();
    assert.equal(latest.text, 'x=100');
    assert.equal(latest.variables.x.initial, 7);
});

test('an analysis requested by a start notification joins the installed task', async () => {
    const h = await createHarness();
    const pending = deferred();
    let calls = 0, joined;
    h.state.service.analyze = request => { calls++; return pending.promise.then(() => analysisFor(request)); };
    const subscription = h.state.onDidChange(() => {
        if (h.state.analysis.analyzing && !joined) { joined = h.state.worksheet.analyzeActive(); }
    });
    const checking = h.state.worksheet.analyzeActive();
    assert.equal(joined, checking);
    assert.equal(calls, 1, 'Reentrant requests must not launch parallel worker work');
    pending.resolve();
    await checking;
    assert.equal(h.state.worksheet.analysisCurrent, true);
    subscription.dispose();
});

test('a check requested by the completed notification starts a new task instead of being lost', async () => {
    const h = await createHarness();
    let followup;
    const subscription = h.state.onDidChange(() => {
        if (!h.state.analysis.analyzing && h.calls.analyze.length === 1 && !followup) {
            followup = h.state.worksheet.analyzeActive();
        }
    });
    await h.state.worksheet.analyzeActive();
    assert.ok(followup);
    await followup;
    assert.equal(h.calls.analyze.length, 2);
    assert.equal(h.state.analysis.analyzing, false);
    assert.equal(h.state.worksheet.analysisCurrent, true);
    subscription.dispose();
});
