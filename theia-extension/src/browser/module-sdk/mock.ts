import type { AnalysisSnapshot, DocumentSnapshot, JobsSnapshot, ObjectPatch, OutputSnapshot, PiesModuleApi, PythonSnapshot, ResultsSnapshot } from './api';
import type { ObjectKind, ResultPage } from '../../common/pies-protocol';
import { PIES_MODULE_API_VERSION } from './api';
import { assertRevision, immutable, SnapshotChannel } from './snapshots';
import { resultRowOrder } from '../pies-results-model';

export interface MockSeed {
    documents?: DocumentSnapshot;
    analysis?: AnalysisSnapshot;
    results?: Omit<ResultsSnapshot, 'revision'> & { revision?: number };
    jobs?: JobsSnapshot;
    python?: PythonSnapshot;
    output?: OutputSnapshot;
    /** Complete test datasets live in the fake engine, not in panel snapshots. */
    datasets?: Record<string, Record<string, number | string>[]>;
}

/** Headless test host: no DOM, Theia container, Python process or filesystem required. */
export function createMockPiesApi(seed: MockSeed = {}): {
    api: PiesModuleApi;
    channels: { documents: SnapshotChannel<DocumentSnapshot>; analysis: SnapshotChannel<AnalysisSnapshot>; jobs: SnapshotChannel<JobsSnapshot>; results: SnapshotChannel<ResultsSnapshot>; python: SnapshotChannel<PythonSnapshot>; output: SnapshotChannel<OutputSnapshot> };
    calls: { method: string; args: unknown[] }[];
} {
    const documents = new SnapshotChannel(seed.documents || { name: 'No equation document', projectId: 'mock' });
    const analysis = new SnapshotChannel(seed.analysis || { current: false, checking: false });
    const jobs = new SnapshotChannel(seed.jobs || { error: '' });
    const results = new SnapshotChannel<ResultsSnapshot>({ revision: 0, entries: [], stale: false, ...seed.results });
    const python = new SnapshotChannel(seed.python || { namespace: '', script: '', symbols: [], pendingDocumentChange: false });
    const output = new SnapshotChannel(seed.output || { latest: '', entries: [] });
    const objects = new SnapshotChannel({ revision: 0 });
    const metadata: Record<ObjectKind, Record<string, ObjectPatch>> = { variables: {}, parameters: {}, functions: {} };
    const preferences = new Map<string, string[]>();
    const calls: { method: string; args: unknown[] }[] = [];
    const record = (method: string, ...args: unknown[]): void => { calls.push({ method, args }); };
    const publishResults = (snapshot: ResultsSnapshot): void => results.publish(snapshot);
    const api: PiesModuleApi = {
        version: PIES_MODULE_API_VERSION,
        documents: Object.assign(documents, {
            read: async (expected: Parameters<PiesModuleApi['documents']['read']>[0]) => { assertRevision(documents.snapshot().active, expected); return immutable({ ...expected, text: '' }); },
            replaceText: async (text: string, expected: Parameters<PiesModuleApi['documents']['replaceText']>[1]) => {
                assertRevision(documents.snapshot().active, expected);
                record('documents.replaceText', text, expected);
                documents.publish({ ...structuredClone(documents.snapshot()), active: { ...expected, version: expected.version + 1 } });
            }
        }), analysis,
        objects: Object.assign(objects, {
            metadata: (kind: ObjectKind, name: string) => immutable(metadata[kind][name] || {}),
            update: async (...[kind, names, patch, expected]: Parameters<PiesModuleApi['objects']['update']>) => {
                assertRevision(documents.snapshot().active, expected);
                record('objects.update', kind, names, patch, expected);
                for (const name of names) { metadata[kind][name] = { ...metadata[kind][name], ...patch }; }
                objects.publish({ revision: objects.snapshot().revision + 1 });
            }
        }),
        jobs: Object.assign(jobs, {
            solve: async (expected: Parameters<PiesModuleApi['jobs']['solve']>[0]) => { assertRevision(documents.snapshot().active, expected); record('jobs.solve', expected); },
            cancel: async () => { record('jobs.cancel'); jobs.publish({ error: '' }); }
        }),
        results: Object.assign(results, {
            page: async (datasetId: string, query: Parameters<PiesModuleApi['results']['page']>[1]) => {
                record('results.page', datasetId, query);
                const entry = results.snapshot().entries.find(item => item.result.datasetId === datasetId);
                if (!entry) { throw new Error(`Unknown dataset: ${datasetId}`); }
                const rows = seed.datasets?.[datasetId] || entry.result.rows;
                const offset = Math.max(0, Math.trunc(query.offset));
                const limit = Math.min(500, Math.max(1, Math.trunc(query.limit)));
                const columns = query.columns ? query.columns.filter(column => entry.result.columns.includes(column)) : [...entry.result.columns];
                const indices = resultRowOrder(rows, query.sort).slice(offset, offset + limit);
                return immutable<ResultPage>({ datasetId, offset, columns, rowCount: rows.length, indices, rows: indices.map(index => Object.fromEntries(columns.map(column => [column, rows[index][column]]))) });
            },
            select: (id: string) => {
                const snapshot = structuredClone(results.snapshot()) as ResultsSnapshot;
                snapshot.current = snapshot.entries.find(entry => entry.id === id);
                publishResults(snapshot);
            },
            rename: async (id: string, name: string) => {
                const snapshot = structuredClone(results.snapshot()) as ResultsSnapshot;
                if (snapshot.entries.some(entry => entry.id !== id && entry.name === name)) { throw new Error('A result with that name already exists.'); }
                const entry = snapshot.entries.find(item => item.id === id);
                if (entry) { entry.name = name; }
                if (snapshot.current?.id === id) { snapshot.current = entry; }
                record('results.rename', id, name); publishResults(snapshot);
            },
            delete: async (id: string) => {
                const snapshot = structuredClone(results.snapshot()) as ResultsSnapshot;
                snapshot.entries = snapshot.entries.filter(entry => entry.id !== id);
                if (snapshot.current?.id === id) { snapshot.current = snapshot.entries[0]; }
                record('results.delete', id); publishResults(snapshot);
            },
            columns: (id: string) => Object.freeze([...(preferences.get(id) || results.snapshot().entries.find(entry => entry.id === id)?.result.columns || [])]),
            setColumns: async (id: string, columns: readonly string[]) => { preferences.set(id, [...columns]); record('results.setColumns', id, columns); },
            reuse: async (id: string, row: number, expected: Parameters<PiesModuleApi['results']['reuse']>[2]) => { assertRevision(documents.snapshot().active, expected); record('results.reuse', id, row, expected); },
            export: async (id: string, columns?: readonly string[]) => { record('results.export', id, columns); }
        }),
        python: Object.assign(python, {
            code: (kind: 'namespace' | 'script') => python.snapshot()[kind],
            setCode: (kind: 'namespace' | 'script', code: string) => python.publish({ ...structuredClone(python.snapshot()), [kind]: code } as PythonSnapshot),
            execute: async (kind: 'namespace' | 'script', expected?: Parameters<PiesModuleApi['python']['execute']>[1]) => { if (expected) { assertRevision(documents.snapshot().active, expected); } record('python.execute', kind, expected); }
        }),
        output: Object.assign(output, { clear: () => { output.publish({ latest: '', entries: [] }); } })
    };
    return { api, channels: { documents, analysis, jobs, results, python, output }, calls };
}
