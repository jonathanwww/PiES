#!/usr/bin/env node
/** Build first with yarn typecheck. Host services are mocked; status logic is compiled production code. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { DisposableCollection } = require('@theia/core/lib/common/disposable');
const statusTypes = require('@theia/core/lib/browser/status-bar/status-bar-types');
const { PiesStatusBarViewModel } = require('../theia-extension/lib/browser/pies-status-cleanup');
const { deriveSolveStatus } = require('../theia-extension/lib/browser/pies-solve-status');
const decorators = { inject: () => () => {}, injectable: () => (target) => target };

function loadCompiled(path, dependencies) {
    const exports = {};
    vm.runInNewContext(
        readFileSync(path, 'utf8'),
        {
            exports,
            setInterval(callback) {
                return { callback };
            },
            clearInterval() {},
            require(name) {
                assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
                return dependencies[name];
            },
        },
        { filename: String(path) },
    );
    return exports;
}

class DialogHost {
    static instances = [];
    activated = 0;
    closed = 0;
    constructor() {
        DialogHost.instances.push(this);
    }
    open() {
        return new Promise((resolve) => {
            this.resolve = resolve;
        });
    }
    activate() {
        this.activated++;
    }
    close() {
        this.closed++;
        this.resolve(undefined);
    }
}

const { PiesStatusBarContribution } = loadCompiled(
    new URL('../theia-extension/lib/browser/pies-status-bar.js', import.meta.url),
    {
        '@theia/core/shared/inversify': decorators,
        '@theia/core/lib/common': { DisposableCollection },
        '@theia/core/lib/browser/status-bar': statusTypes,
        './pies-state': { PiesState: class {} },
        './pies-solver-settings': { PiesSolverSettingsDialog: DialogHost },
    },
);

// Exercise the installed Theia base createAttributes/triggerCommand, without
// constructing a browser widget. Only its unrelated UI services are replaced.
const { StatusBarImpl } = loadCompiled(
    require.resolve('@theia/core/lib/browser/status-bar/status-bar'),
    {
        tslib: require('tslib'),
        'react/jsx-runtime': require('react/jsx-runtime'),
        react: require('react'),
        inversify: decorators,
        'lodash.debounce': (callback) => callback,
        '../../common': {},
        '../widgets/react-widget': { ReactWidget: class {} },
        '../frontend-application-state': {},
        '../label-parser': {},
        './status-bar-types': statusTypes,
        './status-bar-view-model': {},
        '../hover-service': {},
        '../widgets': {},
        '../../common/preferences': {},
        '../../common/markdown-rendering': {},
    },
);
const { PiesStatusBarWidget } = loadCompiled(
    new URL('../theia-extension/lib/browser/pies-status-bar-widget.js', import.meta.url),
    {
        '@theia/core/shared/inversify': decorators,
        '@theia/core/lib/browser/status-bar/status-bar': { StatusBarImpl },
    },
);

function harness() {
    const model = new PiesStatusBarViewModel();
    const listeners = new Set();
    const published = [],
        removed = [],
        settings = [];
    const input = {
        document: { uri: 'file:///worksheet.pies', version: 1 },
        analysisCurrent: true,
        checking: false,
        analysis: {
            uri: 'file:///worksheet.pies',
            version: 1,
            diagnostics: [],
            structural: { equations: 2, unknowns: 2, matched: 2, status: 'structurally_square' },
        },
    };
    const state = {
        jobs: {
            get solveStatus() {
                return deriveSolveStatus(input);
            },
        },
        session: {
            get busy() {
                return input.busy;
            },
        },
        analysis: {
            get analyzing() { return input.checking; },
        },
        worksheet: {
            get validationError() {
                return input.analysisError || '';
            },
            analyzeActive() {},
        },
        documents: {
            get activeDocument() {
                return input.document;
            },
            documentName: 'worksheet.pies',
        },
        settings: {
            updateSolverSettings(value) {
                settings.push(value);
            },
        },
        onDidChange(callback) {
            listeners.add(callback);
            return {
                dispose() {
                    listeners.delete(callback);
                },
            };
        },
    };
    const contribution = new PiesStatusBarContribution();
    contribution.state = state;
    contribution.statusBar = {
        async setElement(id, entry) {
            published.push({ id, entry });
            model.set(id, entry);
        },
        async removeElement(id) {
            removed.push(id);
            model.remove(id);
        },
    };
    return {
        contribution,
        input,
        state,
        model,
        published,
        removed,
        settings,
        listeners,
        fire() {
            for (const callback of listeners) callback();
        },
        entry(id) {
            return [...model.getLeft(), ...model.getRight()].find((item) => item.id === id)?.entry;
        },
    };
}

test('unchanged worksheet status causes no repeated publication or live-region updates', () => {
    const h = harness();
    h.contribution.onStart();
    assert.equal(h.published.length, 3);
    assert.equal(h.entry('pies-solve').command, 'pies.solve');
    assert.equal(h.entry('pies-solve').text, '$(play) Solve system');
    assert.equal(h.entry('pies-equations').text, '2 equations · 2 unknowns · Ready to solve');
    for (let i = 0; i < 10; i++) h.fire();
    assert.equal(h.published.length, 3);
    assert.equal(h.removed.length, 0);
    h.input.checking = true;
    h.fire();
    assert.equal(h.entry('pies-solve').command, undefined);
    assert.equal(h.entry('pies-solve').text, '$(play) Solve system');
    assert.match(h.entry('pies-equations').text, /Checking/);
    const count = h.published.length;
    h.fire();
    assert.equal(h.published.length, count);
});

for (const operation of ['solve', 'script', 'namespace']) {
    test(`Stop is present only while ${operation} is busy; solver settings and duplicate solves are disabled`, () => {
        const h = harness();
        h.contribution.onStart();
        assert.equal(h.entry('pies-stop'), undefined);
        h.input.busy = operation;
        h.fire();
        assert.equal(h.entry('pies-stop').command, 'pies.stop');
        assert.equal(h.entry('pies-solve').command, undefined);
        assert.equal(h.entry('pies-solve').text, '$(play) Solve system');
        assert.equal(h.entry('pies-solver-settings').command, undefined);
        const count = h.published.length;
        h.fire();
        assert.equal(h.published.length, count);
        h.input.busy = undefined;
        h.fire();
        assert.equal(h.entry('pies-stop'), undefined);
        assert.equal(h.entry('pies-solve').command, 'pies.solve');
        assert.equal(h.entry('pies-solver-settings').command, 'pies.solverSettings');
        h.fire();
        assert.deepEqual(h.removed, ['pies-stop']);
    });
}

test('failed checks and equation issues expose an actionable summary; normal status stays informational', () => {
    const h = harness();
    h.contribution.onStart();
    assert.equal(h.entry('pies-equations').command, undefined);
    assert.equal(h.entry('pies-equations').accessibilityInformation.role, 'status');
    h.input.analysisError = 'Analysis unavailable';
    h.fire();
    assert.equal(h.entry('pies-solve').text, '$(play) Solve system');
    assert.equal(h.entry('pies-equations').command, 'pies.retryEquationCheck');
    assert.equal(h.entry('pies-equations').accessibilityInformation.role, 'button');
    h.input.analysisError = '';
    h.input.analysis.diagnostics = [{ severity: 'error', message: 'Incomplete equation' }];
    h.fire();
    assert.equal(h.entry('pies-equations').command, 'problemsView:toggle');
    assert.equal(h.entry('pies-equations').accessibilityInformation.role, 'button');
});

test('keyboard and mouse activate the same enabled PiES commands; disabled controls cannot run', () => {
    const h = harness();
    h.contribution.onStart();
    const executed = [];
    const widget = Object.create(PiesStatusBarWidget.prototype);
    widget.commands = { executeCommand: (id, ...args) => executed.push({ id, args }) };
    widget.requestHover = () => {};
    const enabled = widget.createAttributes({ id: 'pies-solve', entry: h.entry('pies-solve') });
    assert.equal(enabled.role, 'button');
    assert.equal(enabled.tabIndex, 0);
    assert.equal(enabled['aria-disabled'], false);
    let prevented = 0;
    enabled.onKeyDown({
        key: 'Enter',
        preventDefault() {
            prevented++;
        },
    });
    enabled.onKeyDown({
        key: ' ',
        preventDefault() {
            prevented++;
        },
    });
    enabled.onKeyDown({
        key: 'ArrowRight',
        preventDefault() {
            prevented++;
        },
    });
    enabled.onClick();
    assert.equal(prevented, 2);
    assert.deepEqual(
        executed.map((item) => item.id),
        ['pies.solve', 'pies.solve', 'pies.solve'],
    );
    h.input.busy = 'solve';
    h.fire();
    const disabled = widget.createAttributes({ id: 'pies-solve', entry: h.entry('pies-solve') });
    assert.equal(disabled['aria-disabled'], true);
    assert.equal(disabled.tabIndex, -1);
    assert.equal(disabled.onKeyDown, undefined);
    disabled.onClick({});
    assert.equal(executed.length, 3);
    const summary = widget.createAttributes({
        id: 'pies-equations',
        entry: h.entry('pies-equations'),
    });
    assert.equal(summary['aria-live'], 'polite');
    const native = widget.createAttributes({
        id: 'editor-status-cursor-position',
        entry: { text: 'Ln 2', alignment: 1, command: 'goToLine' },
    });
    assert.equal(native.tabIndex, undefined);
    assert.equal(native.onKeyDown, undefined);
    native.onClick();
    assert.equal(executed.at(-1).id, 'goToLine');
});

test('settings open once, apply only on Save, and shutdown removes controls and subscriptions', async () => {
    const h = harness();
    h.contribution.onStart();
    const first = h.contribution.openSettings();
    const dialog = h.contribution.dialog;
    await h.contribution.openSettings();
    assert.equal(h.contribution.dialog, dialog);
    assert.equal(dialog.activated, 1);
    dialog.resolve(undefined);
    await first;
    assert.equal(h.settings.length, 0);
    const saved = h.contribution.openSettings();
    const values = { method: 'newton', tolerance: 1e-6, maxIterations: 50 };
    h.contribution.dialog.resolve(values);
    await saved;
    assert.deepEqual(h.settings, [values]);
    const outstanding = h.contribution.openSettings();
    const closing = h.contribution.dialog;
    h.contribution.onStop();
    await outstanding;
    assert.equal(closing.closed, 1);
    assert.equal(h.listeners.size, 0);
    assert.equal([...h.model.getLeft()].length, 0);
    const count = h.published.length;
    h.fire();
    assert.equal(h.published.length, count);
});

test('native cleanup survives repeated editor updates while useful status entries remain functional', () => {
    const model = new PiesStatusBarViewModel();
    const hidden = [
        'editor-status-encoding',
        'editor-status-eol',
        'editor-status-tabbing-config',
        'editor-status-language',
        'editor-language-status-items',
        'editor-formatter-status',
    ];
    const retained = [
        'problem-marker-status',
        'theia-notification-center',
        'editor-status-cursor-position',
        'workspace-trust-status',
        'pies-solve',
        'third-party-status',
    ];
    let changes = 0;
    model.onDidChange(() => changes++);
    for (const id of retained) model.set(id, { text: id, alignment: 1 });
    const count = changes;
    for (let activation = 0; activation < 3; activation++) {
        for (const id of hidden) model.set(id, { text: 'Editor setting', alignment: 1 });
    }
    assert.deepEqual(
        [...model.getRight()].map((item) => item.id),
        retained,
    );
    assert.equal(changes, count);
    model.set('pies-solve', { text: 'Solving', alignment: 0 });
    assert.equal([...model.getLeft()][0].entry.text, 'Solving');
    model.remove('pies-solve');
    assert.equal([...model.getLeft()].length, 0);
});
