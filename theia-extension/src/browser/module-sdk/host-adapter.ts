import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { PiesState } from '../pies-state';
import {
    PIES_MODULE_API_VERSION,
    PiesModuleApi,
    AnalysisSnapshot,
    DocumentSnapshot,
    JobsSnapshot,
    OutputSnapshot,
    PythonSnapshot,
    ResultsSnapshot,
} from './api';
import { assertRevision, immutable, SnapshotChannel } from './snapshots';

/** The only module-facing layer that knows the application coordinator. */
@injectable()
export class PiesModuleHostAdapter implements PiesModuleApi {
    @inject(PiesState) protected readonly state!: PiesState;
    readonly version = PIES_MODULE_API_VERSION;
    readonly documents = Object.assign(
        new SnapshotChannel<DocumentSnapshot>({ name: 'No equation document', projectId: '' }),
        {
            read: async (expected: Parameters<PiesModuleApi['documents']['read']>[0]) => {
                assertRevision(this.state.documents.activeDocument, expected);
                const request = this.state.worksheet.captureRequest();
                if (!request) {
                    throw new Error('Open a worksheet to read its equations.');
                }
                return immutable(request);
            },
            replaceText: async (
                text: string,
                expected: Parameters<PiesModuleApi['documents']['replaceText']>[1],
            ) => {
                assertRevision(this.state.documents.activeDocument, expected);
                await this.state.worksheet.replaceDocumentText(text, expected);
            },
        },
    );
    readonly analysis = new SnapshotChannel<AnalysisSnapshot>({ current: false, checking: false });
    readonly objects = Object.assign(new SnapshotChannel({ revision: 0 }), {
        metadata: (kind: Parameters<PiesModuleApi['objects']['metadata']>[0], name: string) =>
            immutable(this.state.worksheet.objectMetadata(kind, name)),
        update: async (
            ...[kind, names, patch, expected]: Parameters<PiesModuleApi['objects']['update']>
        ) => {
            assertRevision(this.state.documents.activeDocument, expected);
            this.state.worksheet.updateObjects(kind, [...names], patch);
        },
    });
    readonly jobs = Object.assign(new SnapshotChannel<JobsSnapshot>({ error: '' }), {
        solve: async (expected: Parameters<PiesModuleApi['jobs']['solve']>[0]) => {
            assertRevision(this.state.documents.activeDocument, expected);
            await this.state.jobs.solve(expected);
        },
        cancel: () => this.state.jobs.cancel(),
    });
    readonly results = Object.assign(
        new SnapshotChannel<ResultsSnapshot>({ revision: 0, entries: [], stale: false }),
        {
            page: async (...[datasetId, query]: Parameters<PiesModuleApi['results']['page']>) =>
                immutable(
                    await this.state.results.resultPage(datasetId, {
                        ...query,
                        columns: query.columns ? [...query.columns] : undefined,
                    }),
                ),
            select: (id: string) => this.state.results.selectResult(id),
            rename: async (id: string, name: string) => {
                await this.state.results.renameResult(id, name);
            },
            delete: async (id: string) => {
                await this.state.results.deleteResult(id);
            },
            columns: (id: string) => Object.freeze([...this.state.results.resultColumns(id)]),
            setColumns: (id: string, columns: readonly string[]) =>
                this.state.results.setResultColumns(id, [...columns]),
            reuse: async (
                id: string,
                row: number,
                expected: Parameters<PiesModuleApi['results']['reuse']>[2],
            ) => {
                assertRevision(this.state.documents.activeDocument, expected);
                await this.state.results.reuseResultGuesses(id, row, expected);
            },
            export: async (id: string, columns?: readonly string[]) => {
                await this.state.results.exportResultCsv(id, columns ? [...columns] : undefined);
            },
        },
    );
    readonly python = Object.assign(
        new SnapshotChannel<PythonSnapshot>({
            namespace: '',
            script: '',
            symbols: [],
            pendingDocumentChange: false,
        }),
        {
            code: (kind: 'namespace' | 'script') =>
                kind === 'namespace'
                    ? this.state.python.namespaceCode
                    : this.state.python.scriptCode,
            setCode: (kind: 'namespace' | 'script', code: string) => {
                if (kind === 'namespace') {
                    this.state.python.setNamespaceCode(code);
                } else {
                    this.state.python.setScriptCode(code);
                }
                this.refresh();
            },
            execute: async (
                kind: 'namespace' | 'script',
                expected?: Parameters<PiesModuleApi['python']['execute']>[1],
            ) => {
                if (expected) {
                    assertRevision(this.state.documents.activeDocument, expected);
                }
                await (kind === 'namespace'
                    ? this.state.python.updateNamespace(expected)
                    : this.state.python.runScript(expected));
            },
        },
    );
    readonly output = Object.assign(
        new SnapshotChannel<OutputSnapshot>({ latest: '', entries: [] }),
        { clear: () => this.state.session.clearOutput() },
    );
    protected readonly lastKeys = new Map<string, unknown[]>();
    protected subscription?: { dispose(): void };

