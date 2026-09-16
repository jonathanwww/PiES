import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { CommandService } from '@theia/core/lib/common/command';
import { InMemoryResources } from '@theia/core/lib/common/resource';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser/widgets';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { PiesState } from './pies-state';
import { ObjectsPanel } from './pies-objects';
import { ResultsPanel } from './pies-results';
import { GraphPanel, PlotPanel } from './pies-visuals';
import { PythonPanel, OutputPanel } from './pies-python';
import { NumberField } from './pies-components';

export type PanelKind = 'objects' | 'namespace' | 'graph' | 'results' | 'script' | 'plot' | 'output';
export interface PanelDefinition { kind: PanelKind; id: string; label: string; icon: string; area: 'left' | 'right'; rank: number; }
export const PIES_PANELS: readonly PanelDefinition[] = [
    { kind: 'script', id: 'pies:script', label: 'Script', icon: 'code', area: 'left', rank: 200 },
    { kind: 'plot', id: 'pies:plot', label: 'Plot', icon: 'graph-line', area: 'left', rank: 210 },
    { kind: 'output', id: 'pies:output', label: 'Output', icon: 'output', area: 'left', rank: 220 },
    // Retain the first port's widget id so saved layouts migrate cleanly.
    { kind: 'objects', id: 'pies:workbench', label: 'Objects', icon: 'symbol-variable', area: 'right', rank: 100 },
    { kind: 'namespace', id: 'pies:namespace', label: 'Namespace', icon: 'symbol-method', area: 'right', rank: 110 },
    { kind: 'graph', id: 'pies:graph', label: 'Graph', icon: 'type-hierarchy-sub', area: 'right', rank: 120 },
    { kind: 'results', id: 'pies:results', label: 'Results', icon: 'table', area: 'right', rank: 130 }
];

/** Each panel is a native Theia widget; no backend logic belongs in this layer. */
@injectable()
export class PiesWidget extends ReactWidget {
    static readonly ID = 'pies:workbench';
    @inject(PiesState) protected readonly state!: PiesState;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(InMemoryResources) protected readonly resources!: InMemoryResources;
    @inject(MonacoTextModelService) protected readonly models!: MonacoTextModelService;
    protected panel = PIES_PANELS.find(item => item.kind === 'objects')!;

    @postConstruct()
    protected init(): void {
        this.addClass('pies-widget');
        this.node.tabIndex = -1;
        this.configure(this.panel);
        this.toDispose.push(this.state.onDidChange(() => this.update()));
    }

    configure(panel: PanelDefinition): this {
        this.panel = panel;
        this.id = panel.id;
        this.title.label = panel.label;
        this.title.caption = `PiES · ${panel.label}`;
        this.title.iconClass = `codicon codicon-${panel.icon}`;
        this.title.closable = true;
        this.update();
        return this;
    }

    protected override onActivateRequest(message: Message): void {
        super.onActivateRequest(message);
        this.node.focus({ preventScroll: true });
    }

    protected render(): React.ReactNode {
        const { state, panel } = this;
        const command = (id: string): void => { void this.commands.executeCommand(id); };
        return <div className="pies-workbench pies-panel" data-pies-panel={panel.kind}>
            <header className="pies-panel-heading"><span className="pies-logo" aria-hidden="true">π</span><div><h2>{panel.label}</h2><span title={state.activeDocument?.uri}>{state.documentName}</span></div></header>
            {panel.kind !== 'output' && <WorksheetControls state={state} command={command} />}
            {state.error && panel.kind !== 'output' && <div className="pies-message error" role="alert">{state.error}</div>}
            <main className="pies-content">
                {panel.kind === 'objects' && <ObjectsPanel state={state} />}
                {panel.kind === 'results' && <ResultsPanel state={state} />}
                {panel.kind === 'plot' && <PlotPanel state={state} />}
                {panel.kind === 'graph' && <GraphPanel state={state} />}
                {(panel.kind === 'script' || panel.kind === 'namespace') && <PythonPanel state={state} kind={panel.kind} resources={this.resources} models={this.models} command={command} />}
                {panel.kind === 'output' && <OutputPanel state={state} />}
            </main>
            <footer className="pies-footer"><span>{state.busy ? 'Calculation in progress' : 'Local calculation'}</span><span>{state.analyzing ? 'Checking equations…' : state.analysisCurrent ? `Checked in ${Math.round(state.analysis!.timing.totalMs)} ms` : ''}</span></footer>
        </div>;
    }
}

function WorksheetControls({ state, command }: { state: PiesState; command: (id: string) => void }): React.ReactElement {
    const [settings, setSettings] = React.useState(false);
    const analysis = state.analysisCurrent ? state.analysis : undefined;
    const structural = analysis?.structural;
    const errors = analysis?.diagnostics.filter(item => item.severity === 'error') || [];
    return <>
        <div className="pies-panel-status" aria-live="polite">{structural ? <><b>{structural.equations.toLocaleString()}</b> equations · <b>{structural.unknowns.toLocaleString()}</b> unknowns · {errors.length ? `${errors.length} issues` : structural.status.replace(/[_-]/g, ' ')}</> : state.analyzing ? 'Checking equations…' : 'Open an equation worksheet'}</div>
        <div className="pies-actions">
            <button className="pies-button primary" disabled={!state.activeDocument || !!state.busy} onClick={() => command('pies.solve')}><i className="codicon codicon-play" />Solve system</button>
            {state.busy && <button className="pies-button danger" onClick={() => { void state.cancel(); }}><i className="codicon codicon-debug-stop" />Stop</button>}
            <button className="pies-icon-button" aria-label="Check equations" title="Check equations" disabled={!state.activeDocument || state.analyzing} onClick={() => { void state.analyzeActive(); }}><i className="codicon codicon-refresh" /></button>
            <span className="pies-spacer" /><button className="pies-icon-button" aria-label="Solver settings" title="Solver settings" aria-expanded={settings} onClick={() => setSettings(!settings)}><i className="codicon codicon-settings-gear" /></button>
        </div>
        {settings && <div className="pies-settings"><label>Method<select value={state.method} onChange={event => { state.method = event.target.value as 'least_squares' | 'newton'; setSettings(false); }}><option value="least_squares">Trust-region least squares</option><option value="newton">Newton</option></select></label><label>Tolerance<NumberField value={state.tolerance} positive onCommit={value => { if (value !== null) { state.tolerance = value; } }} /></label><label>Iteration limit<NumberField value={state.maxIterations} positive integer onCommit={value => { if (value !== null) { state.maxIterations = value; } }} /></label></div>}
        {!!errors.length && <div className="pies-issue-banner error"><button onClick={() => command('problemsView:toggle')}><i className="codicon codicon-error" /><span>{errors[0].message}</span></button></div>}
    </>;
}
