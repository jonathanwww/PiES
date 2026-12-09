export type ObjectKind = 'variables' | 'parameters' | 'functions';
export type ObjectPatch = {
    initial?: number;
    lower?: number | null;
    upper?: number | null;
    unit?: string;
};
export interface ObjectRow extends ObjectPatch {
    name: string;
    expression?: string;
    signature?: string;
}
export type SortField =
    'name' | 'initial' | 'lower' | 'upper' | 'unit' | 'expression' | 'signature';
export type PatchField = keyof ObjectPatch;
export type Direction = 'ascending' | 'descending';
export const PAGE_SIZE = 50;
export const kinds: ObjectKind[] = ['variables', 'parameters', 'functions'];
export const labels: Record<ObjectKind, string> = {
    variables: 'Variables',
    parameters: 'Parameters',
    functions: 'Functions',
};
export const fieldLabels: Record<SortField, string> = {
    name: 'Name',
    initial: 'Initial guess',
    lower: 'Lower bound',
    upper: 'Upper bound',
    unit: 'Unit',
    expression: 'Expression',
    signature: 'Signature',
};
const numericFields = new Set<SortField>(['initial', 'lower', 'upper']);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Search every visible attribute; stable name ordering breaks equal-value ties. */
export function filterAndSortObjects(
    rows: readonly ObjectRow[],
    search: string,
    field: SortField,
    direction: Direction,
): ObjectRow[] {
    const terms = search.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return rows
        .filter((row) => {
            const text = [
                row.name,
                row.initial,
                row.lower,
                row.upper,
                row.unit,
                row.expression,
                row.signature,
            ]
                .filter((value) => value !== undefined && value !== null)
                .join(' ')
                .toLocaleLowerCase();
            return terms.every((term) => text.includes(term));
        })
        .sort((left, right) => {
            const a = left[field],
                b = right[field];
            const emptyA = a === undefined || a === null || a === '';
            const emptyB = b === undefined || b === null || b === '';
            if (emptyA !== emptyB) {
                return emptyA ? 1 : -1;
            }
            const order =
                numericFields.has(field) && !emptyA && !emptyB
                    ? Number(a) - Number(b)
                    : collator.compare(String(a ?? ''), String(b ?? ''));
            return (
                (direction === 'ascending' ? order : -order) ||
                collator.compare(left.name, right.name)
            );
        });
}

/** Selection includes the complete filtered collection, not just its current page. */
export function selectFilteredObjects(
    selected: ReadonlySet<string>,
    filtered: readonly ObjectRow[],
    include: boolean,
): Set<string> {
    const next = new Set(selected);
    for (const row of filtered) {
        if (include) {
            next.add(row.name);
        } else {
            next.delete(row.name);
        }
    }
    return next;
}

export function parseObjectPatch(
    values: Partial<Record<PatchField, string>>,
    enabled: ReadonlySet<PatchField>,
): { patch: ObjectPatch; error?: string } {
    const patch: ObjectPatch = {};
    for (const field of enabled) {
        const text = (values[field] || '').trim();
        if (field === 'unit') {
            patch.unit = text;
            continue;
        }
        if (!text) {
            if (field === 'initial') {
                return { patch: {}, error: 'Enter a finite number for the initial guess.' };
            }
            patch[field] = null;
            continue;
        }
        const value = Number(text);
        if (!Number.isFinite(value)) {
            return {
                patch: {},
                error: `Enter a finite number for ${fieldLabels[field].toLowerCase()}. Clear a bound to remove it.`,
            };
        }
        patch[field] = value;
    }
    return { patch };
}

export function validateVariablePatch(
    rows: readonly ObjectRow[],
    patch: ObjectPatch,
): string | undefined {
    if (
        !(['initial', 'lower', 'upper'] as PatchField[]).some((field) =>
            Object.prototype.hasOwnProperty.call(patch, field),
        )
    ) {
        return undefined;
    }
    for (const row of rows) {
        const next = { ...row, ...patch };
        const initial = next.initial ?? 1;
        const lower = next.lower ?? -Infinity;
        const upper = next.upper ?? Infinity;
        if (!(lower < upper)) {
            return `${row.name}: the lower bound must be smaller than the upper bound.`;
        }
        if (!Number.isFinite(initial) || initial < lower || initial > upper) {
            return (
                `${row.name}: the initial guess must be a finite number inside the bounds. ` +
                'Update the guess and bounds together if needed.'
            );
        }
    }
    return undefined;
}
