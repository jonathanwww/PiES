import * as React from '@theia/core/shared/react';
import { PiesState, ResultEntry } from './pies-state';
import { ResultPage, ResultSort, resultChosenColumns, resultPage, resultRowOrder, reusableResultValues } from './pies-results-model';
import '../../style/pies-results.css';

const COLUMN_CHOOSER_SIZE = 40;
const valueFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 12 });
function displayValue(value: number | string | undefined): string {
    if (value === undefined) { return '—'; }
    if (typeof value !== 'number' || !Number.isFinite(value)) { return String(value); }
    const magnitude = Math.abs(value);
    return magnitude > 0 && (magnitude < 1e-6 || magnitude >= 1e12) ? value.toExponential(5) : valueFormat.format(value);
}

/** A bounded, bidirectionally paginated table; even 5,000 columns create at most 12 visible cells per row. */
export function ResultsPanel({ state }: { state: PiesState }): React.ReactElement {
    const [, refresh] = React.useReducer((value: number) => value + 1, 0);
    React.useEffect(() => { const listener = state.onDidChange(() => refresh()); return () => listener.dispose(); }, [state]);
    const entry = state.currentResult;
    if (!entry) {
        return <div className="pies-results-panel"><div className="pies-results-empty">
            <i className={'codicon codicon-' + (state.busy === 'solve' ? 'loading pies-spin' : 'table')} aria-hidden="true" />
            <h3>{state.busy === 'solve' ? 'Solving your system…' : 'Your solutions appear here'}</h3>
            <p>{state.busy === 'solve' ? 'Keep editing while the calculation runs, or use Stop in the bottom bar.' : 'Solve a worksheet to compare named runs, inspect every solution, and export values.'}</p>
            {state.error && <p className="pies-results-error" role="alert">{state.error}</p>}
        </div></div>;
    }
    return <RunResults key={entry.id} state={state} entry={entry} />;
}

