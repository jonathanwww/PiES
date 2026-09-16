#!/usr/bin/env node
/**
 * State regression checks against the compiled frontend, without a browser.
 * Run `yarn typecheck` first, then `node scripts/test-state.mjs`.
 * Only Theia's host services and browser storage are replaced; PiesState itself
 * is the same compiled class used by the application.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const statePath = fileURLToPath(new URL('../theia-extension/lib/browser/pies-state.js', import.meta.url));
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
        structural: { equations: 2, unknowns: 2, matched: 2, status: 'balanced' },
        timing: { totalMs: 1, parseMs: 1, cachedStatements: 0, statements: 2 }
    };
}

function resultFor(request, values = { x: 6, y: 4 }) {
    return {
        uri: request.uri, version: request.version, columns: Object.keys(values), rows: [values],
        success: true, message: 'Solved', residualNorm: 0, elapsedMs: 1
    };
}

function createHarness({ trusted = true, storage = new Map() } = {}) {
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
        '../common/pies-protocol': { PiesService: Symbol('PiesService') }
    };
    vm.runInNewContext(compiled, {
        exports,
        require(name) {
            assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency in state tests: ${name}`);
            return dependencies[name];
        },
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
        Error, console, setTimeout, clearTimeout
    }, { filename: statePath });
    const state = new exports.PiesState();
    const calls = { analyze: [], solve: [], script: [], namespace: [], cancel: 0, trust: 0 };
    const documents = new Map();
    const editorFor = (uri, text = initialText) => {
        if (documents.has(uri)) { return documents.get(uri); }
        const document = { version: 1, text, reads: 0, getText() { this.reads++; return this.text; } };
        const path = new URL(uri).pathname;
        const editor = { isDisposed: false, editor: { uri: { toString: () => uri, path: { toString: () => path, base: path.split('/').at(-1) } }, document } };
        documents.set(uri, editor);
        return editor;
    };
    state.editors = { currentEditor: editorFor(A) };
    state.trust = { requestWorkspaceTrust: async () => { calls.trust++; return trusted; } };
    state.service = {
        analyze: async request => { calls.analyze.push(clone(request)); return analysisFor(request); },
        solve: async request => { calls.solve.push(clone(request)); return resultFor(request); },
        runScript: async (code, request) => { calls.script.push({ code, request: request && clone(request) }); return { output: 'Script done', symbols: [] }; },
        updateNamespace: async code => { calls.namespace.push(code); return { output: 'Namespace done', symbols: [] }; },
        cancel: async () => { calls.cancel++; }
    };
    return {
        state, calls, documents, storage,
        get document() { return state.editors.currentEditor.editor.document; },
        edit(text) { const document = this.document; document.text = text; document.version++; state.documentChanged(); },
        open(uri, text) { state.editors.currentEditor = editorFor(uri, text); state.documentChanged(); }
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
