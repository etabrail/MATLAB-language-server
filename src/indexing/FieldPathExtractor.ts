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
    capturedCode,
    FileDynamicDispatchAnalysis,
    tokenizeArgumentsAttributes,
    trySkipMatlabBlockComment
} from './DynamicDispatchAnalyzer'
import { hasNestedMutationOfVar, hasNestedReferenceOfVar, isNestedScopeShadowingVar } from './StaticReceiverTypeResolver'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import {
    analyzeExprLogicalOutcome,
    analyzeOrderedBranches,
    someAssignmentTargetExpr,
    someFieldExprChild,
    someFieldStmtChild,
    staticFieldValue
} from './FieldControlFlow'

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

export type StructLiteralShape = 'scalar' | 'non_scalar' | 'unknown_cell'

export type StructLiteralValueWrapper = 'direct' | 'singleton_cell' | 'empty_cell' | 'multi_cell'

export interface StructLiteralOperand {
    readonly keyExpr: FieldExpr
    readonly valueExpr?: FieldExpr
    readonly knownKey?: KeyLiteralItem
    readonly valueWrapper: StructLiteralValueWrapper
}

export interface StructLiteralShapeResult {
    readonly shape: StructLiteralShape
    readonly shapeReason?: string
}

export interface FieldCallExpr {
    readonly kind: 'call'
    readonly capturedCall?: FieldCallExpr
    readonly calleeName: string
    readonly calleeComponents: readonly NamedRange[]
    readonly args: readonly FieldExpr[]
    readonly isCommandSyntax: boolean
    readonly range: Range
    readonly rawText: string
}

