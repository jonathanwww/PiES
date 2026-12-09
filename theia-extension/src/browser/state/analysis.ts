import type { SessionState, StateToken } from './session';
import type { Analysis, PiesService } from '../../common/pies-protocol';
import type { ExpectedDocument, WorksheetRequest } from './types';
import { worksheetSnapshot } from './types';

interface AnalysisInput {
    readonly request: WorksheetRequest | undefined;
    readonly project: StateToken;
    readonly sequence: number;
    readonly submission: number;
}

/** Coalesces immutable inputs; document selection and request capture belong to the coordinator. */
export class AnalysisState {
    constructor(private readonly session: SessionState) {}

    private value: Analysis | undefined;
    get analysis(): Analysis | undefined {
        return this.value;
    }
    private checking = false;
    get analyzing(): boolean {
        return this.checking;
    }
    private sequence = 0;
    private submission = 0;
    private acceptedSequence = -1;
    private acceptedProject: StateToken | undefined;
    private task: Promise<void> | undefined;
    private pending: AnalysisInput | undefined;
    private error = '';
    private failed: AnalysisInput | undefined;

    invalidate(): void {
        this.sequence++;
    }

    resetForProject(): void {
        this.invalidate();
        this.pending = undefined;
        this.value = undefined;
        this.acceptedProject = undefined;
        this.error = '';
        this.failed = undefined;
    }

    isCurrent(document: ExpectedDocument | undefined): boolean {
        return (
            this.acceptedSequence === this.sequence &&
            !!document &&
            !!this.value &&
            !!this.acceptedProject &&
            this.session.isCurrent(this.acceptedProject) &&
            (document.projectId === undefined ||
                document.projectId === this.acceptedProject.projectId) &&
            this.value.uri === document.uri &&
            this.value.version === document.version
        );
    }

    validationErrorFor(document: ExpectedDocument | undefined): string {
        return document &&
            this.failed?.request &&
            this.session.isCurrent(this.failed.project) &&
            (document.projectId === undefined ||
                document.projectId === this.failed.project.projectId) &&
            this.failed.sequence === this.sequence &&
            this.failed.request.uri === document.uri &&
            this.failed.request.version === document.version
            ? this.error
            : '';
    }

    get sweepPreview(): Analysis['sweep'] {
        return this.value?.sweep;
    }

    acceptSweepPreview(preview: Awaited<ReturnType<PiesService['previewSweep']>>): void {
        if (this.isCurrent(preview)) {
            this.value = { ...this.value!, sweep: { count: preview.count, exact: true } };
        }
    }

    analyze(request: WorksheetRequest | undefined): Promise<void> {
        this.pending = {
            request: request ? worksheetSnapshot(request) : undefined,
            project: this.session.captureProject(),
            sequence: this.sequence,
            submission: ++this.submission,
        };
        if (this.task) {
            return this.task;
        }
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const task = new Promise<void>((yes, no) => {
            resolve = yes;
            reject = no;
        });
        // Install the shared task before notifying subscribers; a subscriber may
        // synchronously request another check during either lifecycle transition.
        this.task = task;
        const finish = (): void => {
            if (this.pending) {
                void this.drain().then(finish, fail);
                return;
            }
            this.task = undefined;
            this.checking = false;
            this.session.notify();
            resolve();
        };
        const fail = (error: unknown): void => {
            this.task = undefined;
            this.checking = false;
            this.session.notify();
            reject(error);
        };
        void this.drain().then(finish, fail);
        return task;
    }

    private isFresh(input: AnalysisInput): boolean {
        return (
            this.session.isCurrent(input.project) &&
            input.sequence === this.sequence &&
            input.submission === this.submission
        );
    }

    private async drain(): Promise<void> {
        this.checking = true;
        this.session.notify();
        while (this.pending) {
            const input = this.pending;
            this.pending = undefined;
            if (!this.isFresh(input)) {
                continue;
            }
            if (!input.request) {
                this.value = undefined;
                continue;
            }
            try {
                const analysis = await this.session.service().analyze(input.request);
                if (this.isFresh(input)) {
                    this.value = analysis;
                    this.acceptedSequence = input.sequence;
                    this.acceptedProject = input.project;
                    if (this.session.error === this.error) {
                        this.session.error = '';
                    }
                    this.error = '';
                    this.failed = undefined;
                }
            } catch (error) {
                if (this.isFresh(input)) {
                    this.error = this.session.message(error);
                    this.failed = input;
                    this.session.error = this.error;
                }
            }
        }
    }
}
