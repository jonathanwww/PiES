import * as React from '@theia/core/shared/react';

export const format = (value: unknown): string =>
    typeof value === 'number'
        ? Number.isInteger(value) && Math.abs(value) < 1e8
            ? String(value)
            : value.toPrecision(7).replace(/\.?0+(e|$)/, '$1')
        : String(value ?? '—');

export function Empty({
    icon,
    title,
    text,
    children,
}: {
    icon: string;
    title: string;
    text: string;
    children?: React.ReactNode;
}): React.ReactElement {
    return (
        <div className="pies-empty">
            <div className="pies-empty-icon">
                <i className={'codicon codicon-' + icon} aria-hidden="true" />
            </div>
            <h3>{title}</h3>
            <p>{text}</p>
            {children && <div className="pies-empty-actions">{children}</div>}
        </div>
    );
}
