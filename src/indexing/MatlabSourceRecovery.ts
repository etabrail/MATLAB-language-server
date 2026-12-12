// Copyright 2026 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'
import {
    ConditionalBlockInfo,
    MatlabClassdefInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    ScopedNamedRange
} from './FileInfoIndex'
import { isPositionLessThanOrEqualTo, isPositionWithinRange } from '../utils/PositionUtils'

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const EXACT_IMPORT_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const WILDCARD_IMPORT_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*\.\*$/

/**
 * Fast UTF-16 offset <-> LSP Position index over LF-normalized MATLAB source text
 * (single leading BOM already stripped, CRLF/CR already normalized to LF).
 */
export class SourceIndex {
    readonly lineStarts: readonly number[]

    constructor (readonly text: string) {
        const starts: number[] = [0]
        for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) === 10 /* \n */) {
                starts.push(i + 1)
            }
        }
        this.lineStarts = starts
    }

    positionToOffset (pos: Position): number {
        if (pos.line < 0) {
            return 0
        }
        if (pos.line >= this.lineStarts.length) {
            return this.text.length
        }
        const lineStart = this.lineStarts[pos.line]
        const nextLineStart = pos.line + 1 < this.lineStarts.length
            ? this.lineStarts[pos.line + 1] - 1
            : this.text.length
        const clampedChar = Math.max(0, Math.min(pos.character, nextLineStart - lineStart))
        return lineStart + clampedChar
    }

    offsetToPosition (offset: number): Position {
        const clamped = Math.max(0, Math.min(offset, this.text.length))
        let lo = 0
        let hi = this.lineStarts.length - 1
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            if (this.lineStarts[mid] <= clamped) {
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        const line = Math.max(0, hi)
        return Position.create(line, clamped - this.lineStarts[line])
    }

    rangeFromOffsets (startOffset: number, endOffset: number): Range {
        return Range.create(
            this.offsetToPosition(startOffset),
            this.offsetToPosition(endOffset)
        )
    }

    sliceRange (range: Range): string {
        return this.text.slice(
            this.positionToOffset(range.start),
            this.positionToOffset(range.end)
        )
    }

    /**
     * Checks whether the identifier at range is immediately preceded by '@'
     * (named function handle syntax such as @foo, @pkg.foo, @LocalClass.staticMethod).
     */
    isPrecededByAtSign (range: Range): boolean {
        let idx = this.positionToOffset(range.start) - 1
        while (idx >= 0 && (this.text[idx] === ' ' || this.text[idx] === '\t')) {
            idx -= 1
        }
        return idx >= 0 && this.text[idx] === '@'
    }
}

interface WhitespaceSkipResult {
    readonly offset: number
    readonly hadContinuation: boolean
    readonly unterminatedContinuation: boolean
}

function isHorizontalSpace (ch: string | undefined): boolean {
    return ch === ' ' || ch === '\t'
}

function isIdentifierStart (ch: string | undefined): boolean {
    return ch != null && IDENT_START_RE.test(ch)
}

function isIdentifierCont (ch: string | undefined): boolean {
    return ch != null && IDENT_CONT_RE.test(ch)
}

/**
 * Checks whether a single quote at `offset` is a MATLAB transpose operator rather
 * than the start of a single-quoted character vector.
 */
