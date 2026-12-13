// Copyright 2026 The MathWorks, Inc.

import { Range } from 'vscode-languageserver'
import {
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange
} from './FileInfoIndex'
import {
    EMPTY_SCOPE_IMPORT_TABLE,
    getBlockCommentMarkerOnLine,
    isMemberDotAt,
    isTransposeQuote,
    parseExactStringLiteralSpan,
    parseGlobalDeclarations,
    parsePersistentDeclarations,
    parseScopeImports,
    readCallArguments,
    readDottedIdentifierAt,
    readIdentifierAt,
    ScopeImportTable,
    skipBalancedDelimited,
    skipBlockCommentFromLineStart,
    skipDoubleQuotedString,
    skipLineComment,
    skipSingleQuotedCharVector,
    skipWhitespaceAndContinuations,
    SourceIndex,
    splitTopLevelSpans,
    TextSpan,
    trimCodeSpan
} from './MatlabSourceRecovery'
import {
    analyzeFileDynamicDispatch,
    FileDynamicDispatchAnalysis
} from './DynamicDispatchAnalyzer'
import { hasNestedMutationOfVar } from './StaticReceiverTypeResolver'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

// ============================================================================
// Public IR Types
// ============================================================================

export interface FieldSyntaxIssue {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly reason: string
}

export interface KeyLiteralItem {
    readonly key: string
    readonly range: Range
}

export type StructLiteralShape = 'scalar' | 'non_scalar' | 'unknown_cell' | 'conversion'

export interface StructLiteralEntry {
    readonly key: string
    readonly keyRange: Range
    readonly value: FieldExpr
}

