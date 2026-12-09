import * as React from '@theia/core/shared/react';
import type { PiesModuleApi } from '../module-sdk/api';
import { usePiesSnapshot } from '../module-sdk/react';
import {
    ObjectKind,
    ObjectRow,
    ObjectPatch,
    SortField,
    Direction,
    PAGE_SIZE,
    filterAndSortObjects,
    validateVariablePatch,
} from './objects-model';

/** Owns collection selection, paging and metadata edits for the active worksheet. */
export function useObjects(api: PiesModuleApi) {
    const document = usePiesSnapshot(api.documents);
    const checked = usePiesSnapshot(api.analysis);
    const { revision } = usePiesSnapshot(api.objects);
    const [kind, setKind] = React.useState<ObjectKind>('variables');
    const [query, setQuery] = React.useState('');
    const [sort, setSort] = React.useState<SortField>('name');
    const [direction, setDirection] = React.useState<Direction>('ascending');
    const [page, setPage] = React.useState(0);
    const [selection, setSelection] = React.useState<Record<ObjectKind, Set<string>>>(() => ({
        variables: new Set(),
        parameters: new Set(),
        functions: new Set(),
    }));
    const [bulk, setBulk] = React.useState(false);
    const [applying, setApplying] = React.useState(false);
    const [message, setMessage] = React.useState<{ text: string; error?: boolean }>();
    const uri = document.active?.uri;
    const analysis = checked.value?.uri === uri ? checked.value : undefined;
    React.useEffect(() => {
        setSelection({ variables: new Set(), parameters: new Set(), functions: new Set() });
        setPage(0);
        setBulk(false);
        setMessage(undefined);
    }, [uri]);
    const collections = React.useMemo<Record<ObjectKind, ObjectRow[]>>(
        () => ({
            variables: (analysis?.variables || []).map((row) => ({
                ...row,
                ...api.objects.metadata('variables', row.name),
            })),
            parameters: (analysis?.parameters || []).map((row) => ({
                ...row,
                ...api.objects.metadata('parameters', row.name),
            })),
            functions: (
                analysis?.functionDetails || (analysis?.functions || []).map((name) => ({ name }))
            ).map((row) => ({ ...row, ...api.objects.metadata('functions', row.name) })),
        }),
        [analysis, api, revision],
    );
    const rows = collections[kind];
    const filtered = React.useMemo(
        () => filterAndSortObjects(rows, query, sort, direction),
        [rows, query, sort, direction],
    );
    const names = React.useMemo(() => new Set(rows.map((row) => row.name)), [rows]);
    const selected = React.useMemo(
        () => new Set([...selection[kind]].filter((name) => names.has(name))),
        [selection, kind, names],
    );
    const selectedVisible = filtered.reduce(
        (count, row) => count + Number(selected.has(row.name)),
        0,
    );
    const safePage = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
    const pageRows = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
    const columns: SortField[] =
        kind === 'variables'
            ? ['name', 'initial', 'lower', 'upper', 'unit']
            : kind === 'parameters'
              ? ['name', 'expression', 'unit']
              : ['name', 'signature', 'unit'];
    const allChecked = filtered.length > 0 && selectedVisible === filtered.length;
    const setSelected = (next: Set<string>): void =>
        setSelection((previous) => ({ ...previous, [kind]: next }));
    const changeKind = (next: ObjectKind): void => {
        setKind(next);
        setPage(0);
        setSort('name');
        setDirection('ascending');
        setBulk(false);
        setMessage(undefined);
    };
    const changeSort = (field: SortField): void => {
        setSort(field);
        setDirection(field === sort && direction === 'ascending' ? 'descending' : 'ascending');
        setPage(0);
    };

    const apply = async (
        targets: string[],
        patch: ObjectPatch,
        bulkUpdate = false,
    ): Promise<boolean> => {
        if (!targets.length || !Object.keys(patch).length || applying) {
            return false;
        }
        if (kind === 'variables') {
            const targetSet = new Set(targets);
            const error = validateVariablePatch(
                rows.filter((row) => targetSet.has(row.name)),
                patch,
            );
            if (error) {
                setMessage({ text: error, error: true });
                return false;
            }
        }
        if (bulkUpdate) {
            setApplying(true);
        }
        setMessage(undefined);
        try {
            if (!document.active) {
                throw new Error('Open a worksheet before editing its objects.');
            }
            await api.objects.update(kind, targets, patch, document.active);
            setMessage({
                text: `Updated ${targets.length.toLocaleString()} ${targets.length === 1 ? kind.slice(0, -1) : kind}.`,
            });
            return true;
        } catch (error) {
            setMessage({
                text: error instanceof Error ? error.message : String(error),
                error: true,
            });
            return false;
        } finally {
            if (bulkUpdate) {
                setApplying(false);
            }
        }
    };

    return {
        document,
        checked,
        uri,
        analysis,
        kind,
        query,
        sort,
        direction,
        bulk,
        applying,
        message,
        collections,
        rows,
        filtered,
        selected,
        selectedVisible,
        safePage,
        pageRows,
        columns,
        allChecked,
        setQuery,
        setSort,
        setDirection,
        setPage,
        setBulk,
        setMessage,
        setSelected,
        changeKind,
        changeSort,
        apply,
    };
}

export type ObjectsController = ReturnType<typeof useObjects>;
