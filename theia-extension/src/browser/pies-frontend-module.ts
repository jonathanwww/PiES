import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { FrontendApplicationContribution, KeybindingContribution, WidgetFactory } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging';
import { StatusBar, StatusBarImpl, StatusBarViewModel } from '@theia/core/lib/browser/status-bar';
import { OutlineViewContribution } from '@theia/outline-view/lib/browser/outline-view-contribution';
import { PIES_SERVICE_PATH, PiesService } from '../common/pies-protocol';
import { PiesState } from './pies-state';
import { PIES_PANELS, PiesWidget } from './pies-widget';
import { PiesContribution } from './pies-contribution';
import { PiesStatusBarContribution } from './pies-status-bar';
import { PiesStatusBarWidget } from './pies-status-bar-widget';
import { PiesStatusBarViewModel } from './pies-status-cleanup';
import { PiesOutlineViewContribution } from './pies-view-customization';
import '../../style/pies.css';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(OutlineViewContribution).to(PiesOutlineViewContribution).inSingletonScope();
    rebind(StatusBarViewModel).to(PiesStatusBarViewModel).inSingletonScope();
    bind(PiesStatusBarWidget).toSelf().inSingletonScope();
    rebind(StatusBarImpl).toService(PiesStatusBarWidget);
    rebind(StatusBar).toService(PiesStatusBarWidget);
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
    bind(PiesStatusBarContribution).toSelf().inSingletonScope();
    for (const service of [FrontendApplicationContribution, CommandContribution, MenuContribution]) {
        bind(service).toService(PiesStatusBarContribution);
    }
});
