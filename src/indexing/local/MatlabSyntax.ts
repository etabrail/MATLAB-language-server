// Copyright 2026 The MathWorks, Inc.

import type { Parser, TreeCursor } from 'web-tree-sitter'
import Logger from '../../logging/Logger'
import type { CodeInfo } from '../FileInfoIndex'

export type Span = CodeInfo['sections'][number]['range']
export const unsupported = new Error('Defer to MATLAB')

// The LSP, MATLAB handler and Tree-sitter web binding all count UTF-16 code units.
export class Syntax {
    readonly children: Syntax[] = []
    readonly named: Syntax[] = []

    constructor (
        readonly kind: string,
        readonly range: Span,
        readonly start: number,
        readonly end: number
    ) {}

    get last (): Syntax | undefined {
        return this.children[this.children.length - 1]
    }
}

// Bound work on the server thread. MATLAB can reject a long operator chain or
// more than 32 nested delimiters even when Tree-sitter accepts the expression.
const MAX_SOURCE = 32 * 1024
const MAX_DEPTH = 64
const MAX_DELIMITERS = 32
const MAX_NODES = 12000
const PARSE_BUDGET_MS = 20

export interface SyntaxTree {
    root: Syntax
    continuations: ReadonlySet<number>
    superclasses: ReadonlySet<string>
    conditionalBlocks: CodeInfo['conditionalBlocks']
    commentedLines: ReadonlyMap<number, number>
}

const CONTROL_KEYWORD = /\b(?:if|elseif|else|for|parfor|while|switch|case|otherwise|try|catch|end)\b/
const CONDITIONALS = new Set(['if_statement', 'for_statement', 'while_statement', 'try_statement', 'switch_statement'])
export const CLAUSES = new Set(['else_clause', 'elseif_clause', 'catch_clause', 'case_clause', 'otherwise_clause'])

class SyntaxReader {
    private count = 0
    private delimiters = 0
    private readonly continuations = new Set<number>()
    private readonly superclasses = new Set<string>()
    private readonly conditionalBlocks: CodeInfo['conditionalBlocks'] = []
    // Map each commented row to the first row of its outermost comment.
    private readonly commentedLines = new Map<number, number>()
    private readonly deadline = performance.now() + PARSE_BUDGET_MS

    constructor (private readonly parser: Parser, private readonly source: string) {}

    read (): SyntaxTree {
        const root = this.parse(this.source)
        if (this.source.includes('%{')) this.readComments()
        if (this.commentedLines.size > 0) {
            this.conditionalBlocks.sort((a, b) => a.range[2] === b.range[2] ? a.range[3] - b.range[3] : a.range[2] - b.range[2])
        }
        return {
            root,
            continuations: this.continuations,
            superclasses: this.superclasses,
            conditionalBlocks: this.conditionalBlocks,
            commentedLines: this.commentedLines
        }
    }

    /** MATLAB retains control-flow ranges inside block comments but no symbols or headings. */
    private readComments (): void {
        const lines = this.source.split('\n')
        const code = new Array<string>(lines.length).fill('')
        let depth = 0
        let start = 0
        let hasControl = false
        let hasFunction = false
        for (const [row, line] of lines.entries()) {
            const text = line.trim()
            if (text === '%{') {
                if (depth++ === 0) start = row + 1
            } else if (text === '%}') {
                if (--depth < 0) throw unsupported
                if (depth === 0 && hasControl) {
                    // A commented function's end can terminate an enclosing MATLAB conditional.
                    if (hasFunction && this.conditionalBlocks.some(b => b.range[0] < start && row < b.range[2])) throw unsupported
                    for (let i = start; i < row; i++) {
                        if (this.commentedLines.has(i)) code[i] = lines[i]
                    }
                    hasControl = false
                }
                if (depth === 0) hasFunction = false
            } else if (depth > 0) {
                this.commentedLines.set(row, start)
                if (/^function\b/.test(text)) hasFunction = true
                if (!text.startsWith('%') && CONTROL_KEYWORD.test(text)) hasControl = true
            }
        }
        if (depth !== 0) throw unsupported
        // Preserve line numbers. Both parses share the time and node limits.
        if (code.some(Boolean)) this.parse(code.join('\n'), true)
    }

