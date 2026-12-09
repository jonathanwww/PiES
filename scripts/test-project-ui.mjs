import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const URI = require('@theia/core/lib/common/uri').default;
const { SessionState } = require('../theia-extension/lib/browser/state/session.js');
const compiled = readFileSync(
    new URL('../theia-extension/lib/browser/pies-project-contribution.js', import.meta.url),
    'utf8',
);
class DisposableCollection {
    push() {}
    dispose() {}
}
const replacements = {
    '@theia/core/shared/inversify': {
        inject: () => () => {},
        injectable: () => (target) => target,
    },
    '@theia/core/lib/common': { DisposableCollection },
    '@theia/core/lib/browser': {},
    '@theia/editor/lib/browser': {},
    '@theia/core/lib/common/resource': {},
    '@theia/core/lib/common/quick-pick-service': {},
    '@theia/filesystem/lib/browser/file-dialog/file-dialog-service': {},
    '@theia/filesystem/lib/browser/file-service': {},
    '@theia/workspace/lib/browser/workspace-service': {},
    '../common/pies-protocol': {},
    './pies-state': {},
};
const exports = {};
vm.runInNewContext(compiled, {
    exports,
    require: (name) => (Object.hasOwn(replacements, name) ? replacements[name] : require(name)),
    Error,
    Date,
    Math,
    Promise,
    Set,
    encodeURIComponent,
});
const { PiesProjectContribution } = exports;
function fixture() {
    const host = new PiesProjectContribution();
    const buffers = new Map();
    const messages = [];
    const editors = [];
    host.resources = {
        add(uri, text) {
            buffers.set(uri.toString(), text);
            return { dispose() {} };
        },
        resolve(uri) {
            if (!buffers.has(uri.toString())) {
                throw Error('Missing buffer');
            }
            return { readContents: async () => buffers.get(uri.toString()), dispose() {} };
        },
    };
    host.state = {
        session: new SessionState(() => host.service, () => ({ requestWorkspaceTrust: async () => true }), () => {}),
        worksheet: {
            async analyzeActive() {},
            setProjectDocumentFilter(predicate) {
                this.acceptsDocument = predicate;
            },
        },
        results: { setResultExporter() {} },
        projects: {
            projectManifest(name, documents) {
                return { name, projectId: host.state.session.projectId, documents, results: [] };
            },
            async switchProject(id) {
                assert.equal(host.state.session.busy, 'project');
                host.state.session.resetForProject(id);
            },
        },
        onDidChange: () => ({ dispose() {} }),
    };
    host.state.session.resetForProject('archive-id');
    host.editors = {
        async open(uri) {
            editors.push(uri.toString());
            return { editor: { setLanguage() {} } };
        },
    };
    host.workspace = { roots: Promise.resolve([]), onWorkspaceChanged: () => ({ dispose() {} }) };
    host.messages = {
        info(message) {
            messages.push(message);
        },
        error(message) {
            messages.push(message);
        },
    };
    host.dialogs = {
        showSaveDialog: async () => new URI('file:///tmp/project.pies-project'),
        showOpenDialog: async () => new URI('file:///tmp/project.pies-project'),
    };
    host.service = {};
    host.imported = true;
    return { host, buffers, messages, editors };
}

test('saving a closed imported worksheet reads its saved resource, not old archive text', async () => {
    const { host, buffers } = fixture();
    const uri = 'pies-project:/archive-id/0/system.pies';
    host.importedDocuments = [{ uri, version: 0, text: 'x = 1' }];
    buffers.set(uri, 'x = 25');
    let saved;
    host.service.saveProject = async (_path, manifest) => {
        assert.equal(host.state.session.busy, 'project');
        saved = manifest;
    };
    await host.save();
    assert.equal(saved.documents[0].text, 'x = 25');
    assert.equal(host.importedDocuments[0].text, 'x = 25');
    assert.equal(host.state.session.busy, undefined);
});

