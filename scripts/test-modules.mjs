import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { createMockPiesApi } = require('../theia-extension/lib/browser/module-sdk/mock.js');
const { SnapshotChannel } = require('../theia-extension/lib/browser/module-sdk/snapshots.js');

function loadCompiled(relative, replacements = {}) {
    const filename = new URL(relative, import.meta.url);
    const localRequire = createRequire(filename);
    const exports = {};
    vm.runInNewContext(readFileSync(filename, 'utf8'), {
        exports,
        require: (name) => replacements[name] || localRequire(name),
        Error,
        Object,
        Map,
        Set,
    });
    return exports;
}
const decorators = {
    inject: () => () => {},
    named: () => () => {},
    injectable: () => (target) => target,
    postConstruct: () => () => {},
};
const { PiesModuleHostAdapter } = loadCompiled(
    '../theia-extension/lib/browser/module-sdk/host-adapter.js',
    {
        '@theia/core/shared/inversify': decorators,
        '../pies-state': { PiesState: class {} },
    },
);
function host() {
    let notify = () => {};
    const state = {
        documents: {
            activeDocument: { projectId: 'project', uri: 'file:///one.pies', version: 1 },
            documentName: 'one.pies',
        },
        session: { projectId: 'project', error: '', logs: [], output: '' },
        analysis: {
            analysis: { variables: [{ name: 'x', initial: 1 }], equations: [] },
            analyzing: false,
        },
        objects: { objectRevision: 0 },
        worksheet: {
            analysisCurrent: true,
            objectMetadata: () => ({ initial: 1 }),
            updateObjects: () => {
                state.objects.objectRevision++;
                notify();
            },
        },
        results: {
            resultRevision: 0,
            history: [],
            resultsStale: false,
            resultColumns: () => [],
        },
        python: {
            namespaceCode: '',
            scriptCode: '',
            symbols: [],
            setScriptCode: (code) => {
                state.python.scriptCode = code;
            },
        },
        jobs: {},
        onDidChange: (listener) => {
            notify = listener;
            return {
                dispose: () => {
                    notify = () => {};
                },
            };
        },
    };
    const api = new PiesModuleHostAdapter();
    api.state = state;
    api.initialize();
    return { api, state, notify: () => notify() };
}

test('host snapshots isolate internal data even when a module tries to mutate nested values', () => {
    const { api, state } = host();
    const snapshot = api.analysis.snapshot();
    assert.throws(() => {
        snapshot.value.variables[0].initial = 99;
    }, TypeError);
    assert.equal(state.analysis.analysis.variables[0].initial, 1);
    state.analysis.analysis.variables[0].initial = 3;
    assert.equal(
        snapshot.value.variables[0].initial,
        1,
        'snapshots must not share mutable host references',
    );
    assert.throws(() => {
        api.objects.metadata('variables', 'x').initial = 42;
    }, TypeError);
    api.dispose();
});

test('output and solver progress do not wake object or analysis subscribers', () => {
    const { api, state, notify } = host();
    let objects = 0,
        analysis = 0,
        output = 0,
        jobs = 0;
    const subscriptions = [
        api.objects.subscribe(() => objects++),
        api.analysis.subscribe(() => analysis++),
        api.output.subscribe(() => output++),
        api.jobs.subscribe(() => jobs++),
    ];
    state.session.logs = [{ id: 1, time: 0, title: 'Run', text: 'Finished', error: false }];
    state.session.output = 'Finished';
    notify();
    state.session.busy = 'solve';
    state.jobs.progress = { jobId: 'job', elapsedMs: 100 };
    notify();
    notify();
    assert.deepEqual(
        { objects, analysis, output, jobs },
        { objects: 0, analysis: 0, output: 1, jobs: 1 },
    );
    for (const subscription of subscriptions) {
        subscription.dispose();
    }
    state.session.output = 'another';
    notify();
    assert.equal(output, 1);
    api.dispose();
});

