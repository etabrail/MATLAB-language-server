// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import {
    ErrorCodes,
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
    FunctionParentScope,
    Identifier,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    ScopedNamedRange
} from './FileInfoIndex'
import DocumentIndexer from './DocumentIndexer'
import WorkspaceIndexer, { WorkspaceIndexState } from './WorkspaceIndexer'
import Indexer from './Indexer'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import ConfigurationManager from '../lifecycle/ConfigurationManager'
import PathResolver, { PathResolutionResult } from '../providers/navigation/PathResolver'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    isInPrivateFolder,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { areRangesEqual } from '../utils/RangeUtils'
import {
    ActiveImportsSnapshot,
    classifyMethodStrictlyPrivateStatus,
    classifyPropertyAttributes,
    EMPTY_SCOPE_IMPORT_TABLE,
    findAnonymousLambdaParamAtPosition,
    parsePersistentDeclarations,
    parseScopeImports,
    recoverClassRefMember,
    recoverDottedChainAt,
    ScopeImportTable,
    SourceIndex,
    splitClassRefComponents
} from './MatlabSourceRecovery'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    ClassFolderRelation,
    isWorkspaceAnalysisSnapshotUnchanged
} from './WorkspaceAnalysisSnapshot'
import {
    findLocalReferencesAndDefinitions,
    RequestType,
    reportTelemetry
} from './SymbolSearchService'

export type ReferenceCompletenessStatus = 'complete' | 'partial' | 'unsupported'
export type ReferenceSymbolScope = 'file' | 'class' | 'workspace'

export interface UnresolvedCandidateInfo {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly reason: string
}

export interface ReferencesWithStatusResult {
    readonly locations: Location[]
    readonly status: ReferenceCompletenessStatus
    readonly reason?: string
    readonly failedFiles?: string[]
    readonly skippedFiles?: string[]
    readonly unresolvedCandidates?: UnresolvedCandidateInfo[]
    readonly symbolScope: ReferenceSymbolScope
}

export interface CrossFileReferencesDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly documentIndexer: DocumentIndexer
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathSynchronizer: PathSynchronizer
    readonly pathResolver: PathResolver
    readonly indexer: Indexer
    readonly requestType: RequestType
    readonly workspaceIndexTimeoutMs?: number
}

export type SelectedDeclarationKind =
    | 'classdef'
    | 'constructor'
    | 'prototype'
    | 'external_method'
    | 'inline_method'
    | 'property'
    | 'property_accessor'
    | 'primary_function'
    | 'local_function'
    | 'nested_function'
    | 'function_local_var'
    | 'nested_shared_var'
    | 'persistent_var'
    | 'global_var'
    | 'script_var'
    | 'enum_member'
    | 'lambda_param'
    | 'usage'

export type LocalFileTargetSubtype =
    | 'function_local_var'
    | 'nested_shared_var'
    | 'persistent_var'
    | 'local_function'
    | 'nested_function'

export type TargetDescriptor =
    | {
        readonly kind: 'none'
    }
    | {
        readonly kind: 'local_file'
        readonly symbolScope: 'file'
        readonly localSubtype: LocalFileTargetSubtype
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly symbolName?: string
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
        readonly unresolvedLocalCandidates?: readonly UnresolvedCandidateInfo[]
    }
    | {
        readonly kind: 'local_class'
        readonly symbolScope: 'class'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefFolder?: string
        readonly memberName: string
        readonly memberKind: 'method' | 'property'
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
    }
    | {
        readonly kind: 'private_static_method'
        readonly symbolScope: 'class'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefUri: string
        readonly classDefFolder?: string
        readonly className: string
        readonly packageName: string
        readonly qualifiedClassName: string
        readonly memberName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'unsupported'
        readonly symbolScope: ReferenceSymbolScope
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly reason: string
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
    }
    | {
        readonly kind: 'public_function'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalDefKey: string
        readonly defUri: string
        readonly name: string
        readonly packageName: string
        readonly qualifiedName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'class'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalDefKey: string
        readonly defUri: string
        readonly name: string
        readonly packageName: string
        readonly qualifiedName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'static_method'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefUri: string
        readonly className: string
        readonly packageName: string
        readonly qualifiedClassName: string
        readonly memberName: string
        readonly declarations: Location[]
    }

type WorkspaceTargetDescriptor = Extract<
TargetDescriptor,
{ kind: 'public_function' | 'class' | 'static_method' }
>

type StaticMethodTargetDescriptor = Extract<
TargetDescriptor,
{ kind: 'static_method' | 'private_static_method' }
>

interface ExternalUsageProbe {
    readonly kind: 'external_usage'
    readonly expressionComponents: NamedRange[]
    readonly selectedComponentIndex: number
    readonly enclosingScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeImports: ScopeImportTable
    readonly sitePosition: Position
    readonly isFromClassReference: boolean
    readonly isAmbiguousSyntax: boolean
    readonly ambiguousImportReason?: string
}

type LocalTargetInspection = TargetDescriptor | ExternalUsageProbe

interface ScopedVisitContext {
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeKey: string
    readonly importTable: ScopeImportTable
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly parentImportTables: readonly ScopeImportTable[]
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2

// ============================================================================
// Document & Scope Helpers
// ============================================================================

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

function getGlobalScopeOf (scope: FunctionParentScope): MatlabGlobalScopeInfo {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return scope
    }
    return getGlobalScopeOf(scope.parentScope)
}

function getScopeUri (scope: FunctionParentScope): string {
    return getGlobalScopeOf(scope).codeInfo.uri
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

function getLocationDedupKey (loc: Location): string {
    return `${canonicalFileKey(loc.uri)}|${loc.range.start.line}:${loc.range.start.character}-${loc.range.end.line}:${loc.range.end.character}`
}

function deduplicateAndSortLocations (locations: readonly Location[]): Location[] {
    const seen = new Map<string, Location>()
    for (const loc of locations) {
        const canonicalLoc = Location.create(toCanonicalFileUri(loc.uri), loc.range)
        const key = getLocationDedupKey(canonicalLoc)
        if (!seen.has(key)) {
            seen.set(key, canonicalLoc)
        }
    }
    return Array.from(seen.values()).sort((a, b) => {
        const keyA = canonicalFileKey(a.uri)
        const keyB = canonicalFileKey(b.uri)
        if (keyA !== keyB) {
            return keyA.localeCompare(keyB)
        }
        if (a.range.start.line !== b.range.start.line) {
            return a.range.start.line - b.range.start.line
        }
        if (a.range.start.character !== b.range.start.character) {
            return a.range.start.character - b.range.start.character
        }
        if (a.range.end.line !== b.range.end.line) {
            return a.range.end.line - b.range.end.line
        }
        return a.range.end.character - b.range.end.character
    })
}

function filterDeclarationsIfExcluded (
    locations: readonly Location[],
    declarations: readonly Location[],
    includeDeclaration: boolean
): Location[] {
    const deduped = deduplicateAndSortLocations(locations)
    if (includeDeclaration || declarations.length === 0) {
        return deduped
    }
    return deduped.filter(loc => !declarations.some(decl =>
        canonicalFileKey(loc.uri) === canonicalFileKey(decl.uri) &&
        areRangesEqual(loc.range, decl.range)
    ))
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

/**
 * Enumerates EVERY scope belonging strictly to `codeInfo.uri` (never double-visiting
 * supplementary `@Class` method files owned by other URIs) along with each scope's
 * parsed `ScopeImportTable`.
 */
function collectOwnedScopes (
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
                // Nested functions inherit effective parent imports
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
                // Class methods are independent scopes (do NOT inherit global imports)
                visitFunctionScope(methodScope, `method:${methodName}`, [], [])
            }
        }
    }

    for (const [fnName, fnInfo] of codeInfo.globalScopeInfo.functionScopes.entries()) {
        if (fnInfo.functionScopeInfo != null) {
            // Primary & sibling local functions are independent scopes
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

// ============================================================================
// Target Classification Helpers
// ============================================================================

function collectClassDeclarations (classdefCodeInfo: MatlabCodeInfo, classInfo: MatlabClassInfo): Location[] {
    const declarations: Location[] = []
    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        return declarations
    }

    declarations.push(Location.create(classdefCodeInfo.uri, classdefInfo.declarationNameId.range))

    const className = classdefInfo.declarationNameId.name
    const ctorInfo = classInfo.functionScopes.get(className)
    if (ctorInfo?.isConstructor === true) {
        if (ctorInfo.prototypeDeclaration != null) {
            declarations.push(Location.create(
                ctorInfo.prototypeDeclaration.uri,
                ctorInfo.prototypeDeclaration.declarationNameId.range
            ))
        }
        if (ctorInfo.functionScopeInfo != null) {
            declarations.push(Location.create(
                getScopeUri(ctorInfo.functionScopeInfo),
                ctorInfo.functionScopeInfo.declarationNameId.range
            ))
        }
    }

    return deduplicateAndSortLocations(declarations)
}

function collectMethodDeclarations (methodInfo: MatlabFunctionInfo): Location[] {
    const declarations: Location[] = []
    if (methodInfo.prototypeDeclaration != null) {
        declarations.push(Location.create(
            methodInfo.prototypeDeclaration.uri,
            methodInfo.prototypeDeclaration.declarationNameId.range
        ))
    }
    if (methodInfo.functionScopeInfo != null) {
        declarations.push(Location.create(
            getScopeUri(methodInfo.functionScopeInfo),
            methodInfo.functionScopeInfo.declarationNameId.range
        ))
    }
    return deduplicateAndSortLocations(declarations)
}

function buildClassTarget (
    classdefCodeInfo: MatlabCodeInfo,
    classInfo: MatlabClassInfo,
    selectedDeclarationKind: SelectedDeclarationKind,
    localLocations: Location[] = [],
    localDeclarations: Location[] = []
): TargetDescriptor {
    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Associated classdef declaration is missing or invalid.',
            localLocations,
            localDeclarations
        }
    }

    const declarations = collectClassDeclarations(classdefCodeInfo, classInfo)
    if (isInPrivateFolder(classdefCodeInfo.uri)) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for classes inside private/ folders are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : declarations,
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
        }
    }

    const name = classdefInfo.declarationNameId.name
    const packageName = classdefCodeInfo.package
    const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

    return {
        kind: 'class',
        symbolScope: 'workspace',
        selectedDeclarationKind,
        canonicalDefKey: canonicalFileKey(classdefCodeInfo.uri),
        defUri: classdefCodeInfo.uri,
        name,
        packageName,
        qualifiedName,
        declarations
    }
}

function buildPublicFunctionTarget (
    defCodeInfo: MatlabCodeInfo,
    fnScope: MatlabFunctionScopeInfo,
    selectedDeclarationKind: SelectedDeclarationKind,
    localLocations: Location[] = [],
    localDeclarations: Location[] = []
): TargetDescriptor {
    const declLoc = Location.create(defCodeInfo.uri, fnScope.declarationNameId.range)
    if (isInPrivateFolder(defCodeInfo.uri)) {
        return {
            kind: 'unsupported',
            symbolScope: 'file',
            selectedDeclarationKind,
            reason: 'Cross-file references for functions inside private/ folders are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : [declLoc],
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : [declLoc]
        }
    }

    const name = fnScope.declarationNameId.name
    const packageName = defCodeInfo.package
    const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

    return {
        kind: 'public_function',
        symbolScope: 'workspace',
        selectedDeclarationKind,
        canonicalDefKey: canonicalFileKey(defCodeInfo.uri),
        defUri: defCodeInfo.uri,
        name,
        packageName,
        qualifiedName,
        declarations: [declLoc]
    }
}

function deriveClassDefFolder (classdefCodeInfo: MatlabCodeInfo): string | undefined {
    if (classdefCodeInfo.classDefFolder != null && classdefCodeInfo.classDefFolder.length > 0) {
        return classdefCodeInfo.classDefFolder
    }
    const fsPath = tryGetNormalizedFsPath(classdefCodeInfo.uri)
    if (fsPath != null) {
        const parentDir = dirnameNormalizedPath(fsPath)
        const baseName = parentDir.split(/[\\/]/).pop() ?? ''
        if (/^@[a-zA-Z]\w*$/.test(baseName)) {
            return toCanonicalFileUri(parentDir)
        }
    }
    return undefined
}

