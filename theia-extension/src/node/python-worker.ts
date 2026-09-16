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

export class PythonWorker {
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
