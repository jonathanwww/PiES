import { randomUUID } from 'crypto';
import * as path from 'path';
import { mkdirSync } from 'fs';
import {
    AnalyzeRequest,
    Analysis,
    ExecutionResult,
    PiesClient,
    PiesService,
    ProjectManifest,
    ResultHistoryEntry,
    ResultPage,
    ResultPageQuery,
    SolveJob,
    SolveProgress,
    SolveRequest,
    SolveResult,
} from '../common/pies-protocol';
import { PythonWorker } from './python-worker';

export interface PiesServiceTiming {
    requestTimeout?: number;
    executionTimeout?: number;
    solveTimeout?: number;
    cancelTimeout?: number;
}

/** Owns project sessions and worker lifetimes; numerical work and persistence stay in Python. */
export class PiesServiceImpl implements PiesService {
    private analysis: PythonWorker;
    private execution: PythonWorker;
    private analysisSymbols: ExecutionResult['symbols'] = [];
    private projectId = 'session-' + randomUUID();
    private generation = 0;
    private disposed = false;
    private readonly storePath: string;
    private activeSolve?: Promise<SolveResult>;
    private activeExecution?: Promise<unknown>;
    private activeJobId?: string;
    private cancellation?: Promise<void>;
    private lastProgressNotification = 0;
    private readonly jobs = new Map<string, SolveJob>();

    constructor(
        private readonly client?: PiesClient,
        storePath?: string,
        private readonly timing: PiesServiceTiming = {},
    ) {
        this.storePath =
            storePath ||
            process.env.PIES_RESULT_STORE ||
            path.resolve(__dirname, '../../../.pies-data/results.sqlite');
        mkdirSync(path.dirname(this.storePath), { recursive: true });
        this.analysis = this.analysisWorker();
        this.execution = this.executionWorker();
    }

    private analysisWorker(): PythonWorker {
        return new PythonWorker({
            mode: 'analysis',
            initialize: () => ({
                method: 'configureNamespace',
                params: { symbols: this.analysisSymbols },
            }),
        });
    }

    private executionWorker(): PythonWorker {
        const worker = new PythonWorker({
            projectId: this.projectId,
            resultStore: this.storePath,
            requestTimeout: this.timing.requestTimeout,
            onEvent: (event) => {
                if (!this.disposed && this.execution === worker) {
                    this.receive(event as SolveProgress);
                }
            },
            onReset: (error) => {
                if (!this.disposed && this.execution === worker) {
                    this.workerReset(error);
                }
            },
        });
        return worker;
    }

    private receive(event: SolveProgress): void {
        if (
            !event ||
            event.jobId !== this.activeJobId ||
            !['progress', 'row', 'blocks'].includes(event.kind)
        ) {
            return;
        }
        const job = this.jobs.get(event.jobId);
        const { row: _row, ...notification } = event;
        if (event.kind === 'row') {
            delete notification.columns;
        }
        if (job) {
            job.progress = { ...notification, projectId: this.projectId };
        }
        if (event.kind === 'progress' && Date.now() - this.lastProgressNotification < 75) {
            return;
        }
        if (event.kind === 'progress') {
            this.lastProgressNotification = Date.now();
        }
        this.client?.onJobEvent({ ...notification, projectId: this.projectId });
    }

    private assertCurrent(generation = this.generation): void {
        if (this.disposed) {
            throw new Error('The PiES project session has been disposed.');
        }
        if (generation !== this.generation) {
            throw new Error(
                'The project or Python session changed before the operation completed.',
            );
        }
    }

    private assertIdle(): void {
        this.assertCurrent();
        if (this.activeSolve || this.activeExecution || this.cancellation) {
            throw new Error('Python is busy. Stop the current operation first.');
        }
    }

    /** Reserve before invoking asynchronous work, and hold through all its continuations. */
    private exclusive<T>(operation: () => Promise<T>, changesProject = false): Promise<T> {
        this.assertIdle();
        const generation = this.generation;
        const task = Promise.resolve().then(async () => {
            this.assertCurrent(generation);
            const result = await operation();
            this.assertCurrent(changesProject ? this.generation : generation);
            return result;
        });
        this.activeExecution = task;
        return task.finally(() => {
            if (this.activeExecution === task) {
                this.activeExecution = undefined;
            }
        });
    }

    private workerReset(error: Error): void {
        this.generation++;
        this.analysisSymbols = [];
        this.analysis.dispose();
        this.analysis = this.analysisWorker();
        this.client?.onJobEvent({
            kind: 'reset',
            jobId: this.activeJobId || '',
            projectId: this.projectId,
            uri: '',
            version: 0,
            elapsedMs: 0,
            message: error.message,
        });
    }

