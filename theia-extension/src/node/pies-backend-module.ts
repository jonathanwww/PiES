import { ContainerModule } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { PiesClient, PIES_SERVICE_PATH } from '../common/pies-protocol';
import { PiesServiceImpl } from './pies-service';

export default new ContainerModule((bind) => {
    bind(ConnectionHandler)
        .toDynamicValue(
            () =>
                new RpcConnectionHandler<PiesClient>(PIES_SERVICE_PATH, (client) => {
                    const service = new PiesServiceImpl(client);
                    const dispose = (): void => service.dispose();
                    process.once('exit', dispose);
                    client.onDidCloseConnection(() => {
                        dispose();
                        process.removeListener('exit', dispose);
                    });
                    return service;
                }),
        )
        .inSingletonScope();
});
