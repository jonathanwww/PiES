import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { CommandService } from '@theia/core/lib/common/command';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { EditorManager } from '@theia/editor/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { Diagnostic, VariableInfo } from '../common/pies-protocol';
import { PiesState } from './pies-state';

type Tab = 'variables' | 'results' | 'plot' | 'graph' | 'python';
const PAGE_SIZE = 50;
const format = (value: unknown): string => typeof value === 'number' ? (Number.isInteger(value) && Math.abs(value) < 1e8 ? String(value) : value.toPrecision(7).replace(/\.?0+(e|$)/, '$1')) : String(value ?? '—');

@injectable()
export class PiesWidget extends ReactWidget {
    static readonly ID = 'pies:workbench';
    @inject(PiesState) protected readonly state!: PiesState;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(EditorManager) protected readonly editors!: EditorManager;

    @postConstruct()
    protected init(): void {
        this.id = PiesWidget.ID;
        this.title.label = 'PiES';
        this.title.caption = 'PiES engineering workbench';
        this.title.iconClass = 'codicon codicon-symbol-numeric';
        this.title.closable = true;
        this.addClass('pies-widget');
        this.toDispose.push(this.state.onDidChange(() => this.update()));
        this.update();
    }

    protected render(): React.ReactNode {
        return <Workbench state={this.state} command={id => { void this.commands.executeCommand(id); }} reveal={diagnostic => {
            if (this.state.analysis) {
                void this.editors.open(new URI(this.state.analysis.uri), { selection: diagnostic.range, mode: 'activate' });
            }
        }} />;
    }
}

