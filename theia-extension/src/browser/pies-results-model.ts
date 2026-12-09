/** Pure result-table operations. Row indices always refer to the original solve result. */
export type ResultRow = Readonly<Record<string, number | string>>;
export interface ResultSort {
    column: string;
    direction: 'ascending' | 'descending';
}
export interface ResultPage {
    page: number;
    pages: number;
    start: number;
    end: number;
}

export function resultPage(count: number, requested: number, size: number): ResultPage {
    const length = Math.max(0, Math.trunc(count));
    const pageSize = Math.max(1, Math.trunc(size));
    const pages = Math.max(1, Math.ceil(length / pageSize));
    const page = Math.max(
        0,
        Math.min(pages - 1, Number.isFinite(requested) ? Math.trunc(requested) : 0),
    );
    return { page, pages, start: page * pageSize, end: Math.min(length, (page + 1) * pageSize) };
}

const textOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function sortable(value: number | string | undefined): { kind: number; value: number | string } {
    if (
        value === undefined ||
        value === '' ||
        (typeof value === 'number' && !Number.isFinite(value))
    ) {
        return { kind: 2, value: '' };
    }
    if (typeof value === 'number') {
        return { kind: 0, value };
    }
    // A numeric-looking string sorts with numbers; whitespace and labels stay textual.
    const numeric = value.trim() !== '' ? Number(value) : NaN;
    return Number.isFinite(numeric) ? { kind: 0, value: numeric } : { kind: 1, value };
}

export function resultRowOrder(rows: readonly ResultRow[], sort?: ResultSort): number[] {
    const order = Array.from({ length: rows.length }, (_, index) => index);
    if (!sort) {
        return order;
    }
    const values = rows.map((row) => sortable(row[sort.column]));
    const direction = sort.direction === 'ascending' ? 1 : -1;
    return order.sort((left, right) => {
        const a = values[left];
        const b = values[right];
        // Missing and non-finite cells remain at the end in either direction.
        if (a.kind === 2 || b.kind === 2) {
            return a.kind === b.kind ? left - right : a.kind === 2 ? 1 : -1;
        }
        const comparison =
            a.kind !== b.kind
                ? a.kind - b.kind
                : a.kind === 0
                  ? (a.value as number) - (b.value as number)
                  : textOrder.compare(String(a.value), String(b.value));
        return comparison * direction || left - right;
    });
}

export function resultChosenColumns(
    columns: readonly string[],
    selected: ReadonlySet<string>,
): string[] {
    return columns.filter((column) => selected.has(column));
}

export function reusableResultValues(
    row: ResultRow | undefined,
    variables: readonly { name: string }[],
): number {
    if (!row) {
        return 0;
    }
    return variables.reduce(
        (count, variable) =>
            count +
            (typeof row[variable.name] === 'number' && Number.isFinite(row[variable.name]) ? 1 : 0),
        0,
    );
}
