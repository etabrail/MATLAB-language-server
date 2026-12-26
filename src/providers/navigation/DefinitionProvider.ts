// Copyright 2026 The MathWorks, Inc.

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
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    TrackedFileInfoView
} from '../../indexing/FileInfoIndex'
import { PrepareDefinitionSessionOptions } from '../../indexing/MatlabDefinitionResolver'
import MatlabNavigationSession, { BoundAnalysisOptions, NavigationSessionDependencies } from '../../indexing/MatlabNavigationSession'
import {
    AmbiguityCode,
    DefinitionV6Result,
    normalizeAmbiguityCodes,
    parseDefinitionV6Params
} from './MatlabNavigationProtocol'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import {
    ExternalClassMetadataProvider
} from '../../indexing/ClassHierarchyIndex'
import {
    AccessAttributeValue,
    ActiveImportsSnapshot,
    classifyMethodAttributes,
    collectOwnedScopes,
    findEnclosingScopeContext,
    findOpenDocumentByUri,
    getBlockCommentMarkerOnLine,
    getScopeUri,
    isTransposeQuote,
    parseEventDeclarations,
    parsePersistentDeclarations,
    readDottedIdentifierAt,
    readIdentifierAt,
    recoverClassRefMember,
    recoverDottedChainAt,
    RecoveredDottedChain,
    ScopeImportTable,
    ScopedVisitContext,
    skipBlockCommentFromLineStart,
    skipDoubleQuotedString,
    skipHorizontalWhitespaceAndContinuations,
    skipSingleQuotedCharVector,
    SourceIndex,
    splitClassRefComponents
} from '../../indexing/MatlabSourceRecovery'
import {
    createBuiltinExternalTarget,
    createFileExternalTarget,
    createMetadataExternalTarget,
    ExternalFileTargetKind,
    ExternalMetadataTargetKind,
    ExternalTarget,
    externalTargetKey
} from './ExternalTarget'
import {
    extractSingleAssignmentConstructorExpr,
    getImportAmbiguityForAlias,
    getOwnOrInheritedVariableScope,
    getRootBodyAssignments,
    hasNestedMutationOfVar,
    hasScopeDynamicTaint,
    resolveClassByName as resolveSharedClassByName,
    ResolvedClassHandle,
    resolveStaticReceiverClass as resolveSharedStaticReceiverClass,
    StaticReceiverCandidateInfo
} from '../../indexing/StaticReceiverTypeResolver'
import {
    analyzeFileMetaClassReferences,
    parseTypedProperties
} from '../../indexing/DynamicDispatchAnalyzer'
import * as SymbolSearchService from '../../indexing/SymbolSearchService'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import { ExpressionFileResolution, isRegularFilePath, resolveExpressionFileOnly } from '../../indexing/ExpressionFileResolver'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import Logger from '../../logging/Logger'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    getAssociatedClassdefUriFromClassFolder,
    isPathWithinFolder,
    joinNormalizedPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import {
    hasUtf8Bom,
    isPositionWithinRange,
    lspPositionToAnalysisPosition,
    shiftLocationsForOpenBom
} from '../../utils/PositionUtils'

export type DefinitionStatus = 'resolved' | 'external' | 'ambiguous' | 'unsupported' | 'not_found'

export type DefinitionUnsupportedCause = 'unverified_target' | 'release_ambiguous'

export type DefinitionCandidateInfo = StaticReceiverCandidateInfo

interface DefinitionOutcomeBase {
    readonly locations: Location[]
    readonly locationBranchRanks?: readonly number[]
    readonly reason?: string
    readonly unsupportedCause?: DefinitionUnsupportedCause
    readonly externalTarget?: ExternalTarget
    readonly candidates?: DefinitionCandidateInfo[]
}

export type DefinitionWithStatusResult =
    | (DefinitionOutcomeBase & { readonly status: 'resolved' })
    | (DefinitionOutcomeBase & { readonly status: 'external' })
    | (Omit<DefinitionOutcomeBase, 'reason'> & {
        readonly status: 'ambiguous'
        readonly ambiguityCodes: readonly AmbiguityCode[]
        readonly candidates: DefinitionCandidateInfo[]
        readonly reason?: never
    })
    | (DefinitionOutcomeBase & { readonly status: 'unsupported' })
    | (DefinitionOutcomeBase & { readonly status: 'not_found' })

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

export interface PreparedDefinitionSession {
    readonly canonicalUri: string
    readonly codeInfo: MatlabCodeInfo
    readonly sourceIndex: SourceIndex | null
    readonly releaseMode: 'r2019b_plus' | 'pre_r2019b' | 'unknown'
    readonly pathEpoch: number
    readonly isUriInWorkspace: (uri: string) => boolean
    readonly primaryOwnedScopes: readonly ScopedVisitContext[]
    readonly preR2019bOwnedScopes: readonly ScopedVisitContext[] | null
    readonly ensureFileIndexed: (uri: string) => Promise<Readonly<FileIndexEntry> | undefined>
    readonly resolveAtPosition: (position: Position) => Promise<DefinitionWithStatusResult>
    readonly resolveNameInScope: (
        dottedName: string,
        scopePosition: Position,
        options?: { isFunctionHandle?: boolean }
    ) => Promise<DefinitionWithStatusResult>
    readonly resolveReceiverClassAtScope: (
        varName: string,
        scopePosition: Position
    ) => Promise<ResolvedClassHandle>
    readonly checkBuiltins: (names: readonly string[]) => Promise<ReadonlySet<string>>
}

type ResolvedMemberOutcome =
    | {
        readonly kind: 'workspace'
        readonly locations: Location[]
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalTarget
        readonly locations: Location[]
        readonly reason: string
    }
    | {
        readonly kind: 'ambiguous'
        readonly ambiguityCodes: readonly AmbiguityCode[]
        readonly candidates: DefinitionCandidateInfo[]
    }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly unsupportedCause?: DefinitionUnsupportedCause
    }
    | {
        readonly kind: 'not_found'
    }

function ambiguousDefinition (
    ambiguityCodes: readonly AmbiguityCode[],
    candidates: DefinitionCandidateInfo[] = []
): DefinitionWithStatusResult {
    return {
        locations: [],
        status: 'ambiguous',
        ambiguityCodes: normalizeAmbiguityCodes(ambiguityCodes),
        candidates
    }
}

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const MATLAB_CONTROL_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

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

function definitionCandidateComparisonKey (candidate: DefinitionCandidateInfo): string {
    if (candidate.kind === 'local') {
        return JSON.stringify([
            'local',
            candidate.label,
            canonicalFileKey(candidate.uri),
            candidate.range.start.line,
            candidate.range.start.character,
            candidate.range.end.line,
            candidate.range.end.character
        ])
    }
    if (candidate.kind === 'external') {
        return JSON.stringify(['external', candidate.label, externalTargetKey(candidate.externalTarget)])
    }
    return JSON.stringify(['label', candidate.label])
}

