// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { Position, Range } from 'vscode-languageserver'
import {
    ConditionalBlockInfo,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange
} from './FileInfoIndex'
import {
    ActiveImportsSnapshot,
    extractNamedHandleWithAtOffset,
    getBlockCommentMarkerOnLine,
    isAnonymousHandleSpan,
    parsePersistentDeclarations,
    recoverDottedChainAt,
    ScopeImportTable,
    skipBlockCommentFromLineStart,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex,
    splitClassRefComponents
} from './MatlabSourceRecovery'
import { ClassHierarchyIndex, WorkspaceClassNode } from './ClassHierarchyIndex'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { normalizeFileSystemPath } from '../utils/CanonicalUriUtils'

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const DOTTED_IDENT_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/
const RUNTESTS_TARGET_RE = /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)(?:\.m)?(?:\/([A-Za-z][A-Za-z0-9_]*))?$/
const META_ATTRIBUTE_NAMES = new Set([
    'access',
    'getaccess',
    'setaccess',
    'listenaccess',
    'notifyaccess',
    'allowedsubclasses',
    'inferiorclasses'
])
const ACCESS_KEYWORD_VALUES = new Set(['public', 'protected', 'private'])
const MAX_PURE_EVAL_DEPTH = 12
const MAX_DIR_SCAN_ENTRIES = 5000
const MAX_UNIQUE_JUMPED_FOLDERS_TO_SCAN = 512
const CODE_FILE_EXTS = new Set(['.m', '.mlx', '.mlapp', '.p', '.slx', '.mdl'])
const DYNAMIC_EXECUTION_BUILTINS = new Set(['eval', 'evalin', 'evalc', 'assignin'])
const DYNAMIC_CONTROL_OR_PATH_BUILTINS = new Set([
    'run',
    'addpath',
    'rmpath',
    'path',
    'feval',
    'str2func',
    'runtests',
    'import',
    'clear',
    'load',
    'cd',
    'builtin'
])
const CALLER_CAPABLE_DISPATCH_BUILTINS = new Set([
    'evalin',
    'assignin',
    'feval',
    'str2func',
    'builtin'
])
const FUNCTION_TEST_BUILTINS = new Set(['functiontests', 'localfunctions'])
const BUILTIN_PRIMITIVE_TYPES = new Set([
    'double',
    'single',
    'logical',
    'char',
    'string',
    'cell',
    'struct',
    'table',
    'timetable',
    'datetime',
    'duration',
    'calendarduration',
    'categorical',
    'function_handle',
    'int8',
    'uint8',
    'int16',
    'uint16',
    'int32',
    'uint32',
    'int64',
    'uint64',
    'numeric'
])

// ============================================================================
// Low-Level Lexing & Span Helpers (preserving exact UTF-16 source offsets)
// ============================================================================

function isHorizontalSpace (ch: string | undefined): boolean {
    return ch === ' ' || ch === '\t'
}

function isIdentifierStart (ch: string | undefined): boolean {
    return ch != null && IDENT_START_RE.test(ch)
}

function isIdentifierCont (ch: string | undefined): boolean {
    return ch != null && IDENT_CONT_RE.test(ch)
}