function Workbench({ state, command, reveal }: { state: PiesState; command: (id: string) => void; reveal: (diagnostic: Diagnostic) => void }): React.ReactElement {
    const [tab, setTab] = React.useState<Tab>('variables');
    const [settings, setSettings] = React.useState(false);
    const [issues, setIssues] = React.useState(false);
    const active = !!state.activeDocument;
    const analysis = state.analysisCurrent ? state.analysis : undefined;
    const errors = analysis?.diagnostics.filter(item => item.severity === 'error') || [];
    const warnings = analysis?.diagnostics.filter(item => item.severity === 'warning') || [];
    const structure = analysis?.structural;
    const status = state.busy === 'solve' ? 'Solving system' : state.analyzing ? 'Checking equations' : errors.length ? `${errors.length} ${errors.length === 1 ? 'issue' : 'issues'} to resolve` : structure ? structure.status.replace(/[_-]/g, ' ') : active ? 'Ready to check' : 'Ready when you are';
    const tabs: { id: Tab; label: string; icon: string; count?: number }[] = [
        { id: 'variables', label: 'Variables', icon: 'symbol-variable', count: analysis?.variables.length },
        { id: 'results', label: 'Results', icon: 'table', count: state.history.length || undefined },
        { id: 'plot', label: 'Plot', icon: 'graph-line' },
        { id: 'graph', label: 'Structure', icon: 'type-hierarchy-sub' },
        { id: 'python', label: 'Python', icon: 'code' }
    ];
    return <div className="pies-workbench">
        <header className="pies-header">
            <div className="pies-brand"><span className="pies-logo" aria-hidden="true">π</span><div><span className="pies-eyebrow">ENGINEERING WORKSPACE</span><h2>PiES <span>Equation solver</span></h2></div></div>
            <div className="pies-document" title={state.activeDocument?.uri}><i className="codicon codicon-file-code" aria-hidden="true" />{state.documentName}</div>
        </header>
        <div className="pies-summary">
            <Metric label="Equations" value={structure?.equations} />
            <Metric label="Unknowns" value={structure?.unknowns} />
            <Metric label="Unmatched" value={structure ? structure.unknowns - structure.matched : undefined} />
            <div className={'pies-system-status ' + (errors.length ? 'has-error' : '')}><span className={'pies-status-dot ' + (state.analyzing || state.busy ? 'is-active' : '')} /><span>{status}</span></div>
        </div>
        <div className="pies-actions">
            <button className="pies-button primary" onClick={() => { setTab('results'); void state.solve(); }} disabled={!active || !!state.busy}><i className="codicon codicon-play" aria-hidden="true" />{state.busy === 'solve' ? 'Solving…' : 'Solve system'}</button>
            {state.busy && <button className="pies-button danger" onClick={() => { void state.cancel(); }}><i className="codicon codicon-debug-stop" aria-hidden="true" />Stop</button>}
            <button className="pies-icon-button" title="Check equations" aria-label="Check equations" disabled={!active || state.analyzing} onClick={() => { void state.analyzeActive(); }}><i className={'codicon codicon-refresh ' + (state.analyzing ? 'pies-spin' : '')} /></button>
            <span className="pies-spacer" />
            <button className={'pies-button subtle ' + (settings ? 'selected' : '')} title="Solver settings" aria-label="Solver settings" onClick={() => setSettings(!settings)} aria-expanded={settings}><i className="codicon codicon-settings-gear" aria-hidden="true" />Solver settings</button>
        </div>
        {settings && <div className="pies-settings">
            <label>Method<select value={state.method} onChange={event => { state.method = event.target.value as 'least_squares' | 'newton'; setSettings(false); }}><option value="least_squares">Trust-region least squares</option><option value="newton">Newton</option></select></label>
            <label>Tolerance<NumberField value={state.tolerance} positive onCommit={value => { if (value !== null) { state.tolerance = value; } }} /></label>
            <label>Iteration limit<NumberField value={state.maxIterations} positive integer onCommit={value => { if (value !== null) { state.maxIterations = value; } }} /></label>
        </div>}
        {(errors.length > 0 || warnings.length > 0) && <div className={'pies-issue-banner ' + (errors.length ? 'error' : 'warning')}>
            <button onClick={() => setIssues(!issues)} aria-expanded={issues}><i className={'codicon codicon-' + (errors.length ? 'error' : 'warning')} aria-hidden="true" /><span>{errors[0]?.message || warnings[0]?.message}</span><i className={'codicon codicon-chevron-' + (issues ? 'up' : 'down')} /></button>
            {issues && <ul>{[...errors, ...warnings].slice(0, 10).map((item, index) => <li key={index}><button onClick={() => reveal(item)}><b>Line {item.range.start.line + 1}</b> {item.message}</button></li>)}{errors.length + warnings.length > 10 && <li>Open Problems to see all {errors.length + warnings.length} issues.</li>}</ul>}
        </div>}
        {state.error && <div className="pies-message error" role="alert">{state.error}</div>}
        <nav className="pies-tabs" role="tablist" aria-label="Engineering tools">{tabs.map(item => <button key={item.id} id={'pies-tab-' + item.id} role="tab" aria-selected={tab === item.id} aria-controls="pies-tab-content" className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}><i className={'codicon codicon-' + item.icon} aria-hidden="true" />{item.label}{item.count !== undefined && <span>{item.count.toLocaleString()}</span>}</button>)}</nav>
        <section className="pies-content" id="pies-tab-content" role="tabpanel" aria-labelledby={'pies-tab-' + tab}>
            {!active && tab !== 'python' && !state.history.length ? <Empty icon="symbol-numeric" title="Start with an equation." text="Write equations in the editor. Explore variables, check the system, and solve it here."><button className="pies-button primary" onClick={() => command('pies.newWorksheet')}>New worksheet</button><button className="pies-button" onClick={() => command('pies.openExample')}>Open an example</button></Empty>
                : tab === 'variables' ? <Variables state={state} reveal={reveal} />
                    : tab === 'results' ? <Results state={state} />
                        : tab === 'plot' ? <Plot state={state} />
                            : tab === 'graph' ? <Structure state={state} />
                                : <Python state={state} />}
        </section>
        <footer className="pies-footer"><span><i className="codicon codicon-circle-small-filled" aria-hidden="true" />{state.busy ? 'Calculation in progress' : 'Local calculation'}</span><span>{analysis ? `Checked in ${analysis.timing.totalMs.toFixed(0)} ms` : 'Equations → insight'}</span></footer>
    </div>;
}

function Metric({ label, value }: { label: string; value?: number }): React.ReactElement {
    return <div className="pies-metric"><strong>{value === undefined ? '—' : value.toLocaleString()}</strong><span>{label}</span></div>;
}

function Empty({ icon, title, text, children }: { icon: string; title: string; text: string; children?: React.ReactNode }): React.ReactElement {
    return <div className="pies-empty"><div className="pies-empty-icon"><i className={'codicon codicon-' + icon} aria-hidden="true" /></div><h3>{title}</h3><p>{text}</p>{children && <div className="pies-empty-actions">{children}</div>}</div>;
}