function definitionResultsMatch (a: DefinitionWithStatusResult, b: DefinitionWithStatusResult): boolean {
    if (a.status !== b.status) {
        return false
    }
    if (a.status === 'resolved') {
        return locationsMatch(a.locations, b.locations)
    }
    if (a.status === 'external') {
        const aKey = a.externalTarget != null ? externalTargetKey(a.externalTarget) : ''
        const bKey = b.externalTarget != null ? externalTargetKey(b.externalTarget) : ''
        return aKey === bKey && locationsMatch(a.locations, b.locations)
    }
    if (a.status === 'ambiguous' && b.status === 'ambiguous') {
        const aKeys = a.candidates.map(definitionCandidateComparisonKey).sort().join('\0')
        const bKeys = b.candidates.map(definitionCandidateComparisonKey).sort().join('\0')
        const aCodes = normalizeAmbiguityCodes(a.ambiguityCodes).join('\0')
        const bCodes = normalizeAmbiguityCodes(b.ambiguityCodes).join('\0')
        return aKeys === bKeys && aCodes === bCodes
    }
    if (a.status === 'unsupported') {
        return a.unsupportedCause === b.unsupportedCause
    }
    return true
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
function isOffsetInCommentOrStringForDefinition (text: string, targetOffset: number): boolean {
    let i = 0
    while (i <= targetOffset && i < text.length) {
        const ch = text[i]
        if (ch === '"') {
            const end = skipDoubleQuotedString(text, i)
            if (targetOffset < end) {
                return true
            }
            i = end
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            const end = skipSingleQuotedCharVector(text, i)
            if (targetOffset < end) {
                return true
            }
            i = end
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            if (getBlockCommentMarkerOnLine(text, lineStart)?.kind === 'open') {
                const afterBlock = skipBlockCommentFromLineStart(text, lineStart)
                if (targetOffset < afterBlock) {
                    return true
                }
                i = afterBlock
                continue
            }
            const nl = text.indexOf('\n', i)
            const lineEnd = nl < 0 ? text.length : nl
            if (targetOffset < lineEnd) {
                return true
            }
            i = nl < 0 ? text.length : nl + 1
            continue
        }
        i += 1
    }
    return false
}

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
    if (isOffsetInCommentOrStringForDefinition(text, idStart)) {
        return null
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
            const superDotted = readDottedIdentifierAt(sourceIndex, wsAfterAt.offset, { mode: 'prefix' })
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

    const superDotted = readDottedIdentifierAt(sourceIndex, chainStart, { mode: 'prefix' })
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

class DefinitionProvider {
    private readonly navigationSession: MatlabNavigationSession

    constructor (private readonly deps: NavigationSessionDependencies) {
        this.navigationSession = new MatlabNavigationSession(deps, this)
    }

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

        const analysisPosition = lspPositionToAnalysisPosition(params.position, hasUtf8Bom(textDocument))
        if (analysisPosition == null) {
            return []
        }

        try {
            const result = await this.resolveDefinitionWithStatus(textDocument, analysisPosition, documentManager)
            if (result.status === 'ambiguous' || result.status === 'unsupported') {
                Logger.warn(
                    `textDocument/definition returned ${result.status}` +
                    (result.reason != null ? `: ${result.reason}` : '')
                )
            }
            return shiftLocationsForOpenBom(result.locations, documentManager)
        } catch (err) {
            Logger.error(`Error handling textDocument/definition: ${String(err)}`)
            return []
        }
    }

    /**
     * Handles custom `matlab/definitionWithStatus` requests with exact
     * bound source evidence, source-backed navigation entities, and a bounded 2-attempt
     * server consistency budget.
     */
    async handleDefinitionWithStatusRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<DefinitionV6Result> {
        const params = parseDefinitionV6Params(rawParams)
        return await this.navigationSession.resolveDefinitionV6(params, documentManager, options)
    }

    /**
     * Resolves definition status for an open document (internal location projection used
     * by standard LSP `textDocument/definition` and passive hover).
     */
    async resolveDefinitionStatusForDocument (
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
        const session = await this.prepareDocumentSession(textDocument, documentManager)
        reportTelemetry(RequestType.Definition)
        return await session.resolveAtPosition(position)
    }

    /**
     * Prepares a reusable per-document semantic definition session with targeted on-demand
     * readiness, single path/release initialization, and per-session lookup memoization so
     * multi-site callers (e.g. Wave 10 outgoing calls) share one consistent resolution context.
     */
    async prepareDocumentSession (
        textDocument: TextDocument,
        documentManager: TextDocuments<TextDocument>
    ): Promise<PreparedDefinitionSession> {
        return await this.prepareTargetSession(textDocument.uri, textDocument, documentManager)
    }

    /**
     * Prepares a semantic definition session for either an open `TextDocument` or a closed
     * file URI without creating synthetic open documents, optionally pinning every semantic
     * read through `options.trackedView`.
     */
    async prepareTargetSession (
        targetUri: string,
        openDocument: TextDocument | null,
        documentManager: TextDocuments<TextDocument>,
        options: PrepareDefinitionSessionOptions = {}
    ): Promise<PreparedDefinitionSession> {
        const canonicalUri = toCanonicalFileUri(targetUri)
        const trackedView: TrackedFileInfoView | undefined = options.trackedView
        const skipBuiltinFallback = options.skipBuiltinFallback === true
        const readEntry = (uri: string): Readonly<FileIndexEntry> | undefined =>
            trackedView != null ? trackedView.getEntry(uri) : this.deps.fileInfoIndex.getEntry(uri)

        const flushOpenDocumentParse = async (doc: TextDocument): Promise<boolean> => {
            if (typeof this.deps.documentIndexer.ensureDocumentParsed === 'function') {
                return await this.deps.documentIndexer.ensureDocumentParsed(doc)
            }
            return await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(doc)
        }

        if (options.skipInitialTargetPreparation !== true) {
            // Targeted on-demand readiness: drain any pending watched-file mutations
            // and flush open-buffer AST parses WITHOUT joining an active full-workspace scan.
            if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.awaitPendingMutations === 'function') {
                await this.deps.workspaceIndexer.awaitPendingMutations()
            }
            let flushedTarget = true
            if (openDocument != null) {
                flushedTarget = await flushOpenDocumentParse(openDocument)
            }
            if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
                await this.deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
            } else {
                await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
            }

            const targetEntry = readEntry(canonicalUri)
            if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
                const reason = targetEntry?.status === 'skippedSizeLimit'
                    ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                    : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
                reportTelemetry(RequestType.Definition, 'File not indexed')
                throw new ResponseError(ErrorCodes.InternalError, reason)
            }
        }

        const syncedClassFolders = new Set<string>(
            (options.preSyncedClassFolders ?? []).map(folder => canonicalFileKey(folder))
        )
        const ensureFileIndexed = async (uri: string): Promise<Readonly<FileIndexEntry> | undefined> => {
            const targetCanonical = toCanonicalFileUri(uri)
            const openDoc = findOpenDocumentByUri(documentManager, targetCanonical)
            if (openDoc != null) {
                await flushOpenDocumentParse(openDoc)
            } else {
                // Pre-check raw index before pinning so a first lazy load does not pin absence and invalidate itself.
                const existing = this.deps.fileInfoIndex.getEntry(targetCanonical)
                if (existing == null || (existing.status == null && existing.lifecycleState === 'closed')) {
                    if (typeof this.deps.indexer.indexFileFromDisk === 'function') {
                        await this.deps.indexer.indexFileFromDisk(targetCanonical)
                    } else if (typeof this.deps.indexer.indexFile === 'function') {
                        await this.deps.indexer.indexFile(targetCanonical)
                    }
                }
            }

            const rawAfterIndex = this.deps.fileInfoIndex.getEntry(targetCanonical)
            const classDefFolder = rawAfterIndex?.codeInfo?.classDefFolder ??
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
                }
                trackedView?.recordClassFolderDependency(classDefFolder)
            }

            return readEntry(targetCanonical)
        }

        // Ensure @Class siblings for the active target itself if it is inside an @Class folder
        const initialEntry = this.deps.fileInfoIndex.getEntry(canonicalUri)
        if (initialEntry?.codeInfo?.classDefFolder != null || getAssociatedClassdefUriFromClassFolder(canonicalUri) != null) {
            await ensureFileIndexed(canonicalUri)
        }

        const refreshedEntry = readEntry(canonicalUri)
        const codeInfo = refreshedEntry?.status === 'ok' ? refreshedEntry.codeInfo : undefined
        if (codeInfo == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                refreshedEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`
            )
        }

        const sourceIndex = SourceIndex.forEntry(refreshedEntry, documentManager, trackedView)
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

        // Per-session memoization caches so multi-site consumers avoid redundant MVM/filesystem work
        const privateFileCache = new Map<string, string | null>()
        const expressionFileCache = new Map<string, ExpressionFileResolution>()
        const externalMFileCache = new Map<string, { location: Location, inferredKind?: ExternalFileTargetKind }>()
        const metaAnalysisCache = new WeakMap<ScopedVisitContext[], ReturnType<typeof analyzeFileMetaClassReferences>>()
        const staticReceiverCache = new Map<string, ResolvedClassHandle>()
        const openDocsByKey = new Map<string, TextDocument>()
        for (const doc of documentManager.all()) {
            openDocsByKey.set(canonicalFileKey(doc.uri), doc)
        }

        // =====================================================================
        // Helper: Private Folder Resolution (`<dir>/private/<name>.m` or `@Class/private/`)
        // =====================================================================
        const resolvePrivateFile = async (bareName: string, contextUri: string): Promise<string | null> => {
            if (bareName.includes('.')) {
                return null
            }
            const cacheKey = `${canonicalFileKey(contextUri)}\0${bareName}`
            if (privateFileCache.has(cacheKey)) {
                return privateFileCache.get(cacheKey) ?? null
            }
            const candidateDirs: string[] = []
            const ctxFs = tryGetNormalizedFsPath(contextUri)
            if (ctxFs != null) {
                candidateDirs.push(dirnameNormalizedPath(ctxFs))
            }
            const ctxEntry = readEntry(contextUri)
            const classFolder = ctxEntry?.codeInfo?.classDefFolder
            if (classFolder != null) {
                const classFolderFs = tryGetNormalizedFsPath(classFolder)
                if (classFolderFs != null && !candidateDirs.some(d => canonicalFileKey(d) === canonicalFileKey(classFolderFs))) {
                    candidateDirs.push(classFolderFs)
                }
            }

            for (const dir of candidateDirs) {
                const privateDir = joinNormalizedPath(dir, 'private')
                const directFile = joinNormalizedPath(privateDir, `${bareName}.m`)
                const directUri = toCanonicalFileUri(directFile)
                if (openDocsByKey.has(canonicalFileKey(directUri)) || await isRegularFilePath(directFile)) {
                    privateFileCache.set(cacheKey, directUri)
                    return directUri
                }
                const privateClassFile = joinNormalizedPath(joinNormalizedPath(privateDir, `@${bareName}`), `${bareName}.m`)
                const privateClassUri = toCanonicalFileUri(privateClassFile)
                if (openDocsByKey.has(canonicalFileKey(privateClassUri)) || await isRegularFilePath(privateClassFile)) {
                    privateFileCache.set(cacheKey, privateClassUri)
                    return privateClassUri
                }
            }
            privateFileCache.set(cacheKey, null)
            return null
        }

        // =====================================================================
        // Helper: PathResolver wrapper distinguishing file / directory / not_found
        // =====================================================================
        const resolveExpressionFile = async (
            expr: string,
            contextUri: string
        ): Promise<ExpressionFileResolution> => {
            const cacheKey = `${canonicalFileKey(contextUri)}\0${expr}`
            const cached = expressionFileCache.get(cacheKey)
            if (cached != null) {
                return cached
            }
            const result = await resolveExpressionFileOnly(expr, contextUri, '', this.deps.pathResolver)
            if (result.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `PathResolver failed while resolving "${expr}": ${result.message}`
                )
            }
            expressionFileCache.set(cacheKey, result)
            return result
        }

        // =====================================================================
        // Helper: Resolve a class name -> workspace_class | external_class | ambiguous | not_found
        // =====================================================================
        const baseClassResolutionDeps = {
            fileInfoIndex: this.deps.fileInfoIndex,
            trackedView,
            pathResolver: this.deps.pathResolver,
            documentManager,
            externalMetadataProvider: this.deps.externalMetadataProvider,
            pathEpoch,
            isUriInWorkspace,
            ensureFileIndexed,
            resolvePrivateFile,
            resolveExpressionFile
        }
        const r2019bClassResolutionDeps = { ...baseClassResolutionDeps, inheritNestedImports: true }
        const preR2019bClassResolutionDeps = { ...baseClassResolutionDeps, inheritNestedImports: false }
        const getClassResolutionDeps = (useR2019bSemantics: boolean): typeof r2019bClassResolutionDeps =>
            useR2019bSemantics ? r2019bClassResolutionDeps : preR2019bClassResolutionDeps

        const resolveClassByName = async (
            rawClassName: string,
            contextUri: string,
            activeImports?: ActiveImportsSnapshot,
            useR2019bSemantics: boolean = inheritNestedImports
        ): Promise<ResolvedClassHandle> => {
            return await resolveSharedClassByName(
                rawClassName,
                contextUri,
                activeImports,
                getClassResolutionDeps(useR2019bSemantics)
            )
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
            // Access = {?Friend1, ?Friend2}: per MathWorks docs & live R2026b verification,
            // grants access to the defining class, listed friend classes, and subclasses of listed friend classes.
            if (callerClassQualifiedName != null && callerClassQualifiedName === definingClassQualifiedName) {
                return true
            }
            for (const friend of access.allowedClasses) {
                if (ancestors.names.has(friend)) {
                    return true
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
        ): Promise<{ location: Location, inferredKind?: ExternalFileTargetKind }> => {
            const canonicalTargetUri = toCanonicalFileUri(fileUri)
            const cacheKey = `${canonicalFileKey(canonicalTargetUri)}\0${symbolName}\0${memberOnly ? '1' : '0'}`
            const cached = externalMFileCache.get(cacheKey)
            if (cached != null) {
                return cached
            }
            const fallbackLoc = Location.create(canonicalTargetUri, Range.create(0, 0, 0, 0))
            if (!FileNameUtils.isMFile(fileFsPath)) {
                const res = { location: fallbackLoc }
                externalMFileCache.set(cacheKey, res)
                return res
            }
            const cacheAndReturn = (
                res: { location: Location, inferredKind?: ExternalFileTargetKind }
            ): { location: Location, inferredKind?: ExternalFileTargetKind } => {
                externalMFileCache.set(cacheKey, res)
                return res
            }
            try {
                const extEntry = await ensureFileIndexed(fileUri)
                const extCodeInfo = extEntry?.status === 'ok' ? extEntry.codeInfo : undefined
                if (extCodeInfo == null) {
                    return cacheAndReturn({ location: fallbackLoc })
                }
                const extClassScope = extCodeInfo.globalScopeInfo.classScope
                if (!memberOnly) {
                    if (extClassScope?.classdefInfo?.declarationNameId.name === symbolName) {
                        return cacheAndReturn({
                            location: getClassdefDeclarationLocation(extClassScope.classdefInfo),
                            inferredKind: 'class'
                        })
                    }
                    const extPrimaryFn = extCodeInfo.globalScopeInfo.functionScopes.get(symbolName)
                    if (extPrimaryFn?.isPublic === true && extPrimaryFn.functionScopeInfo != null && !extPrimaryFn.isMethod) {
                        return cacheAndReturn({
                            location: Location.create(canonicalTargetUri, extPrimaryFn.functionScopeInfo.declarationNameId.range),
                            inferredKind: 'function'
                        })
                    }
                }
                const extOwnerClass = extClassScope ?? extCodeInfo.associatedClassInfo
                const extOwnerClassdef = extOwnerClass?.classdefInfo
                if (extOwnerClass != null && extOwnerClassdef != null) {
                    const extOwnerUri = extOwnerClassdef.parentScope.codeInfo.uri
                    const extOwnerEntry = readEntry(extOwnerUri)
                    const extSourceIndex = SourceIndex.forEntry(extOwnerEntry, documentManager, trackedView)
                    const method = extOwnerClass.functionScopes.get(symbolName)
                    if (method != null && !method.isConstructor) {
                        const methodLoc = getPreferredMethodLocation(method)
                        if (methodLoc != null) {
                            return cacheAndReturn({ location: methodLoc, inferredKind: 'method' })
                        }
                    }
                    const prop = extOwnerClass.properties.get(symbolName)
                    if (prop != null) {
                        return cacheAndReturn({ location: Location.create(toCanonicalFileUri(extOwnerUri), prop.range), inferredKind: 'property' })
                    }
                    const enumMember = extOwnerClass.enumerations.get(symbolName)
                    if (enumMember != null) {
                        return cacheAndReturn({ location: Location.create(toCanonicalFileUri(extOwnerUri), enumMember.range), inferredKind: 'property' })
                    }
                    if (extSourceIndex != null && extOwnerClassdef.eventsBlocks.length > 0) {
                        const ev = parseEventDeclarations(extSourceIndex, extOwnerClassdef).find(e => e.name === symbolName)
                        if (ev != null) {
                            return cacheAndReturn({ location: Location.create(toCanonicalFileUri(extOwnerUri), ev.range), inferredKind: 'event' })
                        }
                    }
                }
                if (!memberOnly && extClassScope == null && extCodeInfo.globalScopeInfo.functionScopes.size === 0) {
                    return cacheAndReturn({ location: fallbackLoc, inferredKind: 'script' })
                }
            } catch {
                // External files may be unreadable, oversized, or unparseable; gracefully fall back to (0,0)
            }
            return cacheAndReturn({ location: fallbackLoc })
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
        // Helper: Collect strict ancestor keys/names of a class in O(V + E) for diamond dominance pruning
        // =====================================================================
        const collectTransitiveAncestorsOfClass = async (
            cls: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>
        ): Promise<{ keys: Set<string>, names: Set<string> }> => {
            const keys = new Set<string>()
            const names = new Set<string>()
            const startKey = cls.kind === 'workspace_class' ? cls.canonicalKey : `ext:${cls.qualifiedName}`
            const visited = new Set<string>([startKey])
            const queue: Array<Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>> = [cls]

            while (queue.length > 0) {
                const cur = queue.shift() as Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>
                if (cur.kind === 'external_class') {
                    for (const sup of cur.metadata.transitiveSuperclasses) {
                        names.add(sup)
                    }
                    continue
                }
                for (const baseRef of cur.classdefInfo.baseClasses) {
                    const resolvedBase = await resolveClassByName(baseRef.name, cur.uri, undefined)
                    if (resolvedBase.kind === 'workspace_class') {
                        keys.add(resolvedBase.canonicalKey)
                        names.add(resolvedBase.qualifiedName)
                        if (!visited.has(resolvedBase.canonicalKey)) {
                            visited.add(resolvedBase.canonicalKey)
                            queue.push(resolvedBase)
                        }
                    } else if (resolvedBase.kind === 'external_class') {
                        const extKey = `ext:${resolvedBase.qualifiedName}`
                        keys.add(extKey)
                        names.add(resolvedBase.qualifiedName)
                        for (const sup of resolvedBase.metadata.transitiveSuperclasses) {
                            names.add(sup)
                        }
                        if (!visited.has(extKey)) {
                            visited.add(extKey)
                            queue.push(resolvedBase)
                        }
                    }
                }
            }
            return { keys, names }
        }

        // =====================================================================
        // Helper: Upward Class Hierarchy Member Lookup (O(V + E) with cyclic-diamond & override handling)
        // =====================================================================
        const resolveMemberInClassHierarchy = async (
            startClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>,
            memberName: string,
            _unusedVisited: Set<string> = new Set(),
            instanceDispatchOnly: boolean = false
        ): Promise<ResolvedMemberOutcome> => {
            const buildExternalMemberOutcome = async (
                extClass: Extract<ResolvedClassHandle, { kind: 'external_class' }>,
                defining: string,
                memberKind: ExternalMetadataTargetKind
            ): Promise<{ kind: 'delegate_ws', wsClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' }> } | ResolvedMemberOutcome> => {
                const meta = extClass.metadata
                const qualifiedName = `${defining}.${memberName}`
                const resolvedExt = await resolveExpressionFile(defining, canonicalUri)
                if (resolvedExt.status === 'resolved' && isUriInWorkspace(resolvedExt.uri)) {
                    if (!FileNameUtils.isMFile(resolvedExt.fsPath)) {
                        return {
                            kind: 'unsupported',
                            unsupportedCause: 'unverified_target',
                            reason: `Workspace defining class "${defining}" resolves to non-.m file "${resolvedExt.fsPath}" which has no representable MATLAB source declaration.`
                        }
                    }
                    const wsDefiningClass = await resolveClassByName(defining, canonicalUri, undefined)
                    if (wsDefiningClass.kind === 'workspace_class') {
                        return { kind: 'delegate_ws', wsClass: wsDefiningClass }
                    }
                    return { kind: 'not_found' }
                }
                const isSameClass = defining === meta.name
                let extUri: string | undefined
                let extFsPath: string | undefined
                if (resolvedExt.status === 'resolved') {
                    extUri = resolvedExt.uri
                    extFsPath = resolvedExt.fsPath
                } else if (isSameClass && extClass.uri != null && !isUriInWorkspace(extClass.uri)) {
                    extUri = extClass.uri
                    extFsPath = extClass.fsPath
                }
                let locations: Location[] = []
                let finalUri = extUri
                if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                    const exact = await resolveExternalMFileLocation(extUri, extFsPath, memberName, true)
                    locations = [exact.location]
                    finalUri = exact.location.uri
                }
                const externalTarget = finalUri != null
                    ? createFileExternalTarget(qualifiedName, memberKind, finalUri)
                    : createMetadataExternalTarget(qualifiedName, memberKind)
                return {
                    kind: 'external',
                    externalTarget,
                    locations,
                    reason: `${memberKind === 'method' ? 'Method' : 'Property'} "${qualifiedName}" is declared in external MATLAB class "${defining}".`
                }
            }

            interface WorkspaceMemberHit {
                readonly kind: 'workspace'
                readonly definingClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' }>
                readonly loc: Location
                readonly label: string
            }
            interface ExternalMemberHit {
                readonly kind: 'external'
                readonly definingClass: Extract<ResolvedClassHandle, { kind: 'external_class' }>
                readonly definingQualifiedName: string
                readonly outcome: Extract<ResolvedMemberOutcome, { kind: 'external' }>
            }
            type MemberHit = WorkspaceMemberHit | ExternalMemberHit

            const visited = new Set<string>()
            const queue: Array<Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>> = [startClass]
            const workspaceHits = new Map<string, WorkspaceMemberHit>()
            const externalHits = new Map<string, ExternalMemberHit>()
            const ambiguousCodes = new Set<AmbiguityCode>()
            const ambiguousCandidates: DefinitionCandidateInfo[] = []
            let firstUnsupported: Extract<ResolvedMemberOutcome, { kind: 'unsupported' }> | undefined

            while (queue.length > 0) {
                const cur = queue.shift() as Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>
                const visitKey = cur.kind === 'workspace_class' ? cur.canonicalKey : `ext:${cur.qualifiedName}`
                if (visited.has(visitKey)) {
                    continue
                }
                visited.add(visitKey)

                if (cur.kind === 'external_class') {
                    const meta = cur.metadata
                    const extMethod = meta.methods.find(m => m.name === memberName)
                    if (extMethod != null) {
                        const defining = extMethod.definingClass.length > 0 ? extMethod.definingClass : meta.name
                        if (instanceDispatchOnly) {
                            const definingShort = defining.split('.').pop()
                            if (extMethod.isStatic || extMethod.name === definingShort) {
                                continue
                            }
                            if (!(await isAccessAllowedFromCaller(extMethod.access, null, defining))) {
                                continue
                            }
                        }
                        const extOutcome = await buildExternalMemberOutcome(cur, defining, 'method')
                        if (extOutcome.kind === 'delegate_ws') {
                            if (!visited.has(extOutcome.wsClass.canonicalKey)) {
                                queue.push(extOutcome.wsClass)
                            }
                        } else if (extOutcome.kind === 'external') {
                            const k = externalTargetKey(extOutcome.externalTarget)
                            if (!externalHits.has(k)) {
                                externalHits.set(k, {
                                    kind: 'external',
                                    definingClass: cur,
                                    definingQualifiedName: defining,
                                    outcome: extOutcome
                                })
                            }
                        } else if (extOutcome.kind === 'unsupported' && firstUnsupported == null) {
                            firstUnsupported = extOutcome
                        }
                        continue
                    }
                    if (!instanceDispatchOnly) {
                        const extProp = meta.properties.find(p => p.name === memberName)
                        if (extProp != null) {
                            const defining = extProp.definingClass.length > 0 ? extProp.definingClass : meta.name
                            const extOutcome = await buildExternalMemberOutcome(cur, defining, 'property')
                            if (extOutcome.kind === 'delegate_ws') {
                                if (!visited.has(extOutcome.wsClass.canonicalKey)) {
                                    queue.push(extOutcome.wsClass)
                                }
                            } else if (extOutcome.kind === 'external') {
                                const k = externalTargetKey(extOutcome.externalTarget)
                                if (!externalHits.has(k)) {
                                    externalHits.set(k, {
                                        kind: 'external',
                                        definingClass: cur,
                                        definingQualifiedName: defining,
                                        outcome: extOutcome
                                    })
                                }
                            } else if (extOutcome.kind === 'unsupported' && firstUnsupported == null) {
                                firstUnsupported = extOutcome
                            }
                        }
                    }
                    continue
                }

                // Check defining class first; overrides win over superclasses so do not walk past a defining class
                const directLoc = await findDirectMemberInWorkspaceClass(cur, memberName, instanceDispatchOnly)
                if (directLoc != null) {
                    if (cur === startClass) {
                        return { kind: 'workspace', locations: [directLoc] }
                    }
                    const k = `${canonicalFileKey(directLoc.uri)}|${directLoc.range.start.line}:${directLoc.range.start.character}`
                    if (!workspaceHits.has(k)) {
                        workspaceHits.set(k, {
                            kind: 'workspace',
                            definingClass: cur,
                            loc: directLoc,
                            label: `${cur.qualifiedName}.${memberName}`
                        })
                    }
                    continue
                }

                for (const baseRef of cur.classdefInfo.baseClasses) {
                    const resolvedBase = await resolveClassByName(baseRef.name, cur.uri, undefined)
                    if (resolvedBase.kind === 'ambiguous') {
                        for (const code of resolvedBase.ambiguityCodes) {
                            ambiguousCodes.add(code)
                        }
                        ambiguousCandidates.push(...resolvedBase.candidates)
                        continue
                    }
                    if (resolvedBase.kind === 'not_found' || resolvedBase.kind === 'primitive_type') {
                        continue
                    }
                    const nextKey = resolvedBase.kind === 'workspace_class'
                        ? resolvedBase.canonicalKey
                        : `ext:${resolvedBase.qualifiedName}`
                    if (!visited.has(nextKey)) {
                        queue.push(resolvedBase)
                    }
                }
            }

            // Prune hits strictly dominated by a subclass override (handles diamond single-branch overrides
            // while preserving true ambiguity in mutual inheritance cycles).
            let survivingHits: MemberHit[] = [
                ...Array.from(workspaceHits.values()),
                ...Array.from(externalHits.values())
            ]
            if (survivingHits.length > 1) {
                const ancestorsByHit = await Promise.all(
                    survivingHits.map(async h => await collectTransitiveAncestorsOfClass(h.definingClass))
                )
                const reaches = (i: number, j: number): boolean => {
                    const anc = ancestorsByHit[i]
                    const target = survivingHits[j]
                    if (target.kind === 'workspace') {
                        return anc.keys.has(target.definingClass.canonicalKey) ||
                            anc.names.has(target.definingClass.qualifiedName)
                    }
                    return anc.keys.has(`ext:${target.definingQualifiedName}`) ||
                        anc.names.has(target.definingQualifiedName)
                }
                survivingHits = survivingHits.filter((_, j) =>
                    !survivingHits.some((__, i) => i !== j && reaches(i, j) && !reaches(j, i))
                )
            }

            const wsValues = survivingHits.filter((h): h is WorkspaceMemberHit => h.kind === 'workspace')
            const extValues = survivingHits.filter((h): h is ExternalMemberHit => h.kind === 'external')
            const totalDistinct = wsValues.length + extValues.length
            const directCandidates: DefinitionCandidateInfo[] = totalDistinct > 1
                ? [
                        ...wsValues.map((w): DefinitionCandidateInfo => ({ kind: 'local', label: w.label, uri: w.loc.uri, range: w.loc.range })),
                        ...extValues.map((e): DefinitionCandidateInfo => ({
                            kind: 'external',
                            label: e.outcome.externalTarget.qualifiedName,
                            externalTarget: e.outcome.externalTarget
                        }))
                    ]
                : []

            if (totalDistinct > 1) {
                ambiguousCodes.add('inherited_member')
            }
            if (ambiguousCodes.size > 0) {
                return {
                    kind: 'ambiguous',
                    ambiguityCodes: normalizeAmbiguityCodes([...ambiguousCodes]),
                    candidates: [...ambiguousCandidates, ...directCandidates]
                }
            }

            if (wsValues.length === 1) {
                return { kind: 'workspace', locations: [wsValues[0].loc] }
            }
            if (extValues.length === 1) {
                return extValues[0].outcome
            }
            if (firstUnsupported != null) {
                return firstUnsupported
            }

            return { kind: 'not_found' }
        }

        // =====================================================================
        // Helper: Resolve property declared type along a class hierarchy (O(V + E), cyclic-diamond safe)
        // =====================================================================
        const resolveTypedPropertyClass = async (
            ownerClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>,
            propName: string
        ): Promise<ResolvedClassHandle> => {
            if (ownerClass.kind !== 'workspace_class') {
                return { kind: 'not_found' }
            }

            interface TypedPropertyHit {
                readonly definingClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' }>
                readonly propType: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' | 'primitive_type' }> | null
                readonly ambiguous?: {
                    readonly codes: readonly AmbiguityCode[]
                    readonly candidates: readonly DefinitionCandidateInfo[]
                }
            }

            const visited = new Set<string>()
            const queue: Array<Extract<ResolvedClassHandle, { kind: 'workspace_class' }>> = [ownerClass]
            const hits: TypedPropertyHit[] = []
            const ambiguousCodes = new Set<AmbiguityCode>()
            const ambiguousCandidates: DefinitionCandidateInfo[] = []

            while (queue.length > 0) {
                const cur = queue.shift() as Extract<ResolvedClassHandle, { kind: 'workspace_class' }>
                if (visited.has(cur.canonicalKey)) {
                    continue
                }
                visited.add(cur.canonicalKey)

                if (cur.sourceIndex != null) {
                    const typedProps = parseTypedProperties(cur.sourceIndex, cur.classInfo)
                    const declaredType = typedProps.get(propName)
                    if (declaredType != null) {
                        const resolvedType = await resolveClassByName(declaredType, cur.uri, undefined)
                        if (cur === ownerClass) {
                            return resolvedType
                        }
                        if (resolvedType.kind === 'ambiguous') {
                            hits.push({
                                definingClass: cur,
                                propType: null,
                                ambiguous: {
                                    codes: resolvedType.ambiguityCodes,
                                    candidates: resolvedType.candidates
                                }
                            })
                        } else if (resolvedType.kind !== 'not_found') {
                            hits.push({ definingClass: cur, propType: resolvedType })
                        } else {
                            hits.push({ definingClass: cur, propType: null })
                        }
                        continue
                    }
                }

                // If this class declares the property untyped, record blocker and do not walk past it
                if (cur.classInfo.properties.has(propName)) {
                    if (cur === ownerClass) {
                        return { kind: 'not_found' }
                    }
                    hits.push({ definingClass: cur, propType: null })
                    continue
                }

                for (const baseRef of cur.classdefInfo.baseClasses) {
                    const resolvedBase = await resolveClassByName(baseRef.name, cur.uri, undefined)
                    if (resolvedBase.kind === 'ambiguous') {
                        for (const code of resolvedBase.ambiguityCodes) {
                            ambiguousCodes.add(code)
                        }
                        ambiguousCandidates.push(...resolvedBase.candidates)
                        continue
                    }
                    if (resolvedBase.kind === 'workspace_class' && !visited.has(resolvedBase.canonicalKey)) {
                        queue.push(resolvedBase)
                    }
                }
            }

            let survivingHits = hits
            if (survivingHits.length > 1) {
                const ancestorsByHit = await Promise.all(
                    survivingHits.map(async h => await collectTransitiveAncestorsOfClass(h.definingClass))
                )
                const reaches = (i: number, j: number): boolean =>
                    ancestorsByHit[i].keys.has(survivingHits[j].definingClass.canonicalKey) ||
                    ancestorsByHit[i].names.has(survivingHits[j].definingClass.qualifiedName)
                survivingHits = survivingHits.filter((_, j) =>
                    !survivingHits.some((__, i) => i !== j && reaches(i, j) && !reaches(j, i))
                )
            }

            const resolvedHits = new Map<string, Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' | 'primitive_type' }>>()
            let hasUntypedSurviving = false
            for (const h of survivingHits) {
                if (h.ambiguous != null) {
                    for (const code of h.ambiguous.codes) {
                        ambiguousCodes.add(code)
                    }
                    ambiguousCandidates.push(...h.ambiguous.candidates)
                    continue
                }
                if (h.propType == null) {
                    hasUntypedSurviving = true
                    continue
                }
                const key = h.propType.kind === 'workspace_class'
                    ? h.propType.canonicalKey
                    : h.propType.kind === 'external_class'
                        ? `ext:${h.propType.qualifiedName}`
                        : `prim:${h.propType.qualifiedName.toLowerCase()}`
                if (!resolvedHits.has(key)) {
                    resolvedHits.set(key, h.propType)
                }
            }

            const distinctHits = Array.from(resolvedHits.values())
            const directCandidates: DefinitionCandidateInfo[] = distinctHits.length > 1 || (distinctHits.length > 0 && hasUntypedSurviving)
                ? distinctHits.map((h): DefinitionCandidateInfo => {
                    if (h.kind === 'workspace_class') {
                        return {
                            kind: 'local',
                            label: h.qualifiedName,
                            uri: h.uri,
                            range: h.classdefInfo.declarationNameId.range
                        }
                    }
                    if (h.kind === 'external_class') {
                        return {
                            kind: 'external',
                            label: h.qualifiedName,
                            externalTarget: h.uri != null && !isUriInWorkspace(h.uri)
                                ? createFileExternalTarget(h.qualifiedName, 'class', h.uri)
                                : createMetadataExternalTarget(h.qualifiedName, 'class')
                        }
                    }
                    return { kind: 'label', label: h.qualifiedName }
                })
                : []

            if (distinctHits.length > 1 || (distinctHits.length > 0 && hasUntypedSurviving)) {
                ambiguousCodes.add('inherited_property_type')
            }
            if (ambiguousCodes.size > 0) {
                return {
                    kind: 'ambiguous',
                    ambiguityCodes: normalizeAmbiguityCodes([...ambiguousCodes]),
                    candidates: [...ambiguousCandidates, ...directCandidates]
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
            ctx: ScopedVisitContext,
            activeOwnedScopes: ScopedVisitContext[],
            useR2019bSemantics: boolean
        ): Promise<ResolvedClassHandle> => {
            const modeTag = useR2019bSemantics ? 'cur' : 'pre'
            const cacheKey = `${modeTag}\0${ctx.scopeKey}\0${varName}`
            const cached = staticReceiverCache.get(cacheKey)
            if (cached != null) {
                return cached
            }
            const res = await resolveSharedStaticReceiverClass(
                varName,
                ctx,
                codeInfo,
                canonicalUri,
                sourceIndex,
                activeOwnedScopes,
                getClassResolutionDeps(useR2019bSemantics)
            )
            staticReceiverCache.set(cacheKey, res)
            return res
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
            ctx: ScopedVisitContext,
            activeOwnedScopes: ScopedVisitContext[],
            useR2019bSemantics: boolean
        ): Promise<DefinitionWithStatusResult> => {
            const varName = components[0].name
            const exprText = components.slice(0, selectedIdx + 1).map(c => c.name).join('.')
            const receiverClass = await resolveStaticReceiverClass(varName, ctx, activeOwnedScopes, useR2019bSemantics)

            if (receiverClass.kind === 'ambiguous') {
                return ambiguousDefinition(receiverClass.ambiguityCodes, receiverClass.candidates)
            }

            // Explicit `struct(...)` receiver: resolve direct or nested local field writes (`s.field`, `s.a.b`)
            if (receiverClass.kind === 'primitive_type') {
                if (receiverClass.qualifiedName.toLowerCase() === 'struct') {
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
                return {
                    locations: [],
                    status: 'not_found',
                    reason: `Member "${components[selectedIdx].name}" was not found on primitive type "${receiverClass.qualifiedName}".`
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
                    return ambiguousDefinition(nextClass.ambiguityCodes, nextClass.candidates)
                }
                if (nextClass.kind === 'primitive_type') {
                    return {
                        locations: [],
                        status: 'not_found',
                        reason: `Member "${components[selectedIdx].name}" was not found on primitive type "${nextClass.qualifiedName}".`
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
                return ambiguousDefinition(memberOutcome.ambiguityCodes, memberOutcome.candidates)
            }
            if (memberOutcome.kind === 'unsupported') {
                return {
                    locations: [],
                    status: 'unsupported',
                    ...(memberOutcome.unsupportedCause != null ? { unsupportedCause: memberOutcome.unsupportedCause } : {}),
                    reason: memberOutcome.reason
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
            privateOnly: boolean = false,
            allowBuiltin: boolean = false
        ): Promise<DefinitionWithStatusResult | 'directory' | 'not_found'> => {
            const inspectResolvedFile = async (
                fileUri: string,
                fileFsPath: string
            ): Promise<DefinitionWithStatusResult | 'not_found'> => {
                // Workspace membership MUST be checked before extension or external metadata handling.
                if (isUriInWorkspace(fileUri)) {
                    if (!FileNameUtils.isMFile(fileFsPath)) {
                        return {
                            locations: [],
                            status: 'unsupported',
                            unsupportedCause: 'unverified_target',
                            reason: `Workspace symbol "${expr}" resolves to non-.m file "${fileFsPath}" which has no representable MATLAB source declaration.`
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

                    // 2. Primary public function matching selectedName (or filename-routed primary function when fileStem === selectedName)
                    const fileStem = FileNameUtils.getFilePathFromUri(defCodeInfo.uri).split(/[\\/]/).pop()?.replace(/\.m$/i, '')
                    const primaryFn = defCodeInfo.globalScopeInfo.functionScopes.get(selectedName) ??
                        (defClassScope == null && defCodeInfo.associatedClassInfo == null && fileStem === selectedName
                            ? Array.from(defCodeInfo.globalScopeInfo.functionScopes.values()).find(
                                fn => fn.isPublic && !fn.isMethod && fn.functionScopeInfo != null
                            )
                            : undefined)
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
                        const ownerEntry = readEntry(ownerUri)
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
                            sourceIndex: SourceIndex.forEntry(ownerEntry, documentManager, trackedView)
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
                            return ambiguousDefinition(memberRes.ambiguityCodes, memberRes.candidates)
                        }
                        if (memberRes.kind === 'unsupported') {
                            return {
                                locations: [],
                                status: 'unsupported',
                                ...(memberRes.unsupportedCause != null ? { unsupportedCause: memberRes.unsupportedCause } : {}),
                                reason: memberRes.reason
                            }
                        }
                    }

                    // 4. Plain MATLAB script (no classdef, no associatedClassInfo, and no public/method function, e.g., `startup.m`)
                    const hasPublicOrMethodFn = Array.from(defCodeInfo.globalScopeInfo.functionScopes.values()).some(
                        fn => fn.isPublic || fn.isMethod
                    )
                    if (
                        defClassScope == null &&
                        defCodeInfo.associatedClassInfo == null &&
                        !hasPublicOrMethodFn &&
                        fileStem === selectedName
                    ) {
                        return {
                            locations: [Location.create(toCanonicalFileUri(defCodeInfo.uri), Range.create(0, 0, 0, 0))],
                            status: 'resolved'
                        }
                    }

                    return 'not_found'
                }

                // External MATLAB / toolbox file: index .m files on demand to recover exact declaration ranges.
                // When MVM metadata identifies an inherited member on a different `definingClass`, resolve
                // `definingClass` independently rather than pointing at the subclass file!
                const extKind: ExternalFileTargetKind = FileNameUtils.isMFile(fileFsPath) ? 'function' : 'unknown'
                let qualifiedName = expr
                let finalKind: ExternalFileTargetKind = extKind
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
                                const memberKind: ExternalMetadataTargetKind = extMethod != null ? 'method' : 'property'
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
                                        if (isUriInWorkspace(resolvedDef.uri)) {
                                            return await inspectResolvedFile(resolvedDef.uri, resolvedDef.fsPath)
                                        }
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
                                const externalTarget = targetUri != null
                                    ? createFileExternalTarget(memberQName, memberKind, targetUri)
                                    : createMetadataExternalTarget(memberQName, memberKind)
                                return {
                                    locations: memberLocs,
                                    status: 'external',
                                    externalTarget,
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
                    externalTarget: createFileExternalTarget(qualifiedName, finalKind, finalUri),
                    reason: `Symbol "${qualifiedName}" is declared outside the workspace (${finalFsPath}).`
                }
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
                    return ambiguousDefinition(resolvedClass.ambiguityCodes, resolvedClass.candidates)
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
                        return ambiguousDefinition(memberRes.ambiguityCodes, memberRes.candidates)
                    }
                    if (memberRes.kind === 'unsupported') {
                        return {
                            locations: [],
                            status: 'unsupported',
                            ...(memberRes.unsupportedCause != null ? { unsupportedCause: memberRes.unsupportedCause } : {}),
                            reason: memberRes.reason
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
                        externalTarget: createMetadataExternalTarget(metaRes.metadata.name, 'class'),
                        reason: `Class "${metaRes.metadata.name}" is an external MATLAB class.`
                    }
                }
            }

            // 4b. Confirmed MATLAB C++ built-in fallback (e.g. `sin`, `zeros`, `nargin`)
            if (
                allowBuiltin &&
                !skipBuiltinFallback &&
                !expr.includes('.') &&
                /^[A-Za-z][A-Za-z0-9_]*$/.test(expr) &&
                typeof this.deps.pathResolver.checkBuiltins === 'function'
            ) {
                const confirmed = await this.deps.pathResolver.checkBuiltins([expr])
                if (confirmed.has(expr)) {
                    return {
                        locations: [],
                        status: 'external',
                        externalTarget: createBuiltinExternalTarget(expr),
                        reason: `Built-in MATLAB function "${expr}" has no workspace source declaration.`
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
            options?: { readonly wildcardOnly?: boolean, readonly allowBuiltin?: boolean }
        ): Promise<DefinitionWithStatusResult> => {
            const wildcardOnly = options?.wildcardOnly === true
            const selectedSlice = allComponents.slice(0, selectedIdx + 1).map(c => c.name)
            const selectedName = selectedSlice[selectedSlice.length - 1]
            const rawJoined = selectedSlice.join('.')

            const aliasAmbiguityReasons = getImportAmbiguityForAlias(activeImports, selectedSlice[0])
            if (aliasAmbiguityReasons.length > 0) {
                return ambiguousDefinition(['import_scope'])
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
                    const wcHits: Array<{ readonly result: DefinitionWithStatusResult, readonly candidateLabel: string }> = []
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
                            ? `local:${canonicalFileKey(hit.locations[0].uri)}|${hit.locations[0].range.start.line}:${hit.locations[0].range.start.character}`
                            : (hit.status === 'external' && hit.externalTarget != null
                                    ? `ext:${externalTargetKey(hit.externalTarget)}`
                                    : `label:${cand}`)
                        if (!seenKeys.has(hitKey)) {
                            seenKeys.add(hitKey)
                            wcHits.push({ result: hit, candidateLabel: cand })
                        }
                    }
                    if (wcHits.length === 1) {
                        return wcHits[0].result
                    }
                    if (wcHits.length > 1) {
                        const candidates: DefinitionCandidateInfo[] = wcHits.map(({ result: h, candidateLabel }): DefinitionCandidateInfo => {
                            if (h.status === 'resolved' && h.locations.length > 0) {
                                return {
                                    kind: 'local',
                                    label: candidateLabel,
                                    uri: h.locations[0].uri,
                                    range: h.locations[0].range
                                }
                            }
                            if (h.status === 'external' && h.externalTarget != null) {
                                return {
                                    kind: 'external',
                                    label: h.externalTarget.qualifiedName,
                                    externalTarget: h.externalTarget
                                }
                            }
                            return {
                                kind: 'label',
                                label: candidateLabel
                            }
                        })
                        return ambiguousDefinition(['wildcard_import'], candidates)
                    }
                }
            }

            if (wildcardOnly) {
                return { locations: [], status: 'not_found' }
            }

            // 3. Direct resolution (with optional private/ lookup for bare names)
            const allowBuiltin = options?.allowBuiltin === true && selectedIdx === allComponents.length - 1
            const directHit = await resolveSingleQualifiedExpression(
                rawJoined,
                selectedName,
                canonicalUri,
                allowPrivate,
                false,
                allowBuiltin
            )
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

        const resolveBareOrDottedCallForMode = async (
            components: readonly NamedRange[],
            selectedIdx: number,
            isFunctionHandle: boolean,
            firstArgIdName: string | undefined,
            ctxForMode: ScopedVisitContext,
            activeOwnedScopes: ScopedVisitContext[],
            useR2019bSemantics: boolean
        ): Promise<DefinitionWithStatusResult> => {
            const leadingComp = components[0]
            if (components.length === 1 && selectedIdx === 0) {
                const bareName = leadingComp.name
                const scopeImports = ctxForMode.importTable.getScopeImports()

                if (useR2019bSemantics) {
                    if (ctxForMode.scope instanceof MatlabFunctionScopeInfo) {
                        const frameScopes: MatlabFunctionScopeInfo[] = [...ctxForMode.parentFunctionScopes, ctxForMode.scope]
                        const frameTables: ScopeImportTable[] = [...ctxForMode.parentImportTables, ctxForMode.importTable]
                        for (let i = frameScopes.length - 1; i >= 0; i--) {
                            const frameTable = frameTables[i]
                            const ownAmbiguity = frameTable.getOwnAmbiguityForAlias(bareName)
                            if (ownAmbiguity.length > 0) {
                                return ambiguousDefinition(['import_scope'])
                            }
                            const ownExact = frameTable.getOwnExactByAlias().get(bareName)
                            if (ownExact != null) {
                                return await resolveWithImportsAndPackageCheck(
                                    components,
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
                        const ownAmbiguity = ctxForMode.importTable.getOwnAmbiguityForAlias(bareName)
                        if (ownAmbiguity.length > 0) {
                            return ambiguousDefinition(['import_scope'])
                        }
                        if (scopeImports.exactByAlias.has(bareName)) {
                            return await resolveWithImportsAndPackageCheck(components, 0, scopeImports, false)
                        }
                    }

                    const fileFn = codeInfo.globalScopeInfo.functionScopes.get(bareName)
                    if (fileFn?.functionScopeInfo != null && !fileFn.isMethod && !(fileFn.isPublic && codeInfo.package.length > 0)) {
                        return {
                            locations: [Location.create(toCanonicalFileUri(codeInfo.uri), fileFn.functionScopeInfo.declarationNameId.range)],
                            status: 'resolved'
                        }
                    }

                    if (scopeImports.wildcardPrefixes.length > 0) {
                        const postWc = await resolveWithImportsAndPackageCheck(
                            components,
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
                    const ownAmbiguity = ctxForMode.importTable.getOwnAmbiguityForAlias(bareName)
                    if (ownAmbiguity.length > 0) {
                        return ambiguousDefinition(['import_scope'])
                    }
                    const ownExact = ctxForMode.importTable.getOwnExactByAlias().get(bareName)
                    if (ownExact != null) {
                        return await resolveWithImportsAndPackageCheck(
                            components,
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
                            components,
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

                    const fileFn = codeInfo.globalScopeInfo.functionScopes.get(bareName)
                    if (fileFn?.functionScopeInfo != null && !fileFn.isMethod && !(fileFn.isPublic && codeInfo.package.length > 0)) {
                        return {
                            locations: [Location.create(toCanonicalFileUri(codeInfo.uri), fileFn.functionScopeInfo.declarationNameId.range)],
                            status: 'resolved'
                        }
                    }
                }

                // Step 6: Enclosing folder `private/` (or `@Class/private/`) helper ONLY
                const privHit = await resolveSingleQualifiedExpression(bareName, bareName, canonicalUri, true, true)
                if (privHit !== 'not_found' && privHit !== 'directory') {
                    return privHit
                }

                // Step 7: Function-syntax object method call `method(obj, ...)`
                if (!isFunctionHandle && firstArgIdName != null) {
                    const firstArgClass = await resolveStaticReceiverClass(firstArgIdName, ctxForMode, activeOwnedScopes, useR2019bSemantics)
                    if (firstArgClass.kind === 'ambiguous') {
                        return ambiguousDefinition(firstArgClass.ambiguityCodes, firstArgClass.candidates)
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
                            return ambiguousDefinition(methodOutcome.ambiguityCodes, methodOutcome.candidates)
                        }
                        if (methodOutcome.kind === 'unsupported') {
                            return {
                                locations: [],
                                status: 'unsupported',
                                ...(methodOutcome.unsupportedCause != null ? { unsupportedCause: methodOutcome.unsupportedCause } : {}),
                                reason: methodOutcome.reason
                            }
                        }
                    }
                }

                // Steps 8–10: Class / path / external fallback
                return await resolveWithImportsAndPackageCheck(components, 0, null, false, { allowBuiltin: true })
            }

            // Multi-component dotted reference
            return await resolveWithImportsAndPackageCheck(
                components,
                selectedIdx,
                ctxForMode.importTable.getScopeImports(),
                false
            )
        }

        const resolveStepsForMode = async (
            activeOwnedScopes: ScopedVisitContext[],
            useR2019bSemantics: boolean,
            position: Position
        ): Promise<DefinitionWithStatusResult> => {
            const enclosingCtx = findEnclosingScopeContext(activeOwnedScopes, position)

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
                            let extUri = resolvedBase.uri != null && !isUriInWorkspace(resolvedBase.uri) ? resolvedBase.uri : undefined
                            let extFsPath = extUri != null ? resolvedBase.fsPath : undefined
                            if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                                const baseShort = resolvedBase.qualifiedName.split('.').pop() ?? resolvedBase.qualifiedName
                                const exact = await resolveExternalMFileLocation(extUri, extFsPath, baseShort, false)
                                extLocations = [exact.location]
                                extUri = exact.location.uri
                                extFsPath = tryGetNormalizedFsPath(exact.location.uri) ?? extFsPath
                            } else if (extUri != null) {
                                extLocations = [Location.create(toCanonicalFileUri(extUri), Range.create(0, 0, 0, 0))]
                            }
                            return {
                                locations: extLocations,
                                status: 'external',
                                externalTarget: extUri != null
                                    ? createFileExternalTarget(resolvedBase.qualifiedName, 'class', extUri)
                                    : createMetadataExternalTarget(resolvedBase.qualifiedName, 'class'),
                                reason: `Superclass "${resolvedBase.qualifiedName}" is declared outside the workspace${extFsPath != null ? ` (${extFsPath})` : ''}.`
                            }
                        }
                        if (resolvedBase.kind === 'ambiguous') {
                            return ambiguousDefinition(resolvedBase.ambiguityCodes, resolvedBase.candidates)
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
                        let extUri = resolvedClass.uri != null && !isUriInWorkspace(resolvedClass.uri) ? resolvedClass.uri : undefined
                        let extFsPath = extUri != null ? resolvedClass.fsPath : undefined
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
                            externalTarget: extUri != null
                                ? createFileExternalTarget(resolvedClass.qualifiedName, 'class', extUri)
                                : createMetadataExternalTarget(resolvedClass.qualifiedName, 'class'),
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
                let metaAnalysis = metaAnalysisCache.get(activeOwnedScopes)
                if (metaAnalysis == null) {
                    metaAnalysis = analyzeFileMetaClassReferences(codeInfo, sourceIndex, activeOwnedScopes)
                    metaAnalysisCache.set(activeOwnedScopes, metaAnalysis)
                }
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
                        // Per MATLAB runtime semantics (verified in R2026b), the `?ClassName`
                        // metaclass operator never applies scope `import` statements.
                        const resolvedMeta = await resolveClassByName(metaRef.qualifiedName, canonicalUri, undefined)
                        if (resolvedMeta.kind === 'workspace_class') {
                            return { locations: [getClassdefDeclarationLocation(resolvedMeta.classdefInfo)], status: 'resolved' }
                        }
                        if (resolvedMeta.kind === 'external_class') {
                            let extLocations: Location[] = []
                            let extUri = resolvedMeta.uri != null && !isUriInWorkspace(resolvedMeta.uri) ? resolvedMeta.uri : undefined
                            let extFsPath = extUri != null ? resolvedMeta.fsPath : undefined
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
                                externalTarget: extUri != null
                                    ? createFileExternalTarget(resolvedMeta.qualifiedName, 'class', extUri)
                                    : createMetadataExternalTarget(resolvedMeta.qualifiedName, 'class'),
                                reason: `Meta-class target "${resolvedMeta.qualifiedName}" is declared outside the workspace${extFsPath != null ? ` (${extFsPath})` : ''}.`
                            }
                        }
                        if (resolvedMeta.kind === 'ambiguous') {
                            return ambiguousDefinition(resolvedMeta.ambiguityCodes, resolvedMeta.candidates)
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
                const isConstructorOutputObj = (() => {
                    if (superDispatch == null || superDispatch.cursorTarget !== 'method') {
                        return false
                    }
                    if (!(enclosingCtx.scope instanceof MatlabFunctionScopeInfo)) {
                        return false
                    }
                    if (!enclosingCtx.scope.functionInfo.isConstructor || !enclosingCtx.scope.outputArgs.has(superDispatch.methodName)) {
                        return false
                    }
                    let prevIdx = sourceIndex.positionToOffset(superDispatch.methodRange.start) - 1
                    while (prevIdx >= 0 && (sourceIndex.text[prevIdx] === ' ' || sourceIndex.text[prevIdx] === '\t')) {
                        prevIdx -= 1
                    }
                    return prevIdx < 0 || sourceIndex.text[prevIdx] !== '.'
                })()
                if (superDispatch != null && !isConstructorOutputObj) {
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
                        return ambiguousDefinition(resolvedSuper.ambiguityCodes, resolvedSuper.candidates)
                    }
                    if (resolvedSuper.kind === 'not_found' || resolvedSuper.kind === 'primitive_type') {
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
                        let extUri = resolvedSuper.uri != null && !isUriInWorkspace(resolvedSuper.uri) ? resolvedSuper.uri : undefined
                        const extFsPath = extUri != null ? resolvedSuper.fsPath : undefined
                        if (extUri != null && extFsPath != null && FileNameUtils.isMFile(extFsPath)) {
                            const supShort = resolvedSuper.qualifiedName.split('.').pop() ?? resolvedSuper.qualifiedName
                            const exact = await resolveExternalMFileLocation(extUri, extFsPath, supShort, false)
                            extLocations = [exact.location]
                            extUri = exact.location.uri
                        } else if (extUri != null) {
                            extLocations = [Location.create(toCanonicalFileUri(extUri), Range.create(0, 0, 0, 0))]
                        }
                        return {
                            locations: extLocations,
                            status: 'external',
                            externalTarget: extUri != null
                                ? createFileExternalTarget(resolvedSuper.qualifiedName, 'class', extUri)
                                : createMetadataExternalTarget(resolvedSuper.qualifiedName, 'class'),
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
                        return ambiguousDefinition(memberRes.ambiguityCodes, memberRes.candidates)
                    }
                    if (memberRes.kind === 'unsupported') {
                        return {
                            locations: [],
                            status: 'unsupported',
                            ...(memberRes.unsupportedCause != null ? { unsupportedCause: memberRes.unsupportedCause } : {}),
                            reason: memberRes.reason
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
                            RequestType.Definition,
                            trackedView
                        )
                        if (localDefs.length > 0) {
                            return { locations: deduplicateLocations(localDefs), status: 'resolved' }
                        }
                        return { locations: [], status: 'not_found', reason: `No local definition found for variable "${recovered.components[0].name}".` }
                    }
                    return await resolveVariableMemberChain(
                        recovered.components,
                        selectedIdx,
                        enclosingCtx,
                        activeOwnedScopes,
                        useR2019bSemantics
                    )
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
                    const recovered = sourceIndex != null ? recoverClassRefMember(sourceIndex, classRef) : undefined
                    if (sourceIndex != null && recovered != null && recovered.trailingComponents.length > 0) {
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
                            const refCtx = findEnclosingScopeContext(activeOwnedScopes, classRef.range.start)
                            return await resolveWithImportsAndPackageCheck(
                                allComponents,
                                selectedIdx,
                                refCtx.importTable.getScopeImports(),
                                false
                            )
                        }
                    }

                    if (isPositionWithinRange(position, classRef.range)) {
                        const refCtx = findEnclosingScopeContext(activeOwnedScopes, classRef.range.start)
                        const refScopeImports = refCtx.importTable.getScopeImports()
                        // Own non-packaged class name inside the classdef file (only when not shadowed by import or private/)
                        if (
                            classScope != null &&
                            classdefInfo != null &&
                            classdefInfo.declarationNameId.name === classRef.name &&
                            codeInfo.package.length === 0 &&
                            refScopeImports.hasGlobalAmbiguity !== true &&
                            refScopeImports.ambiguousAliases?.has(classRef.name) !== true &&
                            !refScopeImports.exactByAlias.has(classRef.name) &&
                            refScopeImports.wildcardPrefixes.length === 0 &&
                            (await resolvePrivateFile(classRef.name, canonicalUri)) == null
                        ) {
                            return { locations: [getClassdefDeclarationLocation(classdefInfo)], status: 'resolved' }
                        }
                        const prefixComponents = sourceIndex != null ? splitClassRefComponents(sourceIndex, classRef) : [classRef]
                        const allComponents = recovered != null && recovered.trailingComponents.length > 0
                            ? [...prefixComponents, ...recovered.trailingComponents]
                            : prefixComponents
                        let selectedIdx = prefixComponents.findIndex(c => isPositionWithinRange(position, c.range))
                        if (selectedIdx < 0) {
                            selectedIdx = prefixComponents.length - 1
                        }
                        const isBareCallOrHandle =
                            allComponents.length === 1 &&
                            selectedIdx === 0 &&
                            sourceIndex != null &&
                            (
                                recovered?.isFunctionHandle === true ||
                                sourceIndex.text[
                                    skipHorizontalWhitespaceAndContinuations(
                                        sourceIndex.text,
                                        sourceIndex.positionToOffset(classRef.range.end)
                                    ).offset
                                ] === '('
                            )
                        return await resolveWithImportsAndPackageCheck(
                            allComponents,
                            selectedIdx,
                            refScopeImports,
                            prefixComponents.length === 1,
                            { allowBuiltin: isBareCallOrHandle }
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
                            RequestType.Definition,
                            trackedView
                        )
                        if (localDefs.length > 0) {
                            return { locations: deduplicateLocations(localDefs), status: 'resolved' }
                        }
                        return { locations: [], status: 'not_found' }
                    }
                    return await resolveVariableMemberChain(
                        recovered.components,
                        selectedIdx,
                        ctxForMode,
                        activeOwnedScopes,
                        useR2019bSemantics
                    )
                }

                return await resolveBareOrDottedCallForMode(
                    recovered.components,
                    selectedIdx,
                    recovered.isFunctionHandle,
                    ref.firstArgIdName,
                    ctxForMode,
                    activeOwnedScopes,
                    useR2019bSemantics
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
                RequestType.Definition,
                trackedView
            )
            if (fallbackLocs.length > 0) {
                const first = fallbackLocs[0]
                if (!isUriInWorkspace(first.uri)) {
                    const fsPath = tryGetNormalizedFsPath(first.uri)
                    if (fsPath != null) {
                        return {
                            locations: deduplicateLocations(fallbackLocs),
                            status: 'external',
                            externalTarget: createFileExternalTarget(
                                FileNameUtils.getFilePathFromUri(first.uri),
                                'unknown',
                                first.uri
                            ),
                            reason: `Symbol is declared outside the workspace (${fsPath}).`
                        }
                    }
                }
                return { locations: deduplicateLocations(fallbackLocs), status: 'resolved' }
            }

            return { locations: [], status: 'not_found' }
        }

        const resolveAtPosition = async (position: Position): Promise<DefinitionWithStatusResult> => {
            if (releaseMode !== 'unknown' || preR2019bOwnedScopes == null) {
                return await resolveStepsForMode(primaryOwnedScopes, releaseMode !== 'pre_r2019b', position)
            }

            // Unknown MATLAB release: when any scope in the file contains an import or import ambiguity,
            // compare R2019b+ vs pre-R2019b across ALL resolution steps (meta-class, superclass dispatch,
            // variable receivers, class references, and function/unbound references) and fail closed
            // (`unsupported`) if the two release semantics diverge.
            const anyScopeHasImport =
                primaryOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity) ||
                preR2019bOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity)
            const r2019bResult = await resolveStepsForMode(primaryOwnedScopes, true, position)
            if (!anyScopeHasImport) {
                return r2019bResult
            }
            const pre2019bResult = await resolveStepsForMode(preR2019bOwnedScopes, false, position)
            if (definitionResultsMatch(r2019bResult, pre2019bResult)) {
                return r2019bResult
            }
            return {
                locations: [],
                status: 'unsupported',
                unsupportedCause: 'release_ambiguous',
                reason: 'Cannot resolve symbol: MATLAB release version is unavailable and resolution depends on R2019a vs R2019b+ import semantics.'
            }
        }

        const resolveNameInScopeForMode = async (
            dottedName: string,
            activeOwnedScopes: ScopedVisitContext[],
            useR2019bSemantics: boolean,
            scopePosition: Position,
            options?: { isFunctionHandle?: boolean }
        ): Promise<DefinitionWithStatusResult> => {
            const ctx = findEnclosingScopeContext(activeOwnedScopes, scopePosition)
            const parts = dottedName.split('.').filter(p => p.length > 0)
            if (parts.length === 0) {
                return { locations: [], status: 'not_found', reason: `Empty target name "${dottedName}".` }
            }
            const dummyRange = Range.create(scopePosition, scopePosition)
            const components: NamedRange[] = parts.map(name => ({ name, range: dummyRange }))
            return await resolveBareOrDottedCallForMode(
                components,
                components.length - 1,
                options?.isFunctionHandle ?? false,
                undefined,
                ctx,
                activeOwnedScopes,
                useR2019bSemantics
            )
        }

        const resolveNameInScope = async (
            dottedName: string,
            scopePosition: Position,
            options?: { isFunctionHandle?: boolean }
        ): Promise<DefinitionWithStatusResult> => {
            if (releaseMode !== 'unknown' || preR2019bOwnedScopes == null) {
                return await resolveNameInScopeForMode(
                    dottedName,
                    primaryOwnedScopes,
                    releaseMode !== 'pre_r2019b',
                    scopePosition,
                    options
                )
            }
            const anyScopeHasImport =
                primaryOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity) ||
                preR2019bOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity)
            const r2019bResult = await resolveNameInScopeForMode(dottedName, primaryOwnedScopes, true, scopePosition, options)
            if (!anyScopeHasImport) {
                return r2019bResult
            }
            const pre2019bResult = await resolveNameInScopeForMode(dottedName, preR2019bOwnedScopes, false, scopePosition, options)
            if (definitionResultsMatch(r2019bResult, pre2019bResult)) {
                return r2019bResult
            }
            return {
                locations: [],
                status: 'unsupported',
                unsupportedCause: 'release_ambiguous',
                reason: `Cannot resolve "${dottedName}": MATLAB release version is unavailable and resolution depends on R2019a vs R2019b+ import semantics.`
            }
        }

        const resolvedClassHandlesMatch = (a: ResolvedClassHandle, b: ResolvedClassHandle): boolean => {
            if (a.kind !== b.kind) {
                return false
            }
            if (a.kind === 'workspace_class' && b.kind === 'workspace_class') {
                return a.canonicalKey === b.canonicalKey
            }
            if (a.kind === 'external_class' && b.kind === 'external_class') {
                return a.qualifiedName === b.qualifiedName
            }
            if (a.kind === 'primitive_type' && b.kind === 'primitive_type') {
                return a.qualifiedName.toLowerCase() === b.qualifiedName.toLowerCase()
            }
            if (a.kind === 'ambiguous' && b.kind === 'ambiguous') {
                return a.ambiguityCodes.join(',') === b.ambiguityCodes.join(',')
            }
            return true
        }

        const resolveReceiverClassAtScope = async (
            varName: string,
            scopePosition: Position
        ): Promise<ResolvedClassHandle> => {
            const ctx = findEnclosingScopeContext(primaryOwnedScopes, scopePosition)
            const r2019bHandle = await resolveStaticReceiverClass(varName, ctx, primaryOwnedScopes, releaseMode !== 'pre_r2019b')
            if (releaseMode !== 'unknown' || preR2019bOwnedScopes == null) {
                return r2019bHandle
            }
            const anyScopeHasImport =
                primaryOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity) ||
                preR2019bOwnedScopes.some(s => s.importTable.hasAnyImportOrAmbiguity)
            if (!anyScopeHasImport) {
                return r2019bHandle
            }
            const preCtx = findEnclosingScopeContext(preR2019bOwnedScopes, scopePosition)
            const pre2019bHandle = await resolveStaticReceiverClass(varName, preCtx, preR2019bOwnedScopes, false)
            if (resolvedClassHandlesMatch(r2019bHandle, pre2019bHandle)) {
                return r2019bHandle
            }
            return {
                kind: 'ambiguous',
                ambiguityCodes: ['import_scope'],
                candidates: []
            }
        }

        const checkBuiltins = async (names: readonly string[]): Promise<ReadonlySet<string>> => {
            if (typeof this.deps.pathResolver.checkBuiltins === 'function') {
                return await this.deps.pathResolver.checkBuiltins(names)
            }
            return new Set<string>()
        }

        return {
            canonicalUri,
            codeInfo,
            sourceIndex,
            releaseMode,
            pathEpoch,
            isUriInWorkspace,
            primaryOwnedScopes,
            preR2019bOwnedScopes,
            ensureFileIndexed,
            resolveAtPosition,
            resolveNameInScope,
            resolveReceiverClassAtScope,
            checkBuiltins
        }
    }
}

export default DefinitionProvider
