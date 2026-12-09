import * as React from '@theia/core/shared/react';
import {
    ObjectKind,
    ObjectPatch,
    PatchField,
    fieldLabels,
    parseObjectPatch,
} from './objects-model';

export function AttributeInput({
    name,
    field,
    value,
    disabled,
    commit,
    report,
}: {
    name: string;
    field: PatchField;
    value?: number | string | null;
    disabled: boolean;
    commit: (patch: ObjectPatch) => Promise<boolean>;
    report: (text: string) => void;
}): React.ReactElement {
    const original = value === null || value === undefined ? '' : String(value);
    const [text, setText] = React.useState(original);
    const [invalid, setInvalid] = React.useState(false);
    React.useEffect(() => {
        setText(original);
        setInvalid(false);
    }, [original]);
    const save = async (): Promise<void> => {
        if (text === original) {
            return;
        }
        const parsed = parseObjectPatch({ [field]: text }, new Set([field]));
        if (parsed.error) {
            setInvalid(true);
            report(`${name}: ${parsed.error}`);
            return;
        }
        const saved = await commit(parsed.patch);
        setInvalid(!saved);
    };
    return (
        <input
            aria-label={`${name} ${fieldLabels[field].toLowerCase()}`}
            aria-invalid={invalid}
            className={invalid ? 'invalid' : ''}
            type="text"
            inputMode={field === 'unit' ? 'text' : 'decimal'}
            placeholder="—"
            value={text}
            disabled={disabled}
            onChange={(event) => {
                setText(event.target.value);
                setInvalid(false);
            }}
            onBlur={() => {
                void save();
            }}
            onKeyDown={(event) => {
                if (event.key === 'Enter') {
                    event.currentTarget.blur();
                }
                if (event.key === 'Escape') {
                    setText(original);
                    setInvalid(false);
                }
            }}
        />
    );
}

export function BulkEditor({
    kind,
    count,
    disabled,
    apply,
    close,
    report,
}: {
    kind: ObjectKind;
    count: number;
    disabled: boolean;
    apply: (patch: ObjectPatch) => Promise<boolean>;
    close: () => void;
    report: (text: string) => void;
}): React.ReactElement {
    const fields: PatchField[] =
        kind === 'variables' ? ['initial', 'lower', 'upper', 'unit'] : ['unit'];
    const [enabled, setEnabled] = React.useState<Set<PatchField>>(new Set());
    const [values, setValues] = React.useState<Partial<Record<PatchField, string>>>({});
    return (
        <form
            className="pies-objects-bulk-editor"
            onSubmit={(event) => {
                event.preventDefault();
                const parsed = parseObjectPatch(values, enabled);
                if (parsed.error) {
                    report(parsed.error);
                    return;
                }
                void apply(parsed.patch).then((saved) => {
                    if (saved) {
                        close();
                    }
                });
            }}
        >
            <div className="pies-objects-bulk-title">
                <strong>Choose attributes to change</strong>
                <span>Unchecked attributes stay as they are.</span>
            </div>
            <div className="pies-objects-bulk-fields">
                {fields.map((field) => (
                    <div key={field}>
                        <label>
                            <input
                                type="checkbox"
                                checked={enabled.has(field)}
                                disabled={disabled}
                                onChange={(event) => {
                                    const next = new Set(enabled);
                                    if (event.target.checked) {
                                        next.add(field);
                                    } else {
                                        next.delete(field);
                                    }
                                    setEnabled(next);
                                }}
                            />
                            {fieldLabels[field]}
                        </label>
                        <input
                            aria-label={`New ${fieldLabels[field].toLowerCase()} for selected ${kind}`}
                            type="text"
                            inputMode={field === 'unit' ? 'text' : 'decimal'}
                            disabled={disabled || !enabled.has(field)}
                            value={values[field] || ''}
                            placeholder={
                                !enabled.has(field)
                                    ? 'Unchanged'
                                    : field === 'unit'
                                      ? 'Blank removes unit'
                                      : field === 'initial'
                                        ? 'Enter a number'
                                        : 'Blank removes bound'
                            }
                            onChange={(event) =>
                                setValues((previous) => ({
                                    ...previous,
                                    [field]: event.target.value,
                                }))
                            }
                        />
                    </div>
                ))}
            </div>
            <div className="pies-objects-bulk-actions">
                <button
                    type="button"
                    className="pies-objects-button"
                    disabled={disabled}
                    onClick={close}
                >
                    Cancel
                </button>
                <button
                    type="submit"
                    className="pies-objects-button primary"
                    disabled={disabled || enabled.size === 0}
                >
                    {disabled ? 'Updating…' : `Apply to ${count.toLocaleString()} ${kind}`}
                </button>
            </div>
        </form>
    );
}
