import type { WorksheetCoordinator } from './worksheet';
import type { PythonState } from './python';
import type { ResultsState } from './results';
import type { SessionState, StateToken } from './session';
import type { SettingsState } from './settings';
import type { SolveProgress } from '../../common/pies-protocol';
import type { ExpectedDocument } from './types';
import { deriveSolveStatus, SolveStatus } from '../pies-solve-status';

/** Solve lifecycle, cancellation, sweep previews, and worker progress events. */
export class JobsState {
    constructor(
        private readonly worksheet: WorksheetCoordinator,
        private readonly python: PythonState,
        private readonly results: ResultsState,
        private readonly session: SessionState,
        private readonly settings: SettingsState,
    ) {}

    private progressValue: SolveProgress | undefined;
    get progress(): SolveProgress | undefined {
        return this.progressValue;
    }

    private activeJobId: string | undefined;
    private activeToken: StateToken | undefined;

    private cancellationTask: Promise<void> | undefined;

    private solveErrorSnapshot:
        { uri: string; version: number; configuration: number; message: string } | undefined;

    resetForProject(): void {
        this.progressValue = undefined;
        this.activeJobId = undefined;
        this.activeToken = undefined;
        this.solveErrorSnapshot = undefined;
    }

    get solveError(): string {
        const document = this.worksheet.activeDocument;
        const failed = this.solveErrorSnapshot;
        return document &&
            failed &&
            failed.uri === document.uri &&
            failed.version === document.version &&
            failed.configuration === this.session.configuration
            ? failed.message
            : '';
    }

    get solveStatus(): SolveStatus {
        return deriveSolveStatus({
            document: this.worksheet.activeDocument,
            analysis: this.worksheet.analysis,
            analysisCurrent: this.worksheet.analysisCurrent,
            checking: this.worksheet.checking,
            busy: this.session.busy,
            method: this.settings.method,
            latestSolve: this.results.latestSolveStatus,
            analysisError: this.worksheet.validationError,
            solveError: this.solveError,
        });
    }

    async solve(
        expected: ExpectedDocument | undefined = this.worksheet.activeDocument,
    ): Promise<void> {
        const project = this.session.captureProject();
        if (this.session.busy || !(await this.session.allowExecution()) || this.session.busy) {
            return;
        }
        if (!this.session.isCurrent(project)) {
            return;
        }
        if (
            expected &&
            ((expected.projectId !== undefined && expected.projectId !== this.session.projectId) ||
                expected.uri !== this.worksheet.activeDocument?.uri ||
                expected.version !== this.worksheet.activeDocument.version)
        ) {
            this.session.error =
                'The worksheet changed before execution started. Run the action again.';
            this.session.notify();
            return;
        }
        // Capture and send the complete current document. A previous analysis can be stale.
        const request = this.worksheet.captureRequest();
        if (!request) {
            this.session.error = 'Open a PiES equation document to solve.';
            this.session.notify();
            return;
        }
        const operation = this.session.beginOperation('solve');
        const configuration = this.session.configuration;
        this.activeToken = operation;
        this.solveErrorSnapshot = undefined;
        this.session.error = '';
        this.session.notify();
        try {
            const jobId = `${Date.now()}-${operation.operation}-${Math.random().toString(36).slice(2)}`;
            this.activeJobId = jobId;
            this.progressValue = {
                kind: 'progress',
                jobId,
                uri: request.uri,
                version: request.version,
                projectId: this.session.projectId,
                elapsedMs: 0,
                phase: 'starting',
            };
            const result = await this.session.service().solve({
                ...request,
                jobId,
                configuration,
                method: this.settings.method,
                tolerance: this.settings.tolerance,
                maxIterations: this.settings.maxIterations,
                blockSolving: this.settings.blockSolving,
            });
            if (!this.session.isCurrent(operation)) {
                return;
            }
            if (this.progressValue) {
                this.progressValue = {
                    ...this.progressValue,
                    blocks: result.blocks,
                    failedBlock: result.failedBlock,
                    elapsedMs: result.elapsedMs,
                    phase: result.success ? 'completed' : 'failed',
                };
            }
            const entry = await this.results.acceptSolveResult(result, configuration, operation);
            if (!entry || !this.session.isCurrent(operation)) {
                return;
            }
            this.session.output = result.output || result.message;
            if (!result.success) {
                this.session.error = result.message;
            }
            this.session.appendOutput(entry.name, this.session.output, !result.success);
        } catch (error) {
            if (this.session.isCurrent(operation)) {
                this.session.error = this.session.message(error);
                this.solveErrorSnapshot = {
                    uri: request.uri,
                    version: request.version,
                    configuration,
                    message: this.session.error,
                };
                this.session.appendOutput('Solve', this.session.error, true);
            }
        } finally {
            if (this.session.finishOperation(operation)) {
                this.activeJobId = undefined;
                this.activeToken = undefined;
            }
            this.session.notify();
        }
    }

