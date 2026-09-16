import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { AnalyzeRequest, Analysis, ExecutionResult, PiesService, SolveRequest, SolveResult } from '../common/pies-protocol';

function repositoryRoot(): string {
    if (process.env.PIES_ROOT) { return path.resolve(process.env.PIES_ROOT); }
    let current = __dirname;
    for (let i = 0; i < 8; i++) {
        if (existsSync(path.join(current, 'pies_core'))) { return current; }
        const parent = path.dirname(current);
        if (parent === current) { break; }
        current = parent;
    }
    throw new Error('PiES Python core was not found. Set PIES_ROOT to the PiES repository.');
}

class PythonWorker {
    private child?: ChildProcessWithoutNullStreams;
    private counter = 0;
    private stderr = '';
    private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

    request<T>(method: string, params: unknown = {}, timeout = 30000): Promise<T> {
        if (!this.child) { this.start(); }
        const id = ++this.counter;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`PiES ${method} timed out. ${this.stderr}`));
            }, timeout);
            this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
            this.child!.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
                if (error) { this.fail(error); }
            });
        });
    }

    private start(): void {
        const root = repositoryRoot();
        const local = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        const executable = process.env.PIES_PYTHON || (existsSync(local) ? local : 'python3');
        const child = this.child = spawn(executable, ['-u', '-m', 'pies_core.server'], {
            cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONPATH: root, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' }
        });
        this.stderr = '';
        readline.createInterface({ input: child.stdout }).on('line', line => {
            let response: { id: number; result?: unknown; error?: { message?: string } | string };
            try { response = JSON.parse(line); }
            catch { this.stderr = (this.stderr + '\n' + line).slice(-4000); return; }
            const pending = this.pending.get(response.id);
            if (!pending) { return; }
            clearTimeout(pending.timer);
            this.pending.delete(response.id);
            if (response.error) {
                pending.reject(new Error(typeof response.error === 'string' ? response.error : response.error.message || 'Python operation failed.'));
            } else { pending.resolve(response.result); }
        });
        child.stderr.on('data', data => { this.stderr = (this.stderr + data.toString()).slice(-4000); });
        child.on('error', error => this.fail(new Error(`Could not start Python (${executable}): ${error.message}. Run yarn setup:python.`)));
        child.on('exit', code => {
            if (this.child === child) {
                this.child = undefined;
                this.fail(new Error(`PiES Python worker stopped (${code}). ${this.stderr}`));
            }
        });
    }

    private fail(error: Error): void {
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
        this.pending.clear();
    }

    dispose(): void {
        const child = this.child;
        this.child = undefined;
        child?.kill('SIGTERM');
        this.fail(new Error('PiES operation cancelled.'));
    }
}

/** Each browser connection owns isolated analysis and execution workers. */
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

    async runScript(code: string, document?: AnalyzeRequest): Promise<ExecutionResult> {
        const result = await this.execute('runScript', { code, document });
        if (!result.error) { await this.analysis.request('configureNamespace', { symbols: result.symbols }); }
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