test('stale module edits reject before reaching the host action', async () => {
    const { api, state } = host();
    const revision = api.documents.snapshot().active;
    state.documents.activeDocument = { ...state.documents.activeDocument, version: 2 };
    await assert.rejects(
        api.objects.update('variables', ['x'], { initial: 4 }, revision),
        /worksheet changed/,
    );
    assert.equal(state.objects.objectRevision, 0);
    await api.objects.update('variables', ['x'], { initial: 4 }, state.documents.activeDocument);
    assert.equal(state.objects.objectRevision, 1);
    api.dispose();
});

test('result pages sort the whole dataset and preserve source indices for guess reuse', async () => {
    const data = Array.from({ length: 5000 }, (_, index) => ({ x: 5000 - index, unused: index }));
    const entry = {
        id: 'run',
        name: 'Run',
        created: 0,
        configuration: 0,
        result: {
            datasetId: 'dataset',
            uri: 'file:///one.pies',
            version: 1,
            columns: ['x', 'unused'],
            rows: [],
            rowCount: 5000,
            success: true,
            message: 'Solved',
            elapsedMs: 1,
            residualNorm: 0,
        },
    };
    const { api } = createMockPiesApi({
        results: { entries: [entry], current: entry, stale: false },
        datasets: { dataset: data },
    });
    const page = await api.results.page('dataset', {
        offset: 25,
        limit: 25,
        columns: ['x'],
        sort: { column: 'x', direction: 'ascending' },
    });
    assert.equal(page.rowCount, 5000);
    assert.equal(page.rows.length, 25);
    assert.deepEqual(page.rows[0], { x: 26 });
    assert.equal(page.indices[0], 4974);
    api.results.setColumns('run', ['x']);
    api.results.select('missing');
    api.results.select('run');
    assert.deepEqual(api.results.columns('run'), ['x']);
    assert.equal(
        api.results.snapshot().current.result.rows.length,
        0,
        'the module snapshot never needs the complete dataset',
    );
});

test('mock document edits advance revision and reject a second edit against an obsolete snapshot', async () => {
    const { api, calls } = createMockPiesApi({
        documents: {
            active: { projectId: 'mock', uri: 'file:///one.pies', version: 1 },
            name: 'one.pies',
            projectId: 'mock',
        },
    });
    const before = api.documents.snapshot().active;
    await api.documents.replaceText('x = 5', before);
    await assert.rejects(api.documents.replaceText('x = 6', before), /worksheet changed/);
    assert.equal(calls.length, 1);
});

test('a separately registered panel supplies its renderer without a central kind switch', () => {
    class Widget {
        configure(panel) {
            this.panel = panel;
            return this;
        }
    }
    const { registerPiesPanel, PiesPanelRegistry, PiesPanelContribution } = loadCompiled(
        '../theia-extension/lib/browser/module-sdk/panels.js',
        {
            '@theia/core/shared/inversify': decorators,
            '@theia/core/lib/common/contribution-provider': { ContributionProvider: Symbol() },
            '@theia/core/lib/browser': { WidgetFactory: Symbol() },
            '../pies-widget': { PiesWidget: Widget },
        },
    );
    const values = [],
        factories = [];
    const bind = (token) => ({
        toConstantValue(value) {
            values.push({ token, value });
        },
        toDynamicValue(factory) {
            factories.push(factory);
            return { inSingletonScope() {} };
        },
    });
    const panel = {
        kind: 'third-party',
        id: 'vendor:third-party',
        label: 'Third party',
        icon: 'beaker',
        area: 'right',
        rank: 200,
        render: ({ api }) => `API ${api.version}`,
    };
    registerPiesPanel(bind, panel);
    const registry = new PiesPanelRegistry();
    registry.contributions = {
        getContributions: () =>
            values.filter((item) => item.token === PiesPanelContribution).map((item) => item.value),
    };
    assert.equal(registry.panels[0].render({ api: { version: 1 } }), 'API 1');
    assert.equal(
        factories[0]({ container: { get: () => new Widget() } }).createWidget().panel.id,
        'vendor:third-party',
    );
    values.push(values[0]);
    assert.throws(() => registry.panels, /Duplicate PiES panel/);
});

