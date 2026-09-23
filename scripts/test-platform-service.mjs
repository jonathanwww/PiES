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
function fixture(context) {
    const folder = mkdtempSync(join(tmpdir(), 'pies-platform-service-'));
    const notifications = new EventEmitter();
    const events = [];
    const service = new PiesServiceImpl({ onJobEvent: event => { events.push(event); notifications.emit(event.kind, event); } }, join(folder, 'results.sqlite'));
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
    assert.equal(lines[0], 'a,y');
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
    await assert.rejects(service.solve(document('x=2', { tolerance: 2 })), /Tolerance/);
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