    private changeProject(projectId: string): void {
        this.generation++;
        this.execution.dispose();
        this.analysis.dispose();
        this.projectId = projectId;
        this.analysisSymbols = [];
        this.analysis = this.analysisWorker();
        this.execution = this.executionWorker();
        this.jobs.clear();
        this.activeJobId = undefined;
    }

    async analyze(request: AnalyzeRequest): Promise<Analysis> {
        const generation = this.generation;
        this.assertCurrent(generation);
        const result = await this.analysis.request<Analysis>('analyze', {
            ...request,
            projectId: this.projectId,
        });
        this.assertCurrent(generation);
        return result;
    }

    async selectProject(projectId: string): Promise<ResultHistoryEntry[]> {
        this.assertIdle();
        if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 4096) {
            throw new Error('Invalid project identity.');
        }
        if (projectId !== this.projectId) {
            this.changeProject(projectId);
        }
        const generation = this.generation;
        return this.exclusive(async () => {
            const history = await this.execution.request<ResultHistoryEntry[]>('listResults');
            this.assertCurrent(generation);
            return history;
        });
    }

    async startSolve(request: SolveRequest): Promise<{ jobId: string }> {
        this.assertIdle();
        const jobId = request.jobId || randomUUID();
        if (this.jobs.has(jobId)) {
            throw new Error('This calculation ID has already been used.');
        }
        void this.executeSolve({ ...request, jobId }).catch(() => undefined);
        return { jobId };
    }

    solve(request: SolveRequest): Promise<SolveResult> {
        this.assertIdle();
        const jobId = request.jobId || randomUUID();
        if (this.jobs.has(jobId)) {
            throw new Error('This calculation ID has already been used.');
        }
        return this.executeSolve({ ...request, jobId });
    }

    private async executeSolve(request: SolveRequest): Promise<SolveResult> {
        const generation = this.generation;
        const id = request.jobId!;
        const record: SolveJob = { id, status: 'running' };
        this.jobs.set(id, record);
        this.activeJobId = id;
        this.lastProgressNotification = 0;
        while (this.jobs.size > 30) {
            this.jobs.delete(this.jobs.keys().next().value!);
        }
        const task = this.execution.request<SolveResult>(
            'solve',
            { ...request, projectId: this.projectId },
            this.timing.solveTimeout ?? 600000,
        );
        this.activeSolve = task;
        try {
            const result = await task;
            this.assertCurrent(generation);
            record.result = { ...result, rows: [], rowOutcomes: [] };
            record.status = result.success
                ? 'completed'
                : /cancelled|stopped/i.test(result.message)
                  ? 'cancelled'
                  : 'failed';
            return result;
        } catch (error) {
            record.error = error instanceof Error ? error.message : String(error);
            record.status = /cancelled|stopped/i.test(record.error) ? 'cancelled' : 'failed';
            throw error;
        } finally {
            if (this.activeSolve === task) {
                this.activeSolve = undefined;
                this.activeJobId = undefined;
            }
        }
    }

    async job(jobId: string): Promise<SolveJob> {
        this.assertCurrent();
        const job = this.jobs.get(jobId);
        if (!job) {
            throw new Error('Calculation not found in this project session.');
        }
        return { ...job };
    }

    cancel(): Promise<void> {
        this.assertCurrent();
        if (this.cancellation) {
            return this.cancellation;
        }
        const task = this.cancelActive();
        this.cancellation = task;
        void task
            .finally(() => {
                if (this.cancellation === task) {
                    this.cancellation = undefined;
                }
            })
            .catch(() => undefined);
        return task;
    }

    private async cancelActive(): Promise<void> {
        if (this.activeExecution) {
            const error = new Error(
                'Python execution stopped. Apply your namespace before the next solve.',
            );
            this.execution.reset(error);
            throw error;
        }
        const job = this.activeSolve;
        if (!job) {
            return;
        }
        const generation = this.generation;
        const timeout = this.timing.cancelTimeout ?? 3000;
        await this.execution.request('cancel', {}, timeout).catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const completed = await Promise.race([
            job.then(
                () => true,
                () => true,
            ),
            new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(false), timeout);
            }),
        ]);
        if (timer) {
            clearTimeout(timer);
        }
        // A late cancellation must never reset a replacement project/process.
        this.assertCurrent(generation);
        if (!completed) {
            const error = new Error(
                'Stopped the unresponsive Python process. Apply your namespace before the next solve.',
            );
            this.execution.reset(error);
            throw error;
        }
    }

    async previewSweep(
        request: AnalyzeRequest,
    ): Promise<{ count: number; exact: boolean; uri: string; version: number; output?: string }> {
        return this.exclusive(async () => {
            const generation = this.generation;
            const result = await this.execution.request<{
                count: number;
                exact: boolean;
                uri: string;
                version: number;
                output?: string;
            }>('previewSweep', request, this.timing.executionTimeout ?? 120000);
            this.assertCurrent(generation);
            return result;
        });
    }

    async updateNamespace(code: string): Promise<ExecutionResult> {
        return this.execute('updateNamespace', { code });
    }

    async runScript(
        code: string,
        document?: AnalyzeRequest,
        results?: ResultHistoryEntry[],
    ): Promise<ExecutionResult> {
        return this.execute('runScript', { code, document, ...(results ? { results } : {}) });
    }

    private execute(method: string, params: unknown): Promise<ExecutionResult> {
        return this.exclusive(async () => {
            const generation = this.generation;
            const result = await this.execution.request<ExecutionResult>(
                method,
                params,
                this.timing.executionTimeout ?? 120000,
            );
            this.assertCurrent(generation);
            this.analysisSymbols = result.symbols.map((symbol) => ({ ...symbol }));
            const warning = await this.synchronizeAnalysis(generation);
            return warning ? { ...result, output: result.output + warning } : result;
        });
    }

    /** Execution is already committed. Retry only its idempotent analysis projection. */
    private async synchronizeAnalysis(generation: number): Promise<string | undefined> {
        for (let attempt = 0; attempt < 2; attempt++) {
            this.assertCurrent(generation);
            const worker = this.analysis;
            try {
                await worker.request('configureNamespace', { symbols: this.analysisSymbols });
                this.assertCurrent(generation);
                return undefined;
            } catch {
                // Cancellation/disposal/project replacement must not publish a stale response.
                this.assertCurrent(generation);
                if (this.analysis === worker) {
                    worker.dispose();
                    this.analysis = this.analysisWorker();
                }
            }
        }
        return (
            '\nWarning: Worksheet analysis is temporarily unavailable. Execution changes were retained; ' +
            'analysis will retry on the next request.\n'
        );
    }

    /** Blocking scripts own Python's dispatch loop. Queue reads before starting their deadline. */
    private async available<T>(method: string, params: unknown = {}, timeout?: number): Promise<T> {
        const generation = this.generation;
        this.assertCurrent(generation);
        while (this.activeExecution) {
            await this.activeExecution.catch(() => undefined);
            this.assertCurrent(generation);
        }
        const result = await this.execution.request<T>(method, params, timeout);
        this.assertCurrent(generation);
        return result;
    }

    listResults(): Promise<ResultHistoryEntry[]> {
        return this.available('listResults');
    }
    resultPage(datasetId: string, query: ResultPageQuery): Promise<ResultPage> {
        return this.available('resultPage', { datasetId, ...query });
    }
    async renameResult(datasetId: string, name: string): Promise<void> {
        return this.exclusive(() => this.execution.request('renameResult', { datasetId, name }));
    }
    async deleteResult(datasetId: string): Promise<void> {
        return this.exclusive(() => this.execution.request('deleteResult', { datasetId }));
    }
    async setResultColumns(datasetId: string, columns: string[]): Promise<void> {
        return this.available('setResultColumns', { datasetId, columns });
    }
    async exportResult(
        datasetId: string,
        path: string,
        columns?: string[],
    ): Promise<{ path: string; rowCount: number }> {
        // CSV writes can block dispatch too; keep their lifetime under the same reservation.
        return this.exclusive(() =>
            this.execution.request(
                'exportResult',
                { datasetId, path, columns },
                this.timing.executionTimeout ?? 120000,
            ),
        );
    }
    async saveProject(path: string, manifest: ProjectManifest): Promise<{ path: string }> {
        return this.exclusive(() =>
            this.execution.request(
                'saveProject',
                { path, manifest },
                this.timing.executionTimeout ?? 120000,
            ),
        );
    }
    async loadProject(path: string): Promise<ProjectManifest> {
        return this.exclusive(async () => {
            const generation = this.generation;
            const manifest = await this.execution.request<ProjectManifest>(
                'loadProject',
                { path },
                this.timing.executionTimeout ?? 120000,
            );
            this.assertCurrent(generation);
            this.changeProject(manifest.projectId);
            return manifest;
        }, true);
    }
    health(): Promise<{ python: string; ready: boolean }> {
        return this.available('health');
    }
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.generation++;
        this.analysisSymbols = [];
        this.analysis.dispose();
        this.execution.dispose();
    }
}