function RunResults({ state, entry }: { state: PiesState; entry: ResultEntry }): React.ReactElement {
    const result = entry.result;
    const [name, setName] = React.useState(entry.name);
    const [selectedColumns, setSelectedColumns] = React.useState(() => new Set(result.columns));
    const [filter, setFilter] = React.useState('');
    const [chooserPage, setChooserPage] = React.useState(0);
    const [rowPage, setRowPage] = React.useState(0);
    const [columnPage, setColumnPage] = React.useState(0);
    const [rowSize, setRowSize] = React.useState(25);
    const [columnSize, setColumnSize] = React.useState(8);
    const [sort, setSort] = React.useState<ResultSort>();
    const [selection, setSelection] = React.useState<{ result: typeof result; row: number }>();
    const [feedback, setFeedback] = React.useState('');
    const radioName = React.useId();
    const chooserId = React.useId();

    React.useEffect(() => setName(entry.name), [entry.name]);
    React.useEffect(() => {
        // Script-driven replacements can reuse a run ID. Do not reuse a row selection across snapshots.
        setSelection(undefined); setRowPage(0); setColumnPage(0); setSort(undefined); setFeedback('');
        setSelectedColumns(new Set(result.columns));
    }, [result]);

    const chosen = React.useMemo(() => resultChosenColumns(result.columns, selectedColumns), [result.columns, selectedColumns]);
    const matching = React.useMemo(() => {
        const query = filter.trim().toLocaleLowerCase();
        return result.columns.filter(column => column.toLocaleLowerCase().includes(query));
    }, [result.columns, filter]);
    const orderedRows = React.useMemo(() => resultRowOrder(result.rows, sort), [result.rows, sort]);
    const rows = resultPage(result.rows.length, rowPage, rowSize);
    const columns = resultPage(chosen.length, columnPage, columnSize);
    const choices = resultPage(matching.length, chooserPage, COLUMN_CHOOSER_SIZE);
    const visibleColumns = chosen.slice(columns.start, columns.end);
    const selectedRow = selection?.result === result && result.rows[selection.row] ? selection.row : undefined;
    const rowValues = selectedRow === undefined ? undefined : result.rows[selectedRow];
    const reusable = React.useMemo(() => reusableResultValues(rowValues, state.analysis?.variables || []), [rowValues, state.analysis]);
    const sameDocument = state.activeDocument?.uri === result.uri;
    const scriptBusy = state.busy === 'script';
    const reuseDisabledReason = selectedRow === undefined ? 'Select one solution in the table.'
        : !sameDocument ? 'Open this run’s worksheet before reusing its values.'
            : !state.analysisCurrent ? 'Wait for the current worksheet to finish checking.'
                : state.busy ? 'Wait for the current calculation to finish.'
                    : !reusable ? 'This solution has no finite values matching the current variables.' : '';

    function chooseColumns(names: readonly string[], include: boolean): void {
        setSelectedColumns(previous => {
            const next = new Set(previous);
            for (const column of names) { if (include) { next.add(column); } else { next.delete(column); } }
            return next;
        });
        setColumnPage(0);
    }
    function sortBy(column: string): void {
        setSort(current => current?.column !== column ? { column, direction: 'ascending' }
            : current.direction === 'ascending' ? { column, direction: 'descending' } : undefined);
        setRowPage(0);
    }
    function commitName(value: string): void {
        if (scriptBusy) { setName(entry.name); return; }
        const next = value.trim();
        if (next && next !== entry.name) { state.renameResult(entry.id, next); }
        // A duplicate name can be rejected by shared state; keep the input truthful.
        setName(state.history.find(item => item.id === entry.id)?.name || entry.name);
    }

    return <section className="pies-results-panel" aria-label="Results table">
        <div className="pies-results-heading"><div><h3>Solution history</h3><p>Rows are solutions; columns are variables and parameters.</p></div>
            <span className={'pies-badge ' + (result.success ? 'success' : 'warning')}>{result.success ? 'Converged' : 'Review result'}</span>
        </div>
        <div className="pies-results-run-controls">
            <label>Saved run<select value={entry.id} aria-label="Select result run" onChange={event => state.selectResult(event.target.value)}>
                {state.history.map(item => <option key={item.id} value={item.id}>{item.name} · {new Date(item.created).toLocaleString()}</option>)}
            </select></label>
            <button className="pies-button danger" disabled={scriptBusy} title={scriptBusy ? 'A running script can change result history.' : 'Delete the selected result run'} onClick={() => state.deleteResult(entry.id)}><i className="codicon codicon-trash" aria-hidden="true" />Delete run</button>
        </div>
        <label className="pies-results-name">Run name<input aria-label="Result run name" value={name} disabled={scriptBusy} onChange={event => setName(event.target.value)} onBlur={event => commitName(event.currentTarget.value)}
            onKeyDown={event => {
                if (event.key === 'Enter') { event.currentTarget.blur(); }
                if (event.key === 'Escape') { event.currentTarget.value = entry.name; setName(entry.name); event.currentTarget.blur(); }
            }} /></label>
        {state.resultsStale && <p className="pies-results-notice"><i className="codicon codicon-history" aria-hidden="true" />{sameDocument ? 'Saved result: equations or settings have changed since this run.' : 'Saved result from a different worksheet.'}</p>}
        <dl className="pies-results-metrics">
            <div><dt>Solutions</dt><dd>{result.rows.length.toLocaleString()}</dd></div>
            <div><dt>Columns</dt><dd>{result.columns.length.toLocaleString()}</dd></div>
            <div><dt>Residual norm</dt><dd title={String(result.residualNorm)}>{displayValue(result.residualNorm)}</dd></div>
            <div><dt>Elapsed</dt><dd>{result.elapsedMs < 1000 ? `${Math.round(result.elapsedMs)} ms` : `${(result.elapsedMs / 1000).toFixed(2)} s`}</dd></div>
        </dl>
        <p className={'pies-results-message ' + (!result.success ? 'pies-results-error' : '')} role={!result.success ? 'status' : undefined}>{result.message}</p>

        <details className="pies-results-columns">
            <summary>Choose columns <span>{chosen.length.toLocaleString()} of {result.columns.length.toLocaleString()} selected</span></summary>
            <label className="pies-results-search" htmlFor={chooserId}><i className="codicon codicon-search" aria-hidden="true" /><input id={chooserId} placeholder="Find variables or parameters…" value={filter} onChange={event => { setFilter(event.target.value); setChooserPage(0); }} /></label>
            <div className="pies-results-column-actions">
                <button className="pies-button" onClick={() => chooseColumns(result.columns, true)} disabled={chosen.length === result.columns.length}>Select all</button>
                <button className="pies-button" onClick={() => chooseColumns(result.columns, false)} disabled={!chosen.length}>Clear all</button>
                {filter.trim() && <><button className="pies-button" disabled={!matching.length} onClick={() => chooseColumns(matching, true)}>Select matches</button><button className="pies-button" disabled={!matching.length} onClick={() => chooseColumns(matching, false)}>Clear matches</button></>}
            </div>
            {matching.length ? <div className="pies-results-column-list">{matching.slice(choices.start, choices.end).map(column => <label key={column} title={column}>
                <input type="checkbox" checked={selectedColumns.has(column)} onChange={event => chooseColumns([column], event.target.checked)} /><span>{column}</span>
            </label>)}</div> : <p className="pies-results-muted">No columns match “{filter}”.</p>}
            <PageControls label="Column choices" count={matching.length} page={choices} setPage={setChooserPage} />
        </details>

        <div className="pies-results-grid-controls">
            <PageControls label="Columns" count={chosen.length} page={columns} setPage={setColumnPage} />
            <label className="pies-results-size">Columns per page<select value={columnSize} onChange={event => { setColumnSize(Number(event.target.value)); setColumnPage(0); }}><option>4</option><option>8</option><option>12</option></select></label>
        </div>
        {sort && <p className="pies-results-sort-status">Sorted by <strong>{sort.column}</strong> ({sort.direction})<button className="pies-button subtle" onClick={() => { setSort(undefined); setRowPage(0); }}>Restore solution order</button></p>}
        {!result.rows.length ? <div className="pies-results-empty compact"><h3>No solution rows</h3><p>{result.success ? 'This run did not produce any rows.' : 'Review the solver message and worksheet, then solve again.'}</p></div>
            : !chosen.length ? <div className="pies-results-empty compact"><h3>No columns selected</h3><p>Select columns above to see their values.</p><button className="pies-button" onClick={() => chooseColumns(result.columns, true)} disabled={!result.columns.length}>Show all columns</button></div>
                : <div className="pies-results-table-scroll" tabIndex={0} aria-label="Scrollable solution values"><table className="pies-results-grid">
                    <caption className="pies-results-sr-only">{entry.name}. Solutions {rows.start + 1} to {rows.end} of {result.rows.length}; columns {columns.start + 1} to {columns.end} of {chosen.length} selected.</caption>
                    <thead><tr><th scope="col" className="pies-results-row-heading">Solution</th>{visibleColumns.map(column => <th key={column} scope="col" aria-sort={sort?.column === column ? sort.direction : 'none'}>
                        <button onClick={() => sortBy(column)} title={`Sort by ${column}; click again to reverse, then restore original order`}><span>{column}</span><i className={'codicon codicon-' + (sort?.column === column ? sort.direction === 'ascending' ? 'arrow-up' : 'arrow-down' : 'arrow-swap')} aria-hidden="true" /></button>
                    </th>)}</tr></thead>
                    <tbody>{orderedRows.slice(rows.start, rows.end).map(index => <tr key={index} className={selectedRow === index ? 'selected' : ''} onClick={() => { setSelection({ result, row: index }); setFeedback(''); }}>
                        <th scope="row" className="pies-results-row-heading"><label><input type="radio" name={radioName} checked={selectedRow === index} aria-label={`Select solution ${index + 1}`} onChange={() => { setSelection({ result, row: index }); setFeedback(''); }} /><span>{(index + 1).toLocaleString()}</span></label></th>
                        {visibleColumns.map(column => <td key={column} title={String(result.rows[index][column] ?? '')}>{displayValue(result.rows[index][column])}</td>)}
                    </tr>)}</tbody>
                </table></div>}
        <div className="pies-results-grid-controls">
            <PageControls label="Solutions" count={result.rows.length} page={rows} setPage={setRowPage} />
            <label className="pies-results-size">Rows per page<select value={rowSize} onChange={event => { setRowSize(Number(event.target.value)); setRowPage(0); }}><option>10</option><option>25</option><option>50</option></select></label>
        </div>
        <div className="pies-results-reuse">
            <div><strong>{selectedRow === undefined ? 'Select one solution' : `Solution ${(selectedRow + 1).toLocaleString()} selected`}</strong>
                <p>{reuseDisabledReason || `Copy ${reusable.toLocaleString()} matching variable ${reusable === 1 ? 'value' : 'values'} into this worksheet’s initial guesses.`}</p></div>
            <button className="pies-button" disabled={!!reuseDisabledReason} title={reuseDisabledReason || undefined} onClick={() => {
                // Recheck source identity at the action boundary as scripts may replace history.
                if (state.currentResult?.result !== result || selectedRow === undefined || state.activeDocument?.uri !== result.uri || !state.analysisCurrent || state.busy) { return; }
                state.reuseGuesses(selectedRow); setFeedback(`Initial guesses updated from solution ${selectedRow + 1}.`);
            }}><i className="codicon codicon-arrow-swap" aria-hidden="true" />Use as initial guesses</button>
        </div>
        <div className="pies-results-exports">
            <button className="pies-button" disabled={!result.columns.length} onClick={() => state.exportCsv()}><i className="codicon codicon-export" aria-hidden="true" />Export all CSV</button>
            <button className="pies-button" disabled={!chosen.length} onClick={() => state.exportCsv(chosen)}>Export chosen columns CSV</button>
            <span>Exports include every solution in original order.</span>
        </div>
        <p className="pies-results-feedback" role="status" aria-live="polite">{feedback}</p>
    </section>;
}

function PageControls({ label, count, page, setPage }: { label: string; count: number; page: ResultPage; setPage: (value: number) => void }): React.ReactElement {
    return <div className="pies-results-pages" aria-label={`${label} pagination`}>
        <span>{label} {count ? `${(page.start + 1).toLocaleString()}–${page.end.toLocaleString()}` : '0'} of {count.toLocaleString()}</span>
        <div><button className="pies-icon-button" aria-label={`Previous ${label.toLowerCase()} page`} disabled={page.page === 0} onClick={() => setPage(page.page - 1)}><i className="codicon codicon-chevron-left" aria-hidden="true" /></button>
            <label>Page <input type="number" min={1} max={page.pages} value={page.page + 1} aria-label={`${label} page`} onChange={event => { if (event.target.value !== '') { setPage(Math.max(0, Math.min(page.pages - 1, Number(event.target.value) - 1))); } }} /> / {page.pages.toLocaleString()}</label>
            <button className="pies-icon-button" aria-label={`Next ${label.toLowerCase()} page`} disabled={page.page >= page.pages - 1} onClick={() => setPage(page.page + 1)}><i className="codicon codicon-chevron-right" aria-hidden="true" /></button></div>
    </div>;
}
