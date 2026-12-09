import type {
    Analysis,
    AnalyzeRequest,
    ObjectKind,
    SolveResult,
    VariableInfo,
    SolveProgress,
    ResultPage,
} from '../../common/pies-protocol';

/** Public module contract. Increment the major version for incompatible changes. */
export const PIES_MODULE_API_VERSION = 1;
export const PiesModuleApi = Symbol('PiesModuleApi');
export type Immutable<T> = T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? { readonly [K in keyof T]: Immutable<T[K]> }
      : T;
export interface Subscription {
    dispose(): void;
}
export interface SnapshotSource<T> {
    /** Stable, immutable value until this source changes. */
    snapshot(): Immutable<T>;
    subscribe(listener: () => void): Subscription;
}
export interface DocumentRevision {
    projectId: string;
    uri: string;
    version: number;
    syntax?: 'pies' | 'python';
}
export interface DocumentSnapshot {
    active?: DocumentRevision;
    name: string;
    projectId: string;
}
export interface AnalysisSnapshot {
    value?: Analysis;
    current: boolean;
    checking: boolean;
}
export interface ResultEntry {
    id: string;
    name: string;
    created: number;
    result: SolveResult;
    configuration: number;
}
export interface ResultsSnapshot {
    revision: number;
    entries: ResultEntry[];
    current?: ResultEntry;
    stale: boolean;
}
export interface JobsSnapshot {
    busy?: 'solve' | 'namespace' | 'script' | 'project';
    error: string;
    progress?: SolveProgress;
}
export interface PythonSnapshot {
    namespace: string;
    script: string;
    appliedNamespace?: string;
    symbols: { name: string; kind: string; signature?: string }[];
    pendingDocumentChange: boolean;
}
export interface OutputSnapshot {
    latest: string;
    entries: { id: number; time: number; title: string; text: string; error: boolean }[];
}
export interface ResultQuery {
    offset: number;
    limit: number;
    columns?: readonly string[];
    sort?: { column: string; direction: 'ascending' | 'descending' };
}
export type ObjectPatch = Pick<Partial<VariableInfo>, 'initial' | 'lower' | 'upper' | 'unit'>;

export interface PiesModuleApi {
    readonly version: typeof PIES_MODULE_API_VERSION;
    readonly documents: SnapshotSource<DocumentSnapshot> & {
        read(expected: DocumentRevision): Promise<Immutable<AnalyzeRequest>>;
        replaceText(text: string, expected: DocumentRevision): Promise<void>;
    };
    readonly analysis: SnapshotSource<AnalysisSnapshot>;
    readonly objects: SnapshotSource<{ revision: number }> & {
        metadata(kind: ObjectKind, name: string): Immutable<ObjectPatch>;
        update(
            kind: ObjectKind,
            names: readonly string[],
            patch: ObjectPatch,
            expected: DocumentRevision,
        ): Promise<void>;
    };
    readonly jobs: SnapshotSource<JobsSnapshot> & {
        solve(expected: DocumentRevision): Promise<void>;
        cancel(): Promise<void>;
    };
    readonly results: SnapshotSource<ResultsSnapshot> & {
        page(datasetId: string, query: ResultQuery): Promise<Immutable<ResultPage>>;
        select(id: string): void;
        rename(id: string, name: string): Promise<void>;
        delete(id: string): Promise<void>;
        columns(id: string): readonly string[];
        setColumns(id: string, columns: readonly string[]): Promise<void>;
        reuse(id: string, row: number, expected: DocumentRevision): Promise<void>;
        export(id: string, columns?: readonly string[]): Promise<void>;
    };
    readonly python: SnapshotSource<PythonSnapshot> & {
        code(kind: 'namespace' | 'script'): string;
        setCode(kind: 'namespace' | 'script', code: string): void;
        execute(kind: 'namespace' | 'script', expected?: DocumentRevision): Promise<void>;
    };
    readonly output: SnapshotSource<OutputSnapshot> & { clear(): void };
}
