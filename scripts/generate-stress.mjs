import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Alternates triangular dependency chains with nonsingular two-variable blocks. */
export function generateWorksheet(count = 5000) {
    if (!Number.isSafeInteger(count) || count < 1 || count > 100000) {
        throw new Error('Equation count must be an integer from 1 to 100000.');
    }
    const lines = [
        '# PiES editor and analyzer stress worksheet',
        `# ${count} equations / ${count} unknowns. Press F9 to solve.`,
        '# Alternating dependency chains and coupled pairs; no duplicate equations.',
        '# Known solution: x_i = 1.5 * ((i % 97) + 1) + 2.',
        'scale := 1.5',
        'offset := 2',
        ''
    ];
    const expression = i => `scale * ${(i % 97) + 1} + offset`;
    let i = 0;
    while (i < count) {
        lines.push(`# Block ${Math.floor(i / 10) + 1}: short dependency chain`);
        for (let step = 0; step < 4 && i < count; step++, i++) {
            lines.push(i === 0
                ? `x_${i} = ${expression(i)}`
                : `x_${i} = (${expression(i)}) + 0.1 * (x_${i - 1} - (${expression(i - 1)}))`);
        }
        lines.push('# Coupled pairs (determinant -1.5)');
        for (let pair = 0; pair < 3 && i < count; pair++) {
            if (i + 1 === count) {
                lines.push(`x_${i} = ${expression(i)}`);
                i++;
                break;
            }
            lines.push(`x_${i} + 0.25 * x_${i + 1} = (${expression(i)}) + 0.25 * (${expression(i + 1)})`);
            lines.push(`2 * x_${i} - x_${i + 1} = 2 * (${expression(i)}) - (${expression(i + 1)})`);
            i += 2;
        }
        lines.push('');
    }
    return lines.join('\n').trimEnd() + '\n';
}

async function main() {
    let count = 5000;
    let output;
    let force = false;
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--help') {
            console.log('Usage: node scripts/generate-stress.mjs [--count 5000] [--output examples/stress-5000.pies] [--force]');
            return;
        }
        if (args[i] === '--count') { count = Number(args[++i]); }
        else if (args[i] === '--output') { output = args[++i]; if (!output) { throw new Error('--output requires a path.'); } }
        else if (args[i] === '--force') { force = true; }
        else { throw new Error(`Unknown option: ${args[i]}`); }
    }
    const text = generateWorksheet(count);
    const destination = path.resolve(output || path.join(root, 'examples', `stress-${count}.pies`));
    await mkdir(path.dirname(destination), { recursive: true });
    try {
        await writeFile(destination, text, { flag: force ? 'w' : 'wx' });
    } catch (error) {
        if (error.code === 'EEXIST') {
            throw new Error(`${destination} already exists. Choose another output path or pass --force.`);
        }
        throw error;
    }
    console.log(`Created ${count} equations (${Buffer.byteLength(text).toLocaleString()} bytes): ${destination}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