test('new imported worksheets are registered in archive membership and survive saving', async () => {
    const { host, buffers, editors } = fixture();
    assert.equal(await host.openTextIfImported('worksheet.pies', 'x = 9', true), true);
    assert.equal(await host.openTextIfImported('worksheet.pies', 'x = 11', true), true);
    assert.equal(host.importedDocuments.length, 2);
    assert.match(host.importedDocuments[0].uri, /^pies-project:\/archive-id\//);
    assert.match(host.importedDocuments[1].uri, /worksheet-2\.pies$/);
    assert.equal(editors.length, 2);
    let saved;
    host.service.saveProject = async (_path, manifest) => {
        saved = manifest;
    };
    await host.save();
    assert.equal(saved.documents.length, 2);
    assert.equal(saved.documents[1].text, 'x = 11');
    assert.equal(buffers.size, 2);
});

test('save and export reject a project switch while their destination dialog is open', async () => {
    const { host } = fixture();
    let resolveDialog;
    host.dialogs.showSaveDialog = () =>
        new Promise((resolve) => {
            resolveDialog = resolve;
        });
    const pending = host.save();
    await new Promise(setImmediate);
    host.state.session.resetForProject('different-project');
    resolveDialog(new URI('file:///tmp/project.pies-project'));
    await assert.rejects(pending, /active project changed/);
    let exported = false;
    host.service.exportResult = async () => {
        exported = true;
    };
    const pendingExport = host.exportResult({
        name: 'Old run',
        result: { datasetId: 'old', rowCount: 1 },
    });
    await new Promise(setImmediate);
    host.state.session.resetForProject('third-project');
    resolveDialog(new URI('file:///tmp/results.csv'));
    await assert.rejects(pendingExport, /active project changed/);
    assert.equal(exported, false);
});

test('project loading reserves the host until sources and editor have switched, without executing Python', async () => {
    const { host, editors } = fixture();
    const manifest = {
        projectId: 'loaded-project',
        documents: [
            { uri: 'pies-project:/loaded-project/0/model.pies', text: 'x = 1', version: 0 },
        ],
    };
    host.service.loadProject = async () => {
        assert.equal(host.state.session.busy, 'project');
        return manifest;
    };
    await host.open();
    assert.equal(host.state.session.projectId, 'loaded-project');
    assert.deepEqual(editors, [manifest.documents[0].uri]);
    assert.equal(host.state.session.busy, undefined);
});

test('CSV export passes selected columns and reports the backend streamed row count', async () => {
    const { host, messages } = fixture();
    let request;
    host.service.exportResult = async (...args) => {
        assert.equal(host.state.session.busy, 'project');
        request = args;
        return { rowCount: 12345 };
    };
    await host.exportResult({ name: 'Sweep', result: { datasetId: 'data', rowCount: 1 } }, [
        'pressure',
    ]);
    assert.equal(request[0], 'data');
    assert.deepEqual(request[2], ['pressure']);
    assert.match(messages[0], /12,345 rows/);
});

test('project document filter follows imported membership and workspace roots without losing untitled worksheets', async () => {
    const { host } = fixture();
    host.workspace.roots = Promise.resolve([{ resource: new URI('file:///workspace/one') }]);
    await host.onStart();
    const accepts = (uri) => host.state.worksheet.acceptsDocument(uri);
    assert.equal(accepts('file:///workspace/one/model.pies'), true);
    assert.equal(accepts('file:///workspace/one/sub/model.pies'), true);
    assert.equal(
        accepts('file:///workspace/one-other/model.pies'),
        false,
        'folder prefixes must not admit sibling projects',
    );
    assert.equal(accepts('file:///workspace/two/model.pies'), false);
    assert.equal(accepts('untitled:new-worksheet.pies'), true);
    assert.equal(accepts('pies-project:/old/0/model.pies'), false);
    host.imported = true;
    host.importedDocuments = [
        { uri: 'pies-project:/archive-id/0/model.pies', text: 'x = 1', version: 0 },
    ];
    assert.equal(accepts('pies-project:/archive-id/0/model.pies'), true);
    assert.equal(accepts('pies-project:/archive-id/unregistered.pies'), false);
    assert.equal(accepts('file:///workspace/one/model.pies'), false);
    await host.openTextIfImported('new.pies', 'y = 2', true);
    assert.equal(accepts(host.importedDocuments[1].uri), true);
    await host.useWorkspace();
    assert.equal(accepts('pies-project:/archive-id/0/model.pies'), false);
    assert.equal(accepts('file:///workspace/one/model.pies'), true);
});


for (const action of ['save', 'open', 'exportResult', 'openWorksheet']) {
    test(`${action} rejects a deferred dialog from an earlier visit to the same project`, async () => {
        const { host, editors } = fixture();
        const uri = 'pies-project:/archive-id/0/model.pies';
        host.importedDocuments = [{ uri, version: 0, text: 'x = 1' }];
        host.resources.add(new URI(uri), 'x = 1');
        let resolveDialog;
        const dialog = () => new Promise(resolve => { resolveDialog = resolve; });
        host.dialogs.showSaveDialog = dialog;
        host.dialogs.showOpenDialog = dialog;
        host.quickPick = { show: dialog };
        const sideEffects = [];
        host.service.saveProject = async () => { sideEffects.push('save'); };
        host.service.loadProject = async () => { sideEffects.push('load'); return { projectId: 'loaded', documents: [] }; };
        host.service.exportResult = async () => { sideEffects.push('export'); return { rowCount: 1 }; };
        const pending = action === 'exportResult'
            ? host.exportResult({ name: 'Original run', result: { datasetId: 'same-id', rowCount: 1 } })
            : host[action]();
        await new Promise(setImmediate);
        assert.equal(typeof resolveDialog, 'function', 'The action must actually be waiting on its dialog');
        await host.state.session.withProjectOperation(() => host.state.projects.switchProject('project-b'));
        await host.state.session.withProjectOperation(() => host.state.projects.switchProject('archive-id'));
        assert.equal(host.state.session.projectId, 'archive-id', 'The textual ID alone would pass the old guard');
        resolveDialog(action === 'openWorksheet' ? { document: host.importedDocuments[0] } : new URI('file:///tmp/chosen.pies-project'));
        await assert.rejects(pending, /active project changed/);
        assert.deepEqual(sideEffects, [], 'An obsolete dialog must not start filesystem or backend work');
        assert.deepEqual(editors, [], 'An obsolete picker must not change the active editor');
        assert.equal(host.state.session.busy, undefined);
    });
}
