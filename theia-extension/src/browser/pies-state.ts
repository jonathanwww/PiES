import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import type { editor as MonacoEditor } from '@theia/monaco-editor-core';
import { Analysis, AnalyzeRequest, ExecutionResult, ObjectKind, PiesService, ProjectManifest, ResultHistoryEntry, ResultPage, ResultPageQuery, SolveProgress, SolveResult, UnitMetadata, VariableInfo } from '../common/pies-protocol';
import { ProjectPreferences } from './pies-project-preferences';
import { PiesResultStore } from './pies-result-store';
import { deriveSolveStatus, SolveStatus } from './pies-solve-status';

export interface ResultEntry extends ResultHistoryEntry { configuration: number; }

export interface SolverSettings {
    method: 'least_squares' | 'newton';
    tolerance: number;
    maxIterations: number;
    blockSolving?: boolean;
}

/** Shared by state updates and the settings dialog's non-mutating validation. */
export function solverSettingsError(settings: SolverSettings): string {
    if (settings.method !== 'least_squares' && settings.method !== 'newton') {
        return 'Choose trust-region least squares or Newton.';
    }
    if (!Number.isFinite(settings.tolerance) || (settings.tolerance < 1e-14 || settings.tolerance > 1)) {
        return 'Tolerance must be between 1e-14 and 1.';
    }
    if (!Number.isSafeInteger(settings.maxIterations) || (settings.maxIterations < 1 || settings.maxIterations > 100000)) {
        return 'Iteration limit must be an integer from 1 to 100000.';
    }
    if (settings.blockSolving !== undefined && typeof settings.blockSolving !== 'boolean') { return 'Block solving must be enabled or disabled.'; }
    return '';
}

function readSetting<T>(key: string, fallback: T): T {
    try {
        const value = localStorage.getItem('pies:' + key);
        return value === null ? fallback : JSON.parse(value) as T;
    } catch { return fallback; }
}

function writeSetting(key: string, value: unknown): void {
    try { localStorage.setItem('pies:' + key, JSON.stringify(value)); }
    catch { /* The current session remains usable if browser storage is full. */ }
}

function metadataSnapshot<T extends object>(value: Record<string, T> = {}): Record<string, T> {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, { ...item }]));
}

/** Application state shared by editor language features and the engineering workbench. */
@injectable()
export class PiesState {
    @inject(PiesService) protected readonly service!: PiesService;
    @inject(EditorManager) protected readonly editors!: EditorManager;
    @inject(WorkspaceTrustService) protected readonly trust!: WorkspaceTrustService;

    protected readonly changed = new Emitter<void>();
    readonly onDidChange: Event<void> = this.changed.event;
    projectId = 'unassigned';
    progress: SolveProgress | undefined;
    resultRevision = 0;
    protected activeJobId: string | undefined;
    protected selectedLiveJobId: string | undefined;
    protected preferences = new ProjectPreferences(this.projectId);
    protected resultStore: PiesResultStore | undefined;
    protected columnPreferences: Record<string, string[]> = {};
    protected savedDocuments = new Map<string, AnalyzeRequest>();
    protected projectDocumentFilter: (uri: string) => boolean = () => true;
    protected resultsRefresh: ReturnType<typeof setTimeout> | undefined;
    protected projectPath: string | undefined;
    protected resultExporter?: (entry: ResultEntry, columns?: string[]) => Promise<void>;
    analysis: Analysis | undefined;
    analyzing = false;
    busy: 'solve' | 'namespace' | 'script' | 'project' | undefined;
    output = '';
    logs: { id: number; time: number; title: string; text: string; error: boolean }[] = [];
    pendingDocumentChange: ExecutionResult['document'];
    error = '';
    namespaceCode = readSetting('namespace', '# Define reusable Python functions and constants here.\n');
    scriptCode = readSetting('script', '# Script variables are local to each run. Use EqSys.namespace for persistent changes.\nprint("Ready to calculate.")\n');
    appliedNamespaceCode: string | undefined;
    symbols: { name: string; kind: string; signature?: string }[] = [];
    history: ResultEntry[] = [];
    selectedResultId: string | undefined;
    protected solverSettings: SolverSettings = { method: 'least_squares', tolerance: 1e-8, maxIterations: 200, blockSolving: false };
    protected variableSettings = readSetting<Record<string, Record<string, Partial<VariableInfo>>>>('variables', {});
    protected parameterSettings = readSetting<Record<string, Record<string, UnitMetadata>>>('parameters', {});
    protected functionSettings = readSetting<Record<string, Record<string, UnitMetadata>>>('functions', {});
    protected configuration = 0;
    protected analysisSequence = 0;
    protected acceptedAnalysisSequence = -1;
    protected operation = 0;
    protected cancellationTask: Promise<void> | undefined;
    protected analysisTask: Promise<void> | undefined;
    protected analyzeAgain = false;
    protected analysisError = '';
    protected analysisErrorSnapshot: { uri: string; version: number; sequence: number } | undefined;
    protected solveErrorSnapshot: { uri: string; version: number; configuration: number; message: string } | undefined;