export type FieldExpr =
    | {
        readonly kind: 'literal'
        readonly scalarType: 'string' | 'numeric_or_logical'
        readonly stringValue?: string
        readonly quoteStyle?: 'single' | 'double'
        readonly innerRange?: Range
        readonly range: Range
    }
    | {
        readonly kind: 'cell_literal'
        readonly elements: readonly FieldExpr[]
        readonly isSingleton: boolean
        readonly isEmpty: boolean
        readonly range: Range
    }
    | {
        readonly kind: 'var'
        readonly name: string
        readonly range: Range
    }
    | {
        readonly kind: 'dotted_access'
        readonly rootName: string
        readonly path: readonly string[]
        readonly componentRanges: readonly Range[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'dynamic_field'
        readonly base: FieldExpr
        readonly keyExpr: FieldExpr
        readonly keyVarName?: string
        readonly keyRange: Range
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'indexed_access'
        readonly base: FieldExpr
        readonly indexKind: 'paren' | 'brace'
        readonly indexExprs: readonly FieldExpr[]
        readonly trailingSegments: ReadonlyArray< | { readonly kind: 'static', readonly name: string, readonly range: Range }
        | { readonly kind: 'dynamic', readonly keyExpr: FieldExpr, readonly keyVarName?: string, readonly keyRange: Range }
        | { readonly kind: 'index', readonly indexKind: 'paren' | 'brace', readonly indexExprs: readonly FieldExpr[], readonly range: Range }>
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'struct_literal'
        readonly shape: StructLiteralShape
        readonly entries: readonly StructLiteralEntry[]
        readonly dynamicKeyExprs: readonly FieldExpr[]
        readonly conversionArg?: FieldExpr
        readonly shapeReason?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'isfield'
        readonly base: FieldExpr
        readonly literalKeys?: readonly KeyLiteralItem[]
        readonly dynamicKey?: FieldExpr
        readonly keyVarName?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'fieldnames'
        readonly base: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'rmfield'
        readonly base: FieldExpr
        readonly literalKeys?: readonly KeyLiteralItem[]
        readonly dynamicKey?: FieldExpr
        readonly keyVarName?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'setfield'
        readonly base: FieldExpr
        readonly literalPath?: readonly KeyLiteralItem[]
        readonly valueExpr?: FieldExpr
        readonly isDynamicOrIndexed: boolean
        readonly dynamicReason?: string
        readonly keyVarNames: readonly string[]
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'getfield'
        readonly base: FieldExpr
        readonly literalPath?: readonly KeyLiteralItem[]
        readonly isDynamicOrIndexed: boolean
        readonly dynamicReason?: string
        readonly keyVarNames: readonly string[]
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'orderfields'
        readonly base: FieldExpr
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'call'
        readonly calleeName: string
        readonly calleeComponents: readonly NamedRange[]
        readonly args: readonly FieldExpr[]
        readonly isCommandSyntax: boolean
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'anonymous_func'
        readonly params: readonly string[]
        readonly bodyExpr: FieldExpr
        readonly capturedVars: readonly string[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'composite'
        readonly subExprs: readonly FieldExpr[]
        readonly isProvenNonCellScalar: boolean
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly range: Range
        readonly rawText: string
    }

export type AssignLhsTarget =
    | { readonly kind: 'discard', readonly range: Range }
    | { readonly kind: 'var', readonly name: string, readonly range: Range }
    | {
        readonly kind: 'dotted'
        readonly rootName: string
        readonly path: readonly string[]
        readonly componentRanges: readonly Range[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'dynamic_field'
        readonly rootName: string
        readonly staticPrefix: readonly string[]
        readonly staticPrefixRanges: readonly Range[]
        readonly keyExpr: FieldExpr
        readonly keyVarName?: string
        readonly keyRange: Range
        readonly trailingStatic: readonly string[]
        readonly trailingExprs?: readonly FieldExpr[]
        readonly hasTrailingDynamicOrIndex?: boolean
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'indexed'
        readonly rootName: string
        readonly staticPrefix: readonly string[]
        readonly indexKind: 'paren' | 'brace'
        readonly indexExprs: readonly FieldExpr[]
        readonly hasTrailingDynamic: boolean
        readonly trailingStatic: readonly string[]
        readonly range: Range
        readonly rawText: string
    }
    | { readonly kind: 'unsupported', readonly reason: string, readonly range: Range, readonly rawText: string }

export type FieldStmt =
    | {
        readonly kind: 'assign'
        readonly lhs: AssignLhsTarget
        readonly rhs: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'multi_assign'
        readonly targets: readonly AssignLhsTarget[]
        readonly rhs: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'expr'
        readonly expr: FieldExpr
        readonly range: Range
    }
    | {
        readonly kind: 'branch'
        readonly branchKind: 'if' | 'switch'
        readonly switchExpr?: FieldExpr
        readonly branches: ReadonlyArray<{
            readonly condExpr?: FieldExpr
            readonly isEmptyPersistentGuard?: string
            readonly body: readonly FieldStmt[]
        }>
        readonly hasElseOrOtherwise: boolean
        readonly range: Range
    }
    | {
        readonly kind: 'loop'
        readonly loopKind: 'for' | 'while'
        readonly loopVar?: string
        readonly iterOrCondExpr?: FieldExpr
        readonly body: readonly FieldStmt[]
        readonly range: Range
    }
    | {
        readonly kind: 'try_catch'
        readonly tryBody: readonly FieldStmt[]
        readonly catchVar?: string
        readonly catchBody?: readonly FieldStmt[]
        readonly range: Range
    }
    | { readonly kind: 'return', readonly range: Range }
    | { readonly kind: 'break', readonly range: Range }
    | { readonly kind: 'continue', readonly range: Range }
    | {
        readonly kind: 'clear'
        readonly targets: readonly string[] | 'all'
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'bare_load'
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'syntax_error'
        readonly issue: FieldSyntaxIssue
    }

export interface PersistentVarClassification {
    readonly name: string
    readonly mode: 'init_once' | 'mutated'
    readonly guardVar?: string
    readonly argDependent?: boolean
}

export type KeyTargetSpec =
    | { readonly paramIndex: number, readonly prefix: readonly string[] }
    | 'ambiguous'

export interface ScopeFieldIR {
    readonly scopeKey: string
    readonly qualifiedName: string
    readonly shortName: string
    readonly uri: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly parentScopeKey: string | null
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly importTable: ScopeImportTable
    readonly range: Range
    readonly isScriptGlobal: boolean
    readonly isPrimaryFunction: boolean
    readonly isClassMethod: boolean
    readonly isStaticMethod: boolean
    readonly isConstructor: boolean
    readonly inputParams: ReadonlyArray<string | null>
    readonly outputParams: ReadonlyArray<string | null>
    readonly hasVarargin: boolean
    readonly hasVarargout: boolean
    readonly persistentVars: ReadonlySet<string>
    readonly persistentClassifications: ReadonlyMap<string, PersistentVarClassification>
    readonly globalVars: ReadonlySet<string>
    readonly localFunctionNames: ReadonlySet<string>
    readonly nestedFunctionNames: ReadonlySet<string>
    readonly localVarNames: ReadonlySet<string>
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly nestedMutatedVars: ReadonlySet<string>
    readonly keyParamIndices: readonly number[]
    readonly keyTargetSpecByKeyParam: ReadonlyMap<number, KeyTargetSpec>
    readonly alwaysThrows: boolean
    readonly statements: readonly FieldStmt[]
    readonly syntaxIssues: readonly FieldSyntaxIssue[]
    readonly hasLocalEvalTaint: boolean
    readonly hasCallerWorkspaceMutation: boolean
    readonly hasBaseWorkspaceMutation: boolean
    readonly localEvalRanges: ReadonlyArray<{ readonly range: Range, readonly expression: string, readonly reason: string }>
    readonly callerEvalRanges: ReadonlyArray<{ readonly range: Range, readonly expression: string, readonly reason: string }>
    readonly baseEvalRanges: ReadonlyArray<{ readonly range: Range, readonly expression: string, readonly reason: string }>
}

export interface FileFieldPathIR {
    readonly uri: string
    readonly canonicalKey: string
    readonly codeInfo: MatlabCodeInfo
    readonly sourceIndex: SourceIndex
    readonly scopes: readonly ScopeFieldIR[]
    readonly scopesByKey: ReadonlyMap<string, ScopeFieldIR>
    readonly dynamicDispatch: FileDynamicDispatchAnalysis
    readonly syntaxIssues: readonly FieldSyntaxIssue[]
}

// ============================================================================
// Constants & Helpers
// ============================================================================

const SPECIAL_BUILTINS = new Set([
    'struct',
    'isfield',
    'fieldnames',
    'rmfield',
    'setfield',
    'getfield',
    'orderfields',
    'error',
    'rethrow',
    'clear',
    'clearvars',
    'load'
])

const PROVEN_NON_CELL_BUILTINS = new Set([
    'string', 'char', 'double', 'single', 'logical', 'int8', 'uint8', 'int16', 'uint16',
    'int32', 'uint32', 'int64', 'uint64', 'zeros', 'ones', 'nan', 'inf', 'true', 'false',
    'numel', 'length', 'size', 'isempty', 'isscalar', 'isstruct', 'isstring', 'ischar',
    'isnumeric', 'isfinite', 'isnan', 'isreal', 'islogical', 'ismissing', 'ismember',
    'isequal', 'sum', 'mean', 'abs', 'real', 'imag', 'max', 'min', 'log10', 'sqrt', 'rand',
    'randn', 'floor', 'ceil', 'round', 'mod', 'rem', 'sprintf', 'strcmp', 'strcmpi'
])

const IDENT_START_RE = /[A-Za-z]/
const NUMBER_LITERAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?[iIjJ]?$/

const MATLAB_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

const MAX_EXPR_DEPTH = 40

const irCache = new WeakMap<MatlabCodeInfo, { readonly normalizedSourceText: string, readonly ir: FileFieldPathIR }>()

export function getCachedOrExtractFileFieldPathIR (
    codeInfo: MatlabCodeInfo,
    normalizedSourceText: string,
    fileFsPath: string,
    inheritNestedImports = true
): FileFieldPathIR {
    const cached = irCache.get(codeInfo)
    if (cached != null && cached.normalizedSourceText === normalizedSourceText) {
        return cached.ir
    }
    const ir = extractFileFieldPathIR(codeInfo, normalizedSourceText, fileFsPath, inheritNestedImports)
    irCache.set(codeInfo, { normalizedSourceText, ir })
    return ir
}

// ============================================================================
// Multiline Function Header Parser (preserving positional order & `~`)
// ============================================================================

export interface ParsedFunctionHeader {
    readonly inputParams: ReadonlyArray<string | null>
    readonly outputParams: ReadonlyArray<string | null>
    readonly hasVarargin: boolean
    readonly hasVarargout: boolean
    readonly bodyStartOffset: number
    readonly malformedReason?: string
}

function parseParamList (text: string, start: number, end: number, allowWhitespaceSep: boolean): {
    readonly params: Array<string | null>
    readonly hasVararg: boolean
    readonly malformed: boolean
} {
    const params: Array<string | null> = []
    let hasVararg = false
    let i = start
    let expectingParam = true
    let sawAnyParam = false
    let sawCommaSinceParam = false
    let sawSeparatorSinceParam = true
    while (i < end) {
        const beforeWs = i
        const ws = skipWhitespaceAndContinuations(text, i, false)
        if (ws.unterminatedContinuation) {
            return { params, hasVararg, malformed: true }
        }
        if (ws.offset > beforeWs) {
            sawSeparatorSinceParam = true
        }
        i = ws.offset
        if (i >= end) {
            break
        }
        const ch = text[i]
        if (ch === ',') {
            if (expectingParam) {
                return { params, hasVararg, malformed: true }
            }
            expectingParam = true
            sawCommaSinceParam = true
            sawSeparatorSinceParam = true
            i += 1
            continue
        }
        if (!expectingParam && (!allowWhitespaceSep || !sawSeparatorSinceParam)) {
            return { params, hasVararg, malformed: true }
        }
        if (ch === '~') {
            params.push(null)
            expectingParam = false
            sawAnyParam = true
            sawCommaSinceParam = false
            sawSeparatorSinceParam = false
            i += 1
            continue
        }
        const id = readIdentifierAt(text, i)
        if (id == null || id.endOffset > end) {
            return { params, hasVararg, malformed: true }
        }
        if (id.name === 'varargin' || id.name === 'varargout') {
            hasVararg = true
        }
        params.push(id.name)
        expectingParam = false
        sawAnyParam = true
        sawCommaSinceParam = false
        sawSeparatorSinceParam = false
        i = id.endOffset
    }
    if (sawAnyParam && sawCommaSinceParam) {
        return { params, hasVararg, malformed: true }
    }
    return { params, hasVararg, malformed: false }
}

export function parseFunctionHeader (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): ParsedFunctionHeader {
    const text = sourceIndex.text
    const scopeStart = sourceIndex.positionToOffset(fnScope.range.start)
    const scopeEnd = sourceIndex.positionToOffset(fnScope.range.end)
    const nameStart = sourceIndex.positionToOffset(fnScope.declarationNameId.range.start)
    const nameEnd = sourceIndex.positionToOffset(fnScope.declarationNameId.range.end)

    const outputParams: Array<string | null> = []
    let hasVarargout = false
    let malformedReason: string | undefined

    // Inspect text between `function` keyword and `declarationNameId` for `[a, ~, c] =` or `out =`
    const kw = readIdentifierAt(text, scopeStart)
    const afterKw = kw != null && kw.name === 'function' ? kw.endOffset : scopeStart
    if (nameStart > afterKw) {
        const prefixSpan = trimCodeSpan(text, afterKw, nameStart)
        if (prefixSpan != null) {
            const prefixText = text.slice(prefixSpan.startOffset, prefixSpan.endOffset)
            const eqIdx = prefixText.lastIndexOf('=')
            if (eqIdx >= 0) {
                const lhsTrim = trimCodeSpan(text, prefixSpan.startOffset, prefixSpan.startOffset + eqIdx)
                if (lhsTrim != null) {
                    if (text[lhsTrim.startOffset] === '[' && text[lhsTrim.endOffset - 1] === ']') {
                        const parsed = parseParamList(text, lhsTrim.startOffset + 1, lhsTrim.endOffset - 1, true)
                        outputParams.push(...parsed.params)
                        hasVarargout = parsed.hasVararg
                        if (parsed.malformed) {
                            malformedReason = 'Malformed function output parameter list.'
                        }
                    } else if (text[lhsTrim.startOffset] === '~') {
                        outputParams.push(null)
                    } else {
                        const singleOut = readIdentifierAt(text, lhsTrim.startOffset)
                        if (singleOut != null && singleOut.endOffset === lhsTrim.endOffset) {
                            outputParams.push(singleOut.name)
                            if (singleOut.name === 'varargout') {
                                hasVarargout = true
                            }
                        } else {
                            malformedReason = 'Malformed function output specification.'
                        }
                    }
                }
            }
        }
    }

    const inputParams: Array<string | null> = []
    let hasVarargin = false
    let headerEnd = nameEnd
    const wsAfterName = skipWhitespaceAndContinuations(text, nameEnd, false)
    if (wsAfterName.unterminatedContinuation) {
        malformedReason = malformedReason ?? 'Unterminated line continuation in function header.'
    } else if (text[wsAfterName.offset] === '(') {
        const closeParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (closeParen > 0 && closeParen <= scopeEnd) {
            const parsed = parseParamList(text, wsAfterName.offset + 1, closeParen - 1, false)
            inputParams.push(...parsed.params)
            hasVarargin = parsed.hasVararg
            headerEnd = closeParen
            if (parsed.malformed) {
                malformedReason = malformedReason ?? 'Malformed function input parameter list.'
            }
        } else {
            malformedReason = malformedReason ?? 'Unterminated function input parameter list.'
        }
    }

    // Advance past optional trailing separator / comment / newline on header line
    let bodyStart = headerEnd
    while (bodyStart < scopeEnd && (text[bodyStart] === ' ' || text[bodyStart] === '\t')) {
        bodyStart += 1
    }
    if (bodyStart < scopeEnd && (text[bodyStart] === ',' || text[bodyStart] === ';')) {
        bodyStart += 1
    } else if (bodyStart < scopeEnd && text[bodyStart] === '%') {
        bodyStart = Math.min(scopeEnd, skipLineComment(text, bodyStart))
        if (bodyStart < scopeEnd && text[bodyStart] === '\n') {
            bodyStart += 1
        }
    } else if (bodyStart < scopeEnd && text[bodyStart] === '\n') {
        bodyStart += 1
    }

    return {
        inputParams,
        outputParams,
        hasVarargin,
        hasVarargout,
        bodyStartOffset: bodyStart,
        malformedReason
    }
}

// ============================================================================
// Low-Level Statement Splitter & Scope Body Scanner
// ============================================================================

interface RawStatement {
    readonly startOffset: number
    readonly endOffset: number
}

interface ExcludedSpan {
    readonly startOffset: number
    readonly endOffset: number
}

function isInsideExcluded (offset: number, excluded: readonly ExcludedSpan[]): ExcludedSpan | null {
    for (const ex of excluded) {
        if (offset >= ex.startOffset && offset < ex.endOffset) {
            return ex
        }
    }
    return null
}

/**
 * Splits a MATLAB scope body into top-level logical statements while respecting:
 * - delimiter nesting depth `()`, `[]`, `{}` (so `end` inside `badCfgs{end + 1}` stays inside the statement)
 * - comments (`%`, `%{ ... %}`), strings (`"..."`, non-transpose `'...'`), `...` continuations
 * - excluded sub-spans (nested function definitions, `arguments` blocks, classdef blocks)
 * - multi-statement lines separated by `;` or `,`
 * - inline control keywords (`if cond, stmt; end`, `else stmt`, `try stmt catch e stmt end`)
 */
function scanRawStatements (
    text: string,
    bodyStart: number,
    bodyEnd: number,
    excluded: readonly ExcludedSpan[],
    uri: string,
    sourceIndex: SourceIndex,
    syntaxIssues: FieldSyntaxIssue[]
): RawStatement[] {
    const stmts: RawStatement[] = []
    let i = bodyStart
    let stmtStart = -1
    let depth = 0

    const flushStmt = (endOff: number): void => {
        if (stmtStart >= 0 && endOff > stmtStart) {
            const trimmed = trimCodeSpan(text, stmtStart, endOff)
            if (trimmed != null) {
                stmts.push({ startOffset: trimmed.startOffset, endOffset: trimmed.endOffset })
            }
        }
        stmtStart = -1
    }

    while (i < bodyEnd) {
        const ex = isInsideExcluded(i, excluded)
        if (ex != null) {
            if (depth === 0) {
                flushStmt(i)
            }
            i = Math.min(bodyEnd, ex.endOffset)
            continue
        }

        const ch = text[i]
        if (ch === ' ' || ch === '\t' || ch === '\r') {
            i += 1
            continue
        }
        if (ch === '\n') {
            if (depth === 0) {
                flushStmt(i)
            }
            i += 1
            continue
        }
        if (ch === '%') {
            if (depth === 0) {
                flushStmt(i)
            }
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
            const afterCont = skipLineComment(text, i + 3)
            if (afterCont >= bodyEnd || text[afterCont] !== '\n') {
                syntaxIssues.push({
                    uri,
                    range: sourceIndex.rangeFromOffsets(i, Math.min(bodyEnd, i + 3)),
                    expression: '...',
                    reason: 'Unterminated line continuation in statement.'
                })
                i = bodyEnd
                break
            }
            i = afterCont + 1
            continue
        }

        if (stmtStart < 0) {
            stmtStart = i
        }

        if (ch === '"') {
            const next = skipDoubleQuotedString(text, i)
            const clamped = Math.min(bodyEnd, next)
            if (clamped <= i + 1 || text[clamped - 1] !== '"') {
                syntaxIssues.push({
                    uri,
                    range: sourceIndex.rangeFromOffsets(i, Math.min(bodyEnd, i + 16)),
                    expression: text.slice(i, Math.min(bodyEnd, i + 16)),
                    reason: 'Unterminated double-quoted string literal.'
                })
            }
            i = clamped
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            const next = skipSingleQuotedCharVector(text, i)
            const clamped = Math.min(bodyEnd, next)
            if (clamped <= i + 1 || text[clamped - 1] !== '\'') {
                syntaxIssues.push({
                    uri,
                    range: sourceIndex.rangeFromOffsets(i, Math.min(bodyEnd, i + 16)),
                    expression: text.slice(i, Math.min(bodyEnd, i + 16)),
                    reason: 'Unterminated single-quoted character vector.'
                })
            }
            i = clamped
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
            i += 1
            continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            if (depth === 0) {
                syntaxIssues.push({
                    uri,
                    range: sourceIndex.rangeFromOffsets(i, i + 1),
                    expression: ch,
                    reason: `Unmatched closing delimiter "${ch}".`
                })
                flushStmt(i)
                i += 1
                continue
            }
            depth -= 1
            i += 1
            continue
        }
        if (depth === 0 && (ch === ';' || ch === ',')) {
            flushStmt(i)
            i += 1
            continue
        }

        i += 1
    }

    if (depth > 0) {
        const errStart = stmtStart >= 0 ? stmtStart : Math.max(bodyStart, bodyEnd - 1)
        syntaxIssues.push({
            uri,
            range: sourceIndex.rangeFromOffsets(errStart, Math.min(bodyEnd, errStart + 40)),
            expression: text.slice(errStart, Math.min(bodyEnd, errStart + 40)).trim(),
            reason: 'Unbalanced delimiters inside scope body.'
        })
    } else {
        flushStmt(bodyEnd)
    }

    return stmts
}

// ============================================================================
// Expression Parser
// ============================================================================

interface ParseContext {
    readonly uri: string
    readonly sourceIndex: SourceIndex
    readonly text: string
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly hasWildcardImport: boolean
    readonly localVarNames: ReadonlySet<string>
    readonly lambdaParams: ReadonlySet<string>
    readonly allowTrailingFunctionEnd: boolean
    readonly syntaxIssues: FieldSyntaxIssue[]
}

function isUnshadowedBuiltin (name: string, ctx: ParseContext): boolean {
    return !ctx.shadowedBuiltins.has(name) && !ctx.lambdaParams.has(name)
}

function findTopLevelAssignmentEquals (text: string, start: number, end: number): number {
    let depth = 0
    let i = start
    while (i < end) {
        const ch = text[i]
        if (ch === '"') {
            i = Math.min(end, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(end, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === '%') {
            i = Math.min(end, skipLineComment(text, i))
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = skipLineComment(text, i + 3)
            i = Math.min(end, nl + 1)
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth = Math.max(0, depth - 1)
        } else if (depth === 0 && ch === '=') {
            const prev = i > start ? text[i - 1] : ''
            const next = i + 1 < end ? text[i + 1] : ''
            if (next !== '=' && prev !== '=' && prev !== '~' && prev !== '<' && prev !== '>') {
                return i
            }
            if (next === '=') {
                i += 2
                continue
            }
        }
        i += 1
    }
    return -1
}

function parseStringArrayOrCellstrLiterals (expr: FieldExpr): KeyLiteralItem[] | null {
    if (expr.kind === 'literal' && expr.scalarType === 'string' && expr.stringValue != null) {
        return [{ key: expr.stringValue, range: expr.innerRange ?? expr.range }]
    }
    if (expr.kind === 'cell_literal') {
        if (expr.elements.length === 0) {
            return null
        }
        const keys: KeyLiteralItem[] = []
        for (const el of expr.elements) {
            if (el.kind === 'literal' && el.scalarType === 'string' && el.stringValue != null) {
                keys.push({ key: el.stringValue, range: el.innerRange ?? el.range })
            } else {
                return null
            }
        }
        return keys
    }
    if (expr.kind === 'composite' && expr.subExprs.length > 0 && expr.rawText.startsWith('[') && expr.rawText.endsWith(']')) {
        const allDouble = expr.subExprs.every(el => el.kind === 'literal' && el.scalarType === 'string' && el.stringValue != null && el.quoteStyle === 'double')
        if (allDouble) {
            const keys: KeyLiteralItem[] = []
            for (const el of expr.subExprs) {
                if (el.kind === 'literal' && el.stringValue != null) {
                    keys.push({ key: el.stringValue, range: el.innerRange ?? el.range })
                }
            }
            return keys
        }
        const allSingle = expr.subExprs.every(el => el.kind === 'literal' && el.scalarType === 'string' && el.stringValue != null && el.quoteStyle === 'single')
        if (allSingle && !expr.rawText.includes(';')) {
            // MATLAB ['a', 'b'] concatenates into the single char vector 'ab' (unlike ["a", "b"])
            let combined = ''
            for (const el of expr.subExprs) {
                if (el.kind === 'literal' && el.stringValue != null) {
                    combined += el.stringValue
                }
            }
            return [{ key: combined, range: expr.range }]
        }
        return null
    }
    return null
}

function isProvenNonCellValueExpr (expr: FieldExpr, ctx: ParseContext): boolean {
    if (expr.kind === 'literal') {
        return true
    }
    if (expr.kind === 'struct_literal') {
        return expr.shape === 'scalar'
    }
    if (expr.kind === 'isfield') {
        return true
    }
    if (expr.kind === 'composite') {
        return expr.isProvenNonCellScalar
    }
    if (expr.kind === 'call') {
        return (
            PROVEN_NON_CELL_BUILTINS.has(expr.calleeName) &&
            !ctx.shadowedBuiltins.has(expr.calleeName) &&
            !ctx.localVarNames.has(expr.calleeName) &&
            !ctx.lambdaParams.has(expr.calleeName) &&
            !ctx.hasWildcardImport
        )
    }
    return false
}

function isProvenLiteralOne (expr: FieldExpr): boolean {
    if (expr.kind === 'literal' && expr.scalarType === 'numeric_or_logical') {
        return true
    }
    return false
}

function collectReferencedVarsInExpr (expr: FieldExpr, boundParams: ReadonlySet<string>, out: Set<string>): void {
    switch (expr.kind) {
        case 'var':
            if (!boundParams.has(expr.name)) {
                out.add(expr.name)
            }
            break
        case 'dotted_access':
            if (!boundParams.has(expr.rootName)) {
                out.add(expr.rootName)
            }
            break
        case 'dynamic_field':
            collectReferencedVarsInExpr(expr.base, boundParams, out)
            collectReferencedVarsInExpr(expr.keyExpr, boundParams, out)
            break
        case 'indexed_access':
            collectReferencedVarsInExpr(expr.base, boundParams, out)
            for (const idx of expr.indexExprs) {
                collectReferencedVarsInExpr(idx, boundParams, out)
            }
            for (const seg of expr.trailingSegments) {
                if (seg.kind === 'dynamic') {
                    collectReferencedVarsInExpr(seg.keyExpr, boundParams, out)
                } else if (seg.kind === 'index') {
                    for (const idx of seg.indexExprs) {
                        collectReferencedVarsInExpr(idx, boundParams, out)
                    }
                }
            }
            break
        case 'struct_literal':
            for (const entry of expr.entries) {
                collectReferencedVarsInExpr(entry.value, boundParams, out)
            }
            for (const dk of expr.dynamicKeyExprs) {
                collectReferencedVarsInExpr(dk, boundParams, out)
            }
            if (expr.conversionArg != null) {
                collectReferencedVarsInExpr(expr.conversionArg, boundParams, out)
            }
            break
        case 'isfield':
        case 'rmfield':
            collectReferencedVarsInExpr(expr.base, boundParams, out)
            if (expr.dynamicKey != null) {
                collectReferencedVarsInExpr(expr.dynamicKey, boundParams, out)
            }
            break
        case 'fieldnames':
            collectReferencedVarsInExpr(expr.base, boundParams, out)
            break
        case 'setfield':
        case 'getfield':
        case 'orderfields':
            for (const a of expr.allArgs) {
                collectReferencedVarsInExpr(a, boundParams, out)
            }
            break
        case 'call':
            for (const a of expr.args) {
                collectReferencedVarsInExpr(a, boundParams, out)
            }
            break
        case 'anonymous_func': {
            const innerBound = new Set(boundParams)
            for (const p of expr.params) {
                innerBound.add(p)
            }
            collectReferencedVarsInExpr(expr.bodyExpr, innerBound, out)
            break
        }
        case 'cell_literal':
            for (const el of expr.elements) {
                collectReferencedVarsInExpr(el, boundParams, out)
            }
            break
        case 'composite':
            for (const sub of expr.subExprs) {
                collectReferencedVarsInExpr(sub, boundParams, out)
            }
            break
        case 'literal':
        case 'unsupported':
            break
    }
}

function parseCellLiteralExpr (span: TextSpan, ctx: ParseContext, depth: number): FieldExpr {
    const innerStart = span.startOffset + 1
    const innerEnd = span.endOffset - 1
    const range = ctx.sourceIndex.rangeFromOffsets(span.startOffset, span.endOffset)
    const { spans, hasEmpty } = splitTopLevelSpans(ctx.text, innerStart, innerEnd, ';,')
    if (spans.length === 0 && !hasEmpty) {
        return { kind: 'cell_literal', elements: [], isSingleton: false, isEmpty: true, range }
    }
    const elements: FieldExpr[] = []
    for (const elSpan of spans) {
        // Also detect whitespace-separated cell elements like `{1 2}`
        const wsSplit = splitWhitespaceMatrixItems(ctx.text, elSpan.startOffset, elSpan.endOffset)
        if (wsSplit.length > 1) {
            for (const sub of wsSplit) {
                elements.push(parseExpression(sub.startOffset, sub.endOffset, ctx, depth + 1))
            }
        } else {
            elements.push(parseExpression(elSpan.startOffset, elSpan.endOffset, ctx, depth + 1))
        }
    }
    return {
        kind: 'cell_literal',
        elements,
        isSingleton: !hasEmpty && elements.length === 1,
        isEmpty: elements.length === 0,
        range
    }
}

function splitWhitespaceMatrixItems (text: string, start: number, end: number): TextSpan[] {
    // Splits top-level whitespace-separated items inside `[a b]` or `{a b}` while NOT splitting
    // binary operator expressions like `a + b` or `end + 1`.
    const items: TextSpan[] = []
    let depth = 0
    let curStart = -1
    let prevNonSpaceCh = ''
    let i = start

    const isBinaryOpChar = (ch: string): boolean => (
        ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '\\' || ch === '^' ||
        ch === '&' || ch === '|' || ch === '=' || ch === '<' || ch === '>' || ch === ':'
    )

    while (i < end) {
        const ch = text[i]
        if (ch === '"' || (ch === '\'' && !isTransposeQuote(text, i))) {
            if (curStart < 0) {
                curStart = i
            }
            i = Math.min(end, ch === '"' ? skipDoubleQuotedString(text, i) : skipSingleQuotedCharVector(text, i))
            prevNonSpaceCh = ch
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = skipLineComment(text, i + 3)
            i = Math.min(end, nl + 1)
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            if (curStart < 0) {
                curStart = i
            }
            depth += 1
            prevNonSpaceCh = ch
            i += 1
            continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            depth = Math.max(0, depth - 1)
            prevNonSpaceCh = ch
            i += 1
            continue
        }
        if (depth === 0 && (ch === ' ' || ch === '\t')) {
            const ws = skipWhitespaceAndContinuations(text, i, false)
            const nextCh = ws.offset < end ? text[ws.offset] : ''
            if (
                curStart >= 0 &&
                nextCh !== '' &&
                !isBinaryOpChar(prevNonSpaceCh) &&
                !isBinaryOpChar(nextCh) &&
                !(prevNonSpaceCh === '.' && nextCh === '(')
            ) {
                const trimmed = trimCodeSpan(text, curStart, i)
                if (trimmed != null) {
                    items.push(trimmed)
                }
                curStart = -1
            }
            i = Math.min(end, ws.offset)
            continue
        }
        if (curStart < 0) {
            curStart = i
        }
        prevNonSpaceCh = ch
        i += 1
    }
    if (curStart >= 0) {
        const trimmed = trimCodeSpan(text, curStart, end)
        if (trimmed != null) {
            items.push(trimmed)
        }
    }
    return items
}

function parseSpecialBuiltinCall (
    calleeName: string,
    args: readonly FieldExpr[],
    argSpans: readonly TextSpan[],
    fullRange: Range,
    rawText: string,
    ctx: ParseContext
): FieldExpr | null {
    if (!isUnshadowedBuiltin(calleeName, ctx)) {
        return null
    }

    if (calleeName === 'struct') {
        if (args.length === 0) {
            return {
                kind: 'struct_literal',
                shape: 'scalar',
                entries: [],
                dynamicKeyExprs: [],
                range: fullRange,
                rawText
            }
        }
        if (args.length === 1) {
            return {
                kind: 'struct_literal',
                shape: 'conversion',
                entries: [],
                dynamicKeyExprs: [],
                conversionArg: args[0],
                shapeReason: 'struct(expr) conversion cannot be statically decomposed into scalar literal fields.',
                range: fullRange,
                rawText
            }
        }
        if (args.length % 2 !== 0) {
            return {
                kind: 'struct_literal',
                shape: 'unknown_cell',
                entries: [],
                dynamicKeyExprs: args,
                shapeReason: 'Odd argument count in struct(...) call (possible varargin/cell expansion).',
                range: fullRange,
                rawText
            }
        }

        const entries: StructLiteralEntry[] = []
        const dynamicKeyExprs: FieldExpr[] = []
        let shape: StructLiteralShape = 'scalar'
        let shapeReason: string | undefined

        for (let idx = 0; idx < args.length; idx += 2) {
            const keyArg = args[idx]
            const valArg = args[idx + 1]
            let unwrappedVal = valArg

            if (valArg.kind === 'cell_literal') {
                if (valArg.isSingleton && valArg.elements.length === 1) {
                    // Singleton cell `{entries}` produces a SCALAR struct whose field holds `entries`
                    unwrappedVal = valArg.elements[0]
                } else {
                    // Empty `{}` or multi-element `{1, 2}` creates a non-scalar struct array
                    shape = 'non_scalar'
                    shapeReason = valArg.isEmpty
                        ? 'Empty cell argument in struct(...) creates a 0x0 non-scalar struct array.'
                        : 'Multi-element cell argument in struct(...) creates a non-scalar struct array.'
                }
            } else if (!isProvenNonCellValueExpr(valArg, ctx)) {
                if (shape === 'scalar') {
                    shape = 'unknown_cell'
                    shapeReason = `Value argument "${ctx.text.slice(argSpans[idx + 1].startOffset, argSpans[idx + 1].endOffset).trim()}" in struct(...) is not statically proven non-cell.`
                }
            }

            if (keyArg.kind === 'literal' && keyArg.scalarType === 'string' && keyArg.stringValue != null) {
                entries.push({
                    key: keyArg.stringValue,
                    keyRange: keyArg.innerRange ?? keyArg.range,
                    value: unwrappedVal
                })
            } else {
                dynamicKeyExprs.push(keyArg)
            }
        }

        return {
            kind: 'struct_literal',
            shape,
            entries,
            dynamicKeyExprs,
            shapeReason,
            range: fullRange,
            rawText
        }
    }

    if (calleeName === 'isfield' && args.length === 2) {
        const litKeys = parseStringArrayOrCellstrLiterals(args[1])
        if (litKeys != null) {
            return {
                kind: 'isfield',
                base: args[0],
                literalKeys: litKeys,
                range: fullRange,
                rawText
            }
        }
        return {
            kind: 'isfield',
            base: args[0],
            dynamicKey: args[1],
            keyVarName: args[1].kind === 'var' ? args[1].name : undefined,
            range: fullRange,
            rawText
        }
    }

    if (calleeName === 'fieldnames' && args.length >= 1) {
        return {
            kind: 'fieldnames',
            base: args[0],
            range: fullRange,
            rawText
        }
    }

    if (calleeName === 'rmfield' && args.length === 2) {
        const litKeys = parseStringArrayOrCellstrLiterals(args[1])
        if (litKeys != null) {
            return {
                kind: 'rmfield',
                base: args[0],
                literalKeys: litKeys,
                range: fullRange,
                rawText
            }
        }
        return {
            kind: 'rmfield',
            base: args[0],
            dynamicKey: args[1],
            keyVarName: args[1].kind === 'var' ? args[1].name : undefined,
            range: fullRange,
            rawText
        }
    }

    if (calleeName === 'setfield' && args.length >= 3) {
        const base = args[0]
        const valueExpr = args[args.length - 1]
        const keyArgs = args.slice(1, -1)
        const literalPath: KeyLiteralItem[] = []
        const keyVarNames: string[] = []
        let isDynamicOrIndexed = false
        let dynamicReason: string | undefined

        for (const kArg of keyArgs) {
            if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                literalPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
            } else if (kArg.kind === 'cell_literal') {
                isDynamicOrIndexed = true
                dynamicReason = 'Cell-indexed setfield(...) accesses a struct array or nested cell.'
            } else if (kArg.kind === 'literal' && kArg.scalarType === 'numeric_or_logical') {
                // Numeric index in setfield unless scalar 1 is proven -> treat conservatively as indexing
                if (isProvenLiteralOne(kArg) && ctx.text.slice(ctx.sourceIndex.positionToOffset(kArg.range.start), ctx.sourceIndex.positionToOffset(kArg.range.end)).trim() === '1') {
                    isDynamicOrIndexed = true
                    dynamicReason = 'Numeric index in setfield(...) requires scalar-struct verification.'
                } else {
                    isDynamicOrIndexed = true
                    dynamicReason = 'Numeric index in setfield(...) accesses non-scalar struct array.'
                }
            } else {
                isDynamicOrIndexed = true
                dynamicReason = 'Dynamic field key or index in setfield(...).'
                if (kArg.kind === 'var') {
                    keyVarNames.push(kArg.name)
                }
            }
        }

        return {
            kind: 'setfield',
            base,
            literalPath: !isDynamicOrIndexed && literalPath.length > 0 ? literalPath : undefined,
            valueExpr,
            isDynamicOrIndexed,
            dynamicReason,
            keyVarNames,
            allArgs: args,
            range: fullRange,
            rawText
        }
    }

    if (calleeName === 'getfield' && args.length >= 2) {
        const base = args[0]
        const keyArgs = args.slice(1)
        const literalPath: KeyLiteralItem[] = []
        const keyVarNames: string[] = []
        let isDynamicOrIndexed = false
        let dynamicReason: string | undefined

        for (const kArg of keyArgs) {
            if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                literalPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
            } else if (kArg.kind === 'cell_literal') {
                isDynamicOrIndexed = true
                dynamicReason = 'Cell-indexed getfield(...) accesses a struct array or nested cell.'
            } else if (kArg.kind === 'literal' && kArg.scalarType === 'numeric_or_logical') {
                isDynamicOrIndexed = true
                dynamicReason = 'Numeric index in getfield(...) accesses struct array or non-scalar indexing.'
            } else {
                isDynamicOrIndexed = true
                dynamicReason = 'Dynamic field key or index in getfield(...).'
                if (kArg.kind === 'var') {
                    keyVarNames.push(kArg.name)
                }
            }
        }

        return {
            kind: 'getfield',
            base,
            literalPath: !isDynamicOrIndexed && literalPath.length > 0 ? literalPath : undefined,
            isDynamicOrIndexed,
            dynamicReason,
            keyVarNames,
            allArgs: args,
            range: fullRange,
            rawText
        }
    }

    if (calleeName === 'orderfields' && args.length >= 1) {
        return {
            kind: 'orderfields',
            base: args[0],
            allArgs: args,
            range: fullRange,
            rawText
        }
    }

    return null
}

function parsePostfixChainFromAtom (
    atom: FieldExpr,
    curOffset: number,
    endOffset: number,
    atomStartOffset: number,
    ctx: ParseContext,
    depth: number
): { readonly expr: FieldExpr, readonly endOffset: number } {
    const text = ctx.text
    let current = atom
    let cur = curOffset

    while (cur < endOffset) {
        const ws = skipWhitespaceAndContinuations(text, cur, false)
        if (ws.unterminatedContinuation || ws.offset >= endOffset) {
            break
        }
        const ch = text[ws.offset]

        // Member dot `.field` or dynamic field `.(keyExpr)`
        if (isMemberDotAt(text, ws.offset)) {
            const wsAfterDot = skipWhitespaceAndContinuations(text, ws.offset + 1, false)
            if (wsAfterDot.unterminatedContinuation || wsAfterDot.offset >= endOffset) {
                break
            }
            if (text[wsAfterDot.offset] === '(') {
                const closeOff = skipBalancedDelimited(text, wsAfterDot.offset)
                if (closeOff < 0 || closeOff > endOffset) {
                    const range = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, endOffset)
                    const issue: FieldSyntaxIssue = {
                        uri: ctx.uri,
                        range,
                        expression: text.slice(atomStartOffset, endOffset).trim(),
                        reason: 'Unbalanced parentheses in dynamic field access.'
                    }
                    ctx.syntaxIssues.push(issue)
                    return {
                        expr: { kind: 'unsupported', reason: issue.reason, range, rawText: issue.expression },
                        endOffset
                    }
                }
                const keySpan = trimCodeSpan(text, wsAfterDot.offset + 1, closeOff - 1)
                if (keySpan == null) {
                    const range = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, closeOff)
                    const issue: FieldSyntaxIssue = {
                        uri: ctx.uri,
                        range,
                        expression: text.slice(atomStartOffset, closeOff).trim(),
                        reason: 'Empty dynamic field selector ".()".'
                    }
                    ctx.syntaxIssues.push(issue)
                    return {
                        expr: { kind: 'unsupported', reason: issue.reason, range, rawText: issue.expression },
                        endOffset: closeOff
                    }
                }
                const keyExpr = parseExpression(keySpan.startOffset, keySpan.endOffset, ctx, depth + 1)
                const keyRange = ctx.sourceIndex.rangeFromOffsets(keySpan.startOffset, keySpan.endOffset)
                const chainRange = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, closeOff)
                const rawText = text.slice(atomStartOffset, closeOff).trim()

                // Lower static string/char literal `s.('a')` to static dotted access when base is static!
                if (
                    keyExpr.kind === 'literal' &&
                    keyExpr.scalarType === 'string' &&
                    keyExpr.stringValue != null &&
                    /^[A-Za-z][A-Za-z0-9_]*$/.test(keyExpr.stringValue)
                ) {
                    const litRange = keyExpr.innerRange ?? keyRange
                    if (current.kind === 'var') {
                        current = {
                            kind: 'dotted_access',
                            rootName: current.name,
                            path: [keyExpr.stringValue],
                            componentRanges: [current.range, litRange],
                            range: chainRange,
                            rawText
                        }
                        cur = closeOff
                        continue
                    }
                    if (current.kind === 'dotted_access') {
                        current = {
                            kind: 'dotted_access',
                            rootName: current.rootName,
                            path: [...current.path, keyExpr.stringValue],
                            componentRanges: [...current.componentRanges, litRange],
                            range: chainRange,
                            rawText
                        }
                        cur = closeOff
                        continue
                    }
                }

                if (current.kind === 'indexed_access') {
                    current = {
                        ...current,
                        trailingSegments: [
                            ...current.trailingSegments,
                            {
                                kind: 'dynamic',
                                keyExpr,
                                keyVarName: keyExpr.kind === 'var' ? keyExpr.name : undefined,
                                keyRange
                            }
                        ],
                        range: chainRange,
                        rawText
                    }
                } else {
                    current = {
                        kind: 'dynamic_field',
                        base: current,
                        keyExpr,
                        keyVarName: keyExpr.kind === 'var' ? keyExpr.name : undefined,
                        keyRange,
                        range: chainRange,
                        rawText
                    }
                }
                cur = closeOff
                continue
            }

            const nextId = readIdentifierAt(text, wsAfterDot.offset)
            if (nextId == null || nextId.endOffset > endOffset) {
                break
            }
            const segRange = ctx.sourceIndex.rangeFromOffsets(wsAfterDot.offset, nextId.endOffset)
            const chainRange = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, nextId.endOffset)
            const rawText = text.slice(atomStartOffset, nextId.endOffset).trim()

            if (current.kind === 'var') {
                current = {
                    kind: 'dotted_access',
                    rootName: current.name,
                    path: [nextId.name],
                    componentRanges: [current.range, segRange],
                    range: chainRange,
                    rawText
                }
            } else if (current.kind === 'dotted_access') {
                current = {
                    kind: 'dotted_access',
                    rootName: current.rootName,
                    path: [...current.path, nextId.name],
                    componentRanges: [...current.componentRanges, segRange],
                    range: chainRange,
                    rawText
                }
            } else if (current.kind === 'indexed_access') {
                current = {
                    ...current,
                    trailingSegments: [
                        ...current.trailingSegments,
                        { kind: 'static', name: nextId.name, range: segRange }
                    ],
                    range: chainRange,
                    rawText
                }
            } else {
                // Static member access after call/dynamic expression
                current = {
                    kind: 'indexed_access',
                    base: current,
                    indexKind: 'paren',
                    indexExprs: [],
                    trailingSegments: [{ kind: 'static', name: nextId.name, range: segRange }],
                    range: chainRange,
                    rawText
                }
            }
            cur = nextId.endOffset
            continue
        }

        // Parenthesized call or indexing `(...)` or cell indexing `{...}`
        if ((ch === '(' || ch === '{') && ws.offset === cur) {
            const closeOff = skipBalancedDelimited(text, ws.offset)
            if (closeOff < 0 || closeOff > endOffset) {
                const range = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, endOffset)
                const issue: FieldSyntaxIssue = {
                    uri: ctx.uri,
                    range,
                    expression: text.slice(atomStartOffset, endOffset).trim(),
                    reason: `Unbalanced "${ch}" delimiter in postfix expression.`
                }
                ctx.syntaxIssues.push(issue)
                return {
                    expr: { kind: 'unsupported', reason: issue.reason, range, rawText: issue.expression },
                    endOffset
                }
            }
            const { spans } = splitTopLevelSpans(text, ws.offset + 1, closeOff - 1, ',')
            const argExprs = spans.map(s => parseExpression(s.startOffset, s.endOffset, ctx, depth + 1))
            const chainRange = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, closeOff)
            const rawText = text.slice(atomStartOffset, closeOff).trim()

            if (ch === '(' && (current.kind === 'var' || current.kind === 'dotted_access')) {
                const firstName = current.kind === 'var' ? current.name : current.rootName
                const isVar = ctx.localVarNames.has(firstName) || ctx.lambdaParams.has(firstName)
                if (!isVar) {
                    const calleeName = current.kind === 'var' ? current.name : `${current.rootName}.${current.path.join('.')}`
                    const special = current.kind === 'var'
                        ? parseSpecialBuiltinCall(calleeName, argExprs, spans, chainRange, rawText, ctx)
                        : null
                    if (special != null) {
                        current = special
                    } else {
                        const calleeComponents: NamedRange[] = current.kind === 'var'
                            ? [{ name: current.name, range: current.range }]
                            : (() => {
                                    const dottedCurrent = current
                                    return [
                                        { name: dottedCurrent.rootName, range: dottedCurrent.componentRanges[0] },
                                        ...dottedCurrent.path.map((p, idx) => ({ name: p, range: dottedCurrent.componentRanges[idx + 1] }))
                                    ]
                                })()
                        current = {
                            kind: 'call',
                            calleeName,
                            calleeComponents,
                            args: argExprs,
                            isCommandSyntax: false,
                            range: chainRange,
                            rawText
                        }
                    }
                    cur = closeOff
                    continue
                }
            }

            if (current.kind === 'indexed_access') {
                current = {
                    ...current,
                    trailingSegments: [
                        ...current.trailingSegments,
                        {
                            kind: 'index',
                            indexKind: ch === '(' ? 'paren' : 'brace',
                            indexExprs: argExprs,
                            range: ctx.sourceIndex.rangeFromOffsets(ws.offset, closeOff)
                        }
                    ],
                    range: chainRange,
                    rawText
                }
            } else {
                current = {
                    kind: 'indexed_access',
                    base: current,
                    indexKind: ch === '(' ? 'paren' : 'brace',
                    indexExprs: argExprs,
                    trailingSegments: [],
                    range: chainRange,
                    rawText
                }
            }
            cur = closeOff
            continue
        }

        // Transpose quote `'` or `.'`
        if (ch === '\'' && isTransposeQuote(text, ws.offset)) {
            cur = ws.offset + 1
            continue
        }
        if (ch === '.' && text[ws.offset + 1] === '\'') {
            cur = ws.offset + 2
            continue
        }

        break
    }

    return { expr: current, endOffset: cur }
}

