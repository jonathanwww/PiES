import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { FrontendApplicationContribution, KeybindingContribution } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging';
import { StatusBar, StatusBarImpl, StatusBarViewModel } from '@theia/core/lib/browser/status-bar';
import { OutlineViewContribution } from '@theia/outline-view/lib/browser/outline-view-contribution';
import { PIES_SERVICE_PATH, PiesService, SolveProgress } from '../common/pies-protocol';
import { PiesState } from './pies-state';
import { PiesWidget } from './pies-widget';
import { bindContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { PiesModuleApi } from './module-sdk/api';
import { PiesModuleHostAdapter } from './module-sdk/host-adapter';
import { PiesPanelContribution, PiesPanelRegistry, registerPiesPanel } from './module-sdk/panels';
import { builtinPanels } from './pies-built-in-panels';
import { PiesContribution } from './pies-contribution';
import { PiesProjectContribution } from './pies-project-contribution';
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
    bind(PiesService)
        .toDynamicValue((context) =>
            context.container
                .get(WebSocketConnectionProvider)
                .createProxy<PiesService>(PIES_SERVICE_PATH, {
                    onJobEvent: (event: SolveProgress) =>
                        context.container.get(PiesState).jobs.acceptJobEvent(event),
                }),
        )
        .inSingletonScope();
    bind(PiesState).toSelf().inSingletonScope();
    bind(PiesWidget).toSelf();
    bind(PiesModuleHostAdapter).toSelf().inSingletonScope();
    bind(PiesModuleApi).toService(PiesModuleHostAdapter);
    bindContributionProvider(bind, PiesPanelContribution);
    bind(PiesPanelRegistry).toSelf().inSingletonScope();
    for (const panel of builtinPanels) {
        registerPiesPanel(bind, panel);
    }
    bind(PiesContribution).toSelf().inSingletonScope();
    for (const service of [
        FrontendApplicationContribution,
        CommandContribution,
        MenuContribution,
        KeybindingContribution,
    ]) {
        bind(service).toService(PiesContribution);
    }
    bind(PiesStatusBarContribution).toSelf().inSingletonScope();
    for (const service of [
        FrontendApplicationContribution,
        CommandContribution,
        MenuContribution,
    ]) {
        bind(service).toService(PiesStatusBarContribution);
    }
    bind(PiesProjectContribution).toSelf().inSingletonScope();
    for (const service of [
        FrontendApplicationContribution,
        CommandContribution,
        MenuContribution,
    ]) {
        bind(service).toService(PiesProjectContribution);
    }
});