function isTransposeQuote (text: string, offset: number): boolean {
    if (offset <= 0) {
        return false
    }
    const prev = text[offset - 1]
    return isIdentifierCont(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
}

/**
 * Skips a double-quoted MATLAB string literal ("...") starting at `offset`.
 * Returns the offset immediately after the closing quote, or text.length if unterminated.
 */
function skipDoubleQuotedString (text: string, offset: number): number {
    let i = offset + 1
    while (i < text.length) {
        const ch = text[i]
        if (ch === '\n') {
            return i
        }
        if (ch === '"') {
            if (text[i + 1] === '"') {
                i += 2
                continue
            }
            return i + 1
        }
        i += 1
    }
    return text.length
}

/**
 * Skips a single-quoted MATLAB char vector ('...') starting at `offset`.
 * Returns the offset immediately after the closing quote, or text.length if unterminated.
 */
function skipSingleQuotedCharVector (text: string, offset: number): number {
    let i = offset + 1
    while (i < text.length) {
        const ch = text[i]
        if (ch === '\n') {
            return i
        }
        if (ch === '\'') {
            if (text[i + 1] === '\'') {
                i += 2
                continue
            }
            return i + 1
        }
        i += 1
    }
    return text.length
}

/**
 * Skips a line comment (%...) up to (but not including) '\n' or EOF.
 */
function skipLineComment (text: string, offset: number): number {
    let i = offset
    while (i < text.length && text[i] !== '\n') {
        i += 1
    }
    return i
}

/**
 * Checks if a line starting at `lineStart` is a MATLAB block comment opener (`%{`)
 * or closer (`%}`) — per MATLAB syntax, only whitespace may surround `%{` / `%}` on its line.
 */
function getBlockCommentMarkerOnLine (text: string, lineStart: number): { kind: 'open' | 'close', lineEnd: number } | null {
    let i = lineStart
    while (i < text.length && isHorizontalSpace(text[i])) {
        i += 1
    }
    let kind: 'open' | 'close' | null = null
    if (text[i] === '%' && text[i + 1] === '{') {
        kind = 'open'
        i += 2
    } else if (text[i] === '%' && text[i + 1] === '}') {
        kind = 'close'
        i += 2
    } else {
        return null
    }
    while (i < text.length && isHorizontalSpace(text[i])) {
        i += 1
    }
    if (i < text.length && text[i] !== '\n') {
        return null
    }
    return { kind, lineEnd: i }
}

/**
 * Skips a MATLAB block comment starting at `lineStart` (which must be an opener line `%{`),
 * supporting nested `%{ ... %}` blocks. Returns the offset immediately after the closing
 * line's `\n` (or `text.length`).
 */
function skipBlockCommentFromLineStart (text: string, lineStart: number): number {
    const first = getBlockCommentMarkerOnLine(text, lineStart)
    if (first == null || first.kind !== 'open') {
        return lineStart
    }
    let depth = 1
    let i = first.lineEnd < text.length && text[first.lineEnd] === '\n'
        ? first.lineEnd + 1
        : first.lineEnd

    while (i < text.length && depth > 0) {
        const marker = getBlockCommentMarkerOnLine(text, i)
        if (marker != null) {
            depth += marker.kind === 'open' ? 1 : -1
            i = marker.lineEnd < text.length && text[marker.lineEnd] === '\n'
                ? marker.lineEnd + 1
                : marker.lineEnd
            continue
        }
        const nl = text.indexOf('\n', i)
        if (nl < 0) {
            return text.length
        }
        i = nl + 1
    }
    return i
}

/**
 * Skips MATLAB horizontal whitespace and `...` line continuations (including
 * full-line `%` comments or `%{ ... %}` block comments appearing on continued lines).
 */
function skipHorizontalWhitespaceAndContinuations (text: string, startOffset: number): WhitespaceSkipResult {
    let i = startOffset
    let hadContinuation = false

    while (i < text.length) {
        while (i < text.length && isHorizontalSpace(text[i])) {
            i += 1
        }

        if (text.startsWith('...', i)) {
            hadContinuation = true
            // Consume everything to the end of the continuation line (acts as comment)
            i = skipLineComment(text, i + 3)
            if (i >= text.length) {
                return { offset: i, hadContinuation, unterminatedContinuation: true }
            }
            // Consume '\n'
            i += 1
            // Skip any blank lines or comment-only lines immediately following '...'
            while (i < text.length) {
                const blockMarker = getBlockCommentMarkerOnLine(text, i)
                if (blockMarker?.kind === 'open') {
                    i = skipBlockCommentFromLineStart(text, i)
                    continue
                }
                let j = i
                while (j < text.length && isHorizontalSpace(text[j])) {
                    j += 1
                }
                if (j < text.length && text[j] === '%') {
                    const nl = text.indexOf('\n', j)
                    if (nl < 0) {
                        return { offset: text.length, hadContinuation, unterminatedContinuation: true }
                    }
                    i = nl + 1
                    continue
                }
                if (j < text.length && text[j] === '\n') {
                    i = j + 1
                    continue
                }
                i = j
                break
            }
            if (i >= text.length) {
                return { offset: i, hadContinuation, unterminatedContinuation: true }
            }
            continue
        }

        break
    }

    return { offset: i, hadContinuation, unterminatedContinuation: false }
}

function isMemberDotAt (text: string, offset: number): boolean {
    if (offset >= text.length || text[offset] !== '.') {
        return false
    }
    if (text.startsWith('...', offset)) {
        return false
    }
    const next = text[offset + 1]
    // Elementwise operators and nonconjugate transpose are NOT member dots
    if (next === '*' || next === '/' || next === '\\' || next === '^' || next === '\'') {
        return false
    }
    return true
}

function readIdentifierAt (text: string, offset: number): { name: string, endOffset: number } | null {
    if (!isIdentifierStart(text[offset])) {
        return null
    }
    let end = offset + 1
    while (end < text.length && isIdentifierCont(text[end])) {
        end += 1
    }
    return { name: text.slice(offset, end), endOffset: end }
}

/**
 * Skips a balanced delimited expression starting at `(` or `{` (or `[`), respecting
 * nested delimiters, MATLAB strings/char vectors, comments, and `...` continuations.
 * Returns the offset immediately after the matching closing delimiter, or -1 if unbalanced.
 */
function skipBalancedDelimited (text: string, openOffset: number): number {
    const openCh = text[openOffset]
    const closeCh = openCh === '(' ? ')' : openCh === '{' ? '}' : openCh === '[' ? ']' : null
    if (closeCh == null) {
        return -1
    }

    const stack: string[] = [closeCh]
    let i = openOffset + 1

    while (i < text.length && stack.length > 0) {
        const ch = text[i]
        if (ch === '"') {
            i = skipDoubleQuotedString(text, i)
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = skipSingleQuotedCharVector(text, i)
            continue
        }
        if (ch === '%') {
            // Check if this is at line start for block comment
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = skipBlockCommentFromLineStart(text, lineStart)
            } else {
                i = skipLineComment(text, i)
            }
            continue
        }
        if (text.startsWith('...', i)) {
            i = skipLineComment(text, i + 3)
            if (i < text.length && text[i] === '\n') {
                i += 1
            }
            continue
        }
        if (ch === '(') {
            stack.push(')')
        } else if (ch === '{') {
            stack.push('}')
        } else if (ch === '[') {
            stack.push(']')
        } else if (ch === ')' || ch === '}' || ch === ']') {
            if (stack[stack.length - 1] === ch) {
                stack.pop()
            } else {
                return -1
            }
        }
        i += 1
    }

    return stack.length === 0 ? i : -1
}

// ============================================================================
// 1. Dot-Member Recovery Parser
// ============================================================================

export interface RecoveredDottedChain {
    readonly components: NamedRange[]
    readonly recoveredCount: number
    readonly isFunctionHandle: boolean
    readonly hasChainedAccessAfterCallOrIndex: boolean
    readonly hasDynamicMemberAccess: boolean
    readonly parseAmbiguous: boolean
}

export interface RecoveredClassRefMember {
    readonly classRef: NamedRange
    readonly trailingComponents: NamedRange[]
    readonly isFunctionHandle: boolean
    readonly hasChainedAccessAfterCallOrIndex: boolean
    readonly hasDynamicMemberAccess: boolean
    readonly parseAmbiguous: boolean
}

/**
 * Recovers any trailing `.member` components dropped by computeCodeData.p due to:
 * - Receiver entering `classReferences` (e.g. `PropProbe.CONST_A`, `ColorEnum.Red`,
 *   `LocalClass.staticMethod`, `@LocalClass.staticMethod`),
 * - Whitespace before `.` (e.g. `ClassB . staticMethod()`), or
 * - Multiline `...` continuations (e.g. `ClassB ...\n .staticMethod()`).
 *
 * Every recovered component range is computed in exact 0-based UTF-16 coordinates
 * and verified against `sourceIndex.sliceRange(range)`.
 *
 * Flags chained indexing (`Class.method().sub`, `Class.Prop(1).sub`), dynamic
 * member access (`Class.(expr)`), and malformed continuations so callers downgrade
 * to `partial` rather than falsely claiming `complete`.
 */
