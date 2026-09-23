import { inject, injectable } from '@theia/core/shared/inversify';
import { Command, CommandContribution, CommandRegistry, DisposableCollection, MenuContribution, MenuModelRegistry } from '@theia/core/lib/common';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import URI from '@theia/core/lib/common/uri';
import { ApplicationShell, FrontendApplication, FrontendApplicationContribution, KeybindingContribution, KeybindingRegistry, WidgetManager } from '@theia/core/lib/browser';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { DiagnosticSeverity } from '@theia/core/shared/vscode-languageserver-protocol';
import * as monaco from '@theia/monaco-editor-core';
import { Analysis } from '../common/pies-protocol';
import { PiesState } from './pies-state';
import { PiesProjectContribution } from './pies-project-contribution';
import { PiesPanelRegistry } from './module-sdk/panels';
import { PIES_EXAMPLE, registerPiesLanguages } from './pies-language';

export namespace PiesCommands {
    export const SOLVE: Command = { id: 'pies.solve', label: 'Solve Worksheet', category: 'PiES' };
    export const STOP: Command = { id: 'pies.stop', label: 'Stop Solver', category: 'PiES' };
    export const OPEN: Command = { id: 'pies.openWorkbench', label: 'Open Workbench', category: 'PiES' };
    export const NEW: Command = { id: 'pies.newWorksheet', label: 'New Worksheet', category: 'PiES' };
    export const EXAMPLE: Command = { id: 'pies.openExample', label: 'Open Example', category: 'PiES' };
}

interface SymbolItem {
    name: string;
    key: string;
    kind: monaco.languages.CompletionItemKind;
    detail: string;
}

interface LanguageSnapshot {
    version: number;
    symbols: Map<string, SymbolItem>;
    sorted: SymbolItem[];
}

const OWNER = 'pies';
const MAX_DIAGNOSTICS = 300;
const MAX_COMPLETIONS = 100;
const MENU = ['menubar', 'pies'];

/** Theia owns editing; the background Python service owns equation semantics. */
@injectable()
export class PiesContribution implements FrontendApplicationContribution, CommandContribution, MenuContribution, KeybindingContribution {
    @inject(EditorManager) protected readonly editors!: EditorManager;
    @inject(PiesState) protected readonly state!: PiesState;
    @inject(ProblemManager) protected readonly problems!: ProblemManager;
    @inject(FileService) protected readonly files!: FileService;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(WidgetManager) protected readonly widgets!: WidgetManager;
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;
    @inject(PiesPanelRegistry) protected readonly panelRegistry!: PiesPanelRegistry;
    @inject(PiesProjectContribution) protected readonly projects!: PiesProjectContribution;

    protected readonly disposables = new DisposableCollection();
    protected readonly tracked = new Map<string, DisposableCollection>();
    protected readonly snapshots = new Map<string, LanguageSnapshot>();
    protected readonly markedUris = new Set<string>();
    protected timer: ReturnType<typeof setTimeout> | undefined;
    protected currentUri: string | undefined;
    protected lastAnalysis: Analysis | undefined;

    initialize(): void {
        this.disposables.push(registerPiesLanguages());
        for (const language of ['pies', 'pies-python']) {
            this.disposables.push(monaco.languages.registerCompletionItemProvider(language, {
                provideCompletionItems: (model, position) => this.complete(model, position)
            }));
            this.disposables.push(monaco.languages.registerHoverProvider(language, {
                provideHover: (model, position) => this.hover(model, position)
            }));
        }
    }

    onStart(): void {
        this.disposables.push(this.editors.onCreated(editor => this.track(editor)));
        this.disposables.push(this.editors.onCurrentEditorChanged(editor => this.editorChanged(editor)));
        this.disposables.push(this.editors.onActiveEditorChanged(editor => {
            if (editor) {
                this.editorChanged(editor);
            }
        }));
        this.disposables.push(this.state.onDidChange(() => this.publishAnalysis()));
        for (const editor of this.editors.all) {
            this.track(editor);
        }
        this.editorChanged(this.editors.currentEditor || this.editors.activeEditor);
    }

