import * as React from '@theia/core/shared/react';
import { PageControls, displayValue } from './result-controls';
import type { ResultRunController } from './use-result-run';

/** Displays a bounded window of cells while preserving original solution indices. */
export function ResultGrid({ model }: { model: ResultRunController }): React.ReactElement {
    const {
        chosen,
        columns,
        setColumnPage,
        columnSize,
        setColumnSize,
        sort,
        setSort,
        setRowPage,
        rowCount,
        result,
        chooseColumns,
        entry,
        rows,
        visibleColumns,
        sortBy,
        shownRows,
        shownIndices,
        shownOutcomes,
        selectedRow,
        setSelection,
        setFeedback,
        radioName,
        pageError,
        rowSize,
        setRowSize,
    } = model;
    return (
        <>
            <div className="pies-results-grid-controls">
                <PageControls
                    label="Columns"
                    count={chosen.length}
                    page={columns}
                    setPage={setColumnPage}
                />
                <label className="pies-results-size">
                    Columns per page
                    <select
                        value={columnSize}
                        onChange={(event) => {
                            setColumnSize(Number(event.target.value));
                            setColumnPage(0);
                        }}
                    >
                        <option>4</option>
                        <option>8</option>
                        <option>12</option>
                    </select>
                </label>
            </div>
            {sort && (
                <p className="pies-results-sort-status">
                    Sorted by <strong>{sort.column}</strong> ({sort.direction})
                    <button
                        className="pies-button subtle"
                        onClick={() => {
                            setSort(undefined);
                            setRowPage(0);
                        }}
                    >
                        Restore solution order
                    </button>
                </p>
            )}
            {!rowCount ? (
                <div className="pies-results-empty compact">
                    <h3>No solution rows</h3>
                    <p>
                        {result.success
                            ? 'This run did not produce any rows.'
                            : 'Review the solver message and worksheet, then solve again.'}
                    </p>
                </div>
            ) : !chosen.length ? (
                <div className="pies-results-empty compact">
                    <h3>No columns selected</h3>
                    <p>Select columns above to see their values.</p>
                    <button
                        className="pies-button"
                        onClick={() => chooseColumns(result.columns, true)}
                        disabled={!result.columns.length}
                    >
                        Show all columns
                    </button>
                </div>
            ) : (
                <div
                    className="pies-results-table-scroll"
                    tabIndex={0}
                    aria-label="Scrollable solution values"
                >
                    <table className="pies-results-grid">
                        <caption className="pies-results-sr-only">
                            {entry.name}. Solutions {rows.start + 1} to {rows.end} of {rowCount};
                            columns {columns.start + 1} to {columns.end} of {chosen.length}{' '}
                            selected.
                        </caption>
                        <thead>
                            <tr>
                                <th scope="col" className="pies-results-row-heading">
                                    Solution
                                </th>
                                {visibleColumns.map((column) => (
                                    <th
                                        key={column}
                                        scope="col"
                                        aria-sort={
                                            sort?.column === column ? sort.direction : 'none'
                                        }
                                    >
                                        <button
                                            onClick={() => sortBy(column)}
                                            title={`Sort by ${column}; click again to reverse, then restore original order`}
                                        >
                                            <span>{column}</span>
                                            <i
                                                className={
                                                    'codicon codicon-' +
                                                    (sort?.column === column
                                                        ? sort.direction === 'ascending'
                                                            ? 'arrow-up'
                                                            : 'arrow-down'
                                                        : 'arrow-swap')
                                                }
                                                aria-hidden="true"
                                            />
                                        </button>
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {shownRows.map((row, pageIndex) => {
                                const index = shownIndices[pageIndex];
                                const outcome = shownOutcomes[pageIndex];
                                return (
                                    <tr
                                        key={index}
                                        className={selectedRow === index ? 'selected' : ''}
                                        onClick={() => {
                                            setSelection(index);
                                            setFeedback('');
                                        }}
                                    >
                                        <th scope="row" className="pies-results-row-heading">
                                            <label>
                                                <input
                                                    type="radio"
                                                    name={radioName}
                                                    checked={selectedRow === index}
                                                    aria-label={`Select solution ${index + 1}`}
                                                    onChange={() => {
                                                        setSelection(index);
                                                        setFeedback('');
                                                    }}
                                                />
                                                <span>{(index + 1).toLocaleString()}</span>
                                                <span
                                                    className="pies-results-muted"
                                                    title={
                                                        outcome?.message ||
                                                        (outcome?.residualNorm !== undefined
                                                            ? `Residual: ${outcome.residualNorm}`
                                                            : 'Numerical validity has not been verified.')
                                                    }
                                                >
                                                    {outcome?.status === 'valid'
                                                        ? 'Valid'
                                                        : outcome?.status === 'failed'
                                                          ? 'Failed'
                                                          : 'Unverified'}
                                                </span>
                                            </label>
                                        </th>
                                        {visibleColumns.map((column) => (
                                            <td key={column} title={String(row[column] ?? '')}>
                                                {displayValue(row[column])}
                                            </td>
                                        ))}
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    {!shownRows.length && (
                        <p className="pies-results-muted" role="status">
                            {pageError || 'Loading result page…'}
                        </p>
                    )}
                </div>
            )}
            <div className="pies-results-grid-controls">
                <PageControls label="Solutions" count={rowCount} page={rows} setPage={setRowPage} />
                <label className="pies-results-size">
                    Rows per page
                    <select
                        value={rowSize}
                        onChange={(event) => {
                            setRowSize(Number(event.target.value));
                            setRowPage(0);
                        }}
                    >
                        <option>10</option>
                        <option>25</option>
                        <option>50</option>
                    </select>
                </label>
            </div>
        </>
    );
}