function parseExpression (
    rawStart: number,
    rawEnd: number,
    ctx: ParseContext,
    depth: number
): FieldExpr {
    const trimmed = trimCodeSpan(ctx.text, rawStart, rawEnd)
    if (trimmed == null) {
        return {
            kind: 'literal',
            scalarType: 'numeric_or_logical',
            range: ctx.sourceIndex.rangeFromOffsets(rawStart, rawEnd)
        }
    }
    const range = ctx.sourceIndex.rangeFromOffsets(trimmed.startOffset, trimmed.endOffset)
    const rawText = ctx.text.slice(trimmed.startOffset, trimmed.endOffset)

    if (depth > MAX_EXPR_DEPTH) {
        const issue: FieldSyntaxIssue = {
            uri: ctx.uri,
            range,
            expression: rawText.slice(0, 80),
            reason: 'Expression nesting depth exceeded extractor limit.'
        }
        ctx.syntaxIssues.push(issue)
        return { kind: 'unsupported', reason: issue.reason, range, rawText }
    }

    // 1. Exact string / char literal
    const strLit = parseExactStringLiteralSpan(ctx.text, trimmed)
    if (strLit != null) {
        return {
            kind: 'literal',
            scalarType: 'string',
            stringValue: strLit.value,
            quoteStyle: ctx.text[trimmed.startOffset] === '"' ? 'double' : 'single',
            innerRange: ctx.sourceIndex.rangeFromOffsets(strLit.innerStartOffset, strLit.innerEndOffset),
            range
        }
    }

    // 2. Numeric / logical literal
    if (NUMBER_LITERAL_RE.test(rawText) || rawText === 'true' || rawText === 'false' || rawText === 'NaN' || rawText === 'Inf') {
        return { kind: 'literal', scalarType: 'numeric_or_logical', range }
    }

    // 3. Anonymous function `@(p1, p2) body` or named function handle `@fn`
    if (ctx.text[trimmed.startOffset] === '@') {
        const wsAfterAt = skipWhitespaceAndContinuations(ctx.text, trimmed.startOffset + 1, false)
        if (!wsAfterAt.unterminatedContinuation && ctx.text[wsAfterAt.offset] === '(') {
            const closeParam = skipBalancedDelimited(ctx.text, wsAfterAt.offset)
            if (closeParam > 0 && closeParam <= trimmed.endOffset) {
                const parsedParams = parseParamList(ctx.text, wsAfterAt.offset + 1, closeParam - 1, false)
                const paramNames = parsedParams.params.filter((p): p is string => p != null)
                const nextLambdaParams = new Set(ctx.lambdaParams)
                for (const p of paramNames) {
                    nextLambdaParams.add(p)
                }
                const bodyCtx: ParseContext = { ...ctx, lambdaParams: nextLambdaParams }
                const bodyExpr = parseExpression(closeParam, trimmed.endOffset, bodyCtx, depth + 1)
                const captured = new Set<string>()
                collectReferencedVarsInExpr(bodyExpr, new Set(paramNames), captured)
                return {
                    kind: 'anonymous_func',
                    params: paramNames,
                    bodyExpr,
                    capturedVars: Array.from(captured),
                    range,
                    rawText
                }
            }
        }
        return { kind: 'literal', scalarType: 'numeric_or_logical', range }
    }

    // 4. Parenthesized single expression `(expr)` (if enclosing the entire span)
    if (ctx.text[trimmed.startOffset] === '(') {
        const closeOff = skipBalancedDelimited(ctx.text, trimmed.startOffset)
        if (closeOff === trimmed.endOffset) {
            return parseExpression(trimmed.startOffset + 1, trimmed.endOffset - 1, ctx, depth + 1)
        }
    }

    // 5. Cell literal `{...}` (if enclosing the entire span)
    if (ctx.text[trimmed.startOffset] === '{') {
        const closeOff = skipBalancedDelimited(ctx.text, trimmed.startOffset)
        if (closeOff === trimmed.endOffset) {
            return parseCellLiteralExpr(trimmed, ctx, depth)
        }
    }

    // 6. Array / matrix literal `[...]` (if enclosing the entire span)
    if (ctx.text[trimmed.startOffset] === '[') {
        const closeOff = skipBalancedDelimited(ctx.text, trimmed.startOffset)
        if (closeOff === trimmed.endOffset) {
            const { spans } = splitTopLevelSpans(ctx.text, trimmed.startOffset + 1, trimmed.endOffset - 1, ';,')
            const subExprs: FieldExpr[] = []
            for (const s of spans) {
                const wsItems = splitWhitespaceMatrixItems(ctx.text, s.startOffset, s.endOffset)
                if (wsItems.length > 1) {
                    for (const item of wsItems) {
                        subExprs.push(parseExpression(item.startOffset, item.endOffset, ctx, depth + 1))
                    }
                } else {
                    subExprs.push(parseExpression(s.startOffset, s.endOffset, ctx, depth + 1))
                }
            }
            return {
                kind: 'composite',
                subExprs,
                isProvenNonCellScalar: true,
                range,
                rawText
            }
        }
    }

    // 7. Single identifier/postfix chain covering the entire span (e.g., `cfg.channel.cfoMax`, `foo(a, b)`, `s.x.(f)`, `val(el).(fn{k})`)
    const leadingId = readIdentifierAt(ctx.text, trimmed.startOffset)
    if (leadingId != null && !MATLAB_KEYWORDS.has(leadingId.name)) {
        // First try postfix chain from leading identifier
        const varAtom: FieldExpr = {
            kind: 'var',
            name: leadingId.name,
            range: ctx.sourceIndex.rangeFromOffsets(trimmed.startOffset, leadingId.endOffset)
        }
        const chained = parsePostfixChainFromAtom(varAtom, leadingId.endOffset, trimmed.endOffset, trimmed.startOffset, ctx, depth)
        const afterChainWs = skipWhitespaceAndContinuations(ctx.text, chained.endOffset, false)
        if (!afterChainWs.unterminatedContinuation && afterChainWs.offset >= trimmed.endOffset) {
            // Bare zero-arg call? If it's a single identifier NOT in local vars/lambda params, check if it's a command-syntax call or var
            return chained.expr
        }
    }

    // 8. Composite expression (binary/unary ops, ternary-like logical chains `a && b`, etc.):
    //    Scan all sub-expressions so every nested read, `isfield`, helper call, and dynamic access is captured!
    const subExprs: FieldExpr[] = []
    let i = trimmed.startOffset
    let sawNonScalarOp = false
    while (i < trimmed.endOffset) {
        const ch = ctx.text[i]
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            i += 1
            continue
        }
        if (textStartsWithContinuation(ctx.text, i)) {
            const nl = skipLineComment(ctx.text, i + 3)
            i = Math.min(trimmed.endOffset, nl + 1)
            continue
        }
        if (ch === '%') {
            i = Math.min(trimmed.endOffset, skipLineComment(ctx.text, i))
            continue
        }
        if (ch === '"') {
            const next = Math.min(trimmed.endOffset, skipDoubleQuotedString(ctx.text, i))
            subExprs.push(parseExpression(i, next, ctx, depth + 1))
            i = next
            continue
        }
        if (ch === '\'' && !isTransposeQuote(ctx.text, i)) {
            const next = Math.min(trimmed.endOffset, skipSingleQuotedCharVector(ctx.text, i))
            subExprs.push(parseExpression(i, next, ctx, depth + 1))
            i = next
            continue
        }
        if (ch === '@') {
            const wsAfterAt = skipWhitespaceAndContinuations(ctx.text, i + 1, false)
            if (!wsAfterAt.unterminatedContinuation && ctx.text[wsAfterAt.offset] === '(') {
                const closeParam = skipBalancedDelimited(ctx.text, wsAfterAt.offset)
                if (closeParam > 0 && closeParam <= trimmed.endOffset) {
                    subExprs.push(parseExpression(i, trimmed.endOffset, ctx, depth + 1))
                    break
                }
            }
            const handleDotted = readDottedIdentifierAt(ctx.sourceIndex, wsAfterAt.offset, { maxOffset: trimmed.endOffset, mode: 'prefix' })
            i = handleDotted != null ? handleDotted.endOffset : i + 1
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            const closeOff = skipBalancedDelimited(ctx.text, i)
            if (closeOff < 0 || closeOff > trimmed.endOffset) {
                const issue: FieldSyntaxIssue = {
                    uri: ctx.uri,
                    range,
                    expression: rawText.slice(0, 80),
                    reason: `Unbalanced "${ch}" inside expression.`
                }
                ctx.syntaxIssues.push(issue)
                return { kind: 'unsupported', reason: issue.reason, range, rawText }
            }
            if (ch === '{') {
                sawNonScalarOp = true
            }
            subExprs.push(parseExpression(i, closeOff, ctx, depth + 1))
            i = closeOff
            continue
        }
        if (IDENT_START_RE.test(ch)) {
            const id = readIdentifierAt(ctx.text, i)
            if (id != null && id.endOffset <= trimmed.endOffset) {
                if (MATLAB_KEYWORDS.has(id.name)) {
                    i = id.endOffset
                    continue
                }
                const atom: FieldExpr = {
                    kind: 'var',
                    name: id.name,
                    range: ctx.sourceIndex.rangeFromOffsets(i, id.endOffset)
                }
                const chained = parsePostfixChainFromAtom(atom, id.endOffset, trimmed.endOffset, i, ctx, depth)
                subExprs.push(chained.expr)
                i = chained.endOffset
                continue
            }
        }
        i += 1
    }

    return {
        kind: 'composite',
        subExprs,
        isProvenNonCellScalar: !sawNonScalarOp,
        range,
        rawText
    }
}

