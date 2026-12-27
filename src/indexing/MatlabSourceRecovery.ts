// Copyright 2026 The MathWorks, Inc.

import { Position, Range, TextDocuments } from 'vscode-languageserver'
import type { TextDocument } from 'vscode-languageserver-textdocument'
import type FileInfoIndex from './FileInfoIndex'
import { canonicalFileKey, normalizeMatlabSourceText } from '../utils/CanonicalUriUtils'
import {
    ConditionalBlockInfo,
    FileIndexEntry,
    TrackedFileInfoView,
    FunctionParentScope,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    ScopedNamedRange
} from './FileInfoIndex'
import { isPositionWithinRange } from '../utils/PositionUtils'

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const EXACT_IMPORT_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const WILDCARD_IMPORT_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*\.\*$/

export function findOpenDocumentByUri (
    documentManager: TextDocuments<TextDocument>,
    uri: string
): TextDocument | undefined {
    const direct = documentManager.get(uri)
    if (direct != null) {
        return direct
    }
    const targetKey = canonicalFileKey(uri)
    return documentManager.all().find(doc => canonicalFileKey(doc.uri) === targetKey)
}

interface CachedSourceIndex {
    readonly sourceText: string
    readonly sourceIndex: SourceIndex
    readonly version?: number
}

/**
 * Fast UTF-16 offset <-> LSP Position index over LF-normalized MATLAB source text
 * (single leading BOM already stripped, CRLF/CR already normalized to LF).
 */
export class SourceIndex {
    private static readonly sourceCache = new WeakMap<object, CachedSourceIndex>()

    private readonly lineStarts: readonly number[]

