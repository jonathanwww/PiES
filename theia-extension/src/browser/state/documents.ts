import type { SessionState } from './session';
import type { EditorManager } from '@theia/editor/lib/browser';
import type { editor as MonacoEditor } from '@theia/monaco-editor-core';
import type { AnalyzeRequest, ExecutionResult } from '../../common/pies-protocol';
import { ExpectedDocument, WorksheetSource, worksheetSnapshot } from './types';

/** Editor snapshots and safe, undoable document changes. */
export class DocumentsState {
    constructor(
        private readonly session: SessionState,
        private readonly editors: () => EditorManager,
    ) {}

    private saved = new Map<string, AnalyzeRequest>();
    get savedDocuments(): ReadonlyMap<string, AnalyzeRequest> {
        return this.saved;
    }

    private documentFilter: (uri: string) => boolean = () => true;
    projectDocumentFilter(uri: string): boolean {
        return this.documentFilter(uri);
    }

    private pendingChange: ExecutionResult['document'];
    get pendingDocumentChange(): ExecutionResult['document'] {
        return this.pendingChange;
    }

    clearPendingDocumentChange(): void {
        this.pendingChange = undefined;
        this.session.notify();
    }

    resetForProject(documents: readonly AnalyzeRequest[] = []): void {
        this.saved = new Map(
            documents.map((document) => [document.uri, worksheetSnapshot(document)]),
        );
        this.pendingChange = undefined;
    }

    remember(request: AnalyzeRequest): void {
        this.saved.set(request.uri, worksheetSnapshot(request));
    }

    get activeDocument():
        { projectId: string; uri: string; version: number; syntax: 'pies' | 'python' } | undefined {
        const editor = this.editors().currentEditor || this.editors().activeEditor;
        if (!editor || editor.isDisposed) {
            return undefined;
        }
        const uri = editor.editor.uri.toString();
        if (!this.projectDocumentFilter(uri)) {
            return undefined;
        }
        const path = editor.editor.uri.path.toString().toLowerCase();
        if (!path.endsWith('.pies') && !path.endsWith('.pies-python')) {
            return undefined;
        }
        return {
            projectId: this.session.projectId,
            uri,
            version: editor.editor.document.version,
            syntax: path.endsWith('.pies-python') ? 'python' : 'pies',
        };
    }

    captureSource(): WorksheetSource | undefined {
        const current = this.activeDocument;
        const editor = this.editors().currentEditor || this.editors().activeEditor;
        if (!current || !editor) {
            return undefined;
        }
        return Object.freeze({
            ...current,
            projectId: this.session.projectId,
            text: editor.editor.document.getText(),
        });
    }

    get documentName(): string {
        if (!this.activeDocument) {
            return 'No equation document';
        }
        const editor = this.editors().currentEditor || this.editors().activeEditor;
        return editor?.editor.uri.path.base || 'No equation document';
    }

    replaceDocumentText(text: string, expected: ExpectedDocument): void {
        const request = this.captureSource();
        if (
            typeof text !== 'string' ||
            (expected.projectId !== undefined && expected.projectId !== this.session.projectId) ||
            !request ||
            request.uri !== expected.uri ||
            request.version !== expected.version
        ) {
            throw new Error('The worksheet changed; refresh the module before applying changes.');
        }
        this.applyScriptDocument({ ...expected, text, syntax: request.syntax }, request);
    }

    /** Keep editors from another project visible without treating them as this project's inputs. */
    setProjectDocumentFilter(predicate: (uri: string) => boolean): void {
        this.documentFilter = predicate;
    }

    applyScriptDocument(
        change: NonNullable<ExecutionResult['document']>,
        request: AnalyzeRequest,
    ): void {
        const editor = (this.editors().all || [this.editors().currentEditor]).find(
            (item) => item && item.editor.uri.toString() === change.uri,
        );
        if (
            change.uri !== request.uri ||
            change.version !== request.version ||
            !editor ||
            editor.editor.document.version !== change.version
        ) {
            this.pendingChange = change;
            this.session.error = [
                this.session.error,
                'The worksheet changed while the script ran. Its proposed equation changes are available in Script; your edits were preserved.',
            ]
                .filter(Boolean)
                .join('\n');
            return;
        }
        const model = (
            editor.editor.document as unknown as { textEditorModel?: MonacoEditor.ITextModel }
        ).textEditorModel;
        if (model) {
            // Theia executeEdits uses applyEdits for hidden editors, bypassing
            // Undo. Push through the model's undo stack even in a background tab.
            model.pushStackElement();
            model.pushEditOperations(
                null,
                [{ range: model.getFullModelRange(), text: change.text }],
                () => null,
            );
            model.pushStackElement();
        } else {
            const lines = request.text.split('\n');
            editor.editor.executeEdits([
                {
                    range: {
                        start: { line: 0, character: 0 },
                        end: { line: lines.length - 1, character: lines[lines.length - 1].length },
                    },
                    newText: change.text,
                },
            ]);
        }
        this.pendingChange = undefined;
    }
}