function classifyMethodTarget (
    methodInfo: MatlabFunctionInfo,
    methodName: string,
    associatedClassInfo: MatlabClassInfo | undefined,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    selectedDeclarationKind: SelectedDeclarationKind
): TargetDescriptor {
    const classdefInfo = associatedClassInfo?.classdefInfo
    if (associatedClassInfo == null || classdefInfo == null) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Associated classdef declaration is missing or invalid.',
            localLocations,
            localDeclarations
        }
    }

    const classdefCodeInfo = classdefInfo.parentScope.codeInfo
    if (methodInfo.isConstructor) {
        const ctorKind: SelectedDeclarationKind = selectedDeclarationKind === 'usage' ? 'usage' : 'constructor'
        return buildClassTarget(classdefCodeInfo, associatedClassInfo, ctorKind, localLocations, localDeclarations)
    }

    const declarations = collectMethodDeclarations(methodInfo)
    const canonicalClassDefKey = canonicalFileKey(classdefCodeInfo.uri)
    const classDefFolder = deriveClassDefFolder(classdefCodeInfo)

    // Determine whether the enclosing `methods (...)` block in classdef is strictly `Access = private`.
    // Unprototyped `@Class` supplementary files default to public access in MATLAB.
    let memberPosInClassdef: Position | null = null
    if (
        methodInfo.prototypeDeclaration != null &&
        canonicalFileKey(methodInfo.prototypeDeclaration.uri) === canonicalClassDefKey
    ) {
        memberPosInClassdef = methodInfo.prototypeDeclaration.declarationNameId.range.start
    } else if (
        methodInfo.functionScopeInfo != null &&
        canonicalFileKey(getScopeUri(methodInfo.functionScopeInfo)) === canonicalClassDefKey
    ) {
        memberPosInClassdef = methodInfo.functionScopeInfo.declarationNameId.range.start
    }

    const classdefEntry = fileInfoIndex.getEntry(classdefCodeInfo.uri)
    const classdefSourceIndex = getSourceIndexForEntry(classdefEntry, documentManager)
    const strictlyPrivateStatus = memberPosInClassdef != null
        ? classifyMethodStrictlyPrivateStatus(classdefSourceIndex, classdefInfo, memberPosInClassdef)
        : false

    if (methodInfo.isStaticMethod) {
        if (isInPrivateFolder(classdefCodeInfo.uri)) {
            return {
                kind: 'unsupported',
                symbolScope: 'class',
                selectedDeclarationKind,
                reason: 'Cross-file references for static methods inside private/ folders are not supported.',
                localLocations: localLocations.length > 0 ? localLocations : declarations,
                localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
            }
        }

        const className = classdefInfo.declarationNameId.name
        const packageName = classdefCodeInfo.package
        const qualifiedClassName = packageName.length > 0 ? `${packageName}.${className}` : className

        if (strictlyPrivateStatus === true) {
            return {
                kind: 'private_static_method',
                symbolScope: 'class',
                selectedDeclarationKind,
                canonicalClassDefKey,
                classDefUri: classdefCodeInfo.uri,
                classDefFolder,
                className,
                packageName,
                qualifiedClassName,
                memberName: methodName,
                declarations
            }
        }

        // Public, protected, access-list (?Friend), or undetermined-access static methods
        // are workspace-scoped so subclass and friend-class callers across files are found.
        return {
            kind: 'static_method',
            symbolScope: 'workspace',
            selectedDeclarationKind,
            canonicalClassDefKey,
            classDefUri: classdefCodeInfo.uri,
            className,
            packageName,
            qualifiedClassName,
            memberName: methodName,
            declarations
        }
    }

    // Non-static method: ONLY strictly `Access = private` (or empty access list `Access = {}`)
    // is class-scoped. Authoritative source attribute parsing takes precedence over computeCodeData
    // `isPublic` (R2026b emits `isPublic = 1` for `Access = {}`).
    if (strictlyPrivateStatus === true) {
        return {
            kind: 'local_class',
            symbolScope: 'class',
            selectedDeclarationKind,
            canonicalClassDefKey,
            classDefFolder,
            memberName: methodName,
            memberKind: 'method',
            localLocations: localLocations.length > 0 ? localLocations : declarations,
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
        }
    }

    const reason = strictlyPrivateStatus === 'unknown'
        ? 'Cross-file references for class methods with undetermined access attributes are not supported.'
        : 'Cross-file references for public, protected, or access-list instance methods are not supported because MATLAB receiver types are dynamic.'

    return {
        kind: 'unsupported',
        symbolScope: 'class',
        selectedDeclarationKind,
        reason,
        localLocations: localLocations.length > 0 ? localLocations : declarations,
        localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
    }
}

function classifyPropertyTarget (
    prop: ScopedNamedRange,
    classdefInfo: MatlabClassdefInfo,
    classdefEntry: Readonly<FileIndexEntry> | undefined,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    selectedDeclarationKind: SelectedDeclarationKind
): TargetDescriptor {
    const classdefSourceIndex = getSourceIndexForEntry(classdefEntry, documentManager)
    const { isConstant, isStrictlyPrivateAccess } = classifyPropertyAttributes(classdefSourceIndex, classdefInfo, prop)
    const classdefCodeInfo = classdefInfo.parentScope.codeInfo
    const declLoc = Location.create(classdefCodeInfo.uri, prop.range)
    const locs = localLocations.length > 0 ? localLocations : [declLoc]
    const decls = localDeclarations.length > 0 ? localDeclarations : [declLoc]

    if (isConstant === true) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for class constant properties are not supported.',
            localLocations: locs,
            localDeclarations: decls
        }
    }
    if (isConstant === 'unknown' || isStrictlyPrivateAccess === 'unknown') {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for class properties with undetermined attributes are not supported.',
            localLocations: locs,
            localDeclarations: decls
        }
    }
    // Authoritative source attribute parsing governs strict privacy because live MATLAB R2026b
    // `computeCodeData.p` misclassifies both `GetAccess=private, SetAccess=public` (`isPublic=0`)
    // and `Access={}` / `GetAccess={}, SetAccess={}` (`isPublic=1`).
    if (!isStrictlyPrivateAccess) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for public, protected, or externally accessible instance properties are not supported because MATLAB receiver types are dynamic.',
            localLocations: locs,
            localDeclarations: decls
        }
    }

    return {
        kind: 'local_class',
        symbolScope: 'class',
        selectedDeclarationKind,
        canonicalClassDefKey: canonicalFileKey(classdefCodeInfo.uri),
        classDefFolder: deriveClassDefFolder(classdefCodeInfo),
        memberName: prop.name,
        memberKind: 'property',
        localLocations: locs,
        localDeclarations: decls
    }
}

function hasDescendantNestedReferenceToVar (
    parentScope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    for (const nestedInfo of parentScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, nestedScope).has(varName)) {
            continue
        }
        const varInfo = nestedScope.variables.get(varName)
        if (varInfo != null && (varInfo.references.length > 0 || varInfo.definitions.length > 0)) {
            return true
        }
        if (hasDescendantNestedReferenceToVar(nestedScope, varName, sourceIndex)) {
            return true
        }
    }
    return false
}

function classifyVariableTarget (
    varName: string,
    enclosingScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null,
    localLocations: Location[],
    localDeclarations: Location[]
): TargetDescriptor {
    if (enclosingScope instanceof MatlabGlobalScopeInfo) {
        if (enclosingScope.globals.has(varName)) {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'global_var',
                reason: `Cross-file references for global variable "${varName}" are not supported because MATLAB globals are shared across all functions and scripts declaring the same name.`,
                localLocations,
                localDeclarations
            }
        }
        return {
            kind: 'unsupported',
            symbolScope: 'workspace',
            selectedDeclarationKind: 'script_var',
            reason: `Cross-file references for top-level script variable "${varName}" are not supported because MATLAB scripts share their caller or base workspace.`,
            localLocations,
            localDeclarations
        }
    }

    // Function scope: mirror MATLAB lexical/global/persistent binding across nested function chains
    let ownerScope: MatlabFunctionScopeInfo = enclosingScope
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (cur.inputArgs.has(varName) || cur.outputArgs.has(varName)) {
            ownerScope = cur
            break
        }
        if (cur.globals.has(varName)) {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'global_var',
                reason: `Cross-file references for global variable "${varName}" are not supported because MATLAB globals are shared across all functions and scripts declaring the same name.`,
                localLocations,
                localDeclarations
            }
        }
        const hasDef = (cur.variables.get(varName)?.definitions.length ?? 0) > 0
        const isPersistentHere = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(varName)
        if (hasDef || isPersistentHere) {
            ownerScope = cur
            if (isPersistentHere) {
                break
            }
        }
    }

    const isPersistent = sourceIndex != null && parsePersistentDeclarations(sourceIndex, ownerScope).has(varName)
    if (isPersistent) {
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: 'persistent_var',
            selectedDeclarationKind: 'persistent_var',
            symbolName: varName,
            localLocations,
            localDeclarations
        }
    }

    const isNestedShared = ownerScope !== enclosingScope ||
        hasDescendantNestedReferenceToVar(ownerScope, varName, sourceIndex)

    if (isNestedShared) {
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: 'nested_shared_var',
            selectedDeclarationKind: 'nested_shared_var',
            symbolName: varName,
            localLocations,
            localDeclarations
        }
    }

    return {
        kind: 'local_file',
        symbolScope: 'file',
        localSubtype: 'function_local_var',
        selectedDeclarationKind: 'function_local_var',
        symbolName: varName,
        localLocations,
        localDeclarations
    }
}

function resolveVarMemberInClass (
    varRef: Identifier,
    selectedComponentIndex: number,
    enclosingScope: MatlabFunctionScopeInfo,
    codeInfo: MatlabCodeInfo,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[]
): TargetDescriptor | null {
    if (selectedComponentIndex <= 0 || varRef.components.length < 2) {
        return null
    }
    const firstComponentName = varRef.components[0].name
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (functionScopeHasShadowingDeclaration(cur, firstComponentName, true)) {
            if (getDirectPresumedClassInstanceName(cur) === firstComponentName) {
                const memberName = varRef.components[1].name
                const classInfo = codeInfo.associatedClassInfo
                const classdefInfo = classInfo?.classdefInfo
                if (classInfo != null && classdefInfo != null) {
                    const prop = classInfo.properties.get(memberName)
                    if (prop != null) {
                        if (selectedComponentIndex > 1) {
                            return {
                                kind: 'unsupported',
                                symbolScope: 'file',
                                selectedDeclarationKind: 'usage',
                                reason: 'Cross-file references for nested member access on properties are not supported because receiver types are dynamic.',
                                localLocations,
                                localDeclarations
                            }
                        }
                        const classdefEntry = fileInfoIndex.getEntry(classdefInfo.parentScope.codeInfo.uri)
                        return classifyPropertyTarget(prop, classdefInfo, classdefEntry, documentManager, localLocations, localDeclarations, 'usage')
                    }
                    const method = classInfo.functionScopes.get(memberName)
                    if (method != null && !method.isConstructor) {
                        if (selectedComponentIndex > 1) {
                            return {
                                kind: 'unsupported',
                                symbolScope: 'file',
                                selectedDeclarationKind: 'usage',
                                reason: 'Cross-file references for chained member access are not supported because receiver types are dynamic.',
                                localLocations,
                                localDeclarations
                            }
                        }
                        return classifyMethodTarget(method, memberName, classInfo, fileInfoIndex, documentManager, localLocations, localDeclarations, 'usage')
                    }
                }
            }
            break
        }
    }
    return null
}

/**
 * Checks whether a bare function/unbound name is bound locally in `scope` (either
 * by a local/nested function declaration or by a function-syntax instance method call),
 * respecting MathWorks Function Precedence Order:
 * explicit `import` > outer nested / file-local functions > wildcard `import` > object methods,
 * while a direct nested function inside an inner scope overrides an outer inherited `import`.
 *
 * Returns `{ kind: 'ambiguous_import', reason }` whenever an own or intervening
 * ambiguous `import` (e.g. dynamic `import(pkg)`, conditional `import`, or `clear import`)
 * prevents definite local/nested binding.
 */
