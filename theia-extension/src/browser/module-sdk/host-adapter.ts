import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { PiesState } from '../pies-state';
import { PIES_MODULE_API_VERSION, PiesModuleApi, AnalysisSnapshot, DocumentSnapshot, JobsSnapshot, OutputSnapshot, PythonSnapshot, ResultsSnapshot } from './api';
import { assertRevision, immutable, SnapshotChannel } from './snapshots';

/** The only module-facing layer that knows the application coordinator. */
@injectable()
export class PiesModuleHostAdapter implements PiesModuleApi {
    @inject(PiesState) protected readonly state!: PiesState;
    readonly version = PIES_MODULE_API_VERSION;
    readonly documents = Object.assign(new SnapshotChannel<DocumentSnapshot>({ name: 'No equation document', projectId: '' }), {
        read: async (expected: Parameters<PiesModuleApi['documents']['read']>[0]) => {
            assertRevision(this.state.activeDocument, expected);
            const request = this.state.activeRequest;
            if (!request) { throw new Error('Open a worksheet to read its equations.'); }
            return immutable(request);
        },
        replaceText: async (text: string, expected: Parameters<PiesModuleApi['documents']['replaceText']>[1]) => {
            assertRevision(this.state.activeDocument, expected);
            await this.state.replaceDocumentText(text, expected);
        }
    });
    readonly analysis = new SnapshotChannel<AnalysisSnapshot>({ current: false, checking: false });
    readonly objects = Object.assign(new SnapshotChannel({ revision: 0 }), {
        metadata: (kind: Parameters<PiesModuleApi['objects']['metadata']>[0], name: string) => immutable(this.state.objectMetadata(kind, name)),
        update: async (...[kind, names, patch, expected]: Parameters<PiesModuleApi['objects']['update']>) => {
            assertRevision(this.state.activeDocument, expected);
            this.state.updateObjects(kind, [...names], patch);
        }
    });
    readonly jobs = Object.assign(new SnapshotChannel<JobsSnapshot>({ error: '' }), {
        solve: async (expected: Parameters<PiesModuleApi['jobs']['solve']>[0]) => { assertRevision(this.state.activeDocument, expected); await this.state.solve(expected); },
        cancel: () => this.state.cancel()
    });
    readonly results = Object.assign(new SnapshotChannel<ResultsSnapshot>({ revision: 0, entries: [], stale: false }), {
        page: async (...[datasetId, query]: Parameters<PiesModuleApi['results']['page']>) => immutable(await this.state.resultPage(datasetId, { ...query, columns: query.columns ? [...query.columns] : undefined })),
        select: (id: string) => this.state.selectResult(id),
        rename: async (id: string, name: string) => { await this.state.renameResult(id, name); },
        delete: async (id: string) => { await this.state.deleteResult(id); },
        columns: (id: string) => Object.freeze([...this.state.resultColumns(id)]),
        setColumns: (id: string, columns: readonly string[]) => this.state.setResultColumns(id, [...columns]),
        reuse: async (id: string, row: number, expected: Parameters<PiesModuleApi['results']['reuse']>[2]) => { assertRevision(this.state.activeDocument, expected); await this.state.reuseResultGuesses(id, row, expected); },
        export: async (id: string, columns?: readonly string[]) => { await this.state.exportResultCsv(id, columns ? [...columns] : undefined); }
    });
    readonly python = Object.assign(new SnapshotChannel<PythonSnapshot>({ namespace: '', script: '', symbols: [], pendingDocumentChange: false }), {
        code: (kind: 'namespace' | 'script') => kind === 'namespace' ? this.state.namespaceCode : this.state.scriptCode,
        setCode: (kind: 'namespace' | 'script', code: string) => {
            if (kind === 'namespace') { this.state.setNamespaceCode(code); } else { this.state.setScriptCode(code); }
            this.refresh();
        },
        execute: async (kind: 'namespace' | 'script', expected?: Parameters<PiesModuleApi['python']['execute']>[1]) => {
            if (expected) { assertRevision(this.state.activeDocument, expected); }
            await (kind === 'namespace' ? this.state.updateNamespace(expected) : this.state.runScript(expected));
        }
    });
    readonly output = Object.assign(new SnapshotChannel<OutputSnapshot>({ latest: '', entries: [] }), { clear: () => this.state.clearOutput() });
    protected readonly lastKeys = new Map<string, unknown[]>();
    protected subscription?: { dispose(): void };

    @postConstruct()
    protected initialize(): void { this.refresh(); this.subscription = this.state.onDidChange(() => this.refresh()); }

    protected publish<T>(name: string, channel: SnapshotChannel<T>, keys: unknown[], value: () => T): void {
        const previous = this.lastKeys.get(name);
        if (previous && previous.length === keys.length && previous.every((item, index) => Object.is(item, keys[index]))) { return; }
        this.lastKeys.set(name, keys);
        channel.publish(value());
    }

    protected refresh(): void {
        const state = this.state;
        const active = state.activeDocument;
        this.publish('documents', this.documents, [active?.uri, active?.version, state.documentName, state.projectId], () => ({ active, name: state.documentName, projectId: state.projectId }));
        this.publish('analysis', this.analysis, [state.analysis, state.analysisCurrent, state.analyzing], () => ({ value: state.analysis, current: state.analysisCurrent, checking: state.analyzing }));
        this.publish('objects', this.objects, [active?.uri, state.objectRevision], () => ({ revision: state.objectRevision }));
        this.publish('jobs', this.jobs, [state.busy, state.error, state.progress], () => ({ busy: state.busy, error: state.error, progress: state.progress }));
        // Entries contain bounded previews and metadata, never the full dataset.
        const resultKeys = state.history.flatMap(entry => [entry.id, entry.name, entry.result, entry.result.rowCount, entry.result.elapsedMs]);
        this.publish('results', this.results, [...resultKeys, state.selectedResultId, state.resultsStale, state.resultRevision], () => ({ revision: state.resultRevision, entries: state.history, current: state.currentResult, stale: state.resultsStale }));
        this.publish('python', this.python, [state.namespaceCode, state.scriptCode, state.appliedNamespaceCode, state.symbols, state.pendingDocumentChange], () => ({ namespace: state.namespaceCode, script: state.scriptCode, appliedNamespace: state.appliedNamespaceCode, symbols: state.symbols, pendingDocumentChange: !!state.pendingDocumentChange }));
        this.publish('output', this.output, [state.output, state.logs], () => ({ latest: state.output, entries: state.logs }));
    }

    dispose(): void {
        this.subscription?.dispose();
        for (const source of [this.documents, this.analysis, this.objects, this.jobs, this.results, this.python, this.output]) { source.dispose(); }
    }
}
