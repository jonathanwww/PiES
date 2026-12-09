import type * as React from '@theia/core/shared/react';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import type { interfaces } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { WidgetFactory } from '@theia/core/lib/browser';
import type { InMemoryResources } from '@theia/core/lib/common/resource';
import type { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import type { PiesModuleApi } from './api';
import { PiesWidget } from '../pies-widget';

export interface PanelContext {
    api: PiesModuleApi;
    command(id: string): void;
    resources: InMemoryResources;
    models: MonacoTextModelService;
}
export interface PiesPanelDefinition {
    /** Stable, globally unique name. Also provides the pies.panel.<kind> command. */
    kind: string;
    id: string;
    label: string;
    icon: string;
    area: 'left' | 'right';
    rank: number;
    render(context: PanelContext): React.ReactNode;
}
export const PiesPanelContribution = Symbol('PiesPanelContribution');

/** Called from any Theia frontend extension package. No central switch is needed. */
export function registerPiesPanel(bind: interfaces.Bind, panel: PiesPanelDefinition): void {
    if (!panel.kind || !panel.id || !panel.label || typeof panel.render !== 'function') {
        throw new Error('A PiES panel requires a stable kind, id, label and render function.');
    }
    bind<PiesPanelDefinition>(PiesPanelContribution).toConstantValue(Object.freeze(panel));
    bind(WidgetFactory)
        .toDynamicValue((context) => ({
            id: panel.id,
            createWidget: () => context.container.get(PiesWidget).configure(panel),
        }))
        .inSingletonScope();
}

@injectable()
export class PiesPanelRegistry {
    @inject(ContributionProvider)
    @named(PiesPanelContribution)
    protected readonly contributions!: ContributionProvider<PiesPanelDefinition>;
    get panels(): readonly PiesPanelDefinition[] {
        const panels = this.contributions.getContributions();
        const ids = new Set<string>();
        const kinds = new Set<string>();
        for (const panel of panels) {
            if (ids.has(panel.id) || kinds.has(panel.kind)) {
                throw new Error(`Duplicate PiES panel registration: ${panel.id}`);
            }
            ids.add(panel.id);
            kinds.add(panel.kind);
        }
        return [...panels].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
    }
}
