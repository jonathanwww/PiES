#!/usr/bin/env node
/** Build with `yarn typecheck`, then run `node scripts/test-objects.mjs`. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const compiled = readFileSync(new URL('../theia-extension/lib/browser/pies-objects.js', import.meta.url), 'utf8');
const exports = {};
vm.runInNewContext(compiled, {
    exports,
    require(name) {
        if (name === '@theia/core/shared/react') { return React; }
        if (name.endsWith('/pies-objects.css')) { return {}; }
        if (name === './module-sdk/react') { return require('../theia-extension/lib/browser/module-sdk/react.js'); }
        throw Error(`Unexpected ObjectsPanel dependency: ${name}`);
    }
});
const { createMockPiesApi } = require('../theia-extension/lib/browser/module-sdk/mock.js');
const { ObjectsPanel, filterAndSortObjects, selectFilteredObjects, parseObjectPatch, validateVariablePatch } = exports;
const plain = value => JSON.parse(JSON.stringify(value));
const rows = Array.from({ length: 5000 }, (_, index) => ({ name: `x_${index}`, initial: index, lower: -1, upper: 6000, unit: index % 2 ? 's' : 'kg' }));

test('5,000 objects produce only one 50-row page in the rendered panel', () => {
    const { api } = createMockPiesApi({
        documents: { active: { projectId: 'mock', uri: 'file:///large.pies', version: 1 }, name: 'large.pies', projectId: 'mock' },
        analysis: { current: true, checking: false, value: { uri: 'file:///large.pies', version: 1, variables: rows, parameters: [], functions: [], functionDetails: [] } }
    });
    const html = renderToStaticMarkup(React.createElement(ObjectsPanel, { api }));
    const body = html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1];
    assert.ok(body);
    assert.equal((body.match(/<tr\b/g) || []).length, 50);
    assert.match(body, /Select x_49/);
    assert.doesNotMatch(body, /Select x_50/);
    assert.doesNotMatch(body, /Select x_4999/);
    assert.ok(html.includes(`Select all ${(5000).toLocaleString()} filtered`));
});

test('select-all-filtered includes every matching page and preserves other selections', () => {
    const filtered = filterAndSortObjects(rows, 'kg', 'name', 'ascending');
    assert.equal(filtered.length, 2500);
    const original = new Set(['x_1']);
    const selected = selectFilteredObjects(original, filtered, true);
    assert.equal(selected.size, 2501);
    assert.equal(selected.has('x_4998'), true);
    assert.equal(selected.has('x_1'), true);
    assert.equal(original.size, 1, 'Selection updates must not mutate React state in place');
    const cleared = selectFilteredObjects(selected, filtered, false);
    assert.deepEqual([...cleared], ['x_1']);
});

test('search matches numeric bounds, units, parameter expressions and function signatures', () => {
    assert.equal(filterAndSortObjects(rows, '4998 kg 6000', 'name', 'ascending')[0].name, 'x_4998');
    assert.equal(filterAndSortObjects([{ name: 'load', expression: 'linspace(100, 900, 20)', unit: 'N' }], 'linspace 900', 'name', 'ascending').length, 1);
    assert.equal(filterAndSortObjects([{ name: 'pressure', signature: '(flow, resistance)', unit: 'Pa' }], 'resistance pa', 'name', 'ascending').length, 1);
});

test('numeric sorting is numeric and missing bounds stay last in either direction', () => {
    const sample = [{ name: 'z', initial: 100 }, { name: 'b', initial: 2 }, { name: 'a', initial: 2 }, { name: 'empty' }];
    assert.deepEqual(Array.from(filterAndSortObjects(sample, '', 'initial', 'ascending'), item => item.name), ['a', 'b', 'z', 'empty']);
    assert.deepEqual(Array.from(filterAndSortObjects(sample, '', 'initial', 'descending'), item => item.name), ['z', 'a', 'b', 'empty']);
    assert.equal(sample[0].name, 'z', 'Sorting must not reorder the source analysis');
});

test('bulk edits distinguish unchecked attributes from explicitly cleared values', () => {
    const parsed = parseObjectPatch({ initial: 'not a number', lower: '', upper: '', unit: '' }, new Set(['lower', 'unit']));
    assert.equal(parsed.error, undefined);
    assert.deepEqual(plain(parsed.patch), { lower: null, unit: '' });
    assert.equal(Object.hasOwn(parsed.patch, 'initial'), false);
    assert.equal(Object.hasOwn(parsed.patch, 'upper'), false);
    assert.match(parseObjectPatch({ initial: '' }, new Set(['initial'])).error, /finite number/);
    assert.match(parseObjectPatch({ lower: 'Infinity' }, new Set(['lower'])).error, /finite number/);
});

test('bulk validation checks rows beyond the visible page before applying a patch', () => {
    assert.match(validateVariablePatch(rows, { upper: 4500 }), /x_4501/);
    assert.match(validateVariablePatch(rows, { lower: 10, upper: 10 }), /lower bound/);
    assert.equal(validateVariablePatch(rows, { initial: 20, lower: 10, upper: 30 }), undefined);
    assert.equal(validateVariablePatch(rows, { lower: null, upper: null }), undefined);
    assert.equal(validateVariablePatch([{ name: 'invalid', initial: -5, lower: 0 }], { unit: 'm' }), undefined, 'A unit edit should not be blocked by an unrelated existing numeric error');
});