function findLocalFunctionOrMethodBinding (
    name: string,
    firstArgIdName: string | undefined,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo
):
    | { kind: 'function', fnInfo: MatlabFunctionInfo }
    | { kind: 'method', methodInfo: MatlabFunctionInfo, name: string }
    | { kind: 'ambiguous_import', reason: string }
    | null {
    // Top-level script: explicit import (or own ambiguous import) prevents definite local binding
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        if (ctx.importTable.getOwnExactByAlias().has(name)) {
            return null
        }
        const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
        if (ctx.importTable.hasOwnAmbiguity) {
            return {
                kind: 'ambiguous_import',
                reason: ctx.importTable.getScopeImports().ambiguityReasons.join(' ')
            }
        }
        if (globalFn?.functionScopeInfo != null) {
            return { kind: 'function', fnInfo: globalFn }
        }
        return null
    }

    // 1. Walk innermost -> outermost function scopes: at each lexical level, check own
    //    explicit import AND own ambiguity BEFORE accepting a direct or outer nested/local binding.
    let firstArgDeclared = false
    let presumedClassInstance = false
    let ambiguousImportReason: string | null = null

    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        const fnScope = scopeChain[i]
        const fnImports = importChain[i]
        if (fnImports.getOwnExactByAlias().has(name)) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            // Same-scope conflict with a direct nested function is already flagged in fnImports.hasOwnAmbiguity
            if (fnImports.hasOwnAmbiguity && fnScope.functionScopes.has(name)) {
                return { kind: 'ambiguous_import', reason: fnImports.getScopeImports().ambiguityReasons.join(' ') }
            }
            return null
        }
        if (fnImports.hasOwnAmbiguity && ambiguousImportReason == null) {
            ambiguousImportReason = fnImports.getScopeImports().ambiguityReasons.join(' ')
        }
        const nested = fnScope.functionScopes.get(name)
        if (nested?.functionScopeInfo != null) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            return { kind: 'function', fnInfo: nested }
        }
        if (firstArgIdName != null && !firstArgDeclared) {
            if (getDirectPresumedClassInstanceName(fnScope) === firstArgIdName) {
                firstArgDeclared = true
                presumedClassInstance = true
            } else if (functionScopeHasShadowingDeclaration(fnScope, firstArgIdName, true)) {
                firstArgDeclared = true
            }
        }
    }

    // 2. Check global scope functions (primary + local helpers in this file)
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (globalFn?.functionScopeInfo != null) {
        if (ambiguousImportReason != null) {
            return { kind: 'ambiguous_import', reason: ambiguousImportReason }
        }
        return { kind: 'function', fnInfo: globalFn }
    }

    // 3. Check function-syntax method call (`methodName(obj, ...)`)
    if (presumedClassInstance) {
        const method = codeInfo.associatedClassInfo?.functionScopes.get(name)
        if (method != null && !method.isStaticMethod && !method.isConstructor) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            return { kind: 'method', methodInfo: method, name }
        }
    }

    return null
}

/**
 * Collects bare calls to `fnName` within scopes reachable from `containerScope` that
 * could resolve to the local/nested function `fnName` at runtime but cannot be statically
 * confirmed because of an own or intervening ambiguous `import` statement.
 */
function collectAmbiguousLocalFunctionCandidates (
    fnName: string,
    containerScope: FunctionParentScope,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo
): UnresolvedCandidateInfo[] {
    const unresolved: UnresolvedCandidateInfo[] = []

    for (const ctx of ownedScopes) {
        if (!(containerScope instanceof MatlabGlobalScopeInfo) && !(containerScope instanceof MatlabClassdefInfo)) {
            if (!(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                continue
            }
            const inContainer = ctx.scope === containerScope ||
                ctx.parentFunctionScopes.includes(containerScope)
            if (!inContainer) {
                continue
            }
        }

        const refs = ctx.scope.functionOrUnboundReferences.get(fnName)?.references ?? []
        if (refs.length === 0) {
            continue
        }

        for (const ref of refs) {
            if (ref.components.length !== 1 || ref.components[0].name !== fnName) {
                continue
            }
            const binding = findLocalFunctionOrMethodBinding(fnName, ref.firstArgIdName, ctx, codeInfo)
            if (binding?.kind === 'ambiguous_import') {
                unresolved.push({
                    uri: codeInfo.uri,
                    range: ref.components[0].range,
                    expression: fnName,
                    reason: binding.reason
                })
            }
        }
    }

    return unresolved
}

/**
 * Inspects the cursor position in `uri` using ONLY the already-indexed file AST
 * and normalized source (no workspace barrier or PathResolver calls yet).
 * Returns either a finalized `TargetDescriptor` (for local/class/declaration/unsupported
 * targets) or an `ExternalUsageProbe` that requires PathResolver + workspace resolution.
 */
export function inspectTargetLocally (
    uri: string,
    position: Position,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    requestType: RequestType
): LocalTargetInspection {
    const entry = fileInfoIndex.getEntry(uri)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    if (codeInfo == null) {
        return { kind: 'none' }
    }

    const sourceIndex = getSourceIndexForEntry(entry, documentManager)
    const localRes = findLocalReferencesAndDefinitions(uri, position, fileInfoIndex, documentManager, requestType)
    const localLocations = localRes.references
    const localDeclarations = localRes.definitions

    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo

    // 1. Inside classdef block: check classdef name, prototypes, enumerations, properties
    if (classScope != null && classdefInfo != null && isPositionWithinRange(position, classdefInfo.range)) {
        if (isPositionWithinRange(position, classdefInfo.declarationNameId.range)) {
            return buildClassTarget(codeInfo, classScope, 'classdef', localLocations, localDeclarations)
        }

        // Check method prototypes declared in this classdef file
        for (const [methodName, methodInfo] of classScope.functionScopes.entries()) {
            const proto = methodInfo.prototypeDeclaration
            if (
                proto != null &&
                canonicalFileKey(proto.uri) === canonicalFileKey(codeInfo.uri) &&
                isPositionWithinRange(position, proto.declarationNameId.range)
            ) {
                return classifyMethodTarget(methodInfo, methodName, classScope, fileInfoIndex, documentManager, localLocations, localDeclarations, 'prototype')
            }
        }

        // Check enumeration members (explicitly unsupported)
        for (const enumInfo of classScope.enumerations.values()) {
            if (isPositionWithinRange(position, enumInfo.range)) {
                const declLoc = Location.create(codeInfo.uri, enumInfo.range)
                return {
                    kind: 'unsupported',
                    symbolScope: 'class',
                    selectedDeclarationKind: 'enum_member',
                    reason: 'Cross-file references for class enumeration members are not supported.',
                    localLocations: [declLoc],
                    localDeclarations: [declLoc]
                }
            }
        }

        // Check properties (constant / public / protected / access-list -> unsupported; strictly private non-constant -> local_class)
        for (const prop of classScope.properties.values()) {
            if (isPositionWithinRange(position, prop.range)) {
                return classifyPropertyTarget(prop, classdefInfo, entry, documentManager, localLocations, localDeclarations, 'property')
            }
        }
    }

    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
    const enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

    // 2. Check function / method declaration name in the enclosing function scope
    if (
        enclosingCtx.scope instanceof MatlabFunctionScopeInfo &&
        isPositionWithinRange(position, enclosingCtx.scope.declarationNameId.range)
    ) {
        const fnScope = enclosingCtx.scope
        const fnName = fnScope.declarationNameId.name
        if (fnName.includes('.')) {
            const declLoc = Location.create(codeInfo.uri, fnScope.declarationNameId.range)
            return {
                kind: 'unsupported',
                symbolScope: 'class',
                selectedDeclarationKind: 'property_accessor',
                reason: 'Cross-file references for property access or converter methods are not supported.',
                localLocations: [declLoc],
                localDeclarations: [declLoc]
            }
        }

        if (fnScope.functionInfo.isMethod) {
            const methodDeclKind: SelectedDeclarationKind = fnScope.functionInfo.isConstructor
                ? 'constructor'
                : (fnScope.parentScope instanceof MatlabClassdefInfo ? 'inline_method' : 'external_method')
            return classifyMethodTarget(
                fnScope.functionInfo,
                fnName,
                codeInfo.associatedClassInfo,
                fileInfoIndex,
                documentManager,
                localLocations,
                localDeclarations,
                methodDeclKind
            )
        }

        if (fnScope.functionInfo.isPublic) {
            return buildPublicFunctionTarget(codeInfo, fnScope, 'primary_function', localLocations, localDeclarations)
        }

        const isNestedFn = fnScope.parentScope instanceof MatlabFunctionScopeInfo
        const unresolvedLocalCandidates = collectAmbiguousLocalFunctionCandidates(
            fnName,
            fnScope.parentScope,
            ownedScopes,
            codeInfo
        )
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: isNestedFn ? 'nested_function' : 'local_function',
            selectedDeclarationKind: isNestedFn ? 'nested_function' : 'local_function',
            symbolName: fnName,
            localLocations,
            localDeclarations,
            unresolvedLocalCandidates: unresolvedLocalCandidates.length > 0 ? unresolvedLocalCandidates : undefined
        }
    }

    // 3. Check variables in enclosing scope
    for (const varInfo of enclosingCtx.scope.variables.values()) {
        for (const varRef of varInfo.references) {
            if (!isPositionWithinRange(position, varRef.range)) {
                continue
            }
            const selectedIdx = varRef.components.findIndex(c => isPositionWithinRange(position, c.range))
            if (selectedIdx < 0) {
                continue
            }
            if (selectedIdx === 0) {
                return classifyVariableTarget(
                    varRef.components[0].name,
                    enclosingCtx.scope,
                    sourceIndex,
                    localLocations,
                    localDeclarations
                )
            }
            if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                const resolvedMember = resolveVarMemberInClass(
                    varRef,
                    selectedIdx,
                    enclosingCtx.scope,
                    codeInfo,
                    fileInfoIndex,
                    documentManager,
                    localLocations,
                    localDeclarations
                )
                if (resolvedMember != null) {
                    return resolvedMember
                }
            }
            return {
                kind: 'unsupported',
                symbolScope: 'file',
                selectedDeclarationKind: 'usage',
                reason: 'Cross-file references for untyped dotted member access are not supported because MATLAB receiver types are dynamic.',
                localLocations,
                localDeclarations
            }
        }
    }

    // 4. Check classReferences + Dot-Member Recovery (e.g., LocalClass.staticMethod, PropProbe.CONST_A, ColorEnum.Red)
    const assocClassInfo = classScope ?? codeInfo.associatedClassInfo
    const assocClassdefInfo = assocClassInfo?.classdefInfo
    const assocClassdefEntry = assocClassdefInfo != null
        ? fileInfoIndex.getEntry(assocClassdefInfo.parentScope.codeInfo.uri)
        : undefined
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            if (sourceIndex != null) {
                const recovered = recoverClassRefMember(sourceIndex, classRef)
                if (recovered.trailingComponents.length > 0) {
                    const trailingIdx = recovered.trailingComponents.findIndex(c => isPositionWithinRange(position, c.range))
                    if (trailingIdx >= 0) {
                        // Fast-path: non-packaged self-class member access inside the defining class or @Class folder
                        if (
                            trailingIdx === 0 &&
                            assocClassInfo != null &&
                            assocClassdefInfo != null &&
                            assocClassdefInfo.declarationNameId.name === classRef.name &&
                            assocClassdefInfo.parentScope.codeInfo.package.length === 0 &&
                            assocClassdefEntry != null
                        ) {
                            const selfMember = classifyMemberInDefinitionFile(
                                assocClassdefEntry,
                                recovered.trailingComponents[0].name,
                                fileInfoIndex,
                                documentManager,
                                localLocations,
                                localDeclarations
                            )
                            if (selfMember != null) {
                                return selfMember
                            }
                        }
                        const prefixComponents = splitClassRefComponents(sourceIndex, classRef)
                        const allComponents = [...prefixComponents, ...recovered.trailingComponents]
                        const selectedIdx = prefixComponents.length + trailingIdx
                        const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                        return {
                            kind: 'external_usage',
                            expressionComponents: allComponents,
                            selectedComponentIndex: selectedIdx,
                            enclosingScope: refCtx.scope,
                            scopeImports: refCtx.importTable,
                            sitePosition: classRef.range.start,
                            isFromClassReference: true,
                            isAmbiguousSyntax: recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                        }
                    }
                }
            }

            if (isPositionWithinRange(position, classRef.range)) {
                // If cursor is on this file's own class name (non-packaged), normalize directly to classdef
                if (
                    classScope != null &&
                    classdefInfo != null &&
                    classdefInfo.declarationNameId.name === classRef.name &&
                    codeInfo.package.length === 0
                ) {
                    return buildClassTarget(codeInfo, classScope, 'usage', localLocations, localDeclarations)
                }

                const prefixComponents = sourceIndex != null
                    ? splitClassRefComponents(sourceIndex, classRef)
                    : [classRef]
                let selectedIdx = prefixComponents.findIndex(c => isPositionWithinRange(position, c.range))
                if (selectedIdx < 0) {
                    selectedIdx = prefixComponents.length - 1
                }
                const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                return {
                    kind: 'external_usage',
                    expressionComponents: prefixComponents,
                    selectedComponentIndex: selectedIdx,
                    enclosingScope: refCtx.scope,
                    scopeImports: refCtx.importTable,
                    sitePosition: classRef.range.start,
                    isFromClassReference: true,
                    isAmbiguousSyntax: false
                }
            }
        }
    }

    // 5. Check functionOrUnboundReferences + Dot-Member Recovery (handles whitespace/multiline dots too)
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

            // Cursor on `import` keyword itself
            if (recovered.components.length === 1 && recovered.components[0].name === 'import') {
                return { kind: 'none' }
            }

            // Bare single-component identifier: check local/nested function or method binding FIRST
            let ambiguousImportReason: string | undefined
            if (recovered.components.length === 1 && selectedIdx === 0) {
                const bareName = recovered.components[0].name
                const localBinding = findLocalFunctionOrMethodBinding(bareName, ref.firstArgIdName, enclosingCtx, codeInfo)
                if (localBinding != null) {
                    if (localBinding.kind === 'ambiguous_import') {
                        ambiguousImportReason = localBinding.reason
                    } else if (localBinding.kind === 'function') {
                        const fnScope = localBinding.fnInfo.functionScopeInfo
                        if (localBinding.fnInfo.isPublic && fnScope != null) {
                            return buildPublicFunctionTarget(codeInfo, fnScope, 'usage', localLocations, localDeclarations)
                        }
                        const isNestedFn = fnScope != null && fnScope.parentScope instanceof MatlabFunctionScopeInfo
                        const unresolvedLocalCandidates = fnScope != null
                            ? collectAmbiguousLocalFunctionCandidates(bareName, fnScope.parentScope, ownedScopes, codeInfo)
                            : []
                        return {
                            kind: 'local_file',
                            symbolScope: 'file',
                            localSubtype: isNestedFn ? 'nested_function' : 'local_function',
                            selectedDeclarationKind: 'usage',
                            symbolName: bareName,
                            localLocations,
                            localDeclarations,
                            unresolvedLocalCandidates: unresolvedLocalCandidates.length > 0 ? unresolvedLocalCandidates : undefined
                        }
                    } else {
                        return classifyMethodTarget(
                            localBinding.methodInfo,
                            localBinding.name,
                            codeInfo.associatedClassInfo,
                            fileInfoIndex,
                            documentManager,
                            localLocations,
                            localDeclarations,
                            'usage'
                        )
                    }
                }
            }

            return {
                kind: 'external_usage',
                expressionComponents: recovered.components,
                selectedComponentIndex: selectedIdx,
                enclosingScope: enclosingCtx.scope,
                scopeImports: enclosingCtx.importTable,
                sitePosition: ref.range.start,
                isFromClassReference: false,
                isAmbiguousSyntax: recovered.hasChainedAccessAfterCallOrIndex ||
                    recovered.hasDynamicMemberAccess ||
                    recovered.parseAmbiguous ||
                    ambiguousImportReason != null,
                ambiguousImportReason
            }
        }
    }

    // 6. Anonymous function lambda parameter check (strictly target-specific)
    if (sourceIndex != null) {
        const lambdaHit = findAnonymousLambdaParamAtPosition(sourceIndex, position)
        if (lambdaHit != null) {
            return {
                kind: 'unsupported',
                symbolScope: 'file',
                selectedDeclarationKind: 'lambda_param',
                reason: `Anonymous function lambda parameter "${lambdaHit.paramName}" is not supported for reference search.`,
                localLocations: [],
                localDeclarations: []
            }
        }
    }

    return { kind: 'none' }
}