function NumberField({ value, onCommit, positive, integer, label, nullable = false }: { value?: number | null; onCommit: (value: number | null) => void; positive?: boolean; integer?: boolean; label?: string; nullable?: boolean }): React.ReactElement {
    const [text, setText] = React.useState(value === undefined || value === null ? '' : String(value));
    const [invalid, setInvalid] = React.useState(false);
    React.useEffect(() => { setText(value === undefined || value === null ? '' : String(value)); setInvalid(false); }, [value]);
    const commit = (): void => {
        const number = text.trim() === '' ? null : Number(text);
        if ((number === null && !nullable) || (number !== null && (!Number.isFinite(number) || (positive && number <= 0) || (integer && !Number.isInteger(number))))) { setInvalid(true); return; }
        setInvalid(false);
        if (number !== (value ?? null)) { onCommit(number); }
    };
    return <input className={invalid ? 'invalid' : ''} type="text" inputMode="decimal" aria-label={label} aria-invalid={invalid} title={invalid ? 'Enter a valid number.' : undefined} value={text} placeholder={nullable ? '—' : '1'} onChange={event => { setText(event.target.value); setInvalid(false); }} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter') { event.currentTarget.blur(); } }} />;
}

function Pager({ page, count, onPage }: { page: number; count: number; onPage: (page: number) => void }): React.ReactElement {
    const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
    return <div className="pies-pagination"><span>{count ? `${page * PAGE_SIZE + 1}–${Math.min(count, (page + 1) * PAGE_SIZE)} of ${count.toLocaleString()}` : '0 items'}</span><span><button className="pies-icon-button" aria-label="Previous page" disabled={page === 0} onClick={() => onPage(page - 1)}><i className="codicon codicon-chevron-left" /></button><span>{page + 1} / {pages}</span><button className="pies-icon-button" aria-label="Next page" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)}><i className="codicon codicon-chevron-right" /></button></span></div>;
}

function Variables({ state, reveal }: { state: PiesState; reveal: (diagnostic: Diagnostic) => void }): React.ReactElement {
    const [filter, setFilter] = React.useState('');
    const [page, setPage] = React.useState(0);
    // Keep the last variable list visible while checking an edit, so committing a
    // field does not unmount the next field just as the user tabs into it.
    const analysis = state.analysis?.uri === state.activeDocument?.uri ? state.analysis : undefined;
    const variables = (analysis?.variables || []).filter(variable => variable.name.toLowerCase().includes(filter.toLowerCase()));
    const safePage = Math.min(page, Math.max(0, Math.ceil(variables.length / PAGE_SIZE) - 1));
    if (!analysis || (!analysis.variables.length && !analysis.parameters.length)) { return <Empty icon="symbol-variable" title={state.analyzing ? 'Reading your equations…' : 'Your variables will appear here.'} text="Unknowns are discovered as you type. Set initial guesses, limits, and units before solving." />; }
    return <><div className="pies-section-heading"><div><h3>Variable setup</h3><p>Guide the solver with initial guesses and bounds.</p></div><span className="pies-count">{analysis.variables.length.toLocaleString()} unknowns</span></div>
        <div className="pies-filter"><i className="codicon codicon-search" aria-hidden="true" /><input aria-label="Filter variables" placeholder="Find a variable…" value={filter} onChange={event => { setFilter(event.target.value); setPage(0); }} /><span>{analysis.parameters.length} parameters</span></div>
        <div className="pies-table-wrap"><table className="pies-table variables"><thead><tr><th>Variable</th><th>Initial guess</th><th>Lower bound</th><th>Upper bound</th><th>Unit</th></tr></thead><tbody>{variables.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE).map(info => <VariableRow key={analysis.uri + ':' + info.name} state={state} variable={state.variable(info)} />)}</tbody></table></div>
        <Pager page={safePage} count={variables.length} onPage={setPage} />
        <Parameters state={state} filter={filter} reveal={reveal} />
        <p className="pies-note"><i className="codicon codicon-info" aria-hidden="true" />A balanced equation count is a structural check. Solving also checks residuals and convergence.</p>
    </>;
}