function textStartsWithContinuation (text: string, offset: number): boolean {
    return text[offset] === '.' && text[offset + 1] === '.' && text[offset + 2] === '.'
}

// ============================================================================
// Assignment LHS Parser
// ============================================================================

function parseSingleLhsTarget (startOffset: number, endOffset: number, ctx: ParseContext): AssignLhsTarget {
    const trimmed = trimCodeSpan(ctx.text, startOffset, endOffset)
    if (trimmed == null) {
        return {
            kind: 'unsupported',
            reason: 'Empty assignment target.',
            range: ctx.sourceIndex.rangeFromOffsets(startOffset, endOffset),
            rawText: ''
        }
    }
    const range = ctx.sourceIndex.rangeFromOffsets(trimmed.startOffset, trimmed.endOffset)
    const rawText = ctx.text.slice(trimmed.startOffset, trimmed.endOffset)

    if (rawText === '~') {
        return { kind: 'discard', range }
    }

    // Strict wholly-static dotted chain first (`x` or `x.a.b`)
    const strictDotted = readDottedIdentifierAt(ctx.sourceIndex, trimmed.startOffset, {
        maxOffset: trimmed.endOffset,
        mode: 'strict'
    })
    if (strictDotted != null && strictDotted.endOffset === trimmed.endOffset) {
        if (strictDotted.components.length === 1) {
            return { kind: 'var', name: strictDotted.components[0].name, range }
        }
        return {
            kind: 'dotted',
            rootName: strictDotted.components[0].name,
            path: strictDotted.components.slice(1).map(c => c.name),
            componentRanges: strictDotted.components.map(c => c.range),
            range,
            rawText
        }
    }

    // Prefix recovery for `s.x.(keyExpr)` or `s.x(i).a` or `badCfgs{end + 1}`
    const prefixDotted = readDottedIdentifierAt(ctx.sourceIndex, trimmed.startOffset, {
        maxOffset: trimmed.endOffset,
        mode: 'prefix'
    })
    if (prefixDotted == null) {
        const issue: FieldSyntaxIssue = {
            uri: ctx.uri,
            range,
            expression: rawText,
            reason: `Unsupported assignment LHS syntax "${rawText}".`
        }
        ctx.syntaxIssues.push(issue)
        return { kind: 'unsupported', reason: issue.reason, range, rawText }
    }

    const rootName = prefixDotted.components[0].name
    const staticPrefix = prefixDotted.components.slice(1).map(c => c.name)
    const staticPrefixRanges = prefixDotted.components.map(c => c.range)

    const wsNext = skipWhitespaceAndContinuations(ctx.text, prefixDotted.endOffset, false)
    if (wsNext.unterminatedContinuation || wsNext.offset >= trimmed.endOffset) {
        const issue: FieldSyntaxIssue = {
            uri: ctx.uri,
            range,
            expression: rawText,
            reason: `Malformed assignment LHS "${rawText}".`
        }
        ctx.syntaxIssues.push(issue)
        return { kind: 'unsupported', reason: issue.reason, range, rawText }
    }

    // Case 1: Dynamic field write `s.x.(keyExpr)` (optionally followed by `.tail`)
    if (isMemberDotAt(ctx.text, wsNext.offset)) {
        const wsAfterDot = skipWhitespaceAndContinuations(ctx.text, wsNext.offset + 1, false)
        if (!wsAfterDot.unterminatedContinuation && ctx.text[wsAfterDot.offset] === '(') {
            const closeOff = skipBalancedDelimited(ctx.text, wsAfterDot.offset)
            if (closeOff > 0 && closeOff <= trimmed.endOffset) {
                const keySpan = trimCodeSpan(ctx.text, wsAfterDot.offset + 1, closeOff - 1)
                if (keySpan != null) {
                    const keyExpr = parseExpression(keySpan.startOffset, keySpan.endOffset, ctx, 0)
                    const keyRange = ctx.sourceIndex.rangeFromOffsets(keySpan.startOffset, keySpan.endOffset)

                    // Optional trailing static, dynamic, or indexed segments (e.g. `s.(k).sub = 1`, `s.(k).a(keys.b) = 0`)
                    const trailingStatic: string[] = []
                    const trailingRanges: Range[] = []
                    const trailingExprs: FieldExpr[] = []
                    let cur = closeOff
                    let trailingDynamic = false
                    let unparsedTail = false
                    while (cur < trimmed.endOffset) {
                        const wsT = skipWhitespaceAndContinuations(ctx.text, cur, false)
                        if (wsT.unterminatedContinuation) {
                            unparsedTail = true
                            break
                        }
                        if (wsT.offset >= trimmed.endOffset) {
                            break
                        }
                        if (isMemberDotAt(ctx.text, wsT.offset)) {
                            const wsSeg = skipWhitespaceAndContinuations(ctx.text, wsT.offset + 1, false)
                            if (ctx.text[wsSeg.offset] === '(') {
                                trailingDynamic = true
                                const c2 = skipBalancedDelimited(ctx.text, wsSeg.offset)
                                if (c2 > 0 && c2 <= trimmed.endOffset) {
                                    trailingExprs.push(parseExpression(wsSeg.offset + 1, c2 - 1, ctx, 0))
                                    cur = c2
                                    continue
                                }
                                unparsedTail = true
                                break
                            }
                            const nextId = readIdentifierAt(ctx.text, wsSeg.offset)
                            if (nextId != null && nextId.endOffset <= trimmed.endOffset) {
                                if (!trailingDynamic) {
                                    trailingStatic.push(nextId.name)
                                    trailingRanges.push(ctx.sourceIndex.rangeFromOffsets(wsSeg.offset, nextId.endOffset))
                                }
                                cur = nextId.endOffset
                                continue
                            }
                            unparsedTail = true
                            break
                        }
                        if (ctx.text[wsT.offset] === '(' || ctx.text[wsT.offset] === '{') {
                            trailingDynamic = true
                            const c2 = skipBalancedDelimited(ctx.text, wsT.offset)
                            if (c2 > 0 && c2 <= trimmed.endOffset) {
                                const { spans: tailSpans } = splitTopLevelSpans(ctx.text, wsT.offset + 1, c2 - 1, ',')
                                for (const ts of tailSpans) {
                                    trailingExprs.push(parseExpression(ts.startOffset, ts.endOffset, ctx, 0))
                                }
                                cur = c2
                                continue
                            }
                            unparsedTail = true
                            break
                        }
                        unparsedTail = true
                        break
                    }
                    if (unparsedTail) {
                        const issue: FieldSyntaxIssue = {
                            uri: ctx.uri,
                            range,
                            expression: rawText,
                            reason: `Unsupported trailing syntax in dynamic assignment LHS "${rawText}".`
                        }
                        ctx.syntaxIssues.push(issue)
                        return { kind: 'unsupported', reason: issue.reason, range, rawText }
                    }

                    // Lower static literal `s.('a') = 1` when no trailing dynamic/indexing exists
                    if (
                        !trailingDynamic &&
                        keyExpr.kind === 'literal' &&
                        keyExpr.scalarType === 'string' &&
                        keyExpr.stringValue != null &&
                        /^[A-Za-z][A-Za-z0-9_]*$/.test(keyExpr.stringValue)
                    ) {
                        return {
                            kind: 'dotted',
                            rootName,
                            path: [...staticPrefix, keyExpr.stringValue, ...trailingStatic],
                            componentRanges: [...staticPrefixRanges, keyExpr.innerRange ?? keyRange, ...trailingRanges],
                            range,
                            rawText
                        }
                    }

                    return {
                        kind: 'dynamic_field',
                        rootName,
                        staticPrefix,
                        staticPrefixRanges,
                        keyExpr,
                        keyVarName: keyExpr.kind === 'var' ? keyExpr.name : undefined,
                        keyRange,
                        trailingStatic,
                        trailingExprs: trailingExprs.length > 0 ? trailingExprs : undefined,
                        hasTrailingDynamicOrIndex: trailingDynamic,
                        range,
                        rawText
                    }
                }
            }
        }
    }

    // Case 2: Indexed LHS `s(i).a = ...`, `badCfgs{end + 1} = c`, `val(el).(fn{k}) = ...`
    const delim = ctx.text[wsNext.offset]
    if (delim === '(' || delim === '{') {
        const closeOff = skipBalancedDelimited(ctx.text, wsNext.offset)
        if (closeOff > 0 && closeOff <= trimmed.endOffset) {
            const { spans } = splitTopLevelSpans(ctx.text, wsNext.offset + 1, closeOff - 1, ',')
            const indexExprs = spans.map(s => parseExpression(s.startOffset, s.endOffset, ctx, 0))
            const trailingStatic: string[] = []
            let hasTrailingDynamic = false
            let cur = closeOff
            let unparsedTail = false
            while (cur < trimmed.endOffset) {
                const wsT = skipWhitespaceAndContinuations(ctx.text, cur, false)
                if (wsT.unterminatedContinuation) {
                    unparsedTail = true
                    break
                }
                if (wsT.offset >= trimmed.endOffset) {
                    break
                }
                if (isMemberDotAt(ctx.text, wsT.offset)) {
                    const wsSeg = skipWhitespaceAndContinuations(ctx.text, wsT.offset + 1, false)
                    if (ctx.text[wsSeg.offset] === '(') {
                        hasTrailingDynamic = true
                        const c2 = skipBalancedDelimited(ctx.text, wsSeg.offset)
                        if (c2 > 0 && c2 <= trimmed.endOffset) {
                            indexExprs.push(parseExpression(wsSeg.offset + 1, c2 - 1, ctx, 0))
                            cur = c2
                            continue
                        }
                        unparsedTail = true
                        break
                    }
                    const nextId = readIdentifierAt(ctx.text, wsSeg.offset)
                    if (nextId != null && nextId.endOffset <= trimmed.endOffset) {
                        trailingStatic.push(nextId.name)
                        cur = nextId.endOffset
                        continue
                    }
                    unparsedTail = true
                    break
                }
                if (ctx.text[wsT.offset] === '(' || ctx.text[wsT.offset] === '{') {
                    const c2 = skipBalancedDelimited(ctx.text, wsT.offset)
                    if (c2 > 0 && c2 <= trimmed.endOffset) {
                        const { spans: tailSpans } = splitTopLevelSpans(ctx.text, wsT.offset + 1, c2 - 1, ',')
                        for (const ts of tailSpans) {
                            indexExprs.push(parseExpression(ts.startOffset, ts.endOffset, ctx, 0))
                        }
                        cur = c2
                        continue
                    }
                    unparsedTail = true
                    break
                }
                unparsedTail = true
                break
            }
            if (unparsedTail) {
                const issue: FieldSyntaxIssue = {
                    uri: ctx.uri,
                    range,
                    expression: rawText,
                    reason: `Unsupported trailing syntax in indexed assignment LHS "${rawText}".`
                }
                ctx.syntaxIssues.push(issue)
                return { kind: 'unsupported', reason: issue.reason, range, rawText }
            }
            return {
                kind: 'indexed',
                rootName,
                staticPrefix,
                indexKind: delim === '(' ? 'paren' : 'brace',
                indexExprs,
                hasTrailingDynamic,
                trailingStatic,
                range,
                rawText
            }
        }
    }

    const issue: FieldSyntaxIssue = {
        uri: ctx.uri,
        range,
        expression: rawText,
        reason: `Unsupported assignment LHS syntax "${rawText}".`
    }
    ctx.syntaxIssues.push(issue)
    return { kind: 'unsupported', reason: issue.reason, range, rawText }
}

