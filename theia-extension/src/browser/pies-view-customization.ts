import { injectable } from '@theia/core/shared/inversify';
import { OutlineViewContribution } from '@theia/outline-view/lib/browser/outline-view-contribution';

/**
 * PiES uses its Objects and Graph panels instead of the generic Outline view.
 * Keep OutlineViewService and its factories available for Monaco and breadcrumbs;
 * suppress only the standalone view and its user-facing entry points.
 */
@injectable()
export class PiesOutlineViewContribution extends OutlineViewContribution {
    override async initializeLayout(): Promise<void> {}

    override registerCommands(): void {}

    override registerMenus(): void {}

    override registerKeybindings(): void {}

    // The native toolbar registration eagerly creates its Outline widget.
    override async registerToolbarItems(): Promise<void> {}

    onDidInitializeLayout(): void {
        // Also remove a view persisted by an earlier application version.
        // Looking up an existing widget avoids creating one on a fresh layout.
        this.tryGetWidget()?.dispose();
    }
}