function Parameters({ state, filter, reveal }: { state: PiesState; filter: string; reveal: (diagnostic: Diagnostic) => void }): React.ReactElement | null {
    const [page, setPage] = React.useState(0);
    const all = state.analysis?.parameters || [];
    if (!all.length) { return null; }
    const parameters = all.filter(parameter => parameter.name.toLowerCase().includes(filter.toLowerCase()));
    const safePage = Math.min(page, Math.max(0, Math.ceil(parameters.length / PAGE_SIZE) - 1));
    return <details className="pies-parameters"><summary><span>Parameters</span><span>{parameters.length.toLocaleString()}</span></summary><p>Defined values and sweeps. Select an expression to edit it in the worksheet.</p><div className="pies-table-wrap"><table className="pies-table"><thead><tr><th>Parameter</th><th>Expression</th></tr></thead><tbody>{parameters.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE).map(parameter => <tr key={parameter.name}><td className="pies-symbol">{parameter.name}</td><td><button className="pies-expression" onClick={() => reveal({ range: parameter.range, severity: 'information', message: parameter.expression })}>{parameter.expression}</button></td></tr>)}</tbody></table></div><Pager page={safePage} count={parameters.length} onPage={setPage} /></details>;
}

function VariableRow({ state, variable }: { state: PiesState; variable: VariableInfo }): React.ReactElement {
    return <tr><td className="pies-symbol">{variable.name}</td><td><NumberField value={variable.initial} label={`${variable.name} initial guess`} onCommit={value => { if (value !== null) { state.updateVariable(variable.name, { initial: value }); } }} /></td><td><NumberField value={variable.lower} nullable label={`${variable.name} lower bound`} onCommit={value => state.updateVariable(variable.name, { lower: value })} /></td><td><NumberField value={variable.upper} nullable label={`${variable.name} upper bound`} onCommit={value => state.updateVariable(variable.name, { upper: value })} /></td><td><input key={variable.unit || ''} aria-label={`${variable.name} unit`} defaultValue={variable.unit || ''} placeholder="—" onBlur={event => { if (event.target.value !== (variable.unit || '')) { state.updateVariable(variable.name, { unit: event.target.value }); } }} /></td></tr>;
}

function Results({ state }: { state: PiesState }): React.ReactElement {
    const [page, setPage] = React.useState(0);
    const [row, setRow] = React.useState(0);
    const [filter, setFilter] = React.useState('');
    const entry = state.currentResult;
    if (!entry) { return <Empty icon={state.busy === 'solve' ? 'loading' : 'table'} title={state.busy === 'solve' ? 'Solving your system…' : 'A solution starts here.'} text={state.busy === 'solve' ? 'You can keep editing while the calculation runs. Stop it at any time.' : 'Solve your equations to inspect values, compare runs, and export the complete result table.'} />; }
    const result = entry.result;
    const names = result.columns.filter(name => name.toLowerCase().includes(filter.toLowerCase()));
    const safePage = Math.min(page, Math.max(0, Math.ceil(names.length / PAGE_SIZE) - 1));
    const safeRow = Math.min(row, Math.max(0, result.rows.length - 1));
    const values = result.rows[safeRow] || {};
    return <><div className="pies-section-heading"><div><h3>Solution history</h3><p>Keep useful runs as you explore the system.</p></div><span className={'pies-badge ' + (result.success ? 'success' : 'warning')}>{result.success ? 'Converged' : 'Review result'}</span></div>
        <div className="pies-result-toolbar"><select aria-label="Select a result run" value={entry.id} onChange={event => { state.selectResult(event.target.value); setPage(0); setRow(0); }}>{state.history.map(item => <option key={item.id} value={item.id}>{item.name} · {new Date(item.created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</option>)}</select><button className="pies-icon-button" title="Delete this run" aria-label="Delete this run" onClick={() => state.deleteResult(entry.id)}><i className="codicon codicon-trash" /></button><span className="pies-spacer" /><button className="pies-button" onClick={() => state.exportCsv()}><i className="codicon codicon-export" aria-hidden="true" />CSV</button></div>
        <div className="pies-run-name"><input key={entry.id + entry.name} aria-label="Result run name" defaultValue={entry.name} onBlur={event => state.renameResult(entry.id, event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.currentTarget.blur(); } }} /><span>{new Date(entry.created).toLocaleDateString()}</span></div>
        {state.resultsStale && <div className="pies-message warning"><i className="codicon codicon-history" aria-hidden="true" />Saved result: the active equations or settings have changed.</div>}
        <div className="pies-result-metrics"><div><span>Residual norm</span><strong>{format(result.residualNorm)}</strong></div><div><span>Elapsed</span><strong>{result.elapsedMs < 1000 ? `${Math.round(result.elapsedMs)} ms` : `${(result.elapsedMs / 1000).toFixed(2)} s`}</strong></div><div><span>Solutions</span><strong>{result.rows.length.toLocaleString()}</strong></div></div>
        <p className="pies-result-message">{result.message}</p>
        <div className="pies-filter"><i className="codicon codicon-search" aria-hidden="true" /><input placeholder="Find a result…" aria-label="Filter results" value={filter} onChange={event => { setFilter(event.target.value); setPage(0); }} />{result.rows.length > 1 && <label className="pies-row-picker">Solution <input type="number" min={1} max={result.rows.length} value={safeRow + 1} onChange={event => setRow(Math.max(0, Math.min(result.rows.length - 1, Number(event.target.value) - 1 || 0)))} /> / {result.rows.length}</label>}</div>
        <div className="pies-table-wrap"><table className="pies-table results"><thead><tr><th>Variable</th><th>Value</th></tr></thead><tbody>{names.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE).map(name => <tr key={name}><td className="pies-symbol">{name}</td><td title={String(values[name] ?? '')}>{format(values[name])}</td></tr>)}</tbody></table></div>
        <Pager page={safePage} count={names.length} onPage={setPage} />
        <button className="pies-button" disabled={!state.analysisCurrent || !result.rows.length} onClick={() => state.reuseGuesses(safeRow)}><i className="codicon codicon-arrow-swap" aria-hidden="true" />Use this solution as initial guesses</button>
    </>;
}

