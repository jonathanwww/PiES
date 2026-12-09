import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resultPage, resultRowOrder, resultChosenColumns, reusableResultValues } = require('../theia-extension/lib/browser/pies-results-model.js');

test('sorting retains original solution indices, is stable, and leaves missing values last', () => {
    const rows = [{ x: 10 }, { x: '2' }, { x: 2 }, {}, { x: 'case 10' }, { x: 'case 2' }, { x: NaN }];
    assert.deepEqual(resultRowOrder(rows, { column: 'x', direction: 'ascending' }), [1, 2, 0, 5, 4, 3, 6]);
    assert.deepEqual(resultRowOrder(rows, { column: 'x', direction: 'descending' }), [4, 5, 0, 1, 2, 3, 6]);
    assert.deepEqual(resultRowOrder(rows), [0, 1, 2, 3, 4, 5, 6]);
    const firstSorted = resultRowOrder(rows, { column: 'x', direction: 'ascending' })[0];
    assert.equal(rows[firstSorted].x, '2');
});

test('5,000 columns and large sweeps remain bounded at both pagination edges', () => {
    const columns = Array.from({ length: 5000 }, (_, index) => `x${index}`);
    const selected = resultChosenColumns(columns, new Set(columns.filter((_, index) => index % 2 === 0)));
    assert.equal(selected.length, 2500);
    const page = resultPage(selected.length, 99999, 12);
    assert.equal(page.page, 208);
    assert.deepEqual(selected.slice(page.start, page.end), ['x4992', 'x4994', 'x4996', 'x4998']);
    const rowPage = resultPage(100000, 99999, 50);
    assert.equal(rowPage.end - rowPage.start, 50);
    assert.equal(rowPage.end, 100000);
    assert.deepEqual(resultPage(0, 30, 8), { page: 0, pages: 1, start: 0, end: 0 });
    assert.equal(resultPage(10, NaN, 8).page, 0);
});

test('selection preserves source-column order and ignores removed columns', () => {
    assert.deepEqual(resultChosenColumns(['pressure', 'temperature', 'velocity'], new Set(['velocity', 'old', 'pressure'])), ['pressure', 'velocity']);
    assert.deepEqual(resultChosenColumns(['pressure'], new Set()), []);
});

test('reusing a solution includes only finite numeric values of current unknowns', () => {
    const row = { x: 0, y: -3, z: Infinity, label: '8', parameter: 20 };
    assert.equal(reusableResultValues(row, ['x', 'y', 'z', 'label', 'missing'].map(name => ({ name }))), 2);
    assert.equal(reusableResultValues(undefined, [{ name: 'x' }]), 0);
});

// Rendering the actual React component verifies that both data dimensions and the
// column chooser are bounded, not just that the page arithmetic is correct.
require.extensions['.css'] = () => {};
const React = require('@theia/core/shared/react');
const { renderToStaticMarkup } = require('react-dom/server');
const { ResultsPanel } = require('../theia-extension/lib/browser/pies-results.js');
const { createMockPiesApi } = require('../theia-extension/lib/browser/module-sdk/mock.js');

test('a 5,000-column result renders only its current rows, columns, and chooser page', () => {
    const result = {
        uri: 'file:///stress.pies', version: 1,
        columns: Array.from({ length: 5000 }, (_, index) => `x${index}`),
        rows: Array.from({ length: 200 }, (_, index) => ({ x0: index, x1: index * 2 })),
        success: true, message: 'Converged', residualNorm: 0, elapsedMs: 10
    };
    const entry = { id: 'run1', name: 'Sweep', created: 0, result, configuration: 0 };
    const { api } = createMockPiesApi({ results: { current: entry, entries: [entry], stale: false }, documents: { active: { projectId: 'mock', uri: result.uri, version: 1 }, name: 'stress.pies', projectId: 'mock' } });
    const html = renderToStaticMarkup(React.createElement(ResultsPanel, { api }));
    assert.equal((html.match(/<td\b/g) || []).length, 25 * 8);
    assert.equal((html.match(/type="radio"/g) || []).length, 25);
    assert.equal((html.match(/type="checkbox"/g) || []).length, 40);
    assert.match(html, /5,000 selected/);
    assert.match(html, /Select one solution/);
    assert.match(html, /Use as initial guesses<\/button>/);
});

test('empty and failed runs produce readable states without fabricated solution cells', () => {
    const empty = renderToStaticMarkup(React.createElement(ResultsPanel, { api: createMockPiesApi({ jobs: { error: 'Syntax error on line 2' } }).api }));
    assert.match(empty, /Your solutions appear here/);
    assert.match(empty, /Syntax error on line 2/);
    const result = { uri: 'file:///fail.pies', version: 1, columns: ['x'], rows: [], success: false, message: 'No solution found', residualNorm: Infinity, elapsedMs: 20 };
    const entry = { id: 'failed', name: 'Failed run', created: 0, result, configuration: 0 };
    const failed = renderToStaticMarkup(React.createElement(ResultsPanel, { api: createMockPiesApi({ results: { current: entry, entries: [entry], stale: false } }).api }));
    assert.match(failed, /No solution rows/);
    assert.match(failed, /No solution found/);
    assert.equal((failed.match(/<td\b/g) || []).length, 0);
});


test('a live dataset shows run progress and finite elapsed time before finalization', () => {
    const result = { datasetId: 'live-data', uri: 'file:///sweep.pies', version: 1, columns: ['x'], rows: [{ x: 1 }], rowCount: 1, success: false, message: '', residualNorm: 0 };
    const entry = { id: 'live', name: 'Live run', created: 0, result, configuration: 0 };
    const { api } = createMockPiesApi({ results: { entries: [entry], current: entry, stale: true }, jobs: { busy: 'solve', error: '', progress: { datasetId: 'live-data', elapsedMs: 1250, run: 2, totalRuns: 10 } } });
    const html = renderToStaticMarkup(React.createElement(ResultsPanel, { api }));
    assert.match(html, /Solving…/);
    assert.match(html, /run 2 of 10/);
    assert.match(html, /1.25 s/);
    assert.doesNotMatch(html, /NaN|Review result|Saved result:/);
});

test('results label attempt validity and plots omit failed attempts', () => {
    const result = { datasetId: 'attempts', uri: 'file:///attempts.pies', version: 1, columns: ['x'], rows: [{ x: 1 }, { x: 999 }, { x: 3 }], rowOutcomes: [{ status: 'valid', residualNorm: 0 }, { status: 'failed', residualNorm: 1, message: 'No convergence' }, { status: 'unverified' }], rowCount: 3, success: false, message: 'Mixed attempts', residualNorm: 1, elapsedMs: 2 };
    const entry = { id: 'attempts', name: 'Attempts', created: 0, configuration: 0, result };
    const { api } = createMockPiesApi({ results: { entries: [entry], current: entry, stale: false } });
    const html = renderToStaticMarkup(React.createElement(ResultsPanel, { api }));
    assert.match(html, />Valid</);
    assert.match(html, />Failed</);
    assert.match(html, />Unverified</);
    assert.match(html, /No convergence/);
    const { PlotPanel } = require('../theia-extension/lib/browser/panels/plot-panel.js');
    const plot = renderToStaticMarkup(React.createElement(PlotPanel, { api }));
    assert.equal((plot.match(/<circle\b/g) || []).length, 2);
    assert.doesNotMatch(plot, /999/);
    assert.match(plot, /Failed solver attempts are omitted/);
});
