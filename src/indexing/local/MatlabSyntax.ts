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

class SyntaxReader {
    private count = 0
    private delimiters = 0

    constructor (private readonly cursor: TreeCursor) {}

    read (depth = 1): Syntax {
        const c = this.cursor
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
        // Contents of quoted text do not introduce references or delimiter tokens.
        if (kind !== 'string' && c.gotoFirstChild()) {
            do {
                if (c.nodeType === 'comment' || c.nodeType === 'line_continuation') continue
                const named = c.nodeIsNamed
                const child = this.read(depth + 1)
                node.children.push(child)
                if (named) node.named.push(child)
            } while (c.gotoNextSibling())
            c.gotoParent()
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
    if (source.length > MAX_SOURCE || !file.endsWith('.m') || /\r|^[ \t]*spmd\b/m.test(source)) return false
    if (source.includes('classdef') && /^[ \t]*(?:events[ \t]*(?:$|\()|(?:methods|properties)[^\n]*Access\s*=\s*\{?\s*\?)/m.test(source)) return false
    // Skip the syntax tree for arguments blocks with validators, defaults or block attributes.
    if (/^[ \t]*arguments\b/m.test(source)) {
        let inputs = false
        for (const line of source.split('\n')) {
            if (/^\s*arguments\b/.test(line)) inputs = true
            if (!inputs) continue
            if (/^\s*end\b/.test(line)) inputs = false
            else if (/[{=]|^\s*arguments\s*\(/.test(line)) return false
        }
    }
    return true
}

/** A parse and its cursor never cross an await or survive the request. */
export function syntaxTree (parser: Parser, source: string): Syntax {
    const deadline = performance.now() + PARSE_BUDGET_MS
    const tree = parser.parse(source, null, { progressCallback: () => performance.now() > deadline })
    if (tree == null) {
        // A cancelled parser otherwise resumes the previous input on the next call.
        parser.reset()
        throw unsupported
    }
    try {
        if (tree.rootNode.hasError) throw unsupported
        const cursor = tree.walk()
        try {
            return new SyntaxReader(cursor).read()
        } finally {
            cursor.delete()
        }
    } finally {
        tree.delete()
    }
}
