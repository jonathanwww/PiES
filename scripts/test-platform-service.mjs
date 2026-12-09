import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { PiesServiceImpl } = require('../theia-extension/lib/node/pies-service.js');
const { PythonWorker } = require('../theia-extension/lib/node/python-worker.js');

function document(text = 'x = 2', extra = {}) {
    return { uri: 'file:///platform-service.pies', version: 1, text, syntax: 'pies', ...extra };
}
function fixture(context, timing) {
    const folder = mkdtempSync(join(tmpdir(), 'pies-platform-service-'));
    const notifications = new EventEmitter();
    const events = [];
    const service = new PiesServiceImpl({ onJobEvent: event => { events.push(event); notifications.emit(event.kind, event); } }, join(folder, 'results.sqlite'), timing);
    context.after(() => { service.dispose(); rmSync(folder, { recursive: true, force: true }); });
    return { folder, service, notifications, events };
}
async function finished(service, jobId) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        const job = await service.job(jobId);
        if (job.status !== 'running') { return job; }
        await delay(15);
    }
    assert.fail('Calculation did not complete within 15 seconds');
}

test('job API streams completed rows while pages remain readable and mutation is guarded', { timeout: 20000 }, async context => {
    const { service, notifications, events } = fixture(context);
    await service.selectProject('stream-project');
    await service.updateNamespace('import time\ndef slow(x):\n    time.sleep(0.015)\n    return x');
    const nextRow = once(notifications, 'row', { signal: AbortSignal.timeout(10000) });
    const { jobId } = await service.startSolve(document('a := list(range(1,21))\nslow(x) = a', { configuration: 17 }));
    const [row] = await nextRow;
    assert.equal(row.jobId, jobId);
    assert.equal(row.projectId, 'stream-project');
    assert.equal(row.row, undefined, 'row notifications identify stored pages instead of copying cells');
    assert.equal(row.columns, undefined, 'wide column lists are not repeated for every completed row');
    assert.equal((await service.job(jobId)).status, 'running');
    const page = await service.resultPage(row.datasetId, { offset: 0, limit: 1 });
    assert.equal(page.rows.length, 1);
    assert.ok(Math.abs(page.rows[0].x - 1) < 1e-8);
    await assert.rejects(service.renameResult(row.datasetId, 'Cannot rename while solving'), /busy/);
    await assert.rejects(service.deleteResult(row.datasetId), /busy/);
    await assert.rejects(service.selectProject('different'), /busy/);
    await service.cancel();
    const job = await finished(service, jobId);
    assert.equal(job.status, 'cancelled');
    assert.ok(job.result.rowCount >= 1);
    assert.deepEqual(job.result.rows, [], 'retained job metadata must not hold result previews');
    assert.deepEqual(job.result.rowOutcomes, [], 'row outcomes must match the stripped preview');
    const saved = (await service.listResults()).find(entry => entry.id === row.datasetId);
    assert.equal(saved.configuration, 17);
    assert.ok(saved.result.rowCount >= 1);
    assert.deepEqual(saved.result.rows, [], 'history metadata must not copy dataset rows');
    assert.ok(events.some(event => event.kind === 'progress'));
});

