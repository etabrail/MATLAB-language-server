// Copyright 2026 The MathWorks, Inc.

import { Position, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from './FileInfoIndex'
import {
    DefinitionCandidateInfo,
    DefinitionWithStatusResult,
    PreparedDefinitionSession
} from '../providers/navigation/DefinitionProvider'
import {
    analyzeFileDynamicDispatch,
    parseArgumentsBlockTypes
} from './DynamicDispatchAnalyzer'
import {
    classifyMethodAttributes,
    parseEventDeclarations,
    recoverDottedChainAt,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex
} from './MatlabSourceRecovery'
import {
    findFunctionHeaderEndOffset,
    getSourceIndexForEntry,
    ResolvedClassHandle
} from './StaticReceiverTypeResolver'
import {
    canonicalFileKey,
    isInPrivateFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

// ============================================================================
// Public Protocol & Engine Types
// ============================================================================

export type OutgoingCallsCompletenessStatus = 'complete' | 'partial' | 'unsupported'

export type OutgoingCallEdgeKind =
    | 'direct_call'
    | 'constructor'
    | 'superclass_call'
    | 'function_handle'
    | 'arguments_validator'
    | 'dynamic_literal_call'

export type OutgoingCallTargetKind =
    | 'function'
    | 'local_function'
    | 'nested_function'
    | 'private_function'
    | 'method'
    | 'static_method'
    | 'constructor'
    | 'class'
    | 'script'
    | 'builtin'
    | 'unknown'

export type OutgoingCallerKind =
    | 'function'
    | 'local_function'
    | 'nested_function'
    | 'method'
    | 'static_method'
    | 'constructor'
    | 'script'

export interface OutgoingCallerInfo {
    readonly uri: string
    readonly name: string
    readonly qualifiedName: string
    readonly kind: OutgoingCallerKind
    readonly range: Range
    readonly selectionRange: Range
}

export interface OutgoingWorkspaceCallee {
    readonly uri: string
    readonly name: string
    readonly qualifiedName: string
    readonly kind: OutgoingCallTargetKind
    readonly range: Range
    readonly selectionRange: Range
    readonly edgeKinds: readonly OutgoingCallEdgeKind[]
    readonly isVirtualDispatch: boolean
    readonly fromRanges: readonly Range[]
    readonly expressions: readonly string[]
}

export interface OutgoingExternalCallee {
    readonly qualifiedName: string
    readonly kind: OutgoingCallTargetKind
    readonly uri?: string
    readonly fsPath?: string
    readonly edgeKinds: readonly OutgoingCallEdgeKind[]
    readonly isVirtualDispatch: boolean
    readonly fromRanges: readonly Range[]
    readonly expressions: readonly string[]
}

export type OutgoingCallUnresolvedKind =
    | 'untyped_receiver'
    | 'indirect_handle_call'
    | 'dynamic_dispatch'
    | 'eval_taint'
    | 'ambiguous'
    | 'release_ambiguous'
    | 'unsupported'
    | 'not_found'

export interface OutgoingUnresolvedCall {
    readonly range: Range
    readonly expression: string
    readonly kind: OutgoingCallUnresolvedKind
    readonly reason: string
    readonly candidates?: readonly DefinitionCandidateInfo[]
}

export interface OutgoingCallsWithStatusResult {
    readonly status: OutgoingCallsCompletenessStatus
    readonly reason?: string
    readonly analysisScope: 'targeted_depth_one'
    readonly caller?: OutgoingCallerInfo
    readonly workspaceCallees: readonly OutgoingWorkspaceCallee[]
    readonly externalCallees: readonly OutgoingExternalCallee[]
    readonly unresolvedCalls: readonly OutgoingUnresolvedCall[]
}

export interface OutgoingCallsAnalysisOptions {
    readonly session: PreparedDefinitionSession
    readonly position: Position
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly prepareSessionForUri?: (uri: string) => Promise<PreparedDefinitionSession | null>
}

export function makeUnsupportedOutgoingCallsResult (reason: string): OutgoingCallsWithStatusResult {
    return {
        status: 'unsupported',
        reason,
        analysisScope: 'targeted_depth_one',
        workspaceCallees: [],
        externalCallees: [],
        unresolvedCalls: []
    }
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
    'eval', 'evalc', 'evalin', 'assignin', 'feval', 'str2func', 'run', 'builtin'
])

const STRUCT_PROVENANCE_FUNCTIONS = new Set([
    'isstruct', 'isfield', 'rmfield', 'setfield', 'getfield', 'fieldnames', 'orderfields'
])

function comparePositions (a: Position, b: Position): number {
    if (a.line !== b.line) {
        return a.line - b.line
    }
    return a.character - b.character
}

function compareRanges (a: Range, b: Range): number {
    const startCmp = comparePositions(a.start, b.start)
    if (startCmp !== 0) {
        return startCmp
    }
    return comparePositions(a.end, b.end)
}

function rangeKey (r: Range): string {
    return `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
}

function isRangeWithinRange (inner: Range, outer: Range): boolean {
    return comparePositions(inner.start, outer.start) >= 0 && comparePositions(inner.end, outer.end) <= 0
}

function isNonCallableExternalKind (kind?: string): boolean {
    return kind === 'property' || kind === 'event'
}

function getFunctionScopeOwnerUri (fnScope: MatlabFunctionScopeInfo): string {
    let parent = fnScope.parentScope
    while (!(parent instanceof MatlabGlobalScopeInfo)) {
        parent = parent.parentScope
    }
    return parent.codeInfo.uri
}

function buildFileStem (uri: string): string {
    const fsPath = tryGetNormalizedFsPath(uri) ?? FileNameUtils.getFilePathFromUri(uri)
    const base = fsPath.split(/[\\/]/).pop() ?? ''
    return base.replace(/\.m$/i, '')
}

function buildQualifiedTopLevelName (codeInfo: MatlabCodeInfo, name: string): string {
    return codeInfo.package.length > 0 ? `${codeInfo.package}.${name}` : name
}

function buildCallerQualifiedName (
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

function classifyCallerKind (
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

function isPrecededByAtSign (sourceIndex: SourceIndex, startPos: Position): boolean {
    const text = sourceIndex.text
    let i = sourceIndex.positionToOffset(startPos) - 1
    while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) {
        i--
    }
    return i >= 0 && text[i] === '@'
}

function findMatchingCloseDelimiter (text: string, openOffset: number, openChar: string, closeChar: string, limit: number = text.length): number {
    if (openOffset >= limit || text[openOffset] !== openChar) {
        return -1
    }
    let depth = 0
    let inDouble = false
    let inSingle = false
    for (let i = openOffset; i < limit; i++) {
        const ch = text[i]
        if (inDouble) {
            if (ch === '"') {
                if (i + 1 < limit && text[i + 1] === '"') {
                    i++
                } else {
                    inDouble = false
                }
            }
            continue
        }
        if (inSingle) {
            if (ch === '\'') {
                if (i + 1 < limit && text[i + 1] === '\'') {
                    i++
                } else {
                    inSingle = false
                }
            }
            continue
        }
        if (ch === '%') {
            const nl = text.indexOf('\n', i)
            if (nl < 0 || nl >= limit) {
                return -1
            }
            i = nl
            continue
        }
        if (ch === '"') {
            inDouble = true
            continue
        }
        if (ch === '\'') {
            // Distinguish transpose from char literal: transpose follows ident, digit, ), ], }, ', .
            const prev = i > openOffset ? text[i - 1] : ''
            if (!/[A-Za-z0-9_)\]}'.]/.test(prev)) {
                inSingle = true
            }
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
    sourceIndex: SourceIndex | null,
    isOwnedRange: (r: Range) => boolean
): {
        handleTaintedVars: Set<string>
        handleTaintedFields: Set<string>
        knownStructVars: Set<string>
    } {
    const handleTaintedVars = new Set<string>()
    const handleTaintedFields = new Set<string>()
    const knownStructVars = new Set<string>()

    if (sourceIndex == null) {
        return { handleTaintedVars, handleTaintedFields, knownStructVars }
    }

    const text = sourceIndex.text

    // 1. Check arguments block explicit types (`function_handle`, `struct`)
    if (scope instanceof MatlabFunctionScopeInfo && scope.argumentsBlocks.length > 0) {
        const argTypes = parseArgumentsBlockTypes(sourceIndex, scope)
        for (const [varName, typeName] of argTypes.entries()) {
            const lower = typeName.toLowerCase()
            if (lower === 'function_handle') {
                handleTaintedVars.add(varName)
            } else if (lower === 'struct') {
                knownStructVars.add(varName)
            }
        }
    }

    // 2. Inspect variable definitions inside caller's owned body
    for (const [varName, varInfo] of scope.variables.entries()) {
        for (const def of varInfo.definitions) {
            if (!isOwnedRange(def.range)) {
                continue
            }
            if (def.components.length >= 2) {
                // Dotted write like `cfg.channel = ...` or `s.cb = @fn`
                knownStructVars.add(varName)
            }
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
                    } else if (/^struct\b/.test(rhsHead)) {
                        if (def.components.length === 1) {
                            knownStructVars.add(varName)
                        }
                    }
                }
            }
        }
    }

    // 3. Check struct-introspection calls (`isfield(v, ...)`, `isstruct(v)`, `rmfield(v, ...)`, etc.)
    for (const fnName of STRUCT_PROVENANCE_FUNCTIONS) {
        const refInfo = scope.functionOrUnboundReferences.get(fnName)
        if (refInfo == null) {
            continue
        }
        for (const ref of refInfo.references) {
            if (!isOwnedRange(ref.range) || ref.components.length !== 1) {
                continue
            }
            if (ref.firstArgIdName != null && ref.firstArgIdName.length > 0) {
                knownStructVars.add(ref.firstArgIdName)
            }
        }
    }

    return { handleTaintedVars, handleTaintedFields, knownStructVars }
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
        let inSingle = false
        let inDouble = false
        while (i < exprEnd) {
            const ch = text[i]
            if (inDouble) {
                if (ch === '"') {
                    if (i + 1 < exprEnd && text[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    inDouble = false
                }
                i++
                continue
            }
            if (inSingle) {
                if (ch === '\'') {
                    if (i + 1 < exprEnd && text[i + 1] === '\'') {
                        i += 2
                        continue
                    }
                    inSingle = false
                }
                i++
                continue
            }
            if (ch === '%') {
                const nl = text.indexOf('\n', i)
                if (nl < 0 || nl >= exprEnd) {
                    break
                }
                i = nl + 1
                continue
            }
            if (ch === '"') {
                inDouble = true
                i++
                continue
            }
            if (ch === '\'') {
                const prev = i > exprStart ? text[i - 1] : ''
                if (!/[A-Za-z0-9_)\]}'.]/.test(prev)) {
                    inSingle = true
                }
                i++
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
        // Skip opening `arguments ...` header line
        const firstNl = text.indexOf('\n', blockStart)
        if (firstNl < 0 || firstNl >= blockEnd) {
            continue
        }
        let cursor = firstNl + 1
        while (cursor < blockEnd) {
            // Collect one logical statement (joining `...` continuations, stopping at `\n` or `;`)
            let stmtStart = cursor
            while (stmtStart < blockEnd && (text[stmtStart] === ' ' || text[stmtStart] === '\t' || text[stmtStart] === '\r' || text[stmtStart] === '\n')) {
                stmtStart++
            }
            if (stmtStart >= blockEnd) {
                break
            }
            if (text[stmtStart] === '%') {
                const nl = text.indexOf('\n', stmtStart)
                cursor = nl < 0 ? blockEnd : nl + 1
                continue
            }
            let stmtEnd = stmtStart
            let braceDepth = 0
            let parenDepth = 0
            let bracketDepth = 0
            let inSingle = false
            let inDouble = false
            while (stmtEnd < blockEnd) {
                const ch = text[stmtEnd]
                if (inDouble) {
                    if (ch === '"') {
                        if (stmtEnd + 1 < blockEnd && text[stmtEnd + 1] === '"') {
                            stmtEnd += 2
                            continue
                        }
                        inDouble = false
                    }
                    stmtEnd++
                    continue
                }
                if (inSingle) {
                    if (ch === '\'') {
                        if (stmtEnd + 1 < blockEnd && text[stmtEnd + 1] === '\'') {
                            stmtEnd += 2
                            continue
                        }
                        inSingle = false
                    }
                    stmtEnd++
                    continue
                }
                if (ch === '"') {
                    inDouble = true
                    stmtEnd++
                    continue
                }
                if (ch === '\'') {
                    const prev = stmtEnd > stmtStart ? text[stmtEnd - 1] : ''
                    if (!/[A-Za-z0-9_)\]}'.]/.test(prev)) {
                        inSingle = true
                    }
                    stmtEnd++
                    continue
                }
                if (text.startsWith('...', stmtEnd)) {
                    const nl = text.indexOf('\n', stmtEnd + 3)
                    stmtEnd = nl < 0 ? blockEnd : Math.min(blockEnd, nl + 1)
                    continue
                }
                if (ch === '%') {
                    const nl = text.indexOf('\n', stmtEnd)
                    stmtEnd = nl < 0 ? blockEnd : nl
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
            let inS = false
            let inD = false
            let eqOffset = -1
            let braceOpen = -1
            let braceClose = -1

            while (p < stmtEnd) {
                const ch = text[p]
                if (inD) {
                    if (ch === '"') {
                        if (p + 1 < stmtEnd && text[p + 1] === '"') {
                            p += 2
                            continue
                        }
                        inD = false
                    }
                    p++
                    continue
                }
                if (inS) {
                    if (ch === '\'') {
                        if (p + 1 < stmtEnd && text[p + 1] === '\'') {
                            p += 2
                            continue
                        }
                        inS = false
                    }
                    p++
                    continue
                }
                if (ch === '"') {
                    inD = true
                    p++
                    continue
                }
                if (ch === '\'') {
                    const prev = p > stmtStart ? text[p - 1] : ''
                    if (!/[A-Za-z0-9_)\]}'.]/.test(prev)) {
                        inS = true
                    }
                    p++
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

interface ClassifiedWorkspaceTarget {
    readonly isCallable: boolean
    readonly uri: string
    readonly name: string
    readonly qualifiedName: string
    readonly kind: OutgoingCallTargetKind
    readonly range: Range
    readonly selectionRange: Range
    readonly isVirtualEligible: boolean
}

function isClassSealed (classdefInfo: MatlabClassdefInfo, sourceIndex: SourceIndex | null): boolean {
    if (sourceIndex == null) {
        return false
    }
    const startOffset = sourceIndex.positionToOffset(classdefInfo.range.start)
    const nl = sourceIndex.text.indexOf('\n', startOffset)
    const header = sourceIndex.text.slice(startOffset, nl < 0 ? sourceIndex.text.length : nl)
    return /\bSealed\b(?:\s*=\s*true\b)?/i.test(header) && !/\bSealed\s*=\s*false\b/i.test(header)
}

function classifyWorkspaceLocation (
    uri: string,
    selectionRange: Range,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>
): ClassifiedWorkspaceTarget {
    const canonicalUri = toCanonicalFileUri(uri)
    const entry = fileInfoIndex.getEntry(canonicalUri)
    const codeInfo = entry?.codeInfo
    const fallbackStem = buildFileStem(canonicalUri)

    if (codeInfo == null) {
        return {
            isCallable: true,
            uri: canonicalUri,
            name: fallbackStem,
            qualifiedName: fallbackStem,
            kind: 'unknown',
            range: selectionRange,
            selectionRange,
            isVirtualEligible: false
        }
    }

    const sourceIndex = getSourceIndexForEntry(entry, documentManager)
    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo

    // 1. Classdef declaration itself (constructor call / class target)
    if (classdefInfo != null && isPositionWithinRange(selectionRange.start, classdefInfo.declarationNameId.range)) {
        const name = classdefInfo.declarationNameId.name
        return {
            isCallable: true,
            uri: canonicalUri,
            name,
            qualifiedName: buildQualifiedTopLevelName(codeInfo, name),
            kind: 'class',
            range: classdefInfo.range,
            selectionRange: classdefInfo.declarationNameId.range,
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
                    name: prop.name,
                    qualifiedName: `${buildQualifiedTopLevelName(codeInfo, classdefInfo.declarationNameId.name)}.${prop.name}`,
                    kind: 'unknown',
                    range: prop.range,
                    selectionRange: prop.range,
                    isVirtualEligible: false
                }
            }
        }
        for (const enumMem of classScope.enumerations.values()) {
            if (isPositionWithinRange(selectionRange.start, enumMem.range)) {
                return {
                    isCallable: false,
                    uri: canonicalUri,
                    name: enumMem.name,
                    qualifiedName: `${buildQualifiedTopLevelName(codeInfo, classdefInfo.declarationNameId.name)}.${enumMem.name}`,
                    kind: 'unknown',
                    range: enumMem.range,
                    selectionRange: enumMem.range,
                    isVirtualEligible: false
                }
            }
        }
        if (sourceIndex != null && classdefInfo.eventsBlocks.length > 0) {
            for (const ev of parseEventDeclarations(sourceIndex, classdefInfo)) {
                if (isPositionWithinRange(selectionRange.start, ev.range)) {
                    return {
                        isCallable: false,
                        uri: canonicalUri,
                        name: ev.name,
                        qualifiedName: `${buildQualifiedTopLevelName(codeInfo, classdefInfo.declarationNameId.name)}.${ev.name}`,
                        kind: 'unknown',
                        range: ev.range,
                        selectionRange: ev.range,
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
    ): ClassifiedWorkspaceTarget | null => {
        if (isPositionWithinRange(selectionRange.start, fnScope.declarationNameId.range)) {
            const name = fnScope.declarationNameId.name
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
                    const ownerEntry = ownerUri != null ? fileInfoIndex.getEntry(ownerUri) : undefined
                    const ownerSource = getSourceIndexForEntry(ownerEntry, documentManager)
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
                name,
                qualifiedName: buildCallerQualifiedName(codeInfo, fnScope, parents),
                kind,
                range: fnScope.range,
                selectionRange: fnScope.declarationNameId.range,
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
            if (methodInfo.functionScopeInfo != null && canonicalFileKey(getFunctionScopeOwnerUri(methodInfo.functionScopeInfo)) === canonicalFileKey(canonicalUri)) {
                const hit = matchFunctionRecursive(methodInfo.functionScopeInfo, [])
                if (hit != null) {
                    return hit
                }
            }
            const proto = methodInfo.prototypeDeclaration
            if (proto != null && canonicalFileKey(proto.uri) === canonicalFileKey(canonicalUri) && isPositionWithinRange(selectionRange.start, proto.declarationNameId.range)) {
                const name = proto.declarationNameId.name
                const clsName = classdefInfo?.declarationNameId.name ?? fallbackStem
                const attrs = classdefInfo != null ? classifyMethodAttributes(sourceIndex, classdefInfo, proto.range.start) : null
                const isStatic = methodInfo.isStaticMethod || attrs?.isStatic === true
                const sealedClass = classdefInfo != null && isClassSealed(classdefInfo, sourceIndex)
                return {
                    isCallable: true,
                    uri: canonicalUri,
                    name,
                    qualifiedName: `${buildQualifiedTopLevelName(codeInfo, clsName)}.${name}`,
                    kind: isStatic ? 'static_method' : 'method',
                    range: proto.range,
                    selectionRange: proto.declarationNameId.range,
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
                    name: varName,
                    qualifiedName: varName,
                    kind: 'unknown',
                    range: def.range,
                    selectionRange: def.range,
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
                name: fallbackStem,
                qualifiedName: fallbackStem,
                kind: 'unknown',
                range: selectionRange,
                selectionRange,
                isVirtualEligible: false
            }
        }
    }
    if (classScope != null) {
        for (const methodInfo of classScope.functionScopes.values()) {
            if (methodInfo.functionScopeInfo != null && isLocalVarInFn(methodInfo.functionScopeInfo)) {
                return {
                    isCallable: false,
                    uri: canonicalUri,
                    name: fallbackStem,
                    qualifiedName: fallbackStem,
                    kind: 'unknown',
                    range: selectionRange,
                    selectionRange,
                    isVirtualEligible: false
                }
            }
        }
    }

    // 5. Plain script target (`Range(0,0,0,0)`)
    const hasPrimaryFn = Array.from(codeInfo.globalScopeInfo.functionScopes.values()).some(f => f.isPublic && !f.isMethod)
    if (classScope == null && !hasPrimaryFn && selectionRange.start.line === 0 && selectionRange.start.character === 0) {
        const endLine = sourceIndex != null ? Math.max(0, sourceIndex.lineStarts.length - 1) : 0
        const fullRange = Range.create(0, 0, endLine, 0)
        return {
            isCallable: true,
            uri: canonicalUri,
            name: fallbackStem,
            qualifiedName: buildQualifiedTopLevelName(codeInfo, fallbackStem),
            kind: 'script',
            range: fullRange,
            selectionRange: Range.create(0, 0, 0, 0),
            isVirtualEligible: false
        }
    }

    return {
        isCallable: true,
        uri: canonicalUri,
        name: fallbackStem,
        qualifiedName: buildQualifiedTopLevelName(codeInfo, fallbackStem),
        kind: 'unknown',
        range: selectionRange,
        selectionRange,
        isVirtualEligible: false
    }
}

// ============================================================================
// Main Outgoing Calls Analysis Engine (Depth-1)
// ============================================================================

export async function analyzeOutgoingCalls (
    options: OutgoingCallsAnalysisOptions
): Promise<OutgoingCallsWithStatusResult> {
    let session = options.session
    let position = options.position
    const { fileInfoIndex, documentManager } = options

    // 1. Validate & resolve caller scope (including @Class prototype -> concrete @Class/method.m)
    const initialCodeInfo = session.codeInfo
    const initialClassScope = initialCodeInfo.globalScopeInfo.classScope
    const initialClassdef = initialClassScope?.classdefInfo

    if (initialClassScope != null && initialClassdef != null) {
        if (isPositionWithinRange(position, initialClassdef.declarationNameId.range)) {
            return makeUnsupportedOutgoingCallsResult(
                `Outgoing calls are not supported on classdef declaration "${initialClassdef.declarationNameId.name}"; select a method or constructor instead.`
            )
        }
        for (const prop of initialClassScope.properties.values()) {
            if (isPositionWithinRange(position, prop.range)) {
                return makeUnsupportedOutgoingCallsResult(
                    `Outgoing calls are not supported on property "${prop.name}"; select a function, method, constructor, or script.`
                )
            }
        }
        for (const enumMem of initialClassScope.enumerations.values()) {
            if (isPositionWithinRange(position, enumMem.range)) {
                return makeUnsupportedOutgoingCallsResult(
                    `Outgoing calls are not supported on enumeration member "${enumMem.name}"; select a function, method, constructor, or script.`
                )
            }
        }
        if (session.sourceIndex != null && initialClassdef.eventsBlocks.length > 0) {
            for (const ev of parseEventDeclarations(session.sourceIndex, initialClassdef)) {
                if (isPositionWithinRange(position, ev.range)) {
                    return makeUnsupportedOutgoingCallsResult(
                        `Outgoing calls are not supported on event "${ev.name}"; select a function, method, constructor, or script.`
                    )
                }
            }
        }

        // Check method prototype in classdef `methods` block
        for (const [methodName, methodInfo] of initialClassScope.functionScopes.entries()) {
            const proto = methodInfo.prototypeDeclaration
            if (
                proto != null &&
                canonicalFileKey(proto.uri) === canonicalFileKey(initialCodeInfo.uri) &&
                isPositionWithinRange(position, proto.range)
            ) {
                const concreteScope = methodInfo.functionScopeInfo
                if (concreteScope == null) {
                    return makeUnsupportedOutgoingCallsResult(
                        `Method prototype "${methodName}" has no concrete executable body to inspect for outgoing calls.`
                    )
                }
                const concreteUri = getFunctionScopeOwnerUri(concreteScope)
                if (canonicalFileKey(concreteUri) !== canonicalFileKey(initialCodeInfo.uri)) {
                    if (options.prepareSessionForUri == null) {
                        return makeUnsupportedOutgoingCallsResult(
                            `Cannot inspect external @Class method "${methodName}" without session loader.`
                        )
                    }
                    const nextSession = await options.prepareSessionForUri(concreteUri)
                    if (nextSession == null) {
                        return makeUnsupportedOutgoingCallsResult(
                            `Could not prepare analysis session for external @Class method "${methodName}".`
                        )
                    }
                    session = nextSession
                    position = concreteScope.declarationNameId.range.start
                } else {
                    position = concreteScope.declarationNameId.range.start
                }
                break
            }
        }
    }

    const codeInfo = session.codeInfo
    const sourceIndex = session.sourceIndex
    const canonicalUri = session.canonicalUri

    // Pick innermost owning scope for `position`
    let callerCtx = session.primaryOwnedScopes[0]
    for (const ctx of session.primaryOwnedScopes) {
        if (ctx.scope instanceof MatlabFunctionScopeInfo && isPositionWithinRange(position, ctx.scope.range)) {
            callerCtx = ctx
        }
    }

    const callerScope = callerCtx.scope
    const hasPrimaryPublicFn = Array.from(codeInfo.globalScopeInfo.functionScopes.values()).some(f => f.isPublic && !f.isMethod)
    if (callerScope instanceof MatlabGlobalScopeInfo) {
        if (codeInfo.globalScopeInfo.classScope != null || hasPrimaryPublicFn) {
            return makeUnsupportedOutgoingCallsResult(
                'Cursor is outside any executable function, method, or script body.'
            )
        }
    }

    // Build caller metadata
    const callerRange: Range = callerScope instanceof MatlabFunctionScopeInfo
        ? callerScope.range
        : Range.create(0, 0, sourceIndex != null ? Math.max(0, sourceIndex.lineStarts.length - 1) : 0, 0)
    const callerSelectionRange: Range = callerScope instanceof MatlabFunctionScopeInfo
        ? callerScope.declarationNameId.range
        : Range.create(0, 0, 0, 0)
    const callerName = callerScope instanceof MatlabFunctionScopeInfo
        ? callerScope.declarationNameId.name
        : buildFileStem(canonicalUri)

    const callerInfo: OutgoingCallerInfo = {
        uri: canonicalUri,
        name: callerName,
        qualifiedName: buildCallerQualifiedName(codeInfo, callerScope, callerCtx.parentFunctionScopes),
        kind: classifyCallerKind(callerScope, callerCtx.parentFunctionScopes),
        range: callerRange,
        selectionRange: callerSelectionRange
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
        if (callerScope instanceof MatlabFunctionScopeInfo && !isRangeWithinRange(r, callerScope.range)) {
            return false
        }
        if (sourceIndex != null && callerScope instanceof MatlabFunctionScopeInfo) {
            if (sourceIndex.positionToOffset(r.start) < headerEndOffset) {
                return false
            }
        }
        for (const childRange of excludedChildRanges) {
            if (isRangeWithinRange(r, childRange)) {
                return false
            }
        }
        return true
    }

    const isInArgumentsBlock = (r: Range): boolean => {
        if (!(callerScope instanceof MatlabFunctionScopeInfo)) {
            return false
        }
        return callerScope.argumentsBlocks.some(b => isRangeWithinRange(r, b))
    }

    // Aggregators
    interface MutableWorkspaceCallee {
        uri: string
        name: string
        qualifiedName: string
        kind: OutgoingCallTargetKind
        range: Range
        selectionRange: Range
        edgeKinds: Set<OutgoingCallEdgeKind>
        isVirtualDispatch: boolean
        fromRanges: Map<string, Range>
        expressions: Set<string>
    }
    interface MutableExternalCallee {
        qualifiedName: string
        kind: OutgoingCallTargetKind
        uri?: string
        fsPath?: string
        edgeKinds: Set<OutgoingCallEdgeKind>
        isVirtualDispatch: boolean
        fromRanges: Map<string, Range>
        expressions: Set<string>
    }

    const workspaceMap = new Map<string, MutableWorkspaceCallee>()
    const externalMap = new Map<string, MutableExternalCallee>()
    const unresolvedList: OutgoingUnresolvedCall[] = []
    const unresolvedDedup = new Set<string>()
    const pendingNotFoundBuiltins: Array<{
        bareName: string
        fromRange: Range
        expression: string
        edgeKind: OutgoingCallEdgeKind
        reason: string
    }> = []
    const handledStartKeys = new Set<string>()

    const recordUnresolved = (entry: OutgoingUnresolvedCall): void => {
        const key = `${rangeKey(entry.range)}|${entry.kind}|${entry.expression}`
        if (unresolvedDedup.has(key)) {
            return
        }
        unresolvedDedup.add(key)
        unresolvedList.push(entry)
    }

    const recordWorkspaceHit = (
        target: ClassifiedWorkspaceTarget,
        fromRange: Range,
        expression: string,
        edgeKind: OutgoingCallEdgeKind,
        viaInstanceDispatch: boolean
    ): void => {
        if (!target.isCallable) {
            return
        }
        const effectiveEdgeKind: OutgoingCallEdgeKind =
            edgeKind === 'direct_call' && (target.kind === 'class' || target.kind === 'constructor')
                ? 'constructor'
                : edgeKind
        const isVirtual = viaInstanceDispatch && edgeKind !== 'superclass_call' && target.isVirtualEligible
        const key = `${canonicalFileKey(target.uri)}|${target.selectionRange.start.line}:${target.selectionRange.start.character}`
        let existing = workspaceMap.get(key)
        if (existing == null) {
            existing = {
                uri: target.uri,
                name: target.name,
                qualifiedName: target.qualifiedName,
                kind: target.kind,
                range: target.range,
                selectionRange: target.selectionRange,
                edgeKinds: new Set<OutgoingCallEdgeKind>(),
                isVirtualDispatch: isVirtual,
                fromRanges: new Map<string, Range>(),
                expressions: new Set<string>()
            }
            workspaceMap.set(key, existing)
        } else if (isVirtual) {
            existing.isVirtualDispatch = true
        }
        existing.edgeKinds.add(effectiveEdgeKind)
        existing.fromRanges.set(rangeKey(fromRange), fromRange)
        existing.expressions.add(expression)
    }

    const recordExternalHit = (
        ext: NonNullable<DefinitionWithStatusResult['externalTarget']>,
        fromRange: Range,
        expression: string,
        edgeKind: OutgoingCallEdgeKind,
        viaInstanceDispatch: boolean
    ): void => {
        if (isNonCallableExternalKind(ext.kind)) {
            return
        }
        const mappedKind: OutgoingCallTargetKind = ((): OutgoingCallTargetKind => {
            switch (ext.kind) {
                case 'class': return 'class'
                case 'function': return 'function'
                case 'method': return 'method'
                case 'builtin': return 'builtin'
                case 'script': return 'script'
                default: return 'unknown'
            }
        })()
        const effectiveEdgeKind: OutgoingCallEdgeKind =
            edgeKind === 'direct_call' && mappedKind === 'class'
                ? 'constructor'
                : edgeKind
        const isVirtual = viaInstanceDispatch && edgeKind !== 'superclass_call' && mappedKind === 'method'
        const key = `${ext.qualifiedName.toLowerCase()}|${ext.uri != null ? canonicalFileKey(ext.uri) : ''}`
        let existing = externalMap.get(key)
        if (existing == null) {
            existing = {
                qualifiedName: ext.qualifiedName,
                kind: mappedKind,
                uri: ext.uri,
                fsPath: ext.fsPath,
                edgeKinds: new Set<OutgoingCallEdgeKind>(),
                isVirtualDispatch: isVirtual,
                fromRanges: new Map<string, Range>(),
                expressions: new Set<string>()
            }
            externalMap.set(key, existing)
        } else if (isVirtual) {
            existing.isVirtualDispatch = true
        }
        existing.edgeKinds.add(effectiveEdgeKind)
        existing.fromRanges.set(rangeKey(fromRange), fromRange)
        existing.expressions.add(expression)
    }

    const recordResolutionOutcome = (
        res: DefinitionWithStatusResult,
        fromRange: Range,
        expression: string,
        edgeKind: OutgoingCallEdgeKind,
        viaInstanceDispatch: boolean
    ): void => {
        if (res.status === 'resolved') {
            for (const loc of res.locations) {
                const classified = classifyWorkspaceLocation(loc.uri, loc.range, fileInfoIndex, documentManager)
                recordWorkspaceHit(classified, fromRange, expression, edgeKind, viaInstanceDispatch)
            }
            return
        }
        if (res.status === 'external' && res.externalTarget != null) {
            recordExternalHit(res.externalTarget, fromRange, expression, edgeKind, viaInstanceDispatch)
            return
        }
        if (res.status === 'ambiguous') {
            recordUnresolved({
                range: fromRange,
                expression,
                kind: 'ambiguous',
                reason: res.reason ?? `Ambiguous target for "${expression}".`,
                candidates: res.candidates
            })
            return
        }
        if (res.status === 'unsupported') {
            const isRelease = (res.reason ?? '').includes('R2019a vs R2019b+')
            recordUnresolved({
                range: fromRange,
                expression,
                kind: isRelease ? 'release_ambiguous' : 'unsupported',
                reason: res.reason ?? `Unsupported call target "${expression}".`
            })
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
        recordUnresolved({
            range: fromRange,
            expression,
            kind: 'not_found',
            reason: res.reason ?? `Could not resolve call target "${expression}".`
        })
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
        if (evalCall.scopeKey !== callerCtx.scopeKey || !isOwnedBodyRange(evalCall.range)) {
            continue
        }
        markHandledPos(evalCall.range.start)
        recordUnresolved({
            range: evalCall.range,
            expression: evalCall.expression,
            kind: 'eval_taint',
            reason: `Dynamic "${evalCall.kind}" call "${evalCall.expression}" may execute arbitrary code that cannot be statically resolved.`
        })
    }

    for (const runCall of dynamicAnalysis.runCalls) {
        if (runCall.scopeKey !== callerCtx.scopeKey || !isOwnedBodyRange(runCall.range)) {
            continue
        }
        markHandledPos(runCall.range.start)
        if (runCall.resolvedPath != null) {
            const targetUri = toCanonicalFileUri(runCall.resolvedPath)
            if (session.isUriInWorkspace(targetUri)) {
                await session.ensureFileIndexed(targetUri)
                const classified = classifyWorkspaceLocation(targetUri, Range.create(0, 0, 0, 0), fileInfoIndex, documentManager)
                recordWorkspaceHit(classified, runCall.range, runCall.expression, 'dynamic_literal_call', false)
            } else {
                recordExternalHit(
                    {
                        qualifiedName: buildFileStem(targetUri),
                        uri: targetUri,
                        fsPath: runCall.resolvedPath,
                        kind: 'script'
                    },
                    runCall.range,
                    runCall.expression,
                    'dynamic_literal_call',
                    false
                )
            }
        } else {
            recordUnresolved({
                range: runCall.range,
                expression: runCall.expression,
                kind: 'dynamic_dispatch',
                reason: runCall.unresolvedReason ?? `Dynamic run(...) script path "${runCall.expression}" cannot be statically resolved.`
            })
        }
    }

    for (const strCall of dynamicAnalysis.stringDispatchCalls) {
        if (strCall.scopeKey !== callerCtx.scopeKey || !isOwnedBodyRange(strCall.range)) {
            continue
        }
        if (strCall.kind === 'runtests' || strCall.kind === 'handle') {
            continue
        }
        markHandledPos(strCall.range.start)
        if (strCall.isUnresolved) {
            recordUnresolved({
                range: strCall.range,
                expression: strCall.expression,
                kind: 'dynamic_dispatch',
                reason: strCall.unresolvedReason ?? `Dynamic ${strCall.kind} call "${strCall.expression}" cannot be statically resolved.`
            })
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
    const { handleTaintedVars, handleTaintedFields, knownStructVars } = analyzeCallerVariableProvenance(
        callerScope,
        sourceIndex,
        isOwnedBodyRange
    )
    const isBoundVariableInCallerOrParent = (varName: string): boolean => {
        if (callerScope.variables.has(varName)) {
            return true
        }
        if (callerScope instanceof MatlabFunctionScopeInfo && (callerScope.inputArgs.has(varName) || callerScope.outputArgs.has(varName))) {
            return true
        }
        for (const parentFn of callerCtx.parentFunctionScopes) {
            if (parentFn.variables.has(varName) || parentFn.inputArgs.has(varName) || parentFn.outputArgs.has(varName)) {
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
                recordUnresolved({
                    range: callRange,
                    expression: exprText,
                    kind: 'dynamic_dispatch',
                    reason: `Dynamic member access "${exprText}" cannot be statically resolved.`
                })
                continue
            }

            // If leading component is a bound variable (e.g., captured outer struct/object inside a
            // nested or anonymous function), apply variable-receiver rules rather than treating a
            // bare struct field read `cfg.waveform.nSymbols` as an unresolved call.
            if (!recovered.isFunctionHandle && isBoundVariableInCallerOrParent(firstName)) {
                const hasParens = sourceIndex != null && isFollowedByOpenParen(sourceIndex, lastComp.range.end)
                if (sourceIndex != null && isAssignmentLhs(sourceIndex, lastComp.range.end)) {
                    continue
                }
                if (recovered.components.length === 1) {
                    if (hasParens && handleTaintedVars.has(firstName)) {
                        markHandledPos(callRange.start)
                        recordUnresolved({
                            range: callRange,
                            expression: `${firstName}(...)`,
                            kind: 'indirect_handle_call',
                            reason: `Indirect invocation through function-handle variable "${firstName}(...)" cannot be statically guaranteed to target a single callee.`
                        })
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
                    recordUnresolved({
                        range: callRange,
                        expression: `${exprText}(...)`,
                        kind: 'indirect_handle_call',
                        reason: `Indirect invocation through function-handle field "${exprText}(...)" cannot be statically resolved.`
                    })
                    continue
                }
                const receiverClass = await session.resolveReceiverClassAtScope(firstName, callRange.start)
                const isExplicitStructClass = receiverClass.kind === 'external_class' && receiverClass.qualifiedName.toLowerCase() === 'struct'
                if ((receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class') && !isExplicitStructClass) {
                    const res = await session.resolveAtPosition(lastComp.range.start)
                    if (res.status === 'resolved') {
                        const anyCallable = res.locations.some(loc =>
                            classifyWorkspaceLocation(loc.uri, loc.range, fileInfoIndex, documentManager).isCallable
                        )
                        if (anyCallable) {
                            markHandledPos(callRange.start)
                            recordResolutionOutcome(res, callRange, exprText, 'direct_call', true)
                        }
                    } else if (res.status === 'external' && res.externalTarget != null) {
                        if (!isNonCallableExternalKind(res.externalTarget.kind)) {
                            markHandledPos(callRange.start)
                            recordResolutionOutcome(res, callRange, exprText, 'direct_call', true)
                        }
                    } else if (hasParens) {
                        markHandledPos(callRange.start)
                        recordResolutionOutcome(res, callRange, exprText, 'direct_call', true)
                    }
                    continue
                }
                if (isExplicitStructClass || knownStructVars.has(firstName)) {
                    continue
                }
                if (hasParens) {
                    markHandledPos(callRange.start)
                    recordUnresolved({
                        range: callRange,
                        expression: exprText,
                        kind: 'untyped_receiver',
                        reason: `Cannot statically resolve "${exprText}(...)": receiver "${firstName}" has no statically known class type.`
                    })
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
        }
    }

    // =========================================================================
    // PASS B2: Constructor calls recorded in `codeInfo.classReferences` inside caller body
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
            // Only treat class references as outgoing calls when actually invoked (`Cls(...)`) or handled (`@Cls`)
            // (ignores `classdef Sub < Base`, `?Cls` meta-class refs, and property/argument type annotations).
            const isHandle = sourceIndex != null && isPrecededByAtSign(sourceIndex, classRef.range.start)
            const isCall = sourceIndex != null && isFollowedByOpenParen(sourceIndex, classRef.range.end)
            const isDottedStatic = sourceIndex != null && isFollowedByDot(sourceIndex, classRef.range.end)
            if (!isHandle && !isCall) {
                continue
            }
            if (isDottedStatic) {
                continue
            }
            markHandledPos(classRef.range.start)
            const edgeKind: OutgoingCallEdgeKind = isHandle ? 'function_handle' : 'constructor'
            const exprText = (isHandle ? '@' : '') + classRef.name
            const res = await session.resolveAtPosition(classRef.range.end.character > classRef.range.start.character
                ? Position.create(classRef.range.end.line, classRef.range.end.character - 1)
                : classRef.range.start)
            recordResolutionOutcome(res, classRef.range, exprText, edgeKind, false)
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

            // C1: Bare handle-tainted variable invoked as `f(...)`
            if (recovered.components.length === 1) {
                if (hasParens && handleTaintedVars.has(varName) && !isAssignmentLhs(sourceIndex, lastComp.range.end)) {
                    markHandledPos(chainRange.start)
                    recordUnresolved({
                        range: chainRange,
                        expression: `${varName}(...)`,
                        kind: 'indirect_handle_call',
                        reason: `Indirect invocation through function-handle variable "${varName}(...)" cannot be statically guaranteed to target a single callee.`
                    })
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
                recordUnresolved({
                    range: chainRange,
                    expression: `${chainText}(...)`,
                    kind: 'indirect_handle_call',
                    reason: `Indirect invocation through function-handle field "${chainText}(...)" cannot be statically resolved.`
                })
                continue
            }

            // Check static receiver type for `varName`
            const receiverClass: ResolvedClassHandle = await session.resolveReceiverClassAtScope(varName, chainRange.start)

            if (receiverClass.kind === 'ambiguous') {
                if (hasParens) {
                    markHandledPos(chainRange.start)
                    recordUnresolved({
                        range: chainRange,
                        expression: chainText,
                        kind: 'ambiguous',
                        reason: receiverClass.reason,
                        candidates: receiverClass.candidates
                    })
                }
                continue
            }

            const isExplicitStructClass = receiverClass.kind === 'external_class' && receiverClass.qualifiedName.toLowerCase() === 'struct'

            if ((receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class') && !isExplicitStructClass) {
                // Known class receiver: resolve member via Wave 7 session
                const res = await session.resolveAtPosition(lastComp.range.start)
                if (res.status === 'resolved') {
                    const anyCallable = res.locations.some(loc =>
                        classifyWorkspaceLocation(loc.uri, loc.range, fileInfoIndex, documentManager).isCallable
                    )
                    if (anyCallable) {
                        markHandledPos(chainRange.start)
                        recordResolutionOutcome(res, chainRange, chainText, 'direct_call', true)
                    }
                    // Otherwise it's a property/event/enum read or property array indexing (`obj.data(i)`) -> skip cleanly!
                } else if (res.status === 'external' && res.externalTarget != null) {
                    if (!isNonCallableExternalKind(res.externalTarget.kind)) {
                        markHandledPos(chainRange.start)
                        recordResolutionOutcome(res, chainRange, chainText, 'direct_call', true)
                    }
                } else if (hasParens) {
                    markHandledPos(chainRange.start)
                    recordResolutionOutcome(res, chainRange, chainText, 'direct_call', true)
                }
                continue
            }

            // Proven struct receiver (`struct(...)`, dotted writes, `isfield`/`isstruct`, etc.):
            // `cfg.channel.pJammer(mask)` is struct-field array indexing, NOT a method call.
            if (isExplicitStructClass || knownStructVars.has(varName)) {
                continue
            }

            // Untyped non-struct variable with `var.member(...)`: fail closed as `untyped_receiver`
            if (hasParens) {
                markHandledPos(chainRange.start)
                recordUnresolved({
                    range: chainRange,
                    expression: chainText,
                    kind: 'untyped_receiver',
                    reason: `Cannot statically resolve "${chainText}(...)": receiver "${varName}" has no statically known class type.`
                })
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
                recordExternalHit(
                    {
                        qualifiedName: pending.bareName,
                        kind: 'builtin'
                    },
                    pending.fromRange,
                    pending.expression,
                    pending.edgeKind,
                    false
                )
            } else {
                recordUnresolved({
                    range: pending.fromRange,
                    expression: pending.expression,
                    kind: 'not_found',
                    reason: pending.reason
                })
            }
        }
    }

    // =========================================================================
    // Finalize Deterministic Output & Tri-State Completeness
    // =========================================================================
    const workspaceCallees: OutgoingWorkspaceCallee[] = Array.from(workspaceMap.values())
        .map(item => {
            const sortedFrom = Array.from(item.fromRanges.values()).sort(compareRanges)
            return {
                uri: item.uri,
                name: item.name,
                qualifiedName: item.qualifiedName,
                kind: item.kind,
                range: item.range,
                selectionRange: item.selectionRange,
                edgeKinds: Array.from(item.edgeKinds).sort(),
                isVirtualDispatch: item.isVirtualDispatch,
                fromRanges: sortedFrom,
                expressions: Array.from(item.expressions).sort()
            }
        })
        .sort((a, b) => {
            const cmp = compareRanges(a.fromRanges[0], b.fromRanges[0])
            return cmp !== 0 ? cmp : a.qualifiedName.localeCompare(b.qualifiedName)
        })

    const externalCallees: OutgoingExternalCallee[] = Array.from(externalMap.values())
        .map(item => {
            const sortedFrom = Array.from(item.fromRanges.values()).sort(compareRanges)
            return {
                qualifiedName: item.qualifiedName,
                kind: item.kind,
                ...(item.uri != null ? { uri: item.uri } : {}),
                ...(item.fsPath != null ? { fsPath: item.fsPath } : {}),
                edgeKinds: Array.from(item.edgeKinds).sort(),
                isVirtualDispatch: item.isVirtualDispatch,
                fromRanges: sortedFrom,
                expressions: Array.from(item.expressions).sort()
            }
        })
        .sort((a, b) => {
            const cmp = compareRanges(a.fromRanges[0], b.fromRanges[0])
            return cmp !== 0 ? cmp : a.qualifiedName.localeCompare(b.qualifiedName)
        })

    const unresolvedCalls = [...unresolvedList].sort((a, b) => compareRanges(a.range, b.range))

    if (unresolvedCalls.length > 0) {
        const kindCounts = new Map<OutgoingCallUnresolvedKind, number>()
        for (const u of unresolvedCalls) {
            kindCounts.set(u.kind, (kindCounts.get(u.kind) ?? 0) + 1)
        }
        const summary = Array.from(kindCounts.entries())
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([k, n]) => `${n} ${k}`)
            .join(', ')
        return {
            status: 'partial',
            reason: `Outgoing calls for "${callerInfo.qualifiedName}" are partial due to ${unresolvedCalls.length} unresolved call site(s) (${summary}).`,
            analysisScope: 'targeted_depth_one',
            caller: callerInfo,
            workspaceCallees,
            externalCallees,
            unresolvedCalls
        }
    }

    return {
        status: 'complete',
        analysisScope: 'targeted_depth_one',
        caller: callerInfo,
        workspaceCallees,
        externalCallees,
        unresolvedCalls: []
    }
}