    constructor (readonly text: string) {
        const starts: number[] = [0]
        for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) === 10 /* \n */) {
                starts.push(i + 1)
            }
        }
        this.lineStarts = starts
    }

    static forEntry (
        entry: Readonly<FileIndexEntry> | undefined,
        documents?: TextDocuments<TextDocument>,
        trackedView?: TrackedFileInfoView
    ): SourceIndex | null {
        if (entry == null) return null
        if (trackedView != null) return trackedView.getPhysicalFile(entry.uri)?.sourceIndex ?? null

        const sourceText = entry.normalizedSourceText
        if (sourceText != null) {
            return SourceIndex.forNormalizedText(entry, sourceText)
        }
        return SourceIndex.untracked(entry.uri, documents)
    }

    static forUri (
        uri: string,
        fileInfoIndex: FileInfoIndex,
        documents: TextDocuments<TextDocument>,
        trackedView?: TrackedFileInfoView
    ): SourceIndex | null {
        if (trackedView != null) return trackedView.getPhysicalFile(uri)?.sourceIndex ?? null
        const entry = fileInfoIndex.getEntry(uri)
        return entry != null
            ? SourceIndex.forEntry(entry, documents)
            : SourceIndex.untracked(uri, documents)
    }

    static forOpenDocumentUri (
        uri: string,
        fileInfoIndex: FileInfoIndex,
        documents: TextDocuments<TextDocument>
    ): SourceIndex | null {
        const doc = findOpenDocumentByUri(documents, uri)
        return doc != null ? SourceIndex.forDocument(doc) : SourceIndex.forUri(uri, fileInfoIndex, documents)
    }

    static forOpenDocumentEntry (
        entry: Readonly<FileIndexEntry> | undefined,
        documents: TextDocuments<TextDocument>
    ): SourceIndex | null {
        if (entry == null) return null
        const doc = findOpenDocumentByUri(documents, entry.uri)
        return doc != null ? SourceIndex.forDocument(doc) : SourceIndex.forEntry(entry)
    }

    static forNormalizedText (owner: object, sourceText: string): SourceIndex {
        return SourceIndex.fromOwnedText(owner, sourceText)
    }

    static forDocument (document: TextDocument): SourceIndex {
        return SourceIndex.fromOwnedText(document, document.getText(), document.version, true)
    }

    private static fromOwnedText (
        owner: object,
        sourceText: string,
        version?: number,
        normalize = false
    ): SourceIndex {
        const cached = SourceIndex.sourceCache.get(owner)
        if (cached?.sourceText === sourceText && cached.version === version) {
            return cached.sourceIndex
        }
        const sourceIndex = new SourceIndex(normalize ? normalizeMatlabSourceText(sourceText) : sourceText)
        SourceIndex.sourceCache.set(owner, { sourceText, sourceIndex, version })
        return sourceIndex
    }

    private static untracked (
        uri: string,
        documents?: TextDocuments<TextDocument>
    ): SourceIndex | null {
        if (documents == null) return null
        const doc = findOpenDocumentByUri(documents, uri)
        return doc != null ? SourceIndex.forDocument(doc) : null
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

    get lineCount (): number {
        return this.lineStarts.length
    }

    lineStartOffset (line: number): number {
        return this.lineStarts[line]
    }

    lineText (line: number): string {
        if (line < 0 || line >= this.lineStarts.length) {
            return ''
        }
        const start = this.lineStarts[line]
        const end = line + 1 < this.lineStarts.length
            ? this.lineStarts[line + 1] - 1
            : this.text.length
        return this.text.slice(start, end)
    }

    lineSpan (line: number): { start: number, end: number, rawLine: string } | null {
        if (line < 0 || line >= this.lineStarts.length) {
            return null
        }
        const start = this.lineStarts[line]
        const rawLine = this.lineText(line)
        return { start, end: start + rawLine.length, rawLine }
    }

    /**
     * Returns the character offset of the `'@'` operator immediately preceding `range`
     * (named function handle syntax such as `@foo`, `@ foo`, or `@ ... % comment\n foo`),
     * handling arbitrary horizontal whitespace and MATLAB `...` line continuations (LF/CRLF,
     * trailing comments, blank lines, `%` comment lines, and `%{ ... %}` block comments).
     * Returns `null` if `range` is not preceded by a named-handle `'@'`.
     */
    findPrecedingAtSignOffset (range: Range): number | null {
        const targetOffset = this.positionToOffset(range.start)
        let idx = targetOffset - 1
        while (idx >= 0 && isHorizontalSpace(this.text[idx])) {
            idx -= 1
        }
        let atIdx: number | null = null
        if (idx >= 0 && this.text[idx] === '@') {
            atIdx = idx
        } else if (idx >= 0 && (this.text[idx] === '\n' || this.text[idx] === '\r')) {
            atIdx = findContinuationPrecedingAtSignOffset(this.text, targetOffset, idx + 1)
        }
        if (atIdx == null) {
            return null
        }
        // Superclass method dispatch (`method@SuperClass`) has an identifier directly preceding `@`.
        if (atIdx > 0 && isIdentifierCont(this.text[atIdx - 1])) {
            return null
        }
        return atIdx
    }

    /**
     * Checks whether the identifier at range is immediately preceded by '@'
     * (named function handle syntax such as @foo, @ foo, @pkg.foo, or @ ...\n foo).
     */
    isPrecededByAtSign (range: Range): boolean {
        return this.findPrecedingAtSignOffset(range) != null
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

const NON_TRANSPOSE_PRECEDING_KEYWORDS = new Set([
    'case',
    'else',
    'elseif',
    'for',
    'if',
    'otherwise',
    'parfor',
    'return',
    'switch',
    'while'
])

/**
 * Checks whether a single quote at `offset` is a MATLAB transpose operator rather
 * than the start of a single-quoted character vector.
 */
export function isTransposeQuote (text: string, offset: number): boolean {
    if (offset <= 0) {
        return false
    }
    const prev = text[offset - 1]
    if (isIdentifierCont(prev)) {
        let start = offset - 1
        while (start > 0 && isIdentifierCont(text[start - 1])) {
            start -= 1
        }
        const token = text.slice(start, offset)
        if (NON_TRANSPOSE_PRECEDING_KEYWORDS.has(token) && (start === 0 || text[start - 1] !== '.')) {
            return false
        }
        return true
    }
    return prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
}

/**
 * Skips a double-quoted MATLAB string literal ("...") starting at `offset`.
 * Returns the offset immediately after the closing quote, or text.length if unterminated.
 */
export function skipDoubleQuotedString (text: string, offset: number): number {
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
export function skipSingleQuotedCharVector (text: string, offset: number): number {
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
export function skipLineComment (text: string, offset: number): number {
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
export function getBlockCommentMarkerOnLine (text: string, lineStart: number): { kind: 'open' | 'close', lineEnd: number } | null {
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
    if (i < text.length && text[i] === '\r') {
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
export function skipBlockCommentFromLineStart (text: string, lineStart: number): number {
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
export function skipHorizontalWhitespaceAndContinuations (text: string, startOffset: number): WhitespaceSkipResult {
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
                if (j < text.length && text[j] === '\r' && text[j + 1] === '\n') {
                    i = j + 2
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

function previousLineBounds (text: string, currentLineStart: number): { lineStart: number, lineEnd: number } | null {
    if (currentLineStart <= 0) {
        return null
    }
    let lineEnd = currentLineStart - 1
    if (text[lineEnd] === '\n' && lineEnd > 0 && text[lineEnd - 1] === '\r') {
        lineEnd -= 1
    }
    const prevNl = lineEnd > 0 ? text.lastIndexOf('\n', lineEnd - 1) : -1
    return { lineStart: prevNl + 1, lineEnd }
}

/**
 * Scans backward across MATLAB `...` line continuations (plus blank lines, `%` comment lines,
 * and `%{ ... %}` block comments on LF or CRLF) to locate a preceding unquoted, uncommented `'@'`
 * whose forward continuation skip reaches `targetOffset` exactly.
 */
function findContinuationPrecedingAtSignOffset (
    text: string,
    targetOffset: number,
    initialLineStart: number
): number | null {
    let curLineStart = initialLineStart
    let blockCommentDepth = 0

    while (curLineStart > 0) {
        const bounds = previousLineBounds(text, curLineStart)
        if (bounds == null) {
            return null
        }
        const { lineStart, lineEnd } = bounds
        curLineStart = lineStart

        const blockMarker = getBlockCommentMarkerOnLine(text, lineStart)
        if (blockMarker?.kind === 'close') {
            blockCommentDepth += 1
            continue
        }
        if (blockMarker?.kind === 'open') {
            if (blockCommentDepth > 0) {
                blockCommentDepth -= 1
                continue
            }
            return null
        }
        if (blockCommentDepth > 0) {
            continue
        }

        let k = lineStart
        while (k < lineEnd && isHorizontalSpace(text[k])) {
            k += 1
        }
        if (k >= lineEnd || text[k] === '%') {
            continue
        }

        // Scan code line forward respecting MATLAB string/char literals, `%` comments, and `...`
        let i = lineStart
        let lastNonSpaceIdx = -1
        let foundEllipsis = false
        while (i < lineEnd) {
            const ch = text[i]
            if (isHorizontalSpace(ch)) {
                i += 1
                continue
            }
            if (ch === '%') {
                break
            }
            if (text.startsWith('...', i)) {
                foundEllipsis = true
                break
            }
            if (ch === '"') {
                i = Math.min(lineEnd, skipDoubleQuotedString(text, i))
                lastNonSpaceIdx = i - 1
                continue
            }
            if (ch === '\'' && !isTransposeQuote(text, i)) {
                i = Math.min(lineEnd, skipSingleQuotedCharVector(text, i))
                lastNonSpaceIdx = i - 1
                continue
            }
            lastNonSpaceIdx = i
            i += 1
        }

        if (!foundEllipsis) {
            return null
        }
        if (lastNonSpaceIdx < 0) {
            // Continuation-only line (`... % comment`), continue walking backward
            continue
        }
        if (text[lastNonSpaceIdx] === '@') {
            const fwd = skipHorizontalWhitespaceAndContinuations(text, lastNonSpaceIdx + 1)
            return fwd.offset === targetOffset ? lastNonSpaceIdx : null
        }
        return null
    }

    return null
}

/**
 * Parses a named function handle operand (`@foo`, `@ foo`, `@ ... % comment\n pkg.foo`) from
 * `text.slice(startOffset, endOffset)` using MATLAB's horizontal-whitespace and `...` continuation
 * lexer. Returns the canonical dotted identifier or `null` for anonymous handles (`@(x)...`) or
 * non-handle expressions.
 */
export function isAnonymousHandleSpan (
    text: string,
    startOffset: number,
    endOffset: number
): boolean {
    let i = skipHorizontalWhitespaceAndContinuations(text, startOffset).offset
    if (i >= endOffset || text[i] !== '@') {
        return false
    }
    i = skipHorizontalWhitespaceAndContinuations(text, i + 1).offset
    return i < endOffset && text[i] === '('
}

export function extractNamedHandleWithAtOffset (
    text: string,
    startOffset: number,
    endOffset: number
): { target: string, atOffset: number } | null {
    const atOffset = skipHorizontalWhitespaceAndContinuations(text, startOffset).offset
    if (atOffset >= endOffset || text[atOffset] !== '@') {
        return null
    }
    let i = skipHorizontalWhitespaceAndContinuations(text, atOffset + 1).offset
    if (i >= endOffset || !isIdentifierStart(text[i])) {
        return null
    }
    const parts: string[] = []
    while (i < endOffset) {
        const segStart = i
        if (!isIdentifierStart(text[i])) {
            return null
        }
        i += 1
        while (i < endOffset && isIdentifierCont(text[i])) {
            i += 1
        }
        parts.push(text.slice(segStart, i))
        const afterSeg = skipHorizontalWhitespaceAndContinuations(text, i).offset
        if (afterSeg >= endOffset) {
            return { target: parts.join('.'), atOffset }
        }
        if (isMemberDotAt(text, afterSeg)) {
            i = skipHorizontalWhitespaceAndContinuations(text, afterSeg + 1).offset
            if (i >= endOffset) {
                return null
            }
            continue
        }
        return null
    }
    return parts.length > 0 ? { target: parts.join('.'), atOffset } : null
}

export function extractNamedHandleTargetFromSpan (
    text: string,
    startOffset: number,
    endOffset: number
): string | null {
    return extractNamedHandleWithAtOffset(text, startOffset, endOffset)?.target ?? null
}

export function isMemberDotAt (text: string, offset: number): boolean {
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

export function readIdentifierAt (text: string, offset: number): { name: string, endOffset: number } | null {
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
export function skipBalancedDelimited (text: string, openOffset: number): number {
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

export interface TextSpan {
    readonly startOffset: number
    readonly endOffset: number
}

export interface ParsedStringLiteral {
    readonly value: string
    readonly innerStartOffset: number
    readonly innerEndOffset: number
    readonly quote: '\'' | '"'
    readonly hasEscapedQuotes: boolean
}

export type ParsedCallArgs =
    | { readonly kind: 'functional', readonly spans: readonly TextSpan[], readonly hasEmpty: boolean, readonly closeOffset: number }
    | { readonly kind: 'command', readonly tokens: readonly TextSpan[] }
    | { readonly kind: 'none' }
    | { readonly kind: 'malformed', readonly reason: string }

export interface ReadDottedIdentifierOptions {
    readonly maxOffset?: number
    readonly mode?: 'strict' | 'prefix'
}

function isSkippableSpace (ch: string | undefined, includeNewlines: boolean): boolean {
    if (isHorizontalSpace(ch)) {
        return true
    }
    return includeNewlines && (ch === '\n' || ch === '\r')
}

export function skipWhitespaceAndContinuations (
    text: string,
    startOffset: number,
    includeNewlines = false
): { offset: number, unterminatedContinuation: boolean } {
    let i = startOffset
    while (i < text.length) {
        while (i < text.length && isSkippableSpace(text[i], includeNewlines)) {
            i += 1
        }
        if (text.startsWith('...', i)) {
            const skipped = skipHorizontalWhitespaceAndContinuations(text, i)
            if (skipped.unterminatedContinuation) {
                return { offset: skipped.offset, unterminatedContinuation: true }
            }
            i = skipped.offset
            continue
        }
        if (includeNewlines && text[i] === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = skipBlockCommentFromLineStart(text, lineStart)
            } else {
                i = skipLineComment(text, i)
            }
            continue
        }
        break
    }
    return { offset: i, unterminatedContinuation: false }
}

export function trimCodeSpan (text: string, start: number, end: number): TextSpan | null {
    let s = start
    while (s < end) {
        const ch = text[s]
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            s += 1
            continue
        }
        if (text.startsWith('...', s)) {
            s = Math.min(end, skipLineComment(text, s + 3))
            if (s < end && text[s] === '\n') {
                s += 1
            }
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', s - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                s = Math.min(end, skipBlockCommentFromLineStart(text, lineStart))
            } else {
                s = Math.min(end, skipLineComment(text, s))
            }
            continue
        }
        break
    }

    let scan = s
    let lastCodeEnd = s
    while (scan < end) {
        const ch = text[scan]
        if (ch === '"') {
            scan = Math.min(end, skipDoubleQuotedString(text, scan))
            lastCodeEnd = scan
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, scan)) {
            scan = Math.min(end, skipSingleQuotedCharVector(text, scan))
            lastCodeEnd = scan
            continue
        }
        if (text.startsWith('...', scan)) {
            scan = Math.min(end, skipLineComment(text, scan + 3))
            if (scan < end && text[scan] === '\n') {
                scan += 1
            }
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', scan - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                scan = Math.min(end, skipBlockCommentFromLineStart(text, lineStart))
            } else {
                scan = Math.min(end, skipLineComment(text, scan))
            }
            continue
        }
        if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
            lastCodeEnd = scan + 1
        }
        scan += 1
    }

    if (lastCodeEnd <= s) {
        return null
    }
    return { startOffset: s, endOffset: lastCodeEnd }
}

/** Finds the string and character vector literals outside comments. The spans include the quotes. */
export function findStringLiterals (text: string): TextSpan[] {
    const literals: TextSpan[] = []
    let i = 0
    while (i < text.length) {
        const ch = text[i]
        if (ch === '"' || (ch === '\'' && !isTransposeQuote(text, i))) {
            const endOffset = ch === '"' ? skipDoubleQuotedString(text, i) : skipSingleQuotedCharVector(text, i)
            literals.push({ startOffset: i, endOffset })
            i = endOffset
        } else if (text.startsWith('...', i)) {
            i = skipLineComment(text, i + 3)
        } else if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            i = getBlockCommentMarkerOnLine(text, lineStart)?.kind === 'open'
                ? skipBlockCommentFromLineStart(text, lineStart)
                : skipLineComment(text, i)
        } else {
            i += 1
        }
    }
    return literals
}

export function splitTopLevelSpans (
    text: string,
    innerStart: number,
    innerEnd: number,
    separator: ',' | ';,' = ','
): { spans: TextSpan[], hasEmpty: boolean } {
    const rawSlices: TextSpan[] = []
    let depth = 0
    let sliceStart = innerStart
    let i = innerStart

    while (i < innerEnd) {
        const ch = text[i]
        if (ch === '"') {
            i = Math.min(innerEnd, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(innerEnd, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = Math.min(innerEnd, skipBlockCommentFromLineStart(text, lineStart))
            } else {
                i = Math.min(innerEnd, skipLineComment(text, i))
            }
            continue
        }
        if (text.startsWith('...', i)) {
            i = Math.min(innerEnd, skipLineComment(text, i + 3))
            if (i < innerEnd && text[i] === '\n') {
                i += 1
            }
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth = Math.max(0, depth - 1)
        } else if (depth === 0 && (ch === ',' || (separator === ';,' && ch === ';'))) {
            rawSlices.push({ startOffset: sliceStart, endOffset: i })
            sliceStart = i + 1
        }
        i += 1
    }
    rawSlices.push({ startOffset: sliceStart, endOffset: innerEnd })

    if (rawSlices.length === 1) {
        const single = trimCodeSpan(text, rawSlices[0].startOffset, rawSlices[0].endOffset)
        return single == null ? { spans: [], hasEmpty: false } : { spans: [single], hasEmpty: false }
    }

    const spans: TextSpan[] = []
    let hasEmpty = false
    for (const raw of rawSlices) {
        const trimmed = trimCodeSpan(text, raw.startOffset, raw.endOffset)
        if (trimmed == null) {
            hasEmpty = true
        } else {
            spans.push(trimmed)
        }
    }
    return { spans, hasEmpty }
}

export function parseExactStringLiteralSpan (text: string, span: TextSpan): ParsedStringLiteral | null {
    const raw = text.slice(span.startOffset, span.endOffset)
    if (raw.length < 2) {
        return null
    }
    const quote = raw[0]
    if ((quote !== '\'' && quote !== '"') || raw[raw.length - 1] !== quote) {
        return null
    }
    const inner = raw.slice(1, -1)
    let out = ''
    let hasEscapedQuotes = false
    let i = 0
    while (i < inner.length) {
        if (inner[i] === quote) {
            if (inner[i + 1] === quote) {
                out += quote
                hasEscapedQuotes = true
                i += 2
                continue
            }
            return null
        }
        if (inner[i] === '\n') {
            return null
        }
        out += inner[i]
        i += 1
    }
    return {
        value: out,
        innerStartOffset: span.startOffset + 1,
        innerEndOffset: span.endOffset - 1,
        quote,
        hasEscapedQuotes
    }
}

export function readDottedIdentifierAt (
    sourceIndex: SourceIndex,
    startOffset: number,
    options: ReadDottedIdentifierOptions = {}
): { qualifiedName: string, components: NamedRange[], endOffset: number } | null {
    const text = sourceIndex.text
    const maxOffset = options.maxOffset ?? text.length
    const mode = options.mode ?? 'strict'

    const first = readIdentifierAt(text, startOffset)
    if (first == null || first.endOffset > maxOffset) {
        return null
    }
    const components: NamedRange[] = [{
        name: first.name,
        range: sourceIndex.rangeFromOffsets(startOffset, first.endOffset)
    }]
    let cur = first.endOffset

    while (cur < maxOffset) {
        const wsDot = skipWhitespaceAndContinuations(text, cur)
        if (
            wsDot.unterminatedContinuation ||
            wsDot.offset >= maxOffset ||
            !isMemberDotAt(text, wsDot.offset)
        ) {
            break
        }
        const wsNext = skipWhitespaceAndContinuations(text, wsDot.offset + 1)
        if (wsNext.unterminatedContinuation || wsNext.offset >= maxOffset) {
            return mode === 'strict' ? null : { qualifiedName: components.map(c => c.name).join('.'), components, endOffset: cur }
        }
        const nextIdent = readIdentifierAt(text, wsNext.offset)
        if (nextIdent == null || nextIdent.endOffset > maxOffset) {
            return mode === 'strict' ? null : { qualifiedName: components.map(c => c.name).join('.'), components, endOffset: cur }
        }
        components.push({
            name: nextIdent.name,
            range: sourceIndex.rangeFromOffsets(wsNext.offset, nextIdent.endOffset)
        })
        cur = nextIdent.endOffset
    }

    return {
        qualifiedName: components.map(c => c.name).join('.'),
        components,
        endOffset: cur
    }
}

function previousLineEndsWithContinuation (text: string, newlineOffset: number): boolean {
    let curNewline = newlineOffset
    let blockCommentDepth = 0
    while (curNewline >= 0) {
        let lineEnd = curNewline
        if (lineEnd > 0 && text[lineEnd - 1] === '\r') {
            lineEnd -= 1
        }
        let lineStart = lineEnd
        while (lineStart > 0 && text[lineStart - 1] !== '\n') {
            lineStart -= 1
        }
        const trimmed = text.slice(lineStart, lineEnd).trim()
        if (trimmed === '%}') {
            blockCommentDepth += 1
            curNewline = lineStart - 1
            continue
        }
        if (blockCommentDepth > 0) {
            if (trimmed === '%{') {
                blockCommentDepth -= 1
            }
            curNewline = lineStart - 1
            continue
        }
        if (trimmed.length === 0 || trimmed.startsWith('%')) {
            curNewline = lineStart - 1
            continue
        }
        let i = lineStart
        while (i < lineEnd) {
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
                return false
            }
            if (ch === '.' && i + 2 < lineEnd && text[i + 1] === '.' && text[i + 2] === '.') {
                return true
            }
            i += 1
        }
        return false
    }
    return false
}

const STATEMENT_PREFIX_KEYWORDS = new Set(['else', 'try', 'otherwise', 'spmd'])

export function isAtStatementStart (text: string, offset: number): boolean {
    let i = offset - 1
    while (i >= 0 && isHorizontalSpace(text[i])) {
        i -= 1
    }
    if (i < 0) {
        return true
    }
    const prev = text[i]
    if (prev === ';' || prev === ',') {
        return true
    }
    if (prev === '\n') {
        return !previousLineEndsWithContinuation(text, i)
    }
    if (/[A-Za-z]/.test(prev)) {
        let kwStart = i
        while (kwStart > 0 && /[A-Za-z0-9_]/.test(text[kwStart - 1])) {
            kwStart -= 1
        }
        if (kwStart > 0 && text[kwStart - 1] === '.') {
            return false
        }
        const word = text.slice(kwStart, i + 1)
        if (STATEMENT_PREFIX_KEYWORDS.has(word)) {
            return isAtStatementStart(text, kwStart)
        }
    }
    return false
}

export function readCallArguments (text: string, refStartOffset: number, refEndOffset: number): ParsedCallArgs {
    const ws0 = skipWhitespaceAndContinuations(text, refEndOffset)
    if (ws0.unterminatedContinuation) {
        return { kind: 'malformed', reason: 'Unterminated line continuation after call expression.' }
    }
    if (text[ws0.offset] === '(') {
        const closeOffset = skipBalancedDelimited(text, ws0.offset)
        if (closeOffset < 0) {
            return { kind: 'malformed', reason: 'Unbalanced parentheses in call expression.' }
        }
        const { spans, hasEmpty } = splitTopLevelSpans(text, ws0.offset + 1, closeOffset - 1)
        return { kind: 'functional', spans, hasEmpty, closeOffset }
    }

    // Command syntax ONLY applies when the identifier begins a statement and is followed by
    // horizontal space + an argument token (NOT operators like `=`, `+`, `==`, `)`, `,`, `;`).
    if (!isAtStatementStart(text, refStartOffset)) {
        return { kind: 'none' }
    }

    const nextCh = text[ws0.offset]
    if (
        ws0.offset === refEndOffset ||
        nextCh == null ||
        nextCh === '\n' ||
        nextCh === ';' ||
        nextCh === ',' ||
        nextCh === '%' ||
        nextCh === ')' ||
        nextCh === ']' ||
        nextCh === '}' ||
        nextCh === '=' ||
        nextCh === '+' ||
        nextCh === '*' ||
        nextCh === '/' ||
        nextCh === '\\' ||
        nextCh === '^' ||
        nextCh === '&' ||
        nextCh === '|' ||
        nextCh === '<' ||
        nextCh === '>' ||
        nextCh === '~' ||
        nextCh === ':'
    ) {
        return { kind: 'none' }
    }

    const tokens: TextSpan[] = []
    let i = ws0.offset
    while (i < text.length) {
        const ws = skipWhitespaceAndContinuations(text, i)
        if (ws.unterminatedContinuation) {
            return { kind: 'malformed', reason: 'Unterminated continuation in command-syntax arguments.' }
        }
        i = ws.offset
        if (i >= text.length) {
            break
        }
        const ch = text[i]
        if (ch === '\n' || ch === ';' || ch === ',' || ch === '%' || ch === ')' || ch === ']' || ch === '}') {
            break
        }
        const tokStart = i
        if (ch === '\'') {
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
        if (i > tokStart) {
            tokens.push({ startOffset: tokStart, endOffset: i })
        }
    }
    return tokens.length > 0 ? { kind: 'command', tokens } : { kind: 'none' }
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
// 2. Scoped Import Recovery Parser (Whole-Body Function & Script Semantics)
// ============================================================================

export type ImportSyntaxKind = 'command' | 'function_string'

export interface ExactImportStatementItem {
    readonly kind: 'exact'
    readonly qualifiedName: string
    readonly alias: string
    readonly components: readonly NamedRange[]
    readonly syntax: ImportSyntaxKind
    readonly statementId: string
    readonly uri: string
    readonly isInherited: boolean
}

export interface WildcardImportStatementItem {
    readonly kind: 'wildcard'
    readonly prefix: string
    readonly components: readonly NamedRange[]
    readonly wildcardRange: Range
    readonly syntax: ImportSyntaxKind
    readonly statementId: string
    readonly uri: string
    readonly isInherited: boolean
}

export type ImportStatementItem = ExactImportStatementItem | WildcardImportStatementItem

export type ScopeImportEvent =
    | {
        readonly kind: 'import'
        readonly position: Position
        readonly statementId: string
        readonly uri: string
        readonly syntax: ImportSyntaxKind
        readonly isInherited: boolean
        readonly items: readonly ImportStatementItem[]
    }
    | {
        readonly kind: 'ambiguous'
        readonly position: Position
        readonly reason: string
        readonly specialForm?: 'conditional_import' | 'clear_import'
        readonly expression?: string
        readonly isInherited?: boolean
        /**
         * When set, this ambiguity applies specifically to references starting with `alias`
         * (e.g. conflicting exact imports for `alias` or exact-import vs direct-nested-function
         * collision on `alias`), rather than poisoning unrelated symbols in the scope.
         */
        readonly alias?: string
    }

export interface ActiveImportsSnapshot {
    readonly exactByAlias: ReadonlyMap<string, string>
    readonly wildcardPrefixes: readonly string[]
    readonly isAmbiguous: boolean
    readonly ambiguityReasons: readonly string[]
    readonly hasGlobalAmbiguity?: boolean
    readonly globalAmbiguityReasons?: readonly string[]
    readonly ambiguousAliases?: ReadonlyMap<string, readonly string[]>
}

export class ScopeImportTable {
    readonly events: readonly ScopeImportEvent[]
    readonly hasAnyImportOrAmbiguity: boolean
    readonly hasOwnAmbiguity: boolean
    readonly hasGlobalAmbiguity: boolean
    readonly hasOwnGlobalAmbiguity: boolean
    private readonly physicalImportItems: readonly ImportStatementItem[]
    private readonly ownExactByAlias: ReadonlyMap<string, string>
    private readonly ownGlobalAmbiguityReasons: readonly string[]
    private readonly globalAmbiguityReasons: readonly string[]
    private readonly ownAmbiguousAliases: ReadonlyMap<string, readonly string[]>
    private readonly effectiveAmbiguousAliases: ReadonlyMap<string, readonly string[]>
    private readonly effectiveExactItems: readonly ExactImportStatementItem[]
    private readonly effectiveWildcardItems: readonly WildcardImportStatementItem[]
    private readonly scopeSnapshot: ActiveImportsSnapshot

    constructor (events: ScopeImportEvent[]) {
        this.events = [...events].sort((a, b) => {
            if (a.position.line !== b.position.line) {
                return a.position.line - b.position.line
            }
            return a.position.character - b.position.character
        })
        this.hasAnyImportOrAmbiguity = this.events.length > 0

        const inheritedExactItemsByAlias = new Map<string, ExactImportStatementItem>()
        const ownExactItemsByAlias = new Map<string, ExactImportStatementItem>()
        const ownWildcardItems: WildcardImportStatementItem[] = []
        const ownWildcardPrefixSet = new Set<string>()
        const inheritedWildcardItems: WildcardImportStatementItem[] = []
        const inheritedWildcardPrefixSet = new Set<string>()
        const ambiguityReasons: string[] = []
        const ownGlobalAmbiguityReasons: string[] = []
        const globalAmbiguityReasons: string[] = []
        const ownAmbiguousAliases = new Map<string, string[]>()
        const inheritedAmbiguousAliases = new Map<string, string[]>()
        const physicalItems: ImportStatementItem[] = []
        let hasOwnAmbiguity = false

        const pushUnique = (list: string[], reason: string): void => {
            if (!list.includes(reason)) {
                list.push(reason)
            }
        }

        const pushAmbiguity = (reason: string, isOwn: boolean): void => {
            if (isOwn) {
                hasOwnAmbiguity = true
            }
            pushUnique(ambiguityReasons, reason)
        }

        const pushAliasAmbiguity = (map: Map<string, string[]>, alias: string, reason: string): void => {
            const list = map.get(alias)
            if (list != null) {
                pushUnique(list, reason)
            } else {
                map.set(alias, [reason])
            }
        }

        for (const event of this.events) {
            if (event.kind === 'ambiguous') {
                const isOwn = event.isInherited !== true
                pushAmbiguity(event.reason, isOwn)
                if (event.alias != null) {
                    pushAliasAmbiguity(
                        isOwn ? ownAmbiguousAliases : inheritedAmbiguousAliases,
                        event.alias,
                        event.reason
                    )
                } else {
                    pushUnique(globalAmbiguityReasons, event.reason)
                    if (isOwn) {
                        pushUnique(ownGlobalAmbiguityReasons, event.reason)
                    }
                }
                continue
            }

            for (const item of event.items) {
                if (!item.isInherited) {
                    physicalItems.push(item)
                }
                if (item.kind === 'exact') {
                    if (item.isInherited) {
                        const existing = inheritedExactItemsByAlias.get(item.alias)
                        if (existing != null && existing.qualifiedName !== item.qualifiedName) {
                            const msg = `Conflicting inherited exact imports for alias "${item.alias}".`
                            pushAmbiguity(msg, false)
                            pushAliasAmbiguity(inheritedAmbiguousAliases, item.alias, msg)
                        } else if (existing == null) {
                            inheritedExactItemsByAlias.set(item.alias, item)
                        }
                    } else {
                        const existing = ownExactItemsByAlias.get(item.alias)
                        if (existing != null && existing.qualifiedName !== item.qualifiedName) {
                            const msg = `Conflicting exact imports for alias "${item.alias}" in the same scope.`
                            pushAmbiguity(msg, true)
                            pushAliasAmbiguity(ownAmbiguousAliases, item.alias, msg)
                        } else if (existing == null) {
                            ownExactItemsByAlias.set(item.alias, item)
                        }
                    }
                } else {
                    if (item.isInherited) {
                        if (!inheritedWildcardPrefixSet.has(item.prefix)) {
                            inheritedWildcardPrefixSet.add(item.prefix)
                            inheritedWildcardItems.push(item)
                        }
                    } else {
                        if (!ownWildcardPrefixSet.has(item.prefix)) {
                            ownWildcardPrefixSet.add(item.prefix)
                            ownWildcardItems.push(item)
                        }
                    }
                }
            }
        }

        const effectiveAmbiguousAliases = new Map<string, readonly string[]>()
        for (const [alias, reasons] of inheritedAmbiguousAliases.entries()) {
            // An inner non-conflicting own exact import for the same alias overrides an inherited conflict
            if (!ownExactItemsByAlias.has(alias)) {
                effectiveAmbiguousAliases.set(alias, reasons)
            }
        }
        for (const [alias, reasons] of ownAmbiguousAliases.entries()) {
            effectiveAmbiguousAliases.set(alias, reasons)
        }

        const effectiveExactMap = new Map<string, ExactImportStatementItem>(inheritedExactItemsByAlias)
        const ownExactByAlias = new Map<string, string>()
        for (const [alias, item] of ownExactItemsByAlias.entries()) {
            effectiveExactMap.set(alias, item)
            ownExactByAlias.set(alias, item.qualifiedName)
        }

        const exactByAlias = new Map<string, string>()
        const effectiveExactItems: ExactImportStatementItem[] = []
        for (const [alias, item] of effectiveExactMap.entries()) {
            exactByAlias.set(alias, item.qualifiedName)
            effectiveExactItems.push(item)
        }

        const effectiveWildcardItems: WildcardImportStatementItem[] = [...ownWildcardItems]
        const wildcardPrefixes: string[] = ownWildcardItems.map(item => item.prefix)
        const seenWildcards = new Set<string>(wildcardPrefixes)
        for (const item of inheritedWildcardItems) {
            if (!seenWildcards.has(item.prefix)) {
                seenWildcards.add(item.prefix)
                effectiveWildcardItems.push(item)
                wildcardPrefixes.push(item.prefix)
            }
        }

        this.hasOwnAmbiguity = hasOwnAmbiguity
        this.hasGlobalAmbiguity = globalAmbiguityReasons.length > 0
        this.hasOwnGlobalAmbiguity = ownGlobalAmbiguityReasons.length > 0
        this.physicalImportItems = physicalItems
        this.ownExactByAlias = ownExactByAlias
        this.ownGlobalAmbiguityReasons = ownGlobalAmbiguityReasons
        this.globalAmbiguityReasons = globalAmbiguityReasons
        this.ownAmbiguousAliases = ownAmbiguousAliases
        this.effectiveAmbiguousAliases = effectiveAmbiguousAliases
        this.effectiveExactItems = effectiveExactItems
        this.effectiveWildcardItems = effectiveWildcardItems
        this.scopeSnapshot = {
            exactByAlias,
            wildcardPrefixes,
            isAmbiguous: ambiguityReasons.length > 0,
            ambiguityReasons,
            hasGlobalAmbiguity: this.hasGlobalAmbiguity,
            globalAmbiguityReasons: this.globalAmbiguityReasons,
            ambiguousAliases: this.effectiveAmbiguousAliases
        }
    }

    /**
     * Returns the whole-scope effective imports for this function/method or script body.
     * Per MathWorks semantics, imports apply across the entire function or script body,
     * including code preceding the `import` statement.
     */
    getScopeImports (): ActiveImportsSnapshot {
        return this.scopeSnapshot
    }

    /**
     * Returns the whole-scope effective imports (position-independent under MATLAB's
     * whole-body function and script import semantics).
     */
    getActiveImportsAt (_position?: Position): ActiveImportsSnapshot {
        return this.scopeSnapshot
    }

    /**
     * Returns the runtime-ordered imports active at `position` for dynamic execution
     * (`eval` / `evalc`), replaying inherited events and same-scope events strictly
     * preceding `position` while failing closed on `clear import`, conditional imports,
     * conflicting exact imports, or same-scope imports inside a loop.
     */
    getDynamicImportsBefore (position: Position, insideLoop = false): ActiveImportsSnapshot {
        const isStrictlyBefore = (a: Position, b: Position): boolean =>
            a.line < b.line || (a.line === b.line && a.character < b.character)

        const ownExact = new Map<string, string>()
        const wildcardPrefixes: string[] = []
        const wildcardSet = new Set<string>()
        const ambiguityReasons: string[] = []
        const globalAmbiguityReasons: string[] = []
        const ownAmbiguousAliases = new Map<string, string[]>()
        const inheritedAmbiguousAliases = new Map<string, string[]>()

        const pushUnique = (list: string[], reason: string): void => {
            if (!list.includes(reason)) {
                list.push(reason)
            }
        }
        const pushAliasAmbiguity = (map: Map<string, string[]>, alias: string, reason: string): void => {
            const list = map.get(alias)
            if (list != null) {
                pushUnique(list, reason)
            } else {
                map.set(alias, [reason])
            }
        }

        if (insideLoop && this.events.some(ev => ev.isInherited !== true)) {
            const reason = 'Same-scope import inside a loop cannot be statically ordered relative to dynamic execution.'
            pushUnique(ambiguityReasons, reason)
            pushUnique(globalAmbiguityReasons, reason)
        }

        for (const event of this.events) {
            const isOwn = event.isInherited !== true
            if (isOwn && !isStrictlyBefore(event.position, position)) {
                continue
            }
            if (event.kind === 'ambiguous') {
                pushUnique(ambiguityReasons, event.reason)
                if (event.alias != null) {
                    pushAliasAmbiguity(isOwn ? ownAmbiguousAliases : inheritedAmbiguousAliases, event.alias, event.reason)
                } else {
                    pushUnique(globalAmbiguityReasons, event.reason)
                }
                continue
            }
            if (!isOwn) {
                // Outer-function imports execute dynamically relative to nested-function calls, so
                // their availability at an `eval`/`evalc` site inside the nested function cannot be
                // proven statically; fail closed per alias (or globally for wildcard imports).
                for (const item of event.items) {
                    if (item.kind === 'exact') {
                        const msg = `Inherited outer-function import for alias "${item.alias}" cannot be statically ordered relative to dynamic execution.`
                        pushUnique(ambiguityReasons, msg)
                        pushAliasAmbiguity(inheritedAmbiguousAliases, item.alias, msg)
                    } else {
                        const msg = `Inherited outer-function wildcard import "${item.prefix}.*" cannot be statically ordered relative to dynamic execution.`
                        pushUnique(ambiguityReasons, msg)
                        pushUnique(globalAmbiguityReasons, msg)
                    }
                }
                continue
            }
            for (const item of event.items) {
                if (item.kind === 'exact') {
                    const existing = ownExact.get(item.alias)
                    if (existing != null && existing !== item.qualifiedName) {
                        const msg = `Conflicting exact imports for alias "${item.alias}".`
                        pushUnique(ambiguityReasons, msg)
                        pushAliasAmbiguity(ownAmbiguousAliases, item.alias, msg)
                    } else {
                        ownExact.set(item.alias, item.qualifiedName)
                    }
                } else if (!wildcardSet.has(item.prefix)) {
                    wildcardSet.add(item.prefix)
                    wildcardPrefixes.push(item.prefix)
                }
            }
        }

        const effectiveAmbiguousAliases = new Map<string, readonly string[]>()
        for (const [alias, reasons] of inheritedAmbiguousAliases.entries()) {
            if (!ownExact.has(alias)) {
                effectiveAmbiguousAliases.set(alias, reasons)
            }
        }
        for (const [alias, reasons] of ownAmbiguousAliases.entries()) {
            effectiveAmbiguousAliases.set(alias, reasons)
        }

        const exactByAlias = new Map<string, string>(ownExact)

        return {
            exactByAlias,
            wildcardPrefixes,
            isAmbiguous: ambiguityReasons.length > 0,
            ambiguityReasons,
            hasGlobalAmbiguity: globalAmbiguityReasons.length > 0,
            globalAmbiguityReasons,
            ambiguousAliases: effectiveAmbiguousAliases
        }
    }

    /**
     * Returns exact imports declared directly in this scope (excluding inherited ones),
     * used for exact lexical precedence between explicit imports and nested/local functions.
     */
    getOwnExactByAlias (): ReadonlyMap<string, string> {
        return this.ownExactByAlias
    }

    /**
     * Returns ambiguity reasons declared directly in this scope that affect `alias`
     * (own global/dynamic/conditional import ambiguities plus own exact-import conflicts for `alias`).
     */
    getOwnAmbiguityForAlias (alias: string): readonly string[] {
        const aliasReasons = this.ownAmbiguousAliases.get(alias)
        if (this.ownGlobalAmbiguityReasons.length === 0) {
            return aliasReasons ?? []
        }
        if (aliasReasons == null || aliasReasons.length === 0) {
            return this.ownGlobalAmbiguityReasons
        }
        return [...this.ownGlobalAmbiguityReasons, ...aliasReasons]
    }

    /**
     * Returns effective ambiguity reasons (own + inherited) that affect `alias`.
     * Conflicting exact imports for an unrelated alias do NOT block `alias`.
     */
    getAmbiguityForAlias (alias: string): readonly string[] {
        const aliasReasons = this.effectiveAmbiguousAliases.get(alias)
        if (this.globalAmbiguityReasons.length === 0) {
            return aliasReasons ?? []
        }
        if (aliasReasons == null || aliasReasons.length === 0) {
            return this.globalAmbiguityReasons
        }
        return [...this.globalAmbiguityReasons, ...aliasReasons]
    }

    /**
     * Returns effective global (non-alias-specific) ambiguity reasons (e.g., dynamic/conditional
     * imports or `clear import`) for child nested-function inheritance.
     */
    getGlobalAmbiguityReasons (): readonly string[] {
        return this.globalAmbiguityReasons
    }

    /**
     * Returns effective alias-specific ambiguity reasons (keyed by alias) for child nested-function
     * inheritance so alias conflicts never get promoted to global scope ambiguity.
     */
    getEffectiveAmbiguousAliases (): ReadonlyMap<string, readonly string[]> {
        return this.effectiveAmbiguousAliases
    }

    /**
     * Returns effective winning exact import items (own overrides inherited), preserving
     * original statementId, URI, ranges, and syntax for child nested-function inheritance.
     */
    getEffectiveExactItems (): readonly ExactImportStatementItem[] {
        return this.effectiveExactItems
    }

    /**
     * Returns effective ordered wildcard import items (own before inherited, deduplicated),
     * preserving original statementId, URI, ranges, and syntax for child inheritance.
     */
    getEffectiveWildcardItems (): readonly WildcardImportStatementItem[] {
        return this.effectiveWildcardItems
    }

    /**
     * Returns ONLY the physical `ImportStatementItem`s written directly in this scope
     * (excluding inherited nested-function items), each carrying exact UTF-16 component ranges
     * and canonical statement identity.
     */
    getPhysicalImportItems (): readonly ImportStatementItem[] {
        return this.physicalImportItems
    }
}

export const EMPTY_SCOPE_IMPORT_TABLE = new ScopeImportTable([])

interface CommandSyntaxToken {
    readonly text: string
    readonly startOffset: number
    readonly endOffset: number
}

/**
 * Extracts raw command-syntax argument tokens with exact source offsets after a MATLAB
 * command keyword (such as `import` or `clear`), continuing across `...` and stopping at
 * `,`, `;`, `%` comments, or uncontinued `\n`.
 */
function readCommandSyntaxArgs (
    text: string,
    afterKeywordOffset: number
): { kind: 'functional', openParenOffset: number } | { kind: 'command', tokens: CommandSyntaxToken[], unterminatedContinuation: boolean } | { kind: 'expression' } {
    const ws0 = skipHorizontalWhitespaceAndContinuations(text, afterKeywordOffset)
    if (ws0.unterminatedContinuation) {
        return { kind: 'command', tokens: [], unterminatedContinuation: true }
    }
    const firstCh = text[ws0.offset]
    if (firstCh === '(') {
        return { kind: 'functional', openParenOffset: ws0.offset }
    }
    if (
        firstCh === undefined ||
        firstCh === '\n' ||
        firstCh === ';' ||
        firstCh === ',' ||
        firstCh === '%' ||
        firstCh === ')' ||
        firstCh === ']' ||
        firstCh === '}'
    ) {
        return { kind: 'command', tokens: [], unterminatedContinuation: false }
    }
    // MATLAB command syntax requires horizontal whitespace between the command name and its
    // first argument, and rejects assignment/operator syntax such as `import = ...` or `import'`.
    if (ws0.offset === afterKeywordOffset || firstCh === '=' || firstCh === '[' || firstCh === '{') {
        return { kind: 'expression' }
    }

    const tokens: CommandSyntaxToken[] = []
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
            tokens.push({
                text: text.slice(tokenStart, i),
                startOffset: tokenStart,
                endOffset: i
            })
        }
    }

    return { kind: 'command', tokens, unterminatedContinuation: false }
}

/**
 * Splits top-level comma-separated arguments inside `(...)` while preserving exact
 * trimmed source offsets `[startOffset, endOffset]` in `text`.
 */
function splitFunctionalArgSpans (
    text: string,
    innerStart: number,
    innerEnd: number
): { spans: Array<{ startOffset: number, endOffset: number }>, hasEmptyArgument: boolean } {
    const rawSlices: Array<{ start: number, end: number }> = []
    let depth = 0
    let sliceStart = innerStart
    let i = innerStart

    while (i < innerEnd) {
        const ch = text[i]
        if (ch === '"') {
            i = Math.min(innerEnd, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(innerEnd, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = Math.min(innerEnd, skipBlockCommentFromLineStart(text, lineStart))
            } else {
                i = Math.min(innerEnd, skipLineComment(text, i))
            }
            continue
        }
        if (text.startsWith('...', i)) {
            i = Math.min(innerEnd, skipLineComment(text, i + 3))
            if (i < innerEnd && text[i] === '\n') {
                i += 1
            }
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth = Math.max(0, depth - 1)
        } else if (ch === ',' && depth === 0) {
            rawSlices.push({ start: sliceStart, end: i })
            sliceStart = i + 1
        }
        i += 1
    }
    rawSlices.push({ start: sliceStart, end: innerEnd })

    const trimArgSpan = (start: number, end: number): { startOffset: number, endOffset: number } | null => {
        let s = start
        while (s < end) {
            const ch = text[s]
            if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
                s += 1
                continue
            }
            if (text.startsWith('...', s)) {
                s = Math.min(end, skipLineComment(text, s + 3))
                if (s < end && text[s] === '\n') {
                    s += 1
                }
                continue
            }
            if (ch === '%') {
                const lineStart = text.lastIndexOf('\n', s - 1) + 1
                const marker = getBlockCommentMarkerOnLine(text, lineStart)
                if (marker?.kind === 'open') {
                    s = Math.min(end, skipBlockCommentFromLineStart(text, lineStart))
                } else {
                    s = Math.min(end, skipLineComment(text, s))
                }
                continue
            }
            break
        }
        let e = end
        while (e > s) {
            const prev = text[e - 1]
            if (prev === ' ' || prev === '\t' || prev === '\n' || prev === '\r') {
                e -= 1
                continue
            }
            break
        }
        // Strip trailing line comment / continuation inside the slice if present at top level
        let scan = s
        let lastCodeEnd = s
        while (scan < e) {
            const ch = text[scan]
            if (ch === '"') {
                scan = Math.min(e, skipDoubleQuotedString(text, scan))
                lastCodeEnd = scan
                continue
            }
            if (ch === '\'' && !isTransposeQuote(text, scan)) {
                scan = Math.min(e, skipSingleQuotedCharVector(text, scan))
                lastCodeEnd = scan
                continue
            }
            if (text.startsWith('...', scan)) {
                scan = Math.min(e, skipLineComment(text, scan + 3))
                if (scan < e && text[scan] === '\n') {
                    scan += 1
                }
                continue
            }
            if (ch === '%') {
                const lineStart = text.lastIndexOf('\n', scan - 1) + 1
                const marker = getBlockCommentMarkerOnLine(text, lineStart)
                if (marker?.kind === 'open') {
                    scan = Math.min(e, skipBlockCommentFromLineStart(text, lineStart))
                } else {
                    scan = Math.min(e, skipLineComment(text, scan))
                }
                continue
            }
            if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
                lastCodeEnd = scan + 1
            }
            scan += 1
        }
        if (lastCodeEnd <= s) {
            return null
        }
        return { startOffset: s, endOffset: lastCodeEnd }
    }

    // Bare `import()` with only whitespace/comments has 0 arguments (query form)
    if (rawSlices.length === 1) {
        const single = trimArgSpan(rawSlices[0].start, rawSlices[0].end)
        return single == null
            ? { spans: [], hasEmptyArgument: false }
            : { spans: [single], hasEmptyArgument: false }
    }

    const spans: Array<{ startOffset: number, endOffset: number }> = []
    let hasEmptyArgument = false
    for (const raw of rawSlices) {
        const trimmed = trimArgSpan(raw.start, raw.end)
        if (trimmed == null) {
            hasEmptyArgument = true
        } else {
            spans.push(trimmed)
        }
    }
    return { spans, hasEmptyArgument }
}

/**
 * Builds an `ImportStatementItem` with exact UTF-16 component ranges from an import
 * specification string `rawSpec` starting at `innerStartOffset` in `sourceIndex.text`.
 */
function buildImportItemFromSpan (
    sourceIndex: SourceIndex,
    rawSpec: string,
    innerStartOffset: number,
    syntax: ImportSyntaxKind,
    statementId: string,
    uri: string
): ImportStatementItem | null {
    if (WILDCARD_IMPORT_RE.test(rawSpec)) {
        const prefix = rawSpec.slice(0, -2)
        const parts = prefix.split('.')
        const components: NamedRange[] = []
        let cur = innerStartOffset
        for (const part of parts) {
            components.push({
                name: part,
                range: sourceIndex.rangeFromOffsets(cur, cur + part.length)
            })
            cur += part.length + 1
        }
        const wildcardOffset = innerStartOffset + rawSpec.length - 1
        return {
            kind: 'wildcard',
            prefix,
            components,
            wildcardRange: sourceIndex.rangeFromOffsets(wildcardOffset, wildcardOffset + 1),
            syntax,
            statementId,
            uri,
            isInherited: false
        }
    }

    if (EXACT_IMPORT_RE.test(rawSpec)) {
        const parts = rawSpec.split('.')
        const components: NamedRange[] = []
        let cur = innerStartOffset
        for (const part of parts) {
            components.push({
                name: part,
                range: sourceIndex.rangeFromOffsets(cur, cur + part.length)
            })
            cur += part.length + 1
        }
        return {
            kind: 'exact',
            qualifiedName: rawSpec,
            alias: parts[parts.length - 1],
            components,
            syntax,
            statementId,
            uri,
            isInherited: false
        }
    }

    return null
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

export function getGlobalScopeOf (scope: FunctionParentScope): MatlabGlobalScopeInfo {
    let cur: FunctionParentScope = scope
    while (!(cur instanceof MatlabGlobalScopeInfo)) {
        cur = cur.parentScope
    }
    return cur
}

/** Returns the URI of the file that owns `scope`. */
export function getScopeUri (scope: FunctionParentScope): string {
    return getGlobalScopeOf(scope).codeInfo.uri
}

export function getDirectPresumedClassInstanceName (functionScope: MatlabFunctionScopeInfo): string | null {
    const fnInfo = functionScope.functionInfo
    if (fnInfo.isMethod && !fnInfo.isStaticMethod) {
        if (fnInfo.isConstructor) {
            const [firstOut] = functionScope.outputArgs
            return firstOut ?? null
        }
        const [firstIn] = functionScope.inputArgs
        return firstIn ?? null
    }
    return null
}

/**
 * Parses the raw formal input parameter tokens of `scope` from source text (preserving `~`
 * placeholders that `computeCodeData` omits from `scope.inputArgs`).
 */
function parseRawFormalInputParamTokens (
    sourceIndex: SourceIndex,
    scope: MatlabFunctionScopeInfo
): string[] | null {
    const text = sourceIndex.text
    const nameEnd = sourceIndex.positionToOffset(scope.declarationNameId.range.end)
    const wsOpen = skipHorizontalWhitespaceAndContinuations(text, nameEnd)
    if (wsOpen.unterminatedContinuation || text[wsOpen.offset] !== '(') {
        return []
    }
    const closeAfter = skipBalancedDelimited(text, wsOpen.offset)
    if (closeAfter < 0) {
        return null
    }
    const innerEnd = closeAfter - 1
    const params: string[] = []
    let pos = wsOpen.offset + 1
    while (pos < innerEnd) {
        const ws = skipHorizontalWhitespaceAndContinuations(text, pos)
        if (ws.unterminatedContinuation) {
            return null
        }
        pos = ws.offset
        if (pos >= innerEnd) {
            break
        }
        if (text[pos] === '~') {
            params.push('~')
            pos += 1
        } else {
            const ident = readIdentifierAt(text, pos)
            if (ident == null || ident.endOffset > innerEnd) {
                return null
            }
            params.push(ident.name)
            pos = ident.endOffset
        }
        const wsAfter = skipHorizontalWhitespaceAndContinuations(text, pos)
        if (wsAfter.unterminatedContinuation) {
            return null
        }
        pos = wsAfter.offset
        if (pos < innerEnd) {
            if (text[pos] !== ',') {
                return null
            }
            pos += 1
        }
    }
    return params
}

export function findFunctionHeaderEndOffset (
    sourceIndex: SourceIndex,
    scope: MatlabFunctionScopeInfo
): number {
    const text = sourceIndex.text
    const nameEnd = sourceIndex.positionToOffset(scope.declarationNameId.range.end)
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, nameEnd)
    if (!wsAfterName.unterminatedContinuation && text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (afterParen >= 0) {
            return afterParen
        }
    }
    return nameEnd
}

/**
 * Verifies in source text that parameter 1 of `scope` is literally `varName` (not a leading `~`
 * placeholder omitted from `scope.inputArgs`).
 */
export function isExplicitFirstParameter (
    sourceIndex: SourceIndex | null,
    scope: MatlabFunctionScopeInfo,
    varName: string
): boolean {
    if (sourceIndex == null) {
        return false
    }
    const tokens = parseRawFormalInputParamTokens(sourceIndex, scope)
    return tokens != null && tokens.length >= 1 && tokens[0] === varName
}

/**
 * Verifies in source text that `scope` declares exactly one formal input parameter and that it
 * is literally `varName` (rejecting both `(~, x)` and `(x, ~)`).
 */
export function hasSingleExplicitParameter (
    sourceIndex: SourceIndex | null,
    scope: MatlabFunctionScopeInfo,
    varName: string
): boolean {
    if (sourceIndex == null) {
        return false
    }
    const tokens = parseRawFormalInputParamTokens(sourceIndex, scope)
    return tokens != null && tokens.length === 1 && tokens[0] === varName
}

export function functionScopeHasShadowingDeclaration (
    scope: MatlabFunctionScopeInfo,
    firstComponentName: string,
    checkForGlobals: boolean
): boolean {
    return scope.inputArgs.has(firstComponentName) ||
        scope.outputArgs.has(firstComponentName) ||
        (checkForGlobals && scope.globals.has(firstComponentName))
}

export interface ScopedVisitContext {
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeKey: string
    readonly importTable: ScopeImportTable
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly parentImportTables: readonly ScopeImportTable[]
}

/**
 * Enumerates scopes owned by `codeInfo.uri` with their effective import tables.
 */
export function collectOwnedScopes (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null
): ScopedVisitContext[] {
    const contexts: ScopedVisitContext[] = []
    const fileKey = canonicalFileKey(codeInfo.uri)

    const globalImports = sourceIndex != null
        ? parseScopeImports(sourceIndex, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks, undefined, codeInfo.uri)
        : EMPTY_SCOPE_IMPORT_TABLE

    contexts.push({
        scope: codeInfo.globalScopeInfo,
        scopeKey: 'global',
        importTable: globalImports,
        parentFunctionScopes: [],
        parentImportTables: []
    })

    const visitFunctionScope = (
        fnScope: MatlabFunctionScopeInfo,
        scopeKey: string,
        parentFunctionScopes: readonly MatlabFunctionScopeInfo[],
        parentImportTables: readonly ScopeImportTable[],
        parentImports?: ScopeImportTable
    ): void => {
        if (canonicalFileKey(getScopeUri(fnScope)) !== fileKey) {
            return
        }
        const imports = sourceIndex != null
            ? parseScopeImports(sourceIndex, fnScope, codeInfo.conditionalBlocks, parentImports, codeInfo.uri)
            : EMPTY_SCOPE_IMPORT_TABLE

        contexts.push({
            scope: fnScope,
            scopeKey,
            importTable: imports,
            parentFunctionScopes,
            parentImportTables
        })

        const nextParents = [...parentFunctionScopes, fnScope]
        const nextParentImports = [...parentImportTables, imports]
        for (const [nestedName, nestedInfo] of fnScope.functionScopes.entries()) {
            if (nestedInfo.functionScopeInfo != null) {
                visitFunctionScope(
                    nestedInfo.functionScopeInfo,
                    `${scopeKey}>${nestedName}`,
                    nextParents,
                    nextParentImports,
                    imports
                )
            }
        }
    }

    const classdefInfo = codeInfo.globalScopeInfo.classScope?.classdefInfo
    if (classdefInfo != null && codeInfo.globalScopeInfo.classScope != null) {
        for (const [methodName, methodInfo] of codeInfo.globalScopeInfo.classScope.functionScopes.entries()) {
            const methodScope = methodInfo.functionScopeInfo
            if (methodScope != null && methodScope.parentScope === classdefInfo) {
                visitFunctionScope(methodScope, `method:${methodName}`, [], [])
            }
        }
    }

    for (const [fnName, fnInfo] of codeInfo.globalScopeInfo.functionScopes.entries()) {
        if (fnInfo.functionScopeInfo != null) {
            visitFunctionScope(fnInfo.functionScopeInfo, `fn:${fnName}`, [], [])
        }
    }

    return contexts
}

export function findEnclosingScopeContext (
    contexts: readonly ScopedVisitContext[],
    position: Position
): ScopedVisitContext {
    let best = contexts[0]
    let bestSpan = Number.POSITIVE_INFINITY

    for (const ctx of contexts) {
        if (ctx.scope instanceof MatlabFunctionScopeInfo) {
            if (isPositionWithinRange(position, ctx.scope.range)) {
                const span = (ctx.scope.range.end.line - ctx.scope.range.start.line) * 100000 +
                    (ctx.scope.range.end.character - ctx.scope.range.start.character)
                if (span < bestSpan) {
                    bestSpan = span
                    best = ctx
                }
            }
        }
    }
    return best
}

/**
 * Parses all `import` and `clear import` statements owned by `scope` under MATLAB's
 * whole-body scope semantics for BOTH functions/methods AND scripts.
 *
 * Scope ownership rules:
 * - File/script (`MatlabGlobalScopeInfo`), primary functions, class methods, and sibling
 *   local functions (including local functions at the end of scripts) do NOT pass
 *   `parentImports` and resolve completely independently.
 * - Nested functions (`parentScope instanceof MatlabFunctionScopeInfo`) pass their
 *   enclosing function's whole-body `ScopeImportTable`; inherited items are tagged with
 *   `isInherited: true` (preserving original `statementId` & `uri`) so Pass 3 never
 *   manufactures duplicate or phantom physical edits.
 * - `clear import` inside either a function or a script is invalid/unsupported per MathWorks
 *   documentation and is always marked ambiguous (never erasing earlier imports or ambiguity).
 */
export function parseScopeImports (
    sourceIndex: SourceIndex,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    conditionalBlocks: readonly ConditionalBlockInfo[],
    parentImports?: ScopeImportTable,
    uri?: string
): ScopeImportTable {
    const events: ScopeImportEvent[] = []
    const text = sourceIndex.text
    const effectiveUri = uri ?? getScopeUri(scope)

    const importRefs = scope.functionOrUnboundReferences.get('import')?.references ?? []
    const clearRefs = scope.functionOrUnboundReferences.get('clear')?.references ?? []

    // Inherit enclosing function's EFFECTIVE whole-body import winners (not raw overridden
    // events) into nested functions without manufacturing physical editable statements.
    // Keep global ambiguities global and alias-specific conflicts scoped to their alias!
    if (parentImports?.hasAnyImportOrAmbiguity === true && scope instanceof MatlabFunctionScopeInfo) {
        for (const reason of parentImports.getGlobalAmbiguityReasons()) {
            events.push({
                kind: 'ambiguous',
                position: scope.range.start,
                reason,
                isInherited: true
            })
        }
        for (const [alias, reasons] of parentImports.getEffectiveAmbiguousAliases().entries()) {
            for (const reason of reasons) {
                events.push({
                    kind: 'ambiguous',
                    position: scope.range.start,
                    reason,
                    isInherited: true,
                    alias
                })
            }
        }

        const inheritedItems: ImportStatementItem[] = [
            ...parentImports.getEffectiveExactItems(),
            ...parentImports.getEffectiveWildcardItems()
        ]
        for (const item of inheritedItems) {
            const clonedItem: ImportStatementItem = {
                ...item,
                isInherited: true
            }
            events.push({
                kind: 'import',
                position: scope.range.start,
                statementId: item.statementId,
                uri: item.uri,
                syntax: item.syntax,
                isInherited: true,
                items: [clonedItem]
            })
        }
    }

    for (const ref of importRefs) {
        if (ref.components.length !== 1 || ref.components[0].name !== 'import') {
            continue
        }

        const statementId = `${effectiveUri}:${ref.range.start.line}:${ref.range.start.character}`
        const inConditional = isPositionInsideConditionalBlock(ref.range.start, conditionalBlocks)
        const keywordStart = sourceIndex.positionToOffset(ref.range.start)
        const afterKeyword = sourceIndex.positionToOffset(ref.range.end)
        const parsed = readCommandSyntaxArgs(text, afterKeyword)

        if (parsed.kind === 'expression') {
            continue
        }
        if (parsed.kind === 'command' && !isAtStatementStart(text, keywordStart)) {
            continue
        }

        if (parsed.kind === 'functional') {
            const closeOffset = skipBalancedDelimited(text, parsed.openParenOffset)
            if (closeOffset < 0) {
                events.push({
                    kind: 'ambiguous',
                    position: ref.range.start,
                    reason: 'Unbalanced functional import(...) cannot be statically verified as complete.'
                })
                continue
            }

            const { spans, hasEmptyArgument } = splitFunctionalArgSpans(text, parsed.openParenOffset + 1, closeOffset - 1)
            if (spans.length === 0 && !hasEmptyArgument) {
                // Bare `import()` with 0 arguments only queries current imports
                continue
            }
            if (inConditional) {
                events.push({
                    kind: 'ambiguous',
                    specialForm: 'conditional_import',
                    position: ref.range.start,
                    reason: 'Conditional or loop-scoped import statement cannot be statically verified as complete.'
                })
                continue
            }
            if (hasEmptyArgument) {
                events.push({
                    kind: 'ambiguous',
                    position: ref.range.start,
                    reason: 'Malformed functional import(...) argument list cannot be statically verified as complete.'
                })
                continue
            }

            const items: ImportStatementItem[] = []
            let nonLiteralOrMalformed = false
            for (const span of spans) {
                const rawArg = text.slice(span.startOffset, span.endOffset)
                const quote = rawArg[0]
                if (
                    rawArg.length < 2 ||
                    (quote !== '\'' && quote !== '"') ||
                    rawArg[rawArg.length - 1] !== quote
                ) {
                    nonLiteralOrMalformed = true
                    break
                }
                const inner = rawArg.slice(1, -1)
                if (inner.includes(quote)) {
                    nonLiteralOrMalformed = true
                    break
                }
                const item = buildImportItemFromSpan(
                    sourceIndex,
                    inner,
                    span.startOffset + 1,
                    'function_string',
                    statementId,
                    effectiveUri
                )
                if (item == null) {
                    nonLiteralOrMalformed = true
                    break
                }
                items.push(item)
            }

            if (nonLiteralOrMalformed) {
                events.push({
                    kind: 'ambiguous',
                    position: ref.range.start,
                    reason: 'Non-literal or malformed functional import(...) form cannot be statically verified as complete.'
                })
            } else if (items.length > 0) {
                events.push({
                    kind: 'import',
                    position: ref.range.start,
                    statementId,
                    uri: effectiveUri,
                    syntax: 'function_string',
                    isInherited: false,
                    items
                })
            }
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
                specialForm: 'conditional_import',
                position: ref.range.start,
                reason: 'Conditional or loop-scoped import statement cannot be statically verified as complete.'
            })
            continue
        }

        const items: ImportStatementItem[] = []
        let malformed = false
        for (const token of parsed.tokens) {
            let rawSpec = token.text
            let innerStart = token.startOffset
            if (rawSpec.length >= 2 && rawSpec.startsWith('\'') && rawSpec.endsWith('\'')) {
                const inner = rawSpec.slice(1, -1)
                if (inner.includes('\'')) {
                    malformed = true
                    break
                }
                rawSpec = inner
                innerStart = token.startOffset + 1
            }
            const item = buildImportItemFromSpan(
                sourceIndex,
                rawSpec,
                innerStart,
                'command',
                statementId,
                effectiveUri
            )
            if (item == null) {
                malformed = true
                break
            }
            items.push(item)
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
                statementId,
                uri: effectiveUri,
                syntax: 'command',
                isInherited: false,
                items
            })
        }
    }

    for (const ref of clearRefs) {
        if (ref.components.length !== 1 || ref.components[0].name !== 'clear') {
            continue
        }
        const keywordStart = sourceIndex.positionToOffset(ref.range.start)
        const afterKeyword = sourceIndex.positionToOffset(ref.range.end)
        const parsed = readCommandSyntaxArgs(text, afterKeyword)

        if (parsed.kind === 'expression') {
            continue
        }
        if (parsed.kind === 'command' && !isAtStatementStart(text, keywordStart)) {
            continue
        }

        if (parsed.kind === 'functional') {
            const closeOffset = skipBalancedDelimited(text, parsed.openParenOffset)
            if (closeOffset < 0) {
                events.push({
                    kind: 'ambiguous',
                    specialForm: 'clear_import',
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
                    specialForm: 'clear_import',
                    expression: text.slice(sourceIndex.positionToOffset(ref.range.start), closeOffset),
                    position: ref.range.start,
                    reason: 'Dynamic functional clear(...) cannot be statically verified.'
                })
            } else if (hasImportLiteral) {
                events.push({
                    kind: 'ambiguous',
                    specialForm: 'clear_import',
                    position: ref.range.start,
                    reason: 'clear("import") inside a function or script is invalid/unsupported under MATLAB import scoping rules.'
                })
            }
            continue
        }

        if (parsed.unterminatedContinuation) {
            events.push({
                kind: 'ambiguous',
                specialForm: 'clear_import',
                position: ref.range.start,
                reason: 'Unterminated continuation in clear statement cannot be statically verified.'
            })
            continue
        }

        // Normalize ONLY single-quoted command-syntax arguments (e.g. `clear 'import'` == `clear('import')`,
        // `clear -regexp 'import'` == `clear -regexp import`). Double-quoted command arguments retain their
        // quotes in MATLAB (`clear "import"` passes `'"import"'` and does NOT clear imports, verified R2026b).
        const normalizedTokens = parsed.tokens.map(tok => parseSingleQuotedLiteralValue(tok.text) ?? tok.text)

        if (normalizedTokens.includes('import')) {
            events.push({
                kind: 'ambiguous',
                specialForm: 'clear_import',
                position: ref.range.start,
                reason: 'clear import inside a function or script is invalid/unsupported under MATLAB import scoping rules.'
            })
        }
    }

    // Importing an exact symbol with the same alias as a direct nested function
    // in the same scope is forbidden (`MATLAB:lang:ImportedFunctionAndNestedFunctionHaveSameName`).
    if (scope instanceof MatlabFunctionScopeInfo && scope.functionScopes.size > 0) {
        for (const event of events) {
            if (event.kind !== 'import' || event.isInherited) {
                continue
            }
            for (const item of event.items) {
                if (item.kind === 'exact' && scope.functionScopes.has(item.alias)) {
                    events.push({
                        kind: 'ambiguous',
                        position: event.position,
                        reason: `Explicit import "${item.qualifiedName}" conflicts with nested function "${item.alias}" in the same scope.`,
                        alias: item.alias
                    })
                }
            }
        }
    }

    if (events.length === 0) {
        return EMPTY_SCOPE_IMPORT_TABLE
    }
    return new ScopeImportTable(events)
}

// ============================================================================
// 3. Classdef, Property-Block, Method-Block Attributes & Events Parsers
// ============================================================================

export type AccessLevel = 'public' | 'protected' | 'private' | 'access_list' | 'unknown'

export type AccessAttributeValue =
    | 'public'
    | 'protected'
    | 'private'
    | { readonly kind: 'access_list', readonly allowedClasses: readonly string[] }
    | 'unknown'

export type AllowedSubclassesValue =
    | 'unrestricted'
    | 'none'
    | { readonly kind: 'restricted', readonly allowedClasses: readonly string[] }
    | 'unknown'

export interface ClassdefAttributes {
    readonly classdefRange: Range
    readonly isAbstract: boolean | 'unknown'
    readonly isSealed: boolean | 'unknown'
    readonly allowedSubclasses: AllowedSubclassesValue
    readonly isEffectivelySealed: boolean | 'unknown'
}

export interface PropertyBlockAttributes {
    readonly blockRange: Range
    readonly isAbstract: boolean | 'unknown'
    readonly isConstant: boolean | 'unknown'
    readonly isTestParameter: boolean | 'unknown'
    readonly isClassSetupParameter: boolean | 'unknown'
    readonly isMethodSetupParameter: boolean | 'unknown'
    readonly getAccess: AccessAttributeValue
    readonly setAccess: AccessAttributeValue
    readonly isStrictlyPrivateAccess: boolean | 'unknown'
}

export interface MethodBlockAttributes {
    readonly blockRange: Range
    readonly accessLevel: AccessAttributeValue
    readonly isStrictlyPrivateAccess: boolean | 'unknown'
    readonly isAbstract: boolean | 'unknown'
    readonly isSealed: boolean | 'unknown'
    readonly isStatic: boolean | 'unknown'
    readonly isTest: boolean | 'unknown'
    readonly isTestMethodSetup: boolean | 'unknown'
    readonly isTestClassSetup: boolean | 'unknown'
    readonly isTestMethodTeardown: boolean | 'unknown'
    readonly isTestClassTeardown: boolean | 'unknown'
    readonly isTestParameterDefinition: boolean | 'unknown'
}

const META_CLASS_LITERAL_RE = /^\?\s*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)$/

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

