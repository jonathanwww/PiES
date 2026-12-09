import { DisposableCollection } from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import type { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import type { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { DiagnosticSeverity } from '@theia/core/shared/vscode-languageserver-protocol';
import * as monaco from '@theia/monaco-editor-core';
import type { Analysis } from '../../common/pies-protocol';
import type { PiesState } from '../pies-state';
import { registerPiesLanguages } from '../pies-language';
import { PiesLanguageSymbols } from './language-symbols';

const OWNER = 'pies';
const MAX_DIAGNOSTICS = 300;

/** Bridges editor lifetimes and background analysis to diagnostics and language providers. */
export class PiesEditorLanguage {
    private readonly disposables = new DisposableCollection();
    private readonly tracked = new Map<string, DisposableCollection>();
    private readonly symbols = new PiesLanguageSymbols();
    private readonly markedUris = new Set<string>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private currentUri: string | undefined;
    private lastAnalysis: Analysis | undefined;

    constructor(
        private readonly editors: EditorManager,
        private readonly state: Pick<PiesState, 'analysis' | 'worksheet' | 'onDidChange'>,
        private readonly problems: ProblemManager,
    ) {}

    initialize(): void {
        this.disposables.push(registerPiesLanguages());
        for (const language of ['pies', 'pies-python']) {
            this.disposables.push(
                monaco.languages.registerCompletionItemProvider(language, {
                    provideCompletionItems: (model, position) =>
                        this.symbols.complete(model, position),
                }),
            );
            this.disposables.push(
                monaco.languages.registerHoverProvider(language, {
                    provideHover: (model, position) => this.symbols.hover(model, position),
                }),
            );
        }
    }

    start(): void {
        this.disposables.push(this.editors.onCreated((editor) => this.track(editor)));
        this.disposables.push(
            this.editors.onCurrentEditorChanged((editor) => this.editorChanged(editor)),
        );
        this.disposables.push(
            this.editors.onActiveEditorChanged((editor) => {
                if (editor) {
                    this.editorChanged(editor);
                }
            }),
        );
        this.disposables.push(this.state.onDidChange(() => this.publishAnalysis()));
        for (const editor of this.editors.all) {
            this.track(editor);
        }
        this.editorChanged(this.editors.currentEditor || this.editors.activeEditor);
    }

    dispose(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.disposables.dispose();
        for (const disposables of this.tracked.values()) {
            disposables.dispose();
        }
    }

    /** A newly created or reopened worksheet must be analyzed even if already active. */
    opened(editor: EditorWidget): void {
        this.editorChanged(editor);
        this.scheduleAnalysis();
    }

    private isWorksheet(uri: URI): boolean {
        return uri.path.ext === '.pies' || uri.path.ext === '.pies-python';
    }

    private track(widget: EditorWidget): void {
        if (this.tracked.has(widget.id)) {
            return;
        }
        const events = new DisposableCollection();
        this.tracked.set(widget.id, events);
        if (this.isWorksheet(widget.editor.uri)) {
            widget.editor.setLanguage(
                widget.editor.uri.path.ext === '.pies-python' ? 'pies-python' : 'pies',
            );
        }
        events.push(
            widget.editor.onDocumentContentChanged(() => {
                if (this.isWorksheet(widget.editor.uri)) {
                    // Clear stale ranges immediately; no parsing or full-buffer read on this path.
                    this.clearMarkers(widget.editor.uri.toString());
                    this.state.worksheet.documentChanged();
                    this.scheduleAnalysis();
                }
            }),
        );
        const onDisposed = (): void => {
            events.dispose();
            this.tracked.delete(widget.id);
            const uri = widget.editor.uri.toString();
            if (
                !this.editors.all.some(
                    (other) => other !== widget && other.editor.uri.toString() === uri,
                )
            ) {
                this.clearMarkers(uri);
                this.symbols.remove(uri);
            }
        };
        widget.disposed.connect(onDisposed);
        events.push({ dispose: () => widget.disposed.disconnect(onDisposed) });
    }

    private editorChanged(widget: EditorWidget | undefined): void {
        if (!widget) {
            this.currentUri = undefined;
            this.state.worksheet.documentChanged();
            this.scheduleAnalysis();
            return;
        }
        this.track(widget);
        const uri = widget.editor.uri.toString();
        if (uri !== this.currentUri) {
            this.currentUri = uri;
            this.state.worksheet.documentChanged();
            if (this.isWorksheet(widget.editor.uri)) {
                this.scheduleAnalysis();
            }
        }
    }

    private scheduleAnalysis(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            // PiesState serializes requests and rejects obsolete document versions.
            void this.state.worksheet.analyzeActive();
        }, 180);
    }

    private clearMarkers(uri: string): void {
        if (this.markedUris.delete(uri)) {
            this.problems.setMarkers(new URI(uri), OWNER, []);
        }
    }

    private publishAnalysis(): void {
        if (!this.state.worksheet.analysisCurrent) {
            const editor = this.editors.currentEditor || this.editors.activeEditor;
            if (editor) {
                this.clearMarkers(editor.editor.uri.toString());
            }
            return;
        }
        const analysis = this.state.analysis.analysis;
        if (!analysis || analysis === this.lastAnalysis) {
            return;
        }
        const editor = this.editors.all.find(
            (candidate) => candidate.editor.uri.toString() === analysis.uri,
        );
        if (!editor || editor.editor.document.version !== analysis.version) {
            return;
        }
        this.lastAnalysis = analysis;
        const diagnostics = analysis.diagnostics.slice(0, MAX_DIAGNOSTICS).map((diagnostic) => ({
            range: diagnostic.range,
            message: diagnostic.message,
            code: diagnostic.code,
            source: 'PiES',
            severity:
                diagnostic.severity === 'error'
                    ? DiagnosticSeverity.Error
                    : diagnostic.severity === 'warning'
                      ? DiagnosticSeverity.Warning
                      : DiagnosticSeverity.Information,
        }));
        if (analysis.diagnostics.length > MAX_DIAGNOSTICS) {
            diagnostics.push({
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                message:
                    `Showing the first ${MAX_DIAGNOSTICS} of ${analysis.diagnostics.length} PiES diagnostics. ` +
                    'Fix these to reveal the remaining diagnostics.',
                code: 'diagnostic-limit',
                source: 'PiES',
                severity: DiagnosticSeverity.Information,
            });
        }
        this.problems.setMarkers(new URI(analysis.uri), OWNER, diagnostics);
        if (diagnostics.length) {
            this.markedUris.add(analysis.uri);
        } else {
            this.markedUris.delete(analysis.uri);
        }

        this.symbols.update(analysis);
    }
}
