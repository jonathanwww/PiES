import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('../', import.meta.url));
export function pythonPath() {
    const local = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    return process.env.PIES_PYTHON || (existsSync(local) ? local : 'python3');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const child = spawn(pythonPath(), process.argv.slice(2), {
        cwd: root, stdio: 'inherit', env: { ...process.env, PYTHONPATH: root, OPENBLAS_NUM_THREADS: '1' }
    });
    child.on('error', error => { console.error(error.message); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code ?? 1; });
}
