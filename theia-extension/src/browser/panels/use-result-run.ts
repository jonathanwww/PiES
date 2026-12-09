import * as React from '@theia/core/shared/react';
import type { PiesModuleApi, Immutable, ResultEntry } from '../module-sdk/api';
import { usePiesSnapshot } from '../module-sdk/react';
import type { ResultPage as DatasetPage } from '../../common/pies-protocol';
import { ResultSort, resultChosenColumns, resultPage } from '../pies-results-model';

const COLUMN_CHOOSER_SIZE = 40;

/** Owns persisted run actions and bounded row/column queries for the selected run. */
export function useResultRun(api: PiesModuleApi, entry: Immutable<ResultEntry>) {
    const results = usePiesSnapshot(api.results);
    const jobs = usePiesSnapshot(api.jobs);
    const checked = usePiesSnapshot(api.analysis);
    const document = usePiesSnapshot(api.documents);
    const result = entry.result;
    const rowCount = result.rowCount ?? result.rows.length;
    const live =
        jobs.busy === 'solve' &&
        !!result.datasetId &&
        jobs.progress?.datasetId === result.datasetId;
    const elapsedMs = live
        ? (jobs.progress?.elapsedMs ?? result.elapsedMs ?? 0)
        : (result.elapsedMs ?? 0);
    const runProgress = jobs.progress?.totalRuns
        ? ` · run ${jobs.progress.run || 0} of ${jobs.progress.totalRuns}`
        : '';
    const blockProgress = jobs.progress?.totalBlocks
        ? ` · block ${jobs.progress.block || 0} of ${jobs.progress.totalBlocks}`
        : '';
    const liveMessage = live
        ? `Solving${runProgress}${blockProgress}. Completed solutions appear below.`
        : '';
    const [name, setName] = React.useState(entry.name);
    const [selectedColumns, setSelectedColumns] = React.useState(
        () => new Set(api.results.columns(entry.id)),
    );
    const [filter, setFilter] = React.useState('');
    const [chooserPage, setChooserPage] = React.useState(0);
    const [rowPage, setRowPage] = React.useState(0);
    const [columnPage, setColumnPage] = React.useState(0);
    const [rowSize, setRowSize] = React.useState(25);
    const [columnSize, setColumnSize] = React.useState(8);
    const [sort, setSort] = React.useState<ResultSort>();
    const [selectedRow, setSelection] = React.useState<number>();
    const [loaded, setLoaded] = React.useState<{ key: string; page: Immutable<DatasetPage> }>();
    const [pageError, setPageError] = React.useState('');
    const [feedback, setFeedback] = React.useState('');
    const radioName = React.useId();
    const chooserId = React.useId();
    const savedColumns = React.useMemo(
        () => api.results.columns(entry.id),
        [api, entry.id, results],
    );
    const savedColumnsKey = JSON.stringify(savedColumns);

    React.useEffect(() => setName(entry.name), [entry.name]);
    React.useEffect(() => setSelectedColumns(new Set(savedColumns)), [savedColumnsKey]);
    React.useEffect(() => {
        // Script-driven replacements can reuse a run ID. Do not reuse a row selection across snapshots.
        setSelection(undefined);
        setRowPage(0);
        setColumnPage(0);
        setSort(undefined);
        setFeedback('');
        setSelectedColumns(new Set(api.results.columns(entry.id)));
    }, [api, entry.id, result.datasetId, result.contentRevision]);

    const chosen = React.useMemo(
        () => resultChosenColumns(result.columns, selectedColumns),
        [result.columns, selectedColumns],
    );
    const matching = React.useMemo(() => {
        const query = filter.trim().toLocaleLowerCase();
        return result.columns.filter((column) => column.toLocaleLowerCase().includes(query));
    }, [result.columns, filter]);
    const rows = resultPage(rowCount, rowPage, rowSize);
    const columns = resultPage(chosen.length, columnPage, columnSize);
    const choices = resultPage(matching.length, chooserPage, COLUMN_CHOOSER_SIZE);
    const visibleColumns = chosen.slice(columns.start, columns.end);
    const sameDocument = document.active?.uri === result.uri;
    const historyBusy = !!jobs.busy;
    const columnNames = React.useMemo(() => new Set(result.columns), [result.columns]);
    const matchingVariables = React.useMemo(
        () =>
            checked.value?.variables.filter((variable) => columnNames.has(variable.name)).length ||
            0,
        [checked.value, columnNames],
    );
    function getReuseDisabledReason(): string {
        if (selectedRow === undefined) {
            return 'Select one solution in the table.';
        }
        if (!sameDocument) {
            return 'Open this run’s worksheet before reusing its values.';
        }
        if (!checked.current) {
            return 'Wait for the current worksheet to finish checking.';
        }
        if (jobs.busy) {
            return 'Wait for the current calculation to finish.';
        }
        if (!matchingVariables) {
            return 'This solution has no columns matching the current variables.';
        }
        return '';
    }
    const queryKey = JSON.stringify([
        result.datasetId,
        results.revision,
        rows.start,
        rowSize,
        visibleColumns,
        sort,
        rowCount,
    ]);
    React.useEffect(() => {
        let cancelled = false;
        setPageError('');
        if (result.datasetId && visibleColumns.length && rowCount) {
            void api.results
                .page(result.datasetId, {
                    offset: rows.start,
                    limit: rowSize,
                    columns: visibleColumns,
                    sort,
                })
                .then((page) => {
                    if (!cancelled) {
                        setLoaded({ key: queryKey, page });
                    }
                })
                .catch((error) => {
                    if (!cancelled) {
                        setPageError(error instanceof Error ? error.message : String(error));
                    }
                });
        }
        return () => {
            cancelled = true;
        };
    }, [api, queryKey]);
    const pageData = loaded?.key === queryKey ? loaded.page : undefined;
    // A bounded initial preview keeps a freshly completed run readable while its page loads.
    const preview = !sort && rows.start === 0 ? result.rows.slice(0, rowSize) : [];
    const shownRows = pageData?.rows || preview;
    const shownIndices = pageData?.indices || preview.map((_, index) => index);
    const shownOutcomes =
        pageData?.rowOutcomes || result.rowOutcomes?.slice(0, preview.length) || [];
    const selectedOutcome = shownOutcomes[shownIndices.indexOf(selectedRow ?? -1)];
    const reuseDisabledReason =
        selectedOutcome?.status === 'failed'
            ? 'This attempt failed. Select a valid solution before reusing guesses.'
            : getReuseDisabledReason();
    const act = (operation: Promise<void>, success = ''): void => {
        void operation
            .then(() => setFeedback(success))
            .catch((error) => setFeedback(error instanceof Error ? error.message : String(error)));
    };

    function chooseColumns(names: readonly string[], include: boolean): void {
        const next = new Set(selectedColumns);
        for (const column of names) {
            if (include) {
                next.add(column);
            } else {
                next.delete(column);
            }
        }
        setSelectedColumns(next);
        act(api.results.setColumns(entry.id, resultChosenColumns(result.columns, next)));
        setColumnPage(0);
    }
    function sortBy(column: string): void {
        setSort((current) =>
            current?.column !== column
                ? { column, direction: 'ascending' }
                : current.direction === 'ascending'
                  ? { column, direction: 'descending' }
                  : undefined,
        );
        setRowPage(0);
    }
    function commitName(value: string): void {
        if (historyBusy) {
            setName(entry.name);
            return;
        }
        const next = value.trim();
        if (next && next !== entry.name) {
            act(
                api.results.rename(entry.id, next).then(() => {
                    setName(
                        api.results.snapshot().entries.find((item) => item.id === entry.id)?.name ||
                            entry.name,
                    );
                }),
            );
        } else {
            setName(entry.name);
        }
    }

    return {
        api,
        entry,
        results,
        document,
        result,
        rowCount,
        live,
        elapsedMs,
        liveMessage,
        name,
        selectedColumns,
        filter,
        rowSize,
        columnSize,
        sort,
        selectedRow,
        pageError,
        feedback,
        radioName,
        chooserId,
        chosen,
        matching,
        rows,
        columns,
        choices,
        visibleColumns,
        sameDocument,
        historyBusy,
        reuseDisabledReason,
        shownRows,
        shownIndices,
        shownOutcomes,
        setName,
        setFilter,
        setChooserPage,
        setRowPage,
        setColumnPage,
        setRowSize,
        setColumnSize,
        setSort,
        setSelection,
        setFeedback,
        act,
        chooseColumns,
        sortBy,
        commitName,
    };
}

export type ResultRunController = ReturnType<typeof useResultRun>;
