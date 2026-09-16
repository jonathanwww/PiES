import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { generateWorksheet } from './generate-stress.mjs';

const require = createRequire(import.meta.url);
const { PiesServiceImpl } = require('../theia-extension/lib/node/pies-service.js');
const service = new PiesServiceImpl();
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
}
