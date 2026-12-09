import type {
    Analysis,
    AnalyzeRequest,
    ExecutionResult,
    ObjectKind,
    PiesService,
    VariableInfo,
} from '../../common/pies-protocol';
import type { AnalysisState } from './analysis';
import type { DocumentsState } from './documents';
import type { ObjectsState } from './objects';
import type { SessionState } from './session';
import { ExpectedDocument, WorksheetRequest, worksheetSnapshot } from './types';

/**
 * Sequences worksheet actions across three independent owners. Documents capture
 * editor sources, Objects store metadata, and Analysis consumes detached requests.
 * None of those domains reaches back into this coordinator or another domain.
 */
export class WorksheetCoordinator {
    constructor(
        private readonly documents: DocumentsState,
        private readonly objects: ObjectsState,
        private readonly checks: AnalysisState,
        private readonly session: SessionState,
    ) {}

    get activeDocument(): DocumentsState['activeDocument'] {
        return this.documents.activeDocument;
    }
    get analysis(): Analysis | undefined {
        return this.checks.analysis;
    }
    get checking(): boolean {
        return this.checks.analyzing;
    }
    get analysisCurrent(): boolean {
        return this.checks.isCurrent(this.activeDocument);
    }
    get validationError(): string {
        return this.checks.validationErrorFor(this.activeDocument);
    }
    get savedDocuments(): ReadonlyMap<string, AnalyzeRequest> {
        return this.documents.savedDocuments;
    }

    captureRequest(): WorksheetRequest | undefined {
        const source = this.documents.captureSource();
        return source
            ? worksheetSnapshot({ ...source, ...this.objects.snapshot(source.uri) })
            : undefined;
    }

    metadataSnapshot(uri: string): Pick<AnalyzeRequest, 'variables' | 'parameters' | 'functions'> {
        return this.objects.snapshot(uri);
    }

    analyzeActive(): Promise<void> {
        const request = this.captureRequest();
        if (request) {
            this.documents.remember(request);
        }
        return this.checks.analyze(request);
    }

    /** Editor events invalidate immediately; their debounce controls the next check. */
    documentChanged(): void {
        this.checks.invalidate();
        this.session.notify();
    }

    executionEnvironmentChanged(): void {
        this.session.configurationChanged();
        this.checks.invalidate();
    }

    resetForProject(documents: readonly AnalyzeRequest[] = [], migrateDrafts = false): void {
        this.checks.resetForProject();
        this.documents.resetForProject(documents);
        this.objects.resetForProject(documents, migrateDrafts);
    }

    acceptsDocument(uri: string): boolean {
        return this.documents.projectDocumentFilter(uri);
    }

    setProjectDocumentFilter(predicate: (uri: string) => boolean): void {
        this.documents.setProjectDocumentFilter(predicate);
        this.checks.resetForProject();
        this.session.notify();
        void this.analyzeActive();
    }

    async replaceDocumentText(text: string, expected: ExpectedDocument): Promise<void> {
        this.documents.replaceDocumentText(text, expected);
        this.documentChanged();
        await this.analyzeActive();
    }

    variable(info: VariableInfo): VariableInfo {
        return this.objects.variable(info, this.activeDocument?.uri);
    }

    objectMetadata(kind: ObjectKind, name: string): Partial<VariableInfo> {
        return this.objects.objectMetadata(kind, name, this.activeDocument?.uri);
    }

    updateVariable(name: string, patch: Partial<VariableInfo>): void {
        this.updateObjects('variables', [name], patch);
    }

    updateObjects(kind: ObjectKind, names: readonly string[], patch: Partial<VariableInfo>): void {
        if (!this.activeDocument || !names.length) {
            return;
        }
        if (!this.analysisCurrent || !this.analysis) {
            throw new Error(
                'Wait for the current worksheet to finish checking before editing objects.',
            );
        }
        this.objects.applyPatch(this.analysis, kind, names, patch);
        this.executionEnvironmentChanged();
        this.session.notify();
        void this.analyzeActive();
    }

    async reuseGuesses(
        values: Readonly<Record<string, unknown>>,
        expected: ExpectedDocument,
    ): Promise<void> {
        const current = this.activeDocument;
        if (
            !current ||
            current.uri !== expected.uri ||
            current.version !== expected.version ||
            (expected.projectId !== undefined && current.projectId !== expected.projectId) ||
            !this.analysisCurrent ||
            !this.analysis ||
            this.session.busy
        ) {
            throw new Error('The worksheet changed while loading result values.');
        }
        this.objects.reuseGuesses(current.uri, this.analysis.variables, values);
        this.executionEnvironmentChanged();
        this.session.notify();
        await this.analyzeActive();
    }

    /** Merge against the script's input so edits made during execution retain ownership. */
    applyScriptChanges(request: WorksheetRequest, result: ExecutionResult): void {
        this.objects.mergeScriptMetadata('variables', request, result.variables);
        this.objects.mergeScriptMetadata('parameters', request, result.parameters);
        this.objects.mergeScriptMetadata('functions', request, result.functions);
        if (result.document) {
            this.documents.applyScriptDocument(result.document, request);
        }
    }

    acceptSweepPreview(preview: Awaited<ReturnType<PiesService['previewSweep']>>): void {
        if (this.analysisCurrent) {
            this.checks.acceptSweepPreview(preview);
        }
    }
}