// ============================================================================
// Control-Flow Block Builder
// ============================================================================

function detectIsEmptyPersistentGuard (condExpr: FieldExpr, persistentVars: ReadonlySet<string>): string | undefined {
    if (
        condExpr.kind === 'call' &&
        condExpr.calleeName === 'isempty' &&
        condExpr.args.length === 1 &&
        condExpr.args[0].kind === 'var' &&
        persistentVars.has(condExpr.args[0].name)
    ) {
        return condExpr.args[0].name
    }
    return undefined
}

function parseSingleStatement (
    raw: RawStatement,
    ctx: ParseContext
): FieldStmt | null {
    const text = ctx.text
    const range = ctx.sourceIndex.rangeFromOffsets(raw.startOffset, raw.endOffset)
    const rawText = text.slice(raw.startOffset, raw.endOffset)

    const leadingId = readIdentifierAt(text, raw.startOffset)
    if (leadingId != null) {
        // Ignore declaration-only statements already parsed via MatlabSourceRecovery
        if (leadingId.name === 'persistent' || leadingId.name === 'global' || leadingId.name === 'import') {
            return null
        }
        if (leadingId.name === 'return' && leadingId.endOffset === raw.endOffset) {
            return { kind: 'return', range }
        }
        if (leadingId.name === 'break' && leadingId.endOffset === raw.endOffset) {
            return { kind: 'break', range }
        }
        if (leadingId.name === 'continue' && leadingId.endOffset === raw.endOffset) {
            return { kind: 'continue', range }
        }

        // Unshadowed function-scope `clear` / `clearvars`
        if (
            (leadingId.name === 'clear' || leadingId.name === 'clearvars') &&
            isUnshadowedBuiltin(leadingId.name, ctx) &&
            findTopLevelAssignmentEquals(text, raw.startOffset, raw.endOffset) < 0
        ) {
            const callArgs = readCallArguments(text, raw.startOffset, leadingId.endOffset)
            if (callArgs.kind === 'none') {
                return { kind: 'clear', targets: 'all', range, rawText }
            }
            if (callArgs.kind === 'command') {
                const vars: string[] = []
                for (const tok of callArgs.tokens) {
                    const tokText = text.slice(tok.startOffset, tok.endOffset).trim()
                    if (tokText === 'all' || tokText === 'variables' || tokText === 'classes' || tokText === 'functions' || tokText === 'global' || tokText.startsWith('-')) {
                        return { kind: 'clear', targets: 'all', range, rawText }
                    }
                    if (/^[A-Za-z][A-Za-z0-9_]*$/.test(tokText)) {
                        vars.push(tokText)
                    } else {
                        return { kind: 'clear', targets: 'all', range, rawText }
                    }
                }
                return { kind: 'clear', targets: vars.length > 0 ? vars : 'all', range, rawText }
            }
            if (callArgs.kind === 'functional') {
                if (callArgs.spans.length === 0) {
                    return { kind: 'clear', targets: 'all', range, rawText }
                }
                const vars: string[] = []
                for (const sp of callArgs.spans) {
                    const lit = parseExactStringLiteralSpan(text, sp)
                    if (lit == null || lit.value === 'all' || lit.value === 'variables' || lit.value.startsWith('-') || !/^[A-Za-z][A-Za-z0-9_]*$/.test(lit.value)) {
                        return { kind: 'clear', targets: 'all', range, rawText }
                    }
                    vars.push(lit.value)
                }
                return { kind: 'clear', targets: vars, range, rawText }
            }
            return { kind: 'clear', targets: 'all', range, rawText }
        }

        // Unshadowed bare `load(...)` / `load file` without LHS assignment
        if (
            leadingId.name === 'load' &&
            isUnshadowedBuiltin('load', ctx) &&
            findTopLevelAssignmentEquals(text, raw.startOffset, raw.endOffset) < 0
        ) {
            return { kind: 'bare_load', range, rawText }
        }
    }

    // Check top-level assignment `lhs = rhs`
    const eqOff = findTopLevelAssignmentEquals(text, raw.startOffset, raw.endOffset)
    if (eqOff >= 0) {
        const lhsTrim = trimCodeSpan(text, raw.startOffset, eqOff)
        const rhsTrim = trimCodeSpan(text, eqOff + 1, raw.endOffset)
        if (lhsTrim == null || rhsTrim == null) {
            const issue: FieldSyntaxIssue = {
                uri: ctx.uri,
                range,
                expression: rawText,
                reason: 'Incomplete assignment statement.'
            }
            ctx.syntaxIssues.push(issue)
            return { kind: 'syntax_error', issue }
        }

        const rhsExpr = parseExpression(rhsTrim.startOffset, rhsTrim.endOffset, ctx, 0)

        // Multi-output `[a, ~, c] = ...`
        if (text[lhsTrim.startOffset] === '[' && text[lhsTrim.endOffset - 1] === ']') {
            const { spans } = splitTopLevelSpans(text, lhsTrim.startOffset + 1, lhsTrim.endOffset - 1, ',')
            const targets: AssignLhsTarget[] = []
            for (const s of spans) {
                const wsItems = splitWhitespaceMatrixItems(text, s.startOffset, s.endOffset)
                if (wsItems.length > 1) {
                    for (const item of wsItems) {
                        targets.push(parseSingleLhsTarget(item.startOffset, item.endOffset, ctx))
                    }
                } else {
                    targets.push(parseSingleLhsTarget(s.startOffset, s.endOffset, ctx))
                }
            }
            return { kind: 'multi_assign', targets, rhs: rhsExpr, range, rawText }
        }

        const lhsTarget = parseSingleLhsTarget(lhsTrim.startOffset, lhsTrim.endOffset, ctx)
        return { kind: 'assign', lhs: lhsTarget, rhs: rhsExpr, range, rawText }
    }

    // Command-syntax call (`foo arg1 arg2`)
    if (leadingId != null && !MATLAB_KEYWORDS.has(leadingId.name)) {
        const dotted = readDottedIdentifierAt(ctx.sourceIndex, raw.startOffset, { maxOffset: raw.endOffset, mode: 'strict' })
        if (dotted != null && dotted.endOffset < raw.endOffset) {
            const firstName = dotted.components[0].name
            const isVar = ctx.localVarNames.has(firstName) || ctx.lambdaParams.has(firstName)
            if (!isVar) {
                const callArgs = readCallArguments(text, raw.startOffset, dotted.endOffset)
                if (callArgs.kind === 'command') {
                    const args: FieldExpr[] = callArgs.tokens.map(tok => {
                        const tokStr = text.slice(tok.startOffset, tok.endOffset)
                        const unquoted = tokStr.startsWith('\'') && tokStr.endsWith('\'') && tokStr.length >= 2
                            ? tokStr.slice(1, -1).replace(/''/g, '\'')
                            : tokStr
                        return {
                            kind: 'literal',
                            scalarType: 'string',
                            stringValue: unquoted,
                            range: ctx.sourceIndex.rangeFromOffsets(tok.startOffset, tok.endOffset)
                        }
                    })
                    return {
                        kind: 'expr',
                        expr: {
                            kind: 'call',
                            calleeName: dotted.qualifiedName,
                            calleeComponents: dotted.components,
                            args,
                            isCommandSyntax: true,
                            range,
                            rawText
                        },
                        range
                    }
                }
            }
        }
    }

    const expr = parseExpression(raw.startOffset, raw.endOffset, ctx, 0)
    return { kind: 'expr', expr, range }
}

