/** Project-scoped drafts. Durable portable state is saved by the project service. */
export class ProjectPreferences {
    constructor(readonly projectId: string) {}
    get<T>(key: string, fallback: T): T {
        try {
            const value = localStorage.getItem(this.key(key));
            return value === null ? fallback : (JSON.parse(value) as T);
        } catch {
            return fallback;
        }
    }
    set(key: string, value: unknown): void {
        try {
            localStorage.setItem(this.key(key), JSON.stringify(value));
        } catch {
            /* Saving a portable project remains available when browser storage is full. */
        }
    }
    private key(key: string): string {
        return `pies:project:${encodeURIComponent(this.projectId)}:${key}`;
    }
}

/** Read old, unscoped drafts only for first-project migration. */
export function readSetting<T>(key: string, fallback: T): T {
    try {
        const value = localStorage.getItem('pies:' + key);
        return value === null ? fallback : (JSON.parse(value) as T);
    } catch {
        return fallback;
    }
}

export function writeSetting(key: string, value: unknown): void {
    try {
        localStorage.setItem('pies:' + key, JSON.stringify(value));
    } catch {
        /* The current session remains usable if browser storage is full. */
    }
}