    get objectRevision(): number { return this.configuration; }
    get sweepPreview(): Analysis['sweep'] { return this.analysis?.sweep; }
    get blockSolving(): boolean { return !!this.solverSettings.blockSolving; }
    get method(): SolverSettings['method'] { return this.solverSettings.method; }
    get tolerance(): number { return this.solverSettings.tolerance; }
    get maxIterations(): number { return this.solverSettings.maxIterations; }

    /** Solver choices affect saved results, but do not change equation analysis. */
    updateSolverSettings(patch: Partial<SolverSettings>): void {
        const next = { ...this.solverSettings, ...patch };
        const error = solverSettingsError(next);
        if (error) { throw new Error(error); }
        if (next.method === this.method && next.tolerance === this.tolerance && next.maxIterations === this.maxIterations && !!next.blockSolving === this.blockSolving) { return; }
        this.solverSettings = next;
        this.preferences.set('solverSettings', next);
        this.configuration++;
        this.changed.fire();
    }

    get activeDocument(): { projectId: string; uri: string; version: number; syntax: 'pies' | 'python' } | undefined {
        const editor = this.editors.currentEditor || this.editors.activeEditor;
        if (!editor || editor.isDisposed) { return undefined; }
        const uri = editor.editor.uri.toString();
        if (!this.projectDocumentFilter(uri)) { return undefined; }
        const path = editor.editor.uri.path.toString().toLowerCase();
        if (!path.endsWith('.pies') && !path.endsWith('.pies-python')) { return undefined; }
        return { projectId: this.projectId, uri, version: editor.editor.document.version, syntax: path.endsWith('.pies-python') ? 'python' : 'pies' };
    }

    get activeRequest(): AnalyzeRequest | undefined {
        const current = this.activeDocument;
        const editor = this.editors.currentEditor || this.editors.activeEditor;
        if (!current || !editor) { return undefined; }
        return {
            ...current,
            projectId: this.projectId,
            text: editor.editor.document.getText(),
            variables: metadataSnapshot(this.variableSettings[current.uri]),
            parameters: metadataSnapshot(this.parameterSettings[current.uri]),
            functions: metadataSnapshot(this.functionSettings[current.uri])
        };
    }

    get documentName(): string {
        if (!this.activeDocument) { return 'No equation document'; }
        const editor = this.editors.currentEditor || this.editors.activeEditor;
        return editor?.editor.uri.path.base || 'No equation document';
    }

    get currentResult(): ResultEntry | undefined {
        return this.history.find(item => item.id === this.selectedResultId) || this.history[0];
    }

    get latestSolveStatus(): { result: SolveResult; configurationMatches: boolean } | undefined {
        const document = this.activeDocument;
        if (!document) { return undefined; }
        const entry = this.history.find(item => item.result.uri === document.uri);
        return entry ? { result: entry.result, configurationMatches: entry.result.version === document.version && entry.configuration === this.configuration } : undefined;
    }

    get resultsStale(): boolean {
        const entry = this.currentResult;
        const request = this.activeDocument;
        return !!entry && (!request || request.uri !== entry.result.uri || request.version !== entry.result.version || entry.configuration !== this.configuration);
    }

    get analysisCurrent(): boolean {
        const request = this.activeDocument;
        return this.acceptedAnalysisSequence === this.analysisSequence && !!request && !!this.analysis && this.analysis.uri === request.uri && this.analysis.version === request.version;
    }

    /** A failed check belongs only to the exact document snapshot requested. */
    get validationError(): string {
        const document = this.activeDocument;
        const failed = this.analysisErrorSnapshot;
        return document && failed && failed.uri === document.uri && failed.version === document.version && failed.sequence === this.analysisSequence ? this.analysisError : '';
    }

    get solveError(): string {
        const document = this.activeDocument;
        const failed = this.solveErrorSnapshot;
        return document && failed && failed.uri === document.uri && failed.version === document.version && failed.configuration === this.configuration ? failed.message : '';
    }

    get solveStatus(): SolveStatus {
        return deriveSolveStatus({
            document: this.activeDocument,
            analysis: this.analysis,
            analysisCurrent: this.analysisCurrent,
            checking: this.analyzing,
            busy: this.busy,
            method: this.method,
            latestSolve: this.latestSolveStatus,
            analysisError: this.validationError,
            solveError: this.solveError
        });
    }

    /** Called immediately on an edit, before the editor contribution's debounce. */
    documentChanged(): void {
        this.analysisSequence++;
        this.changed.fire();
    }

    analyzeActive(): Promise<void> {
        this.analyzeAgain = true;
        if (this.analysisTask) { return this.analysisTask; }
        this.analysisTask = this.drainAnalysis().finally(() => { this.analysisTask = undefined; });
        return this.analysisTask;
    }