    private parse (source: string, comment = false): Syntax {
        const tree = this.parser.parse(source, null, { progressCallback: () => performance.now() > this.deadline })
        if (tree == null) {
            // A cancelled parser otherwise resumes the previous input on the next call.
            this.parser.reset()
            throw unsupported
        }
        try {
            if (tree.rootNode.hasError) throw unsupported
            const cursor = tree.walk()
            try {
                return this.readNode(cursor, 1, comment)
            } finally {
                cursor.delete()
            }
        } finally {
            tree.delete()
        }
    }

    private readNode (c: TreeCursor, depth: number, comment: boolean): Syntax {
        if (depth > MAX_DEPTH || ++this.count > MAX_NODES) throw unsupported
        const kind = c.nodeType
        switch (kind) {
            case '(': case '[': case '{':
                if (++this.delimiters > MAX_DELIMITERS) throw unsupported
                break
            case ')': case ']': case '}':
                this.delimiters--
        }
        const from = c.startPosition
        const to = c.endPosition
        const node = new Syntax(kind, [from.row, from.column, to.row, to.column], c.startIndex, c.endIndex)
        if (!comment && kind === 'superclass') this.superclasses.add(this.source.slice(node.start, node.end))
        // Contents of quoted text do not introduce references or delimiter tokens.
        if (kind !== 'string' && c.gotoFirstChild()) {
            do {
                if (c.nodeType === 'comment') continue
                if (c.nodeType === 'line_continuation') {
                    if (!comment) this.continuations.add(c.startPosition.row)
                    continue
                }
                const named = c.nodeIsNamed
                const child = this.readNode(c, depth + 1, comment)
                node.children.push(child)
                if (named) node.named.push(child)
            } while (c.gotoNextSibling())
            c.gotoParent()
        }
        // An end in a separate comment can close an intervening executable block in MATLAB.
        if (comment && node.last?.kind === 'end' && this.commentedLines.get(from.row) !== this.commentedLines.get(node.last.range[0])) {
            throw unsupported
        }
        if (CONDITIONALS.has(kind)) {
            const start = node.children[0]
            const end = node.last
            if (end?.kind !== 'end' || !['if', 'for', 'parfor', 'while', 'try', 'switch'].includes(start.kind)) throw unsupported
            const middleKeywordRanges = node.named.filter(n => CLAUSES.has(n.kind)).map(n => n.children[0].range)
            this.conditionalBlocks.push({ range: node.range, startKeywordRange: start.range, endKeywordRange: end.range, middleKeywordRanges })
        }
        return node
    }
}

let parser: Promise<Parser | null> | undefined

async function initialize (): Promise<Parser | null> {
    try {
        // Resolve from the installed entry point. The release includes both npm packages.
        const load = process.getBuiltinModule('node:module').createRequire(__filename)
        const runtime: typeof import('web-tree-sitter') = load('web-tree-sitter')
        await runtime.Parser.init()
        const language = await runtime.Language.load(load.resolve('@lumis-sh/wasm-matlab/tree-sitter-matlab.wasm'))
        return new runtime.Parser().setLanguage(language)
    } catch (err) {
        Logger.warn('Local MATLAB parser unavailable. Using MATLAB. ' + String(err))
        return null
    }
}

export function prepareParser (): Promise<Parser | null> {
    parser ??= initialize()
    return parser
}

export function canParse (source: string, file: string): boolean {
    return source.length <= MAX_SOURCE && file.endsWith('.m') && !/\r|^[ \t]*spmd\b/m.test(source)
}

/** A parse and its cursor never cross an await or survive the request. */
export function syntaxTree (parser: Parser, source: string): SyntaxTree {
    return new SyntaxReader(parser, source).read()
}
