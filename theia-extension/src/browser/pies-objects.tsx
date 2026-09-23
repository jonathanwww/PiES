import * as React from '@theia/core/shared/react';
import type { PiesModuleApi } from './module-sdk/api';
import { usePiesSnapshot } from './module-sdk/react';
import '../../style/pies-objects.css';

export type ObjectKind = 'variables' | 'parameters' | 'functions';
export type ObjectPatch = { initial?: number; lower?: number | null; upper?: number | null; unit?: string };
export interface ObjectRow extends ObjectPatch { name: string; expression?: string; signature?: string; }
type SortField = 'name' | 'initial' | 'lower' | 'upper' | 'unit' | 'expression' | 'signature';
type PatchField = keyof ObjectPatch;
type Direction = 'ascending' | 'descending';
const PAGE_SIZE = 50;
const kinds: ObjectKind[] = ['variables', 'parameters', 'functions'];
const labels: Record<ObjectKind, string> = { variables: 'Variables', parameters: 'Parameters', functions: 'Functions' };
const fieldLabels: Record<SortField, string> = { name: 'Name', initial: 'Initial guess', lower: 'Lower bound', upper: 'Upper bound', unit: 'Unit', expression: 'Expression', signature: 'Signature' };
const numericFields = new Set<SortField>(['initial', 'lower', 'upper']);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Search every visible attribute; stable name ordering breaks equal-value ties. */
export function filterAndSortObjects(rows: readonly ObjectRow[], search: string, field: SortField, direction: Direction): ObjectRow[] {
    const terms = search.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return rows.filter(row => {
        const text = [row.name, row.initial, row.lower, row.upper, row.unit, row.expression, row.signature].filter(value => value !== undefined && value !== null).join(' ').toLocaleLowerCase();
        return terms.every(term => text.includes(term));
    }).sort((left, right) => {
        const a = left[field], b = right[field];
        const emptyA = a === undefined || a === null || a === '';
        const emptyB = b === undefined || b === null || b === '';
        if (emptyA !== emptyB) { return emptyA ? 1 : -1; }
        const order = numericFields.has(field) && !emptyA && !emptyB ? Number(a) - Number(b) : collator.compare(String(a ?? ''), String(b ?? ''));
        return (direction === 'ascending' ? order : -order) || collator.compare(left.name, right.name);
    });
}

/** Selection includes the complete filtered collection, not just its current page. */
export function selectFilteredObjects(selected: ReadonlySet<string>, filtered: readonly ObjectRow[], include: boolean): Set<string> {
    const next = new Set(selected);
    for (const row of filtered) { if (include) { next.add(row.name); } else { next.delete(row.name); } }
    return next;
}

export function parseObjectPatch(values: Partial<Record<PatchField, string>>, enabled: ReadonlySet<PatchField>): { patch: ObjectPatch; error?: string } {
    const patch: ObjectPatch = {};
    for (const field of enabled) {
        const text = (values[field] || '').trim();
        if (field === 'unit') { patch.unit = text; continue; }
        if (!text) {
            if (field === 'initial') { return { patch: {}, error: 'Enter a finite number for the initial guess.' }; }
            patch[field] = null;
            continue;
        }
        const value = Number(text);
        if (!Number.isFinite(value)) { return { patch: {}, error: `Enter a finite number for ${fieldLabels[field].toLowerCase()}. Clear a bound to remove it.` }; }
        patch[field] = value;
    }
    return { patch };
}

export function validateVariablePatch(rows: readonly ObjectRow[], patch: ObjectPatch): string | undefined {
    if (!(['initial', 'lower', 'upper'] as PatchField[]).some(field => Object.prototype.hasOwnProperty.call(patch, field))) { return undefined; }
    for (const row of rows) {
        const next = { ...row, ...patch };
        const initial = next.initial ?? 1;
        const lower = next.lower ?? -Infinity;
        const upper = next.upper ?? Infinity;
        if (!(lower < upper)) { return `${row.name}: the lower bound must be smaller than the upper bound.`; }
        if (!Number.isFinite(initial) || initial < lower || initial > upper) {
            return `${row.name}: the initial guess must be a finite number inside the bounds. Update the guess and bounds together if needed.`;
        }
    }
    return undefined;
}

