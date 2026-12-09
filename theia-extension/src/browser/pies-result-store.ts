import {
    PiesService,
    ResultHistoryEntry,
    ResultPage,
    ResultPageQuery,
} from '../common/pies-protocol';

/** Frontend holds metadata only. Dataset pages are bounded and invalidated explicitly. */
export class PiesResultStore {
    private readonly pages = new Map<string, Promise<ResultPage>>();
    constructor(private readonly service: PiesService) {}
    list(): Promise<ResultHistoryEntry[]> {
        return this.service.listResults();
    }
    page(datasetId: string, query: ResultPageQuery): Promise<ResultPage> {
        const bounded = {
            ...query,
            offset: Math.max(0, Math.floor(query.offset)),
            limit: Math.max(1, Math.min(500, Math.floor(query.limit))),
        };
        const key = JSON.stringify([datasetId, bounded]);
        let page = this.pages.get(key);
        if (!page) {
            page = this.service.resultPage(datasetId, bounded).catch((error) => {
                this.pages.delete(key);
                throw error;
            });
            this.pages.set(key, page);
            while (this.pages.size > 8) {
                this.pages.delete(this.pages.keys().next().value!);
            }
        }
        return page;
    }
    invalidate(): void {
        this.pages.clear();
    }
}
