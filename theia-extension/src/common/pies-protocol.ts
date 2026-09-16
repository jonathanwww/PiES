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
export interface UnitMetadata { unit?: string; }
export interface FunctionInfo extends UnitMetadata { name: string; signature?: string; }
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
    timing: { totalMs: number; parseMs: number; cachedStatements: number; statements: number };
}
export interface AnalyzeRequest {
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
}
export interface SolveResult {
    uri: string;
    version: number;
    columns: string[];
    rows: Record<string, number | string>[];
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
    runScript(code: string, document?: AnalyzeRequest, results?: ResultHistoryEntry[]): Promise<ExecutionResult>;
    health(): Promise<{ python: string; ready: boolean }>;
}
