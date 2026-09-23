import { randomUUID } from 'crypto';
import * as path from 'path';
import { mkdirSync } from 'fs';
import { AnalyzeRequest, Analysis, ExecutionResult, PiesClient, PiesService, ProjectManifest, ResultHistoryEntry, ResultPage, ResultPageQuery, SolveJob, SolveProgress, SolveRequest, SolveResult } from '../common/pies-protocol';
import { PythonWorker } from './python-worker';

/** Host lifecycle only. Numerical algorithms and persistence stay in the headless engine. */
export class PiesServiceImpl implements PiesService {
    private analysis = new PythonWorker();
    private execution: PythonWorker;
    private projectId = 'session-' + randomUUID();
    private readonly storePath: string;
    private activeSolve?: Promise<SolveResult>;
    private activeExecution?: Promise<unknown>;
    private activeJobId?: string;
    private lastProgressNotification = 0;
    private readonly jobs = new Map<string, SolveJob>();

    constructor(private readonly client?: PiesClient, storePath?: string) {
        this.storePath = storePath || process.env.PIES_RESULT_STORE || path.resolve(__dirname, '../../../.pies-data/results.sqlite');
        mkdirSync(path.dirname(this.storePath), { recursive: true });
        this.execution = this.worker();
    }

    private worker(): PythonWorker {
        return new PythonWorker({ projectId: this.projectId, resultStore: this.storePath, onEvent: event => this.receive(event as SolveProgress), onReset: error => this.workerReset(error) });
    }

    private receive(event: SolveProgress): void {
        if (!event || event.jobId !== this.activeJobId) { return; }
        const job = this.jobs.get(event.jobId);
        const { row: _row, ...notification } = event;
        if (event.kind === 'row') { delete notification.columns; }
        if (job) { job.progress = { ...notification, projectId: this.projectId }; }
        if (event.kind === 'progress' && Date.now() - this.lastProgressNotification < 75) { return; }
        if (event.kind === 'progress') { this.lastProgressNotification = Date.now(); }
        this.client?.onJobEvent({ ...notification, projectId: this.projectId });
    }

    private assertIdle(): void {
        if (this.activeSolve || this.activeExecution) { throw new Error('Python is busy. Stop the current operation first.'); }
    }

    private workerReset(error: Error): void {
        const jobId = this.activeJobId || '';
        this.analysis.dispose();
        this.analysis = new PythonWorker();
        this.client?.onJobEvent({ kind: 'reset', jobId, projectId: this.projectId, uri: '', version: 0, elapsedMs: 0,
            message: error.message + ' Apply your namespace before the next calculation.' });
    }

    analyze(request: AnalyzeRequest): Promise<Analysis> {
        return this.analysis.request('analyze', { ...request, projectId: this.projectId });
    }

