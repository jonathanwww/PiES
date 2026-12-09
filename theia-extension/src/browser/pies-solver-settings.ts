import { AbstractDialog } from '@theia/core/lib/browser/dialogs';
import { SolverSettings, solverSettingsError } from './pies-state';

/** A single settings form shared by every panel; drafts only apply on Save. */
export class PiesSolverSettingsDialog extends AbstractDialog<SolverSettings> {
    protected readonly method = document.createElement('select');
    protected readonly tolerance = document.createElement('input');
    protected readonly blocks = document.createElement('input');
    protected readonly iterations = document.createElement('input');

    constructor(settings: SolverSettings) {
        super({ title: 'Solver settings', maxWidth: 440 });
        this.addClass('pies-solver-settings-dialog');
        for (const [value, label] of [
            ['least_squares', 'Trust-region least squares'],
            ['newton', 'Newton'],
        ]) {
            this.method.add(new Option(label, value));
        }
        this.method.value = settings.method;
        this.tolerance.value = String(settings.tolerance);
        this.tolerance.inputMode = 'decimal';
        this.iterations.value = String(settings.maxIterations);
        this.iterations.inputMode = 'numeric';
        this.blocks.type = 'checkbox';
        this.blocks.checked = !!settings.blockSolving;
        this.appendField('Solve dependency blocks separately', this.blocks);
        this.appendField('Method', this.method);
        this.appendField('Tolerance', this.tolerance);
        this.appendField('Iteration limit', this.iterations);
        const note = document.createElement('p');
        note.textContent =
            'Equations are checked automatically as you type. These settings apply when you solve. Newton requires equal numbers of equations and unknowns, without inequalities. Block solving uses dependency blocks for structurally square equality systems; other systems use the whole-system solver.';
        this.contentNode.appendChild(note);
        this.appendCloseButton('Cancel');
        this.appendAcceptButton('Save');
    }

    protected appendField(text: string, control: HTMLInputElement | HTMLSelectElement): void {
        const label = document.createElement('label');
        label.textContent = text;
        control.classList.add(
            control instanceof HTMLSelectElement ? 'theia-select' : 'theia-input',
        );
        control.setAttribute('aria-label', text);
        control.addEventListener('input', () => this.update());
        control.addEventListener('change', () => this.update());
        label.appendChild(control);
        this.contentNode.appendChild(label);
    }

    get value(): SolverSettings {
        return {
            method: this.method.value as SolverSettings['method'],
            tolerance: Number(this.tolerance.value),
            maxIterations: Number(this.iterations.value),
            blockSolving: this.blocks.checked,
        };
    }

    protected override isValid(value: SolverSettings): string {
        return solverSettingsError(value);
    }
}
