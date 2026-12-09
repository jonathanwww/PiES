import { inject, injectable } from '@theia/core/shared/inversify';
import {
    Command,
    CommandContribution,
    CommandRegistry,
    MenuContribution,
    MenuModelRegistry,
} from '@theia/core/lib/common';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import URI from '@theia/core/lib/common/uri';
import {
    ApplicationShell,
    FrontendApplication,
    FrontendApplicationContribution,
    KeybindingContribution,
    KeybindingRegistry,
    WidgetManager,
} from '@theia/core/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { PiesState } from './pies-state';
import { PiesProjectContribution } from './pies-project-contribution';
import { PiesPanelRegistry } from './module-sdk/panels';
import { PIES_EXAMPLE } from './pies-language';
import { PiesEditorLanguage } from './language/editor-language';

export namespace PiesCommands {
    export const SOLVE: Command = { id: 'pies.solve', label: 'Solve Worksheet', category: 'PiES' };
    export const STOP: Command = { id: 'pies.stop', label: 'Stop Solver', category: 'PiES' };
    export const OPEN: Command = {
        id: 'pies.openWorkbench',
        label: 'Open Workbench',
        category: 'PiES',
    };
    export const NEW: Command = {
        id: 'pies.newWorksheet',
        label: 'New Worksheet',
        category: 'PiES',
    };
    export const EXAMPLE: Command = {
        id: 'pies.openExample',
        label: 'Open Example',
        category: 'PiES',
    };
}

const MENU = ['menubar', 'pies'];