/** A native-dock-friendly object inspector. Only one page is mounted at a time. */
export function ObjectsPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const document = usePiesSnapshot(api.documents);
    const checked = usePiesSnapshot(api.analysis);
    const { revision } = usePiesSnapshot(api.objects);
    const [kind, setKind] = React.useState<ObjectKind>('variables');
    const [query, setQuery] = React.useState('');
    const [sort, setSort] = React.useState<SortField>('name');
    const [direction, setDirection] = React.useState<Direction>('ascending');
    const [page, setPage] = React.useState(0);
    const [selection, setSelection] = React.useState<Record<ObjectKind, Set<string>>>(() => ({ variables: new Set(), parameters: new Set(), functions: new Set() }));
    const [bulk, setBulk] = React.useState(false);
    const [applying, setApplying] = React.useState(false);
    const [message, setMessage] = React.useState<{ text: string; error?: boolean }>();
    const uri = document.active?.uri;
    const analysis = checked.value?.uri === uri ? checked.value : undefined;
    React.useEffect(() => {
        setSelection({ variables: new Set(), parameters: new Set(), functions: new Set() });
        setPage(0); setBulk(false); setMessage(undefined);
    }, [uri]);
    const collections = React.useMemo<Record<ObjectKind, ObjectRow[]>>(() => ({
        variables: (analysis?.variables || []).map(row => ({ ...row, ...api.objects.metadata('variables', row.name) })),
        parameters: (analysis?.parameters || []).map(row => ({ ...row, ...api.objects.metadata('parameters', row.name) })),
        functions: (analysis?.functionDetails || (analysis?.functions || []).map(name => ({ name }))).map(row => ({ ...row, ...api.objects.metadata('functions', row.name) }))
    }), [analysis, api, revision]);
    const rows = collections[kind];
    const filtered = React.useMemo(() => filterAndSortObjects(rows, query, sort, direction), [rows, query, sort, direction]);
    const names = React.useMemo(() => new Set(rows.map(row => row.name)), [rows]);
    const selected = React.useMemo(() => new Set([...selection[kind]].filter(name => names.has(name))), [selection, kind, names]);
    const selectedVisible = filtered.reduce((count, row) => count + Number(selected.has(row.name)), 0);
    const safePage = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
    const pageRows = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
    const columns: SortField[] = kind === 'variables' ? ['name', 'initial', 'lower', 'upper', 'unit'] : kind === 'parameters' ? ['name', 'expression', 'unit'] : ['name', 'signature', 'unit'];
    const allChecked = filtered.length > 0 && selectedVisible === filtered.length;
    const checkbox = React.useRef<HTMLInputElement>(null);
    React.useEffect(() => { if (checkbox.current) { checkbox.current.indeterminate = selectedVisible > 0 && !allChecked; } }, [selectedVisible, allChecked]);
    const setSelected = (next: Set<string>): void => setSelection(previous => ({ ...previous, [kind]: next }));
    const changeKind = (next: ObjectKind): void => { setKind(next); setPage(0); setSort('name'); setDirection('ascending'); setBulk(false); setMessage(undefined); };
    const changeSort = (field: SortField): void => { setSort(field); setDirection(field === sort && direction === 'ascending' ? 'descending' : 'ascending'); setPage(0); };

    const apply = async (targets: string[], patch: ObjectPatch, bulkUpdate = false): Promise<boolean> => {
        if (!targets.length || !Object.keys(patch).length || applying) { return false; }
        if (kind === 'variables') {
            const targetSet = new Set(targets);
            const error = validateVariablePatch(rows.filter(row => targetSet.has(row.name)), patch);
            if (error) { setMessage({ text: error, error: true }); return false; }
        }
        if (bulkUpdate) { setApplying(true); }
        setMessage(undefined);
        try {
            if (!document.active) { throw new Error('Open a worksheet before editing its objects.'); }
            await api.objects.update(kind, targets, patch, document.active);
            setMessage({ text: `Updated ${targets.length.toLocaleString()} ${targets.length === 1 ? kind.slice(0, -1) : kind}.` });
            return true;
        } catch (error) {
            setMessage({ text: error instanceof Error ? error.message : String(error), error: true });
            return false;
        } finally { if (bulkUpdate) { setApplying(false); } }
    };

    return <section className="pies-objects" aria-label="Equation objects">
        <header className="pies-objects-heading"><div><h2>Objects</h2><p>Inspect and adjust your equation system.</p></div><span className="pies-objects-document" title={uri}>{document.name}</span></header>
        <div className="pies-objects-tabs" role="tablist" aria-label="Object types">{kinds.map(item => <button key={item} role="tab" id={`pies-objects-tab-${item}`} aria-controls="pies-objects-panel" aria-selected={kind === item} className={kind === item ? 'active' : ''} onClick={() => changeKind(item)}>{labels[item]}<span>{collections[item].length.toLocaleString()}</span></button>)}</div>
        <div className="pies-objects-body" id="pies-objects-panel" role="tabpanel" aria-labelledby={`pies-objects-tab-${kind}`}>
            <div className="pies-objects-tools"><label className="pies-objects-search"><i className="codicon codicon-search" aria-hidden="true" /><input value={query} placeholder="Search all attributes…" aria-label={`Search ${kind} across all attributes`} onChange={event => { setQuery(event.target.value); setPage(0); }} />{query && <button type="button" aria-label="Clear search" onClick={() => { setQuery(''); setPage(0); }}><i className="codicon codicon-close" /></button>}</label><div className="pies-objects-sort"><select aria-label="Sort objects by" value={sort} onChange={event => { setSort(event.target.value as SortField); setPage(0); }}>{columns.map(field => <option key={field} value={field}>{fieldLabels[field]}</option>)}</select><button type="button" aria-label={`Sort ${direction === 'ascending' ? 'descending' : 'ascending'}`} title={`Currently ${direction}`} onClick={() => { setDirection(direction === 'ascending' ? 'descending' : 'ascending'); setPage(0); }}><i className={`codicon codicon-arrow-${direction === 'ascending' ? 'up' : 'down'}`} /></button></div></div>
            <div className="pies-objects-selection"><label><input ref={checkbox} type="checkbox" checked={allChecked} disabled={!filtered.length} onChange={event => setSelected(selectFilteredObjects(selected, filtered, event.target.checked))} /><span>Select all {filtered.length.toLocaleString()} filtered</span></label><div><span>{selected.size.toLocaleString()} selected</span>{selected.size > 0 && <button className="pies-objects-link" onClick={() => setSelected(new Set())}>Clear</button>}</div></div>
            {selected.size > 0 && <div className="pies-objects-bulk-bar"><div><strong>{selected.size.toLocaleString()} {kind}</strong><span>{selected.size > selectedVisible ? `${(selected.size - selectedVisible).toLocaleString()} outside this filter` : 'Selected across all pages'}</span></div><button className="pies-objects-button primary" disabled={applying} aria-expanded={bulk} onClick={() => { setBulk(!bulk); setMessage(undefined); }}><i className="codicon codicon-edit" aria-hidden="true" />Update selected</button></div>}
            {bulk && selected.size > 0 && <BulkEditor key={kind} kind={kind} count={selected.size} disabled={applying} apply={patch => apply([...selected], patch, true)} close={() => setBulk(false)} report={text => setMessage({ text, error: true })} />}
            {message && <div className={'pies-objects-message ' + (message.error ? 'error' : 'success')} role={message.error ? 'alert' : 'status'}><i className={`codicon codicon-${message.error ? 'warning' : 'check'}`} aria-hidden="true" /><span>{message.text}</span><button aria-label="Dismiss message" onClick={() => setMessage(undefined)}><i className="codicon codicon-close" /></button></div>}
            {!pageRows.length ? <div className="pies-objects-empty"><i className={`codicon codicon-${query ? 'search' : kind === 'variables' ? 'symbol-variable' : kind === 'parameters' ? 'symbol-constant' : 'symbol-method'}`} aria-hidden="true" /><h3>{query ? 'No matching objects' : !uri ? 'Open an equation worksheet' : checked.checking ? 'Reading your equations…' : `No ${kind} yet`}</h3><p>{query ? 'Try a name, number, expression, signature, or unit.' : kind === 'variables' ? 'Unknowns appear as you type. Adjust guesses, bounds, and units here.' : kind === 'parameters' ? 'Declare known values or parameter sweeps in your worksheet.' : 'Functions used in your equations appear here with their units.'}</p></div> : <div className="pies-objects-table-wrap"><table className={`pies-objects-table ${kind}`}><thead><tr><th className="pies-objects-check-column"><span className="pies-objects-sr-only">Select</span></th>{columns.map(field => <th key={field} aria-sort={sort === field ? direction : 'none'}><button onClick={() => changeSort(field)}>{fieldLabels[field]}{sort === field && <i className={`codicon codicon-chevron-${direction === 'ascending' ? 'up' : 'down'}`} aria-hidden="true" />}</button></th>)}</tr></thead><tbody>{pageRows.map(row => <tr key={`${uri}:${kind}:${row.name}`} className={selected.has(row.name) ? 'selected' : ''}><td className="pies-objects-check-column"><input type="checkbox" checked={selected.has(row.name)} aria-label={`Select ${row.name}`} onChange={event => { const next = new Set(selected); if (event.target.checked) { next.add(row.name); } else { next.delete(row.name); } setSelected(next); }} /></td><td className="pies-objects-name">{row.name}</td>{kind === 'variables' ? <>{(['initial', 'lower', 'upper'] as PatchField[]).map(field => <td key={field} data-label={fieldLabels[field]}><AttributeInput name={row.name} field={field} value={row[field]} disabled={applying} commit={patch => apply([row.name], patch)} report={text => setMessage({ text, error: true })} /></td>)}</> : <td className="pies-objects-expression" data-label={kind === 'parameters' ? 'Expression' : 'Signature'} title={row.expression || row.signature}>{row.expression || row.signature || '—'}</td>}<td data-label="Unit"><AttributeInput name={row.name} field="unit" value={row.unit} disabled={applying} commit={patch => apply([row.name], patch)} report={text => setMessage({ text, error: true })} /></td></tr>)}</tbody></table></div>}
            <footer className="pies-objects-pagination"><span>{filtered.length ? `${(safePage * PAGE_SIZE + 1).toLocaleString()}–${Math.min(filtered.length, (safePage + 1) * PAGE_SIZE).toLocaleString()} of ${filtered.length.toLocaleString()}` : '0 objects'}{query && ` · ${rows.length.toLocaleString()} total`}</span><div><button aria-label="First page" disabled={safePage === 0} onClick={() => setPage(0)}><i className="codicon codicon-chevron-left" /><i className="codicon codicon-chevron-left" /></button><button aria-label="Previous page" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}><i className="codicon codicon-chevron-left" /></button><span>{safePage + 1} / {Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))}</span><button aria-label="Next page" disabled={(safePage + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(safePage + 1)}><i className="codicon codicon-chevron-right" /></button><button aria-label="Last page" disabled={(safePage + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1))}><i className="codicon codicon-chevron-right" /><i className="codicon codicon-chevron-right" /></button></div></footer>
            <p className="pies-objects-hint"><i className="codicon codicon-info" aria-hidden="true" />{kind === 'variables' ? 'Clear a bound for no limit. Edits apply when you leave a field or press Enter.' : 'Units describe the quantity returned by a function or held by a parameter. Clear a unit to remove it.'}{analysis && !checked.current && <span> Checking the latest worksheet…</span>}</p>
        </div>
    </section>;
}

