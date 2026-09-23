import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';
import * as readline from 'readline';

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

export interface PythonWorkerOptions {
    projectId?: string;
    resultStore?: string;
    onEvent?: (event: unknown) => void;
    onReset?: (error: Error) => void;
}
export class PythonWorker {
    constructor(private readonly options: PythonWorkerOptions = {}) {}
    private child?: ChildProcessWithoutNullStreams;
    private counter = 0;
    private stderr = '';
    private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

    request<T>(method: string, params: unknown = {}, timeout = 30000): Promise<T> {
        if (!this.child) { this.start(); }
        const id = ++this.counter;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                // A rejected request must not keep executing hidden mutations.
                this.terminate(new Error(`PiES ${method} timed out. Python worker reset; apply the namespace again.`));
            }, timeout);
            this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
            const child = this.child!;
            child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
                if (error && this.child === child) { this.terminate(error); }
            });
        });
    }

    private start(): void {
        const root = repositoryRoot();
        const local = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        const executable = process.env.PIES_PYTHON || (existsSync(local) ? local : 'python3');
        const child = this.child = spawn(executable, ['-u', '-m', 'pies_core.server'], {
            cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONPATH: root, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', ...(this.options.resultStore ? { PIES_RESULT_STORE: this.options.resultStore } : {}), PIES_PROJECT_ID: this.options.projectId || 'default' }
        });
        this.stderr = '';
        readline.createInterface({ input: child.stdout }).on('line', line => {
            let response: { event?: unknown; id: number; result?: unknown; error?: { message?: string } | string };
            try { response = JSON.parse(line); }
            catch { this.stderr = (this.stderr + '\n' + line).slice(-4000); return; }
            if (this.child !== child) { return; }
            if (response.event) { this.options.onEvent?.(response.event); return; }
            const pending = this.pending.get(response.id);
            if (!pending) { return; }
            clearTimeout(pending.timer);
            this.pending.delete(response.id);
            if (response.error) {
                pending.reject(new Error(typeof response.error === 'string' ? response.error : response.error.message || 'Python operation failed.'));
            } else { pending.resolve(response.result); }
        });
        child.stderr.on('data', data => { this.stderr = (this.stderr + data.toString()).slice(-4000); });
        child.on('error', error => { if (this.child === child) { this.terminate(new Error(`Could not start Python (${executable}): ${error.message}. Run yarn setup:python.`)); } });
        child.on('exit', code => {
            if (this.child === child) {
                this.child = undefined;
                const error = new Error(`PiES Python worker stopped (${code}). Apply the namespace again. ${this.stderr}`);
                this.fail(error); this.options.onReset?.(error);
            }
        });
    }

    private fail(error: Error): void {
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
        this.pending.clear();
    }

    private terminate(error: Error, notify = true): void {
        const child = this.child;
        this.child = undefined;
        // These are our own workers. A hard stop also handles code that ignores SIGTERM.
        child?.kill('SIGKILL');
        this.fail(error);
        if (notify) { this.options.onReset?.(error); }
    }

    dispose(): void { this.terminate(new Error('PiES operation cancelled. Python worker reset.'), false); }
}
