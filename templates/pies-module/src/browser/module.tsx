import * as React from '@theia/core/shared/react';
import { ContainerModule } from '@theia/core/shared/inversify';
import {
    PiesModuleApi,
    registerPiesPanel,
    usePiesSnapshot,
} from '@pies/theia-extension/lib/browser/module-sdk';

/** Replace this component with your module; keep its engine access through the SDK. */
function SystemSummary({ api }: { api: PiesModuleApi }): React.ReactElement {
    const document = usePiesSnapshot(api.documents);
    const analysis = usePiesSnapshot(api.analysis);
    const jobs = usePiesSnapshot(api.jobs);
    const [error, setError] = React.useState('');
    return (
        <section>
            <h3>{document.name}</h3>
            <p>
                {analysis.current
                    ? `${analysis.value?.structural.equations ?? 0} equations · ${analysis.value?.structural.unknowns ?? 0} unknowns`
                    : 'Waiting for the worksheet check.'}
            </p>
            <button
                disabled={!document.active || !analysis.current || !!jobs.busy}
                onClick={() => {
                    const expected = document.active;
                    if (expected) {
                        void api.jobs.solve(expected).catch((failure) => setError(String(failure)));
                    }
                }}
            >
                Calculate this worksheet
            </button>
            {error && <p role="alert">{error}</p>}
        </section>
    );
}

export default new ContainerModule((bind) => {
    registerPiesPanel(bind, {
        kind: 'example-system-summary',
        id: 'example:system-summary',
        label: 'System summary',
        icon: 'dashboard',
        area: 'right',
        rank: 160,
        render: ({ api }) => <SystemSummary api={api} />,
    });
});
