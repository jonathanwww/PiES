import type { WorksheetCoordinator } from './worksheet';
import type { JobsState } from './jobs';
import type { PythonState } from './python';
import type { ResultsState } from './results';
import type { SessionState } from './session';
import type { SettingsState } from './settings';
import type { EditorManager } from '@theia/editor/lib/browser';
import type { AnalyzeRequest, ProjectManifest } from '../../common/pies-protocol';
import { readSetting, writeSetting } from '../pies-project-preferences';

/** Project switch and save orchestration across the application state domains. */
export class ProjectsState {
    constructor(
        private readonly worksheet: WorksheetCoordinator,
        private readonly jobs: JobsState,
        private readonly python: PythonState,
        private readonly results: ResultsState,
        private readonly session: SessionState,
        private readonly settings: SettingsState,
        private readonly editors: () => EditorManager,
    ) {}

    async switchProject(projectId: string, manifest?: ProjectManifest): Promise<void> {
        if (this.session.busy && this.session.busy !== 'project') {
            throw new Error('Stop the calculation before changing projects.');
        }
        const legacyDrafts =
            !manifest &&
            this.session.projectId === 'unassigned' &&
            !readSetting('drafts-migrated', false);
        const history = await this.session.service().selectProject(projectId);
        this.session.resetForProject(projectId);
        this.worksheet.resetForProject(manifest?.documents, legacyDrafts);
        this.jobs.resetForProject();
        this.python.resetForProject(manifest, legacyDrafts);
        this.settings.resetForProject(manifest?.solverSettings);
        this.results.resetForProject(history, manifest);
        if (legacyDrafts) {
            writeSetting('drafts-migrated', true);
        }
        this.session.notify();
    }

    projectManifest(name: string, additionalDocuments: AnalyzeRequest[] = []): ProjectManifest {
        const documents = new Map(this.worksheet.savedDocuments);
        for (const document of additionalDocuments) {
            documents.set(document.uri, document);
        }
        for (const widget of this.editors().all || []) {
            const uri = widget.editor.uri.toString();
            if (!/\.pies(?:-python)?$/i.test(uri)) {
                continue;
            }
            documents.set(uri, {
                uri,
                version: widget.editor.document.version,
                text: widget.editor.document.getText(),
                syntax: uri.endsWith('.pies-python') ? 'python' : 'pies',
            });
        }
        return {
            schemaVersion: 1,
            projectId: this.session.projectId,
            name,
            documents: [...documents.values()]
                .filter((document) => this.worksheet.acceptsDocument(document.uri))
                .map((document) => ({
                    ...document,
                    projectId: this.session.projectId,
                    ...this.worksheet.metadataSnapshot(document.uri),
                })),
            namespaceCode: this.python.namespaceCode,
            scriptCode: this.python.scriptCode,
            solverSettings: {
                ...this.settings.solverSettings,
                blockSolving: this.settings.blockSolving,
            },
            ...this.results.manifestState(),
        };
    }
}