// ============================================================================
// External Usage Site -> Canonical TargetDescriptor Resolution
// ============================================================================

async function isDirectoryPath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isDirectory()
    } catch {
        return false
    }
}

async function resolveExpressionFileOnly (
    expression: string,
    contextUri: string,
    scopeKey: string,
    pathResolver: PathResolver
): Promise<PathResolutionResult | { status: 'directory', fsPath: string }> {
    const res = await pathResolver.resolvePathDetailed(expression, contextUri, scopeKey)
    if (res.status !== 'resolved') {
        return res
    }
    if (await isDirectoryPath(res.fsPath)) {
        return { status: 'directory', fsPath: res.fsPath }
    }
    return res
}

/**
 * Generates ordered source-faithful candidate expressions to resolve for a usage expression
 * considering active scope imports (exact imports -> matching wildcard imports -> direct).
 */
function buildImportExpandedExpressions (
    rawComponents: readonly string[],
    activeImports: ActiveImportsSnapshot
): string[] {
    const expressions: string[] = []
    const pushUnique = (expr: string): void => {
        if (!expressions.includes(expr)) {
            expressions.push(expr)
        }
    }

    const first = rawComponents[0]
    const rest = rawComponents.slice(1)
    const tailSuffix = rest.length > 0 ? `.${rest.join('.')}` : ''

    // 1. Exact import for first component (takes precedence in MATLAB and NEVER falls back
    //    to wildcard imports or unrelated on-path symbols if the exact target does not exist)
    const exactMatch = activeImports.exactByAlias.get(first)
    if (exactMatch != null) {
        pushUnique(`${exactMatch}${tailSuffix}`)
        return expressions
    }

    // 2. Wildcard imports in scope order (MATLAB DOES fall back from wildcard misses to direct)
    for (const prefix of activeImports.wildcardPrefixes) {
        pushUnique(`${prefix}.${rawComponents.join('.')}`)
    }

    // 3. Direct source-spelled expression
    pushUnique(rawComponents.join('.'))

    return expressions
}

async function ensureDefinitionIndexed (
    defUri: string,
    fileInfoIndex: FileInfoIndex,
    indexer: Indexer
): Promise<Readonly<FileIndexEntry> | undefined> {
    const existing = fileInfoIndex.getEntry(defUri)
    if (existing?.status === 'ok' && existing.codeInfo != null) {
        return existing
    }
    if (existing?.status === 'error' || existing?.status === 'skippedSizeLimit') {
        return existing
    }
    await indexer.indexFile(defUri)
    return fileInfoIndex.getEntry(defUri)
}

function classifyMemberInDefinitionFile (
    defEntry: Readonly<FileIndexEntry>,
    memberName: string,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[]
): TargetDescriptor | null {
    const defCodeInfo = defEntry.codeInfo
    if (defCodeInfo == null) {
        return null
    }
    const classInfo = defCodeInfo.globalScopeInfo.classScope ?? defCodeInfo.associatedClassInfo
    const classdefInfo = classInfo?.classdefInfo
    if (classInfo == null || classdefInfo == null) {
        return null
    }

    const method = classInfo.functionScopes.get(memberName)
    if (method != null) {
        return classifyMethodTarget(method, memberName, classInfo, fileInfoIndex, documentManager, localLocations, localDeclarations, 'usage')
    }

    const prop = classInfo.properties.get(memberName)
    if (prop != null) {
        const classdefEntry = fileInfoIndex.getEntry(classdefInfo.parentScope.codeInfo.uri)
        return classifyPropertyTarget(prop, classdefInfo, classdefEntry, documentManager, localLocations, localDeclarations, 'usage')
    }

    const enumMember = classInfo.enumerations.get(memberName)
    if (enumMember != null) {
        const declLoc = Location.create(classdefInfo.parentScope.codeInfo.uri, enumMember.range)
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind: 'usage',
            reason: 'Cross-file references for class enumeration members are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : [declLoc],
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : [declLoc]
        }
    }

    return null
}

async function resolveExternalUsageToTarget (
    probe: ExternalUsageProbe,
    sourceUri: string,
    deps: CrossFileReferencesDependencies
): Promise<TargetDescriptor> {
    const localRes = findLocalReferencesAndDefinitions(
        sourceUri,
        probe.expressionComponents[probe.selectedComponentIndex].range.start,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType
    )
    const localLocations = localRes.references
    const localDeclarations = localRes.definitions

    const selectedSlice = probe.expressionComponents
        .slice(0, probe.selectedComponentIndex + 1)
        .map(c => c.name)
    const selectedName = selectedSlice[selectedSlice.length - 1]
    if (probe.ambiguousImportReason != null) {
        return {
            kind: 'unsupported',
            symbolScope: 'file',
            selectedDeclarationKind: 'usage',
            reason: `Ambiguous import prevents static resolution of "${selectedSlice.join('.')}": ${probe.ambiguousImportReason}`,
            localLocations: [],
            localDeclarations: []
        }
    }
    const activeImports = probe.scopeImports.getActiveImportsAt(probe.sitePosition)
    const candidateExprs = buildImportExpandedExpressions(selectedSlice, activeImports)

    const tryResolveTargetExpr = async (expr: string): Promise<TargetDescriptor | 'not_found' | 'directory'> => {
        const res = await resolveExpressionFileOnly(expr, sourceUri, '', deps.pathResolver)
        if (res.status === 'error') {
            throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${expr}": ${res.message}`)
        }
        if (res.status === 'directory') {
            return 'directory'
        }
        if (res.status === 'resolved') {
            const defEntry = await ensureDefinitionIndexed(res.uri, deps.fileInfoIndex, deps.indexer)
            const defCodeInfo = defEntry?.status === 'ok' ? defEntry.codeInfo : undefined
            if (defEntry == null || defCodeInfo == null) {
                const reason = defEntry?.status === 'skippedSizeLimit'
                    ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${res.uri}`
                    : (defEntry?.errorInfo ?? `Target declaration file "${res.uri}" could not be indexed.`)
                throw new ResponseError(ErrorCodes.InternalError, reason)
            }

            // 1. Does the resolved file define a class whose name matches selectedName?
            const classScope = defCodeInfo.globalScopeInfo.classScope
            if (classScope?.classdefInfo?.declarationNameId.name === selectedName) {
                return buildClassTarget(defCodeInfo, classScope, 'usage', localLocations, localDeclarations)
            }

            // 2. Does the resolved file define a primary public function matching selectedName?
            const primaryFn = defCodeInfo.globalScopeInfo.functionScopes.get(selectedName)
            if (primaryFn?.isPublic === true && primaryFn.functionScopeInfo != null && !primaryFn.isMethod) {
                return buildPublicFunctionTarget(defCodeInfo, primaryFn.functionScopeInfo, 'usage', localLocations, localDeclarations)
            }

            // 3. `resolveNameToPath('Calculator.power')` resolves to `Calculator.m` -> inspect member!
            const memberTarget = classifyMemberInDefinitionFile(
                defEntry,
                selectedName,
                deps.fileInfoIndex,
                deps.documentManager,
                localLocations,
                localDeclarations
            )
            if (memberTarget != null) {
                return memberTarget
            }

            return 'not_found'
        }

        // Fallback for `@ClassFolder` supplementary methods (`AtClass.helper` -> '' while `AtClass` -> `@AtClass/AtClass.m`)
        const lastDot = expr.lastIndexOf('.')
        if (lastDot > 0) {
            const classPrefix = expr.slice(0, lastDot)
            const memberName = expr.slice(lastDot + 1)
            const classRes = await resolveExpressionFileOnly(classPrefix, sourceUri, '', deps.pathResolver)
            if (classRes.status === 'error') {
                throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${classPrefix}": ${classRes.message}`)
            }
            if (classRes.status === 'resolved') {
                const defEntry = await ensureDefinitionIndexed(classRes.uri, deps.fileInfoIndex, deps.indexer)
                if (defEntry == null || defEntry.status !== 'ok' || defEntry.codeInfo == null) {
                    const reason = defEntry?.status === 'skippedSizeLimit'
                        ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${classRes.uri}`
                        : (defEntry?.errorInfo ?? `Target declaration file "${classRes.uri}" could not be indexed.`)
                    throw new ResponseError(ErrorCodes.InternalError, reason)
                }
                const memberTarget = classifyMemberInDefinitionFile(
                    defEntry,
                    memberName,
                    deps.fileInfoIndex,
                    deps.documentManager,
                    localLocations,
                    localDeclarations
                )
                if (memberTarget != null) {
                    return memberTarget
                }
            }
        }

        return 'not_found'
    }

    let sawDirectory = false
    for (const expr of candidateExprs) {
        const outcome = await tryResolveTargetExpr(expr)
        if (outcome === 'directory') {
            sawDirectory = true
            continue
        }
        if (outcome !== 'not_found') {
            return outcome
        }
    }

    // Check if cursor was on a package namespace segment (e.g. `aa` or `internal` in `aa.internal.validate`)
    if (sawDirectory || probe.selectedComponentIndex < probe.expressionComponents.length - 1) {
        const fullExpr = probe.expressionComponents.map(c => c.name).join('.')
        const fullCheck = await resolveExpressionFileOnly(fullExpr, sourceUri, '', deps.pathResolver)
        if (fullCheck.status === 'error') {
            throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${fullExpr}": ${fullCheck.message}`)
        }
        if (sawDirectory || fullCheck.status === 'resolved') {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'usage',
                reason: 'Cross-file references for package namespace segments are not supported; place cursor on a function, class, or static method.',
                localLocations,
                localDeclarations
            }
        }
    }

    return {
        kind: 'unsupported',
        symbolScope: 'file',
        selectedDeclarationKind: 'usage',
        reason: `Could not resolve symbol "${selectedSlice.join('.')}" to a declaration on the MATLAB path.`,
        localLocations,
        localDeclarations
    }
}

