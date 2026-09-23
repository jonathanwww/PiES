import * as React from '@theia/core/shared/react';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { InMemoryResources } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import * as monaco from '@theia/monaco-editor-core';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import type { PiesModuleApi } from './module-sdk/api';
import { usePiesSnapshot } from './module-sdk/react';

type PythonEditorKind = 'namespace' | 'script';
interface PythonEditorProps {
    api: PiesModuleApi;
    kind: PythonEditorKind;
    resources: InMemoryResources;
    models: MonacoTextModelService;
}
let nextBuffer = 0;
const viewStates = new WeakMap<PiesModuleApi, Partial<Record<PythonEditorKind, monaco.editor.ICodeEditorViewState>>>();

/** Independent embedded editor models never replace the active equation editor. */
function PythonCodeEditor({ api, kind, resources, models }: PythonEditorProps): React.ReactElement {
    const host = React.useRef<HTMLDivElement>(null);
    const [error, setError] = React.useState('');
    React.useEffect(() => {
        const element = host.current;
        if (!element) { return; }
        setError('');
        const code = api.python.code(kind);
        const uri = new URI(`pies-buffer:/${kind}/${++nextBuffer}.py`);
        const disposables = new DisposableCollection(resources.add(uri, code));
        let disposed = false;
        let settled = false;
        let editor: monaco.editor.IStandaloneCodeEditor | undefined;
        void (async () => {
            try {
                // All Monaco features resolve the same Theia-owned model, including
                // symbol highlighting. An anonymous createModel bypasses that registry.
                const reference = await models.createModelReference(uri);
                disposables.push(reference);
                settled = true;
                if (disposed) { disposables.dispose(); return; }
                reference.object.suppressOpenEditorWhenDirty = true;
                const model = reference.object.textEditorModel;
                monaco.editor.setModelLanguage(model, 'python');
                const latestCode = api.python.code(kind);
                if (model.getValue() !== latestCode) { model.setValue(latestCode); }
                editor = monaco.editor.create(element, {
                    model, automaticLayout: true, minimap: { enabled: false }, fontSize: 12,
                    lineNumbers: 'on', scrollBeyondLastLine: false, wordWrap: 'on',
                    ariaLabel: kind === 'namespace' ? 'Python namespace code' : 'Python script code',
                    tabSize: 4, insertSpaces: true, contextmenu: true,
                    fixedOverflowWidgets: true, padding: { top: 10, bottom: 10 }
                });
                disposables.push(editor);
                const savedView = viewStates.get(api)?.[kind];
                if (savedView) { editor.restoreViewState(savedView); }
                disposables.push(api.python.subscribe(() => {
                    const nextCode = api.python.code(kind);
                    if (model.getValue() !== nextCode) { model.setValue(nextCode); }
                }));
                disposables.push(editor.onDidChangeModelContent(() => {
                    api.python.setCode(kind, model.getValue());
                }));
                disposables.push(editor.addAction({ id: `pies.run-${kind}`, label: kind === 'namespace' ? 'Apply namespace' : 'Run script',
                    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
                    run: () => api.python.execute(kind, api.documents.snapshot().active) }));
            } catch (failure) {
                settled = true;
                disposables.dispose();
                if (!disposed) { setError(`Unable to open the Python editor: ${failure instanceof Error ? failure.message : String(failure)}`); }
            }
        })();
        return () => {
            disposed = true;
            const savedView = editor?.saveViewState();
            if (savedView) { viewStates.set(api, { ...viewStates.get(api), [kind]: savedView }); }
            // Keep the resource alive until an in-flight acquisition settles. Its
            // late reference is then released without mounting an editor.
            if (settled) { disposables.dispose(); }
        };
    }, [api, kind, resources, models]);
    return <>{error && <div className="pies-message error" role="alert">{error}</div>}<div className="pies-python-editor" ref={host} /></>;
}

export function PythonPanel({ api, kind, resources, models, command }: PythonEditorProps & { command: (id: string) => void }): React.ReactElement {
    const python = usePiesSnapshot(api.python);
    const jobs = usePiesSnapshot(api.jobs);
    const output = usePiesSnapshot(api.output);
    const namespace = kind === 'namespace';
    const dirty = namespace && python.appliedNamespace !== python.namespace;
    return <>
        <div className="pies-section-heading"><div><h3>{namespace ? 'Equation namespace' : 'Python script'}</h3><p>{namespace ? 'Define functions and constants for your equations.' : 'Inspect results or update the current equation system.'}</p></div>{dirty && <span className="pies-badge warning">Unapplied changes</span>}</div>
        <PythonCodeEditor api={api} kind={kind} resources={resources} models={models} />
        <div className="pies-python-actions"><button className="pies-button primary" disabled={!!jobs.busy} onClick={() => { void (api.python.execute(kind, api.documents.snapshot().active)); }}><i className="codicon codicon-play" />{namespace ? 'Apply namespace' : 'Run script'}</button><span>Ctrl / ⌘ + Enter</span><button className="pies-button subtle" onClick={() => command('pies.panel.output')}>Output</button></div>
        {!namespace && <p className="pies-note">Use EqSys to edit equations, parameters, units and guesses. Results.entries contains named runs; Results.rows reads the latest dataset on demand. Script variables are fresh on each run; use the Namespace tab for reusable definitions. Equation edits support Undo.</p>}
        {!namespace && python.pendingDocumentChange && <div className="pies-message warning"><p>The worksheet changed while the script ran. Review its proposed changes in a separate worksheet.</p><button className="pies-button" onClick={() => command('pies.reviewScriptChanges')}>Open proposed worksheet</button></div>}
        {namespace && python.symbols.length > 0 && <div className="pies-symbol-list"><span className="pies-eyebrow">AVAILABLE SYMBOLS</span><div>{python.symbols.slice(0, 40).map(symbol => <span key={symbol.name} title={symbol.signature || symbol.kind}>{symbol.name}</span>)}{python.symbols.length > 40 && <span>+{python.symbols.length - 40} more symbols</span>}</div></div>}
        {output.latest && <div className="pies-output"><div><span>LATEST OUTPUT</span></div><pre>{output.latest}</pre></div>}
    </>;
}

export function OutputPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const output = usePiesSnapshot(api.output);
    return <>
        <div className="pies-section-heading"><div><h3>Calculation log</h3><p>{output.entries.length} messages · latest 200 retained</p></div><button className="pies-button" disabled={!output.entries.length} onClick={() => api.output.clear()}>Clear output</button></div>
        <div className="pies-log" role="log" aria-label="PiES output" aria-live="polite">{output.entries.length ? output.entries.map(entry => <section key={entry.id} className={entry.error ? 'error' : ''}><header><b>{entry.title}</b><time>{new Date(entry.time).toLocaleTimeString()}</time></header><pre>{entry.text}</pre></section>) : <p className="pies-note">Solver, script and namespace messages appear here.</p>}</div>
    </>;
}