/**
 * Parses a MATLAB meta-class list expression such as `?Sub`, `{}`, `{?Sub1, ?pkg.Sub2}`,
 * or whitespace-separated `{?Sub1 ?pkg.Sub2}`.
 * Returns `[]` for `{}`, a non-empty class name list for valid meta-class lists, or `null`
 * if any entry is dynamic or malformed.
 */
function parseMetaClassListValue (rawValue: string): string[] | null {
    const trimmed = rawValue.trim()
    if (trimmed.length === 0) {
        return null
    }
    const singleMatch = META_CLASS_LITERAL_RE.exec(trimmed)
    if (singleMatch != null) {
        return [singleMatch[1]]
    }
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
        return null
    }
    const inner = trimmed.slice(1, -1).trim()
    if (inner.length === 0) {
        return []
    }
    // Cell arrays in MATLAB may delimit items with commas, semicolons, or whitespace
    const tokens = inner.split(/[\s,;]+/).filter(t => t.length > 0)
    if (tokens.length === 0) {
        return []
    }
    const classes: string[] = []
    for (let i = 0; i < tokens.length; i++) {
        let tok = tokens[i]
        // Handle `? ClassName` with whitespace between `?` and identifier
        if (tok === '?' && i + 1 < tokens.length) {
            tok = `?${tokens[i + 1]}`
            i += 1
        }
        const m = META_CLASS_LITERAL_RE.exec(tok)
        if (m == null) {
            return null
        }
        if (!classes.includes(m[1])) {
            classes.push(m[1])
        }
    }
    return classes
}

