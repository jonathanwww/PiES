import type { WorksheetCoordinator } from './worksheet';
import type { SessionState, StateToken } from './session';
import type {
    ResultPage,
    ResultPageQuery,
    SolveResult,
    ResultHistoryEntry,
    ProjectManifest,
} from '../../common/pies-protocol';
import type { ResultEntry, ExpectedDocument } from './types';
import { PiesResultStore } from '../pies-result-store';

/** Saved results, selection, bounded data access, and export actions. */
export class ResultsState {
    constructor(
        private readonly worksheet: WorksheetCoordinator,
        private readonly session: SessionState,
    ) {}

    private revision = 0;
    get resultRevision(): number {
        return this.revision;
    }

    private selectedLiveJobId: string | undefined;

    private resultStore: PiesResultStore | undefined;

    private columnPreferences: Record<string, string[]> = {};

    private resultsRefresh: ReturnType<typeof setTimeout> | undefined;
    private historyRequest = 0;

    private resultExporter?: (entry: ResultEntry, columns?: string[]) => Promise<void>;

    private entries: ResultEntry[] = [];
    get history(): readonly ResultEntry[] {
        return this.entries;
    }

    private selected: string | undefined;
    get selectedResultId(): string | undefined {
        return this.selected;
    }

    get currentResult(): ResultEntry | undefined {
        return this.entries.find((item) => item.id === this.selected) || this.entries[0];
    }

    get latestSolveStatus(): { result: SolveResult; configurationMatches: boolean } | undefined {
        const document = this.worksheet.activeDocument;
        if (!document) {
            return undefined;
        }
        const entry = this.entries.find((item) => item.result.uri === document.uri);
        return entry
            ? {
                  result: entry.result,
                  configurationMatches:
                      entry.result.version === document.version &&
                      entry.configuration === this.session.configuration,
              }
            : undefined;
    }

    get resultsStale(): boolean {
        const entry = this.currentResult;
        const request = this.worksheet.activeDocument;
        return (
            !!entry &&
            (!request ||
                request.uri !== entry.result.uri ||
                request.version !== entry.result.version ||
                entry.configuration !== this.session.configuration)
        );
    }

    selectResult(id: string): void {
        this.selected = id;
        this.session.preferences.set('selectedResultId', id);
        this.session.notify();
    }

    async renameResult(id: string, name: string): Promise<void> {
        if (this.session.busy) {
            throw new Error('Wait for the current operation before changing results.');
        }
        const project = this.session.captureProject();
        const entry = this.entries.find((item) => item.id === id);
        if (!entry || !name.trim()) {
            return;
        }
        if (this.entries.some((item) => item.id !== id && item.name === name.trim())) {
            this.session.error = 'A result with that name already exists.';
            this.session.notify();
            return;
        }
        try {
            if (entry.result.datasetId) {
                await this.session.service().renameResult(entry.result.datasetId, name.trim());
            }
            if (!this.session.isCurrent(project)) {
                throw new Error('The project changed before the result operation completed.');
            }
            this.replaceHistory(
                this.entries.map((item) =>
                    item.id === id ? { ...item, name: name.trim() } : item,
                ),
            );
        } catch (error) {
            if (this.session.isCurrent(project)) {
                this.session.error = this.session.message(error);
                this.session.notify();
            }
            throw error;
        }
        this.session.notify();
    }

    async deleteResult(id: string): Promise<void> {
        if (this.session.busy) {
            throw new Error('Wait for the current operation before changing results.');
        }
        const project = this.session.captureProject();
        const entry = this.entries.find((item) => item.id === id);
        try {
            if (entry?.result.datasetId) {
                await this.session.service().deleteResult(entry.result.datasetId);
            }
            if (!this.session.isCurrent(project)) {
                throw new Error('The project changed before the result operation completed.');
            }
            this.replaceHistory(this.entries.filter((item) => item.id !== id));
        } catch (error) {
            if (this.session.isCurrent(project)) {
                this.session.error = this.session.message(error);
                this.session.notify();
            }
            throw error;
        }
        this.session.notify();
    }

    async resultPage(datasetId: string, query: ResultPageQuery): Promise<ResultPage> {
        const project = this.session.captureProject();
        const entry = this.entries.find((item) => item.result.datasetId === datasetId);
        const contentRevision = entry?.result.contentRevision;
        const page = await (this.resultStore ||= new PiesResultStore(this.session.service())).page(
            datasetId,
            query,
        );
        if (!this.session.isCurrent(project)) {
            throw new Error('The project changed while loading result data.');
        }
        const current = this.entries.find((item) => item.result.datasetId === datasetId);
        if (
            (entry && (!current || current.result.contentRevision !== contentRevision)) ||
            (contentRevision !== undefined &&
                page.contentRevision !== undefined &&
                contentRevision !== page.contentRevision)
        ) {
            throw new Error(
                'The result contents changed while loading data. Select the row again.',
            );
        }
        return page;
    }

