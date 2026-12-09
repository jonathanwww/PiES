import * as React from '@theia/core/shared/react';
import type { PiesModuleApi, Immutable, ResultEntry } from './module-sdk/api';
import { usePiesSnapshot } from './module-sdk/react';
import { useResultRun } from './panels/use-result-run';
import { ResultRunHeader } from './panels/result-controls';
import { ResultColumnChooser } from './panels/result-column-chooser';
import { ResultGrid } from './panels/result-grid';
import '../../style/pies-results.css';

/** A bounded, bidirectionally paginated table; even 5,000 columns create at most 12 visible cells per row. */
export function ResultsPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const results = usePiesSnapshot(api.results);
    const jobs = usePiesSnapshot(api.jobs);
    const entry = results.current;
    if (!entry) {
        return (
            <div className="pies-results-panel">
                <div className="pies-results-empty">
                    <i
                        className={
                            'codicon codicon-' +
                            (jobs.busy === 'solve' ? 'loading pies-spin' : 'table')
                        }
                        aria-hidden="true"
                    />
                    <h3>
                        {jobs.busy === 'solve'
                            ? 'Solving your system…'
                            : 'Your solutions appear here'}
                    </h3>
                    <p>
                        {jobs.busy === 'solve'
                            ? 'Keep editing while the calculation runs, or use Stop in the bottom bar.'
                            : 'Solve a worksheet to compare named runs, inspect every solution, and export values.'}
                    </p>
                    {jobs.error && (
                        <p className="pies-results-error" role="alert">
                            {jobs.error}
                        </p>
                    )}
                </div>
            </div>
        );
    }
    return <RunResults key={entry.id} api={api} entry={entry} />;
}

function RunResults({
    api,
    entry,
}: {
    api: PiesModuleApi;
    entry: Immutable<ResultEntry>;
}): React.ReactElement {
    const model = useResultRun(api, entry);
    const {
        selectedRow,
        reuseDisabledReason,
        result,
        document,
        act,
        historyBusy,
        chosen,
        feedback,
    } = model;
    return (
        <section className="pies-results-panel" aria-label="Results table">
            <ResultRunHeader model={model} />
            <ResultColumnChooser model={model} />
            <ResultGrid model={model} />

            <div className="pies-results-reuse">
                <div>
                    <strong>
                        {selectedRow === undefined
                            ? 'Select one solution'
                            : `Solution ${(selectedRow + 1).toLocaleString()} selected`}
                    </strong>
                    <p>
                        {reuseDisabledReason ||
                            'Copy finite values matching this worksheet’s variables into its initial guesses.'}
                    </p>
                </div>
                <button
                    className="pies-button"
                    disabled={!!reuseDisabledReason}
                    title={reuseDisabledReason || undefined}
                    onClick={() => {
                        const latest = api.results.snapshot().current;
                        if (
                            latest?.id !== entry.id ||
                            latest.result.datasetId !== result.datasetId ||
                            selectedRow === undefined ||
                            !document.active
                        ) {
                            return;
                        }
                        act(
                            api.results.reuse(entry.id, selectedRow, document.active),
                            `Initial guesses updated from solution ${selectedRow + 1}.`,
                        );
                    }}
                >
                    <i className="codicon codicon-arrow-swap" aria-hidden="true" />
                    Use as initial guesses
                </button>
            </div>
            <div className="pies-results-exports">
                <button
                    className="pies-button"
                    disabled={historyBusy || !result.columns.length}
                    onClick={() => act(api.results.export(entry.id))}
                >
                    <i className="codicon codicon-export" aria-hidden="true" />
                    Export all CSV
                </button>
                <button
                    className="pies-button"
                    disabled={historyBusy || !chosen.length}
                    onClick={() => act(api.results.export(entry.id, chosen))}
                >
                    Export chosen columns CSV
                </button>
                <span>Exports include every solution in original order.</span>
            </div>
            <p className="pies-results-feedback" role="status" aria-live="polite">
                {feedback}
            </p>
        </section>
    );
}