export function recoverDottedChainAt (
    sourceIndex: SourceIndex,
    initialComponents: readonly NamedRange[]
): RecoveredDottedChain {
    if (initialComponents.length === 0) {
        return {
            components: [],
            recoveredCount: 0,
            isFunctionHandle: false,
            hasChainedAccessAfterCallOrIndex: false,
            hasDynamicMemberAccess: false,
            parseAmbiguous: false
        }
    }

    const components: NamedRange[] = [...initialComponents]
    const isFunctionHandle = sourceIndex.isPrecededByAtSign(components[0].range)
    let recoveredCount = 0
    let hasChainedAccessAfterCallOrIndex = false
    let hasDynamicMemberAccess = false
    let parseAmbiguous = false

    let cur = sourceIndex.positionToOffset(components[components.length - 1].range.end)
    const text = sourceIndex.text

    while (cur < text.length) {
        const ws1 = skipHorizontalWhitespaceAndContinuations(text, cur)
        if (ws1.unterminatedContinuation) {
            parseAmbiguous = true
            break
        }

        if (isMemberDotAt(text, ws1.offset)) {
            const ws2 = skipHorizontalWhitespaceAndContinuations(text, ws1.offset + 1)
            if (ws2.unterminatedContinuation) {
                parseAmbiguous = true
                break
            }

            if (text[ws2.offset] === '(') {
                hasDynamicMemberAccess = true
                break
            }

            const ident = readIdentifierAt(text, ws2.offset)
            if (ident == null) {
                parseAmbiguous = true
                break
            }

            const range = sourceIndex.rangeFromOffsets(ws2.offset, ident.endOffset)
            if (sourceIndex.sliceRange(range) !== ident.name) {
                parseAmbiguous = true
                break
            }

            components.push({ name: ident.name, range })
            recoveredCount += 1
            cur = ident.endOffset
            continue
        }

        const isImmediateTranspose =
            (text[ws1.offset] === '\'' && isTransposeQuote(text, ws1.offset)) ||
            (text[ws1.offset] === '.' && text[ws1.offset + 1] === '\'')

        if (text[ws1.offset] === '(' || text[ws1.offset] === '{' || isImmediateTranspose) {
            let scanPos = ws1.offset
            while (scanPos < text.length) {
                if (text[scanPos] === '(' || text[scanPos] === '{') {
                    const afterCall = skipBalancedDelimited(text, scanPos)
                    if (afterCall < 0) {
                        parseAmbiguous = true
                        break
                    }
                    scanPos = afterCall
                } else if (text[scanPos] === '\'' && isTransposeQuote(text, scanPos)) {
                    scanPos += 1
                } else if (text[scanPos] === '.' && text[scanPos + 1] === '\'') {
                    scanPos += 2
                } else {
                    break
                }

                const wsAfter = skipHorizontalWhitespaceAndContinuations(text, scanPos)
                if (wsAfter.unterminatedContinuation) {
                    parseAmbiguous = true
                    break
                }
                scanPos = wsAfter.offset

                if (isMemberDotAt(text, scanPos)) {
                    hasChainedAccessAfterCallOrIndex = true
                    break
                }
            }
            break
        }

        break
    }

    return {
        components,
        recoveredCount,
        isFunctionHandle,
        hasChainedAccessAfterCallOrIndex,
        hasDynamicMemberAccess,
        parseAmbiguous
    }
}

/**
 * Runs Dot-Member Recovery starting from a `classReferences` entry.
 */
export function recoverClassRefMember (
    sourceIndex: SourceIndex,
    classRef: NamedRange
): RecoveredClassRefMember {
    const recovered = recoverDottedChainAt(sourceIndex, [classRef])
    return {
        classRef,
        trailingComponents: recovered.components.slice(1),
        isFunctionHandle: recovered.isFunctionHandle,
        hasChainedAccessAfterCallOrIndex: recovered.hasChainedAccessAfterCallOrIndex,
        hasDynamicMemberAccess: recovered.hasDynamicMemberAccess,
        parseAmbiguous: recovered.parseAmbiguous
    }
}

/**
 * Splits a potentially package-qualified `classRef` (e.g. `aa.internal.validate`)
 * into individual component NamedRanges using the normalized source when exact
 * dot-separated segments match.
 */
export function splitClassRefComponents (
    sourceIndex: SourceIndex,
    classRef: NamedRange
): NamedRange[] {
    if (!classRef.name.includes('.')) {
        return [classRef]
    }
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(classRef.range.start)
    const endOffset = sourceIndex.positionToOffset(classRef.range.end)
    const components: NamedRange[] = []
    let cur = startOffset

    while (cur < endOffset) {
        const ws = skipHorizontalWhitespaceAndContinuations(text, cur)
        cur = ws.offset
        if (cur >= endOffset) {
            break
        }
        const ident = readIdentifierAt(text, cur)
        if (ident == null || ident.endOffset > endOffset) {
            return [classRef]
        }
        components.push({
            name: ident.name,
            range: sourceIndex.rangeFromOffsets(cur, ident.endOffset)
        })
        cur = ident.endOffset
        const wsDot = skipHorizontalWhitespaceAndContinuations(text, cur)
        if (wsDot.offset < endOffset && text[wsDot.offset] === '.') {
            cur = wsDot.offset + 1
        } else {
            cur = wsDot.offset
        }
    }

    return components.length > 0 ? components : [classRef]
}

// ============================================================================
// 2. Scoped Import Recovery Parser
// ============================================================================

export type ImportStatementItem =
    | { readonly kind: 'exact', readonly qualifiedName: string, readonly alias: string }
    | { readonly kind: 'wildcard', readonly prefix: string }