function parseStatementBlock (
    rawStmts: readonly RawStatement[],
    startIdx: number,
    stopKeywords: ReadonlySet<string>,
    ctx: ParseContext,
    persistentVars: ReadonlySet<string>
): { readonly stmts: FieldStmt[], readonly nextIdx: number, readonly stopKeyword: string | null } {
    const stmts: FieldStmt[] = []
    let idx = startIdx
    const text = ctx.text

    while (idx < rawStmts.length) {
        const raw = rawStmts[idx]
        const lead = readIdentifierAt(text, raw.startOffset)
        const kw = lead?.name

        if (kw != null && stopKeywords.has(kw)) {
            return { stmts, nextIdx: idx, stopKeyword: kw }
        }

        // At top level of a function body (`stopKeywords.size === 0` and `ctx.allowTrailingFunctionEnd`),
        // allow a single trailing `end` as the optional function terminator so omitted-`end` functions
        // with inner `if ... end` never lose their inner `end`, while scripts always flag unmatched `end`.
        if (kw === 'end' && stopKeywords.size === 0) {
            if (ctx.allowTrailingFunctionEnd && idx === rawStmts.length - 1) {
                idx += 1
                break
            }
            ctx.syntaxIssues.push({
                uri: ctx.uri,
                range: ctx.sourceIndex.rangeFromOffsets(raw.startOffset, raw.endOffset),
                expression: 'end',
                reason: 'Unexpected unmatched end keyword in scope body.'
            })
            idx += 1
            continue
        }

        if (kw === 'if' && lead != null) {
            const branches: Array<{ condExpr?: FieldExpr, isEmptyPersistentGuard?: string, body: FieldStmt[] }> = []
            let hasElse = false
            let foundIfEnd = false
            const ifStart = raw.startOffset
            let ifEnd = raw.endOffset

            const firstCondSpan = trimCodeSpan(text, lead.endOffset, raw.endOffset)
            const firstCondExpr = firstCondSpan != null
                ? parseExpression(firstCondSpan.startOffset, firstCondSpan.endOffset, ctx, 0)
                : undefined
            const firstGuard = firstCondExpr != null
                ? detectIsEmptyPersistentGuard(firstCondExpr, persistentVars)
                : undefined

            const firstBody = parseStatementBlock(
                rawStmts, idx + 1, new Set(['elseif', 'else', 'end']), ctx, persistentVars
            )
            branches.push({ condExpr: firstCondExpr, isEmptyPersistentGuard: firstGuard, body: firstBody.stmts })
            idx = firstBody.nextIdx

            while (idx < rawStmts.length) {
                const curRaw = rawStmts[idx]
                const curLead = readIdentifierAt(text, curRaw.startOffset)
                if (curLead?.name === 'elseif') {
                    const condSpan = trimCodeSpan(text, curLead.endOffset, curRaw.endOffset)
                    const condExpr = condSpan != null
                        ? parseExpression(condSpan.startOffset, condSpan.endOffset, ctx, 0)
                        : undefined
                    const b = parseStatementBlock(
                        rawStmts, idx + 1, new Set(['elseif', 'else', 'end']), ctx, persistentVars
                    )
                    branches.push({ condExpr, body: b.stmts })
                    idx = b.nextIdx
                    continue
                }
                if (curLead?.name === 'else') {
                    hasElse = true
                    const b = parseStatementBlock(
                        rawStmts, idx + 1, new Set(['end']), ctx, persistentVars
                    )
                    branches.push({ body: b.stmts })
                    idx = b.nextIdx
                    continue
                }
                if (curLead?.name === 'end') {
                    ifEnd = curRaw.endOffset
                    idx += 1
                    foundIfEnd = true
                    break
                }
                break
            }
            if (!foundIfEnd) {
                ctx.syntaxIssues.push({
                    uri: ctx.uri,
                    range: ctx.sourceIndex.rangeFromOffsets(ifStart, ifEnd),
                    expression: 'if',
                    reason: 'Unterminated if block (missing matching end).'
                })
            }

            stmts.push({
                kind: 'branch',
                branchKind: 'if',
                branches,
                hasElseOrOtherwise: hasElse,
                range: ctx.sourceIndex.rangeFromOffsets(ifStart, ifEnd)
            })
            continue
        }

        if (kw === 'switch' && lead != null) {
            const swStart = raw.startOffset
            let swEnd = raw.endOffset
            const swSpan = trimCodeSpan(text, lead.endOffset, raw.endOffset)
            const switchExpr = swSpan != null
                ? parseExpression(swSpan.startOffset, swSpan.endOffset, ctx, 0)
                : undefined
            const branches: Array<{ condExpr?: FieldExpr, body: FieldStmt[] }> = []
            let hasOtherwise = false
            let foundSwEnd = false

            // Advance to first `case` / `otherwise` / `end`
            const pre = parseStatementBlock(rawStmts, idx + 1, new Set(['case', 'otherwise', 'end']), ctx, persistentVars)
            idx = pre.nextIdx

            while (idx < rawStmts.length) {
                const curRaw = rawStmts[idx]
                const curLead = readIdentifierAt(text, curRaw.startOffset)
                if (curLead?.name === 'case') {
                    const cSpan = trimCodeSpan(text, curLead.endOffset, curRaw.endOffset)
                    const condExpr = cSpan != null ? parseExpression(cSpan.startOffset, cSpan.endOffset, ctx, 0) : undefined
                    const b = parseStatementBlock(rawStmts, idx + 1, new Set(['case', 'otherwise', 'end']), ctx, persistentVars)
                    branches.push({ condExpr, body: b.stmts })
                    idx = b.nextIdx
                    continue
                }
                if (curLead?.name === 'otherwise') {
                    hasOtherwise = true
                    const b = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars)
                    branches.push({ body: b.stmts })
                    idx = b.nextIdx
                    continue
                }
                if (curLead?.name === 'end') {
                    swEnd = curRaw.endOffset
                    idx += 1
                    foundSwEnd = true
                    break
                }
                break
            }
            if (!foundSwEnd) {
                ctx.syntaxIssues.push({
                    uri: ctx.uri,
                    range: ctx.sourceIndex.rangeFromOffsets(swStart, swEnd),
                    expression: 'switch',
                    reason: 'Unterminated switch block (missing matching end).'
                })
            }

            stmts.push({
                kind: 'branch',
                branchKind: 'switch',
                switchExpr,
                branches,
                hasElseOrOtherwise: hasOtherwise,
                range: ctx.sourceIndex.rangeFromOffsets(swStart, swEnd)
            })
            continue
        }

        if ((kw === 'for' || kw === 'parfor' || kw === 'while') && lead != null) {
            const loopStart = raw.startOffset
            let loopEnd = raw.endOffset
            let loopVar: string | undefined
            let iterOrCondExpr: FieldExpr | undefined

            if (kw === 'for' || kw === 'parfor') {
                const eqOff = findTopLevelAssignmentEquals(text, lead.endOffset, raw.endOffset)
                if (eqOff >= 0) {
                    const vTrim = trimCodeSpan(text, lead.endOffset, eqOff)
                    if (vTrim != null) {
                        const vid = readIdentifierAt(text, vTrim.startOffset)
                        if (vid != null) {
                            loopVar = vid.name
                        }
                    }
                    const iterTrim = trimCodeSpan(text, eqOff + 1, raw.endOffset)
                    if (iterTrim != null) {
                        iterOrCondExpr = parseExpression(iterTrim.startOffset, iterTrim.endOffset, ctx, 0)
                    }
                }
            } else {
                const condTrim = trimCodeSpan(text, lead.endOffset, raw.endOffset)
                if (condTrim != null) {
                    iterOrCondExpr = parseExpression(condTrim.startOffset, condTrim.endOffset, ctx, 0)
                }
            }

            const bodyRes = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars)
            idx = bodyRes.nextIdx
            if (idx < rawStmts.length && readIdentifierAt(text, rawStmts[idx].startOffset)?.name === 'end') {
                loopEnd = rawStmts[idx].endOffset
                idx += 1
            } else {
                ctx.syntaxIssues.push({
                    uri: ctx.uri,
                    range: ctx.sourceIndex.rangeFromOffsets(loopStart, loopEnd),
                    expression: kw,
                    reason: `Unterminated ${kw} loop block (missing matching end).`
                })
            }

            stmts.push({
                kind: 'loop',
                loopKind: kw === 'while' ? 'while' : 'for',
                loopVar,
                iterOrCondExpr,
                body: bodyRes.stmts,
                range: ctx.sourceIndex.rangeFromOffsets(loopStart, loopEnd)
            })
            continue
        }

        if (kw === 'try' && lead != null) {
            const tryStart = raw.startOffset
            let tryEnd = raw.endOffset
            const tryRes = parseStatementBlock(rawStmts, idx + 1, new Set(['catch', 'end']), ctx, persistentVars)
            idx = tryRes.nextIdx
            let catchVar: string | undefined
            let catchBody: FieldStmt[] | undefined

            if (idx < rawStmts.length && readIdentifierAt(text, rawStmts[idx].startOffset)?.name === 'catch') {
                const cRaw = rawStmts[idx]
                const cLead = readIdentifierAt(text, cRaw.startOffset)
                if (cLead != null) {
                    const cTrim = trimCodeSpan(text, cLead.endOffset, cRaw.endOffset)
                    if (cTrim != null) {
                        const cId = readIdentifierAt(text, cTrim.startOffset)
                        if (cId != null) {
                            catchVar = cId.name
                        }
                    }
                }
                const catchRes = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars)
                catchBody = catchRes.stmts
                idx = catchRes.nextIdx
            }
            if (idx < rawStmts.length && readIdentifierAt(text, rawStmts[idx].startOffset)?.name === 'end') {
                tryEnd = rawStmts[idx].endOffset
                idx += 1
            } else {
                ctx.syntaxIssues.push({
                    uri: ctx.uri,
                    range: ctx.sourceIndex.rangeFromOffsets(tryStart, tryEnd),
                    expression: 'try',
                    reason: 'Unterminated try/catch block (missing matching end).'
                })
            }

            stmts.push({
                kind: 'try_catch',
                tryBody: tryRes.stmts,
                catchVar,
                catchBody,
                range: ctx.sourceIndex.rangeFromOffsets(tryStart, tryEnd)
            })
            continue
        }

        if (kw === 'spmd' && lead != null) {
            const bodyRes = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars)
            idx = bodyRes.nextIdx
            if (idx < rawStmts.length && readIdentifierAt(text, rawStmts[idx].startOffset)?.name === 'end') {
                idx += 1
            }
            const issue: FieldSyntaxIssue = {
                uri: ctx.uri,
                range: ctx.sourceIndex.rangeFromOffsets(raw.startOffset, raw.endOffset),
                expression: 'spmd',
                reason: 'spmd parallel blocks are not statically modeled for struct field-path analysis.'
            }
            ctx.syntaxIssues.push(issue)
            stmts.push({ kind: 'syntax_error', issue })
            continue
        }

        if (kw === 'end' || kw === 'else' || kw === 'elseif' || kw === 'case' || kw === 'otherwise' || kw === 'catch') {
            const issue: FieldSyntaxIssue = {
                uri: ctx.uri,
                range: ctx.sourceIndex.rangeFromOffsets(raw.startOffset, raw.endOffset),
                expression: kw,
                reason: `Unexpected control-flow keyword "${kw}".`
            }
            ctx.syntaxIssues.push(issue)
            stmts.push({ kind: 'syntax_error', issue })
            idx += 1
            continue
        }

        const parsed = parseSingleStatement(raw, ctx)
        if (parsed != null) {
            stmts.push(parsed)
        }
        idx += 1
    }

    return { stmts, nextIdx: idx, stopKeyword: null }
}

// ============================================================================
// Scope-Level Analyses: Always-Throws, Persistent Init Groups, Key Params
// ============================================================================

function isDirectAlwaysThrowExpr (
    expr: FieldExpr,
    shadowedBuiltins: ReadonlySet<string>,
    alwaysThrowsHelpers: ReadonlySet<string>,
    localVarNames: ReadonlySet<string>
): boolean {
    if (expr.kind === 'call') {
        const name = expr.calleeName
        if ((name === 'error' || name === 'rethrow') && !shadowedBuiltins.has(name)) {
            return true
        }
        return alwaysThrowsHelpers.has(name)
    }
    if (expr.kind === 'var') {
        return !localVarNames.has(expr.name) && alwaysThrowsHelpers.has(expr.name)
    }
    return false
}

function analyzeBlockThrowOutcome (
    stmts: readonly FieldStmt[],
    shadowedBuiltins: ReadonlySet<string>,
    alwaysThrowsHelpers: ReadonlySet<string>,
    localVarNames: ReadonlySet<string>
): { readonly alwaysThrows: boolean, readonly mayReturn: boolean } {
    let sawMayReturn = false
    for (const stmt of stmts) {
        if (stmt.kind === 'return') {
            return { alwaysThrows: false, mayReturn: true }
        }
        if (stmt.kind === 'expr' && isDirectAlwaysThrowExpr(stmt.expr, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)) {
            return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
        }
        if ((stmt.kind === 'assign' || stmt.kind === 'multi_assign') && isDirectAlwaysThrowExpr(stmt.rhs, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)) {
            return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
        }
        if (stmt.kind === 'branch') {
            const bOutcomes = stmt.branches.map(b => analyzeBlockThrowOutcome(b.body, shadowedBuiltins, alwaysThrowsHelpers, localVarNames))
            const branchAlwaysThrows = stmt.hasElseOrOtherwise && bOutcomes.length > 0 && bOutcomes.every(o => o.alwaysThrows)
            const branchMayReturn = bOutcomes.some(o => o.mayReturn)
            if (branchAlwaysThrows) {
                return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
            }
            if (branchMayReturn) {
                sawMayReturn = true
            }
        } else if (stmt.kind === 'loop') {
            const bodyOutcome = analyzeBlockThrowOutcome(stmt.body, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)
            if (bodyOutcome.mayReturn) {
                sawMayReturn = true
            }
        } else if (stmt.kind === 'try_catch') {
            const tryOutcome = analyzeBlockThrowOutcome(stmt.tryBody, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)
            const catchOutcome = stmt.catchBody != null
                ? analyzeBlockThrowOutcome(stmt.catchBody, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)
                : null
            if (tryOutcome.alwaysThrows && catchOutcome?.alwaysThrows === true) {
                return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
            }
            if (tryOutcome.mayReturn || catchOutcome?.mayReturn === true) {
                sawMayReturn = true
            }
        }
    }
    return { alwaysThrows: false, mayReturn: sawMayReturn }
}

function stmtBlockAlwaysThrows (
    stmts: readonly FieldStmt[],
    shadowedBuiltins: ReadonlySet<string>,
    alwaysThrowsHelpers: ReadonlySet<string>,
    localVarNames: ReadonlySet<string> = new Set()
): boolean {
    return analyzeBlockThrowOutcome(stmts, shadowedBuiltins, alwaysThrowsHelpers, localVarNames).alwaysThrows
}

function collectLhsRootVar (lhs: AssignLhsTarget): string | null {
    switch (lhs.kind) {
        case 'var':
            return lhs.name
        case 'dotted':
        case 'dynamic_field':
        case 'indexed':
            return lhs.rootName
        case 'discard':
        case 'unsupported':
            return null
    }
}

function collectWrittenVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
    for (const s of stmts) {
        if (s.kind === 'assign') {
            const v = collectLhsRootVar(s.lhs)
            if (v != null) {
                out.add(v)
            }
        } else if (s.kind === 'multi_assign') {
            for (const t of s.targets) {
                const v = collectLhsRootVar(t)
                if (v != null) {
                    out.add(v)
                }
            }
        } else if (s.kind === 'branch') {
            for (const b of s.branches) {
                collectWrittenVarsInStmts(b.body, out)
            }
        } else if (s.kind === 'loop') {
            if (s.loopVar != null) {
                out.add(s.loopVar)
            }
            collectWrittenVarsInStmts(s.body, out)
        } else if (s.kind === 'try_catch') {
            collectWrittenVarsInStmts(s.tryBody, out)
            if (s.catchVar != null) {
                out.add(s.catchVar)
            }
            if (s.catchBody != null) {
                collectWrittenVarsInStmts(s.catchBody, out)
            }
        }
    }
}

function exprHasPossibleThrowCall (
    expr: FieldExpr,
    shadowedBuiltins: ReadonlySet<string>,
    alwaysThrowsHelpers: ReadonlySet<string>,
    localVarNames: ReadonlySet<string>
): boolean {
    switch (expr.kind) {
        case 'call':
            if (
                ((expr.calleeName === 'error' || expr.calleeName === 'rethrow' || expr.calleeName === 'assert') &&
                    !shadowedBuiltins.has(expr.calleeName)) ||
                alwaysThrowsHelpers.has(expr.calleeName)
            ) {
                return true
            }
            return expr.args.some(a => exprHasPossibleThrowCall(a, shadowedBuiltins, alwaysThrowsHelpers, localVarNames))
        case 'var':
            return !localVarNames.has(expr.name) && alwaysThrowsHelpers.has(expr.name)
        case 'composite':
            return expr.subExprs.some(s => exprHasPossibleThrowCall(s, shadowedBuiltins, alwaysThrowsHelpers, localVarNames))
        case 'cell_literal':
            return expr.elements.some(e => exprHasPossibleThrowCall(e, shadowedBuiltins, alwaysThrowsHelpers, localVarNames))
        case 'struct_literal':
            return expr.entries.some(e => exprHasPossibleThrowCall(e.value, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)) ||
                expr.dynamicKeyExprs.some(e => exprHasPossibleThrowCall(e, shadowedBuiltins, alwaysThrowsHelpers, localVarNames))
        default:
            return false
    }
}

