import * as React from '@theia/core/shared/react';
import { SortField, fieldLabels, selectFilteredObjects } from './objects-model';
import type { ObjectsController } from './use-objects';

/** Search, sorting and selection operate on the complete collection, across pages. */
export function ObjectsControls({ model }: { model: ObjectsController }): React.ReactElement {
    const {
        query,
        kind,
        sort,
        columns,
        direction,
        filtered,
        selected,
        selectedVisible,
        allChecked,
        bulk,
        applying,
        setQuery,
        setPage,
        setSort,
        setDirection,
        setSelected,
        setBulk,
        setMessage,
    } = model;
    const checkbox = React.useRef<HTMLInputElement>(null);
    React.useEffect(() => {
        if (checkbox.current) {
            checkbox.current.indeterminate = selectedVisible > 0 && !allChecked;
        }
    }, [selectedVisible, allChecked]);
    return (
        <>
            <div className="pies-objects-tools">
                <label className="pies-objects-search">
                    <i className="codicon codicon-search" aria-hidden="true" />
                    <input
                        value={query}
                        placeholder="Search all attributes…"
                        aria-label={`Search ${kind} across all attributes`}
                        onChange={(event) => {
                            setQuery(event.target.value);
                            setPage(0);
                        }}
                    />
                    {query && (
                        <button
                            type="button"
                            aria-label="Clear search"
                            onClick={() => {
                                setQuery('');
                                setPage(0);
                            }}
                        >
                            <i className="codicon codicon-close" />
                        </button>
                    )}
                </label>
                <div className="pies-objects-sort">
                    <select
                        aria-label="Sort objects by"
                        value={sort}
                        onChange={(event) => {
                            setSort(event.target.value as SortField);
                            setPage(0);
                        }}
                    >
                        {columns.map((field) => (
                            <option key={field} value={field}>
                                {fieldLabels[field]}
                            </option>
                        ))}
                    </select>
                    <button
                        type="button"
                        aria-label={`Sort ${direction === 'ascending' ? 'descending' : 'ascending'}`}
                        title={`Currently ${direction}`}
                        onClick={() => {
                            setDirection(direction === 'ascending' ? 'descending' : 'ascending');
                            setPage(0);
                        }}
                    >
                        <i
                            className={`codicon codicon-arrow-${direction === 'ascending' ? 'up' : 'down'}`}
                        />
                    </button>
                </div>
            </div>
            <div className="pies-objects-selection">
                <label>
                    <input
                        ref={checkbox}
                        type="checkbox"
                        checked={allChecked}
                        disabled={!filtered.length}
                        onChange={(event) =>
                            setSelected(
                                selectFilteredObjects(selected, filtered, event.target.checked),
                            )
                        }
                    />
                    <span>Select all {filtered.length.toLocaleString()} filtered</span>
                </label>
                <div>
                    <span>{selected.size.toLocaleString()} selected</span>
                    {selected.size > 0 && (
                        <button
                            className="pies-objects-link"
                            onClick={() => setSelected(new Set())}
                        >
                            Clear
                        </button>
                    )}
                </div>
            </div>
            {selected.size > 0 && (
                <div className="pies-objects-bulk-bar">
                    <div>
                        <strong>
                            {selected.size.toLocaleString()} {kind}
                        </strong>
                        <span>
                            {selected.size > selectedVisible
                                ? `${(selected.size - selectedVisible).toLocaleString()} outside this filter`
                                : 'Selected across all pages'}
                        </span>
                    </div>
                    <button
                        className="pies-objects-button primary"
                        disabled={applying}
                        aria-expanded={bulk}
                        onClick={() => {
                            setBulk(!bulk);
                            setMessage(undefined);
                        }}
                    >
                        <i className="codicon codicon-edit" aria-hidden="true" />
                        Update selected
                    </button>
                </div>
            )}
        </>
    );
}