    @postConstruct()
    protected initialize(): void {
        this.refresh();
        this.subscription = this.state.onDidChange(() => this.refresh());
    }

    protected publish<T>(
        name: string,
        channel: SnapshotChannel<T>,
        keys: unknown[],
        value: () => T,
    ): void {
        const previous = this.lastKeys.get(name);
        if (
            previous &&
            previous.length === keys.length &&
            previous.every((item, index) => Object.is(item, keys[index]))
        ) {
            return;
        }
        this.lastKeys.set(name, keys);
        channel.publish(value());
    }

    protected refresh(): void {
        const state = this.state;
        const active = state.documents.activeDocument;
        this.publish(
            'documents',
            this.documents,
            [active?.uri, active?.version, state.documents.documentName, state.session.projectId],
            () => ({
                active,
                name: state.documents.documentName,
                projectId: state.session.projectId,
            }),
        );
        this.publish(
            'analysis',
            this.analysis,
            [state.analysis.analysis, state.worksheet.analysisCurrent, state.analysis.analyzing],
            () => ({
                value: state.analysis.analysis,
                current: state.worksheet.analysisCurrent,
                checking: state.analysis.analyzing,
            }),
        );
        this.publish('objects', this.objects, [active?.uri, state.objects.objectRevision], () => ({
            revision: state.objects.objectRevision,
        }));
        this.publish(
            'jobs',
            this.jobs,
            [state.session.busy, state.session.error, state.jobs.progress],
            () => ({
                busy: state.session.busy,
                error: state.session.error,
                progress: state.jobs.progress,
            }),
        );
        // Entries contain bounded previews and metadata, never the full dataset.
        const resultKeys = state.results.history.flatMap((entry) => [
            entry.id,
            entry.name,
            entry.result,
            entry.result.rowCount,
            entry.result.elapsedMs,
        ]);
        this.publish(
            'results',
            this.results,
            [
                ...resultKeys,
                state.results.selectedResultId,
                state.results.resultsStale,
                state.results.resultRevision,
            ],
            () => ({
                revision: state.results.resultRevision,
                entries: state.results.history,
                current: state.results.currentResult,
                stale: state.results.resultsStale,
            }),
        );
        this.publish(
            'python',
            this.python,
            [
                state.python.namespaceCode,
                state.python.scriptCode,
                state.python.appliedNamespaceCode,
                state.python.symbols,
                state.documents.pendingDocumentChange,
            ],
            () => ({
                namespace: state.python.namespaceCode,
                script: state.python.scriptCode,
                appliedNamespace: state.python.appliedNamespaceCode,
                symbols: state.python.symbols,
                pendingDocumentChange: !!state.documents.pendingDocumentChange,
            }),
        );
        this.publish('output', this.output, [state.session.output, state.session.logs], () => ({
            latest: state.session.output,
            entries: state.session.logs,
        }));
    }

    dispose(): void {
        this.subscription?.dispose();
        for (const source of [
            this.documents,
            this.analysis,
            this.objects,
            this.jobs,
            this.results,
            this.python,
            this.output,
        ]) {
            source.dispose();
        }
    }
}