export type ScopeImportEvent =
    | { readonly kind: 'import', readonly position: Position, readonly items: readonly ImportStatementItem[] }
    | { readonly kind: 'clear_import', readonly position: Position }
    | { readonly kind: 'ambiguous', readonly position: Position, readonly reason: string }

export interface ActiveImportsSnapshot {
    readonly exactByAlias: ReadonlyMap<string, string>
    readonly wildcardPrefixes: readonly string[]
    readonly isAmbiguous: boolean
    readonly ambiguityReasons: readonly string[]
}

export class ScopeImportTable {
    readonly events: readonly ScopeImportEvent[]
    readonly hasAnyImportOrAmbiguity: boolean

    constructor (events: ScopeImportEvent[]) {
        this.events = [...events].sort((a, b) => {
            if (a.position.line !== b.position.line) {
                return a.position.line - b.position.line
            }
            return a.position.character - b.position.character
        })
        this.hasAnyImportOrAmbiguity = this.events.length > 0
    }

    getActiveImportsAt (position: Position): ActiveImportsSnapshot {
        const exactByAlias = new Map<string, string>()
        const wildcardPrefixes: string[] = []
        const ambiguityReasons: string[] = []

        for (const event of this.events) {
            if (!isPositionLessThanOrEqualTo(event.position, position)) {
                break
            }
            if (event.kind === 'clear_import') {
                exactByAlias.clear()
                wildcardPrefixes.length = 0
                ambiguityReasons.length = 0
            } else if (event.kind === 'ambiguous') {
                if (!ambiguityReasons.includes(event.reason)) {
                    ambiguityReasons.push(event.reason)
                }
            } else {
                for (const item of event.items) {
                    if (item.kind === 'exact') {
                        exactByAlias.set(item.alias, item.qualifiedName)
                    } else if (!wildcardPrefixes.includes(item.prefix)) {
                        wildcardPrefixes.push(item.prefix)
                    }
                }
            }
        }

        return {
            exactByAlias,
            wildcardPrefixes,
            isAmbiguous: ambiguityReasons.length > 0,
            ambiguityReasons
        }
    }
}

export const EMPTY_SCOPE_IMPORT_TABLE = new ScopeImportTable([])

/**
 * Extracts raw command-syntax argument tokens after a MATLAB command keyword
 * (such as `import` or `clear`), continuing across `...` and stopping at `,`, `;`,
 * `%` comments, or uncontinued `\n`.
 */
function readCommandSyntaxArgs (
    text: string,
    afterKeywordOffset: number
): { kind: 'functional', openParenOffset: number } | { kind: 'command', tokens: string[], unterminatedContinuation: boolean } {
    const ws0 = skipHorizontalWhitespaceAndContinuations(text, afterKeywordOffset)
    if (ws0.unterminatedContinuation) {
        return { kind: 'command', tokens: [], unterminatedContinuation: true }
    }
    if (text[ws0.offset] === '(') {
        return { kind: 'functional', openParenOffset: ws0.offset }
    }

    const tokens: string[] = []
    let i = ws0.offset

    while (i < text.length) {
        const ws = skipHorizontalWhitespaceAndContinuations(text, i)
        if (ws.unterminatedContinuation) {
            return { kind: 'command', tokens, unterminatedContinuation: true }
        }
        i = ws.offset
        if (i >= text.length) {
            break
        }
        const ch = text[i]
        if (ch === '\n' || ch === ';' || ch === ',' || ch === '%' || ch === ')' || ch === ']' || ch === '}') {
            break
        }

        const tokenStart = i
        if (ch === '\'') {
            // In MATLAB command syntax, ONLY single quotes delimit quoted arguments;
            // double quotes are ordinary literal characters retained in the argument.
            i = skipSingleQuotedCharVector(text, i)
        } else {
            while (i < text.length) {
                const c = text[i]
                if (
                    isHorizontalSpace(c) ||
                    c === '\n' ||
                    c === ';' ||
                    c === ',' ||
                    c === '%' ||
                    c === ')' ||
                    c === ']' ||
                    c === '}' ||
                    text.startsWith('...', i)
                ) {
                    break
                }
                i += 1
            }
        }
        if (i > tokenStart) {
            tokens.push(text.slice(tokenStart, i))
        }
    }

    return { kind: 'command', tokens, unterminatedContinuation: false }
}

function isPositionInsideConditionalBlock (
    position: Position,
    conditionalBlocks: readonly ConditionalBlockInfo[]
): boolean {
    for (const block of conditionalBlocks) {
        if (isPositionWithinRange(position, block.range)) {
            return true
        }
    }
    return false
}

/**
 * Parses all `import` and `clear import` statements owned by `scope`.
 *
 * Scope ownership rules:
 * - File/script (`MatlabGlobalScopeInfo`), primary functions, and sibling local
 *   functions do NOT pass `parentImports` and resolve completely independently.
 * - Nested functions (`parentScope instanceof MatlabFunctionScopeInfo`) pass their
 *   enclosing function's `ScopeImportTable`; any nested-function import interaction
 *   conservatively marks ambiguity so plausible candidates downgrade to `partial`
 *   (never falsely claiming `complete`).
 */
