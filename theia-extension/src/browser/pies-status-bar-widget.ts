import type * as React from '@theia/core/shared/react';
import { injectable } from '@theia/core/shared/inversify';
import { StatusBarImpl } from '@theia/core/lib/browser/status-bar/status-bar';
import { StatusBarViewEntry } from '@theia/core/lib/browser/status-bar/status-bar-types';

/** Add keyboard activation and disabled semantics to the native PiES controls. */
@injectable()
export class PiesStatusBarWidget extends StatusBarImpl {
    protected override createAttributes(
        viewEntry: StatusBarViewEntry,
    ): React.Attributes & React.HTMLAttributes<HTMLElement> {
        const attributes = super.createAttributes(viewEntry);
        if (viewEntry.id.startsWith('pies-')) {
            const disabled = viewEntry.entry.className?.includes('pies-status-disabled') || false;
            if (viewEntry.entry.accessibilityInformation?.role === 'button') {
                attributes['aria-disabled'] = disabled;
                attributes.tabIndex = disabled ? -1 : 0;
            } else if (viewEntry.entry.command) {
                attributes.tabIndex = 0;
            }
            if (viewEntry.entry.command && !disabled) {
                attributes.onKeyDown = (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        this.triggerCommand(viewEntry.entry)();
                    }
                };
            }
            if (viewEntry.id === 'pies-equations') {
                attributes['aria-live'] = 'polite';
            }
        }
        return attributes;
    }
}