    async initializeLayout(_app: FrontendApplication): Promise<void> {
        await this.ensurePanels();
        await this.openWorkbench(false);
        if (!this.editors.all.length) {
            await this.openExample();
        }
    }

    async onDidInitializeLayout(): Promise<void> {
        // Add newly introduced panels to restored layouts as well as new ones.
        await this.ensurePanels();
    }

    onStop(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.disposables.dispose();
        for (const disposables of this.tracked.values()) {
            disposables.dispose();
        }
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(PiesCommands.SOLVE, { execute: async () => {
            const calculation = this.state.solve();
            await this.openPanel('results');
            await calculation;
        }, isEnabled: () => this.state.solveStatus.canSolve });
        commands.registerCommand(PiesCommands.STOP, { execute: () => this.state.cancel() });
        commands.registerCommand(PiesCommands.OPEN, { execute: () => this.openWorkbench() });
        commands.registerCommand(PiesCommands.NEW, { execute: () => this.newWorksheet() });
        commands.registerCommand(PiesCommands.EXAMPLE, { execute: () => this.openExample() });
        for (const panel of this.panelRegistry.panels) {
            commands.registerCommand({ id: `pies.panel.${panel.kind}`, label: `Open ${panel.label}`, category: 'PiES' }, { execute: () => this.openPanel(panel.kind) });
        }
        commands.registerCommand({ id: 'pies.reviewScriptChanges', label: 'Review Script Changes', category: 'PiES' }, { execute: async () => {
            const change = this.state.pendingDocumentChange;
            if (change) {
                const name = change.syntax === 'python' ? 'script-changes.pies-python' : 'script-changes.pies';
                await this.openText(name, change.text, true);
                this.state.pendingDocumentChange = undefined;
            }
        } });
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerSubmenu(MENU, 'PiES', { sortString: '7' });
        for (const [index, command] of [PiesCommands.SOLVE, PiesCommands.STOP, PiesCommands.OPEN, PiesCommands.NEW, PiesCommands.EXAMPLE].entries()) {
            menus.registerMenuAction([...MENU, 'actions'], { commandId: command.id, order: String(index) });
        }
        for (const [index, panel] of this.panelRegistry.panels.entries()) {
            menus.registerMenuAction([...MENU, 'views'], { commandId: `pies.panel.${panel.kind}`, order: String(index) });
        }
    }

    registerKeybindings(keys: KeybindingRegistry): void {
        keys.registerKeybindings(
            { command: PiesCommands.SOLVE.id, keybinding: 'f9' },
            { command: PiesCommands.STOP.id, keybinding: 'shift+f9' }
        );
    }

    protected isWorksheet(uri: URI): boolean {
        return uri.path.ext === '.pies' || uri.path.ext === '.pies-python';
    }

    protected track(widget: EditorWidget): void {
        if (this.tracked.has(widget.id)) {
            return;
        }
        const events = new DisposableCollection();
        this.tracked.set(widget.id, events);
        if (this.isWorksheet(widget.editor.uri)) {
            widget.editor.setLanguage(widget.editor.uri.path.ext === '.pies-python' ? 'pies-python' : 'pies');
        }
        events.push(widget.editor.onDocumentContentChanged(() => {
            if (this.isWorksheet(widget.editor.uri)) {
                // Clear stale ranges immediately; no parsing or full-buffer read on this path.
                this.clearMarkers(widget.editor.uri.toString());
                this.state.documentChanged();
                this.scheduleAnalysis();
            }
        }));
        widget.disposed.connect(() => {
            events.dispose();
            this.tracked.delete(widget.id);
            const uri = widget.editor.uri.toString();
            if (!this.editors.all.some(other => other !== widget && other.editor.uri.toString() === uri)) {
                this.clearMarkers(uri);
                this.snapshots.delete(uri);
            }
        });
    }

