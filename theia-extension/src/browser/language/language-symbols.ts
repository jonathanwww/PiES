import * as monaco from '@theia/monaco-editor-core';
import type { Analysis } from '../../common/pies-protocol';

interface SymbolItem {
    name: string;
    key: string;
    kind: monaco.languages.CompletionItemKind;
    detail: string;
}

interface LanguageSnapshot {
    version: number;
    symbols: Map<string, SymbolItem>;
    sorted: SymbolItem[];
}

const MAX_COMPLETIONS = 100;
const MAX_SNAPSHOTS = 20;

/** Indexes completed analyses once and serves bounded editor lookups. */
export class PiesLanguageSymbols {
    private readonly snapshots = new Map<string, LanguageSnapshot>();

    remove(uri: string): void {
        this.snapshots.delete(uri);
    }

    update(analysis: Analysis): void {
        // Index once per completed analysis. Completion does a binary prefix lookup,
        // rather than scanning thousands of equations on every editor request.
        const symbols = new Map<string, SymbolItem>();
        const add = (
            name: string,
            kind: monaco.languages.CompletionItemKind,
            detail: string,
        ): void => {
            symbols.set(name, { name, key: name.toLowerCase(), kind, detail });
        };
        for (const name of analysis.functions) {
            add(
                name,
                monaco.languages.CompletionItemKind.Function,
                'Function available in the PiES namespace',
            );
        }
        for (const variable of analysis.variables) {
            const bounds = `${variable.lower ?? '−∞'} ≤ ${variable.name} ≤ ${variable.upper ?? '∞'}`;
            add(
                variable.name,
                monaco.languages.CompletionItemKind.Variable,
                `Unknown · initial ${variable.initial}${variable.unit ? ` · ${variable.unit}` : ''}\n\n${bounds}`,
            );
        }
        for (const parameter of analysis.parameters) {
            add(
                parameter.name,
                monaco.languages.CompletionItemKind.Constant,
                `Parameter · ${parameter.expression}`,
            );
        }
        const sorted = [...symbols.values()].sort((a, b) =>
            a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
        );
        this.snapshots.delete(analysis.uri);
        this.snapshots.set(analysis.uri, { version: analysis.version, symbols, sorted });
        while (this.snapshots.size > MAX_SNAPSHOTS) {
            this.snapshots.delete(this.snapshots.keys().next().value!);
        }
    }

    complete(
        model: monaco.editor.ITextModel,
        position: monaco.Position,
    ): monaco.languages.CompletionList {
        const word = model.getWordUntilPosition(position);
        const prefix = word.word.toLowerCase();
        const sorted = this.snapshots.get(model.uri.toString())?.sorted || [];
        let low = 0;
        let high = sorted.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (sorted[middle].key < prefix) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        const suggestions: monaco.languages.CompletionItem[] = [];
        while (
            low < sorted.length &&
            suggestions.length < MAX_COMPLETIONS &&
            sorted[low].key.startsWith(prefix)
        ) {
            const symbol = sorted[low++];
            suggestions.push({
                label: symbol.name,
                kind: symbol.kind,
                insertText: symbol.name,
                detail: symbol.detail,
                range: new monaco.Range(
                    position.lineNumber,
                    word.startColumn,
                    position.lineNumber,
                    word.endColumn,
                ),
            });
        }
        return {
            suggestions,
            incomplete: low < sorted.length && sorted[low].key.startsWith(prefix),
        };
    }

    hover(
        model: monaco.editor.ITextModel,
        position: monaco.Position,
    ): monaco.languages.Hover | undefined {
        const snapshot = this.snapshots.get(model.uri.toString());
        if (!snapshot || snapshot.version !== model.getVersionId()) {
            return undefined;
        }
        const word = model.getWordAtPosition(position);
        const symbol = word && snapshot.symbols.get(word.word);
        if (!word || !symbol) {
            return undefined;
        }
        return {
            range: new monaco.Range(
                position.lineNumber,
                word.startColumn,
                position.lineNumber,
                word.endColumn,
            ),
            contents: [
                {
                    value: `**${this.escapeMarkdown(symbol.name)}**\n\n${this.escapeMarkdown(symbol.detail)}`,
                },
            ],
        };
    }

    private escapeMarkdown(text: string): string {
        return text.replace(/[\\`*_{}\[\]()<>#+.!|]/g, '\\$&');
    }
}
