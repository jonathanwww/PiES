import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import { PiesService } from '../common/pies-protocol';
import { AnalysisState } from './state/analysis';
import { DocumentsState } from './state/documents';
import { JobsState } from './state/jobs';
import { ObjectsState } from './state/objects';
import { ProjectsState } from './state/projects';
import { PythonState } from './state/python';
import { ResultsState } from './state/results';
import { SessionState } from './state/session';
import { SettingsState } from './state/settings';
import { WorksheetCoordinator } from './state/worksheet';

export { ResultEntry } from './state/types';
export { SolverSettings, solverSettingsError } from './state/settings';

/**
 * Wires the workbench's state domains to Theia services.
 * Features live in state/; modules consume the stable PiesModuleApi adapter.
 * Service getters defer access until Theia has completed property injection.
 */
@injectable()
export class PiesState {
    @inject(PiesService) protected readonly service!: PiesService;
    @inject(EditorManager) protected readonly editors!: EditorManager;
    @inject(WorkspaceTrustService) protected readonly trust!: WorkspaceTrustService;

    private readonly changed = new Emitter<void>();
    readonly onDidChange: Event<void> = this.changed.event;

    readonly session = new SessionState(
        () => this.service,
        () => this.trust,
        () => this.changed.fire(),
    );
    readonly settings = new SettingsState(this.session);
    readonly documents = new DocumentsState(this.session, () => this.editors);
    readonly objects = new ObjectsState(this.session);
    readonly analysis = new AnalysisState(this.session);
    readonly worksheet = new WorksheetCoordinator(
        this.documents,
        this.objects,
        this.analysis,
        this.session,
    );
    readonly results = new ResultsState(this.worksheet, this.session);
    readonly python = new PythonState(this.worksheet, this.results, this.session);
    readonly jobs = new JobsState(
        this.worksheet,
        this.python,
        this.results,
        this.session,
        this.settings,
    );
    readonly projects = new ProjectsState(
        this.worksheet,
        this.jobs,
        this.python,
        this.results,
        this.session,
        this.settings,
        () => this.editors,
    );
}