// ============================================================================
// Workspace & Private-Static Candidate Scanner
// ============================================================================

interface ScanResult {
    readonly matchedLocations: Location[]
    readonly unresolvedCandidates: UnresolvedCandidateInfo[]
    readonly extraFailedFiles: string[]
}

function isLocallyShadowedBareName (
    name: string,
    firstArgIdName: string | undefined,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    targetDefKey: string
): boolean {
    // Top-level script: explicit imports (and own ambiguous imports) beat script-local functions
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        if (ctx.importTable.getOwnExactByAlias().has(name) || ctx.importTable.hasOwnAmbiguity) {
            return false
        }
        const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
        if (globalFn?.functionScopeInfo != null) {
            const isTargetSelfPrimary = canonicalFileKey(codeInfo.uri) === targetDefKey && globalFn.isPublic && !globalFn.isMethod
            if (!isTargetSelfPrimary) {
                return true
            }
        }
        return false
    }

    // 1. Walk innermost -> outermost function scopes:
    //    - An explicit import in `fnScope` beats outer nested functions and file-local functions.
    //    - A direct nested function in `fnScope` beats outer inherited imports, wildcards, and path symbols
    //      (unless a deeper inner scope had an own ambiguous import that could explicitly import `name`).
    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]
    let firstArgDeclared = false
    let presumedClassInstance = false
    let hasInnerAmbiguousImport = false

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        const fnScope = scopeChain[i]
        const fnImports = importChain[i]
        if (fnImports.getOwnExactByAlias().has(name)) {
            return false
        }
        // Record same-scope ambiguity BEFORE checking direct nested functions so
        // `import(pkg)` or `import pkgA.foo` in the same scope as `function foo()` never
        // falsely claims definite local shadowing.
        if (fnImports.hasOwnAmbiguity) {
            hasInnerAmbiguousImport = true
        }
        if (fnScope.functionScopes.has(name)) {
            return !hasInnerAmbiguousImport
        }
        if (firstArgIdName != null && !firstArgDeclared) {
            if (getDirectPresumedClassInstanceName(fnScope) === firstArgIdName) {
                firstArgDeclared = true
                presumedClassInstance = true
            } else if (functionScopeHasShadowingDeclaration(fnScope, firstArgIdName, true)) {
                firstArgDeclared = true
            }
        }
    }

    if (hasInnerAmbiguousImport) {
        return false
    }

    // 2. Local helper function in globalScope shadows wildcard imports and external symbols
    //    (Note: in target's OWN file, the primary public function is NOT shadowing itself!)
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (globalFn?.functionScopeInfo != null) {
        const isTargetSelfPrimary = canonicalFileKey(codeInfo.uri) === targetDefKey && globalFn.isPublic && !globalFn.isMethod
        if (!isTargetSelfPrimary) {
            return true
        }
    }

    // 3. Function-syntax method call on presumed class instance shadows external functions
    if (presumedClassInstance) {
        const method = codeInfo.associatedClassInfo?.functionScopes.get(name)
        if (method != null && !method.isStaticMethod && !method.isConstructor) {
            return true
        }
    }

    return false
}

interface CandidateToVerify {
    readonly uri: string
    readonly range: Range
    readonly scopeKey: string
    readonly rawExpression: string
    readonly resolveExpressions: string[]
    readonly expectedTargetKey: string
    readonly directSameFileMatch: boolean
    readonly includeMatchWhenAmbiguous: boolean
    readonly ambiguousReason?: string
}

/**
 * Checks whether an active wildcard import prefix could plausibly import `targetQualifiedName`
 * given `rawComponents`.
 */
function isWildcardPlausibleForTarget (
    wildcardPrefix: string,
    rawComponents: readonly string[],
    targetQualifiedName: string
): boolean {
    const expanded = `${wildcardPrefix}.${rawComponents.join('.')}`
    return expanded === targetQualifiedName
}

function isSuffixOfQualifiedName (components: readonly string[], targetQualifiedName: string): boolean {
    const joined = components.join('.')
    if (joined === targetQualifiedName) {
        return true
    }
    return targetQualifiedName.endsWith(`.${joined}`)
}

function collectCandidatesForFile (
    entry: Readonly<FileIndexEntry>,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    documentManager: TextDocuments<TextDocument>
): { candidates: CandidateToVerify[], unresolved: UnresolvedCandidateInfo[] } {
    const candidates: CandidateToVerify[] = []
    const unresolved: UnresolvedCandidateInfo[] = []
    const codeInfo = entry.codeInfo
    if (codeInfo == null) {
        return { candidates, unresolved }
    }

    const sourceIndex = getSourceIndexForEntry(entry, documentManager)
    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
    const fileKey = canonicalFileKey(codeInfo.uri)

    const targetExpectedKey = target.kind === 'static_method' || target.kind === 'private_static_method'
        ? target.canonicalClassDefKey
        : target.canonicalDefKey

    const targetClassOrFuncName = target.kind === 'static_method' || target.kind === 'private_static_method'
        ? target.className
        : target.name

    const targetPackage = target.packageName
    const targetQualifiedClassOrFunc = target.kind === 'static_method' || target.kind === 'private_static_method'
        ? target.qualifiedClassName
        : target.qualifiedName

    const targetFullStaticQualified = target.kind === 'static_method' || target.kind === 'private_static_method'
        ? `${target.qualifiedClassName}.${target.memberName}`
        : ''

    /**
     * Evaluates a dotted reference `prefixComponents` against `targetQualifiedClassOrFunc`
     * considering direct matching, active scope imports, and scope import ambiguity.
     */
    const evaluateClassOrFuncPrefix = (
        prefixComponents: readonly NamedRange[],
        matchRange: Range,
        ctx: ScopedVisitContext,
        sitePos: Position,
        isSameFileClassSelf: boolean,
        isSameFilePrimaryFuncSelf: boolean,
        extraAmbiguousReason?: string,
        includeMatchWhenAmbiguous = true
    ): void => {
        const names = prefixComponents.map(c => c.name)
        const rawExpr = names.join('.')
        const activeImports = ctx.importTable.getActiveImportsAt(sitePos)

        // Direct same-file recursion or non-packaged class self-reference
        if (isSameFilePrimaryFuncSelf || isSameFileClassSelf) {
            candidates.push({
                uri: codeInfo.uri,
                range: matchRange,
                scopeKey: ctx.scopeKey,
                rawExpression: rawExpr,
                resolveExpressions: [rawExpr],
                expectedTargetKey: targetExpectedKey,
                directSameFileMatch: true,
                includeMatchWhenAmbiguous,
                ambiguousReason: extraAmbiguousReason
            })
            return
        }

        const resolveExprs: string[] = []
        let structurallyPlausible = false
        const exactImp = activeImports.exactByAlias.get(names[0])

        if (exactImp != null) {
            // An exact import for `names[0]` shadows both wildcards and direct/on-path names
            // in MATLAB (failed exact imports never fall back to unrelated on-path symbols).
            const suffix = names.length > 1 ? `.${names.slice(1).join('.')}` : ''
            const expanded = `${exactImp}${suffix}`
            if (expanded === targetQualifiedClassOrFunc) {
                structurallyPlausible = true
                resolveExprs.push(expanded)
            } else if (
                activeImports.isAmbiguous &&
                (rawExpr === targetQualifiedClassOrFunc || isSuffixOfQualifiedName(names, targetQualifiedClassOrFunc))
            ) {
                unresolved.push({
                    uri: codeInfo.uri,
                    range: matchRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
                return
            }
        } else if (rawExpr === targetQualifiedClassOrFunc) {
            // 1. Exact qualified match (including top-level single-component when targetPackage === '')
            structurallyPlausible = true
            // Note: an active wildcard import may shadow an unqualified top-level name,
            // while a missing wildcard falls back to the direct expression.
            for (const wc of activeImports.wildcardPrefixes) {
                const wcExpr = `${wc}.${rawExpr}`
                if (!resolveExprs.includes(wcExpr)) {
                    resolveExprs.push(wcExpr)
                }
            }
            if (!resolveExprs.includes(rawExpr)) {
                resolveExprs.push(rawExpr)
            }
        } else if (isSuffixOfQualifiedName(names, targetQualifiedClassOrFunc)) {
            // 2. Shorter suffix (e.g. bare `fn` or `internal.validate`) — ONLY plausible via imports!
            //    (MATLAB does NOT permit unqualified same-package calls without `import`.)
            for (const wc of activeImports.wildcardPrefixes) {
                if (isWildcardPlausibleForTarget(wc, names, targetQualifiedClassOrFunc)) {
                    structurallyPlausible = true
                    const expanded = `${wc}.${rawExpr}`
                    if (!resolveExprs.includes(expanded)) {
                        resolveExprs.push(expanded)
                    }
                }
            }

            if (!structurallyPlausible && activeImports.isAmbiguous) {
                // Conservative import gate: conditional/functional/nested import in scope
                // could have imported this suffix -> record unresolved candidate (downgrade to partial)!
                unresolved.push({
                    uri: codeInfo.uri,
                    range: matchRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
                return
            }
        }

        if (!structurallyPlausible) {
            return
        }

        const combinedAmbiguity = extraAmbiguousReason ??
            (activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined)

        candidates.push({
            uri: codeInfo.uri,
            range: matchRange,
            scopeKey: ctx.scopeKey,
            rawExpression: rawExpr,
            resolveExpressions: resolveExprs,
            expectedTargetKey: targetExpectedKey,
            directSameFileMatch: false,
            includeMatchWhenAmbiguous,
            ambiguousReason: combinedAmbiguity
        })
    }

    const isSameClassAggregate = fileKey === targetExpectedKey || entry.associatedClassKey === targetExpectedKey

    // ------------------------------------------------------------------------
    // Pass 1: Scan `codeInfo.classReferences` + Dot-Member Recovery
    // ------------------------------------------------------------------------
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            const ctx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
            const prefixComponents = sourceIndex != null
                ? splitClassRefComponents(sourceIndex, classRef)
                : [classRef]
            const lastPrefixComp = prefixComponents[prefixComponents.length - 1]
            const recovered = sourceIndex != null
                ? recoverClassRefMember(sourceIndex, classRef)
                : {
                        classRef,
                        trailingComponents: [],
                        isFunctionHandle: false,
                        hasChainedAccessAfterCallOrIndex: false,
                        hasDynamicMemberAccess: false,
                        parseAmbiguous: false
                    }

            const isSameFileClassSelf =
                isSameClassAggregate &&
                targetPackage.length === 0 &&
                prefixComponents.length === 1 &&
                lastPrefixComp.name === targetClassOrFuncName

            if (target.kind === 'class') {
                if (lastPrefixComp.name === target.name) {
                    evaluateClassOrFuncPrefix(
                        prefixComponents,
                        lastPrefixComp.range,
                        ctx,
                        classRef.range.start,
                        isSameFileClassSelf,
                        false
                    )
                }
            } else if (target.kind === 'static_method' || target.kind === 'private_static_method') {
                // Only inspect classReferences whose terminal name matches target.className
                if (lastPrefixComp.name !== target.className) {
                    continue
                }

                if (recovered.trailingComponents.length >= 1) {
                    const memberComp = recovered.trailingComponents[0]
                    if (memberComp.name === target.memberName) {
                        const ambiguousReason = (
                            recovered.trailingComponents.length > 1 ||
                            recovered.hasChainedAccessAfterCallOrIndex ||
                            recovered.hasDynamicMemberAccess ||
                            recovered.parseAmbiguous
                        )
                            ? `Chained or ambiguous member access after "${classRef.name}.${memberComp.name}".`
                            : undefined

                        evaluateClassOrFuncPrefix(
                            prefixComponents,
                            memberComp.range,
                            ctx,
                            classRef.range.start,
                            isSameFileClassSelf,
                            false,
                            ambiguousReason,
                            true
                        )
                    }
                } else if (recovered.hasDynamicMemberAccess || recovered.parseAmbiguous) {
                    // Dynamic access `TargetClass.(expr)` or malformed continuation on plausible target class
                    evaluateClassOrFuncPrefix(
                        prefixComponents,
                        classRef.range,
                        ctx,
                        classRef.range.start,
                        isSameFileClassSelf,
                        false,
                        `Dynamic or unparseable member access on "${classRef.name}".`,
                        false
                    )
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 2: Scan every owned scope's `functionOrUnboundReferences` + Recovery
    // ------------------------------------------------------------------------
    for (const ctx of ownedScopes) {
        for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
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

                const comps = recovered.components
                if (comps.length === 0) {
                    continue
                }
                if (comps.length === 1 && comps[0].name === 'import') {
                    continue
                }

                if (target.kind === 'public_function') {
                    // Check if any component matches `target.name` at the terminal position
                    const lastIdx = comps.length - 1
                    if (comps[lastIdx].name !== target.name) {
                        continue
                    }

                    if (comps.length === 1) {
                        if (isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalDefKey)) {
                            continue
                        }
                        const isSameFileSelf = fileKey === target.canonicalDefKey
                        evaluateClassOrFuncPrefix(
                            comps,
                            comps[0].range,
                            ctx,
                            ref.range.start,
                            false,
                            isSameFileSelf,
                            recovered.parseAmbiguous ? `Ambiguous continuation after "${comps[0].name}".` : undefined,
                            true
                        )
                    } else {
                        evaluateClassOrFuncPrefix(
                            comps,
                            comps[lastIdx].range,
                            ctx,
                            ref.range.start,
                            false,
                            false,
                            recovered.parseAmbiguous ? `Ambiguous continuation after "${comps.map(c => c.name).join('.')}".` : undefined,
                            true
                        )
                    }
                } else if (target.kind === 'class') {
                    // Match ANY prefix `comps[0..k]` where `comps[k].name === target.name`
                    // (e.g. `Calculator()`, `Calculator.power()`, `aa.internal.validate.finiteRealScalar()`)
                    for (let k = 0; k < comps.length; k++) {
                        if (comps[k].name !== target.name) {
                            continue
                        }
                        if (k === 0 && comps.length === 1 && isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalDefKey)) {
                            continue
                        }
                        const prefix = comps.slice(0, k + 1)
                        const isSameFileClassSelf =
                            isSameClassAggregate &&
                            targetPackage.length === 0 &&
                            k === 0
                        evaluateClassOrFuncPrefix(
                            prefix,
                            comps[k].range,
                            ctx,
                            ref.range.start,
                            isSameFileClassSelf,
                            false
                        )
                    }
                } else {
                    // Target is `static_method` or `private_static_method`
                    // Case A: Class-qualified call `...ClassName.memberName` (comps[k-1] == className, comps[k] == memberName)
                    let matchedQualified = false
                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name === target.memberName && comps[k - 1].name === target.className) {
                            matchedQualified = true
                            const classPrefix = comps.slice(0, k)
                            const isSameFileClassSelf =
                                isSameClassAggregate &&
                                targetPackage.length === 0 &&
                                classPrefix.length === 1

                            const ambiguousReason = (
                                k < comps.length - 1 ||
                                recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                            )
                                ? `Chained or ambiguous member access after "${comps.slice(0, k + 1).map(c => c.name).join('.')}".`
                                : undefined

                            evaluateClassOrFuncPrefix(
                                classPrefix,
                                comps[k].range,
                                ctx,
                                ref.range.start,
                                isSameFileClassSelf,
                                false,
                                ambiguousReason,
                                true
                            )
                        }
                    }

                    // Case B: Dynamic or malformed member access directly on target class (`Calculator.(expr)` / `Calculator ...`)
                    if (!matchedQualified && (recovered.hasDynamicMemberAccess || recovered.parseAmbiguous)) {
                        const lastComp = comps[comps.length - 1]
                        if (lastComp.name === target.className) {
                            const isSameFileClassSelf =
                                isSameClassAggregate &&
                                targetPackage.length === 0 &&
                                comps.length === 1
                            evaluateClassOrFuncPrefix(
                                comps,
                                lastComp.range,
                                ctx,
                                ref.range.start,
                                isSameFileClassSelf,
                                false,
                                `Dynamic or unparseable member access on "${comps.map(c => c.name).join('.')}".`,
                                false
                            )
                        }
                    }

                    // Case C: Bare imported static method call (`import pkg.Class.member; member()` or `import pkg.Class.*; member()`)
                    if (!matchedQualified && comps.length === 1 && comps[0].name === target.memberName) {
                        if (isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalClassDefKey)) {
                            continue
                        }
                        const activeImports = ctx.importTable.getActiveImportsAt(ref.range.start)
                        const exactImp = activeImports.exactByAlias.get(target.memberName)
                        const exactMatches = exactImp === targetFullStaticQualified
                        const wildcardMatches = exactImp == null && activeImports.wildcardPrefixes.includes(target.qualifiedClassName)

                        if (exactMatches || wildcardMatches) {
                            candidates.push({
                                uri: codeInfo.uri,
                                range: comps[0].range,
                                scopeKey: ctx.scopeKey,
                                rawExpression: target.qualifiedClassName,
                                resolveExpressions: [target.qualifiedClassName],
                                expectedTargetKey: target.canonicalClassDefKey,
                                directSameFileMatch: false,
                                includeMatchWhenAmbiguous: true,
                                ambiguousReason: activeImports.isAmbiguous
                                    ? activeImports.ambiguityReasons.join(' ')
                                    : (recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous
                                            ? `Ambiguous access after imported static method "${target.memberName}".`
                                            : undefined)
                            })
                        } else if (activeImports.isAmbiguous) {
                            unresolved.push({
                                uri: codeInfo.uri,
                                range: comps[0].range,
                                expression: comps[0].name,
                                reason: activeImports.ambiguityReasons.join(' ')
                            })
                        }
                    }
                }
            }
        }
    }

    return { candidates, unresolved }
}

