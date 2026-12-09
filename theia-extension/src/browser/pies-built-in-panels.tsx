import * as React from '@theia/core/shared/react';
import type { PiesPanelDefinition } from './module-sdk/panels';
import { ObjectsPanel } from './pies-objects';
import { ResultsPanel } from './pies-results';
import { GraphPanel, PlotPanel } from './pies-visuals';
import { PythonPanel, OutputPanel } from './pies-python';

/** Built-ins use exactly the same registration and public API as add-on modules. */
export const builtinPanels: readonly PiesPanelDefinition[] = [
    {
        kind: 'script',
        id: 'pies:script',
        label: 'Script',
        icon: 'code',
        area: 'left',
        rank: 200,
        render: (context) => <PythonPanel {...context} kind="script" />,
    },
    {
        kind: 'plot',
        id: 'pies:plot',
        label: 'Plot',
        icon: 'graph-line',
        area: 'left',
        rank: 210,
        render: ({ api }) => <PlotPanel api={api} />,
    },
    {
        kind: 'output',
        id: 'pies:output',
        label: 'Output',
        icon: 'output',
        area: 'left',
        rank: 220,
        render: ({ api }) => <OutputPanel api={api} />,
    },
    {
        kind: 'objects',
        id: 'pies:workbench',
        label: 'Objects',
        icon: 'symbol-variable',
        area: 'right',
        rank: 100,
        render: ({ api }) => <ObjectsPanel api={api} />,
    },
    {
        kind: 'namespace',
        id: 'pies:namespace',
        label: 'Namespace',
        icon: 'symbol-method',
        area: 'right',
        rank: 110,
        render: (context) => <PythonPanel {...context} kind="namespace" />,
    },
    {
        kind: 'graph',
        id: 'pies:graph',
        label: 'Graph',
        icon: 'type-hierarchy-sub',
        area: 'right',
        rank: 120,
        render: ({ api }) => <GraphPanel api={api} />,
    },
    {
        kind: 'results',
        id: 'pies:results',
        label: 'Results',
        icon: 'table',
        area: 'right',
        rank: 130,
        render: ({ api }) => <ResultsPanel api={api} />,
    },
];
