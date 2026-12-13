// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import {
    DefinitionParams,
    ErrorCodes,
    HoverParams,
    Location,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    FunctionOrUnboundIdentifier,
    FunctionParentScope,
    Identifier,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange
} from '../../indexing/FileInfoIndex'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import {
    ExternalClassMetadata,
    ExternalClassMetadataProvider
} from '../../indexing/ClassHierarchyIndex'
import {
    AccessAttributeValue,
    ActiveImportsSnapshot,
    classifyMethodAttributes,
    EMPTY_SCOPE_IMPORT_TABLE,
    parseEventDeclarations,
    parsePersistentDeclarations,
    parseScopeImports,
    recoverClassRefMember,
    recoverDottedChainAt,
    RecoveredDottedChain,
    ScopeImportTable,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex,
    splitClassRefComponents
} from '../../indexing/MatlabSourceRecovery'
import {
    analyzeFileMetaClassReferences,
    parseArgumentsBlockTypes,
    parseTypedProperties
} from '../../indexing/DynamicDispatchAnalyzer'
import { findOpenDocumentByUri } from '../../indexing/CrossFileReferenceEngine'
import * as SymbolSearchService from '../../indexing/SymbolSearchService'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver, { PathResolutionResult } from './PathResolver'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import Logger from '../../logging/Logger'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    getAssociatedClassdefUriFromClassFolder,
    isPathWithinFolder,
    joinNormalizedPath,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'

export type DefinitionStatus = 'resolved' | 'external' | 'ambiguous' | 'unsupported' | 'not_found'

export type ExternalDefinitionTargetKind =
    | 'class'
    | 'function'
    | 'method'
    | 'property'
    | 'event'
    | 'builtin'
    | 'script'
    | 'unknown'

export interface ExternalDefinitionTargetInfo {
    readonly qualifiedName: string
    readonly uri?: string
    readonly fsPath?: string
    readonly kind?: ExternalDefinitionTargetKind
}

export interface DefinitionCandidateInfo {
    readonly label: string
    readonly uri?: string
    readonly range?: Range
}

export interface DefinitionWithStatusResult {
    readonly locations: Location[]
    readonly status: DefinitionStatus
    readonly reason?: string
    readonly externalTarget?: ExternalDefinitionTargetInfo
    readonly candidates?: DefinitionCandidateInfo[]
}

export interface DefinitionDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly indexer: Indexer
    readonly documentIndexer: DocumentIndexer
    readonly pathResolver: PathResolver
    readonly workspaceIndexer?: WorkspaceIndexer
    readonly pathSynchronizer?: PathSynchronizer
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly renameEnvProvider?: RenameEnvironmentProvider
}

interface ScopedVisitContext {
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeKey: string
    readonly importTable: ScopeImportTable
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly parentImportTables: readonly ScopeImportTable[]
}

type ResolvedClassHandle =
    | {
        readonly kind: 'workspace_class'
        readonly canonicalKey: string
        readonly uri: string
        readonly qualifiedName: string
        readonly codeInfo: MatlabCodeInfo
        readonly classInfo: MatlabClassInfo
        readonly classdefInfo: MatlabClassdefInfo
        readonly sourceIndex: SourceIndex | null
    }
    | {
        readonly kind: 'external_class'
        readonly qualifiedName: string
        readonly uri?: string
        readonly fsPath?: string
        readonly metadata: ExternalClassMetadata | null
    }
    | {
        readonly kind: 'ambiguous'
        readonly reason: string
        readonly candidates: DefinitionCandidateInfo[]
    }
    | {
        readonly kind: 'not_found'
    }

type ResolvedMemberOutcome =
    | {
        readonly kind: 'workspace'
        readonly locations: Location[]
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalDefinitionTargetInfo
        readonly locations: Location[]
        readonly reason: string
    }
    | {
        readonly kind: 'ambiguous'
        readonly reason: string
        readonly candidates: DefinitionCandidateInfo[]
    }
    | {
        readonly kind: 'not_found'
    }

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const MATLAB_CONTROL_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])
const SCOPE_TAINT_BUILTINS = new Set(['eval', 'evalc', 'evalin', 'assignin', 'run'])
const BUILTIN_PRIMITIVE_TYPES = new Set([
    'double', 'single', 'logical', 'char', 'string', 'cell', 'struct',
    'table', 'timetable', 'datetime', 'duration', 'calendarduration',
    'categorical', 'function_handle', 'int8', 'uint8', 'int16', 'uint16',
    'int32', 'uint32', 'int64', 'uint64', 'numeric'
])

function getGlobalScopeOf (scope: FunctionParentScope): MatlabGlobalScopeInfo {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return scope
    }
    return getGlobalScopeOf(scope.parentScope)
}

function getScopeUri (scope: FunctionParentScope): string {
    return getGlobalScopeOf(scope).codeInfo.uri
}

function getImportAmbiguityForAlias (
    activeImports: ActiveImportsSnapshot | null | undefined,
    alias: string
): readonly string[] {
    if (activeImports == null) {
        return []
    }
    if (activeImports.hasGlobalAmbiguity !== undefined || activeImports.ambiguousAliases !== undefined) {
        const globalReasons = activeImports.hasGlobalAmbiguity === true
            ? (activeImports.globalAmbiguityReasons ?? activeImports.ambiguityReasons)
            : []
        const aliasReasons = activeImports.ambiguousAliases?.get(alias) ?? []
        if (globalReasons.length === 0) {
            return aliasReasons
        }
        if (aliasReasons.length === 0) {
            return globalReasons
        }
        return [...globalReasons, ...aliasReasons]
    }
    return activeImports.isAmbiguous ? activeImports.ambiguityReasons : []
}

function findFunctionHeaderEndOffset (
    sourceIndex: SourceIndex,
    scope: MatlabFunctionScopeInfo
): number {
    const text = sourceIndex.text
    const nameEnd = sourceIndex.positionToOffset(scope.declarationNameId.range.end)
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, nameEnd)
    if (!wsAfterName.unterminatedContinuation && text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedParens(text, wsAfterName.offset)
        if (afterParen >= 0) {
            return afterParen
        }
    }
    return nameEnd
}

function getRootBodyAssignments (
    varName: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): readonly Identifier[] {
    const varInfo = scope.variables.get(varName)
    if (varInfo == null) {
        return []
    }
    const headerEndOffset = (scope instanceof MatlabFunctionScopeInfo && sourceIndex != null)
        ? findFunctionHeaderEndOffset(sourceIndex, scope)
        : null
    return varInfo.definitions.filter(def => {
        if (def.components.length !== 1) {
            return false
        }
        if (scope instanceof MatlabFunctionScopeInfo) {
            if (headerEndOffset != null && sourceIndex != null) {
                if (sourceIndex.positionToOffset(def.range.start) < headerEndOffset) {
                    return false
                }
            } else if (def.range.start.line === scope.range.start.line) {
                return false
            }
            if (scope.argumentsBlocks.some(b => isPositionWithinRange(def.range.start, b))) {
                return false
            }
        }
        return true
    })
}

function hasRootBodyAssignment (
    varName: string,
    scope: MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): boolean {
    return getRootBodyAssignments(varName, scope, sourceIndex).length > 0
}

/**
 * Inspects `arguments` blocks in `scope` for declarations of `varName`, checking both
 * explicit class type annotations and default value initializers (`varName = expr`).
 *
 * Returns:
 * - `'non_struct'` if any declaration gives `varName` an explicit non-`struct` class type
 *   or a default initializer that is not provably `struct` / `struct(...)` (or if `sourceIndex`
 *   is unavailable while `argumentsBlocks` exist).
 * - `'struct'` if a declaration explicitly types or initializes `varName` as `struct`.
 * - `'none'` otherwise (including Name-Value field declarations like `options.field = 1`).
 */
