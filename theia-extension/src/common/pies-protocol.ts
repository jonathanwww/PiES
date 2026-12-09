export const PIES_API_VERSION = 1;
export const PIES_SERVICE_PATH = '/services/pies';
export const PiesService = Symbol('PiesService');

export interface SourceRange {
    start: { line: number; character: number };
    end: { line: number; character: number };
}
export interface Diagnostic {
    range: SourceRange;
    severity: 'error' | 'warning' | 'information';
    message: string;
    code?: string;
}
export interface VariableInfo {
    name: string;
    initial: number;
    lower?: number | null;
    upper?: number | null;
    unit?: string;
}
export type ObjectKind = 'variables' | 'parameters' | 'functions';
export interface UnitMetadata {
    unit?: string;
}
export interface FunctionInfo extends UnitMetadata {
    name: string;
    signature?: string;
}
export interface EquationInfo {
    id: string;
    text: string;
    range: SourceRange;
    variables: string[];
}
export interface Analysis {
    uri: string;
    version: number;
    diagnostics: Diagnostic[];
    variables: VariableInfo[];
    parameters: { name: string; expression: string; range: SourceRange; unit?: string }[];
    functions: string[];
    functionDetails?: FunctionInfo[];
    equations: EquationInfo[];
    structural: { equations: number; unknowns: number; matched: number; status: string };
    sweep?: { count: number | null; exact: boolean; reason?: string };
    timing: { totalMs: number; parseMs: number; cachedStatements: number; statements: number };
}
export interface AnalyzeRequest {
    projectId?: string;
    uri: string;
    version: number;
    text: string;
    syntax?: 'pies' | 'python';
    variables?: Record<string, Partial<VariableInfo>>;
    parameters?: Record<string, UnitMetadata>;
    functions?: Record<string, UnitMetadata>;
}
export interface SolveRequest extends AnalyzeRequest {
    method?: 'least_squares' | 'newton';
    tolerance?: number;
    maxIterations?: number;
    blockSolving?: boolean;
    jobId?: string;
    configuration?: number;
}
export interface RowOutcome {
    status: 'valid' | 'failed' | 'unverified';
    residualNorm?: number;
    message?: string;
}
export interface SolveResult {
    datasetId?: string;
    rowCount?: number;
    blocks?: SolveBlock[];
    failedBlock?: string;
    uri: string;
    version: number;
    columns: string[];
    rows: Record<string, number | string>[];
    rowOutcomes?: RowOutcome[];
    /** Changes when existing rows are replaced, not when live rows append. */
    contentRevision?: number;
    success: boolean;
    message: string;
    residualNorm: number;
    elapsedMs: number;
    output?: string;
}
export interface ExecutionResult {
    output: string;
    symbols: { name: string; kind: string; signature?: string }[];
    error?: string;
    variables?: Record<string, Partial<VariableInfo>>;
    parameters?: Record<string, UnitMetadata>;
    functions?: Record<string, UnitMetadata>;
    /** Script-produced text; version is the source version, not the new one. */
    document?: { uri: string; version: number; text: string; syntax?: 'pies' | 'python' };
    results?: ResultHistoryEntry[];
}
export interface ResultHistoryEntry {
    projectId?: string;
    visibleColumns?: string[];
    id: string;
    name: string;
    created: number;
    result: SolveResult;
    configuration?: number;
}
export interface PiesService {
    analyze(request: AnalyzeRequest): Promise<Analysis>;
    solve(request: SolveRequest): Promise<SolveResult>;
    cancel(): Promise<void>;
    updateNamespace(code: string): Promise<ExecutionResult>;
    runScript(
        code: string,
        document?: AnalyzeRequest,
        results?: ResultHistoryEntry[],
    ): Promise<ExecutionResult>;
    health(): Promise<{ python: string; ready: boolean }>;
    selectProject(projectId: string): Promise<ResultHistoryEntry[]>;
    previewSweep(
        request: AnalyzeRequest,
    ): Promise<{ count: number; exact: boolean; uri: string; version: number; output?: string }>;
    startSolve(request: SolveRequest): Promise<{ jobId: string }>;
    job(jobId: string): Promise<SolveJob>;
    listResults(): Promise<ResultHistoryEntry[]>;
    resultPage(datasetId: string, query: ResultPageQuery): Promise<ResultPage>;
    renameResult(datasetId: string, name: string): Promise<void>;
    deleteResult(datasetId: string): Promise<void>;
    setResultColumns(datasetId: string, columns: string[]): Promise<void>;
    exportResult(
        datasetId: string,
        path: string,
        columns?: string[],
    ): Promise<{ path: string; rowCount: number }>;
    saveProject(path: string, manifest: ProjectManifest): Promise<{ path: string }>;
    loadProject(path: string): Promise<ProjectManifest>;
}

/** Wire contracts are data only; module consumers do not import host implementations. */
export interface ResultPageQuery {
    offset: number;
    limit: number;
    columns?: string[];
    sort?: { column: string; direction: 'ascending' | 'descending' };
}
export interface ResultPage {
    datasetId: string;
    columns: string[];
    rows: Record<string, number | string>[];
    rowOutcomes?: RowOutcome[];
    contentRevision?: number;
    indices: number[];
    rowCount: number;
    offset: number;
}
export interface SolveBlock {
    id: string;
    equations: string[];
    variables: string[];
    status: string;
}
export interface SolveProgress {
    kind: 'progress' | 'row' | 'blocks' | 'reset';
    jobId: string;
    uri: string;
    version: number;
    projectId?: string;
    elapsedMs: number;
    run?: number;
    totalRuns?: number;
    block?: number;
    totalBlocks?: number;
    phase?: string;
    message?: string;
    datasetId?: string;
    dataset?: ResultHistoryEntry;
    row?: Record<string, number | string>;
    rowIndex?: number;
    success?: boolean;
    residualNorm?: number;
    columns?: string[];
    blocks?: SolveBlock[];
    failedBlock?: string;
}
export interface SolveJob {
    id: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    progress?: SolveProgress;
    result?: SolveResult;
    error?: string;
}
export interface PiesClient {
    onJobEvent(event: SolveProgress): void;
}
export interface ProjectManifest {
    schemaVersion: 1 | 2;
    projectId: string;
    name: string;
    documents: AnalyzeRequest[];
    namespaceCode: string;
    scriptCode: string;
    solverSettings: {
        method: 'least_squares' | 'newton';
        tolerance: number;
        maxIterations: number;
        blockSolving: boolean;
    };
    results: ResultHistoryEntry[];
    selectedResultId?: string;
    columnPreferences: Record<string, string[]>;
}
