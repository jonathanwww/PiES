import * as React from '@theia/core/shared/react';
import type { Immutable, SnapshotSource } from './api';

/** Subscribes only to the requested capability; safe for server rendering and mocks. */
export function usePiesSnapshot<T>(source: SnapshotSource<T>): Immutable<T> {
    const subscribe = React.useCallback(
        (notify: () => void) => {
            const disposable = source.subscribe(notify);
            return () => disposable.dispose();
        },
        [source],
    );
    return React.useSyncExternalStore(subscribe, source.snapshot, source.snapshot);
}