function VariablePicker({ label, columns, value, onChange, allowIndex = false }: { label: string; columns: string[]; value: string; onChange: (value: string) => void; allowIndex?: boolean }): React.ReactElement {
    const [search, setSearch] = React.useState('');
    const choices = columns.filter(name => name.toLowerCase().includes(search.toLowerCase())).slice(0, 80);
    if (value && !choices.includes(value)) { choices.unshift(value); }
    return <label className="pies-variable-picker">{label}<input aria-label={`Search ${label} variables`} placeholder="Filter variables…" value={search} onChange={event => setSearch(event.target.value)} /><select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>{allowIndex && <option value="">Solution index</option>}{choices.map(name => <option key={name} value={name}>{name}</option>)}</select></label>;
}

function Plot({ state }: { state: PiesState }): React.ReactElement {
    const [xName, setXName] = React.useState('');
    const [yName, setYName] = React.useState('');
    const entry = state.currentResult;
    if (!entry || !entry.result.rows.length) { return <Empty icon="graph-line" title="See the shape of your results." text="Solve a system with a parameter sweep to plot one variable against another." />; }
    const columns = entry.result.columns.filter(column => entry.result.rows.some(row => typeof row[column] === 'number'));
    const y = columns.includes(yName) ? yName : columns[0];
    const x = columns.includes(xName) ? xName : '';
    if (!y) { return <Empty icon="graph-line" title="No numeric values to plot." text="Select a result containing numeric variables." />; }
    const raw = entry.result.rows.map((row, index) => ({ x: x ? Number(row[x]) : index + 1, y: Number(row[y]), index })).filter(point => Number.isFinite(point.x) && Number.isFinite(point.y));
    const stride = Math.max(1, Math.ceil(raw.length / 1500));
    const points = raw.filter((_, index) => index % stride === 0 || index === raw.length - 1);
    const extent = (values: number[]): [number, number] => { let min = Infinity; let max = -Infinity; for (const value of values) { min = Math.min(min, value); max = Math.max(max, value); } if (!Number.isFinite(min)) { return [0, 1]; } return min === max ? [min - Math.max(Math.abs(min) * .05, 1), max + Math.max(Math.abs(max) * .05, 1)] : [min, max]; };
    const [xmin, xmax] = extent(raw.map(point => point.x));
    const [ymin, ymax] = extent(raw.map(point => point.y));
    const sx = (value: number): number => 64 + (value - xmin) / (xmax - xmin) * 476;
    const sy = (value: number): number => 250 - (value - ymin) / (ymax - ymin) * 215;
    const path = points.map((point, index) => `${index ? 'L' : 'M'}${sx(point.x).toFixed(2)},${sy(point.y).toFixed(2)}`).join(' ');
    return <><div className="pies-section-heading"><div><h3>Plot explorer</h3><p>{entry.name} · {raw.length.toLocaleString()} numeric points</p></div>{state.resultsStale && <span className="pies-badge warning">Saved result</span>}</div><div className="pies-plot-controls"><VariablePicker label="Horizontal axis" columns={columns} value={x} onChange={setXName} allowIndex /><VariablePicker label="Vertical axis" columns={columns} value={y} onChange={setYName} /></div>
        <div className="pies-chart"><svg viewBox="0 0 580 305" role="img" aria-label={`${y} plotted against ${x || 'solution index'}`}>
            {Array.from({ length: 5 }, (_, index) => { const value = ymin + (ymax - ymin) * index / 4; return <g key={index}><line className="pies-grid-line" x1="64" x2="540" y1={sy(value)} y2={sy(value)} /><text x="55" y={sy(value) + 4} textAnchor="end">{format(value)}</text></g>; })}
            {Array.from({ length: 5 }, (_, index) => { const value = xmin + (xmax - xmin) * index / 4; return <text key={index} x={sx(value)} y="270" textAnchor="middle">{format(value)}</text>; })}
            <text x="64" y="18" className="pies-axis-label">{y}</text><text x="302" y="294" textAnchor="middle" className="pies-axis-label">{x || 'Solution index'}</text><path className="pies-plot-line" d={path} />
            {points.length <= 120 && points.map(point => <circle key={point.index} className="pies-plot-point" cx={sx(point.x)} cy={sy(point.y)} r="3.5"><title>{`${x || 'Solution'}: ${point.x}\n${y}: ${point.y}`}</title></circle>)}
        </svg></div>
        {raw.length === 1 && <p className="pies-note">This run has one solution. Add a parameter sweep to explore a curve.</p>}{stride > 1 && <p className="pies-note">Showing {points.length.toLocaleString()} sampled points. CSV export includes every result.</p>}
    </>;
}