    resultColumns(entryId: string): string[] {
        const entry = this.entries.find((item) => item.id === entryId);
        return [
            ...(this.columnPreferences[entryId] ??
                entry?.visibleColumns ??
                entry?.result.columns ??
                []),
        ];
    }

    async setResultColumns(entryId: string, columns: string[]): Promise<void> {
        const project = this.session.captureProject();
        const entry = this.entries.find((item) => item.id === entryId);
        if (!entry) {
            return;
        }
        const chosen = [
            ...new Set(columns.filter((column) => entry.result.columns.includes(column))),
        ];
        this.columnPreferences = { ...this.columnPreferences, [entryId]: chosen };
        this.revision++;
        this.session.preferences.set('columns', this.columnPreferences);
        this.session.notify();
        if (entry.result.datasetId) {
            try {
                await this.session.service().setResultColumns(entry.result.datasetId, chosen);
            } catch (error) {
                if (this.session.isCurrent(project)) {
                    this.session.error = this.session.message(error);
                    this.session.notify();
                }
            }
        }
    }

    async reuseResultGuesses(
        entryId: string,
        rowIndex: number,
        expected: ExpectedDocument | undefined = this.worksheet.activeDocument,
    ): Promise<void> {
        const entry = this.entries.find((item) => item.id === entryId);
        const source = this.worksheet.activeDocument;
        const project = this.session.captureProject();
        if (
            expected &&
            ((expected.projectId !== undefined && expected.projectId !== this.session.projectId) ||
                expected.uri !== source?.uri ||
                expected.version !== source.version)
        ) {
            throw new Error('The worksheet changed; select the action again.');
        }
        if (
            !entry ||
            !source ||
            entry.result.uri !== source.uri ||
            !this.worksheet.analysisCurrent ||
            this.session.busy
        ) {
            throw new Error(
                'Select a result from the current checked worksheet while no calculation is running.',
            );
        }
        const contentRevision = entry.result.contentRevision;
        const page = entry.result.datasetId
            ? await this.resultPage(entry.result.datasetId, { offset: rowIndex, limit: 1 })
            : undefined;
        const values = page ? page.rows[0] : entry.result.rows[rowIndex];
        const outcome = page ? page.rowOutcomes?.[0] : entry.result.rowOutcomes?.[rowIndex];
        const current = this.entries.find((item) => item.id === entryId);
        if (!current || current.result.contentRevision !== contentRevision) {
            throw new Error(
                'The result contents changed while loading values. Select the row again.',
            );
        }
        if (outcome?.status === 'failed') {
            throw new Error('A failed result row cannot be reused as initial guesses.');
        }
        if (
            !values ||
            !this.session.isCurrent(project) ||
            this.worksheet.activeDocument?.uri !== source.uri ||
            this.worksheet.activeDocument.version !== source.version ||
            this.session.busy
        ) {
            throw new Error('The worksheet or project changed while loading result values.');
        }
        await this.worksheet.reuseGuesses(values, source);
    }

    setResultExporter(exporter: (entry: ResultEntry, columns?: string[]) => Promise<void>): void {
        this.resultExporter = exporter;
    }

    async exportResultCsv(entryId: string, columns?: readonly string[]): Promise<void> {
        const project = this.session.captureProject();
        const entry = this.entries.find((item) => item.id === entryId);
        if (!entry) {
            return;
        }
        try {
            if (this.resultExporter) {
                await this.resultExporter(entry, columns ? [...columns] : undefined);
            } else {
                this.selected = entryId;
                this.exportCsv(columns);
            }
        } catch (error) {
            if (this.session.isCurrent(project)) {
                this.session.error = this.session.message(error);
                this.session.notify();
            }
            throw error;
        }
    }