export function parseScopeImports (
    sourceIndex: SourceIndex,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    conditionalBlocks: readonly ConditionalBlockInfo[],
    parentImports?: ScopeImportTable
): ScopeImportTable {
    const events: ScopeImportEvent[] = []
    const text = sourceIndex.text

    const importRefs = scope.functionOrUnboundReferences.get('import')?.references ?? []
    const clearRefs = scope.functionOrUnboundReferences.get('clear')?.references ?? []

    // Conservative nested-function import handling
    if (parentImports?.hasAnyImportOrAmbiguity === true && scope instanceof MatlabFunctionScopeInfo) {
        const inherited = parentImports.getActiveImportsAt(scope.range.start)
        const inheritedItems: ImportStatementItem[] = []
        for (const [alias, qualifiedName] of inherited.exactByAlias.entries()) {
            inheritedItems.push({ kind: 'exact', qualifiedName, alias })
        }
        for (const prefix of inherited.wildcardPrefixes) {
            inheritedItems.push({ kind: 'wildcard', prefix })
        }
        if (inheritedItems.length > 0) {
            events.push({
                kind: 'import',
                position: scope.range.start,
                items: inheritedItems
            })
        }
        events.push({
            kind: 'ambiguous',
            position: scope.range.start,
            reason: 'Nested-function import scoping is conservatively downgraded to partial.'
        })
    }

    for (const ref of importRefs) {
        if (ref.components.length !== 1 || ref.components[0].name !== 'import') {
            continue
        }

        const inConditional = isPositionInsideConditionalBlock(ref.range.start, conditionalBlocks)
        const afterKeyword = sourceIndex.positionToOffset(ref.range.end)
        const parsed = readCommandSyntaxArgs(text, afterKeyword)

        if (parsed.kind === 'functional') {
            events.push({
                kind: 'ambiguous',
                position: ref.range.start,
                reason: 'Functional import(...) form cannot be statically verified as complete.'
            })
            continue
        }

        if (parsed.unterminatedContinuation) {
            events.push({
                kind: 'ambiguous',
                position: ref.range.start,
                reason: 'Unterminated line continuation in import statement.'
            })
            continue
        }

        // Bare `import` with 0 arguments (e.g. `L = import;`) only queries current imports
        if (parsed.tokens.length === 0) {
            continue
        }

        if (inConditional) {
            events.push({
                kind: 'ambiguous',
                position: ref.range.start,
                reason: 'Conditional or loop-scoped import statement cannot be statically verified as complete.'
            })
            continue
        }

        const items: ImportStatementItem[] = []
        let malformed = false
        for (const token of parsed.tokens) {
            if (WILDCARD_IMPORT_RE.test(token)) {
                items.push({ kind: 'wildcard', prefix: token.slice(0, -2) })
            } else if (EXACT_IMPORT_RE.test(token)) {
                const lastDot = token.lastIndexOf('.')
                items.push({
                    kind: 'exact',
                    qualifiedName: token,
                    alias: token.slice(lastDot + 1)
                })
            } else {
                malformed = true
                break
            }
        }

        if (malformed) {
            events.push({
                kind: 'ambiguous',
                position: ref.range.start,
                reason: `Unrecognized import argument syntax at line ${ref.range.start.line + 1}.`
            })
        } else if (items.length > 0) {
            events.push({
                kind: 'import',
                position: ref.range.start,
                items
            })
        }
    }

    for (const ref of clearRefs) {
        if (ref.components.length !== 1 || ref.components[0].name !== 'clear') {
            continue
        }
        const afterKeyword = sourceIndex.positionToOffset(ref.range.end)
        const parsed = readCommandSyntaxArgs(text, afterKeyword)
        const inConditional = isPositionInsideConditionalBlock(ref.range.start, conditionalBlocks)

        if (parsed.kind === 'functional') {
            const closeOffset = skipBalancedDelimited(text, parsed.openParenOffset)
            if (closeOffset < 0) {
                events.push({
                    kind: 'ambiguous',
                    position: ref.range.start,
                    reason: 'Unbalanced functional clear(...) cannot be statically verified.'
                })
                continue
            }
            const inside = text.slice(parsed.openParenOffset + 1, closeOffset - 1)
            const args = splitAttributeList(inside)
            if (args.length === 0) {
                continue
            }
            const parsedLiterals: Array<string | null> = args.map(parseStringLiteralValue)
            const hasNonLiteral = parsedLiterals.some(v => v == null)
            const hasImportLiteral = parsedLiterals.some(v => v === 'import')

            if (hasNonLiteral) {
                events.push({
                    kind: 'ambiguous',
                    position: ref.range.start,
                    reason: 'Dynamic functional clear(...) cannot be statically verified.'
                })
            } else if (hasImportLiteral) {
                if (parsedLiterals.length === 1 && !inConditional) {
                    events.push({
                        kind: 'clear_import',
                        position: ref.range.start
                    })
                } else {
                    events.push({
                        kind: 'ambiguous',
                        position: ref.range.start,
                        reason: 'Multi-argument or conditional functional clear(...) affecting imports cannot be statically verified.'
                    })
                }
            }
            continue
        }

        if (parsed.unterminatedContinuation) {
            events.push({
                kind: 'ambiguous',
                position: ref.range.start,
                reason: 'Unterminated continuation in clear statement cannot be statically verified.'
            })
            continue
        }

        // Normalize ONLY single-quoted command-syntax arguments (e.g. `clear 'import'` == `clear('import')`,
        // `clear -regexp 'import'` == `clear -regexp import`). Double-quoted command arguments retain their
        // quotes in MATLAB (`clear "import"` passes `'"import"'` and does NOT clear imports, verified R2026b).
        const normalizedTokens = parsed.tokens.map(tok => parseSingleQuotedLiteralValue(tok) ?? tok)

        if (normalizedTokens.length === 1 && normalizedTokens[0] === 'import') {
            if (inConditional) {
                events.push({
                    kind: 'ambiguous',
                    position: ref.range.start,
                    reason: 'Conditional clear import cannot be statically verified.'
                })
            } else {
                events.push({
                    kind: 'clear_import',
                    position: ref.range.start
                })
            }
        } else if (normalizedTokens.includes('import')) {
            // e.g. `clear -regexp import`, `clear -regexp 'import'`, or `clear vars import`:
            // MATLAB R2026b clears imports in base workspace and throws in functions —
            // never silently treat as complete reset or no-op.
            events.push({
                kind: 'ambiguous',
                position: ref.range.start,
                reason: 'Multi-argument clear statement mentioning "import" cannot be statically verified.'
            })
        }
    }

    if (events.length === 0) {
        return EMPTY_SCOPE_IMPORT_TABLE
    }
    return new ScopeImportTable(events)
}

// ============================================================================
// 3. Property-Block & Method-Block Attribute Parsers
// ============================================================================

export type AccessLevel = 'public' | 'protected' | 'private' | 'access_list' | 'unknown'