function inspectArgumentsDefaultInitializer (
    varName: string,
    scope: MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): 'none' | 'struct' | 'non_struct' {
    if (scope.argumentsBlocks.length === 0) {
        return 'none'
    }
    if (sourceIndex == null) {
        return 'non_struct'
    }
    const text = sourceIndex.text
    let sawStruct = false

    for (const argBlock of scope.argumentsBlocks) {
        const startOffset = sourceIndex.positionToOffset(argBlock.start)
        const endOffset = sourceIndex.positionToOffset(argBlock.end)
        const kw = readIdentifierAt(text, startOffset)
        if (kw == null || kw.name !== 'arguments') {
            continue
        }

        // Advance past `arguments` and optional attributes `(Input)` / `(Repeating)` / `(Output)`
        let bodyStart = kw.endOffset
        const wsAfterKw = skipHorizontalWhitespaceAndContinuations(text, bodyStart)
        if (wsAfterKw.unterminatedContinuation) {
            return 'non_struct'
        }
        bodyStart = wsAfterKw.offset
        if (bodyStart < endOffset && text[bodyStart] === '(') {
            const afterAttr = skipBalancedParens(text, bodyStart)
            if (afterAttr < 0 || afterAttr > endOffset) {
                return 'non_struct'
            }
            bodyStart = afterAttr
            const wsAfterAttr = skipHorizontalWhitespaceAndContinuations(text, bodyStart)
            if (wsAfterAttr.unterminatedContinuation) {
                return 'non_struct'
            }
            bodyStart = wsAfterAttr.offset
        }
        if (bodyStart < endOffset && text[bodyStart] === '%') {
            while (bodyStart < endOffset && text[bodyStart] !== '\n') {
                bodyStart += 1
            }
        }
        if (bodyStart < endOffset && (text[bodyStart] === ';' || text[bodyStart] === ',' || text[bodyStart] === '\n')) {
            bodyStart += 1
        }

        // Trim trailing `end` keyword
        let bodyEnd = endOffset
        while (bodyEnd > bodyStart && /\s/.test(text[bodyEnd - 1])) {
            bodyEnd -= 1
        }
        if (
            bodyEnd - 3 >= bodyStart &&
            text.slice(bodyEnd - 3, bodyEnd) === 'end' &&
            (bodyEnd - 3 === bodyStart || !IDENT_CONT_RE.test(text[bodyEnd - 4]))
        ) {
            bodyEnd -= 3
        }
        if (bodyEnd <= bodyStart) {
            continue
        }

        // Split block body into logical statements (stripping comments and joining `...` continuations)
        const statements: string[] = []
        let buf = ''
        let depth = 0
        let i = bodyStart
        while (i < bodyEnd) {
            const ch = text[i]
            if (ch === '"') {
                const start = i
                i += 1
                while (i < bodyEnd && text[i] !== '\n') {
                    if (text[i] === '"') {
                        if (text[i + 1] === '"') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                buf += text.slice(start, i)
                continue
            }
            if (ch === '\'') {
                const prev = i > bodyStart ? text[i - 1] : ''
                const isTranspose = IDENT_CONT_RE.test(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
                if (!isTranspose) {
                    const start = i
                    i += 1
                    while (i < bodyEnd && text[i] !== '\n') {
                        if (text[i] === '\'') {
                            if (text[i + 1] === '\'') {
                                i += 2
                                continue
                            }
                            i += 1
                            break
                        }
                        i += 1
                    }
                    buf += text.slice(start, i)
                    continue
                }
            }
            if (ch === '%') {
                // Handle MATLAB block comments (`%{` alone on a line ... `%}` alone on a line)
                const lineStart = text.lastIndexOf('\n', i - 1) + 1
                const lineEndIdx = text.indexOf('\n', i)
                const lineEnd = lineEndIdx < 0 || lineEndIdx > bodyEnd ? bodyEnd : lineEndIdx
                if (text.slice(lineStart, lineEnd).trim() === '%{') {
                    let blockDepth = 1
                    i = lineEnd < bodyEnd ? lineEnd + 1 : bodyEnd
                    while (i < bodyEnd && blockDepth > 0) {
                        const nextNl = text.indexOf('\n', i)
                        const curEnd = nextNl < 0 || nextNl > bodyEnd ? bodyEnd : nextNl
                        const trimmedLine = text.slice(i, curEnd).trim()
                        if (trimmedLine === '%{') {
                            blockDepth += 1
                        } else if (trimmedLine === '%}') {
                            blockDepth -= 1
                        }
                        i = curEnd < bodyEnd ? curEnd + 1 : bodyEnd
                    }
                    continue
                }
                while (i < bodyEnd && text[i] !== '\n') {
                    i += 1
                }
                continue
            }
            if (text.startsWith('...', i)) {
                while (i < bodyEnd && text[i] !== '\n') {
                    i += 1
                }
                if (i < bodyEnd && text[i] === '\n') {
                    i += 1
                }
                buf += ' '
                continue
            }
            if (ch === '(' || ch === '[' || ch === '{') {
                depth += 1
                buf += ch
                i += 1
                continue
            }
            if (ch === ')' || ch === ']' || ch === '}') {
                depth = Math.max(0, depth - 1)
                buf += ch
                i += 1
                continue
            }
            if (depth === 0 && (ch === '\n' || ch === ';' || ch === ',')) {
                const trimmed = buf.trim()
                if (trimmed.length > 0) {
                    statements.push(trimmed)
                }
                buf = ''
                i += 1
                continue
            }
            buf += ch
            i += 1
        }
        const trailing = buf.trim()
        if (trailing.length > 0) {
            statements.push(trailing)
        }

        for (const stmt of statements) {
            const leadingId = readIdentifierAt(stmt, 0)
            if (leadingId == null || leadingId.name !== varName) {
                continue
            }
            let pos = leadingId.endOffset
            while (pos < stmt.length && (stmt[pos] === ' ' || stmt[pos] === '\t')) {
                pos += 1
            }
            // Name-Value struct field syntax (`options.field = ...`): does not initialize/type root `options`
            if (stmt[pos] === '.') {
                continue
            }

            // Locate top-level default initializer `=`
            let eqIdx = -1
            let scanDepth = 0
            let k = pos
            while (k < stmt.length) {
                const ch = stmt[k]
                if (ch === '"') {
                    k += 1
                    while (k < stmt.length) {
                        if (stmt[k] === '"') {
                            if (stmt[k + 1] === '"') {
                                k += 2
                                continue
                            }
                            k += 1
                            break
                        }
                        k += 1
                    }
                    continue
                }
                if (ch === '\'') {
                    const prev = k > 0 ? stmt[k - 1] : ''
                    const isTranspose = IDENT_CONT_RE.test(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
                    if (!isTranspose) {
                        k += 1
                        while (k < stmt.length) {
                            if (stmt[k] === '\'') {
                                if (stmt[k + 1] === '\'') {
                                    k += 2
                                    continue
                                }
                                k += 1
                                break
                            }
                            k += 1
                        }
                        continue
                    }
                }
                if (ch === '(' || ch === '[' || ch === '{') {
                    scanDepth += 1
                } else if (ch === ')' || ch === ']' || ch === '}') {
                    scanDepth = Math.max(0, scanDepth - 1)
                } else if (
                    scanDepth === 0 &&
                    ch === '=' &&
                    stmt[k + 1] !== '=' &&
                    (k === 0 || (stmt[k - 1] !== '~' && stmt[k - 1] !== '<' && stmt[k - 1] !== '>'))
                ) {
                    eqIdx = k
                    break
                }
                k += 1
            }

            // Check optional explicit class type in declaration portion: `varName (dims)? ClassName ({validators})?`
            const declPart = (eqIdx >= 0 ? stmt.slice(pos, eqIdx) : stmt.slice(pos)).trim()
            let declPos = 0
            if (declPart[declPos] === '(') {
                const afterDim = skipBalancedParens(declPart, declPos)
                if (afterDim < 0) {
                    return 'non_struct'
                }
                declPos = afterDim
                while (declPos < declPart.length && (declPart[declPos] === ' ' || declPart[declPos] === '\t')) {
                    declPos += 1
                }
            }
            if (declPos < declPart.length && IDENT_START_RE.test(declPart[declPos])) {
                let typeEnd = declPos + 1
                while (typeEnd < declPart.length && (IDENT_CONT_RE.test(declPart[typeEnd]) || declPart[typeEnd] === '.')) {
                    typeEnd += 1
                }
                const declaredType = declPart.slice(declPos, typeEnd)
                if (declaredType.toLowerCase() !== 'struct') {
                    return 'non_struct'
                }
                sawStruct = true
            }

            if (eqIdx >= 0) {
                const rhs = stmt.slice(eqIdx + 1).trim()
                const rhsId = readIdentifierAt(rhs, 0)
                if (rhsId == null || rhsId.name.toLowerCase() !== 'struct') {
                    return 'non_struct'
                }
                let afterRhsId = rhsId.endOffset
                while (afterRhsId < rhs.length && (rhs[afterRhsId] === ' ' || rhs[afterRhsId] === '\t')) {
                    afterRhsId += 1
                }
                if (afterRhsId === rhs.length) {
                    sawStruct = true
                } else if (rhs[afterRhsId] === '(') {
                    const afterParen = skipBalancedParens(rhs, afterRhsId)
                    if (afterParen < 0 || rhs.slice(afterParen).trim().length > 0) {
                        return 'non_struct'
                    }
                    sawStruct = true
                } else {
                    return 'non_struct'
                }
            }
        }
    }

    return sawStruct ? 'struct' : 'none'
}

function computeActiveDocumentRootUri (canonicalUri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(canonicalUri)
    if (fsPath == null) {
        return null
    }
    let dir = dirnameNormalizedPath(fsPath)
    for (let depth = 0; depth < 32; depth++) {
        const sepIdx = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'))
        const base = sepIdx >= 0 ? dir.slice(sepIdx + 1) : dir
        if (!base.startsWith('+') && !base.startsWith('@') && base.toLowerCase() !== 'private') {
            break
        }
        const parent = dirnameNormalizedPath(dir)
        if (parent === dir || parent.length === 0) {
            break
        }
        dir = parent
    }
    // Never treat a filesystem/drive root (e.g. `C:/` or `/`) as a local project root
    if (dir.length === 0 || dirnameNormalizedPath(dir) === dir) {
        return null
    }
    return toCanonicalFileUri(dir)
}

function locationsMatch (a: readonly Location[], b: readonly Location[]): boolean {
    if (a.length !== b.length) {
        return false
    }
    for (let i = 0; i < a.length; i++) {
        const la = a[i]
        const lb = b[i]
        if (
            canonicalFileKey(la.uri) !== canonicalFileKey(lb.uri) ||
            la.range.start.line !== lb.range.start.line ||
            la.range.start.character !== lb.range.start.character ||
            la.range.end.line !== lb.range.end.line ||
            la.range.end.character !== lb.range.end.character
        ) {
            return false
        }
    }
    return true
}

function definitionResultsMatch (a: DefinitionWithStatusResult, b: DefinitionWithStatusResult): boolean {
    if (a.status !== b.status) {
        return false
    }
    if (a.status === 'resolved') {
        return locationsMatch(a.locations, b.locations)
    }
    if (a.status === 'external') {
        return a.externalTarget?.qualifiedName === b.externalTarget?.qualifiedName &&
            (a.externalTarget?.uri != null ? canonicalFileKey(a.externalTarget.uri) : '') ===
                (b.externalTarget?.uri != null ? canonicalFileKey(b.externalTarget.uri) : '') &&
            locationsMatch(a.locations, b.locations)
    }
    if (a.status === 'ambiguous') {
        const aLabels = (a.candidates ?? []).map(c => c.label).sort().join('|')
        const bLabels = (b.candidates ?? []).map(c => c.label).sort().join('|')
        return aLabels === bLabels && (aLabels.length > 0 || a.reason === b.reason)
    }
    return true
}

function getDirectPresumedClassInstanceName (functionScope: MatlabFunctionScopeInfo): string | null {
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

function functionScopeHasShadowingDeclaration (
    scope: MatlabFunctionScopeInfo,
    firstComponentName: string,
    checkForGlobals: boolean
): boolean {
    return scope.inputArgs.has(firstComponentName) ||
        scope.outputArgs.has(firstComponentName) ||
        (checkForGlobals && scope.globals.has(firstComponentName))
}

function getSourceIndexForEntry (
    entry: Readonly<FileIndexEntry> | undefined,
    documentManager?: TextDocuments<TextDocument>
): SourceIndex | null {
    if (entry?.normalizedSourceText != null) {
        return new SourceIndex(entry.normalizedSourceText)
    }
    if (entry != null && documentManager != null) {
        const openDoc = findOpenDocumentByUri(documentManager, entry.uri)
        if (openDoc != null) {
            return new SourceIndex(normalizeMatlabSourceText(openDoc.getText()))
        }
    }
    return null
}

function deduplicateLocations (locations: readonly Location[]): Location[] {
    const seen = new Set<string>()
    const result: Location[] = []
    for (const loc of locations) {
        const canonical = Location.create(toCanonicalFileUri(loc.uri), loc.range)
        const key = `${canonicalFileKey(canonical.uri)}|${canonical.range.start.line}:${canonical.range.start.character}-${canonical.range.end.line}:${canonical.range.end.character}`
        if (!seen.has(key)) {
            seen.add(key)
            result.push(canonical)
        }
    }
    return result
}

function collectOwnedScopes (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    inheritNestedImports: boolean
): ScopedVisitContext[] {
    const contexts: ScopedVisitContext[] = []
    const fileKey = canonicalFileKey(codeInfo.uri)

    const globalImports = sourceIndex != null
        ? parseScopeImports(sourceIndex, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks, undefined, codeInfo.uri, inheritNestedImports)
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
            ? parseScopeImports(sourceIndex, fnScope, codeInfo.conditionalBlocks, parentImports, codeInfo.uri, inheritNestedImports)
            : EMPTY_SCOPE_IMPORT_TABLE

        contexts.push({
            scope: fnScope,
            scopeKey,
            importTable: imports,
            parentFunctionScopes,
            parentImportTables
        })

        const nextParents = [...parentFunctionScopes, fnScope]
        const nextParentImports = [...parentImportTables, inheritNestedImports ? imports : EMPTY_SCOPE_IMPORT_TABLE]
        for (const [nestedName, nestedInfo] of fnScope.functionScopes.entries()) {
            if (nestedInfo.functionScopeInfo != null) {
                visitFunctionScope(
                    nestedInfo.functionScopeInfo,
                    `${scopeKey}>${nestedName}`,
                    nextParents,
                    nextParentImports,
                    inheritNestedImports ? imports : undefined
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

function findEnclosingScopeContext (
    contexts: readonly ScopedVisitContext[],
    position: Position
): ScopedVisitContext {
    let best = contexts[0]
    let bestSpan = Number.POSITIVE_INFINITY

    for (const ctx of contexts) {
        if (ctx.scope instanceof MatlabFunctionScopeInfo && isPositionWithinRange(position, ctx.scope.range)) {
            const span = (ctx.scope.range.end.line - ctx.scope.range.start.line) * 100000 +
                (ctx.scope.range.end.character - ctx.scope.range.start.character)
            if (span < bestSpan) {
                bestSpan = span
                best = ctx
            }
        }
    }
    return best
}

function getPreferredMethodLocation (methodInfo: MatlabFunctionInfo): Location | null {
    // Prefer concrete implementation (@Class/method.m or inline) over prototype declaration
    if (methodInfo.functionScopeInfo != null) {
        return Location.create(
            toCanonicalFileUri(getScopeUri(methodInfo.functionScopeInfo)),
            methodInfo.functionScopeInfo.declarationNameId.range
        )
    }
    if (methodInfo.prototypeDeclaration != null) {
        return Location.create(
            toCanonicalFileUri(methodInfo.prototypeDeclaration.uri),
            methodInfo.prototypeDeclaration.declarationNameId.range
        )
    }
    return null
}

function getClassdefDeclarationLocation (classdefInfo: MatlabClassdefInfo): Location {
    return Location.create(
        toCanonicalFileUri(classdefInfo.parentScope.codeInfo.uri),
        classdefInfo.declarationNameId.range
    )
}

function readIdentifierAt (text: string, offset: number): { name: string, endOffset: number } | null {
    if (offset < 0 || offset >= text.length || !IDENT_START_RE.test(text[offset])) {
        return null
    }
    let end = offset + 1
    while (end < text.length && IDENT_CONT_RE.test(text[end])) {
        end += 1
    }
    return { name: text.slice(offset, end), endOffset: end }
}

function readDottedIdentifierAt (
    sourceIndex: SourceIndex,
    startOffset: number
): { qualifiedName: string, components: NamedRange[], endOffset: number } | null {
    const text = sourceIndex.text
    const first = readIdentifierAt(text, startOffset)
    if (first == null) {
        return null
    }
    const components: NamedRange[] = [{
        name: first.name,
        range: sourceIndex.rangeFromOffsets(startOffset, first.endOffset)
    }]
    let cur = first.endOffset

    while (cur < text.length) {
        const wsDot = skipHorizontalWhitespaceAndContinuations(text, cur)
        if (wsDot.unterminatedContinuation || text[wsDot.offset] !== '.') {
            break
        }
        // Do not consume `...` continuation as a dot operator
        if (text.startsWith('...', wsDot.offset)) {
            break
        }
        const wsNext = skipHorizontalWhitespaceAndContinuations(text, wsDot.offset + 1)
        if (wsNext.unterminatedContinuation) {
            break
        }
        const next = readIdentifierAt(text, wsNext.offset)
        if (next == null) {
            break
        }
        components.push({
            name: next.name,
            range: sourceIndex.rangeFromOffsets(wsNext.offset, next.endOffset)
        })
        cur = next.endOffset
    }

    return {
        qualifiedName: components.map(c => c.name).join('.'),
        components,
        endOffset: cur
    }
}

function skipBalancedParens (text: string, openOffset: number): number {
    if (text[openOffset] !== '(') {
        return -1
    }
    let depth = 0
    let i = openOffset
    while (i < text.length) {
        const ch = text[i]
        if (ch === '"') {
            i += 1
            while (i < text.length && text[i] !== '\n') {
                if (text[i] === '"') {
                    if (text[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    i += 1
                    break
                }
                i += 1
            }
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? text[i - 1] : ''
            const isTranspose = IDENT_CONT_RE.test(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
            if (!isTranspose) {
                i += 1
                while (i < text.length && text[i] !== '\n') {
                    if (text[i] === '\'') {
                        if (text[i + 1] === '\'') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                continue
            }
        }
        if (ch === '%') {
            while (i < text.length && text[i] !== '\n') {
                i += 1
            }
            continue
        }
        if (ch === '(') {
            depth += 1
        } else if (ch === ')') {
            depth -= 1
            if (depth === 0) {
                return i + 1
            }
        }
        i += 1
    }
    return -1
}

function hasNestedMutationOfVar (fnScope: MatlabFunctionScopeInfo, varName: string): boolean {
    for (const nestedInfo of fnScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        const nestedVar = nestedScope.variables.get(varName)
        if (nestedVar != null && nestedVar.definitions.length > 0) {
            return true
        }
        if (hasNestedMutationOfVar(nestedScope, varName)) {
            return true
        }
    }
    return false
}

function hasScopeDynamicTaint (scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): boolean {
    for (const builtinName of SCOPE_TAINT_BUILTINS) {
        if (scope.functionOrUnboundReferences.has(builtinName)) {
            return true
        }
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        for (const nested of scope.functionScopes.values()) {
            if (nested.functionScopeInfo != null && hasScopeDynamicTaint(nested.functionScopeInfo)) {
                return true
            }
        }
    }
    return false
}

function hasEnclosingVariableBinding (
    name: string,
    ctx: ScopedVisitContext,
    sourceIndex: SourceIndex | null,
    inheritNestedImports: boolean
): boolean {
    const scopeHasVar = (fnScope: MatlabFunctionScopeInfo): boolean => (
        fnScope.variables.has(name) ||
        fnScope.globals.has(name) ||
        fnScope.inputArgs.has(name) ||
        fnScope.outputArgs.has(name) ||
        (sourceIndex != null && parsePersistentDeclarations(sourceIndex, fnScope).has(name))
    )

    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        return ctx.scope.variables.has(name) || ctx.scope.globals.has(name)
    }

    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]

    if (!inheritNestedImports) {
        return scopeChain.some(scopeHasVar)
    }

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        if (scopeHasVar(scopeChain[i])) {
            return true
        }
        if (importChain[i].getOwnExactByAlias().has(name)) {
            return false
        }
    }
    return false
}

function getOwnOrInheritedVariableScope (
    varName: string,
    ctx: ScopedVisitContext,
    sourceIndex: SourceIndex | null
): MatlabGlobalScopeInfo | MatlabFunctionScopeInfo {
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        return ctx.scope
    }
    let owner: MatlabFunctionScopeInfo = ctx.scope
    for (let i = ctx.parentFunctionScopes.length - 1; i >= 0; i--) {
        if (functionScopeHasShadowingDeclaration(owner, varName, true)) {
            break
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, owner).has(varName)) {
            break
        }
        const parentScope = ctx.parentFunctionScopes[i]
        if (
            parentScope.variables.has(varName) ||
            parentScope.inputArgs.has(varName) ||
            parentScope.outputArgs.has(varName) ||
            parentScope.globals.has(varName)
        ) {
            owner = parentScope
        }
    }
    return owner
}

interface SuperclassDispatchSite {
    readonly methodName: string
    readonly methodRange: Range
    readonly superClassQualifiedName: string
    readonly superClassComponents: readonly NamedRange[]
    readonly cursorTarget: 'method' | 'superclass'
    readonly selectedSuperComponentIndex: number
}

/**
 * Detects explicit MATLAB superclass dispatch syntax at or immediately surrounding `position`:
 *   - `obj.method@SuperClass(...)` / `obj.method@pkg.SuperClass(...)`
 *   - `method@SuperClass(obj, ...)` / `method@pkg.SuperClass(obj, ...)`
 */
function inspectSuperclassDispatchAtPosition (
    sourceIndex: SourceIndex,
    position: Position
): SuperclassDispatchSite | null {
    const text = sourceIndex.text
    const offset = sourceIndex.positionToOffset(position)

    // Find enclosing identifier around cursor (allowing end-of-identifier cursor placement)
    let idStart = offset
    if (idStart >= text.length || !IDENT_CONT_RE.test(text[idStart])) {
        if (idStart > 0 && IDENT_CONT_RE.test(text[idStart - 1])) {
            idStart -= 1
        } else {
            return null
        }
    }
    while (idStart > 0 && IDENT_CONT_RE.test(text[idStart - 1])) {
        idStart -= 1
    }
    const idAtCursor = readIdentifierAt(text, idStart)
    if (idAtCursor == null) {
        return null
    }

    // Case 1: Cursor is on `method` immediately followed by `@SuperClass`
    const wsAfter = skipHorizontalWhitespaceAndContinuations(text, idAtCursor.endOffset)
    if (!wsAfter.unterminatedContinuation && text[wsAfter.offset] === '@') {
        const wsAfterAt = skipHorizontalWhitespaceAndContinuations(text, wsAfter.offset + 1)
        if (!wsAfterAt.unterminatedContinuation) {
            const superDotted = readDottedIdentifierAt(sourceIndex, wsAfterAt.offset)
            if (superDotted != null) {
                return {
                    methodName: idAtCursor.name,
                    methodRange: sourceIndex.rangeFromOffsets(idStart, idAtCursor.endOffset),
                    superClassQualifiedName: superDotted.qualifiedName,
                    superClassComponents: superDotted.components,
                    cursorTarget: 'method',
                    selectedSuperComponentIndex: superDotted.components.length - 1
                }
            }
        }
    }

    // Case 2: Cursor is on `SuperClass` or a component of `pkg.SuperClass` preceded by `<method>@`
    // Walk backward across dotted chain to find the start of `pkg.SuperClass`
    let chainStart = idStart
    while (chainStart > 0) {
        let j = chainStart - 1
        while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) {
            j -= 1
        }
        if (j >= 0 && text[j] === '.') {
            if (j >= 2 && text.slice(j - 2, j + 1) === '...') {
                break
            }
            let k = j - 1
            while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) {
                k -= 1
            }
            if (k >= 0 && IDENT_CONT_RE.test(text[k])) {
                let prevIdStart = k
                while (prevIdStart > 0 && IDENT_CONT_RE.test(text[prevIdStart - 1])) {
                    prevIdStart -= 1
                }
                if (IDENT_START_RE.test(text[prevIdStart])) {
                    chainStart = prevIdStart
                    continue
                }
            }
        }
        break
    }

    // Check if immediately preceded by `<methodIdent>@` (and NOT just a function handle `@fn`!)
    let atIdx = chainStart - 1
    while (atIdx >= 0 && (text[atIdx] === ' ' || text[atIdx] === '\t')) {
        atIdx -= 1
    }
    if (atIdx < 1 || text[atIdx] !== '@') {
        return null
    }
    let beforeAt = atIdx - 1
    while (beforeAt >= 0 && (text[beforeAt] === ' ' || text[beforeAt] === '\t')) {
        beforeAt -= 1
    }
    if (beforeAt < 0 || !IDENT_CONT_RE.test(text[beforeAt])) {
        return null
    }
    let methodStart = beforeAt
    while (methodStart > 0 && IDENT_CONT_RE.test(text[methodStart - 1])) {
        methodStart -= 1
    }
    const methodIdent = readIdentifierAt(text, methodStart)
    if (methodIdent == null || methodIdent.endOffset !== beforeAt + 1 || MATLAB_CONTROL_KEYWORDS.has(methodIdent.name)) {
        return null
    }

    const superDotted = readDottedIdentifierAt(sourceIndex, chainStart)
    if (superDotted == null) {
        return null
    }
    const selectedSuperIdx = superDotted.components.findIndex(c => isPositionWithinRange(position, c.range))
    if (selectedSuperIdx < 0) {
        return null
    }

    return {
        methodName: methodIdent.name,
        methodRange: sourceIndex.rangeFromOffsets(methodStart, methodIdent.endOffset),
        superClassQualifiedName: superDotted.qualifiedName,
        superClassComponents: superDotted.components,
        cursorTarget: 'superclass',
        selectedSuperComponentIndex: selectedSuperIdx
    }
}

/**
 * Extracts a single unambiguous local constructor RHS class expression if `varName`
 * is assigned exactly once as a root variable (`varName = ClassName(...)` or `varName = ClassName;`)
 * in `scope`, with no nested mutations, no parameter/global/persistent binding, and no `eval`/`run` taint.
 */
function extractSingleAssignmentConstructorExpr (
    varName: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): { expr: string, sitePosition: Position } | null {
    if (sourceIndex == null) {
        return null
    }
    if (hasScopeDynamicTaint(scope)) {
        return null
    }
    if (scope.globals.has(varName)) {
        return null
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        if (scope.inputArgs.has(varName)) {
            return null
        }
        if (parsePersistentDeclarations(sourceIndex, scope).has(varName)) {
            return null
        }
        if (hasNestedMutationOfVar(scope, varName)) {
            return null
        }
    }

    const varInfo = scope.variables.get(varName)
    if (varInfo == null) {
        return null
    }

    // Root assignments (`obj = ...`) have components.length === 1;
    // ignore function header output-arg placeholder if any (`function obj = foo()`),
    // using header-end offset so compact one-line bodies (`function obj = Foo(), obj = Bar(); end`) are caught.
    const rootDefs = getRootBodyAssignments(varName, scope, sourceIndex)

    if (rootDefs.length !== 1) {
        return null
    }

    const singleDef = rootDefs[0]
    const text = sourceIndex.text
    const defStart = sourceIndex.positionToOffset(singleDef.range.start)
    const defEnd = sourceIndex.positionToOffset(singleDef.range.end)

    // Ensure `varName` is NOT inside a multi-output LHS `[varName, b] = ...`
    let prev = defStart - 1
    while (prev >= 0 && (text[prev] === ' ' || text[prev] === '\t')) {
        prev -= 1
    }
    if (prev >= 0 && (text[prev] === '[' || text[prev] === ',')) {
        return null
    }

    const wsEq = skipHorizontalWhitespaceAndContinuations(text, defEnd)
    if (wsEq.unterminatedContinuation || text[wsEq.offset] !== '=' || text[wsEq.offset + 1] === '=') {
        return null
    }

    const wsRhs = skipHorizontalWhitespaceAndContinuations(text, wsEq.offset + 1)
    if (wsRhs.unterminatedContinuation) {
        return null
    }

    const rhsDotted = readDottedIdentifierAt(sourceIndex, wsRhs.offset)
    if (rhsDotted == null) {
        return null
    }

    // Verify RHS is either `DottedClass(...)` or bare `DottedClass` with no chained operators/calls
    let afterRhs = rhsDotted.endOffset
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, afterRhs)
    if (wsAfterName.unterminatedContinuation) {
        return null
    }
    if (text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedParens(text, wsAfterName.offset)
        if (afterParen < 0) {
            return null
        }
        afterRhs = afterParen
    } else {
        afterRhs = wsAfterName.offset
    }

    const wsTerm = skipHorizontalWhitespaceAndContinuations(text, afterRhs)
    if (wsTerm.unterminatedContinuation) {
        return null
    }
    const termCh = text[wsTerm.offset]
    if (
        wsTerm.offset < text.length &&
        termCh !== ';' &&
        termCh !== ',' &&
        termCh !== '\n' &&
        termCh !== '%'
    ) {
        return null
    }

    // First component of RHS must not be shadowed by a variable in this scope
    const rhsFirst = rhsDotted.components[0].name
    if (
        scope.variables.has(rhsFirst) ||
        scope.globals.has(rhsFirst) ||
        (scope instanceof MatlabFunctionScopeInfo && (scope.inputArgs.has(rhsFirst) || scope.outputArgs.has(rhsFirst)))
    ) {
        return null
    }

    return {
        expr: rhsDotted.qualifiedName,
        sitePosition: singleDef.range.start
    }
}

async function isDirectoryPath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isDirectory()
    } catch {
        return false
    }
}

async function isFilePath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isFile()
    } catch {
        return false
    }
}

class DefinitionProvider {
    constructor (private readonly deps: DefinitionDependencies) {}

    /**
     * Handles standard LSP `textDocument/definition` requests.
     * Preserves backward-compatible graceful `[]` when MATLAB or the document is unavailable,
     * while benefiting from Wave 7 semantic resolution for all workspace and external `.m` targets.
     */
    async handleDefinitionRequest (
        params: DefinitionParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Location[]> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            return []
        }

        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.Definition, 'No document')
            return []
        }

        try {
            const result = await this.resolveDefinitionWithStatus(textDocument, params.position, documentManager)
            if (result.status === 'ambiguous' || result.status === 'unsupported') {
                Logger.warn(
                    `textDocument/definition returned ${result.status}` +
                    (result.reason != null ? `: ${result.reason}` : '')
                )
            }
            return result.locations
        } catch (err) {
            Logger.error(`Error handling textDocument/definition: ${String(err)}`)
            return []
        }
    }

    /**
     * Handles custom `matlab/definitionWithStatus` requests returning structured status
     * (`resolved | external | ambiguous | unsupported | not_found`), exact member ranges,
     * and external MATLAB/toolbox metadata. Hard failures throw LSP ResponseError.
     */
    async handleDefinitionWithStatusRequest (
        params: DefinitionParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.Definition, 'No document')
            throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${params.textDocument.uri}`)
        }

        return await this.resolveDefinitionWithStatus(textDocument, params.position, documentManager)
    }

    /**
     * Resolves definition status for passive `textDocument/hover` requests without
     * launching MATLAB, showing lifecycle popups, or blocking on an in-progress startup.
     */
    async resolveDefinitionForHover (
        params: HoverParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult | null> {
        const lm = this.deps.matlabLifecycleManager
        const hasSession = typeof lm.hasEstablishedMatlabSession === 'function'
            ? lm.hasEstablishedMatlabSession()
            : lm.isMatlabConnected()
        if (!hasSession || !lm.isMatlabConnected()) {
            return null
        }
        try {
            const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
            if (textDocument == null) {
                return null
            }

            return await this.resolveDefinitionWithStatus(textDocument, params.position, documentManager)
        } catch (err) {
            Logger.error(`Error resolving definition for hover: ${String(err)}`)
            return null
        }
    }

    private async resolveDefinitionWithStatus (
        textDocument: TextDocument,
        position: Position,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult> {
        const canonicalUri = toCanonicalFileUri(textDocument.uri)

        // Targeted on-demand readiness: drain any pending watched-file mutations
        // and flush open-buffer AST parses WITHOUT joining an active full-workspace scan.
        if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.awaitPendingMutations === 'function') {
            await this.deps.workspaceIndexer.awaitPendingMutations()
        }
        const flushOpenDocumentParse = async (doc: TextDocument): Promise<boolean> => {
            if (typeof this.deps.documentIndexer.ensureDocumentParsed === 'function') {
                return await this.deps.documentIndexer.ensureDocumentParsed(doc)
            }
            return await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(doc)
        }
        const flushedTarget = await flushOpenDocumentParse(textDocument)
        if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
        } else {
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
        }

        const targetEntry = this.deps.fileInfoIndex.getEntry(canonicalUri)
        if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
            const reason = targetEntry?.status === 'skippedSizeLimit'
                ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
            reportTelemetry(RequestType.Definition, 'File not indexed')
            throw new ResponseError(ErrorCodes.InternalError, reason)
        }

        const syncedClassFolders = new Set<string>()
        const ensureFileIndexed = async (uri: string): Promise<Readonly<FileIndexEntry> | undefined> => {
            const targetCanonical = toCanonicalFileUri(uri)
            const openDoc = findOpenDocumentByUri(documentManager, targetCanonical)
            if (openDoc != null) {
                await flushOpenDocumentParse(openDoc)
            } else {
                const existing = this.deps.fileInfoIndex.getEntry(targetCanonical)
                if (existing == null || (existing.status == null && existing.lifecycleState === 'closed')) {
                    if (typeof this.deps.indexer.indexFileFromDisk === 'function') {
                        await this.deps.indexer.indexFileFromDisk(targetCanonical)
                    } else if (typeof this.deps.indexer.indexFile === 'function') {
                        await this.deps.indexer.indexFile(targetCanonical)
                    }
                }
            }

            let entry = this.deps.fileInfoIndex.getEntry(targetCanonical)
            const classDefFolder = entry?.codeInfo?.classDefFolder ??
                (() => {
                    const assoc = getAssociatedClassdefUriFromClassFolder(targetCanonical)
                    if (assoc == null) {
                        return undefined
                    }
                    const assocFs = tryGetNormalizedFsPath(assoc)
                    return assocFs != null ? toCanonicalFileUri(dirnameNormalizedPath(assocFs)) : undefined
                })()

            if (classDefFolder != null) {
                const folderKey = canonicalFileKey(classDefFolder)
                if (!syncedClassFolders.has(folderKey)) {
                    syncedClassFolders.add(folderKey)
                    if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.indexClassFolderSiblings === 'function') {
                        await this.deps.workspaceIndexer.indexClassFolderSiblings(classDefFolder, { doNotJoinActiveWorkspaceScan: true })
                    } else if (typeof this.deps.indexer.indexFolders === 'function') {
                        await this.deps.indexer.indexFolders([classDefFolder])
                    }
                    entry = this.deps.fileInfoIndex.getEntry(targetCanonical)
                }
            }

            return entry
        }

        // Ensure @Class siblings for the active document itself if it is inside an @Class folder
        if (targetEntry.codeInfo.classDefFolder != null || getAssociatedClassdefUriFromClassFolder(canonicalUri) != null) {
            await ensureFileIndexed(canonicalUri)
        }

        const refreshedEntry = this.deps.fileInfoIndex.getEntry(canonicalUri)
        const codeInfo = refreshedEntry?.status === 'ok' ? refreshedEntry.codeInfo : undefined
        if (codeInfo == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                refreshedEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`
            )
        }

        const sourceIndex = getSourceIndexForEntry(refreshedEntry, documentManager)
        let releaseMode: 'r2019b_plus' | 'pre_r2019b' | 'unknown' = 'unknown'
        if (this.deps.renameEnvProvider != null) {
            const envInfo = await this.deps.renameEnvProvider.getEnvironmentInfo()
            if (envInfo != null) {
                releaseMode = envInfo.isR2019bOrLater ? 'r2019b_plus' : 'pre_r2019b'
            }
        }
        const inheritNestedImports = releaseMode !== 'pre_r2019b'

        let pathEpoch = this.deps.pathSynchronizer?.getPathEpoch() ?? 0
        if (this.deps.pathSynchronizer != null && typeof this.deps.pathSynchronizer.ensurePathReady === 'function') {
            try {
                pathEpoch = await this.deps.pathSynchronizer.ensurePathReady()
            } catch (err) {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `MATLAB path synchronization failed: ${String(err)}`
                )
            }
        }

        const workspaceFolderUris = this.deps.workspaceIndexer != null &&
            typeof this.deps.workspaceIndexer.getWorkspaceFolderUris === 'function'
            ? this.deps.workspaceIndexer.getWorkspaceFolderUris()
            : []
        const activeDocKey = canonicalFileKey(canonicalUri)
        const activeDocRootUri = computeActiveDocumentRootUri(canonicalUri)
        const openDocKeys = new Set<string>(documentManager.all().map(d => canonicalFileKey(d.uri)))

        const isUriInWorkspace = (uri: string): boolean => {
            if (workspaceFolderUris.length > 0) {
                return workspaceFolderUris.some(root => isPathWithinFolder(uri, root))
            }
            // No workspace folders configured (single-file / folderless session):
            // treat only the active document, open documents, and files within the active document's root
            // as local user code so MATLAB toolbox / external paths are still classified as `external`.
            const key = canonicalFileKey(uri)
            if (key === activeDocKey || openDocKeys.has(key)) {
                return true
            }
            if (activeDocRootUri != null) {
                return isPathWithinFolder(uri, activeDocRootUri)
            }
            return false
        }

        const primaryOwnedScopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
        const preR2019bOwnedScopes = releaseMode === 'unknown'
            ? collectOwnedScopes(codeInfo, sourceIndex, false)
            : null
        let ownedScopes = primaryOwnedScopes
        let enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

        reportTelemetry(RequestType.Definition)

        // =====================================================================
        // Helper: Private Folder Resolution (`<dir>/private/<name>.m` or `@Class/private/`)
        // =====================================================================
        const resolvePrivateFile = async (bareName: string, contextUri: string): Promise<string | null> => {
            if (bareName.includes('.')) {
                return null
            }
            const candidateDirs: string[] = []
            const ctxFs = tryGetNormalizedFsPath(contextUri)
            if (ctxFs != null) {
                candidateDirs.push(dirnameNormalizedPath(ctxFs))
            }
            const ctxEntry = this.deps.fileInfoIndex.getEntry(contextUri)
            const classFolder = ctxEntry?.codeInfo?.classDefFolder
            if (classFolder != null) {
                const classFolderFs = tryGetNormalizedFsPath(classFolder)
                if (classFolderFs != null && !candidateDirs.some(d => canonicalFileKey(d) === canonicalFileKey(classFolderFs))) {
                    candidateDirs.push(classFolderFs)
                }
            }

            const openDocsByKey = new Map<string, TextDocument>()
            for (const doc of documentManager.all()) {
                openDocsByKey.set(canonicalFileKey(doc.uri), doc)
            }

            for (const dir of candidateDirs) {
                const privateDir = joinNormalizedPath(dir, 'private')
                const directFile = joinNormalizedPath(privateDir, `${bareName}.m`)
                const directUri = toCanonicalFileUri(directFile)
                if (openDocsByKey.has(canonicalFileKey(directUri)) || await isFilePath(directFile)) {
                    return directUri
                }
                const privateClassFile = joinNormalizedPath(joinNormalizedPath(privateDir, `@${bareName}`), `${bareName}.m`)
                const privateClassUri = toCanonicalFileUri(privateClassFile)
                if (openDocsByKey.has(canonicalFileKey(privateClassUri)) || await isFilePath(privateClassFile)) {
                    return privateClassUri
                }
            }
            return null
        }

        // =====================================================================
        // Helper: PathResolver wrapper distinguishing file / directory / not_found
        // =====================================================================
        const resolveExpressionFile = async (
            expr: string,
            contextUri: string
        ): Promise<PathResolutionResult | { status: 'directory', fsPath: string }> => {
            const res = await this.deps.pathResolver.resolvePathDetailed(expr, contextUri, '')
            if (res.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `PathResolver failed while resolving "${expr}": ${res.message}`
                )
            }
            if (res.status !== 'resolved') {
                return res
            }
            if (await isDirectoryPath(res.fsPath)) {
                return { status: 'directory', fsPath: res.fsPath }
            }
            return res
        }

        // =====================================================================
        // Helper: Resolve a class name -> workspace_class | external_class | ambiguous | not_found
        // =====================================================================
        const resolveClassByName = async (
            rawClassName: string,
            contextUri: string,
            activeImports?: ActiveImportsSnapshot
        ): Promise<ResolvedClassHandle> => {
            if (BUILTIN_PRIMITIVE_TYPES.has(rawClassName.toLowerCase())) {
                return {
                    kind: 'external_class',
                    qualifiedName: rawClassName,
                    metadata: null
                }
            }
            const rawParts = rawClassName.split('.')
            const aliasAmbiguityReasons = getImportAmbiguityForAlias(activeImports, rawParts[0])
            if (aliasAmbiguityReasons.length > 0) {
                return {
                    kind: 'ambiguous',
                    reason: `Ambiguous import prevents resolving class "${rawClassName}": ${aliasAmbiguityReasons.join('; ')}`,
                    candidates: []
                }
            }
            const tryResolveSingleClassExpr = async (expr: string): Promise<Exclude<ResolvedClassHandle, { kind: 'ambiguous' }>> => {
                // 1. Bare name in enclosing private/ folder (e.g., private/HelperClass.m)
                if (!expr.includes('.')) {
                    const privateUri = await resolvePrivateFile(expr, contextUri)
                    if (privateUri != null && isUriInWorkspace(privateUri)) {
                        const entry = await ensureFileIndexed(privateUri)
                        const ci = entry?.status === 'ok' ? entry.codeInfo : undefined
                        const classScope = ci?.globalScopeInfo.classScope
                        const classdefInfo = classScope?.classdefInfo
                        if (ci != null && classScope != null && classdefInfo != null) {
                            const pkg = ci.package
                            const qName = pkg.length > 0 ? `${pkg}.${classdefInfo.declarationNameId.name}` : classdefInfo.declarationNameId.name
                            return {
                                kind: 'workspace_class',
                                canonicalKey: canonicalFileKey(ci.uri),
                                uri: ci.uri,
                                qualifiedName: qName,
                                codeInfo: ci,
                                classInfo: classScope,
                                classdefInfo,
                                sourceIndex: getSourceIndexForEntry(entry, documentManager)
                            }
                        }
                    }
                }

                // 2. PathResolver lookup
                const pathRes = await resolveExpressionFile(expr, contextUri)
                if (pathRes.status === 'resolved') {
                    if (isUriInWorkspace(pathRes.uri) && FileNameUtils.isMFile(pathRes.fsPath)) {
                        const entry = await ensureFileIndexed(pathRes.uri)
                        const ci = entry?.status === 'ok' ? entry.codeInfo : undefined
                        const classScope = ci?.globalScopeInfo.classScope
                        const classdefInfo = classScope?.classdefInfo
                        if (ci != null && classScope != null && classdefInfo != null) {
                            const pkg = ci.package
                            const qName = pkg.length > 0 ? `${pkg}.${classdefInfo.declarationNameId.name}` : classdefInfo.declarationNameId.name
                            return {
                                kind: 'workspace_class',
                                canonicalKey: canonicalFileKey(ci.uri),
                                uri: ci.uri,
                                qualifiedName: qName,
                                codeInfo: ci,
                                classInfo: classScope,
                                classdefInfo,
                                sourceIndex: getSourceIndexForEntry(entry, documentManager)
                            }
                        }
                        return { kind: 'not_found' }
                    }

                    // Outside workspace (MATLAB toolbox / external path): query MVM metadata to verify it's a class
                    if (this.deps.externalMetadataProvider != null) {
                        const metaRes = await this.deps.externalMetadataProvider.getMetadata(expr, pathEpoch)
                        if (metaRes.status === 'ok') {
                            return {
                                kind: 'external_class',
                                qualifiedName: metaRes.metadata.name,
                                uri: pathRes.uri,
                                fsPath: pathRes.fsPath,
                                metadata: metaRes.metadata
                            }
                        }
                    }
                    return { kind: 'not_found' }
                }

                // 3. Built-in / MVM-only external class (e.g., handle, RandStream, matlab.unittest.TestCase)
                if (this.deps.externalMetadataProvider != null) {
                    const metaRes = await this.deps.externalMetadataProvider.getMetadata(expr, pathEpoch)
                    if (metaRes.status === 'ok') {
                        return {
                            kind: 'external_class',
                            qualifiedName: metaRes.metadata.name,
                            metadata: metaRes.metadata
                        }
                    }
                }

                return { kind: 'not_found' }
            }

            // Build candidate expressions honoring MATLAB import semantics:
            // Exact import wins exclusively (no fallback); multiple matching wildcard imports are ambiguous.
            if (activeImports != null) {
                const exact = activeImports.exactByAlias.get(rawParts[0])
                if (exact != null) {
                    const expanded = rawParts.length > 1 ? `${exact}.${rawParts.slice(1).join('.')}` : exact
                    return await tryResolveSingleClassExpr(expanded)
                }

                if (activeImports.wildcardPrefixes.length > 0) {
                    const wildcardHits: Array<Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>> = []
                    const seenHitKeys = new Set<string>()
                    for (const prefix of activeImports.wildcardPrefixes) {
                        const cand = `${prefix}.${rawClassName}`
                        const hit = await tryResolveSingleClassExpr(cand)
                        if (hit.kind === 'workspace_class' || hit.kind === 'external_class') {
                            const hitKey = hit.kind === 'workspace_class' ? hit.canonicalKey : `ext:${hit.qualifiedName}`
                            if (!seenHitKeys.has(hitKey)) {
                                seenHitKeys.add(hitKey)
                                wildcardHits.push(hit)
                            }
                        }
                    }
                    if (wildcardHits.length === 1) {
                        return wildcardHits[0]
                    }
                    if (wildcardHits.length > 1) {
                        return {
                            kind: 'ambiguous',
                            reason: `Multiple wildcard imports match class "${rawClassName}": ${wildcardHits.map(h => h.qualifiedName).join(', ')}.`,
                            candidates: wildcardHits.map(h => ({
                                label: h.qualifiedName,
                                uri: h.uri,
                                range: h.kind === 'workspace_class' ? h.classdefInfo.declarationNameId.range : undefined
                            }))
                        }
                    }
                }
            }

            return await tryResolveSingleClassExpr(rawClassName)
        }

        // =====================================================================
        // Helper: Caller Class Context & Access Checking (for Step 7 instance dispatch)
        // =====================================================================
        const callerClassInfo = codeInfo.globalScopeInfo.classScope ?? codeInfo.associatedClassInfo
        const callerClassdef = callerClassInfo?.classdefInfo
        const callerClassUri = callerClassdef != null ? callerClassdef.parentScope.codeInfo.uri : null
        const callerClassKey = callerClassUri != null ? canonicalFileKey(callerClassUri) : null
        const callerClassQualifiedName = callerClassdef != null
            ? (callerClassdef.parentScope.codeInfo.package.length > 0
                    ? `${callerClassdef.parentScope.codeInfo.package}.${callerClassdef.declarationNameId.name}`
                    : callerClassdef.declarationNameId.name)
            : null

        let cachedCallerAncestors: { keys: Set<string>, names: Set<string> } | null = null
        const getCallerAncestors = async (): Promise<{ keys: Set<string>, names: Set<string> }> => {
            if (cachedCallerAncestors != null) {
                return cachedCallerAncestors
            }
            const keys = new Set<string>()
            const names = new Set<string>()
            if (callerClassKey != null && callerClassdef != null && callerClassQualifiedName != null) {
                keys.add(callerClassKey)
                names.add(callerClassQualifiedName)
                const visited = new Set<string>([callerClassKey])
                const walk = async (curClassdef: MatlabClassdefInfo, curUri: string): Promise<void> => {
                    for (const baseRef of curClassdef.baseClasses) {
                        const resolved = await resolveClassByName(baseRef.name, curUri, undefined)
                        if (resolved.kind === 'workspace_class') {
                            if (!visited.has(resolved.canonicalKey)) {
                                visited.add(resolved.canonicalKey)
                                keys.add(resolved.canonicalKey)
                                names.add(resolved.qualifiedName)
                                await walk(resolved.classdefInfo, resolved.uri)
                            }
                        } else if (resolved.kind === 'external_class') {
                            names.add(resolved.qualifiedName)
                            if (resolved.metadata != null) {
                                for (const sup of resolved.metadata.transitiveSuperclasses) {
                                    names.add(sup)
                                }
                            }
                        }
                    }
                }
                await walk(callerClassdef, callerClassdef.parentScope.codeInfo.uri)
            }
            cachedCallerAncestors = { keys, names }
            return cachedCallerAncestors
        }

        const isAccessAllowedFromCaller = async (
            access: AccessAttributeValue,
            definingClassKey: string | null,
            definingClassQualifiedName: string
        ): Promise<boolean> => {
            if (access === 'public') {
                return true
            }
            if (access === 'unknown') {
                return false
            }
            if (callerClassKey == null) {
                return false
            }
            if (definingClassKey != null && callerClassKey === definingClassKey) {
                return true
            }
            if (access === 'private') {
                return false
            }
            const ancestors = await getCallerAncestors()
            if (access === 'protected') {
                return (definingClassKey != null && ancestors.keys.has(definingClassKey)) ||
                    ancestors.names.has(definingClassQualifiedName)
            }
            // Access = {?Friend1, ?Friend2}: defining class, listed friend classes, and subclasses of friend classes
            if (ancestors.names.has(definingClassQualifiedName)) {
                return true
            }
            for (const friend of access.allowedClasses) {
                if (ancestors.names.has(friend)) {
                    return true
                }
                const friendShort = friend.split('.').pop()
                if (friendShort != null && callerClassQualifiedName != null) {
                    const callerShort = callerClassQualifiedName.split('.').pop()
                    if (friend === callerClassQualifiedName || (!friend.includes('.') && friendShort === callerShort)) {
                        return true
                    }
                }
            }
            return false
        }

        // =====================================================================
        // Helper: On-demand external `.m` indexing to recover exact declaration ranges
        // =====================================================================
        const resolveExternalMFileLocation = async (
            fileUri: string,
            fileFsPath: string,
            symbolName: string,
            memberOnly: boolean
        ): Promise<{ location: Location, inferredKind?: ExternalDefinitionTargetKind }> => {
            const canonicalTargetUri = toCanonicalFileUri(fileUri)
            const fallbackLoc = Location.create(canonicalTargetUri, Range.create(0, 0, 0, 0))
            if (!FileNameUtils.isMFile(fileFsPath)) {
                return { location: fallbackLoc }
            }
            try {
                const extEntry = await ensureFileIndexed(fileUri)
                const extCodeInfo = extEntry?.status === 'ok' ? extEntry.codeInfo : undefined
                if (extCodeInfo == null) {
                    return { location: fallbackLoc }
                }
                const extClassScope = extCodeInfo.globalScopeInfo.classScope
                if (!memberOnly) {
                    if (extClassScope?.classdefInfo?.declarationNameId.name === symbolName) {
                        return {
                            location: getClassdefDeclarationLocation(extClassScope.classdefInfo),
                            inferredKind: 'class'
                        }
                    }
                    const extPrimaryFn = extCodeInfo.globalScopeInfo.functionScopes.get(symbolName)
                    if (extPrimaryFn?.isPublic === true && extPrimaryFn.functionScopeInfo != null && !extPrimaryFn.isMethod) {
                        return {
                            location: Location.create(canonicalTargetUri, extPrimaryFn.functionScopeInfo.declarationNameId.range),
                            inferredKind: 'function'
                        }
                    }
                }
                const extOwnerClass = extClassScope ?? extCodeInfo.associatedClassInfo
                const extOwnerClassdef = extOwnerClass?.classdefInfo
                if (extOwnerClass != null && extOwnerClassdef != null) {
                    const extOwnerUri = extOwnerClassdef.parentScope.codeInfo.uri
                    const extOwnerEntry = this.deps.fileInfoIndex.getEntry(extOwnerUri)
                    const extSourceIndex = getSourceIndexForEntry(extOwnerEntry, documentManager)
                    const method = extOwnerClass.functionScopes.get(symbolName)
                    if (method != null && !method.isConstructor) {
                        const methodLoc = getPreferredMethodLocation(method)
                        if (methodLoc != null) {
                            return { location: methodLoc, inferredKind: 'method' }
                        }
                    }
                    const prop = extOwnerClass.properties.get(symbolName)
                    if (prop != null) {
                        return { location: Location.create(toCanonicalFileUri(extOwnerUri), prop.range), inferredKind: 'property' }
                    }
                    const enumMember = extOwnerClass.enumerations.get(symbolName)
                    if (enumMember != null) {
                        return { location: Location.create(toCanonicalFileUri(extOwnerUri), enumMember.range), inferredKind: 'property' }
                    }
                    if (extSourceIndex != null && extOwnerClassdef.eventsBlocks.length > 0) {
                        const ev = parseEventDeclarations(extSourceIndex, extOwnerClassdef).find(e => e.name === symbolName)
                        if (ev != null) {
                            return { location: Location.create(toCanonicalFileUri(extOwnerUri), ev.range), inferredKind: 'event' }
                        }
                    }
                }
                if (!memberOnly && extClassScope == null && extCodeInfo.globalScopeInfo.functionScopes.size === 0) {
                    return { location: fallbackLoc, inferredKind: 'script' }
                }
            } catch {
                // External files may be unreadable, oversized, or unparseable; gracefully fall back to (0,0)
            }
            return { location: fallbackLoc }
        }

        // =====================================================================
        // Helper: Look up member on a single workspace class (methods, properties, enums, events)
        // =====================================================================
        const findDirectMemberInWorkspaceClass = async (
            cls: Extract<ResolvedClassHandle, { kind: 'workspace_class' }>,
            memberName: string,
            instanceDispatchOnly: boolean = false
        ): Promise<Location | null> => {
            const method = cls.classInfo.functionScopes.get(memberName)
            if (method != null && !method.isConstructor) {
                if (instanceDispatchOnly) {
                    if (method.isStaticMethod) {
                        return null
                    }
                    let memberPos: Position | null = null
                    if (method.prototypeDeclaration != null) {
                        memberPos = method.prototypeDeclaration.range.start
                    } else if (
                        method.functionScopeInfo != null &&
                        canonicalFileKey(getScopeUri(method.functionScopeInfo.parentScope)) === cls.canonicalKey
                    ) {
                        memberPos = method.functionScopeInfo.range.start
                    }
                    if (memberPos != null) {
                        const attrs = classifyMethodAttributes(cls.sourceIndex, cls.classdefInfo, memberPos)
                        if (attrs?.isStatic === true) {
                            return null
                        }
                        const accessLevel: AccessAttributeValue = attrs?.accessLevel ?? 'public'
                        if (!(await isAccessAllowedFromCaller(accessLevel, cls.canonicalKey, cls.qualifiedName))) {
                            return null
                        }
                    }
                }
                const methodLoc = getPreferredMethodLocation(method)
                if (methodLoc != null) {
                    return methodLoc
                }
            }

            if (instanceDispatchOnly) {
                // Function-syntax `name(obj)` never dispatches to properties, enums, or events
                return null
            }

            const prop = cls.classInfo.properties.get(memberName)
            if (prop != null) {
                return Location.create(toCanonicalFileUri(cls.uri), prop.range)
            }

            const enumMember = cls.classInfo.enumerations.get(memberName)
            if (enumMember != null) {
                return Location.create(toCanonicalFileUri(cls.uri), enumMember.range)
            }

            if (cls.sourceIndex != null && cls.classdefInfo.eventsBlocks.length > 0) {
                const events = parseEventDeclarations(cls.sourceIndex, cls.classdefInfo)
                const ev = events.find(e => e.name === memberName)
                if (ev != null) {
                    return Location.create(toCanonicalFileUri(cls.uri), ev.range)
                }
            }

            return null
        }

        // =====================================================================
        // Helper: Upward Class Hierarchy Member Lookup (handles overrides, diamond, external)
        // =====================================================================
        const resolveMemberInClassHierarchy = async (
            startClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>,
            memberName: string,
            visited: Set<string> = new Set(),
            instanceDispatchOnly: boolean = false
        ): Promise<ResolvedMemberOutcome> => {
            const visitKey = startClass.kind === 'workspace_class'
                ? startClass.canonicalKey
                : `ext:${startClass.qualifiedName}`
            if (visited.has(visitKey)) {
                return { kind: 'not_found' }
            }
            visited.add(visitKey)

            if (startClass.kind === 'external_class') {
                const meta = startClass.metadata
                if (meta != null) {
                    const extMethod = meta.methods.find(m => m.name === memberName)
                    if (extMethod != null) {
                        const defining = extMethod.definingClass.length > 0 ? extMethod.definingClass : meta.name
                        if (instanceDispatchOnly) {
                            const definingShort = defining.split('.').pop()
                            if (extMethod.isStatic || extMethod.name === definingShort) {
                                return { kind: 'not_found' }
                            }
                            if (!(await isAccessAllowedFromCaller(extMethod.access, null, defining))) {
                                return { kind: 'not_found' }
                            }
                        }
                        const qualifiedName = `${defining}.${memberName}`
                        const resolvedExt = await resolveExpressionFile(defining, canonicalUri)
                        const isSameClass = defining === meta.name
                        const extUri = resolvedExt.status === 'resolved'
                            ? resolvedExt.uri
                            : (isSameClass ? startClass.uri : undefined)
                        const extFsPath = resolvedExt.status === 'resolved'
                            ? resolvedExt.fsPath
                            : (isSameClass ? startClass.fsPath : undefined)
                        let locations: Location[] = []
                        let finalUri = extUri
                        let finalFsPath = extFsPath
                        if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                            const exact = await resolveExternalMFileLocation(extUri, extFsPath, memberName, true)
                            locations = [exact.location]
                            finalUri = exact.location.uri
                            finalFsPath = tryGetNormalizedFsPath(exact.location.uri) ?? extFsPath
                        }
                        return {
                            kind: 'external',
                            externalTarget: {
                                qualifiedName,
                                uri: finalUri,
                                fsPath: finalFsPath,
                                kind: 'method'
                            },
                            locations,
                            reason: `Method "${qualifiedName}" is declared in external MATLAB class "${defining}".`
                        }
                    }
                    if (!instanceDispatchOnly) {
                        const extProp = meta.properties.find(p => p.name === memberName)
                        if (extProp != null) {
                            const defining = extProp.definingClass.length > 0 ? extProp.definingClass : meta.name
                            const qualifiedName = `${defining}.${memberName}`
                            const resolvedExt = await resolveExpressionFile(defining, canonicalUri)
                            const isSameClass = defining === meta.name
                            const extUri = resolvedExt.status === 'resolved'
                                ? resolvedExt.uri
                                : (isSameClass ? startClass.uri : undefined)
                            const extFsPath = resolvedExt.status === 'resolved'
                                ? resolvedExt.fsPath
                                : (isSameClass ? startClass.fsPath : undefined)
                            let locations: Location[] = []
                            let finalUri = extUri
                            let finalFsPath = extFsPath
                            if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                                const exact = await resolveExternalMFileLocation(extUri, extFsPath, memberName, true)
                                locations = [exact.location]
                                finalUri = exact.location.uri
                                finalFsPath = tryGetNormalizedFsPath(exact.location.uri) ?? extFsPath
                            }
                            return {
                                kind: 'external',
                                externalTarget: {
                                    qualifiedName,
                                    uri: finalUri,
                                    fsPath: finalFsPath,
                                    kind: 'property'
                                },
                                locations,
                                reason: `Property "${qualifiedName}" is declared in external MATLAB class "${defining}".`
                            }
                        }
                    }
                }
                return { kind: 'not_found' }
            }

            // Check defining class first (overrides win over superclasses)
            const directLoc = await findDirectMemberInWorkspaceClass(startClass, memberName, instanceDispatchOnly)
            if (directLoc != null) {
                return { kind: 'workspace', locations: [directLoc] }
            }

            // Walk upward through direct superclasses
            const workspaceHits = new Map<string, { loc: Location, label: string }>()
            const externalHits = new Map<string, Extract<ResolvedMemberOutcome, { kind: 'external' }>>()
            const ambiguousReasons: string[] = []
            const ambiguousCandidates: DefinitionCandidateInfo[] = []

            for (const baseRef of startClass.classdefInfo.baseClasses) {
                const resolvedBase = await resolveClassByName(baseRef.name, startClass.uri, undefined)
                if (resolvedBase.kind === 'ambiguous') {
                    ambiguousReasons.push(resolvedBase.reason)
                    ambiguousCandidates.push(...resolvedBase.candidates)
                    continue
                }
                if (resolvedBase.kind === 'not_found') {
                    continue
                }
                const subRes = await resolveMemberInClassHierarchy(
                    resolvedBase,
                    memberName,
                    new Set(visited),
                    instanceDispatchOnly
                )
                if (subRes.kind === 'workspace') {
                    for (const loc of subRes.locations) {
                        const k = `${canonicalFileKey(loc.uri)}|${loc.range.start.line}:${loc.range.start.character}`
                        if (!workspaceHits.has(k)) {
                            workspaceHits.set(k, { loc, label: `${resolvedBase.qualifiedName}.${memberName}` })
                        }
                    }
                } else if (subRes.kind === 'external') {
                    externalHits.set(subRes.externalTarget.qualifiedName, subRes)
                } else if (subRes.kind === 'ambiguous') {
                    ambiguousReasons.push(subRes.reason)
                    ambiguousCandidates.push(...subRes.candidates)
                }
            }

            if (ambiguousReasons.length > 0) {
                return {
                    kind: 'ambiguous',
                    reason: ambiguousReasons.join('; '),
                    candidates: ambiguousCandidates
                }
            }

            const wsValues = Array.from(workspaceHits.values())
            const extValues = Array.from(externalHits.values())
            const totalDistinct = wsValues.length + extValues.length

            if (totalDistinct > 1) {
                const candidates: DefinitionCandidateInfo[] = [
                    ...wsValues.map(w => ({ label: w.label, uri: w.loc.uri, range: w.loc.range })),
                    ...extValues.map(e => ({ label: e.externalTarget.qualifiedName, uri: e.externalTarget.uri }))
                ]
                return {
                    kind: 'ambiguous',
                    reason: `Multiple superclasses of "${startClass.qualifiedName}" define "${memberName}": ${candidates.map(c => c.label).join(', ')}.`,
                    candidates
                }
            }

            if (wsValues.length === 1) {
                return { kind: 'workspace', locations: [wsValues[0].loc] }
            }
            if (extValues.length === 1) {
                return extValues[0]
            }

            return { kind: 'not_found' }
        }

        // =====================================================================
        // Helper: Resolve property declared type along a class hierarchy (for chained `a.b.c`)
        // =====================================================================
        const resolveTypedPropertyClass = async (
            ownerClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>,
            propName: string,
            visited: Set<string> = new Set()
        ): Promise<ResolvedClassHandle> => {
            if (ownerClass.kind !== 'workspace_class') {
                return { kind: 'not_found' }
            }
            if (visited.has(ownerClass.canonicalKey)) {
                return { kind: 'not_found' }
            }
            visited.add(ownerClass.canonicalKey)

            if (ownerClass.sourceIndex != null) {
                const typedProps = parseTypedProperties(ownerClass.sourceIndex, ownerClass.classInfo)
                const declaredType = typedProps.get(propName)
                if (declaredType != null) {
                    return await resolveClassByName(declaredType, ownerClass.uri, undefined)
                }
            }

            // If this class declares the property untyped, do not walk past it
            if (ownerClass.classInfo.properties.has(propName)) {
                return { kind: 'not_found' }
            }

            const resolvedHits = new Map<string, Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>>()
            const ambiguousReasons: string[] = []
            const ambiguousCandidates: DefinitionCandidateInfo[] = []

            for (const baseRef of ownerClass.classdefInfo.baseClasses) {
                const resolvedBase = await resolveClassByName(baseRef.name, ownerClass.uri, undefined)
                if (resolvedBase.kind === 'ambiguous') {
                    ambiguousReasons.push(resolvedBase.reason)
                    ambiguousCandidates.push(...resolvedBase.candidates)
                    continue
                }
                if (resolvedBase.kind !== 'workspace_class') {
                    continue
                }
                const hit = await resolveTypedPropertyClass(resolvedBase, propName, new Set(visited))
                if (hit.kind === 'workspace_class') {
                    if (!resolvedHits.has(hit.canonicalKey)) {
                        resolvedHits.set(hit.canonicalKey, hit)
                    }
                } else if (hit.kind === 'external_class') {
                    const extKey = `ext:${hit.qualifiedName}`
                    if (!resolvedHits.has(extKey)) {
                        resolvedHits.set(extKey, hit)
                    }
                } else if (hit.kind === 'ambiguous') {
                    ambiguousReasons.push(hit.reason)
                    ambiguousCandidates.push(...hit.candidates)
                }
            }

            if (ambiguousReasons.length > 0) {
                return {
                    kind: 'ambiguous',
                    reason: ambiguousReasons.join('; '),
                    candidates: ambiguousCandidates
                }
            }

            const distinctHits = Array.from(resolvedHits.values())
            if (distinctHits.length > 1) {
                const candidates: DefinitionCandidateInfo[] = distinctHits.map(h => ({
                    label: h.qualifiedName,
                    uri: h.uri,
                    range: h.kind === 'workspace_class' ? h.classdefInfo.declarationNameId.range : undefined
                }))
                return {
                    kind: 'ambiguous',
                    reason: `Multiple superclasses of "${ownerClass.qualifiedName}" declare property "${propName}" with conflicting types: ${candidates.map(c => c.label).join(', ')}.`,
                    candidates
                }
            }
            if (distinctHits.length === 1) {
                return distinctHits[0]
            }
            return { kind: 'not_found' }
        }

        // =====================================================================
        // Helper: Resolve static receiver class of a variable (`obj` in `obj.member`)
        // =====================================================================
        const resolveStaticReceiverClass = async (
            varName: string,
            ctx: ScopedVisitContext
        ): Promise<ResolvedClassHandle> => {
            const ownerScope = getOwnOrInheritedVariableScope(varName, ctx, sourceIndex)

            // 1. Self-receiver (`obj` in non-static class method or constructor)
            //    Fail closed if `obj` is reassigned at root in body, mutated by a nested function, or scope is dynamically tainted.
            if (ownerScope instanceof MatlabFunctionScopeInfo) {
                const selfName = getDirectPresumedClassInstanceName(ownerScope)
                if (
                    selfName != null &&
                    selfName === varName &&
                    codeInfo.associatedClassInfo?.classdefInfo != null &&
                    !hasScopeDynamicTaint(ownerScope) &&
                    !hasNestedMutationOfVar(ownerScope, varName) &&
                    !hasRootBodyAssignment(varName, ownerScope, sourceIndex)
                ) {
                    const assocClassdef = codeInfo.associatedClassInfo.classdefInfo
                    const assocUri = assocClassdef.parentScope.codeInfo.uri
                    const assocEntry = this.deps.fileInfoIndex.getEntry(assocUri)
                    const pkg = assocClassdef.parentScope.codeInfo.package
                    const qName = pkg.length > 0 ? `${pkg}.${assocClassdef.declarationNameId.name}` : assocClassdef.declarationNameId.name
                    return {
                        kind: 'workspace_class',
                        canonicalKey: canonicalFileKey(assocUri),
                        uri: assocUri,
                        qualifiedName: qName,
                        codeInfo: assocClassdef.parentScope.codeInfo,
                        classInfo: codeInfo.associatedClassInfo,
                        classdefInfo: assocClassdef,
                        sourceIndex: getSourceIndexForEntry(assocEntry, documentManager)
                    }
                }

                // 2. Explicit `arguments` block type (already checks non-reassignment and non-nested-mutation)
                if (sourceIndex != null && !hasScopeDynamicTaint(ownerScope)) {
                    const argTypes = parseArgumentsBlockTypes(sourceIndex, ownerScope)
                    const declaredType = argTypes.get(varName)
                    if (declaredType != null) {
                        const ownerCtx = ownedScopes.find(s => s.scope === ownerScope) ?? ctx
                        return await resolveClassByName(declaredType, canonicalUri, ownerCtx.importTable.getScopeImports())
                    }
                }
            }

            // 3. Untainted single-assignment local constructor call (`obj = MyClass(...)`)
            const ctorAssign = extractSingleAssignmentConstructorExpr(varName, ownerScope, sourceIndex)
            if (ctorAssign != null) {
                const ownerCtx = ownedScopes.find(s => s.scope === ownerScope) ?? ctx
                return await resolveClassByName(ctorAssign.expr, canonicalUri, ownerCtx.importTable.getScopeImports())
            }

            return { kind: 'not_found' }
        }

        // =====================================================================
        // Helper: Guarded local struct-field write fallback (used for untyped/struct receivers)
        // =====================================================================
        const resolveLocalStructFieldWrites = (
            varName: string,
            components: readonly NamedRange[],
            selectedIdx: number,
            ctx: ScopedVisitContext,
            isProvenStruct: boolean
        ): DefinitionWithStatusResult | null => {
            const ownerScope = getOwnOrInheritedVariableScope(varName, ctx, sourceIndex)
            if (hasScopeDynamicTaint(ownerScope)) {
                return null
            }
            if (ownerScope instanceof MatlabFunctionScopeInfo && hasNestedMutationOfVar(ownerScope, varName)) {
                return null
            }
            const varInfo = ownerScope.variables.get(varName)
            if (varInfo == null) {
                return null
            }
            if (!isProvenStruct && ownerScope instanceof MatlabFunctionScopeInfo) {
                // Reject untyped input parameters whose `arguments` block gives a non-struct
                // default initializer (e.g. `s = ClassB()`) or an explicit non-struct class type.
                if (inspectArgumentsDefaultInitializer(varName, ownerScope, sourceIndex) === 'non_struct') {
                    return null
                }
            }
            const rootDefs = getRootBodyAssignments(varName, ownerScope, sourceIndex)
            if (rootDefs.length > 1) {
                // Conflicting root reassignments (e.g. `obj = ClassA(); obj = ClassB(); obj.field = 1`) fail closed!
                return null
            }
            if (rootDefs.length === 1 && !isProvenStruct) {
                // Input parameter reassigned at root (`function f(obj); obj = B(); obj.x = 1`) or single
                // non-struct root assignment must NOT bypass receiver typing via struct-field fallback.
                if (ownerScope instanceof MatlabFunctionScopeInfo && ownerScope.inputArgs.has(varName)) {
                    return null
                }
                const ctorExpr = extractSingleAssignmentConstructorExpr(varName, ownerScope, sourceIndex)
                if (ctorExpr == null || ctorExpr.expr.toLowerCase() !== 'struct') {
                    return null
                }
            }
            const targetPrefix = components.slice(0, selectedIdx + 1).map(c => c.name)
            const fieldWriteLocs: Location[] = []
            for (const def of varInfo.definitions) {
                if (
                    def.components.length === targetPrefix.length &&
                    def.components.every((c, idx) => c.name === targetPrefix[idx])
                ) {
                    fieldWriteLocs.push(Location.create(toCanonicalFileUri(codeInfo.uri), def.components[selectedIdx].range))
                }
            }
            if (fieldWriteLocs.length > 0) {
                return { locations: deduplicateLocations(fieldWriteLocs), status: 'resolved' }
            }
            return null
        }

        // =====================================================================
        // Helper: Resolve chained dotted member access on a variable (`obj.a.b`)
        // =====================================================================
        const resolveVariableMemberChain = async (
            components: readonly NamedRange[],
            selectedIdx: number,
            ctx: ScopedVisitContext
        ): Promise<DefinitionWithStatusResult> => {
            const varName = components[0].name
            const exprText = components.slice(0, selectedIdx + 1).map(c => c.name).join('.')
            const receiverClass = await resolveStaticReceiverClass(varName, ctx)

            if (receiverClass.kind === 'ambiguous') {
                return {
                    locations: [],
                    status: 'ambiguous',
                    reason: receiverClass.reason,
                    candidates: receiverClass.candidates
                }
            }

            // Explicit `struct(...)` receiver: resolve direct or nested local field writes (`s.field`, `s.a.b`)
            if (receiverClass.kind === 'external_class' && receiverClass.qualifiedName.toLowerCase() === 'struct') {
                const structHit = resolveLocalStructFieldWrites(varName, components, selectedIdx, ctx, true)
                if (structHit != null) {
                    return structHit
                }
                return {
                    locations: [],
                    status: 'unsupported',
                    reason: `Cannot statically resolve struct field "${exprText}": no matching untainted local field write found.`
                }
            }

            if (receiverClass.kind === 'not_found') {
                const structHit = resolveLocalStructFieldWrites(varName, components, selectedIdx, ctx, false)
                if (structHit != null) {
                    return structHit
                }
                return {
                    locations: [],
                    status: 'unsupported',
                    reason: `Cannot statically resolve dotted member access "${exprText}": receiver "${varName}" has no statically known class type.`
                }
            }

            let currentClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }> = receiverClass
            for (let k = 1; k < selectedIdx; k++) {
                const intermediateProp = components[k].name
                const nextClass = await resolveTypedPropertyClass(currentClass, intermediateProp)
                if (nextClass.kind === 'ambiguous') {
                    return {
                        locations: [],
                        status: 'ambiguous',
                        reason: nextClass.reason,
                        candidates: nextClass.candidates
                    }
                }
                if (nextClass.kind === 'not_found') {
                    return {
                        locations: [],
                        status: 'unsupported',
                        reason: `Cannot statically resolve chained member "${exprText}": intermediate property "${currentClass.qualifiedName}.${intermediateProp}" has no declared class type.`
                    }
                }
                currentClass = nextClass
            }

            const targetMember = components[selectedIdx].name
            const memberOutcome = await resolveMemberInClassHierarchy(currentClass, targetMember)
            if (memberOutcome.kind === 'workspace') {
                return { locations: deduplicateLocations(memberOutcome.locations), status: 'resolved' }
            }
            if (memberOutcome.kind === 'external') {
                return {
                    locations: memberOutcome.locations,
                    status: 'external',
                    externalTarget: memberOutcome.externalTarget,
                    reason: memberOutcome.reason
                }
            }
            if (memberOutcome.kind === 'ambiguous') {
                return {
                    locations: [],
                    status: 'ambiguous',
                    reason: memberOutcome.reason,
                    candidates: memberOutcome.candidates
                }
            }

            return {
                locations: [],
                status: 'not_found',
                reason: `Member "${targetMember}" was not found on class "${currentClass.qualifiedName}" or its superclasses.`
            }
        }

        // =====================================================================
        // Helper: Resolve a qualified (or single-name) symbol expression on disk/path/MVM
        // =====================================================================
        const resolveSingleQualifiedExpression = async (
            expr: string,
            selectedName: string,
            contextUri: string,
            allowPrivateForBareName: boolean,
            privateOnly: boolean = false
        ): Promise<DefinitionWithStatusResult | 'directory' | 'not_found'> => {
            const inspectResolvedFile = async (
                fileUri: string,
                fileFsPath: string
            ): Promise<DefinitionWithStatusResult | 'not_found'> => {
                if (!isUriInWorkspace(fileUri)) {
                    // External MATLAB / toolbox file: index .m files on demand to recover exact declaration ranges.
                    // When MVM metadata identifies an inherited member on a different `definingClass`, resolve
                    // `definingClass` independently rather than pointing at the subclass file!
                    const extKind: ExternalDefinitionTargetKind = FileNameUtils.isMFile(fileFsPath) ? 'function' : 'builtin'
                    let qualifiedName = expr
                    let finalKind: ExternalDefinitionTargetKind = extKind
                    if (this.deps.externalMetadataProvider != null) {
                        const metaRes = await this.deps.externalMetadataProvider.getMetadata(expr, pathEpoch)
                        if (metaRes.status === 'ok') {
                            qualifiedName = metaRes.metadata.name
                            finalKind = 'class'
                        } else if (expr.includes('.')) {
                            const lastDot = expr.lastIndexOf('.')
                            const clsPrefix = expr.slice(0, lastDot)
                            const memName = expr.slice(lastDot + 1)
                            const clsMeta = await this.deps.externalMetadataProvider.getMetadata(clsPrefix, pathEpoch)
                            if (clsMeta.status === 'ok') {
                                const extMethod = clsMeta.metadata.methods.find(m => m.name === memName)
                                const extProp = clsMeta.metadata.properties.find(p => p.name === memName)
                                const extMember = extMethod ?? extProp
                                if (extMember != null) {
                                    const defining = extMember.definingClass.length > 0 ? extMember.definingClass : clsMeta.metadata.name
                                    const memberKind: ExternalDefinitionTargetKind = extMethod != null ? 'method' : 'property'
                                    const memberQName = `${defining}.${memName}`
                                    const isSameClass = defining === clsMeta.metadata.name
                                    let targetUri: string | undefined
                                    let targetFsPath: string | undefined
                                    if (isSameClass) {
                                        targetUri = toCanonicalFileUri(fileUri)
                                        targetFsPath = fileFsPath
                                    } else {
                                        const resolvedDef = await resolveExpressionFile(defining, canonicalUri)
                                        if (resolvedDef.status === 'resolved') {
                                            targetUri = resolvedDef.uri
                                            targetFsPath = resolvedDef.fsPath
                                        }
                                    }
                                    let memberLocs: Location[] = []
                                    if (targetUri != null && targetFsPath != null && FileNameUtils.isMFile(targetFsPath)) {
                                        const exactMember = await resolveExternalMFileLocation(targetUri, targetFsPath, memName, true)
                                        memberLocs = [exactMember.location]
                                        targetUri = exactMember.location.uri
                                        targetFsPath = tryGetNormalizedFsPath(exactMember.location.uri) ?? targetFsPath
                                    }
                                    return {
                                        locations: memberLocs,
                                        status: 'external',
                                        externalTarget: {
                                            qualifiedName: memberQName,
                                            uri: targetUri,
                                            fsPath: targetFsPath,
                                            kind: memberKind
                                        },
                                        reason: `${memberKind === 'method' ? 'Method' : 'Property'} "${memberQName}" is declared in external MATLAB class "${defining}"${targetFsPath != null ? ` (${targetFsPath})` : ''}.`
                                    }
                                }
                            }
                        }
                    }
                    let locations: Location[] = []
                    let finalUri = toCanonicalFileUri(fileUri)
                    let finalFsPath = fileFsPath
                    if (FileNameUtils.isMFile(fileFsPath)) {
                        const exact = await resolveExternalMFileLocation(fileUri, fileFsPath, selectedName, false)
                        locations = [exact.location]
                        finalUri = exact.location.uri
                        finalFsPath = tryGetNormalizedFsPath(exact.location.uri) ?? fileFsPath
                        if (finalKind === 'function' && exact.inferredKind != null) {
                            finalKind = exact.inferredKind
                        }
                    }
                    return {
                        locations,
                        status: 'external',
                        externalTarget: {
                            qualifiedName,
                            uri: finalUri,
                            fsPath: finalFsPath,
                            kind: finalKind
                        },
                        reason: `Symbol "${qualifiedName}" is declared outside the workspace (${finalFsPath}).`
                    }
                }

                // In-workspace file: index on-demand (+ @Class siblings if applicable)
                if (!FileNameUtils.isMFile(fileFsPath)) {
                    return {
                        locations: [],
                        status: 'external',
                        externalTarget: {
                            qualifiedName: expr,
                            uri: toCanonicalFileUri(fileUri),
                            fsPath: fileFsPath,
                            kind: 'builtin'
                        },
                        reason: `Symbol "${expr}" resolves to non-.m file "${fileFsPath}".`
                    }
                }

                const defEntry = await ensureFileIndexed(fileUri)
                const defCodeInfo = defEntry?.status === 'ok' ? defEntry.codeInfo : undefined
                if (defEntry == null || defCodeInfo == null) {
                    const errReason = defEntry?.status === 'skippedSizeLimit'
                        ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${fileUri}`
                        : (defEntry?.errorInfo ?? `Target declaration file "${fileUri}" could not be indexed.`)
                    throw new ResponseError(ErrorCodes.InternalError, errReason)
                }

                // 1. Class declaration matching selectedName (resolves to classdef per Q5)
                const defClassScope = defCodeInfo.globalScopeInfo.classScope
                if (defClassScope?.classdefInfo?.declarationNameId.name === selectedName) {
                    return {
                        locations: [getClassdefDeclarationLocation(defClassScope.classdefInfo)],
                        status: 'resolved'
                    }
                }

                // 2. Primary public function matching selectedName
                const primaryFn = defCodeInfo.globalScopeInfo.functionScopes.get(selectedName)
                if (primaryFn?.isPublic === true && primaryFn.functionScopeInfo != null && !primaryFn.isMethod) {
                    return {
                        locations: [Location.create(toCanonicalFileUri(defCodeInfo.uri), primaryFn.functionScopeInfo.declarationNameId.range)],
                        status: 'resolved'
                    }
                }

                // 3. Class member in resolved classdef file (e.g., `aa.internal.validate.finiteRealScalar` -> `validate.m`)
                const ownerClassInfo = defClassScope ?? defCodeInfo.associatedClassInfo
                const ownerClassdef = ownerClassInfo?.classdefInfo
                if (ownerClassInfo != null && ownerClassdef != null) {
                    const ownerUri = ownerClassdef.parentScope.codeInfo.uri
                    const ownerEntry = this.deps.fileInfoIndex.getEntry(ownerUri)
                    const pkg = ownerClassdef.parentScope.codeInfo.package
                    const qName = pkg.length > 0 ? `${pkg}.${ownerClassdef.declarationNameId.name}` : ownerClassdef.declarationNameId.name
                    const ownerHandle: Extract<ResolvedClassHandle, { kind: 'workspace_class' }> = {
                        kind: 'workspace_class',
                        canonicalKey: canonicalFileKey(ownerUri),
                        uri: ownerUri,
                        qualifiedName: qName,
                        codeInfo: ownerClassdef.parentScope.codeInfo,
                        classInfo: ownerClassInfo,
                        classdefInfo: ownerClassdef,
                        sourceIndex: getSourceIndexForEntry(ownerEntry, documentManager)
                    }
                    const memberRes = await resolveMemberInClassHierarchy(ownerHandle, selectedName)
                    if (memberRes.kind === 'workspace') {
                        return { locations: deduplicateLocations(memberRes.locations), status: 'resolved' }
                    }
                    if (memberRes.kind === 'external') {
                        return {
                            locations: memberRes.locations,
                            status: 'external',
                            externalTarget: memberRes.externalTarget,
                            reason: memberRes.reason
                        }
                    }
                    if (memberRes.kind === 'ambiguous') {
                        return {
                            locations: [],
                            status: 'ambiguous',
                            reason: memberRes.reason,
                            candidates: memberRes.candidates
                        }
                    }
                }

                // 4. Plain MATLAB script (no classdef and no matching primary function, e.g., `startup.m`)
                const fileStem = FileNameUtils.getFilePathFromUri(defCodeInfo.uri).split(/[\\/]/).pop()?.replace(/\.m$/i, '')
                if (defClassScope == null && defCodeInfo.globalScopeInfo.functionScopes.size === 0 && fileStem === selectedName) {
                    return {
                        locations: [Location.create(toCanonicalFileUri(defCodeInfo.uri), Range.create(0, 0, 0, 0))],
                        status: 'resolved'
                    }
                }

                // Also allow scripts with local functions at the bottom when fileStem === selectedName
                if (defClassScope == null && primaryFn == null && fileStem === selectedName) {
                    return {
                        locations: [Location.create(toCanonicalFileUri(defCodeInfo.uri), Range.create(0, 0, 0, 0))],
                        status: 'resolved'
                    }
                }

                return 'not_found'
            }

            // 1. Optional private/ folder check for bare names
            if (allowPrivateForBareName && !expr.includes('.')) {
                const privateUri = await resolvePrivateFile(expr, contextUri)
                if (privateUri != null) {
                    const privateFs = tryGetNormalizedFsPath(privateUri) ?? FileNameUtils.getFilePathFromUri(privateUri)
                    const hit = await inspectResolvedFile(privateUri, privateFs)
                    if (hit !== 'not_found') {
                        return hit
                    }
                }
            }
            if (privateOnly) {
                return 'not_found'
            }

            // 2. Direct PathResolver lookup
            const directRes = await resolveExpressionFile(expr, contextUri)
            if (directRes.status === 'directory') {
                return 'directory'
            }
            if (directRes.status === 'resolved') {
                const hit = await inspectResolvedFile(directRes.uri, directRes.fsPath)
                if (hit !== 'not_found') {
                    return hit
                }
            }

            // 3. Class-prefix + member fallback:
            //    Covers `@Class/helper.m`, inherited static methods (`Sub.baseStatic`), Constant properties,
            //    enum members, events, and external class members (`matlab.unittest.TestCase.forInteractiveUse`).
            const lastDot = expr.lastIndexOf('.')
            if (lastDot > 0) {
                const classPrefix = expr.slice(0, lastDot)
                const memberName = expr.slice(lastDot + 1)
                const resolvedClass = await resolveClassByName(classPrefix, contextUri, undefined)
                if (resolvedClass.kind === 'ambiguous') {
                    return {
                        locations: [],
                        status: 'ambiguous',
                        reason: resolvedClass.reason,
                        candidates: resolvedClass.candidates
                    }
                }
                if (resolvedClass.kind === 'workspace_class' || resolvedClass.kind === 'external_class') {
                    const memberRes = await resolveMemberInClassHierarchy(resolvedClass, memberName)
                    if (memberRes.kind === 'workspace') {
                        return { locations: deduplicateLocations(memberRes.locations), status: 'resolved' }
                    }
                    if (memberRes.kind === 'external') {
                        return {
                            locations: memberRes.locations,
                            status: 'external',
                            externalTarget: memberRes.externalTarget,
                            reason: memberRes.reason
                        }
                    }
                    if (memberRes.kind === 'ambiguous') {
                        return {
                            locations: [],
                            status: 'ambiguous',
                            reason: memberRes.reason,
                            candidates: memberRes.candidates
                        }
                    }
                }
            }

            // 4. Built-in / MVM-only external class fallback (no .m path returned by PathResolver)
            if (this.deps.externalMetadataProvider != null) {
                const metaRes = await this.deps.externalMetadataProvider.getMetadata(expr, pathEpoch)
                if (metaRes.status === 'ok') {
                    return {
                        locations: [],
                        status: 'external',
                        externalTarget: {
                            qualifiedName: metaRes.metadata.name,
                            kind: 'class'
                        },
                        reason: `Class "${metaRes.metadata.name}" is an external MATLAB class.`
                    }
                }
            }

            return 'not_found'
        }

        // =====================================================================
        // Helper: Resolve expression with optional scope imports & package-segment detection
        // =====================================================================
        const resolveWithImportsAndPackageCheck = async (
            allComponents: readonly NamedRange[],
            selectedIdx: number,
            activeImports: ActiveImportsSnapshot | null,
            allowPrivate: boolean,
            options?: { readonly wildcardOnly?: boolean }
        ): Promise<DefinitionWithStatusResult> => {
            const wildcardOnly = options?.wildcardOnly === true
            const selectedSlice = allComponents.slice(0, selectedIdx + 1).map(c => c.name)
            const selectedName = selectedSlice[selectedSlice.length - 1]
            const rawJoined = selectedSlice.join('.')

            const aliasAmbiguityReasons = getImportAmbiguityForAlias(activeImports, selectedSlice[0])
            if (aliasAmbiguityReasons.length > 0) {
                return {
                    locations: [],
                    status: 'ambiguous',
                    reason: `Ambiguous import prevents resolving "${rawJoined}": ${aliasAmbiguityReasons.join('; ')}`
                }
            }

            let sawDirectory = false

            // 1. Exact import (exclusive per MATLAB semantics: never falls back to wildcard or path)
            if (activeImports != null) {
                if (!wildcardOnly) {
                    const exact = activeImports.exactByAlias.get(selectedSlice[0])
                    if (exact != null) {
                        const tail = selectedSlice.slice(1)
                        const expanded = tail.length > 0 ? `${exact}.${tail.join('.')}` : exact
                        const hit = await resolveSingleQualifiedExpression(expanded, selectedName, canonicalUri, false)
                        if (hit === 'directory') {
                            return {
                                locations: [],
                                status: 'unsupported',
                                reason: `Package namespace segment "${expanded}" has no single symbol declaration.`
                            }
                        }
                        if (hit !== 'not_found') {
                            return hit
                        }
                        return {
                            locations: [],
                            status: 'not_found',
                            reason: `Imported symbol "${expanded}" could not be found on the MATLAB path.`
                        }
                    }
                }

                // 2. Wildcard imports (check all matching prefixes to detect ambiguity!)
                if (activeImports.wildcardPrefixes.length > 0) {
                    const wcHits: DefinitionWithStatusResult[] = []
                    const seenKeys = new Set<string>()
                    for (const prefix of activeImports.wildcardPrefixes) {
                        const cand = `${prefix}.${rawJoined}`
                        const hit = await resolveSingleQualifiedExpression(cand, selectedName, canonicalUri, false)
                        if (hit === 'directory') {
                            sawDirectory = true
                            continue
                        }
                        if (hit === 'not_found') {
                            continue
                        }
                        if (hit.status === 'ambiguous') {
                            return hit
                        }
                        const hitKey = hit.status === 'resolved' && hit.locations.length > 0
                            ? `${canonicalFileKey(hit.locations[0].uri)}|${hit.locations[0].range.start.line}:${hit.locations[0].range.start.character}`
                            : `ext:${hit.externalTarget?.qualifiedName ?? cand}`
                        if (!seenKeys.has(hitKey)) {
                            seenKeys.add(hitKey)
                            wcHits.push(hit)
                        }
                    }
                    if (wcHits.length === 1) {
                        return wcHits[0]
                    }
                    if (wcHits.length > 1) {
                        const candidates: DefinitionCandidateInfo[] = wcHits.map(h => {
                            if (h.status === 'resolved' && h.locations.length > 0) {
                                return {
                                    label: FileNameUtils.getFilePathFromUri(h.locations[0].uri),
                                    uri: h.locations[0].uri,
                                    range: h.locations[0].range
                                }
                            }
                            return {
                                label: h.externalTarget?.qualifiedName ?? rawJoined,
                                uri: h.externalTarget?.uri
                            }
                        })
                        return {
                            locations: [],
                            status: 'ambiguous',
                            reason: `Multiple wildcard imports match "${rawJoined}": ${candidates.map(c => c.label).join(', ')}.`,
                            candidates
                        }
                    }
                }
            }

            if (wildcardOnly) {
                return { locations: [], status: 'not_found' }
            }

            // 3. Direct resolution (with optional private/ lookup for bare names)
            const directHit = await resolveSingleQualifiedExpression(rawJoined, selectedName, canonicalUri, allowPrivate)
            if (directHit === 'directory') {
                sawDirectory = true
            } else if (directHit !== 'not_found') {
                return directHit
            }

            // 4. Package namespace segment check (e.g., cursor on `aa` or `scenario` in `aa.scenario.compile`)
            if (sawDirectory || selectedIdx < allComponents.length - 1) {
                const fullExpr = allComponents.map(c => c.name).join('.')
                const fullCheck = await resolveExpressionFile(fullExpr, canonicalUri)
                if (sawDirectory || fullCheck.status === 'resolved' || fullCheck.status === 'directory') {
                    return {
                        locations: [],
                        status: 'unsupported',
                        reason: `Package namespace segment "${rawJoined}" has no single symbol declaration; place cursor on a function, class, or member.`
                    }
                }
            }

            return {
                locations: [],
                status: 'not_found',
                reason: `Could not resolve symbol "${rawJoined}" to a declaration on the MATLAB path.`
            }
        }

        const resolveStepsForMode = async (
            activeOwnedScopes: ScopedVisitContext[],
            useR2019bSemantics: boolean
        ): Promise<DefinitionWithStatusResult> => {
            ownedScopes = activeOwnedScopes
            enclosingCtx = findEnclosingScopeContext(activeOwnedScopes, position)

            // =====================================================================
            // STEP 1: Direct declaration sites inside classdef
            // =====================================================================
            const classScope = codeInfo.globalScopeInfo.classScope
            const classdefInfo = classScope?.classdefInfo
            if (classScope != null && classdefInfo != null && isPositionWithinRange(position, classdefInfo.range)) {
                if (isPositionWithinRange(position, classdefInfo.declarationNameId.range)) {
                    return { locations: [getClassdefDeclarationLocation(classdefInfo)], status: 'resolved' }
                }

                // Superclass name in `classdef Sub < Base1 & pkg.Base2`
                for (const baseClass of classdefInfo.baseClasses) {
                    if (isPositionWithinRange(position, baseClass.range)) {
                        const comps = sourceIndex != null ? splitClassRefComponents(sourceIndex, baseClass) : [baseClass]
                        const selIdx = comps.findIndex(c => isPositionWithinRange(position, c.range))
                        if (selIdx >= 0 && selIdx < comps.length - 1) {
                            return {
                                locations: [],
                                status: 'unsupported',
                                reason: `Package namespace segment "${comps.slice(0, selIdx + 1).map(c => c.name).join('.')}" has no single symbol declaration; place cursor on the superclass name.`
                            }
                        }
                        const resolvedBase = await resolveClassByName(baseClass.name, canonicalUri, undefined)
                        if (resolvedBase.kind === 'workspace_class') {
                            return { locations: [getClassdefDeclarationLocation(resolvedBase.classdefInfo)], status: 'resolved' }
                        }
                        if (resolvedBase.kind === 'external_class') {
                            let extLocations: Location[] = []
                            if (resolvedBase.uri != null && resolvedBase.fsPath != null && FileNameUtils.isMFile(resolvedBase.fsPath)) {
                                const baseShort = resolvedBase.qualifiedName.split('.').pop() ?? resolvedBase.qualifiedName
                                const exact = await resolveExternalMFileLocation(resolvedBase.uri, resolvedBase.fsPath, baseShort, false)
                                extLocations = [exact.location]
                            } else if (resolvedBase.uri != null) {
                                extLocations = [Location.create(toCanonicalFileUri(resolvedBase.uri), Range.create(0, 0, 0, 0))]
                            }
                            return {
                                locations: extLocations,
                                status: 'external',
                                externalTarget: {
                                    qualifiedName: resolvedBase.qualifiedName,
                                    uri: resolvedBase.uri,
                                    fsPath: resolvedBase.fsPath,
                                    kind: 'class'
                                },
                                reason: `Superclass "${resolvedBase.qualifiedName}" is declared outside the workspace${resolvedBase.fsPath != null ? ` (${resolvedBase.fsPath})` : ''}.`
                            }
                        }
                        if (resolvedBase.kind === 'ambiguous') {
                            return {
                                locations: [],
                                status: 'ambiguous',
                                reason: resolvedBase.reason,
                                candidates: resolvedBase.candidates
                            }
                        }
                        return {
                            locations: [],
                            status: 'not_found',
                            reason: `Superclass "${baseClass.name}" could not be found on the MATLAB path.`
                        }
                    }
                }

                // Method prototype in classdef `methods` block -> jump to concrete `@Class/method.m` if present, else prototype
                for (const methodInfo of classScope.functionScopes.values()) {
                    const proto = methodInfo.prototypeDeclaration
                    if (
                        proto != null &&
                    canonicalFileKey(proto.uri) === canonicalFileKey(codeInfo.uri) &&
                    isPositionWithinRange(position, proto.declarationNameId.range)
                    ) {
                        const preferred = getPreferredMethodLocation(methodInfo)
                        if (preferred != null) {
                            return { locations: [preferred], status: 'resolved' }
                        }
                    }
                }

                // Property declaration
                for (const prop of classScope.properties.values()) {
                    if (isPositionWithinRange(position, prop.range)) {
                        return { locations: [Location.create(toCanonicalFileUri(codeInfo.uri), prop.range)], status: 'resolved' }
                    }
                }

                // Enumeration member declaration
                for (const enumInfo of classScope.enumerations.values()) {
                    if (isPositionWithinRange(position, enumInfo.range)) {
                        return { locations: [Location.create(toCanonicalFileUri(codeInfo.uri), enumInfo.range)], status: 'resolved' }
                    }
                }

                // Event declaration
                if (sourceIndex != null && classdefInfo.eventsBlocks.length > 0) {
                    const events = parseEventDeclarations(sourceIndex, classdefInfo)
                    for (const ev of events) {
                        if (isPositionWithinRange(position, ev.range)) {
                            return { locations: [Location.create(toCanonicalFileUri(codeInfo.uri), ev.range)], status: 'resolved' }
                        }
                    }
                }
            }

            // =====================================================================
            // STEP 2: Direct function / method declaration name
            // =====================================================================
            if (
                enclosingCtx.scope instanceof MatlabFunctionScopeInfo &&
            isPositionWithinRange(position, enclosingCtx.scope.declarationNameId.range)
            ) {
                const fnName = enclosingCtx.scope.declarationNameId.name
                // Property accessor (`get.Prop` / `set.Prop`) -> resolve to property declaration if present
                if ((fnName.startsWith('get.') || fnName.startsWith('set.')) && codeInfo.associatedClassInfo != null) {
                    const propName = fnName.slice(4)
                    const prop = codeInfo.associatedClassInfo.properties.get(propName)
                    const ownerUri = codeInfo.associatedClassInfo.classdefInfo?.parentScope.codeInfo.uri
                    if (prop != null && ownerUri != null) {
                        return { locations: [Location.create(toCanonicalFileUri(ownerUri), prop.range)], status: 'resolved' }
                    }
                }
                // Constructor declaration itself returns constructor location (per Q5), as do all other declarations
                return {
                    locations: [Location.create(toCanonicalFileUri(codeInfo.uri), enclosingCtx.scope.declarationNameId.range)],
                    status: 'resolved'
                }
            }

            // =====================================================================
            // STEP 3: Physical `import` statements (`import pkg.fn`, `import pkg.Cls.staticFn`, `import pkg.*`)
            // =====================================================================
            for (const importItem of enclosingCtx.importTable.getPhysicalImportItems()) {
                const compIdx = importItem.components.findIndex(c => isPositionWithinRange(position, c.range))
                if (compIdx >= 0) {
                    if (importItem.kind === 'exact') {
                        return await resolveWithImportsAndPackageCheck(importItem.components, compIdx, null, false)
                    }
                    // Wildcard import (`import pkg.*` or `import pkg.MyClass.*`):
                    // Allow jumping to `MyClass` if the selected prefix resolves to a class, otherwise unsupported package
                    const prefixSlice = importItem.components.slice(0, compIdx + 1)
                    const prefixExpr = prefixSlice.map(c => c.name).join('.')
                    const resolvedClass = await resolveClassByName(prefixExpr, canonicalUri, undefined)
                    if (resolvedClass.kind === 'workspace_class') {
                        return { locations: [getClassdefDeclarationLocation(resolvedClass.classdefInfo)], status: 'resolved' }
                    }
                    if (resolvedClass.kind === 'external_class') {
                        let extLocations: Location[] = []
                        let extUri = resolvedClass.uri
                        let extFsPath = resolvedClass.fsPath
                        if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                            const clsShort = resolvedClass.qualifiedName.split('.').pop() ?? resolvedClass.qualifiedName
                            const exact = await resolveExternalMFileLocation(extUri, extFsPath, clsShort, false)
                            extLocations = [exact.location]
                            extUri = exact.location.uri
                            extFsPath = tryGetNormalizedFsPath(exact.location.uri) ?? extFsPath
                        } else if (extUri != null) {
                            extLocations = [Location.create(toCanonicalFileUri(extUri), Range.create(0, 0, 0, 0))]
                        }
                        return {
                            locations: extLocations,
                            status: 'external',
                            externalTarget: {
                                qualifiedName: resolvedClass.qualifiedName,
                                uri: extUri,
                                fsPath: extFsPath,
                                kind: 'class'
                            },
                            reason: `Imported class "${resolvedClass.qualifiedName}" is declared outside the workspace${extFsPath != null ? ` (${extFsPath})` : ''}.`
                        }
                    }
                    return {
                        locations: [],
                        status: 'unsupported',
                        reason: `Wildcard import namespace "${prefixExpr}" has no single symbol declaration.`
                    }
                }
                if (importItem.kind === 'wildcard' && isPositionWithinRange(position, importItem.wildcardRange)) {
                    return {
                        locations: [],
                        status: 'unsupported',
                        reason: `Wildcard import "${importItem.prefix}.*" has no single symbol declaration.`
                    }
                }
            }

            // =====================================================================
            // STEP 4: Meta-class references (`?Cls`, `?pkg.Cls`, `Access = ?Friend`, `meta.class.fromName(...)`)
            // =====================================================================
            if (sourceIndex != null) {
                const metaAnalysis = analyzeFileMetaClassReferences(codeInfo, sourceIndex, ownedScopes)
                for (const metaRef of metaAnalysis.references) {
                    const matchedCompIdx = metaRef.components.findIndex(c => isPositionWithinRange(position, c.range))
                    const inFullRange = isPositionWithinRange(position, metaRef.fullRange)
                    if (matchedCompIdx >= 0 || (metaRef.source === 'from_name' && inFullRange)) {
                        if (matchedCompIdx >= 0 && matchedCompIdx < metaRef.components.length - 1) {
                            return {
                                locations: [],
                                status: 'unsupported',
                                reason: `Package namespace segment "${metaRef.components.slice(0, matchedCompIdx + 1).map(c => c.name).join('.')}" has no single symbol declaration; place cursor on the class name.`
                            }
                        }
                        const useImports = metaRef.source === 'standalone_operator'
                            ? enclosingCtx.importTable.getScopeImports()
                            : undefined
                        const resolvedMeta = await resolveClassByName(metaRef.qualifiedName, canonicalUri, useImports)
                        if (resolvedMeta.kind === 'workspace_class') {
                            return { locations: [getClassdefDeclarationLocation(resolvedMeta.classdefInfo)], status: 'resolved' }
                        }
                        if (resolvedMeta.kind === 'external_class') {
                            let extLocations: Location[] = []
                            let extUri = resolvedMeta.uri
                            let extFsPath = resolvedMeta.fsPath
                            if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                                const clsShort = resolvedMeta.qualifiedName.split('.').pop() ?? resolvedMeta.qualifiedName
                                const exact = await resolveExternalMFileLocation(extUri, extFsPath, clsShort, false)
                                extLocations = [exact.location]
                                extUri = exact.location.uri
                                extFsPath = tryGetNormalizedFsPath(exact.location.uri) ?? extFsPath
                            } else if (extUri != null) {
                                extLocations = [Location.create(toCanonicalFileUri(extUri), Range.create(0, 0, 0, 0))]
                            }
                            return {
                                locations: extLocations,
                                status: 'external',
                                externalTarget: {
                                    qualifiedName: resolvedMeta.qualifiedName,
                                    uri: extUri,
                                    fsPath: extFsPath,
                                    kind: 'class'
                                },
                                reason: `Meta-class target "${resolvedMeta.qualifiedName}" is declared outside the workspace${extFsPath != null ? ` (${extFsPath})` : ''}.`
                            }
                        }
                        if (resolvedMeta.kind === 'ambiguous') {
                            return {
                                locations: [],
                                status: 'ambiguous',
                                reason: resolvedMeta.reason,
                                candidates: resolvedMeta.candidates
                            }
                        }
                        return {
                            locations: [],
                            status: 'not_found',
                            reason: `Meta-class target "${metaRef.qualifiedName}" could not be found on the MATLAB path.`
                        }
                    }
                }
            }

            // =====================================================================
            // STEP 5: Explicit superclass method call (`obj.method@SuperClass(...)` / `method@SuperClass(obj)`)
            // =====================================================================
            if (sourceIndex != null) {
                const superDispatch = inspectSuperclassDispatchAtPosition(sourceIndex, position)
                if (superDispatch != null) {
                    if (
                        superDispatch.cursorTarget === 'superclass' &&
                    superDispatch.selectedSuperComponentIndex < superDispatch.superClassComponents.length - 1
                    ) {
                        const seg = superDispatch.superClassComponents
                            .slice(0, superDispatch.selectedSuperComponentIndex + 1)
                            .map(c => c.name)
                            .join('.')
                        return {
                            locations: [],
                            status: 'unsupported',
                            reason: `Package namespace segment "${seg}" has no single symbol declaration; place cursor on the superclass name.`
                        }
                    }
                    const resolvedSuper = await resolveClassByName(
                        superDispatch.superClassQualifiedName,
                        canonicalUri,
                        enclosingCtx.importTable.getScopeImports()
                    )
                    if (resolvedSuper.kind === 'ambiguous') {
                        return {
                            locations: [],
                            status: 'ambiguous',
                            reason: resolvedSuper.reason,
                            candidates: resolvedSuper.candidates
                        }
                    }
                    if (resolvedSuper.kind === 'not_found') {
                        return {
                            locations: [],
                            status: 'not_found',
                            reason: `Superclass "${superDispatch.superClassQualifiedName}" could not be found on the MATLAB path.`
                        }
                    }
                    if (superDispatch.cursorTarget === 'superclass') {
                        if (resolvedSuper.kind === 'workspace_class') {
                            return { locations: [getClassdefDeclarationLocation(resolvedSuper.classdefInfo)], status: 'resolved' }
                        }
                        let extLocations: Location[] = []
                        if (resolvedSuper.uri != null && resolvedSuper.fsPath != null && FileNameUtils.isMFile(resolvedSuper.fsPath)) {
                            const supShort = resolvedSuper.qualifiedName.split('.').pop() ?? resolvedSuper.qualifiedName
                            const exact = await resolveExternalMFileLocation(resolvedSuper.uri, resolvedSuper.fsPath, supShort, false)
                            extLocations = [exact.location]
                        } else if (resolvedSuper.uri != null) {
                            extLocations = [Location.create(toCanonicalFileUri(resolvedSuper.uri), Range.create(0, 0, 0, 0))]
                        }
                        return {
                            locations: extLocations,
                            status: 'external',
                            externalTarget: {
                                qualifiedName: resolvedSuper.qualifiedName,
                                uri: resolvedSuper.uri,
                                fsPath: resolvedSuper.fsPath,
                                kind: 'class'
                            },
                            reason: `Superclass "${resolvedSuper.qualifiedName}" is declared outside the workspace.`
                        }
                    }
                    // Cursor on `method` in `obj.method@SuperClass(...)`
                    const memberRes = await resolveMemberInClassHierarchy(resolvedSuper, superDispatch.methodName)
                    if (memberRes.kind === 'workspace') {
                        return { locations: deduplicateLocations(memberRes.locations), status: 'resolved' }
                    }
                    if (memberRes.kind === 'external') {
                        return {
                            locations: memberRes.locations,
                            status: 'external',
                            externalTarget: memberRes.externalTarget,
                            reason: memberRes.reason
                        }
                    }
                    if (memberRes.kind === 'ambiguous') {
                        return {
                            locations: [],
                            status: 'ambiguous',
                            reason: memberRes.reason,
                            candidates: memberRes.candidates
                        }
                    }
                    return {
                        locations: [],
                        status: 'not_found',
                        reason: `Method "${superDispatch.methodName}" was not found on superclass "${resolvedSuper.qualifiedName}".`
                    }
                }
            }

            // =====================================================================
            // STEP 6: Variable occurrences (root variables & dotted member chains `obj.member`)
            // =====================================================================
            for (const varInfo of enclosingCtx.scope.variables.values()) {
                for (const varOccurrence of [...varInfo.definitions, ...varInfo.references]) {
                    const recovered = sourceIndex != null
                        ? recoverDottedChainAt(sourceIndex, varOccurrence.components)
                        : {
                                components: varOccurrence.components,
                                recoveredCount: 0,
                                isFunctionHandle: false,
                                hasChainedAccessAfterCallOrIndex: false,
                                hasDynamicMemberAccess: false,
                                parseAmbiguous: false
                            }
                    const selectedIdx = recovered.components.findIndex(c => isPositionWithinRange(position, c.range))
                    if (selectedIdx < 0) {
                        continue
                    }
                    if (selectedIdx === 0) {
                        const localDefs = await SymbolSearchService.findDefinitions(
                            canonicalUri,
                            position,
                            this.deps.fileInfoIndex,
                            documentManager,
                            this.deps.pathResolver,
                            this.deps.indexer,
                            RequestType.Definition
                        )
                        if (localDefs.length > 0) {
                            return { locations: deduplicateLocations(localDefs), status: 'resolved' }
                        }
                        return { locations: [], status: 'not_found', reason: `No local definition found for variable "${recovered.components[0].name}".` }
                    }
                    return await resolveVariableMemberChain(recovered.components, selectedIdx, enclosingCtx)
                }
            }

            // Persistent variable declaration (`persistent store`)
            if (sourceIndex != null && enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                const persistentDecls = parsePersistentDeclarations(sourceIndex, enclosingCtx.scope)
                for (const pRanges of persistentDecls.values()) {
                    for (const pRange of pRanges) {
                        if (isPositionWithinRange(position, pRange)) {
                            return { locations: [Location.create(toCanonicalFileUri(codeInfo.uri), pRange)], status: 'resolved' }
                        }
                    }
                }
            }

            // =====================================================================
            // STEP 7: Class references + dot-member recovery (`LocalClass.staticMethod`, `Cls.CONST`, `Enum.Val`)
            // =====================================================================
            for (const classRefInfo of codeInfo.classReferences.values()) {
                for (const classRef of classRefInfo.references) {
                    if (sourceIndex != null) {
                        const recovered = recoverClassRefMember(sourceIndex, classRef)
                        if (recovered.trailingComponents.length > 0) {
                            const trailingIdx = recovered.trailingComponents.findIndex(c => isPositionWithinRange(position, c.range))
                            if (trailingIdx >= 0) {
                                if (recovered.hasDynamicMemberAccess) {
                                    return {
                                        locations: [],
                                        status: 'unsupported',
                                        reason: `Cannot statically resolve dynamic member access on "${classRef.name}".`
                                    }
                                }
                                const prefixComponents = splitClassRefComponents(sourceIndex, classRef)
                                const allComponents = [...prefixComponents, ...recovered.trailingComponents]
                                const selectedIdx = prefixComponents.length + trailingIdx
                                const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                                return await resolveWithImportsAndPackageCheck(
                                    allComponents,
                                    selectedIdx,
                                    refCtx.importTable.getScopeImports(),
                                    false
                                )
                            }
                        }
                    }

                    if (isPositionWithinRange(position, classRef.range)) {
                    // Own non-packaged class name inside the classdef file
                        if (
                            classScope != null &&
                        classdefInfo != null &&
                        classdefInfo.declarationNameId.name === classRef.name &&
                        codeInfo.package.length === 0
                        ) {
                            return { locations: [getClassdefDeclarationLocation(classdefInfo)], status: 'resolved' }
                        }
                        const prefixComponents = sourceIndex != null ? splitClassRefComponents(sourceIndex, classRef) : [classRef]
                        let selectedIdx = prefixComponents.findIndex(c => isPositionWithinRange(position, c.range))
                        if (selectedIdx < 0) {
                            selectedIdx = prefixComponents.length - 1
                        }
                        const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                        return await resolveWithImportsAndPackageCheck(
                            prefixComponents,
                            selectedIdx,
                            refCtx.importTable.getScopeImports(),
                            prefixComponents.length === 1
                        )
                    }
                }
            }

            // =====================================================================
            // STEP 8: Function / unbound references + dot-member & named-handle recovery
            // =====================================================================
            const resolveRecoveredReferenceForMode = async (
                recovered: RecoveredDottedChain,
                selectedIdx: number,
                ref: FunctionOrUnboundIdentifier,
                ctxForMode: ScopedVisitContext,
                useR2019bSemantics: boolean
            ): Promise<DefinitionWithStatusResult> => {
            // Check Step 1: Enclosing variable shadowing (excluding `@fn` handles)
                const leadingComp = recovered.components[0]
                if (
                    !recovered.isFunctionHandle &&
                hasEnclosingVariableBinding(leadingComp.name, ctxForMode, sourceIndex, useR2019bSemantics)
                ) {
                    if (selectedIdx === 0) {
                        const localDefs = await SymbolSearchService.findDefinitions(
                            canonicalUri,
                            position,
                            this.deps.fileInfoIndex,
                            documentManager,
                            this.deps.pathResolver,
                            this.deps.indexer,
                            RequestType.Definition
                        )
                        if (localDefs.length > 0) {
                            return { locations: deduplicateLocations(localDefs), status: 'resolved' }
                        }
                        return { locations: [], status: 'not_found' }
                    }
                    return await resolveVariableMemberChain(recovered.components, selectedIdx, ctxForMode)
                }

                // Single-component bare call / handle: follow release-aware MathWorks 10-step precedence
                if (recovered.components.length === 1 && selectedIdx === 0) {
                    const bareName = leadingComp.name
                    const scopeImports = ctxForMode.importTable.getScopeImports()

                    if (useR2019bSemantics) {
                    // R2019b+: walk lexical frames innermost-to-outermost, checking each frame's own
                    // explicit imports before that frame's direct nested functions, so an inner direct
                    // nested function beats an outer inherited exact import.
                        if (ctxForMode.scope instanceof MatlabFunctionScopeInfo) {
                            const frameScopes: MatlabFunctionScopeInfo[] = [...ctxForMode.parentFunctionScopes, ctxForMode.scope]
                            const frameTables: ScopeImportTable[] = [...ctxForMode.parentImportTables, ctxForMode.importTable]
                            for (let i = frameScopes.length - 1; i >= 0; i--) {
                                const frameTable = frameTables[i]
                                const ownAmbiguity = frameTable.getOwnAmbiguityForAlias(bareName)
                                if (ownAmbiguity.length > 0) {
                                    return {
                                        locations: [],
                                        status: 'ambiguous',
                                        reason: `Ambiguous import prevents resolving "${bareName}": ${ownAmbiguity.join('; ')}`
                                    }
                                }
                                const ownExact = frameTable.getOwnExactByAlias().get(bareName)
                                if (ownExact != null) {
                                    return await resolveWithImportsAndPackageCheck(
                                        recovered.components,
                                        0,
                                        {
                                            exactByAlias: new Map([[bareName, ownExact]]),
                                            wildcardPrefixes: [],
                                            isAmbiguous: false,
                                            ambiguityReasons: [],
                                            hasGlobalAmbiguity: false,
                                            ambiguousAliases: new Map()
                                        },
                                        false
                                    )
                                }
                                const nested = frameScopes[i].functionScopes.get(bareName)?.functionScopeInfo
                                if (nested != null) {
                                    return {
                                        locations: [Location.create(toCanonicalFileUri(codeInfo.uri), nested.declarationNameId.range)],
                                        status: 'resolved'
                                    }
                                }
                            }
                        } else {
                        // Script / global scope: own exact import beats local functions
                            const ownAmbiguity = ctxForMode.importTable.getOwnAmbiguityForAlias(bareName)
                            if (ownAmbiguity.length > 0) {
                                return {
                                    locations: [],
                                    status: 'ambiguous',
                                    reason: `Ambiguous import prevents resolving "${bareName}": ${ownAmbiguity.join('; ')}`
                                }
                            }
                            if (scopeImports.exactByAlias.has(bareName)) {
                                return await resolveWithImportsAndPackageCheck(recovered.components, 0, scopeImports, false)
                            }
                        }

                        // Step 4: File-local (or primary) functions in current file
                        const fileFn = codeInfo.globalScopeInfo.functionScopes.get(bareName)
                        if (fileFn?.functionScopeInfo != null && !fileFn.isMethod) {
                            return {
                                locations: [Location.create(toCanonicalFileUri(codeInfo.uri), fileFn.functionScopeInfo.declarationNameId.range)],
                                status: 'resolved'
                            }
                        }

                        // Step 5 (R2019b+): Wildcard imports ONLY (never falls through to direct path!)
                        if (scopeImports.wildcardPrefixes.length > 0) {
                            const postWc = await resolveWithImportsAndPackageCheck(
                                recovered.components,
                                0,
                                {
                                    exactByAlias: new Map(),
                                    wildcardPrefixes: scopeImports.wildcardPrefixes,
                                    isAmbiguous: false,
                                    ambiguityReasons: [],
                                    hasGlobalAmbiguity: false,
                                    ambiguousAliases: new Map()
                                },
                                false,
                                { wildcardOnly: true }
                            )
                            if (postWc.status === 'resolved' || postWc.status === 'external' || postWc.status === 'ambiguous') {
                                return postWc
                            }
                        }
                    } else {
                    // Pre-R2019b: only current scope's own exact & wildcard imports apply,
                    // and own wildcard imports outrank nested & local functions.
                        const ownAmbiguity = ctxForMode.importTable.getOwnAmbiguityForAlias(bareName)
                        if (ownAmbiguity.length > 0) {
                            return {
                                locations: [],
                                status: 'ambiguous',
                                reason: `Ambiguous import prevents resolving "${bareName}": ${ownAmbiguity.join('; ')}`
                            }
                        }
                        const ownExact = ctxForMode.importTable.getOwnExactByAlias().get(bareName)
                        if (ownExact != null) {
                            return await resolveWithImportsAndPackageCheck(
                                recovered.components,
                                0,
                                {
                                    exactByAlias: new Map([[bareName, ownExact]]),
                                    wildcardPrefixes: [],
                                    isAmbiguous: false,
                                    ambiguityReasons: [],
                                    hasGlobalAmbiguity: false,
                                    ambiguousAliases: new Map()
                                },
                                false
                            )
                        }
                        const ownWildcards = ctxForMode.importTable.getOwnWildcardPrefixes()
                        if (ownWildcards.length > 0) {
                            const preWc = await resolveWithImportsAndPackageCheck(
                                recovered.components,
                                0,
                                {
                                    exactByAlias: new Map(),
                                    wildcardPrefixes: ownWildcards,
                                    isAmbiguous: false,
                                    ambiguityReasons: [],
                                    hasGlobalAmbiguity: false,
                                    ambiguousAliases: new Map()
                                },
                                false,
                                { wildcardOnly: true }
                            )
                            if (preWc.status === 'resolved' || preWc.status === 'external' || preWc.status === 'ambiguous') {
                                return preWc
                            }
                        }

                        // Step 3: Nested functions (innermost to outermost)
                        if (ctxForMode.scope instanceof MatlabFunctionScopeInfo) {
                            const chain = [...ctxForMode.parentFunctionScopes, ctxForMode.scope]
                            for (let i = chain.length - 1; i >= 0; i--) {
                                const nested = chain[i].functionScopes.get(bareName)?.functionScopeInfo
                                if (nested != null) {
                                    return {
                                        locations: [Location.create(toCanonicalFileUri(codeInfo.uri), nested.declarationNameId.range)],
                                        status: 'resolved'
                                    }
                                }
                            }
                        }

                        // Step 4: File-local (or primary) functions in current file
                        const fileFn = codeInfo.globalScopeInfo.functionScopes.get(bareName)
                        if (fileFn?.functionScopeInfo != null && !fileFn.isMethod) {
                            return {
                                locations: [Location.create(toCanonicalFileUri(codeInfo.uri), fileFn.functionScopeInfo.declarationNameId.range)],
                                status: 'resolved'
                            }
                        }
                    }

                    // Step 6: Enclosing folder `private/` (or `@Class/private/`) helper ONLY (before Step 7 object methods)
                    const privHit = await resolveSingleQualifiedExpression(bareName, bareName, canonicalUri, true, true)
                    if (privHit !== 'not_found' && privHit !== 'directory') {
                        return privHit
                    }

                    // Step 7: Function-syntax object method call `method(obj, ...)` when first arg has a static receiver class
                    // Excludes constructors, static methods, properties/enums/events, and inaccessible methods.
                    if (!recovered.isFunctionHandle && ref.firstArgIdName != null) {
                        const firstArgClass = await resolveStaticReceiverClass(ref.firstArgIdName, ctxForMode)
                        if (firstArgClass.kind === 'ambiguous') {
                            return {
                                locations: [],
                                status: 'ambiguous',
                                reason: firstArgClass.reason,
                                candidates: firstArgClass.candidates
                            }
                        }
                        if (firstArgClass.kind === 'workspace_class' || firstArgClass.kind === 'external_class') {
                            const methodOutcome = await resolveMemberInClassHierarchy(
                                firstArgClass,
                                bareName,
                                new Set(),
                                true
                            )
                            if (methodOutcome.kind === 'workspace') {
                                return { locations: deduplicateLocations(methodOutcome.locations), status: 'resolved' }
                            }
                            if (methodOutcome.kind === 'external') {
                                return {
                                    locations: methodOutcome.locations,
                                    status: 'external',
                                    externalTarget: methodOutcome.externalTarget,
                                    reason: methodOutcome.reason
                                }
                            }
                            if (methodOutcome.kind === 'ambiguous') {
                                return {
                                    locations: [],
                                    status: 'ambiguous',
                                    reason: methodOutcome.reason,
                                    candidates: methodOutcome.candidates
                                }
                            }
                        }
                    }

                    // Steps 8–10: Class / path / external fallback (already checked private above, so allowPrivate=false)
                    return await resolveWithImportsAndPackageCheck(recovered.components, 0, null, false)
                }

                // Multi-component dotted reference (`pkg.fn`, `pkg.Cls.staticFn`, `@pkg.Cls.staticFn`, imported alias `Alias.staticFn`)
                return await resolveWithImportsAndPackageCheck(
                    recovered.components,
                    selectedIdx,
                    ctxForMode.importTable.getScopeImports(),
                    false
                )
            }

            for (const refInfo of enclosingCtx.scope.functionOrUnboundReferences.values()) {
                for (const ref of refInfo.references) {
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

                    const selectedIdx = recovered.components.findIndex(c => isPositionWithinRange(position, c.range))
                    if (selectedIdx < 0) {
                        continue
                    }

                    if (recovered.components.length === 1 && recovered.components[0].name === 'import') {
                        return { locations: [], status: 'not_found' }
                    }

                    if (recovered.hasDynamicMemberAccess) {
                        return {
                            locations: [],
                            status: 'unsupported',
                            reason: `Cannot statically resolve dynamic member access in "${recovered.components.map(c => c.name).join('.')}".`
                        }
                    }

                    return await resolveRecoveredReferenceForMode(
                        recovered,
                        selectedIdx,
                        ref,
                        enclosingCtx,
                        useR2019bSemantics
                    )
                }
            }

            // =====================================================================
            // STEP 9: Fallback to legacy SymbolSearchService for any remaining in-file edge cases
            // =====================================================================
            const fallbackLocs = await SymbolSearchService.findDefinitions(
                canonicalUri,
                position,
                this.deps.fileInfoIndex,
                documentManager,
                this.deps.pathResolver,
                this.deps.indexer,
                RequestType.Definition
            )
            if (fallbackLocs.length > 0) {
                const first = fallbackLocs[0]
                if (!isUriInWorkspace(first.uri)) {
                    const fsPath = tryGetNormalizedFsPath(first.uri) ?? undefined
                    return {
                        locations: deduplicateLocations(fallbackLocs),
                        status: 'external',
                        externalTarget: {
                            qualifiedName: fsPath != null ? FileNameUtils.getFilePathFromUri(first.uri) : first.uri,
                            uri: toCanonicalFileUri(first.uri),
                            fsPath,
                            kind: 'unknown'
                        },
                        reason: `Symbol is declared outside the workspace${fsPath != null ? ` (${fsPath})` : ''}.`
                    }
                }
                return { locations: deduplicateLocations(fallbackLocs), status: 'resolved' }
            }

            return { locations: [], status: 'not_found' }
        }

        if (releaseMode !== 'unknown' || preR2019bOwnedScopes == null) {
            return await resolveStepsForMode(primaryOwnedScopes, releaseMode !== 'pre_r2019b')
        }

        // Unknown MATLAB release: when any scope in the file contains an import or import ambiguity,
        // compare R2019b+ vs pre-R2019b across ALL resolution steps (meta-class, superclass dispatch,
        // variable receivers, class references, and function/unbound references) and fail closed
        // (`unsupported`) if the two release semantics diverge.
        const anyScopeHasImport =
            primaryOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity) ||
            preR2019bOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity)
        const r2019bResult = await resolveStepsForMode(primaryOwnedScopes, true)
        if (!anyScopeHasImport) {
            return r2019bResult
        }
        const pre2019bResult = await resolveStepsForMode(preR2019bOwnedScopes, false)
        if (definitionResultsMatch(r2019bResult, pre2019bResult)) {
            return r2019bResult
        }
        return {
            locations: [],
            status: 'unsupported',
            reason: 'Cannot resolve symbol: MATLAB release version is unavailable and resolution depends on R2019a vs R2019b+ import semantics.'
        }
    }
}

export default DefinitionProvider
