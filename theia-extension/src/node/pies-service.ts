import { AnalyzeRequest, Analysis, ExecutionResult, PiesService, ResultHistoryEntry, SolveRequest, SolveResult } from '../common/pies-protocol';

import { PythonWorker } from './python-worker';

export class PiesServiceImpl implements PiesService {
    private readonly analysis = new PythonWorker();
    private readonly execution = new PythonWorker();
    private activeSolve?: Promise<SolveResult>;
    private activeExecution?: Promise<ExecutionResult>;

    analyze(request: AnalyzeRequest): Promise<Analysis> { return this.analysis.request('analyze', request); }

    async solve(request: SolveRequest): Promise<SolveResult> {
        if (this.activeSolve || this.activeExecution) { throw new Error('Python is busy. Stop the current operation before starting another.'); }
        const job = this.execution.request<SolveResult>('solve', request, 600000);
        this.activeSolve = job;
        try { return await job; }
        finally { if (this.activeSolve === job) { this.activeSolve = undefined; } }
    }

    async cancel(): Promise<void> {
        if (this.activeExecution) {
            this.execution.dispose();
            await this.analysis.request('configureNamespace', { symbols: [] });
            throw new Error('Python execution stopped. Update your namespace before the next solve.');
        }
        const job = this.activeSolve;
        if (!job) { return; }
        await this.execution.request('cancel', {}, 3000).catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const completed = await Promise.race([
            job.then(() => true, () => true),
            new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 3000); })
        ]);
        if (timer) { clearTimeout(timer); }
        if (!completed) {
            this.execution.dispose();
            await this.analysis.request('configureNamespace', { symbols: [] });
            throw new Error('Stopped the unresponsive Python process. Update your namespace before the next solve.');
        }
    }

    async updateNamespace(code: string): Promise<ExecutionResult> {
        const result = await this.execute('updateNamespace', { code });
        if (!result.error) { await this.analysis.request('configureNamespace', { symbols: result.symbols }); }
        return result;
    }

    async runScript(code: string, document?: AnalyzeRequest, results?: ResultHistoryEntry[]): Promise<ExecutionResult> {
        const result = await this.execute('runScript', { code, document, results });
        // Python can modify symbols before raising. Keep analysis in sync with
        // the execution namespace even when a later script statement fails.
        await this.analysis.request('configureNamespace', { symbols: result.symbols });
        return result;
    }

    private async execute(method: string, params: unknown): Promise<ExecutionResult> {
        if (this.activeSolve || this.activeExecution) { throw new Error('Python is busy. Stop the current operation first.'); }
        const task = this.execution.request<ExecutionResult>(method, params, 120000);
        this.activeExecution = task;
        try { return await task; }
        finally { if (this.activeExecution === task) { this.activeExecution = undefined; } }
    }

    health(): Promise<{ python: string; ready: boolean }> { return this.execution.request('health'); }
    dispose(): void { this.analysis.dispose(); this.execution.dispose(); }
}