function AttributeInput({ name, field, value, disabled, commit, report }: { name: string; field: PatchField; value?: number | string | null; disabled: boolean; commit: (patch: ObjectPatch) => Promise<boolean>; report: (text: string) => void }): React.ReactElement {
    const original = value === null || value === undefined ? '' : String(value);
    const [text, setText] = React.useState(original);
    const [invalid, setInvalid] = React.useState(false);
    React.useEffect(() => { setText(original); setInvalid(false); }, [original]);
    const save = async (): Promise<void> => {
        if (text === original) { return; }
        const parsed = parseObjectPatch({ [field]: text }, new Set([field]));
        if (parsed.error) { setInvalid(true); report(`${name}: ${parsed.error}`); return; }
        const saved = await commit(parsed.patch);
        setInvalid(!saved);
    };
    return <input aria-label={`${name} ${fieldLabels[field].toLowerCase()}`} aria-invalid={invalid} className={invalid ? 'invalid' : ''} type="text" inputMode={field === 'unit' ? 'text' : 'decimal'} placeholder="—" value={text} disabled={disabled} onChange={event => { setText(event.target.value); setInvalid(false); }} onBlur={() => { void save(); }} onKeyDown={event => { if (event.key === 'Enter') { event.currentTarget.blur(); } if (event.key === 'Escape') { setText(original); setInvalid(false); } }} />;
}