function Structure({ state }: { state: PiesState }): React.ReactElement {
    const [filter, setFilter] = React.useState('');
    const [page, setPage] = React.useState(0);
    const analysis = state.analysisCurrent ? state.analysis : undefined;
    if (!analysis?.equations.length) { return <Empty icon="type-hierarchy-sub" title="Understand the connections." text="Your equation structure appears here, with the variables used by each equation." />; }
    const selected = analysis.equations.filter(equation => !filter || equation.text.toLowerCase().includes(filter.toLowerCase()) || equation.variables.some(name => name.toLowerCase().includes(filter.toLowerCase())));
    const safePage = Math.min(page, Math.max(0, Math.ceil(selected.length / 12) - 1));
    const equations = selected.slice(safePage * 12, safePage * 12 + 12);
    const variables = [...new Set(equations.flatMap(equation => equation.variables))].slice(0, 20);
    const height = Math.max(260, Math.max(equations.length, variables.length) * 29 + 40);
    const ey = (index: number): number => 36 + index * (height - 64) / Math.max(1, equations.length - 1);
    const vy = (index: number): number => 36 + index * (height - 64) / Math.max(1, variables.length - 1);
    return <><div className="pies-section-heading"><div><h3>Equation structure</h3><p>Which unknowns appear in each equation.</p></div><span className="pies-badge">{analysis.structural.matched.toLocaleString()} matched</span></div><div className="pies-filter"><i className="codicon codicon-search" aria-hidden="true" /><input aria-label="Find equations or variables" placeholder="Find an equation or variable…" value={filter} onChange={event => { setFilter(event.target.value); setPage(0); }} /></div>
        <div className="pies-structure-summary"><span><b>{analysis.structural.equations.toLocaleString()}</b> equations</span><span><b>{analysis.structural.unknowns.toLocaleString()}</b> unknowns</span><span>{analysis.structural.status.replace(/[_-]/g, ' ')}</span></div>
        <div className="pies-graph"><svg viewBox={`0 0 540 ${height}`} role="img" aria-label="Equation to variable dependency graph"><text x="24" y="15" className="pies-graph-label">EQUATIONS</text><text x="414" y="15" className="pies-graph-label">UNKNOWNS</text>{equations.flatMap((equation, index) => equation.variables.filter(name => variables.includes(name)).slice(0, 20).map(name => <path key={equation.id + ':' + name} d={`M 185 ${ey(index)} C 280 ${ey(index)}, 280 ${vy(variables.indexOf(name))}, 410 ${vy(variables.indexOf(name))}`} className="pies-graph-edge" />))}{equations.map((equation, index) => <g key={equation.id}><rect className="pies-equation-node" x="20" y={ey(index) - 12} width="165" height="24" rx="5" /><text x="29" y={ey(index) + 4}>{equation.text.length > 22 ? equation.text.slice(0, 21) + '…' : equation.text}</text><title>{equation.text}</title></g>)}{variables.map((name, index) => <g key={name}><rect className="pies-variable-node" x="410" y={vy(index) - 12} width="110" height="24" rx="5" /><text x="420" y={vy(index) + 4}>{name.length > 13 ? name.slice(0, 12) + '…' : name}</text><title>{name}</title></g>)}</svg></div>
        <div className="pies-pagination"><span>{selected.length ? `${safePage * 12 + 1}–${Math.min(selected.length, safePage * 12 + 12)} of ${selected.length.toLocaleString()} equations` : 'No matches'}</span><span><button className="pies-icon-button" aria-label="Previous equations" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}><i className="codicon codicon-chevron-left" /></button><button className="pies-icon-button" aria-label="Next equations" disabled={(safePage + 1) * 12 >= selected.length} onClick={() => setPage(safePage + 1)}><i className="codicon codicon-chevron-right" /></button></span></div>
        <p className="pies-note">Each view shows up to 12 equations and 20 connected unknowns. Matching describes structure; it does not prove a unique numerical solution.</p>
    </>;
}

