import * as React from '@theia/core/shared/react';
import type { PiesModuleApi } from '../module-sdk/api';
import { usePiesSnapshot } from '../module-sdk/react';
import { Empty } from '../pies-components';

export function GraphPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const checked = usePiesSnapshot(api.analysis);
    const jobs = usePiesSnapshot(api.jobs);
    const results = usePiesSnapshot(api.results);
    const document = usePiesSnapshot(api.documents);
    const [filter, setFilter] = React.useState('');
    const [page, setPage] = React.useState(0);
    const analysis = checked.current ? checked.value : undefined;
    const currentProgress =
        jobs.progress?.uri === document.active?.uri &&
        jobs.progress?.version === document.active?.version
            ? jobs.progress
            : undefined;
    const currentResult = results.entries.find(
        (item) =>
            item.result.uri === document.active?.uri &&
            item.result.version === document.active?.version,
    )?.result;
    const blocks =
        jobs.busy === 'solve'
            ? currentProgress?.blocks || []
            : currentResult?.blocks || currentProgress?.blocks || [];
    const failedBlock =
        jobs.busy === 'solve'
            ? currentProgress?.failedBlock
            : currentResult?.failedBlock || currentProgress?.failedBlock;
    const failed = blocks.find((block) => block.id === failedBlock || block.status === 'failed');
    const failedEquations = new Set(failed?.equations || []);
    if (!analysis?.equations.length) {
        return (
            <Empty
                icon="type-hierarchy-sub"
                title="Understand the connections."
                text="Your equation structure appears here, with the variables used by each equation."
            />
        );
    }
    const selected = analysis.equations.filter(
        (equation) =>
            !filter ||
            equation.text.toLowerCase().includes(filter.toLowerCase()) ||
            equation.variables.some((name) => name.toLowerCase().includes(filter.toLowerCase())),
    );
    const safePage = Math.min(page, Math.max(0, Math.ceil(selected.length / 12) - 1));
    const equations = selected.slice(safePage * 12, safePage * 12 + 12);
    const variables = [...new Set(equations.flatMap((equation) => equation.variables))].slice(
        0,
        20,
    );
    const height = Math.max(260, Math.max(equations.length, variables.length) * 29 + 40);
    const ey = (index: number): number =>
        36 + (index * (height - 64)) / Math.max(1, equations.length - 1);
    const vy = (index: number): number =>
        36 + (index * (height - 64)) / Math.max(1, variables.length - 1);
    const edgePath = (equationIndex: number, variableName: string): string => {
        const fromY = ey(equationIndex);
        const toY = vy(variables.indexOf(variableName));
        return `M 185 ${fromY} C 280 ${fromY}, 280 ${toY}, 410 ${toY}`;
    };
    const firstEquation = safePage * 12 + 1;
    const lastEquation = Math.min(selected.length, safePage * 12 + 12);
    return (
        <>
            <div className="pies-section-heading">
                <div>
                    <h3>Equation structure</h3>
                    <p>Which unknowns appear in each equation.</p>
                </div>
                <span className="pies-badge">
                    {analysis.structural.matched.toLocaleString()} matched
                </span>
            </div>
            <div className="pies-filter">
                <i className="codicon codicon-search" aria-hidden="true" />
                <input
                    aria-label="Find equations or variables"
                    placeholder="Find an equation or variable…"
                    value={filter}
                    onChange={(event) => {
                        setFilter(event.target.value);
                        setPage(0);
                    }}
                />
            </div>
            {failed && (
                <div className="pies-message error" role="status">
                    <strong>Block {failed.id} did not converge.</strong>
                    <p>
                        {failed.equations.length} equations · {failed.variables.join(', ')}
                    </p>
                    <button
                        className="pies-button"
                        onClick={() => {
                            setFilter(failed.variables[0] || '');
                            setPage(0);
                        }}
                    >
                        Show affected equations
                    </button>
                </div>
            )}
            {blocks.length > 0 && (
                <p className="pies-note">
                    {
                        blocks.filter(
                            (block) => block.status === 'completed' || block.status === 'solved',
                        ).length
                    }{' '}
                    of {blocks.length} blocks completed
                    {currentProgress?.block ? ` · current block ${currentProgress.block}` : ''}.
                </p>
            )}
            <div className="pies-structure-summary">
                <span>
                    <b>{analysis.structural.equations.toLocaleString()}</b> equations
                </span>
                <span>
                    <b>{analysis.structural.unknowns.toLocaleString()}</b> unknowns
                </span>
                <span>{analysis.structural.status.replace(/[_-]/g, ' ')}</span>
            </div>
            <div className="pies-graph">
                <svg
                    viewBox={`0 0 540 ${height}`}
                    role="img"
                    aria-label="Equation to variable dependency graph"
                >
                    <text x="24" y="15" className="pies-graph-label">
                        EQUATIONS
                    </text>
                    <text x="414" y="15" className="pies-graph-label">
                        UNKNOWNS
                    </text>
                    {equations.flatMap((equation, index) =>
                        equation.variables
                            .filter((name) => variables.includes(name))
                            .slice(0, 20)
                            .map((name) => (
                                <path
                                    key={equation.id + ':' + name}
                                    d={edgePath(index, name)}
                                    className="pies-graph-edge"
                                />
                            )),
                    )}
                    {equations.map((equation, index) => (
                        <g key={equation.id}>
                            <rect
                                className="pies-equation-node"
                                style={
                                    failedEquations.has(equation.id) ||
                                    failedEquations.has(equation.text)
                                        ? { stroke: 'var(--theia-errorForeground)', strokeWidth: 3 }
                                        : undefined
                                }
                                x="20"
                                y={ey(index) - 12}
                                width="165"
                                height="24"
                                rx="5"
                            />
                            <text x="29" y={ey(index) + 4}>
                                {equation.text.length > 22
                                    ? equation.text.slice(0, 21) + '…'
                                    : equation.text}
                            </text>
                            <title>{equation.text}</title>
                        </g>
                    ))}
                    {variables.map((name, index) => (
                        <g key={name}>
                            <rect
                                className="pies-variable-node"
                                x="410"
                                y={vy(index) - 12}
                                width="110"
                                height="24"
                                rx="5"
                            />
                            <text x="420" y={vy(index) + 4}>
                                {name.length > 13 ? name.slice(0, 12) + '…' : name}
                            </text>
                            <title>{name}</title>
                        </g>
                    ))}
                </svg>
            </div>
            <div className="pies-pagination">
                <span>
                    {selected.length
                        ? `${firstEquation}–${lastEquation} of ${selected.length.toLocaleString()} equations`
                        : 'No matches'}
                </span>
                <span>
                    <button
                        className="pies-icon-button"
                        aria-label="Previous equations"
                        disabled={safePage === 0}
                        onClick={() => setPage(safePage - 1)}
                    >
                        <i className="codicon codicon-chevron-left" />
                    </button>
                    <button
                        className="pies-icon-button"
                        aria-label="Next equations"
                        disabled={(safePage + 1) * 12 >= selected.length}
                        onClick={() => setPage(safePage + 1)}
                    >
                        <i className="codicon codicon-chevron-right" />
                    </button>
                </span>
            </div>
            <p className="pies-note">
                Each view shows up to 12 equations and 20 connected unknowns. Matching describes
                structure; it does not prove a unique numerical solution.
            </p>
        </>
    );
}