    protected editorChanged(widget: EditorWidget | undefined): void {
        if (!widget) {
            this.currentUri = undefined;
            this.state.documentChanged();
            this.scheduleAnalysis();
            return;
        }
        this.track(widget);
        const uri = widget.editor.uri.toString();
        if (uri !== this.currentUri) {
            this.currentUri = uri;
            this.state.documentChanged();
            if (this.isWorksheet(widget.editor.uri)) {
                this.scheduleAnalysis();
            }
        }
    }

    protected scheduleAnalysis(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            // PiesState serializes requests and rejects obsolete document versions.
            void this.state.analyzeActive();
        }, 180);
    }

    protected clearMarkers(uri: string): void {
        if (this.markedUris.delete(uri)) {
            this.problems.setMarkers(new URI(uri), OWNER, []);
        }
    }

    protected publishAnalysis(): void {
        if (!this.state.analysisCurrent) {
            const editor = this.editors.currentEditor || this.editors.activeEditor;
            if (editor) {
                this.clearMarkers(editor.editor.uri.toString());
            }
            return;
        }
        const analysis = this.state.analysis;
        if (!analysis || analysis === this.lastAnalysis) {
            return;
        }
        const editor = this.editors.all.find(candidate => candidate.editor.uri.toString() === analysis.uri);
        if (!editor || editor.editor.document.version !== analysis.version) {
            return;
        }
        this.lastAnalysis = analysis;
        const diagnostics = analysis.diagnostics.slice(0, MAX_DIAGNOSTICS).map(diagnostic => ({
            range: diagnostic.range,
            message: diagnostic.message,
            code: diagnostic.code,
            source: 'PiES',
            severity: diagnostic.severity === 'error' ? DiagnosticSeverity.Error
                : diagnostic.severity === 'warning' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information
        }));
        if (analysis.diagnostics.length > MAX_DIAGNOSTICS) {
            diagnostics.push({
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                message: `Showing the first ${MAX_DIAGNOSTICS} of ${analysis.diagnostics.length} PiES diagnostics. Fix these to reveal the remaining diagnostics.`,
                code: 'diagnostic-limit', source: 'PiES', severity: DiagnosticSeverity.Information
            });
        }
        this.problems.setMarkers(new URI(analysis.uri), OWNER, diagnostics);
        if (diagnostics.length) {
            this.markedUris.add(analysis.uri);
        } else {
            this.markedUris.delete(analysis.uri);
        }

        // Index once per completed analysis. Completion does a binary prefix lookup,
        // rather than scanning thousands of equations on every editor request.
        const symbols = new Map<string, SymbolItem>();
        const add = (name: string, kind: monaco.languages.CompletionItemKind, detail: string): void => {
            symbols.set(name, { name, key: name.toLowerCase(), kind, detail });
        };
        for (const name of analysis.functions) {
            add(name, monaco.languages.CompletionItemKind.Function, 'Function available in the PiES namespace');
        }
        for (const variable of analysis.variables) {
            const bounds = `${variable.lower ?? '−∞'} ≤ ${variable.name} ≤ ${variable.upper ?? '∞'}`;
            add(variable.name, monaco.languages.CompletionItemKind.Variable,
                `Unknown · initial ${variable.initial}${variable.unit ? ` · ${variable.unit}` : ''}\n\n${bounds}`);
        }
        for (const parameter of analysis.parameters) {
            add(parameter.name, monaco.languages.CompletionItemKind.Constant, `Parameter · ${parameter.expression}`);
        }
        const sorted = [...symbols.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        this.snapshots.delete(analysis.uri);
        this.snapshots.set(analysis.uri, { version: analysis.version, symbols, sorted });
        while (this.snapshots.size > 20) {
            this.snapshots.delete(this.snapshots.keys().next().value!);
        }
    }

    protected complete(model: monaco.editor.ITextModel, position: monaco.Position): monaco.languages.CompletionList {
        const word = model.getWordUntilPosition(position);
        const prefix = word.word.toLowerCase();
        const sorted = this.snapshots.get(model.uri.toString())?.sorted || [];
        let low = 0;
        let high = sorted.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (sorted[middle].key < prefix) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        const suggestions: monaco.languages.CompletionItem[] = [];
        while (low < sorted.length && suggestions.length < MAX_COMPLETIONS && sorted[low].key.startsWith(prefix)) {
            const symbol = sorted[low++];
            suggestions.push({
                label: symbol.name, kind: symbol.kind, insertText: symbol.name, detail: symbol.detail,
                range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
            });
        }
        return { suggestions, incomplete: low < sorted.length && sorted[low].key.startsWith(prefix) };
    }

    protected hover(model: monaco.editor.ITextModel, position: monaco.Position): monaco.languages.Hover | undefined {
        const snapshot = this.snapshots.get(model.uri.toString());
        if (!snapshot || snapshot.version !== model.getVersionId()) {
            return undefined;
        }
        const word = model.getWordAtPosition(position);
        const symbol = word && snapshot.symbols.get(word.word);
        if (!word || !symbol) {
            return undefined;
        }
        return {
            range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn),
            contents: [{ value: `**${this.escapeMarkdown(symbol.name)}**\n\n${this.escapeMarkdown(symbol.detail)}` }]
        };
    }

    protected escapeMarkdown(text: string): string {
        return text.replace(/[\\`*_{}\[\]()<>#+.!|]/g, '\\$&');
    }

    protected async openWorkbench(activate = true): Promise<void> {
        await this.openPanel('objects', activate);
    }

    protected async ensurePanels(): Promise<void> {
        for (const panel of this.panelRegistry.panels) {
            const widget = await this.widgets.getOrCreateWidget(panel.id);
            if (!widget.isAttached) { await this.shell.addWidget(widget, { area: panel.area, rank: panel.rank }); }
        }
    }

    protected async openPanel(kind: string, activate = true): Promise<void> {
        const panel = this.panelRegistry.panels.find(item => item.kind === kind);
        if (!panel) { throw new Error(`Unknown PiES panel: ${kind}`); }
        const widget = await this.widgets.getOrCreateWidget(panel.id);
        if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: panel.area, rank: panel.rank });
        }
        await this.shell.revealWidget(widget.id);
        if (activate) {
            await this.shell.activateWidget(widget.id);
        }
    }

    protected async openExample(): Promise<void> {
        await this.openText('welcome.pies', PIES_EXAMPLE, false);
    }

    protected async newWorksheet(): Promise<void> {
        await this.openText('worksheet.pies', '# PiES worksheet\n# Use = for equations and := for parameters. Press F9 to solve.\n\nx + y = 10\nx - y = 2\n', true);
    }

    protected async openText(filename: string, text: string, unique: boolean): Promise<void> {
        if (await this.projects.openTextIfImported(filename, text, unique)) { return; }
        const roots = await this.workspace.roots;
        let uri: URI;
        let addText = false;
        if (roots.length) {
            uri = roots[0].resource.resolve(filename);
            let index = 2;
            while (unique && await this.files.exists(uri)) {
                const extension = filename.endsWith('.pies-python') ? '.pies-python' : '.pies';
                uri = roots[0].resource.resolve(`${filename.slice(0, -extension.length)}-${index++}${extension}`);
            }
            if (!await this.files.exists(uri)) {
                await this.files.createFile(uri, BinaryBuffer.fromString(text));
            }
        } else {
            const extension = filename.endsWith('.pies-python') ? '.pies-python' : '.pies';
            uri = new URI(`untitled:${unique ? `worksheet-${Date.now()}${extension}` : filename}`);
            addText = !this.editors.all.some(editor => editor.editor.uri.toString() === uri.toString());
        }
        const editor = await this.editors.open(uri, { mode: 'activate' });
        editor.editor.setLanguage(filename.endsWith('.pies-python') ? 'pies-python' : 'pies');
        if (addText && !editor.editor.document.getText()) {
            editor.editor.executeEdits([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: text }]);
        }
        this.editorChanged(editor);
        this.scheduleAnalysis();
    }
}