async function verifyAndScanEntries (
    entryKeys: Iterable<string>,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    deps: CrossFileReferencesDependencies,
    skippedKeys: ReadonlySet<string>
): Promise<ScanResult> {
    const matchedLocations: Location[] = []
    const unresolvedCandidates: UnresolvedCandidateInfo[] = []
    const extraFailedFiles: string[] = []
    const allCandidates: CandidateToVerify[] = []

    for (const key of entryKeys) {
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
            if (!skippedKeys.has(key)) {
                extraFailedFiles.push(entry?.uri ?? key)
            }
            continue
        }

        const { candidates, unresolved } = collectCandidatesForFile(entry, target, deps.documentManager)
        allCandidates.push(...candidates)
        unresolvedCandidates.push(...unresolved)
    }

    for (const candidate of allCandidates) {
        if (candidate.directSameFileMatch) {
            if (candidate.ambiguousReason != null) {
                if (candidate.includeMatchWhenAmbiguous) {
                    matchedLocations.push(Location.create(candidate.uri, candidate.range))
                }
                unresolvedCandidates.push({
                    uri: candidate.uri,
                    range: candidate.range,
                    expression: candidate.rawExpression,
                    reason: candidate.ambiguousReason
                })
                continue
            }
            matchedLocations.push(Location.create(candidate.uri, candidate.range))
            continue
        }

        let resolvedToOther = false
        let resolvedToTarget = false

        for (const expr of candidate.resolveExpressions) {
            const res = await resolveExpressionFileOnly(expr, candidate.uri, candidate.scopeKey, deps.pathResolver)
            if (res.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `PathResolver failed while verifying "${expr}" from "${candidate.uri}": ${res.message}`
                )
            }
            if (res.status === 'resolved') {
                if (res.canonicalKey === candidate.expectedTargetKey) {
                    resolvedToTarget = true
                } else {
                    resolvedToOther = true
                }
                break
            }
            // If 'not_found' or 'directory', try the next import-expanded or fallback expression
        }

        if (resolvedToTarget) {
            if (candidate.ambiguousReason != null) {
                if (candidate.includeMatchWhenAmbiguous) {
                    matchedLocations.push(Location.create(candidate.uri, candidate.range))
                }
                unresolvedCandidates.push({
                    uri: candidate.uri,
                    range: candidate.range,
                    expression: candidate.rawExpression,
                    reason: candidate.ambiguousReason
                })
            } else {
                matchedLocations.push(Location.create(candidate.uri, candidate.range))
            }
        } else if (!resolvedToOther) {
            // Structurally plausible candidate failed to resolve via PathResolver (not proven shadowed
            // or resolved to another target) -> downgrade completeness to 'partial'
            unresolvedCandidates.push({
                uri: candidate.uri,
                range: candidate.range,
                expression: candidate.rawExpression,
                reason: candidate.ambiguousReason ??
                    `Candidate "${candidate.rawExpression}" could not be resolved on the MATLAB path.`
            })
        }
    }

    return { matchedLocations, unresolvedCandidates, extraFailedFiles }
}

// ============================================================================
// Snapshot Consistency & Main Cross-File Orchestrator
// ============================================================================

function buildPartialReason (
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    unresolvedCandidates: readonly UnresolvedCandidateInfo[],
    wsError?: string
): string {
    const parts: string[] = []
    if (failedFiles.length > 0) {
        parts.push(`${failedFiles.length} file(s) failed to index`)
    }
    if (skippedFiles.length > 0) {
        parts.push(`${skippedFiles.length} file(s) skipped due to maxFileSizeForAnalysis`)
    }
    if (unresolvedCandidates.length > 0) {
        parts.push(`${unresolvedCandidates.length} candidate reference(s) unresolved or ambiguous`)
    }
    if (wsError != null && wsError.length > 0) {
        parts.push(wsError)
    }
    return parts.length > 0
        ? `Reference search is partial: ${parts.join('; ')}.`
        : 'Reference search is partial.'
}

function finalizeTargetOnlyResult (
    target: Exclude<TargetDescriptor, WorkspaceTargetDescriptor | StaticMethodTargetDescriptor>,
    includeDeclaration: boolean
): ReferencesWithStatusResult {
    if (target.kind === 'none') {
        return {
            locations: [],
            status: 'complete',
            symbolScope: 'file'
        }
    }
    if (target.kind === 'local_file') {
        const locations = filterDeclarationsIfExcluded(
            target.localLocations,
            target.localDeclarations,
            includeDeclaration
        )
        const unresolvedCandidates = target.unresolvedLocalCandidates
        if (unresolvedCandidates != null && unresolvedCandidates.length > 0) {
            return {
                locations,
                status: 'partial',
                reason: buildPartialReason([], [], unresolvedCandidates),
                unresolvedCandidates: [...unresolvedCandidates],
                symbolScope: target.symbolScope
            }
        }
        return {
            locations,
            status: 'complete',
            symbolScope: target.symbolScope
        }
    }
    if (target.kind === 'local_class') {
        const locations = filterDeclarationsIfExcluded(
            target.localLocations,
            target.localDeclarations,
            includeDeclaration
        )
        return {
            locations,
            status: 'complete',
            symbolScope: target.symbolScope
        }
    }
    // unsupported
    const locations = filterDeclarationsIfExcluded(
        target.localLocations,
        target.localDeclarations,
        includeDeclaration
    )
    return {
        locations,
        status: 'unsupported',
        reason: target.reason,
        symbolScope: target.symbolScope
    }
}

interface ClassFolderDiagnostics {
    readonly validDirectMemberKeys: Set<string>
    readonly validPrivateHelperKeys: Set<string>
    readonly failedFiles: string[]
    readonly skippedFiles: string[]
}

function resolveClassFolderErrorState (
    classDefFolder: string | undefined,
    workspaceIndexer: WorkspaceIndexer,
    wsState: WorkspaceIndexState
): { status: 'ok' | 'indexing' | 'partial' | 'failed', error?: string } {
    if (classDefFolder == null) {
        return { status: 'ok' }
    }
    if (typeof workspaceIndexer.getClassFolderErrorState === 'function') {
        const direct = workspaceIndexer.getClassFolderErrorState(classDefFolder)
        if (direct.status !== 'ok') {
            return direct
        }
    }
    if (wsState.state === 'indexing') {
        return {
            status: 'indexing',
            error: `Indexing is still in progress for ${classDefFolder}.`
        }
    }
    if (wsState.state === 'failed') {
        return {
            status: 'failed',
            error: wsState.error ?? 'Workspace indexing failed.'
        }
    }
    if (wsState.state === 'partial' && wsState.error != null && wsState.error.length > 0) {
        return {
            status: 'partial',
            error: wsState.error
        }
    }
    return { status: 'ok' }
}