function hasPossibleEarlyExitInBlock (
    stmts: readonly FieldStmt[],
    shadowedBuiltins: ReadonlySet<string>,
    alwaysThrowsHelpers: ReadonlySet<string>,
    localVarNames: ReadonlySet<string>
): boolean {
    for (const s of stmts) {
        if (s.kind === 'return' || s.kind === 'break' || s.kind === 'continue' || s.kind === 'syntax_error') {
            return true
        }
        if (s.kind === 'branch' || s.kind === 'loop' || s.kind === 'try_catch') {
            return true
        }
        if (s.kind === 'expr' && exprHasPossibleThrowCall(s.expr, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)) {
            return true
        }
        if ((s.kind === 'assign' || s.kind === 'multi_assign') && exprHasPossibleThrowCall(s.rhs, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)) {
            return true
        }
    }
    return false
}

function collectReferencedVarsInTarget (lhs: AssignLhsTarget, empty: ReadonlySet<string>, out: Set<string>): void {
    if (lhs.kind === 'dynamic_field') {
        collectReferencedVarsInExpr(lhs.keyExpr, empty, out)
        for (const te of lhs.trailingExprs ?? []) {
            collectReferencedVarsInExpr(te, empty, out)
        }
    } else if (lhs.kind === 'indexed') {
        for (const ie of lhs.indexExprs) {
            collectReferencedVarsInExpr(ie, empty, out)
        }
    }
}

function collectReferencedVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
    const empty = new Set<string>()
    for (const s of stmts) {
        if (s.kind === 'assign') {
            collectReferencedVarsInTarget(s.lhs, empty, out)
            collectReferencedVarsInExpr(s.rhs, empty, out)
        } else if (s.kind === 'multi_assign') {
            for (const t of s.targets) {
                collectReferencedVarsInTarget(t, empty, out)
            }
            collectReferencedVarsInExpr(s.rhs, empty, out)
        } else if (s.kind === 'expr') {
            collectReferencedVarsInExpr(s.expr, empty, out)
        } else if (s.kind === 'branch') {
            if (s.switchExpr != null) {
                collectReferencedVarsInExpr(s.switchExpr, empty, out)
            }
            for (const b of s.branches) {
                if (b.condExpr != null) {
                    collectReferencedVarsInExpr(b.condExpr, empty, out)
                }
                collectReferencedVarsInStmts(b.body, out)
            }
        } else if (s.kind === 'loop') {
            if (s.iterOrCondExpr != null) {
                collectReferencedVarsInExpr(s.iterOrCondExpr, empty, out)
            }
            collectReferencedVarsInStmts(s.body, out)
        } else if (s.kind === 'try_catch') {
            collectReferencedVarsInStmts(s.tryBody, out)
            if (s.catchBody != null) {
                collectReferencedVarsInStmts(s.catchBody, out)
            }
        }
    }
}

function classifyPersistentVars (
    persistentVars: ReadonlySet<string>,
    stmts: readonly FieldStmt[],
    shadowedBuiltins: ReadonlySet<string>,
    alwaysThrowsHelpers: ReadonlySet<string>,
    localVarNames: ReadonlySet<string>,
    inputParamNames: ReadonlySet<string>
): Map<string, PersistentVarClassification> {
    const result = new Map<string, PersistentVarClassification>()
    if (persistentVars.size === 0) {
        return result
    }

    // Track every write to every persistent variable: how many top-level `if isempty(guard)` blocks
    // write it, and whether ANY write occurs outside such a guard.
    const guardWrites = new Map<string, Set<string>>() // persistentVar -> set of guardVar names
    const guardArgDependent = new Set<string>()
    const writesOutsideGuard = new Set<string>()
    const guardBlockCount = new Map<string, number>()

    for (const stmt of stmts) {
        if (
            stmt.kind === 'branch' &&
            stmt.branchKind === 'if' &&
            stmt.branches.length === 1 &&
            !stmt.hasElseOrOtherwise &&
            stmt.branches[0].isEmptyPersistentGuard != null
        ) {
            const guardVar = stmt.branches[0].isEmptyPersistentGuard
            guardBlockCount.set(guardVar, (guardBlockCount.get(guardVar) ?? 0) + 1)
            const body = stmt.branches[0].body
            const unsafeInitOrder = hasPossibleEarlyExitInBlock(body, shadowedBuiltins, alwaysThrowsHelpers, localVarNames)
            const bodyRefVars = new Set<string>()
            collectReferencedVarsInStmts(body, bodyRefVars)
            for (const rv of bodyRefVars) {
                if (inputParamNames.has(rv)) {
                    guardArgDependent.add(guardVar)
                    break
                }
            }
            const written = new Set<string>()
            collectWrittenVarsInStmts(body, written)
            for (const w of written) {
                if (!persistentVars.has(w)) {
                    continue
                }
                if (unsafeInitOrder) {
                    writesOutsideGuard.add(w)
                } else {
                    let gs = guardWrites.get(w)
                    if (gs == null) {
                        gs = new Set()
                        guardWrites.set(w, gs)
                    }
                    gs.add(guardVar)
                }
            }
        } else {
            const written = new Set<string>()
            collectWrittenVarsInStmts([stmt], written)
            for (const w of written) {
                if (persistentVars.has(w)) {
                    writesOutsideGuard.add(w)
                }
            }
        }
    }

    for (const pv of persistentVars) {
        const guards = guardWrites.get(pv)
        if (
            !writesOutsideGuard.has(pv) &&
            guards != null &&
            guards.size === 1
        ) {
            const [guardVar] = Array.from(guards)
            const guardSelfWritten = guardWrites.get(guardVar)?.has(guardVar) === true
            const guardSingleBlock = (guardBlockCount.get(guardVar) ?? 0) === 1
            if (guardSelfWritten && guardSingleBlock && !writesOutsideGuard.has(guardVar)) {
                const argDep = guardArgDependent.has(guardVar)
                result.set(pv, { name: pv, mode: argDep ? 'mutated' : 'init_once', guardVar, argDependent: argDep })
                continue
            }
        }
        result.set(pv, { name: pv, mode: 'mutated' })
    }

    return result
}

type RawKeyTarget = { readonly root: string, readonly prefix: readonly string[] } | 'ambiguous'

function recordKeyTarget (
    targets: Map<string, RawKeyTarget>,
    keyVar: string,
    baseExpr: FieldExpr | { readonly kind: 'lhs', readonly root: string, readonly prefix: readonly string[] } | null
): void {
    let candidate: RawKeyTarget = 'ambiguous'
    if (baseExpr == null) {
        candidate = 'ambiguous'
    } else if (baseExpr.kind === 'lhs') {
        candidate = { root: baseExpr.root, prefix: baseExpr.prefix }
    } else if (baseExpr.kind === 'var') {
        candidate = { root: baseExpr.name, prefix: [] }
    } else if (baseExpr.kind === 'dotted_access') {
        candidate = { root: baseExpr.rootName, prefix: baseExpr.path }
    }
    const existing = targets.get(keyVar)
    if (existing == null) {
        targets.set(keyVar, candidate)
        return
    }
    if (existing === 'ambiguous' || candidate === 'ambiguous') {
        targets.set(keyVar, 'ambiguous')
        return
    }
    const candPrefix = candidate.prefix
    if (
        existing.root !== candidate.root ||
        existing.prefix.length !== candPrefix.length ||
        existing.prefix.some((seg, i) => seg !== candPrefix[i])
    ) {
        targets.set(keyVar, 'ambiguous')
    }
}

function collectDynamicKeyVarsInExpr (expr: FieldExpr, out: Set<string>, targets: Map<string, RawKeyTarget>): void {
    switch (expr.kind) {
        case 'dynamic_field':
            if (expr.keyVarName != null) {
                out.add(expr.keyVarName)
                recordKeyTarget(targets, expr.keyVarName, expr.base)
            }
            collectDynamicKeyVarsInExpr(expr.base, out, targets)
            collectDynamicKeyVarsInExpr(expr.keyExpr, out, targets)
            break
        case 'isfield':
        case 'rmfield':
            if (expr.keyVarName != null) {
                out.add(expr.keyVarName)
                recordKeyTarget(targets, expr.keyVarName, expr.base)
            }
            collectDynamicKeyVarsInExpr(expr.base, out, targets)
            if (expr.dynamicKey != null) {
                collectDynamicKeyVarsInExpr(expr.dynamicKey, out, targets)
            }
            break
        case 'setfield':
        case 'getfield': {
            const isSingleDirectKey = expr.allArgs.length === (expr.kind === 'setfield' ? 3 : 2)
            for (const kv of expr.keyVarNames) {
                out.add(kv)
                recordKeyTarget(targets, kv, isSingleDirectKey ? expr.base : null)
            }
            for (const a of expr.allArgs) {
                collectDynamicKeyVarsInExpr(a, out, targets)
            }
            break
        }
        case 'indexed_access':
            collectDynamicKeyVarsInExpr(expr.base, out, targets)
            for (const ie of expr.indexExprs) {
                collectDynamicKeyVarsInExpr(ie, out, targets)
            }
            for (const seg of expr.trailingSegments) {
                if (seg.kind === 'dynamic') {
                    if (seg.keyVarName != null) {
                        out.add(seg.keyVarName)
                        recordKeyTarget(targets, seg.keyVarName, null)
                    }
                    collectDynamicKeyVarsInExpr(seg.keyExpr, out, targets)
                } else if (seg.kind === 'index') {
                    for (const ie of seg.indexExprs) {
                        collectDynamicKeyVarsInExpr(ie, out, targets)
                    }
                }
            }
            break
        case 'struct_literal':
            for (const e of expr.entries) {
                collectDynamicKeyVarsInExpr(e.value, out, targets)
            }
            for (const dk of expr.dynamicKeyExprs) {
                if (dk.kind === 'var') {
                    out.add(dk.name)
                    recordKeyTarget(targets, dk.name, null)
                }
                collectDynamicKeyVarsInExpr(dk, out, targets)
            }
            break
        case 'fieldnames':
            collectDynamicKeyVarsInExpr(expr.base, out, targets)
            break
        case 'orderfields':
            for (const a of expr.allArgs) {
                collectDynamicKeyVarsInExpr(a, out, targets)
            }
            break
        case 'call':
            for (const a of expr.args) {
                collectDynamicKeyVarsInExpr(a, out, targets)
            }
            break
        case 'cell_literal':
            for (const el of expr.elements) {
                collectDynamicKeyVarsInExpr(el, out, targets)
            }
            break
        case 'composite':
            for (const s of expr.subExprs) {
                collectDynamicKeyVarsInExpr(s, out, targets)
            }
            break
        case 'anonymous_func':
            collectDynamicKeyVarsInExpr(expr.bodyExpr, out, targets)
            break
        case 'literal':
        case 'var':
        case 'dotted_access':
        case 'unsupported':
            break
    }
}

function collectDynamicKeyVarsInTarget (lhs: AssignLhsTarget, out: Set<string>, targets: Map<string, RawKeyTarget>): void {
    if (lhs.kind === 'dynamic_field') {
        if (lhs.keyVarName != null) {
            out.add(lhs.keyVarName)
            recordKeyTarget(
                targets,
                lhs.keyVarName,
                lhs.hasTrailingDynamicOrIndex === true
                    ? null
                    : { kind: 'lhs', root: lhs.rootName, prefix: lhs.staticPrefix }
            )
        }
        collectDynamicKeyVarsInExpr(lhs.keyExpr, out, targets)
        for (const te of lhs.trailingExprs ?? []) {
            collectDynamicKeyVarsInExpr(te, out, targets)
        }
    } else if (lhs.kind === 'indexed') {
        for (const ie of lhs.indexExprs) {
            collectDynamicKeyVarsInExpr(ie, out, targets)
        }
    }
}

function collectDynamicKeyVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>, targets: Map<string, RawKeyTarget>): void {
    for (const s of stmts) {
        if (s.kind === 'assign') {
            collectDynamicKeyVarsInTarget(s.lhs, out, targets)
            collectDynamicKeyVarsInExpr(s.rhs, out, targets)
        } else if (s.kind === 'multi_assign') {
            for (const t of s.targets) {
                collectDynamicKeyVarsInTarget(t, out, targets)
            }
            collectDynamicKeyVarsInExpr(s.rhs, out, targets)
        } else if (s.kind === 'expr') {
            collectDynamicKeyVarsInExpr(s.expr, out, targets)
        } else if (s.kind === 'branch') {
            if (s.switchExpr != null) {
                collectDynamicKeyVarsInExpr(s.switchExpr, out, targets)
            }
            for (const b of s.branches) {
                if (b.condExpr != null) {
                    collectDynamicKeyVarsInExpr(b.condExpr, out, targets)
                }
                collectDynamicKeyVarsInStmts(b.body, out, targets)
            }
        } else if (s.kind === 'loop') {
            if (s.iterOrCondExpr != null) {
                collectDynamicKeyVarsInExpr(s.iterOrCondExpr, out, targets)
            }
            collectDynamicKeyVarsInStmts(s.body, out, targets)
        } else if (s.kind === 'try_catch') {
            collectDynamicKeyVarsInStmts(s.tryBody, out, targets)
            if (s.catchBody != null) {
                collectDynamicKeyVarsInStmts(s.catchBody, out, targets)
            }
        }
    }
}

// ============================================================================
// File-Level Entry Point
// ============================================================================

