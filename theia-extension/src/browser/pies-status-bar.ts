import { inject, injectable } from '@theia/core/shared/inversify';
import {
    CommandContribution,
    CommandRegistry,
    DisposableCollection,
    MenuContribution,
    MenuModelRegistry,
} from '@theia/core/lib/common';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment, StatusBarEntry } from '@theia/core/lib/browser/status-bar';
import { PiesState } from './pies-state';
import { PiesSolverSettingsDialog } from './pies-solver-settings';

const SETTINGS = 'pies.solverSettings';
const RETRY_CHECK = 'pies.retryEquationCheck';
const IDS = {
    solve: 'pies-solve',
    stop: 'pies-stop',
    summary: 'pies-equations',
    settings: 'pies-solver-settings',
};

/** Native, persistent worksheet controls. Panels contain only their own tools. */
@injectable()
export class PiesStatusBarContribution
    implements FrontendApplicationContribution, CommandContribution, MenuContribution
{
    @inject(StatusBar) protected readonly statusBar!: StatusBar;
    @inject(PiesState) protected readonly state!: PiesState;
    protected readonly disposables = new DisposableCollection();
    protected clock: ReturnType<typeof setInterval> | undefined;
    protected lastProgressAt = 0;
    protected lastProgress: unknown;
    protected dialog: PiesSolverSettingsDialog | undefined;
    protected readonly published = new Map<string, string>();

    onStart(): void {
        this.disposables.push(this.state.onDidChange(() => this.update()));
        this.clock = setInterval(() => {
            if (this.state.session.busy) {
                this.update();
            }
        }, 500);
        this.update();
    }

    onStop(): void {
        this.dialog?.close();
        if (this.clock) {
            clearInterval(this.clock);
        }
        this.disposables.dispose();
        for (const id of Object.values(IDS)) {
            void this.statusBar.removeElement(id);
        }
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(
            { id: SETTINGS, category: 'PiES', label: 'Solver Settings' },
            {
                execute: () => this.openSettings(),
                isEnabled: () => !this.state.session.busy,
            },
        );
        commands.registerCommand(
            { id: RETRY_CHECK, category: 'PiES', label: 'Retry Equation Check' },
            {
                execute: () => this.state.worksheet.analyzeActive(),
                isEnabled: () =>
                    !!this.state.documents.activeDocument && !this.state.analysis.analyzing,
            },
        );
    }

    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(['menubar', 'pies', 'actions'], {
            commandId: SETTINGS,
            order: '5',
        });
    }

    protected async openSettings(): Promise<void> {
        if (this.dialog) {
            this.dialog.activate();
            return;
        }
        this.dialog = new PiesSolverSettingsDialog(this.state.settings);
        try {
            const settings = await this.dialog.open();
            if (settings) {
                this.state.settings.updateSolverSettings(settings);
            }
        } finally {
            this.dialog = undefined;
        }
    }

    protected update(): void {
        const status = this.state.jobs.solveStatus;
        const busy = !!this.state.session.busy;
        const blocked = !status.canSolve;
        const counts =
            status.equations === undefined
                ? ''
                : `${status.equations.toLocaleString()} ${status.equations === 1 ? 'equation' : 'equations'} · ${status.unknowns!.toLocaleString()} ${status.unknowns === 1 ? 'unknown' : 'unknowns'} · `;
        const detail = `${this.state.documents.documentName}\n${status.detail}\nEquations are checked automatically after edits.`;
        this.publish(IDS.solve, {
            text: '$(play) Solve system',
            priority: 10000,
            className: `pies-solve-control pies-status-${status.tone}${blocked ? ' pies-status-disabled' : ''}`,
            command: status.canSolve ? 'pies.solve' : undefined,
            tooltip: `${detail}${status.canSolve ? '\nSolve: F9' : ''}`,
            accessibilityInformation: {
                label: `Solve system. ${status.label}${blocked ? '. Unavailable' : ''}`,
                role: 'button',
            },
        });
        if (busy && this.state.session.busy !== 'project') {
            this.publish(IDS.stop, {
                text: '$(debug-stop) Stop',
                priority: 9999,
                command: 'pies.stop',
                className: 'pies-stop-control',
                tooltip: 'Stop calculation (Shift+F9)',
                accessibilityInformation: { label: 'Stop calculation', role: 'button' },
            });
        } else if (this.published.delete(IDS.stop)) {
            void this.statusBar.removeElement(IDS.stop);
        }
        this.publish(IDS.settings, {
            text: '$(settings-gear)',
            priority: 9998,
            className: `pies-settings-control${busy ? ' pies-status-disabled' : ''}`,
            command: busy ? undefined : SETTINGS,
            tooltip: busy
                ? 'Solver settings are available when the calculation finishes.'
                : 'Solver settings',
            accessibilityInformation: { label: 'Solver settings', role: 'button' },
        });
        const progress = this.state.jobs.progress;
        if (progress !== this.lastProgress) {
            this.lastProgress = progress;
            this.lastProgressAt = Date.now();
        }
        const elapsed = progress
            ? Math.floor(
                  (progress.elapsedMs + (busy ? Date.now() - this.lastProgressAt : 0)) / 1000,
              )
            : 0;
        const live =
            this.state.session.busy === 'solve' && progress
                ? `${elapsed}s${progress.totalRuns ? ` · run ${progress.run || 0}/${progress.totalRuns}` : ''}${progress.totalBlocks ? ` · block ${progress.block || 0}/${progress.totalBlocks}` : ''}`
                : '';
        const sweep = this.state.analysis.sweepPreview;
        const sweepText =
            !busy && sweep?.count !== null && sweep?.count !== undefined
                ? ` · ${sweep.count.toLocaleString()} sweep ${sweep.count === 1 ? 'run' : 'runs'}`
                : '';
        const summary = counts + (live || status.label) + sweepText;
        const summaryCommand = this.state.worksheet.validationError
            ? RETRY_CHECK
            : status.errors || status.warnings
              ? 'problemsView:toggle'
              : undefined;
        this.publish(IDS.summary, {
            text: summary,
            priority: 9997,
            className: 'pies-equation-summary',
            command: summaryCommand,
            tooltip: `${detail}${this.state.worksheet.validationError ? '\nClick to retry the equation check.' : status.errors || status.warnings ? '\nClick to open Problems.' : ''}`,
            accessibilityInformation: {
                label: summary,
                role: summaryCommand ? 'button' : 'status',
            },
        });
    }

    protected publish(id: string, entry: Omit<StatusBarEntry, 'alignment'>): void {
        const signature = JSON.stringify(entry);
        if (this.published.get(id) === signature) {
            return;
        }
        this.published.set(id, signature);
        void this.statusBar.setElement(id, { ...entry, alignment: StatusBarAlignment.LEFT });
    }
}
