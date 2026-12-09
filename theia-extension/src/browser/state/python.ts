import type { WorksheetCoordinator } from './worksheet';
import type { ResultsState } from './results';
import type { SessionState } from './session';
import { readSetting } from '../pies-project-preferences';
import type { ExpectedDocument } from './types';
import type { ProjectManifest } from '../../common/pies-protocol';

/** Namespace drafts and script execution, including returned worksheet changes. */
export class PythonState {
    constructor(
        private readonly worksheet: WorksheetCoordinator,
        private readonly results: ResultsState,
        private readonly session: SessionState,
    ) {}

    private namespaceDraft = readSetting(
        'namespace',
        '# Define reusable Python functions and constants here.\n',
    );

    private scriptDraft = readSetting(
        'script',
        '# Script variables are local to each run. Use EqSys.namespace for persistent changes.\nprint("Ready to calculate.")\n',
    );

    private appliedNamespace: string | undefined;
    get appliedNamespaceCode(): string | undefined {
        return this.appliedNamespace;
    }
    get namespaceCode(): string {
        return this.namespaceDraft;
    }
    get scriptCode(): string {
        return this.scriptDraft;
    }

    private namespaceSymbols: { name: string; kind: string; signature?: string }[] = [];
    get symbols(): readonly { name: string; kind: string; signature?: string }[] {
        return this.namespaceSymbols;
    }

    resetForProject(manifest?: ProjectManifest, migrateDrafts = false): void {
        this.namespaceDraft =
            manifest?.namespaceCode ??
            this.session.preferences.get(
                'namespace',
                migrateDrafts
                    ? this.namespaceDraft
                    : '# Define reusable Python functions and constants here.\n',
            );
        this.scriptDraft =
            manifest?.scriptCode ??
            this.session.preferences.get(
                'script',
                migrateDrafts ? this.scriptDraft : '# Script variables are local to each run.\n',
            );
        this.namespaceSymbols = [];
        this.appliedNamespace = undefined;
        this.session.preferences.set('namespace', this.namespaceDraft);
        this.session.preferences.set('script', this.scriptDraft);
    }

    resetNamespace(): void {
        this.namespaceSymbols = [];
        this.appliedNamespace = undefined;
        this.worksheet.executionEnvironmentChanged();
    }

    setNamespaceCode(code: string): void {
        this.namespaceDraft = code;
        this.session.preferences.set('namespace', code);
        this.session.notify();
    }

    setScriptCode(code: string): void {
        this.scriptDraft = code;
        this.session.preferences.set('script', code);
        this.session.notify();
    }

    async updateNamespace(
        expected: ExpectedDocument | undefined = this.worksheet.activeDocument,
    ): Promise<void> {
        const project = this.session.captureProject();
        if (this.session.busy || !(await this.session.allowExecution()) || this.session.busy) {
            return;
        }
        if (!this.session.isCurrent(project)) {
            return;
        }
        if (
            expected &&
            ((expected.projectId !== undefined && expected.projectId !== this.session.projectId) ||
                expected.uri !== this.worksheet.activeDocument?.uri ||
                expected.version !== this.worksheet.activeDocument.version)
        ) {
            this.session.error =
                'The worksheet changed before execution started. Run the action again.';
            this.session.notify();
            return;
        }
        const operation = this.session.beginOperation('namespace');
        const code = this.namespaceCode;
        this.session.error = '';
        this.session.notify();
        try {
            const result = await this.session.service().updateNamespace(code);
            if (!this.session.isCurrent(operation)) {
                return;
            }
            this.session.output = result.output || (result.error ? '' : 'Namespace updated.');
            this.session.error = result.error || '';
            this.namespaceSymbols = result.symbols;
            if (!result.error) {
                this.appliedNamespace = code;
            }
            this.session.appendOutput(
                'Namespace',
                [this.session.output, this.session.error].filter(Boolean).join('\n'),
                !!result.error,
            );
            this.worksheet.executionEnvironmentChanged();
        } catch (error) {
            if (this.session.isCurrent(operation)) {
                this.session.error = this.session.message(error);
                this.session.appendOutput('Namespace', this.session.error, true);
            }
        } finally {
            this.session.finishOperation(operation);
            this.session.notify();
        }
        if (this.session.isCurrent(operation)) {
            await this.worksheet.analyzeActive();
        }
    }

    async runScript(
        expected: ExpectedDocument | undefined = this.worksheet.activeDocument,
    ): Promise<void> {
        const project = this.session.captureProject();
        if (this.session.busy || !(await this.session.allowExecution()) || this.session.busy) {
            return;
        }
        if (!this.session.isCurrent(project)) {
            return;
        }
        if (
            expected &&
            ((expected.projectId !== undefined && expected.projectId !== this.session.projectId) ||
                expected.uri !== this.worksheet.activeDocument?.uri ||
                expected.version !== this.worksheet.activeDocument.version)
        ) {
            this.session.error =
                'The worksheet changed before execution started. Run the action again.';
            this.session.notify();
            return;
        }
        const operation = this.session.beginOperation('script');
        const request = this.worksheet.captureRequest();
        this.session.error = '';
        this.session.notify();
        try {
            const result = await this.session.service().runScript(this.scriptCode, request);
            if (!this.session.isCurrent(operation)) {
                return;
            }
            this.session.output = result.output || (result.error ? '' : 'Script completed.');
            this.session.error = result.error || '';
            this.namespaceSymbols = result.symbols;
            if (request) {
                this.worksheet.applyScriptChanges(request, result);
            }
            if (result.results) {
                this.results.replaceHistory(result.results);
            }
            this.session.appendOutput(
                'Script',
                [this.session.output, this.session.error].filter(Boolean).join('\n'),
                !!this.session.error,
            );
            this.worksheet.executionEnvironmentChanged();
        } catch (error) {
            if (this.session.isCurrent(operation)) {
                this.session.error = this.session.message(error);
                this.session.appendOutput('Script', this.session.error, true);
            }
        } finally {
            this.session.finishOperation(operation);
            this.session.notify();
        }
        if (this.session.isCurrent(operation)) {
            await this.worksheet.analyzeActive();
        }
    }
}