function isTransposeQuote (text: string, offset: number): boolean {
    if (offset <= 0) {
        return false
    }
    const prev = text[offset - 1]
    return isIdentifierCont(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
}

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

function skipLineComment (text: string, offset: number): number {
    let i = offset
    while (i < text.length && text[i] !== '\n') {
        i += 1
    }
    return i
}

function isSkippableSpace (ch: string | undefined, includeNewlines: boolean): boolean {
    if (isHorizontalSpace(ch)) {
        return true
    }
    return includeNewlines && (ch === '\n' || ch === '\r')
}

function skipWhitespaceAndContinuations (text: string, startOffset: number, includeNewlines = false): { offset: number, unterminatedContinuation: boolean } {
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

function trimCodeSpan (text: string, start: number, end: number): TextSpan | null {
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

function splitTopLevelSpans (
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

interface ParsedStringLiteral {
    readonly value: string
    readonly innerStartOffset: number
    readonly innerEndOffset: number
    readonly quote: '\'' | '"'
    readonly hasEscapedQuotes: boolean
}

function parseExactStringLiteralSpan (text: string, span: TextSpan): ParsedStringLiteral | null {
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

function buildDottedComponentsFromSpan (
    sourceIndex: SourceIndex,
    dottedName: string,
    innerStartOffset: number
): NamedRange[] {
    const parts = dottedName.split('.')
    const components: NamedRange[] = []
    let cur = innerStartOffset
    for (const part of parts) {
        components.push({
            name: part,
            range: sourceIndex.rangeFromOffsets(cur, cur + part.length)
        })
        cur += part.length + 1
    }
    return components
}

function readDottedIdentifierAt (
    sourceIndex: SourceIndex,
    startOffset: number,
    maxOffset: number
): { qualifiedName: string, components: NamedRange[], endOffset: number } | null {
    const text = sourceIndex.text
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
        if (wsDot.unterminatedContinuation || wsDot.offset >= maxOffset || text[wsDot.offset] !== '.' || text.startsWith('...', wsDot.offset)) {
            break
        }
        const wsNext = skipWhitespaceAndContinuations(text, wsDot.offset + 1)
        if (wsNext.unterminatedContinuation || wsNext.offset >= maxOffset) {
            return null
        }
        const nextIdent = readIdentifierAt(text, wsNext.offset)
        if (nextIdent == null || nextIdent.endOffset > maxOffset) {
            return null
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

export type ParsedCallArgs =
    | { readonly kind: 'functional', readonly spans: readonly TextSpan[], readonly hasEmpty: boolean, readonly closeOffset: number }
    | { readonly kind: 'command', readonly tokens: readonly TextSpan[] }
    | { readonly kind: 'none' }
    | { readonly kind: 'malformed', readonly reason: string }

function isAtStatementStart (text: string, offset: number): boolean {
    let i = offset - 1
    while (i >= 0 && isHorizontalSpace(text[i])) {
        i -= 1
    }
    if (i < 0) {
        return true
    }
    const prev = text[i]
    return prev === '\n' || prev === ';' || prev === ','
}

function readCallArguments (text: string, refStartOffset: number, refEndOffset: number): ParsedCallArgs {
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
// Pass 4: Meta-Class & Metadata References
// ============================================================================

export interface MetaClassReference {
    readonly qualifiedName: string
    readonly components: readonly NamedRange[]
    readonly source: 'attribute' | 'standalone_operator' | 'from_name'
    readonly fullRange: Range
}

export interface AmbiguousMetaClassReference {
    readonly range: Range
    readonly expression: string
    readonly reason: string
}

export interface FileMetaClassAnalysis {
    readonly references: readonly MetaClassReference[]
    readonly ambiguous: readonly AmbiguousMetaClassReference[]
}

function collectBlockAttributeHeaderSpans (
    sourceIndex: SourceIndex,
    classdefInfo: MatlabClassdefInfo | undefined
): Array<{ keyword: string, openParenOffset: number, closeParenOffset: number }> {
    if (classdefInfo == null) {
        return []
    }
    const text = sourceIndex.text
    const results: Array<{ keyword: string, openParenOffset: number, closeParenOffset: number }> = []
    const blocks: Array<{ keyword: string, range: Range }> = [
        { keyword: 'classdef', range: classdefInfo.range },
        ...classdefInfo.propertiesBlocks.map(b => ({ keyword: 'properties', range: b.range })),
        ...classdefInfo.methodsBlocks.map(b => ({ keyword: 'methods', range: b.range })),
        ...classdefInfo.eventsBlocks.map(b => ({ keyword: 'events', range: b.range }))
    ]

    for (const block of blocks) {
        const startOffset = sourceIndex.positionToOffset(block.range.start)
        const endOffset = sourceIndex.positionToOffset(block.range.end)
        const kw = readIdentifierAt(text, startOffset)
        if (kw == null || kw.name !== block.keyword) {
            continue
        }
        const ws = skipWhitespaceAndContinuations(text, kw.endOffset)
        if (ws.unterminatedContinuation || ws.offset >= endOffset || text[ws.offset] !== '(') {
            continue
        }
        const afterParen = skipBalancedDelimited(text, ws.offset)
        if (afterParen < 0 || afterParen > endOffset) {
            continue
        }
        results.push({
            keyword: block.keyword,
            openParenOffset: ws.offset,
            closeParenOffset: afterParen - 1
        })
    }
    return results
}

function parseMetaClassRefsInValueSpan (
    sourceIndex: SourceIndex,
    valSpan: TextSpan,
    attrName: string,
    references: MetaClassReference[],
    ambiguous: AmbiguousMetaClassReference[]
): void {
    const text = sourceIndex.text
    const rawVal = text.slice(valSpan.startOffset, valSpan.endOffset)

    // Plain keyword or quoted access string ('public', 'protected', 'private')
    const unquoted = parseExactStringLiteralSpan(text, valSpan)?.value ?? rawVal
    if (ACCESS_KEYWORD_VALUES.has(unquoted.trim().toLowerCase())) {
        return
    }

    // Single `?pkg.Cls`
    if (text[valSpan.startOffset] === '?') {
        const ws = skipWhitespaceAndContinuations(text, valSpan.startOffset + 1)
        const dotted = !ws.unterminatedContinuation
            ? readDottedIdentifierAt(sourceIndex, ws.offset, valSpan.endOffset)
            : null
        const tail = dotted != null ? trimCodeSpan(text, dotted.endOffset, valSpan.endOffset) : null
        if (dotted != null && tail == null) {
            references.push({
                qualifiedName: dotted.qualifiedName,
                components: dotted.components,
                source: 'attribute',
                fullRange: sourceIndex.rangeFromOffsets(valSpan.startOffset, dotted.endOffset)
            })
            return
        }
        ambiguous.push({
            range: sourceIndex.rangeFromOffsets(valSpan.startOffset, valSpan.endOffset),
            expression: rawVal,
            reason: `Unparseable meta-class attribute "${attrName}" cannot be statically verified.`
        })
        return
    }

    // Cell array `{ ?Cls1, ?pkg.Cls2 }` or `{}`
    if (text[valSpan.startOffset] === '{' && text[valSpan.endOffset - 1] === '}') {
        let i = valSpan.startOffset + 1
        const innerEnd = valSpan.endOffset - 1
        while (i < innerEnd) {
            const ws = skipWhitespaceAndContinuations(text, i, true)
            if (ws.unterminatedContinuation) {
                ambiguous.push({
                    range: sourceIndex.rangeFromOffsets(valSpan.startOffset, valSpan.endOffset),
                    expression: rawVal,
                    reason: `Unterminated continuation in meta-class attribute "${attrName}".`
                })
                return
            }
            i = ws.offset
            if (i >= innerEnd) {
                break
            }
            const ch = text[i]
            if (ch === ',' || ch === ';') {
                i += 1
                continue
            }
            if (ch === '?') {
                const wsAfterQ = skipWhitespaceAndContinuations(text, i + 1)
                const dotted = !wsAfterQ.unterminatedContinuation
                    ? readDottedIdentifierAt(sourceIndex, wsAfterQ.offset, innerEnd)
                    : null
                if (dotted == null) {
                    ambiguous.push({
                        range: sourceIndex.rangeFromOffsets(valSpan.startOffset, valSpan.endOffset),
                        expression: rawVal,
                        reason: `Dynamic or malformed entry in meta-class attribute "${attrName}".`
                    })
                    return
                }
                references.push({
                    qualifiedName: dotted.qualifiedName,
                    components: dotted.components,
                    source: 'attribute',
                    fullRange: sourceIndex.rangeFromOffsets(i, dotted.endOffset)
                })
                i = dotted.endOffset
                continue
            }
            // Non-meta-class expression inside `{...}` (e.g. dynamic variable or function call)
            ambiguous.push({
                range: sourceIndex.rangeFromOffsets(valSpan.startOffset, valSpan.endOffset),
                expression: rawVal,
                reason: `Dynamic or unrecognized entry in meta-class attribute "${attrName}".`
            })
            return
        }
        return
    }

    ambiguous.push({
        range: sourceIndex.rangeFromOffsets(valSpan.startOffset, valSpan.endOffset),
        expression: rawVal,
        reason: `Dynamic or unrecognized meta-class attribute "${attrName}" cannot be statically verified.`
    })
}

function isStandaloneMetaOperatorValidPredecessor (
    text: string,
    qOffset: number,
    enclosingDelimiter: '(' | '[' | '{' | null
): boolean {
    if (enclosingDelimiter === '{' || enclosingDelimiter === '[') {
        return true
    }
    let i = qOffset - 1
    while (i >= 0 && isHorizontalSpace(text[i])) {
        i -= 1
    }
    if (i < 0) {
        return true
    }
    const prev = text[i]
    if (
        prev === '\n' ||
        prev === ';' ||
        prev === ',' ||
        prev === '(' ||
        prev === '[' ||
        prev === '{' ||
        prev === '=' ||
        prev === ':' ||
        prev === '+' ||
        prev === '-' ||
        prev === '*' ||
        prev === '/' ||
        prev === '\\' ||
        prev === '^' ||
        prev === '&' ||
        prev === '|' ||
        prev === '~' ||
        prev === '<' ||
        prev === '>' ||
        prev === '@'
    ) {
        return true
    }
    // Allow expression-introducing keywords such as `case ?MyClass`, `elseif ?A == ?B`, `return`
    if (isIdentifierCont(prev)) {
        let wordStart = i
        while (wordStart > 0 && isIdentifierCont(text[wordStart - 1])) {
            wordStart -= 1
        }
        const word = text.slice(wordStart, i + 1)
        if (
            word === 'case' ||
            word === 'if' ||
            word === 'elseif' ||
            word === 'while' ||
            word === 'switch' ||
            word === 'for' ||
            word === 'parfor' ||
            word === 'return'
        ) {
            return true
        }
    }
    return false
}

function isFromNameCallee (
    comps: readonly NamedRange[],
    importTable: ScopeImportTable
): 'confirmed' | 'ambiguous' | 'no' {
    const joined = comps.map(c => c.name).join('.')
    if (joined === 'meta.class.fromName' || joined === 'matlab.metadata.Class.fromName') {
        return 'confirmed'
    }
    const snap = importTable.getScopeImports()
    const first = comps[0].name
    const rest = comps.slice(1).map(c => c.name)
    const exact = snap.exactByAlias.get(first)
    if (exact != null) {
        const expanded = rest.length > 0 ? `${exact}.${rest.join('.')}` : exact
        if (expanded === 'meta.class.fromName' || expanded === 'matlab.metadata.Class.fromName') {
            return 'confirmed'
        }
        return 'no'
    }
    for (const wc of snap.wildcardPrefixes) {
        const expanded = `${wc}.${joined}`
        if (expanded === 'meta.class.fromName' || expanded === 'matlab.metadata.Class.fromName') {
            return 'confirmed'
        }
    }
    if (
        snap.isAmbiguous &&
        (joined === 'fromName' || joined === 'class.fromName' || joined === 'Class.fromName' || joined === 'metadata.Class.fromName')
    ) {
        return 'ambiguous'
    }
    return 'no'
}

/**
 * Pass 4 analyzer: extracts all meta-class references across a single MATLAB file:
 * 1. Meta-class-valued attributes (`Access`, `GetAccess`, `SetAccess`, `ListenAccess`,
 *    `NotifyAccess`, `AllowedSubclasses`, `InferiorClasses`),
 * 2. Standalone `?ClassName` / `?pkg.ClassName` expressions,
 * 3. `meta.class.fromName(...)` and `matlab.metadata.Class.fromName(...)` calls
 *    (emitting literal matches and flagging non-literal calls as ambiguous).
 */
export function analyzeFileMetaClassReferences (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    ownedScopes: ReadonlyArray<{ scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, importTable: ScopeImportTable }>
): FileMetaClassAnalysis {
    if (sourceIndex == null) {
        return { references: [], ambiguous: [] }
    }

    const text = sourceIndex.text
    const references: MetaClassReference[] = []
    const ambiguous: AmbiguousMetaClassReference[] = []

    // 1. Meta-class-valued attributes on classdef / properties / methods / events blocks
    const classdefInfo = codeInfo.globalScopeInfo.classScope?.classdefInfo
    const attrHeaders = collectBlockAttributeHeaderSpans(sourceIndex, classdefInfo)
    for (const header of attrHeaders) {
        const { spans } = splitTopLevelSpans(text, header.openParenOffset + 1, header.closeParenOffset)
        for (const itemSpan of spans) {
            // Find top-level `=` inside itemSpan
            let eqOffset = -1
            let depth = 0
            for (let k = itemSpan.startOffset; k < itemSpan.endOffset; k++) {
                const ch = text[k]
                if (ch === '"') {
                    k = Math.min(itemSpan.endOffset, skipDoubleQuotedString(text, k)) - 1
                    continue
                }
                if (ch === '\'' && !isTransposeQuote(text, k)) {
                    k = Math.min(itemSpan.endOffset, skipSingleQuotedCharVector(text, k)) - 1
                    continue
                }
                if (ch === '(' || ch === '{' || ch === '[') {
                    depth += 1
                } else if (ch === ')' || ch === '}' || ch === ']') {
                    depth = Math.max(0, depth - 1)
                } else if (ch === '=' && depth === 0) {
                    eqOffset = k
                    break
                }
            }
            if (eqOffset < 0) {
                continue
            }
            const keySpan = trimCodeSpan(text, itemSpan.startOffset, eqOffset)
            const valSpan = trimCodeSpan(text, eqOffset + 1, itemSpan.endOffset)
            if (keySpan == null) {
                continue
            }
            const attrName = text.slice(keySpan.startOffset, keySpan.endOffset).trim()
            if (!META_ATTRIBUTE_NAMES.has(attrName.toLowerCase())) {
                continue
            }
            if (valSpan == null) {
                ambiguous.push({
                    range: sourceIndex.rangeFromOffsets(itemSpan.startOffset, itemSpan.endOffset),
                    expression: text.slice(itemSpan.startOffset, itemSpan.endOffset),
                    reason: `Missing value for meta-class attribute "${attrName}".`
                })
                continue
            }
            parseMetaClassRefsInValueSpan(sourceIndex, valSpan, attrName, references, ambiguous)
        }
    }

    // 2. Standalone `?ClassName` / `?pkg.ClassName` outside comments, strings, and attribute headers
    const isInsideAttrHeader = (offset: number): boolean =>
        attrHeaders.some(h => offset >= h.openParenOffset && offset <= h.closeParenOffset)

    const delimStack: Array<'(' | '[' | '{'> = []
    let i = 0
    while (i < text.length) {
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
        if (ch === '(' || ch === '[' || ch === '{') {
            delimStack.push(ch)
            i += 1
            continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            if (delimStack.length > 0) {
                delimStack.pop()
            }
            i += 1
            continue
        }
        if (ch === '?' && !isInsideAttrHeader(i)) {
            const enclosingDelim = delimStack.length > 0 ? delimStack[delimStack.length - 1] : null
            if (isStandaloneMetaOperatorValidPredecessor(text, i, enclosingDelim)) {
                const ws = skipWhitespaceAndContinuations(text, i + 1)
                if (!ws.unterminatedContinuation) {
                    const dotted = readDottedIdentifierAt(sourceIndex, ws.offset, text.length)
                    if (dotted != null) {
                        references.push({
                            qualifiedName: dotted.qualifiedName,
                            components: dotted.components,
                            source: 'standalone_operator',
                            fullRange: sourceIndex.rangeFromOffsets(i, dotted.endOffset)
                        })
                        i = dotted.endOffset
                        continue
                    }
                }
            }
        }
        i += 1
    }

    // 3. `meta.class.fromName(...)` and `matlab.metadata.Class.fromName(...)`
    //    Scan BOTH `functionOrUnboundReferences` AND `codeInfo.classReferences`, deduplicated by call start offset.
    const seenFromNameOffsets = new Set<number>()
    const inspectFromNameComponents = (
        comps: readonly NamedRange[],
        importTable: ScopeImportTable
    ): void => {
        if (comps.length === 0) {
            return
        }
        const matchKind = isFromNameCallee(comps, importTable)
        if (matchKind === 'no') {
            return
        }
        const refStartOffset = sourceIndex.positionToOffset(comps[0].range.start)
        if (seenFromNameOffsets.has(refStartOffset)) {
            return
        }
        seenFromNameOffsets.add(refStartOffset)

        const refEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
        const fullExpr = comps.map(c => c.name).join('.')

        if (matchKind === 'ambiguous') {
            ambiguous.push({
                range: sourceIndex.rangeFromOffsets(refStartOffset, refEndOffset),
                expression: fullExpr,
                reason: `Ambiguous import around "${fullExpr}" prevents static meta-class verification.`
            })
            return
        }

        const args = readCallArguments(text, refStartOffset, refEndOffset)
        if (args.kind === 'none') {
            return
        }
        if (args.kind === 'malformed') {
            ambiguous.push({
                range: sourceIndex.rangeFromOffsets(refStartOffset, refEndOffset),
                expression: fullExpr,
                reason: `${fullExpr}: ${args.reason}`
            })
            return
        }
        if (args.kind === 'command') {
            if (args.tokens.length !== 1) {
                ambiguous.push({
                    range: sourceIndex.rangeFromOffsets(refStartOffset, refEndOffset),
                    expression: fullExpr,
                    reason: `Command-syntax ${fullExpr} with ${args.tokens.length} arguments cannot be statically verified.`
                })
                return
            }
            const tok = args.tokens[0]
            const quoted = parseExactStringLiteralSpan(text, tok)
            const rawVal = quoted != null ? quoted.value : text.slice(tok.startOffset, tok.endOffset)
            const innerStart = quoted != null ? quoted.innerStartOffset : tok.startOffset
            if (quoted?.hasEscapedQuotes !== true && DOTTED_IDENT_RE.test(rawVal)) {
                references.push({
                    qualifiedName: rawVal,
                    components: buildDottedComponentsFromSpan(sourceIndex, rawVal, innerStart),
                    source: 'from_name',
                    fullRange: sourceIndex.rangeFromOffsets(tok.startOffset, tok.endOffset)
                })
            } else {
                ambiguous.push({
                    range: sourceIndex.rangeFromOffsets(tok.startOffset, tok.endOffset),
                    expression: rawVal,
                    reason: `Dynamic or non-identifier argument to ${fullExpr} cannot be statically verified.`
                })
            }
            return
        }

        if (args.hasEmpty || args.spans.length !== 1) {
            ambiguous.push({
                range: sourceIndex.rangeFromOffsets(refStartOffset, args.closeOffset),
                expression: text.slice(refStartOffset, args.closeOffset),
                reason: `Call to ${fullExpr} with non-unary arguments cannot be statically verified.`
            })
            return
        }

        const argSpan = args.spans[0]
        const lit = parseExactStringLiteralSpan(text, argSpan)
        if (lit == null || lit.hasEscapedQuotes) {
            ambiguous.push({
                range: sourceIndex.rangeFromOffsets(refStartOffset, args.closeOffset),
                expression: text.slice(refStartOffset, args.closeOffset),
                reason: `Non-literal ${fullExpr}(...) argument cannot be statically resolved to a class.`
            })
            return
        }
        if (DOTTED_IDENT_RE.test(lit.value)) {
            references.push({
                qualifiedName: lit.value,
                components: buildDottedComponentsFromSpan(sourceIndex, lit.value, lit.innerStartOffset),
                source: 'from_name',
                fullRange: sourceIndex.rangeFromOffsets(argSpan.startOffset, argSpan.endOffset)
            })
        }
    }

    const findEnclosingImportTable = (pos: Position): ScopeImportTable => {
        let best: { scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, importTable: ScopeImportTable } | null = null
        for (const ctx of ownedScopes) {
            if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                if (isPositionWithinRange(pos, ctx.scope.range)) {
                    if (
                        best == null ||
                        !(best.scope instanceof MatlabFunctionScopeInfo) ||
                        (
                            ctx.scope.range.end.line - ctx.scope.range.start.line <=
                            best.scope.range.end.line - best.scope.range.start.line
                        )
                    ) {
                        best = ctx
                    }
                }
            } else if (best == null) {
                best = ctx
            }
        }
        return best?.importTable ?? ownedScopes[0]?.importTable
    }

    for (const ctx of ownedScopes) {
        for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
            for (const ref of refInfo.references) {
                const recovered = recoverDottedChainAt(sourceIndex, ref.components)
                inspectFromNameComponents(recovered.components, ctx.importTable)
            }
        }
    }

    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            const split = splitClassRefComponents(sourceIndex, classRef)
            const recovered = recoverDottedChainAt(sourceIndex, split)
            const importTable = findEnclosingImportTable(classRef.range.start)
            if (importTable != null) {
                inspectFromNameComponents(recovered.components, importTable)
            }
        }
    }

    return { references, ambiguous }
}

// ============================================================================
// Pass 5: Bounded Pure Path-Expression Constant Evaluator
// ============================================================================

function matlabFilepartsDir (inputPath: string): string {
    if (inputPath.length === 0) {
        return ''
    }
    const lastSep = Math.max(inputPath.lastIndexOf('/'), inputPath.lastIndexOf('\\'))
    if (lastSep < 0) {
        return ''
    }
    if (lastSep === 0) {
        return inputPath[0]
    }
    // Preserve Windows drive root `C:\`
    if (lastSep === 2 && /^[A-Za-z]:/.test(inputPath)) {
        return inputPath.slice(0, 3)
    }
    return inputPath.slice(0, lastSep)
}

function matlabFullfile (parts: readonly string[]): string {
    const nonEmpty = parts.filter(p => p.length > 0)
    if (nonEmpty.length === 0) {
        return ''
    }
    return path.join(...nonEmpty)
}

function isPositionInsideAnyConditional (pos: Position, conditionalBlocks: readonly ConditionalBlockInfo[]): boolean {
    for (const block of conditionalBlocks) {
        if (isPositionWithinRange(pos, block.range)) {
            return true
        }
    }
    return false
}

function hasNestedMutationOfVar (parentScope: MatlabFunctionScopeInfo, varName: string): boolean {
    for (const nested of parentScope.functionScopes.values()) {
        const nestedScope = nested.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (nestedScope.inputArgs.has(varName) || nestedScope.outputArgs.has(varName) || nestedScope.globals.has(varName)) {
            continue
        }
        const vInfo = nestedScope.variables.get(varName)
        if (vInfo != null && vInfo.definitions.length > 0) {
            return true
        }
        if (hasNestedMutationOfVar(nestedScope, varName)) {
            return true
        }
    }
    return false
}

function extractSingleAssignmentRhsSpan (
    sourceIndex: SourceIndex,
    lhsRange: Range,
    scopeEndOffset: number
): TextSpan | null {
    const text = sourceIndex.text
    const lhsStart = sourceIndex.positionToOffset(lhsRange.start)
    const lhsEnd = sourceIndex.positionToOffset(lhsRange.end)

    // Verify LHS is a bare statement-level assignment `v = <rhs>` (not `[v, b] = ...`, `v(1) = ...`, `v.f = ...`)
    if (!isAtStatementStart(text, lhsStart)) {
        return null
    }
    const wsEq = skipWhitespaceAndContinuations(text, lhsEnd)
    if (wsEq.unterminatedContinuation || text[wsEq.offset] !== '=' || text[wsEq.offset + 1] === '=') {
        return null
    }

    const rhsStart = wsEq.offset + 1
    let i = rhsStart
    let depth = 0
    const limit = Math.min(text.length, scopeEndOffset)
    while (i < limit) {
        const ch = text[i]
        if (ch === '"') {
            i = Math.min(limit, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(limit, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === '%') {
            break
        }
        if (text.startsWith('...', i)) {
            i = Math.min(limit, skipLineComment(text, i + 3))
            if (i < limit && text[i] === '\n') {
                i += 1
            }
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            if (depth === 0) {
                break
            }
            depth -= 1
        } else if (depth === 0 && (ch === '\n' || ch === ';' || ch === ',')) {
            break
        }
        i += 1
    }

    return trimCodeSpan(text, rhsStart, i)
}

export interface PurePathEvalContext {
    readonly codeInfo: MatlabCodeInfo
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly importTable: ScopeImportTable
    readonly shadowedPathBuiltins?: ReadonlySet<string>
}

function isNameShadowedInPathEval (
    name: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex,
    evalCtx?: PurePathEvalContext
): boolean {
    if (evalCtx?.shadowedPathBuiltins?.has(name) === true) {
        return true
    }
    const checkScopeBindings = (s: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): boolean => {
        if (s.variables.has(name) || s.globals.has(name)) {
            return true
        }
        if (s instanceof MatlabFunctionScopeInfo) {
            if (
                s.inputArgs.has(name) ||
                s.outputArgs.has(name) ||
                s.functionScopes.has(name) ||
                parsePersistentDeclarations(sourceIndex, s).has(name)
            ) {
                return true
            }
        } else if (s.functionScopes.has(name)) {
            return true
        }
        return false
    }

    if (checkScopeBindings(scope)) {
        return true
    }
    if (evalCtx != null) {
        for (const parent of evalCtx.parentFunctionScopes) {
            if (checkScopeBindings(parent)) {
                return true
            }
        }
        if (evalCtx.codeInfo.globalScopeInfo.functionScopes.has(name)) {
            return true
        }
        const activeImports = evalCtx.importTable.getScopeImports()
        if (
            activeImports.isAmbiguous ||
            activeImports.exactByAlias.has(name) ||
            activeImports.wildcardPrefixes.length > 0
        ) {
            return true
        }
    }
    return false
}

/**
 * Bounded pure constant evaluator for MATLAB path expressions composing:
 * - single/double-quoted string/char literals
 * - `mfilename('fullpath')` / `mfilename("fullpath")`
 * - `fileparts(expr)`
 * - `fullfile(expr1, expr2, ...)`
 * - single-assignment unconditional local variables strictly preceding the use site
 *
 * Aborts cleanly to `null` on reassignment, control-flow divergence, parameter/global/persistent
 * variables, outer-scope shared variables, nested mutation, shadowed path builtins (variables,
 * local/nested functions, outer scopes, exact/wildcard/ambiguous imports), cycles, depth overflow,
 * or any non-pure call.
 */
export function evaluatePurePathExpression (
    sourceIndex: SourceIndex,
    exprSpan: TextSpan,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    fileFsPath: string,
    conditionalBlocks: readonly ConditionalBlockInfo[],
    useSiteOffset: number,
    depth: number = 0,
    visitingVars: ReadonlySet<string> = new Set(),
    referencedVarsOut?: Set<string>,
    evalCtx?: PurePathEvalContext
): string | null {
    if (depth > MAX_PURE_EVAL_DEPTH) {
        return null
    }
    const text = sourceIndex.text
    const trimmed = trimCodeSpan(text, exprSpan.startOffset, exprSpan.endOffset)
    if (trimmed == null) {
        return null
    }

    // 1. Strip redundant outer parentheses `(expr)`
    if (text[trimmed.startOffset] === '(') {
        const afterParen = skipBalancedDelimited(text, trimmed.startOffset)
        if (afterParen === trimmed.endOffset) {
            return evaluatePurePathExpression(
                sourceIndex,
                { startOffset: trimmed.startOffset + 1, endOffset: trimmed.endOffset - 1 },
                scope,
                fileFsPath,
                conditionalBlocks,
                useSiteOffset,
                depth + 1,
                visitingVars,
                referencedVarsOut,
                evalCtx
            )
        }
    }

    // 2. Literal string / char vector
    const lit = parseExactStringLiteralSpan(text, trimmed)
    if (lit != null) {
        return lit.value
    }

    // 3. Identifier or pure function call (`mfilename`, `fileparts`, `fullfile`)
    const ident = readIdentifierAt(text, trimmed.startOffset)
    if (ident == null) {
        return null
    }

    // Bare single-assignment local variable
    if (ident.endOffset === trimmed.endOffset) {
        const varName = ident.name
        if (visitingVars.has(varName)) {
            return null
        }
        if (evalCtx != null) {
            for (const parent of evalCtx.parentFunctionScopes) {
                if (
                    parent.variables.has(varName) ||
                    parent.globals.has(varName) ||
                    parent.inputArgs.has(varName) ||
                    parent.outputArgs.has(varName) ||
                    parsePersistentDeclarations(sourceIndex, parent).has(varName)
                ) {
                    return null
                }
            }
        }
        if (scope instanceof MatlabFunctionScopeInfo) {
            if (
                scope.inputArgs.has(varName) ||
                scope.outputArgs.has(varName) ||
                scope.globals.has(varName) ||
                parsePersistentDeclarations(sourceIndex, scope).has(varName) ||
                hasNestedMutationOfVar(scope, varName)
            ) {
                return null
            }
        } else {
            if (scope.globals.has(varName)) {
                return null
            }
        }
        const varInfo = scope.variables.get(varName)
        if (varInfo == null || varInfo.definitions.length !== 1) {
            return null
        }
        const def = varInfo.definitions[0]
        if (def.components.length !== 1 || def.components[0].name !== varName) {
            return null
        }
        const defOffset = sourceIndex.positionToOffset(def.range.start)
        if (defOffset >= useSiteOffset) {
            return null
        }
        if (isPositionInsideAnyConditional(def.range.start, conditionalBlocks)) {
            return null
        }
        const scopeEndOffset = scope instanceof MatlabFunctionScopeInfo
            ? sourceIndex.positionToOffset(scope.range.end)
            : text.length
        const rhsSpan = extractSingleAssignmentRhsSpan(sourceIndex, def.range, scopeEndOffset)
        if (rhsSpan == null) {
            return null
        }
        referencedVarsOut?.add(varName)
        const nextVisiting = new Set(visitingVars)
        nextVisiting.add(varName)
        return evaluatePurePathExpression(
            sourceIndex,
            rhsSpan,
            scope,
            fileFsPath,
            conditionalBlocks,
            defOffset,
            depth + 1,
            nextVisiting,
            referencedVarsOut,
            evalCtx
        )
    }

    // Function call `fnName(args...)`
    const ws = skipWhitespaceAndContinuations(text, ident.endOffset)
    if (ws.unterminatedContinuation || text[ws.offset] !== '(') {
        return null
    }
    const afterCall = skipBalancedDelimited(text, ws.offset)
    if (afterCall !== trimmed.endOffset) {
        return null
    }

    // Refuse if ANY visible variable, outer binding, local/nested function, or import can shadow the builtin
    if (isNameShadowedInPathEval(ident.name, scope, sourceIndex, evalCtx)) {
        return null
    }

    const { spans, hasEmpty } = splitTopLevelSpans(text, ws.offset + 1, afterCall - 1)
    if (hasEmpty) {
        return null
    }

    if (ident.name === 'mfilename') {
        if (spans.length !== 1) {
            return null
        }
        const argVal = evaluatePurePathExpression(
            sourceIndex, spans[0], scope, fileFsPath, conditionalBlocks, useSiteOffset, depth + 1, visitingVars, referencedVarsOut, evalCtx
        )
        if (argVal !== 'fullpath') {
            return null
        }
        if (fileFsPath.length === 0) {
            return null
        }
        // MATLAB mfilename('fullpath') omits the `.m` extension
        return fileFsPath.replace(/\.m$/i, '')
    }

    if (ident.name === 'fileparts') {
        if (spans.length !== 1) {
            return null
        }
        const argVal = evaluatePurePathExpression(
            sourceIndex, spans[0], scope, fileFsPath, conditionalBlocks, useSiteOffset, depth + 1, visitingVars, referencedVarsOut, evalCtx
        )
        if (argVal == null) {
            return null
        }
        return matlabFilepartsDir(argVal)
    }

    if (ident.name === 'fullfile') {
        if (spans.length === 0) {
            return null
        }
        const evaluated: string[] = []
        for (const s of spans) {
            const val = evaluatePurePathExpression(
                sourceIndex, s, scope, fileFsPath, conditionalBlocks, useSiteOffset, depth + 1, visitingVars, referencedVarsOut, evalCtx
            )
            if (val == null) {
                return null
            }
            evaluated.push(val)
        }
        return matlabFullfile(evaluated)
    }

    return null
}

// ============================================================================
// Pass 5: Dynamic Dispatch & Path-Mutation File Analysis
// ============================================================================

export interface EvalDispatchCall {
    readonly kind: 'eval' | 'evalin' | 'evalc' | 'assignin'
    readonly range: Range
    readonly expression: string
    readonly scopeKey: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly targetsCallerOrDynamicWorkspace: boolean
}

export interface RunDispatchCall {
    readonly range: Range
    readonly argRange: Range
    readonly expression: string
    readonly scopeKey: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly resolvedPath: string | null
    readonly isAbsolutePath: boolean
    readonly referencedVars: ReadonlySet<string>
    readonly unresolvedReason?: string
}

export interface PathMutationCallAddpathResolved {
    readonly kind: 'addpath'
    readonly range: Range
    readonly expression: string
    readonly scopeKey: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly resolved: true
    readonly mode: 'begin' | 'end'
    readonly dirs: readonly string[]
    readonly referencedVars: ReadonlySet<string>
}

export type PathMutationCall =
    | {
        readonly kind: 'rmpath' | 'mutating_path'
        readonly range: Range
        readonly expression: string
        readonly scopeKey: string
        readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
        readonly reason: string
    }
    | PathMutationCallAddpathResolved
    | {
        readonly kind: 'addpath'
        readonly range: Range
        readonly expression: string
        readonly scopeKey: string
        readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
        readonly resolved: false
        readonly reason: string
    }

export interface StringDispatchTarget {
    readonly targetName: string
    readonly components: readonly NamedRange[]
    readonly testMethodName?: string
    readonly testMethodRange?: Range
    readonly fullRange: Range
}

export interface StringDispatchCall {
    readonly kind: 'feval' | 'str2func' | 'runtests' | 'builtin' | 'handle'
    readonly range: Range
    readonly expression: string
    readonly scopeKey: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly importTable: ScopeImportTable
    readonly literalTargets: readonly StringDispatchTarget[]
    readonly isUnresolved: boolean
    readonly unresolvedReason?: string
}

export interface CdDispatchCall {
    readonly range: Range
    readonly expression: string
    readonly scopeKey: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
}

export interface FileDynamicDispatchAnalysis {
    readonly evalCalls: readonly EvalDispatchCall[]
    readonly runCalls: readonly RunDispatchCall[]
    readonly pathMutations: readonly PathMutationCall[]
    readonly stringDispatchCalls: readonly StringDispatchCall[]
    readonly cdCalls: readonly CdDispatchCall[]
    readonly hasGlobalScriptClearOrLoad: boolean
    readonly scopesWithCd: ReadonlySet<string>
    readonly hasFunctionTestPrimitive: boolean
    readonly hasUnresolvedFunctionTestDispatch: boolean
}

function isCallLocallyShadowed (
    name: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[],
    codeInfo: MatlabCodeInfo,
    importTable?: ScopeImportTable
): boolean {
    if (scope instanceof MatlabFunctionScopeInfo) {
        const chain = [...parentFunctionScopes, scope]
        for (let idx = chain.length - 1; idx >= 0; idx--) {
            if (chain[idx].functionScopes.has(name)) {
                return true
            }
        }
    }
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (globalFn?.functionScopeInfo != null) {
        return true
    }
    if (importTable != null) {
        const scopeImports = importTable.getScopeImports()
        if (!scopeImports.isAmbiguous && scopeImports.exactByAlias.has(name)) {
            return true
        }
    }
    return false
}

function parseRuntestsLiteralSpan (
    sourceIndex: SourceIndex,
    span: TextSpan,
    targets: StringDispatchTarget[]
): boolean {
    const text = sourceIndex.text
    const trimmed = trimCodeSpan(text, span.startOffset, span.endOffset)
    if (trimmed == null) {
        return false
    }

    // Single string/char literal
    const lit = parseExactStringLiteralSpan(text, trimmed)
    if (lit != null) {
        if (lit.hasEscapedQuotes) {
            return false
        }
        const m = RUNTESTS_TARGET_RE.exec(lit.value)
        if (m == null) {
            return false
        }
        const baseName = m[1]
        const methodName = m[2]
        const components = buildDottedComponentsFromSpan(sourceIndex, baseName, lit.innerStartOffset)
        let testMethodRange: Range | undefined
        if (methodName != null) {
            const slashIdx = lit.value.indexOf('/')
            const methodStart = lit.innerStartOffset + slashIdx + 1
            testMethodRange = sourceIndex.rangeFromOffsets(methodStart, methodStart + methodName.length)
        }
        targets.push({
            targetName: baseName,
            components,
            testMethodName: methodName,
            testMethodRange,
            fullRange: sourceIndex.rangeFromOffsets(trimmed.startOffset, trimmed.endOffset)
        })
        return true
    }

    // Cell array `{'TestA', 'TestB'}` or string array `["TestA", "TestB"]`
    const openCh = text[trimmed.startOffset]
    const closeCh = text[trimmed.endOffset - 1]
    if ((openCh === '{' && closeCh === '}') || (openCh === '[' && closeCh === ']')) {
        const { spans, hasEmpty } = splitTopLevelSpans(text, trimmed.startOffset + 1, trimmed.endOffset - 1, ';,')
        if (hasEmpty || spans.length === 0) {
            return false
        }
        for (const elem of spans) {
            if (!parseRuntestsLiteralSpan(sourceIndex, elem, targets)) {
                return false
            }
        }
        return true
    }

    return false
}

/**
 * Pass 5 analyzer across all owned scopes of a MATLAB file:
 * - `eval`, `evalin`, `evalc`, `assignin` (with `'caller'`/dynamic workspace classification)
 * - `run(...)` / `run ...` (with bounded pure path evaluation)
 * - `addpath`, `rmpath`, mutating `path(...)` (ignoring read-only `path` / `path()`)
 * - `feval`, `str2func`, `runtests` (distinguishing literal matches from dynamic calls)
 */
export function analyzeFileDynamicDispatch (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    fileFsPath: string,
    ownedScopes: ReadonlyArray<{
        scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
        scopeKey: string
        importTable: ScopeImportTable
        parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    }>,
    shadowedPathBuiltins?: ReadonlySet<string>
): FileDynamicDispatchAnalysis {
    if (sourceIndex == null) {
        return {
            evalCalls: [],
            runCalls: [],
            pathMutations: [],
            stringDispatchCalls: [],
            cdCalls: [],
            hasGlobalScriptClearOrLoad: false,
            scopesWithCd: new Set(),
            hasFunctionTestPrimitive: false,
            hasUnresolvedFunctionTestDispatch: false
        }
    }

    const text = sourceIndex.text
    const evalCalls: EvalDispatchCall[] = []
    const runCalls: RunDispatchCall[] = []
    const pathMutations: PathMutationCall[] = []
    const stringDispatchCalls: StringDispatchCall[] = []
    const cdCalls: CdDispatchCall[] = []
    let hasGlobalScriptClearOrLoad = false
    const scopesWithCd = new Set<string>()
    let hasFunctionTestPrimitive = false
    let hasUnresolvedFunctionTestDispatch = false

    const handleSensitiveIndirectTarget = (
        dispatchKind: 'feval' | 'str2func' | 'builtin' | 'handle',
        targetName: string,
        callRange: Range,
        exprText: string,
        ctx: {
            scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
            scopeKey: string
            importTable: ScopeImportTable
        }
    ): boolean => {
        if (FUNCTION_TEST_BUILTINS.has(targetName)) {
            hasFunctionTestPrimitive = true
            return true
        }
        if (DYNAMIC_EXECUTION_BUILTINS.has(targetName)) {
            const execKind = targetName as 'eval' | 'evalin' | 'evalc' | 'assignin'
            evalCalls.push({
                kind: execKind,
                range: callRange,
                expression: exprText,
                scopeKey: ctx.scopeKey,
                scope: ctx.scope,
                targetsCallerOrDynamicWorkspace: CALLER_CAPABLE_DISPATCH_BUILTINS.has(targetName)
            })
            stringDispatchCalls.push({
                kind: dispatchKind,
                range: callRange,
                expression: exprText,
                scopeKey: ctx.scopeKey,
                scope: ctx.scope,
                importTable: ctx.importTable,
                literalTargets: [],
                isUnresolved: true,
                unresolvedReason: `Indirect ${dispatchKind} targeting "${targetName}" cannot be statically verified.`
            })
            hasUnresolvedFunctionTestDispatch = true
            return true
        }
        if (DYNAMIC_CONTROL_OR_PATH_BUILTINS.has(targetName)) {
            if (ctx.scope instanceof MatlabGlobalScopeInfo && (targetName === 'clear' || targetName === 'load' || targetName === 'run')) {
                hasGlobalScriptClearOrLoad = true
            }
            if (targetName === 'cd') {
                scopesWithCd.add(ctx.scopeKey)
            }
            if (targetName === 'run') {
                runCalls.push({
                    range: callRange,
                    argRange: callRange,
                    expression: exprText,
                    scopeKey: ctx.scopeKey,
                    scope: ctx.scope,
                    resolvedPath: null,
                    isAbsolutePath: false,
                    referencedVars: new Set(),
                    unresolvedReason: `Indirect ${dispatchKind} targeting "run" cannot be statically verified.`
                })
            }
            evalCalls.push({
                kind: 'eval',
                range: callRange,
                expression: exprText,
                scopeKey: ctx.scopeKey,
                scope: ctx.scope,
                targetsCallerOrDynamicWorkspace: CALLER_CAPABLE_DISPATCH_BUILTINS.has(targetName)
            })
            stringDispatchCalls.push({
                kind: dispatchKind,
                range: callRange,
                expression: exprText,
                scopeKey: ctx.scopeKey,
                scope: ctx.scope,
                importTable: ctx.importTable,
                literalTargets: [],
                isUnresolved: true,
                unresolvedReason: `Indirect ${dispatchKind} targeting "${targetName}" cannot be statically verified.`
            })
            if (targetName === 'feval' || targetName === 'str2func' || targetName === 'builtin' || targetName === 'run') {
                hasUnresolvedFunctionTestDispatch = true
            }
            return true
        }
        return false
    }

    for (const ctx of ownedScopes) {
        const pathEvalCtx: PurePathEvalContext = {
            codeInfo,
            parentFunctionScopes: ctx.parentFunctionScopes,
            importTable: ctx.importTable,
            shadowedPathBuiltins
        }
        const handledDirectFevalHandleAtOffsets = new Set<number>()
        const deferredEscapedHandles: Array<{ fnName: string, atOffset: number, refEndOffset: number }> = []
        for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
            for (const ref of refInfo.references) {
                if (ref.components.length !== 1) {
                    continue
                }
                const fnName = ref.components[0].name
                if (isCallLocallyShadowed(fnName, ctx.scope, ctx.parentFunctionScopes, codeInfo, ctx.importTable)) {
                    continue
                }

                if (FUNCTION_TEST_BUILTINS.has(fnName)) {
                    hasFunctionTestPrimitive = true
                    continue
                }

                const refStartOffset = sourceIndex.positionToOffset(ref.components[0].range.start)
                const refEndOffset = sourceIndex.positionToOffset(ref.components[0].range.end)

                // Defer escaped named handles until after direct `feval(@target, ...)` calls in
                // this scope are analyzed so a direct `feval(@run, ...)` handle is never lowered twice.
                const atOffset = sourceIndex.findPrecedingAtSignOffset(ref.components[0].range)
                if (atOffset != null) {
                    deferredEscapedHandles.push({ fnName, atOffset, refEndOffset })
                    continue
                }

                if (fnName === 'cd') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    const mutatesCwd =
                        args.kind === 'malformed' ||
                        (args.kind === 'functional' && (args.spans.length > 0 || args.hasEmpty)) ||
                        (args.kind === 'command' && args.tokens.length > 0)
                    if (mutatesCwd) {
                        scopesWithCd.add(ctx.scopeKey)
                        const argSpans: readonly TextSpan[] = args.kind === 'functional'
                            ? args.spans
                            : (args.kind === 'command' ? args.tokens : [])
                        const endOffset = args.kind === 'functional'
                            ? args.closeOffset
                            : (argSpans.length > 0 ? argSpans[argSpans.length - 1].endOffset : refEndOffset)
                        cdCalls.push({
                            range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                            expression: text.slice(refStartOffset, endOffset),
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope
                        })
                    }
                    continue
                }

                if (ctx.scope instanceof MatlabGlobalScopeInfo && (fnName === 'clear' || fnName === 'load')) {
                    hasGlobalScriptClearOrLoad = true
                    continue
                }

                // 1. eval / evalin / evalc / assignin
                if (fnName === 'eval' || fnName === 'evalin' || fnName === 'evalc' || fnName === 'assignin') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    let targetsCallerOrDynamicWorkspace = false
                    if (fnName === 'evalin' || fnName === 'assignin') {
                        if (args.kind === 'functional' && args.spans.length >= 1) {
                            const wsLit = parseExactStringLiteralSpan(text, args.spans[0])
                            targetsCallerOrDynamicWorkspace = wsLit == null || wsLit.value !== 'base'
                        } else if (args.kind === 'command' && args.tokens.length >= 1) {
                            const tok = args.tokens[0]
                            const wsLit = parseExactStringLiteralSpan(text, tok)
                            const rawWs = wsLit != null ? wsLit.value : text.slice(tok.startOffset, tok.endOffset)
                            targetsCallerOrDynamicWorkspace = rawWs !== 'base'
                        } else {
                            targetsCallerOrDynamicWorkspace = true
                        }
                    }
                    const endOffset = args.kind === 'functional' ? args.closeOffset : refEndOffset
                    if (fnName === 'eval' || fnName === 'evalin' || fnName === 'evalc') {
                        hasUnresolvedFunctionTestDispatch = true
                    }
                    evalCalls.push({
                        kind: fnName,
                        range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                        expression: text.slice(refStartOffset, endOffset),
                        scopeKey: ctx.scopeKey,
                        scope: ctx.scope,
                        targetsCallerOrDynamicWorkspace
                    })
                    continue
                }

                // 2. run(...) / run scriptName
                if (fnName === 'run') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    if (args.kind === 'none') {
                        continue
                    }
                    if (args.kind === 'malformed') {
                        runCalls.push({
                            range: ref.range,
                            argRange: ref.range,
                            expression: fnName,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolvedPath: null,
                            isAbsolutePath: false,
                            referencedVars: new Set(),
                            unresolvedReason: `Malformed run call: ${args.reason}`
                        })
                        continue
                    }
                    if (args.kind === 'command') {
                        if (args.tokens.length !== 1) {
                            runCalls.push({
                                range: ref.range,
                                argRange: ref.range,
                                expression: fnName,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                resolvedPath: null,
                                isAbsolutePath: false,
                                referencedVars: new Set(),
                                unresolvedReason: `Command-syntax run with ${args.tokens.length} arguments cannot be statically resolved.`
                            })
                            continue
                        }
                        const tok = args.tokens[0]
                        const quoted = parseExactStringLiteralSpan(text, tok)
                        const val = quoted != null ? quoted.value : text.slice(tok.startOffset, tok.endOffset)
                        runCalls.push({
                            range: sourceIndex.rangeFromOffsets(refStartOffset, tok.endOffset),
                            argRange: sourceIndex.rangeFromOffsets(tok.startOffset, tok.endOffset),
                            expression: text.slice(refStartOffset, tok.endOffset),
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolvedPath: val,
                            isAbsolutePath: path.isAbsolute(val),
                            referencedVars: new Set()
                        })
                        continue
                    }
                    if (args.hasEmpty || args.spans.length !== 1) {
                        runCalls.push({
                            range: sourceIndex.rangeFromOffsets(refStartOffset, args.closeOffset),
                            argRange: sourceIndex.rangeFromOffsets(refStartOffset, args.closeOffset),
                            expression: text.slice(refStartOffset, args.closeOffset),
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolvedPath: null,
                            isAbsolutePath: false,
                            referencedVars: new Set(),
                            unresolvedReason: 'run(...) call does not have a single argument.'
                        })
                        continue
                    }
                    const argSpan = args.spans[0]
                    const runReferencedVars = new Set<string>()
                    const evaluated = evaluatePurePathExpression(
                        sourceIndex,
                        argSpan,
                        ctx.scope,
                        fileFsPath,
                        codeInfo.conditionalBlocks,
                        refStartOffset,
                        0,
                        new Set(),
                        runReferencedVars,
                        pathEvalCtx
                    )
                    runCalls.push({
                        range: sourceIndex.rangeFromOffsets(refStartOffset, args.closeOffset),
                        argRange: sourceIndex.rangeFromOffsets(argSpan.startOffset, argSpan.endOffset),
                        expression: text.slice(refStartOffset, args.closeOffset),
                        scopeKey: ctx.scopeKey,
                        scope: ctx.scope,
                        resolvedPath: evaluated,
                        isAbsolutePath: evaluated != null && path.isAbsolute(evaluated),
                        referencedVars: runReferencedVars,
                        unresolvedReason: evaluated == null
                            ? `Dynamic run(${text.slice(argSpan.startOffset, argSpan.endOffset)}) cannot be statically resolved to an indexed script.`
                            : undefined
                    })
                    continue
                }

                // 3. rmpath
                if (fnName === 'rmpath') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    const endOffset = args.kind === 'functional' ? args.closeOffset : refEndOffset
                    pathMutations.push({
                        kind: 'rmpath',
                        range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                        expression: text.slice(refStartOffset, endOffset),
                        scopeKey: ctx.scopeKey,
                        scope: ctx.scope,
                        reason: 'rmpath mutates the MATLAB search path at runtime and cannot be statically verified.'
                    })
                    continue
                }

                // 4. mutating path(...) vs read-only path / path()
                if (fnName === 'path') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    if (args.kind === 'none') {
                        continue
                    }
                    if (args.kind === 'functional' && args.spans.length === 0 && !args.hasEmpty) {
                        // Read-only `path()` query
                        continue
                    }
                    const endOffset = args.kind === 'functional' ? args.closeOffset : refEndOffset
                    pathMutations.push({
                        kind: 'mutating_path',
                        range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                        expression: text.slice(refStartOffset, endOffset),
                        scopeKey: ctx.scopeKey,
                        scope: ctx.scope,
                        reason: 'Mutating path(...) call changes the MATLAB search path at runtime and cannot be statically verified.'
                    })
                    continue
                }

                // 5. addpath(...) / addpath ...
                if (fnName === 'addpath') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    if (args.kind === 'none') {
                        continue
                    }
                    if (args.kind === 'malformed') {
                        pathMutations.push({
                            kind: 'addpath',
                            range: ref.range,
                            expression: fnName,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolved: false,
                            reason: `Malformed addpath call: ${args.reason}`
                        })
                        continue
                    }
                    const argSpans: readonly TextSpan[] = args.kind === 'functional' ? args.spans : args.tokens
                    const endOffset = args.kind === 'functional'
                        ? args.closeOffset
                        : (argSpans.length > 0 ? argSpans[argSpans.length - 1].endOffset : refEndOffset)
                    const exprText = text.slice(refStartOffset, endOffset)
                    if ((args.kind === 'functional' && args.hasEmpty) || argSpans.length === 0) {
                        pathMutations.push({
                            kind: 'addpath',
                            range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolved: false,
                            reason: 'addpath call has missing or empty arguments.'
                        })
                        continue
                    }

                    let mode: 'begin' | 'end' = 'begin'
                    let sawBegin = false
                    let sawEnd = false
                    const resolvedDirs: string[] = []
                    const referencedVars = new Set<string>()
                    let unresolvedReason: string | undefined

                    for (const span of argSpans) {
                        let val: string | null
                        if (args.kind === 'command') {
                            const quoted = parseExactStringLiteralSpan(text, span)
                            val = quoted != null ? quoted.value : text.slice(span.startOffset, span.endOffset)
                        } else {
                            val = evaluatePurePathExpression(
                                sourceIndex,
                                span,
                                ctx.scope,
                                fileFsPath,
                                codeInfo.conditionalBlocks,
                                refStartOffset,
                                0,
                                new Set(),
                                referencedVars,
                                pathEvalCtx
                            )
                        }
                        if (val == null) {
                            unresolvedReason = `Dynamic addpath argument "${text.slice(span.startOffset, span.endOffset)}" cannot be statically evaluated.`
                            break
                        }
                        const lower = val.toLowerCase()
                        if (lower === '-begin' || lower === '-0' || val === '0') {
                            sawBegin = true
                            mode = 'begin'
                            continue
                        }
                        if (lower === '-end' || lower === '-1' || val === '1') {
                            sawEnd = true
                            mode = 'end'
                            continue
                        }
                        if (lower === '-frozen') {
                            continue
                        }
                        if (val.startsWith('-')) {
                            unresolvedReason = `Unrecognized addpath option "${val}" cannot be statically verified.`
                            break
                        }
                        for (const seg of val.split(path.delimiter)) {
                            const trimmedSeg = seg.trim()
                            if (trimmedSeg.length > 0) {
                                if (!path.isAbsolute(trimmedSeg)) {
                                    unresolvedReason = `Relative addpath directory "${trimmedSeg}" depends on runtime MATLAB current working directory and cannot be statically verified.`
                                    break
                                }
                                resolvedDirs.push(normalizeFileSystemPath(trimmedSeg))
                            }
                        }
                        if (unresolvedReason != null) {
                            break
                        }
                    }

                    if (sawBegin && sawEnd) {
                        unresolvedReason = 'Conflicting -begin and -end options in addpath.'
                    } else if (unresolvedReason == null && resolvedDirs.length === 0) {
                        unresolvedReason = 'addpath call produced no resolved directories.'
                    }

                    if (unresolvedReason != null) {
                        pathMutations.push({
                            kind: 'addpath',
                            range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolved: false,
                            reason: unresolvedReason
                        })
                    } else {
                        pathMutations.push({
                            kind: 'addpath',
                            range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            resolved: true,
                            mode,
                            dirs: resolvedDirs,
                            referencedVars
                        })
                    }
                    continue
                }

                // 6. feval / str2func / runtests / builtin
                if (fnName === 'feval' || fnName === 'str2func' || fnName === 'runtests' || fnName === 'builtin') {
                    const args = readCallArguments(text, refStartOffset, refEndOffset)
                    if (args.kind === 'none') {
                        if (fnName === 'runtests' && isAtStatementStart(text, refStartOffset)) {
                            stringDispatchCalls.push({
                                kind: 'runtests',
                                range: ref.range,
                                expression: fnName,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [],
                                isUnresolved: true,
                                unresolvedReason: 'Zero-argument runtests discovers tests dynamically.'
                            })
                        }
                        continue
                    }
                    if (args.kind === 'malformed') {
                        if (fnName === 'builtin' || fnName === 'feval' || fnName === 'str2func') {
                            hasUnresolvedFunctionTestDispatch = true
                        }
                        if (fnName === 'builtin') {
                            evalCalls.push({
                                kind: 'eval',
                                range: ref.range,
                                expression: fnName,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                targetsCallerOrDynamicWorkspace: true
                            })
                        }
                        stringDispatchCalls.push({
                            kind: fnName,
                            range: ref.range,
                            expression: fnName,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            importTable: ctx.importTable,
                            literalTargets: [],
                            isUnresolved: true,
                            unresolvedReason: `Malformed ${fnName} call: ${args.reason}`
                        })
                        continue
                    }

                    const argSpans: readonly TextSpan[] = args.kind === 'functional' ? args.spans : args.tokens
                    const endOffset = args.kind === 'functional'
                        ? args.closeOffset
                        : (argSpans.length > 0 ? argSpans[argSpans.length - 1].endOffset : refEndOffset)
                    const callRange = sourceIndex.rangeFromOffsets(refStartOffset, endOffset)
                    const exprText = text.slice(refStartOffset, endOffset)

                    if (fnName === 'builtin') {
                        if ((args.kind === 'functional' && args.hasEmpty) || argSpans.length === 0) {
                            hasUnresolvedFunctionTestDispatch = true
                            evalCalls.push({
                                kind: 'eval',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                targetsCallerOrDynamicWorkspace: true
                            })
                            stringDispatchCalls.push({
                                kind: 'builtin',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [],
                                isUnresolved: true,
                                unresolvedReason: 'builtin call has missing target argument.'
                            })
                            continue
                        }
                        const firstArg = argSpans[0]
                        const firstText = text.slice(firstArg.startOffset, firstArg.endOffset)
                        const lit = parseExactStringLiteralSpan(text, firstArg)
                        const val = args.kind === 'command'
                            ? (lit != null ? lit.value : firstText)
                            : (lit != null ? lit.value : null)
                        if (val != null && lit?.hasEscapedQuotes !== true && DOTTED_IDENT_RE.test(val)) {
                            // Handle sensitive builtins (`eval`, `assignin`, `run`, `cd`, `addpath`,
                            // `functiontests`, `localfunctions`, etc.). Ordinary non-sensitive
                            // `builtin('foo', ...)` bypasses user-defined workspace overloads in MATLAB,
                            // so it must NOT emit a false workspace reference to user-defined `foo.m`.
                            handleSensitiveIndirectTarget('builtin', val, callRange, exprText, ctx)
                            continue
                        }
                        hasUnresolvedFunctionTestDispatch = true
                        evalCalls.push({
                            kind: 'eval',
                            range: callRange,
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            targetsCallerOrDynamicWorkspace: true
                        })
                        stringDispatchCalls.push({
                            kind: 'builtin',
                            range: callRange,
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            importTable: ctx.importTable,
                            literalTargets: [],
                            isUnresolved: true,
                            unresolvedReason: `Dynamic builtin(${firstText}, ...) dispatch cannot be statically resolved.`
                        })
                        continue
                    }

                    if (fnName === 'feval') {
                        if ((args.kind === 'functional' && args.hasEmpty) || argSpans.length === 0) {
                            hasUnresolvedFunctionTestDispatch = true
                            stringDispatchCalls.push({
                                kind: 'feval',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [],
                                isUnresolved: true,
                                unresolvedReason: 'feval call has missing target argument.'
                            })
                            continue
                        }
                        const firstArg = argSpans[0]
                        const firstText = text.slice(firstArg.startOffset, firstArg.endOffset)
                        // Direct handle literal `@foo` / `@pkg.foo` / `@ ... % comment\n run` / `@(x) ...` is
                        // already handled by AST passes, EXCEPT unshadowed sensitive dynamic/path/test handles
                        // such as `feval(@run, ...)`, `feval(@ ... % comment\n run, ...)`, or `feval(@addpath, ...)`.
                        if (args.kind === 'functional') {
                            const parsedHandle = extractNamedHandleWithAtOffset(text, firstArg.startOffset, firstArg.endOffset)
                            if (parsedHandle != null) {
                                handledDirectFevalHandleAtOffsets.add(parsedHandle.atOffset)
                                const isShadowed = !parsedHandle.target.includes('.') &&
                                    isCallLocallyShadowed(parsedHandle.target, ctx.scope, ctx.parentFunctionScopes, codeInfo, ctx.importTable)
                                if (!isShadowed) {
                                    handleSensitiveIndirectTarget('feval', parsedHandle.target, callRange, exprText, ctx)
                                }
                                continue
                            }
                            if (isAnonymousHandleSpan(text, firstArg.startOffset, firstArg.endOffset)) {
                                continue
                            }
                        }
                        const lit = parseExactStringLiteralSpan(text, firstArg)
                        if (args.kind === 'command') {
                            const val = lit != null ? lit.value : firstText
                            const innerStart = lit != null ? lit.innerStartOffset : firstArg.startOffset
                            if (lit?.hasEscapedQuotes !== true && DOTTED_IDENT_RE.test(val)) {
                                if (handleSensitiveIndirectTarget('feval', val, callRange, exprText, ctx)) {
                                    continue
                                }
                                stringDispatchCalls.push({
                                    kind: 'feval',
                                    range: callRange,
                                    expression: exprText,
                                    scopeKey: ctx.scopeKey,
                                    scope: ctx.scope,
                                    importTable: ctx.importTable,
                                    literalTargets: [{
                                        targetName: val,
                                        components: buildDottedComponentsFromSpan(sourceIndex, val, innerStart),
                                        fullRange: sourceIndex.rangeFromOffsets(firstArg.startOffset, firstArg.endOffset)
                                    }],
                                    isUnresolved: false
                                })
                                continue
                            }
                        } else if (lit != null && !lit.hasEscapedQuotes && DOTTED_IDENT_RE.test(lit.value)) {
                            if (handleSensitiveIndirectTarget('feval', lit.value, callRange, exprText, ctx)) {
                                continue
                            }
                            stringDispatchCalls.push({
                                kind: 'feval',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [{
                                    targetName: lit.value,
                                    components: buildDottedComponentsFromSpan(sourceIndex, lit.value, lit.innerStartOffset),
                                    fullRange: sourceIndex.rangeFromOffsets(firstArg.startOffset, firstArg.endOffset)
                                }],
                                isUnresolved: false
                            })
                            continue
                        }
                        hasUnresolvedFunctionTestDispatch = true
                        stringDispatchCalls.push({
                            kind: 'feval',
                            range: callRange,
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            importTable: ctx.importTable,
                            literalTargets: [],
                            isUnresolved: true,
                            unresolvedReason: `Dynamic feval(${firstText}, ...) dispatch cannot be statically resolved.`
                        })
                        continue
                    }

                    if (fnName === 'str2func') {
                        if ((args.kind === 'functional' && args.hasEmpty) || argSpans.length !== 1) {
                            hasUnresolvedFunctionTestDispatch = true
                            stringDispatchCalls.push({
                                kind: 'str2func',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [],
                                isUnresolved: true,
                                unresolvedReason: 'str2func call does not have a single literal target argument.'
                            })
                            continue
                        }
                        const firstArg = argSpans[0]
                        const firstText = text.slice(firstArg.startOffset, firstArg.endOffset)
                        const lit = parseExactStringLiteralSpan(text, firstArg)
                        const val = args.kind === 'command'
                            ? (lit != null ? lit.value : firstText)
                            : (lit != null ? lit.value : null)
                        const innerStart = lit != null ? lit.innerStartOffset : firstArg.startOffset

                        if (val != null && lit?.hasEscapedQuotes !== true && DOTTED_IDENT_RE.test(val)) {
                            if (handleSensitiveIndirectTarget('str2func', val, callRange, exprText, ctx)) {
                                continue
                            }
                            stringDispatchCalls.push({
                                kind: 'str2func',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [{
                                    targetName: val,
                                    components: buildDottedComponentsFromSpan(sourceIndex, val, innerStart),
                                    fullRange: sourceIndex.rangeFromOffsets(firstArg.startOffset, firstArg.endOffset)
                                }],
                                isUnresolved: false
                            })
                        } else {
                            hasUnresolvedFunctionTestDispatch = true
                            stringDispatchCalls.push({
                                kind: 'str2func',
                                range: callRange,
                                expression: exprText,
                                scopeKey: ctx.scopeKey,
                                scope: ctx.scope,
                                importTable: ctx.importTable,
                                literalTargets: [],
                                isUnresolved: true,
                                unresolvedReason: `Dynamic str2func(${firstText}) cannot be statically resolved.`
                            })
                        }
                        continue
                    }

                    // runtests
                    if ((args.kind === 'functional' && args.hasEmpty) || argSpans.length === 0) {
                        stringDispatchCalls.push({
                            kind: 'runtests',
                            range: callRange,
                            expression: exprText,
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope,
                            importTable: ctx.importTable,
                            literalTargets: [],
                            isUnresolved: true,
                            unresolvedReason: 'Zero-argument runtests() discovers tests dynamically.'
                        })
                        continue
                    }
                    const targets: StringDispatchTarget[] = []
                    let allParsed = true
                    if (args.kind === 'command') {
                        for (const tok of argSpans) {
                            const lit = parseExactStringLiteralSpan(text, tok)
                            const raw = lit != null ? lit.value : text.slice(tok.startOffset, tok.endOffset)
                            const innerStart = lit != null ? lit.innerStartOffset : tok.startOffset
                            const m = lit?.hasEscapedQuotes !== true ? RUNTESTS_TARGET_RE.exec(raw) : null
                            if (m == null) {
                                allParsed = false
                                break
                            }
                            const baseName = m[1]
                            const methodName = m[2]
                            let testMethodRange: Range | undefined
                            if (methodName != null) {
                                const slashIdx = raw.indexOf('/')
                                const mStart = innerStart + slashIdx + 1
                                testMethodRange = sourceIndex.rangeFromOffsets(mStart, mStart + methodName.length)
                            }
                            targets.push({
                                targetName: baseName,
                                components: buildDottedComponentsFromSpan(sourceIndex, baseName, innerStart),
                                testMethodName: methodName,
                                testMethodRange,
                                fullRange: sourceIndex.rangeFromOffsets(tok.startOffset, tok.endOffset)
                            })
                        }
                    } else {
                        // Functional `runtests(tests)` — only deterministic when single literal test-name(s) arg
                        if (argSpans.length === 1) {
                            allParsed = parseRuntestsLiteralSpan(sourceIndex, argSpans[0], targets)
                        } else {
                            allParsed = false
                        }
                    }

                    stringDispatchCalls.push({
                        kind: 'runtests',
                        range: callRange,
                        expression: exprText,
                        scopeKey: ctx.scopeKey,
                        scope: ctx.scope,
                        importTable: ctx.importTable,
                        literalTargets: targets,
                        isUnresolved: !allParsed,
                        unresolvedReason: !allParsed
                            ? `Dynamic or directory-based ${exprText} cannot be statically resolved to explicit test symbols.`
                            : undefined
                    })
                }
            }
        }
        for (const escaped of deferredEscapedHandles) {
            if (
                handledDirectFevalHandleAtOffsets.has(escaped.atOffset) ||
                isCallLocallyShadowed(escaped.fnName, ctx.scope, ctx.parentFunctionScopes, codeInfo, ctx.importTable)
            ) {
                continue
            }
            const atRange = sourceIndex.rangeFromOffsets(escaped.atOffset, escaped.refEndOffset)
            const handleExpr = text.slice(escaped.atOffset, escaped.refEndOffset)
            handleSensitiveIndirectTarget('handle', escaped.fnName, atRange, handleExpr, ctx)
        }
    }

    return {
        evalCalls,
        runCalls,
        pathMutations,
        stringDispatchCalls,
        cdCalls,
        hasGlobalScriptClearOrLoad,
        scopesWithCd,
        hasFunctionTestPrimitive,
        hasUnresolvedFunctionTestDispatch
    }
}