test('block option, paged results, streamed CSV and portable projects cross the host boundary', { timeout: 20000 }, async context => {
    const { service, folder } = fixture(context);
    await service.selectProject('portable-source');
    await service.updateNamespace('old_namespace_value = 42');
    const source = document('a := [2,4,6]\nx = a\ny = x + 1', { configuration: 9, blockSolving: true, method: 'newton' });
    const result = await service.solve(source);
    assert.equal(result.success, true, result.message);
    assert.equal(result.blocks.length, 2);
    assert.ok(result.blocks.every(block => block.status === 'solved'));
    const datasetId = result.datasetId;
    const page = await service.resultPage(datasetId, { offset: 1, limit: 1, columns: ['y'], sort: { column: 'y', direction: 'descending' } });
    assert.deepEqual(page.columns, ['y']);
    assert.equal(page.rowCount, 3);
    assert.ok(Math.abs(page.rows[0].y - 5) < 1e-8);
    await service.renameResult(datasetId, 'Reference calculation');
    await service.setResultColumns(datasetId, ['a', 'y']);
    const csvPath = join(folder, 'reference.csv');
    const exported = await service.exportResult(datasetId, csvPath, ['a', 'y']);
    assert.equal(exported.rowCount, 3);
    const lines = readFileSync(csvPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines[0], 'a,y,_pies_status,_pies_residual,_pies_message');
    assert.ok(lines.slice(1).every(line => line.includes(',valid,')));
    assert.equal(lines.length, 4);
    const history = await service.listResults();
    const manifest = {
        schemaVersion: 1, projectId: 'portable-source', name: 'Portable test',
        documents: [document(source.text, { projectId: 'portable-source', variables: { x: { initial: 3, lower: 0, upper: 10 } } })],
        namespaceCode: 'raise RuntimeError("must not execute on open")', scriptCode: 'print("saved script")',
        solverSettings: { method: 'newton', tolerance: 1e-8, maxIterations: 500, blockSolving: true },
        results: history, selectedResultId: datasetId, columnPreferences: { [datasetId]: ['a', 'y'] }
    };
    const projectPath = join(folder, 'portable.pies-project');
    await service.saveProject(projectPath, manifest);
    const loaded = await service.loadProject(projectPath);
    assert.notEqual(loaded.projectId, manifest.projectId);
    assert.notEqual(loaded.documents[0].uri, source.uri, 'opening the archive must not overwrite the source worksheet');
    assert.equal(loaded.documents[0].projectId, loaded.projectId);
    assert.equal(loaded.documents[0].text, source.text);
    assert.deepEqual(loaded.solverSettings, manifest.solverSettings);
    assert.equal(loaded.namespaceCode, manifest.namespaceCode);
    assert.deepEqual(loaded.columnPreferences[loaded.selectedResultId], ['a', 'y']);
    await service.selectProject(loaded.projectId);
    const script = await service.runScript('print("old_namespace_value" in globals())');
    assert.equal(script.error, undefined);
    assert.equal(script.output, 'False\n', 'loading source must not execute it or retain an old namespace');
    const restored = await service.resultPage(loaded.selectedResultId, { offset: 0, limit: 10 });
    assert.equal(restored.rowCount, 3);
    assert.ok(Math.abs(restored.rows[2].y - 7) < 1e-8);
    await assert.rejects(service.resultPage(datasetId, { offset: 0, limit: 1 }), /project|dataset/i);
    await service.selectProject('empty-project');
    assert.deepEqual(await service.listResults(), []);
    await service.selectProject('portable-source');
    assert.equal((await service.listResults())[0].name, 'Reference calculation');
});

test('invalid solve settings do not reserve the host or poison the next job', { timeout: 10000 }, async context => {
    const { service } = fixture(context);
    await service.selectProject('validation-project');
    await assert.rejects(service.solve(document('x=2', { tolerance: 2 })), /tolerance/i);
    const outcome = await service.solve(document());
    assert.equal(outcome.success, true, outcome.message);
    assert.ok(Math.abs(outcome.rows[0].x - 2) < 1e-8);
    await assert.rejects(service.runScript('print("wrong project")', document('x=2', { projectId: 'other-project' })), /active project/);
});

test('a timed-out worker is killed before a delayed mutation and restarts cleanly', { timeout: 10000 }, async context => {
    const folder = mkdtempSync(join(tmpdir(), 'pies-timeout-test-'));
    const worker = new PythonWorker({ projectId: 'timeout-project', resultStore: join(folder, 'results.sqlite') });
    context.after(() => { worker.dispose(); rmSync(folder, { recursive: true, force: true }); });
    await worker.request('health');
    await worker.request('updateNamespace', { code: 'before_timeout = 42' });
    const marker = join(folder, 'must-not-exist.txt');
    const running = worker.request('runScript', { code: `import time\nfrom pathlib import Path\ntime.sleep(0.4)\nPath(${JSON.stringify(marker)}).write_text("unexpected mutation")` }, 60);
    const queued = worker.request('health').then(value => ({ value }), error => ({ error }));
    await assert.rejects(running, /timed out.*worker reset/);
    assert.match(String((await queued).error), /worker reset/);
    await delay(500);
    assert.equal(existsSync(marker), false, 'rejection alone must not leave Python executing in the background');
    assert.equal((await worker.request('health')).ready, true);
    const script = await worker.request('runScript', { code: 'print("before_timeout" in globals())' });
    assert.equal(script.output, 'False\n');
});