function collectClassFolderDiagnostics (
    classDefFolder: string | undefined,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    wsState: WorkspaceIndexState
): ClassFolderDiagnostics {
    const validDirectMemberKeys = new Set<string>()
    const validPrivateHelperKeys = new Set<string>()
    const failedByKey = new Map<string, string>()
    const skippedByKey = new Map<string, string>()

    if (classDefFolder == null) {
        return { validDirectMemberKeys, validPrivateHelperKeys, failedFiles: [], skippedFiles: [] }
    }

    const addValidKey = (relation: ClassFolderRelation, key: string): void => {
        if (relation === 'direct_method') {
            validDirectMemberKeys.add(key)
        } else if (relation === 'private_helper') {
            validPrivateHelperKeys.add(key)
        }
    }

    const removeValidKey = (key: string): void => {
        validDirectMemberKeys.delete(key)
        validPrivateHelperKeys.delete(key)
    }

    // 1. Inspect every indexed/failed/skipped entry in FileInfoIndex for direct `@Class/*.m`
    //    and direct `@Class/private/*.m` (excluding unrelated nested subtrees like `@Class/nested/`).
    for (const entry of fileInfoIndex.getAllEntries()) {
        const relation = classifyClassFolderRelation(entry.uri, classDefFolder)
        if (relation === 'none') {
            continue
        }
        if (entry.status === 'ok' && entry.codeInfo != null) {
            addValidKey(relation, entry.canonicalKey)
        } else if (entry.status === 'skippedSizeLimit') {
            skippedByKey.set(entry.canonicalKey, entry.uri)
        } else {
            failedByKey.set(entry.canonicalKey, entry.uri)
        }
    }

    // 2. Reconcile every open document in `@Class/*.m` and `@Class/private/*.m`
    for (const doc of documentManager.all()) {
        const canonicalDocUri = toCanonicalFileUri(doc.uri)
        const relation = classifyClassFolderRelation(canonicalDocUri, classDefFolder)
        if (relation === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalDocUri)
        const entry = fileInfoIndex.getEntryByCanonicalKey(key)
        const isCurrentVersion = entry != null &&
            (entry.lifecycleState !== 'open' || entry.indexedOpenVersion === doc.version)

        if (isCurrentVersion && entry.status === 'ok' && entry.codeInfo != null) {
            addValidKey(relation, key)
            failedByKey.delete(key)
            skippedByKey.delete(key)
        } else if (isCurrentVersion && entry.status === 'skippedSizeLimit') {
            removeValidKey(key)
            failedByKey.delete(key)
            skippedByKey.set(key, canonicalDocUri)
        } else {
            removeValidKey(key)
            skippedByKey.delete(key)
            failedByKey.set(key, canonicalDocUri)
        }
    }

    // 3. Merge workspace failed/skipped metadata for any `@Class` or `@Class/private` file
    for (const uri of wsState.failedFiles) {
        const canonicalUri = toCanonicalFileUri(uri)
        if (classifyClassFolderRelation(canonicalUri, classDefFolder) === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalUri)
        if (!validDirectMemberKeys.has(key) && !validPrivateHelperKeys.has(key) && !skippedByKey.has(key)) {
            failedByKey.set(key, canonicalUri)
        }
    }
    for (const uri of wsState.skippedFiles) {
        const canonicalUri = toCanonicalFileUri(uri)
        if (classifyClassFolderRelation(canonicalUri, classDefFolder) === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalUri)
        if (!validDirectMemberKeys.has(key) && !validPrivateHelperKeys.has(key) && !failedByKey.has(key)) {
            skippedByKey.set(key, canonicalUri)
        }
    }

    return {
        validDirectMemberKeys,
        validPrivateHelperKeys,
        failedFiles: Array.from(failedByKey.values()).sort(),
        skippedFiles: Array.from(skippedByKey.values()).sort()
    }
}

/**
 * Inspects valid `@Class/private/*.m` helper files for potential dynamic-receiver accesses
 * to a private instance method or private property (`obj.member` or `member(obj)`).
 * MATLAB grants `@Class/private/` functions private access to the owning class while
 * `computeCodeData` emits `hasClassInfo = 0` for them, so any matching member reference
 * inside `@Class/private/` must be reported as an unresolved candidate (`partial`).
 */
function collectUnresolvedPrivateHelperCandidates (
    validPrivateHelperKeys: ReadonlySet<string>,
    memberName: string,
    memberKind: 'method' | 'property',
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>
): UnresolvedCandidateInfo[] {
    const unresolved: UnresolvedCandidateInfo[] = []
    for (const helperKey of validPrivateHelperKeys) {
        const entry = fileInfoIndex.getEntryByCanonicalKey(helperKey)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (codeInfo == null) {
            continue
        }
        const sourceIndex = getSourceIndexForEntry(entry, documentManager)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)

        for (const ctx of ownedScopes) {
            for (const varInfo of ctx.scope.variables.values()) {
                for (const varRef of varInfo.references) {
                    for (let k = 1; k < varRef.components.length; k++) {
                        if (varRef.components[k].name === memberName) {
                            unresolved.push({
                                uri: codeInfo.uri,
                                range: varRef.components[k].range,
                                expression: varRef.components.slice(0, k + 1).map(c => c.name).join('.'),
                                reason: `Dynamic receiver access to private class ${memberKind} "${memberName}" inside @Class/private helper file cannot be statically resolved.`
                            })
                        }
                    }
                }
            }

            if (memberKind === 'method') {
                for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
                    for (const ref of refInfo.references) {
                        if (ref.components.length === 1 && ref.components[0].name === memberName) {
                            const localBinding = findLocalFunctionOrMethodBinding(memberName, ref.firstArgIdName, ctx, codeInfo)
                            if (localBinding == null || localBinding.kind === 'ambiguous_import') {
                                unresolved.push({
                                    uri: codeInfo.uri,
                                    range: ref.components[0].range,
                                    expression: memberName,
                                    reason: `Potential function-syntax call to private class method "${memberName}" inside @Class/private helper file cannot be statically resolved.`
                                })
                            }
                        } else {
                            for (let k = 1; k < ref.components.length; k++) {
                                if (ref.components[k].name === memberName) {
                                    unresolved.push({
                                        uri: codeInfo.uri,
                                        range: ref.components[k].range,
                                        expression: ref.components.slice(0, k + 1).map(c => c.name).join('.'),
                                        reason: `Dynamic receiver access to private class method "${memberName}" inside @Class/private helper file cannot be statically resolved.`
                                    })
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    return unresolved
}

function buildLocalClassResult (
    target: Extract<TargetDescriptor, { kind: 'local_class' }>,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies,
    wsState: WorkspaceIndexState
): ReferencesWithStatusResult {
    const folderErrorState = resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, wsState)
    if (folderErrorState.status === 'indexing') {
        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            folderErrorState.error ?? 'Class folder indexing is still in progress.'
        )
    }
    if (folderErrorState.status === 'failed') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            folderErrorState.error ?? 'Class folder indexing failed.'
        )
    }
    const discoveryError = folderErrorState.status === 'partial' ? folderErrorState.error : undefined

    const locations = filterDeclarationsIfExcluded(
        target.localLocations,
        target.localDeclarations,
        includeDeclaration
    )
    const diag = collectClassFolderDiagnostics(
        target.classDefFolder,
        deps.fileInfoIndex,
        deps.documentManager,
        wsState
    )
    const unresolvedCandidates = collectUnresolvedPrivateHelperCandidates(
        diag.validPrivateHelperKeys,
        target.memberName,
        target.memberKind,
        deps.fileInfoIndex,
        deps.documentManager
    )
    const isPartial =
        diag.failedFiles.length > 0 ||
        diag.skippedFiles.length > 0 ||
        unresolvedCandidates.length > 0 ||
        discoveryError != null

    return {
        locations,
        status: isPartial ? 'partial' : 'complete',
        reason: isPartial
            ? buildPartialReason(diag.failedFiles, diag.skippedFiles, unresolvedCandidates, discoveryError)
            : undefined,
        failedFiles: diag.failedFiles.length > 0 ? diag.failedFiles : undefined,
        skippedFiles: diag.skippedFiles.length > 0 ? diag.skippedFiles : undefined,
        unresolvedCandidates: unresolvedCandidates.length > 0 ? unresolvedCandidates : undefined,
        symbolScope: 'class'
    }
}

async function executePrivateStaticMethodSearch (
    target: Extract<TargetDescriptor, { kind: 'private_static_method' }>,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies,
    wsState: WorkspaceIndexState
): Promise<ReferencesWithStatusResult> {
    const folderErrorState = resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, wsState)
    if (folderErrorState.status === 'indexing') {
        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            folderErrorState.error ?? 'Class folder indexing is still in progress.'
        )
    }
    if (folderErrorState.status === 'failed') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            folderErrorState.error ?? 'Class folder indexing failed.'
        )
    }
    const discoveryError = folderErrorState.status === 'partial' ? folderErrorState.error : undefined

    const classKeys = deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey)
    const diag = collectClassFolderDiagnostics(
        target.classDefFolder,
        deps.fileInfoIndex,
        deps.documentManager,
        wsState
    )
    const keysToScan = new Set<string>([
        target.canonicalClassDefKey,
        ...classKeys,
        ...diag.validDirectMemberKeys,
        ...diag.validPrivateHelperKeys
    ])
    const skippedKeySet = new Set(diag.skippedFiles.map(u => canonicalFileKey(u)))
    const scan = await verifyAndScanEntries(keysToScan, target, deps, skippedKeySet)

    const combined = includeDeclaration
        ? [...target.declarations, ...scan.matchedLocations]
        : scan.matchedLocations
    const locations = filterDeclarationsIfExcluded(combined, target.declarations, includeDeclaration)

    const failedFiles = Array.from(new Set([...diag.failedFiles, ...scan.extraFailedFiles])).sort()
    const skippedFiles = [...diag.skippedFiles].sort()
    const isPartial =
        failedFiles.length > 0 ||
        skippedFiles.length > 0 ||
        scan.unresolvedCandidates.length > 0 ||
        discoveryError != null

    return {
        locations,
        status: isPartial ? 'partial' : 'complete',
        reason: isPartial
            ? buildPartialReason(failedFiles, skippedFiles, scan.unresolvedCandidates, discoveryError)
            : undefined,
        failedFiles: failedFiles.length > 0 ? failedFiles : undefined,
        skippedFiles: skippedFiles.length > 0 ? skippedFiles : undefined,
        unresolvedCandidates: scan.unresolvedCandidates.length > 0 ? scan.unresolvedCandidates : undefined,
        symbolScope: 'class'
    }
}

async function awaitActiveClassFolderIndexing (
    classDefFolder: string | undefined,
    deps: CrossFileReferencesDependencies
): Promise<WorkspaceIndexState> {
    const timeoutMs = deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
    if (classDefFolder != null && typeof deps.workspaceIndexer.ensureClassFolderReady === 'function') {
        try {
            await deps.workspaceIndexer.ensureClassFolderReady(classDefFolder, timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }
    }
    let wsState = deps.workspaceIndexer.getState()
    if (classDefFolder != null && wsState.state === 'indexing' && typeof deps.workspaceIndexer.ensureWorkspaceIndexed === 'function') {
        try {
            wsState = await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }
    }
    return wsState
}

async function tryRunLocalClassSearch (
    canonicalUri: string,
    position: Position,
    initialTarget: Extract<TargetDescriptor, { kind: 'local_class' }>,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies
): Promise<ReferencesWithStatusResult | null> {
    // Single-file classdef (no @Class folder): target doc was already flushed at entry
    // and no other file can legally belong to this class.
    if (initialTarget.classDefFolder == null) {
        return finalizeTargetOnlyResult(initialTarget, includeDeclaration)
    }

    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        // 1. Flush ALL open MATLAB documents so dirty @Class sibling buffers are up to date
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

        // 2. Await any in-flight @Class sibling or workspace indexing pass before snapshotting
        const wsState = await awaitActiveClassFolderIndexing(initialTarget.classDefFolder, deps)
        if (resolveClassFolderErrorState(initialTarget.classDefFolder, deps.workspaceIndexer, wsState).status === 'indexing') {
            continue
        }

        const refreshedTargetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
        if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
            const reason = refreshedTargetEntry?.status === 'skippedSizeLimit'
                ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                : (refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`)
            throw new ResponseError(ErrorCodes.InternalError, reason)
        }

        const pathEpoch = deps.pathSynchronizer.getPathEpoch()
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceEpoch: wsState.epoch,
            pathEpoch,
            classDefFolder: initialTarget.classDefFolder
        })

        const refreshed = inspectTargetLocally(
            canonicalUri,
            position,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.requestType
        )

        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            continue
        }

        if (refreshed.kind === 'local_class') {
            if (resolveClassFolderErrorState(refreshed.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getState()).status === 'indexing') {
                continue
            }
            return buildLocalClassResult(refreshed, includeDeclaration, deps, wsState)
        }
        if (refreshed.kind === 'none' || refreshed.kind === 'local_file' || refreshed.kind === 'unsupported') {
            return finalizeTargetOnlyResult(refreshed, includeDeclaration)
        }
        return null
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during class-scoped reference search.'
    )
}

async function tryRunPrivateStaticMethodSearch (
    canonicalUri: string,
    position: Position,
    initialTarget: Extract<TargetDescriptor, { kind: 'private_static_method' }>,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies
): Promise<ReferencesWithStatusResult | null> {
    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        // 1. Flush ALL open MATLAB documents so dirty @Class sibling buffers are up to date
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

        // 2. Await any in-flight @Class sibling or workspace indexing pass before snapshotting
        const wsState = await awaitActiveClassFolderIndexing(initialTarget.classDefFolder, deps)
        if (resolveClassFolderErrorState(initialTarget.classDefFolder, deps.workspaceIndexer, wsState).status === 'indexing') {
            continue
        }

        const refreshedTargetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
        if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
            const reason = refreshedTargetEntry?.status === 'skippedSizeLimit'
                ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                : (refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`)
            throw new ResponseError(ErrorCodes.InternalError, reason)
        }

        // 3. Await MATLAB path synchronization (required when packaged classes verify via PathResolver)
        let pathEpoch: number
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
        }

        // 4. Capture consistency snapshot including closed @Class & @Class/private file generations
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceEpoch: wsState.epoch,
            pathEpoch,
            classDefFolder: initialTarget.classDefFolder
        })

        // 5. Re-inspect target after flushing all open docs
        const refreshed = inspectTargetLocally(
            canonicalUri,
            position,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.requestType
        )

        if (refreshed.kind !== 'private_static_method') {
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
                continue
            }
            if (refreshed.kind === 'none' || refreshed.kind === 'local_file' || refreshed.kind === 'unsupported') {
                return finalizeTargetOnlyResult(refreshed, includeDeclaration)
            }
            if (refreshed.kind === 'local_class') {
                if (resolveClassFolderErrorState(refreshed.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getState()).status === 'indexing') {
                    continue
                }
                return buildLocalClassResult(refreshed, includeDeclaration, deps, wsState)
            }
            return null
        }

        // 6. Scan class contributions and detect any failed/skipped @Class siblings
        const result = await executePrivateStaticMethodSearch(refreshed, includeDeclaration, deps, wsState)

        // 7. Validate consistency snapshot and ensure no indexing pass started mid-query
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(refreshed.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getState()).status === 'indexing'
        ) {
            continue
        }

        return result
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during cross-file reference search.'
    )
}