// ============================================================================
// Pass 5: Exact Before/After Path-Order & Zero-Collision Reordering Verifier
// ============================================================================

interface FolderSymbolInventory {
    readonly nonPackageSymbols: ReadonlySet<string>
    readonly packageNames: ReadonlySet<string>
    readonly qualifiedPackageMembers: ReadonlySet<string>
}

function normalizePathCompareKey (dirPath: string): string {
    const normalized = normalizeFileSystemPath(dirPath)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function collectFolderSymbolInventory (
    rootDir: string,
    inventoryCache: Map<string, FolderSymbolInventory | null>
): Promise<FolderSymbolInventory | null> {
    const key = normalizePathCompareKey(rootDir)
    if (inventoryCache.has(key)) {
        return inventoryCache.get(key) ?? null
    }

    const nonPackageSymbols = new Set<string>()
    const packageNames = new Set<string>()
    const qualifiedPackageMembers = new Set<string>()
    let entryCount = 0

    const scanDir = async (dirPath: string, pkgPrefix: string): Promise<boolean> => {
        let entries
        try {
            entries = await fs.readdir(dirPath, { withFileTypes: true })
        } catch {
            return false
        }
        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_DIR_SCAN_ENTRIES) {
                return false
            }
            if (entry.isSymbolicLink()) {
                return false
            }
            const name = entry.name
            if (entry.isDirectory()) {
                if (name.startsWith('+')) {
                    const pkgSegment = name.slice(1).toLowerCase()
                    if (pkgSegment.length === 0) {
                        continue
                    }
                    const fullPkg = pkgPrefix.length > 0 ? `${pkgPrefix}.${pkgSegment}` : pkgSegment
                    packageNames.add(fullPkg)
                    const ok = await scanDir(path.join(dirPath, name), fullPkg)
                    if (!ok) {
                        return false
                    }
                } else if (name.startsWith('@')) {
                    const className = name.slice(1).toLowerCase()
                    if (className.length === 0) {
                        continue
                    }
                    if (pkgPrefix.length > 0) {
                        qualifiedPackageMembers.add(`${pkgPrefix}.${className}`)
                    } else {
                        nonPackageSymbols.add(className)
                    }
                }
                // `private/` and ordinary subdirectories are not directly on MATLAB's top-level namespace
            } else if (entry.isFile()) {
                const ext = path.extname(name).toLowerCase()
                if (CODE_FILE_EXTS.has(ext) || ext.startsWith('.mex')) {
                    const base = name.slice(0, name.length - ext.length).toLowerCase()
                    if (base.length === 0) {
                        continue
                    }
                    if (pkgPrefix.length > 0) {
                        qualifiedPackageMembers.add(`${pkgPrefix}.${base}`)
                    } else {
                        nonPackageSymbols.add(base)
                    }
                }
            }
        }
        return true
    }

    const ok = await scanDir(rootDir, '')
    const result = ok ? { nonPackageSymbols, packageNames, qualifiedPackageMembers } : null
    inventoryCache.set(key, result)
    return result
}

