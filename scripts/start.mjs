import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { root, pythonPath } from './python.mjs';
import { prepareTarget } from './prepare-target.mjs';

const desktop = process.argv[2] === 'electron';
await prepareTarget(desktop ? 'electron' : 'browser');
const app = path.join(root, desktop ? 'electron-app' : 'browser-app');
if (!existsSync(path.join(app, 'lib', 'backend', 'main.js'))) {
    console.error(`Build PiES first: yarn ${desktop ? 'build:desktop' : 'build'}`);
    process.exit(1);
}
const config = path.join(root, '.pies-data', desktop ? 'desktop' : 'browser');
mkdirSync(config, { recursive: true });
const cli = path.join(root, 'node_modules', '@theia', 'cli', 'bin', 'theia.js');
const args = [cli, 'start', path.join(root, 'examples'), '--hostname=127.0.0.1', '--port=' + (process.env.PIES_PORT || '3000'), ...process.argv.slice(3)];
if (desktop) { args.push('--electronUserData=' + path.join(config, 'profile')); }
const child = spawn(process.execPath, args, {
    cwd: app, stdio: 'inherit', env: { ...process.env, PIES_ROOT: root, PIES_PYTHON: pythonPath(), THEIA_CONFIG_DIR: config }
});
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
for (const signal of ['SIGINT', 'SIGTERM']) { process.on(signal, () => child.kill(signal)); }
