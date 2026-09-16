import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { FrontendApplicationContribution, KeybindingContribution, WidgetFactory } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging';
import { PIES_SERVICE_PATH, PiesService } from '../common/pies-protocol';
import { PiesState } from './pies-state';
import { PIES_PANELS, PiesWidget } from './pies-widget';
import { PiesContribution } from './pies-contribution';
import '../../style/pies.css';

export default new ContainerModule(bind => {
    bind(PiesService).toDynamicValue(context => context.container.get(WebSocketConnectionProvider).createProxy<PiesService>(PIES_SERVICE_PATH)).inSingletonScope();
    bind(PiesState).toSelf().inSingletonScope();
    bind(PiesWidget).toSelf();
    for (const panel of PIES_PANELS) {
        bind(WidgetFactory).toDynamicValue(context => ({ id: panel.id, createWidget: () => context.container.get(PiesWidget).configure(panel) })).inSingletonScope();
    }
    bind(PiesContribution).toSelf().inSingletonScope();
    for (const service of [FrontendApplicationContribution, CommandContribution, MenuContribution, KeybindingContribution]) {
        bind(service).toService(PiesContribution);
    }
});
