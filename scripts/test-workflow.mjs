import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workbench } from './test-support/workbench-harness.mjs';

test('open → edit → solve → script/failure → cancel → save → reopen stays durable and project-isolated', { timeout: 30000 }, async context => {
    const folder = mkdtempSync(join(tmpdir(), 'pies-workflow-'));
    const database = join(folder, 'results.sqlite');
    const archive = join(folder, 'workflow.pies-project');
    const instances = [];
    const create = () => { const instance = workbench(database); instances.push(instance); return instance; };
    context.after(() => {
        for (const instance of instances) { instance.dispose(); }
        rmSync(folder, { recursive: true, force: true });
    });

    let h = create();
    await h.state.projects.switchProject('workflow-a');
    h.open('file:///workflow/model.pies', 'x=1');
    let entry = await h.solve();
    assert.equal(entry.result.success, true, h.api.jobs.snapshot().error);
    await h.edit('x=2');
    entry = await h.solve();
    const baselineId = entry.result.datasetId;
    assert.equal((await h.api.results.page(baselineId, { offset: 0, limit: 1 })).rows[0].x, 2);

    h.api.python.setCode('script', 'Results.create_entry(["a"])\nEqSys.namespace[1] = 2');
    await h.api.python.execute('script', h.api.documents.snapshot().active);
    assert.match(h.api.jobs.snapshot().error, /namespace|discarded/i);
    h.api.python.setCode('script', 'EqSys.text = "x=3"\nraise RuntimeError("injected script failure")');
    await h.api.python.execute('script', h.api.documents.snapshot().active);
    assert.match(h.api.jobs.snapshot().error, /injected script failure/);
    assert.equal((await h.api.documents.read(h.api.documents.snapshot().active)).text, 'x=3');
    entry = await h.solve();
    assert.equal(entry.result.success, true, h.api.jobs.snapshot().error);
    assert.equal((await h.api.results.page(entry.result.datasetId, { offset: 0, limit: 1 })).rows[0].x, 3);

    h.api.python.setCode('namespace', 'import time\ndef slow(x):\n    time.sleep(0.015)\n    return x');
    await h.api.python.execute('namespace');
    await h.edit('a := list(range(1,21))\nslow(x)=a');
    const firstRow = once(h.notifications, 'row', { signal: AbortSignal.timeout(10000) });
    const running = h.api.jobs.solve(h.api.documents.snapshot().active);
    await firstRow;
    await h.api.jobs.cancel();
    await running;
    assert.equal(h.api.jobs.snapshot().busy, undefined);
    assert.match(h.api.output.snapshot().latest, /stopped|cancelled/i);
    await h.edit('x=4');
    entry = await h.solve();
    assert.equal(entry.result.success, true, h.api.jobs.snapshot().error);

    // A real execution-process exit must clear the frontend's applied namespace
    // and leave a subsequent operation usable, without claiming old results vanished.
    h.api.python.setCode('script', 'import os\nos._exit(23)');
    await h.api.python.execute('script', h.api.documents.snapshot().active);
    assert.match(h.api.jobs.snapshot().error, /stopped|reset|23/i);
    assert.equal(h.api.python.snapshot().appliedNamespace, undefined);
    await h.edit('x=5');
    entry = await h.solve();
    assert.equal(entry.result.success, true, h.api.jobs.snapshot().error);
    const durableId = entry.result.datasetId;
    await h.state.session.withProjectOperation(() => h.service.saveProject(archive, h.state.projects.projectManifest('Workflow')));
    const beforeCloseCount = h.api.results.snapshot().entries.length;
    h.dispose();

    h = create();
    await h.state.projects.switchProject('workflow-a');
    assert.equal(h.api.results.snapshot().entries.length, beforeCloseCount);
    const durablePage = await h.api.results.page(durableId, { offset: 0, limit: 1 });
    assert.equal(durablePage.rows[0].x, 5);
    assert.equal(durablePage.rowOutcomes[0].status, 'valid');
    const loaded = await h.state.session.withProjectOperation(async () => {
        const manifest = await h.service.loadProject(archive);
        await h.state.projects.switchProject(manifest.projectId, manifest);
        return manifest;
    });
    assert.equal(loaded.schemaVersion, 2);
    h.open(loaded.documents[0].uri, loaded.documents[0].text, loaded.documents[0].version);
    assert.equal(h.api.python.snapshot().appliedNamespace, undefined, 'Opening restores code, not executable namespace state');
    const restoredEntry = h.api.results.snapshot().entries.find(item => item.result.rowCount === 1 && item.result.success && item.result.uri === loaded.documents[0].uri);
    assert.ok(restoredEntry);
    assert.equal((await h.api.results.page(restoredEntry.result.datasetId, { offset: 0, limit: 1 })).rows[0].x, 5);
    assert.equal((await h.solve()).result.success, true);

    const previousProject = h.state.session.projectId;
    const previousDataset = h.api.results.snapshot().current.result.datasetId;
    await h.state.projects.switchProject('workflow-b');
    assert.equal(h.api.results.snapshot().entries.length, 0);
    await assert.rejects(h.api.results.page(previousDataset, { offset: 0, limit: 1 }), /dataset|project/i);
    h.open('file:///workflow-b/model.pies', 'y=9');
    assert.equal((await h.solve()).result.success, true);
    await h.state.projects.switchProject(previousProject);
    assert.ok(h.api.results.snapshot().entries.some(item => item.result.datasetId === previousDataset));
    await assert.rejects(h.api.results.page(baselineId, { offset: 0, limit: 1 }), /dataset|project/i);
});
