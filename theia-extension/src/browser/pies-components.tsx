import * as React from '@theia/core/shared/react';

export const format = (value: unknown): string => typeof value === 'number' ? (Number.isInteger(value) && Math.abs(value) < 1e8 ? String(value) : value.toPrecision(7).replace(/\.?0+(e|$)/, '$1')) : String(value ?? '—');

export function Empty({ icon, title, text, children }: { icon: string; title: string; text: string; children?: React.ReactNode }): React.ReactElement {
    return <div className="pies-empty"><div className="pies-empty-icon"><i className={'codicon codicon-' + icon} aria-hidden="true" /></div><h3>{title}</h3><p>{text}</p>{children && <div className="pies-empty-actions">{children}</div>}</div>;
}

export function NumberField({ value, onCommit, positive, integer, label, nullable = false }: { value?: number | null; onCommit: (value: number | null) => void; positive?: boolean; integer?: boolean; label?: string; nullable?: boolean }): React.ReactElement {
    const [text, setText] = React.useState(value === undefined || value === null ? '' : String(value));
    const [invalid, setInvalid] = React.useState(false);
    React.useEffect(() => { setText(value === undefined || value === null ? '' : String(value)); setInvalid(false); }, [value]);
    const commit = (): void => {
        const number = text.trim() === '' ? null : Number(text);
        if ((number === null && !nullable) || (number !== null && (!Number.isFinite(number) || (positive && number <= 0) || (integer && !Number.isInteger(number))))) { setInvalid(true); return; }
        setInvalid(false);
        if (number !== (value ?? null)) { onCommit(number); }
    };
    return <input className={invalid ? 'invalid' : ''} type="text" inputMode="decimal" aria-label={label} aria-invalid={invalid} title={invalid ? 'Enter a valid number.' : undefined} value={text} placeholder={nullable ? '—' : '1'} onChange={event => { setText(event.target.value); setInvalid(false); }} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter') { event.currentTarget.blur(); } }} />;
}
