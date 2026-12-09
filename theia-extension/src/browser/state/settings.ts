import type { SessionState } from './session';

export interface SolverSettings {
    method: 'least_squares' | 'newton';
    tolerance: number;
    maxIterations: number;
    blockSolving?: boolean;
}

/** Shared by state updates and the settings dialog's non-mutating validation. */
export function solverSettingsError(settings: SolverSettings): string {
    if (settings.method !== 'least_squares' && settings.method !== 'newton') {
        return 'Choose trust-region least squares or Newton.';
    }
    if (
        !Number.isFinite(settings.tolerance) ||
        settings.tolerance < 1e-14 ||
        settings.tolerance > 1
    ) {
        return 'Tolerance must be between 1e-14 and 1.';
    }
    if (
        !Number.isSafeInteger(settings.maxIterations) ||
        settings.maxIterations < 1 ||
        settings.maxIterations > 100000
    ) {
        return 'Iteration limit must be an integer from 1 to 100000.';
    }
    if (settings.blockSolving !== undefined && typeof settings.blockSolving !== 'boolean') {
        return 'Block solving must be enabled or disabled.';
    }
    return '';
}

/** Validated solver choices and their persisted project preferences. */
export class SettingsState {
    constructor(private readonly session: SessionState) {}

    private value: SolverSettings = {
        method: 'least_squares',
        tolerance: 1e-8,
        maxIterations: 200,
        blockSolving: false,
    };

    get solverSettings(): Readonly<SolverSettings> {
        return this.value;
    }

    resetForProject(settings?: SolverSettings): void {
        const defaults: SolverSettings = {
            method: 'least_squares',
            tolerance: 1e-8,
            maxIterations: 200,
            blockSolving: false,
        };
        const restored = settings ?? this.session.preferences.get('solverSettings', defaults);
        this.value = solverSettingsError(restored) ? defaults : { ...restored };
        this.session.preferences.set('solverSettings', this.value);
    }

    get blockSolving(): boolean {
        return !!this.solverSettings.blockSolving;
    }

    get method(): SolverSettings['method'] {
        return this.solverSettings.method;
    }

    get tolerance(): number {
        return this.solverSettings.tolerance;
    }

    get maxIterations(): number {
        return this.solverSettings.maxIterations;
    }

    /** Solver choices affect saved results, but do not change equation analysis. */
    updateSolverSettings(patch: Partial<SolverSettings>): void {
        const next = { ...this.solverSettings, ...patch };
        const error = solverSettingsError(next);
        if (error) {
            throw new Error(error);
        }
        if (
            next.method === this.method &&
            next.tolerance === this.tolerance &&
            next.maxIterations === this.maxIterations &&
            !!next.blockSolving === this.blockSolving
        ) {
            return;
        }
        this.value = next;
        this.session.preferences.set('solverSettings', next);
        this.session.configurationChanged();
        this.session.notify();
    }
}
