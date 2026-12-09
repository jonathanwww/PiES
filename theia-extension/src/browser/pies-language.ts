import { DisposableCollection } from '@theia/core/lib/common';
import * as monaco from '@theia/monaco-editor-core';

export const PIES_EXAMPLE = `# Welcome to PiES
# A worksheet is a system of equations, not a sequence of assignments.
# Press F9 or choose PiES → Solve Worksheet. Shift+F9 stops the solver.

# Parameters have known values and use :=
total := 10
difference := 2

# Unknowns are discovered automatically, on either side of an equation.
x + y = total
x - y = difference

# Expected solution: x = 6, y = 4.
# Change initial values and bounds in the Variables tab.
# Add Python functions under Python → Namespace, then Apply namespace.
# Native Python-style worksheets use the .pies-python extension.
`;

/** This tokenizer only colors text. The analyzer determines its meaning. */
export function registerPiesLanguages(): DisposableCollection {
    const disposables = new DisposableCollection();
    for (const [id, extension, alias] of [
        ['pies', '.pies', 'PiES equations'],
        ['pies-python', '.pies-python', 'PiES (legacy Python syntax)'],
        ['python', '.py', 'Python'],
    ]) {
        if (
            id === 'python' &&
            monaco.languages.getLanguages().some((language) => language.id === 'python')
        ) {
            continue;
        }
        monaco.languages.register({ id, extensions: [extension], aliases: [alias] });
        disposables.push(
            monaco.languages.setLanguageConfiguration(id, {
                comments: { lineComment: '#' },
                brackets: [
                    ['(', ')'],
                    ['[', ']'],
                    ['{', '}'],
                ],
                autoClosingPairs: [
                    { open: '(', close: ')' },
                    { open: '[', close: ']' },
                    { open: '{', close: '}' },
                    { open: '"', close: '"', notIn: ['string', 'comment'] },
                    { open: "'", close: "'", notIn: ['string', 'comment'] },
                ],
                surroundingPairs: [
                    { open: '(', close: ')' },
                    { open: '[', close: ']' },
                    { open: '{', close: '}' },
                    { open: '"', close: '"' },
                    { open: "'", close: "'" },
                ],
                wordPattern: /[a-zA-Z_\u00A0-\uFFFF][\w\u00A0-\uFFFF]*/,
                indentationRules: {
                    increaseIndentPattern: /^.*[\[({:]\s*(?:#.*)?$/,
                    decreaseIndentPattern: /^\s*[\])}]/,
                },
            }),
        );
        disposables.push(
            monaco.languages.setMonarchTokensProvider(id, {
                defaultToken: '',
                tokenPostfix: '.pies',
                keywords: [
                    'and',
                    'as',
                    'assert',
                    'async',
                    'await',
                    'break',
                    'case',
                    'class',
                    'continue',
                    'def',
                    'del',
                    'elif',
                    'else',
                    'except',
                    'finally',
                    'for',
                    'from',
                    'global',
                    'if',
                    'import',
                    'in',
                    'is',
                    'lambda',
                    'match',
                    'nonlocal',
                    'not',
                    'or',
                    'pass',
                    'raise',
                    'return',
                    'try',
                    'while',
                    'with',
                    'yield',
                    'True',
                    'False',
                    'None',
                ],
                tokenizer: {
                    root: [
                        [/#.*$/, 'comment'],
                        [/\s+/, 'white'],
                        [/"""/, 'string', '@tripleDouble'],
                        [/'''/, 'string', '@tripleSingle'],
                        [/"/, 'string', '@doubleString'],
                        [/'/, 'string', '@singleString'],
                        [/\b(?:0[xX][\da-fA-F]+|0[bB][01]+|0[oO][0-7]+)\b/, 'number.hex'],
                        [/(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?[\d_]+)?[jJ]?/, 'number'],
                        [
                            /[a-zA-Z_\u00A0-\uFFFF][\w\u00A0-\uFFFF]*/,
                            { cases: { '@keywords': 'keyword', '@default': 'identifier' } },
                        ],
                        [/:=|==|!=|<=|>=|\*\*|\/\/|[=+\-*\/%<>~&|^]/, 'operator'],
                        [/[(){}\[\]]/, '@brackets'],
                        [/[,:;.]/, 'delimiter'],
                    ],
                    doubleString: [
                        [/[^\\"]+$/, 'string.invalid', '@pop'],
                        [/[^\\"]+/, 'string'],
                        [/\\./, 'string.escape'],
                        [/"/, 'string', '@pop'],
                        [/$/, 'string.invalid', '@pop'],
                    ],
                    singleString: [
                        [/[^\\']+$/, 'string.invalid', '@pop'],
                        [/[^\\']+/, 'string'],
                        [/\\./, 'string.escape'],
                        [/'/, 'string', '@pop'],
                        [/$/, 'string.invalid', '@pop'],
                    ],
                    tripleDouble: [
                        [/"""/, 'string', '@pop'],
                        [/[^\\"]+/, 'string'],
                        [/\\./, 'string.escape'],
                        [/"/, 'string'],
                    ],
                    tripleSingle: [
                        [/'''/, 'string', '@pop'],
                        [/[^\\']+/, 'string'],
                        [/\\./, 'string.escape'],
                        [/'/, 'string'],
                    ],
                },
            }),
        );
    }
    return disposables;
}
