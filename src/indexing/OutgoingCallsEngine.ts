// Copyright 2026 The MathWorks, Inc.

import {
    Location,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    SymbolKind
} from 'vscode-languageserver'
import {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    TrackedFileInfoView
} from './FileInfoIndex'
import {
    DefinitionCandidateInfo,
    DefinitionWithStatusResult,
    PreparedDefinitionSession
} from '../providers/navigation/DefinitionProvider'
import {
    createBuiltinExternalTarget,
    ExternalTarget
} from '../providers/navigation/ExternalTarget'
import {
    analyzeFileDynamicDispatch,
    isPositionInsideAnyConditional,
    parseArgumentsBlockTypes
} from './DynamicDispatchAnalyzer'
import {
    encodeDefinitionCandidates,
    materializeExactSymbolEntityForLocation
} from './MatlabDefinitionResolver'
import { NavigationFileBuilder } from './NavigationFileBuilder'
import MatlabRunResolver, {
    BARE_SCRIPT_NAME_RE,
    isScriptEntry
} from './MatlabRunResolver'
import { namedHandleAt } from './NamedHandle'
import OutgoingCallSites from './OutgoingCallSites'
import { keyReference, KeyedReference } from './ReferenceOccurrences'
import {
    classifyMethodAttributes,
    getScopeUri,
    isTransposeQuote,
    parseClassdefAttributes,
    parsePersistentDeclarations,
    recoverClassRefMember,
    recoverDottedChainAt,
    skipDoubleQuotedString,
    skipHorizontalWhitespaceAndContinuations,
    skipSingleQuotedCharVector,
    SourceIndex
} from './MatlabSourceRecovery'
import {
    findFunctionHeaderEndOffset,
    hasNestedMutationOfVar,
    hasScopeDynamicTaint,
    ResolvedClassHandle,
    SCOPE_TAINT_BUILTINS
} from './StaticReceiverTypeResolver'
import {
    canonicalFileKey,
    isInPrivateFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { rangeContains } from '../utils/RangeUtils'

import type {
    AnalyzedCalls,
    DefinitionCandidateV6,
    NavigationEntitySpec,
    OutgoingCallEdgeKind,
    OutgoingCallerKind,
    OutgoingCallTargetKind,
    OutgoingCallUnresolvedKind,
    OutgoingIssue,
    OutgoingResult,
    ProvenCallEdge
} from '../providers/navigation/MatlabNavigationProtocol'

export type {
    OutgoingCallEdgeKind,
    OutgoingCallerKind,
    OutgoingCallTargetKind,
    OutgoingCallUnresolvedKind
} from '../providers/navigation/MatlabNavigationProtocol'

// ============================================================================
// Public Engine Types
// ============================================================================

export interface PreparedOutgoingCaller {
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeKey: string
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly callerKind: OutgoingCallerKind
    readonly callerLabel: string
    readonly callerEntity: NavigationEntitySpec
    readonly callerEntry: Readonly<FileIndexEntry>
    readonly prototypeEntity?: NavigationEntitySpec
    readonly prototypeEntry?: Readonly<FileIndexEntry>
}

export interface PreparedOutgoingAttempt {
    readonly caller: PreparedOutgoingCaller
    readonly session: PreparedDefinitionSession
    readonly trackedView: TrackedFileInfoView
    readonly runResolver: MatlabRunResolver
    readonly getSynchronizedWorkingDirectory: () => Promise<string | null>
}

export function makeUnsupportedOutgoingResult (reason: string): OutgoingResult {
    return { outcome: 'unsupported', reason }
}

// ============================================================================
// Constants & Small Utilities
// ============================================================================

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const MATLAB_CONTROL_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while', 'arguments', 'properties',
    'methods', 'events', 'enumeration', 'import'
])

const DYNAMIC_DISPATCH_FUNCTIONS = new Set([
    ...SCOPE_TAINT_BUILTINS, 'feval', 'str2func', 'builtin'
])

const STRUCT_PROVENANCE_FUNCTIONS = new Set([
    'isfield', 'rmfield', 'setfield', 'orderfields'
])

function isNonCallableExternalKind (kind?: string): boolean {
    return kind === 'property' || kind === 'event'
}

function buildFileStem (uri: string): string {
    const fsPath = tryGetNormalizedFsPath(uri) ?? FileNameUtils.getFilePathFromUri(uri)
    const base = fsPath.split(/[\\/]/).pop() ?? ''
    return base.replace(/\.m$/i, '')
}

function buildQualifiedTopLevelName (codeInfo: MatlabCodeInfo, name: string): string {
    return codeInfo.package.length > 0 ? `${codeInfo.package}.${name}` : name
}

export function buildCallerQualifiedName (
    codeInfo: MatlabCodeInfo,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    parentFunctions: readonly MatlabFunctionScopeInfo[]
): string {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return buildQualifiedTopLevelName(codeInfo, buildFileStem(codeInfo.uri))
    }
    const fnName = scope.declarationNameId.name
    if (scope.functionInfo.isMethod) {
        const ownerClass = codeInfo.globalScopeInfo.classScope ?? codeInfo.associatedClassInfo
        const clsName = ownerClass?.classdefInfo?.declarationNameId.name
        if (clsName != null) {
            const ownerCodeInfo = ownerClass?.classdefInfo?.parentScope.codeInfo ?? codeInfo
            return `${buildQualifiedTopLevelName(ownerCodeInfo, clsName)}.${fnName}`
        }
        return buildQualifiedTopLevelName(codeInfo, fnName)
    }
    if (parentFunctions.length > 0) {
        const rootName = parentFunctions[0].declarationNameId.name
        const rootQual = parentFunctions[0].functionInfo.isPublic
            ? buildQualifiedTopLevelName(codeInfo, rootName)
            : rootName
        const chain = [rootQual, ...parentFunctions.slice(1).map(f => f.declarationNameId.name), fnName]
        return chain.join('/')
    }
    if (scope.functionInfo.isPublic) {
        return buildQualifiedTopLevelName(codeInfo, fnName)
    }
    // File-local helper function: qualify with primary file/class when available
    const fileStem = buildFileStem(codeInfo.uri)
    const fileQual = buildQualifiedTopLevelName(codeInfo, fileStem)
    return fileStem.length > 0 && fileStem !== fnName ? `${fileQual}/${fnName}` : fnName
}

export function classifyCallerKind (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    parentFunctions: readonly MatlabFunctionScopeInfo[]
): OutgoingCallerKind {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return 'script'
    }
    if (scope.functionInfo.isConstructor) {
        return 'constructor'
    }
    if (scope.functionInfo.isMethod) {
        return scope.functionInfo.isStaticMethod ? 'static_method' : 'method'
    }
    if (parentFunctions.length > 0) {
        return 'nested_function'
    }
    return scope.functionInfo.isPublic ? 'function' : 'local_function'
}

// ============================================================================
// Source Scanning Helpers (comments/strings-safe, MATLAB-aware)
// ============================================================================

function skipWhitespaceAndContinuationsForward (text: string, offset: number, limit: number = text.length): number {
    let i = offset
    while (i < limit) {
        const ch = text[i]
        if (ch === ' ' || ch === '\t') {
            i++
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = text.indexOf('\n', i + 3)
            if (nl < 0 || nl >= limit) {
                return limit
            }
            i = nl + 1
            continue
        }
        break
    }
    return i
}

function isFollowedByOpenParen (sourceIndex: SourceIndex, endPos: Position): boolean {
    const offset = sourceIndex.positionToOffset(endPos)
    const next = skipWhitespaceAndContinuationsForward(sourceIndex.text, offset)
    return next < sourceIndex.text.length && sourceIndex.text[next] === '('
}

function isFollowedByDot (sourceIndex: SourceIndex, endPos: Position): boolean {
    const offset = sourceIndex.positionToOffset(endPos)
    const next = skipWhitespaceAndContinuationsForward(sourceIndex.text, offset)
    return next < sourceIndex.text.length && sourceIndex.text[next] === '.' && !sourceIndex.text.startsWith('...', next)
}

function skipWhitespaceAndContinuationsBackward (text: string, offset: number): number {
    let i = offset
    while (i >= 0) {
        if (text[i] === ' ' || text[i] === '\t') {
            i--
            continue
        }
        if (text[i] === '\n' || text[i] === '\r') {
            let nl = i
            if (text[nl] === '\n' && nl > 0 && text[nl - 1] === '\r') {
                nl--
            }
            let lineStart = nl
            while (lineStart > 0 && text[lineStart - 1] !== '\n') {
                lineStart--
            }
            const lineContent = text.slice(lineStart, nl)
            const trimmed = lineContent.trim()
            if (trimmed.length === 0 || trimmed.startsWith('%')) {
                i = lineStart - 1
                continue
            }
            // Scan forward across the line to find a real `...` continuation outside strings/comments
            let j = lineStart
            let contIdx = -1
            while (j < nl) {
                const ch = text[j]
                if (ch === '"') {
                    j = skipDoubleQuotedString(text, j)
                    continue
                }
                if (ch === '\'' && !isTransposeQuote(text, j)) {
                    j = skipSingleQuotedCharVector(text, j)
                    continue
                }
                if (ch === '%') {
                    break
                }
                if (ch === '.' && j + 2 < nl && text[j + 1] === '.' && text[j + 2] === '.') {
                    contIdx = j
                    break
                }
                j++
            }
            if (contIdx >= 0) {
                i = contIdx - 1
                continue
            }
            break
        }
        break
    }
    return i
}

function isPrecededByAtSign (sourceIndex: SourceIndex, startPos: Position): boolean {
    const text = sourceIndex.text
    const i = skipWhitespaceAndContinuationsBackward(text, sourceIndex.positionToOffset(startPos) - 1)
    if (i < 0 || text[i] !== '@') {
        return false
    }
    // Superclass method dispatch (`method@SuperClass`) has an identifier directly preceding `@`.
    return !(i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]))
}

function isSuperclassDispatchClassRef (sourceIndex: SourceIndex, startPos: Position): boolean {
    const text = sourceIndex.text
    const i = skipWhitespaceAndContinuationsBackward(text, sourceIndex.positionToOffset(startPos) - 1)
    return i > 0 && text[i] === '@' && /[A-Za-z0-9_]/.test(text[i - 1])
}

function isPrecededByQuestionOrDot (sourceIndex: SourceIndex, startPos: Position): boolean {
    const text = sourceIndex.text
    const i = skipWhitespaceAndContinuationsBackward(text, sourceIndex.positionToOffset(startPos) - 1)
    return i >= 0 && (text[i] === '?' || text[i] === '.')
}

/**
 * Inspects chained call/index suffixes and dynamic member accesses (`obj.(m)(1)`,
 * `arr(1).doWork()`, `obj.getChild().doWork()`, `MyClass().doWork()`) following `tailEndPos`.
 * Returns a descriptor when the suffix contains a dynamic member invocation or a chained
 * member call with parentheses that is not an assignment LHS.
 */
