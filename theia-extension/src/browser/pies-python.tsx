import * as React from '@theia/core/shared/react';
import type { PiesModuleApi } from './module-sdk/api';
import { usePiesSnapshot } from './module-sdk/react';
import { PythonCodeEditor, PythonEditorProps } from './panels/python-code-editor';

export function PythonPanel({
    api,
    kind,
    resources,
    models,
    command,
}: PythonEditorProps & { command: (id: string) => void }): React.ReactElement {
    const python = usePiesSnapshot(api.python);
    const jobs = usePiesSnapshot(api.jobs);
    const output = usePiesSnapshot(api.output);
    const namespace = kind === 'namespace';
    const dirty = namespace && python.appliedNamespace !== python.namespace;
    return (
        <>
            <div className="pies-section-heading">
                <div>
                    <h3>{namespace ? 'Equation namespace' : 'Python script'}</h3>
                    <p>
                        {namespace
                            ? 'Define functions and constants for your equations.'
                            : 'Inspect results or update the current equation system.'}
                    </p>
                </div>
                {dirty && <span className="pies-badge warning">Unapplied changes</span>}
            </div>
            <PythonCodeEditor api={api} kind={kind} resources={resources} models={models} />
            <div className="pies-python-actions">
                <button
                    className="pies-button primary"
                    disabled={!!jobs.busy}
                    onClick={() => {
                        void api.python.execute(kind, api.documents.snapshot().active);
                    }}
                >
                    <i className="codicon codicon-play" />
                    {namespace ? 'Apply namespace' : 'Run script'}
                </button>
                <span>Ctrl / ⌘ + Enter</span>
                <button className="pies-button subtle" onClick={() => command('pies.panel.output')}>
                    Output
                </button>
            </div>
            {!namespace && (
                <p className="pies-note">
                    Use EqSys to edit equations, parameters, units and guesses. Results.entries
                    contains named runs; Results.rows reads the latest dataset on demand. Script
                    variables are fresh on each run; use the Namespace tab for reusable definitions.
                    Equation edits support Undo.
                </p>
            )}
            {!namespace && python.pendingDocumentChange && (
                <div className="pies-message warning">
                    <p>
                        The worksheet changed while the script ran. Review its proposed changes in a
                        separate worksheet.
                    </p>
                    <button
                        className="pies-button"
                        onClick={() => command('pies.reviewScriptChanges')}
                    >
                        Open proposed worksheet
                    </button>
                </div>
            )}
            {namespace && python.symbols.length > 0 && (
                <div className="pies-symbol-list">
                    <span className="pies-eyebrow">AVAILABLE SYMBOLS</span>
                    <div>
                        {python.symbols.slice(0, 40).map((symbol) => (
                            <span key={symbol.name} title={symbol.signature || symbol.kind}>
                                {symbol.name}
                            </span>
                        ))}
                        {python.symbols.length > 40 && (
                            <span>+{python.symbols.length - 40} more symbols</span>
                        )}
                    </div>
                </div>
            )}
            {output.latest && (
                <div className="pies-output">
                    <div>
                        <span>LATEST OUTPUT</span>
                    </div>
                    <pre>{output.latest}</pre>
                </div>
            )}
        </>
    );
}

export function OutputPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const output = usePiesSnapshot(api.output);
    return (
        <>
            <div className="pies-section-heading">
                <div>
                    <h3>Calculation log</h3>
                    <p>{output.entries.length} messages · latest 200 retained</p>
                </div>
                <button
                    className="pies-button"
                    disabled={!output.entries.length}
                    onClick={() => api.output.clear()}
                >
                    Clear output
                </button>
            </div>
            <div className="pies-log" role="log" aria-label="PiES output" aria-live="polite">
                {output.entries.length ? (
                    output.entries.map((entry) => (
                        <section key={entry.id} className={entry.error ? 'error' : ''}>
                            <header>
                                <b>{entry.title}</b>
                                <time>{new Date(entry.time).toLocaleTimeString()}</time>
                            </header>
                            <pre>{entry.text}</pre>
                        </section>
                    ))
                ) : (
                    <p className="pies-note">Solver, script and namespace messages appear here.</p>
                )}
            </div>
        </>
    );
}
