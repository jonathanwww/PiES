import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import puppeteer from 'puppeteer';
import { root, pythonPath } from './python.mjs';

// All actions use visible controls/keyboard input. No injected app state, Monaco
// model mutation, RPC calls, or editor/host doubles are used by this acceptance test.
test(
    'browser: type, validate, edit settings, solve, reuse, save and reopen a project',
    { timeout: 180_000 },
    async () => {
        assert.ok(
            existsSync(path.join(root, 'browser-app/lib/backend/main.js')),
            'Run yarn build first.',
        );
        const temporary = await mkdtemp(path.join(os.tmpdir(), 'pies-browser-'));
        const workspace = path.join(temporary, 'workspace');
        const artifacts = path.resolve(
            process.env.PIES_BROWSER_ARTIFACTS || path.join(root, '.pies-data/browser-test'),
        );
        await mkdir(workspace);
        await mkdir(artifacts, { recursive: true });
        for (const filename of [
            'passed.png',
            'failed.png',
            'failed.html',
            'backend.log',
            'page-errors.json',
        ]) {
            await rm(path.join(artifacts, filename), { force: true });
        }
        await mkdir(path.join(temporary, 'config'));
        await writeFile(path.join(workspace, 'welcome.pies'), 'x = 1\n');
        const server = spawn(
            process.execPath,
            [
                path.join(root, 'browser-app/lib/backend/main.js'),
                workspace,
                '--hostname=127.0.0.1',
                '--port=0',
            ],
            {
                cwd: path.join(root, 'browser-app'),
                env: {
                    ...process.env,
                    PIES_ROOT: root,
                    PIES_PYTHON: pythonPath(),
                    PIES_RESULT_STORE: path.join(temporary, 'results.sqlite'),
                    THEIA_CONFIG_DIR: path.join(temporary, 'config'),
                },
                stdio: ['ignore', 'pipe', 'pipe'],
            },
        );
        let backendLog = '';
        let spawnError;
        server.on('error', (error) => {
            spawnError = error;
        });
        for (const stream of [server.stdout, server.stderr]) {
            stream.on('data', (chunk) => {
                backendLog += chunk;
            });
        }
        const closed = new Promise((resolve) => server.once('close', resolve));
        let browser;
        let page;
        const pageErrors = [];
        try {
            const url = await until(() => {
                if (spawnError) {
                    throw spawnError;
                }
                if (server.exitCode !== null) {
                    throw new Error(`Backend exited: ${backendLog}`);
                }
                return backendLog.match(/Theia app listening on (http:\/\/[^\s]+)\./)?.[1];
            }, 'Backend did not start.');
            browser = await puppeteer.launch({
                headless: true,
                userDataDir: path.join(temporary, 'profile'),
                // Set PUPPETEER_EXECUTABLE_PATH to use an existing Chrome installation.
                args: [
                    '--disable-dev-shm-usage',
                    ...(process.env.PIES_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
                ],
            });
            page = await browser.newPage();
            page.setDefaultTimeout(20_000);
            await page.setViewport({ width: 1600, height: 1000 });
            page.on('pageerror', (error) => pageErrors.push(String(error)));
            await page.goto(url);
            // The fixture was just created by this test; approve its real trust dialog.
            await page.locator('::-p-text(Yes, I trust the authors)').click();
            await page.waitForSelector('.theia-preload', { hidden: true });
            await page.waitForSelector('.theia-editor .view-lines', { visible: true });

            const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
            async function replace(selector, text) {
                // Observe invalidation before waiting for readiness again. Theia
                // publishes status DOM asynchronously after Monaco changes, so a
                // pre-edit Ready element must not count as a completed check.
                const invalidated =
                    selector === '[aria-label="Editor content"]'
                        ? page.waitForSelector('#status-bar-pies-solve.pies-status-disabled')
                        : undefined;
                // Monaco's native EditContext textbox has no clickable width. Click
                // its rendered text area, then use the same select-all keys as a user.
                if (selector === '[aria-label="Editor content"]') {
                    const editors = await page.$$('.theia-editor .monaco-editor');
                    let box;
                    for (const editor of editors) {
                        box = await editor.boundingBox();
                        if (box?.width && box?.height) {
                            break;
                        }
                    }
                    assert.ok(box?.width && box?.height, 'Worksheet editor is visible.');
                    await page.mouse.click(box.x + Math.min(120, box.width / 2), box.y + 12);
                } else {
                    await page.locator(selector).click();
                }
                await page.keyboard.down(modifier);
                await page.keyboard.press('KeyA');
                await page.keyboard.up(modifier);
                await page.keyboard.type(text);
                if (selector === '[aria-label="Editor content"]') {
                    await page.keyboard.press('Escape'); // Dismiss editor completion only.
                    await invalidated;
                    await page.waitForFunction(
                        (expected) =>
                            [...document.querySelectorAll('.theia-editor .view-lines')].some(
                                (element) =>
                                    element.getBoundingClientRect().height &&
                                    element.innerText.replaceAll('\u00a0', ' ').trim() === expected,
                            ),
                        {},
                        text,
                    );
                }
            }
            async function command(label) {
                await page.keyboard.press('F1');
                await page.waitForSelector('.quick-input-widget input', { visible: true });
                await replace('.quick-input-widget input', `>PiES: ${label}`);
                const item = await page.waitForFunction(
                    (text) =>
                        [...document.querySelectorAll('.quick-input-list .monaco-list-row')].find(
                            (row) =>
                                row.getBoundingClientRect().height &&
                                row
                                    .querySelector('.label-name')
                                    ?.textContent?.replace(/…$/, '')
                                    .trim() === `PiES: ${text}`,
                        ),
                    {},
                    label,
                );
                await item.asElement().click();
                await page.waitForSelector('.quick-input-widget', { hidden: true });
            }
            async function solve(value) {
                await page.waitForSelector('#status-bar-pies-solve[aria-disabled="false"]');
                const previous = await page.evaluate(
                    () => document.querySelector('[aria-label="Select result run"]')?.value,
                );
                await page.locator('#status-bar-pies-solve[aria-disabled="false"]').click();
                await page.waitForFunction(
                    (old) => {
                        const select = document.querySelector('[aria-label="Select result run"]');
                        return select?.value && select.value !== old;
                    },
                    {},
                    previous,
                );
                await page.waitForFunction(
                    (expected) =>
                        document.querySelector('.pies-results-grid td')?.textContent === expected &&
                        document
                            .querySelector('.pies-results-grid tbody th')
                            ?.textContent.includes('Valid'),
                    {},
                    String(value),
                );
                await page.waitForSelector('#status-bar-pies-stop', { hidden: true });
            }

            await replace('[aria-label="Editor content"]', 'x =');
            await page.waitForSelector('#status-bar-pies-solve.pies-status-disabled');
            await replace('[aria-label="Editor content"]', 'x = 2');
            await page.waitForSelector('#status-bar-pies-solve[aria-disabled="false"]');
            await replace('[aria-label="x initial guess"]', '7');
            await page.keyboard.press('Tab');
            await page.locator('[aria-label="Solver settings"][aria-disabled="false"]').click();
            await replace('[aria-label="Iteration limit"]', '123');
            await page.locator('.dialogControl button.main').click();
            await page.waitForSelector('.dialogBlock', { hidden: true });
            await solve(2);
            await page.locator('[aria-label="Select solution 1"]').click();
            await page.locator('::-p-text(Use as initial guesses)').click();
            await page.waitForFunction(() =>
                document
                    .querySelector('.pies-results-feedback')
                    ?.textContent.includes('Initial guesses updated'),
            );
            await command('Open Objects');
            assert.equal(
                await page.$eval('[aria-label="x initial guess"]', (input) => Number(input.value)),
                2,
            );
            await command('Open Results');
            await replace('[aria-label="Result run name"]', 'Browser acceptance');
            await page.keyboard.press('Tab');
            await page.waitForFunction(() =>
                document
                    .querySelector('[aria-label="Select result run"]')
                    ?.textContent.includes('Browser acceptance'),
            );

            await command('Save Project');
            await page.waitForSelector('.theia-FileNameTextField', { visible: true });
            await replace('.theia-FileNameTextField', 'acceptance.pies-project');
            await page.locator('.dialogControl button.main').click();
            await page.waitForSelector('.dialogBlock', { hidden: true });
            const archive = path.join(workspace, 'acceptance.pies-project');
            await until(() => existsSync(archive), 'Project archive was not written.');
            assert.ok((await readFile(archive)).length > 100);

            await replace('[aria-label="Editor content"]', 'x = 9');
            await solve(9);
            await command('Open Project');
            await page.waitForSelector('.dialogBlock', { visible: true });
            await page.locator('.dialogBlock ::-p-text(acceptance.pies-project)').click();
            await page.locator('.dialogControl button.main').click();
            await page.waitForSelector('.dialogBlock', { hidden: true });
            await page.waitForFunction(
                () =>
                    document.querySelector('[aria-label="Result run name"]')?.value ===
                    'Browser acceptance',
            );
            await page.waitForFunction(
                () => document.querySelector('.pies-results-grid td')?.textContent === '2',
            );
            assert.equal(
                await page.$eval('.pies-results-grid td', (cell) => cell.textContent),
                '2',
            );
            assert.equal(
                await page.$eval(
                    '[aria-label="Select result run"]',
                    (select) => select.options.length,
                ),
                1,
            );
            await page.locator('[aria-label="Solver settings"][aria-disabled="false"]').click();
            await page.waitForSelector('[aria-label="Iteration limit"]', { visible: true });
            assert.equal(
                await page.$eval('[aria-label="Iteration limit"]', (input) => input.value),
                '123',
            );
            await page.locator('.dialogControl button.secondary').click();
            await page.waitForSelector('.dialogBlock', { hidden: true });
            // Solving the reopened editor proves its saved text and metadata are active.
            await solve(2);
            await page.waitForFunction(
                () =>
                    document.querySelector('[aria-label="Select result run"]')?.options.length ===
                    2,
            );
            assert.deepEqual(pageErrors, []);
            await page.screenshot({ path: path.join(artifacts, 'passed.png') });
            console.log('Browser workflow passed; artifacts:', artifacts);
        } catch (error) {
            console.error(error);
            if (page && !page.isClosed()) {
                await page.screenshot({ path: path.join(artifacts, 'failed.png') }).catch(() => {});
                await writeFile(path.join(artifacts, 'failed.html'), await page.content()).catch(
                    () => {},
                );
            }
            throw error;
        } finally {
            await browser?.close().catch((error) => console.error('Browser cleanup:', error));
            server.kill('SIGTERM');
            const killTimer = setTimeout(() => server.kill('SIGKILL'), 5000);
            await closed;
            clearTimeout(killTimer);
            await writeFile(path.join(artifacts, 'backend.log'), backendLog);
            await writeFile(
                path.join(artifacts, 'page-errors.json'),
                JSON.stringify(pageErrors, null, 2),
            );
            await rm(temporary, { recursive: true, force: true });
        }
    },
);

async function until(predicate, message) {
    const deadline = Date.now() + 30_000;
    do {
        const value = await predicate();
        if (value) {
            return value;
        }
        await delay(100);
    } while (Date.now() < deadline);
    throw new Error(message);
}