function inspectTrailingChainedOrDynamicCall (
    sourceIndex: SourceIndex,
    tailEndPos: Position
): { kind: 'dynamic' | 'chained', endOffset: number } | null {
    const text = sourceIndex.text
    let pos = skipWhitespaceAndContinuationsForward(text, sourceIndex.positionToOffset(tailEndPos))
    let sawDynamic = false
    let sawChainedAfterIndex = false
    let sawIndexOrCall = false
    let lastMemberHasCallParens = false
    let lastEndOffset = pos

    for (let step = 0; step < 32 && pos < text.length; step++) {
        const ch = text[pos]
        if (ch === '(' || ch === '{') {
            const close = findMatchingCloseDelimiter(text, pos, ch, ch === '(' ? ')' : '}')
            if (close < 0) {
                break
            }
            sawIndexOrCall = true
            if (ch === '(' && (sawDynamic || sawChainedAfterIndex)) {
                lastMemberHasCallParens = true
            }
            lastEndOffset = close + 1
            pos = skipWhitespaceAndContinuationsForward(text, close + 1)
            continue
        }
        if (ch === '.' && !text.startsWith('...', pos)) {
            const afterDot = skipWhitespaceAndContinuationsForward(text, pos + 1)
            if (afterDot < text.length && text[afterDot] === '(') {
                const close = findMatchingCloseDelimiter(text, afterDot, '(', ')')
                if (close < 0) {
                    break
                }
                sawDynamic = true
                lastMemberHasCallParens = false
                lastEndOffset = close + 1
                pos = skipWhitespaceAndContinuationsForward(text, close + 1)
                continue
            }
            if (afterDot < text.length && /[A-Za-z]/.test(text[afterDot])) {
                let end = afterDot + 1
                while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
                    end++
                }
                if (sawIndexOrCall) {
                    sawChainedAfterIndex = true
                }
                lastMemberHasCallParens = false
                lastEndOffset = end
                pos = skipWhitespaceAndContinuationsForward(text, end)
                continue
            }
            break
        }
        break
    }

    if (!sawDynamic && !sawChainedAfterIndex) {
        return null
    }
    if (!lastMemberHasCallParens) {
        return null
    }
    const endPos = sourceIndex.offsetToPosition(lastEndOffset)
    if (isAssignmentLhs(sourceIndex, endPos)) {
        return null
    }
    return {
        kind: sawDynamic ? 'dynamic' : 'chained',
        endOffset: lastEndOffset
    }
}