    cancel(): Promise<void> {
        if (this.cancellationTask) {
            return this.cancellationTask;
        }
        if (!this.session.busy || this.session.busy === 'project') {
            return Promise.resolve();
        }
        const operation = this.session.beginCancellation();
        let namespaceReset = false;
        this.cancellationTask = (async () => {
            try {
                await this.session.service().cancel();
                if (this.session.isCurrent(operation)) {
                    this.session.output = 'Calculation stopped.';
                    this.session.appendOutput('Stopped', this.session.output);
                    await this.results.refreshResults(operation);
                }
            } catch (error) {
                if (this.session.isCurrent(operation)) {
                    this.session.error = this.session.message(error);
                    this.python.resetNamespace();
                    namespaceReset = true;
                    this.session.appendOutput('Stop', this.session.error, true);
                }
            } finally {
                if (this.session.finishOperation(operation)) {
                    this.activeJobId = undefined;
                    this.activeToken = undefined;
                    if (this.progressValue) {
                        this.progressValue = {
                            ...this.progressValue,
                            phase: 'cancelled',
                            blocks: this.results.currentResult?.result.blocks,
                        };
                    }
                }
            }
        })().finally(() => {
            this.cancellationTask = undefined;
            this.session.notify();
            if (namespaceReset) {
                return this.worksheet.analyzeActive();
            }
        });
        return this.cancellationTask;
    }

    async previewSweep(): Promise<void> {
        const source = this.worksheet.captureRequest();
        const project = this.session.captureProject();
        if (
            !source ||
            this.session.busy ||
            !(await this.session.allowExecution()) ||
            this.session.busy
        ) {
            return;
        }
        if (
            !this.session.isCurrent(project) ||
            source.uri !== this.worksheet.activeDocument?.uri ||
            source.version !== this.worksheet.activeDocument.version
        ) {
            return;
        }
        const operation = this.session.beginOperation('script');
        this.session.error = '';
        this.session.notify();
        try {
            const preview = await this.session.service().previewSweep(source);
            if (!this.session.isCurrent(operation)) {
                return;
            }
            this.worksheet.acceptSweepPreview(preview);
            this.session.appendOutput(
                'Sweep preview',
                `${preview.count.toLocaleString()} runs.\n${preview.output || ''}`,
            );
        } catch (error) {
            if (this.session.isCurrent(operation)) {
                this.session.error = this.session.message(error);
            }
        } finally {
            this.session.finishOperation(operation);
            this.session.notify();
        }
    }

    acceptJobEvent(event: SolveProgress): void {
        if (event.projectId && event.projectId !== this.session.projectId) {
            return;
        }
        if (event.kind === 'reset') {
            this.python.resetNamespace();
            this.session.notify();
            void this.worksheet.analyzeActive();
            return;
        }
        if (
            event.jobId !== this.activeJobId ||
            !this.activeToken ||
            !this.session.isCurrent(this.activeToken)
        ) {
            return;
        }
        this.progressValue = { ...this.progressValue, ...event };
        if (event.dataset) {
            this.results.acceptLiveDataset(event.dataset, event.jobId!);
        }
        if (event.kind === 'row') {
            this.results.scheduleRefresh(this.activeToken);
        }
        this.session.notify();
    }
}