test('queued page and history reads cannot time out a valid blocking script', { timeout: 10000 }, async context => {
    const { service, events } = fixture(context, { requestTimeout: 1000, executionTimeout: 5000 });
    await service.selectProject('queued-read-project');
    const solved = await service.solve(document());
    const running = service.runScript('import time\ntime.sleep(1.3)\nprint("completed")');
    const page = service.resultPage(solved.datasetId, { offset: 0, limit: 1 });
    const history = service.listResults();
    assert.equal((await running).output, 'completed\n');
    assert.equal((await page).rows[0].x, 2);
    assert.equal((await history).length, 1);
    assert.equal(events.filter(event => event.kind === 'reset').length, 0);
});

test('analysis restores applied symbols after an independent crash without resetting execution', { timeout: 10000 }, async context => {
    const { service, events } = fixture(context);
    await service.selectProject('analysis-recovery');
    await service.updateNamespace('def custom_f(x):\n    return x');
    const request = document('custom_f(x) = 2');
    assert.deepEqual((await service.analyze(request)).diagnostics, []);
    const child = service.analysis.child;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    assert.deepEqual((await service.analyze(request)).diagnostics, []);
    assert.equal((await service.solve(request)).success, true);
    assert.equal(events.filter(event => event.kind === 'reset').length, 0);
    await service.selectProject('analysis-replacement');
    assert.ok((await service.analyze(request)).diagnostics.some(item => item.code === 'unknown-function'));
});

test('analysis process cannot execute scripts and does not create a result store', { timeout: 10000 }, async context => {
    const folder = mkdtempSync(join(tmpdir(), 'pies-analysis-only-'));
    const store = join(folder, 'not-created.sqlite');
    const worker = new PythonWorker({ mode: 'analysis', resultStore: store });
    context.after(() => { worker.dispose(); rmSync(folder, { recursive: true, force: true }); });
    assert.deepEqual((await worker.request('analyze', document())).diagnostics, []);
    await assert.rejects(worker.request('runScript', { code: 'print("must not execute")' }), /only static analysis/);
    assert.equal(existsSync(store), false);
});

test('cancelled execution rejects its queued reads before a replacement session starts', { timeout: 10000 }, async context => {
    const { service, folder } = fixture(context);
    await service.selectProject('cancelled-session');
    const marker = join(folder, 'must-not-write.txt');
    const script = service.runScript(`import time\nfrom pathlib import Path\ntime.sleep(0.4)\nPath(${JSON.stringify(marker)}).write_text("unexpected")`);
    const queued = service.listResults();
    const scriptRejected = assert.rejects(script, /stopped|changed|cancelled/);
    const queuedRejected = assert.rejects(queued, /session changed/);
    await assert.rejects(service.cancel(), /stopped/);
    await Promise.all([scriptRejected, queuedRejected]);
    await service.selectProject('replacement-session');
    assert.equal((await service.solve(document())).success, true);
    await delay(450);
    assert.equal(existsSync(marker), false);
});

test('project changes remain blocked until namespace synchronization completes', { timeout: 10000 }, async context => {
    const { service } = fixture(context);
    await service.selectProject('namespace-session');
    let configured;
    const synchronized = new Promise(resolve => { configured = resolve; });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const request = service.analysis.request.bind(service.analysis);
    service.analysis.request = async (...args) => {
        const result = await request(...args);
        if (args[0] === 'configureNamespace') {
            configured();
            await gate;
        }
        return result;
    };
    const applying = service.updateNamespace('def synchronized_f(x): return x');
    await synchronized;
    try {
        await assert.rejects(service.selectProject('too-early'), /busy/);
    } finally {
        release();
    }
    await applying;
    await service.selectProject('new-session');
    assert.ok((await service.analyze(document('synchronized_f(x)=2'))).diagnostics.some(item => item.code === 'unknown-function'));
});

test('terminal service disposal prevents queued execution and later worker resurrection', { timeout: 10000 }, async context => {
    const { service, folder } = fixture(context);
    const marker = join(folder, 'disposed-mutation.txt');
    const running = service.runScript(`from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("unexpected")`);
    service.dispose();
    await assert.rejects(running, /disposed/);
    await assert.rejects(service.health(), /disposed/);
    await assert.rejects(service.analyze(document()), /disposed/);
    assert.equal(existsSync(marker), false);
});