function findMatchingCloseDelimiter (text: string, openOffset: number, openChar: string, closeChar: string, limit: number = text.length): number {
    if (openOffset >= limit || text[openOffset] !== openChar) {
        return -1
    }
    let depth = 0
    let i = openOffset
    while (i < limit) {
        const ch = text[i]
        if (ch === '%') {
            const nl = text.indexOf('\n', i)
            if (nl < 0 || nl >= limit) {
                return -1
            }
            i = nl + 1
            continue
        }
        if (ch === '"') {
            i = Math.min(limit, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(limit, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === openChar) {
            depth++
        } else if (ch === closeChar) {
            depth--
            if (depth === 0) {
                return i
            }
        }
        i++
    }
    return -1
}

/**
 * Checks whether a dotted expression (optionally followed by balanced `(...)` / `{...}`)
 * sits on the LHS of a MATLAB assignment `expr = rhs` (and NOT `==`, `~=`, `<=`, `>=`).
 */
function isAssignmentLhs (sourceIndex: SourceIndex, endPos: Position): boolean {
    const text = sourceIndex.text
    let idx = skipWhitespaceAndContinuationsForward(text, sourceIndex.positionToOffset(endPos))
    // Walk past any chained indexing `(...)` or `{...}` or `.field` on LHS
    for (let guard = 0; guard < 16 && idx < text.length; guard++) {
        if (text[idx] === '(') {
            const close = findMatchingCloseDelimiter(text, idx, '(', ')')
            if (close < 0) {
                return false
            }
            idx = skipWhitespaceAndContinuationsForward(text, close + 1)
            continue
        }
        if (text[idx] === '{') {
            const close = findMatchingCloseDelimiter(text, idx, '{', '}')
            if (close < 0) {
                return false
            }
            idx = skipWhitespaceAndContinuationsForward(text, close + 1)
            continue
        }
        if (text[idx] === '.' && !text.startsWith('...', idx)) {
            let j = skipWhitespaceAndContinuationsForward(text, idx + 1)
            if (j < text.length && text[j] === '(') {
                const close = findMatchingCloseDelimiter(text, j, '(', ')')
                if (close < 0) {
                    return false
                }
                idx = skipWhitespaceAndContinuationsForward(text, close + 1)
                continue
            }
            if (j < text.length && IDENT_START_RE.test(text[j])) {
                while (j < text.length && IDENT_CONT_RE.test(text[j])) {
                    j++
                }
                idx = skipWhitespaceAndContinuationsForward(text, j)
                continue
            }
        }
        break
    }
    return idx < text.length && text[idx] === '=' && text[idx + 1] !== '='
}

/**
 * Checks whether an identifier sits on a MATLAB `import ...` statement line.
 */
function isInsideImportStatement (sourceIndex: SourceIndex, pos: Position): boolean {
    const lineStart = sourceIndex.positionToOffset(Position.create(pos.line, 0))
    const targetOffset = sourceIndex.positionToOffset(pos)
    const prefix = sourceIndex.text.slice(lineStart, targetOffset)
    return /(?:^|[;,]\s*)import\b/.test(prefix.trimStart())
}

/**
 * Inspects whether a dotted member chain like `obj.method@SuperClass` is followed by `@SuperClass`.
 */
function hasExplicitSuperclassSuffix (sourceIndex: SourceIndex, endPos: Position): { superClassName: string, superEndOffset: number } | null {
    const text = sourceIndex.text
    const ws = skipHorizontalWhitespaceAndContinuations(text, sourceIndex.positionToOffset(endPos))
    if (ws.unterminatedContinuation || text[ws.offset] !== '@') {
        return null
    }
    let idx = skipWhitespaceAndContinuationsForward(text, ws.offset + 1)
    if (idx >= text.length || !IDENT_START_RE.test(text[idx])) {
        return null
    }
    const start = idx
    while (idx < text.length) {
        while (idx < text.length && IDENT_CONT_RE.test(text[idx])) {
            idx++
        }
        if (idx + 1 < text.length && text[idx] === '.' && IDENT_START_RE.test(text[idx + 1])) {
            idx++
            continue
        }
        break
    }
    return { superClassName: text.slice(start, idx), superEndOffset: idx }
}

/**
 * Computes sets of:
 * - `handleTaintedVars`: variables that may hold a function handle (assigned `@...` / `str2func(...)`,
 *   or typed `function_handle` in an `arguments` block)
 * - `handleTaintedFields`: `var.field` paths assigned a function handle
 * - `knownStructVars`: variables provably used as structs (`struct(...)`, dotted field write `v.f = ...`,
 *   `isstruct(v)`, `isfield(v, ...)`, `rmfield(v, ...)`, or typed `struct` in `arguments`)
 */
function analyzeCallerVariableProvenance (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    isOwnedRange: (r: Range) => boolean,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[] = []
): {
        handleTaintedVars: Set<string>
        handleTaintedFields: Set<string>
        knownStructVars: Set<string>
        guardedStructVarRanges: Map<string, Range[]>
    } {
    const handleTaintedVars = new Set<string>()
    const handleTaintedFields = new Set<string>()
    const knownStructVars = new Set<string>()
    const guardedStructVarRanges = new Map<string, Range[]>()

    if (sourceIndex == null) {
        return { handleTaintedVars, handleTaintedFields, knownStructVars, guardedStructVarRanges }
    }

    const text = sourceIndex.text
    const explicitStructVars = new Set<string>()

    // 1. Check arguments block explicit types (`function_handle`, `struct`)
    if (scope instanceof MatlabFunctionScopeInfo && scope.argumentsBlocks.length > 0) {
        const argTypes = parseArgumentsBlockTypes(sourceIndex, scope)
        for (const [varName, typeName] of argTypes.entries()) {
            const lower = typeName.toLowerCase()
            if (lower === 'function_handle') {
                handleTaintedVars.add(varName)
            } else if (lower === 'struct') {
                explicitStructVars.add(varName)
                knownStructVars.add(varName)
            }
        }
    }

    // 1b. Inherit unshadowed function-handle provenance from enclosing parent function scopes (nested shared vars)
    const shadowedByCloserScope = new Set<string>()
    const markNonSharedDecls = (fnScope: MatlabFunctionScopeInfo): void => {
        for (const arg of fnScope.inputArgs.keys()) shadowedByCloserScope.add(arg)
        for (const arg of fnScope.outputArgs.keys()) shadowedByCloserScope.add(arg)
        for (const glob of fnScope.globals.keys()) shadowedByCloserScope.add(glob)
        for (const pers of parsePersistentDeclarations(sourceIndex, fnScope).keys()) shadowedByCloserScope.add(pers)
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        markNonSharedDecls(scope)
    }
    for (let i = parentFunctionScopes.length - 1; i >= 0; i--) {
        const parentFn = parentFunctionScopes[i]
        if (parentFn.argumentsBlocks.length > 0) {
            const parentArgTypes = parseArgumentsBlockTypes(sourceIndex, parentFn)
            for (const [varName, typeName] of parentArgTypes.entries()) {
                if (!shadowedByCloserScope.has(varName) && typeName.toLowerCase() === 'function_handle') {
                    handleTaintedVars.add(varName)
                }
            }
        }
        for (const [varName, varInfo] of parentFn.variables.entries()) {
            if (shadowedByCloserScope.has(varName)) {
                continue
            }
            for (const def of varInfo.definitions) {
                const endOffset = sourceIndex.positionToOffset(def.range.end)
                const eqIdx = skipWhitespaceAndContinuationsForward(text, endOffset)
                if (eqIdx < text.length && text[eqIdx] === '=' && text[eqIdx + 1] !== '=') {
                    const rhsStart = skipWhitespaceAndContinuationsForward(text, eqIdx + 1)
                    if (rhsStart < text.length) {
                        const rhsHead = text.slice(rhsStart, Math.min(text.length, rhsStart + 32))
                        if (rhsHead.startsWith('@') || /^str2func\b/.test(rhsHead)) {
                            if (def.components.length === 1) {
                                handleTaintedVars.add(varName)
                            } else {
                                handleTaintedFields.add(def.components.map(c => c.name).join('.'))
                            }
                        }
                    }
                }
            }
        }
        markNonSharedDecls(parentFn)
    }

    const persistentVars = scope instanceof MatlabFunctionScopeInfo
        ? parsePersistentDeclarations(sourceIndex, scope)
        : new Set<string>()
    const hasScopeEvalTaint = Array.from(SCOPE_TAINT_BUILTINS).some(
        name => scope.functionOrUnboundReferences.has(name)
    ) || scope.functionOrUnboundReferences.has('load')
    const isExternallyBoundVar = (varName: string): boolean => {
        if (scope.globals.has(varName) || persistentVars.has(varName)) {
            return true
        }
        if (scope instanceof MatlabFunctionScopeInfo && (scope.inputArgs.has(varName) || scope.outputArgs.has(varName))) {
            return true
        }
        for (const parentFn of parentFunctionScopes) {
            if (
                parentFn.variables.has(varName) ||
                parentFn.globals.has(varName) ||
                parentFn.inputArgs.has(varName) ||
                parentFn.outputArgs.has(varName) ||
                parsePersistentDeclarations(sourceIndex, parentFn).has(varName)
            ) {
                return true
            }
        }
        return false
    }

    // 2. Inspect variable definitions inside caller's owned body
    for (const [varName, varInfo] of scope.variables.entries()) {
        let sawStructOrDottedDef = false
        let sawNonStructWholeDef = false
        for (const def of varInfo.definitions) {
            if (!isOwnedRange(def.range)) {
                continue
            }
            const endOffset = sourceIndex.positionToOffset(def.range.end)
            const eqIdx = skipWhitespaceAndContinuationsForward(text, endOffset)
            let isStructCtorAssign = false
            if (eqIdx < text.length && text[eqIdx] === '=' && text[eqIdx + 1] !== '=') {
                const rhsStart = skipWhitespaceAndContinuationsForward(text, eqIdx + 1)
                if (rhsStart < text.length) {
                    const rhsHead = text.slice(rhsStart, Math.min(text.length, rhsStart + 32))
                    if (rhsHead.startsWith('@') || /^str2func\b/.test(rhsHead)) {
                        if (def.components.length === 1) {
                            handleTaintedVars.add(varName)
                        } else {
                            handleTaintedFields.add(def.components.map(c => c.name).join('.'))
                        }
                    } else if (/^struct\s*\(/.test(rhsHead)) {
                        if (def.components.length === 1) {
                            isStructCtorAssign = true
                            sawStructOrDottedDef = true
                        }
                    }
                }
            }
            if (def.components.length >= 2) {
                // Dotted write like `cfg.channel = ...` can create a struct ONLY for uninitialized locals
                // (not inputs/globals/persistents/parent-captured vars or vars also assigned class objects).
                sawStructOrDottedDef = true
            } else if (!isStructCtorAssign) {
                sawNonStructWholeDef = true
            }
        }
        if (
            sawStructOrDottedDef &&
            !sawNonStructWholeDef &&
            !hasScopeEvalTaint &&
            !(scope instanceof MatlabFunctionScopeInfo && (hasScopeDynamicTaint(scope) || hasNestedMutationOfVar(scope, varName))) &&
            !isExternallyBoundVar(varName) &&
            !explicitStructVars.has(varName)
        ) {
            knownStructVars.add(varName)
        }
    }

    // 3. Check struct-introspection calls (`isfield(v, ...)`, `rmfield(v, ...)`, etc.):
    //    `isfield(v, ...)` returns false on non-struct objects without throwing, so restrict its
    //    struct provenance strictly to the positive `if`/`elseif` branch range (never the `else`
    //    branch or `||`/`== false` expressions) via `guardedStructVarRanges`.
    const hasAnyDynamicTaint = hasScopeEvalTaint || (scope instanceof MatlabFunctionScopeInfo && hasScopeDynamicTaint(scope))
    for (const fnName of STRUCT_PROVENANCE_FUNCTIONS) {
        const refInfo = scope.functionOrUnboundReferences.get(fnName)
        if (refInfo == null) {
            continue
        }
        for (const ref of refInfo.references) {
            if (!isOwnedRange(ref.range) || ref.components.length !== 1) {
                continue
            }
            const argVar = ref.firstArgIdName
            if (argVar == null || argVar.length === 0) {
                continue
            }
            if (hasAnyDynamicTaint || (scope instanceof MatlabFunctionScopeInfo && hasNestedMutationOfVar(scope, argVar))) {
                continue
            }
            if (fnName === 'isfield' && sourceIndex != null) {
                const lineText = sourceIndex.lineText(ref.range.start.line)
                const beforeCall = lineText.slice(0, ref.range.start.character)
                const afterCall = lineText.slice(ref.range.end.character)
                // Only accept unnegated positive `if`/`elseif` guards without `||`/`|` or `== false`/`== 0`
                if (
                    !/^\s*(?:if|elseif)\b/.test(beforeCall) ||
                    /~\s*$/.test(beforeCall) ||
                    /(?:\|\||\||==\s*(?:false|0)\b)/.test(beforeCall) ||
                    /(?:\|\||\||==\s*(?:false|0)\b)/.test(afterCall)
                ) {
                    continue
                }
                const branchRanges: Range[] = []
                for (const block of codeInfo.conditionalBlocks) {
                    if (block.startKeywordRange.start.line === ref.range.start.line) {
                        const branchEnd = block.middleKeywordRanges[0]?.start ?? block.endKeywordRange.start
                        branchRanges.push(Range.create(block.startKeywordRange.start, branchEnd))
                        continue
                    }
                    for (let m = 0; m < block.middleKeywordRanges.length; m++) {
                        if (block.middleKeywordRanges[m].start.line === ref.range.start.line) {
                            const branchEnd = block.middleKeywordRanges[m + 1]?.start ?? block.endKeywordRange.start
                            branchRanges.push(Range.create(block.middleKeywordRanges[m].start, branchEnd))
                        }
                    }
                }
                if (branchRanges.length === 0 && codeInfo.conditionalBlocks.length === 0) {
                    const scopeEndLine = scope instanceof MatlabFunctionScopeInfo
                        ? Math.min(sourceIndex.lineCount - 1, scope.range.end.line)
                        : sourceIndex.lineCount - 1
                    const startLine = ref.range.start.line
                    const headerStartCol = Math.max(0, lineText.search(/\S/))
                    let depth = 0
                    for (let l = startLine + 1; l <= scopeEndLine; l++) {
                        const stripped = sourceIndex.lineText(l).replace(/%.*$/, '').trim()
                        if (stripped.length === 0) continue
                        if (depth === 0 && /^(?:else|elseif|end)\b/.test(stripped)) {
                            branchRanges.push(Range.create(Position.create(startLine, headerStartCol), Position.create(l, 0)))
                            break
                        }
                        if (/^(?:if|for|parfor|while|switch|try|spmd|function|arguments)\b/.test(stripped) && !/\bend\s*;?$/.test(stripped)) {
                            depth++
                        } else if (/^end\b/.test(stripped) && depth > 0) {
                            depth--
                        }
                    }
                }
                if (branchRanges.length === 0) {
                    continue
                }
                const varDefInBranch = (branchRange: Range): boolean => {
                    const vInfo = scope.variables.get(argVar)
                    return vInfo?.definitions.some(d => d.components.length === 1 && rangeContains(branchRange, d.range)) === true
                }
                for (const branchRange of branchRanges) {
                    if (!varDefInBranch(branchRange)) {
                        const list = guardedStructVarRanges.get(argVar) ?? []
                        list.push(branchRange)
                        guardedStructVarRanges.set(argVar, list)
                    }
                }
                continue
            }
            const argVarInfo = scope.variables.get(argVar)
            const hasWholeReassign = argVarInfo?.definitions.some(d => d.components.length === 1 && isOwnedRange(d.range)) === true
            if (
                !hasWholeReassign &&
                !isPositionInsideAnyConditional(ref.range.start, codeInfo.conditionalBlocks)
            ) {
                knownStructVars.add(argVar)
            }
        }
    }

    return { handleTaintedVars, handleTaintedFields, knownStructVars, guardedStructVarRanges }
}

interface ArgumentsExtractedCall {
    readonly dottedName: string
    readonly range: Range
    readonly expression: string
    readonly edgeKind: 'arguments_validator' | 'direct_call' | 'function_handle'
}

/**
 * Extracts validator calls (`{mustBePositive, mustBeMember(x, ...)}`) and default-value calls /
 * handles (`x = iqScenarioConfig()`, `fn = @defaultFn`) from MATLAB `arguments` blocks.
 */
function extractArgumentsBlockCalls (
    scope: MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): ArgumentsExtractedCall[] {
    if (sourceIndex == null || scope.argumentsBlocks.length === 0) {
        return []
    }
    const results: ArgumentsExtractedCall[] = []
    const text = sourceIndex.text

    const scanExprForCalls = (exprStart: number, exprEnd: number): void => {
        let i = exprStart
        while (i < exprEnd) {
            const ch = text[i]
            if (ch === '%') {
                const nl = text.indexOf('\n', i)
                if (nl < 0 || nl >= exprEnd) {
                    break
                }
                i = nl + 1
                continue
            }
            if (ch === '"') {
                i = Math.min(exprEnd, skipDoubleQuotedString(text, i))
                continue
            }
            if (ch === '\'' && !isTransposeQuote(text, i)) {
                i = Math.min(exprEnd, skipSingleQuotedCharVector(text, i))
                continue
            }
            // Named function handle `@foo` / `@pkg.foo`
            if (ch === '@') {
                const afterAt = skipWhitespaceAndContinuationsForward(text, i + 1, exprEnd)
                if (afterAt < exprEnd && IDENT_START_RE.test(text[afterAt])) {
                    let j = afterAt
                    while (j < exprEnd) {
                        while (j < exprEnd && IDENT_CONT_RE.test(text[j])) {
                            j++
                        }
                        if (j + 1 < exprEnd && text[j] === '.' && IDENT_START_RE.test(text[j + 1])) {
                            j++
                            continue
                        }
                        break
                    }
                    const dotted = text.slice(afterAt, j)
                    if (!MATLAB_CONTROL_KEYWORDS.has(dotted)) {
                        results.push({
                            dottedName: dotted,
                            range: sourceIndex.rangeFromOffsets(i, j),
                            expression: text.slice(i, j),
                            edgeKind: 'function_handle'
                        })
                    }
                    i = j
                    continue
                }
                i++
                continue
            }
            // Functional call `foo(...)` or `pkg.foo(...)`
            if (IDENT_START_RE.test(ch)) {
                const prev = i > exprStart ? text[i - 1] : ''
                if (IDENT_CONT_RE.test(prev) || prev === '.') {
                    i++
                    continue
                }
                let j = i
                while (j < exprEnd) {
                    while (j < exprEnd && IDENT_CONT_RE.test(text[j])) {
                        j++
                    }
                    if (j + 1 < exprEnd && text[j] === '.' && IDENT_START_RE.test(text[j + 1])) {
                        j++
                        continue
                    }
                    break
                }
                const dotted = text.slice(i, j)
                const afterName = skipWhitespaceAndContinuationsForward(text, j, exprEnd)
                if (afterName < exprEnd && text[afterName] === '(' && !MATLAB_CONTROL_KEYWORDS.has(dotted)) {
                    const closeParen = findMatchingCloseDelimiter(text, afterName, '(', ')', exprEnd)
                    const callEnd = closeParen >= 0 ? closeParen + 1 : afterName + 1
                    results.push({
                        dottedName: dotted,
                        range: sourceIndex.rangeFromOffsets(i, callEnd),
                        expression: text.slice(i, callEnd),
                        edgeKind: 'direct_call'
                    })
                    // Also scan arguments inside `(...)` for nested calls/handles
                    if (closeParen > afterName + 1) {
                        scanExprForCalls(afterName + 1, closeParen)
                    }
                    i = callEnd
                    continue
                }
                i = j
                continue
            }
            i++
        }
    }

    for (const block of scope.argumentsBlocks) {
        const blockStart = sourceIndex.positionToOffset(block.start)
        const blockEnd = sourceIndex.positionToOffset(block.end)
        // Advance past opening `arguments` keyword and optional `(...)` attribute list
        // so single-line `arguments; x (1,1) {validator} = makeDefault(); end` blocks are scanned.
        let cursor = blockStart
        while (cursor < blockEnd && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r' || text[cursor] === '\n')) {
            cursor++
        }
        if (text.slice(cursor, cursor + 9) === 'arguments' && (cursor + 9 >= blockEnd || !IDENT_CONT_RE.test(text[cursor + 9]))) {
            cursor += 9
        }
        const skipHeaderWsAndCont = (pos: number): number => {
            let p = pos
            while (p < blockEnd) {
                if (text[p] === ' ' || text[p] === '\t') {
                    p++
                } else if (text.startsWith('...', p)) {
                    const nl = text.indexOf('\n', p + 3)
                    p = nl < 0 ? blockEnd : nl + 1
                } else {
                    break
                }
            }
            return p
        }
        cursor = skipHeaderWsAndCont(cursor)
        if (cursor < blockEnd && text[cursor] === '(') {
            let depth = 0
            while (cursor < blockEnd) {
                if (text[cursor] === '(') {
                    depth++
                } else if (text[cursor] === ')') {
                    depth--
                    if (depth === 0) {
                        cursor++
                        break
                    }
                }
                cursor++
            }
            cursor = skipHeaderWsAndCont(cursor)
        }
        if (cursor < blockEnd && (text[cursor] === ';' || text[cursor] === ',')) {
            cursor++
        } else if (cursor < blockEnd && text[cursor] === '%') {
            const nl = text.indexOf('\n', cursor)
            cursor = nl < 0 ? blockEnd : nl + 1
        }
        // Trim trailing `end` keyword of the arguments block so single-line blocks terminate cleanly
        let effectiveBlockEnd = blockEnd
        while (effectiveBlockEnd > cursor && (text[effectiveBlockEnd - 1] === ' ' || text[effectiveBlockEnd - 1] === '\t' || text[effectiveBlockEnd - 1] === '\r' || text[effectiveBlockEnd - 1] === '\n' || text[effectiveBlockEnd - 1] === ';')) {
            effectiveBlockEnd--
        }
        if (
            effectiveBlockEnd - 3 >= cursor &&
            text.slice(effectiveBlockEnd - 3, effectiveBlockEnd) === 'end' &&
            (effectiveBlockEnd - 4 < cursor || !IDENT_CONT_RE.test(text[effectiveBlockEnd - 4]))
        ) {
            effectiveBlockEnd -= 3
        }
        while (cursor < effectiveBlockEnd) {
            // Collect one logical statement (joining `...` continuations, stopping at `\n` or `;`)
            let stmtStart = cursor
            while (stmtStart < effectiveBlockEnd && (text[stmtStart] === ' ' || text[stmtStart] === '\t' || text[stmtStart] === '\r' || text[stmtStart] === '\n')) {
                stmtStart++
            }
            if (stmtStart >= effectiveBlockEnd) {
                break
            }
            if (text[stmtStart] === '%') {
                const nl = text.indexOf('\n', stmtStart)
                cursor = nl < 0 ? effectiveBlockEnd : nl + 1
                continue
            }
            let stmtEnd = stmtStart
            let braceDepth = 0
            let parenDepth = 0
            let bracketDepth = 0
            while (stmtEnd < effectiveBlockEnd) {
                const ch = text[stmtEnd]
                if (ch === '"') {
                    stmtEnd = Math.min(effectiveBlockEnd, skipDoubleQuotedString(text, stmtEnd))
                    continue
                }
                if (ch === '\'' && !isTransposeQuote(text, stmtEnd)) {
                    stmtEnd = Math.min(effectiveBlockEnd, skipSingleQuotedCharVector(text, stmtEnd))
                    continue
                }
                if (text.startsWith('...', stmtEnd)) {
                    const nl = text.indexOf('\n', stmtEnd + 3)
                    stmtEnd = nl < 0 ? effectiveBlockEnd : Math.min(effectiveBlockEnd, nl + 1)
                    continue
                }
                if (ch === '%') {
                    const nl = text.indexOf('\n', stmtEnd)
                    stmtEnd = nl < 0 ? effectiveBlockEnd : Math.min(effectiveBlockEnd, nl)
                    break
                }
                if (ch === '{') braceDepth++
                else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
                else if (ch === '(') parenDepth++
                else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
                else if (ch === '[') bracketDepth++
                else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
                else if ((ch === '\n' || ch === ';') && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
                    break
                }
                stmtEnd++
            }
            cursor = stmtEnd < blockEnd ? stmtEnd + 1 : blockEnd

            const trimmed = text.slice(stmtStart, stmtEnd).trim()
            if (trimmed.length === 0 || /^end\b/.test(trimmed)) {
                continue
            }

            // Inside one argument declaration statement, find top-level `{ ... }` validators and `= defaultExpr`
            let p = stmtStart
            let dParen = 0
            let dBracket = 0
            let eqOffset = -1
            let braceOpen = -1
            let braceClose = -1

            while (p < stmtEnd) {
                const ch = text[p]
                if (ch === '"') {
                    p = Math.min(stmtEnd, skipDoubleQuotedString(text, p))
                    continue
                }
                if (ch === '\'' && !isTransposeQuote(text, p)) {
                    p = Math.min(stmtEnd, skipSingleQuotedCharVector(text, p))
                    continue
                }
                if (ch === '(') dParen++
                else if (ch === ')') dParen = Math.max(0, dParen - 1)
                else if (ch === '[') dBracket++
                else if (ch === ']') dBracket = Math.max(0, dBracket - 1)
                else if (ch === '{' && dParen === 0 && dBracket === 0 && braceOpen < 0 && eqOffset < 0) {
                    const close = findMatchingCloseDelimiter(text, p, '{', '}', stmtEnd)
                    if (close > p) {
                        braceOpen = p
                        braceClose = close
                        p = close + 1
                        continue
                    }
                } else if (ch === '=' && text[p + 1] !== '=' && dParen === 0 && dBracket === 0) {
                    eqOffset = p
                    break
                }
                p++
            }

            // Parse comma-separated validators inside `{ ... }`
            if (braceOpen >= 0 && braceClose > braceOpen) {
                let itemStart = braceOpen + 1
                let vParen = 0
                let vBracket = 0
                let vBrace = 0
                let vInS = false
                let vInD = false
                const emitValidatorItem = (rawStart: number, rawEnd: number): void => {
                    let s = skipWhitespaceAndContinuationsForward(text, rawStart, rawEnd)
                    while (s < rawEnd && (text[s] === '\r' || text[s] === '\n')) {
                        s++
                    }
                    if (s >= rawEnd || !IDENT_START_RE.test(text[s])) {
                        return
                    }
                    let j = s
                    while (j < rawEnd) {
                        while (j < rawEnd && IDENT_CONT_RE.test(text[j])) {
                            j++
                        }
                        if (j + 1 < rawEnd && text[j] === '.' && IDENT_START_RE.test(text[j + 1])) {
                            j++
                            continue
                        }
                        break
                    }
                    const dotted = text.slice(s, j)
                    if (dotted.length === 0 || MATLAB_CONTROL_KEYWORDS.has(dotted)) {
                        return
                    }
                    let itemEndTrim = rawEnd
                    while (itemEndTrim > j && /\s/.test(text[itemEndTrim - 1])) {
                        itemEndTrim--
                    }
                    results.push({
                        dottedName: dotted,
                        range: sourceIndex.rangeFromOffsets(s, itemEndTrim),
                        expression: text.slice(s, itemEndTrim),
                        edgeKind: 'arguments_validator'
                    })
                    // Scan inside validator call arguments (e.g., `mustBeMember(x, validList())`)
                    const afterName = skipWhitespaceAndContinuationsForward(text, j, itemEndTrim)
                    if (afterName < itemEndTrim && text[afterName] === '(') {
                        const closeP = findMatchingCloseDelimiter(text, afterName, '(', ')', itemEndTrim)
                        if (closeP > afterName + 1) {
                            scanExprForCalls(afterName + 1, closeP)
                        }
                    }
                }

                for (let k = braceOpen + 1; k <= braceClose; k++) {
                    if (k === braceClose) {
                        emitValidatorItem(itemStart, braceClose)
                        break
                    }
                    const ch = text[k]
                    if (vInD) {
                        if (ch === '"') {
                            if (k + 1 < braceClose && text[k + 1] === '"') k++
                            else vInD = false
                        }
                        continue
                    }
                    if (vInS) {
                        if (ch === '\'') {
                            if (k + 1 < braceClose && text[k + 1] === '\'') k++
                            else vInS = false
                        }
                        continue
                    }
                    if (ch === '"') { vInD = true; continue }
                    if (ch === '\'') {
                        const prev = k > braceOpen + 1 ? text[k - 1] : ''
                        if (!/[A-Za-z0-9_)\]}'.]/.test(prev)) vInS = true
                        continue
                    }
                    if (ch === '(') vParen++
                    else if (ch === ')') vParen = Math.max(0, vParen - 1)
                    else if (ch === '[') vBracket++
                    else if (ch === ']') vBracket = Math.max(0, vBracket - 1)
                    else if (ch === '{') vBrace++
                    else if (ch === '}') vBrace = Math.max(0, vBrace - 1)
                    else if (ch === ',' && vParen === 0 && vBracket === 0 && vBrace === 0) {
                        emitValidatorItem(itemStart, k)
                        itemStart = k + 1
                    }
                }
            }

            // Scan default expression after `=`
            if (eqOffset >= 0 && eqOffset + 1 < stmtEnd) {
                scanExprForCalls(eqOffset + 1, stmtEnd)
            }
        }
    }

    return results
}

// ============================================================================
// Workspace Target Classification Helper
// ============================================================================

interface ClassifiedLocalDeclaration {
    readonly isCallable: boolean
    readonly uri: string
    readonly qualifiedName: string
    readonly kind: OutgoingCallTargetKind
    readonly isVirtualEligible: boolean
}

interface VerifiedTarget {
    readonly kind: 'verified'
    readonly entityId: string
    readonly targetKind: Exclude<OutgoingCallTargetKind, 'unknown'>
    readonly isVirtualEligible: boolean
}

type LocalTargetResolution =
    | { readonly kind: 'non_callable' }
    | { readonly kind: 'unverified', readonly reason: string }
    | VerifiedTarget

function isClassSealed (classdefInfo: MatlabClassdefInfo, sourceIndex: SourceIndex | null): boolean {
    if (sourceIndex == null) {
        return false
    }
    return parseClassdefAttributes(sourceIndex, classdefInfo.range).isEffectivelySealed === true
}

const CALLABLE_SYMBOL_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Function,
    SymbolKind.Method,
    SymbolKind.Constructor,
    SymbolKind.Class
])

