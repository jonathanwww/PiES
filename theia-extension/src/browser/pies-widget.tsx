import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { CommandService } from '@theia/core/lib/common/command';
import { InMemoryResources } from '@theia/core/lib/common/resource';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser/widgets';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { PiesModuleApi } from './module-sdk/api';
import type { PiesPanelDefinition } from './module-sdk/panels';
import { usePiesSnapshot } from './module-sdk/react';

function ModuleError({ api }: { api: PiesModuleApi }): React.ReactElement | null {
    const { error } = usePiesSnapshot(api.jobs);
    return error ? (
        <div className="pies-message error" role="alert">
            {error}
        </div>
    ) : null;
}

function ModuleHeading({ api, label }: { api: PiesModuleApi; label: string }): React.ReactElement {
    const document = usePiesSnapshot(api.documents);
    return (
        <header className="pies-panel-heading">
            <span className="pies-logo" aria-hidden="true">
                π
            </span>
            <div>
                <h2>{label}</h2>
                <span title={document.active?.uri}>{document.name}</span>
            </div>
        </header>
    );
}

/** Generic native dock: each registered module supplies its own content. */
@injectable()
export class PiesWidget extends ReactWidget {
    @inject(PiesModuleApi) protected readonly api!: PiesModuleApi;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(InMemoryResources) protected readonly resources!: InMemoryResources;
    @inject(MonacoTextModelService) protected readonly models!: MonacoTextModelService;
    protected panel?: PiesPanelDefinition;

    @postConstruct()
    protected init(): void {
        this.addClass('pies-widget');
        this.node.tabIndex = -1;
    }

    configure(panel: PiesPanelDefinition): this {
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
        const panel = this.panel;
        if (!panel) {
            return null;
        }
        return (
            <div className="pies-workbench pies-panel" data-pies-panel={panel.kind}>
                <ModuleHeading api={this.api} label={panel.label} />
                <ModuleError api={this.api} />
                <main className="pies-content">
                    {panel.render({
                        api: this.api,
                        resources: this.resources,
                        models: this.models,
                        command: (id) => {
                            void this.commands.executeCommand(id);
                        },
                    })}
                </main>
            </div>
        );
    }
}