/** Registers workbench commands and opens worksheets and module panels in Theia. */
@injectable()
export class PiesContribution
    implements
        FrontendApplicationContribution,
        CommandContribution,
        MenuContribution,
        KeybindingContribution
{
    @inject(EditorManager) protected readonly editors!: EditorManager;
    @inject(PiesState) protected readonly state!: PiesState;
    @inject(ProblemManager) protected readonly problems!: ProblemManager;
    @inject(FileService) protected readonly files!: FileService;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(WidgetManager) protected readonly widgets!: WidgetManager;
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;
    @inject(PiesPanelRegistry) protected readonly panelRegistry!: PiesPanelRegistry;
    @inject(PiesProjectContribution) protected readonly projects!: PiesProjectContribution;

    protected language!: PiesEditorLanguage;

    initialize(): void {
        this.language = new PiesEditorLanguage(this.editors, this.state, this.problems);
        this.language.initialize();
    }

    onStart(): void {
        this.language.start();
    }

    async initializeLayout(_app: FrontendApplication): Promise<void> {
        await this.ensurePanels();
        await this.openWorkbench(false);
        if (!this.editors.all.length) {
            await this.openExample();
        }
    }

    async onDidInitializeLayout(): Promise<void> {
        // Add newly introduced panels to restored layouts as well as new ones.
        await this.ensurePanels();
    }

    onStop(): void {
        this.language.dispose();
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(PiesCommands.SOLVE, {
            execute: async () => {
                const calculation = this.state.jobs.solve();
                await this.openPanel('results');
                await calculation;
            },
            isEnabled: () => this.state.jobs.solveStatus.canSolve,
        });
        commands.registerCommand(PiesCommands.STOP, { execute: () => this.state.jobs.cancel() });
        commands.registerCommand(PiesCommands.OPEN, { execute: () => this.openWorkbench() });
        commands.registerCommand(PiesCommands.NEW, { execute: () => this.newWorksheet() });
        commands.registerCommand(PiesCommands.EXAMPLE, { execute: () => this.openExample() });
        for (const panel of this.panelRegistry.panels) {
            commands.registerCommand(
                { id: `pies.panel.${panel.kind}`, label: `Open ${panel.label}`, category: 'PiES' },
                { execute: () => this.openPanel(panel.kind) },
            );
        }
        commands.registerCommand(
            { id: 'pies.reviewScriptChanges', label: 'Review Script Changes', category: 'PiES' },
            {
                execute: async () => {
                    const change = this.state.documents.pendingDocumentChange;
                    if (change) {
                        const name =
                            change.syntax === 'python'
                                ? 'script-changes.pies-python'
                                : 'script-changes.pies';
                        await this.openText(name, change.text, true);
                        this.state.documents.clearPendingDocumentChange();
                    }
                },
            },
        );
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerSubmenu(MENU, 'PiES', { sortString: '7' });
        for (const [index, command] of [
            PiesCommands.SOLVE,
            PiesCommands.STOP,
            PiesCommands.OPEN,
            PiesCommands.NEW,
            PiesCommands.EXAMPLE,
        ].entries()) {
            menus.registerMenuAction([...MENU, 'actions'], {
                commandId: command.id,
                order: String(index),
            });
        }
        for (const [index, panel] of this.panelRegistry.panels.entries()) {
            menus.registerMenuAction([...MENU, 'views'], {
                commandId: `pies.panel.${panel.kind}`,
                order: String(index),
            });
        }
    }

    registerKeybindings(keys: KeybindingRegistry): void {
        keys.registerKeybindings(
            { command: PiesCommands.SOLVE.id, keybinding: 'f9' },
            { command: PiesCommands.STOP.id, keybinding: 'shift+f9' },
        );
    }

    protected async openWorkbench(activate = true): Promise<void> {
        await this.openPanel('objects', activate);
    }

    protected async ensurePanels(): Promise<void> {
        for (const panel of this.panelRegistry.panels) {
            const widget = await this.widgets.getOrCreateWidget(panel.id);
            if (!widget.isAttached) {
                await this.shell.addWidget(widget, { area: panel.area, rank: panel.rank });
            }
        }
    }

    protected async openPanel(kind: string, activate = true): Promise<void> {
        const panel = this.panelRegistry.panels.find((item) => item.kind === kind);
        if (!panel) {
            throw new Error(`Unknown PiES panel: ${kind}`);
        }
        const widget = await this.widgets.getOrCreateWidget(panel.id);
        if (!widget.isAttached) {
            await this.shell.addWidget(widget, { area: panel.area, rank: panel.rank });
        }
        await this.shell.revealWidget(widget.id);
        if (activate) {
            await this.shell.activateWidget(widget.id);
        }
    }

    protected async openExample(): Promise<void> {
        await this.openText('welcome.pies', PIES_EXAMPLE, false);
    }

    protected async newWorksheet(): Promise<void> {
        await this.openText(
            'worksheet.pies',
            '# PiES worksheet\n# Use = for equations and := for parameters. Press F9 to solve.\n\nx + y = 10\nx - y = 2\n',
            true,
        );
    }

    protected async openText(filename: string, text: string, unique: boolean): Promise<void> {
        if (await this.projects.openTextIfImported(filename, text, unique)) {
            return;
        }
        const roots = await this.workspace.roots;
        let uri: URI;
        let addText = false;
        if (roots.length) {
            uri = roots[0].resource.resolve(filename);
            let index = 2;
            while (unique && (await this.files.exists(uri))) {
                const extension = filename.endsWith('.pies-python') ? '.pies-python' : '.pies';
                uri = roots[0].resource.resolve(
                    `${filename.slice(0, -extension.length)}-${index++}${extension}`,
                );
            }
            if (!(await this.files.exists(uri))) {
                await this.files.createFile(uri, BinaryBuffer.fromString(text));
            }
        } else {
            const extension = filename.endsWith('.pies-python') ? '.pies-python' : '.pies';
            uri = new URI(`untitled:${unique ? `worksheet-${Date.now()}${extension}` : filename}`);
            addText = !this.editors.all.some(
                (editor) => editor.editor.uri.toString() === uri.toString(),
            );
        }
        const editor = await this.editors.open(uri, { mode: 'activate' });
        editor.editor.setLanguage(filename.endsWith('.pies-python') ? 'pies-python' : 'pies');
        if (addText && !editor.editor.document.getText()) {
            editor.editor.executeEdits([
                {
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                    newText: text,
                },
            ]);
        }
        this.language.opened(editor);
    }
}
