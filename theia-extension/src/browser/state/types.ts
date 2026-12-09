import type {
    AnalyzeRequest,
    ResultHistoryEntry,
    UnitMetadata,
    VariableInfo,
} from '../../common/pies-protocol';

export type WorksheetSource = Readonly<
    Pick<AnalyzeRequest, 'uri' | 'version' | 'text' | 'syntax' | 'projectId'>
>;
export type WorksheetRequest = WorksheetSource & {
    readonly variables?: Readonly<Record<string, Readonly<Partial<VariableInfo>>>>;
    readonly parameters?: Readonly<Record<string, Readonly<UnitMetadata>>>;
    readonly functions?: Readonly<Record<string, Readonly<UnitMetadata>>>;
};

/** Detached metadata for worker requests and saved project snapshots. */
export function metadataSnapshot<T extends object>(
    value: Record<string, T> = {},
): Record<string, T> {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, { ...item }]));
}

/** Freeze detached source and metadata together before handing a request to a worker. */
export function worksheetSnapshot(request: WorksheetRequest): WorksheetRequest {
    const freezeMetadata = <T extends object>(value?: Record<string, T>): Record<string, T> =>
        Object.freeze(
            Object.fromEntries(
                Object.entries(value || {}).map(([name, item]) => [
                    name,
                    Object.freeze({ ...item }),
                ]),
            ),
        );
    return Object.freeze({
        ...request,
        variables: freezeMetadata(request.variables),
        parameters: freezeMetadata(request.parameters),
        functions: freezeMetadata(request.functions),
    });
}

export interface ResultEntry extends ResultHistoryEntry {
    configuration: number;
}

/** Captures the target worksheet before an asynchronous action starts. */
export interface ExpectedDocument {
    projectId?: string;
    uri: string;
    version: number;
}