function findFolderInventoryCollision (a: FolderSymbolInventory, b: FolderSymbolInventory): string | null {
    for (const sym of a.nonPackageSymbols) {
        if (b.nonPackageSymbols.has(sym) || b.packageNames.has(sym)) {
            return sym
        }
    }
    for (const pkg of a.packageNames) {
        if (b.nonPackageSymbols.has(pkg)) {
            return pkg
        }
    }
    for (const qm of a.qualifiedPackageMembers) {
        if (b.qualifiedPackageMembers.has(qm) || b.packageNames.has(qm)) {
            return qm
        }
    }
    for (const pkg of a.packageNames) {
        if (b.qualifiedPackageMembers.has(pkg)) {
            return pkg
        }
    }
    return null
}

export interface AddpathVerificationResult {
    readonly safe: boolean
    readonly reason?: string
}

/**
 * Verifies whether executing `addpath(addedDirs, mode)` on MATLAB's current ordered search path
 * `activePathDirs` leaves effective symbol resolution unchanged:
 * 1. Every added folder must already be present on `activePathDirs` (no new folders introduced).
 * 2. Compute exact `afterPaths` under MATLAB `addpath` (`-begin` or `-end`) semantics.
 * 3. If `afterPaths` equals `activePathDirs` in exact order -> SAFE (identity).
 * 4. Otherwise, find every unordered pair `{dirA, dirB}` whose relative order inverted between
 *    `before` and `after`, and prove ZERO symbol collisions (across `.m`/`.mlx`/`.mlapp`/`.p`/`.mex*`/`.slx`/`.mdl`,
 *    `@Class`, and recursive `+pkg` namespaces) between `dirA` and `dirB`. Fail closed on any
 *    collision, unreadable directory, symlink, or excessive directory size/inversion count.
 */