function BulkEditor({ kind, count, disabled, apply, close, report }: { kind: ObjectKind; count: number; disabled: boolean; apply: (patch: ObjectPatch) => Promise<boolean>; close: () => void; report: (text: string) => void }): React.ReactElement {
    const fields: PatchField[] = kind === 'variables' ? ['initial', 'lower', 'upper', 'unit'] : ['unit'];
    const [enabled, setEnabled] = React.useState<Set<PatchField>>(new Set());
    const [values, setValues] = React.useState<Partial<Record<PatchField, string>>>({});
    return <form className="pies-objects-bulk-editor" onSubmit={event => {
        event.preventDefault();
        const parsed = parseObjectPatch(values, enabled);
        if (parsed.error) { report(parsed.error); return; }
        void apply(parsed.patch).then(saved => { if (saved) { close(); } });
    }}><div className="pies-objects-bulk-title"><strong>Choose attributes to change</strong><span>Unchecked attributes stay as they are.</span></div><div className="pies-objects-bulk-fields">{fields.map(field => <div key={field}><label><input type="checkbox" checked={enabled.has(field)} disabled={disabled} onChange={event => { const next = new Set(enabled); if (event.target.checked) { next.add(field); } else { next.delete(field); } setEnabled(next); }} />{fieldLabels[field]}</label><input aria-label={`New ${fieldLabels[field].toLowerCase()} for selected ${kind}`} type="text" inputMode={field === 'unit' ? 'text' : 'decimal'} disabled={disabled || !enabled.has(field)} value={values[field] || ''} placeholder={!enabled.has(field) ? 'Unchanged' : field === 'unit' ? 'Blank removes unit' : field === 'initial' ? 'Enter a number' : 'Blank removes bound'} onChange={event => setValues(previous => ({ ...previous, [field]: event.target.value }))} /></div>)}</div><div className="pies-objects-bulk-actions"><button type="button" className="pies-objects-button" disabled={disabled} onClick={close}>Cancel</button><button type="submit" className="pies-objects-button primary" disabled={disabled || enabled.size === 0}>{disabled ? 'Updating…' : `Apply to ${count.toLocaleString()} ${kind}`}</button></div></form>;
}