function Python({ state }: { state: PiesState }): React.ReactElement {
    const [panel, setPanel] = React.useState<'namespace' | 'script'>('namespace');
    const [namespace, setNamespace] = React.useState(state.namespaceCode);
    const [script, setScript] = React.useState(state.scriptCode);
    return <><div className="pies-section-heading"><div><h3>Python workspace</h3><p>Extend your equations with functions and calculations.</p></div></div><div className="pies-segmented"><button className={panel === 'namespace' ? 'active' : ''} onClick={() => setPanel('namespace')}>Equation namespace</button><button className={panel === 'script' ? 'active' : ''} onClick={() => setPanel('script')}>Script</button></div>
        <p className="pies-python-description">{panel === 'namespace' ? 'Define functions and constants for use in your equations. Apply changes before solving.' : <>Read solved values with <code>Results.rows</code> and <code>Results.columns</code>. Adjust guesses, bounds, and units through <code>EqSys.variables</code>. Output appears below.</>}</p>
        <textarea className="pies-code" spellCheck={false} aria-label={panel === 'namespace' ? 'Python namespace code' : 'Python script code'} value={panel === 'namespace' ? namespace : script} onChange={event => { if (panel === 'namespace') { setNamespace(event.target.value); state.setNamespaceCode(event.target.value); } else { setScript(event.target.value); state.setScriptCode(event.target.value); } }} onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void (panel === 'namespace' ? state.updateNamespace() : state.runScript()); } }} />
        <div className="pies-python-actions"><button className="pies-button primary" disabled={!!state.busy} onClick={() => { void (panel === 'namespace' ? state.updateNamespace() : state.runScript()); }}><i className="codicon codicon-play" aria-hidden="true" />{panel === 'namespace' ? 'Apply namespace' : 'Run script'}</button><span>Ctrl / ⌘ + Enter</span></div>
        {state.symbols.length > 0 && <div className="pies-symbol-list"><span className="pies-eyebrow">AVAILABLE SYMBOLS</span><div>{state.symbols.slice(0, 40).map(symbol => <span key={symbol.name} title={symbol.signature || symbol.kind}>{symbol.name}</span>)}{state.symbols.length > 40 && <span>+{state.symbols.length - 40} more</span>}</div></div>}
        <div className="pies-output"><div><span>OUTPUT</span><i className="codicon codicon-terminal" aria-hidden="true" /></div><pre aria-live="polite">{state.output || 'Output from your calculations will appear here.'}</pre></div>
    </>;
}