export async function verifyAddpathMutation (
    addedDirs: readonly string[],
    mode: 'begin' | 'end',
    activePathDirs: readonly string[] | null,
    inventoryCache: Map<string, FolderSymbolInventory | null> = new Map()
): Promise<AddpathVerificationResult> {
    if (activePathDirs == null || activePathDirs.length === 0) {
        return {
            safe: false,
            reason: 'Active MATLAB search path order is unavailable to verify addpath invariance.'
        }
    }

    const beforeKeys = activePathDirs.map(normalizePathCompareKey)
    const beforeKeyToDir = new Map<string, string>()
    for (let idx = 0; idx < activePathDirs.length; idx++) {
        if (!beforeKeyToDir.has(beforeKeys[idx])) {
            beforeKeyToDir.set(beforeKeys[idx], activePathDirs[idx])
        }
    }

    // Deduplicate addedDirs preserving first occurrence order (MATLAB addpath order)
    const uniqueAddedKeys: string[] = []
    const addedKeySet = new Set<string>()
    for (const dir of addedDirs) {
        const key = normalizePathCompareKey(dir)
        if (!beforeKeyToDir.has(key)) {
            return {
                safe: false,
                reason: `addpath introduces directory "${dir}" that is not on the active MATLAB path.`
            }
        }
        if (!addedKeySet.has(key)) {
            addedKeySet.add(key)
            uniqueAddedKeys.push(key)
        }
    }

    // Deduplicate beforeKeys preserving exact order
    const dedupBeforeKeys: string[] = []
    const seenBefore = new Set<string>()
    for (const k of beforeKeys) {
        if (!seenBefore.has(k)) {
            seenBefore.add(k)
            dedupBeforeKeys.push(k)
        }
    }

    const remaining = dedupBeforeKeys.filter(k => !addedKeySet.has(k))
    const afterKeys = mode === 'begin'
        ? [...uniqueAddedKeys, ...remaining]
        : [...remaining, ...uniqueAddedKeys]

    // Fast path: exact before/after path + order equality
    let identical = dedupBeforeKeys.length === afterKeys.length
    if (identical) {
        for (let idx = 0; idx < dedupBeforeKeys.length; idx++) {
            if (dedupBeforeKeys[idx] !== afterKeys[idx]) {
                identical = false
                break
            }
        }
    }
    if (identical) {
        return { safe: true }
    }

    // Enumerate actual inversions strictly sub-quadratically:
    // 1. `remaining` is already strictly sorted by `beforeIndex`, so for each moved folder
    //    the jumped-over entries in `remaining` form a contiguous prefix (begin) or suffix (end),
    //    breaking on the very first non-inversion (zero wasted comparisons).
    // 2. Internal inversions among `uniqueAddedKeys` are checked in O(k) when already sorted,
    //    or bounded by MAX_INVERSION_PAIR_CHECKS otherwise.
    // 3. Both moved and jumped folders count toward MAX_UNIQUE_JUMPED_FOLDERS_TO_SCAN, and total
    //    inversion checks are strictly capped by MAX_INVERSION_PAIR_CHECKS.
    const MAX_INVERSION_PAIR_CHECKS = 4096
    const beforeIndex = new Map<string, number>()
    for (let idx = 0; idx < dedupBeforeKeys.length; idx++) {
        beforeIndex.set(dedupBeforeKeys[idx], idx)
    }

    const isInventoryEmpty = (inv: FolderSymbolInventory): boolean =>
        inv.nonPackageSymbols.size === 0 &&
        inv.packageNames.size === 0 &&
        inv.qualifiedPackageMembers.size === 0

    const scannedUniqueFolders = new Set<string>()
    let totalInversionChecks = 0

    const loadFolderInventoryChecked = async (
        key: string,
        contextReason: string
    ): Promise<{ ok: true, inv: FolderSymbolInventory } | { ok: false, reason: string }> => {
        scannedUniqueFolders.add(key)
        if (scannedUniqueFolders.size > MAX_UNIQUE_JUMPED_FOLDERS_TO_SCAN) {
            return {
                ok: false,
                reason: `addpath reorders across too many unique MATLAB path folders (${scannedUniqueFolders.size}+) to prove zero-collision equivalence.`
            }
        }
        const dir = beforeKeyToDir.get(key) as string
        const inv = await collectFolderSymbolInventory(dir, inventoryCache)
        if (inv == null) {
            return { ok: false, reason: contextReason }
        }
        return { ok: true, inv }
    }

    const checkPairCollision = async (
        keyHigher: string,
        invHigher: FolderSymbolInventory,
        keyLower: string
    ): Promise<AddpathVerificationResult | null> => {
        totalInversionChecks += 1
        if (totalInversionChecks > MAX_INVERSION_PAIR_CHECKS) {
            return {
                safe: false,
                reason: `addpath creates too many folder order inversions (${totalInversionChecks}+) to prove zero-collision equivalence.`
            }
        }
        const dirHigher = beforeKeyToDir.get(keyHigher) as string
        const dirLower = beforeKeyToDir.get(keyLower) as string
        const loadedLower = await loadFolderInventoryChecked(
            keyLower,
            `addpath reorders "${dirHigher}" relative to "${dirLower}" and folder contents could not be exhaustively verified.`
        )
        if (!loadedLower.ok) {
            return { safe: false, reason: loadedLower.reason }
        }
        const collision = findFolderInventoryCollision(invHigher, loadedLower.inv)
        if (collision != null) {
            return {
                safe: false,
                reason: `addpath reorders "${dirHigher}" above "${dirLower}", which both define MATLAB symbol "${collision}".`
            }
        }
        return null
    }

    // Check O(k) whether `uniqueAddedKeys` has any internal relative-order inversions among themselves
    let addedHasInternalInversion = false
    for (let idx = 1; idx < uniqueAddedKeys.length; idx++) {
        if ((beforeIndex.get(uniqueAddedKeys[idx - 1]) as number) > (beforeIndex.get(uniqueAddedKeys[idx]) as number)) {
            addedHasInternalInversion = true
            break
        }
    }

    // 1. Check inversions between moved folders (`uniqueAddedKeys`) and unmoved folders (`remaining`)
    if (mode === 'begin') {
        for (let i = 0; i < uniqueAddedKeys.length; i++) {
            const keyA = uniqueAddedKeys[i]
            const beforeA = beforeIndex.get(keyA) as number
            if (remaining.length === 0 || (beforeIndex.get(remaining[0]) as number) >= beforeA) {
                continue
            }
            const dirA = beforeKeyToDir.get(keyA) as string
            const loadedA = await loadFolderInventoryChecked(
                keyA,
                `addpath reorders "${dirA}" and its folder contents could not be exhaustively verified.`
            )
            if (!loadedA.ok) {
                return { safe: false, reason: loadedA.reason }
            }
            if (isInventoryEmpty(loadedA.inv)) {
                continue
            }
            for (let r = 0; r < remaining.length; r++) {
                const keyB = remaining[r]
                if ((beforeIndex.get(keyB) as number) >= beforeA) {
                    // `remaining` is strictly ascending by `beforeIndex`: no further inversions possible!
                    break
                }
                const errRes = await checkPairCollision(keyA, loadedA.inv, keyB)
                if (errRes != null) {
                    return errRes
                }
            }
        }
    } else {
        for (let i = 0; i < uniqueAddedKeys.length; i++) {
            const keyB = uniqueAddedKeys[i]
            const beforeB = beforeIndex.get(keyB) as number
            if (remaining.length === 0 || (beforeIndex.get(remaining[remaining.length - 1]) as number) <= beforeB) {
                continue
            }
            const dirB = beforeKeyToDir.get(keyB) as string
            const loadedB = await loadFolderInventoryChecked(
                keyB,
                `addpath reorders "${dirB}" and its folder contents could not be exhaustively verified.`
            )
            if (!loadedB.ok) {
                return { safe: false, reason: loadedB.reason }
            }
            if (isInventoryEmpty(loadedB.inv)) {
                continue
            }
            for (let r = remaining.length - 1; r >= 0; r--) {
                const keyA = remaining[r]
                if ((beforeIndex.get(keyA) as number) <= beforeB) {
                    // `remaining` is strictly ascending by `beforeIndex`: no further inversions possible!
                    break
                }
                const errRes = await checkPairCollision(keyB, loadedB.inv, keyA)
                if (errRes != null) {
                    return errRes
                }
            }
        }
    }

    // 2. Check internal inversions among `uniqueAddedKeys` (only when `uniqueAddedKeys` is not ascending)
    if (addedHasInternalInversion) {
        if (uniqueAddedKeys.length > MAX_UNIQUE_JUMPED_FOLDERS_TO_SCAN) {
            return {
                safe: false,
                reason: `addpath reorders too many moved MATLAB path folders (${uniqueAddedKeys.length}) to prove zero-collision equivalence.`
            }
        }
        for (let i = 0; i < uniqueAddedKeys.length; i++) {
            const keyA = uniqueAddedKeys[i]
            const beforeA = beforeIndex.get(keyA) as number
            let loadedAInv: FolderSymbolInventory | undefined
            for (let j = i + 1; j < uniqueAddedKeys.length; j++) {
                const keyB = uniqueAddedKeys[j]
                if (beforeA <= (beforeIndex.get(keyB) as number)) {
                    continue
                }
                if (loadedAInv === undefined) {
                    const dirA = beforeKeyToDir.get(keyA) as string
                    const loadedA = await loadFolderInventoryChecked(
                        keyA,
                        `addpath reorders "${dirA}" and its folder contents could not be exhaustively verified.`
                    )
                    if (!loadedA.ok) {
                        return { safe: false, reason: loadedA.reason }
                    }
                    loadedAInv = loadedA.inv
                    if (isInventoryEmpty(loadedAInv)) {
                        break
                    }
                }
                const errRes = await checkPairCollision(keyA, loadedAInv, keyB)
                if (errRes != null) {
                    return errRes
                }
            }
        }
    }

    return { safe: true }
}