function parseAccessAttributeDetail (rawValue: string): AccessAttributeValue {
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
    const metaList = parseMetaClassListValue(trimmed)
    if (metaList != null) {
        if (metaList.length === 0) {
            // MathWorks defines an empty access list `{}` as equivalent to `private`
            // for Access, GetAccess, and SetAccess.
            return 'private'
        }
        return { kind: 'access_list', allowedClasses: metaList }
    }
    return 'unknown'
}

export function accessDetailToLevel (val: AccessAttributeValue): AccessLevel {
    if (typeof val === 'string') {
        return val
    }
    return 'access_list'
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

function makeUnknownClassdefAttributes (classdefRange: Range): ClassdefAttributes {
    return {
        classdefRange,
        isAbstract: 'unknown',
        isSealed: 'unknown',
        allowedSubclasses: 'unknown',
        isEffectivelySealed: 'unknown'
    }
}

/**
 * Parses a full `classdef (...)` attribute header directly from normalized source
 * across `...` continuations and comments. Never coerces `'unknown'` to `false`.
 */
export function parseClassdefAttributes (
    sourceIndex: SourceIndex,
    classdefRange: Range
): ClassdefAttributes {
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(classdefRange.start)
    const endOffset = sourceIndex.positionToOffset(classdefRange.end)

    const kw = readIdentifierAt(text, startOffset)
    if (kw == null || kw.name !== 'classdef') {
        return makeUnknownClassdefAttributes(classdefRange)
    }

    const ws = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
    if (ws.unterminatedContinuation) {
        return makeUnknownClassdefAttributes(classdefRange)
    }
    if (ws.offset >= endOffset || text[ws.offset] !== '(') {
        return {
            classdefRange,
            isAbstract: false,
            isSealed: false,
            allowedSubclasses: 'unrestricted',
            isEffectivelySealed: false
        }
    }

    const afterParen = skipBalancedDelimited(text, ws.offset)
    if (afterParen < 0 || afterParen > endOffset) {
        return makeUnknownClassdefAttributes(classdefRange)
    }

    const rawInside = text.slice(ws.offset + 1, afterParen - 1)
    const items = splitAttributeList(rawInside)
    let isAbstract: boolean | 'unknown' = false
    let isSealed: boolean | 'unknown' = false
    let allowedSubclasses: AllowedSubclassesValue = 'unrestricted'

    for (const item of items) {
        const eqIdx = item.indexOf('=')
        if (eqIdx < 0) {
            const compact = item.replace(/\s+/g, '')
            if (/^~abstract$/i.test(compact)) {
                isAbstract = false
            } else if (/^abstract$/i.test(compact)) {
                isAbstract = true
            } else if (/^~sealed$/i.test(compact)) {
                isSealed = false
            } else if (/^sealed$/i.test(compact)) {
                isSealed = true
            }
        } else {
            const key = item.slice(0, eqIdx).trim()
            const val = item.slice(eqIdx + 1).trim()
            if (/^abstract$/i.test(key)) {
                isAbstract = parseBooleanAttributeValue(val)
            } else if (/^sealed$/i.test(key)) {
                isSealed = parseBooleanAttributeValue(val)
            } else if (/^allowedsubclasses$/i.test(key)) {
                const parsedList = parseMetaClassListValue(val)
                if (parsedList == null) {
                    allowedSubclasses = 'unknown'
                } else if (parsedList.length === 0) {
                    allowedSubclasses = 'none'
                } else {
                    allowedSubclasses = { kind: 'restricted', allowedClasses: parsedList }
                }
            }
        }
    }

    let isEffectivelySealed: boolean | 'unknown'
    if (isSealed === true || allowedSubclasses === 'none') {
        isEffectivelySealed = true
    } else if (isSealed === 'unknown' || allowedSubclasses === 'unknown') {
        isEffectivelySealed = 'unknown'
    } else {
        isEffectivelySealed = false
    }

    return {
        classdefRange,
        isAbstract,
        isSealed,
        allowedSubclasses,
        isEffectivelySealed
    }
}

function makeUnknownPropertyBlockAttributes (blockRange: Range): PropertyBlockAttributes {
    return {
        blockRange,
        isAbstract: 'unknown',
        isConstant: 'unknown',
        isTestParameter: 'unknown',
        isClassSetupParameter: 'unknown',
        isMethodSetupParameter: 'unknown',
        getAccess: 'unknown',
        setAccess: 'unknown',
        isStrictlyPrivateAccess: 'unknown'
    }
}

function makeDefaultPropertyBlockAttributes (blockRange: Range): PropertyBlockAttributes {
    return {
        blockRange,
        isAbstract: false,
        isConstant: false,
        isTestParameter: false,
        isClassSetupParameter: false,
        isMethodSetupParameter: false,
        getAccess: 'public',
        setAccess: 'public',
        isStrictlyPrivateAccess: false
    }
}

/**
 * Parses a full `properties (...)` attribute header directly from normalized source
 * across `...` continuations and comments (never relying on truncated `propertiesBlocks.name`).
 * Distinguishes strictly class-private (`Access = private` or both `GetAccess = private` and
 * `SetAccess = private`) from `public`, `protected`, `?Friend` access lists (retaining class names),
 * and mixed `GetAccess`/`SetAccess`, plus `Abstract`, `Constant`, and unittest parameter attributes.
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
        return makeUnknownPropertyBlockAttributes(blockRange)
    }

    const ws = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
    if (ws.unterminatedContinuation) {
        return makeUnknownPropertyBlockAttributes(blockRange)
    }
    if (ws.offset >= blockEndOffset || text[ws.offset] !== '(') {
        return makeDefaultPropertyBlockAttributes(blockRange)
    }

    const afterParen = skipBalancedDelimited(text, ws.offset)
    if (afterParen < 0 || afterParen > blockEndOffset) {
        return makeUnknownPropertyBlockAttributes(blockRange)
    }

    const rawInside = text.slice(ws.offset + 1, afterParen - 1)
    const items = splitAttributeList(rawInside)
    let isAbstract: boolean | 'unknown' = false
    let isConstant: boolean | 'unknown' = false
    let isTestParameter: boolean | 'unknown' = false
    let isClassSetupParameter: boolean | 'unknown' = false
    let isMethodSetupParameter: boolean | 'unknown' = false
    let getAccess: AccessAttributeValue = 'public'
    let setAccess: AccessAttributeValue = 'public'

    for (const item of items) {
        const eqIdx = item.indexOf('=')
        if (eqIdx < 0) {
            const compact = item.replace(/\s+/g, '')
            if (/^~abstract$/i.test(compact)) {
                isAbstract = false
            } else if (/^abstract$/i.test(compact)) {
                isAbstract = true
            } else if (/^~constant$/i.test(compact)) {
                isConstant = false
            } else if (/^constant$/i.test(compact)) {
                isConstant = true
            } else if (/^~testparameter$/i.test(compact)) {
                isTestParameter = false
            } else if (/^testparameter$/i.test(compact)) {
                isTestParameter = true
            } else if (/^~classsetupparameter$/i.test(compact)) {
                isClassSetupParameter = false
            } else if (/^classsetupparameter$/i.test(compact)) {
                isClassSetupParameter = true
            } else if (/^~methodsetupparameter$/i.test(compact)) {
                isMethodSetupParameter = false
            } else if (/^methodsetupparameter$/i.test(compact)) {
                isMethodSetupParameter = true
            }
        } else {
            const key = item.slice(0, eqIdx).trim()
            const val = item.slice(eqIdx + 1).trim()
            if (/^abstract$/i.test(key)) {
                isAbstract = parseBooleanAttributeValue(val)
            } else if (/^constant$/i.test(key)) {
                isConstant = parseBooleanAttributeValue(val)
            } else if (/^testparameter$/i.test(key)) {
                isTestParameter = parseBooleanAttributeValue(val)
            } else if (/^classsetupparameter$/i.test(key)) {
                isClassSetupParameter = parseBooleanAttributeValue(val)
            } else if (/^methodsetupparameter$/i.test(key)) {
                isMethodSetupParameter = parseBooleanAttributeValue(val)
            } else if (/^access$/i.test(key)) {
                const detail = parseAccessAttributeDetail(val)
                getAccess = detail
                setAccess = detail
            } else if (/^getaccess$/i.test(key)) {
                getAccess = parseAccessAttributeDetail(val)
            } else if (/^setaccess$/i.test(key)) {
                setAccess = parseAccessAttributeDetail(val)
            }
        }
    }

    let isStrictlyPrivateAccess: boolean | 'unknown'
    if (getAccess === 'unknown' || setAccess === 'unknown') {
        isStrictlyPrivateAccess = 'unknown'
    } else {
        isStrictlyPrivateAccess = getAccess === 'private' && setAccess === 'private'
    }

    return {
        blockRange,
        isAbstract,
        isConstant,
        isTestParameter,
        isClassSetupParameter,
        isMethodSetupParameter,
        getAccess,
        setAccess,
        isStrictlyPrivateAccess
    }
}

function makeUnknownMethodBlockAttributes (blockRange: Range): MethodBlockAttributes {
    return {
        blockRange,
        accessLevel: 'unknown',
        isStrictlyPrivateAccess: 'unknown',
        isAbstract: 'unknown',
        isSealed: 'unknown',
        isStatic: 'unknown',
        isTest: 'unknown',
        isTestMethodSetup: 'unknown',
        isTestClassSetup: 'unknown',
        isTestMethodTeardown: 'unknown',
        isTestClassTeardown: 'unknown',
        isTestParameterDefinition: 'unknown'
    }
}

function makeDefaultMethodBlockAttributes (blockRange: Range): MethodBlockAttributes {
    return {
        blockRange,
        accessLevel: 'public',
        isStrictlyPrivateAccess: false,
        isAbstract: false,
        isSealed: false,
        isStatic: false,
        isTest: false,
        isTestMethodSetup: false,
        isTestClassSetup: false,
        isTestMethodTeardown: false,
        isTestClassTeardown: false,
        isTestParameterDefinition: false
    }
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
        return makeUnknownMethodBlockAttributes(blockRange)
    }

    const ws = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
    if (ws.unterminatedContinuation) {
        return makeUnknownMethodBlockAttributes(blockRange)
    }
    if (ws.offset >= blockEndOffset || text[ws.offset] !== '(') {
        return makeDefaultMethodBlockAttributes(blockRange)
    }

    const afterParen = skipBalancedDelimited(text, ws.offset)
    if (afterParen < 0 || afterParen > blockEndOffset) {
        return makeUnknownMethodBlockAttributes(blockRange)
    }

    const rawInside = text.slice(ws.offset + 1, afterParen - 1)
    const items = splitAttributeList(rawInside)
    let accessLevel: AccessAttributeValue = 'public'
    let isAbstract: boolean | 'unknown' = false
    let isSealed: boolean | 'unknown' = false
    let isStatic: boolean | 'unknown' = false
    let isTest: boolean | 'unknown' = false
    let isTestMethodSetup: boolean | 'unknown' = false
    let isTestClassSetup: boolean | 'unknown' = false
    let isTestMethodTeardown: boolean | 'unknown' = false
    let isTestClassTeardown: boolean | 'unknown' = false
    let isTestParameterDefinition: boolean | 'unknown' = false

    for (const item of items) {
        const eqIdx = item.indexOf('=')
        if (eqIdx < 0) {
            const compact = item.replace(/\s+/g, '')
            if (/^~abstract$/i.test(compact)) {
                isAbstract = false
            } else if (/^abstract$/i.test(compact)) {
                isAbstract = true
            } else if (/^~sealed$/i.test(compact)) {
                isSealed = false
            } else if (/^sealed$/i.test(compact)) {
                isSealed = true
            } else if (/^~static$/i.test(compact)) {
                isStatic = false
            } else if (/^static$/i.test(compact)) {
                isStatic = true
            } else if (/^~test$/i.test(compact)) {
                isTest = false
            } else if (/^test$/i.test(compact)) {
                isTest = true
            } else if (/^~testmethodsetup$/i.test(compact)) {
                isTestMethodSetup = false
            } else if (/^testmethodsetup$/i.test(compact)) {
                isTestMethodSetup = true
            } else if (/^~testclasssetup$/i.test(compact)) {
                isTestClassSetup = false
            } else if (/^testclasssetup$/i.test(compact)) {
                isTestClassSetup = true
            } else if (/^~testmethodteardown$/i.test(compact)) {
                isTestMethodTeardown = false
            } else if (/^testmethodteardown$/i.test(compact)) {
                isTestMethodTeardown = true
            } else if (/^~testclassteardown$/i.test(compact)) {
                isTestClassTeardown = false
            } else if (/^testclassteardown$/i.test(compact)) {
                isTestClassTeardown = true
            } else if (/^~testparameterdefinition$/i.test(compact)) {
                isTestParameterDefinition = false
            } else if (/^testparameterdefinition$/i.test(compact)) {
                isTestParameterDefinition = true
            }
        } else {
            const key = item.slice(0, eqIdx).trim()
            const val = item.slice(eqIdx + 1).trim()
            if (/^access$/i.test(key)) {
                accessLevel = parseAccessAttributeDetail(val)
            } else if (/^abstract$/i.test(key)) {
                isAbstract = parseBooleanAttributeValue(val)
            } else if (/^sealed$/i.test(key)) {
                isSealed = parseBooleanAttributeValue(val)
            } else if (/^static$/i.test(key)) {
                isStatic = parseBooleanAttributeValue(val)
            } else if (/^test$/i.test(key)) {
                isTest = parseBooleanAttributeValue(val)
            } else if (/^testmethodsetup$/i.test(key)) {
                isTestMethodSetup = parseBooleanAttributeValue(val)
            } else if (/^testclasssetup$/i.test(key)) {
                isTestClassSetup = parseBooleanAttributeValue(val)
            } else if (/^testmethodteardown$/i.test(key)) {
                isTestMethodTeardown = parseBooleanAttributeValue(val)
            } else if (/^testclassteardown$/i.test(key)) {
                isTestClassTeardown = parseBooleanAttributeValue(val)
            } else if (/^testparameterdefinition$/i.test(key)) {
                isTestParameterDefinition = parseBooleanAttributeValue(val)
            }
        }
    }

    return {
        blockRange,
        accessLevel,
        isStrictlyPrivateAccess: accessLevel === 'unknown' ? 'unknown' : accessLevel === 'private',
        isAbstract,
        isSealed,
        isStatic,
        isTest,
        isTestMethodSetup,
        isTestClassSetup,
        isTestMethodTeardown,
        isTestClassTeardown,
        isTestParameterDefinition
    }
}

/**
 * Extracts the exact `<propName>` suffix range inside an inline `get.<propName>` or `set.<propName>`
 * declaration, verifying source text verbatim so we never corrupt an ambiguous accessor header.
 */
export function extractAccessorPropertySuffixRange (
    sourceIndex: SourceIndex,
    declRange: Range,
    prefix: 'get.' | 'set.',
    propName: string
): Range | null {
    const startOffset = sourceIndex.positionToOffset(declRange.start)
    const endOffset = sourceIndex.positionToOffset(declRange.end)
    if (startOffset < 0 || endOffset <= startOffset || endOffset > sourceIndex.text.length) {
        return null
    }
    const rawSlice = sourceIndex.text.slice(startOffset, endOffset)
    const fullExpected = `${prefix}${propName}`
    if (rawSlice === fullExpected) {
        const suffixStart = startOffset + prefix.length
        return sourceIndex.rangeFromOffsets(suffixStart, endOffset)
    }
    if (rawSlice === propName && startOffset >= prefix.length) {
        const preceding = sourceIndex.text.slice(startOffset - prefix.length, startOffset)
        if (preceding === prefix) {
            return declRange
        }
    }
    return null
}

export interface PropertyAccessor {
    readonly prefix: 'get.' | 'set.'
    readonly fnInfo: MatlabFunctionInfo
}

export function findPropertyAccessors (
    classInfo: MatlabClassInfo,
    propName: string
): PropertyAccessor[] {
    const results: PropertyAccessor[] = []
    for (const prefix of ['get.', 'set.'] as const) {
        const acc = classInfo.functionScopes.get(`${prefix}${propName}`)
        if (acc != null) {
            results.push({ prefix, fnInfo: acc })
        }
    }
    return results
}

/**
 * Returns full parsed `PropertyBlockAttributes` for a class property.
 */
export function classifyPropertyAttributes (
    sourceIndex: SourceIndex | null,
    classdefInfo: MatlabClassdefInfo,
    prop: ScopedNamedRange
): PropertyBlockAttributes {
    if (sourceIndex == null) {
        return makeUnknownPropertyBlockAttributes(prop.range)
    }
    for (const block of classdefInfo.propertiesBlocks) {
        if (isPositionWithinRange(prop.range.start, block.range)) {
            return parsePropertyBlockAttributes(sourceIndex, block.range)
        }
    }
    return makeUnknownPropertyBlockAttributes(prop.range)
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
 * Returns full parsed `MethodBlockAttributes` for a class method defined or prototyped
 * inside `classdefInfo`.
 */
export function classifyMethodAttributes (
    sourceIndex: SourceIndex | null,
    classdefInfo: MatlabClassdefInfo,
    memberPos: Position
): MethodBlockAttributes | null {
    if (sourceIndex == null) {
        return null
    }
    for (const block of classdefInfo.methodsBlocks) {
        if (isPositionWithinRange(memberPos, block.range)) {
            return parseMethodBlockAttributes(sourceIndex, block.range)
        }
    }
    return null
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
    return classifyMethodAttributes(sourceIndex, classdefInfo, memberPos)?.isStrictlyPrivateAccess ?? 'unknown'
}

/**
 * Scans `classdefInfo.eventsBlocks` directly from normalized source and extracts every
 * declared event identifier with its exact UTF-16 `Range`.
 */
export function parseEventDeclarations (
    sourceIndex: SourceIndex,
    classdefInfo: MatlabClassdefInfo
): readonly NamedRange[] {
    const text = sourceIndex.text
    const results: NamedRange[] = []

    for (const block of classdefInfo.eventsBlocks) {
        const blockStart = sourceIndex.positionToOffset(block.range.start)
        const blockEnd = sourceIndex.positionToOffset(block.range.end)
        const kw = readIdentifierAt(text, blockStart)
        if (kw == null || kw.name !== 'events') {
            continue
        }

        let i = kw.endOffset
        const ws0 = skipHorizontalWhitespaceAndContinuations(text, i)
        if (ws0.unterminatedContinuation) {
            continue
        }
        i = ws0.offset
        if (i < blockEnd && text[i] === '(') {
            const afterParen = skipBalancedDelimited(text, i)
            if (afterParen < 0 || afterParen > blockEnd) {
                continue
            }
            i = afterParen
        }

        // Trim trailing `end` keyword at the end of the events block
        let bodyEnd = blockEnd
        while (bodyEnd > i && /\s/.test(text[bodyEnd - 1])) {
            bodyEnd -= 1
        }
        if (bodyEnd - 3 >= i && text.slice(bodyEnd - 3, bodyEnd) === 'end') {
            const prevCh = bodyEnd - 4 >= i ? text[bodyEnd - 4] : ' '
            if (!isIdentifierCont(prevCh)) {
                bodyEnd -= 3
            }
        }

        let atStatementStart = true
        while (i < bodyEnd && i < text.length) {
            const ch = text[i]
            if (isHorizontalSpace(ch)) {
                i += 1
                continue
            }
            if (ch === '\n' || ch === ';' || ch === ',') {
                atStatementStart = true
                i += 1
                continue
            }
            if (ch === '%') {
                const lineStart = text.lastIndexOf('\n', i - 1) + 1
                const marker = getBlockCommentMarkerOnLine(text, lineStart)
                if (marker?.kind === 'open') {
                    i = Math.min(bodyEnd, skipBlockCommentFromLineStart(text, lineStart))
                } else {
                    i = Math.min(bodyEnd, skipLineComment(text, i))
                }
                continue
            }
            if (text.startsWith('...', i)) {
                const ws = skipHorizontalWhitespaceAndContinuations(text, i)
                i = Math.min(bodyEnd, ws.offset)
                continue
            }
            if (atStatementStart && isIdentifierStart(ch)) {
                const ident = readIdentifierAt(text, i)
                if (ident != null && ident.endOffset <= bodyEnd && ident.name !== 'end') {
                    results.push({
                        name: ident.name,
                        range: sourceIndex.rangeFromOffsets(i, ident.endOffset)
                    })
                    i = ident.endOffset
                    atStatementStart = false
                    continue
                }
            }
            atStatementStart = false
            i += 1
        }
    }

    return results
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
    const maxLine = Math.min(line, sourceIndex.lineCount - 1)
    for (let ln = 0; ln <= maxLine; ln++) {
        const marker = getBlockCommentMarkerOnLine(text, sourceIndex.lineStartOffset(ln))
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

    // Walk backward across continued lines (including intervening comment/block-comment/blank lines)
    // to find the start of the logical statement.
    let scanLine = position.line
    while (scanLine > 0) {
        let probeLine = scanLine - 1
        let blockCommentDepth = 0
        while (probeLine > 0) {
            const trimmed = sourceIndex.lineText(probeLine).trim()
            if (trimmed === '%}') {
                blockCommentDepth += 1
                probeLine -= 1
                continue
            }
            if (blockCommentDepth > 0) {
                if (trimmed === '%{') {
                    blockCommentDepth -= 1
                }
                probeLine -= 1
                continue
            }
            if (trimmed.length === 0 || trimmed.startsWith('%')) {
                probeLine -= 1
                continue
            }
            break
        }
        const prevLine = sourceIndex.lineText(probeLine)
        if (!prevLine.includes('...')) {
            break
        }
        scanLine = probeLine
    }
    const scanStart = sourceIndex.lineStartOffset(scanLine)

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
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            if (getBlockCommentMarkerOnLine(text, lineStart)?.kind === 'open') {
                i = skipBlockCommentFromLineStart(text, lineStart)
                continue
            }
            i = skipLineComment(text, i)
            continue
        }
        if (text.startsWith('...', i)) {
            const ws = skipHorizontalWhitespaceAndContinuations(text, i)
            i = ws.offset > i ? ws.offset : i + 3
            continue
        }

        if (ch === '@') {
            const afterAt = skipHorizontalWhitespaceAndContinuations(text, i + 1).offset
            if (text[afterAt] === '(') {
                const closeParen = skipBalancedDelimited(text, afterAt)
                if (closeParen > afterAt + 1) {
                    const params: Array<{ name: string, start: number, end: number }> = []
                    let p = afterAt + 1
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

// ============================================================================
// 5. Persistent Variable Declaration Recovery Parser
// ============================================================================

function scanDeclarationStatements (
    sourceIndex: SourceIndex,
    scopeStart: number,
    scopeEnd: number,
    excludedRanges: ReadonlyArray<{ start: number, end: number }>,
    declarationKeyword: 'persistent' | 'global'
): Map<string, Range[]> {
    const text = sourceIndex.text
    const declarations = new Map<string, Range[]>()
    let i = scopeStart
    let excludedIdx = 0
    let atStatementStart = true

    while (i < scopeEnd && i < text.length) {
        while (excludedIdx < excludedRanges.length && excludedRanges[excludedIdx].end <= i) {
            excludedIdx += 1
        }
        if (excludedIdx < excludedRanges.length && i >= excludedRanges[excludedIdx].start && i < excludedRanges[excludedIdx].end) {
            i = excludedRanges[excludedIdx].end
            atStatementStart = true
            continue
        }

        const ch = text[i]
        if (isHorizontalSpace(ch)) {
            i += 1
            continue
        }
        if (ch === '\n' || ch === ';' || ch === ',') {
            atStatementStart = true
            i += 1
            continue
        }
        if (ch === '"') {
            i = Math.min(scopeEnd, skipDoubleQuotedString(text, i))
            atStatementStart = false
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(scopeEnd, skipSingleQuotedCharVector(text, i))
            atStatementStart = false
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = Math.min(scopeEnd, skipBlockCommentFromLineStart(text, lineStart))
            } else {
                i = Math.min(scopeEnd, skipLineComment(text, i))
            }
            continue
        }
        if (text.startsWith('...', i)) {
            const ws = skipHorizontalWhitespaceAndContinuations(text, i)
            i = Math.min(scopeEnd, ws.offset)
            continue
        }

        if (atStatementStart && isIdentifierStart(ch)) {
            const kw = readIdentifierAt(text, i)
            if (kw != null && kw.name === declarationKeyword) {
                const wsAfterKw = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
                const nextCh = text[wsAfterKw.offset]
                // Exclude assignments, calls, and property accesses.
                if (!wsAfterKw.unterminatedContinuation && nextCh !== '=' && nextCh !== '(' && nextCh !== '.') {
                    let cur = wsAfterKw.offset
                    while (cur < scopeEnd && cur < text.length) {
                        const ws = skipHorizontalWhitespaceAndContinuations(text, cur)
                        if (ws.unterminatedContinuation) {
                            cur = ws.offset
                            break
                        }
                        cur = ws.offset
                        if (cur >= scopeEnd || cur >= text.length) {
                            break
                        }
                        const c = text[cur]
                        if (c === '\n' || c === ';' || c === ',' || c === '%' || c === ')' || c === ']' || c === '}') {
                            break
                        }
                        const ident = readIdentifierAt(text, cur)
                        if (ident == null || ident.endOffset > scopeEnd) {
                            break
                        }
                        const range = sourceIndex.rangeFromOffsets(cur, ident.endOffset)
                        const existing = declarations.get(ident.name)
                        if (existing != null) {
                            existing.push(range)
                        } else {
                            declarations.set(ident.name, [range])
                        }
                        cur = ident.endOffset
                    }
                    i = cur
                    atStatementStart = false
                    continue
                }
            }
            if (kw != null) {
                // Control-flow introducers can precede another statement on the same line.
                atStatementStart = kw.name === 'else' || kw.name === 'try' || kw.name === 'otherwise'
                i = kw.endOffset
                continue
            }
        }

        atStatementStart = false
        i += 1
    }

    return declarations
}

const persistentDeclarationsCache = new WeakMap<SourceIndex, WeakMap<MatlabFunctionScopeInfo, ReadonlyMap<string, readonly Range[]>>>()

/**
 * Recovers all `persistent v1 v2 ...` declarations owned directly by `fnScope`
 * (excluding nested functions, comments, block comments, and string/char literals).
 *
 * Returns a map from variable name to the exact UTF-16 declaration identifier ranges
 * within `fnScope`.
 */
export function parsePersistentDeclarations (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): ReadonlyMap<string, readonly Range[]> {
    let sourceCache = persistentDeclarationsCache.get(sourceIndex)
    if (sourceCache == null) {
        sourceCache = new WeakMap<MatlabFunctionScopeInfo, ReadonlyMap<string, readonly Range[]>>()
        persistentDeclarationsCache.set(sourceIndex, sourceCache)
    }
    const cached = sourceCache.get(fnScope)
    if (cached != null) {
        return cached
    }

    const scopeStart = sourceIndex.positionToOffset(fnScope.range.start)
    const scopeEnd = sourceIndex.positionToOffset(fnScope.range.end)

    // Collect sorted direct nested-function offset intervals to skip cleanly
    const nestedRanges: Array<{ start: number, end: number }> = []
    for (const nestedInfo of fnScope.functionScopes.values()) {
        if (nestedInfo.functionScopeInfo != null) {
            nestedRanges.push({
                start: sourceIndex.positionToOffset(nestedInfo.functionScopeInfo.range.start),
                end: sourceIndex.positionToOffset(nestedInfo.functionScopeInfo.range.end)
            })
        }
    }
    nestedRanges.sort((a, b) => a.start - b.start)

    const declarations = scanDeclarationStatements(sourceIndex, scopeStart, scopeEnd, nestedRanges, 'persistent')
    sourceCache.set(fnScope, declarations)
    return declarations
}

// ============================================================================
// 6. Global Variable Declaration Recovery Parser
// ============================================================================

const globalDeclarationsCache = new WeakMap<SourceIndex, WeakMap<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, ReadonlyMap<string, readonly Range[]>>>()

/**
 * Recovers all `global g1 g2 ...` declarations owned directly by `scope`
 * (excluding nested/local function scopes, classdef blocks, comments, block comments,
 * and string/char literals).
 *
 * Returns a map from variable name to the exact UTF-16 declaration identifier ranges
 * within `scope`.
 */
export function parseGlobalDeclarations (
    sourceIndex: SourceIndex,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
): ReadonlyMap<string, readonly Range[]> {
    let sourceCache = globalDeclarationsCache.get(sourceIndex)
    if (sourceCache == null) {
        sourceCache = new WeakMap<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, ReadonlyMap<string, readonly Range[]>>()
        globalDeclarationsCache.set(sourceIndex, sourceCache)
    }
    const cached = sourceCache.get(scope)
    if (cached != null) {
        return cached
    }

    const text = sourceIndex.text
    const scopeStart = scope instanceof MatlabFunctionScopeInfo
        ? sourceIndex.positionToOffset(scope.range.start)
        : 0
    const scopeEnd = scope instanceof MatlabFunctionScopeInfo
        ? sourceIndex.positionToOffset(scope.range.end)
        : text.length

    const excludedRanges: Array<{ start: number, end: number }> = []
    for (const childFn of scope.functionScopes.values()) {
        if (childFn.functionScopeInfo != null) {
            excludedRanges.push({
                start: sourceIndex.positionToOffset(childFn.functionScopeInfo.range.start),
                end: sourceIndex.positionToOffset(childFn.functionScopeInfo.range.end)
            })
        }
    }
    if (scope instanceof MatlabGlobalScopeInfo && scope.classScope?.classdefInfo != null) {
        excludedRanges.push({
            start: sourceIndex.positionToOffset(scope.classScope.classdefInfo.range.start),
            end: sourceIndex.positionToOffset(scope.classScope.classdefInfo.range.end)
        })
    }
    excludedRanges.sort((a, b) => a.start - b.start)

    const declarations = scanDeclarationStatements(sourceIndex, scopeStart, scopeEnd, excludedRanges, 'global')
    sourceCache.set(scope, declarations)
    return declarations
}