export interface PropertyBlockAttributes {
    readonly blockRange: Range
    readonly isConstant: boolean | 'unknown'
    readonly isStrictlyPrivateAccess: boolean | 'unknown'
}

export interface MethodBlockAttributes {
    readonly blockRange: Range
    readonly isStrictlyPrivateAccess: boolean | 'unknown'
}

function parseSingleQuotedLiteralValue (raw: string): string | null {
    const trimmed = raw.trim()
    if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
        const inner = trimmed.slice(1, -1)
        // Reject unescaped single quote inside
        let i = 0
        let out = ''
        while (i < inner.length) {
            if (inner[i] === '\'') {
                if (inner[i + 1] === '\'') {
                    out += '\''
                    i += 2
                    continue
                }
                return null
            }
            out += inner[i]
            i += 1
        }
        return out
    }
    return null
}

function parseStringLiteralValue (raw: string): string | null {
    const single = parseSingleQuotedLiteralValue(raw)
    if (single != null) {
        return single
    }
    const trimmed = raw.trim()
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        const inner = trimmed.slice(1, -1)
        let i = 0
        let out = ''
        while (i < inner.length) {
            if (inner[i] === '"') {
                if (inner[i + 1] === '"') {
                    out += '"'
                    i += 2
                    continue
                }
                return null
            }
            out += inner[i]
            i += 1
        }
        return out
    }
    return null
}

function parseAccessAttributeValue (rawValue: string): AccessLevel {
    const trimmed = rawValue.trim()
    const unquoted = parseStringLiteralValue(trimmed)
    const token = (unquoted ?? trimmed).trim()
    if (/^private$/i.test(token)) {
        return 'private'
    }
    if (/^protected$/i.test(token)) {
        return 'protected'
    }
    if (/^public$/i.test(token)) {
        return 'public'
    }
    if (/^\{\s*\}$/.test(trimmed)) {
        // MathWorks defines an empty access list `{}` as equivalent to `private`
        // for Access, GetAccess, and SetAccess.
        return 'private'
    }
    if (trimmed.startsWith('?') || trimmed.startsWith('{')) {
        return 'access_list'
    }
    return 'unknown'
}

/**
 * Splits a MATLAB attribute list inside `properties (...)` on top-level commas,
 * stripping `%` comments and `...` continuations while respecting nested parens/braces/strings.
 */
function splitAttributeList (rawInside: string): string[] {
    const cleanedChars: string[] = []
    let i = 0
    while (i < rawInside.length) {
        const ch = rawInside[i]
        if (ch === '"') {
            const end = skipDoubleQuotedString(rawInside, i)
            cleanedChars.push(rawInside.slice(i, end))
            i = end
            continue
        }
        if (ch === '\'' && !isTransposeQuote(rawInside, i)) {
            const end = skipSingleQuotedCharVector(rawInside, i)
            cleanedChars.push(rawInside.slice(i, end))
            i = end
            continue
        }
        if (ch === '%') {
            const lineStart = rawInside.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(rawInside, lineStart)
            if (marker?.kind === 'open') {
                i = skipBlockCommentFromLineStart(rawInside, lineStart)
            } else {
                i = skipLineComment(rawInside, i)
            }
            cleanedChars.push(' ')
            continue
        }
        if (rawInside.startsWith('...', i)) {
            i = skipLineComment(rawInside, i + 3)
            if (i < rawInside.length && rawInside[i] === '\n') {
                i += 1
            }
            cleanedChars.push(' ')
            continue
        }
        cleanedChars.push(ch)
        i += 1
    }

    const cleaned = cleanedChars.join('')
    const entries: string[] = []
    let depth = 0
    let start = 0
    let inDouble = false
    let inSingle = false

    for (let k = 0; k < cleaned.length; k++) {
        const ch = cleaned[k]
        if (inDouble) {
            if (ch === '"') {
                if (cleaned[k + 1] === '"') {
                    k += 1
                } else {
                    inDouble = false
                }
            }
            continue
        }
        if (inSingle) {
            if (ch === '\'') {
                if (cleaned[k + 1] === '\'') {
                    k += 1
                } else {
                    inSingle = false
                }
            }
            continue
        }
        if (ch === '"') {
            inDouble = true
            continue
        }
        if (ch === '\'' && !isTransposeQuote(cleaned, k)) {
            inSingle = true
            continue
        }
        if (ch === '(' || ch === '{' || ch === '[') {
            depth += 1
        } else if (ch === ')' || ch === '}' || ch === ']') {
            depth = Math.max(0, depth - 1)
        } else if (ch === ',' && depth === 0) {
            const piece = cleaned.slice(start, k).trim()
            if (piece.length > 0) {
                entries.push(piece)
            }
            start = k + 1
        }
    }

    const tail = cleaned.slice(start).trim()
    if (tail.length > 0) {
        entries.push(tail)
    }
    return entries
}

function parseBooleanAttributeValue (rawValue: string): boolean | 'unknown' {
    const normalized = rawValue.trim().replace(/\s+/g, '')
    if (normalized === 'true' || normalized === '1' || normalized === '~false' || normalized === '~0') {
        return true
    }
    if (normalized === 'false' || normalized === '0' || normalized === '~true' || normalized === '~1') {
        return false
    }
    return 'unknown'
}

/**
 * Parses a full `properties (...)` attribute header directly from normalized source
 * across `...` continuations and comments (never relying on truncated `propertiesBlocks.name`).
 * Distinguishes strictly class-private (`Access = private` or both `GetAccess = private` and
 * `SetAccess = private`) from `public`, `protected`, `?Friend` access lists, and mixed
 * `GetAccess`/`SetAccess` (e.g. `GetAccess = private, SetAccess = public`).
 */