// ============================================================================
// Typed-Receiver Annotations (`arguments` blocks & typed `properties`)
// ============================================================================

function parseTypedEntryLine (line: string): { name: string, typeName: string } | null {
    // Strip trailing comment
    let code = line
    let i = 0
    while (i < code.length) {
        const ch = code[i]
        if (ch === '"') {
            i = skipDoubleQuotedString(code, i)
            continue
        }
        if (ch === '\'' && !isTransposeQuote(code, i)) {
            i = skipSingleQuotedCharVector(code, i)
            continue
        }
        if (ch === '%') {
            code = code.slice(0, i)
            break
        }
        i += 1
    }
    const trimmed = code.trim().replace(/;$/, '').trim()
    if (trimmed.length === 0) {
        return null
    }
    // Strip default value `= ...`
    let declPart = trimmed
    let depth = 0
    for (let k = 0; k < trimmed.length; k++) {
        const ch = trimmed[k]
        if (ch === '(' || ch === '{' || ch === '[') {
            depth += 1
        } else if (ch === ')' || ch === '}' || ch === ']') {
            depth = Math.max(0, depth - 1)
        } else if (ch === '=' && depth === 0) {
            declPart = trimmed.slice(0, k).trim()
            break
        }
    }
    // Match `varName (dims)? ClassName ({validators})?`
    const nameMatch = /^([A-Za-z][A-Za-z0-9_]*)\b/.exec(declPart)
    if (nameMatch == null) {
        return null
    }
    const varName = nameMatch[1]
    let pos = nameMatch[0].length
    while (pos < declPart.length && isHorizontalSpace(declPart[pos])) {
        pos += 1
    }
    // Optional dimension spec `(1,1)`
    if (declPart[pos] === '(') {
        const afterDim = skipBalancedDelimited(declPart, pos)
        if (afterDim < 0) {
            return null
        }
        pos = afterDim
        while (pos < declPart.length && isHorizontalSpace(declPart[pos])) {
            pos += 1
        }
    }
    // Class type name (must NOT be `{validators}`)
    if (pos >= declPart.length || !isIdentifierStart(declPart[pos])) {
        return null
    }
    const typeMatch = /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)/.exec(declPart.slice(pos))
    if (typeMatch == null) {
        return null
    }
    return { name: varName, typeName: typeMatch[1] }
}

