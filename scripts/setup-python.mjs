import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { root, pythonPath } from './python.mjs';

const candidates = process.env.PIES_PYTHON ? [process.env.PIES_PYTHON] : ['python3.12', 'python3.11', 'python3.10', 'python3', 'python'];
const python = candidates.find(command => spawnSync(command, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)']).status === 0);
if (!python) {
    console.error('Python 3.10 or newer is required. Install Python or set PIES_PYTHON to its executable.');
    process.exit(1);
}
for (const [command, args] of [
    [python, ['-m', 'venv', path.join(root, '.venv')]],
    [path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), ['-m', 'pip', 'install', '-r', path.join(root, 'requirements-theia.txt')]]
]) {
    const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
    if (result.status !== 0) { process.exit(result.status || 1); }
}
console.log('PiES Python environment is ready.');