test('native stdout noise cannot escape the worker response handler', { timeout: 10000 }, async context => {
    const { service } = fixture(context);
    const result = await service.runScript('import os\nos.write(1, b\'null\\n[]\\ntrue\\n{"event":null}\\n{"id":[],"result":0}\\n\')\nprint("still working")');
    assert.equal(result.output, 'still working\n');
    assert.equal((await service.solve(document())).success, true);
});

test('worker parent removes its temporary store after hard disposal', { timeout: 10000 }, async context => {
    const worker = new PythonWorker();
    context.after(() => worker.dispose());
    const configuredStore = process.env.PIES_RESULT_STORE;
    let reading;
    try {
        delete process.env.PIES_RESULT_STORE;
        reading = worker.request('runScript', { code: 'print(Results.store.path)' });
    } finally {
        if (configuredStore === undefined) { delete process.env.PIES_RESULT_STORE; }
        else { process.env.PIES_RESULT_STORE = configuredStore; }
    }
    const result = await reading;
    const store = result.output.trim();
    assert.equal(existsSync(store), true);
    const closed = once(worker.child, 'close');
    worker.dispose();
    await closed;
    assert.equal(existsSync(store), false);
    await assert.rejects(worker.request('health'), /disposed/);
});

test('an active execution deadline still kills delayed mutations and invalidates queued reads', { timeout: 10000 }, async context => {
    const { service, folder, events } = fixture(context, { requestTimeout: 1000, executionTimeout: 150 });
    await service.health();
    const marker = join(folder, 'timed-out-write.txt');
    const running = service.runScript(`import time\nfrom pathlib import Path\ntime.sleep(0.4)\nPath(${JSON.stringify(marker)}).write_text("unexpected")`);
    const queued = service.listResults();
    await Promise.all([
        assert.rejects(running, /runScript timed out/),
        assert.rejects(queued, /session changed/),
    ]);
    await delay(450);
    assert.equal(existsSync(marker), false);
    assert.equal(events.filter(event => event.kind === 'reset').length, 1);
    assert.equal((await service.solve(document())).success, true);
});

for (const crashCount of [1, 2]) {
    test(`committed script survives ${crashCount} analysis synchronization crash${crashCount === 1 ? '' : 'es'} without replay`, { timeout: 10000 }, async context => {
        const { service, events } = fixture(context);
        await service.selectProject(`committed-script-${crashCount}`);
        await service.updateNamespace('script_runs = []');
        let remaining = crashCount;
        function crashDuringSynchronization(worker) {
            const request = worker.request.bind(worker);
            worker.request = (...args) => {
                const pending = request(...args);
                if (args[0] === 'configureNamespace' && remaining > 0) {
                    remaining--;
                    // Keep the request pending while killing a real analysis child.
                    // The fault is in symbol projection after execution has committed.
                    worker.child.stdin.cork();
                    worker.child.kill('SIGKILL');
                }
                return pending;
            };
            return worker;
        }
        const createAnalysis = service.analysisWorker.bind(service);
        service.analysisWorker = () => crashDuringSynchronization(createAnalysis());
        crashDuringSynchronization(service.analysis);
        const result = await service.runScript(`
EqSys.namespace['script_runs'].append(1)
print('script executions', len(script_runs))
def retained_f(value): return value
EqSys.namespace['retained_f'] = retained_f
EqSys.text = 'retained_f(x) = 7'
name = Results.create_entry(['x'])
Results.add_results(name, ['x'], [7])
Results.commit_results(name)
`, document());
        assert.equal(remaining, 0);
        assert.equal(result.error, undefined);
        assert.match(result.output, /^script executions 1\n/);
        assert.equal(result.document.text, 'retained_f(x) = 7');
        assert.equal(result.document.uri, document().uri);
        assert.equal(result.results.length, 1);
        assert.ok(result.symbols.some(symbol => symbol.name === 'retained_f'));
        assert.deepEqual((await service.resultPage(result.results[0].id, { offset: 0, limit: 1 })).rows, [{ x: 7 }]);
        if (crashCount === 2) {
            assert.match(result.output, /analysis is temporarily unavailable.*Execution changes were retained/);
        } else {
            assert.equal(result.output, 'script executions 1\n');
        }
        assert.deepEqual((await service.analyze(document(result.document.text))).diagnostics, []);
        assert.equal((await service.runScript('print(len(script_runs))')).output, '1\n');
        assert.equal(events.filter(event => event.kind === 'reset').length, 0, 'analysis recovery must not invalidate the executable namespace');
    });
}