function isZeroEmptyRange (r: Range): boolean {
    return r.start.line === 0 && r.start.character === 0 && r.end.line === 0 && r.end.character === 0
}

function classifyLocalDeclaration (
    ref: KeyedReference,
    entry: Readonly<FileIndexEntry> | undefined,
    trackedView: TrackedFileInfoView
): ClassifiedLocalDeclaration {
    const canonicalUri = ref.location.uri
    const selectionRange = ref.location.range
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    const fallbackStem = buildFileStem(canonicalUri)

    if (entry == null || codeInfo == null) {
        return {
            isCallable: true,
            uri: canonicalUri,
            qualifiedName: fallbackStem,
            kind: 'unknown',
            isVirtualEligible: false
        }
    }

    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo

    // 0. Proven plain script target at file-level (0,0)-(0,0) checked BEFORE global variable defs
    //    so a variable assigned at column 0 (`x = 1;`) never shadows the script file itself.
    if (isScriptEntry(entry) && isZeroEmptyRange(selectionRange)) {
        return {
            isCallable: true,
            uri: canonicalUri,
            qualifiedName: buildQualifiedTopLevelName(codeInfo, fallbackStem),
            kind: 'script',
            isVirtualEligible: false
        }
    }

    // 1. Classdef declaration itself (constructor call / class target)
    if (classdefInfo != null && isPositionWithinRange(selectionRange.start, classdefInfo.declarationNameId.range)) {
        const name = classdefInfo.declarationNameId.name
        return {
            isCallable: true,
            uri: canonicalUri,
            qualifiedName: buildQualifiedTopLevelName(codeInfo, name),
            kind: 'class',
            isVirtualEligible: false
        }
    }

    // 2. Non-callable class members (properties, enums, events)
    if (classScope != null && classdefInfo != null) {
        for (const prop of classScope.properties.values()) {
            if (isPositionWithinRange(selectionRange.start, prop.range)) {
                return {
                    isCallable: false,
                    uri: canonicalUri,
                    qualifiedName: `${buildQualifiedTopLevelName(codeInfo, classdefInfo.declarationNameId.name)}.${prop.name}`,
                    kind: 'unknown',
                    isVirtualEligible: false
                }
            }
        }
        for (const enumMem of classScope.enumerations.values()) {
            if (isPositionWithinRange(selectionRange.start, enumMem.range)) {
                return {
                    isCallable: false,
                    uri: canonicalUri,
                    qualifiedName: `${buildQualifiedTopLevelName(codeInfo, classdefInfo.declarationNameId.name)}.${enumMem.name}`,
                    kind: 'unknown',
                    isVirtualEligible: false
                }
            }
        }
        if (classdefInfo.eventsBlocks.length > 0) {
            for (const { leaf: { symbol: ev } } of trackedView.getPhysicalFile(canonicalUri)?.symbols ?? []) {
                if (ev.kind === SymbolKind.Event && isPositionWithinRange(selectionRange.start, ev.range)) {
                    return {
                        isCallable: false,
                        uri: canonicalUri,
                        qualifiedName: `${buildQualifiedTopLevelName(codeInfo, classdefInfo.declarationNameId.name)}.${ev.name}`,
                        kind: 'unknown',
                        isVirtualEligible: false
                    }
                }
            }
        }
    }

    // 3. Function / method / nested function / prototype declaration
    const matchFunctionRecursive = (
        fnScope: MatlabFunctionScopeInfo,
        parents: readonly MatlabFunctionScopeInfo[]
    ): ClassifiedLocalDeclaration | null => {
        if (isPositionWithinRange(selectionRange.start, fnScope.declarationNameId.range)) {
            const fnInfo = fnScope.functionInfo
            let kind: OutgoingCallTargetKind
            let isVirtualEligible = false
            if (fnInfo.isConstructor) {
                kind = 'constructor'
            } else if (fnInfo.isMethod) {
                kind = fnInfo.isStaticMethod ? 'static_method' : 'method'
                if (!fnInfo.isStaticMethod) {
                    const ownerClass: MatlabClassInfo | undefined = codeInfo.globalScopeInfo.classScope ?? codeInfo.associatedClassInfo
                    const ownerClassdef = ownerClass?.classdefInfo
                    const ownerUri = ownerClassdef?.parentScope.codeInfo.uri
                    const ownerSource = ownerUri != null ? trackedView.getPhysicalFile(ownerUri)?.sourceIndex ?? null : null
                    const sealedClass = ownerClassdef != null && isClassSealed(ownerClassdef, ownerSource)
                    let memberPos: Position | null = null
                    if (fnInfo.prototypeDeclaration != null) {
                        memberPos = fnInfo.prototypeDeclaration.range.start
                    } else if (ownerClassdef != null && fnScope.parentScope === ownerClassdef) {
                        memberPos = fnScope.range.start
                    }
                    const attrs = ownerClassdef != null && memberPos != null
                        ? classifyMethodAttributes(ownerSource, ownerClassdef, memberPos)
                        : null
                    const isPrivate = attrs?.accessLevel === 'private'
                    const isSealedMethod = attrs?.isSealed === true
                    const isStaticAttr = attrs?.isStatic === true
                    isVirtualEligible = !sealedClass && !isPrivate && !isSealedMethod && !isStaticAttr
                }
            } else if (parents.length > 0) {
                kind = 'nested_function'
            } else if (fnInfo.isPublic) {
                kind = isInPrivateFolder(canonicalUri) ? 'private_function' : 'function'
            } else {
                kind = 'local_function'
            }
            return {
                isCallable: true,
                uri: canonicalUri,
                qualifiedName: buildCallerQualifiedName(codeInfo, fnScope, parents),
                kind,
                isVirtualEligible
            }
        }
        for (const child of fnScope.functionScopes.values()) {
            if (child.functionScopeInfo != null) {
                const hit = matchFunctionRecursive(child.functionScopeInfo, [...parents, fnScope])
                if (hit != null) {
                    return hit
                }
            }
        }
        return null
    }

    if (classScope != null) {
        for (const methodInfo of classScope.functionScopes.values()) {
            if (methodInfo.functionScopeInfo != null && canonicalFileKey(getScopeUri(methodInfo.functionScopeInfo)) === ref.fileKey) {
                const hit = matchFunctionRecursive(methodInfo.functionScopeInfo, [])
                if (hit != null) {
                    return hit
                }
            }
            const proto = methodInfo.prototypeDeclaration
            if (proto != null && canonicalFileKey(proto.uri) === ref.fileKey && isPositionWithinRange(selectionRange.start, proto.declarationNameId.range)) {
                const name = proto.declarationNameId.name
                const clsName = classdefInfo?.declarationNameId.name ?? fallbackStem
                const sourceIndex = trackedView.getPhysicalFile(canonicalUri)?.sourceIndex ?? null
                const attrs = classdefInfo != null ? classifyMethodAttributes(sourceIndex, classdefInfo, proto.range.start) : null
                const isStatic = methodInfo.isStaticMethod || attrs?.isStatic === true
                const sealedClass = classdefInfo != null && isClassSealed(classdefInfo, sourceIndex)
                return {
                    isCallable: true,
                    uri: canonicalUri,
                    qualifiedName: `${buildQualifiedTopLevelName(codeInfo, clsName)}.${name}`,
                    kind: isStatic ? 'static_method' : 'method',
                    isVirtualEligible: !isStatic && !sealedClass && attrs?.accessLevel !== 'private' && attrs?.isSealed !== true
                }
            }
        }
    }

    for (const fnInfo of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fnInfo.functionScopeInfo != null) {
            const hit = matchFunctionRecursive(fnInfo.functionScopeInfo, [])
            if (hit != null) {
                return hit
            }
        }
    }

    // 4. Local variable definition (non-callable)
    for (const [varName, varInfo] of codeInfo.globalScopeInfo.variables.entries()) {
        for (const def of varInfo.definitions) {
            if (isPositionWithinRange(selectionRange.start, def.range)) {
                return {
                    isCallable: false,
                    uri: canonicalUri,
                    qualifiedName: varName,
                    kind: 'unknown',
                    isVirtualEligible: false
                }
            }
        }
    }
    const isLocalVarInFn = (fnScope: MatlabFunctionScopeInfo): boolean => {
        for (const varInfo of fnScope.variables.values()) {
            for (const def of varInfo.definitions) {
                if (isPositionWithinRange(selectionRange.start, def.range)) {
                    return true
                }
            }
        }
        for (const child of fnScope.functionScopes.values()) {
            if (child.functionScopeInfo != null && isLocalVarInFn(child.functionScopeInfo)) {
                return true
            }
        }
        return false
    }
    for (const fnInfo of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fnInfo.functionScopeInfo != null && isLocalVarInFn(fnInfo.functionScopeInfo)) {
            return {
                isCallable: false,
                uri: canonicalUri,
                qualifiedName: fallbackStem,
                kind: 'unknown',
                isVirtualEligible: false
            }
        }
    }
    if (classScope != null) {
        for (const methodInfo of classScope.functionScopes.values()) {
            if (
                methodInfo.functionScopeInfo != null &&
                methodInfo.functionScopeInfo.parentScope instanceof MatlabClassdefInfo &&
                isLocalVarInFn(methodInfo.functionScopeInfo)
            ) {
                return {
                    isCallable: false,
                    uri: canonicalUri,
                    qualifiedName: fallbackStem,
                    kind: 'unknown',
                    isVirtualEligible: false
                }
            }
        }
    }

    return {
        isCallable: true,
        uri: canonicalUri,
        qualifiedName: buildQualifiedTopLevelName(codeInfo, fallbackStem),
        kind: 'unknown',
        isVirtualEligible: false
    }
}