export function parsePropertyBlockAttributes (
    sourceIndex: SourceIndex,
    blockRange: Range
): PropertyBlockAttributes {
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(blockRange.start)
    const blockEndOffset = sourceIndex.positionToOffset(blockRange.end)

    const kw = readIdentifierAt(text, startOffset)
    if (kw == null || kw.name !== 'properties') {
        return { blockRange, isConstant: 'unknown', isStrictlyPrivateAccess: 'unknown' }
    }

    const ws = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
    if (ws.unterminatedContinuation) {
        return { blockRange, isConstant: 'unknown', isStrictlyPrivateAccess: 'unknown' }
    }
    if (ws.offset >= blockEndOffset || text[ws.offset] !== '(') {
        return { blockRange, isConstant: false, isStrictlyPrivateAccess: false }
    }

    const afterParen = skipBalancedDelimited(text, ws.offset)
    if (afterParen < 0 || afterParen > blockEndOffset) {
        return { blockRange, isConstant: 'unknown', isStrictlyPrivateAccess: 'unknown' }
    }

    const rawInside = text.slice(ws.offset + 1, afterParen - 1)
    const items = splitAttributeList(rawInside)
    let isConstant: boolean | 'unknown' = false
    let getAccess: AccessLevel = 'public'
    let setAccess: AccessLevel = 'public'

    for (const item of items) {
        const eqIdx = item.indexOf('=')
        if (eqIdx < 0) {
            const compact = item.replace(/\s+/g, '')
            if (/^~constant$/i.test(compact)) {
                isConstant = false
            } else if (/^constant$/i.test(compact)) {
                isConstant = true
            }
        } else {
            const key = item.slice(0, eqIdx).trim()
            const val = item.slice(eqIdx + 1).trim()
            if (/^constant$/i.test(key)) {
                isConstant = parseBooleanAttributeValue(val)
            } else if (/^access$/i.test(key)) {
                const level = parseAccessAttributeValue(val)
                getAccess = level
                setAccess = level
            } else if (/^getaccess$/i.test(key)) {
                getAccess = parseAccessAttributeValue(val)
            } else if (/^setaccess$/i.test(key)) {
                setAccess = parseAccessAttributeValue(val)
            }
        }
    }

    let isStrictlyPrivateAccess: boolean | 'unknown'
    if (getAccess === 'unknown' || setAccess === 'unknown') {
        isStrictlyPrivateAccess = 'unknown'
    } else {
        isStrictlyPrivateAccess = getAccess === 'private' && setAccess === 'private'
    }

    return { blockRange, isConstant, isStrictlyPrivateAccess }
}

/**
 * Parses a full `methods (...)` attribute header directly from normalized source
 * across `...` continuations and comments.
 */
export function parseMethodBlockAttributes (
    sourceIndex: SourceIndex,
    blockRange: Range
): MethodBlockAttributes {
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(blockRange.start)
    const blockEndOffset = sourceIndex.positionToOffset(blockRange.end)

    const kw = readIdentifierAt(text, startOffset)
    if (kw == null || kw.name !== 'methods') {
        return { blockRange, isStrictlyPrivateAccess: 'unknown' }
    }

    const ws = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
    if (ws.unterminatedContinuation) {
        return { blockRange, isStrictlyPrivateAccess: 'unknown' }
    }
    if (ws.offset >= blockEndOffset || text[ws.offset] !== '(') {
        return { blockRange, isStrictlyPrivateAccess: false }
    }

    const afterParen = skipBalancedDelimited(text, ws.offset)
    if (afterParen < 0 || afterParen > blockEndOffset) {
        return { blockRange, isStrictlyPrivateAccess: 'unknown' }
    }

    const rawInside = text.slice(ws.offset + 1, afterParen - 1)
    const items = splitAttributeList(rawInside)
    let access: AccessLevel = 'public'

    for (const item of items) {
        const eqIdx = item.indexOf('=')
        if (eqIdx >= 0) {
            const key = item.slice(0, eqIdx).trim()
            const val = item.slice(eqIdx + 1).trim()
            if (/^access$/i.test(key)) {
                access = parseAccessAttributeValue(val)
            }
        }
    }

    return {
        blockRange,
        isStrictlyPrivateAccess: access === 'unknown' ? 'unknown' : access === 'private'
    }
}

/**
 * Determines both Constant status and strictly-private access status for a class property.
 */
export function classifyPropertyAttributes (
    sourceIndex: SourceIndex | null,
    classdefInfo: MatlabClassdefInfo,
    prop: ScopedNamedRange
): { isConstant: boolean | 'unknown', isStrictlyPrivateAccess: boolean | 'unknown' } {
    if (sourceIndex == null) {
        return { isConstant: 'unknown', isStrictlyPrivateAccess: 'unknown' }
    }
    for (const block of classdefInfo.propertiesBlocks) {
        if (isPositionWithinRange(prop.range.start, block.range)) {
            const attrs = parsePropertyBlockAttributes(sourceIndex, block.range)
            return {
                isConstant: attrs.isConstant,
                isStrictlyPrivateAccess: attrs.isStrictlyPrivateAccess
            }
        }
    }
    return { isConstant: 'unknown', isStrictlyPrivateAccess: 'unknown' }
}

/**
 * Determines whether a class property is declared in a `Constant` properties block.
 * Returns `'unknown'` if the enclosing properties block or header cannot be parsed.
 */
export function classifyPropertyConstantStatus (
    sourceIndex: SourceIndex | null,
    classdefInfo: MatlabClassdefInfo,
    prop: ScopedNamedRange
): boolean | 'unknown' {
    return classifyPropertyAttributes(sourceIndex, classdefInfo, prop).isConstant
}

/**
 * Determines whether a class method (defined or prototyped inside `classdefInfo`) has
 * strictly `Access = private` (as opposed to `public`, `protected`, or `?Friend` access list).
 */
export function classifyMethodStrictlyPrivateStatus (
    sourceIndex: SourceIndex | null,
    classdefInfo: MatlabClassdefInfo,
    memberPos: Position
): boolean | 'unknown' {
    if (sourceIndex == null) {
        return 'unknown'
    }
    for (const block of classdefInfo.methodsBlocks) {
        if (isPositionWithinRange(memberPos, block.range)) {
            return parseMethodBlockAttributes(sourceIndex, block.range).isStrictlyPrivateAccess
        }
    }
    return 'unknown'
}

// ============================================================================
// 4. Anonymous Function Lambda Parameter Detector
// ============================================================================

