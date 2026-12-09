import { injectable } from '@theia/core/shared/inversify';
import { StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { StatusBarViewModel } from '@theia/core/lib/browser/status-bar/status-bar-view-model';

// Theia's EditorContribution, MonacoStatusBarContribution, and language-status
// service publish these controls again whenever the active editor changes.
const EDITOR_CONTROLS = new Set([
    'editor-status-encoding',
    'editor-status-eol',
    'editor-status-tabbing-config',
    'editor-status-language',
    'editor-language-status-items',
    'editor-formatter-status',
]);

/**
 * Keep PiES's status bar focused on calculation and useful application status.
 * Filter native editor controls at insertion, rather than hiding the bar or
 * racing asynchronous publishers with later removals. Their editor commands
 * remain available, and every other status contribution passes through.
 */
@injectable()
export class PiesStatusBarViewModel extends StatusBarViewModel {
    override set(id: string, entry: StatusBarEntry): void {
        if (!EDITOR_CONTROLS.has(id)) {
            super.set(id, entry);
        }
    }
}
