import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { generateWorksheet } from './generate-stress.mjs';

const require = createRequire(import.meta.url);
const { PiesServiceImpl } = require('../theia-extension/lib/node/pies-service.js');
const directory = mkdtempSync(join(tmpdir(), 'pies-service-'));
const service = new PiesServiceImpl(undefined, join(directory, 'results.sqlite'));
const times = [];

function request(text, version = 1, uri = 'file:///pies-smoke.pies', extra = {}) {
    return { uri, version, text, syntax: 'pies', ...extra };
}

function noErrors(analysis) {
    assert.deepEqual(analysis.diagnostics.filter(item => item.severity === 'error'), [], 'Unexpected error diagnostics');
}

async function check(name, operation) {
    const start = performance.now();
    await operation();
    const elapsed = performance.now() - start;
    times.push({ check: name, milliseconds: Math.round(elapsed) });
    console.log(`PASS ${name} (${Math.round(elapsed)} ms)`);
}

async function run() {
    await check('Python worker starts and reports health', async () => {
        const health = await service.health();
        assert.equal(health.ready, true);
        assert.ok(health.python);
    });

    const text = generateWorksheet(5000);
    const uri = 'file:///pies-smoke-5000.pies';
    await check('5000 equations and unknowns have a complete structural matching', async () => {
        const analysis = await service.analyze(request(text, 1, uri));
        noErrors(analysis);
        assert.equal(analysis.version, 1);
        assert.equal(analysis.structural.equations, 5000);
        assert.equal(analysis.structural.unknowns, 5000);
        assert.equal(analysis.structural.matched, 5000);
    });

    await check('Editing one equation preserves counts and reuses statement parsing', async () => {
        const edited = text.replace('x_0 = ', 'x_0 + 1 = ');
        assert.notEqual(edited, text);
        const analysis = await service.analyze(request(edited, 2, uri));
        noErrors(analysis);
        assert.equal(analysis.version, 2);
        assert.equal(analysis.structural.equations, 5000);
        assert.equal(analysis.structural.unknowns, 5000);
        assert.ok(analysis.timing.cachedStatements >= 4900, 'Unchanged statements should reuse parsed structure');
    });

    await check('Deleting an equation updates structure; undo restores it', async () => {
        const lines = text.split('\n');
        const index = lines.findLastIndex(line => /^2 \* x_\d+ - x_\d+ =/.test(line));
        assert.ok(index >= 0);
        lines.splice(index, 1);
        const deleted = await service.analyze(request(lines.join('\n'), 3, uri));
        assert.equal(deleted.structural.equations, 4999);
        assert.equal(deleted.structural.unknowns, 5000);
        assert.equal(deleted.structural.matched, 4999);
        const restored = await service.analyze(request(text, 4, uri));
        noErrors(restored);
        assert.equal(restored.version, 4);
        assert.equal(restored.structural.equations, 5000);
        assert.equal(restored.structural.matched, 5000);
    });

    await check('Incomplete input reports a local diagnostic while retaining valid equations', async () => {
        const analysis = await service.analyze(request('x + y = 10\nx - y =\n'));
        assert.ok(analysis.diagnostics.some(item => item.severity === 'error' && item.range.start.line === 1));
        assert.ok(analysis.equations.length >= 1, 'Valid preceding equations should remain in the model');
    });

    await check('Scalar solve and legacy dialect preserve PiES behavior', async () => {
        const solution = await service.solve(request('total := 10\nx + y = total\nx - y = 2\n'));
        assert.equal(solution.success, true, solution.message);
        assert.ok(Math.abs(solution.rows[0].x - 6) < 1e-6);
        assert.ok(Math.abs(solution.rows[0].y - 4) < 1e-6);
        const legacy = await service.solve(request('total = 10\nx + y == total\nx - y == 2\n', 1, 'file:///legacy.pies-python', { syntax: 'python' }));
        assert.equal(legacy.success, true, legacy.message);
        assert.ok(Math.abs(legacy.rows[0].x - 6) < 1e-6);
    });

    await check('Explicit namespace execution reaches both analysis and numerical workers', async () => {
        const namespace = await service.updateNamespace('def gain(value):\n    return 2 * value\nprint("namespace ready")\n');
        assert.ok(!namespace.error, namespace.error);
        assert.match(namespace.output, /namespace ready/);
        assert.ok(namespace.symbols.some(symbol => symbol.name === 'gain'));
        const source = request('gain(x) = 12\n', 1, 'file:///function.pies');
        noErrors(await service.analyze(source));
        const result = await service.solve(source);
        assert.equal(result.success, true, result.message);
        assert.ok(Math.abs(result.rows[0].x - 6) < 1e-6);
        const script = await service.runScript('print(Results.rows[0]["x"])\nprint(list(EqSys.variables))\n');
        assert.ok(!script.error, script.error);
        assert.match(script.output, /6/);
        assert.match(script.output, /x/);
    });

    let scriptDocument = request('a := [2,4]\nx = a\n', 13, 'file:///script-compatibility.pies');
    let scriptHistory;
    await check('Legacy scripts round-trip named history, source edits, and object metadata through RPC', async () => {
        const solved = await service.solve(scriptDocument);
        assert.equal(solved.success, true, solved.message);
        const baseline = {
            id: 'frontend-baseline-id', name: 'Baseline', created: 1700000000000,
            configuration: 17, result: { ...solved, output: 'Original run output' }
        };
        const archived = { ...baseline, id: 'frontend-archived-id', name: 'Archived', configuration: 16 };
        const script = await service.runScript(`
variable_handle = EqSys.variables['x']
EqSys.insert_parameter('a', '[3,6]')
EqSys.equations['x = a'].equation = 'x = 2*a'
variable_handle.starting_guess = 4
variable_handle.lower_bound = 0
variable_handle.upper_bound = 15
variable_handle.unit = 'meter'
EqSys.parameters['a'].unit = 'meter'
Results.entries['Baseline'].data += 1
Results.rename_entry('Baseline', 'Adjusted')
print(EqSys.grid.get_grid())
`, scriptDocument, [baseline, archived]);
        assert.ok(!script.error, script.error);
        assert.match(script.output, /\{'a': 3\}.*\{'a': 6\}/);
        assert.deepEqual(script.document, {
            uri: scriptDocument.uri, version: 13, syntax: 'pies', text: 'a := [3,6]\nx = 2*a\n'
        }, 'Script source changes must reference the input version, allowing the editor to detect intervening edits');
        assert.equal(script.variables.x.initial, 4);
        assert.equal(script.variables.x.lower, 0);
        assert.equal(script.variables.x.upper, 15);
        assert.equal(script.variables.x.unit, 'meter');
        assert.equal(script.parameters.a.unit, 'meter');
        assert.equal(script.results.length, 2);
        const renamed = script.results.find(entry => entry.name === 'Adjusted');
        assert.ok(renamed);
        assert.equal(renamed.id, baseline.id);
        assert.equal(renamed.created, baseline.created);
        assert.equal(renamed.configuration, baseline.configuration);
        assert.deepEqual(renamed.result.columns, baseline.result.columns);
        for (const key of ['uri', 'version', 'success', 'message', 'residualNorm', 'elapsedMs', 'output']) {
            assert.equal(renamed.result[key], baseline.result[key], `History metadata ${key} should survive a rename/data edit`);
        }
        for (let row = 0; row < solved.rows.length; row++) {
            for (const column of solved.columns) {
                assert.equal(renamed.result.rows[row][column], solved.rows[row][column] + 1);
            }
        }
        const archivedStored = script.results.find(entry => entry.id === archived.id);
        assert.deepEqual(archivedStored, { ...archived, projectId: archivedStored.projectId, result: { ...archived.result, datasetId: archived.id } }, 'Unchanged values/metadata survive import; each imported entry owns an independent dataset');

        // PiesState applies the returned source and metadata to the next editor
        // snapshot. Analysis runs in a separate process, so exercise that boundary.
        scriptDocument = { ...script.document, version: 14, variables: script.variables, parameters: script.parameters, functions: script.functions };
        scriptHistory = script.results;
        const analysis = await service.analyze(scriptDocument);
        noErrors(analysis);
        assert.equal(analysis.version, 14);
        assert.equal(analysis.equations[0].text, 'x = 2*a');
        assert.equal(analysis.parameters[0].expression, '[3,6]');
        assert.equal(analysis.parameters[0].unit, 'meter');
        assert.deepEqual(analysis.variables[0], { name: 'x', initial: 4, lower: 0, upper: 15, unit: 'meter' });
        const next = await service.solve(scriptDocument);
        assert.equal(next.success, true, next.message);
        assert.deepEqual(next.rows.map(row => row.a), [3, 6]);
        assert.ok(Math.abs(next.rows[0].x - 6) < 1e-6);
        assert.ok(Math.abs(next.rows[1].x - 12) < 1e-6);
    });

    await check('A script error returns earlier document, metadata, history, and namespace changes', async () => {
        const script = await service.runScript(`
EqSys.insert_parameter('a', '[4,5]')
EqSys.variables['x'].starting_guess = 3
Results.rename_entry('Adjusted', 'Before error')
def script_gain(value):
    return 3 * value
EqSys.namespace['script_gain'] = script_gain
raise ValueError('intentional smoke stop')
`, scriptDocument, scriptHistory);
        assert.match(script.error, /changes made before the error were retained/);
        assert.match(script.error, /intentional smoke stop/);
        assert.equal(script.document.version, scriptDocument.version);
        assert.equal(script.document.uri, scriptDocument.uri);
        assert.equal(script.document.text, 'a := [4,5]\nx = 2*a\n');
        assert.equal(script.variables.x.initial, 3);
        assert.equal(script.results.find(entry => entry.id === 'frontend-baseline-id').name, 'Before error');
        assert.ok(script.symbols.some(symbol => symbol.name === 'script_gain'));
        scriptDocument = { ...script.document, version: 15, variables: script.variables, parameters: script.parameters, functions: script.functions };
        scriptHistory = script.results;
        const analysis = await service.analyze(scriptDocument);
        noErrors(analysis);
        assert.equal(analysis.parameters[0].expression, '[4,5]');
        assert.equal(analysis.variables[0].initial, 3);
        noErrors(await service.analyze(request('script_gain(z) = 9\n', 1, 'file:///script-defined-function.pies')));
    });

    await check('Invalid script result data and NaN metadata cannot swallow valid source changes', async () => {
        const invalidData = await service.runScript("EqSys.insert_parameter('a', '[5,6]')\nResults.entries['Before error'].data = [1,2]\n", scriptDocument, scriptHistory);
        assert.ok(invalidData.error, 'Malformed result matrices should return a useful script error');
        assert.equal(invalidData.document.version, scriptDocument.version);
        assert.match(invalidData.document.text, /a := \[5,6\]/);
        assert.deepEqual(invalidData.results, scriptHistory, 'Invalid result edits should restore valid history');
        const invalidMetadata = await service.runScript("EqSys.insert_parameter('a', '[6,7]')\nEqSys.variables['x'].starting_guess = float('nan')\n", scriptDocument, scriptHistory);
        assert.ok(invalidMetadata.error, 'Non-finite guesses should be rejected within script execution');
        assert.equal(invalidMetadata.document.version, scriptDocument.version);
        assert.match(invalidMetadata.document.text, /a := \[6,7\]/);
        assert.ok(Number.isFinite(invalidMetadata.variables.x.initial), 'Returned metadata must remain serializable');
    });

    await check('A running solve can be stopped without blocking document analysis', async () => {
        const namespace = await service.updateNamespace('import time\ndef slow_square(value):\n    time.sleep(0.2)\n    return value * value\n');
        assert.ok(!namespace.error, namespace.error);
        // Attach rejection handling before cancellation, since cancellation may reject the solve.
        const pending = service.solve(request('slow_square(x) = 2\n', 1, 'file:///cancel.pies', { variables: { x: { initial: 1 } } }))
            .then(result => ({ result }), error => ({ error }));
        await delay(100);
        const concurrent = await service.analyze(request('z = 3\n', 1, 'file:///concurrent.pies'));
        noErrors(concurrent);
        await service.cancel();
        const stopped = await pending;
        assert.ok(stopped.error || stopped.result?.success === false, 'The solve should stop before reporting a successful solution');
        const next = await service.solve(request('z = 3\n', 2, 'file:///concurrent.pies'));
        assert.equal(next.success, true, next.message);
        assert.ok(Math.abs(next.rows[0].z - 3) < 1e-6);
    });

    console.log('\nAll service smoke checks passed. Timings are local observations, not performance guarantees.');
    console.table(times);
}

const watchdog = setTimeout(() => {
    console.error('FAIL Smoke test exceeded 90 seconds.');
    service.dispose();
    process.exitCode = 1;
}, 90000);

try {
    await run();
} catch (error) {
    console.error('FAIL', error.stack || error);
    process.exitCode = 1;
} finally {
    clearTimeout(watchdog);
    service.dispose();
    rmSync(directory, { recursive: true, force: true });
}