    protected async drainAnalysis(): Promise<void> {
        this.analyzing = true;
        this.changed.fire();
        try {
            while (this.analyzeAgain) {
                this.analyzeAgain = false;
                const request = this.activeRequest;
                if (!request) { this.analysis = undefined; break; }
                this.savedDocuments.set(request.uri, request);
                const sequence = this.analysisSequence;
                try {
                    const analysis = await this.service.analyze(request);
                    const latest = this.activeDocument;
                    if (sequence === this.analysisSequence && latest?.uri === request.uri && latest.version === request.version) {
                        this.analysis = analysis;
                        this.acceptedAnalysisSequence = sequence;
                        if (this.error === this.analysisError) { this.error = ''; }
                        this.analysisError = '';
                        this.analysisErrorSnapshot = undefined;
                    }
                } catch (error) {
                    if (sequence === this.analysisSequence) {
                        this.analysisError = this.message(error);
                        this.analysisErrorSnapshot = { uri: request.uri, version: request.version, sequence };
                        this.error = this.analysisError;
                    }
                }
            }
        } finally {
            this.analyzing = false;
            this.changed.fire();
        }
    }

    async solve(expected: { projectId?: string; uri: string; version: number } | undefined = this.activeDocument): Promise<void> {
        const project = this.projectId;
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
        if (project !== this.projectId || (expected && ((expected.projectId !== undefined && expected.projectId !== this.projectId) || expected.uri !== this.activeDocument?.uri || expected.version !== this.activeDocument.version))) {
            this.error = 'The worksheet changed before execution started. Run the action again.'; this.changed.fire(); return;
        }
        // Capture and send the complete current document. A previous analysis can be stale.
        const request = this.activeRequest;
        if (!request) { this.error = 'Open a PiES equation document to solve.'; this.changed.fire(); return; }
        const operation = ++this.operation;
        const configuration = this.configuration;
        this.busy = 'solve';
        this.solveErrorSnapshot = undefined;
        this.error = '';
        this.changed.fire();
        try {
            const jobId = `${Date.now()}-${operation}-${Math.random().toString(36).slice(2)}`;
            this.activeJobId = jobId;
            this.progress = { kind: 'progress', jobId, uri: request.uri, version: request.version, projectId: this.projectId, elapsedMs: 0, phase: 'starting' };
            const result = await this.service.solve({ ...request, jobId, configuration, method: this.method, tolerance: this.tolerance, maxIterations: this.maxIterations, blockSolving: this.blockSolving });
            if (operation !== this.operation) { return; }
            if (this.progress) { this.progress = { ...this.progress, blocks: result.blocks, failedBlock: result.failedBlock, elapsedMs: result.elapsedMs, phase: result.success ? 'completed' : 'failed' }; }
            const created = Date.now();
            let run = this.history.length + 1;
            while (this.history.some(entry => entry.name === `Run ${run}`)) { run++; }
            const entry: ResultEntry = { id: String(created) + '-' + operation, name: `Run ${run}`, created, result, configuration };
            if (result.datasetId) {
                await this.refreshResults();
                const stored = this.history.find(item => item.result.datasetId === result.datasetId);
                if (stored) { stored.configuration = configuration; this.selectedResultId = stored.id; }
            } else { this.history = [entry, ...this.history]; this.selectedResultId = entry.id; }
            this.output = result.output || result.message;
            if (!result.success) { this.error = result.message; }
            this.appendOutput(entry.name, this.output, !result.success);
        } catch (error) {
            if (operation === this.operation) {
                this.error = this.message(error);
                this.solveErrorSnapshot = { uri: request.uri, version: request.version, configuration, message: this.error };
                this.appendOutput('Solve', this.error, true);
            }
        } finally {
            if (operation === this.operation) { this.busy = undefined; this.activeJobId = undefined; }
            this.changed.fire();
        }
    }

    cancel(): Promise<void> {
        if (this.cancellationTask) { return this.cancellationTask; }
        if (!this.busy || this.busy === 'project') { return Promise.resolve(); }
        const operation = ++this.operation;
        let namespaceReset = false;
        this.cancellationTask = (async () => {
            try {
                await this.service.cancel();
                if (operation === this.operation) { this.output = 'Calculation stopped.'; this.appendOutput('Stopped', this.output); await this.refreshResults(); }
            } catch (error) {
                if (operation === this.operation) {
                    this.error = this.message(error);
                    this.appliedNamespaceCode = undefined;
                    this.symbols = [];
                    this.configuration++;
                    this.analysisSequence++;
                    namespaceReset = true;
                    this.appendOutput('Stop', this.error, true);
                }
            } finally {
                if (operation === this.operation) { this.busy = undefined; this.activeJobId = undefined; if (this.progress) { this.progress = { ...this.progress, phase: 'cancelled', blocks: this.currentResult?.result.blocks }; } }
            }
        })().finally(() => {
            this.cancellationTask = undefined;
            this.changed.fire();
            if (namespaceReset) { return this.analyzeActive(); }
        });
        return this.cancellationTask;
    }

