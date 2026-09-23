import * as React from '@theia/core/shared/react';
import type { PiesModuleApi, Immutable } from './module-sdk/api';
import { usePiesSnapshot } from './module-sdk/react';
import type { ResultPage } from '../common/pies-protocol';
import { Empty, format } from './pies-components';

function VariablePicker({ label, columns, value, onChange, allowIndex = false }: { label: string; columns: readonly string[]; value: string; onChange: (value: string) => void; allowIndex?: boolean }): React.ReactElement {
    const [search, setSearch] = React.useState('');
    const choices = columns.filter(name => name.toLowerCase().includes(search.toLowerCase())).slice(0, 80);
    if (value && !choices.includes(value)) { choices.unshift(value); }
    return <label className="pies-variable-picker">{label}<input aria-label={`Search ${label} variables`} placeholder="Filter variables…" value={search} onChange={event => setSearch(event.target.value)} /><select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>{allowIndex && <option value="">Solution index</option>}{choices.map(name => <option key={name} value={name}>{name}</option>)}</select></label>;
}

export function PlotPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const results = usePiesSnapshot(api.results);
    const [xName, setXName] = React.useState('');
    const [yName, setYName] = React.useState('');
    const [page, setPage] = React.useState(0);
    const [loaded, setLoaded] = React.useState<{ key: string; value: Immutable<ResultPage> }>();
    const [error, setError] = React.useState('');
    const entry = results.current;
    const columns = entry?.result.columns || [];
    const y = columns.includes(yName) ? yName : columns[0];
    const x = columns.includes(xName) ? xName : '';
    const count = entry?.result.rowCount ?? entry?.result.rows.length ?? 0;
    const safePage = Math.min(page, Math.max(0, Math.ceil(count / 500) - 1));
    const queryKey = JSON.stringify([entry?.id, entry?.result.datasetId, results.revision, safePage, x, y, count]);
    React.useEffect(() => { setPage(0); }, [entry?.id]);
    React.useEffect(() => {
        let cancelled = false;
        setError('');
        if (entry?.result.datasetId && y) {
            void api.results.page(entry.result.datasetId, { offset: safePage * 500, limit: 500, columns: x ? [x, y] : [y] }).then(value => {
                if (!cancelled) { setLoaded({ key: queryKey, value }); }
            }).catch(failure => { if (!cancelled) { setError(failure instanceof Error ? failure.message : String(failure)); } });
        }
        return () => { cancelled = true; };
    }, [api, queryKey]);
    if (!entry || !count) { return <Empty icon="graph-line" title="See the shape of your results." text="Solve a system with a parameter sweep to plot one variable against another." />; }
    const data = loaded?.key === queryKey ? loaded.value : undefined;
    const rows = data?.rows || (safePage === 0 ? entry.result.rows.slice(0, 500) : []);
    const raw = rows.map((row, index) => ({ x: x ? Number(row[x]) : (data?.indices[index] ?? index) + 1, y: Number(row[y]), index })).filter(point => Number.isFinite(point.x) && Number.isFinite(point.y));
    const points = raw;
    const extent = (values: number[]): [number, number] => { let min = Infinity; let max = -Infinity; for (const value of values) { min = Math.min(min, value); max = Math.max(max, value); } if (!Number.isFinite(min)) { return [0, 1]; } return min === max ? [min - Math.max(Math.abs(min) * .05, 1), max + Math.max(Math.abs(max) * .05, 1)] : [min, max]; };
    const [xmin, xmax] = extent(raw.map(point => point.x));
    const [ymin, ymax] = extent(raw.map(point => point.y));
    const sx = (value: number): number => 64 + (value - xmin) / (xmax - xmin) * 476;
    const sy = (value: number): number => 250 - (value - ymin) / (ymax - ymin) * 215;
    const path = points.map((point, index) => `${index ? 'L' : 'M'}${sx(point.x).toFixed(2)},${sy(point.y).toFixed(2)}`).join(' ');
    return <><div className="pies-section-heading"><div><h3>Plot explorer</h3><p>{entry.name} · {raw.length.toLocaleString()} numeric points on this page</p></div>{results.stale && <span className="pies-badge warning">Saved result</span>}</div><div className="pies-plot-controls"><VariablePicker label="Horizontal axis" columns={columns} value={x} onChange={setXName} allowIndex /><VariablePicker label="Vertical axis" columns={columns} value={y} onChange={setYName} /></div>
        <div className="pies-chart"><svg viewBox="0 0 580 305" role="img" aria-label={`${y} plotted against ${x || 'solution index'}`}>
            {Array.from({ length: 5 }, (_, index) => { const value = ymin + (ymax - ymin) * index / 4; return <g key={index}><line className="pies-grid-line" x1="64" x2="540" y1={sy(value)} y2={sy(value)} /><text x="55" y={sy(value) + 4} textAnchor="end">{format(value)}</text></g>; })}
            {Array.from({ length: 5 }, (_, index) => { const value = xmin + (xmax - xmin) * index / 4; return <text key={index} x={sx(value)} y="270" textAnchor="middle">{format(value)}</text>; })}
            <text x="64" y="18" className="pies-axis-label">{y}</text><text x="302" y="294" textAnchor="middle" className="pies-axis-label">{x || 'Solution index'}</text><path className="pies-plot-line" d={path} />
            {points.length <= 120 && points.map(point => <circle key={point.index} className="pies-plot-point" cx={sx(point.x)} cy={sy(point.y)} r="3.5"><title>{`${x || 'Solution'}: ${point.x}\n${y}: ${point.y}`}</title></circle>)}
        </svg></div>
        {error && <p className="pies-message error" role="alert">{error}</p>}
        {!raw.length && <p className="pies-note">{data ? 'Choose a variable containing numeric values.' : 'Loading plot values…'}</p>}
        {count === 1 && <p className="pies-note">This run has one solution. Add a parameter sweep to explore a curve.</p>}
        <div className="pies-pagination"><span>Solutions {(safePage * 500 + 1).toLocaleString()}–{Math.min(count, (safePage + 1) * 500).toLocaleString()} of {count.toLocaleString()}</span><span><button className="pies-button" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>Previous</button><button className="pies-button" disabled={(safePage + 1) * 500 >= count} onClick={() => setPage(safePage + 1)}>Next</button></span></div>
        {count > 500 && <p className="pies-note">Plots read at most 500 solutions at a time. CSV export includes every result.</p>}
    </>;
}

