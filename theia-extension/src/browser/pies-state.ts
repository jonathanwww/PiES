import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import type { editor as MonacoEditor } from '@theia/monaco-editor-core';
import { Analysis, AnalyzeRequest, ExecutionResult, ObjectKind, PiesService, SolveResult, UnitMetadata, VariableInfo } from '../common/pies-protocol';
import { deriveSolveStatus, SolveStatus } from './pies-solve-status';

export interface ResultEntry {
    id: string;
    name: string;
    created: number;
    result: SolveResult;
    configuration: number;
}

export interface SolverSettings {
    method: 'least_squares' | 'newton';
    tolerance: number;
    maxIterations: number;
}

/** Shared by state updates and the settings dialog's non-mutating validation. */
export function solverSettingsError(settings: SolverSettings): string {
    if (settings.method !== 'least_squares' && settings.method !== 'newton') {
        return 'Choose trust-region least squares or Newton.';
    }
    if (!Number.isFinite(settings.tolerance) || settings.tolerance <= 0) {
        return 'Tolerance must be a finite number greater than zero.';
    }
    if (!Number.isSafeInteger(settings.maxIterations) || settings.maxIterations <= 0) {
        return 'Iteration limit must be a positive integer.';
    }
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
    analysis: Analysis | undefined;
    analyzing = false;
    busy: 'solve' | 'namespace' | 'script' | undefined;
    output = '';
    logs: { id: number; time: number; title: string; text: string; error: boolean }[] = [];
    pendingDocumentChange: ExecutionResult['document'];
    error = '';
    namespaceCode = readSetting('namespace', '# Define reusable Python functions and constants here.\n');
    scriptCode = readSetting('script', '# Run Python code in the shared namespace.\nprint("Ready to calculate.")\n');
    appliedNamespaceCode: string | undefined;
    symbols: { name: string; kind: string; signature?: string }[] = [];
    history: ResultEntry[] = [];
    selectedResultId: string | undefined;
    protected solverSettings: SolverSettings = { method: 'least_squares', tolerance: 1e-8, maxIterations: 200 };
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

    get method(): SolverSettings['method'] { return this.solverSettings.method; }
    get tolerance(): number { return this.solverSettings.tolerance; }
    get maxIterations(): number { return this.solverSettings.maxIterations; }

    /** Solver choices affect saved results, but do not change equation analysis. */
    updateSolverSettings(patch: Partial<SolverSettings>): void {
        const next = { ...this.solverSettings, ...patch };
        const error = solverSettingsError(next);
        if (error) { throw new Error(error); }
        if (next.method === this.method && next.tolerance === this.tolerance && next.maxIterations === this.maxIterations) { return; }
        this.solverSettings = next;
        this.configuration++;
        this.changed.fire();
    }

    get activeDocument(): { uri: string; version: number; syntax: 'pies' | 'python' } | undefined {
        const editor = this.editors.currentEditor || this.editors.activeEditor;
        if (!editor || editor.isDisposed) { return undefined; }
        const uri = editor.editor.uri.toString();
        const path = editor.editor.uri.path.toString().toLowerCase();
        if (!path.endsWith('.pies') && !path.endsWith('.pies-python')) { return undefined; }
        return { uri, version: editor.editor.document.version, syntax: path.endsWith('.pies-python') ? 'python' : 'pies' };
    }

    get activeRequest(): AnalyzeRequest | undefined {
        const current = this.activeDocument;
        const editor = this.editors.currentEditor || this.editors.activeEditor;
        if (!current || !editor) { return undefined; }
        return {
            ...current,
            text: editor.editor.document.getText(),
            variables: metadataSnapshot(this.variableSettings[current.uri]),
            parameters: metadataSnapshot(this.parameterSettings[current.uri]),
            functions: metadataSnapshot(this.functionSettings[current.uri])
        };
    }

    get documentName(): string {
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

    async solve(): Promise<void> {
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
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
            const result = await this.service.solve({ ...request, method: this.method, tolerance: this.tolerance, maxIterations: this.maxIterations });
            if (operation !== this.operation) { return; }
            const created = Date.now();
            let run = this.history.length + 1;
            while (this.history.some(entry => entry.name === `Run ${run}`)) { run++; }
            const entry: ResultEntry = { id: String(created) + '-' + operation, name: `Run ${run}`, created, result, configuration };
            this.history = [entry, ...this.history];
            this.selectedResultId = entry.id;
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
            if (operation === this.operation) { this.busy = undefined; }
            this.changed.fire();
        }
    }

    cancel(): Promise<void> {
        if (this.cancellationTask) { return this.cancellationTask; }
        if (!this.busy) { return Promise.resolve(); }
        const operation = ++this.operation;
        let namespaceReset = false;
        this.cancellationTask = (async () => {
            try {
                await this.service.cancel();
                if (operation === this.operation) { this.output = 'Calculation stopped.'; this.appendOutput('Stopped', this.output); }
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
                if (operation === this.operation) { this.busy = undefined; }
            }
        })().finally(() => {
            this.cancellationTask = undefined;
            this.changed.fire();
            if (namespaceReset) { return this.analyzeActive(); }
        });
        return this.cancellationTask;
    }

    setNamespaceCode(code: string): void {
        const dirty = this.namespaceCode !== this.appliedNamespaceCode;
        this.namespaceCode = code;
        writeSetting('namespace', code);
        if (dirty !== (code !== this.appliedNamespaceCode)) { this.changed.fire(); }
    }

    setScriptCode(code: string): void {
        this.scriptCode = code;
        writeSetting('script', code);
    }

    async updateNamespace(): Promise<void> {
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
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

    async runScript(): Promise<void> {
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
        const operation = ++this.operation;
        const request = this.activeRequest;
        this.busy = 'script'; this.error = ''; this.changed.fire();
        try {
            const result = await this.service.runScript(this.scriptCode, request, this.history);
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
        const store = this.metadataStore(kind);
        const document = { ...(store[request.uri] || {}) };
        const attributes = kind === 'variables' ? patch : { unit: patch.unit };
        for (const name of names) { document[name] = { ...document[name], ...attributes }; }
        store[request.uri] = document;
        this.configuration++;
        this.analysisSequence++;
        writeSetting(kind, store);
        this.changed.fire();
        void this.analyzeActive();
    }

    selectResult(id: string): void { this.selectedResultId = id; this.changed.fire(); }
    renameResult(id: string, name: string): void {
        if (this.busy === 'script') { return; }
        const entry = this.history.find(item => item.id === id);
        if (this.history.some(item => item.id !== id && item.name === name.trim())) {
            this.error = 'A result with that name already exists.'; this.changed.fire(); return;
        }
        if (entry && name.trim()) { entry.name = name.trim(); this.changed.fire(); }
    }
    deleteResult(id: string): void {
        if (this.busy === 'script') { return; }
        this.history = this.history.filter(item => item.id !== id);
        if (this.selectedResultId === id) { this.selectedResultId = this.history[0]?.id; }
        this.changed.fire();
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
        writeSetting('variables', this.variableSettings);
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
        writeSetting(kind, store);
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