    setNamespaceCode(code: string): void {
        this.namespaceCode = code;
        this.preferences.set('namespace', code);
        this.changed.fire();
    }

    setScriptCode(code: string): void {
        this.scriptCode = code;
        this.preferences.set('script', code);
        this.changed.fire();
    }

    async updateNamespace(expected: { projectId?: string; uri: string; version: number } | undefined = this.activeDocument): Promise<void> {
        const project = this.projectId;
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
        if (project !== this.projectId || (expected && ((expected.projectId !== undefined && expected.projectId !== this.projectId) || expected.uri !== this.activeDocument?.uri || expected.version !== this.activeDocument.version))) {
            this.error = 'The worksheet changed before execution started. Run the action again.'; this.changed.fire(); return;
        }
        const operation = ++this.operation;
        const code = this.namespaceCode;
        this.busy = 'namespace'; this.error = ''; this.changed.fire();
        try {
            const result = await this.service.updateNamespace(code);
            if (operation !== this.operation) { return; }
            this.output = result.output || (result.error ? '' : 'Namespace updated.');
            this.error = result.error || '';
            this.symbols = result.symbols;
            if (!result.error) { this.appliedNamespaceCode = code; }
            this.appendOutput('Namespace', [this.output, this.error].filter(Boolean).join('\n'), !!result.error);
            this.configuration++;
            this.analysisSequence++;
        } catch (error) { if (operation === this.operation) { this.error = this.message(error); this.appendOutput('Namespace', this.error, true); } }
        finally { if (operation === this.operation) { this.busy = undefined; } this.changed.fire(); }
        await this.analyzeActive();
    }

    async runScript(expected: { projectId?: string; uri: string; version: number } | undefined = this.activeDocument): Promise<void> {
        const project = this.projectId;
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
        if (project !== this.projectId || (expected && ((expected.projectId !== undefined && expected.projectId !== this.projectId) || expected.uri !== this.activeDocument?.uri || expected.version !== this.activeDocument.version))) {
            this.error = 'The worksheet changed before execution started. Run the action again.'; this.changed.fire(); return;
        }
        const operation = ++this.operation;
        const request = this.activeRequest;
        this.busy = 'script'; this.error = ''; this.changed.fire();
        try {
            const result = await this.service.runScript(this.scriptCode, request);
            if (operation !== this.operation) { return; }
            this.output = result.output || (result.error ? '' : 'Script completed.');
            this.error = result.error || '';
            this.symbols = result.symbols;
            if (request) {
                this.mergeScriptMetadata('variables', request, result.variables);
                this.mergeScriptMetadata('parameters', request, result.parameters);
                this.mergeScriptMetadata('functions', request, result.functions);
                if (result.document) { this.applyScriptDocument(result.document, request); }
            }
            if (result.results) {
                this.history = result.results.map(entry => ({ ...entry, configuration: entry.configuration ?? -1 }));
                this.pruneResultPreferences();
                this.resultStore?.invalidate(); this.resultRevision++;
                if (!this.history.some(entry => entry.id === this.selectedResultId)) { this.selectedResultId = this.history[0]?.id; }
            }
            this.appendOutput('Script', [this.output, this.error].filter(Boolean).join('\n'), !!this.error);
            this.configuration++;
            this.analysisSequence++;
        } catch (error) { if (operation === this.operation) { this.error = this.message(error); this.appendOutput('Script', this.error, true); } }
        finally { if (operation === this.operation) { this.busy = undefined; } this.changed.fire(); }
        await this.analyzeActive();
    }

    variable(info: VariableInfo): VariableInfo {
        const request = this.activeDocument;
        return { ...info, ...(request ? this.variableSettings[request.uri]?.[info.name] : undefined) };
    }

    updateVariable(name: string, patch: Partial<VariableInfo>): void {
        this.updateObjects('variables', [name], patch);
    }

    objectMetadata(kind: ObjectKind, name: string): Partial<VariableInfo> {
        const request = this.activeDocument;
        return request ? this.metadataStore(kind)[request.uri]?.[name] || {} : {};
    }

