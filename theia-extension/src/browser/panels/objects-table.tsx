import * as React from '@theia/core/shared/react';
import { PatchField, fieldLabels } from './objects-model';
import { AttributeInput } from './objects-editors';
import type { ObjectsController } from './use-objects';

/** Only the current page is mounted, including its editable metadata cells. */
export function ObjectsTable({ model }: { model: ObjectsController }): React.ReactElement {
    const {
        kind,
        columns,
        sort,
        direction,
        changeSort,
        pageRows,
        uri,
        selected,
        setSelected,
        applying,
        apply,
        setMessage,
    } = model;
    return (
        <div className="pies-objects-table-wrap">
            <table className={`pies-objects-table ${kind}`}>
                <thead>
                    <tr>
                        <th className="pies-objects-check-column">
                            <span className="pies-objects-sr-only">Select</span>
                        </th>
                        {columns.map((field) => (
                            <th key={field} aria-sort={sort === field ? direction : 'none'}>
                                <button onClick={() => changeSort(field)}>
                                    {fieldLabels[field]}
                                    {sort === field && (
                                        <i
                                            className={`codicon codicon-chevron-${direction === 'ascending' ? 'up' : 'down'}`}
                                            aria-hidden="true"
                                        />
                                    )}
                                </button>
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {pageRows.map((row) => (
                        <tr
                            key={`${uri}:${kind}:${row.name}`}
                            className={selected.has(row.name) ? 'selected' : ''}
                        >
                            <td className="pies-objects-check-column">
                                <input
                                    type="checkbox"
                                    checked={selected.has(row.name)}
                                    aria-label={`Select ${row.name}`}
                                    onChange={(event) => {
                                        const next = new Set(selected);
                                        if (event.target.checked) {
                                            next.add(row.name);
                                        } else {
                                            next.delete(row.name);
                                        }
                                        setSelected(next);
                                    }}
                                />
                            </td>
                            <td className="pies-objects-name">{row.name}</td>
                            {kind === 'variables' ? (
                                <>
                                    {(['initial', 'lower', 'upper'] as PatchField[]).map(
                                        (field) => (
                                            <td key={field} data-label={fieldLabels[field]}>
                                                <AttributeInput
                                                    name={row.name}
                                                    field={field}
                                                    value={row[field]}
                                                    disabled={applying}
                                                    commit={(patch) => apply([row.name], patch)}
                                                    report={(text) =>
                                                        setMessage({ text, error: true })
                                                    }
                                                />
                                            </td>
                                        ),
                                    )}
                                </>
                            ) : (
                                <td
                                    className="pies-objects-expression"
                                    data-label={kind === 'parameters' ? 'Expression' : 'Signature'}
                                    title={row.expression || row.signature}
                                >
                                    {row.expression || row.signature || '—'}
                                </td>
                            )}
                            <td data-label="Unit">
                                <AttributeInput
                                    name={row.name}
                                    field="unit"
                                    value={row.unit}
                                    disabled={applying}
                                    commit={(patch) => apply([row.name], patch)}
                                    report={(text) => setMessage({ text, error: true })}
                                />
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