/**
 * Extracts explicit non-reassigned `arguments`-block type annotations for variables in `fnScope`.
 * Only accepts variables that are NOT reassigned in the function body or nested functions.
 */
export function parseArgumentsBlockTypes (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): ReadonlyMap<string, string> {
    const result = new Map<string, string>()
    if (fnScope.argumentsBlocks.length === 0) {
        return result
    }
    const text = sourceIndex.text
    for (const argBlock of fnScope.argumentsBlocks) {
        const startOffset = sourceIndex.positionToOffset(argBlock.start)
        const endOffset = sourceIndex.positionToOffset(argBlock.end)
        const kw = readIdentifierAt(text, startOffset)
        if (kw == null || kw.name !== 'arguments') {
            continue
        }
        let bodyStart = kw.endOffset
        const ws = skipWhitespaceAndContinuations(text, bodyStart)
        if (!ws.unterminatedContinuation && text[ws.offset] === '(') {
            const afterAttr = skipBalancedDelimited(text, ws.offset)
            if (afterAttr < 0 || afterAttr > endOffset) {
                continue
            }
            const attrText = text.slice(ws.offset + 1, afterAttr - 1).toLowerCase()
            // Skip `arguments (Output)` blocks for input variable typing
            if (attrText.includes('output')) {
                continue
            }
            bodyStart = afterAttr
        }
        // Advance past header line
        const nl = text.indexOf('\n', bodyStart)
        if (nl < 0 || nl >= endOffset) {
            continue
        }
        // Trim trailing `end`
        let bodyEnd = endOffset
        while (bodyEnd > nl && /\s/.test(text[bodyEnd - 1])) {
            bodyEnd -= 1
        }
        if (bodyEnd - 3 >= nl && text.slice(bodyEnd - 3, bodyEnd) === 'end') {
            bodyEnd -= 3
        }
        const bodyText = text.slice(nl + 1, bodyEnd)
        for (const rawLine of bodyText.split('\n')) {
            const parsed = parseTypedEntryLine(rawLine)
            if (parsed == null) {
                continue
            }
            // Verify variable is NOT reassigned outside function header + arguments block
            const varInfo = fnScope.variables.get(parsed.name)
            if (varInfo != null && hasNestedMutationOfVar(fnScope, parsed.name)) {
                continue
            }
            let hasBodyReassignment = false
            if (varInfo != null) {
                for (const def of varInfo.definitions) {
                    const inHeader = def.range.start.line === fnScope.range.start.line
                    const inArgBlock = fnScope.argumentsBlocks.some(b => isPositionWithinRange(def.range.start, b))
                    if (!inHeader && !inArgBlock) {
                        hasBodyReassignment = true
                        break
                    }
                }
            }
            if (!hasBodyReassignment) {
                result.set(parsed.name, parsed.typeName)
            }
        }
    }
    return result
}

