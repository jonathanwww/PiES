import type { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import type { PiesService } from '../../common/pies-protocol';
import { ProjectPreferences } from '../pies-project-preferences';

/** Identifies one visit to a project, optionally one execution within that visit. */
export interface StateToken {
    readonly projectId: string;
    readonly generation: number;
    readonly operation?: number;
}

type Busy = 'solve' | 'namespace' | 'script' | 'project' | undefined;

/** Project identity, execution locking, output, and shared change notifications. */
export class SessionState {
    constructor(
        readonly service: () => PiesService,
        private readonly trust: () => WorkspaceTrustService,
        readonly notify: () => void,
    ) {}

    private project = 'unassigned';
    private generation = 0;
    private operation = 0;
    private configurationVersion = 0;
    private executing: Busy;

    get projectId(): string {
        return this.project;
    }
    get configuration(): number {
        return this.configurationVersion;
    }
    get busy(): Busy {
        return this.executing;
    }

    preferences = new ProjectPreferences(this.projectId);

    output = '';

    logs: { id: number; time: number; title: string; text: string; error: boolean }[] = [];

    error = '';

    captureProject(): StateToken {
        return { projectId: this.project, generation: this.generation };
    }

    isCurrent(token: StateToken): boolean {
        return (
            token.projectId === this.project &&
            token.generation === this.generation &&
            (token.operation === undefined || token.operation === this.operation)
        );
    }

    beginOperation(kind: Exclude<Busy, undefined | 'project'>): StateToken {
        if (this.executing) {
            throw new Error('Wait for the current operation before starting another.');
        }
        this.executing = kind;
        return { ...this.captureProject(), operation: ++this.operation };
    }

    beginCancellation(): StateToken {
        if (!this.executing || this.executing === 'project') {
            throw new Error('There is no calculation to stop.');
        }
        return { ...this.captureProject(), operation: ++this.operation };
    }

    finishOperation(token: StateToken): boolean {
        if (!this.isCurrent(token)) {
            return false;
        }
        this.executing = undefined;
        return true;
    }

    configurationChanged(): void {
        this.configurationVersion++;
    }

    resetForProject(projectId: string): void {
        this.project = projectId;
        this.generation++;
        this.operation++;
        this.configurationChanged();
        this.preferences = new ProjectPreferences(projectId);
        this.error = '';
    }

    async withProjectOperation<T>(action: () => Promise<T>): Promise<T> {
        if (this.busy) {
            throw new Error('Wait for the current operation before changing or saving a project.');
        }
        this.executing = 'project';
        this.notify();
        try {
            return await action();
        } finally {
            if (this.busy === 'project') {
                this.executing = undefined;
            }
            this.notify();
        }
    }

    clearOutput(): void {
        this.logs = [];
        this.output = '';
        this.notify();
    }

    appendOutput(title: string, text: string, error = false): void {
        if (!text) {
            return;
        }
        this.logs = [
            ...this.logs,
            { id: Date.now() + this.logs.length, time: Date.now(), title, text, error },
        ].slice(-200);
    }

    async allowExecution(): Promise<boolean> {
        const project = this.captureProject();
        if (await this.trust().requestWorkspaceTrust()) {
            return true;
        }
        if (!this.isCurrent(project)) {
            return false;
        }
        this.error =
            'Execution is disabled in Restricted Mode. Equation editing and live checks remain available.';
        this.notify();
        return false;
    }

    message(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
