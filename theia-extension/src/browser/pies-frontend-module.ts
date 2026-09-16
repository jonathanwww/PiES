import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { FrontendApplicationContribution, KeybindingContribution, WidgetFactory } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging';
import { PIES_SERVICE_PATH, PiesService } from '../common/pies-protocol';
import { PiesState } from './pies-state';
import { PiesWidget } from './pies-widget';
import { PiesContribution } from './pies-contribution';
import '../../style/pies.css';

export default new ContainerModule(bind => {
    bind(PiesService).toDynamicValue(context => context.container.get(WebSocketConnectionProvider).createProxy<PiesService>(PIES_SERVICE_PATH)).inSingletonScope();
    bind(PiesState).toSelf().inSingletonScope();
    bind(PiesWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(context => ({ id: PiesWidget.ID, createWidget: () => context.container.get(PiesWidget) })).inSingletonScope();
    bind(PiesContribution).toSelf().inSingletonScope();
    for (const service of [FrontendApplicationContribution, CommandContribution, MenuContribution, KeybindingContribution]) {
        bind(service).toService(PiesContribution);
    }
});