    exportCsv(selectedColumns?: readonly string[]): void {
        const entry = this.currentResult;
        if (!entry) {
            return;
        }
        const escape = (value: unknown): string =>
            '"' + String(value ?? '').replace(/"/g, '""') + '"';
        const columns = selectedColumns
            ? selectedColumns.filter((column) => entry.result.columns.includes(column))
            : entry.result.columns;
        const outcomeColumns: string[] = [];
        for (const base of ['_pies_status', '_pies_residual', '_pies_message']) {
            let name = base;
            let suffix = 1;
            while (columns.includes(name) || outcomeColumns.includes(name)) {
                name = `${base}_${suffix++}`;
            }
            outcomeColumns.push(name);
        }
        const csv = [
            [...columns, ...outcomeColumns].map(escape).join(','),
            ...entry.result.rows.map((row, index) => {
                const outcome = entry.result.rowOutcomes?.[index];
                return [
                    ...columns.map((column) => row[column]),
                    outcome?.status ?? 'unverified',
                    outcome?.residualNorm,
                    outcome?.message,
                ]
                    .map(escape)
                    .join(',');
            }),
        ].join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = (entry.name.replace(/[^a-zA-Z0-9_-]/g, '-') || 'pies-results') + '.csv';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    /** Replace a script's complete result snapshot and all dependent view state together. */
    replaceHistory(entries: readonly ResultHistoryEntry[]): void {
        this.historyRequest++;
        this.entries = entries.map((entry) => ({
            ...entry,
            configuration: entry.configuration ?? -1,
        }));
        this.resultStore?.invalidate();
        this.pruneResultPreferences();
        if (!this.entries.some((item) => item.id === this.selected)) {
            this.selected = this.entries[0]?.id;
        }
        this.session.preferences.set('selectedResultId', this.selected);
    }

    resetForProject(entries: readonly ResultHistoryEntry[], manifest?: ProjectManifest): void {
        if (this.resultsRefresh) {
            clearTimeout(this.resultsRefresh);
        }
        this.resultsRefresh = undefined;
        this.selectedLiveJobId = undefined;
        this.resultStore = new PiesResultStore(this.session.service());
        this.columnPreferences =
            manifest?.columnPreferences ?? this.session.preferences.get('columns', {});
        this.selected =
            manifest?.selectedResultId ??
            this.session.preferences.get<string | undefined>('selectedResultId', undefined);
        this.replaceHistory(entries.map((entry) => ({ ...entry, configuration: -1 })));
    }

    manifestState(): Pick<ProjectManifest, 'results' | 'selectedResultId' | 'columnPreferences'> {
        return {
            results: [...this.entries],
            selectedResultId: this.currentResult?.id,
            columnPreferences: Object.fromEntries(
                Object.entries(this.columnPreferences).map(([id, columns]) => [id, [...columns]]),
            ),
        };
    }

    async acceptSolveResult(
        result: SolveResult,
        configuration: number,
        token: StateToken,
    ): Promise<ResultEntry | undefined> {
        if (!this.session.isCurrent(token)) {
            return undefined;
        }
        const created = Date.now();
        let run = this.entries.length + 1;
        while (this.entries.some((entry) => entry.name === `Run ${run}`)) {
            run++;
        }
        const entry: ResultEntry = {
            id: `${created}-${token.operation}`,
            name: `Run ${run}`,
            created,
            result,
            configuration,
        };
        if (result.datasetId) {
            await this.refreshResults(token);
            if (!this.session.isCurrent(token)) {
                return undefined;
            }
            const stored = this.entries.find((item) => item.result.datasetId === result.datasetId);
            if (stored) {
                this.entries = this.entries.map((item) =>
                    item === stored ? { ...item, configuration } : item,
                );
                this.selected = stored.id;
                this.session.preferences.set('selectedResultId', stored.id);
                this.revision++;
                return { ...stored, configuration };
            }
        } else {
            this.replaceHistory([entry, ...this.entries]);
            this.selected = entry.id;
            this.session.preferences.set('selectedResultId', entry.id);
        }
        return entry;
    }

    acceptLiveDataset(entry: ResultHistoryEntry, jobId: string): void {
        if (this.selectedLiveJobId === jobId) {
            return;
        }
        const accepted = {
            ...entry,
            configuration: entry.configuration ?? this.session.configuration,
        };
        this.replaceHistory([accepted, ...this.entries.filter((item) => item.id !== entry.id)]);
        this.selected = entry.id;
        this.selectedLiveJobId = jobId;
    }

    scheduleRefresh(token: StateToken): void {
        if (this.resultsRefresh || !this.session.isCurrent(token)) {
            return;
        }
        this.resultsRefresh = setTimeout(() => {
            this.resultsRefresh = undefined;
            void this.refreshResults(token).catch((error) => {
                if (this.session.isCurrent(token)) {
                    this.session.error = this.session.message(error);
                    this.session.notify();
                }
            });
        }, 150);
    }

    async refreshResults(token: StateToken = this.session.captureProject()): Promise<void> {
        if (!this.session.service().listResults || !this.session.isCurrent(token)) {
            return;
        }
        const request = ++this.historyRequest;
        const store = (this.resultStore ||= new PiesResultStore(this.session.service()));
        const entries = await store.list();
        if (!this.session.isCurrent(token) || request !== this.historyRequest) {
            return;
        }
        this.replaceHistory(entries);
        this.session.notify();
    }

    private pruneResultPreferences(): void {
        const ids = new Set(this.entries.map((entry) => entry.id));
        this.columnPreferences = Object.fromEntries(
            Object.entries(this.columnPreferences).filter(([id]) => ids.has(id)),
        );
        this.session.preferences.set('columns', this.columnPreferences);
        this.revision++;
    }
}
