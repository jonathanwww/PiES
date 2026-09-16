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
    parameters: { name: string; expression: string; range: SourceRange }[];
    functions: string[];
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
}
export interface PiesService {
    analyze(request: AnalyzeRequest): Promise<Analysis>;
    solve(request: SolveRequest): Promise<SolveResult>;
    cancel(): Promise<void>;
    updateNamespace(code: string): Promise<ExecutionResult>;
    runScript(code: string, document?: AnalyzeRequest): Promise<ExecutionResult>;
    health(): Promise<{ python: string; ready: boolean }>;
}