test('a module revision from a different project rejects even with matching URI and version', async () => {
    const { api, state } = host();
    const before = api.documents.snapshot().active;
    state.documents.activeDocument = {
        ...state.documents.activeDocument,
        projectId: 'different-project',
    };
    state.session.projectId = 'different-project';
    await assert.rejects(
        api.objects.update('variables', ['x'], { initial: 5 }, before),
        /worksheet changed/,
    );
    assert.equal(state.objects.objectRevision, 0);
    api.dispose();
});

test('in-place dataset edits publish a new result revision without replacing metadata objects', () => {
    const { api, state, notify } = host();
    const before = api.results.snapshot();
    state.results.resultRevision++;
    notify();
    const after = api.results.snapshot();
    assert.notEqual(after, before);
    assert.equal(after.revision, before.revision + 1);
    api.dispose();
});

test('a throwing module subscriber cannot interrupt other subscribers or later channels', () => {
    const { api, state, notify } = host();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    let healthy = 0;
    api.jobs.subscribe(() => { throw new Error('Module failed'); });
    api.jobs.subscribe(() => healthy++);
    try {
        state.session.busy = 'solve';
        state.session.output = 'Calculation started';
        assert.doesNotThrow(notify);
        assert.equal(healthy, 1);
        assert.equal(api.output.snapshot().latest, 'Calculation started');
        assert.equal(errors.length, 1);
        notify();
        assert.equal(healthy, 1, 'An unchanged snapshot should remain stable');
    } finally {
        console.error = originalError;
        api.dispose();
    }
});

test('mock and SQLite agree on invalid columns and mixed numeric/text ordering', async () => {
    const rows = [{ x: 10 }, { x: '2' }, { x: 2 }, { x: '' }];
    const queries = [
        { offset: 0, limit: 10, columns: ['x', 'x'] },
        { offset: 0, limit: 10, columns: ['missing'] },
        { offset: 0, limit: 10, sort: { column: 'missing', direction: 'ascending' } },
        ...['ascending', 'descending'].map(direction => ({ offset: 0, limit: 10, sort: { column: 'x', direction } })),
    ];
    const entry = { id: 'contract', name: 'Contract', created: 0, configuration: 0, result: { datasetId: 'contract', columns: ['x'], rows, uri: 'file:///contract.pies', version: 1, success: true, message: '', residualNorm: 0, elapsedMs: 0 } };
    const { api } = createMockPiesApi({ results: { entries: [entry], current: entry, stale: false } });
    const actual = [];
    for (const query of queries) {
        try { const page = await api.results.page('contract', query); actual.push({ indices: page.indices, rows: page.rows, rowOutcomes: page.rowOutcomes }); }
        catch { actual.push({ error: true }); }
    }
    const source = `import json,sys\nfrom pies_core.storage import ResultStore\npayload=json.load(sys.stdin)\nstore=ResultStore()\ntry:\n store.create(payload['entry'])\n replies=[]\n for query in payload['queries']:\n  try:\n   page=store.page('contract',**query)\n   replies.append({key:page[key] for key in ('indices','rows','rowOutcomes')})\n  except ValueError:\n   replies.append({'error':True})\n print(json.dumps(replies))\nfinally:\n store.close()\n`;
    const process = spawnSync(globalThis.process.execPath, ['scripts/python.mjs', '-c', source], {
        cwd: new URL('../', import.meta.url), input: JSON.stringify({ entry, queries }), encoding: 'utf8', timeout: 10000,
    });
    assert.equal(process.status, 0, process.stderr);
    assert.deepEqual(actual, JSON.parse(process.stdout));
});