    updateObjects(kind: ObjectKind, names: string[], patch: Partial<VariableInfo>): void {
        const request = this.activeDocument;
        if (!request || !names.length) { return; }
        if (!this.analysisCurrent || this.analysis?.uri !== request.uri) { throw new Error('Wait for the current worksheet to finish checking before editing objects.'); }
        const available = kind === 'variables' ? this.analysis?.variables : kind === 'parameters' ? this.analysis?.parameters : this.analysis?.functionDetails;
        const objectMap = new Map((available || []).map(item => [item.name, item]));
        const known = new Set(objectMap.keys());
        if (names.some(name => !known.has(name))) { throw new Error('One or more objects no longer exist in the current worksheet.'); }
        for (const [key, value] of Object.entries(patch)) {
            if (!['initial', 'lower', 'upper', 'unit'].includes(key)) { throw new Error(`Unsupported object attribute: ${key}`); }
            if (key === 'unit' && typeof value !== 'string') { throw new Error('A unit must be text.'); }
            if (key !== 'unit' && value !== null && value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) { throw new Error('Guesses and bounds must be finite numbers.'); }
            if (key === 'initial' && (value === null || value === undefined)) { throw new Error('An initial guess must be a finite number.'); }
        }
        const store = this.metadataStore(kind);
        const document = { ...(store[request.uri] || {}) };
        if (kind === 'variables') {
            for (const name of names) {
                const next = { ...objectMap.get(name), ...document[name], ...patch };
                if (next.lower != null && next.upper != null && next.lower >= next.upper) { throw new Error(`Lower bound must be below upper bound for ${name}.`); }
            }
        }
        const attributes = kind === 'variables' ? patch : { unit: patch.unit };
        for (const name of names) { document[name] = { ...document[name], ...attributes }; }
        store[request.uri] = document;
        this.configuration++;
        this.analysisSequence++;
        this.preferences.set(kind, store);
        this.changed.fire();
        void this.analyzeActive();
    }

    selectResult(id: string): void { this.selectedResultId = id; this.preferences.set('selectedResultId', id); this.changed.fire(); }

    async renameResult(id: string, name: string): Promise<void> {
        if (this.busy) { throw new Error('Wait for the current operation before changing results.'); }
        const project = this.projectId;
        const entry = this.history.find(item => item.id === id);
        if (!entry || !name.trim()) { return; }
        if (this.history.some(item => item.id !== id && item.name === name.trim())) {
            this.error = 'A result with that name already exists.'; this.changed.fire(); return;
        }
        try {
            if (entry.result.datasetId) { await this.service.renameResult(entry.result.datasetId, name.trim()); }
            if (project !== this.projectId) { throw new Error('The project changed before the result operation completed.'); }
            this.history = this.history.map(item => item.id === id ? { ...item, name: name.trim() } : item);
        } catch (error) { if (project === this.projectId) { this.error = this.message(error); this.changed.fire(); } throw error; }
        this.changed.fire();
    }

    async deleteResult(id: string): Promise<void> {
        if (this.busy) { throw new Error('Wait for the current operation before changing results.'); }
        const project = this.projectId;
        const entry = this.history.find(item => item.id === id);
        try {
            if (entry?.result.datasetId) { await this.service.deleteResult(entry.result.datasetId); }
            if (project !== this.projectId) { throw new Error('The project changed before the result operation completed.'); }
            this.history = this.history.filter(item => item.id !== id);
        this.pruneResultPreferences();
            if (this.selectedResultId === id) { this.selectedResultId = this.history[0]?.id; }
            this.resultStore?.invalidate();
        } catch (error) { if (project === this.projectId) { this.error = this.message(error); this.changed.fire(); } throw error; }
        this.changed.fire();
    }

    async resultPage(datasetId: string, query: ResultPageQuery): Promise<ResultPage> {
        const project = this.projectId;
        const page = await (this.resultStore ||= new PiesResultStore(this.service)).page(datasetId, query);
        if (project !== this.projectId) { throw new Error('The project changed while loading result data.'); }
        return page;
    }

    resultColumns(entryId: string): string[] {
        const entry = this.history.find(item => item.id === entryId);
        return this.columnPreferences[entryId] ?? entry?.visibleColumns ?? entry?.result.columns ?? [];
    }

    async setResultColumns(entryId: string, columns: string[]): Promise<void> {
        const entry = this.history.find(item => item.id === entryId);
        if (!entry) { return; }
        const chosen = columns.filter(column => entry.result.columns.includes(column));
        this.columnPreferences = { ...this.columnPreferences, [entryId]: chosen };
        this.resultRevision++;
        this.preferences.set('columns', this.columnPreferences);
        this.changed.fire();
        if (entry.result.datasetId) {
            try { await this.service.setResultColumns(entry.result.datasetId, chosen); }
            catch (error) { this.error = this.message(error); this.changed.fire(); }
        }
    }