/**
 * Resolves the canonical `TargetDescriptor` at `(uri, position)`, normalizing both
 * declaration-site and usage-site requests.
 */
export async function resolveTargetDescriptor (
    uri: string,
    position: Position,
    deps: CrossFileReferencesDependencies
): Promise<TargetDescriptor> {
    const localInspection = inspectTargetLocally(
        uri,
        position,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType
    )
    if (localInspection.kind !== 'external_usage') {
        return localInspection
    }
    return await resolveExternalUsageToTarget(localInspection, uri, deps)
}

/**
 * Main Phase 2 entry point for tri-state cross-file references (`textDocument/references`
 * and `matlab/referencesWithStatus`).
 *
 * Guarantees:
 * - Hard failures (MVM unavailable, indexing disabled/failed/timeout, target parse failed,
 *   PathResolver error, repeated mid-query mutation) throw LSP `ResponseError`.
 * - Local variables, local/nested helpers, and class-private members stay strictly file/class
 *   scoped and complete without unnecessary workspace barriers.
 * - Workspace targets flush ALL open MATLAB documents, await workspace & path readiness,
 *   capture and validate a consistency snapshot (retrying once on concurrent mutation),
 *   apply source recovery parsers + source-faithful PathResolver verification, and return
 *   accurate `complete | partial | unsupported` status with full diagnostic metadata.
 */
export async function findCrossFileReferences (
    uri: string,
    position: Position,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies
): Promise<ReferencesWithStatusResult> {
    const textDocument = findOpenDocumentByUri(deps.documentManager, uri)
    if (textDocument == null) {
        reportTelemetry(deps.requestType, 'No document')
        throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${uri}`)
    }

    const canonicalUri = toCanonicalFileUri(textDocument.uri)
    const flushedTarget = await deps.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
    const targetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
    if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        reportTelemetry(deps.requestType, 'File not indexed')
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    // Fast path: check if cursor resolves purely locally without needing workspace indexing
    const initialInspection = inspectTargetLocally(
        canonicalUri,
        position,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType
    )

    if (
        initialInspection.kind === 'none' ||
        initialInspection.kind === 'local_file' ||
        initialInspection.kind === 'unsupported'
    ) {
        reportTelemetry(deps.requestType)
        return finalizeTargetOnlyResult(initialInspection, includeDeclaration)
    }

    if (initialInspection.kind === 'local_class') {
        const localClassOutcome = await tryRunLocalClassSearch(
            canonicalUri,
            position,
            initialInspection,
            includeDeclaration,
            deps
        )
        if (localClassOutcome != null) {
            reportTelemetry(deps.requestType)
            return localClassOutcome
        }
    } else if (initialInspection.kind === 'private_static_method') {
        const privateStaticOutcome = await tryRunPrivateStaticMethodSearch(
            canonicalUri,
            position,
            initialInspection,
            includeDeclaration,
            deps
        )
        if (privateStaticOutcome != null) {
            reportTelemetry(deps.requestType)
            return privateStaticOutcome
        }
    }

    // Workspace-scoped target OR external usage site -> enforce full workspace barrier pipeline
    const config = await ConfigurationManager.getConfiguration()
    if (!config.indexWorkspace) {
        throw new ResponseError(
            LSPErrorCodes.ServerCancelled,
            'Cross-file references require MATLAB.indexWorkspace to be enabled.'
        )
    }

    const timeoutMs = deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS

    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        // 1. Flush ALL open MATLAB documents so workspace scan observes live open buffers
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

        // Re-verify target document after flushing all open docs
        const refreshedTargetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
        if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
            const reason = refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`
            throw new ResponseError(ErrorCodes.InternalError, reason)
        }

        // 2. Await single-flight workspace indexing barrier
        let wsState: WorkspaceIndexState
        try {
            wsState = await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }

        if (wsState.state === 'failed') {
            throw new ResponseError(
                ErrorCodes.InternalError,
                wsState.error ?? 'Workspace indexing failed.'
            )
        }
        if (wsState.state === 'idle') {
            throw new ResponseError(
                LSPErrorCodes.ServerCancelled,
                'Workspace indexing is disabled or unsupported by the client.'
            )
        }

        // 3. Await MATLAB CWD & search path synchronization
        let pathEpoch: number
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
        }

        // 4. Capture consistency snapshot before any async resolution
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceEpoch: wsState.epoch,
            pathEpoch
        })

        // 5. Resolve canonical TargetDescriptor (handles both declaration and usage sites)
        const target = await resolveTargetDescriptor(canonicalUri, position, deps)

        if (
            target.kind === 'none' ||
            target.kind === 'local_file' ||
            target.kind === 'unsupported'
        ) {
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
                continue
            }
            reportTelemetry(deps.requestType)
            return finalizeTargetOnlyResult(target, includeDeclaration)
        }

        if (target.kind === 'local_class') {
            if (
                !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
                resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getState()).status === 'indexing'
            ) {
                continue
            }
            reportTelemetry(deps.requestType)
            return buildLocalClassResult(target, includeDeclaration, deps, wsState)
        }

        if (target.kind === 'private_static_method') {
            if (resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getState()).status === 'indexing') {
                continue
            }
            const classSnapshot = captureWorkspaceAnalysisSnapshot(deps, {
                workspaceEpoch: wsState.epoch,
                pathEpoch,
                classDefFolder: target.classDefFolder
            })
            const privateResult = await executePrivateStaticMethodSearch(target, includeDeclaration, deps, wsState)
            if (
                !isWorkspaceAnalysisSnapshotUnchanged(classSnapshot, deps) ||
                resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getState()).status === 'indexing'
            ) {
                continue
            }
            reportTelemetry(deps.requestType)
            return privateResult
        }

        // 6. Build effective eligible workspace keys = discovered keys U eligible newly opened MATLAB buffers
        const effectiveEligibleKeys = new Set<string>(wsState.eligibleFileKeys)
        const extraOpenFailedByKey = new Map<string, string>()
        const extraOpenSkippedByKey = new Map<string, string>()
        const eligibleOpenOkKeys = new Set<string>()

        for (const doc of deps.documentManager.all()) {
            const canonicalDocUri = toCanonicalFileUri(doc.uri)
            const key = canonicalFileKey(canonicalDocUri)
            const isDiscovered = effectiveEligibleKeys.has(key)
            const isEligibleOpen = isDiscovered || (
                (doc.languageId === 'matlab' || FileNameUtils.isMFile(canonicalDocUri)) &&
                typeof deps.workspaceIndexer.isUriEligibleForWorkspace === 'function' &&
                deps.workspaceIndexer.isUriEligibleForWorkspace(canonicalDocUri, config)
            )
            if (!isEligibleOpen) {
                continue
            }

            effectiveEligibleKeys.add(key)
            const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
            const isCurrentVersion = entry != null &&
                (entry.lifecycleState !== 'open' || entry.indexedOpenVersion === doc.version)

            if (isCurrentVersion && entry.status === 'ok' && entry.codeInfo != null) {
                eligibleOpenOkKeys.add(key)
            } else if (isCurrentVersion && entry.status === 'skippedSizeLimit') {
                extraOpenSkippedByKey.set(key, canonicalDocUri)
            } else {
                extraOpenFailedByKey.set(key, canonicalDocUri)
            }
        }

        // Verify workspace target declaration file is inside eligible workspace files
        const targetFileKey = target.kind === 'static_method'
            ? target.canonicalClassDefKey
            : target.canonicalDefKey

        if (!effectiveEligibleKeys.has(targetFileKey)) {
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
                continue
            }
            const localRes = findLocalReferencesAndDefinitions(
                canonicalUri, position, deps.fileInfoIndex, deps.documentManager, deps.requestType
            )
            reportTelemetry(deps.requestType)
            return {
                locations: filterDeclarationsIfExcluded(localRes.references, target.declarations, includeDeclaration),
                status: 'unsupported',
                reason: 'Target declaration is outside the indexed workspace or excluded by workspace ignore rules.',
                symbolScope: 'workspace'
            }
        }

        // 7. Scan all eligible workspace files with recovery parsers + source-faithful PathResolver
        const mergedSkippedByKey = new Map<string, string>()
        for (const u of wsState.skippedFiles) {
            const k = canonicalFileKey(u)
            if (!eligibleOpenOkKeys.has(k) && !extraOpenFailedByKey.has(k)) {
                mergedSkippedByKey.set(k, toCanonicalFileUri(u))
            }
        }
        for (const [k, u] of extraOpenSkippedByKey.entries()) {
            mergedSkippedByKey.set(k, u)
        }

        const skippedKeySet = new Set(mergedSkippedByKey.keys())
        const scan = await verifyAndScanEntries(effectiveEligibleKeys, target, deps, skippedKeySet)

        // 8. Validate snapshot consistency (retry once on concurrent mutation)
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            continue
        }

        const mergedFailedByKey = new Map<string, string>()
        for (const u of wsState.failedFiles) {
            const k = canonicalFileKey(u)
            if (!eligibleOpenOkKeys.has(k) && !mergedSkippedByKey.has(k)) {
                mergedFailedByKey.set(k, toCanonicalFileUri(u))
            }
        }
        for (const [k, u] of extraOpenFailedByKey.entries()) {
            mergedFailedByKey.set(k, u)
        }
        for (const u of scan.extraFailedFiles) {
            const k = canonicalFileKey(u)
            if (!mergedSkippedByKey.has(k)) {
                mergedFailedByKey.set(k, toCanonicalFileUri(u))
            }
        }

        const failedFiles = Array.from(mergedFailedByKey.values()).sort()
        const skippedFiles = Array.from(mergedSkippedByKey.values()).sort()
        const unresolvedCandidates = scan.unresolvedCandidates

        const rawCombined = includeDeclaration
            ? [...target.declarations, ...scan.matchedLocations]
            : scan.matchedLocations

        const locations = filterDeclarationsIfExcluded(rawCombined, target.declarations, includeDeclaration)

        const isPartial =
            wsState.state === 'partial' ||
            failedFiles.length > 0 ||
            skippedFiles.length > 0 ||
            unresolvedCandidates.length > 0

        reportTelemetry(deps.requestType)
        return {
            locations,
            status: isPartial ? 'partial' : 'complete',
            reason: isPartial
                ? buildPartialReason(failedFiles, skippedFiles, unresolvedCandidates, wsState.error)
                : undefined,
            failedFiles: failedFiles.length > 0 ? failedFiles : undefined,
            skippedFiles: skippedFiles.length > 0 ? skippedFiles : undefined,
            unresolvedCandidates: unresolvedCandidates.length > 0 ? unresolvedCandidates : undefined,
            symbolScope: 'workspace'
        }
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during cross-file reference search.'
    )
}
