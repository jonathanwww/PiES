import * as React from '@theia/core/shared/react';
import type { PiesModuleApi } from './module-sdk/api';
import { PAGE_SIZE, kinds, labels } from './panels/objects-model';
import { BulkEditor } from './panels/objects-editors';
import { ObjectsControls } from './panels/objects-controls';
import { ObjectsTable } from './panels/objects-table';
import { useObjects } from './panels/use-objects';
import '../../style/pies-objects.css';

// Preserve the public helpers used by module consumers and regression tests.
export {
    ObjectKind,
    ObjectPatch,
    ObjectRow,
    filterAndSortObjects,
    selectFilteredObjects,
    parseObjectPatch,
    validateVariablePatch,
} from './panels/objects-model';

/** A native-dock-friendly object inspector. Only one page is mounted at a time. */
export function ObjectsPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const model = useObjects(api);
    const {
        document,
        uri,
        checked,
        analysis,
        kind,
        query,
        bulk,
        selected,
        applying,
        message,
        collections,
        pageRows,
        filtered,
        safePage,
        rows,
        changeKind,
        apply,
        setBulk,
        setMessage,
        setPage,
    } = model;
    const iconByKind = {
        variables: 'symbol-variable',
        parameters: 'symbol-constant',
        functions: 'symbol-method',
    };
    const emptyIcon = query ? 'search' : iconByKind[kind];
    const firstObject = (safePage * PAGE_SIZE + 1).toLocaleString();
    const lastObject = Math.min(filtered.length, (safePage + 1) * PAGE_SIZE).toLocaleString();
    return (
        <section className="pies-objects" aria-label="Equation objects">
            <header className="pies-objects-heading">
                <div>
                    <h2>Objects</h2>
                    <p>Inspect and adjust your equation system.</p>
                </div>
                <span className="pies-objects-document" title={uri}>
                    {document.name}
                </span>
            </header>
            <div className="pies-objects-tabs" role="tablist" aria-label="Object types">
                {kinds.map((item) => (
                    <button
                        key={item}
                        role="tab"
                        id={`pies-objects-tab-${item}`}
                        aria-controls="pies-objects-panel"
                        aria-selected={kind === item}
                        className={kind === item ? 'active' : ''}
                        onClick={() => changeKind(item)}
                    >
                        {labels[item]}
                        <span>{collections[item].length.toLocaleString()}</span>
                    </button>
                ))}
            </div>
            <div
                className="pies-objects-body"
                id="pies-objects-panel"
                role="tabpanel"
                aria-labelledby={`pies-objects-tab-${kind}`}
            >
                <ObjectsControls model={model} />
                {bulk && selected.size > 0 && (
                    <BulkEditor
                        key={kind}
                        kind={kind}
                        count={selected.size}
                        disabled={applying}
                        apply={(patch) => apply([...selected], patch, true)}
                        close={() => setBulk(false)}
                        report={(text) => setMessage({ text, error: true })}
                    />
                )}
                {message && (
                    <div
                        className={'pies-objects-message ' + (message.error ? 'error' : 'success')}
                        role={message.error ? 'alert' : 'status'}
                    >
                        <i
                            className={`codicon codicon-${message.error ? 'warning' : 'check'}`}
                            aria-hidden="true"
                        />
                        <span>{message.text}</span>
                        <button aria-label="Dismiss message" onClick={() => setMessage(undefined)}>
                            <i className="codicon codicon-close" />
                        </button>
                    </div>
                )}
                {!pageRows.length ? (
                    <div className="pies-objects-empty">
                        <i className={`codicon codicon-${emptyIcon}`} aria-hidden="true" />
                        <h3>
                            {query
                                ? 'No matching objects'
                                : !uri
                                  ? 'Open an equation worksheet'
                                  : checked.checking
                                    ? 'Reading your equations…'
                                    : `No ${kind} yet`}
                        </h3>
                        <p>
                            {query
                                ? 'Try a name, number, expression, signature, or unit.'
                                : kind === 'variables'
                                  ? 'Unknowns appear as you type. Adjust guesses, bounds, and units here.'
                                  : kind === 'parameters'
                                    ? 'Declare known values or parameter sweeps in your worksheet.'
                                    : 'Functions used in your equations appear here with their units.'}
                        </p>
                    </div>
                ) : (
                    <ObjectsTable model={model} />
                )}
                <footer className="pies-objects-pagination">
                    <span>
                        {filtered.length
                            ? `${firstObject}–${lastObject} of ${filtered.length.toLocaleString()}`
                            : '0 objects'}
                        {query && ` · ${rows.length.toLocaleString()} total`}
                    </span>
                    <div>
                        <button
                            aria-label="First page"
                            disabled={safePage === 0}
                            onClick={() => setPage(0)}
                        >
                            <i className="codicon codicon-chevron-left" />
                            <i className="codicon codicon-chevron-left" />
                        </button>
                        <button
                            aria-label="Previous page"
                            disabled={safePage === 0}
                            onClick={() => setPage(safePage - 1)}
                        >
                            <i className="codicon codicon-chevron-left" />
                        </button>
                        <span>
                            {safePage + 1} / {Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))}
                        </span>
                        <button
                            aria-label="Next page"
                            disabled={(safePage + 1) * PAGE_SIZE >= filtered.length}
                            onClick={() => setPage(safePage + 1)}
                        >
                            <i className="codicon codicon-chevron-right" />
                        </button>
                        <button
                            aria-label="Last page"
                            disabled={(safePage + 1) * PAGE_SIZE >= filtered.length}
                            onClick={() =>
                                setPage(Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1))
                            }
                        >
                            <i className="codicon codicon-chevron-right" />
                            <i className="codicon codicon-chevron-right" />
                        </button>
                    </div>
                </footer>
                <p className="pies-objects-hint">
                    <i className="codicon codicon-info" aria-hidden="true" />
                    {kind === 'variables'
                        ? 'Clear a bound for no limit. Edits apply when you leave a field or press Enter.'
                        : 'Units describe the quantity returned by a function or held by a parameter. Clear a unit to remove it.'}
                    {analysis && !checked.current && <span> Checking the latest worksheet…</span>}
                </p>
            </div>
        </section>
    );
}
