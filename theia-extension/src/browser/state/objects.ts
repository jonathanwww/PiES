import type { SessionState } from './session';
import type {
    Analysis,
    AnalyzeRequest,
    ObjectKind,
    UnitMetadata,
    VariableInfo,
} from '../../common/pies-protocol';
import { readSetting } from '../pies-project-preferences';
import { metadataSnapshot } from './types';

/** Worksheet object metadata, validation, and script merge conflict handling. */
export class ObjectsState {
    constructor(private readonly session: SessionState) {}

    private variableSettings = readSetting<Record<string, Record<string, Partial<VariableInfo>>>>(
        'variables',
        {},
    );

    private parameterSettings = readSetting<Record<string, Record<string, UnitMetadata>>>(
        'parameters',
        {},
    );

    private functionSettings = readSetting<Record<string, Record<string, UnitMetadata>>>(
        'functions',
        {},
    );

    snapshot(uri: string): Pick<AnalyzeRequest, 'variables' | 'parameters' | 'functions'> {
        return {
            variables: metadataSnapshot(this.variableSettings[uri]),
            parameters: metadataSnapshot(this.parameterSettings[uri]),
            functions: metadataSnapshot(this.functionSettings[uri]),
        };
    }

    resetForProject(documents: readonly AnalyzeRequest[] = [], migrateDrafts = false): void {
        this.variableSettings = this.session.preferences.get(
            'variables',
            migrateDrafts ? this.variableSettings : {},
        );
        this.parameterSettings = this.session.preferences.get(
            'parameters',
            migrateDrafts ? this.parameterSettings : {},
        );
        this.functionSettings = this.session.preferences.get(
            'functions',
            migrateDrafts ? this.functionSettings : {},
        );
        for (const document of documents) {
            this.variableSettings[document.uri] = metadataSnapshot(document.variables);
            this.parameterSettings[document.uri] = metadataSnapshot(document.parameters);
            this.functionSettings[document.uri] = metadataSnapshot(document.functions);
        }
        for (const kind of ['variables', 'parameters', 'functions'] as const) {
            this.session.preferences.set(kind, this.metadataStore(kind));
        }
    }

    /** Apply a result row through the same metadata ownership/invalidation boundary as edits. */
    reuseGuesses(
        uri: string,
        variables: readonly VariableInfo[],
        values: Readonly<Record<string, unknown>>,
    ): void {
        const existing = { ...this.variableSettings[uri] };
        let reused = 0;
        for (const variable of variables) {
            const value = values[variable.name];
            if (typeof value === 'number' && Number.isFinite(value)) {
                existing[variable.name] = { ...existing[variable.name], initial: value };
                reused++;
            }
        }
        if (!reused) {
            throw new Error('The selected row has no finite values for the current unknowns.');
        }
        this.variableSettings[uri] = existing;
        this.persistMetadata('variables');
    }

    private persistMetadata(kind: ObjectKind): void {
        this.session.preferences.set(kind, this.metadataStore(kind));
    }

    get objectRevision(): number {
        return this.session.configuration;
    }

    variable(info: VariableInfo, uri?: string): VariableInfo {
        return {
            ...info,
            ...(uri ? this.variableSettings[uri]?.[info.name] : undefined),
        };
    }

    objectMetadata(kind: ObjectKind, name: string, uri?: string): Partial<VariableInfo> {
        return uri ? { ...this.metadataStore(kind)[uri]?.[name] } : {};
    }

    /** Validate the complete batch against the supplied checked worksheet before committing it. */
    applyPatch(
        analysis: Readonly<Analysis>,
        kind: ObjectKind,
        names: readonly string[],
        patch: Partial<VariableInfo>,
    ): void {
        const available =
            kind === 'variables'
                ? analysis.variables
                : kind === 'parameters'
                  ? analysis.parameters
                  : analysis.functionDetails;
        const objectMap = new Map((available || []).map((item) => [item.name, item]));
        const known = new Set(objectMap.keys());
        if (names.some((name) => !known.has(name))) {
            throw new Error('One or more objects no longer exist in the current worksheet.');
        }
        for (const [key, value] of Object.entries(patch)) {
            if (!['initial', 'lower', 'upper', 'unit'].includes(key)) {
                throw new Error(`Unsupported object attribute: ${key}`);
            }
            if (key === 'unit' && typeof value !== 'string') {
                throw new Error('A unit must be text.');
            }
            if (
                key !== 'unit' &&
                value !== null &&
                value !== undefined &&
                (typeof value !== 'number' || !Number.isFinite(value))
            ) {
                throw new Error('Guesses and bounds must be finite numbers.');
            }
            if (key === 'initial' && (value === null || value === undefined)) {
                throw new Error('An initial guess must be a finite number.');
            }
        }
        const store = this.metadataStore(kind);
        const document = { ...(store[analysis.uri] || {}) };
        if (kind === 'variables') {
            for (const name of names) {
                const next = { ...objectMap.get(name), ...document[name], ...patch };
                if (next.lower != null && next.upper != null && next.lower >= next.upper) {
                    throw new Error(`Lower bound must be below upper bound for ${name}.`);
                }
            }
        }
        const attributes = kind === 'variables' ? patch : { unit: patch.unit };
        for (const name of names) {
            document[name] = { ...document[name], ...attributes };
        }
        store[analysis.uri] = document;
        this.persistMetadata(kind);
    }

    private metadataStore(kind: ObjectKind): Record<string, Record<string, Partial<VariableInfo>>> {
        return kind === 'variables'
            ? this.variableSettings
            : kind === 'parameters'
              ? this.parameterSettings
              : this.functionSettings;
    }

    mergeScriptMetadata(
        kind: ObjectKind,
        request: AnalyzeRequest,
        incoming?: Record<string, Partial<VariableInfo>>,
    ): void {
        if (!incoming) {
            return;
        }
        const store = this.metadataStore(kind);
        const current = { ...(store[request.uri] || {}) };
        const before = request[kind] || {};
        for (const [name, attributes] of Object.entries(incoming)) {
            const merged: Record<string, unknown> = { ...current[name] };
            for (const [key, value] of Object.entries(attributes)) {
                // Preserve manual metadata edits made while Python was running.
                if (
                    (current[name] as Record<string, unknown>)?.[key] ===
                    (before[name] as Record<string, unknown>)?.[key]
                ) {
                    merged[key] = value;
                }
            }
            current[name] = merged;
        }
        store[request.uri] = current;
        this.session.preferences.set(kind, store);
    }
}
