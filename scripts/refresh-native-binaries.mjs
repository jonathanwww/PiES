import { copyFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const target = process.argv[2];
if (target !== 'browser' && target !== 'electron') {
    throw new Error('Target must be browser or electron.');
}

// Theia copies native libraries over existing bundle files. On macOS, replacing
// the contents of a previously loaded inode can leave a stale kernel signature
// cache and cause SIGKILL on dlopen, even when codesign verifies the file on disk.
// Atomic replacement preserves the verified bytes but provides a fresh inode.
if (process.platform === 'darwin') {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const folder = path.join(root, target === 'electron' ? 'electron-app' : 'browser-app', 'lib', 'backend', 'native');
    const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') { return []; }
        throw error;
    });
    for (const entry of entries) {
        if (!entry.isFile()) { continue; }
        const destination = path.join(folder, entry.name);
        const temporary = path.join(folder, `.${entry.name}.fresh-${process.pid}`);
        try {
            await copyFile(destination, temporary);
            await rename(temporary, destination);
        } finally {
            await rm(temporary, { force: true });
        }
    }
}