export type FieldExpr =
    | {
        readonly kind: 'literal'
        readonly scalarType: 'string' | 'numeric_or_logical'
        readonly stringValue?: string
        readonly handleName?: string
        readonly logicalValue?: boolean
        readonly numericValue?: number
        readonly numericText?: string
        readonly quoteStyle?: 'single' | 'double'
        readonly innerRange?: Range
        readonly range: Range
    }
    | {
        readonly kind: 'cell_literal'
        readonly elements: readonly FieldExpr[]
        readonly isSingleton: boolean
        readonly isEmpty: boolean
        readonly dimensions?: { readonly rows: number, readonly columns: number }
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
        readonly originalCall?: FieldCallExpr
        readonly shape: StructLiteralShape
        readonly operands: readonly StructLiteralOperand[]
        readonly shapeReason?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'struct_conversion'
        readonly originalCall?: FieldCallExpr
        readonly valueExpr: FieldExpr
        readonly reason: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'isfield'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly literalKeys?: readonly KeyLiteralItem[]
        readonly dynamicKey?: FieldExpr
        readonly keyVarName?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'fieldnames'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'rmfield'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly literalKeys?: readonly KeyLiteralItem[]
        readonly dynamicKey?: FieldExpr
        readonly keyVarName?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'setfield'
        readonly originalCall?: FieldCallExpr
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
        readonly originalCall?: FieldCallExpr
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
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | FieldCallExpr
    | {
        readonly kind: 'anonymous_func'
        readonly params: readonly string[]
        readonly bodyExpr: FieldExpr
        readonly capturedVars: readonly string[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'short_circuit'
        readonly operator: '&&' | '||' | '&' | '|'
        readonly evaluationContext: 'conditional' | 'value'
        readonly operands: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'unary_not'
        readonly operand: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'composite'
        readonly subExprs: readonly FieldExpr[]
        readonly isProvenNonCellScalar: boolean
        readonly transpose?: boolean
        readonly arithmetic?: readonly string[]
        readonly relational?: readonly string[]
        readonly integerRange?: { readonly start: number, readonly step: number, readonly end: number }
        readonly matrixShape?: { readonly rows: number, readonly columns: number }
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'name_value_arg'
        readonly name: string
        readonly nameRange: Range
        readonly valueExpr: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly range: Range
        readonly rawText: string
    }

type SpecializedFieldExpr = Extract<FieldExpr, {
    kind: 'struct_literal' | 'struct_conversion' | 'isfield' | 'fieldnames' | 'rmfield' | 'setfield' | 'getfield' | 'orderfields'
}>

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
        readonly componentRanges: readonly Range[]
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
        readonly isParfor?: boolean
        readonly loopVar?: string
        readonly iterOrCondExpr?: FieldExpr
        readonly body: readonly FieldStmt[]
        readonly range: Range
    }
    | {
        readonly kind: 'struct_merge'
        readonly dstVar: string
        readonly missingNamesOutput?: string
        readonly srcExpr: FieldExpr
        readonly mode: 'fill_missing' | 'overwrite'
        readonly requiredBuiltins: readonly string[]
        readonly fallbackStmts: readonly FieldStmt[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'try_catch'
        readonly tryBody: readonly FieldStmt[]
        readonly catchVar?: string
        readonly catchBody: readonly FieldStmt[]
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

export interface NameValueFieldDeclIR {
    readonly fieldName: string
    readonly fieldRange: Range
    readonly rootRange: Range
    readonly fullRange: Range
    readonly hasDefault: boolean
    readonly defaultExpr?: FieldExpr
}

export interface NameValueStructParamIR {
    readonly paramName: string
    readonly paramIndex: number
    readonly fields: readonly NameValueFieldDeclIR[]
    readonly classPropertyExpansions: ReadonlyArray<{ readonly className: string, readonly range: Range }>
}

export interface PositionalParamDefaultIR {
    readonly paramName: string
    readonly paramIndex: number
    readonly range: Range
    readonly defaultExpr: FieldExpr
}

export type KeyTargetSpec =
    | { readonly paramIndex: number, readonly prefix: readonly string[] }
    | 'ambiguous'

export interface ScopeFieldIR {
    readonly scopeKey: string
    readonly fileKey: string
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
    readonly inputParamRanges: ReadonlyArray<Range | null>
    readonly outputParams: ReadonlyArray<string | null>
    readonly outputParamRanges: ReadonlyArray<Range | null>
    readonly hasVarargin: boolean
    readonly hasVarargout: boolean
    readonly hasRepeatingArgs: boolean
    readonly firstRepeatingParamIndex: number | null
    readonly nameValueParams: readonly NameValueStructParamIR[]
    readonly positionalParamDefaults: readonly PositionalParamDefaultIR[]
    readonly persistentVars: ReadonlySet<string>
    readonly globalVars: ReadonlySet<string>
    readonly localFunctionNames: ReadonlySet<string>
    readonly nestedFunctionNames: ReadonlySet<string>
    readonly localVarNames: ReadonlySet<string>
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly hasWildcardImport: boolean
    readonly nestedMutatedVars: ReadonlySet<string>
    readonly nestedSharedVars: ReadonlySet<string>
    readonly keyParamIndices: readonly number[]
    readonly keyTargetSpecByKeyParam: ReadonlyMap<number, KeyTargetSpec>
    readonly keyListParamIndices: readonly number[]
    readonly keyListTargetSpecByParam: ReadonlyMap<number, KeyTargetSpec>
    readonly nonStructDeclRanges: readonly Range[]
    readonly statements: readonly FieldStmt[]
    readonly hasSerialLoop: boolean
    readonly syntaxIssues: readonly FieldSyntaxIssue[]
}

export interface BoundScopeFieldIR extends ScopeFieldIR {
    readonly persistentClassifications: ReadonlyMap<string, PersistentVarClassification>
    readonly hasSelfWorkspaceMutation: boolean
    readonly hasCallerWorkspaceMutation: boolean
    readonly hasBaseWorkspaceMutation: boolean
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

/** True when a variable is local to its scope and not shared via nested, persistent, or global storage. */
export function isTrackableLocalVar (
    scope: Pick<ScopeFieldIR, 'nestedMutatedVars' | 'persistentVars' | 'globalVars'>,
    varName: string
): boolean {
    return !scope.nestedMutatedVars.has(varName) &&
        !scope.persistentVars.has(varName) &&
        !scope.globalVars.has(varName)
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
    'randn', 'floor', 'ceil', 'round', 'mod', 'rem', 'sprintf', 'strcmp', 'strcmpi',
    'sin', 'cos', 'atan2', 'hypot'
])

const IDENT_START_RE = /[A-Za-z]/
const NUMBER_LITERAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?[iIjJ]?$/
const NUMBER_TOKEN = /(?:\d+(?:\.(?![*/\\^'])\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?[iIjJ]?/y
const ARITHMETIC_OPERATORS = new Map([
    ['+', 'plus'], ['-', 'minus'], ['*', 'mtimes'], ['/', 'mrdivide'], ['^', 'mpower'],
    ['.*', 'times'], ['./', 'rdivide'], ['.^', 'power']
])
const SMALL_UNSIGNED_DECIMAL_RE = /^\d{1,6}$/

const MATLAB_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

const MAX_EXPR_DEPTH = 40
const MAX_STMT_DEPTH = 64

const irCache = new WeakMap<MatlabCodeInfo, { readonly normalizedSourceText: string, readonly inheritNestedImports: boolean, readonly ir: FileFieldPathIR }>()

export function getCachedOrExtractFileFieldPathIR (
    codeInfo: MatlabCodeInfo,
    normalizedSourceText: string,
    fileFsPath: string,
    inheritNestedImports = true
): FileFieldPathIR {
    const cached = irCache.get(codeInfo)
    if (
        cached != null &&
        cached.normalizedSourceText === normalizedSourceText &&
        cached.inheritNestedImports === inheritNestedImports
    ) {
        return cached.ir
    }
    const ir = extractFileFieldPathIR(codeInfo, normalizedSourceText, fileFsPath, inheritNestedImports)
    irCache.set(codeInfo, { normalizedSourceText, inheritNestedImports, ir })
    return ir
}

// ============================================================================
// Multiline Function Header Parser (preserving positional order & `~`)
// ============================================================================

export interface ParsedFunctionHeader {
    readonly inputParams: ReadonlyArray<string | null>
    readonly inputParamRanges: ReadonlyArray<Range | null>
    readonly outputParams: ReadonlyArray<string | null>
    readonly outputParamRanges: ReadonlyArray<Range | null>
    readonly hasVarargin: boolean
    readonly hasVarargout: boolean
    readonly bodyStartOffset: number
    readonly malformedReason?: string
}

function parseParamList (
    text: string,
    start: number,
    end: number,
    allowWhitespaceSep: boolean,
    sourceIndex?: SourceIndex
): {
        readonly params: Array<string | null>
        readonly ranges: Array<Range | null>
        readonly hasVararg: boolean
        readonly malformed: boolean
    } {
    const params: Array<string | null> = []
    const ranges: Array<Range | null> = []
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
            return { params, ranges, hasVararg, malformed: true }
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
                return { params, ranges, hasVararg, malformed: true }
            }
            expectingParam = true
            sawCommaSinceParam = true
            sawSeparatorSinceParam = true
            i += 1
            continue
        }
        if (!expectingParam && (!allowWhitespaceSep || !sawSeparatorSinceParam)) {
            return { params, ranges, hasVararg, malformed: true }
        }
        if (ch === '~') {
            params.push(null)
            ranges.push(null)
            expectingParam = false
            sawAnyParam = true
            sawCommaSinceParam = false
            sawSeparatorSinceParam = false
            i += 1
            continue
        }
        const id = readIdentifierAt(text, i)
        if (id == null || id.endOffset > end) {
            return { params, ranges, hasVararg, malformed: true }
        }
        if (id.name === 'varargin' || id.name === 'varargout') {
            hasVararg = true
        }
        params.push(id.name)
        ranges.push(sourceIndex != null ? sourceIndex.rangeFromOffsets(i, id.endOffset) : null)
        expectingParam = false
        sawAnyParam = true
        sawCommaSinceParam = false
        sawSeparatorSinceParam = false
        i = id.endOffset
    }
    if (sawAnyParam && sawCommaSinceParam) {
        return { params, ranges, hasVararg, malformed: true }
    }
    return { params, ranges, hasVararg, malformed: false }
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
    const outputParamRanges: Array<Range | null> = []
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
                        const parsed = parseParamList(text, lhsTrim.startOffset + 1, lhsTrim.endOffset - 1, true, sourceIndex)
                        outputParams.push(...parsed.params)
                        outputParamRanges.push(...parsed.ranges)
                        hasVarargout = parsed.hasVararg
                        if (parsed.malformed) {
                            malformedReason = 'Malformed function output parameter list.'
                        }
                    } else if (text[lhsTrim.startOffset] === '~') {
                        outputParams.push(null)
                        outputParamRanges.push(null)
                    } else {
                        const singleOut = readIdentifierAt(text, lhsTrim.startOffset)
                        if (singleOut != null && singleOut.endOffset === lhsTrim.endOffset) {
                            outputParams.push(singleOut.name)
                            outputParamRanges.push(sourceIndex.rangeFromOffsets(lhsTrim.startOffset, singleOut.endOffset))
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
    const inputParamRanges: Array<Range | null> = []
    let hasVarargin = false
    let headerEnd = nameEnd
    const wsAfterName = skipWhitespaceAndContinuations(text, nameEnd, false)
    if (wsAfterName.unterminatedContinuation) {
        malformedReason = malformedReason ?? 'Unterminated line continuation in function header.'
    } else if (text[wsAfterName.offset] === '(') {
        const closeParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (closeParen > 0 && closeParen <= scopeEnd) {
            const parsed = parseParamList(text, wsAfterName.offset + 1, closeParen - 1, false, sourceIndex)
            inputParams.push(...parsed.params)
            inputParamRanges.push(...parsed.ranges)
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
        inputParamRanges,
        outputParams,
        outputParamRanges,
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
            i = skipContinuationLines(text, afterCont + 1, bodyEnd)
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
    readonly nonStructDeclRanges: Range[]
    hasSerialLoop: boolean
}

function isUnshadowedBuiltin (name: string, ctx: ParseContext): boolean {
    return !ctx.shadowedBuiltins.has(name) && !ctx.lambdaParams.has(name)
}

function skipCommentAt (text: string, offset: number, end: number): number {
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1
    const marker = getBlockCommentMarkerOnLine(text, lineStart)
    return Math.min(end, marker?.kind === 'open'
        ? skipBlockCommentFromLineStart(text, lineStart)
        : skipLineComment(text, offset))
}

function skipContinuationLines (text: string, start: number, end: number): number {
    let i = start
    while (i < end) {
        const marker = getBlockCommentMarkerOnLine(text, i)
        if (marker?.kind === 'open') {
            i = Math.min(end, skipBlockCommentFromLineStart(text, i))
            continue
        }
        let j = i
        while (j < end && (text[j] === ' ' || text[j] === '\t')) {
            j += 1
        }
        if (j < end && text[j] === '%') {
            const nl = skipLineComment(text, j)
            i = Math.min(end, nl < end && text[nl] === '\n' ? nl + 1 : nl)
            continue
        }
        if (j < end && text[j] === '\r' && j + 1 < end && text[j + 1] === '\n') {
            i = j + 2
            continue
        }
        if (j < end && text[j] === '\n') {
            i = j + 1
            continue
        }
        return j
    }
    return i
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
            i = skipCommentAt(text, i, end)
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = skipLineComment(text, i + 3)
            i = skipContinuationLines(text, Math.min(end, nl + 1), end)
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

export function parseStringArrayOrCellstrLiterals (expr: FieldExpr): KeyLiteralItem[] | null {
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
        if (allSingle && expr.matrixShape?.rows === 1) {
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

export function isValidMatlabFieldName (name: string): boolean {
    return /^[A-Za-z][A-Za-z0-9_]*$/.test(name)
}

export function parseStaticRowStringArrayLiterals (expr: FieldExpr): readonly KeyLiteralItem[] | null {
    if (expr.kind === 'literal' && expr.scalarType === 'string' && expr.stringValue != null) {
        const range = expr.innerRange ?? expr.range
        if (expr.quoteStyle === 'double') {
            return isValidMatlabFieldName(expr.stringValue) ? [{ key: expr.stringValue, range }] : null
        }
        if (expr.quoteStyle === 'single') {
            const value = expr.stringValue
            const keys = Array.from({ length: value.length }, (_, index) => ({ key: value[index], range }))
            return keys.every(item => isValidMatlabFieldName(item.key)) ? keys : null
        }
    }
    if (
        expr.kind !== 'composite' ||
        expr.subExprs.length === 0 ||
        expr.subExprs.length > 32 ||
        !expr.rawText.startsWith('[') ||
        !expr.rawText.endsWith(']')
    ) {
        return null
    }
    if (expr.matrixShape?.rows === 1 && expr.subExprs.every(el =>
        el.kind === 'literal' && el.scalarType === 'string' && el.quoteStyle === 'single' && el.stringValue != null
    )) {
        const keys: KeyLiteralItem[] = []
        for (const el of expr.subExprs) {
            if (el.kind !== 'literal' || el.stringValue == null) {
                return null
            }
            const range = el.innerRange ?? el.range
            for (let index = 0; index < el.stringValue.length; index++) {
                const key = el.stringValue[index]
                if (!isValidMatlabFieldName(key)) {
                    return null
                }
                keys.push({ key, range })
            }
        }
        return keys.length > 0 ? keys : null
    }
    const raw = expr.rawText
    let i = 1
    const innerEnd = raw.length - 1
    while (i < innerEnd) {
        const ch = raw[i]
        // Only spaces, tabs, and commas stay on the same row; uncontinued `\n`/`\r` starts a new MATLAB matrix row!
        if (ch === ' ' || ch === '\t' || ch === ',') {
            i += 1
            continue
        }
        if (textStartsWithContinuation(raw, i)) {
            const nl = skipLineComment(raw, i + 3)
            i = Math.min(innerEnd, nl + 1)
            continue
        }
        if (ch === '"') {
            const next = skipDoubleQuotedString(raw, i)
            if (next > innerEnd || next <= i + 1 || raw[next - 1] !== '"') {
                return null
            }
            i = next
            continue
        }
        // Any `;` or uncontinued newline (row separator), `%` comment, nested delimiter, single-quoted string, identifier, or operator -> reject
        return null
    }
    const keys: KeyLiteralItem[] = []
    for (const el of expr.subExprs) {
        if (
            el.kind !== 'literal' ||
            el.scalarType !== 'string' ||
            el.quoteStyle !== 'double' ||
            el.stringValue == null ||
            !isValidMatlabFieldName(el.stringValue)
        ) {
            return null
        }
        keys.push({ key: el.stringValue, range: el.innerRange ?? el.range })
    }
    return keys.length > 0 ? keys : null
}

export function isProvenNonCellValueExpr (expr: FieldExpr, isUnshadowedBuiltin: (name: string) => boolean): boolean {
    if (expr.kind === 'literal') {
        return true
    }
    if (expr.kind === 'struct_literal') {
        return expr.shape === 'scalar'
    }
    if (expr.kind === 'isfield' || expr.kind === 'short_circuit' || expr.kind === 'unary_not') {
        return true
    }
    if (expr.kind === 'composite') {
        return expr.isProvenNonCellScalar
    }
    if (expr.kind === 'call') {
        return PROVEN_NON_CELL_BUILTINS.has(expr.calleeName) && isUnshadowedBuiltin(expr.calleeName)
    }
    return false
}

export function deriveStructLiteralShape (
    operands: readonly StructLiteralOperand[],
    isProvenNonCell: (expr: FieldExpr) => boolean
): StructLiteralShapeResult {
    let shape: StructLiteralShape = 'scalar'
    let shapeReason: string | undefined
    for (const operand of operands) {
        const value = operand.valueExpr
        if (value == null) {
            return {
                shape: 'unknown_cell',
                shapeReason: 'Odd argument count in struct(...) call (possible varargin/cell expansion).'
            }
        }
        if (operand.valueWrapper === 'empty_cell' || operand.valueWrapper === 'multi_cell') {
            shape = 'non_scalar'
            shapeReason = operand.valueWrapper === 'empty_cell'
                ? 'Empty cell argument in struct(...) creates a 0x0 non-scalar struct array.'
                : 'Multi-element cell argument in struct(...) creates a non-scalar struct array.'
        } else if (operand.valueWrapper === 'direct' && !isProvenNonCell(value) && shape === 'scalar') {
            shape = 'unknown_cell'
            shapeReason = `Value argument "${value.range.start.line + 1}:${value.range.start.character + 1}" in struct(...) is not statically proven non-cell.`
        }
    }
    return { shape, shapeReason }
}

function isProvenLiteralOne (expr: FieldExpr): boolean {
    if (expr.kind === 'literal' && expr.scalarType === 'numeric_or_logical') {
        return true
    }
    return false
}

const NO_BOUND_PARAMS: ReadonlySet<string> = new Set<string>()

function collectReferencedVarsInExpr (expr: FieldExpr, boundParams: ReadonlySet<string>, out: Set<string>): void {
    if (expr.kind === 'var') {
        if (!boundParams.has(expr.name)) {
            out.add(expr.name)
        }
        return
    }
    if (expr.kind === 'dotted_access') {
        if (!boundParams.has(expr.rootName)) {
            out.add(expr.rootName)
        }
        return
    }
    if (expr.kind === 'anonymous_func') {
        const innerBound = expr.params.length > 0 ? new Set([...boundParams, ...expr.params]) : boundParams
        collectReferencedVarsInExpr(expr.bodyExpr, innerBound, out)
        return
    }
    someFieldExprChild(expr, child => {
        collectReferencedVarsInExpr(child, boundParams, out)
        return false
    })
}

function expandDelimitedWhitespaceItems (text: string, spans: readonly TextSpan[]): TextSpan[] {
    return spans.flatMap(span => {
        const items = splitWhitespaceMatrixItems(text, span.startOffset, span.endOffset)
        return items.length > 1 ? items : [span]
    })
}

function parseCellLiteralExpr (span: TextSpan, ctx: ParseContext, depth: number): FieldExpr {
    const innerStart = span.startOffset + 1
    const innerEnd = span.endOffset - 1
    const range = ctx.sourceIndex.rangeFromOffsets(span.startOffset, span.endOffset)
    const { spans, hasEmpty } = splitTopLevelSpans(ctx.text, innerStart, innerEnd, ';,')
    if (spans.length === 0 && !hasEmpty) {
        return {
            kind: 'cell_literal',
            elements: [],
            isSingleton: false,
            isEmpty: true,
            dimensions: { rows: 0, columns: 0 },
            range
        }
    }
    const elements: FieldExpr[] = []
    const rows = splitTopLevelMatrixRows(ctx.text, innerStart, innerEnd)
    let dimensions: { readonly rows: number, readonly columns: number } | undefined
    if (rows != null) {
        let rectangular = true
        let width: number | null = null
        for (const row of rows) {
            const rowItems = splitTopLevelSpans(ctx.text, row.startOffset, row.endOffset, ',')
            const itemSpans = expandDelimitedWhitespaceItems(ctx.text, rowItems.spans)
            rectangular &&= !rowItems.hasEmpty && itemSpans.length > 0
            if (width == null) {
                width = itemSpans.length
            } else if (width !== itemSpans.length) {
                rectangular = false
            }
            for (const item of itemSpans) {
                elements.push(parseExpression(item.startOffset, item.endOffset, ctx, depth + 1))
            }
        }
        if (rectangular) {
            dimensions = { rows: rows.length, columns: width ?? 0 }
        }
    } else {
        for (const item of expandDelimitedWhitespaceItems(ctx.text, spans)) {
            elements.push(parseExpression(item.startOffset, item.endOffset, ctx, depth + 1))
        }
    }
    const isSinglePositiveIntLiteral = (exprs: readonly FieldExpr[]): boolean =>
        exprs.length === 1 &&
        exprs[0].kind === 'literal' &&
        exprs[0].numericValue != null &&
        Number.isInteger(exprs[0].numericValue) &&
        exprs[0].numericValue >= 1
    const hasCslElement = elements.some(el => {
        if (el.kind !== 'indexed_access') return false
        if (el.indexKind === 'brace' && !isSinglePositiveIntLiteral(el.indexExprs)) return true
        if (el.indexKind === 'paren' && el.trailingSegments.length > 0 && !isSinglePositiveIntLiteral(el.indexExprs)) return true
        return el.trailingSegments.some((seg, idx) =>
            seg.kind === 'index' && (
                (seg.indexKind === 'brace' && !isSinglePositiveIntLiteral(seg.indexExprs)) ||
                (seg.indexKind === 'paren' && idx < el.trailingSegments.length - 1 && !isSinglePositiveIntLiteral(seg.indexExprs))
            )
        )
    })
    if (hasCslElement) {
        dimensions = undefined
    }
    return {
        kind: 'cell_literal',
        elements,
        isSingleton: !hasEmpty && !hasCslElement && elements.length === 1,
        isEmpty: elements.length === 0,
        dimensions,
        range
    }
}

function splitTopLevelMatrixRows (text: string, start: number, end: number): TextSpan[] | null {
    const rawRows: TextSpan[] = []
    let depth = 0
    let rowStart = start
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
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            i = Math.min(end, marker?.kind === 'open' ? skipBlockCommentFromLineStart(text, lineStart) : skipLineComment(text, i))
            continue
        }
        if (textStartsWithContinuation(text, i)) {
            const nl = skipLineComment(text, i + 3)
            i = skipContinuationLines(text, Math.min(end, nl + 1), end)
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth = Math.max(0, depth - 1)
        } else if (depth === 0 && (ch === ';' || ch === '\n' || ch === '\r')) {
            rawRows.push({ startOffset: rowStart, endOffset: i })
            if (ch === '\r' && text[i + 1] === '\n') {
                i += 1
            }
            rowStart = i + 1
        }
        i += 1
    }
    rawRows.push({ startOffset: rowStart, endOffset: end })
    const rows: TextSpan[] = []
    for (const raw of rawRows) {
        const trimmed = trimCodeSpan(text, raw.startOffset, raw.endOffset)
        if (trimmed == null) {
            if (rawRows.length > 1) {
                return null
            }
        } else {
            rows.push(trimmed)
        }
    }
    return rows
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
        if (ch === '%') {
            i = skipCommentAt(text, i, end)
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = skipLineComment(text, i + 3)
            i = skipContinuationLines(text, Math.min(end, nl + 1), end)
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
    fullRange: Range,
    rawText: string,
    ctx: ParseContext
): SpecializedFieldExpr | null {
    if (!isUnshadowedBuiltin(calleeName, ctx)) {
        return null
    }

    if (calleeName === 'struct') {
        if (args.length === 0) {
            return {
                kind: 'struct_literal',
                shape: 'scalar',
                operands: [],
                range: fullRange,
                rawText
            }
        }
        if (args.length === 1 && args[0].kind !== 'name_value_arg') {
            return {
                kind: 'struct_conversion',
                valueExpr: args[0],
                reason: 'struct(expr) conversion cannot be statically decomposed into scalar literal fields.',
                range: fullRange,
                rawText
            }
        }

        const operands: StructLiteralOperand[] = []
        let idx = 0
        while (idx < args.length) {
            const curArg = args[idx]
            let keyExpr: FieldExpr
            let valArg: FieldExpr | undefined
            let knownKey: KeyLiteralItem | undefined
            if (curArg.kind === 'name_value_arg') {
                keyExpr = {
                    kind: 'literal',
                    scalarType: 'string',
                    stringValue: curArg.name,
                    innerRange: curArg.nameRange,
                    range: curArg.nameRange
                }
                valArg = curArg.valueExpr
                knownKey = { key: curArg.name, range: curArg.nameRange }
                idx += 1
            } else {
                keyExpr = curArg
                const nextArg = args[idx + 1]
                if (nextArg?.kind === 'name_value_arg') {
                    // Positional/expanding arg (e.g. `args{:}`) followed immediately by `Name=Value` (`b=s`):
                    // do not swallow `b=s` as the value operand of `curArg`.
                    valArg = undefined
                    knownKey = undefined
                    idx += 1
                } else {
                    valArg = nextArg
                    knownKey = keyExpr.kind === 'literal' && keyExpr.scalarType === 'string' && keyExpr.stringValue != null
                        ? { key: keyExpr.stringValue, range: keyExpr.innerRange ?? keyExpr.range }
                        : undefined
                    idx += 2
                }
            }
            let valueExpr = valArg
            let valueWrapper: StructLiteralValueWrapper = 'direct'
            if (valArg?.kind === 'cell_literal') {
                if (valArg.isSingleton && valArg.elements.length === 1) {
                    valueExpr = valArg.elements[0]
                    valueWrapper = 'singleton_cell'
                } else {
                    valueWrapper = valArg.isEmpty ? 'empty_cell' : 'multi_cell'
                }
            }
            operands.push({ keyExpr, valueExpr, knownKey, valueWrapper })
        }
        const { shape, shapeReason } = deriveStructLiteralShape(
            operands,
            value => isProvenNonCellValueExpr(
                value,
                name => !ctx.shadowedBuiltins.has(name) &&
                    !ctx.localVarNames.has(name) &&
                    !ctx.lambdaParams.has(name) &&
                    !ctx.hasWildcardImport
            )
        )

        return {
            kind: 'struct_literal',
            shape,
            operands,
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
        if (ch === '(' || ch === '{') {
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
            const argExprs = ch === '('
                ? spans.map(s => parseCallArgExpression(s.startOffset, s.endOffset, ctx, depth + 1))
                : spans.map(s => parseExpression(s.startOffset, s.endOffset, ctx, depth + 1))
            const chainRange = ctx.sourceIndex.rangeFromOffsets(atomStartOffset, closeOff)
            const rawText = text.slice(atomStartOffset, closeOff).trim()

            if (ch === '(' && (current.kind === 'var' || current.kind === 'dotted_access')) {
                const firstName = current.kind === 'var' ? current.name : current.rootName
                const isVar = ctx.localVarNames.has(firstName) || ctx.lambdaParams.has(firstName)
                if (!isVar) {
                    const calleeName = current.kind === 'var' ? current.name : `${current.rootName}.${current.path.join('.')}`
                    const calleeComponents: NamedRange[] = current.kind === 'var'
                        ? [{ name: current.name, range: current.range }]
                        : (() => {
                                const dottedCurrent = current
                                return [
                                    { name: dottedCurrent.rootName, range: dottedCurrent.componentRanges[0] },
                                    ...dottedCurrent.path.map((p, idx) => ({ name: p, range: dottedCurrent.componentRanges[idx + 1] }))
                                ]
                            })()
                    const ordinaryCall: FieldCallExpr = {
                        kind: 'call',
                        capturedCall: calleeName === 'evalc' ? capturedCall(argExprs, rawText, ctx, depth) : undefined,
                        calleeName,
                        calleeComponents,
                        args: argExprs,
                        isCommandSyntax: false,
                        range: chainRange,
                        rawText
                    }
                    const special = current.kind === 'var'
                        ? parseSpecialBuiltinCall(calleeName, argExprs, chainRange, rawText, ctx)
                        : null
                    current = special != null ? { ...special, originalCall: ordinaryCall } : ordinaryCall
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
        if ((ch === '\'' && isTransposeQuote(text, ws.offset)) || (ch === '.' && text[ws.offset + 1] === '\'')) {
            const nextEnd = ch === '\'' ? ws.offset + 1 : ws.offset + 2
            const innerShape = current.kind === 'composite' ? current.matrixShape : undefined
            current = {
                kind: 'composite',
                subExprs: [current],
                isProvenNonCellScalar: current.kind === 'composite'
                    ? current.isProvenNonCellScalar
                    : (current.kind === 'literal' && current.scalarType === 'numeric_or_logical'),
                transpose: true,
                matrixShape: innerShape != null ? { rows: innerShape.columns, columns: innerShape.rows } : undefined,
                range: ctx.sourceIndex.rangeFromOffsets(atomStartOffset, nextEnd),
                rawText: text.slice(atomStartOffset, nextEnd).trim()
            }
            cur = nextEnd
            continue
        }

        break
    }

    return { expr: current, endOffset: cur }
}

/** Parse a single statement in a captured console transcript. Reject writes,
 * multiple statements and expressions with unmodeled effects. The literal
 * stays the source location even when MATLAB unescapes doubled quotes. */
function capturedCall (args: readonly FieldExpr[], expression: string, ctx: ParseContext, depth: number): FieldCallExpr | undefined {
    const literal = args[0]
    if (args.length !== 1 || !isUnshadowedBuiltin('evalc', ctx)) return
    const code = literal.kind === 'literal' ? literal.stringValue : capturedCode(expression)
    if (code == null) return
    const text = code.trim().replace(/;$/, '').trim()
    if (!/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+\s*\([^;\r\n=%]*\)$/.test(text)) return
    const nested = { ...ctx, text, sourceIndex: new SourceIndex(text), syntaxIssues: [], nonStructDeclRanges: [] }
    const parsed = parseExpression(0, text.length, nested, depth + 1)
    if (parsed.kind !== 'call' || nested.syntaxIssues.length > 0 || parsed.rawText !== text) return
    const range = literal.range
    const located = (call: FieldCallExpr, inputs: FieldExpr[]): FieldCallExpr => ({
        ...call, range, args: inputs, calleeComponents: call.calleeComponents.map(c => ({ name: c.name, range }))
    })
    const input = (arg: FieldExpr): FieldExpr | undefined => {
        if (arg.kind === 'var' && ctx.localVarNames.has(arg.name)) return { ...arg, range }
        if (arg.kind === 'var' && ['true', 'false'].includes(arg.name) && isUnshadowedBuiltin(arg.name, ctx)) {
            return { kind: 'literal', scalarType: 'numeric_or_logical', logicalValue: arg.name === 'true', range }
        }
        if (arg.kind === 'composite' && /^[-+]\d+(?:\.\d+)?$/.test(arg.rawText)) {
            return { kind: 'literal', scalarType: 'numeric_or_logical', numericValue: Number(arg.rawText), range }
        }
        if (arg.kind === 'literal') return { ...arg, range, innerRange: undefined }
        if (arg.kind === 'call' && arg.calleeName === 'RandStream' && arg.args.every(a => a.kind === 'literal')) {
            return located(arg, arg.args.map(a => ({ ...a, range, innerRange: undefined })))
        }
        if (arg.kind === 'struct_literal' && arg.originalCall != null &&
            arg.operands.every(op => op.knownKey != null && op.valueExpr != null && op.valueWrapper === 'direct')) {
            const values = arg.originalCall.args.map(input)
            if (!values.every(a => a != null)) return
            const call = located(arg.originalCall, values)
            const result = parseSpecialBuiltinCall('struct', call.args, range, call.rawText, ctx)
            if (result?.kind === 'struct_literal') return { ...result, originalCall: call }
        }
    }
    const inputs = parsed.args.map(input)
    if (inputs.every(a => a != null)) return located(parsed, inputs)
}

/**
 * Parses a single top-level parenthesized call argument span, recognizing MATLAB R2021a+
 * `Name=Value` syntax (`ident = expr`, never matching `==`, `~=`, `<=`, `>=`) while
 * delegating all other arguments verbatim to `parseExpression`.
 */
function parseCallArgExpression (
    rawStart: number,
    rawEnd: number,
    ctx: ParseContext,
    depth: number
): FieldExpr {
    const trimmed = trimCodeSpan(ctx.text, rawStart, rawEnd)
    if (trimmed != null) {
        const text = ctx.text
        const firstId = readIdentifierAt(text, trimmed.startOffset)
        if (firstId != null && firstId.endOffset < trimmed.endOffset) {
            const wsAfterId = skipWhitespaceAndContinuations(text, firstId.endOffset, false)
            if (
                !wsAfterId.unterminatedContinuation &&
                wsAfterId.offset < trimmed.endOffset &&
                text[wsAfterId.offset] === '=' &&
                text[wsAfterId.offset + 1] !== '=' &&
                !MATLAB_KEYWORDS.has(firstId.name)
            ) {
                const valueStart = wsAfterId.offset + 1
                const nameRange = ctx.sourceIndex.rangeFromOffsets(trimmed.startOffset, firstId.endOffset)
                const range = ctx.sourceIndex.rangeFromOffsets(trimmed.startOffset, trimmed.endOffset)
                const rawText = text.slice(trimmed.startOffset, trimmed.endOffset)
                const valueExpr = parseExpression(valueStart, trimmed.endOffset, ctx, depth + 1)
                return {
                    kind: 'name_value_arg',
                    name: firstId.name,
                    nameRange,
                    valueExpr,
                    range,
                    rawText
                }
            }
        }
    }
    return parseExpression(rawStart, rawEnd, ctx, depth)
}

function parseExpression (
    rawStart: number,
    rawEnd: number,
    ctx: ParseContext,
    depth: number,
    allowSingleLogicalShortCircuit = false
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

    // 2. Numeric literal (bare constants stay identifiers until name resolution binds them)
    if (NUMBER_LITERAL_RE.test(rawText)) {
        return {
            kind: 'literal',
            scalarType: 'numeric_or_logical',
            numericValue: SMALL_UNSIGNED_DECIMAL_RE.test(rawText) ? Number(rawText) : undefined,
            numericText: rawText,
            range
        }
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
        const handleName = /^@\s*([A-Za-z]\w*(?:\.[A-Za-z]\w*)*)$/.exec(rawText)?.[1]
        return { kind: 'literal', scalarType: 'numeric_or_logical', range, handleName }
    }

    // 4. Parenthesized single expression `(expr)` (if enclosing the entire span)
    if (ctx.text[trimmed.startOffset] === '(') {
        const closeOff = skipBalancedDelimited(ctx.text, trimmed.startOffset)
        if (closeOff === trimmed.endOffset) {
            return parseExpression(trimmed.startOffset + 1, trimmed.endOffset - 1, ctx, depth + 1, allowSingleLogicalShortCircuit)
        }
    }

    // 5. Cell literal `{...}` (if enclosing the entire span)
    if (ctx.text[trimmed.startOffset] === '{') {
        const closeOff = skipBalancedDelimited(ctx.text, trimmed.startOffset)
        if (closeOff === trimmed.endOffset) {
            return parseCellLiteralExpr(trimmed, ctx, depth)
        }
        if (ctx.text.slice(closeOff, trimmed.endOffset).trim() === ".'") {
            const cell = parseCellLiteralExpr({ ...trimmed, endOffset: closeOff }, ctx, depth)
            if (cell.kind === 'cell_literal' && cell.dimensions != null) {
                const { rows, columns } = cell.dimensions
                const elements = cell.elements.map((_, i) => cell.elements[(i % rows) * columns + Math.floor(i / rows)])
                return { ...cell, elements, dimensions: { rows: columns, columns: rows }, range }
            }
        }
    }

    // 6. Array / matrix literal `[...]` (if enclosing the entire span)
    if (ctx.text[trimmed.startOffset] === '[') {
        const closeOff = skipBalancedDelimited(ctx.text, trimmed.startOffset)
        if (closeOff === trimmed.endOffset) {
            const rows = splitTopLevelMatrixRows(ctx.text, trimmed.startOffset + 1, trimmed.endOffset - 1)
            const subExprs: FieldExpr[] = []
            let matrixShape: { readonly rows: number, readonly columns: number } | undefined
            if (rows != null) {
                let rectangular = true
                let knownScalars = true
                const parsedRows: Array<Array<{ readonly expr: FieldExpr, readonly raw: string }>> = []
                let hasDoubleQuoted = false
                for (const row of rows) {
                    const { spans, hasEmpty } = splitTopLevelSpans(ctx.text, row.startOffset, row.endOffset, ',')
                    const items = expandDelimitedWhitespaceItems(ctx.text, spans)
                    if (hasEmpty || items.length === 0) {
                        rectangular = false
                    }
                    const parsedRow: Array<{ readonly expr: FieldExpr, readonly raw: string }> = []
                    for (const item of items) {
                        const rawItem = ctx.text.slice(item.startOffset, item.endOffset)
                        const parsed = parseExpression(item.startOffset, item.endOffset, ctx, depth + 1)
                        if (parsed.kind === 'literal' && parsed.scalarType === 'string' && parsed.quoteStyle === 'double') {
                            hasDoubleQuoted = true
                        }
                        parsedRow.push({ expr: parsed, raw: rawItem })
                        subExprs.push(parsed)
                    }
                    parsedRows.push(parsedRow)
                }
                let width: number | null = null
                for (const parsedRow of parsedRows) {
                    let rowWidth = 0
                    for (const { expr: parsed, raw: rawItem } of parsedRow) {
                        if (parsed.kind === 'literal' && NUMBER_LITERAL_RE.test(rawItem)) {
                            rowWidth += 1
                        } else if (parsed.kind === 'literal' && parsed.scalarType === 'string' && parsed.stringValue != null) {
                            rowWidth += (!hasDoubleQuoted && parsed.quoteStyle === 'single') ? parsed.stringValue.length : 1
                        } else {
                            knownScalars = false
                        }
                    }
                    if (width == null) {
                        width = rowWidth
                    } else if (width !== rowWidth) {
                        rectangular = false
                    }
                }
                if (rectangular && knownScalars) {
                    matrixShape = { rows: rows.length, columns: width ?? 0 }
                }
            }
            if (rows == null) {
                const { spans } = splitTopLevelSpans(ctx.text, trimmed.startOffset + 1, trimmed.endOffset - 1, ';,')
                for (const item of expandDelimitedWhitespaceItems(ctx.text, spans)) {
                    subExprs.push(parseExpression(item.startOffset, item.endOffset, ctx, depth + 1))
                }
            }
            const matrixIsNonCell = subExprs.length === 0 || subExprs.every(e => isProvenNonCellValueExpr(
                e,
                name => !ctx.shadowedBuiltins.has(name) &&
                    !ctx.localVarNames.has(name) &&
                    !ctx.lambdaParams.has(name) &&
                    !ctx.hasWildcardImport
            ))
            return {
                kind: 'composite',
                subExprs,
                isProvenNonCellScalar: matrixIsNonCell,
                matrixShape,
                range,
                rawText
            }
        }
    }

    // 6b. Top-level short-circuit logical operators in strict MATLAB precedence order:
    //     `||` < `&&` < `|` (in `if`/`while` conditions only) < `&` (in `if`/`while` conditions only)
    const logicalContext: 'conditional' | 'value' = allowSingleLogicalShortCircuit ? 'conditional' : 'value'
    const orSpans = splitTopLevelShortCircuit(ctx.text, trimmed.startOffset, trimmed.endOffset, '||')
    if (orSpans != null && orSpans.length > 1) {
        const operands = orSpans.map(sp => parseExpression(sp.startOffset, sp.endOffset, ctx, depth + 1, allowSingleLogicalShortCircuit))
        return {
            kind: 'short_circuit',
            operator: '||',
            evaluationContext: logicalContext,
            operands,
            range,
            rawText
        }
    }
    const andSpans = splitTopLevelShortCircuit(ctx.text, trimmed.startOffset, trimmed.endOffset, '&&')
    if (andSpans != null && andSpans.length > 1) {
        const operands = andSpans.map(sp => parseExpression(sp.startOffset, sp.endOffset, ctx, depth + 1, allowSingleLogicalShortCircuit))
        return {
            kind: 'short_circuit',
            operator: '&&',
            evaluationContext: logicalContext,
            operands,
            range,
            rawText
        }
    }
    if (allowSingleLogicalShortCircuit) {
        const singleOrSpans = splitTopLevelShortCircuit(ctx.text, trimmed.startOffset, trimmed.endOffset, '|')
        if (singleOrSpans != null && singleOrSpans.length > 1) {
            const operands = singleOrSpans.map(sp => parseExpression(sp.startOffset, sp.endOffset, ctx, depth + 1, true))
            return {
                kind: 'short_circuit',
                operator: '|',
                evaluationContext: 'conditional',
                operands,
                range,
                rawText
            }
        }
        const singleAndSpans = splitTopLevelShortCircuit(ctx.text, trimmed.startOffset, trimmed.endOffset, '&')
        if (singleAndSpans != null && singleAndSpans.length > 1) {
            const operands = singleAndSpans.map(sp => parseExpression(sp.startOffset, sp.endOffset, ctx, depth + 1, true))
            return {
                kind: 'short_circuit',
                operator: '&',
                evaluationContext: 'conditional',
                operands,
                range,
                rawText
            }
        }
    }

    // 6c. Unary logical negation `~expr` (strictly NOT `~=`), only wrapping a single postfix, chained `~`, or parenthesized span
    if (
        ctx.text[trimmed.startOffset] === '~' &&
        (trimmed.startOffset + 1 >= trimmed.endOffset || ctx.text[trimmed.startOffset + 1] !== '=')
    ) {
        const wsAfterTilde = skipWhitespaceAndContinuations(ctx.text, trimmed.startOffset + 1, false)
        if (!wsAfterTilde.unterminatedContinuation && wsAfterTilde.offset < trimmed.endOffset) {
            const afterStart = wsAfterTilde.offset
            if (ctx.text[afterStart] === '(') {
                const closeOff = skipBalancedDelimited(ctx.text, afterStart)
                if (closeOff > 0) {
                    const afterParenWs = skipWhitespaceAndContinuations(ctx.text, closeOff, false)
                    if (!afterParenWs.unterminatedContinuation && afterParenWs.offset >= trimmed.endOffset) {
                        const operand = parseExpression(afterStart + 1, closeOff - 1, ctx, depth + 1, false)
                        return {
                            kind: 'unary_not',
                            operand,
                            range,
                            rawText
                        }
                    }
                }
            } else if (
                ctx.text[afterStart] === '~' &&
                (afterStart + 1 >= trimmed.endOffset || ctx.text[afterStart + 1] !== '=')
            ) {
                const issueCountBefore = ctx.syntaxIssues.length
                const operand = parseExpression(afterStart, trimmed.endOffset, ctx, depth + 1, false)
                if (ctx.syntaxIssues.length === issueCountBefore && operand.kind === 'unary_not') {
                    return {
                        kind: 'unary_not',
                        operand,
                        range,
                        rawText
                    }
                }
                ctx.syntaxIssues.length = issueCountBefore
            } else {
                const numericText = ctx.text.slice(afterStart, trimmed.endOffset)
                if (NUMBER_LITERAL_RE.test(numericText)) {
                    const operand = parseExpression(afterStart, trimmed.endOffset, ctx, depth + 1, false)
                    return {
                        kind: 'unary_not',
                        operand,
                        range,
                        rawText
                    }
                }
                const negLeadId = readIdentifierAt(ctx.text, afterStart)
                if (negLeadId != null && !MATLAB_KEYWORDS.has(negLeadId.name) && negLeadId.endOffset <= trimmed.endOffset) {
                    const negVarAtom: FieldExpr = {
                        kind: 'var',
                        name: negLeadId.name,
                        range: ctx.sourceIndex.rangeFromOffsets(afterStart, negLeadId.endOffset)
                    }
                    const issueCountBefore = ctx.syntaxIssues.length
                    const negChained = parsePostfixChainFromAtom(
                        negVarAtom,
                        negLeadId.endOffset,
                        trimmed.endOffset,
                        afterStart,
                        ctx,
                        depth + 1
                    )
                    const afterNegWs = skipWhitespaceAndContinuations(ctx.text, negChained.endOffset, false)
                    if (
                        ctx.syntaxIssues.length === issueCountBefore &&
                        !afterNegWs.unterminatedContinuation &&
                        afterNegWs.offset >= trimmed.endOffset
                    ) {
                        return {
                            kind: 'unary_not',
                            operand: negChained.expr,
                            range,
                            rawText
                        }
                    }
                    ctx.syntaxIssues.length = issueCountBefore
                }
            }
        }
    }

    // 6d. Signed integer ranges retain their arithmetic step without enumerating values.
    const integerRangeMatch = /^([+-]?\d{1,6})\s*:\s*(?:([+-]?\d{1,6})\s*:\s*)?([+-]?\d{1,6})$/.exec(rawText)
    if (integerRangeMatch != null) {
        const tokens = integerRangeMatch[2] == null
            ? [integerRangeMatch[1], integerRangeMatch[3]]
            : [integerRangeMatch[1], integerRangeMatch[2], integerRangeMatch[3]]
        const subExprs: FieldExpr[] = []
        let searchFrom = 0
        for (const token of tokens) {
            const tokenOffset = rawText.indexOf(token, searchFrom)
            subExprs.push(parseExpression(trimmed.startOffset + tokenOffset, trimmed.startOffset + tokenOffset + token.length, ctx, depth + 1))
            searchFrom = tokenOffset + token.length
        }
        const start = Number(integerRangeMatch[1])
        const step = integerRangeMatch[2] == null ? 1 : Number(integerRangeMatch[2])
        const end = Number(integerRangeMatch[3])
        return {
            kind: 'composite',
            subExprs,
            isProvenNonCellScalar: true,
            integerRange: step === 0 ? undefined : { start, step, end },
            range,
            rawText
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
    let sawProvenNonCellOp = false
    const arithmetic: string[] = []
    let arithmeticOnly = true
    const relationalOps: string[] = []
    let relationalOnly = true
    let sawRelationalOp = false
    while (i < trimmed.endOffset) {
        const ch = ctx.text[i]
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            i += 1
            continue
        }
        if (textStartsWithContinuation(ctx.text, i)) {
            const nl = skipLineComment(ctx.text, i + 3)
            i = skipContinuationLines(ctx.text, Math.min(trimmed.endOffset, nl + 1), trimmed.endOffset)
            continue
        }
        if (ch === '%') {
            i = skipCommentAt(ctx.text, i, trimmed.endOffset)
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
            let elemExpr = parseExpression(i, closeOff, ctx, depth + 1)
            let nextOff = closeOff
            if (ch !== '{') {
                while (nextOff < trimmed.endOffset) {
                    const tc = ctx.text[nextOff]
                    if (tc === '.' && ctx.text[nextOff + 1] === '\'') {
                        nextOff += 2
                    } else if (tc === '\'' && isTransposeQuote(ctx.text, nextOff)) {
                        nextOff += 1
                    } else {
                        break
                    }
                    const innerShape = elemExpr.kind === 'composite' ? elemExpr.matrixShape : undefined
                    elemExpr = {
                        kind: 'composite',
                        subExprs: [elemExpr],
                        isProvenNonCellScalar: elemExpr.kind === 'composite'
                            ? elemExpr.isProvenNonCellScalar
                            : (elemExpr.kind === 'literal' && elemExpr.scalarType === 'numeric_or_logical'),
                        transpose: true,
                        matrixShape: innerShape != null ? { rows: innerShape.columns, columns: innerShape.rows } : undefined,
                        range: ctx.sourceIndex.rangeFromOffsets(i, nextOff),
                        rawText: ctx.text.slice(i, nextOff).trim()
                    }
                }
            }
            subExprs.push(elemExpr)
            i = nextOff
            continue
        }
        if ((ch >= '0' && ch <= '9') || ch === '.') {
            NUMBER_TOKEN.lastIndex = i
            if (NUMBER_TOKEN.test(ctx.text) && NUMBER_TOKEN.lastIndex <= trimmed.endOffset) {
                i = NUMBER_TOKEN.lastIndex
                continue
            }
        }
        const op = ARITHMETIC_OPERATORS.get(ch === '.' ? ctx.text.slice(i, i + 2) : ch)
        if (op != null) {
            arithmetic.push(op)
            relationalOps.push(op)
            if (ch === '-' || ch === '+') {
                const unary = ch === '-' ? 'uminus' : 'uplus'
                arithmetic.push(unary)
                relationalOps.push(unary)
            }
            sawProvenNonCellOp = true
            i += ch === '.' ? 2 : 1
            continue
        }
        if (ch === '\\' || (ch === '.' && ctx.text[i + 1] === '\\')) {
            sawProvenNonCellOp = true
            arithmeticOnly = false
            relationalOnly = false
            i += ch === '.' ? 2 : 1
            continue
        }
        if (
            (ch === '=' && ctx.text[i + 1] === '=') ||
            (ch === '~' && ctx.text[i + 1] === '=') ||
            (ch === '<' && ctx.text[i + 1] === '=') ||
            (ch === '>' && ctx.text[i + 1] === '=')
        ) {
            sawProvenNonCellOp = true
            arithmeticOnly = false
            sawRelationalOp = true
            relationalOps.push(ch === '=' ? 'eq' : ch === '~' ? 'ne' : ch === '<' ? 'le' : 'ge')
            i += 2
            continue
        }
        if (ch === '<' || ch === '>') {
            sawProvenNonCellOp = true
            arithmeticOnly = false
            sawRelationalOp = true
            relationalOps.push(ch === '<' ? 'lt' : 'gt')
            i += 1
            continue
        }
        if (ch === '~' || ch === ':' || ch === '&' || ch === '|') {
            sawProvenNonCellOp = true
            arithmeticOnly = false
            relationalOnly = false
            i += 1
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
        arithmeticOnly = false
        relationalOnly = false
        i += 1
    }

    return {
        kind: 'composite',
        subExprs,
        isProvenNonCellScalar: !sawNonScalarOp && sawProvenNonCellOp,
        arithmetic: arithmeticOnly && arithmetic.length > 0 && !sawNonScalarOp ? arithmetic : undefined,
        relational: relationalOnly && sawRelationalOp && !sawNonScalarOp ? relationalOps : undefined,
        range,
        rawText
    }
}

function textStartsWithContinuation (text: string, offset: number): boolean {
    return text[offset] === '.' && text[offset + 1] === '.' && text[offset + 2] === '.'
}

function splitTopLevelShortCircuit (
    text: string,
    start: number,
    end: number,
    op: '||' | '&&' | '|' | '&'
): TextSpan[] | null {
    const opChar = op[0]
    const isDouble = op.length === 2
    const spans: TextSpan[] = []
    let depth = 0
    let curStart = start
    let found = false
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
            i = skipCommentAt(text, i, end)
            continue
        }
        if (textStartsWithContinuation(text, i)) {
            const nl = skipLineComment(text, i + 3)
            i = skipContinuationLines(text, Math.min(end, nl + 1), end)
            continue
        }
        if (depth === 0 && ch === '@') {
            const wsAfterAt = skipWhitespaceAndContinuations(text, i + 1, false)
            if (!wsAfterAt.unterminatedContinuation && text[wsAfterAt.offset] === '(') {
                // Rest of expression belongs to anonymous function body — never split across `@(...)`
                break
            }
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
            i += 1
            continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            depth = Math.max(0, depth - 1)
            i += 1
            continue
        }
        if (depth === 0 && ch === opChar) {
            const nextIsSame = i + 1 < end && text[i + 1] === opChar
            const prevIsSame = i > start && text[i - 1] === opChar
            if ((isDouble && nextIsSame) || (!isDouble && !nextIsSame && !prevIsSame)) {
                const seg = trimCodeSpan(text, curStart, i)
                if (seg == null) {
                    return null
                }
                spans.push(seg)
                found = true
                i += isDouble ? 2 : 1
                curStart = i
                continue
            }
        }
        i += 1
    }

    if (!found) {
        return null
    }
    const lastSeg = trimCodeSpan(text, curStart, end)
    if (lastSeg == null) {
        return null
    }
    spans.push(lastSeg)
    return spans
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
            const componentRanges = [...staticPrefixRanges]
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
                        componentRanges.push(ctx.sourceIndex.rangeFromOffsets(wsSeg.offset, nextId.endOffset))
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
                componentRanges,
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
            if (leadingId.name === 'persistent' || leadingId.name === 'global') {
                ctx.nonStructDeclRanges.push(range)
            }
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
            for (const item of expandDelimitedWhitespaceItems(text, spans)) {
                targets.push(parseSingleLhsTarget(item.startOffset, item.endOffset, ctx))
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

function expandInlineBlockKeywords (
    rawStmts: readonly RawStatement[],
    text: string,
    ctx: ParseContext
): RawStatement[] {
    const out: RawStatement[] = []
    const pushWithSplit = (raw: RawStatement, depth = 0): void => {
        if (depth > MAX_STMT_DEPTH) {
            out.push(raw)
            return
        }
        const lead = readIdentifierAt(text, raw.startOffset)
        if (lead != null && (lead.name === 'else' || lead.name === 'otherwise' || lead.name === 'try')) {
            const tail = trimCodeSpan(text, lead.endOffset, raw.endOffset)
            if (tail != null) {
                out.push({ startOffset: raw.startOffset, endOffset: lead.endOffset })
                pushWithSplit({ startOffset: tail.startOffset, endOffset: tail.endOffset }, depth + 1)
                return
            }
        }
        if (lead != null && lead.name === 'catch') {
            const tail = trimCodeSpan(text, lead.endOffset, raw.endOffset)
            if (tail != null) {
                const cId = readIdentifierAt(text, tail.startOffset)
                if (cId != null && !MATLAB_KEYWORDS.has(cId.name) && cId.endOffset === tail.endOffset) {
                    out.push(raw)
                    return
                }
                const afterId = cId != null ? trimCodeSpan(text, cId.endOffset, tail.endOffset) : null
                const afterCh = afterId != null ? text[afterId.startOffset] : ''
                if (cId == null || MATLAB_KEYWORDS.has(cId.name) || (afterId != null && !IDENT_START_RE.test(afterCh))) {
                    out.push({ startOffset: raw.startOffset, endOffset: lead.endOffset })
                    pushWithSplit({ startOffset: tail.startOffset, endOffset: tail.endOffset }, depth + 1)
                    return
                }
                ctx.syntaxIssues.push({
                    uri: ctx.uri,
                    range: ctx.sourceIndex.rangeFromOffsets(raw.startOffset, raw.endOffset),
                    expression: text.slice(raw.startOffset, raw.endOffset).slice(0, 80),
                    reason: 'Inline statement after catch variable is ambiguous or unsupported.'
                })
                out.push({ startOffset: raw.startOffset, endOffset: cId.endOffset })
                if (afterId != null) {
                    pushWithSplit({ startOffset: afterId.startOffset, endOffset: afterId.endOffset }, depth + 1)
                }
                return
            }
        }
        out.push(raw)
    }
    for (const raw of rawStmts) {
        pushWithSplit(raw)
    }
    return out
}

function parseStatementBlock (
    rawStmts: readonly RawStatement[],
    startIdx: number,
    stopKeywords: ReadonlySet<string>,
    ctx: ParseContext,
    persistentVars: ReadonlySet<string>,
    depth = 0
): { readonly stmts: FieldStmt[], readonly nextIdx: number, readonly stopKeyword: string | null } {
    if (depth > MAX_STMT_DEPTH) {
        const raw = rawStmts[startIdx] ?? rawStmts[rawStmts.length - 1]
        if (raw != null) {
            const range = ctx.sourceIndex.rangeFromOffsets(raw.startOffset, raw.endOffset)
            const issue: FieldSyntaxIssue = {
                uri: ctx.uri,
                range,
                expression: ctx.text.slice(raw.startOffset, raw.endOffset).slice(0, 80),
                reason: 'Statement block nesting depth exceeded extractor limit.'
            }
            ctx.syntaxIssues.push(issue)
            return { stmts: [{ kind: 'syntax_error', issue }], nextIdx: rawStmts.length, stopKeyword: null }
        }
        return { stmts: [], nextIdx: rawStmts.length, stopKeyword: null }
    }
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
                ? parseExpression(firstCondSpan.startOffset, firstCondSpan.endOffset, ctx, 0, true)
                : undefined
            const firstGuard = firstCondExpr != null
                ? detectIsEmptyPersistentGuard(firstCondExpr, persistentVars)
                : undefined

            const firstBody = parseStatementBlock(
                rawStmts, idx + 1, new Set(['elseif', 'else', 'end']), ctx, persistentVars, depth + 1
            )
            branches.push({ condExpr: firstCondExpr, isEmptyPersistentGuard: firstGuard, body: firstBody.stmts })
            idx = firstBody.nextIdx

            while (idx < rawStmts.length) {
                const curRaw = rawStmts[idx]
                const curLead = readIdentifierAt(text, curRaw.startOffset)
                if (curLead?.name === 'elseif') {
                    const condSpan = trimCodeSpan(text, curLead.endOffset, curRaw.endOffset)
                    const condExpr = condSpan != null
                        ? parseExpression(condSpan.startOffset, condSpan.endOffset, ctx, 0, true)
                        : undefined
                    const b = parseStatementBlock(
                        rawStmts, idx + 1, new Set(['elseif', 'else', 'end']), ctx, persistentVars, depth + 1
                    )
                    branches.push({ condExpr, body: b.stmts })
                    idx = b.nextIdx
                    continue
                }
                if (curLead?.name === 'else') {
                    hasElse = true
                    const b = parseStatementBlock(
                        rawStmts, idx + 1, new Set(['end']), ctx, persistentVars, depth + 1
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
            const pre = parseStatementBlock(rawStmts, idx + 1, new Set(['case', 'otherwise', 'end']), ctx, persistentVars, depth + 1)
            idx = pre.nextIdx

            while (idx < rawStmts.length) {
                const curRaw = rawStmts[idx]
                const curLead = readIdentifierAt(text, curRaw.startOffset)
                if (curLead?.name === 'case') {
                    const cSpan = trimCodeSpan(text, curLead.endOffset, curRaw.endOffset)
                    const condExpr = cSpan != null ? parseExpression(cSpan.startOffset, cSpan.endOffset, ctx, 0) : undefined
                    const b = parseStatementBlock(rawStmts, idx + 1, new Set(['case', 'otherwise', 'end']), ctx, persistentVars, depth + 1)
                    branches.push({ condExpr, body: b.stmts })
                    idx = b.nextIdx
                    continue
                }
                if (curLead?.name === 'otherwise') {
                    hasOtherwise = true
                    const b = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars, depth + 1)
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
            if (kw === 'for') {
                ctx.hasSerialLoop = true
            }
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
                    iterOrCondExpr = parseExpression(condTrim.startOffset, condTrim.endOffset, ctx, 0, true)
                }
            }

            const bodyRes = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars, depth + 1)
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
                isParfor: kw === 'parfor' ? true : undefined,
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
            const tryRes = parseStatementBlock(rawStmts, idx + 1, new Set(['catch', 'end']), ctx, persistentVars, depth + 1)
            idx = tryRes.nextIdx
            let catchVar: string | undefined
            let catchBody: FieldStmt[] = []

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
                const catchRes = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars, depth + 1)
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
            const bodyRes = parseStatementBlock(rawStmts, idx + 1, new Set(['end']), ctx, persistentVars, depth + 1)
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

export function collectLhsRootVar (lhs: AssignLhsTarget): string | null {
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

export function collectWrittenVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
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
            collectWrittenVarsInStmts(s.catchBody, out)
        } else if (s.kind === 'struct_merge') {
            out.add(s.dstVar)
            if (s.missingNamesOutput != null) out.add(s.missingNamesOutput)
        }
    }
}

export interface PersistentGuardBinding {
    readonly isAlwaysThrowExpr: (expr: FieldExpr) => boolean
    readonly isEmptyGuard: (expr: FieldExpr) => boolean
    readonly hasSelfWorkspaceMutation?: boolean
}

function exprHasPossibleThrowCall (
    expr: FieldExpr,
    binding: PersistentGuardBinding
): boolean {
    return analyzeExprLogicalOutcome(expr, binding.isAlwaysThrowExpr).canThrow
}

function hasPossibleEarlyExitInBlock (
    stmts: readonly FieldStmt[],
    persistentVars: ReadonlySet<string>,
    binding: PersistentGuardBinding
): boolean {
    for (const s of stmts) {
        if (s.kind === 'return' || s.kind === 'break' || s.kind === 'continue' || s.kind === 'syntax_error') {
            return true
        }
        if (s.kind === 'loop' || s.kind === 'try_catch') {
            return true
        }
        if (s.kind === 'branch') {
            if (s.switchExpr != null && exprHasPossibleThrowCall(s.switchExpr, binding)) {
                return true
            }
            const branchWritten = new Set<string>()
            collectWrittenVarsInStmts([s], branchWritten)
            const writtenPersistentVars = Array.from(branchWritten).filter(v => persistentVars.has(v))
            let unsafeBranch = false
            const unconditionallyWritten = new Set<string>()
            const selector = staticFieldValue(s.switchExpr)
            const analysis = analyzeOrderedBranches(
                s,
                () => undefined,
                condition => analyzeExprLogicalOutcome(condition, binding.isAlwaysThrowExpr),
                (body, _ctx, _branchIndex, bodyConditional) => {
                    const earlyExit = hasPossibleEarlyExitInBlock(body, persistentVars, binding)
                    if (earlyExit) {
                        unsafeBranch = true
                    }
                    if (!bodyConditional) {
                        const armWritten = new Set<string>()
                        collectWrittenVarsInStmts(body, armWritten)
                        for (const w of armWritten) {
                            if (persistentVars.has(w)) {
                                unconditionallyWritten.add(w)
                            }
                        }
                    }
                    return earlyExit
                },
                earlyExit => ({
                    canFallThrough: !earlyExit,
                    allPathsThrow: earlyExit,
                    hasNormalReturn: false,
                    hasBreak: false,
                    hasContinue: false,
                    mayThrow: earlyExit
                }),
                selector
            )
            if (
                unsafeBranch ||
                analysis.conditionThrew ||
                analysis.anyConditionCanThrow ||
                !analysis.exit.canFallThrough
            ) {
                return true
            }
            for (const pv of writtenPersistentVars) {
                if (!unconditionallyWritten.has(pv)) {
                    return true
                }
            }
            continue
        }
        if (s.kind === 'expr' && exprHasPossibleThrowCall(s.expr, binding)) {
            return true
        }
        if (s.kind === 'assign' && (
            someAssignmentTargetExpr(s.lhs, expr => exprHasPossibleThrowCall(expr, binding)) ||
            exprHasPossibleThrowCall(s.rhs, binding)
        )) {
            return true
        }
        if (s.kind === 'multi_assign' && (
            s.targets.some(target => someAssignmentTargetExpr(target, expr => exprHasPossibleThrowCall(expr, binding))) ||
            exprHasPossibleThrowCall(s.rhs, binding)
        )) {
            return true
        }
    }
    return false
}

function collectReferencedVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
    for (const s of stmts) {
        collectReferencedVarsInStmt(s, out)
    }
}

function collectReferencedVarsInStmt (s: FieldStmt, out: Set<string>): void {
    if (s.kind === 'struct_merge') {
        out.add(s.dstVar)
    }
    someFieldStmtChild(s, {
        onExpr: expr => {
            collectReferencedVarsInExpr(expr, NO_BOUND_PARAMS, out)
            return false
        },
        onBlock: body => {
            collectReferencedVarsInStmts(body, out)
            return false
        },
        includeStructMergeFallback: false
    })
}

function classifyPersistentVars (
    persistentVars: ReadonlySet<string>,
    stmts: readonly FieldStmt[],
    inputParamNames: ReadonlySet<string>,
    binding: PersistentGuardBinding,
    nestedMutatedVars: ReadonlySet<string>,
    shadowedBuiltins: ReadonlySet<string>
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

    for (const pv of persistentVars) {
        if (nestedMutatedVars.has(pv)) {
            writesOutsideGuard.add(pv)
        }
    }

    const markAllMutated = (): void => {
        for (const pv of persistentVars) {
            writesOutsideGuard.add(pv)
        }
    }

    if (binding.hasSelfWorkspaceMutation === true) {
        markAllMutated()
    }

    const exprHasDynamicPersistentMutation = (e: FieldExpr): boolean => {
        if (e.kind === 'call') {
            const lower = e.calleeName.toLowerCase()
            if (!shadowedBuiltins.has(lower)) {
                if (['eval', 'evalc', 'evalin', 'assignin', 'run', 'load', 'clear', 'clearvars'].includes(lower)) {
                    return true
                }
                if (lower === 'feval') {
                    const firstArg = e.args[0]
                    if (
                        firstArg == null ||
                        firstArg.kind !== 'literal' ||
                        firstArg.stringValue == null ||
                        ['eval', 'evalc', 'evalin', 'assignin', 'run', 'load', 'clear', 'clearvars'].includes(firstArg.stringValue.toLowerCase())
                    ) {
                        return true
                    }
                }
            }
        }
        return someFieldExprChild(e, exprHasDynamicPersistentMutation)
    }

    const checkDynamicPersistentMutations = (block: readonly FieldStmt[]): void => {
        for (const s of block) {
            if (s.kind === 'bare_load') {
                markAllMutated()
                continue
            }
            if (s.kind === 'clear') {
                if (s.targets === 'all') {
                    markAllMutated()
                } else {
                    for (const t of s.targets) {
                        if (persistentVars.has(t)) writesOutsideGuard.add(t)
                    }
                }
                continue
            }
            if (someFieldStmtChild(s, {
                onExpr: exprHasDynamicPersistentMutation,
                onBlock: inner => {
                    checkDynamicPersistentMutations(inner)
                    return false
                },
                includeStructMergeFallback: false
            })) {
                markAllMutated()
            }
        }
    }
    checkDynamicPersistentMutations(stmts)

    for (const stmt of stmts) {
        if (
            stmt.kind === 'branch' &&
            stmt.branchKind === 'if' &&
            stmt.branches.length === 1 &&
            !stmt.hasElseOrOtherwise &&
            stmt.branches[0].isEmptyPersistentGuard != null &&
            stmt.branches[0].condExpr != null &&
            binding.isEmptyGuard(stmt.branches[0].condExpr)
        ) {
            const guardVar = stmt.branches[0].isEmptyPersistentGuard
            guardBlockCount.set(guardVar, (guardBlockCount.get(guardVar) ?? 0) + 1)
            const body = stmt.branches[0].body
            const unsafeInitOrder = hasPossibleEarlyExitInBlock(body, persistentVars, binding)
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

/** Classifies persistent initialization from the call bindings selected for one analysis attempt. */
export function classifyBoundPersistentVars (
    scope: ScopeFieldIR,
    binding: PersistentGuardBinding
): Map<string, PersistentVarClassification> {
    const inputParamNames = new Set<string>(scope.inputParams.filter((name): name is string => name != null))
    if (scope.hasVarargin) {
        inputParamNames.add('varargin')
    }
    return classifyPersistentVars(
        scope.persistentVars,
        scope.statements,
        inputParamNames,
        binding,
        scope.nestedMutatedVars,
        scope.shadowedBuiltins
    )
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
        case 'isfield':
        case 'rmfield':
            if (expr.keyVarName != null) {
                out.add(expr.keyVarName)
                recordKeyTarget(targets, expr.keyVarName, expr.base)
            }
            break
        case 'setfield':
        case 'getfield': {
            const isSingleDirectKey = expr.allArgs.length === (expr.kind === 'setfield' ? 3 : 2)
            for (const kv of expr.keyVarNames) {
                out.add(kv)
                recordKeyTarget(targets, kv, isSingleDirectKey ? expr.base : null)
            }
            break
        }
        case 'indexed_access':
            for (const seg of expr.trailingSegments) {
                if (seg.kind === 'dynamic' && seg.keyVarName != null) {
                    out.add(seg.keyVarName)
                    recordKeyTarget(targets, seg.keyVarName, null)
                }
            }
            break
        case 'struct_literal':
            for (const operand of expr.operands) {
                if (operand.knownKey == null && operand.keyExpr.kind === 'var') {
                    out.add(operand.keyExpr.name)
                    recordKeyTarget(targets, operand.keyExpr.name, null)
                }
            }
            break
    }
    someFieldExprChild(expr, child => {
        collectDynamicKeyVarsInExpr(child, out, targets)
        return false
    })
}

function collectDynamicKeyVarsInTarget (lhs: AssignLhsTarget, out: Set<string>, targets: Map<string, RawKeyTarget>): void {
    if (lhs.kind === 'dynamic_field' && lhs.keyVarName != null) {
        out.add(lhs.keyVarName)
        recordKeyTarget(
            targets,
            lhs.keyVarName,
            lhs.hasTrailingDynamicOrIndex === true
                ? null
                : { kind: 'lhs', root: lhs.rootName, prefix: lhs.staticPrefix }
        )
    }
    someAssignmentTargetExpr(lhs, expr => {
        collectDynamicKeyVarsInExpr(expr, out, targets)
        return false
    })
}

function collectDynamicKeyVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>, targets: Map<string, RawKeyTarget>): void {
    for (const s of stmts) {
        someFieldStmtChild(s, {
            onExpr: expr => {
                collectDynamicKeyVarsInExpr(expr, out, targets)
                return false
            },
            onTarget: target => {
                collectDynamicKeyVarsInTarget(target, out, targets)
                return false
            },
            onBlock: body => {
                collectDynamicKeyVarsInStmts(body, out, targets)
                return false
            },
            includeStructMergeFallback: false
        })
    }
}

// ============================================================================
// Safe Loop Key Alias & Canonical Struct Merge (`copyKnobs`) Detection
// ============================================================================

function addVarMentionMutationRoot (lhs: AssignLhsTarget, out: Set<string>): void {
    if (lhs.kind === 'dotted' || lhs.kind === 'dynamic_field' || lhs.kind === 'indexed') {
        out.add(lhs.rootName)
    }
}

function collectVarMutationRootsInStmt (s: FieldStmt, out: Set<string>): void {
    if (s.kind === 'assign') {
        addVarMentionMutationRoot(s.lhs, out)
    } else if (s.kind === 'multi_assign') {
        for (const t of s.targets) {
            addVarMentionMutationRoot(t, out)
        }
    } else if (s.kind === 'branch') {
        for (const b of s.branches) {
            collectVarMentionsInStmts(b.body, out)
        }
    } else if (s.kind === 'loop') {
        collectVarMentionsInStmts(s.body, out)
    } else if (s.kind === 'try_catch') {
        collectVarMentionsInStmts(s.tryBody, out)
        collectVarMentionsInStmts(s.catchBody, out)
    }
}

export function collectVarMentionsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
    collectReferencedVarsInStmts(stmts, out)
    for (const s of stmts) {
        collectVarMutationRootsInStmt(s, out)
    }
}

function collectVarMentionsInStmt (s: FieldStmt, out: Set<string>): void {
    collectReferencedVarsInStmt(s, out)
    collectVarMutationRootsInStmt(s, out)
}

export interface LoopKeyAliasContext {
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly hasWildcardImport: boolean
    readonly nestedMutatedVars: ReadonlySet<string>
    readonly persistentVars: ReadonlySet<string>
    readonly globalVars: ReadonlySet<string>
    readonly outputParams: ReadonlyArray<string | null>
}

export function findSafeLoopKeyAlias (
    body: readonly FieldStmt[],
    loopVar: string,
    ctx: LoopKeyAliasContext
): { readonly aliasVar: string, readonly assignStmtIdx: number, readonly builtinName: 'char' | 'string' } | null {
    if (ctx.hasWildcardImport) {
        return null
    }
    const outputSet = new Set(ctx.outputParams.filter((o): o is string => o != null))
    for (let idx = 0; idx < body.length; idx++) {
        const s = body[idx]
        if (
            s.kind === 'assign' &&
            s.lhs.kind === 'var' &&
            s.rhs.kind === 'call' &&
            (s.rhs.calleeName === 'char' || s.rhs.calleeName === 'string') &&
            !ctx.shadowedBuiltins.has(s.rhs.calleeName) &&
            s.rhs.args.length === 1 &&
            s.rhs.args[0].kind === 'var' &&
            s.rhs.args[0].name === loopVar
        ) {
            const aliasVar = s.lhs.name
            if (
                aliasVar === loopVar ||
                !isTrackableLocalVar(ctx, aliasVar) ||
                outputSet.has(aliasVar)
            ) {
                continue
            }
            // Must not be referenced before this assignment or written anywhere else in body
            const beforeRefs = new Set<string>()
            collectVarMentionsInStmts(body.slice(0, idx), beforeRefs)
            if (beforeRefs.has(aliasVar)) {
                continue
            }
            const otherWritten = new Set<string>()
            collectWrittenVarsInStmts([...body.slice(0, idx), ...body.slice(idx + 1)], otherWritten)
            if (otherWritten.has(aliasVar)) {
                continue
            }
            return { aliasVar, assignStmtIdx: idx, builtinName: s.rhs.calleeName }
        }
        // Only recognize unconditional top-level aliases before any branching/early-exit control flow
        if (
            s.kind === 'branch' ||
            s.kind === 'loop' ||
            s.kind === 'try_catch' ||
            s.kind === 'return' ||
            s.kind === 'break' ||
            s.kind === 'continue'
        ) {
            break
        }
    }
    return null
}

function normalizeSimpleIterText (rawText: string): string {
    let out = ''
    let i = 0
    while (i < rawText.length) {
        if (textStartsWithContinuation(rawText, i)) {
            const nl = skipLineComment(rawText, i + 3)
            i = Math.min(rawText.length, nl + 1)
            continue
        }
        const ch = rawText[i]
        if (ch === '%') {
            return ''
        }
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i += 1
            continue
        }
        out += ch
        i += 1
    }
    return out
}

function isFnIdxBraceKey (keyExpr: FieldExpr, fn: string, idx: string): boolean {
    return (
        keyExpr.kind === 'indexed_access' &&
        keyExpr.indexKind === 'brace' &&
        keyExpr.trailingSegments.length === 0 &&
        keyExpr.base.kind === 'var' &&
        keyExpr.base.name === fn &&
        keyExpr.indexExprs.length === 1 &&
        keyExpr.indexExprs[0].kind === 'var' &&
        keyExpr.indexExprs[0].name === idx
    )
}

function isSamePureStructExpr (a: FieldExpr, b: FieldExpr): boolean {
    if (a.kind === 'var' && b.kind === 'var') {
        return a.name === b.name
    }
    if (a.kind === 'dotted_access' && b.kind === 'dotted_access') {
        return (
            a.rootName === b.rootName &&
            a.path.length === b.path.length &&
            a.path.every((seg, i) => seg === b.path[i])
        )
    }
    return false
}

function matchStructMergeCopyAssign (
    stmt: FieldStmt,
    srcExpr: FieldExpr,
    fn: string,
    idx: string
): string | null {
    if (stmt.kind !== 'assign') {
        return null
    }
    const lhs = stmt.lhs
    const rhs = stmt.rhs
    if (
        lhs.kind !== 'dynamic_field' ||
        lhs.staticPrefix.length !== 0 ||
        lhs.trailingStatic.length !== 0 ||
        lhs.hasTrailingDynamicOrIndex === true ||
        (lhs.trailingExprs != null && lhs.trailingExprs.length > 0) ||
        !isFnIdxBraceKey(lhs.keyExpr, fn, idx)
    ) {
        return null
    }
    if (
        rhs.kind !== 'dynamic_field' ||
        !isSamePureStructExpr(rhs.base, srcExpr) ||
        !isFnIdxBraceKey(rhs.keyExpr, fn, idx)
    ) {
        return null
    }
    return lhs.rootName
}

interface StructMergeMatchContext {
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly hasWildcardImport: boolean
    readonly persistentVars: ReadonlySet<string>
    readonly globalVars: ReadonlySet<string>
    readonly outputParams: ReadonlySet<string>
    readonly nestedMutatedVars: ReadonlySet<string>
}

/** Lazily indexes a statement list by its last variable mention without copying suffixes. */
export class SuffixVarMentionIndex {
    private lastUseByName: Map<string, number> | null = null

    constructor (private readonly stmts: readonly FieldStmt[]) {}

    hasAfter (statementIndex: number, name: string): boolean {
        return (this.lastUses().get(name) ?? -1) > statementIndex
    }

    following (statementIndex: number, baseFollowing: ReadonlySet<string>): ReadonlySet<string> {
        return new SuffixVarMentions(this.lastUses(), statementIndex, baseFollowing)
    }

    private lastUses (): Map<string, number> {
        if (this.lastUseByName == null) {
            this.lastUseByName = new Map<string, number>()
            for (let i = 0; i < this.stmts.length; i++) {
                const mentions = new Set<string>()
                collectVarMentionsInStmt(this.stmts[i], mentions)
                for (const name of mentions) {
                    this.lastUseByName.set(name, i)
                }
            }
        }
        return this.lastUseByName
    }
}

class SuffixVarMentions implements ReadonlySet<string> {
    constructor (
        private readonly lastUseByName: ReadonlyMap<string, number>,
        private readonly statementIndex: number,
        private readonly baseFollowing: ReadonlySet<string>
    ) {}

    get size (): number {
        let count = this.baseFollowing.size
        for (const [name, lastUse] of this.lastUseByName) {
            if (lastUse > this.statementIndex && !this.baseFollowing.has(name)) {
                count += 1
            }
        }
        return count
    }

    has (name: string): boolean {
        return this.baseFollowing.has(name) || (this.lastUseByName.get(name) ?? -1) > this.statementIndex
    }

    private materialize (): Set<string> {
        const values = new Set<string>(this.baseFollowing)
        for (const [name, lastUse] of this.lastUseByName) {
            if (lastUse > this.statementIndex) {
                values.add(name)
            }
        }
        return values
    }

    values (): SetIterator<string> {
        return this.materialize().values()
    }

    keys (): SetIterator<string> {
        return this.materialize().keys()
    }

    entries (): SetIterator<[string, string]> {
        return this.materialize().entries()
    }

    forEach (callbackfn: (value: string, value2: string, set: ReadonlySet<string>) => void, thisArg?: unknown): void {
        for (const name of this) {
            callbackfn.call(thisArg, name, name, this)
        }
    }

    [Symbol.iterator] (): SetIterator<string> {
        return this.values()
    }
}

function collectWholeReassignedVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
    for (const s of stmts) {
        if (s.kind === 'assign') {
            if (s.lhs.kind === 'var') {
                out.add(s.lhs.name)
            }
        } else if (s.kind === 'multi_assign') {
            for (const t of s.targets) {
                if (t.kind === 'var') {
                    out.add(t.name)
                }
            }
        } else if (s.kind === 'clear') {
            if (s.targets !== 'all') {
                for (const name of s.targets) {
                    out.add(name)
                }
            }
        } else if (s.kind === 'branch') {
            for (const br of s.branches) {
                collectWholeReassignedVarsInStmts(br.body, out)
            }
        } else if (s.kind === 'loop') {
            if (s.loopVar != null) {
                out.add(s.loopVar)
            }
            collectWholeReassignedVarsInStmts(s.body, out)
        } else if (s.kind === 'try_catch') {
            collectWholeReassignedVarsInStmts(s.tryBody, out)
            if (s.catchVar != null) {
                out.add(s.catchVar)
            }
            collectWholeReassignedVarsInStmts(s.catchBody, out)
        }
    }
}

function collapseCanonicalStructMerges (
    stmts: readonly FieldStmt[],
    ctx: StructMergeMatchContext,
    followingMentions: ReadonlySet<string>,
    isLoopBody = false
): FieldStmt[] {
    const suffixMentionIndex = new SuffixVarMentionIndex(stmts)
    const prefixMentions = new Set<string>()
    const out: FieldStmt[] = []
    let i = 0
    while (i < stmts.length) {
        const s0 = stmts[i]
        const next = stmts[i + 1]
        // Filtering keys before the loop is equivalent to testing each key
        // in the loop when the only effect is the same-name copy.
        const selection = next?.kind === 'assign' && next.lhs.kind === 'var' && next.rhs.kind === 'indexed_access' &&
            next.rhs.indexKind === 'paren' && next.rhs.base.kind === 'var' && next.rhs.trailingSegments.length === 0 &&
            next.rhs.indexExprs.length === 1
            ? next.rhs.indexExprs[0]
            : undefined
        const test = selection?.kind === 'unary_not' ? selection.operand : undefined
        const filter = test?.kind === 'isfield' && test.base.kind === 'var' && test.dynamicKey?.kind === 'var' &&
            next?.kind === 'assign' && next.lhs.kind === 'var' && next.rhs.kind === 'indexed_access' &&
            next.rhs.base.kind === 'var' && s0.kind === 'assign' && s0.lhs.kind === 'var' &&
            next.rhs.base.name === s0.lhs.name && test.dynamicKey.name === s0.lhs.name &&
            !ctx.shadowedBuiltins.has('isfield')
            ? { keys: next.lhs.name, dst: test.base.name, stmt: next }
            : undefined
        const last = i + (filter != null ? 2 : 1)
        const s1 = stmts[last]

        if (
            s1 != null &&
            !ctx.hasWildcardImport &&
            !ctx.shadowedBuiltins.has('fieldnames') &&
            s0.kind === 'assign' &&
            s0.lhs.kind === 'var' &&
            s0.rhs.kind === 'fieldnames' &&
            (s0.rhs.base.kind === 'var' || s0.rhs.base.kind === 'dotted_access') &&
            s1.kind === 'loop' &&
            s1.loopKind === 'for' &&
            s1.isParfor !== true &&
            s1.loopVar != null &&
            s1.iterOrCondExpr != null &&
            s1.body.length === 1
        ) {
            const sourceNames = s0.lhs.name
            const fn = filter?.keys ?? sourceNames
            const idx = s1.loopVar
            const srcExpr = s0.rhs.base
            const srcRoot = srcExpr.kind === 'var' ? srcExpr.name : srcExpr.rootName

            const iterRaw = 'rawText' in s1.iterOrCondExpr ? s1.iterOrCondExpr.rawText : ''
            const normIter = normalizeSimpleIterText(iterRaw)
            const usesNumel = normIter === `1:numel(${fn})` && !ctx.shadowedBuiltins.has('numel')
            const usesLength = normIter === `1:length(${fn})` && !ctx.shadowedBuiltins.has('length')

            if (usesNumel || usesLength) {
                let matchedDst: string | null = null
                let matchedMode: 'fill_missing' | 'overwrite' | null = null

                const bodyStmt = s1.body[0]
                const directDst = matchStructMergeCopyAssign(bodyStmt, srcExpr, fn, idx)
                if (directDst != null && (filter == null || directDst === filter.dst)) {
                    matchedDst = directDst
                    matchedMode = filter == null ? 'overwrite' : 'fill_missing'
                } else if (filter == null &&
                    !ctx.shadowedBuiltins.has('isfield') &&
                    bodyStmt.kind === 'branch' &&
                    bodyStmt.branchKind === 'if' &&
                    bodyStmt.branches.length === 1 &&
                    !bodyStmt.hasElseOrOtherwise &&
                    bodyStmt.branches[0].body.length === 1 &&
                    bodyStmt.branches[0].condExpr?.kind === 'unary_not' &&
                    bodyStmt.branches[0].condExpr.operand.kind === 'isfield' &&
                    bodyStmt.branches[0].condExpr.operand.literalKeys == null &&
                    bodyStmt.branches[0].condExpr.operand.base.kind === 'var' &&
                    bodyStmt.branches[0].condExpr.operand.dynamicKey != null &&
                    isFnIdxBraceKey(bodyStmt.branches[0].condExpr.operand.dynamicKey, fn, idx)
                ) {
                    const guardedDst = matchStructMergeCopyAssign(bodyStmt.branches[0].body[0], srcExpr, fn, idx)
                    if (guardedDst != null && guardedDst === bodyStmt.branches[0].condExpr.operand.base.name) {
                        matchedDst = guardedDst
                        matchedMode = 'fill_missing'
                    }
                }

                if (
                    matchedDst != null &&
                    matchedMode != null &&
                    new Set([fn, idx, matchedDst, srcRoot, sourceNames]).size === (filter == null ? 4 : 5) &&
                    !ctx.persistentVars.has(sourceNames) && !ctx.globalVars.has(sourceNames) &&
                    !ctx.outputParams.has(sourceNames) && !ctx.nestedMutatedVars.has(sourceNames) &&
                    !ctx.persistentVars.has(fn) &&
                    !ctx.globalVars.has(fn) &&
                    (filter != null || !ctx.outputParams.has(fn)) &&
                    !ctx.nestedMutatedVars.has(fn) &&
                    !ctx.persistentVars.has(idx) &&
                    !ctx.globalVars.has(idx) &&
                    !ctx.outputParams.has(idx) &&
                    !ctx.nestedMutatedVars.has(idx) &&
                    !ctx.persistentVars.has(matchedDst) &&
                    !ctx.globalVars.has(matchedDst) &&
                    !ctx.nestedMutatedVars.has(matchedDst)
                ) {
                    const afterPair = suffixMentionIndex.following(last, followingMentions)
                    const usedLaterOrEarlier =
                        afterPair.has(sourceNames) || (isLoopBody && prefixMentions.has(sourceNames)) ||
                        afterPair.has(fn) ||
                        afterPair.has(idx) ||
                        (isLoopBody && (prefixMentions.has(fn) || prefixMentions.has(idx)))
                    if (!usedLaterOrEarlier) {
                        const srcRaw = srcExpr.kind === 'var' ? srcExpr.name : srcExpr.rawText
                        const requiredBuiltins: string[] = ['fieldnames', usesNumel ? 'numel' : 'length']
                        if (matchedMode === 'fill_missing') {
                            requiredBuiltins.push('isfield')
                        }
                        const mergeStmt: FieldStmt = {
                            kind: 'struct_merge',
                            dstVar: matchedDst,
                            missingNamesOutput: filter != null && ctx.outputParams.has(fn) ? fn : undefined,
                            srcExpr,
                            mode: matchedMode,
                            requiredBuiltins,
                            fallbackStmts: filter == null ? [s0, s1] : [s0, filter.stmt, s1],
                            range: { start: s0.range.start, end: s1.range.end },
                            rawText: `struct_merge(${matchedDst}, ${srcRaw}, '${matchedMode}')`
                        }
                        out.push(mergeStmt)
                        if (isLoopBody) {
                            collectVarMentionsInStmt(mergeStmt, prefixMentions)
                        }
                        i = last + 1
                        continue
                    }
                }
            }
        }

        if (s0.kind === 'branch') {
            const afterMentions = suffixMentionIndex.following(i, followingMentions)
            out.push({
                ...s0,
                branches: s0.branches.map(br => ({
                    ...br,
                    body: collapseCanonicalStructMerges(br.body, ctx, afterMentions, isLoopBody)
                }))
            })
        } else if (s0.kind === 'loop') {
            const loopFollow = new Set<string>(suffixMentionIndex.following(i, followingMentions))
            if (s0.iterOrCondExpr != null) {
                collectReferencedVarsInExpr(s0.iterOrCondExpr, new Set(), loopFollow)
            }
            if (isLoopBody) {
                for (const m of prefixMentions) {
                    loopFollow.add(m)
                }
            }
            out.push({
                ...s0,
                body: collapseCanonicalStructMerges(s0.body, ctx, loopFollow, true)
            })
        } else if (s0.kind === 'try_catch') {
            const afterMentions = suffixMentionIndex.following(i, followingMentions)
            const tryFollow = new Set<string>(afterMentions)
            collectVarMentionsInStmts(s0.catchBody, tryFollow)
            out.push({
                ...s0,
                tryBody: collapseCanonicalStructMerges(s0.tryBody, ctx, tryFollow, isLoopBody),
                catchBody: collapseCanonicalStructMerges(s0.catchBody, ctx, afterMentions, isLoopBody)
            })
        } else {
            out.push(s0)
        }
        if (isLoopBody) {
            collectVarMentionsInStmt(s0, prefixMentions)
        }
        i += 1
    }
    return out
}

function detectKeyListParams (
    stmts: readonly FieldStmt[],
    inputParams: ReadonlyArray<string | null>,
    outputParams: ReadonlyArray<string | null>,
    writtenVars: ReadonlySet<string>,
    wholeReassignedVars: ReadonlySet<string>,
    keyParamIndices: readonly number[],
    ctx: {
        readonly shadowedBuiltins: ReadonlySet<string>
        readonly hasWildcardImport: boolean
        readonly nestedMutatedVars: ReadonlySet<string>
        readonly persistentVars: ReadonlySet<string>
        readonly globalVars: ReadonlySet<string>
    }
): { readonly keyListParamIndices: number[], readonly keyListTargetSpecByParam: Map<number, KeyTargetSpec> } {
    const keyListParamIndices: number[] = []
    const keyListTargetSpecByParam = new Map<number, KeyTargetSpec>()
    const outputSet = new Set(outputParams.filter((o): o is string => o != null))
    const keyParamSet = new Set(keyParamIndices)

    for (let k = 0; k < inputParams.length; k++) {
        const pName = inputParams[k]
        if (
            pName == null ||
            keyParamSet.has(k) ||
            writtenVars.has(pName) ||
            !isTrackableLocalVar(ctx, pName) ||
            outputSet.has(pName)
        ) {
            continue
        }

        let validLoopCount = 0
        let invalidUse = false
        const targetBox: { value: RawKeyTarget | null } = { value: null }

        const mergeRawTarget = (cand: RawKeyTarget): void => {
            if (targetBox.value == null) {
                targetBox.value = cand
                return
            }
            if (targetBox.value === 'ambiguous' || cand === 'ambiguous') {
                targetBox.value = 'ambiguous'
                return
            }
            if (
                targetBox.value.root !== cand.root ||
                targetBox.value.prefix.length !== cand.prefix.length ||
                targetBox.value.prefix.some((seg, idx) => seg !== cand.prefix[idx])
            ) {
                targetBox.value = 'ambiguous'
            }
        }

        const checkExprNoParam = (expr: FieldExpr): void => {
            const refs = new Set<string>()
            collectReferencedVarsInExpr(expr, new Set(), refs)
            if (refs.has(pName)) {
                invalidUse = true
            }
        }

        const scanStmts = (list: readonly FieldStmt[], followingMentions: ReadonlySet<string>): void => {
            const suffixMentionIndex = new SuffixVarMentionIndex(list)
            for (let idx = 0; idx < list.length; idx++) {
                if (invalidUse) {
                    return
                }
                const s = list[idx]

                if (
                    s.kind === 'loop' &&
                    s.loopKind === 'for' &&
                    s.isParfor !== true &&
                    s.loopVar != null &&
                    s.iterOrCondExpr?.kind === 'var' &&
                    s.iterOrCondExpr.name === pName
                ) {
                    // Verify pName is not referenced inside the body itself
                    const bodyRefs = new Set<string>()
                    collectVarMentionsInStmts(s.body, bodyRefs)
                    if (bodyRefs.has(pName)) {
                        invalidUse = true
                        return
                    }
                    const loopVar = s.loopVar
                    const bodyWritten = new Set<string>()
                    collectWrittenVarsInStmts(s.body, bodyWritten)
                    if (
                        bodyWritten.has(loopVar) ||
                        !isTrackableLocalVar(ctx, loopVar) ||
                        outputSet.has(loopVar)
                    ) {
                        invalidUse = true
                        return
                    }
                    let alias = findSafeLoopKeyAlias(s.body, loopVar, {
                        shadowedBuiltins: ctx.shadowedBuiltins,
                        hasWildcardImport: ctx.hasWildcardImport,
                        nestedMutatedVars: ctx.nestedMutatedVars,
                        persistentVars: ctx.persistentVars,
                        globalVars: ctx.globalVars,
                        outputParams
                    })
                    if (alias != null && (followingMentions.has(alias.aliasVar) || suffixMentionIndex.hasAfter(idx, alias.aliasVar))) {
                        alias = null
                    }
                    const bodyDynKeys = new Set<string>()

                    const bodyDynTargets = new Map<string, RawKeyTarget>()
                    collectDynamicKeyVarsInStmts(s.body, bodyDynKeys, bodyDynTargets)
                    const loopVarUsed = bodyDynKeys.has(loopVar)
                    const aliasUsed = alias != null && bodyDynKeys.has(alias.aliasVar)
                    if (!loopVarUsed && !aliasUsed) {
                        invalidUse = true
                        return
                    }
                    if (loopVarUsed) {
                        mergeRawTarget(bodyDynTargets.get(loopVar) ?? 'ambiguous')
                    }
                    if (aliasUsed && alias != null) {
                        mergeRawTarget(bodyDynTargets.get(alias.aliasVar) ?? 'ambiguous')
                    }
                    validLoopCount += 1
                    continue
                }

                if (s.kind === 'assign') {
                    const m = new Set<string>()
                    collectVarMentionsInStmt(s, m)
                    if (m.has(pName)) {
                        invalidUse = true
                    }
                } else if (s.kind === 'multi_assign' || s.kind === 'expr' || s.kind === 'struct_merge') {
                    const m = new Set<string>()
                    collectVarMentionsInStmt(s, m)
                    if (m.has(pName)) {
                        invalidUse = true
                    }
                } else if (s.kind === 'branch') {
                    const laterMentions = suffixMentionIndex.following(idx, followingMentions)
                    if (s.switchExpr != null) {
                        checkExprNoParam(s.switchExpr)
                    }
                    for (const br of s.branches) {
                        if (br.condExpr != null) {
                            checkExprNoParam(br.condExpr)
                        }
                        scanStmts(br.body, laterMentions)
                    }
                } else if (s.kind === 'loop') {
                    if (s.iterOrCondExpr != null) {
                        checkExprNoParam(s.iterOrCondExpr)
                    }
                    scanStmts(s.body, suffixMentionIndex.following(idx, followingMentions))
                } else if (s.kind === 'try_catch') {
                    const laterMentions = suffixMentionIndex.following(idx, followingMentions)
                    const tryFollow = new Set<string>(laterMentions)
                    collectVarMentionsInStmts(s.catchBody, tryFollow)
                    scanStmts(s.tryBody, tryFollow)
                    scanStmts(s.catchBody, laterMentions)
                }
            }
        }

        scanStmts(stmts, new Set())
        if (!invalidUse && validLoopCount > 0) {
            keyListParamIndices.push(k)
            const resolvedTarget = targetBox.value
            if (resolvedTarget == null || resolvedTarget === 'ambiguous') {
                keyListTargetSpecByParam.set(k, 'ambiguous')
            } else {
                const targetIdx = inputParams.indexOf(resolvedTarget.root)
                if (
                    targetIdx >= 0 &&
                    !wholeReassignedVars.has(resolvedTarget.root) &&
                    !ctx.nestedMutatedVars.has(resolvedTarget.root)
                ) {
                    keyListTargetSpecByParam.set(k, { paramIndex: targetIdx, prefix: resolvedTarget.prefix })
                } else {
                    keyListTargetSpecByParam.set(k, 'ambiguous')
                }
            }
        }
    }

    return { keyListParamIndices, keyListTargetSpecByParam }
}

interface ScopeParameterFacts {
    readonly inputParams: ReadonlyArray<string | null>
    readonly outputParams: ReadonlyArray<string | null>
    readonly hasSerialLoop: boolean
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly hasWildcardImport: boolean
    readonly nestedMutatedVars: ReadonlySet<string>
    readonly persistentVars: ReadonlySet<string>
    readonly globalVars: ReadonlySet<string>
}

interface ScopeParameterAnalysis {
    readonly keyParamIndices: number[]
    readonly keyTargetSpecByKeyParam: Map<number, KeyTargetSpec>
    readonly keyListParamIndices: number[]
    readonly keyListTargetSpecByParam: Map<number, KeyTargetSpec>
}

function analyzeScopeParameters (
    facts: ScopeParameterFacts,
    statements: readonly FieldStmt[]
): ScopeParameterAnalysis {
    const writtenVars = new Set<string>()
    collectWrittenVarsInStmts(statements, writtenVars)
    const wholeReassignedVars = new Set<string>()
    collectWholeReassignedVarsInStmts(statements, wholeReassignedVars)
    const dynamicKeyVars = new Set<string>()
    const dynamicKeyTargets = new Map<string, RawKeyTarget>()
    collectDynamicKeyVarsInStmts(statements, dynamicKeyVars, dynamicKeyTargets)
    const keyParamIndices: number[] = []
    const keyTargetSpecByKeyParam = new Map<number, KeyTargetSpec>()

    for (let k = 0; k < facts.inputParams.length; k++) {
        const pName = facts.inputParams[k]
        if (pName != null && dynamicKeyVars.has(pName) && !writtenVars.has(pName) && !facts.nestedMutatedVars.has(pName)) {
            keyParamIndices.push(k)
            const rawTarget = dynamicKeyTargets.get(pName)
            if (rawTarget == null || rawTarget === 'ambiguous') {
                keyTargetSpecByKeyParam.set(k, 'ambiguous')
            } else {
                const targetIdx = facts.inputParams.indexOf(rawTarget.root)
                if (
                    targetIdx >= 0 &&
                    !wholeReassignedVars.has(rawTarget.root) &&
                    !facts.nestedMutatedVars.has(rawTarget.root)
                ) {
                    keyTargetSpecByKeyParam.set(k, { paramIndex: targetIdx, prefix: rawTarget.prefix })
                } else {
                    keyTargetSpecByKeyParam.set(k, 'ambiguous')
                }
            }
        }
    }

    const { keyListParamIndices, keyListTargetSpecByParam } = facts.hasSerialLoop
        ? detectKeyListParams(
            statements,
            facts.inputParams,
            facts.outputParams,
            writtenVars,
            wholeReassignedVars,
            keyParamIndices,
            {
                shadowedBuiltins: facts.shadowedBuiltins,
                hasWildcardImport: facts.hasWildcardImport,
                nestedMutatedVars: facts.nestedMutatedVars,
                persistentVars: facts.persistentVars,
                globalVars: facts.globalVars
            }
        )
        : { keyListParamIndices: [], keyListTargetSpecByParam: new Map<number, KeyTargetSpec>() }

    return { keyParamIndices, keyTargetSpecByKeyParam, keyListParamIndices, keyListTargetSpecByParam }
}

/** Recomputes call-sensitive parameter facts for one attempt-local statement selection. */
export function reanalyzeFieldScope (
    scope: ScopeFieldIR,
    statements: readonly FieldStmt[],
    overrides?: {
        readonly nameValueParams?: readonly NameValueStructParamIR[]
        readonly positionalParamDefaults?: readonly PositionalParamDefaultIR[]
    }
): ScopeFieldIR {
    return {
        ...scope,
        statements,
        ...(overrides?.nameValueParams != null ? { nameValueParams: overrides.nameValueParams } : {}),
        ...(overrides?.positionalParamDefaults != null ? { positionalParamDefaults: overrides.positionalParamDefaults } : {}),
        ...analyzeScopeParameters(scope, statements)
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
    const sourceIndex = SourceIndex.forNormalizedText(codeInfo, normalizedSourceText)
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
        inputParamRanges: ReadonlyArray<Range | null>
        outputParams: ReadonlyArray<string | null>
        outputParamRanges: ReadonlyArray<Range | null>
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
            inputParamRanges: header.inputParamRanges,
            outputParams: header.outputParams,
            outputParamRanges: header.outputParamRanges,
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
                inputParamRanges: [],
                outputParams: [],
                outputParamRanges: [],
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

    /**
 * Extracts `arguments` input block metadata for field-path & struct-shape analysis:
 * - `hasRepeatingArgs`: whether any `arguments (Repeating)` input block exists
 * - `nameValueParams`: dotted `opts.Field ... [= defaultExpr]` and `opts.?ClassName` declarations
 * - `positionalParamDefaults`: positional parameter default initializers (`cfg struct = defaultConfig()`)
 *
 * `arguments (Output)` blocks are skipped (handled by `DynamicDispatchAnalyzer.parseArgumentsOutputTypes`).
 */
    function extractArgumentsBlockFieldIR (
        sourceIndex: SourceIndex,
        fnScope: MatlabFunctionScopeInfo,
        inputParams: ReadonlyArray<string | null>,
        parseCtx: ParseContext
    ): {
            readonly hasRepeatingArgs: boolean
            readonly firstRepeatingParamIndex: number | null
            readonly nameValueParams: readonly NameValueStructParamIR[]
            readonly positionalParamDefaults: readonly PositionalParamDefaultIR[]
        } {
        if (fnScope.argumentsBlocks.length === 0) {
            return { hasRepeatingArgs: false, firstRepeatingParamIndex: null, nameValueParams: [], positionalParamDefaults: [] }
        }

        const text = sourceIndex.text
        let hasRepeatingArgs = false
        interface MutableNvParam {
            readonly paramName: string
            readonly paramIndex: number
            readonly fields: NameValueFieldDeclIR[]
            readonly classPropertyExpansions: Array<{ readonly className: string, readonly range: Range }>
        }
        const nvByParamIdx = new Map<number, MutableNvParam>()
        const positionalParamDefaults: PositionalParamDefaultIR[] = []

        const ensureNvParam = (paramName: string, paramIndex: number): MutableNvParam => {
            let entry = nvByParamIdx.get(paramIndex)
            if (entry == null) {
                entry = { paramName, paramIndex, fields: [], classPropertyExpansions: [] }
                nvByParamIdx.set(paramIndex, entry)
            }
            return entry
        }

        let firstRepeatingParamIndex: number | null = null
        let positionalSlotCursor = 0
        for (const argBlock of fnScope.argumentsBlocks) {
            const blockStart = sourceIndex.positionToOffset(argBlock.start)
            const blockEnd = sourceIndex.positionToOffset(argBlock.end)
            const kw = readIdentifierAt(text, blockStart)
            if (kw == null || kw.name !== 'arguments') {
                continue
            }
            let headerEnd = kw.endOffset
            let isRepeatingBlock = false
            const ws = skipWhitespaceAndContinuations(text, headerEnd, false)
            if (!ws.unterminatedContinuation && text[ws.offset] === '(') {
                const afterAttr = skipBalancedDelimited(text, ws.offset)
                if (afterAttr < 0 || afterAttr > blockEnd) {
                    continue
                }
                const attrs = tokenizeArgumentsAttributes(text.slice(ws.offset + 1, afterAttr - 1))
                if (attrs.has('output')) {
                    continue
                }
                if (attrs.has('repeating')) {
                    hasRepeatingArgs = true
                    isRepeatingBlock = true
                }
                headerEnd = afterAttr
            }

            let bodyEnd = blockEnd
            while (bodyEnd > headerEnd && /\s/.test(text[bodyEnd - 1])) {
                bodyEnd -= 1
            }
            if (
                bodyEnd - 3 >= headerEnd &&
                text.slice(bodyEnd - 3, bodyEnd) === 'end' &&
                (bodyEnd - 4 < headerEnd || !/[A-Za-z0-9_]/.test(text[bodyEnd - 4]))
            ) {
                bodyEnd -= 3
            }

            // Scan individual logical statements inside the arguments block (joining `...` continuations,
            // splitting on top-level `\n`, `;`, or `,`, skipping `%` line comments and `%{ ... %}` block comments).
            let cursor = headerEnd
            while (cursor < bodyEnd) {
                while (
                    cursor < bodyEnd &&
                    (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r' || text[cursor] === '\n' || text[cursor] === ';' || text[cursor] === ',')
                ) {
                    cursor += 1
                }
                if (cursor >= bodyEnd) {
                    break
                }
                if (text[cursor] === '%') {
                    const afterBlock = trySkipMatlabBlockComment(text, cursor, bodyEnd)
                    if (afterBlock >= 0) {
                        cursor = afterBlock
                        continue
                    }
                    const nl = text.indexOf('\n', cursor)
                    cursor = nl < 0 ? bodyEnd : Math.min(bodyEnd, nl + 1)
                    continue
                }
                const stmtStart = cursor
                let stmtEnd = cursor
                let depth = 0
                let inSingle = false
                let inDouble = false
                while (stmtEnd < bodyEnd) {
                    const ch = text[stmtEnd]
                    if (inDouble) {
                        if (ch === '\n') {
                            inDouble = false
                            if (depth === 0) break
                            stmtEnd += 1
                            continue
                        }
                        if (ch === '"') {
                            if (stmtEnd + 1 < bodyEnd && text[stmtEnd + 1] === '"') {
                                stmtEnd += 2
                                continue
                            }
                            inDouble = false
                        }
                        stmtEnd += 1
                        continue
                    }
                    if (inSingle) {
                        if (ch === '\n') {
                            inSingle = false
                            if (depth === 0) break
                            stmtEnd += 1
                            continue
                        }
                        if (ch === '\'') {
                            if (stmtEnd + 1 < bodyEnd && text[stmtEnd + 1] === '\'') {
                                stmtEnd += 2
                                continue
                            }
                            inSingle = false
                        }
                        stmtEnd += 1
                        continue
                    }
                    if (ch === '"') {
                        inDouble = true
                        stmtEnd += 1
                        continue
                    }
                    if (ch === '\'' && !isTransposeQuote(text, stmtEnd)) {
                        inSingle = true
                        stmtEnd += 1
                        continue
                    }
                    if (text.startsWith('...', stmtEnd)) {
                        const nl = text.indexOf('\n', stmtEnd + 3)
                        stmtEnd = nl < 0 ? bodyEnd : Math.min(bodyEnd, nl + 1)
                        continue
                    }
                    if (ch === '%') {
                        const afterBlock = trySkipMatlabBlockComment(text, stmtEnd, bodyEnd)
                        if (depth === 0) {
                            break
                        }
                        if (afterBlock >= 0) {
                            stmtEnd = afterBlock
                            continue
                        }
                        const nl = text.indexOf('\n', stmtEnd)
                        stmtEnd = nl < 0 ? bodyEnd : Math.min(bodyEnd, nl + 1)
                        continue
                    }
                    if (ch === '(' || ch === '{' || ch === '[') {
                        depth += 1
                    } else if (ch === ')' || ch === '}' || ch === ']') {
                        depth = Math.max(0, depth - 1)
                    } else if ((ch === '\n' || ch === ';' || ch === ',') && depth === 0) {
                        break
                    }
                    stmtEnd += 1
                }
                // Advance cursor past delimiter/comment to next statement
                let nextCursor = stmtEnd
                if (nextCursor < bodyEnd && text[nextCursor] === '%') {
                    const afterBlock = trySkipMatlabBlockComment(text, nextCursor, bodyEnd)
                    if (afterBlock >= 0) {
                        nextCursor = afterBlock
                    } else {
                        const nl = text.indexOf('\n', nextCursor)
                        nextCursor = nl < 0 ? bodyEnd : Math.min(bodyEnd, nl + 1)
                    }
                } else if (nextCursor < bodyEnd && (text[nextCursor] === '\n' || text[nextCursor] === ';' || text[nextCursor] === ',')) {
                    nextCursor += 1
                }
                cursor = nextCursor

                const trimmed = trimCodeSpan(text, stmtStart, stmtEnd)
                if (trimmed == null) {
                    continue
                }
                if (text[trimmed.startOffset] === '~') {
                    const tildeSlot = positionalSlotCursor
                    if (isRepeatingBlock) {
                        firstRepeatingParamIndex = firstRepeatingParamIndex == null
                            ? tildeSlot
                            : Math.min(firstRepeatingParamIndex, tildeSlot)
                    }
                    positionalSlotCursor += 1
                    continue
                }
                const firstId = readIdentifierAt(text, trimmed.startOffset)
                if (firstId == null || firstId.endOffset > trimmed.endOffset) {
                    continue
                }
                const paramIndex = inputParams.indexOf(firstId.name)
                if (paramIndex < 0) {
                    continue
                }
                if (isRepeatingBlock) {
                    firstRepeatingParamIndex = firstRepeatingParamIndex == null
                        ? paramIndex
                        : Math.min(firstRepeatingParamIndex, paramIndex)
                    positionalSlotCursor = Math.max(positionalSlotCursor, paramIndex + 1)
                    continue
                }
                if (text[firstId.endOffset] !== '.') {
                    positionalSlotCursor = Math.max(positionalSlotCursor, paramIndex + 1)
                }

                // Locate top-level default `=` inside this statement (skipping comments, block comments, and `...` continuations)
                let eqOffset = -1
                {
                    let d = 0
                    let inS = false
                    let inD = false
                    for (let k = firstId.endOffset; k < trimmed.endOffset; k++) {
                        const c = text[k]
                        if (inD) {
                            if (c === '\n') {
                                inD = false
                                continue
                            }
                            if (c === '"') {
                                if (k + 1 < trimmed.endOffset && text[k + 1] === '"') {
                                    k += 1
                                    continue
                                }
                                inD = false
                            }
                            continue
                        }
                        if (inS) {
                            if (c === '\n') {
                                inS = false
                                continue
                            }
                            if (c === '\'') {
                                if (k + 1 < trimmed.endOffset && text[k + 1] === '\'') {
                                    k += 1
                                    continue
                                }
                                inS = false
                            }
                            continue
                        }
                        if (c === '"') {
                            inD = true
                            continue
                        }
                        if (c === '\'' && !isTransposeQuote(text, k)) {
                            inS = true
                            continue
                        }
                        if (text.startsWith('...', k)) {
                            const nl = text.indexOf('\n', k + 3)
                            k = nl < 0 || nl >= trimmed.endOffset ? trimmed.endOffset : nl
                            continue
                        }
                        if (c === '%') {
                            const afterBlock = trySkipMatlabBlockComment(text, k, trimmed.endOffset)
                            if (afterBlock >= 0) {
                                k = afterBlock - 1
                                continue
                            }
                            const nl = text.indexOf('\n', k)
                            k = nl < 0 || nl >= trimmed.endOffset ? trimmed.endOffset : nl
                            continue
                        }
                        if (c === '(' || c === '{' || c === '[') {
                            d += 1
                        } else if (c === ')' || c === '}' || c === ']') {
                            d = Math.max(0, d - 1)
                        } else if (c === '=' && d === 0 && text[k + 1] !== '=') {
                            eqOffset = k
                            break
                        }
                    }
                }

                const wsAfterRoot = skipWhitespaceAndContinuations(text, firstId.endOffset, false)
                if (!wsAfterRoot.unterminatedContinuation && wsAfterRoot.offset < trimmed.endOffset && text[wsAfterRoot.offset] === '.') {
                    const afterDot = skipWhitespaceAndContinuations(text, wsAfterRoot.offset + 1, false)
                    if (!afterDot.unterminatedContinuation && afterDot.offset < trimmed.endOffset) {
                        if (text[afterDot.offset] === '?') {
                        // Class-property expansion: `opts.?SomeClass`
                            const clsStart = afterDot.offset + 1
                            let clsEnd = clsStart
                            while (clsEnd < trimmed.endOffset && /[A-Za-z0-9_.]/.test(text[clsEnd])) {
                                clsEnd += 1
                            }
                            const className = text.slice(clsStart, clsEnd)
                            if (className.length > 0) {
                                ensureNvParam(firstId.name, paramIndex).classPropertyExpansions.push({
                                    className,
                                    range: sourceIndex.rangeFromOffsets(trimmed.startOffset, clsEnd)
                                })
                            }
                            continue
                        }
                        const fieldId = readIdentifierAt(text, afterDot.offset)
                        if (fieldId != null && fieldId.endOffset <= trimmed.endOffset) {
                            const nvEntry = ensureNvParam(firstId.name, paramIndex)
                            const hasDefault = eqOffset >= 0 && eqOffset + 1 < trimmed.endOffset
                            const defaultExpr = hasDefault
                                ? parseExpression(eqOffset + 1, trimmed.endOffset, parseCtx, 0)
                                : undefined
                            nvEntry.fields.push({
                                fieldName: fieldId.name,
                                fieldRange: sourceIndex.rangeFromOffsets(afterDot.offset, fieldId.endOffset),
                                rootRange: sourceIndex.rangeFromOffsets(trimmed.startOffset, firstId.endOffset),
                                fullRange: sourceIndex.rangeFromOffsets(trimmed.startOffset, trimmed.endOffset),
                                hasDefault,
                                defaultExpr
                            })
                            continue
                        }
                    }
                }

                // Positional parameter with default initializer (`cfg struct = defaultConfig()`)
                if (eqOffset >= 0 && eqOffset + 1 < trimmed.endOffset) {
                    const defaultExpr = parseExpression(eqOffset + 1, trimmed.endOffset, parseCtx, 0)
                    positionalParamDefaults.push({
                        paramName: firstId.name,
                        paramIndex,
                        range: sourceIndex.rangeFromOffsets(trimmed.startOffset, trimmed.endOffset),
                        defaultExpr
                    })
                }
            }
        }

        const nameValueParams = Array.from(nvByParamIdx.values()).sort((a, b) => a.paramIndex - b.paramIndex)
        return { hasRepeatingArgs, firstRepeatingParamIndex, nameValueParams, positionalParamDefaults }
    }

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
        hasWildcardImport: boolean
        nestedMutatedVars: Set<string>
        nestedSharedVars: Set<string>
        nonStructDeclRanges: Range[]
        hasSerialLoop: boolean
        hasRepeatingArgs: boolean
        firstRepeatingParamIndex: number | null
        nameValueParams: readonly NameValueStructParamIR[]
        positionalParamDefaults: readonly PositionalParamDefaultIR[]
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
            for (const g of parentFn.globals) {
                localVarNames.add(g)
            }
            for (const g of parseGlobalDeclarations(sourceIndex, parentFn).keys()) {
                localVarNames.add(g)
            }
            for (const p of parsePersistentDeclarations(sourceIndex, parentFn).keys()) {
                localVarNames.add(p)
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
        const nestedSharedVars = new Set<string>()
        if (entry.scope instanceof MatlabFunctionScopeInfo) {
            for (const v of localVarNames) {
                if (hasNestedMutationOfVar(entry.scope, v)) {
                    nestedMutatedVars.add(v)
                    nestedSharedVars.add(v)
                } else if (hasNestedReferenceOfVar(entry.scope, v)) {
                    nestedSharedVars.add(v)
                }
            }
            if (entry.parentFunctionScopes.length > 0) {
                const parentVars = new Set<string>()
                for (const pScope of entry.parentFunctionScopes) {
                    for (const pv of pScope.variables.keys()) {
                        parentVars.add(pv)
                    }
                }
                for (const v of localVarNames) {
                    if (parentVars.has(v) && !isNestedScopeShadowingVar(entry.scope, v)) {
                        nestedSharedVars.add(v)
                        nestedMutatedVars.add(v)
                    }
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

        const nonStructDeclRanges: Range[] = []
        if (entry.scope instanceof MatlabFunctionScopeInfo) {
            for (const argBlock of entry.scope.argumentsBlocks) {
                nonStructDeclRanges.push(argBlock)
            }
        }
        const parseCtx: ParseContext = {
            uri,
            sourceIndex,
            text: normalizedSourceText,
            shadowedBuiltins,
            hasWildcardImport,
            localVarNames,
            lambdaParams: new Set(),
            allowTrailingFunctionEnd: !entry.isScriptGlobal,
            syntaxIssues,
            nonStructDeclRanges,
            hasSerialLoop: false
        }
        const argsBlockIR = entry.scope instanceof MatlabFunctionScopeInfo
            ? extractArgumentsBlockFieldIR(sourceIndex, entry.scope, entry.inputParams, parseCtx)
            : { hasRepeatingArgs: false, firstRepeatingParamIndex: null, nameValueParams: [], positionalParamDefaults: [] }
        const expandedRawStmts = expandInlineBlockKeywords(rawStmts, normalizedSourceText, parseCtx)
        const blockRes = parseStatementBlock(expandedRawStmts, 0, new Set(), parseCtx, persistentVars)
        const writtenStmtVars = new Set<string>()
        collectWrittenVarsInStmts(blockRes.stmts, writtenStmtVars)
        for (const w of writtenStmtVars) {
            localVarNames.add(w)
            if (SPECIAL_BUILTINS.has(w) || PROVEN_NON_CELL_BUILTINS.has(w)) {
                shadowedBuiltins.add(w)
            }
        }
        const collapsedStatements = parseCtx.hasSerialLoop
            ? collapseCanonicalStructMerges(
                blockRes.stmts,
                {
                    shadowedBuiltins,
                    hasWildcardImport,
                    persistentVars,
                    globalVars,
                    outputParams: new Set(entry.outputParams.filter((o): o is string => o != null)),
                    nestedMutatedVars
                },
                new Set()
            )
            : blockRes.stmts

        parsedByScopeKey.set(entry.scopeKey, {
            entry,
            statements: collapsedStatements,
            syntaxIssues,
            persistentVars,
            globalVars,
            nestedFnNames,
            localVarNames,
            shadowedBuiltins,
            hasWildcardImport,
            nestedMutatedVars,
            nestedSharedVars,
            nonStructDeclRanges,
            hasSerialLoop: parseCtx.hasSerialLoop,
            hasRepeatingArgs: argsBlockIR.hasRepeatingArgs,
            firstRepeatingParamIndex: argsBlockIR.firstRepeatingParamIndex,
            nameValueParams: argsBlockIR.nameValueParams,
            positionalParamDefaults: argsBlockIR.positionalParamDefaults
        })
    }

    // Assemble final ScopeFieldIR objects
    const scopes: ScopeFieldIR[] = []
    const scopesByKey = new Map<string, ScopeFieldIR>()
    const allSyntaxIssues: FieldSyntaxIssue[] = []

    for (const p of parsedByScopeKey.values()) {
        const parameterAnalysis = analyzeScopeParameters({
            inputParams: p.entry.inputParams,
            outputParams: p.entry.outputParams,
            hasSerialLoop: p.hasSerialLoop,
            shadowedBuiltins: p.shadowedBuiltins,
            hasWildcardImport: p.hasWildcardImport,
            nestedMutatedVars: p.nestedMutatedVars,
            persistentVars: p.persistentVars,
            globalVars: p.globalVars
        }, p.statements)

        allSyntaxIssues.push(...p.syntaxIssues)

        const scopeIR: ScopeFieldIR = {
            scopeKey: p.entry.scopeKey,
            fileKey: canonicalKey,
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
            inputParamRanges: p.entry.inputParamRanges,
            outputParams: p.entry.outputParams,
            outputParamRanges: p.entry.outputParamRanges,
            hasVarargin: p.entry.hasVarargin,
            hasVarargout: p.entry.hasVarargout,
            hasRepeatingArgs: p.hasRepeatingArgs,
            firstRepeatingParamIndex: p.firstRepeatingParamIndex,
            nameValueParams: p.nameValueParams,
            positionalParamDefaults: p.positionalParamDefaults,
            persistentVars: p.persistentVars,
            globalVars: p.globalVars,
            localFunctionNames: localFnNames,
            nestedFunctionNames: p.nestedFnNames,
            localVarNames: p.localVarNames,
            shadowedBuiltins: p.shadowedBuiltins,
            hasWildcardImport: p.hasWildcardImport,
            nestedMutatedVars: p.nestedMutatedVars,
            nestedSharedVars: p.nestedSharedVars,
            hasSerialLoop: p.hasSerialLoop,
            ...parameterAnalysis,
            nonStructDeclRanges: p.nonStructDeclRanges,
            statements: p.statements,
            syntaxIssues: p.syntaxIssues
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
