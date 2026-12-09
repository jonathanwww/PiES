import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/** Load compiled frontend modules in one VM realm with explicitly mocked host services. */
export function createCompiledModuleLoader({ root, globals = {}, mocks = {}, ignoreStyles = false }) {
    const rootPath = resolve(root instanceof URL ? fileURLToPath(root) : root);
    const context = vm.createContext(globals);
    const cache = new Map();

    function load(file) {
        const filename = resolve(file instanceof URL ? fileURLToPath(file) : file);
        if (Object.hasOwn(mocks, filename)) { return mocks[filename]; }
        if (cache.has(filename)) { return cache.get(filename).exports; }
        if (!filename.startsWith(rootPath + sep)) {
            throw new Error(`Compiled test dependency is outside the extension: ${filename}`);
        }

        const module = { exports: {} };
        cache.set(filename, module);
        const requireFromFile = createRequire(filename);
        const require = name => {
            if (Object.hasOwn(mocks, name)) { return mocks[name]; }
            if (ignoreStyles && name.endsWith('.css')) { return {}; }
            if (!name.startsWith('.')) {
                throw new Error(`Unexpected host dependency in ${filename}: ${name}`);
            }
            return load(requireFromFile.resolve(name));
        };
        const source = readFileSync(filename, 'utf8');
        const evaluate = vm.runInContext(
            `(function (exports, require, module, __filename, __dirname) {\n${source}\n})`,
            context,
            { filename },
        );
        evaluate(module.exports, require, module, filename, dirname(filename));
        return module.exports;
    }

    return load;
}
