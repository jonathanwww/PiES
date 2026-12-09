import { inject, injectable } from '@theia/core/shared/inversify';
import {
    CommandContribution,
    CommandRegistry,
    DisposableCollection,
    MenuContribution,
    MenuModelRegistry,
    MessageService,
} from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { InMemoryResources } from '@theia/core/lib/common/resource';
import { QuickPickService } from '@theia/core/lib/common/quick-pick-service';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { AnalyzeRequest, PiesService } from '../common/pies-protocol';
import { PiesState, ResultEntry } from './pies-state';
import type { StateToken } from './state/session';

const SAVE = 'pies.saveProject';
const OPEN = 'pies.openProject';
const WORKSPACE = 'pies.useWorkspaceProject';
const DOCUMENT = 'pies.openProjectWorksheet';
const PREVIEW = 'pies.previewSweep';

/** Theia file/editor adapter. Archives contain data and sources; opening never executes Python. */
@injectable()
export class PiesProjectContribution
    implements FrontendApplicationContribution, CommandContribution, MenuContribution
{
    @inject(PiesState) protected readonly state!: PiesState;
    @inject(PiesService) protected readonly service!: PiesService;
    @inject(FileDialogService) protected readonly dialogs!: FileDialogService;
    @inject(FileService) protected readonly files!: FileService;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(EditorManager) protected readonly editors!: EditorManager;
    @inject(InMemoryResources) protected readonly resources!: InMemoryResources;
    @inject(QuickPickService) protected readonly quickPick!: QuickPickService;
    @inject(MessageService) protected readonly messages!: MessageService;
    protected readonly disposables = new DisposableCollection();
    protected archivePath: string | undefined;
    protected imported = false;
    protected importedDocuments: AnalyzeRequest[] = [];
    protected workspacePending = false;
    protected workspaceSync?: Promise<void>;
    protected workspaceRoots: URI[] = [];

    async onStart(): Promise<void> {
        this.state.results.setResultExporter((entry, columns) => this.exportResult(entry, columns));
        this.state.worksheet.setProjectDocumentFilter((uri) => this.acceptsDocument(uri));
        this.disposables.push(
            this.workspace.onWorkspaceChanged(() => {
                if (!this.imported) {
                    this.workspacePending = true;
                    void this.syncWorkspace();
                }
            }),
        );
        this.disposables.push(
            this.state.onDidChange(() => {
                if (this.workspacePending && !this.state.session.busy && !this.imported) {
                    void this.syncWorkspace();
                }
            }),
        );
        await this.useWorkspace();
    }

    protected syncWorkspace(): Promise<void> {
        if (this.workspaceSync) {
            return this.workspaceSync;
        }
        if (this.state.session.busy || !this.workspacePending || this.imported) {
            return Promise.resolve();
        }
        this.workspacePending = false;
        this.workspaceSync = this.useWorkspace()
            .catch((error) => {
                void this.messages.error(String(error));
            })
            .finally(() => {
                this.workspaceSync = undefined;
                if (this.workspacePending && !this.state.session.busy && !this.imported) {
                    void this.syncWorkspace();
                }
            });
        return this.workspaceSync;
    }
    onStop(): void {
        this.disposables.dispose();
    }

    registerCommands(commands: CommandRegistry): void {
        const action = (id: string, label: string, execute: () => Promise<unknown>): void => {
            commands.registerCommand(
                { id, label, category: 'PiES' },
                {
                    execute: () =>
                        execute().catch((error) =>
                            this.messages.error(
                                error instanceof Error ? error.message : String(error),
                            ),
                        ),
                    isEnabled: () => !this.state.session.busy,
                },
            );
        };
        action(SAVE, 'Save Project…', () => this.save());
        action(OPEN, 'Open Project…', () => this.open());
        action(WORKSPACE, 'Use Workspace Project', () => this.useWorkspace());
        action(DOCUMENT, 'Open Project Worksheet…', () => this.openWorksheet());
        action(PREVIEW, 'Preview Parameter Sweep', () => this.state.jobs.previewSweep());
    }
    registerMenus(menus: MenuModelRegistry): void {
        for (const [index, commandId] of [SAVE, OPEN, DOCUMENT, WORKSPACE, PREVIEW].entries()) {
            menus.registerMenuAction(['menubar', 'pies', 'project'], {
                commandId,
                order: String(index),
            });
        }
    }

    protected async useWorkspace(): Promise<void> {
        await this.state.session.withProjectOperation(async () => {
            const roots = await this.workspace.roots;
            this.workspaceRoots = roots.map((root) => root.resource);
            const id =
                'workspace:' +
                (this.workspace.workspace?.resource.toString() ||
                    roots
                        .map((root) => root.resource.toString())
                        .sort()
                        .join('|') ||
                    'empty');
            if (this.state.session.projectId !== id) {
                await this.state.projects.switchProject(id);
            }
            this.archivePath = undefined;
            this.imported = false;
            this.importedDocuments = [];
            await this.state.worksheet.analyzeActive();
        });
    }

    protected acceptsDocument(uri: string): boolean {
        if (this.imported) {
            return this.importedDocuments.some((document) => document.uri === uri);
        }
        const resource = new URI(uri);
        if (resource.scheme === 'pies-project') {
            return false;
        }
        if (resource.scheme === 'untitled') {
            return true;
        }
        // A folderless session may open individual local files. A workspace keeps
        // its own roots, so previously open tabs do not leak into another project.
        return this.workspaceRoots.length
            ? this.workspaceRoots.some((root) => root.isEqualOrParent(resource))
            : resource.scheme === 'file';
    }

    protected assertProject(expected: StateToken): void {
        if (!this.state.session.isCurrent(expected)) {
            throw new Error(
                'The active project changed while the dialog was open. Run the action again in the intended project.',
            );
        }
    }

    /** New/example/proposed worksheets created while an archive is open belong to that archive. */
    async openTextIfImported(filename: string, text: string, unique: boolean): Promise<boolean> {
        if (!this.imported) {
            return false;
        }
        await this.state.session.withProjectOperation(async () => {
            const existing =
                !unique &&
                this.importedDocuments.find(
                    (document) => new URI(document.uri).path.base === filename,
                );
            let uri: URI;
            if (existing) {
                uri = new URI(existing.uri);
            } else {
                const extension = filename.endsWith('.pies-python') ? '.pies-python' : '.pies';
                const basename = filename.slice(0, -extension.length);
                let name = filename;
                let suffix = 2;
                while (
                    this.importedDocuments.some(
                        (document) => new URI(document.uri).path.base === name,
                    )
                ) {
                    name = `${basename}-${suffix++}${extension}`;
                }
                uri = new URI(
                    `pies-project:/${this.state.session.projectId}/new-${Date.now()}-${Math.random().toString(36).slice(2)}/${encodeURIComponent(name)}`,
                );
                this.disposables.push(this.resources.add(uri, text));
                this.importedDocuments = [
                    ...this.importedDocuments,
                    {
                        uri: uri.toString(),
                        version: 0,
                        text,
                        syntax: extension === '.pies-python' ? 'python' : 'pies',
                    },
                ];
            }
            const editor = await this.editors.open(uri, { mode: 'activate' });
            editor.editor.setLanguage(filename.endsWith('.pies-python') ? 'pies-python' : 'pies');
            await this.state.worksheet.analyzeActive();
        });
        return true;
    }

    protected async collectWorksheets(): Promise<AnalyzeRequest[]> {
        if (this.imported) {
            const current: AnalyzeRequest[] = [];
            for (const document of this.importedDocuments) {
                const resource = this.resources.resolve(new URI(document.uri));
                try {
                    current.push({ ...document, text: await resource.readContents() });
                } finally {
                    resource.dispose();
                }
            }
            return current;
        }
        const result: AnalyzeRequest[] = [];
        const visit = async (stat: FileStat): Promise<void> => {
            if (stat.isDirectory) {
                if (
                    ['node_modules', '.venv', 'venv', '.git', '.pies-data', '__pycache__'].includes(
                        stat.resource.path.base,
                    )
                ) {
                    return;
                }
                const folder = await this.files.resolve(stat.resource);
                for (const child of folder.children || []) {
                    if (!child.isSymbolicLink) {
                        await visit(child);
                    }
                }
            } else if (/\.pies(?:-python)?$/i.test(stat.resource.path.base)) {
                const content = await this.files.read(stat.resource);
                result.push({
                    uri: stat.resource.toString(),
                    version: 0,
                    text: content.value,
                    syntax: stat.resource.path.ext === '.pies-python' ? 'python' : 'pies',
                });
                if (result.length > 10000) {
                    throw new Error('A PiES project can contain at most 10,000 worksheets.');
                }
            }
        };
        for (const root of await this.workspace.roots) {
            await visit(root);
        }
        return result;
    }

    protected async save(): Promise<void> {
        const project = this.state.session.captureProject();
        const roots = await this.workspace.roots;
        const destination = await this.dialogs.showSaveDialog(
            {
                title: 'Save PiES project',
                saveLabel: 'Save project',
                filters: { 'PiES project': ['pies-project'] },
                inputValue: this.archivePath
                    ? FileUri.create(this.archivePath).path.base
                    : 'project.pies-project',
            },
            roots[0],
        );
        if (!destination) {
            return;
        }
        if (destination.scheme !== 'file') {
            throw new Error('Choose a local project file.');
        }
        const uri =
            destination.path.ext === '.pies-project'
                ? destination
                : destination.withPath(destination.path.toString() + '.pies-project');
        await this.state.session.withProjectOperation(async () => {
            this.assertProject(project);
            const documents = await this.collectWorksheets();
            const manifest = this.state.projects.projectManifest(uri.path.name, documents);
            if (this.imported) {
                const allowed = new Set(this.importedDocuments.map((document) => document.uri));
                manifest.documents = manifest.documents.filter((document) =>
                    allowed.has(document.uri),
                );
            }
            await this.service.saveProject(FileUri.fsPath(uri), manifest);
            this.archivePath = FileUri.fsPath(uri);
            if (this.imported) {
                this.importedDocuments = manifest.documents;
            }
            void this.messages.info(
                `Saved ${manifest.documents.length} worksheets and ${manifest.results.length} result datasets to ${uri.path.base}.`,
            );
        });
    }

    protected async open(): Promise<void> {
        const project = this.state.session.captureProject();
        const roots = await this.workspace.roots;
        const source = await this.dialogs.showOpenDialog(
            {
                title: 'Open PiES project',
                openLabel: 'Open project',
                canSelectFolders: false,
                canSelectMany: false,
                filters: { 'PiES project': ['pies-project'] },
            },
            roots[0],
        );
        if (!source) {
            return;
        }
        if (source.scheme !== 'file') {
            throw new Error('Choose a local project file.');
        }
        await this.state.session.withProjectOperation(async () => {
            this.assertProject(project);
            const manifest = await this.service.loadProject(FileUri.fsPath(source));
            await this.state.projects.switchProject(manifest.projectId, manifest);
            this.archivePath = FileUri.fsPath(source);
            this.imported = true;
            this.importedDocuments = manifest.documents;
            for (const document of manifest.documents) {
                this.disposables.push(this.resources.add(new URI(document.uri), document.text));
            }
            if (manifest.documents[0]) {
                await this.editors.open(new URI(manifest.documents[0].uri), { mode: 'activate' });
            }
            await this.state.worksheet.analyzeActive();
            void this.messages.info(
                'Project opened. Namespace and Script sources were restored; use Apply namespace when ready to execute them.',
            );
        });
    }

    protected async openWorksheet(): Promise<void> {
        const project = this.state.session.captureProject();
        const documents = this.state.projects.projectManifest(
            'Current project',
            await this.collectWorksheets(),
        ).documents;
        const allowed = this.imported
            ? new Set(this.importedDocuments.map((document) => document.uri))
            : undefined;
        const picked = await this.quickPick.show(
            documents
                .filter((document) => !allowed || allowed.has(document.uri))
                .map((document) => ({
                    label: new URI(document.uri).path.base,
                    description: document.uri,
                    document,
                })),
            { placeholder: 'Choose a project worksheet' },
        );
        if (picked && 'document' in picked) {
            await this.state.session.withProjectOperation(async () => {
                this.assertProject(project);
                await this.editors.open(new URI((picked.document as AnalyzeRequest).uri), {
                    mode: 'activate',
                });
            });
        }
    }

    protected async exportResult(entry: ResultEntry, columns?: string[]): Promise<void> {
        if (!entry.result.datasetId) {
            throw new Error('This legacy result must be solved again before exporting.');
        }
        const project = this.state.session.captureProject();
        const roots = await this.workspace.roots;
        const destination = await this.dialogs.showSaveDialog(
            {
                title: 'Export results',
                saveLabel: 'Export CSV',
                inputValue: entry.name.replace(/[^a-zA-Z0-9_-]/g, '-') + '.csv',
                filters: { CSV: ['csv'] },
            },
            roots[0],
        );
        if (!destination) {
            return;
        }
        if (destination.scheme !== 'file') {
            throw new Error('Choose a local CSV file.');
        }
        await this.state.session.withProjectOperation(async () => {
            this.assertProject(project);
            const result = await this.service.exportResult(
                entry.result.datasetId!,
                FileUri.fsPath(destination),
                columns,
            );
            void this.messages.info(
                `Exported ${result.rowCount.toLocaleString()} rows to ${destination.path.base}.`,
            );
        });
    }
}
