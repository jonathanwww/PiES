import type { DocumentRevision, Immutable, SnapshotSource } from './api';

/** Clone before freezing: modules cannot mutate host data, even through casts. */
export function immutable<T>(value: T): Immutable<T> {
    if (!value || typeof value !== 'object') {
        return value as Immutable<T>;
    }
    const copy = Array.isArray(value)
        ? value.map((item) => immutable(item))
        : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutable(item)]));
    return Object.freeze(copy) as Immutable<T>;
}

/** Small host-independent channel; unchanged sources never wake their subscribers. */
export class SnapshotChannel<T> implements SnapshotSource<T> {
    protected value: Immutable<T>;
    protected readonly listeners = new Set<() => void>();
    constructor(initial: T) {
        this.value = immutable(initial);
    }
    readonly snapshot = (): Immutable<T> => this.value;
    readonly subscribe = (listener: () => void): { dispose(): void } => {
        this.listeners.add(listener);
        return {
            dispose: () => {
                this.listeners.delete(listener);
            },
        };
    };
    publish(value: T): void {
        this.value = immutable(value);
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch (error) {
                // A contributed module must not interrupt other channels or subscribers.
                console.error('PiES module subscriber failed:', error);
            }
        }
    }
    dispose(): void {
        this.listeners.clear();
    }
}

export function assertRevision(
    actual: DocumentRevision | undefined,
    expected: DocumentRevision,
): void {
    if (
        !expected.projectId ||
        !actual ||
        actual.projectId !== expected.projectId ||
        actual.uri !== expected.uri ||
        actual.version !== expected.version
    ) {
        throw new Error('The worksheet changed. Refresh the module and retry the action.');
    }
}
