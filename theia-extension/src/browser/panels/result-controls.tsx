import * as React from '@theia/core/shared/react';
import type { ResultPage } from '../pies-results-model';
import type { ResultRunController } from './use-result-run';

const valueFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 12 });
export function displayValue(value: number | string | undefined): string {
    if (value === undefined) {
        return '—';
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return String(value);
    }
    const magnitude = Math.abs(value);
    return magnitude > 0 && (magnitude < 1e-6 || magnitude >= 1e12)
        ? value.toExponential(5)
        : valueFormat.format(value);
}

/** Named-run controls, provenance and solve summary. */
export function ResultRunHeader({ model }: { model: ResultRunController }): React.ReactElement {
    const {
        api,
        entry,
        result,
        live,
        liveMessage,
        results,
        historyBusy,
        act,
        name,
        setName,
        commitName,
        sameDocument,
        rowCount,
        elapsedMs,
    } = model;
    return (
        <>
            <div className="pies-results-heading">
                <div>
                    <h3>Solution history</h3>
                    <p>Rows are solutions; columns are variables and parameters.</p>
                </div>
                <span className={'pies-badge ' + (result.success ? 'success' : 'warning')}>
                    {live ? 'Solving…' : result.success ? 'Converged' : 'Review result'}
                </span>
            </div>
            <div className="pies-results-run-controls">
                <label>
                    Saved run
                    <select
                        value={entry.id}
                        aria-label="Select result run"
                        onChange={(event) => api.results.select(event.target.value)}
                    >
                        {results.entries.map((item) => (
                            <option key={item.id} value={item.id}>
                                {item.name} · {new Date(item.created).toLocaleString()}
                            </option>
                        ))}
                    </select>
                </label>
                <button
                    className="pies-button danger"
                    disabled={historyBusy}
                    title={
                        historyBusy
                            ? 'Wait for the current operation to finish.'
                            : 'Delete the selected result run'
                    }
                    onClick={() => act(api.results.delete(entry.id))}
                >
                    <i className="codicon codicon-trash" aria-hidden="true" />
                    Delete run
                </button>
            </div>
            <label className="pies-results-name">
                Run name
                <input
                    aria-label="Result run name"
                    value={name}
                    disabled={historyBusy}
                    onChange={(event) => setName(event.target.value)}
                    onBlur={(event) => commitName(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.currentTarget.blur();
                        }
                        if (event.key === 'Escape') {
                            event.currentTarget.value = entry.name;
                            setName(entry.name);
                            event.currentTarget.blur();
                        }
                    }}
                />
            </label>
            {results.stale && !live && (
                <p className="pies-results-notice">
                    <i className="codicon codicon-history" aria-hidden="true" />
                    {sameDocument
                        ? 'Saved result: equations or settings have changed since this run.'
                        : 'Saved result from a different worksheet.'}
                </p>
            )}
            <dl className="pies-results-metrics">
                <div>
                    <dt>Solutions</dt>
                    <dd>{rowCount.toLocaleString()}</dd>
                </div>
                <div>
                    <dt>Columns</dt>
                    <dd>{result.columns.length.toLocaleString()}</dd>
                </div>
                <div>
                    <dt>Residual norm</dt>
                    <dd title={String(result.residualNorm)}>{displayValue(result.residualNorm)}</dd>
                </div>
                <div>
                    <dt>Elapsed</dt>
                    <dd>
                        {elapsedMs < 1000
                            ? `${Math.round(elapsedMs)} ms`
                            : `${(elapsedMs / 1000).toFixed(2)} s`}
                    </dd>
                </div>
            </dl>
            <p
                className={
                    'pies-results-message ' + (!live && !result.success ? 'pies-results-error' : '')
                }
                role={!result.success ? 'status' : undefined}
            >
                {liveMessage || result.message}
            </p>
        </>
    );
}

export function PageControls({
    label,
    count,
    page,
    setPage,
}: {
    label: string;
    count: number;
    page: ResultPage;
    setPage: (value: number) => void;
}): React.ReactElement {
    return (
        <div className="pies-results-pages" aria-label={`${label} pagination`}>
            <span>
                {label}{' '}
                {count ? `${(page.start + 1).toLocaleString()}–${page.end.toLocaleString()}` : '0'}{' '}
                of {count.toLocaleString()}
            </span>
            <div>
                <button
                    className="pies-icon-button"
                    aria-label={`Previous ${label.toLowerCase()} page`}
                    disabled={page.page === 0}
                    onClick={() => setPage(page.page - 1)}
                >
                    <i className="codicon codicon-chevron-left" aria-hidden="true" />
                </button>
                <label>
                    Page{' '}
                    <input
                        type="number"
                        min={1}
                        max={page.pages}
                        value={page.page + 1}
                        aria-label={`${label} page`}
                        onChange={(event) => {
                            if (event.target.value !== '') {
                                setPage(
                                    Math.max(
                                        0,
                                        Math.min(page.pages - 1, Number(event.target.value) - 1),
                                    ),
                                );
                            }
                        }}
                    />{' '}
                    / {page.pages.toLocaleString()}
                </label>
                <button
                    className="pies-icon-button"
                    aria-label={`Next ${label.toLowerCase()} page`}
                    disabled={page.page >= page.pages - 1}
                    onClick={() => setPage(page.page + 1)}
                >
                    <i className="codicon codicon-chevron-right" aria-hidden="true" />
                </button>
            </div>
        </div>
    );
}
