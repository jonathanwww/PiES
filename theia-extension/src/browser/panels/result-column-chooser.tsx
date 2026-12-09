import * as React from '@theia/core/shared/react';
import { PageControls } from './result-controls';
import type { ResultRunController } from './use-result-run';

/** The searchable chooser is itself paged so wide datasets stay cheap to render. */
export function ResultColumnChooser({ model }: { model: ResultRunController }): React.ReactElement {
    const {
        chosen,
        result,
        chooserId,
        filter,
        setFilter,
        setChooserPage,
        chooseColumns,
        matching,
        choices,
        selectedColumns,
    } = model;
    return (
        <details className="pies-results-columns">
            <summary>
                Choose columns{' '}
                <span>
                    {chosen.length.toLocaleString()} of {result.columns.length.toLocaleString()}{' '}
                    selected
                </span>
            </summary>
            <label className="pies-results-search" htmlFor={chooserId}>
                <i className="codicon codicon-search" aria-hidden="true" />
                <input
                    id={chooserId}
                    placeholder="Find variables or parameters…"
                    value={filter}
                    onChange={(event) => {
                        setFilter(event.target.value);
                        setChooserPage(0);
                    }}
                />
            </label>
            <div className="pies-results-column-actions">
                <button
                    className="pies-button"
                    onClick={() => chooseColumns(result.columns, true)}
                    disabled={chosen.length === result.columns.length}
                >
                    Select all
                </button>
                <button
                    className="pies-button"
                    onClick={() => chooseColumns(result.columns, false)}
                    disabled={!chosen.length}
                >
                    Clear all
                </button>
                {filter.trim() && (
                    <>
                        <button
                            className="pies-button"
                            disabled={!matching.length}
                            onClick={() => chooseColumns(matching, true)}
                        >
                            Select matches
                        </button>
                        <button
                            className="pies-button"
                            disabled={!matching.length}
                            onClick={() => chooseColumns(matching, false)}
                        >
                            Clear matches
                        </button>
                    </>
                )}
            </div>
            {matching.length ? (
                <div className="pies-results-column-list">
                    {matching.slice(choices.start, choices.end).map((column) => (
                        <label key={column} title={column}>
                            <input
                                type="checkbox"
                                checked={selectedColumns.has(column)}
                                onChange={(event) => chooseColumns([column], event.target.checked)}
                            />
                            <span>{column}</span>
                        </label>
                    ))}
                </div>
            ) : (
                <p className="pies-results-muted">No columns match “{filter}”.</p>
            )}
            <PageControls
                label="Column choices"
                count={matching.length}
                page={choices}
                setPage={setChooserPage}
            />
        </details>
    );
}