export function GraphPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const checked = usePiesSnapshot(api.analysis);
    const jobs = usePiesSnapshot(api.jobs);
    const results = usePiesSnapshot(api.results);
    const document = usePiesSnapshot(api.documents);
    const [filter, setFilter] = React.useState('');
    const [page, setPage] = React.useState(0);
    const analysis = checked.current ? checked.value : undefined;
    const currentProgress = jobs.progress?.uri === document.active?.uri && jobs.progress?.version === document.active?.version ? jobs.progress : undefined;
    const currentResult = results.entries.find(item => item.result.uri === document.active?.uri && item.result.version === document.active?.version)?.result;
    const blocks = jobs.busy === 'solve' ? currentProgress?.blocks || [] : currentResult?.blocks || currentProgress?.blocks || [];
    const failedBlock = jobs.busy === 'solve' ? currentProgress?.failedBlock : currentResult?.failedBlock || currentProgress?.failedBlock;
    const failed = blocks.find(block => block.id === failedBlock || block.status === 'failed');
    const failedEquations = new Set(failed?.equations || []);
    if (!analysis?.equations.length) { return <Empty icon="type-hierarchy-sub" title="Understand the connections." text="Your equation structure appears here, with the variables used by each equation." />; }
    const selected = analysis.equations.filter(equation => !filter || equation.text.toLowerCase().includes(filter.toLowerCase()) || equation.variables.some(name => name.toLowerCase().includes(filter.toLowerCase())));
    const safePage = Math.min(page, Math.max(0, Math.ceil(selected.length / 12) - 1));
    const equations = selected.slice(safePage * 12, safePage * 12 + 12);
    const variables = [...new Set(equations.flatMap(equation => equation.variables))].slice(0, 20);
    const height = Math.max(260, Math.max(equations.length, variables.length) * 29 + 40);
    const ey = (index: number): number => 36 + index * (height - 64) / Math.max(1, equations.length - 1);
    const vy = (index: number): number => 36 + index * (height - 64) / Math.max(1, variables.length - 1);
    return <><div className="pies-section-heading"><div><h3>Equation structure</h3><p>Which unknowns appear in each equation.</p></div><span className="pies-badge">{analysis.structural.matched.toLocaleString()} matched</span></div><div className="pies-filter"><i className="codicon codicon-search" aria-hidden="true" /><input aria-label="Find equations or variables" placeholder="Find an equation or variable…" value={filter} onChange={event => { setFilter(event.target.value); setPage(0); }} /></div>
        {failed && <div className="pies-message error" role="status"><strong>Block {failed.id} did not converge.</strong><p>{failed.equations.length} equations · {failed.variables.join(', ')}</p><button className="pies-button" onClick={() => { setFilter(failed.variables[0] || ''); setPage(0); }}>Show affected equations</button></div>}
        {blocks.length > 0 && <p className="pies-note">{blocks.filter(block => block.status === 'completed' || block.status === 'solved').length} of {blocks.length} blocks completed{currentProgress?.block ? ` · current block ${currentProgress.block}` : ''}.</p>}
        <div className="pies-structure-summary"><span><b>{analysis.structural.equations.toLocaleString()}</b> equations</span><span><b>{analysis.structural.unknowns.toLocaleString()}</b> unknowns</span><span>{analysis.structural.status.replace(/[_-]/g, ' ')}</span></div>
        <div className="pies-graph"><svg viewBox={`0 0 540 ${height}`} role="img" aria-label="Equation to variable dependency graph"><text x="24" y="15" className="pies-graph-label">EQUATIONS</text><text x="414" y="15" className="pies-graph-label">UNKNOWNS</text>{equations.flatMap((equation, index) => equation.variables.filter(name => variables.includes(name)).slice(0, 20).map(name => <path key={equation.id + ':' + name} d={`M 185 ${ey(index)} C 280 ${ey(index)}, 280 ${vy(variables.indexOf(name))}, 410 ${vy(variables.indexOf(name))}`} className="pies-graph-edge" />))}{equations.map((equation, index) => <g key={equation.id}><rect className="pies-equation-node" style={failedEquations.has(equation.id) || failedEquations.has(equation.text) ? { stroke: 'var(--theia-errorForeground)', strokeWidth: 3 } : undefined} x="20" y={ey(index) - 12} width="165" height="24" rx="5" /><text x="29" y={ey(index) + 4}>{equation.text.length > 22 ? equation.text.slice(0, 21) + '…' : equation.text}</text><title>{equation.text}</title></g>)}{variables.map((name, index) => <g key={name}><rect className="pies-variable-node" x="410" y={vy(index) - 12} width="110" height="24" rx="5" /><text x="420" y={vy(index) + 4}>{name.length > 13 ? name.slice(0, 12) + '…' : name}</text><title>{name}</title></g>)}</svg></div>
        <div className="pies-pagination"><span>{selected.length ? `${safePage * 12 + 1}–${Math.min(selected.length, safePage * 12 + 12)} of ${selected.length.toLocaleString()} equations` : 'No matches'}</span><span><button className="pies-icon-button" aria-label="Previous equations" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}><i className="codicon codicon-chevron-left" /></button><button className="pies-icon-button" aria-label="Next equations" disabled={(safePage + 1) * 12 >= selected.length} onClick={() => setPage(safePage + 1)}><i className="codicon codicon-chevron-right" /></button></span></div>
        <p className="pies-note">Each view shows up to 12 equations and 20 connected unknowns. Matching describes structure; it does not prove a unique numerical solution.</p>
    </>;
}