    async selectProject(projectId: string): Promise<ResultHistoryEntry[]> {
        this.assertIdle();
        if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 4096) { throw new Error('Invalid project identity.'); }
        if (projectId !== this.projectId) {
            this.execution.dispose(); this.analysis.dispose();
            this.projectId = projectId;
            this.analysis = new PythonWorker(); this.execution = this.worker();
            this.jobs.clear(); this.activeJobId = undefined;
        }
        const task = this.listResults();
        this.activeExecution = task;
        try { return await task; }
        finally { if (this.activeExecution === task) { this.activeExecution = undefined; } }
    }

    async startSolve(request: SolveRequest): Promise<{ jobId: string }> {
        this.assertIdle();
        const jobId = request.jobId || randomUUID();
        if (this.jobs.has(jobId)) { throw new Error('This calculation ID has already been used.'); }
        // executeSolve reserves synchronously before the first await.
        void this.executeSolve({ ...request, jobId }).catch(() => undefined);
        return { jobId };
    }

    solve(request: SolveRequest): Promise<SolveResult> {
        this.assertIdle();
        return this.executeSolve({ ...request, jobId: request.jobId || randomUUID() });
    }

    private async executeSolve(request: SolveRequest): Promise<SolveResult> {
        const id = request.jobId!;
        const record: SolveJob = { id, status: 'running' };
        this.jobs.set(id, record); this.activeJobId = id; this.lastProgressNotification = 0;
        // Keep a bounded job metadata cache; actual datasets remain on disk.
        while (this.jobs.size > 30) { this.jobs.delete(this.jobs.keys().next().value!); }
        const task = this.execution.request<SolveResult>('solve', { ...request, projectId: this.projectId }, 600000);
        this.activeSolve = task;
        try {
            const result = await task;
            record.result = { ...result, rows: [] };
            record.status = result.success ? 'completed' : /cancelled|stopped/i.test(result.message) ? 'cancelled' : 'failed';
            return result;
        } catch (error) {
            record.error = error instanceof Error ? error.message : String(error);
            record.status = /cancelled|stopped/i.test(record.error) ? 'cancelled' : 'failed';
            throw error;
        } finally {
            if (this.activeSolve === task) { this.activeSolve = undefined; this.activeJobId = undefined; }
        }
    }

    async job(jobId: string): Promise<SolveJob> {
        const job = this.jobs.get(jobId);
        if (!job) { throw new Error('Calculation not found in this project session.'); }
        return { ...job };
    }

    async cancel(): Promise<void> {
        if (this.activeExecution) {
            this.execution.dispose(); this.analysis.dispose(); this.analysis = new PythonWorker();
            throw new Error('Python execution stopped. Apply your namespace before the next solve.');
        }
        const job = this.activeSolve;
        if (!job) { return; }
        await this.execution.request('cancel', {}, 3000).catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const completed = await Promise.race([job.then(() => true, () => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 3000); })]);
        if (timer) { clearTimeout(timer); }
        if (!completed) {
            this.execution.dispose(); this.analysis.dispose(); this.analysis = new PythonWorker();
            throw new Error('Stopped the unresponsive Python process. Apply your namespace before the next solve.');
        }
    }

    async previewSweep(request: AnalyzeRequest): Promise<{ count: number; exact: boolean; uri: string; version: number; output?: string }> {
        this.assertIdle();
        const task = this.execution.request<{ count: number; exact: boolean; uri: string; version: number; output?: string }>('previewSweep', request, 120000);
        this.activeExecution = task;
        try { return await task; }
        catch (error) { throw error; }
        finally { if (this.activeExecution === task) { this.activeExecution = undefined; } }
    }

    async updateNamespace(code: string): Promise<ExecutionResult> {
        const result = await this.execute('updateNamespace', { code });
        if (!result.error) { await this.analysis.request('configureNamespace', { symbols: result.symbols }); }
        return result;
    }

    async runScript(code: string, document?: AnalyzeRequest, results?: ResultHistoryEntry[]): Promise<ExecutionResult> {
        // Legacy callers may import explicit history. Normal modules send only the document.
        const result = await this.execute('runScript', { code, document, ...(results ? { results } : {}) });
        await this.analysis.request('configureNamespace', { symbols: result.symbols });
        return result;
    }

    private async execute(method: string, params: unknown): Promise<ExecutionResult> {
        this.assertIdle();
        const task = this.execution.request<ExecutionResult>(method, params, 120000);
        this.activeExecution = task;
        try { return await task; }
        catch (error) { throw error; }
        finally { if (this.activeExecution === task) { this.activeExecution = undefined; } }
    }

    listResults(): Promise<ResultHistoryEntry[]> { return this.execution.request('listResults'); }
    resultPage(datasetId: string, query: ResultPageQuery): Promise<ResultPage> { return this.execution.request('resultPage', { datasetId, ...query }); }
    async renameResult(datasetId: string, name: string): Promise<void> { this.assertIdle(); await this.execution.request('renameResult', { datasetId, name }); }
    async deleteResult(datasetId: string): Promise<void> { this.assertIdle(); await this.execution.request('deleteResult', { datasetId }); }
    async setResultColumns(datasetId: string, columns: string[]): Promise<void> { await this.execution.request('setResultColumns', { datasetId, columns }); }
    exportResult(datasetId: string, path: string, columns?: string[]): Promise<{ path: string; rowCount: number }> {
        return this.execution.request('exportResult', { datasetId, path, columns }, 120000);
    }
    async saveProject(path: string, manifest: ProjectManifest): Promise<{ path: string }> {
        this.assertIdle();
        const task = this.execution.request<{ path: string }>('saveProject', { path, manifest }, 120000);
        this.activeExecution = task;
        try { return await task; }
        catch (error) { throw error; }
        finally { if (this.activeExecution === task) { this.activeExecution = undefined; } }
    }
    async loadProject(path: string): Promise<ProjectManifest> {
        this.assertIdle();
        const task = this.execution.request<ProjectManifest>('loadProject', { path }, 120000);
        this.activeExecution = task;
        let manifest: ProjectManifest;
        try { manifest = await task; }
        catch (error) { throw error; }
        finally { if (this.activeExecution === task) { this.activeExecution = undefined; } }
        await this.selectProject(manifest.projectId);
        return manifest;
    }
    health(): Promise<{ python: string; ready: boolean }> { return this.execution.request('health'); }
    dispose(): void { this.analysis.dispose(); this.execution.dispose(); }
}