// ============================================================================
// Main Outgoing Calls Analysis Engine (Depth-1)
// ============================================================================

export async function analyzeOutgoingCalls (
    attempt: PreparedOutgoingAttempt
): Promise<AnalyzedCalls> {
    const { caller, session, trackedView, runResolver, getSynchronizedWorkingDirectory } = attempt
    const codeInfo = session.codeInfo
    const sourceIndex = session.sourceIndex
    const canonicalUri = session.canonicalUri
    const callerScope = caller.scope

    const builder = new NavigationFileBuilder()
    const verifiedTargetByDeclaration = new Map<string, VerifiedTarget>()
    const entityLabelById = new Map<string, string>()

    const registerEntity = (
        spec: NavigationEntitySpec,
        entry: Readonly<FileIndexEntry> | undefined,
        label?: string
    ): string | null => {
        const source = builder.pinSource(spec.uri, entry)
        const id = source != null ? builder.addEntity(spec, source) : null
        if (id != null && !entityLabelById.has(id)) {
            entityLabelById.set(id, label ?? ('qualifiedName' in spec && spec.qualifiedName != null ? spec.qualifiedName : spec.namePath))
        }
        return id
    }

    const resolveLocalTarget = (location: Location): LocalTargetResolution => {
        const ref = keyReference(location)
        const targetEntry = trackedView.getEntryByCanonicalKey(ref.fileKey)
        const cached = verifiedTargetByDeclaration.get(ref.key)
        if (cached != null) {
            return cached
        }

        const classified = classifyLocalDeclaration(ref, targetEntry, trackedView)
        if (!classified.isCallable) {
            return { kind: 'non_callable' }
        }

        const verificationReason = `Local target "${classified.qualifiedName}" in "${classified.uri}" could not be verified as a callable symbol or script.`
        if (classified.kind === 'unknown') {
            return { kind: 'unverified', reason: verificationReason }
        }

        let spec: NavigationEntitySpec | null = null
        if (classified.kind === 'script') {
            spec = trackedView.getPhysicalFile(classified.uri)?.fileEntity ?? null
        } else {
            const exact = materializeExactSymbolEntityForLocation(ref.location, trackedView.getPhysicalFile(classified.uri), {
                expectedKinds: CALLABLE_SYMBOL_KINDS,
                allowSection: false
            })
            if (exact != null && exact.entityKind === 'symbol') {
                spec = exact
            }
        }
        if (spec == null) {
            return { kind: 'unverified', reason: verificationReason }
        }

        const entityId = registerEntity(spec, targetEntry, classified.qualifiedName)
        if (entityId == null) {
            return {
                kind: 'unverified',
                reason: `Local target "${classified.qualifiedName}" in "${classified.uri}" lacks committed source evidence.`
            }
        }

        const verified: VerifiedTarget = {
            kind: 'verified',
            entityId,
            targetKind: classified.kind,
            isVirtualEligible: classified.isVirtualEligible
        }
        verifiedTargetByDeclaration.set(ref.key, verified)
        return verified
    }

    const callerId = registerEntity(caller.callerEntity, caller.callerEntry, caller.callerLabel)
    if (callerId == null) {
        throw new ResponseError(
            LSPErrorCodes.RequestFailed,
            `Selected caller "${caller.callerLabel}" lacks committed source evidence.`
        )
    }

    let prototypeId: string | undefined
    if (caller.prototypeEntity != null && caller.prototypeEntry != null) {
        const protoId = registerEntity(caller.prototypeEntity, caller.prototypeEntry)
        if (protoId == null) {
            throw new ResponseError(
                LSPErrorCodes.RequestFailed,
                `Linked method prototype for "${caller.callerLabel}" lacks committed source evidence.`
            )
        }
        if (protoId !== callerId) {
            prototypeId = protoId
        }
    }

    // Compute excluded child-function ranges and signature header boundary
    const excludedChildRanges: Range[] = []
    if (callerScope instanceof MatlabFunctionScopeInfo) {
        for (const child of callerScope.functionScopes.values()) {
            if (child.functionScopeInfo != null) {
                excludedChildRanges.push(child.functionScopeInfo.range)
            }
        }
    } else {
        for (const fnInfo of callerScope.functionScopes.values()) {
            if (fnInfo.functionScopeInfo != null) {
                excludedChildRanges.push(fnInfo.functionScopeInfo.range)
            }
        }
    }

    const headerEndOffset = callerScope instanceof MatlabFunctionScopeInfo && sourceIndex != null
        ? findFunctionHeaderEndOffset(sourceIndex, callerScope)
        : 0

    const isOwnedBodyRange = (r: Range): boolean => {
        if (callerScope instanceof MatlabFunctionScopeInfo && !rangeContains(callerScope.range, r)) {
            return false
        }
        if (sourceIndex != null && callerScope instanceof MatlabFunctionScopeInfo) {
            if (sourceIndex.positionToOffset(r.start) < headerEndOffset) {
                return false
            }
        }
        for (const childRange of excludedChildRanges) {
            if (rangeContains(childRange, r)) {
                return false
            }
        }
        return true
    }

    const isInArgumentsBlock = (r: Range): boolean => {
        if (!(callerScope instanceof MatlabFunctionScopeInfo)) {
            return false
        }
        return callerScope.argumentsBlocks.some(b => rangeContains(b, r))
    }

    const sitesCollector = new OutgoingCallSites(id => entityLabelById.get(id) ?? id)
    const pendingNotFoundBuiltins: Array<{
        bareName: string
        fromRange: Range
        expression: string
        edgeKind: OutgoingCallEdgeKind
        reason: string
    }> = []
    const handledStartKeys = new Set<string>()

    const recordResolvedSite = (
        range: Range,
        expression: string,
        edges: readonly ProvenCallEdge[]
    ): void => {
        sitesCollector.record({ range, expression, kind: 'resolved', edges })
    }

    const recordUnresolvedSite = (
        range: Range,
        expression: string,
        issue: OutgoingIssue,
        provenEdges: readonly ProvenCallEdge[] = []
    ): void => {
        sitesCollector.record({
            range,
            expression,
            kind: 'unresolved',
            ...issue,
            ...(provenEdges.length > 0 ? { provenEdges } : {})
        })
    }

    const materializeCandidates = (rawCandidates?: readonly DefinitionCandidateInfo[]): DefinitionCandidateV6[] => {
        return encodeDefinitionCandidates(rawCandidates ?? [], cand => {
            if (!session.isUriInWorkspace(cand.uri)) {
                return null
            }
            const candUri = toCanonicalFileUri(cand.uri)
            const candEntry = trackedView.getEntry(candUri)
            const file = trackedView.getPhysicalFile(candUri)
            let spec: NavigationEntitySpec | null = null
            if (candEntry != null && isScriptEntry(candEntry) && isZeroEmptyRange(cand.range)) {
                spec = file?.fileEntity ?? null
            } else {
                const exact = materializeExactSymbolEntityForLocation(
                    Location.create(candUri, cand.range),
                    file,
                    { expectedKinds: CALLABLE_SYMBOL_KINDS, allowSection: false }
                )
                if (exact != null && exact.entityKind === 'symbol') {
                    spec = exact
                }
            }
            return spec == null ? null : registerEntity(spec, candEntry, cand.label)
        })
    }

    const buildExternalEdge = (
        ext: ExternalTarget,
        edgeKind: OutgoingCallEdgeKind,
        viaInstanceDispatch: boolean
    ): ProvenCallEdge | null => {
        if (isNonCallableExternalKind(ext.kind)) {
            return null
        }
        const effectiveEdgeKind: OutgoingCallEdgeKind =
            edgeKind === 'direct_call' && ext.kind === 'class'
                ? 'constructor'
                : edgeKind
        const isVirtual = viaInstanceDispatch && edgeKind !== 'superclass_call' && ext.kind === 'method'
        return {
            kind: 'external',
            externalTarget: ext,
            edgeKind: effectiveEdgeKind,
            isVirtualDispatch: isVirtual
        }
    }

    const recordLocalCalls = (
        locations: readonly Location[],
        range: Range,
        expression: string,
        edgeKind: OutgoingCallEdgeKind,
        viaInstanceDispatch: boolean
    ): boolean => {
        const edges: ProvenCallEdge[] = []
        let unverifiedReason: string | undefined
        for (const location of locations) {
            const resolution = resolveLocalTarget(location)
            if (resolution.kind === 'non_callable') {
                continue
            }
            if (resolution.kind === 'unverified') {
                if (unverifiedReason == null) {
                    unverifiedReason = resolution.reason
                }
                continue
            }

            const effectiveEdgeKind: OutgoingCallEdgeKind =
                edgeKind === 'direct_call' && (resolution.targetKind === 'class' || resolution.targetKind === 'constructor')
                    ? 'constructor'
                    : edgeKind
            const isVirtual = viaInstanceDispatch && edgeKind !== 'superclass_call' && resolution.isVirtualEligible
            edges.push({
                kind: 'entity',
                entityId: resolution.entityId,
                targetKind: resolution.targetKind,
                edgeKind: effectiveEdgeKind,
                isVirtualDispatch: isVirtual
            })
        }

        if (unverifiedReason != null) {
            recordUnresolvedSite(
                range,
                expression,
                { issue: 'unverified_target', reason: unverifiedReason, candidates: [] },
                edges
            )
            return true
        }
        if (edges.length === 0) {
            return false
        }

        recordResolvedSite(range, expression, edges)
        return true
    }

    const recordResolutionOutcome = (
        res: DefinitionWithStatusResult,
        fromRange: Range,
        expression: string,
        edgeKind: OutgoingCallEdgeKind,
        viaInstanceDispatch: boolean
    ): void => {
        if (res.status === 'resolved') {
            recordLocalCalls(res.locations, fromRange, expression, edgeKind, viaInstanceDispatch)
            return
        }
        if (res.status === 'external') {
            if (res.externalTarget == null) {
                recordUnresolvedSite(
                    fromRange,
                    expression,
                    {
                        issue: 'unverified_target',
                        reason: res.reason ?? `External call target "${expression}" lacked verified target identity.`,
                        candidates: []
                    }
                )
                return
            }
            const edge = buildExternalEdge(res.externalTarget, edgeKind, viaInstanceDispatch)
            if (edge != null) {
                recordResolvedSite(fromRange, expression, [edge])
            }
            return
        }
        if (res.status === 'ambiguous') {
            recordUnresolvedSite(
                fromRange,
                expression,
                {
                    issue: 'ambiguous',
                    ambiguityCodes: res.ambiguityCodes,
                    candidates: materializeCandidates(res.candidates)
                }
            )
            return
        }
        if (res.status === 'unsupported') {
            const issue: OutgoingCallUnresolvedKind =
                res.unsupportedCause === 'unverified_target'
                    ? 'unverified_target'
                    : (res.unsupportedCause === 'release_ambiguous'
                            ? 'release_ambiguous'
                            : 'unsupported')
            recordUnresolvedSite(
                fromRange,
                expression,
                { issue, reason: res.reason ?? `Unsupported call target "${expression}".`, candidates: [] }
            )
            return
        }
        const bareCandidate = expression.startsWith('@') ? expression.slice(1) : expression
        if (/^[A-Za-z][A-Za-z0-9_]*$/.test(bareCandidate)) {
            pendingNotFoundBuiltins.push({
                bareName: bareCandidate,
                fromRange,
                expression,
                edgeKind,
                reason: res.reason ?? `Could not resolve call target "${expression}".`
            })
            return
        }
        recordUnresolvedSite(
            fromRange,
            expression,
            { issue: 'not_found', reason: res.reason ?? `Could not resolve call target "${expression}".`, candidates: [] }
        )
    }

    const recordTypedReceiver = (
        res: DefinitionWithStatusResult,
        range: Range,
        expression: string,
        hasParens: boolean
    ): boolean => {
        if (res.status === 'resolved') {
            return recordLocalCalls(res.locations, range, expression, 'direct_call', true)
        }
        if (res.status === 'external' && res.externalTarget != null) {
            if (isNonCallableExternalKind(res.externalTarget.kind)) {
                return false
            }
            recordResolutionOutcome(res, range, expression, 'direct_call', true)
            return true
        }
        if (!hasParens) {
            return false
        }

        recordResolutionOutcome(res, range, expression, 'direct_call', true)
        return true
    }

    // Per-caller memoization for identical bare/dotted names resolved via resolveNameInScope
    const scopeNameCache = new Map<string, DefinitionWithStatusResult>()
    const resolveNameMemoized = async (
        dottedName: string,
        scopePos: Position,
        isFunctionHandle: boolean
    ): Promise<DefinitionWithStatusResult> => {
        const key = `${isFunctionHandle ? 'h' : 'c'}\0${dottedName}`
        const cached = scopeNameCache.get(key)
        if (cached != null) {
            return cached
        }
        const res = await session.resolveNameInScope(dottedName, scopePos, { isFunctionHandle })
        scopeNameCache.set(key, res)
        return res
    }

    const markHandledPos = (pos: Position): void => {
        handledStartKeys.add(`${pos.line}:${pos.character}`)
    }
    const isHandledPos = (pos: Position): boolean => {
        return handledStartKeys.has(`${pos.line}:${pos.character}`)
    }

    // =========================================================================
    // PASS A: Dynamic dispatch (`eval`/`evalc`/`evalin`/`assignin`, `run`, `feval`, `str2func`, `builtin`)
    // =========================================================================
    const fileFsPath = tryGetNormalizedFsPath(canonicalUri) ?? FileNameUtils.getFilePathFromUri(canonicalUri)
    const dynamicAnalysis = analyzeFileDynamicDispatch(
        codeInfo,
        sourceIndex,
        fileFsPath,
        session.primaryOwnedScopes
    )

    for (const evalCall of dynamicAnalysis.evalCalls) {
        if (evalCall.scopeKey !== caller.scopeKey || !isOwnedBodyRange(evalCall.range)) {
            continue
        }
        markHandledPos(evalCall.range.start)
        recordUnresolvedSite(
            evalCall.range,
            evalCall.expression,
            {
                issue: 'eval_taint',
                reason: `Dynamic "${evalCall.kind}" call "${evalCall.expression}" may execute arbitrary code that cannot be statically resolved.`,
                candidates: []
            }
        )
    }

    for (const runCall of dynamicAnalysis.runCalls) {
        if (runCall.scopeKey !== caller.scopeKey || !isOwnedBodyRange(runCall.range)) {
            continue
        }
        markHandledPos(runCall.range.start)
        const hasCdInScope = dynamicAnalysis.scopesWithCd.has(caller.scopeKey)
        const needsCwd = !hasCdInScope &&
            runCall.resolvedPath != null &&
            !runCall.isAbsolutePath &&
            !BARE_SCRIPT_NAME_RE.test(runCall.resolvedPath.trim())
        const cwd = needsCwd ? await getSynchronizedWorkingDirectory() : null
        const runRes = await runResolver.resolve(runCall, {
            callerUri: canonicalUri,
            synchronizedWorkingDirectory: cwd,
            isNestedScript: false,
            hasCdInScope
        })
        if (runRes.status === 'local') {
            const targetEntry = trackedView.getEntry(runRes.uri)
            const script = trackedView.getPhysicalFile(runRes.uri)
            if (targetEntry != null && isScriptEntry(targetEntry) && script != null) {
                const entityId = registerEntity(script.fileEntity, targetEntry)
                if (entityId != null) {
                    recordResolvedSite(runCall.range, runCall.expression, [{
                        kind: 'entity',
                        entityId,
                        targetKind: 'script',
                        edgeKind: 'dynamic_literal_call',
                        isVirtualDispatch: false
                    }])
                    continue
                }
            }
            recordUnresolvedSite(
                runCall.range,
                runCall.expression,
                {
                    issue: 'unverified_target',
                    reason: `Resolved local script "${runRes.uri}" lacks committed script evidence.`,
                    candidates: []
                }
            )
            continue
        }
        if (runRes.status === 'external') {
            const edge = buildExternalEdge(runRes.externalTarget, 'dynamic_literal_call', false)
            if (edge != null) {
                recordResolvedSite(runCall.range, runCall.expression, [edge])
            }
            continue
        }
        const issue: OutgoingCallUnresolvedKind =
            runCall.resolvedPath == null ||
            hasCdInScope ||
            (needsCwd && (cwd == null || cwd.trim().length === 0))
                ? 'dynamic_dispatch'
                : 'not_found'
        recordUnresolvedSite(runCall.range, runCall.expression, { issue, reason: runRes.reason, candidates: [] })
    }

    for (const strCall of dynamicAnalysis.stringDispatchCalls) {
        if (strCall.scopeKey !== caller.scopeKey || !isOwnedBodyRange(strCall.range)) {
            continue
        }
        if (strCall.kind === 'runtests' || strCall.kind === 'handle') {
            continue
        }
        markHandledPos(strCall.range.start)
        if (strCall.isUnresolved) {
            recordUnresolvedSite(
                strCall.range,
                strCall.expression,
                {
                    issue: 'dynamic_dispatch',
                    reason: strCall.unresolvedReason ?? `Dynamic ${strCall.kind} call "${strCall.expression}" cannot be statically resolved.`,
                    candidates: []
                }
            )
            continue
        }
        const edgeKind: OutgoingCallEdgeKind = strCall.kind === 'str2func' ? 'function_handle' : 'dynamic_literal_call'
        for (const target of strCall.literalTargets) {
            const res = await resolveNameMemoized(target.targetName, strCall.range.start, strCall.kind === 'str2func')
            recordResolutionOutcome(res, strCall.range, strCall.expression, edgeKind, false)
        }
    }

    // =========================================================================
    // PASS D (pre-pass): `arguments` block validators & default-value calls
    // =========================================================================
    if (callerScope instanceof MatlabFunctionScopeInfo && callerScope.argumentsBlocks.length > 0) {
        const argCalls = extractArgumentsBlockCalls(callerScope, sourceIndex)
        for (const argCall of argCalls) {
            markHandledPos(argCall.range.start)
            const res = await resolveNameMemoized(
                argCall.dottedName,
                argCall.range.start,
                argCall.edgeKind === 'function_handle'
            )
            recordResolutionOutcome(res, argCall.range, argCall.expression, argCall.edgeKind, false)
        }
    }

    // Compute variable provenance BEFORE Pass B so captured outer/local variables appearing
    // in `functionOrUnboundReferences` (e.g. inside nested/anonymous functions) share Pass C rules.
    const { handleTaintedVars, handleTaintedFields, knownStructVars, guardedStructVarRanges } = analyzeCallerVariableProvenance(
        callerScope,
        codeInfo,
        sourceIndex,
        isOwnedBodyRange,
        caller.parentFunctionScopes
    )
    const isGuardedStructAt = (varName: string, pos: Position): boolean => {
        const ranges = guardedStructVarRanges.get(varName)
        return ranges?.some(r => isPositionWithinRange(pos, r)) === true
    }
    const callerPersistentVars = callerScope instanceof MatlabFunctionScopeInfo && sourceIndex != null
        ? parsePersistentDeclarations(sourceIndex, callerScope)
        : new Set<string>()
    const parentPersistentVars = caller.parentFunctionScopes.map(p =>
        sourceIndex != null ? parsePersistentDeclarations(sourceIndex, p) : new Set<string>()
    )
    const resolveHandle = async (name: string, range: Range): Promise<boolean> => {
        const target = sourceIndex == null ? undefined : namedHandleAt(callerScope, sourceIndex, name, range.start)
        if (target == null) return false
        const result = await resolveNameMemoized(target, range.start, true)
        recordResolutionOutcome(result, range, name, 'direct_call', false)
        return true
    }
    const isBoundVariableInCallerOrParent = (varName: string): boolean => {
        if (callerScope.variables.has(varName) || callerScope.globals.has(varName) || callerPersistentVars.has(varName)) {
            return true
        }
        if (callerScope instanceof MatlabFunctionScopeInfo && (callerScope.inputArgs.has(varName) || callerScope.outputArgs.has(varName))) {
            return true
        }
        for (let i = 0; i < caller.parentFunctionScopes.length; i++) {
            const parentFn = caller.parentFunctionScopes[i]
            if (
                parentFn.variables.has(varName) ||
                parentFn.globals.has(varName) ||
                parentFn.inputArgs.has(varName) ||
                parentFn.outputArgs.has(varName) ||
                parentPersistentVars[i].has(varName)
            ) {
                return true
            }
        }
        return false
    }

    // =========================================================================
    // PASS B: `functionOrUnboundReferences` (direct calls, package calls, static calls, handles)
    // =========================================================================
    const posResolutionCache = new Map<string, DefinitionWithStatusResult>()

    for (const refInfo of callerScope.functionOrUnboundReferences.values()) {
        for (const ref of refInfo.references) {
            if (!isOwnedBodyRange(ref.range) || isInArgumentsBlock(ref.range)) {
                continue
            }
            if (isHandledPos(ref.range.start)) {
                continue
            }
            if (sourceIndex != null && isInsideImportStatement(sourceIndex, ref.range.start)) {
                continue
            }

            const recovered = sourceIndex != null
                ? recoverDottedChainAt(sourceIndex, ref.components)
                : {
                        components: ref.components,
                        recoveredCount: 0,
                        isFunctionHandle: false,
                        hasChainedAccessAfterCallOrIndex: false,
                        hasDynamicMemberAccess: false,
                        parseAmbiguous: false
                    }

            if (recovered.components.length === 0) {
                continue
            }
            const firstName = recovered.components[0].name
            if (recovered.components.length === 1 && MATLAB_CONTROL_KEYWORDS.has(firstName)) {
                continue
            }
            // Skip `feval`/`eval`/`run`/`str2func` when already handled dynamically in Pass A
            if (recovered.components.length === 1 && DYNAMIC_DISPATCH_FUNCTIONS.has(firstName) && isHandledPos(recovered.components[0].range.start)) {
                continue
            }

            const lastComp = recovered.components[recovered.components.length - 1]
            const exprText = (recovered.isFunctionHandle ? '@' : '') + recovered.components.map(c => c.name).join('.')
            const callRange = Range.create(recovered.components[0].range.start, lastComp.range.end)

            if (isHandledPos(callRange.start)) {
                continue
            }

            if (recovered.hasDynamicMemberAccess) {
                markHandledPos(callRange.start)
                recordUnresolvedSite(
                    callRange,
                    exprText,
                    {
                        issue: 'dynamic_dispatch',
                        reason: `Dynamic member access "${exprText}" cannot be statically resolved.`,
                        candidates: []
                    }
                )
                continue
            }

            if (!recovered.isFunctionHandle && isBoundVariableInCallerOrParent(firstName)) {
                const hasParens = sourceIndex != null && isFollowedByOpenParen(sourceIndex, lastComp.range.end)
                if (sourceIndex != null && isAssignmentLhs(sourceIndex, lastComp.range.end)) {
                    continue
                }
                if (recovered.components.length === 1) {
                    if (hasParens && handleTaintedVars.has(firstName)) {
                        markHandledPos(callRange.start)
                        if (await resolveHandle(firstName, callRange)) continue
                        recordUnresolvedSite(
                            callRange,
                            `${firstName}(...)`,
                            {
                                issue: 'indirect_handle_call',
                                reason: `Indirect invocation through function-handle variable "${firstName}(...)" cannot be statically guaranteed to target a single callee.`,
                                candidates: []
                            }
                        )
                    }
                    continue
                }
                const superSuffixVar = sourceIndex != null ? hasExplicitSuperclassSuffix(sourceIndex, lastComp.range.end) : null
                if (superSuffixVar != null && sourceIndex != null) {
                    markHandledPos(callRange.start)
                    const fullRange = Range.create(callRange.start, sourceIndex.offsetToPosition(superSuffixVar.superEndOffset))
                    const res = await session.resolveAtPosition(lastComp.range.start)
                    recordResolutionOutcome(res, fullRange, `${exprText}@${superSuffixVar.superClassName}`, 'superclass_call', false)
                    continue
                }
                if (hasParens && handleTaintedFields.has(exprText)) {
                    markHandledPos(callRange.start)
                    recordUnresolvedSite(
                        callRange,
                        `${exprText}(...)`,
                        {
                            issue: 'indirect_handle_call',
                            reason: `Indirect invocation through function-handle field "${exprText}(...)" cannot be statically resolved.`,
                            candidates: []
                        }
                    )
                    continue
                }
                const receiverClass = await session.resolveReceiverClassAtScope(firstName, callRange.start)
                if (receiverClass.kind === 'ambiguous') {
                    if (hasParens) {
                        markHandledPos(callRange.start)
                        recordUnresolvedSite(
                            callRange,
                            exprText,
                            {
                                issue: 'ambiguous',
                                ambiguityCodes: receiverClass.ambiguityCodes,
                                candidates: materializeCandidates(receiverClass.candidates)
                            }
                        )
                    }
                    continue
                }
                const isExplicitStructClass = receiverClass.kind === 'primitive_type' && receiverClass.qualifiedName.toLowerCase() === 'struct'
                if ((receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class' || receiverClass.kind === 'primitive_type') && !isExplicitStructClass) {
                    const res = await session.resolveAtPosition(lastComp.range.start)
                    if (recordTypedReceiver(res, callRange, exprText, hasParens)) {
                        markHandledPos(callRange.start)
                    }
                    continue
                }
                if (isExplicitStructClass || knownStructVars.has(firstName) || isGuardedStructAt(firstName, callRange.start)) {
                    continue
                }
                if (hasParens) {
                    markHandledPos(callRange.start)
                    recordUnresolvedSite(
                        callRange,
                        exprText,
                        {
                            issue: 'untyped_receiver',
                            reason: `Cannot statically resolve "${exprText}(...)": receiver "${firstName}" has no statically known class type.`,
                            candidates: []
                        }
                    )
                }
                continue
            }

            // Check explicit superclass suffix `method@Super(obj)` on bare function reference
            const superSuffix = sourceIndex != null ? hasExplicitSuperclassSuffix(sourceIndex, lastComp.range.end) : null
            const edgeKind: OutgoingCallEdgeKind = recovered.isFunctionHandle
                ? 'function_handle'
                : (superSuffix != null ? 'superclass_call' : 'direct_call')

            markHandledPos(callRange.start)

            // Deduplicate identical scope resolutions when no first-arg function-syntax dispatch is involved
            const canMemoizeByExpr = superSuffix == null && ref.firstArgIdName == null
            const memoKey = `${edgeKind}\0${exprText}`
            let res: DefinitionWithStatusResult
            const cachedRes = canMemoizeByExpr ? posResolutionCache.get(memoKey) : undefined
            if (cachedRes != null) {
                res = cachedRes
            } else {
                res = await session.resolveAtPosition(lastComp.range.start)
                if (canMemoizeByExpr) {
                    posResolutionCache.set(memoKey, res)
                }
            }

            // Function-syntax `method(obj, ...)` dispatches on the first argument instance
            const viaInstance = ref.firstArgIdName != null && !recovered.isFunctionHandle && superSuffix == null
            recordResolutionOutcome(res, callRange, exprText, edgeKind, viaInstance)

            // Also inspect chained/dynamic calls hanging off the return value (e.g. `getObj().doWork()`, `getObj().(m)()`)
            if (
                sourceIndex != null &&
                (recovered.hasChainedAccessAfterCallOrIndex || recovered.hasDynamicMemberAccess || recovered.parseAmbiguous)
            ) {
                const trailing = inspectTrailingChainedOrDynamicCall(sourceIndex, lastComp.range.end)
                if (trailing != null) {
                    const fullRange = Range.create(callRange.start, sourceIndex.offsetToPosition(trailing.endOffset))
                    const fullExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(callRange.start), trailing.endOffset).trim()
                    recordUnresolvedSite(
                        fullRange,
                        fullExpr.length > 0 ? fullExpr : `${exprText}(...).(...)`,
                        {
                            issue: trailing.kind === 'dynamic' ? 'dynamic_dispatch' : 'untyped_receiver',
                            reason: trailing.kind === 'dynamic'
                                ? `Dynamic member invocation "${fullExpr}" on call result cannot be statically resolved.`
                                : `Chained method invocation "${fullExpr}" on call result cannot be statically resolved.`,
                            candidates: []
                        }
                    )
                }
            }
        }
    }

    // =========================================================================
    // PASS B2: Constructor and same-class static calls recorded in `codeInfo.classReferences`
    // =========================================================================
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            if (!isOwnedBodyRange(classRef.range) || isInArgumentsBlock(classRef.range)) {
                continue
            }
            if (isHandledPos(classRef.range.start)) {
                continue
            }
            if (sourceIndex != null && isInsideImportStatement(sourceIndex, classRef.range.start)) {
                continue
            }
            if (sourceIndex != null && isPrecededByQuestionOrDot(sourceIndex, classRef.range.start)) {
                continue
            }
            if (sourceIndex != null && isSuperclassDispatchClassRef(sourceIndex, classRef.range.start)) {
                continue
            }
            const isHandle = sourceIndex != null && isPrecededByAtSign(sourceIndex, classRef.range.start)
            const isCall = sourceIndex != null && isFollowedByOpenParen(sourceIndex, classRef.range.end)
            const isDottedStatic = sourceIndex != null && isFollowedByDot(sourceIndex, classRef.range.end)

            // Same-class static method / dynamic member access (`LocalClass.staticMethod()`, `LocalClass.(m)()`)
            if (isDottedStatic && sourceIndex != null) {
                const recoveredStatic = recoverClassRefMember(sourceIndex, classRef)
                if (recoveredStatic.trailingComponents.length === 0) {
                    if (recoveredStatic.hasDynamicMemberAccess) {
                        const trailing = inspectTrailingChainedOrDynamicCall(sourceIndex, classRef.range.end)
                        if (trailing != null) {
                            markHandledPos(classRef.range.start)
                            const fullRange = Range.create(classRef.range.start, sourceIndex.offsetToPosition(trailing.endOffset))
                            const fullExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(classRef.range.start), trailing.endOffset).trim()
                            recordUnresolvedSite(
                                fullRange,
                                fullExpr.length > 0 ? fullExpr : `${classRef.name}.(...)()`,
                                {
                                    issue: 'dynamic_dispatch',
                                    reason: `Dynamic static member invocation "${fullExpr}" cannot be statically resolved.`,
                                    candidates: []
                                }
                            )
                        }
                    }
                    continue
                }
                const lastMember = recoveredStatic.trailingComponents[recoveredStatic.trailingComponents.length - 1]
                const fullRange = Range.create(classRef.range.start, lastMember.range.end)
                const staticExpr = (isHandle ? '@' : '') + [classRef.name, ...recoveredStatic.trailingComponents.map(c => c.name)].join('.')
                const staticEdgeKind: OutgoingCallEdgeKind = isHandle ? 'function_handle' : 'direct_call'
                const staticHasParens = isFollowedByOpenParen(sourceIndex, lastMember.range.end)
                if (isHandle || !isAssignmentLhs(sourceIndex, lastMember.range.end)) {
                    markHandledPos(classRef.range.start)
                    const res = await session.resolveAtPosition(lastMember.range.start)
                    if (res.status === 'resolved') {
                        recordLocalCalls(res.locations, fullRange, staticExpr, staticEdgeKind, false)
                    } else if (res.status === 'external' && res.externalTarget != null) {
                        if (!isNonCallableExternalKind(res.externalTarget.kind)) {
                            recordResolutionOutcome(res, fullRange, staticExpr, staticEdgeKind, false)
                        }
                    } else if (isHandle || staticHasParens) {
                        recordResolutionOutcome(res, fullRange, staticExpr, staticEdgeKind, false)
                    }
                }
                const trailing = inspectTrailingChainedOrDynamicCall(sourceIndex, lastMember.range.end)
                if (trailing != null) {
                    const chainRange = Range.create(classRef.range.start, sourceIndex.offsetToPosition(trailing.endOffset))
                    const chainExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(classRef.range.start), trailing.endOffset).trim()
                    recordUnresolvedSite(
                        chainRange,
                        chainExpr.length > 0 ? chainExpr : `${staticExpr}(...).(...)`,
                        {
                            issue: trailing.kind === 'dynamic' ? 'dynamic_dispatch' : 'untyped_receiver',
                            reason: `Chained or dynamic invocation "${chainExpr}" cannot be statically resolved.`,
                            candidates: []
                        }
                    )
                }
                continue
            }

            // Skip assignment LHS (not a constructor call)
            if (!isHandle && !isCall && sourceIndex != null && isAssignmentLhs(sourceIndex, classRef.range.end)) {
                continue
            }
            markHandledPos(classRef.range.start)
            const edgeKind: OutgoingCallEdgeKind = isHandle ? 'function_handle' : 'constructor'
            const exprText = (isHandle ? '@' : '') + classRef.name
            const res = await session.resolveAtPosition(classRef.range.end.character > classRef.range.start.character
                ? Position.create(classRef.range.end.line, classRef.range.end.character - 1)
                : classRef.range.start)
            recordResolutionOutcome(res, classRef.range, exprText, edgeKind, false)

            // Also inspect chained/dynamic calls on the constructed instance (`MyClass().doWork()`, `MyClass().(m)()`)
            if (isCall && sourceIndex != null) {
                const trailing = inspectTrailingChainedOrDynamicCall(sourceIndex, classRef.range.end)
                if (trailing != null) {
                    const chainRange = Range.create(classRef.range.start, sourceIndex.offsetToPosition(trailing.endOffset))
                    const chainExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(classRef.range.start), trailing.endOffset).trim()
                    recordUnresolvedSite(
                        chainRange,
                        chainExpr.length > 0 ? chainExpr : `${classRef.name}().(...)`,
                        {
                            issue: trailing.kind === 'dynamic' ? 'dynamic_dispatch' : 'untyped_receiver',
                            reason: trailing.kind === 'dynamic'
                                ? `Dynamic member invocation "${chainExpr}" on constructed instance cannot be statically resolved.`
                                : `Chained method invocation "${chainExpr}" on constructed instance cannot be statically resolved.`,
                            candidates: []
                        }
                    )
                }
            }
        }
    }

    // =========================================================================
    // PASS C: Variable-rooted calls (typed methods, obj.method@Super, indirect handle calls, untyped receivers)
    // =========================================================================
    for (const [varName, varInfo] of callerScope.variables.entries()) {
        for (const ref of varInfo.references) {
            if (!isOwnedBodyRange(ref.range) || isInArgumentsBlock(ref.range)) {
                continue
            }
            if (isHandledPos(ref.range.start)) {
                continue
            }
            if (sourceIndex == null) {
                continue
            }

            const recovered = recoverDottedChainAt(sourceIndex, ref.components)
            if (recovered.components.length === 0) {
                continue
            }

            const lastComp = recovered.components[recovered.components.length - 1]
            const chainRange = Range.create(recovered.components[0].range.start, lastComp.range.end)
            const chainText = recovered.components.map(c => c.name).join('.')
            const hasParens = isFollowedByOpenParen(sourceIndex, lastComp.range.end)
            const trailingChainCall = (
                recovered.hasDynamicMemberAccess ||
                recovered.hasChainedAccessAfterCallOrIndex ||
                recovered.parseAmbiguous
            )
                ? inspectTrailingChainedOrDynamicCall(sourceIndex, lastComp.range.end)
                : null

            // C1: Bare handle-tainted variable invoked as `f(...)` or dynamic/indexed call (`obj.(m)(1)`, `arr(1).doWork()`)
            if (recovered.components.length === 1) {
                if (trailingChainCall != null) {
                    markHandledPos(chainRange.start)
                    const fullRange = Range.create(chainRange.start, sourceIndex.offsetToPosition(trailingChainCall.endOffset))
                    const fullExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(chainRange.start), trailingChainCall.endOffset).trim()
                    recordUnresolvedSite(
                        fullRange,
                        fullExpr.length > 0 ? fullExpr : `${varName}.(...)()`,
                        {
                            issue: trailingChainCall.kind === 'dynamic' ? 'dynamic_dispatch' : 'untyped_receiver',
                            reason: trailingChainCall.kind === 'dynamic'
                                ? `Dynamic member invocation "${fullExpr}" cannot be statically resolved.`
                                : `Indexed/chained member invocation "${fullExpr}" cannot be statically resolved.`,
                            candidates: []
                        }
                    )
                    continue
                }
                if (hasParens && handleTaintedVars.has(varName) && !isAssignmentLhs(sourceIndex, lastComp.range.end)) {
                    markHandledPos(chainRange.start)
                    if (await resolveHandle(varName, chainRange)) continue
                    recordUnresolvedSite(
                        chainRange,
                        `${varName}(...)`,
                        {
                            issue: 'indirect_handle_call',
                            reason: `Indirect invocation through function-handle variable "${varName}(...)" cannot be statically guaranteed to target a single callee.`,
                            candidates: []
                        }
                    )
                }
                continue
            }

            // C2: Dotted chain on a variable (`obj.method(...)`, `obj.method@Super(...)`, `s.cb(...)`, `cfg.field`)
            if (isAssignmentLhs(sourceIndex, lastComp.range.end)) {
                continue
            }

            // Check explicit superclass dispatch `obj.method@Super(...)`
            const superSuffix = hasExplicitSuperclassSuffix(sourceIndex, lastComp.range.end)
            if (superSuffix != null) {
                markHandledPos(chainRange.start)
                const fullRange = Range.create(chainRange.start, sourceIndex.offsetToPosition(superSuffix.superEndOffset))
                const exprText = `${chainText}@${superSuffix.superClassName}`
                const res = await session.resolveAtPosition(lastComp.range.start)
                recordResolutionOutcome(res, fullRange, exprText, 'superclass_call', false)
                continue
            }

            // Check handle-tainted struct field invocation `s.cb(...)`
            if (hasParens && handleTaintedFields.has(chainText)) {
                markHandledPos(chainRange.start)
                recordUnresolvedSite(
                    chainRange,
                    `${chainText}(...)`,
                    {
                        issue: 'indirect_handle_call',
                        reason: `Indirect invocation through function-handle field "${chainText}(...)" cannot be statically resolved.`,
                        candidates: []
                    }
                )
                continue
            }

            // Check static receiver type for `varName`
            const receiverClass: ResolvedClassHandle = await session.resolveReceiverClassAtScope(varName, chainRange.start)

            if (receiverClass.kind === 'ambiguous') {
                if (hasParens) {
                    markHandledPos(chainRange.start)
                    recordUnresolvedSite(
                        chainRange,
                        chainText,
                        {
                            issue: 'ambiguous',
                            ambiguityCodes: receiverClass.ambiguityCodes,
                            candidates: materializeCandidates(receiverClass.candidates)
                        }
                    )
                }
                continue
            }

            const isExplicitStructClass = receiverClass.kind === 'primitive_type' && receiverClass.qualifiedName.toLowerCase() === 'struct'

            if ((receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class' || receiverClass.kind === 'primitive_type') && !isExplicitStructClass) {
                const res = await session.resolveAtPosition(lastComp.range.start)
                if (recordTypedReceiver(res, chainRange, chainText, hasParens)) {
                    markHandledPos(chainRange.start)
                }
                if (trailingChainCall != null) {
                    const fullRange = Range.create(chainRange.start, sourceIndex.offsetToPosition(trailingChainCall.endOffset))
                    const fullExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(chainRange.start), trailingChainCall.endOffset).trim()
                    recordUnresolvedSite(
                        fullRange,
                        fullExpr.length > 0 ? fullExpr : `${chainText}(...).(...)`,
                        {
                            issue: trailingChainCall.kind === 'dynamic' ? 'dynamic_dispatch' : 'untyped_receiver',
                            reason: trailingChainCall.kind === 'dynamic'
                                ? `Dynamic member invocation "${fullExpr}" cannot be statically resolved.`
                                : `Chained method invocation "${fullExpr}" cannot be statically resolved.`,
                            candidates: []
                        }
                    )
                }
                continue
            }

            if (trailingChainCall != null) {
                markHandledPos(chainRange.start)
                const fullRange = Range.create(chainRange.start, sourceIndex.offsetToPosition(trailingChainCall.endOffset))
                const fullExpr = sourceIndex.text.slice(sourceIndex.positionToOffset(chainRange.start), trailingChainCall.endOffset).trim()
                recordUnresolvedSite(
                    fullRange,
                    fullExpr.length > 0 ? fullExpr : `${chainText}.(...)()`,
                    {
                        issue: trailingChainCall.kind === 'dynamic' ? 'dynamic_dispatch' : 'untyped_receiver',
                        reason: trailingChainCall.kind === 'dynamic'
                            ? `Dynamic member invocation "${fullExpr}" cannot be statically resolved.`
                            : `Chained method invocation "${fullExpr}" cannot be statically resolved.`,
                        candidates: []
                    }
                )
                continue
            }

            if (isExplicitStructClass || knownStructVars.has(varName) || isGuardedStructAt(varName, chainRange.start)) {
                continue
            }

            if (hasParens) {
                markHandledPos(chainRange.start)
                recordUnresolvedSite(
                    chainRange,
                    chainText,
                    {
                        issue: 'untyped_receiver',
                        reason: `Cannot statically resolve "${chainText}(...)": receiver "${varName}" has no statically known class type.`,
                        candidates: []
                    }
                )
            }
        }
    }

    // =========================================================================
    // Batch-resolve MATLAB C++ built-ins (`exist(name, 'builtin') == 5`)
    // =========================================================================
    if (pendingNotFoundBuiltins.length > 0) {
        const uniqueNames = Array.from(new Set(pendingNotFoundBuiltins.map(p => p.bareName)))
        const confirmedBuiltins = await session.checkBuiltins(uniqueNames)
        for (const pending of pendingNotFoundBuiltins) {
            if (confirmedBuiltins.has(pending.bareName)) {
                const edge = buildExternalEdge(
                    createBuiltinExternalTarget(pending.bareName),
                    pending.edgeKind,
                    false
                )
                if (edge != null) {
                    recordResolvedSite(pending.fromRange, pending.expression, [edge])
                }
            } else {
                recordUnresolvedSite(
                    pending.fromRange,
                    pending.expression,
                    { issue: 'not_found', reason: pending.reason, candidates: [] }
                )
            }
        }
    }

    const { callees, issues, sites } = sitesCollector.finish()
    return {
        outcome: 'analyzed',
        callerId,
        callerKind: caller.callerKind,
        ...(prototypeId != null ? { prototypeId } : {}),
        callees,
        issues,
        sites,
        files: builder.buildFiles()
    }
}