    async reuseResultGuesses(entryId: string, rowIndex: number, expected: { projectId?: string; uri: string; version: number } | undefined = this.activeDocument): Promise<void> {
        const entry = this.history.find(item => item.id === entryId);
        const source = this.activeDocument;
        const project = this.projectId;
        if (expected && ((expected.projectId !== undefined && expected.projectId !== this.projectId) || expected.uri !== source?.uri || expected.version !== source.version)) { throw new Error('The worksheet changed; select the action again.'); }
        if (!entry || !source || entry.result.uri !== source.uri || !this.analysisCurrent || this.busy) { throw new Error('Select a result from the current checked worksheet while no calculation is running.'); }
        const values = entry.result.datasetId
            ? (await this.resultPage(entry.result.datasetId, { offset: rowIndex, limit: 1 })).rows[0]
            : entry.result.rows[rowIndex];
        if (!values || project !== this.projectId || this.activeDocument?.uri !== source.uri || this.activeDocument.version !== source.version || this.busy) { throw new Error('The worksheet or project changed while loading result values.'); }
        const existing = { ...this.variableSettings[source.uri] };
        let reused = 0;
        for (const variable of this.analysis?.variables || []) {
            const value = values[variable.name];
            if (typeof value === 'number' && Number.isFinite(value)) { existing[variable.name] = { ...existing[variable.name], initial: value }; reused++; }
        }
        if (!reused) { throw new Error('The selected row has no finite values for the current unknowns.'); }
        this.variableSettings[source.uri] = existing;
        this.configuration++; this.analysisSequence++;
        this.preferences.set('variables', this.variableSettings);
        this.changed.fire(); await this.analyzeActive();
    }

    setResultExporter(exporter: (entry: ResultEntry, columns?: string[]) => Promise<void>): void { this.resultExporter = exporter; }
    async exportResultCsv(entryId: string, columns?: readonly string[]): Promise<void> {
        const project = this.projectId;
        const entry = this.history.find(item => item.id === entryId);
        if (!entry) { return; }
        try {
            if (this.resultExporter) { await this.resultExporter(entry, columns ? [...columns] : undefined); }
            else { this.selectedResultId = entryId; this.exportCsv(columns); }
        } catch (error) { if (project === this.projectId) { this.error = this.message(error); this.changed.fire(); } throw error; }
    }

    reuseGuesses(row = 0): void {
        const entry = this.currentResult;
        const request = this.activeDocument;
        if (!entry || !request || entry.result.uri !== request.uri || !this.analysisCurrent || !entry.result.rows[row]) { return; }
        const values = entry.result.rows[row];
        const existing = this.variableSettings[request.uri] || {};
        for (const variable of this.analysis?.variables || []) {
            const value = values[variable.name];
            if (typeof value === 'number' && Number.isFinite(value)) {
                existing[variable.name] = { ...existing[variable.name], initial: value };
            }
        }
        this.variableSettings[request.uri] = existing;
        this.configuration++;
        this.analysisSequence++;
        this.preferences.set('variables', this.variableSettings);
        this.changed.fire();
        void this.analyzeActive();
    }

