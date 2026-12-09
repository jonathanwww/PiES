import * as React from '@theia/core/shared/react';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { InMemoryResources } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import * as monaco from '@theia/monaco-editor-core';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import type { PiesModuleApi } from '../module-sdk/api';

type PythonEditorKind = 'namespace' | 'script';
export interface PythonEditorProps {
    api: PiesModuleApi;
    kind: PythonEditorKind;
    resources: InMemoryResources;
    models: MonacoTextModelService;
}
let nextBuffer = 0;
const viewStates = new WeakMap<
    PiesModuleApi,
    Partial<Record<PythonEditorKind, monaco.editor.ICodeEditorViewState>>
>();

/** Independent embedded editor models never replace the active equation editor. */
export function PythonCodeEditor({
    api,
    kind,
    resources,
    models,
}: PythonEditorProps): React.ReactElement {
    const host = React.useRef<HTMLDivElement>(null);
    const [error, setError] = React.useState('');
    React.useEffect(() => {
        const element = host.current;
        if (!element) {
            return;
        }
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
                if (disposed) {
                    disposables.dispose();
                    return;
                }
                reference.object.suppressOpenEditorWhenDirty = true;
                const model = reference.object.textEditorModel;
                monaco.editor.setModelLanguage(model, 'python');
                const latestCode = api.python.code(kind);
                if (model.getValue() !== latestCode) {
                    model.setValue(latestCode);
                }
                editor = monaco.editor.create(element, {
                    model,
                    automaticLayout: true,
                    minimap: { enabled: false },
                    fontSize: 12,
                    lineNumbers: 'on',
                    scrollBeyondLastLine: false,
                    wordWrap: 'on',
                    ariaLabel:
                        kind === 'namespace' ? 'Python namespace code' : 'Python script code',
                    tabSize: 4,
                    insertSpaces: true,
                    contextmenu: true,
                    fixedOverflowWidgets: true,
                    padding: { top: 10, bottom: 10 },
                });
                disposables.push(editor);
                const savedView = viewStates.get(api)?.[kind];
                if (savedView) {
                    editor.restoreViewState(savedView);
                }
                disposables.push(
                    api.python.subscribe(() => {
                        const nextCode = api.python.code(kind);
                        if (model.getValue() !== nextCode) {
                            model.setValue(nextCode);
                        }
                    }),
                );
                disposables.push(
                    editor.onDidChangeModelContent(() => {
                        api.python.setCode(kind, model.getValue());
                    }),
                );
                disposables.push(
                    editor.addAction({
                        id: `pies.run-${kind}`,
                        label: kind === 'namespace' ? 'Apply namespace' : 'Run script',
                        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
                        run: () => api.python.execute(kind, api.documents.snapshot().active),
                    }),
                );
            } catch (failure) {
                settled = true;
                disposables.dispose();
                if (!disposed) {
                    setError(
                        `Unable to open the Python editor: ${failure instanceof Error ? failure.message : String(failure)}`,
                    );
                }
            }
        })();
        return () => {
            disposed = true;
            const savedView = editor?.saveViewState();
            if (savedView) {
                viewStates.set(api, { ...viewStates.get(api), [kind]: savedView });
            }
            // Keep the resource alive until an in-flight acquisition settles. Its
            // late reference is then released without mounting an editor.
            if (settled) {
                disposables.dispose();
            }
        };
    }, [api, kind, resources, models]);
    return (
        <>
            {error && (
                <div className="pies-message error" role="alert">
                    {error}
                </div>
            )}
            <div className="pies-python-editor" ref={host} />
        </>
    );
}