export function extractFileFieldPathIR (
    codeInfo: MatlabCodeInfo,
    normalizedSourceText: string,
    fileFsPath: string,
    inheritNestedImports = true
): FileFieldPathIR {
    const uri = toCanonicalFileUri(codeInfo.uri)
    const canonicalKey = canonicalFileKey(uri)
    const sourceIndex = new SourceIndex(normalizedSourceText)
    const pkg = codeInfo.package

    const ownedScopeEntries: Array<{
        scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
        scopeKey: string
        qualifiedName: string
        shortName: string
        parentScopeKey: string | null
        parentFunctionScopes: MatlabFunctionScopeInfo[]
        importTable: ScopeImportTable
        isScriptGlobal: boolean
        isPrimaryFunction: boolean
        isClassMethod: boolean
        isStaticMethod: boolean
        isConstructor: boolean
        range: Range
        excludedSpans: ExcludedSpan[]
        bodyStartOffset: number
        bodyEndOffset: number
        inputParams: ReadonlyArray<string | null>
        outputParams: ReadonlyArray<string | null>
        hasVarargin: boolean
        hasVarargout: boolean
        malformedHeaderReason?: string
    }> = []

    const localFnNames = new Set<string>()
    for (const [fnName, fnInfo] of codeInfo.globalScopeInfo.functionScopes.entries()) {
        if (fnInfo.functionScopeInfo != null) {
            localFnNames.add(fnName)
        }
    }

    const globalImportTable = parseScopeImports(
        sourceIndex,
        codeInfo.globalScopeInfo,
        codeInfo.conditionalBlocks,
        EMPTY_SCOPE_IMPORT_TABLE,
        uri,
        inheritNestedImports
    )

    const registerFunctionScope = (
        fnScope: MatlabFunctionScopeInfo,
        parentScopeKey: string | null,
        parentFnScopes: MatlabFunctionScopeInfo[],
        parentImportTable: ScopeImportTable,
        qualifiedPrefix: string,
        isPrimaryFunction: boolean,
        isClassMethod: boolean
    ): void => {
        const shortName = fnScope.declarationNameId.name
        const qualifiedName = qualifiedPrefix.length > 0 ? `${qualifiedPrefix}/${shortName}` : (pkg.length > 0 && isPrimaryFunction ? `${pkg}.${shortName}` : shortName)
        const scopeKey = `${canonicalKey}::${qualifiedName}`
        const importTable = parseScopeImports(
            sourceIndex,
            fnScope,
            codeInfo.conditionalBlocks,
            parentImportTable,
            uri,
            inheritNestedImports
        )
        const header = parseFunctionHeader(sourceIndex, fnScope)
        const rawScopeEnd = sourceIndex.positionToOffset(fnScope.range.end)
        const bodyEndOffset = rawScopeEnd

        const excludedSpans: ExcludedSpan[] = []
        for (const argBlock of fnScope.argumentsBlocks) {
            excludedSpans.push({
                startOffset: sourceIndex.positionToOffset(argBlock.start),
                endOffset: sourceIndex.positionToOffset(argBlock.end)
            })
        }
        for (const nested of fnScope.functionScopes.values()) {
            if (nested.functionScopeInfo != null) {
                excludedSpans.push({
                    startOffset: sourceIndex.positionToOffset(nested.functionScopeInfo.range.start),
                    endOffset: sourceIndex.positionToOffset(nested.functionScopeInfo.range.end)
                })
            }
        }

        ownedScopeEntries.push({
            scope: fnScope,
            scopeKey,
            qualifiedName,
            shortName,
            parentScopeKey,
            parentFunctionScopes: parentFnScopes,
            importTable,
            isScriptGlobal: false,
            isPrimaryFunction,
            isClassMethod,
            isStaticMethod: fnScope.functionInfo.isStaticMethod,
            isConstructor: fnScope.functionInfo.isConstructor,
            range: fnScope.range,
            excludedSpans,
            bodyStartOffset: header.bodyStartOffset,
            bodyEndOffset,
            inputParams: header.inputParams,
            outputParams: header.outputParams,
            hasVarargin: header.hasVarargin,
            hasVarargout: header.hasVarargout,
            malformedHeaderReason: header.malformedReason
        })

        for (const nested of fnScope.functionScopes.values()) {
            if (nested.functionScopeInfo != null) {
                registerFunctionScope(
                    nested.functionScopeInfo,
                    scopeKey,
                    [...parentFnScopes, fnScope],
                    importTable,
                    qualifiedName,
                    false,
                    false
                )
            }
        }
    }

    // 1. Classdef methods (if present)
    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo: MatlabClassdefInfo | undefined = classScope?.classdefInfo
    if (classScope != null && classdefInfo != null) {
        const classQual = pkg.length > 0
            ? `${pkg}.${classdefInfo.declarationNameId.name}`
            : classdefInfo.declarationNameId.name
        for (const methodInfo of classScope.functionScopes.values()) {
            if (methodInfo.functionScopeInfo != null && methodInfo.functionScopeInfo.parentScope === classdefInfo) {
                registerFunctionScope(
                    methodInfo.functionScopeInfo,
                    null,
                    [],
                    globalImportTable,
                    classQual,
                    false,
                    true
                )
            }
        }
    }

    // 2. Top-level functions (primary + file-local helpers + @Class supplementary method)
    let fnIdx = 0
    let primaryQual = ''
    for (const fnInfo of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fnInfo.functionScopeInfo != null) {
            const isPrimary = fnIdx === 0 && classdefInfo == null
            const isClassMethod = fnInfo.isMethod
            const qualPrefix = isPrimary ? '' : (primaryQual.length > 0 ? primaryQual : '')
            registerFunctionScope(
                fnInfo.functionScopeInfo,
                null,
                [],
                globalImportTable,
                qualPrefix,
                isPrimary,
                isClassMethod
            )
            if (isPrimary) {
                primaryQual = pkg.length > 0 ? `${pkg}.${fnInfo.functionScopeInfo.declarationNameId.name}` : fnInfo.functionScopeInfo.declarationNameId.name
            }
            fnIdx += 1
        }
    }

    // 3. Script global scope (if no classdef and either no functions or script code exists before local functions)
    if (classdefInfo == null) {
        const globalExcluded: ExcludedSpan[] = []
        for (const fnInfo of codeInfo.globalScopeInfo.functionScopes.values()) {
            if (fnInfo.functionScopeInfo != null) {
                globalExcluded.push({
                    startOffset: sourceIndex.positionToOffset(fnInfo.functionScopeInfo.range.start),
                    endOffset: sourceIndex.positionToOffset(fnInfo.functionScopeInfo.range.end)
                })
            }
        }
        const hasGlobalCode = globalExcluded.length === 0 ||
            trimCodeSpan(normalizedSourceText, 0, Math.min(...globalExcluded.map(e => e.startOffset))) != null
        if (hasGlobalCode) {
            const globalRange = sourceIndex.rangeFromOffsets(0, normalizedSourceText.length)
            ownedScopeEntries.push({
                scope: codeInfo.globalScopeInfo,
                scopeKey: `${canonicalKey}::<script>`,
                qualifiedName: '<script>',
                shortName: '<script>',
                parentScopeKey: null,
                parentFunctionScopes: [],
                importTable: globalImportTable,
                isScriptGlobal: true,
                isPrimaryFunction: false,
                isClassMethod: false,
                isStaticMethod: false,
                isConstructor: false,
                range: globalRange,
                excludedSpans: globalExcluded,
                bodyStartOffset: 0,
                bodyEndOffset: normalizedSourceText.length,
                inputParams: [],
                outputParams: [],
                hasVarargin: false,
                hasVarargout: false
            })
        }
    }

    // Run Pass 5 dynamic dispatch analysis across owned scopes once
    const dynamicDispatch = analyzeFileDynamicDispatch(
        codeInfo,
        sourceIndex,
        fileFsPath,
        ownedScopeEntries.map(e => ({
            scope: e.scope,
            scopeKey: e.scopeKey,
            importTable: e.importTable,
            parentFunctionScopes: e.parentFunctionScopes
        }))
    )

    // Parse statements for every scope
    const parsedByScopeKey = new Map<string, {
        entry: typeof ownedScopeEntries[number]
        statements: FieldStmt[]
        syntaxIssues: FieldSyntaxIssue[]
        persistentVars: Set<string>
        globalVars: Set<string>
        nestedFnNames: Set<string>
        localVarNames: Set<string>
        shadowedBuiltins: Set<string>
        nestedMutatedVars: Set<string>
    }>()

    for (const entry of ownedScopeEntries) {
        const persistentVars = new Set<string>(
            entry.scope instanceof MatlabFunctionScopeInfo
                ? parsePersistentDeclarations(sourceIndex, entry.scope).keys()
                : []
        )
        const globalVars = new Set<string>(entry.scope.globals)
        for (const g of parseGlobalDeclarations(sourceIndex, entry.scope).keys()) {
            globalVars.add(g)
        }

        const nestedFnNames = new Set<string>()
        if (entry.scope instanceof MatlabFunctionScopeInfo) {
            for (const nName of entry.scope.functionScopes.keys()) {
                nestedFnNames.add(nName)
            }
        }

        const localVarNames = new Set<string>()
        for (const v of entry.scope.variables.keys()) {
            localVarNames.add(v)
        }
        for (const g of globalVars) {
            localVarNames.add(g)
        }
        for (const p of persistentVars) {
            localVarNames.add(p)
        }
        for (const inp of entry.inputParams) {
            if (inp != null) {
                localVarNames.add(inp)
            }
        }
        for (const outp of entry.outputParams) {
            if (outp != null) {
                localVarNames.add(outp)
            }
        }
        for (const parentFn of entry.parentFunctionScopes) {
            for (const v of parentFn.variables.keys()) {
                localVarNames.add(v)
            }
            for (const inp of parentFn.inputArgs) {
                localVarNames.add(inp)
            }
            for (const outp of parentFn.outputArgs) {
                localVarNames.add(outp)
            }
        }

        const shadowedBuiltins = new Set<string>()
        const scopeImports = entry.importTable.getScopeImports()
        const visibleFnNames = new Set<string>([...localFnNames, ...nestedFnNames])
        if (!entry.isScriptGlobal) {
            visibleFnNames.add(entry.shortName)
        }
        for (const parentFn of entry.parentFunctionScopes) {
            visibleFnNames.add(parentFn.declarationNameId.name)
            for (const sibName of parentFn.functionScopes.keys()) {
                visibleFnNames.add(sibName)
            }
        }
        for (const b of [...SPECIAL_BUILTINS, ...PROVEN_NON_CELL_BUILTINS]) {
            if (
                localVarNames.has(b) ||
                visibleFnNames.has(b) ||
                scopeImports.exactByAlias.has(b)
            ) {
                shadowedBuiltins.add(b)
            }
        }
        const hasWildcardImport = scopeImports.wildcardPrefixes.length > 0

        const nestedMutatedVars = new Set<string>()
        if (entry.scope instanceof MatlabFunctionScopeInfo) {
            for (const v of localVarNames) {
                if (hasNestedMutationOfVar(entry.scope, v)) {
                    nestedMutatedVars.add(v)
                }
            }
        }

        const syntaxIssues: FieldSyntaxIssue[] = []
        if (entry.malformedHeaderReason != null) {
            syntaxIssues.push({
                uri,
                range: entry.range,
                expression: entry.qualifiedName,
                reason: entry.malformedHeaderReason
            })
        }
        const rawStmts = scanRawStatements(
            normalizedSourceText,
            entry.bodyStartOffset,
            entry.bodyEndOffset,
            entry.excludedSpans,
            uri,
            sourceIndex,
            syntaxIssues
        )

        const parseCtx: ParseContext = {
            uri,
            sourceIndex,
            text: normalizedSourceText,
            shadowedBuiltins,
            hasWildcardImport,
            localVarNames,
            lambdaParams: new Set(),
            allowTrailingFunctionEnd: !entry.isScriptGlobal,
            syntaxIssues
        }
        const blockRes = parseStatementBlock(rawStmts, 0, new Set(), parseCtx, persistentVars)

        parsedByScopeKey.set(entry.scopeKey, {
            entry,
            statements: blockRes.stmts,
            syntaxIssues,
            persistentVars,
            globalVars,
            nestedFnNames,
            localVarNames,
            shadowedBuiltins,
            nestedMutatedVars
        })
    }

    // Fixed-point alwaysThrows detection so arbitrary-depth local helper chains propagate across sibling scopes
    const alwaysThrowsLocalNames = new Set<string>()
    let alwaysThrowsChanged = true
    while (alwaysThrowsChanged) {
        alwaysThrowsChanged = false
        for (const p of parsedByScopeKey.values()) {
            if (p.entry.isScriptGlobal || alwaysThrowsLocalNames.has(p.entry.shortName)) {
                continue
            }
            if (stmtBlockAlwaysThrows(p.statements, p.shadowedBuiltins, alwaysThrowsLocalNames, p.localVarNames)) {
                alwaysThrowsLocalNames.add(p.entry.shortName)
                alwaysThrowsChanged = true
            }
        }
    }

    // Assemble final ScopeFieldIR objects
    const scopes: ScopeFieldIR[] = []
    const scopesByKey = new Map<string, ScopeFieldIR>()
    const allSyntaxIssues: FieldSyntaxIssue[] = []

    for (const p of parsedByScopeKey.values()) {
        const inputParamNames = new Set<string>(p.entry.inputParams.filter((n): n is string => n != null))
        if (p.entry.hasVarargin) {
            inputParamNames.add('varargin')
        }
        const persistentClassifications = classifyPersistentVars(
            p.persistentVars,
            p.statements,
            p.shadowedBuiltins,
            alwaysThrowsLocalNames,
            p.localVarNames,
            inputParamNames
        )
        const alwaysThrows = stmtBlockAlwaysThrows(p.statements, p.shadowedBuiltins, alwaysThrowsLocalNames, p.localVarNames)

        // Detect formal parameter indices used as dynamic field keys and never reassigned (including nested mutations)
        const writtenVars = new Set<string>()
        collectWrittenVarsInStmts(p.statements, writtenVars)
        const dynamicKeyVars = new Set<string>()
        const dynamicKeyTargets = new Map<string, RawKeyTarget>()
        collectDynamicKeyVarsInStmts(p.statements, dynamicKeyVars, dynamicKeyTargets)
        const keyParamIndices: number[] = []
        const keyTargetSpecByKeyParam = new Map<number, KeyTargetSpec>()
        for (let k = 0; k < p.entry.inputParams.length; k++) {
            const pName = p.entry.inputParams[k]
            if (pName != null && dynamicKeyVars.has(pName) && !writtenVars.has(pName) && !p.nestedMutatedVars.has(pName)) {
                keyParamIndices.push(k)
                const rawTarget = dynamicKeyTargets.get(pName)
                if (rawTarget == null || rawTarget === 'ambiguous') {
                    keyTargetSpecByKeyParam.set(k, 'ambiguous')
                } else {
                    const targetIdx = p.entry.inputParams.indexOf(rawTarget.root)
                    if (targetIdx >= 0) {
                        keyTargetSpecByKeyParam.set(k, { paramIndex: targetIdx, prefix: rawTarget.prefix })
                    } else {
                        keyTargetSpecByKeyParam.set(k, 'ambiguous')
                    }
                }
            }
        }

        // Route Pass 5 eval/assignin/run taint per scope
        const localEvalRanges: Array<{ range: Range, expression: string, reason: string }> = []
        const callerEvalRanges: Array<{ range: Range, expression: string, reason: string }> = []
        const baseEvalRanges: Array<{ range: Range, expression: string, reason: string }> = []
        let hasBaseWorkspaceMutation = false

        for (const ev of dynamicDispatch.evalCalls) {
            if (ev.scopeKey !== p.entry.scopeKey) {
                continue
            }
            const evReason = `${ev.kind}(...) executes or mutates dynamic workspace state.`
            if (ev.kind === 'evalin' || ev.kind === 'assignin') {
                if (!ev.targetsCallerOrDynamicWorkspace) {
                    hasBaseWorkspaceMutation = true
                    baseEvalRanges.push({ range: ev.range, expression: ev.expression, reason: evReason })
                    if (p.entry.isScriptGlobal) {
                        localEvalRanges.push({ range: ev.range, expression: ev.expression, reason: evReason })
                    }
                } else {
                    // `'caller'` or dynamic workspace -> propagates to callers!
                    callerEvalRanges.push({ range: ev.range, expression: ev.expression, reason: evReason })
                    localEvalRanges.push({ range: ev.range, expression: ev.expression, reason: evReason })
                }
            } else {
                localEvalRanges.push({ range: ev.range, expression: ev.expression, reason: evReason })
            }
        }
        for (const runCall of dynamicDispatch.runCalls) {
            if (runCall.scopeKey === p.entry.scopeKey) {
                localEvalRanges.push({
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: 'run(...) executes a script in the caller workspace and may read or mutate struct variables.'
                })
            }
        }

        allSyntaxIssues.push(...p.syntaxIssues)

        const scopeIR: ScopeFieldIR = {
            scopeKey: p.entry.scopeKey,
            qualifiedName: p.entry.qualifiedName,
            shortName: p.entry.shortName,
            uri,
            scope: p.entry.scope,
            parentScopeKey: p.entry.parentScopeKey,
            parentFunctionScopes: p.entry.parentFunctionScopes,
            importTable: p.entry.importTable,
            range: p.entry.range,
            isScriptGlobal: p.entry.isScriptGlobal,
            isPrimaryFunction: p.entry.isPrimaryFunction,
            isClassMethod: p.entry.isClassMethod,
            isStaticMethod: p.entry.isStaticMethod,
            isConstructor: p.entry.isConstructor,
            inputParams: p.entry.inputParams,
            outputParams: p.entry.outputParams,
            hasVarargin: p.entry.hasVarargin,
            hasVarargout: p.entry.hasVarargout,
            persistentVars: p.persistentVars,
            persistentClassifications,
            globalVars: p.globalVars,
            localFunctionNames: localFnNames,
            nestedFunctionNames: p.nestedFnNames,
            localVarNames: p.localVarNames,
            shadowedBuiltins: p.shadowedBuiltins,
            nestedMutatedVars: p.nestedMutatedVars,
            keyParamIndices,
            keyTargetSpecByKeyParam,
            alwaysThrows,
            statements: p.statements,
            syntaxIssues: p.syntaxIssues,
            hasLocalEvalTaint: localEvalRanges.length > 0,
            hasCallerWorkspaceMutation: callerEvalRanges.length > 0,
            hasBaseWorkspaceMutation,
            localEvalRanges,
            callerEvalRanges,
            baseEvalRanges
        }

        scopes.push(scopeIR)
        scopesByKey.set(scopeIR.scopeKey, scopeIR)
    }

    return {
        uri,
        canonicalKey,
        codeInfo,
        sourceIndex,
        scopes,
        scopesByKey,
        dynamicDispatch,
        syntaxIssues: allSyntaxIssues
    }
}