export interface LambdaParamHit {
    readonly paramName: string
    readonly paramRange: Range
}

function isLineInsideBlockComment (sourceIndex: SourceIndex, line: number): boolean {
    const text = sourceIndex.text
    let depth = 0
    const maxLine = Math.min(line, sourceIndex.lineStarts.length - 1)
    for (let ln = 0; ln <= maxLine; ln++) {
        const marker = getBlockCommentMarkerOnLine(text, sourceIndex.lineStarts[ln])
        if (marker?.kind === 'open') {
            depth += 1
        } else if (marker?.kind === 'close') {
            if (ln === line) {
                return depth > 0
            }
            depth = Math.max(0, depth - 1)
        }
    }
    return depth > 0
}

/**
 * Checks whether `position` lies on an anonymous function `@(p1, p2) ...` parameter
 * (either in the parameter declaration list or as a reference to that parameter
 * inside the lambda body).
 *
 * Strictly target-specific: calls to package/config functions inside `@()` (such as
 * `@() aa.generateJammerBatch(...)` or `@(z) aa.dbToPower(z)`) return `null`.
 */
export function findAnonymousLambdaParamAtPosition (
    sourceIndex: SourceIndex,
    position: Position
): LambdaParamHit | null {
    if (isLineInsideBlockComment(sourceIndex, position.line)) {
        return null
    }
    const text = sourceIndex.text
    const targetOffset = sourceIndex.positionToOffset(position)

    // First extract the identifier directly under the cursor (must NOT be preceded by '.')
    let idStart = targetOffset
    while (idStart > 0 && isIdentifierCont(text[idStart - 1])) {
        idStart -= 1
    }
    let idEnd = targetOffset
    while (idEnd < text.length && isIdentifierCont(text[idEnd])) {
        idEnd += 1
    }
    if (idStart >= idEnd || !isIdentifierStart(text[idStart])) {
        return null
    }
    const cursorWord = text.slice(idStart, idEnd)

    // Field access like `z.prop` where cursor is on `prop` is NOT the lambda param itself
    let beforeId = idStart - 1
    while (beforeId >= 0 && isHorizontalSpace(text[beforeId])) {
        beforeId -= 1
    }
    if (beforeId >= 0 && text[beforeId] === '.') {
        return null
    }

    // Walk backward across continued lines to find the start of the logical statement
    let scanLine = position.line
    while (scanLine > 0) {
        const prevStart = sourceIndex.lineStarts[scanLine - 1]
        const prevEnd = sourceIndex.lineStarts[scanLine] - 1
        const prevLine = text.slice(prevStart, prevEnd)
        if (!prevLine.includes('...')) {
            break
        }
        scanLine -= 1
    }
    const scanStart = sourceIndex.lineStarts[scanLine]

    // Scan forward from scanStart up to idEnd, finding every `@(params)` whose body can cover idStart
    const activeLambdas: Array<{
        params: Array<{ name: string, start: number, end: number }>
        enclosingDelimiterDepth: number
    }> = []

    let i = scanStart
    let delimiterDepth = 0

    while (i <= idEnd && i < text.length) {
        const ch = text[i]
        if (ch === '"') {
            i = skipDoubleQuotedString(text, i)
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = skipSingleQuotedCharVector(text, i)
            continue
        }
        if (ch === '%') {
            i = skipLineComment(text, i)
            continue
        }
        if (text.startsWith('...', i)) {
            i = skipLineComment(text, i + 3)
            if (i < text.length && text[i] === '\n') {
                i += 1
            }
            continue
        }

        if (ch === '@' && text[i + 1] === '(') {
            const closeParen = skipBalancedDelimited(text, i + 1)
            if (closeParen > i + 2) {
                const params: Array<{ name: string, start: number, end: number }> = []
                let p = i + 2
                const pEnd = closeParen - 1
                while (p < pEnd) {
                    const ws = skipHorizontalWhitespaceAndContinuations(text, p)
                    p = ws.offset
                    if (p >= pEnd) {
                        break
                    }
                    if (text[p] === ',') {
                        p += 1
                        continue
                    }
                    const ident = readIdentifierAt(text, p)
                    if (ident != null && ident.endOffset <= pEnd) {
                        params.push({ name: ident.name, start: p, end: ident.endOffset })
                        p = ident.endOffset
                    } else {
                        p += 1
                    }
                }

                // Check if cursor is directly on one of the parameter declarations in `@(p1, p2)`
                for (const param of params) {
                    if (idStart >= param.start && idEnd <= param.end) {
                        return {
                            paramName: param.name,
                            paramRange: sourceIndex.rangeFromOffsets(param.start, param.end)
                        }
                    }
                }

                if (params.length > 0 && closeParen <= idStart) {
                    activeLambdas.push({ params, enclosingDelimiterDepth: delimiterDepth })
                }

                i = closeParen
                continue
            }
        }

        if (ch === '(' || ch === '[' || ch === '{') {
            delimiterDepth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            delimiterDepth = Math.max(0, delimiterDepth - 1)
            // Pop any lambdas that belonged to an inner closed delimiter
            while (
                activeLambdas.length > 0 &&
                activeLambdas[activeLambdas.length - 1].enclosingDelimiterDepth > delimiterDepth
            ) {
                activeLambdas.pop()
            }
        } else if ((ch === ';' || ch === '\n' || ch === ',') && activeLambdas.length > 0) {
            // Pop lambdas terminated by statement/argument boundary at their enclosing depth
            while (
                activeLambdas.length > 0 &&
                activeLambdas[activeLambdas.length - 1].enclosingDelimiterDepth >= delimiterDepth
            ) {
                activeLambdas.pop()
            }
        }

        i += 1
    }

    // Check if cursorWord matches any still-active enclosing anonymous lambda parameter
    for (let k = activeLambdas.length - 1; k >= 0; k--) {
        const match = activeLambdas[k].params.find(p => p.name === cursorWord)
        if (match != null) {
            return {
                paramName: match.name,
                paramRange: sourceIndex.rangeFromOffsets(idStart, idEnd)
            }
        }
    }

    return null
}
