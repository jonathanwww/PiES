import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const cacheRoot = path.join(root, '.pies-data', 'native');

/** Keep a single Theia native-module backup when switching between both apps. */
export async function prepareTarget(target) {
    if (target !== 'browser' && target !== 'electron') {
        throw new Error('Target must be browser or electron.');
    }
    const cli = path.join(root, 'node_modules', '@theia', 'cli', 'bin', 'theia.js');
    // Restore a previous Node build before testing it. Native Node-API modules
    // often work in both runtimes and do not need an Electron-specific rebuild.
    if (target === 'browser' && existsSync(path.join(cacheRoot, '.browser_modules'))) {
        await runRebuild(target);
    }
    let executable = process.execPath;
    if (target === 'electron') {
        const downloadCache = process.env.electron_config_cache || process.env.ELECTRON_CACHE || path.join(root, '.pies-data', 'electron-cache');
        let installed = false;
        try { installed = existsSync(require('electron')); } catch { /* Binary is not installed yet. */ }
        if (!installed) {
            await run(process.execPath, [require.resolve('electron/install.js')], {
                cwd: root, env: { ...process.env, electron_config_cache: downloadCache }
            });
        }
        executable = require('electron');
        await prepareFfmpeg(downloadCache);
    }
    const { DEFAULT_MODULES } = require('@theia/application-manager/lib/rebuild');
    const modules = DEFAULT_MODULES.filter(name => {
        try { require.resolve(name); return true; } catch { return false; }
    });
    const probe = `
        const { createRequire } = require('node:module');
        const resolve = createRequire(${JSON.stringify(path.join(root, 'package.json'))});
        for (const name of ${JSON.stringify(modules)}) {
            // native-keymap's public wrapper defers loading its native binary.
            if (name === 'native-keymap') resolve('native-keymap/build/Release/keymapping.node');
            else resolve(name);
        }
    `;
    const env = { ...process.env };
    if (target === 'electron') { env.ELECTRON_RUN_AS_NODE = '1'; }
    else { delete env.ELECTRON_RUN_AS_NODE; }
    try {
        await run(executable, ['-e', probe], { cwd: root, env }, true);
    } catch {
        await runRebuild(target);
        await run(executable, ['-e', probe], { cwd: root, env }, true);
    }
    console.log(`Native modules verified for ${target}: ${modules.join(', ') || 'none'}.`);

    async function runRebuild(runtime) {
        await run(process.execPath, [cli, `rebuild:${runtime}`, '--cacheRoot', cacheRoot], {
            cwd: path.join(root, target === 'electron' ? 'electron-app' : 'browser-app'),
            env: process.env
        });
    }
}

async function prepareFfmpeg(cacheRoot) {
    // Theia's build prepares a codec-limited FFmpeg distribution. Seed its
    // documented implementation cache using an explicit project-local download
    // directory, instead of allowing @electron/get to write into the home folder.
    const ffmpeg = require('@theia/ffmpeg');
    const version = require('electron/package.json').version;
    const { name } = ffmpeg.ffmpegNameAndLocation();
    const destination = path.join(os.tmpdir(), 'theia-cli', 'cache', `electron-v${version}`, name);
    if (!existsSync(destination)) {
        const { downloadArtifact } = require('@electron/get');
        const archive = await downloadArtifact({ version, artifactName: 'ffmpeg', cacheRoot });
        const zip = await require('unzipper').Open.file(archive);
        const entry = zip.files.find(file => path.posix.basename(file.path) === name);
        if (!entry) { throw new Error(`Electron FFmpeg archive did not contain ${name}.`); }
        await mkdir(path.dirname(destination), { recursive: true });
        const temporary = destination + `.${process.pid}.tmp`;
        try {
            await pipeline(entry.stream(), createWriteStream(temporary));
            await rename(temporary, destination);
        } finally {
            await rm(temporary, { force: true });
        }
    }
    await ffmpeg.replaceFfmpeg();
    await ffmpeg.checkFfmpeg();
}

async function run(executable, args, options, quiet = false) {
    await new Promise((resolve, reject) => {
        const child = spawn(executable, args, { ...options, stdio: quiet ? 'pipe' : 'inherit' });
        let detail = '';
        if (quiet) {
            child.stdout.on('data', data => { detail = (detail + data).slice(-4000); });
            child.stderr.on('data', data => { detail = (detail + data).slice(-4000); });
        }
        const interrupt = signal => child.kill(signal);
        const sigint = () => interrupt('SIGINT');
        const sigterm = () => interrupt('SIGTERM');
        process.on('SIGINT', sigint);
        process.on('SIGTERM', sigterm);
        const clean = () => {
            process.off('SIGINT', sigint);
            process.off('SIGTERM', sigterm);
        };
        child.on('error', error => { clean(); reject(error); });
        child.on('exit', (code, signal) => {
            clean();
            if (code === 0) { resolve(); }
            else { reject(new Error(`Native module preparation failed (${signal || code}).${detail ? '\n' + detail : ''}`)); }
        });
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    prepareTarget(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
