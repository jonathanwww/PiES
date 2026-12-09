import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import * as readline from 'readline';

function repositoryRoot(): string {
    if (process.env.PIES_ROOT) {
        return path.resolve(process.env.PIES_ROOT);
    }
    let current = __dirname;
    for (let i = 0; i < 8; i++) {
        if (existsSync(path.join(current, 'pies_core'))) {
            return current;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    throw new Error('PiES Python core was not found. Set PIES_ROOT to the PiES repository.');
}

type WorkerCommand = { method: string; params: unknown };
export interface PythonWorkerOptions {
    projectId?: string;
    resultStore?: string;
    mode?: 'analysis' | 'execution';
    requestTimeout?: number;
    /** Replayed before the first request on every replacement process. */
    initialize?: () => WorkerCommand;
    onEvent?: (event: unknown) => void;
    onReset?: (error: Error) => void;
}

/** Owns a process and its pending requests. Reset is recoverable; disposal is terminal. */
export class PythonWorker {
    constructor(private readonly options: PythonWorkerOptions = {}) {}
    private child?: ChildProcessWithoutNullStreams;
    private ready?: Promise<void>;
    private disposed = false;
    private counter = 0;
    private stderr = '';
    private readonly pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
    >();

    async request<T>(
        method: string,
        params: unknown = {},
        timeout = this.options.requestTimeout ?? 30000,
    ): Promise<T> {
        if (this.disposed) {
            throw new Error('The Python worker has been disposed.');
        }
        if (!this.child) {
            this.start();
        }
        const child = this.child!;
        if (this.ready) {
            await this.ready;
        }
        if (this.disposed || this.child !== child) {
            throw new Error('The Python worker changed before the request could start.');
        }
        return this.send<T>(child, method, params, timeout);
    }

    private send<T>(
        child: ChildProcessWithoutNullStreams,
        method: string,
        params: unknown,
        timeout: number,
    ): Promise<T> {
        const id = ++this.counter;
        // Serialization failures must not leave a timer that later kills a healthy worker.
        const line = JSON.stringify({ id, method, params }) + '\n';
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                // A timed-out executing request must not keep mutating state in the background.
                this.reset(
                    new Error(
                        `PiES ${method} timed out. Python worker reset; apply the namespace again.`,
                    ),
                );
            }, timeout);
            this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
            child.stdin.write(line, (error) => {
                if (error && this.child === child) {
                    this.reset(error);
                }
            });
        });
    }

    private start(): void {
        const root = repositoryRoot();
        const local = path.join(
            root,
            '.venv',
            process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
        );
        const executable = process.env.PIES_PYTHON || (existsSync(local) ? local : 'python3');
        // The parent owns temporary files so SIGKILL cannot bypass their cleanup.
        const temporary =
            this.options.mode !== 'analysis' &&
            !this.options.resultStore &&
            !process.env.PIES_RESULT_STORE
                ? mkdtempSync(path.join(tmpdir(), 'pies-worker-'))
                : undefined;
        const resultStore =
            this.options.resultStore ||
            process.env.PIES_RESULT_STORE ||
            (temporary && path.join(temporary, 'results.sqlite'));
        const child = (this.child = spawn(executable, ['-u', '-m', 'pies_core.server'], {
            cwd: root,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                PYTHONUNBUFFERED: '1',
                PYTHONPATH: root,
                OPENBLAS_NUM_THREADS: '1',
                OMP_NUM_THREADS: '1',
                ...(resultStore ? { PIES_RESULT_STORE: resultStore } : {}),
                PIES_WORKER_MODE: this.options.mode || 'execution',
                PIES_PROJECT_ID: this.options.projectId || 'default',
            },
        }));
        this.stderr = '';
        const lines = readline.createInterface({ input: child.stdout });
        lines.on('line', (line) => {
            if (this.child !== child) {
                return;
            }
            let decoded: unknown;
            try {
                decoded = JSON.parse(line);
            } catch {
                this.stderr = (this.stderr + '\n' + line).slice(-4000);
                return;
            }
            // Native libraries can write directly to stdout, bypassing Python redirection.
            if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
                this.stderr = (this.stderr + '\n' + line).slice(-4000);
                return;
            }
            const response = decoded as Record<string, unknown>;
            if ('event' in response) {
                if (
                    response.event &&
                    typeof response.event === 'object' &&
                    !Array.isArray(response.event)
                ) {
                    this.options.onEvent?.(response.event);
                }
                return;
            }
            if (
                typeof response.id !== 'number' ||
                !Number.isSafeInteger(response.id) ||
                !('result' in response || 'error' in response)
            ) {
                return;
            }
            const pending = this.pending.get(response.id);
            if (!pending) {
                return;
            }
            clearTimeout(pending.timer);
            this.pending.delete(response.id);
            if (response.error !== undefined) {
                const error = response.error;
                const message =
                    typeof error === 'string'
                        ? error
                        : error &&
                            typeof error === 'object' &&
                            'message' in error &&
                            typeof error.message === 'string'
                          ? error.message
                          : 'Python operation failed.';
                pending.reject(new Error(message));
            } else {
                pending.resolve(response.result);
            }
        });
        child.stderr.on('data', (data) => {
            if (this.child === child) {
                this.stderr = (this.stderr + data.toString()).slice(-4000);
            }
        });
        child.stdin.on('error', (error) => {
            if (this.child === child) {
                this.reset(error);
            }
        });
        child.on('error', (error) => {
            if (this.child === child) {
                this.reset(
                    new Error(
                        `Could not start Python (${executable}): ${error.message}. Run yarn setup:python.`,
                    ),
                );
            }
        });
        child.on('exit', (code) => {
            if (this.child === child) {
                this.child = undefined;
                this.ready = undefined;
                const error = new Error(
                    `PiES Python worker stopped (${code}). Apply the namespace again. ${this.stderr}`,
                );
                this.fail(error);
                this.options.onReset?.(error);
            }
        });
        child.on('close', () => {
            lines.close();
            if (temporary) {
                rmSync(temporary, { recursive: true, force: true });
            }
        });
        if (this.options.initialize) {
            const command = this.options.initialize();
            this.ready = this.send(
                child,
                command.method,
                command.params,
                this.options.requestTimeout ?? 30000,
            ).then(() => undefined);
        }
    }

    private fail(error: Error): void {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
    }

    reset(error = new Error('PiES operation cancelled. Python worker reset.')): void {
        this.stop(error);
        if (!this.disposed) {
            this.options.onReset?.(error);
        }
    }

    private stop(error: Error): void {
        const child = this.child;
        this.child = undefined;
        this.ready = undefined;
        child?.kill('SIGKILL');
        this.fail(error);
    }

    dispose(): void {
        this.disposed = true;
        this.stop(new Error('PiES operation cancelled. Python worker disposed.'));
    }
}
