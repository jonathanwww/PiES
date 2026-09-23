import * as React from '@theia/core/shared/react';
import type { PiesModuleApi, Immutable, ResultEntry } from './module-sdk/api';
import { usePiesSnapshot } from './module-sdk/react';
import type { ResultPage as DatasetPage } from '../common/pies-protocol';
import { ResultPage, ResultSort, resultChosenColumns, resultPage } from './pies-results-model';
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
export function ResultsPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const results = usePiesSnapshot(api.results);
    const jobs = usePiesSnapshot(api.jobs);
    const entry = results.current;
    if (!entry) {
        return <div className="pies-results-panel"><div className="pies-results-empty">
            <i className={'codicon codicon-' + (jobs.busy === 'solve' ? 'loading pies-spin' : 'table')} aria-hidden="true" />
            <h3>{jobs.busy === 'solve' ? 'Solving your system…' : 'Your solutions appear here'}</h3>
            <p>{jobs.busy === 'solve' ? 'Keep editing while the calculation runs, or use Stop in the bottom bar.' : 'Solve a worksheet to compare named runs, inspect every solution, and export values.'}</p>
            {jobs.error && <p className="pies-results-error" role="alert">{jobs.error}</p>}
        </div></div>;
    }
    return <RunResults key={entry.id} api={api} entry={entry} />;
}

