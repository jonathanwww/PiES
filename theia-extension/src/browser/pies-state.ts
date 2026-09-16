import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import { Analysis, AnalyzeRequest, PiesService, SolveResult, VariableInfo } from '../common/pies-protocol';

export interface ResultEntry {
    id: string;
    name: string;
    created: number;
    result: SolveResult;
    configuration: number;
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
    error = '';
    namespaceCode = readSetting('namespace', '# Define reusable Python functions and constants here.\n');
    scriptCode = readSetting('script', '# Run Python code in the shared namespace.\nprint("Ready to calculate.")\n');
    symbols: { name: string; kind: string; signature?: string }[] = [];
    history: ResultEntry[] = [];
    selectedResultId: string | undefined;
    method: 'least_squares' | 'newton' = 'least_squares';
    tolerance = 1e-8;
    maxIterations = 200;
    protected variableSettings = readSetting<Record<string, Record<string, Partial<VariableInfo>>>>('variables', {});
    protected configuration = 0;
    protected analysisSequence = 0;
    protected acceptedAnalysisSequence = -1;
    protected operation = 0;
    protected analysisTask: Promise<void> | undefined;
    protected analyzeAgain = false;
    protected analysisError = '';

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
            variables: this.variableSettings[current.uri] || {}
        };
    }

    get documentName(): string {
        const editor = this.editors.currentEditor || this.editors.activeEditor;
        return editor?.editor.uri.path.base || 'No equation document';
    }

    get currentResult(): ResultEntry | undefined {
        return this.history.find(item => item.id === this.selectedResultId) || this.history[0];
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
                    }
                } catch (error) {
                    if (sequence === this.analysisSequence) { this.analysisError = this.message(error); this.error = this.analysisError; }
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
        this.error = '';
        this.changed.fire();
        try {
            const result = await this.service.solve({ ...request, method: this.method, tolerance: this.tolerance, maxIterations: this.maxIterations });
            if (operation !== this.operation) { return; }
            const created = Date.now();
            const entry: ResultEntry = { id: String(created) + '-' + operation, name: `Run ${this.history.length + 1}`, created, result, configuration };
            this.history = [entry, ...this.history].slice(0, 20);
            this.selectedResultId = entry.id;
            this.output = result.output || result.message;
            if (!result.success) { this.error = result.message; }
        } catch (error) {
            if (operation === this.operation) { this.error = this.message(error); }
        } finally {
            if (operation === this.operation) { this.busy = undefined; }
            this.changed.fire();
        }
    }

    async cancel(): Promise<void> {
        if (!this.busy) { return; }
        ++this.operation;
        try { await this.service.cancel(); this.output = 'Calculation stopped.'; }
        catch (error) { this.error = this.message(error); }
        finally { this.busy = undefined; this.changed.fire(); }
    }

    setNamespaceCode(code: string): void {
        this.namespaceCode = code;
        writeSetting('namespace', code);
    }

    setScriptCode(code: string): void {
        this.scriptCode = code;
        writeSetting('script', code);
    }

    async updateNamespace(): Promise<void> {
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
        const operation = ++this.operation;
        this.busy = 'namespace'; this.error = ''; this.changed.fire();
        try {
            const result = await this.service.updateNamespace(this.namespaceCode);
            if (operation !== this.operation) { return; }
            this.output = result.output || (result.error ? '' : 'Namespace updated.');
            this.error = result.error || '';
            this.symbols = result.symbols;
            this.configuration++;
            this.analysisSequence++;
        } catch (error) { if (operation === this.operation) { this.error = this.message(error); } }
        finally { if (operation === this.operation) { this.busy = undefined; } this.changed.fire(); }
        await this.analyzeActive();
    }

    async runScript(): Promise<void> {
        if (this.busy || !await this.allowExecution() || this.busy) { return; }
        const operation = ++this.operation;
        const document = this.activeDocument;
        this.busy = 'script'; this.error = ''; this.changed.fire();
        try {
            const result = await this.service.runScript(this.scriptCode, this.activeRequest);
            if (operation !== this.operation) { return; }
            this.output = result.output || (result.error ? '' : 'Script completed.');
            this.error = result.error || '';
            this.symbols = result.symbols;
            const scriptVariables = result.variables;
            if (document && scriptVariables) {
                const variables = this.variableSettings[document.uri] || {};
                for (const [name, settings] of Object.entries(scriptVariables)) {
                    variables[name] = { ...variables[name], ...settings };
                }
                this.variableSettings[document.uri] = variables;
                writeSetting('variables', this.variableSettings);
            }
            this.configuration++;
            this.analysisSequence++;
        } catch (error) { if (operation === this.operation) { this.error = this.message(error); } }
        finally { if (operation === this.operation) { this.busy = undefined; } this.changed.fire(); }
        await this.analyzeActive();
    }

    variable(info: VariableInfo): VariableInfo {
        const request = this.activeDocument;
        return { ...info, ...(request ? this.variableSettings[request.uri]?.[info.name] : undefined) };
    }

    updateVariable(name: string, patch: Partial<VariableInfo>): void {
        const request = this.activeDocument;
        if (!request) { return; }
        this.variableSettings[request.uri] = { ...(this.variableSettings[request.uri] || {}), [name]: { ...this.variableSettings[request.uri]?.[name], ...patch } };
        this.configuration++;
        this.analysisSequence++;
        writeSetting('variables', this.variableSettings);
        this.changed.fire();
        void this.analyzeActive();
    }

    selectResult(id: string): void { this.selectedResultId = id; this.changed.fire(); }
    renameResult(id: string, name: string): void {
        const entry = this.history.find(item => item.id === id);
        if (entry && name.trim()) { entry.name = name.trim(); this.changed.fire(); }
    }
    deleteResult(id: string): void {
        this.history = this.history.filter(item => item.id !== id);
        if (this.selectedResultId === id) { this.selectedResultId = this.history[0]?.id; }
        this.changed.fire();
    }

    reuseGuesses(row = 0): void {
        const entry = this.currentResult;
        const request = this.activeDocument;
        if (!entry || !request || !entry.result.rows[row]) { return; }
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

    exportCsv(): void {
        const entry = this.currentResult;
        if (!entry) { return; }
        const escape = (value: unknown): string => '"' + String(value ?? '').replace(/"/g, '""') + '"';
        const csv = [entry.result.columns.map(escape).join(','), ...entry.result.rows.map(row => entry.result.columns.map(column => escape(row[column])).join(','))].join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = (entry.name.replace(/[^a-zA-Z0-9_-]/g, '-') || 'pies-results') + '.csv';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    protected async allowExecution(): Promise<boolean> {
        if (await this.trust.requestWorkspaceTrust()) { return true; }
        this.error = 'Execution is disabled in Restricted Mode. Equation editing and live checks remain available.';
        this.changed.fire();
        return false;
    }

    protected message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
}