/**
 * Extracts explicit class type annotations from `properties` blocks on `classInfo`.
 */
export function parseTypedProperties (
    sourceIndex: SourceIndex,
    classInfo: MatlabClassInfo | undefined
): ReadonlyMap<string, string> {
    const result = new Map<string, string>()
    const classdefInfo = classInfo?.classdefInfo
    if (classInfo == null || classdefInfo == null) {
        return result
    }
    const text = sourceIndex.text
    for (const prop of classInfo.properties.values()) {
        const lineIdx = prop.range.start.line
        const lineStart = sourceIndex.lineStarts[lineIdx] ?? 0
        const lineEnd = lineIdx + 1 < sourceIndex.lineStarts.length
            ? sourceIndex.lineStarts[lineIdx + 1] - 1
            : text.length
        const lineText = text.slice(lineStart, lineEnd)
        const parsed = parseTypedEntryLine(lineText)
        if (parsed != null && parsed.name === prop.name) {
            result.set(prop.name, parsed.typeName)
        }
    }
    return result
}

/**
 * Returns `true` ONLY when `declaredType` is provably incompatible with `targetClassKey`
 * (so a variable typed as `declaredType` can never hold an instance of `targetClassKey`
 * or any inheriting subclass of `targetClassKey`).
 */
export function isTypeProvablyIncompatibleWithClass (
    declaredType: string,
    targetClassKey: string,
    targetQualifiedClassName: string,
    hierarchy: ClassHierarchyIndex | null,
    inheritingSubclassKeys: ReadonlySet<string>,
    activeImports?: ActiveImportsSnapshot
): boolean {
    if (BUILTIN_PRIMITIVE_TYPES.has(declaredType.toLowerCase())) {
        return true
    }
    if (activeImports?.isAmbiguous === true) {
        return false
    }
    if (declaredType === targetQualifiedClassName) {
        return false
    }
    if (hierarchy == null) {
        return false
    }

    let resolvedTypeName = declaredType
    if (activeImports != null) {
        const parts = declaredType.split('.')
        const exact = activeImports.exactByAlias.get(parts[0])
        if (exact != null) {
            resolvedTypeName = parts.length > 1 ? `${exact}.${parts.slice(1).join('.')}` : exact
        } else if (activeImports.wildcardPrefixes.length > 0) {
            for (const wc of activeImports.wildcardPrefixes) {
                const candidate = `${wc}.${declaredType}`
                if (candidate === targetQualifiedClassName) {
                    return false
                }
                if (hierarchy.getWorkspaceClassesByQualifiedName(candidate).length > 0) {
                    resolvedTypeName = candidate
                    break
                }
            }
        }
    }

    if (resolvedTypeName === targetQualifiedClassName) {
        return false
    }

    // Resolve resolvedTypeName against workspace classes (fail closed if ambiguous/unknown/unresolved)
    const matchingNodes: readonly WorkspaceClassNode[] = hierarchy.getWorkspaceClassesByQualifiedName(resolvedTypeName)
    if (matchingNodes.length !== 1) {
        return false
    }
    const typeNode = matchingNodes[0]
    if (typeNode.canonicalKey === targetClassKey || inheritingSubclassKeys.has(typeNode.canonicalKey)) {
        return false
    }
    // Check if typeNode is an ancestor of targetClassKey (a Base-typed var can hold a Target instance!)
    if (hierarchy.hasTransitiveAncestorByName(targetClassKey, typeNode.qualifiedName)) {
        return false
    }
    // Check if any transitive subclass of typeNode is targetClassKey or inherits from targetClassKey
    const typeSubRes = hierarchy.getTransitiveSubclasses(typeNode.canonicalKey)
    if (typeSubRes.cycles.length > 0 || typeSubRes.hasUnknownEdgeLegality) {
        return false
    }
    const typeSubKeys = new Set<string>(typeSubRes.subclasses.map(s => s.canonicalKey))
    if (hierarchy.getDependentUnresolvedSuperclasses(typeNode.canonicalKey, typeSubKeys).length > 0) {
        return false
    }
    for (const sub of typeSubRes.subclasses) {
        if (sub.canonicalKey === targetClassKey || inheritingSubclassKeys.has(sub.canonicalKey)) {
            return false
        }
    }
    return true
}