function RunResults({ api, entry }: { api: PiesModuleApi; entry: Immutable<ResultEntry> }): React.ReactElement {
    const results = usePiesSnapshot(api.results);
    const jobs = usePiesSnapshot(api.jobs);
    const checked = usePiesSnapshot(api.analysis);
    const document = usePiesSnapshot(api.documents);
    const result = entry.result;
    const rowCount = result.rowCount ?? result.rows.length;
    const live = jobs.busy === 'solve' && !!result.datasetId && jobs.progress?.datasetId === result.datasetId;
    const elapsedMs = live ? jobs.progress?.elapsedMs ?? result.elapsedMs ?? 0 : result.elapsedMs ?? 0;
    const liveMessage = live ? `Solving${jobs.progress?.totalRuns ? ` · run ${jobs.progress.run || 0} of ${jobs.progress.totalRuns}` : ''}${jobs.progress?.totalBlocks ? ` · block ${jobs.progress.block || 0} of ${jobs.progress.totalBlocks}` : ''}. Completed solutions appear below.` : '';
    const [name, setName] = React.useState(entry.name);
    const [selectedColumns, setSelectedColumns] = React.useState(() => new Set(api.results.columns(entry.id)));
    const [filter, setFilter] = React.useState('');
    const [chooserPage, setChooserPage] = React.useState(0);
    const [rowPage, setRowPage] = React.useState(0);
    const [columnPage, setColumnPage] = React.useState(0);
    const [rowSize, setRowSize] = React.useState(25);
    const [columnSize, setColumnSize] = React.useState(8);
    const [sort, setSort] = React.useState<ResultSort>();
    const [selectedRow, setSelection] = React.useState<number>();
    const [loaded, setLoaded] = React.useState<{ key: string; page: Immutable<DatasetPage> }>();
    const [pageError, setPageError] = React.useState('');
    const [feedback, setFeedback] = React.useState('');
    const radioName = React.useId();
    const chooserId = React.useId();
    const savedColumns = React.useMemo(() => api.results.columns(entry.id), [api, entry.id, results]);
    const savedColumnsKey = JSON.stringify(savedColumns);

    React.useEffect(() => setName(entry.name), [entry.name]);
    React.useEffect(() => setSelectedColumns(new Set(savedColumns)), [savedColumnsKey]);
    React.useEffect(() => {
        // Script-driven replacements can reuse a run ID. Do not reuse a row selection across snapshots.
        setSelection(undefined); setRowPage(0); setColumnPage(0); setSort(undefined); setFeedback('');
        setSelectedColumns(new Set(api.results.columns(entry.id)));
    }, [api, entry.id, result.datasetId]);

    const chosen = React.useMemo(() => resultChosenColumns(result.columns, selectedColumns), [result.columns, selectedColumns]);
    const matching = React.useMemo(() => {
        const query = filter.trim().toLocaleLowerCase();
        return result.columns.filter(column => column.toLocaleLowerCase().includes(query));
    }, [result.columns, filter]);
    const rows = resultPage(rowCount, rowPage, rowSize);
    const columns = resultPage(chosen.length, columnPage, columnSize);
    const choices = resultPage(matching.length, chooserPage, COLUMN_CHOOSER_SIZE);
    const visibleColumns = chosen.slice(columns.start, columns.end);
    const sameDocument = document.active?.uri === result.uri;
    const historyBusy = !!jobs.busy;
    const columnNames = React.useMemo(() => new Set(result.columns), [result.columns]);
    const matchingVariables = React.useMemo(() => checked.value?.variables.filter(variable => columnNames.has(variable.name)).length || 0, [checked.value, columnNames]);
    const reuseDisabledReason = selectedRow === undefined ? 'Select one solution in the table.'
        : !sameDocument ? 'Open this run’s worksheet before reusing its values.'
            : !checked.current ? 'Wait for the current worksheet to finish checking.'
                : jobs.busy ? 'Wait for the current calculation to finish.'
                    : !matchingVariables ? 'This solution has no columns matching the current variables.' : '';
    const queryKey = JSON.stringify([result.datasetId, results.revision, rows.start, rowSize, visibleColumns, sort, rowCount]);
    React.useEffect(() => {
        let cancelled = false;
        setPageError('');
        if (result.datasetId && visibleColumns.length && rowCount) {
            void api.results.page(result.datasetId, { offset: rows.start, limit: rowSize, columns: visibleColumns, sort }).then(page => {
                if (!cancelled) { setLoaded({ key: queryKey, page }); }
            }).catch(error => { if (!cancelled) { setPageError(error instanceof Error ? error.message : String(error)); } });
        }
        return () => { cancelled = true; };
    }, [api, queryKey]);
    const pageData = loaded?.key === queryKey ? loaded.page : undefined;
    // A bounded initial preview keeps a freshly completed run readable while its page loads.
    const preview = !sort && rows.start === 0 ? result.rows.slice(0, rowSize) : [];
    const shownRows = pageData?.rows || preview;
    const shownIndices = pageData?.indices || preview.map((_, index) => index);
    const act = (operation: Promise<void>, success = ''): void => {
        void operation.then(() => setFeedback(success)).catch(error => setFeedback(error instanceof Error ? error.message : String(error)));
    };

    function chooseColumns(names: readonly string[], include: boolean): void {
        const next = new Set(selectedColumns);
        for (const column of names) { if (include) { next.add(column); } else { next.delete(column); } }
        setSelectedColumns(next);
        act(api.results.setColumns(entry.id, resultChosenColumns(result.columns, next)));
        setColumnPage(0);
    }
    function sortBy(column: string): void {
        setSort(current => current?.column !== column ? { column, direction: 'ascending' }
            : current.direction === 'ascending' ? { column, direction: 'descending' } : undefined);
        setRowPage(0);
    }
    function commitName(value: string): void {
        if (historyBusy) { setName(entry.name); return; }
        const next = value.trim();
        if (next && next !== entry.name) {
            act(api.results.rename(entry.id, next).then(() => { setName(api.results.snapshot().entries.find(item => item.id === entry.id)?.name || entry.name); }));
        }
        else { setName(entry.name); }
    }

    return <section className="pies-results-panel" aria-label="Results table">
        <div className="pies-results-heading"><div><h3>Solution history</h3><p>Rows are solutions; columns are variables and parameters.</p></div>
            <span className={'pies-badge ' + (result.success ? 'success' : 'warning')}>{live ? 'Solving…' : result.success ? 'Converged' : 'Review result'}</span>
        </div>
        <div className="pies-results-run-controls">
            <label>Saved run<select value={entry.id} aria-label="Select result run" onChange={event => api.results.select(event.target.value)}>
                {results.entries.map(item => <option key={item.id} value={item.id}>{item.name} · {new Date(item.created).toLocaleString()}</option>)}
            </select></label>
            <button className="pies-button danger" disabled={historyBusy} title={historyBusy ? 'Wait for the current operation to finish.' : 'Delete the selected result run'} onClick={() => act(api.results.delete(entry.id))}><i className="codicon codicon-trash" aria-hidden="true" />Delete run</button>
        </div>
        <label className="pies-results-name">Run name<input aria-label="Result run name" value={name} disabled={historyBusy} onChange={event => setName(event.target.value)} onBlur={event => commitName(event.currentTarget.value)}
            onKeyDown={event => {
                if (event.key === 'Enter') { event.currentTarget.blur(); }
                if (event.key === 'Escape') { event.currentTarget.value = entry.name; setName(entry.name); event.currentTarget.blur(); }
            }} /></label>
        {results.stale && !live && <p className="pies-results-notice"><i className="codicon codicon-history" aria-hidden="true" />{sameDocument ? 'Saved result: equations or settings have changed since this run.' : 'Saved result from a different worksheet.'}</p>}
        <dl className="pies-results-metrics">
            <div><dt>Solutions</dt><dd>{rowCount.toLocaleString()}</dd></div>
            <div><dt>Columns</dt><dd>{result.columns.length.toLocaleString()}</dd></div>
            <div><dt>Residual norm</dt><dd title={String(result.residualNorm)}>{displayValue(result.residualNorm)}</dd></div>
            <div><dt>Elapsed</dt><dd>{elapsedMs < 1000 ? `${Math.round(elapsedMs)} ms` : `${(elapsedMs / 1000).toFixed(2)} s`}</dd></div>
        </dl>
        <p className={'pies-results-message ' + (!live && !result.success ? 'pies-results-error' : '')} role={!result.success ? 'status' : undefined}>{liveMessage || result.message}</p>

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
        {!rowCount ? <div className="pies-results-empty compact"><h3>No solution rows</h3><p>{result.success ? 'This run did not produce any rows.' : 'Review the solver message and worksheet, then solve again.'}</p></div>
            : !chosen.length ? <div className="pies-results-empty compact"><h3>No columns selected</h3><p>Select columns above to see their values.</p><button className="pies-button" onClick={() => chooseColumns(result.columns, true)} disabled={!result.columns.length}>Show all columns</button></div>
                : <div className="pies-results-table-scroll" tabIndex={0} aria-label="Scrollable solution values"><table className="pies-results-grid">
                    <caption className="pies-results-sr-only">{entry.name}. Solutions {rows.start + 1} to {rows.end} of {rowCount}; columns {columns.start + 1} to {columns.end} of {chosen.length} selected.</caption>
                    <thead><tr><th scope="col" className="pies-results-row-heading">Solution</th>{visibleColumns.map(column => <th key={column} scope="col" aria-sort={sort?.column === column ? sort.direction : 'none'}>
                        <button onClick={() => sortBy(column)} title={`Sort by ${column}; click again to reverse, then restore original order`}><span>{column}</span><i className={'codicon codicon-' + (sort?.column === column ? sort.direction === 'ascending' ? 'arrow-up' : 'arrow-down' : 'arrow-swap')} aria-hidden="true" /></button>
                    </th>)}</tr></thead>
                    <tbody>{shownRows.map((row, pageIndex) => { const index = shownIndices[pageIndex]; return <tr key={index} className={selectedRow === index ? 'selected' : ''} onClick={() => { setSelection(index); setFeedback(''); }}>
                        <th scope="row" className="pies-results-row-heading"><label><input type="radio" name={radioName} checked={selectedRow === index} aria-label={`Select solution ${index + 1}`} onChange={() => { setSelection(index); setFeedback(''); }} /><span>{(index + 1).toLocaleString()}</span></label></th>
                        {visibleColumns.map(column => <td key={column} title={String(row[column] ?? '')}>{displayValue(row[column])}</td>)}
                    </tr>; })}</tbody>
                </table>{!shownRows.length && <p className="pies-results-muted" role="status">{pageError || 'Loading result page…'}</p>}</div>}
        <div className="pies-results-grid-controls">
            <PageControls label="Solutions" count={rowCount} page={rows} setPage={setRowPage} />
            <label className="pies-results-size">Rows per page<select value={rowSize} onChange={event => { setRowSize(Number(event.target.value)); setRowPage(0); }}><option>10</option><option>25</option><option>50</option></select></label>
        </div>
        <div className="pies-results-reuse">
            <div><strong>{selectedRow === undefined ? 'Select one solution' : `Solution ${(selectedRow + 1).toLocaleString()} selected`}</strong>
                <p>{reuseDisabledReason || 'Copy finite values matching this worksheet’s variables into its initial guesses.'}</p></div>
            <button className="pies-button" disabled={!!reuseDisabledReason} title={reuseDisabledReason || undefined} onClick={() => {
                const latest = api.results.snapshot().current;
                if (latest?.id !== entry.id || latest.result.datasetId !== result.datasetId || selectedRow === undefined || !document.active) { return; }
                act(api.results.reuse(entry.id, selectedRow, document.active), `Initial guesses updated from solution ${selectedRow + 1}.`);
            }}><i className="codicon codicon-arrow-swap" aria-hidden="true" />Use as initial guesses</button>
        </div>
        <div className="pies-results-exports">
            <button className="pies-button" disabled={historyBusy || !result.columns.length} onClick={() => act(api.results.export(entry.id))}><i className="codicon codicon-export" aria-hidden="true" />Export all CSV</button>
            <button className="pies-button" disabled={historyBusy || !chosen.length} onClick={() => act(api.results.export(entry.id, chosen))}>Export chosen columns CSV</button>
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