    exportCsv(selectedColumns?: readonly string[]): void {
        const entry = this.currentResult;
        if (!entry) { return; }
        const escape = (value: unknown): string => '"' + String(value ?? '').replace(/"/g, '""') + '"';
        const columns = selectedColumns ? selectedColumns.filter(column => entry.result.columns.includes(column)) : entry.result.columns;
        const csv = [columns.map(escape).join(','), ...entry.result.rows.map(row => columns.map(column => escape(row[column])).join(','))].join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = (entry.name.replace(/[^a-zA-Z0-9_-]/g, '-') || 'pies-results') + '.csv';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async replaceDocumentText(text: string, expected: { projectId?: string; uri: string; version: number }): Promise<void> {
        const request = this.activeRequest;
        if (typeof text !== 'string' || (expected.projectId !== undefined && expected.projectId !== this.projectId) || !request || request.uri !== expected.uri || request.version !== expected.version) {
            throw new Error('The worksheet changed; refresh the module before applying changes.');
        }
        this.applyScriptDocument({ ...expected, text, syntax: request.syntax }, request);
        this.documentChanged(); await this.analyzeActive();
    }

    async previewSweep(): Promise<void> {
        const source = this.activeRequest;
        const project = this.projectId;
        if (!source || this.busy || !await this.allowExecution() || this.busy) { return; }
        if (project !== this.projectId || source.uri !== this.activeDocument?.uri || source.version !== this.activeDocument.version) { return; }
        const operation = ++this.operation;
        this.busy = 'script'; this.error = ''; this.changed.fire();
        try {
            const preview = await this.service.previewSweep(source);
            if (operation !== this.operation) { return; }
            if (this.analysisCurrent && this.analysis?.uri === preview.uri && this.analysis.version === preview.version) {
                this.analysis = { ...this.analysis, sweep: { count: preview.count, exact: true } };
            }
            this.appendOutput('Sweep preview', `${preview.count.toLocaleString()} runs.\n${preview.output || ''}`);
        } catch (error) { if (operation === this.operation) { this.error = this.message(error); } }
        finally { if (operation === this.operation) { this.busy = undefined; } this.changed.fire(); }
    }

    async refreshResults(): Promise<void> {
        if (!this.service.listResults) { return; }
        const scope = this.projectId;
        const entries = await (this.resultStore ||= new PiesResultStore(this.service)).list();
        if (scope !== this.projectId) { return; }
        this.resultStore.invalidate();
        this.resultRevision++;
        this.history = entries.map(entry => ({ ...entry, configuration: entry.configuration ?? -1 }));
        this.pruneResultPreferences();
        if (!this.history.some(item => item.id === this.selectedResultId)) { this.selectedResultId = this.history[0]?.id; }
        this.changed.fire();
    }

    acceptJobEvent(event: SolveProgress): void {
        if (event.projectId && event.projectId !== this.projectId) { return; }
        if (event.kind === 'reset') {
            this.symbols = []; this.appliedNamespaceCode = undefined;
            this.configuration++; this.analysisSequence++;
            this.changed.fire(); void this.analyzeActive(); return;
        }
        if (event.jobId !== this.activeJobId) { return; }
        this.progress = { ...this.progress, ...event };
        if (event.dataset && this.selectedLiveJobId !== event.jobId) {
            const entry = { ...event.dataset, configuration: event.dataset.configuration ?? this.configuration };
            this.history = [entry, ...this.history.filter(item => item.id !== entry.id)];
            this.selectedResultId = entry.id;
            this.selectedLiveJobId = event.jobId;
            this.resultRevision++;
        }
        // The event tells viewers what changed; rows are fetched in bounded pages.
        if (event.kind === 'row' && !this.resultsRefresh) {
            this.resultsRefresh = setTimeout(() => {
                this.resultsRefresh = undefined;
                void this.refreshResults().catch(error => { this.error = this.message(error); this.changed.fire(); });
            }, 150);
        }
        this.changed.fire();
    }

    protected pruneResultPreferences(): void {
        const ids = new Set(this.history.map(entry => entry.id));
        this.columnPreferences = Object.fromEntries(Object.entries(this.columnPreferences).filter(([id]) => ids.has(id)));
        this.preferences.set('columns', this.columnPreferences);
        this.resultRevision++;
    }

    async withProjectOperation<T>(action: () => Promise<T>): Promise<T> {
        if (this.busy) { throw new Error('Wait for the current operation before changing or saving a project.'); }
        this.busy = 'project'; this.changed.fire();
        try { return await action(); }
        finally { if (this.busy === 'project') { this.busy = undefined; } this.changed.fire(); }
    }

    async switchProject(projectId: string, manifest?: ProjectManifest): Promise<void> {
        if (this.busy && this.busy !== 'project') { throw new Error('Stop the calculation before changing projects.'); }
        const legacyDrafts = !manifest && this.projectId === 'unassigned' && !readSetting('drafts-migrated', false);
        const previous = { namespace: this.namespaceCode, script: this.scriptCode, variables: this.variableSettings, parameters: this.parameterSettings, functions: this.functionSettings };
        const history = await this.service.selectProject(projectId);
        if (this.resultsRefresh) { clearTimeout(this.resultsRefresh); this.resultsRefresh = undefined; }
        this.operation++; this.configuration++; this.analysisSequence++;
        this.projectId = projectId;
        this.preferences = new ProjectPreferences(projectId);
        this.resultStore = new PiesResultStore(this.service);
        this.symbols = []; this.appliedNamespaceCode = undefined; this.analysis = undefined;
        this.progress = undefined; this.activeJobId = undefined;
        this.analysisError = ''; this.analysisErrorSnapshot = undefined; this.solveErrorSnapshot = undefined; this.error = '';
        this.namespaceCode = manifest?.namespaceCode ?? this.preferences.get('namespace', legacyDrafts ? previous.namespace : '# Define reusable Python functions and constants here.\n');
        this.scriptCode = manifest?.scriptCode ?? this.preferences.get('script', legacyDrafts ? previous.script : '# Script variables are local to each run.\n');
        const settings = manifest?.solverSettings ?? this.preferences.get<SolverSettings>('solverSettings', { method: 'least_squares', tolerance: 1e-8, maxIterations: 200, blockSolving: false });
        this.solverSettings = solverSettingsError(settings) ? { method: 'least_squares', tolerance: 1e-8, maxIterations: 200, blockSolving: false } : settings;
        this.variableSettings = this.preferences.get('variables', legacyDrafts ? previous.variables : {});
        this.parameterSettings = this.preferences.get('parameters', legacyDrafts ? previous.parameters : {});
        this.functionSettings = this.preferences.get('functions', legacyDrafts ? previous.functions : {});
        this.columnPreferences = manifest?.columnPreferences ?? this.preferences.get('columns', {});
        this.savedDocuments = new Map((manifest?.documents || []).map(document => [document.uri, document]));
        for (const document of manifest?.documents || []) {
            this.variableSettings[document.uri] = document.variables || {};
            this.parameterSettings[document.uri] = document.parameters || {};
            this.functionSettings[document.uri] = document.functions || {};
        }
        this.history = history.map(entry => ({ ...entry, configuration: -1 }));
        this.pruneResultPreferences();
        this.selectedResultId = manifest?.selectedResultId ?? this.preferences.get<string | undefined>('selectedResultId', undefined);
        if (legacyDrafts) { writeSetting('drafts-migrated', true); }
        this.preferences.set('namespace', this.namespaceCode); this.preferences.set('script', this.scriptCode);
        this.preferences.set('solverSettings', this.solverSettings); this.preferences.set('columns', this.columnPreferences);
        this.preferences.set('variables', this.variableSettings); this.preferences.set('parameters', this.parameterSettings); this.preferences.set('functions', this.functionSettings);
        this.changed.fire();
    }

    /** Keep editors from another project visible without treating them as this project's inputs. */
    setProjectDocumentFilter(predicate: (uri: string) => boolean): void {
        this.projectDocumentFilter = predicate;
        this.analysisSequence++;
        this.analysis = undefined;
        this.changed.fire();
        void this.analyzeActive();
    }

    projectManifest(name: string, additionalDocuments: AnalyzeRequest[] = []): ProjectManifest {
        const documents = new Map(this.savedDocuments);
        for (const document of additionalDocuments) { documents.set(document.uri, document); }
        for (const widget of this.editors.all || []) {
            const uri = widget.editor.uri.toString();
            if (!/\.pies(?:-python)?$/i.test(uri)) { continue; }
            documents.set(uri, { uri, version: widget.editor.document.version, text: widget.editor.document.getText(), syntax: uri.endsWith('.pies-python') ? 'python' : 'pies' });
        }
        return {
            schemaVersion: 1, projectId: this.projectId, name,
            documents: [...documents.values()].filter(document => this.projectDocumentFilter(document.uri)).map(document => ({ ...document, projectId: this.projectId,
                variables: metadataSnapshot(this.variableSettings[document.uri]), parameters: metadataSnapshot(this.parameterSettings[document.uri]), functions: metadataSnapshot(this.functionSettings[document.uri]) })),
            namespaceCode: this.namespaceCode, scriptCode: this.scriptCode,
            solverSettings: { ...this.solverSettings, blockSolving: this.blockSolving },
            results: this.history, selectedResultId: this.history.some(entry => entry.id === this.selectedResultId) ? this.selectedResultId : undefined, columnPreferences: Object.fromEntries(Object.entries(this.columnPreferences).filter(([id]) => this.history.some(entry => entry.id === id)))
        };
    }

    clearOutput(): void { this.logs = []; this.output = ''; this.changed.fire(); }

    protected appendOutput(title: string, text: string, error = false): void {
        if (!text) { return; }
        this.logs = [...this.logs, { id: Date.now() + this.logs.length, time: Date.now(), title, text, error }].slice(-200);
    }

    protected metadataStore(kind: ObjectKind): Record<string, Record<string, Partial<VariableInfo>>> {
        return kind === 'variables' ? this.variableSettings : kind === 'parameters' ? this.parameterSettings : this.functionSettings;
    }

    protected mergeScriptMetadata(kind: ObjectKind, request: AnalyzeRequest, incoming?: Record<string, Partial<VariableInfo>>): void {
        if (!incoming) { return; }
        const store = this.metadataStore(kind);
        const current = { ...(store[request.uri] || {}) };
        const before = request[kind] || {};
        for (const [name, attributes] of Object.entries(incoming)) {
            const merged: Record<string, unknown> = { ...current[name] };
            for (const [key, value] of Object.entries(attributes)) {
                // Preserve manual metadata edits made while Python was running.
                if ((current[name] as Record<string, unknown>)?.[key] === (before[name] as Record<string, unknown>)?.[key]) { merged[key] = value; }
            }
            current[name] = merged;
        }
        store[request.uri] = current;
        this.preferences.set(kind, store);
    }

    protected applyScriptDocument(change: NonNullable<ExecutionResult['document']>, request: AnalyzeRequest): void {
        const editor = (this.editors.all || [this.editors.currentEditor]).find(item => item && item.editor.uri.toString() === change.uri);
        if (change.uri !== request.uri || change.version !== request.version || !editor || editor.editor.document.version !== change.version) {
            this.pendingDocumentChange = change;
            this.error = [this.error, 'The worksheet changed while the script ran. Its proposed equation changes are available in Script; your edits were preserved.'].filter(Boolean).join('\n');
            return;
        }
        const model = (editor.editor.document as unknown as { textEditorModel?: MonacoEditor.ITextModel }).textEditorModel;
        if (model) {
            // Theia executeEdits uses applyEdits for hidden editors, bypassing
            // Undo. Push through the model's undo stack even in a background tab.
            model.pushStackElement();
            model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: change.text }], () => null);
            model.pushStackElement();
        } else {
            const lines = request.text.split('\n');
            editor.editor.executeEdits([{ range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: lines[lines.length - 1].length } }, newText: change.text }]);
        }
        this.pendingDocumentChange = undefined;
    }

    protected async allowExecution(): Promise<boolean> {
        if (await this.trust.requestWorkspaceTrust()) { return true; }
        this.error = 'Execution is disabled in Restricted Mode. Equation editing and live checks remain available.';
        this.changed.fire();
        return false;
    }

    protected message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
}
