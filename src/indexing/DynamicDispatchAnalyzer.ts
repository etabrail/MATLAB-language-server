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
    classifyMethodAttributes,
    extractNamedHandleWithAtOffset,
    findFunctionHeaderEndOffset,
    getBlockCommentMarkerOnLine,
    isAnonymousHandleSpan,
    isAtStatementStart,
    isTransposeQuote,
    parseExactStringLiteralSpan,
    parsePersistentDeclarations,
    parseScopeImports,
    readCallArguments,
    readDottedIdentifierAt,
    readIdentifierAt,
    recoverDottedChainAt,
    ScopeImportTable,
    skipBalancedDelimited,
    skipBlockCommentFromLineStart,
    skipDoubleQuotedString,
    skipLineComment,
    skipSingleQuotedCharVector,
    skipWhitespaceAndContinuations,
    SourceIndex,
    splitClassRefComponents,
    splitTopLevelSpans,
    TextSpan,
    trimCodeSpan
} from './MatlabSourceRecovery'
import { ClassHierarchyIndex, WorkspaceClassNode } from './ClassHierarchyIndex'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { normalizeFileSystemPath } from '../utils/CanonicalUriUtils'

export { ParsedCallArgs, ParsedStringLiteral, TextSpan } from './MatlabSourceRecovery'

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
export type DynamicExecutionBuiltin = 'eval' | 'evalin' | 'evalc' | 'assignin'
export const DYNAMIC_EXECUTION_BUILTINS: ReadonlySet<string> = new Set<DynamicExecutionBuiltin>(['eval', 'evalin', 'evalc', 'assignin'])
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
    'clearvars',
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
const DISPATCH_NAME = new RegExp('\\b(?:' + [
    ...DYNAMIC_EXECUTION_BUILTINS, ...DYNAMIC_CONTROL_OR_PATH_BUILTINS, ...FUNCTION_TEST_BUILTINS, 'save'
].join('|') + ')\\b')

/** Files without any of these names have neither import events nor dynamic dispatch. */
export function mayHaveDispatchOrImports (source: string): boolean {
    return DISPATCH_NAME.test(source)
}

