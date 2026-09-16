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
            {state.error && panel.kind !== 'output' && <div className="pies-message error" role="alert">{state.error}</div>}
            <main className="pies-content">
                {panel.kind === 'objects' && <ObjectsPanel state={state} />}
                {panel.kind === 'results' && <ResultsPanel state={state} />}
                {panel.kind === 'plot' && <PlotPanel state={state} />}
                {panel.kind === 'graph' && <GraphPanel state={state} />}
                {(panel.kind === 'script' || panel.kind === 'namespace') && <PythonPanel state={state} kind={panel.kind} resources={this.resources} models={this.models} command={command} />}
                {panel.kind === 'output' && <OutputPanel state={state} />}
            </main>
        </div>;
    }
}