export const BUILTIN_PRIMITIVE_TYPES = new Set([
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
    'uint64'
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
            ? readDottedIdentifierAt(sourceIndex, ws.offset, { maxOffset: valSpan.endOffset, mode: 'strict' })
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
                    ? readDottedIdentifierAt(sourceIndex, wsAfterQ.offset, { maxOffset: innerEnd, mode: 'strict' })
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
                    const dotted = readDottedIdentifierAt(sourceIndex, ws.offset, { maxOffset: text.length, mode: 'strict' })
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
            const expression = text.slice(tok.startOffset, tok.endOffset)
            const rawVal = quoted?.value ?? expression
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
                    expression,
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

export function isPositionInsideAnyConditional (pos: Position, conditionalBlocks: readonly ConditionalBlockInfo[]): boolean {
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
    readonly localPathInputs?: boolean
    readonly codeInfo: MatlabCodeInfo
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly importTable: ScopeImportTable
    readonly shadowedPathBuiltins?: ReadonlySet<string>
}

export function isNameShadowedInPathEval (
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

function localContext (context: PurePathEvalContext, source: SourceIndex, scope: MatlabFunctionScopeInfo): PurePathEvalContext {
    return { ...context, importTable: parseScopeImports(source, scope, context.codeInfo.conditionalBlocks) }
}

function directLocalBinding (scope: MatlabFunctionScopeInfo, context: PurePathEvalContext, name: string): boolean {
    const imports = context.importTable.getScopeImports()
    return !scope.variables.has(name) && !scope.functionScopes.has(name) && !imports.isAmbiguous &&
        !imports.exactByAlias.has(name) && imports.wildcardPrefixes.length === 0
}

/** Resolve an unchanged argument at the unique direct call to a file-local helper.
 * Other uses, including an escaped handle, require more evidence. */
function localPathInput (
    source: SourceIndex, context: PurePathEvalContext, file: string, scope: MatlabFunctionScopeInfo,
    name: string, depth: number, field?: string
): string | null {
    if (depth > MAX_PURE_EVAL_DEPTH) return null
    const global = context.codeInfo.globalScopeInfo
    const helper = scope.declarationNameId
    if (scope.parentScope !== global || scope.functionInfo.isPublic || scope.argumentsBlocks.length > 0 ||
        scope.inputArgs.has('varargin') || scope.outputArgs.has(name) || scope.globals.has(name) ||
        parsePersistentDeclarations(source, scope).has(name) || hasNestedMutationOfVar(scope, name)) return null
    const header = readCallArguments(source.text, source.positionToOffset(helper.range.start), source.positionToOffset(helper.range.end))
    if (header.kind !== 'functional' || header.hasEmpty) return null
    const slot = header.spans.findIndex(span => source.text.slice(span.startOffset, span.endOffset).trim() === name)
    if (slot < 0 || scope.variables.get(name)?.definitions.some(d => source.positionToOffset(d.range.start) >= header.closeOffset) === true) return null

    const caller = [...global.functionScopes.values()].find(fn => fn.functionScopeInfo?.functionOrUnboundReferences.has(helper.name))?.functionScopeInfo
    const calls = caller?.functionOrUnboundReferences.get(helper.name)?.references
    if (caller == null || calls?.length !== 1 || calls[0].components.length !== 1 ||
        source.text.match(new RegExp('\\b' + helper.name + '\\b', 'g'))?.length !== 2) return null
    const start = source.positionToOffset(calls[0].range.start)
    const actuals = readCallArguments(source.text, start, source.positionToOffset(calls[0].range.end))
    if (actuals.kind !== 'functional' || actuals.hasEmpty || actuals.spans.length !== header.spans.length) return null
    const parent = localContext(context, source, caller)
    if (!directLocalBinding(caller, parent, helper.name)) return null
    return pathArgument(source, parent, file, caller, actuals.spans[slot], start, depth + 1, field)
}

/** Follow a static projection through a value returned by a local initializer.
 * Sibling assignments leave the requested member intact. */
function pathArgument (
    source: SourceIndex, context: PurePathEvalContext, file: string, scope: MatlabFunctionScopeInfo,
    span: TextSpan, use: number, depth: number, field?: string
): string | null {
    if (depth > MAX_PURE_EVAL_DEPTH) return null
    const { text } = source
    const blocks = context.codeInfo.conditionalBlocks
    const value = text.slice(span.startOffset, span.endOffset).trim()
    const projection = /^([a-zA-Z]\w*)\.(\w+)$/.exec(value)
    if (projection != null && field == null && scope.inputArgs.has(projection[1])) {
        return localPathInput(source, context, file, scope, projection[1], depth, projection[2])
    }
    const local = /^([a-zA-Z]\w*)\(\s*\)$/.exec(value)
    if (local != null) {
        const factory = context.codeInfo.globalScopeInfo.functionScopes.get(local[1])?.functionScopeInfo
        if (factory == null || factory.functionInfo.isPublic || factory.inputArgs.size !== 0 || factory.outputArgs.size !== 1 ||
            !directLocalBinding(scope, context, local[1])) return null
        const [output] = factory.outputArgs
        return assignedPath(source, localContext(context, source, factory), file, factory, output,
            source.positionToOffset(factory.range.end), depth, field)
    }
    if (field == null) {
        return evaluatePurePathExpression(source, span, scope, file, blocks, use, depth, new Set(), undefined, context)
    }
    if (/^[a-zA-Z]\w*$/.test(value)) {
        if (scope.inputArgs.has(value)) return localPathInput(source, context, file, scope, value, depth, field)
        return assignedPath(source, context, file, scope, value, use, depth, field)
    }
    if (!value.startsWith('struct(') || isNameShadowedInPathEval('struct', scope, source, context)) return null
    const start = text.indexOf(value, span.startOffset)
    const args = readCallArguments(text, start, start + 'struct'.length)
    if (args.kind !== 'functional' || args.hasEmpty || args.spans.length % 2 !== 0 || args.closeOffset !== start + value.length) return null
    let match: TextSpan | undefined
    for (let i = 0; i < args.spans.length; i += 2) {
        const key = parseExactStringLiteralSpan(text, args.spans[i])
        if (key == null) return null
        if (key.value !== field) continue
        if (match != null) return null
        match = args.spans[i + 1]
    }
    return match == null ? null : pathArgument(source, context, file, scope, match, start, depth + 1)
}

function assignedPath (
    source: SourceIndex, context: PurePathEvalContext, file: string, scope: MatlabFunctionScopeInfo,
    name: string, use: number, depth: number, field?: string
): string | null {
    if (scope.globals.has(name) || parsePersistentDeclarations(source, scope).has(name) || hasNestedMutationOfVar(scope, name)) return null
    const defs = scope.variables.get(name)?.definitions.filter(d =>
        source.positionToOffset(d.range.start) > source.positionToOffset(scope.declarationNameId.range.end) &&
        (field == null || d.components.length === 1 || d.components[1].name === field))
    if (defs?.length !== 1 || defs[0].components.length !== 1 ||
        isPositionInsideAnyConditional(defs[0].range.start, context.codeInfo.conditionalBlocks)) return null
    const start = source.positionToOffset(defs[0].range.start)
    if (start >= use) return null
    const rhs = extractSingleAssignmentRhsSpan(source, defs[0].range, use)
    return rhs == null ? null : pathArgument(source, context, file, scope, rhs, start, depth + 1, field)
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
            if (evalCtx?.localPathInputs === true && scope.inputArgs.has(varName)) {
                return localPathInput(sourceIndex, evalCtx, fileFsPath, scope, varName, depth)
            }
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
        // An unassigned `load` call in the scope prior to `useSiteOffset` can overwrite local path variables at runtime.
        for (const loadRef of scope.functionOrUnboundReferences.get('load')?.references ?? []) {
            if (loadRef.components.length !== 1) continue
            const loadOffset = sourceIndex.positionToOffset(loadRef.components[0].range.start)
            if (loadOffset >= useSiteOffset) continue
            if (!isCallAssignedToLhs(text, loadOffset)) {
                return null
            }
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

    if (ident.name === 'string' && spans.length === 1) {
        // A scalar path already proved to be text retains its value under string().
        return evaluatePurePathExpression(
            sourceIndex, spans[0], scope, fileFsPath, conditionalBlocks, useSiteOffset, depth + 1, visitingVars, referencedVarsOut, evalCtx
        )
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

/**
 * Recover a test class's setup root only when the same property is used in the
 * adjacent addTeardown callback. Path precedence is verified separately by the
 * reference engine. Ordinary rmpath calls never acquire this lifetime.
 */
export function testClassPathRoot (
    source: SourceIndex,
    context: PurePathEvalContext,
    filePath: string,
    mutations: readonly PathMutationCall[]
): string | null {
    if (mutations.length !== 2) return null
    const add = mutations.find(call => call.kind === 'addpath')
    const remove = mutations.find(call => call.kind === 'rmpath')
    if (add == null || remove == null || add.scope !== remove.scope) return null
    const scope = add.scope
    if (!(scope instanceof MatlabFunctionScopeInfo) || !(scope.parentScope instanceof MatlabClassdefInfo)) return null
    const cls = scope.parentScope
    if (cls.baseClasses.length !== 1 || cls.baseClasses[0].name !== 'matlab.unittest.TestCase' ||
        classifyMethodAttributes(source, cls, scope.declarationNameId.range.start)?.isTestClassSetup !== true) return null

    const match = /^addpath\(\s*([A-Za-z]\w*)\.([A-Za-z]\w*)\s*\)$/.exec(add.expression)
    if (match == null || scope.inputArgs.size !== 1 || !scope.inputArgs.has(match[1])) return null
    const [, receiver, prop] = match
    if (!cls.classInfo.properties.has(prop) || !new RegExp('^rmpath\\(\\s*' + receiver + '\\.' + prop + '\\s*\\)$').test(remove.expression)) return null
    if (isPositionInsideAnyConditional(add.range.start, context.codeInfo.conditionalBlocks) ||
        isPositionInsideAnyConditional(remove.range.start, context.codeInfo.conditionalBlocks)) return null
    const addOffset = source.positionToOffset(add.range.start)
    const between = source.text.slice(source.positionToOffset(add.range.end), source.positionToOffset(remove.range.start))
    if (!new RegExp('^\\s*;\\s*' + receiver + '\\.addTeardown\\(\\s*@\\(\\s*\\)\\s*$').test(between)) return null
    const tail = source.text.slice(source.positionToOffset(remove.range.end), source.positionToOffset(scope.range.end))
    if (!/^\s*\)\s*;?\s*end\s*$/.test(tail)) return null

    // Use the source coordinates of the assignment. The receiver is a handle,
    // so a second write anywhere in the class invalidates the captured value.
    const writes = [...source.text.matchAll(new RegExp('\\.' + prop + '\\s*(?:\\([^)]*\\)\\s*)?=(?!=)', 'g'))]
    if (writes.length !== 1) return null
    const dot = writes[0].index
    const start = dot - receiver.length
    if (start < source.positionToOffset(scope.range.start) || dot >= addOffset ||
        source.text.slice(source.text.lastIndexOf('\n', start) + 1, start).trim().length !== 0 ||
        source.text.slice(start, dot) !== receiver || isPositionInsideAnyConditional(source.offsetToPosition(start), context.codeInfo.conditionalBlocks)) return null
    const span = extractSingleAssignmentRhsSpan(source, source.rangeFromOffsets(start, dot + prop.length + 1), addOffset)
    if (span == null) return null
    const value = evaluatePurePathExpression(source, span, scope, filePath, context.codeInfo.conditionalBlocks, start, 0, new Set(), undefined, context)
    return value != null && path.isAbsolute(value) ? normalizeFileSystemPath(value) : null
}

/** Match a single call protected by explicit catch and normal path restores.
 * A return, reassignment or missing restore prevents this proof. */
function guardedPathLocals (
    lines: readonly string[], addRow: number, restores: readonly PathMutationCall[], directory: string
): Array<[string, number]> | null {
    const previous = (row: number): number => {
        do { row-- } while (row >= 0 && /^\s*(?:%.*)?$/.test(lines[row]))
        return row
    }
    const start = previous(addRow)
    const saveRow = previous(start)
    if (saveRow < 1 || lines[start].trim() !== 'try') return null
    const saved = /^([A-Za-z]\w*)\s*=\s*path\s*;$/.exec(lines[saveRow].trim())?.[1]
    if (saved == null || saved === directory) return null
    const [exception, success] = restores.map(m => m.range.start.line).sort((a, b) => a - b)
    const handler = /^catch\s+([A-Za-z]\w*)$/.exec(lines[exception - 1]?.trim() ?? '')?.[1]
    if (handler == null || handler === saved || exception <= addRow + 2 || success !== exception + 3 ||
        lines[exception + 2].trim() !== 'end' ||
        !new RegExp('^rethrow\\(\\s*' + handler + '\\s*\\)\\s*;$').test(lines[exception + 1].trim())) return null
    const restore = new RegExp('^path\\(\\s*' + saved + '\\s*\\)\\s*;$')
    if (!restore.test(lines[exception].trim()) || !restore.test(lines[success].trim())) return null

    const statement = lines.slice(addRow + 1, exception - 1).join('\n').replace(/\.\.\.[ \t]*\r?\n/g, ' ').trim()
    const call = /^([A-Za-z]\w*)\s*=\s*[A-Za-z]\w*\s*(?=\()/.exec(statement)
    if (call == null || call[1] === saved || call[1] === directory) return null
    const args = readCallArguments(statement, 0, call[0].length)
    if (args.kind !== 'functional' || args.hasEmpty || statement.slice(args.closeOffset).trim() !== ';' ||
        !args.spans.every(span => /^[A-Za-z]\w*(?:\.[A-Za-z]\w*)*$/.test(statement.slice(span.startOffset, span.endOffset).trim()))) return null
    return [[directory, saveRow - 1], [saved, saveRow]]
}

/** Verify the unchanged folder and saved path for a scoped path addition. */
export function scopedPathAddition (
    source: SourceIndex, context: PurePathEvalContext, file: string, mutations: readonly PathMutationCall[]
): string | null {
    const restores = mutations.filter(m => m.kind === 'mutating_path')
    const add = mutations.find(m => m.kind === 'addpath')
    const scope = add?.scope
    if (add == null || !(scope instanceof MatlabFunctionScopeInfo) || restores.length + 1 !== mutations.length ||
        restores.some(r => r.scope !== scope) || ['path', 'addpath'].some(n => isNameShadowedInPathEval(n, scope, source, context))) return null
    const lines = source.text.split('\n')
    const addRow = add.range.start.line
    const directory = /^addpath\(\s*([A-Za-z]\w*)\s*\)\s*;$/.exec(lines[addRow].trim())?.[1]
    if (directory == null) return null
    let locals: Array<[string, number]> | null
    if (restores.length === 1) {
        const row = restores[0].range.start.line
        const cleanup = /^([A-Za-z]\w*)\s*=\s*onCleanup\(\s*@\(\s*\)\s*path\(\s*(\w+)\s*\)\s*\)\s*;\s*(?:%.*)?$/.exec(lines[row].trim())
        if (cleanup == null || addRow !== row + 1 || isNameShadowedInPathEval('onCleanup', scope, source, context) ||
            !new RegExp('^' + cleanup[2] + '\\s*=\\s*path\\s*;$').test(lines[row - 1]?.trim())) return null
        locals = [[directory, row - 2], [cleanup[2], row - 1], [cleanup[1], row]]
    } else if (restores.length === 2) {
        locals = guardedPathLocals(lines, addRow, restores, directory)
        if (locals == null) return null
    } else return null
    const persistent = parsePersistentDeclarations(source, scope)
    for (const [name, row] of locals) {
        const defs = scope.variables.get(name)?.definitions
        if (defs?.length !== 1 || defs[0].range.start.line !== row || defs[0].components.length !== 1 ||
            scope.inputArgs.has(name) || scope.outputArgs.has(name) || scope.globals.has(name) || persistent.has(name) ||
            hasNestedMutationOfVar(scope, name) || context.parentFunctionScopes.some(s => s.variables.has(name))) return null
    }
    const def = scope.variables.get(directory)?.definitions[0]
    if (def == null) return null
    const rhs = extractSingleAssignmentRhsSpan(source, def.range, source.positionToOffset(scope.range.end))
    if (rhs == null) return null
    const dir = evaluatePurePathExpression(source, rhs, scope, file, context.codeInfo.conditionalBlocks,
        source.positionToOffset(def.range.start), 0, new Set(), undefined, { ...context, localPathInputs: true })
    return dir != null && path.isAbsolute(dir) ? normalizeFileSystemPath(dir) : null
}

/** Recognize the test cleanup that restores a single, unchanged copy of path. */
export function isTestPathRestore (source: SourceIndex, context: PurePathEvalContext, call: PathMutationCall): boolean {
    const scope = call.scope
    if (call.kind !== 'mutating_path' || !(scope instanceof MatlabFunctionScopeInfo) ||
        !(scope.parentScope instanceof MatlabClassdefInfo) || isNameShadowedInPathEval('path', scope, source, context)) return false
    const cls = scope.parentScope
    if (cls.baseClasses.length !== 1 || cls.baseClasses[0].name !== 'matlab.unittest.TestCase' ||
        classifyMethodAttributes(source, cls, scope.declarationNameId.range.start)?.isTest !== true) return false

    const lines = source.text.split('\n')
    const n = call.range.start.line
    const restore = /^([A-Za-z]\w*)\.addTeardown\(\s*@\(\s*\)\s*path\(\s*([A-Za-z]\w*)\s*\)\s*\)\s*;$/.exec(lines[n].trim())
    if (restore == null || scope.inputArgs.size !== 1 || !scope.inputArgs.has(restore[1])) return false
    const saved = restore[2]
    const defs = scope.variables.get(saved)?.definitions
    if (
        defs?.length !== 1 ||
        scope.inputArgs.has(saved) ||
        scope.outputArgs.has(saved) ||
        scope.globals.has(saved) ||
        parsePersistentDeclarations(source, scope).has(saved)
    ) {
        return false
    }
    // Check nested functions for mutations of `saved` or dynamic workspace taint (`eval`/`load`/`assignin`/etc.)
    const hasNestedMutationOrTaint = (fnScope: MatlabFunctionScopeInfo, isRoot: boolean): boolean => {
        for (const taintName of ['eval', 'evalin', 'evalc', 'assignin', 'load', 'clear', 'clearvars', 'run']) {
            if (fnScope.functionOrUnboundReferences.has(taintName)) {
                return true
            }
        }
        if (!isRoot) {
            if (
                fnScope.inputArgs.has(saved) ||
                fnScope.outputArgs.has(saved) ||
                fnScope.globals.has(saved) ||
                parsePersistentDeclarations(source, fnScope).has(saved)
            ) {
                return false
            }
            if ((fnScope.variables.get(saved)?.definitions.length ?? 0) > 0) {
                return true
            }
        }
        for (const nestedInfo of fnScope.functionScopes.values()) {
            const nestedScope = nestedInfo.functionScopeInfo
            if (nestedScope != null && hasNestedMutationOrTaint(nestedScope, false)) {
                return true
            }
        }
        return false
    }
    if (hasNestedMutationOrTaint(scope, true)) {
        return false
    }
    const pos = defs[0].range.start
    return pos.line < n && new RegExp('^' + saved + '\\s*=\\s*path\\s*;$').test(lines[pos.line].trim()) &&
        !isPositionInsideAnyConditional(pos, context.codeInfo.conditionalBlocks) &&
        !isPositionInsideAnyConditional(call.range.start, context.codeInfo.conditionalBlocks)
}

/**
 * Recover one call from a constant character vector. The caller verifies the
 * callee's identity and treats the evaluation as a potential variable write.
 */
export function capturedCode (expression: string): string | null {
    const flat = expression.replace(/\.\.\.[ \t]*\r?\n/g, ' ')
    const list = /^evalc\(\s*\[\s*((?:'(?:[^'\r\n]|'')*'\s+)*'(?:[^'\r\n]|'')*')\s*\]\s*\)$/.exec(flat)
    if (list == null) return null
    return [...list[1].matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1].replace(/''/g, "'")).join('')
}

function capturedScalar (value: string): boolean {
    return /^(?:[A-Za-z]\w*|[-+]?\d+|RandStream\(\s*'[A-Za-z]\w*'\s*,\s*'Seed'\s*,\s*\d+\s*\))$/.test(value)
}

function capturedArgument (value: string): boolean {
    if (capturedScalar(value)) return true
    if (!value.startsWith('struct(')) return false
    const args = readCallArguments(value, 0, 'struct'.length)
    if (args.kind !== 'functional' || args.hasEmpty || args.closeOffset !== value.length ||
        args.spans.length === 0 || args.spans.length % 2 !== 0) return false
    return args.spans.every((span, i) => {
        const part = value.slice(span.startOffset, span.endOffset).trim()
        return i % 2 === 0 ? /^'[A-Za-z]\w*'$/.test(part) : capturedScalar(part)
    })
}

export function capturedDirectCall (expression: string, target: string | ReadonlySet<string>): string | null {
    const single = /^evalc\(\s*'((?:[^'\r\n]|'')*)'\s*\)$/.exec(expression.replace(/\.\.\.[ \t]*\r?\n/g, ' '))
    const body = single == null ? capturedCode(expression) : single[1].replace(/''/g, "'")
    if (body == null) return null
    const guardNamesLower = typeof target === 'string'
        ? new Set([target.toLowerCase()])
        : new Set(Array.from(target, name => name.toLowerCase()))
    if (body.match(/[A-Za-z]\w*/g)?.some(word => guardNamesLower.has(word.toLowerCase())) === true) return null

    const direct = /^\s*([A-Za-z]\w*(?:\.[A-Za-z]\w*)+)\s*(?=\()/.exec(body)
    if (direct != null) {
        const args = readCallArguments(body, 0, direct[0].length)
        if (args.kind !== 'functional' || args.hasEmpty || !/^\s*;\s*$/.test(body.slice(args.closeOffset)) ||
            !args.spans.every(s => capturedArgument(body.slice(s.startOffset, s.endOffset).trim()))) return null
        return direct[1]
    }
    const call = /^\s*[A-Za-z]\w*\s*=\s*([A-Za-z]\w*)\s*\(([^()]*)\)\s*;\s*$/.exec(body)
    if (call == null || !call[2].split(',').every(arg => /^(?:[A-Za-z]\w*|\d+|"[A-Za-z]\w*")$/.test(arg.trim()))) return null
    return call[1]
}

/** Recognize a directory visit with a captured pwd and an onCleanup restore.
 * Both cd sites come from the parser. The anchor must still resolve to an
 * indexed file and the destination must be disjoint from the requested name.
 */
export function privateDirectoryVisits (
    source: SourceIndex,
    context: PurePathEvalContext,
    calls: readonly CdDispatchCall[]
): Array<{ anchor: string, enter: CdDispatchCall, restore: CdDispatchCall }> {
    const visits: Array<{ anchor: string, enter: CdDispatchCall, restore: CdDispatchCall }> = []
    if (calls.length < 2) return visits
    const ordered = [...calls].sort((a, b) => a.range.start.line - b.range.start.line)
    const lines = source.text.split('\n')
    const line = (i: number): string => lines[i]?.trim() ?? ''
    const folder = /^fullfile\(\s*fileparts\(\s*which\(\s*'([A-Za-z]\w*(?:\.[A-Za-z]\w*)+)'\s*\)\s*\)\s*,\s*'private'\s*\)$/
    for (let i = 1; i < ordered.length; i++) {
        const restore = ordered[i - 1]
        const enter = ordered[i]
        const scope = enter.scope
        const n = enter.range.start.line
        if (restore.scope !== scope || !(scope instanceof MatlabFunctionScopeInfo) ||
            restore.range.start.line !== n - 1 || isPositionInsideAnyConditional(enter.range.start, context.codeInfo.conditionalBlocks)) continue
        if (['pwd', 'onCleanup', 'which', 'fileparts', 'fullfile'].some(name => isNameShadowedInPathEval(name, scope, source, context))) continue
        const cleanup = /^([A-Za-z]\w*)\s*=\s*onCleanup\(\s*@\(\s*\)\s*cd\(\s*([A-Za-z]\w*)\s*\)\s*\)\s*;$/.exec(line(n - 1))
        const go = /^cd\((.+)\);$/.exec(line(n))
        if (cleanup == null || go == null || cleanup[1] === cleanup[2]) continue
        const save = new RegExp('^' + cleanup[2] + '\\s*=\\s*pwd\\s*;$')
        let anchor = folder.exec(go[1].trim())
        if (anchor != null) {
            if (!save.test(line(n - 2))) continue
        } else {
            const variable = go[1].trim()
            if (!/^[A-Za-z]\w*$/.test(variable) || variable === cleanup[1] || variable === cleanup[2]) continue
            const assignment = new RegExp('^' + variable + '\\s*=\\s*(.+);$')
            const savedLast = save.test(line(n - 2))
            if (!savedLast && !save.test(line(n - 3))) continue
            const def = assignment.exec(line(n - (savedLast ? 3 : 2)))
            if (def == null) continue
            anchor = folder.exec(def[1].trim())
        }
        if (anchor != null) visits.push({ anchor: anchor[1], enter, restore })
    }
    return visits
}

export interface EvalDispatchCall {
    readonly kind: DynamicExecutionBuiltin
    readonly isDirect: boolean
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

export interface TestSelection {
    readonly path: string
    readonly procedure?: string
}

/** Keep path selections separate from literal test symbol references. */
function testSelection (
    source: SourceIndex, args: readonly TextSpan[], scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    file: string, offset: number, context: PurePathEvalContext
): TestSelection | undefined {
    if (!(scope instanceof MatlabFunctionScopeInfo) || isNameShadowedInPathEval('runtests', scope, source, context)) return
    if (args.length !== 1 && args.length !== 3) return
    const value = evaluatePurePathExpression(source, args[0], scope, file, context.codeInfo.conditionalBlocks,
        offset, 0, new Set(), undefined, { ...context, localPathInputs: true })
    if (value == null || !path.isAbsolute(value)) return
    if (args.length === 1) return { path: normalizeFileSystemPath(value) }
    const option = parseExactStringLiteralSpan(source.text, args[1])
    const method = parseExactStringLiteralSpan(source.text, args[2])
    if (option?.value !== 'ProcedureName' || method == null || !/^[A-Za-z]\w*$/.test(method.value)) return
    return { path: normalizeFileSystemPath(value), procedure: method.value }
}

export interface StringDispatchCall {
    readonly testSelection?: TestSelection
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

export interface WorkspaceLoadSaveCall {
    readonly kind: 'load' | 'save'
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
    readonly workspaceLoadSaveCalls: readonly WorkspaceLoadSaveCall[]
    readonly hasGlobalScriptClearOrLoad: boolean
    readonly scopesWithCd: ReadonlySet<string>
    readonly hasFunctionTestPrimitive: boolean
    readonly hasFunctionTestsPrimitive: boolean
    readonly hasLocalFunctionsPrimitive: boolean
    readonly hasPrimaryFunctionTestsPrimitive: boolean
    readonly hasUnresolvedFunctionTestDispatch: boolean
}

export const EMPTY_DISPATCH: FileDynamicDispatchAnalysis = {
    evalCalls: [],
    runCalls: [],
    pathMutations: [],
    stringDispatchCalls: [],
    cdCalls: [],
    workspaceLoadSaveCalls: [],
    hasGlobalScriptClearOrLoad: false,
    scopesWithCd: new Set(),
    hasFunctionTestPrimitive: false,
    hasFunctionTestsPrimitive: false,
    hasLocalFunctionsPrimitive: false,
    hasPrimaryFunctionTestsPrimitive: false,
    hasUnresolvedFunctionTestDispatch: false
}

function isCallAssignedToLhs (text: string, callStartOffset: number): boolean {
    let i = callStartOffset - 1
    while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) {
        i -= 1
    }
    return i >= 0 && text[i] === '=' && (i === 0 || (text[i - 1] !== '=' && text[i - 1] !== '~' && text[i - 1] !== '<' && text[i - 1] !== '>'))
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
    if (globalFn?.functionScopeInfo != null && !globalFn.isMethod && !(globalFn.isPublic && codeInfo.package.length > 0)) {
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
    if (sourceIndex == null) return EMPTY_DISPATCH

    const text = sourceIndex.text
    const evalCalls: EvalDispatchCall[] = []
    const runCalls: RunDispatchCall[] = []
    const pathMutations: PathMutationCall[] = []
    const stringDispatchCalls: StringDispatchCall[] = []
    const cdCalls: CdDispatchCall[] = []
    const workspaceLoadSaveCalls: WorkspaceLoadSaveCall[] = []
    let hasGlobalScriptClearOrLoad = false
    const scopesWithCd = new Set<string>()
    let hasFunctionTestsPrimitive = false
    let hasLocalFunctionsPrimitive = false
    let hasPrimaryFunctionTestsPrimitive = false
    let hasUnresolvedFunctionTestDispatch = false

    const recordFunctionTestPrimitive = (
        targetName: string,
        scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    ): boolean => {
        if (!FUNCTION_TEST_BUILTINS.has(targetName)) {
            return false
        }
        if (targetName === 'functiontests') {
            hasFunctionTestsPrimitive = true
            if (
                scope instanceof MatlabFunctionScopeInfo &&
                scope.parentScope === codeInfo.globalScopeInfo &&
                scope.functionInfo.isPublic
            ) {
                hasPrimaryFunctionTestsPrimitive = true
            }
        } else if (targetName === 'localfunctions') {
            hasLocalFunctionsPrimitive = true
        }
        return true
    }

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
        if (recordFunctionTestPrimitive(targetName, ctx.scope)) {
            return true
        }
        if (DYNAMIC_EXECUTION_BUILTINS.has(targetName)) {
            const execKind = targetName as DynamicExecutionBuiltin
            evalCalls.push({
                kind: execKind,
                range: callRange,
                expression: exprText,
                scopeKey: ctx.scopeKey,
                scope: ctx.scope,
                isDirect: false,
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
            if (ctx.scope instanceof MatlabGlobalScopeInfo && (targetName === 'clear' || targetName === 'clearvars' || targetName === 'load' || targetName === 'run')) {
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
                isDirect: false,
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

                if (recordFunctionTestPrimitive(fnName, ctx.scope)) {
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

                if (fnName === 'clear' || fnName === 'clearvars' || fnName === 'load' || fnName === 'save') {
                    if (ctx.scope instanceof MatlabGlobalScopeInfo && (fnName === 'clear' || fnName === 'clearvars' || fnName === 'load')) {
                        hasGlobalScriptClearOrLoad = true
                    }
                    if (fnName === 'load' && !isCallAssignedToLhs(text, refStartOffset)) {
                        const args = readCallArguments(text, refStartOffset, refEndOffset)
                        const argSpans: readonly TextSpan[] = args.kind === 'functional'
                            ? args.spans
                            : (args.kind === 'command' ? args.tokens : [])
                        const endOffset = args.kind === 'functional'
                            ? args.closeOffset
                            : (argSpans.length > 0 ? argSpans[argSpans.length - 1].endOffset : refEndOffset)
                        workspaceLoadSaveCalls.push({
                            kind: 'load',
                            range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                            expression: text.slice(refStartOffset, endOffset),
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope
                        })
                    } else if (fnName === 'save') {
                        const args = readCallArguments(text, refStartOffset, refEndOffset)
                        const argSpans: readonly TextSpan[] = args.kind === 'functional'
                            ? args.spans
                            : (args.kind === 'command' ? args.tokens : [])
                        const endOffset = args.kind === 'functional'
                            ? args.closeOffset
                            : (argSpans.length > 0 ? argSpans[argSpans.length - 1].endOffset : refEndOffset)
                        workspaceLoadSaveCalls.push({
                            kind: 'save',
                            range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                            expression: text.slice(refStartOffset, endOffset),
                            scopeKey: ctx.scopeKey,
                            scope: ctx.scope
                        })
                    }
                    continue
                }

                // 1. eval / evalin / evalc / assignin
                if (DYNAMIC_EXECUTION_BUILTINS.has(fnName)) {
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
                    if (fnName !== 'assignin') {
                        hasUnresolvedFunctionTestDispatch = true
                    }
                    evalCalls.push({
                        kind: fnName as DynamicExecutionBuiltin,
                        range: sourceIndex.rangeFromOffsets(refStartOffset, endOffset),
                        expression: text.slice(refStartOffset, endOffset),
                        scopeKey: ctx.scopeKey,
                        scope: ctx.scope,
                        isDirect: true,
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
                                isDirect: false,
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
                                isDirect: false,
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
                            isDirect: false,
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
                        testSelection: !allParsed && args.kind !== 'command'
                            ? testSelection(sourceIndex, argSpans, ctx.scope, fileFsPath, refStartOffset, pathEvalCtx)
                            : undefined,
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

    if (evalCalls.length === 0 && runCalls.length === 0 && pathMutations.length === 0 &&
        stringDispatchCalls.length === 0 && cdCalls.length === 0 && workspaceLoadSaveCalls.length === 0 &&
        scopesWithCd.size === 0 && !hasGlobalScriptClearOrLoad && !hasFunctionTestsPrimitive &&
        !hasLocalFunctionsPrimitive && !hasPrimaryFunctionTestsPrimitive && !hasUnresolvedFunctionTestDispatch) {
        return EMPTY_DISPATCH
    }

    return {
        evalCalls,
        runCalls,
        pathMutations,
        stringDispatchCalls,
        cdCalls,
        workspaceLoadSaveCalls,
        hasGlobalScriptClearOrLoad,
        scopesWithCd,
        hasFunctionTestPrimitive: hasFunctionTestsPrimitive || hasLocalFunctionsPrimitive,
        hasFunctionTestsPrimitive,
        hasLocalFunctionsPrimitive,
        hasPrimaryFunctionTestsPrimitive,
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

export async function collectFolderSymbolInventory (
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

/**
 * Skips a MATLAB `%{ ... %}` block comment starting at `offset` if `text` at `offset` opens a
 * valid block comment line (only horizontal whitespace before `%{` and after `%{` on the line).
 * Returns the offset immediately after the matching `%}` line, or `-1` if not a block comment.
 */
export function trySkipMatlabBlockComment (text: string, offset: number, limit: number = text.length): number {
    if (offset + 1 >= limit || text[offset] !== '%' || text[offset + 1] !== '{') {
        return -1
    }
    // Verify only horizontal whitespace precedes `%{` on this line
    let lineStart = offset
    while (lineStart > 0 && text[lineStart - 1] !== '\n') {
        lineStart -= 1
    }
    for (let k = lineStart; k < offset; k++) {
        if (text[k] !== ' ' && text[k] !== '\t' && text[k] !== '\r') {
            return -1
        }
    }
    // Verify only horizontal whitespace follows `%{` until end of line
    let pos = offset + 2
    while (pos < limit && text[pos] !== '\n') {
        if (text[pos] !== ' ' && text[pos] !== '\t' && text[pos] !== '\r') {
            return -1
        }
        pos += 1
    }
    if (pos < limit && text[pos] === '\n') {
        pos += 1
    }
    let nest = 1
    while (pos < limit && nest > 0) {
        let cur = pos
        while (cur < limit && (text[cur] === ' ' || text[cur] === '\t' || text[cur] === '\r')) {
            cur += 1
        }
        const nl = text.indexOf('\n', cur)
        const lineEnd = nl < 0 || nl >= limit ? limit : nl
        if (cur + 1 < lineEnd && text[cur] === '%' && (text[cur + 1] === '{' || text[cur + 1] === '}')) {
            let onlyWsAfter = true
            for (let k = cur + 2; k < lineEnd; k++) {
                if (text[k] !== ' ' && text[k] !== '\t' && text[k] !== '\r') {
                    onlyWsAfter = false
                    break
                }
            }
            if (onlyWsAfter) {
                nest += text[cur + 1] === '{' ? 1 : -1
            }
        }
        pos = nl < 0 || nl >= limit ? limit : nl + 1
    }
    return pos
}

/**
 * Strips MATLAB comments and `...` line continuations from an `arguments (...)` attribute list
 * and returns the lowercased identifier tokens (e.g. `input`, `output`, `repeating`).
 */
export function tokenizeArgumentsAttributes (rawAttrText: string): ReadonlySet<string> {
    let cleaned = ''
    let i = 0
    while (i < rawAttrText.length) {
        if (rawAttrText[i] === '%') {
            const afterBlock = trySkipMatlabBlockComment(rawAttrText, i)
            if (afterBlock >= 0) {
                cleaned += ' '
                i = afterBlock
                continue
            }
            const nl = rawAttrText.indexOf('\n', i)
            cleaned += ' '
            i = nl < 0 ? rawAttrText.length : nl + 1
            continue
        }
        if (rawAttrText.startsWith('...', i)) {
            const nl = rawAttrText.indexOf('\n', i + 3)
            cleaned += ' '
            i = nl < 0 ? rawAttrText.length : nl + 1
            continue
        }
        cleaned += rawAttrText[i]
        i += 1
    }
    const tokens = new Set<string>()
    for (const part of cleaned.toLowerCase().split(/[,\s]+/)) {
        if (part.length > 0) {
            tokens.add(part)
        }
    }
    return tokens
}

function splitArgumentsBlockStatements (bodyText: string): string[] {
    const statements: string[] = []
    let cur = ''
    let i = 0
    let depth = 0
    let inSingle = false
    let inDouble = false

    const flush = (): void => {
        const trimmed = cur.trim()
        if (trimmed.length > 0) {
            statements.push(trimmed)
        }
        cur = ''
    }

    while (i < bodyText.length) {
        const ch = bodyText[i]
        if (inDouble) {
            if (ch === '\n') {
                inDouble = false
                if (depth === 0) {
                    flush()
                }
                i += 1
                continue
            }
            cur += ch
            if (ch === '"') {
                if (i + 1 < bodyText.length && bodyText[i + 1] === '"') {
                    cur += '"'
                    i += 2
                    continue
                }
                inDouble = false
            }
            i += 1
            continue
        }
        if (inSingle) {
            if (ch === '\n') {
                inSingle = false
                if (depth === 0) {
                    flush()
                }
                i += 1
                continue
            }
            cur += ch
            if (ch === '\'') {
                if (i + 1 < bodyText.length && bodyText[i + 1] === '\'') {
                    cur += '\''
                    i += 2
                    continue
                }
                inSingle = false
            }
            i += 1
            continue
        }
        if (ch === '"') {
            inDouble = true
            cur += ch
            i += 1
            continue
        }
        if (ch === '\'' && !isTransposeQuote(bodyText, i)) {
            inSingle = true
            cur += ch
            i += 1
            continue
        }
        if (bodyText.startsWith('...', i)) {
            const nl = bodyText.indexOf('\n', i + 3)
            cur += ' '
            i = nl < 0 ? bodyText.length : nl + 1
            continue
        }
        if (ch === '%') {
            const afterBlock = trySkipMatlabBlockComment(bodyText, i)
            if (afterBlock >= 0) {
                if (depth === 0) {
                    flush()
                }
                i = afterBlock
                continue
            }
            const nl = bodyText.indexOf('\n', i)
            if (nl < 0) {
                break
            }
            if (depth === 0) {
                flush()
            }
            i = nl + 1
            continue
        }
        if (ch === '(' || ch === '{' || ch === '[') {
            depth += 1
            cur += ch
            i += 1
            continue
        }
        if (ch === ')' || ch === '}' || ch === ']') {
            depth = Math.max(0, depth - 1)
            cur += ch
            i += 1
            continue
        }
        if ((ch === '\n' || ch === ';' || ch === ',') && depth === 0) {
            flush()
            i += 1
            continue
        }
        cur += ch
        i += 1
    }
    flush()
    return statements
}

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

const argumentsBlockTypesCache = new WeakMap<SourceIndex, WeakMap<MatlabFunctionScopeInfo, ReadonlyMap<string, string>>>()

/**
 * Extracts explicit non-reassigned `arguments`-block type annotations for variables in `fnScope`.
 * Only accepts variables that are NOT reassigned in the function body or nested functions.
 */
export function parseArgumentsBlockTypes (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): ReadonlyMap<string, string> {
    let sourceCache = argumentsBlockTypesCache.get(sourceIndex)
    if (sourceCache == null) {
        sourceCache = new WeakMap<MatlabFunctionScopeInfo, ReadonlyMap<string, string>>()
        argumentsBlockTypesCache.set(sourceIndex, sourceCache)
    }
    const cached = sourceCache.get(fnScope)
    if (cached != null) {
        return cached
    }

    const result = new Map<string, string>()
    if (fnScope.argumentsBlocks.length === 0) {
        sourceCache.set(fnScope, result)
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
            const attrs = tokenizeArgumentsAttributes(text.slice(ws.offset + 1, afterAttr - 1))
            // Skip `arguments (Output)` and `arguments (Repeating)` blocks for scalar input variable typing
            if (attrs.has('output') || attrs.has('repeating')) {
                continue
            }
            bodyStart = afterAttr
        }
        // Trim trailing `end` (allowing both multi-line and single-line `arguments; ...; end` blocks)
        let bodyEnd = endOffset
        while (bodyEnd > bodyStart && /\s/.test(text[bodyEnd - 1])) {
            bodyEnd -= 1
        }
        if (
            bodyEnd - 3 >= bodyStart &&
            text.slice(bodyEnd - 3, bodyEnd) === 'end' &&
            (bodyEnd - 4 < bodyStart || !/[A-Za-z0-9_]/.test(text[bodyEnd - 4]))
        ) {
            bodyEnd -= 3
        }
        const bodyText = text.slice(bodyStart, bodyEnd)
        for (const rawLine of splitArgumentsBlockStatements(bodyText)) {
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
                const headerEndOffset = findFunctionHeaderEndOffset(sourceIndex, fnScope)
                for (const def of varInfo.definitions) {
                    const inHeader = sourceIndex.positionToOffset(def.range.start) < headerEndOffset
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
    sourceCache.set(fnScope, result)
    return result
}

const argumentsOutputTypesCache = new WeakMap<SourceIndex, WeakMap<MatlabFunctionScopeInfo, ReadonlyMap<string, string>>>()

/**
 * Extracts explicit declared output class/type annotations from `arguments (Output)` blocks
 * on `fnScope` (skipping `arguments (Output, Repeating)` blocks). Because MATLAB validates
 * `arguments (Output)` at function return, body reassignments do not invalidate the return type.
 */
export function parseArgumentsOutputTypes (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): ReadonlyMap<string, string> {
    let sourceCache = argumentsOutputTypesCache.get(sourceIndex)
    if (sourceCache == null) {
        sourceCache = new WeakMap<MatlabFunctionScopeInfo, ReadonlyMap<string, string>>()
        argumentsOutputTypesCache.set(sourceIndex, sourceCache)
    }
    const cached = sourceCache.get(fnScope)
    if (cached != null) {
        return cached
    }

    const result = new Map<string, string>()
    if (fnScope.argumentsBlocks.length === 0) {
        sourceCache.set(fnScope, result)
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
        if (ws.unterminatedContinuation || text[ws.offset] !== '(') {
            continue
        }
        const afterAttr = skipBalancedDelimited(text, ws.offset)
        if (afterAttr < 0 || afterAttr > endOffset) {
            continue
        }
        const attrs = tokenizeArgumentsAttributes(text.slice(ws.offset + 1, afterAttr - 1))
        if (!attrs.has('output') || attrs.has('repeating')) {
            continue
        }
        bodyStart = afterAttr
        let bodyEnd = endOffset
        while (bodyEnd > bodyStart && /\s/.test(text[bodyEnd - 1])) {
            bodyEnd -= 1
        }
        if (
            bodyEnd - 3 >= bodyStart &&
            text.slice(bodyEnd - 3, bodyEnd) === 'end' &&
            (bodyEnd - 4 < bodyStart || !/[A-Za-z0-9_]/.test(text[bodyEnd - 4]))
        ) {
            bodyEnd -= 3
        }
        const bodyText = text.slice(bodyStart, bodyEnd)
        for (const stmt of splitArgumentsBlockStatements(bodyText)) {
            const parsed = parseTypedEntryLine(stmt)
            if (parsed == null) {
                continue
            }
            result.set(parsed.name, parsed.typeName)
        }
    }
    sourceCache.set(fnScope, result)
    return result
}

/**
 * Returns the explicit `arguments (Output)` declared type for the first output parameter
 * of `fnScope`, if declared.
 */
export function getPrimaryArgumentsOutputType (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): string | undefined {
    const [firstOut] = fnScope.outputArgs
    if (firstOut == null) {
        return undefined
    }
    const outputTypes = parseArgumentsOutputTypes(sourceIndex, fnScope)
    return outputTypes.get(firstOut)
}

const typedPropertiesCache = new WeakMap<SourceIndex, WeakMap<MatlabClassInfo, ReadonlyMap<string, string>>>()

/**
 * Extracts explicit class type annotations from `properties` blocks on `classInfo`.
 */
export function parseTypedProperties (
    sourceIndex: SourceIndex,
    classInfo: MatlabClassInfo | undefined
): ReadonlyMap<string, string> {
    const result = new Map<string, string>()
    if (classInfo == null) {
        return result
    }
    let sourceCache = typedPropertiesCache.get(sourceIndex)
    if (sourceCache == null) {
        sourceCache = new WeakMap<MatlabClassInfo, ReadonlyMap<string, string>>()
        typedPropertiesCache.set(sourceIndex, sourceCache)
    }
    const cached = sourceCache.get(classInfo)
    if (cached != null) {
        return cached
    }

    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        sourceCache.set(classInfo, result)
        return result
    }
    for (const prop of classInfo.properties.values()) {
        // A property with a `get.<propName>` accessor can return a subclass or arbitrary value
        // without the typed-property declaration constraining what callers observe at runtime.
        if (classInfo.functionScopes.has(`get.${prop.name}`)) {
            continue
        }
        const lineIdx = prop.range.start.line
        const lineText = sourceIndex.lineText(lineIdx)
        const parsed = parseTypedEntryLine(lineText)
        if (parsed != null && parsed.name === prop.name) {
            result.set(prop.name, parsed.typeName)
        }
    }
    sourceCache.set(classInfo, result)
    return result
}

/**
 * Returns `true` ONLY when a built-in primitive/datatype (`primitiveTypeName`) is provably
 * incompatible with `targetClassKey` and all of its inheriting subclasses (accounting for user
 * classes that subclass built-in types such as `classdef MyDouble < double`, as well as incomplete
 * upward superclasses that could transitively inherit from `primitiveTypeName`).
 */
export function isPrimitiveTypeProvablyIncompatible (
    primitiveTypeName: string,
    targetClassKey: string,
    targetQualifiedClassName: string,
    hierarchy: ClassHierarchyIndex | null,
    inheritingSubclassKeys: ReadonlySet<string>
): boolean {
    const lowerPrim = primitiveTypeName.toLowerCase()
    if (!BUILTIN_PRIMITIVE_TYPES.has(lowerPrim)) {
        return false
    }
    if (hierarchy == null) {
        return false
    }
    if (targetQualifiedClassName.toLowerCase() === lowerPrim) {
        return false
    }
    if (
        !hierarchy.hasCompleteUpwardAncestry(targetClassKey) ||
        hierarchy.hasTransitiveAncestorByNameCaseInsensitive(targetClassKey, lowerPrim)
    ) {
        return false
    }
    for (const subKey of inheritingSubclassKeys) {
        if (
            !hierarchy.hasCompleteUpwardAncestry(subKey) ||
            hierarchy.hasTransitiveAncestorByNameCaseInsensitive(subKey, lowerPrim)
        ) {
            return false
        }
    }
    return true
}

/**
 * Returns `true` ONLY when an already-resolved workspace class (`typeClassKey`) is provably
 * incompatible with `targetClassKey`, without re-expanding names through any caller's `activeImports`.
 */
export function isWorkspaceClassKeyProvablyIncompatible (
    typeClassKey: string,
    targetClassKey: string,
    hierarchy: ClassHierarchyIndex | null,
    inheritingSubclassKeys: ReadonlySet<string>
): boolean {
    if (hierarchy == null) {
        return false
    }
    const typeNode = hierarchy.getWorkspaceClass(typeClassKey)
    if (typeNode == null) {
        return false
    }
    if (typeNode.canonicalKey === targetClassKey || inheritingSubclassKeys.has(typeNode.canonicalKey)) {
        return false
    }
    // Check upward completeness and ancestry on targetClassKey and every inheriting subclass
    // (an unresolved/unknown/cyclic superclass on target could transitively inherit from typeNode).
    if (
        !hierarchy.hasCompleteUpwardAncestry(targetClassKey) ||
        hierarchy.hasTransitiveAncestorByName(targetClassKey, typeNode.qualifiedName)
    ) {
        return false
    }
    for (const subKey of inheritingSubclassKeys) {
        if (
            !hierarchy.hasCompleteUpwardAncestry(subKey) ||
            hierarchy.hasTransitiveAncestorByName(subKey, typeNode.qualifiedName)
        ) {
            return false
        }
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
    if (activeImports?.isAmbiguous === true) {
        return false
    }
    if (hierarchy == null) {
        return false
    }

    let resolvedTypeName = declaredType
    let matchedViaExactImport = false
    if (activeImports != null) {
        const parts = declaredType.split('.')
        const exact = activeImports.exactByAlias.get(parts[0])
        if (exact != null) {
            resolvedTypeName = parts.length > 1 ? `${exact}.${parts.slice(1).join('.')}` : exact
            matchedViaExactImport = true
        } else if (activeImports.wildcardPrefixes.length > 0) {
            // Wildcard imports can shadow bare workspace classes or builtins with external package classes;
            // scan every wildcard prefix without early break and fail closed whenever multiple or
            // unverified external candidates could exist.
            const wildcardMatches = new Set<string>()
            for (const wc of activeImports.wildcardPrefixes) {
                const candidate = `${wc}.${declaredType}`
                if (candidate === targetQualifiedClassName) {
                    return false
                }
                const nodes = hierarchy.getWorkspaceClassesByQualifiedName(candidate)
                if (nodes.length > 1) {
                    return false
                }
                if (nodes.length === 1) {
                    wildcardMatches.add(nodes[0].canonicalKey)
                }
            }
            if (wildcardMatches.size !== 1) {
                return false
            }
            // Even with one workspace match, multiple wildcard prefixes could hide an external shadowing class
            if (activeImports.wildcardPrefixes.length > 1) {
                return false
            }
            const [onlyKey] = wildcardMatches
            return isWorkspaceClassKeyProvablyIncompatible(
                onlyKey,
                targetClassKey,
                hierarchy,
                inheritingSubclassKeys
            )
        }
    }

    if (resolvedTypeName === targetQualifiedClassName) {
        return false
    }

    // Resolve resolvedTypeName against workspace classes first (workspace classes can shadow builtins)
    const matchingNodes: readonly WorkspaceClassNode[] = hierarchy.getWorkspaceClassesByQualifiedName(resolvedTypeName)
    if (matchingNodes.length > 1) {
        return false
    }
    if (matchingNodes.length === 1) {
        return isWorkspaceClassKeyProvablyIncompatible(
            matchingNodes[0].canonicalKey,
            targetClassKey,
            hierarchy,
            inheritingSubclassKeys
        )
    }

    if (!matchedViaExactImport && !resolvedTypeName.includes('.') && BUILTIN_PRIMITIVE_TYPES.has(resolvedTypeName.toLowerCase())) {
        return isPrimitiveTypeProvablyIncompatible(
            resolvedTypeName,
            targetClassKey,
            targetQualifiedClassName,
            hierarchy,
            inheritingSubclassKeys
        )
    }

    return false
}
