// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    ImplementationParams,
    Location,
    LSPErrorCodes,
    Position,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    ScopedNamedRange,
    TrackedFileInfoView
} from '../../indexing/FileInfoIndex'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    evaluateMethodOverrideLegality,
    ExternalClassMetadata,
    ExternalClassMetadataProvider,
    externalClassNodeKey,
    getConcreteMethodDeclarationLocation,
    getWorkspaceMethodAttributes,
    HierarchyCycleInfo,
    UnresolvedSuperclassInfo,
    WorkspaceClassNode
} from '../../indexing/ClassHierarchyIndex'
import {
    classifyPropertyAttributes,
    MethodBlockAttributes,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import {
    findOpenDocumentByUri,
    resolveTargetDescriptor
} from '../../indexing/CrossFileReferenceEngine'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshot
} from '../../indexing/WorkspaceAnalysisSnapshot'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import MatlabNavigationSession from '../../indexing/MatlabNavigationSession'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import ConfigurationManager, { Settings } from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import { ExternalDefinitionTargetInfo } from './DefinitionProvider'
import { ImplementationsV7Result, parseImplementationsV7Params } from './MatlabNavigationProtocol'
import PathResolver from './PathResolver'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import Logger from '../../logging/Logger'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import {
    canonicalFileKey,
    isPathWithinFolder,
    normalizeMatlabSourceText,
    toCanonicalFileUri
} from '../../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'
import { areRangesEqual } from '../../utils/RangeUtils'

export type ImplementationCompletenessStatus = 'complete' | 'partial' | 'unsupported'

export interface ImplementationsWithStatusResult {
    locations: Location[]
    status: ImplementationCompletenessStatus
    reason?: string
    failedFiles?: string[]
    skippedFiles?: string[]
    unresolvedSuperclasses?: UnresolvedSuperclassInfo[]
    cycles?: HierarchyCycleInfo[]
}

export interface ImplementationDeclarationSite {
    readonly location: Location
    readonly expectedKinds: ReadonlySet<SymbolKind>
}

export type EvaluatedImplementationTarget =
    | {
        readonly kind: 'local'
        readonly declarationLocation: Location
        readonly expectedKinds?: ReadonlySet<SymbolKind>
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalDefinitionTargetInfo
    }
    | {
        readonly kind: 'none'
    }

export interface SingleImplementationEvaluationResult {
    readonly status: ImplementationCompletenessStatus
    readonly target: EvaluatedImplementationTarget
    readonly sites: readonly ImplementationDeclarationSite[]
    readonly reason?: string
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[]
    readonly cycles: readonly HierarchyCycleInfo[]
}

export interface ImplementationDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly trackedView?: TrackedFileInfoView
    readonly documentManager: TextDocuments<TextDocument>
    readonly documentIndexer: DocumentIndexer
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathSynchronizer: PathSynchronizer
    readonly pathResolver: PathResolver
    readonly indexer: Indexer
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly workspaceIndexTimeoutMs?: number
    readonly inheritNestedImports?: boolean
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2

const CLASS_EXPECTED_KINDS: ReadonlySet<SymbolKind> = new Set([SymbolKind.Class])
const METHOD_EXPECTED_KINDS: ReadonlySet<SymbolKind> = new Set([SymbolKind.Method, SymbolKind.Constructor])
const PROPERTY_EXPECTED_KINDS: ReadonlySet<SymbolKind> = new Set([SymbolKind.Property])
const FUNCTION_EXPECTED_KINDS: ReadonlySet<SymbolKind> = new Set([SymbolKind.Function])
const ENUM_EXPECTED_KINDS: ReadonlySet<SymbolKind> = new Set([SymbolKind.EnumMember])

interface SubclassContextInfo {
    readonly uri: string
    readonly name: string
}

type ResolvedImplementationTarget =
    | {
        readonly kind: 'constructor'
        readonly classUri?: string
        readonly qualifiedName?: string
        readonly declarationLocation?: Location
        readonly expectedKinds?: ReadonlySet<SymbolKind>
    }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly declarationLocation?: Location
        readonly expectedKinds?: ReadonlySet<SymbolKind>
        readonly qualifiedName?: string
        readonly externalKind?: ExternalDefinitionTargetInfo['kind']
    }
    | {
        readonly kind: 'workspace_class'
        readonly classKey: string
        readonly classUri: string
        readonly declarationLocation: Location
        readonly isInPrivateFolder: boolean
        readonly originSubclass?: SubclassContextInfo
    }
    | {
        readonly kind: 'external_class'
        readonly qualifiedName: string
        readonly isSealed: boolean
        readonly uri?: string
    }
    | {
        readonly kind: 'external_class_error'
        readonly qualifiedName: string
        readonly subclassUri: string
        readonly subclassName: string
        readonly reason: string
    }
    | {
        readonly kind: 'method'
        readonly classKey: string
        readonly classUri: string
        readonly methodName: string
        readonly methodInfo: MatlabFunctionInfo
        readonly isPrototype: boolean
        readonly declarationLocation?: Location
        readonly isInPrivateFolder: boolean
        readonly originSubclass?: SubclassContextInfo
    }
    | {
        readonly kind: 'property'
        readonly classKey: string
        readonly classUri: string
        readonly propName: string
        readonly prop: ScopedNamedRange
        readonly declarationLocation: Location
        readonly isInPrivateFolder: boolean
        readonly originSubclass?: SubclassContextInfo
    }

function readEntry (uri: string, deps: Pick<ImplementationDependencies, 'fileInfoIndex' | 'trackedView'>): Readonly<FileIndexEntry> | undefined {
    return deps.trackedView != null
        ? deps.trackedView.getEntry(uri)
        : deps.fileInfoIndex.getEntry(uri)
}

function readEntryByKey (
    canonicalKey: string,
    deps: Pick<ImplementationDependencies, 'fileInfoIndex' | 'trackedView'>
): Readonly<FileIndexEntry> | undefined {
    return deps.trackedView != null
        ? deps.trackedView.getEntryByCanonicalKey(canonicalKey)
        : deps.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
}

function isUriInConfiguredWorkspace (
    uri: string,
    workspaceIndexer: WorkspaceIndexer,
    config: Settings
): boolean {
    const canonicalUri = toCanonicalFileUri(uri)
    if (typeof workspaceIndexer.getWorkspaceFolderUris === 'function') {
        const folders = workspaceIndexer.getWorkspaceFolderUris()
        if (folders.length > 0) {
            return folders.some(folderUri => isPathWithinFolder(canonicalUri, folderUri))
        }
    }
    if (typeof workspaceIndexer.isUriEligibleForWorkspace === 'function') {
        return workspaceIndexer.isUriEligibleForWorkspace(canonicalUri, config)
    }
    return false
}

function formatQualifiedClassName (codeInfo: MatlabCodeInfo, classdef: MatlabClassdefInfo): string {
    const name = classdef.declarationNameId.name
    return codeInfo.package.length > 0 ? `${codeInfo.package}.${name}` : name
}

function getSubclassContextInfo (
    contextUri: string,
    deps: ImplementationDependencies
): SubclassContextInfo {
    const canonicalUri = toCanonicalFileUri(contextUri)
    const ctxEntry = readEntry(canonicalUri, deps)
    const ctxCodeInfo = ctxEntry?.status === 'ok' ? ctxEntry.codeInfo : undefined
    const ctxClassdef = ctxCodeInfo?.globalScopeInfo.classScope?.classdefInfo
    const ctxName = ctxCodeInfo != null && ctxClassdef != null
        ? formatQualifiedClassName(ctxCodeInfo, ctxClassdef)
        : canonicalUri
    return {
        uri: canonicalUri,
        name: ctxName
    }
}

function getMethodTargetDeclarationLocation (
    methodInfo: MatlabFunctionInfo,
    isPrototype: boolean
): Location | undefined {
    if (isPrototype && methodInfo.prototypeDeclaration != null) {
        return Location.create(
            toCanonicalFileUri(methodInfo.prototypeDeclaration.uri),
            methodInfo.prototypeDeclaration.declarationNameId.range
        )
    }
    const concrete = getConcreteMethodDeclarationLocation(methodInfo)
    if (concrete != null) {
        return concrete
    }
    if (methodInfo.prototypeDeclaration != null) {
        return Location.create(
            toCanonicalFileUri(methodInfo.prototypeDeclaration.uri),
            methodInfo.prototypeDeclaration.declarationNameId.range
        )
    }
    return undefined
}

function isInPrivateFolder (uri: string): boolean {
    const normalized = uri.replace(/\\/g, '/')
    return /(?:^|\/)private\//i.test(normalized)
}

function deduplicateAndSortLocations (locations: readonly Location[]): Location[] {
    const unique: Location[] = []
    for (const loc of locations) {
        const canonical = Location.create(toCanonicalFileUri(loc.uri), loc.range)
        const dup = unique.some(existing =>
            canonicalFileKey(existing.uri) === canonicalFileKey(canonical.uri) &&
            areRangesEqual(existing.range, canonical.range)
        )
        if (!dup) {
            unique.push(canonical)
        }
    }
    return unique.sort((a, b) => {
        const keyA = canonicalFileKey(a.uri)
        const keyB = canonicalFileKey(b.uri)
        if (keyA !== keyB) {
            return keyA < keyB ? -1 : 1
        }
        if (a.range.start.line !== b.range.start.line) {
            return a.range.start.line - b.range.start.line
        }
        return a.range.start.character - b.range.start.character
    })
}

function getEnclosingFunctionScopeAt (
    codeInfo: MatlabCodeInfo,
    position: Position
): MatlabFunctionScopeInfo | null {
    let best: MatlabFunctionScopeInfo | null = null
    let bestSpan = Number.POSITIVE_INFINITY
    const fileKey = canonicalFileKey(codeInfo.uri)

    const visit = (fnScope: MatlabFunctionScopeInfo): void => {
        let root = fnScope.parentScope
        while ('parentScope' in root) {
            root = root.parentScope
        }
        if (canonicalFileKey(root.codeInfo.uri) !== fileKey) {
            return
        }
        if (isPositionWithinRange(position, fnScope.range)) {
            const span = (fnScope.range.end.line - fnScope.range.start.line) * 100000 +
                (fnScope.range.end.character - fnScope.range.start.character)
            if (span < bestSpan) {
                bestSpan = span
                best = fnScope
            }
            for (const nested of fnScope.functionScopes.values()) {
                if (nested.functionScopeInfo != null) {
                    visit(nested.functionScopeInfo)
                }
            }
        }
    }

    const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
    if (classdef != null && codeInfo.globalScopeInfo.classScope != null) {
        for (const method of codeInfo.globalScopeInfo.classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null && method.functionScopeInfo.parentScope === classdef) {
                visit(method.functionScopeInfo)
            }
        }
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            visit(fn.functionScopeInfo)
        }
    }
    return best
}

function getSourceIndexForCodeInfo (
    codeInfo: MatlabCodeInfo,
    deps: Pick<ImplementationDependencies, 'fileInfoIndex' | 'trackedView' | 'documentManager'>
): SourceIndex | null {
    if (deps.trackedView != null) {
        const committed = deps.trackedView.getCommittedNormalizedSourceText(codeInfo.uri)
        return committed != null ? new SourceIndex(committed) : null
    }
    const entry = deps.fileInfoIndex.getEntry(codeInfo.uri)
    if (entry?.normalizedSourceText != null) {
        return new SourceIndex(entry.normalizedSourceText)
    }
    const openDoc = findOpenDocumentByUri(deps.documentManager, codeInfo.uri)
    if (openDoc != null) {
        return new SourceIndex(normalizeMatlabSourceText(openDoc.getText()))
    }
    return null
}

async function resolveBaseClassRefTarget (
    baseName: string,
    contextUri: string,
    deps: ImplementationDependencies,
    config: Settings,
    pathEpoch: number
): Promise<ResolvedImplementationTarget> {
    const originSubclass = getSubclassContextInfo(contextUri, deps)
    const pathRes = await deps.pathResolver.resolvePathDetailed(baseName, contextUri, '')
    if (pathRes.status === 'error') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            `PathResolver failed while resolving superclass "${baseName}": ${pathRes.message}`
        )
    }

    if (pathRes.status === 'resolved') {
        const entry = readEntryByKey(pathRes.canonicalKey, deps)
        const classdef = entry?.status === 'ok' ? entry.codeInfo?.globalScopeInfo.classScope?.classdefInfo : undefined
        if (entry != null && classdef != null) {
            const classUri = toCanonicalFileUri(entry.uri)
            return {
                kind: 'workspace_class',
                classKey: pathRes.canonicalKey,
                classUri,
                declarationLocation: Location.create(classUri, classdef.declarationNameId.range),
                isInPrivateFolder: isInPrivateFolder(classUri),
                originSubclass
            }
        }
        if (isUriInConfiguredWorkspace(pathRes.uri, deps.workspaceIndexer, config)) {
            const detail = entry?.status === 'skippedSizeLimit'
                ? 'exceeds MATLAB.maxFileSizeForAnalysis'
                : (entry?.status === 'error' ? 'failed to index' : 'is not indexed as a MATLAB class')
            return {
                kind: 'unsupported',
                reason: `Workspace superclass "${baseName}" ${detail}.`
            }
        }
    }

    if (deps.externalMetadataProvider != null) {
        const metaRes = await deps.externalMetadataProvider.getMetadata(baseName, pathEpoch)
        if (metaRes.status === 'ok') {
            return {
                kind: 'external_class',
                qualifiedName: metaRes.metadata.name,
                isSealed: metaRes.metadata.isSealed,
                ...(pathRes.status === 'resolved' ? { uri: toCanonicalFileUri(pathRes.uri) } : {})
            }
        }
        if (metaRes.status === 'error') {
            return {
                kind: 'external_class_error',
                qualifiedName: baseName,
                subclassUri: originSubclass.uri,
                subclassName: originSubclass.name,
                reason: metaRes.message
            }
        }
    }

    return {
        kind: 'unsupported',
        reason: `Superclass "${baseName}" could not be resolved to an indexed workspace class or MATLAB class metadata.`
    }
}

async function resolveImplementationTarget (
    canonicalUri: string,
    position: Position,
    deps: ImplementationDependencies,
    config: Settings,
    pathEpoch: number
): Promise<ResolvedImplementationTarget> {
    const entry = readEntry(canonicalUri, deps)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    if (codeInfo == null) {
        return {
            kind: 'unsupported',
            reason: `Target file is not indexed: ${canonicalUri}`
        }
    }

    const classScope: MatlabClassInfo | undefined = codeInfo.globalScopeInfo.classScope
    const classdefInfo: MatlabClassdefInfo | undefined = classScope?.classdefInfo

    // 1. Direct declaration-site inspection inside classdef block
    if (classScope != null && classdefInfo != null && isPositionWithinRange(position, classdefInfo.range)) {
        const classUri = toCanonicalFileUri(codeInfo.uri)
        const classKey = canonicalFileKey(classUri)
        const inPrivate = isInPrivateFolder(classUri)

        if (isPositionWithinRange(position, classdefInfo.declarationNameId.range)) {
            return {
                kind: 'workspace_class',
                classKey,
                classUri,
                declarationLocation: Location.create(classUri, classdefInfo.declarationNameId.range),
                isInPrivateFolder: inPrivate
            }
        }

        // Cursor on a superclass name in `classdef Sub < Base`
        for (const baseClass of classdefInfo.baseClasses) {
            if (isPositionWithinRange(position, baseClass.range)) {
                return await resolveBaseClassRefTarget(baseClass.name, canonicalUri, deps, config, pathEpoch)
            }
        }

        // Cursor on a method prototype declared inside this classdef file
        for (const [methodName, methodInfo] of classScope.functionScopes.entries()) {
            const proto = methodInfo.prototypeDeclaration
            if (
                proto != null &&
                canonicalFileKey(proto.uri) === classKey &&
                isPositionWithinRange(position, proto.declarationNameId.range)
            ) {
                const protoLoc = Location.create(toCanonicalFileUri(proto.uri), proto.declarationNameId.range)
                if (methodName.includes('.')) {
                    return {
                        kind: 'unsupported',
                        reason: 'find_implementations is not supported for property accessors or converter methods.',
                        declarationLocation: protoLoc,
                        expectedKinds: METHOD_EXPECTED_KINDS,
                        qualifiedName: `${formatQualifiedClassName(codeInfo, classdefInfo)}.${methodName}`,
                        externalKind: 'method'
                    }
                }
                if (methodInfo.isConstructor) {
                    return {
                        kind: 'constructor',
                        classUri,
                        qualifiedName: `${formatQualifiedClassName(codeInfo, classdefInfo)}.${methodName}`,
                        declarationLocation: protoLoc,
                        expectedKinds: METHOD_EXPECTED_KINDS
                    }
                }
                return {
                    kind: 'method',
                    classKey,
                    classUri,
                    methodName,
                    methodInfo,
                    isPrototype: true,
                    declarationLocation: protoLoc,
                    isInPrivateFolder: inPrivate
                }
            }
        }

        // Cursor on an enumeration member
        for (const enumInfo of classScope.enumerations.values()) {
            if (isPositionWithinRange(position, enumInfo.range)) {
                return {
                    kind: 'unsupported',
                    reason: 'find_implementations is not supported for class enumeration members.',
                    declarationLocation: Location.create(classUri, enumInfo.range),
                    expectedKinds: ENUM_EXPECTED_KINDS,
                    qualifiedName: `${formatQualifiedClassName(codeInfo, classdefInfo)}.${enumInfo.name}`,
                    externalKind: 'unknown'
                }
            }
        }

        // Cursor on a property declaration
        for (const prop of classScope.properties.values()) {
            if (isPositionWithinRange(position, prop.range)) {
                return {
                    kind: 'property',
                    classKey,
                    classUri,
                    propName: prop.name,
                    prop,
                    declarationLocation: Location.create(classUri, prop.range),
                    isInPrivateFolder: inPrivate
                }
            }
        }
    }

    // 2. Direct function / method declaration name (inline method, external @Class method, or non-OOP function)
    const enclosingFn = getEnclosingFunctionScopeAt(codeInfo, position)
    if (enclosingFn != null && isPositionWithinRange(position, enclosingFn.declarationNameId.range)) {
        const fnName = enclosingFn.declarationNameId.name
        const fnLoc = Location.create(toCanonicalFileUri(codeInfo.uri), enclosingFn.declarationNameId.range)
        if (fnName.includes('.')) {
            const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
            const assocCodeInfo = assocClassdef?.parentScope.codeInfo
            return {
                kind: 'unsupported',
                reason: 'find_implementations is not supported for property accessors or converter methods.',
                declarationLocation: fnLoc,
                expectedKinds: METHOD_EXPECTED_KINDS,
                qualifiedName: assocCodeInfo != null && assocClassdef != null
                    ? `${formatQualifiedClassName(assocCodeInfo, assocClassdef)}.${fnName}`
                    : fnName,
                externalKind: 'method'
            }
        }
        if (enclosingFn.functionInfo.isMethod) {
            const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
            if (enclosingFn.functionInfo.isConstructor) {
                const classDefUri = assocClassdef != null ? toCanonicalFileUri(assocClassdef.parentScope.codeInfo.uri) : toCanonicalFileUri(codeInfo.uri)
                const assocCodeInfo = assocClassdef?.parentScope.codeInfo
                return {
                    kind: 'constructor',
                    classUri: classDefUri,
                    qualifiedName: assocCodeInfo != null && assocClassdef != null
                        ? `${formatQualifiedClassName(assocCodeInfo, assocClassdef)}.${fnName}`
                        : fnName,
                    declarationLocation: fnLoc,
                    expectedKinds: METHOD_EXPECTED_KINDS
                }
            }
            if (assocClassdef == null) {
                return {
                    kind: 'unsupported',
                    reason: 'Associated classdef declaration is missing or invalid.',
                    declarationLocation: fnLoc,
                    expectedKinds: METHOD_EXPECTED_KINDS
                }
            }
            const classDefUri = toCanonicalFileUri(assocClassdef.parentScope.codeInfo.uri)
            return {
                kind: 'method',
                classKey: canonicalFileKey(classDefUri),
                classUri: classDefUri,
                methodName: fnName,
                methodInfo: enclosingFn.functionInfo,
                isPrototype: false,
                declarationLocation: fnLoc,
                isInPrivateFolder: isInPrivateFolder(classDefUri)
            }
        }
        return {
            kind: 'unsupported',
            reason: 'find_implementations is only supported for MATLAB classes, methods, and Abstract properties (not standalone, local, or nested functions).',
            declarationLocation: fnLoc,
            expectedKinds: FUNCTION_EXPECTED_KINDS,
            qualifiedName: codeInfo.package.length > 0 ? `${codeInfo.package}.${fnName}` : fnName,
            externalKind: 'function'
        }
    }

    // 3. Usage site resolution via Wave 3.1 resolveTargetDescriptor
    const target = await resolveTargetDescriptor(canonicalUri, position, {
        fileInfoIndex: deps.fileInfoIndex,
        trackedView: deps.trackedView,
        documentManager: deps.documentManager,
        documentIndexer: deps.documentIndexer,
        workspaceIndexer: deps.workspaceIndexer,
        pathSynchronizer: deps.pathSynchronizer,
        pathResolver: deps.pathResolver,
        indexer: deps.indexer,
        requestType: RequestType.Definition,
        inheritNestedImports: deps.inheritNestedImports
    })

    if (target.kind === 'class') {
        const ownerEntry = readEntryByKey(target.canonicalDefKey, deps)
        const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
        const ownerClassScope = ownerCodeInfo?.globalScopeInfo.classScope
        const ownerClassdef = ownerClassScope?.classdefInfo
        const classUri = toCanonicalFileUri(ownerEntry?.uri ?? target.defUri)
        if (target.selectedDeclarationKind === 'constructor') {
            const ctorName = ownerClassdef?.declarationNameId.name ?? target.name
            const ctorInfo = ownerClassScope?.functionScopes.get(ctorName)
            const ctorLoc = ctorInfo != null ? getMethodTargetDeclarationLocation(ctorInfo, false) : undefined
            return {
                kind: 'constructor',
                classUri,
                qualifiedName: ownerCodeInfo != null && ownerClassdef != null
                    ? `${formatQualifiedClassName(ownerCodeInfo, ownerClassdef)}.${ctorName}`
                    : `${target.qualifiedName}.${ctorName}`,
                declarationLocation: ctorLoc ?? (
                    ownerClassdef != null ? Location.create(classUri, ownerClassdef.declarationNameId.range) : undefined
                ),
                expectedKinds: ctorLoc != null ? METHOD_EXPECTED_KINDS : CLASS_EXPECTED_KINDS
            }
        }
        if (ownerClassdef != null) {
            return {
                kind: 'workspace_class',
                classKey: target.canonicalDefKey,
                classUri,
                declarationLocation: Location.create(classUri, ownerClassdef.declarationNameId.range),
                isInPrivateFolder: isInPrivateFolder(classUri)
            }
        }
    }

    if (target.kind === 'static_method' || target.kind === 'private_static_method') {
        const ownerEntry = readEntryByKey(target.canonicalClassDefKey, deps)
        const ownerMethod = ownerEntry?.status === 'ok'
            ? ownerEntry.codeInfo?.globalScopeInfo.classScope?.functionScopes.get(target.memberName)
            : undefined
        if (ownerMethod != null) {
            const classUri = toCanonicalFileUri(ownerEntry?.uri ?? target.classDefUri)
            return {
                kind: 'method',
                classKey: target.canonicalClassDefKey,
                classUri,
                methodName: target.memberName,
                methodInfo: ownerMethod,
                isPrototype: false,
                declarationLocation: getMethodTargetDeclarationLocation(ownerMethod, false),
                isInPrivateFolder: isInPrivateFolder(classUri)
            }
        }
    }

    if (target.kind === 'local_class') {
        const ownerEntry = readEntryByKey(target.canonicalClassDefKey, deps)
        const ownerClass = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo?.globalScopeInfo.classScope : undefined
        if (ownerClass != null && ownerEntry != null) {
            const classUri = toCanonicalFileUri(ownerEntry.uri)
            if (target.memberKind === 'method') {
                const ownerMethod = ownerClass.functionScopes.get(target.memberName)
                if (ownerMethod != null) {
                    return {
                        kind: 'method',
                        classKey: target.canonicalClassDefKey,
                        classUri,
                        methodName: target.memberName,
                        methodInfo: ownerMethod,
                        isPrototype: false,
                        declarationLocation: getMethodTargetDeclarationLocation(ownerMethod, false),
                        isInPrivateFolder: isInPrivateFolder(classUri)
                    }
                }
            } else {
                const ownerProp = ownerClass.properties.get(target.memberName)
                if (ownerProp != null) {
                    return {
                        kind: 'property',
                        classKey: target.canonicalClassDefKey,
                        classUri,
                        propName: target.memberName,
                        prop: ownerProp,
                        declarationLocation: Location.create(classUri, ownerProp.range),
                        isInPrivateFolder: isInPrivateFolder(classUri)
                    }
                }
            }
        }
    }

    if (target.kind === 'unsupported') {
        return {
            kind: 'unsupported',
            reason: target.reason
        }
    }

    if (target.kind === 'public_function') {
        const declLoc = target.declarations[0]
        return {
            kind: 'unsupported',
            reason: 'find_implementations is not supported for standalone MATLAB functions.',
            ...(declLoc != null ? { declarationLocation: Location.create(toCanonicalFileUri(declLoc.uri), declLoc.range), expectedKinds: FUNCTION_EXPECTED_KINDS } : {}),
            qualifiedName: target.qualifiedName,
            externalKind: 'function'
        }
    }

    if (target.kind === 'local_file') {
        const isLocalFn = target.localSubtype === 'local_function' || target.localSubtype === 'nested_function'
        const declLoc = isLocalFn ? target.localDeclarations[0] : undefined
        return {
            kind: 'unsupported',
            reason: `find_implementations is not supported for file-local symbol (${target.localSubtype}).`,
            ...(declLoc != null ? { declarationLocation: Location.create(toCanonicalFileUri(declLoc.uri), declLoc.range), expectedKinds: FUNCTION_EXPECTED_KINDS } : {})
        }
    }

    return {
        kind: 'unsupported',
        reason: 'No MATLAB class, method, or Abstract property found at the requested position.'
    }
}

function buildPartialImplementationReason (
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[],
    cycles: readonly HierarchyCycleInfo[],
    extraReasons: readonly string[]
): string {
    const parts: string[] = []
    if (failedFiles.length > 0) {
        parts.push(`${failedFiles.length} workspace file(s) failed to index`)
    }
    if (skippedFiles.length > 0) {
        parts.push(`${skippedFiles.length} workspace file(s) skipped due to maxFileSizeForAnalysis`)
    }
    if (unresolvedSuperclasses.length > 0) {
        const names = Array.from(new Set(unresolvedSuperclasses.map(u => u.superclassName))).slice(0, 3)
        parts.push(`${unresolvedSuperclasses.length} unresolved superclass(es) (${names.join(', ')})`)
    }
    if (cycles.length > 0) {
        parts.push(`${cycles.length} inheritance cycle(s) detected`)
    }
    for (const reason of extraReasons) {
        if (!parts.includes(reason)) {
            parts.push(reason)
        }
    }
    return parts.length > 0
        ? `Implementation search is partial: ${parts.join('; ')}.`
        : 'Implementation search is partial.'
}

function finalizeImplementationResult (
    locations: readonly Location[],
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[],
    cycles: readonly HierarchyCycleInfo[],
    extraReasons: readonly string[]
): ImplementationsWithStatusResult {
    const sorted = deduplicateAndSortLocations(locations)
    const isPartial =
        failedFiles.length > 0 ||
        skippedFiles.length > 0 ||
        unresolvedSuperclasses.length > 0 ||
        cycles.length > 0 ||
        extraReasons.length > 0

    return {
        locations: sorted,
        status: isPartial ? 'partial' : 'complete',
        reason: isPartial
            ? buildPartialImplementationReason(failedFiles, skippedFiles, unresolvedSuperclasses, cycles, extraReasons)
            : undefined,
        failedFiles: failedFiles.length > 0 ? [...failedFiles] : undefined,
        skippedFiles: skippedFiles.length > 0 ? [...skippedFiles] : undefined,
        unresolvedSuperclasses: unresolvedSuperclasses.length > 0 ? [...unresolvedSuperclasses] : undefined,
        cycles: cycles.length > 0 ? [...cycles] : undefined
    }
}

function collectClassFolderSiblingDiagnostics (
    classDefFolder: string | undefined,
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    deps: Pick<ImplementationDependencies, 'fileInfoIndex' | 'trackedView'>
): { folderFailed: string[], folderSkipped: string[] } {
    if (classDefFolder == null) {
        return { folderFailed: [], folderSkipped: [] }
    }
    const folderFailed = new Set<string>()
    const folderSkipped = new Set<string>()
    for (const uri of failedFiles) {
        if (classifyClassFolderRelation(uri, classDefFolder) === 'direct_method') {
            folderFailed.add(uri)
        }
    }
    for (const uri of skippedFiles) {
        if (classifyClassFolderRelation(uri, classDefFolder) === 'direct_method') {
            folderSkipped.add(uri)
        }
    }
    const entries = deps.trackedView != null
        ? deps.trackedView.getClassFolderEntries(classDefFolder)
        : deps.fileInfoIndex.getAllEntries()
    for (const entry of entries) {
        if (classifyClassFolderRelation(entry.uri, classDefFolder) === 'direct_method') {
            if (entry.status === 'error') {
                folderFailed.add(toCanonicalFileUri(entry.uri))
            } else if (entry.status === 'skippedSizeLimit') {
                folderSkipped.add(toCanonicalFileUri(entry.uri))
            }
        }
    }
    return {
        folderFailed: Array.from(folderFailed).sort(),
        folderSkipped: Array.from(folderSkipped).sort()
    }
}

interface SubclassMethodOverrideScanResult {
    locations: Location[]
    cycles: readonly HierarchyCycleInfo[]
    reachableKeys: Set<string>
}

function collectSubclassMethodOverrides (
    rootKey: string,
    definingClassQualifiedName: string,
    baseAttrs: Pick<MethodBlockAttributes, 'accessLevel' | 'isSealed' | 'isStrictlyPrivateAccess' | 'isStatic'>,
    methodName: string,
    hierarchy: ClassHierarchyIndex,
    extraReasons: string[]
): SubclassMethodOverrideScanResult {
    const subResult = hierarchy.getTransitiveSubclasses(rootKey)
    extraReasons.push(...subResult.unknownReasons)
    const reachableKeys = new Set<string>(subResult.subclasses.map(s => s.canonicalKey))

    // Precompute method attributes for all reachable workspace subclasses declaring `methodName`
    const subMethodAttrsByKey = new Map<string, { node: WorkspaceClassNode, attrs: MethodBlockAttributes }>()
    for (const sub of subResult.subclasses) {
        const subMethod = sub.classInfo.functionScopes.get(methodName)
        if (subMethod == null) {
            continue
        }
        const subAttrs = getWorkspaceMethodAttributes(sub, subMethod)
        if (subAttrs.isStrictlyPrivateAccess === true) {
            // Separate private helper method in subclass -> does not override or seal the inherited method
            continue
        }
        subMethodAttrsByKey.set(sub.canonicalKey, { node: sub, attrs: subAttrs })
    }

    const locations: Location[] = []
    for (const sub of subResult.subclasses) {
        const subMethod = sub.classInfo.functionScopes.get(methodName)
        if (subMethod == null) {
            continue
        }

        const subAttrs = getWorkspaceMethodAttributes(sub, subMethod)
        // Enforce Static vs instance compatibility (and degrade on unknown Static)
        if (subAttrs.isStatic === 'unknown') {
            extraReasons.push(`Subclass method "${sub.qualifiedName}.${methodName}" has undetermined Static attribute.`)
        } else if (typeof baseAttrs.isStatic === 'boolean' && baseAttrs.isStatic !== subAttrs.isStatic) {
            continue
        }

        const ancestorsBelowBase = subResult.ancestorsBelowRootBySubclass.get(sub.canonicalKey) ?? new Set<string>([sub.qualifiedName])
        const overrideLegality = evaluateMethodOverrideLegality(baseAttrs, ancestorsBelowBase, definingClassQualifiedName)
        if (overrideLegality === 'illegal') {
            continue
        }
        if (overrideLegality === 'unknown') {
            extraReasons.push(`Override legality of "${sub.qualifiedName}.${methodName}" could not be determined.`)
        }

        // Check intervening proper ancestors (both workspace and external) for:
        // - Intermediate Sealed overrides (concrete declarations only),
        // - Intermediate Access = {?Friend} / unknown restrictions (BOTH concrete AND abstract declarations!).
        const ancestorKeys = subResult.ancestorKeysBelowRootBySubclass.get(sub.canonicalKey)
        let blockedByIntermediate = false
        if (ancestorKeys != null) {
            for (const ancKey of ancestorKeys) {
                if (ancKey === sub.canonicalKey) {
                    continue
                }
                const wsAnc = subMethodAttrsByKey.get(ancKey)
                if (wsAnc != null) {
                    if (typeof baseAttrs.isStatic === 'boolean' && typeof wsAnc.attrs.isStatic === 'boolean' && baseAttrs.isStatic !== wsAnc.attrs.isStatic) {
                        continue
                    }
                    if (wsAnc.attrs.isAbstract !== true) {
                        if (wsAnc.attrs.isSealed === true) {
                            blockedByIntermediate = true
                            break
                        }
                        if (wsAnc.attrs.isSealed === 'unknown') {
                            extraReasons.push(
                                `Intermediate override "${wsAnc.node.qualifiedName}.${methodName}" has undetermined Sealed attribute.`
                            )
                        }
                    }
                    if (wsAnc.attrs.accessLevel !== 'public' && wsAnc.attrs.accessLevel !== 'protected') {
                        const belowAnc = hierarchy.getAncestorsStrictlyBelow(ancKey, sub.canonicalKey)
                        const interLegality = evaluateMethodOverrideLegality(
                            {
                                accessLevel: wsAnc.attrs.accessLevel,
                                isSealed: false,
                                isStrictlyPrivateAccess: wsAnc.attrs.isStrictlyPrivateAccess
                            },
                            belowAnc,
                            wsAnc.node.qualifiedName
                        )
                        if (interLegality === 'illegal') {
                            blockedByIntermediate = true
                            break
                        }
                        if (interLegality === 'unknown') {
                            extraReasons.push(
                                `Intermediate override legality from "${wsAnc.node.qualifiedName}.${methodName}" to "${sub.qualifiedName}" could not be determined.`
                            )
                        }
                    }
                    continue
                }
                const ancNode = hierarchy.getNode(ancKey)
                if (ancNode?.kind === 'external' && ancNode.metadata != null) {
                    const extMethod = ancNode.metadata.methods.find(m => m.name === methodName)
                    if (extMethod != null && extMethod.access !== 'private') {
                        if (typeof baseAttrs.isStatic === 'boolean' && baseAttrs.isStatic !== extMethod.isStatic) {
                            continue
                        }
                        if (!extMethod.isAbstract && extMethod.isSealed) {
                            blockedByIntermediate = true
                            break
                        }
                        if (extMethod.access !== 'public' && extMethod.access !== 'protected') {
                            const belowAnc = hierarchy.getAncestorsStrictlyBelow(ancKey, sub.canonicalKey)
                            const interLegality = evaluateMethodOverrideLegality(
                                {
                                    accessLevel: extMethod.access,
                                    isSealed: false,
                                    isStrictlyPrivateAccess: false
                                },
                                belowAnc,
                                ancNode.qualifiedName
                            )
                            if (interLegality === 'illegal') {
                                blockedByIntermediate = true
                                break
                            }
                            if (interLegality === 'unknown') {
                                extraReasons.push(
                                    `Intermediate external override legality from "${ancNode.qualifiedName}.${methodName}" to "${sub.qualifiedName}" could not be determined.`
                                )
                            }
                        }
                    }
                }
            }
        }
        if (blockedByIntermediate) {
            continue
        }

        if (subAttrs.isAbstract === true) {
            // Re-declared in `methods (Abstract)` -> not a concrete implementation/override
            continue
        }
        if (subAttrs.isAbstract === 'unknown') {
            extraReasons.push(`Subclass method "${sub.qualifiedName}.${methodName}" has undetermined Abstract attribute.`)
        }
        if (subAttrs.isStrictlyPrivateAccess === true) {
            // Separate private helper method in subclass -> not an override
            continue
        }
        if (subAttrs.isStrictlyPrivateAccess === 'unknown') {
            extraReasons.push(`Subclass method "${sub.qualifiedName}.${methodName}" has undetermined Access attribute.`)
        }

        const concreteLoc = getConcreteMethodDeclarationLocation(subMethod)
        if (concreteLoc != null) {
            locations.push(concreteLoc)
        } else if (subMethod.prototypeDeclaration != null) {
            extraReasons.push(
                `Subclass "${sub.qualifiedName}" declares non-abstract prototype "${methodName}" without an indexed implementation.`
            )
        }
    }

    return { locations, cycles: subResult.cycles, reachableKeys }
}

function evaluateMethodImplementations (
    ownerNode: WorkspaceClassNode,
    methodName: string,
    methodInfo: MatlabFunctionInfo,
    isPrototype: boolean,
    hierarchy: ClassHierarchyIndex,
    deps: Pick<ImplementationDependencies, 'fileInfoIndex' | 'trackedView'>,
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    wsDiscoveryErrors: readonly string[]
): ImplementationsWithStatusResult {
    const baseAttrs = getWorkspaceMethodAttributes(ownerNode, methodInfo)
    const locations: Location[] = []
    const extraReasons: string[] = [...wsDiscoveryErrors]
    let missingOwnPrototypeImplReason: string | undefined

    // 1. `@Class` non-abstract prototype -> include matching external `@Class/method.m` declaration
    if (isPrototype && baseAttrs.isAbstract !== true) {
        const concreteLoc = getConcreteMethodDeclarationLocation(methodInfo)
        if (concreteLoc != null) {
            locations.push(concreteLoc)
        } else {
            missingOwnPrototypeImplReason =
                `Missing indexed concrete implementation file for non-abstract prototype "${ownerNode.qualifiedName}.${methodName}".`
            extraReasons.push(missingOwnPrototypeImplReason)
        }
    }

    // 2. Sealed or strictly private methods CANNOT be overridden by subclasses (still report raw cycles!)
    if (baseAttrs.isSealed === true || baseAttrs.isStrictlyPrivateAccess === true) {
        const rawCycles = hierarchy.detectRawCyclesFromRoot(ownerNode.canonicalKey)
        if (isPrototype && baseAttrs.isAbstract !== true) {
            const { folderFailed, folderSkipped } = collectClassFolderSiblingDiagnostics(
                ownerNode.classDefFolder,
                failedFiles,
                skippedFiles,
                deps
            )
            const protoReasons: string[] = [...wsDiscoveryErrors]
            if (missingOwnPrototypeImplReason != null) {
                protoReasons.push(missingOwnPrototypeImplReason)
            }
            if (baseAttrs.isAbstract === 'unknown') {
                protoReasons.push(`Method "${ownerNode.qualifiedName}.${methodName}" has undetermined Abstract attribute.`)
            }
            return finalizeImplementationResult(
                locations,
                folderFailed,
                folderSkipped,
                [],
                rawCycles,
                protoReasons
            )
        }
        return finalizeImplementationResult(
            locations,
            [],
            [],
            [],
            rawCycles,
            []
        )
    }

    // 3. If the declaring class itself is Sealed or AllowedSubclasses = {}, check raw cycles first
    if (ownerNode.attributes.isEffectivelySealed === true) {
        const sealedSubResult = hierarchy.getTransitiveSubclasses(ownerNode.canonicalKey)
        if (isPrototype && baseAttrs.isAbstract !== true) {
            const { folderFailed, folderSkipped } = collectClassFolderSiblingDiagnostics(
                ownerNode.classDefFolder,
                failedFiles,
                skippedFiles,
                deps
            )
            const protoReasons: string[] = [...wsDiscoveryErrors]
            if (missingOwnPrototypeImplReason != null) {
                protoReasons.push(missingOwnPrototypeImplReason)
            }
            if (baseAttrs.isAbstract === 'unknown') {
                protoReasons.push(`Method "${ownerNode.qualifiedName}.${methodName}" has undetermined Abstract attribute.`)
            }
            return finalizeImplementationResult(
                locations,
                folderFailed,
                folderSkipped,
                [],
                sealedSubResult.cycles,
                protoReasons
            )
        }
        return finalizeImplementationResult(
            locations,
            [],
            [],
            [],
            sealedSubResult.cycles,
            []
        )
    }

    // 4. Record any `'unknown'` attributes on the base method itself (never coerce to false!)
    if (baseAttrs.isAbstract === 'unknown') {
        extraReasons.push(`Method "${ownerNode.qualifiedName}.${methodName}" has undetermined Abstract attribute.`)
    }
    if (baseAttrs.isSealed === 'unknown') {
        extraReasons.push(`Method "${ownerNode.qualifiedName}.${methodName}" has undetermined Sealed attribute.`)
    }
    if (baseAttrs.isStatic === 'unknown') {
        extraReasons.push(`Method "${ownerNode.qualifiedName}.${methodName}" has undetermined Static attribute.`)
    }
    if (baseAttrs.accessLevel === 'unknown') {
        extraReasons.push(`Method "${ownerNode.qualifiedName}.${methodName}" has undetermined Access attribute.`)
    }

    const overrideScan = collectSubclassMethodOverrides(
        ownerNode.canonicalKey,
        ownerNode.qualifiedName,
        baseAttrs,
        methodName,
        hierarchy,
        extraReasons
    )
    locations.push(...overrideScan.locations)

    return finalizeImplementationResult(
        locations,
        failedFiles,
        skippedFiles,
        hierarchy.getDependentUnresolvedSuperclasses(ownerNode.canonicalKey, overrideScan.reachableKeys),
        overrideScan.cycles,
        extraReasons
    )
}

function evaluateExternalMethodImplementations (
    extMeta: ExternalClassMetadata,
    methodName: string,
    methodInfo: MatlabFunctionInfo,
    isPrototype: boolean,
    ownerClassDefFolder: string | undefined,
    hierarchy: ClassHierarchyIndex,
    deps: Pick<ImplementationDependencies, 'fileInfoIndex' | 'trackedView'>,
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    wsDiscoveryErrors: readonly string[]
): ImplementationsWithStatusResult {
    const extKey = externalClassNodeKey(extMeta.name)
    const metaMethod = extMeta.methods.find(m => m.name === methodName)
    const isAbstractByMeta = metaMethod?.isAbstract === true || extMeta.abstractMethods.includes(methodName)
    const baseAttrs: Pick<MethodBlockAttributes, 'accessLevel' | 'isSealed' | 'isStrictlyPrivateAccess' | 'isStatic'> = metaMethod != null
        ? {
                accessLevel: metaMethod.access,
                isSealed: metaMethod.isSealed,
                isStrictlyPrivateAccess: metaMethod.access === 'private',
                isStatic: metaMethod.isStatic
            }
        : {
                accessLevel: isAbstractByMeta ? 'public' : 'unknown',
                isSealed: isAbstractByMeta ? false : 'unknown',
                isStrictlyPrivateAccess: isAbstractByMeta ? false : 'unknown',
                isStatic: methodInfo.isStaticMethod
            }

    const locations: Location[] = []
    const extraReasons: string[] = [...wsDiscoveryErrors]
    let missingOwnPrototypeImplReason: string | undefined

    if (isPrototype && !isAbstractByMeta) {
        const concreteLoc = getConcreteMethodDeclarationLocation(methodInfo)
        if (concreteLoc != null) {
            locations.push(concreteLoc)
        } else {
            missingOwnPrototypeImplReason =
                `Missing indexed concrete implementation file for non-abstract prototype "${extMeta.name}.${methodName}".`
            extraReasons.push(missingOwnPrototypeImplReason)
        }
    }

    if (baseAttrs.isSealed === true || baseAttrs.isStrictlyPrivateAccess === true) {
        const rawCycles = hierarchy.detectRawCyclesFromRoot(extKey)
        if (isPrototype && !isAbstractByMeta) {
            const { folderFailed, folderSkipped } = collectClassFolderSiblingDiagnostics(
                ownerClassDefFolder,
                failedFiles,
                skippedFiles,
                deps
            )
            const protoReasons: string[] = [...wsDiscoveryErrors]
            if (missingOwnPrototypeImplReason != null) {
                protoReasons.push(missingOwnPrototypeImplReason)
            }
            return finalizeImplementationResult(
                locations,
                folderFailed,
                folderSkipped,
                [],
                rawCycles,
                protoReasons
            )
        }
        return finalizeImplementationResult(locations, [], [], [], rawCycles, [])
    }

    if (baseAttrs.isSealed === 'unknown') {
        extraReasons.push(`External method "${extMeta.name}.${methodName}" has undetermined Sealed attribute.`)
    }
    if (baseAttrs.isStatic === 'unknown') {
        extraReasons.push(`External method "${extMeta.name}.${methodName}" has undetermined Static attribute.`)
    }
    if (baseAttrs.accessLevel === 'unknown') {
        extraReasons.push(`External method "${extMeta.name}.${methodName}" has undetermined Access attribute.`)
    }

    if (extMeta.isSealed) {
        const sealedSub = hierarchy.getTransitiveSubclasses(extKey)
        if (isPrototype && !isAbstractByMeta) {
            const { folderFailed, folderSkipped } = collectClassFolderSiblingDiagnostics(
                ownerClassDefFolder,
                failedFiles,
                skippedFiles,
                deps
            )
            const protoReasons: string[] = [...wsDiscoveryErrors]
            if (missingOwnPrototypeImplReason != null) {
                protoReasons.push(missingOwnPrototypeImplReason)
            }
            return finalizeImplementationResult(
                locations,
                folderFailed,
                folderSkipped,
                [],
                sealedSub.cycles,
                protoReasons
            )
        }
        return finalizeImplementationResult(locations, [], [], [], sealedSub.cycles, [])
    }

    const overrideScan = collectSubclassMethodOverrides(extKey, extMeta.name, baseAttrs, methodName, hierarchy, extraReasons)
    locations.push(...overrideScan.locations)
    return finalizeImplementationResult(
        locations,
        failedFiles,
        skippedFiles,
        hierarchy.getDependentUnresolvedSuperclasses(extKey, overrideScan.reachableKeys),
        overrideScan.cycles,
        extraReasons
    )
}

function evaluatePropertyImplementations (
    ownerNode: WorkspaceClassNode,
    propName: string,
    prop: ScopedNamedRange,
    hierarchy: ClassHierarchyIndex,
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    wsDiscoveryErrors: readonly string[]
): ImplementationsWithStatusResult {
    const basePropAttrs = classifyPropertyAttributes(ownerNode.sourceIndex, ownerNode.classdefInfo, prop)
    if (basePropAttrs.isAbstract === false) {
        return {
            locations: [],
            status: 'unsupported',
            reason: `find_implementations is only supported for Abstract properties; "${ownerNode.qualifiedName}.${propName}" is concrete.`
        }
    }

    const extraReasons: string[] = [...wsDiscoveryErrors]
    if (basePropAttrs.isAbstract === 'unknown') {
        extraReasons.push(`Property "${ownerNode.qualifiedName}.${propName}" has undetermined Abstract attribute.`)
    }

    const subResult = hierarchy.getTransitiveSubclasses(ownerNode.canonicalKey)
    if (ownerNode.attributes.isEffectivelySealed === true) {
        const sealedReasons = basePropAttrs.isAbstract === 'unknown'
            ? [`Property "${ownerNode.qualifiedName}.${propName}" has undetermined Abstract attribute.`]
            : []
        return finalizeImplementationResult([], [], [], [], subResult.cycles, sealedReasons)
    }

    extraReasons.push(...subResult.unknownReasons)
    const reachableKeys = new Set<string>(subResult.subclasses.map(s => s.canonicalKey))

    const locations: Location[] = []
    for (const sub of subResult.subclasses) {
        const subProp = sub.classInfo.properties.get(propName)
        if (subProp == null) {
            continue
        }
        const subPropAttrs = classifyPropertyAttributes(sub.sourceIndex, sub.classdefInfo, subProp)
        if (subPropAttrs.isAbstract === true) {
            continue
        }
        if (subPropAttrs.isAbstract === 'unknown') {
            extraReasons.push(`Subclass property "${sub.qualifiedName}.${propName}" has undetermined Abstract attribute.`)
        }
        locations.push(Location.create(sub.defUri, subProp.range))
    }

    return finalizeImplementationResult(
        locations,
        failedFiles,
        skippedFiles,
        hierarchy.getDependentUnresolvedSuperclasses(ownerNode.canonicalKey, reachableKeys),
        subResult.cycles,
        extraReasons
    )
}

function evaluateExternalPropertyImplementations (
    extMeta: ExternalClassMetadata,
    propName: string,
    hierarchy: ClassHierarchyIndex,
    failedFiles: readonly string[],
    skippedFiles: readonly string[],
    wsDiscoveryErrors: readonly string[]
): ImplementationsWithStatusResult {
    const extKey = externalClassNodeKey(extMeta.name)
    const metaProp = extMeta.properties.find(p => p.name === propName)
    const isAbstract = metaProp != null
        ? metaProp.isAbstract
        : extMeta.abstractProperties.includes(propName)

    if (!isAbstract) {
        return {
            locations: [],
            status: 'unsupported',
            reason: `find_implementations is only supported for Abstract properties; "${extMeta.name}.${propName}" is concrete.`
        }
    }

    const subResult = hierarchy.getTransitiveSubclasses(extKey)
    if (extMeta.isSealed) {
        return finalizeImplementationResult([], [], [], [], subResult.cycles, [])
    }

    const extraReasons: string[] = [...wsDiscoveryErrors, ...subResult.unknownReasons]
    const reachableKeys = new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
    const locations: Location[] = []
    for (const sub of subResult.subclasses) {
        const subProp = sub.classInfo.properties.get(propName)
        if (subProp == null) {
            continue
        }
        const subPropAttrs = classifyPropertyAttributes(sub.sourceIndex, sub.classdefInfo, subProp)
        if (subPropAttrs.isAbstract === true) {
            continue
        }
        if (subPropAttrs.isAbstract === 'unknown') {
            extraReasons.push(`Subclass property "${sub.qualifiedName}.${propName}" has undetermined Abstract attribute.`)
        }
        locations.push(Location.create(sub.defUri, subProp.range))
    }

    return finalizeImplementationResult(
        locations,
        failedFiles,
        skippedFiles,
        hierarchy.getDependentUnresolvedSuperclasses(extKey, reachableKeys),
        subResult.cycles,
        extraReasons
    )
}

type ExternalOwnerMetadataResult =
    | { kind: 'ok', metadata: ExternalClassMetadata }
    | { kind: 'error', qualifiedName: string, subclassUri: string, subclassName: string, message: string }
    | { kind: 'unavailable' }

async function resolveExternalOwnerMetadata (
    classKey: string,
    hierarchy: ClassHierarchyIndex,
    deps: ImplementationDependencies,
    pathEpoch: number,
    originSubclass?: SubclassContextInfo
): Promise<ExternalOwnerMetadataResult> {
    const ownerEntry = readEntryByKey(classKey, deps)
    const codeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
    const classdef = codeInfo?.globalScopeInfo.classScope?.classdefInfo
    if (ownerEntry == null || codeInfo == null || classdef == null) {
        return { kind: 'unavailable' }
    }
    const qualifiedName = formatQualifiedClassName(codeInfo, classdef)

    const existingExt = hierarchy.getExternalClass(qualifiedName)
    if (existingExt?.metadata != null) {
        return { kind: 'ok', metadata: existingExt.metadata }
    }
    if (deps.externalMetadataProvider != null) {
        const metaRes = await deps.externalMetadataProvider.getMetadata(qualifiedName, pathEpoch)
        if (metaRes.status === 'ok') {
            return { kind: 'ok', metadata: metaRes.metadata }
        }
        if (metaRes.status === 'error') {
            return {
                kind: 'error',
                qualifiedName,
                subclassUri: originSubclass?.uri ?? toCanonicalFileUri(ownerEntry.uri),
                subclassName: originSubclass?.name ?? qualifiedName,
                message: metaRes.message
            }
        }
    }
    return { kind: 'unavailable' }
}

function buildEvaluatedDeclarationTarget (
    declarationLocation: Location | undefined,
    expectedKinds: ReadonlySet<SymbolKind> | undefined,
    workspaceIndexer: WorkspaceIndexer,
    config: Settings,
    externalFallback?: ExternalDefinitionTargetInfo
): EvaluatedImplementationTarget {
    if (declarationLocation != null) {
        const canonicalDeclUri = toCanonicalFileUri(declarationLocation.uri)
        if (isUriInConfiguredWorkspace(canonicalDeclUri, workspaceIndexer, config)) {
            return {
                kind: 'local',
                declarationLocation: Location.create(canonicalDeclUri, declarationLocation.range),
                ...(expectedKinds != null ? { expectedKinds } : {})
            }
        }
        if (externalFallback != null) {
            return {
                kind: 'external',
                externalTarget: {
                    ...externalFallback,
                    uri: externalFallback.uri ?? canonicalDeclUri
                }
            }
        }
    }
    if (externalFallback != null) {
        return {
            kind: 'external',
            externalTarget: externalFallback
        }
    }
    return { kind: 'none' }
}

function wrapLegacyResultForAttempt (
    legacy: ImplementationsWithStatusResult,
    target: EvaluatedImplementationTarget,
    siteExpectedKinds: ReadonlySet<SymbolKind>
): SingleImplementationEvaluationResult {
    return {
        status: legacy.status,
        target,
        sites: legacy.locations.map(location => ({
            location,
            expectedKinds: siteExpectedKinds
        })),
        ...(legacy.reason != null ? { reason: legacy.reason } : {}),
        failedFiles: legacy.failedFiles ?? [],
        skippedFiles: legacy.skippedFiles ?? [],
        unresolvedSuperclasses: legacy.unresolvedSuperclasses ?? [],
        cycles: legacy.cycles ?? []
    }
}

function toLegacyImplementationsResult (single: SingleImplementationEvaluationResult): ImplementationsWithStatusResult {
    return {
        locations: deduplicateAndSortLocations(single.sites.map(site => site.location)),
        status: single.status,
        ...(single.reason != null ? { reason: single.reason } : {}),
        ...(single.failedFiles.length > 0 ? { failedFiles: [...single.failedFiles] } : {}),
        ...(single.skippedFiles.length > 0 ? { skippedFiles: [...single.skippedFiles] } : {}),
        ...(single.unresolvedSuperclasses.length > 0 ? { unresolvedSuperclasses: [...single.unresolvedSuperclasses] } : {}),
        ...(single.cycles.length > 0 ? { cycles: [...single.cycles] } : {})
    }
}

function buildPrivateFolderEvaluatedTarget (
    target: Extract<ResolvedImplementationTarget, { readonly isInPrivateFolder: boolean }>,
    deps: ImplementationDependencies,
    config: Settings
): EvaluatedImplementationTarget {
    if (target.kind === 'workspace_class') {
        const ownerEntry = readEntryByKey(target.classKey, deps)
        const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
        const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
        const qualifiedName = ownerCodeInfo != null && ownerClassdef != null
            ? formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
            : target.classUri
        return buildEvaluatedDeclarationTarget(
            target.declarationLocation,
            CLASS_EXPECTED_KINDS,
            deps.workspaceIndexer,
            config,
            { qualifiedName, kind: 'class', uri: target.classUri }
        )
    }
    if (target.kind === 'method') {
        const ownerEntry = readEntryByKey(target.classKey, deps)
        const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
        const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
        const ownerName = ownerCodeInfo != null && ownerClassdef != null
            ? formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
            : target.classUri
        return buildEvaluatedDeclarationTarget(
            target.declarationLocation,
            METHOD_EXPECTED_KINDS,
            deps.workspaceIndexer,
            config,
            { qualifiedName: `${ownerName}.${target.methodName}`, kind: 'method', uri: target.declarationLocation?.uri ?? target.classUri }
        )
    }
    const ownerEntry = readEntryByKey(target.classKey, deps)
    const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
    const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
    const ownerName = ownerCodeInfo != null && ownerClassdef != null
        ? formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
        : target.classUri
    return buildEvaluatedDeclarationTarget(
        target.declarationLocation,
        PROPERTY_EXPECTED_KINDS,
        deps.workspaceIndexer,
        config,
        { qualifiedName: `${ownerName}.${target.propName}`, kind: 'property', uri: target.declarationLocation.uri }
    )
}

/**
 * Pure single-attempt MATLAB OOP implementation evaluation over an already-prepared
 * workspace analysis snapshot and optional tracked read view.
 *
 * Performs zero internal snapshot checks and zero internal retry loops; callers own
 * final consistency verification and retry budgeting.
 */
export async function evaluateImplementationsSingleAttempt (
    canonicalUri: string,
    position: Position,
    wsState: WorkspaceIndexState,
    config: Settings,
    pathEpoch: number,
    snapshot: WorkspaceAnalysisSnapshot,
    deps: ImplementationDependencies
): Promise<SingleImplementationEvaluationResult> {
    const target = await resolveImplementationTarget(canonicalUri, position, deps, config, pathEpoch)

    if (target.kind === 'constructor') {
        const evaluatedTarget = buildEvaluatedDeclarationTarget(
            target.declarationLocation,
            target.expectedKinds ?? METHOD_EXPECTED_KINDS,
            deps.workspaceIndexer,
            config,
            target.qualifiedName != null
                ? {
                        qualifiedName: target.qualifiedName,
                        kind: 'method',
                        ...(target.classUri != null ? { uri: target.classUri } : {})
                    }
                : undefined
        )
        return {
            status: 'complete',
            target: evaluatedTarget,
            sites: [],
            failedFiles: [],
            skippedFiles: [],
            unresolvedSuperclasses: [],
            cycles: []
        }
    }

    if (target.kind === 'unsupported') {
        const evaluatedTarget = buildEvaluatedDeclarationTarget(
            target.declarationLocation,
            target.expectedKinds,
            deps.workspaceIndexer,
            config,
            target.qualifiedName != null
                ? {
                        qualifiedName: target.qualifiedName,
                        ...(target.externalKind != null ? { kind: target.externalKind } : {}),
                        ...(target.declarationLocation != null ? { uri: toCanonicalFileUri(target.declarationLocation.uri) } : {})
                    }
                : undefined
        )
        return {
            status: 'unsupported',
            target: evaluatedTarget,
            sites: [],
            reason: target.reason,
            failedFiles: [],
            skippedFiles: [],
            unresolvedSuperclasses: [],
            cycles: []
        }
    }

    if ('isInPrivateFolder' in target && target.isInPrivateFolder) {
        const evaluatedTarget = buildPrivateFolderEvaluatedTarget(target, deps, config)
        return {
            status: 'unsupported',
            target: evaluatedTarget,
            sites: [],
            reason: 'find_implementations is not supported for classes or members inside private/ folders.',
            failedFiles: [],
            skippedFiles: [],
            unresolvedSuperclasses: [],
            cycles: []
        }
    }

    // Fast-check concrete properties before building full hierarchy
    if (target.kind === 'property') {
        const ownerEntry = readEntryByKey(target.classKey, deps)
        const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
        const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
        if (ownerCodeInfo != null && ownerClassdef != null) {
            const ownerSource = getSourceIndexForCodeInfo(ownerCodeInfo, deps)
            const propAttrs = classifyPropertyAttributes(ownerSource, ownerClassdef, target.prop)
            if (propAttrs.isAbstract === false) {
                const ownerQualName = formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
                const evaluatedTarget = buildEvaluatedDeclarationTarget(
                    target.declarationLocation,
                    PROPERTY_EXPECTED_KINDS,
                    deps.workspaceIndexer,
                    config,
                    {
                        qualifiedName: `${ownerQualName}.${target.propName}`,
                        kind: 'property',
                        uri: target.declarationLocation.uri
                    }
                )
                return {
                    status: 'unsupported',
                    target: evaluatedTarget,
                    sites: [],
                    reason: `find_implementations is only supported for Abstract properties; "${ownerClassdef.declarationNameId.name}.${target.propName}" is concrete.`,
                    failedFiles: [],
                    skippedFiles: [],
                    unresolvedSuperclasses: [],
                    cycles: []
                }
            }
        }
    }

    // Build ClassHierarchyIndex over all eligible workspace files
    const { keysToIndex, failedFiles, skippedFiles } = collectEligibleWorkspaceKeys(wsState, config, deps)
    const wsDiscoveryErrors = wsState.state === 'partial' && failedFiles.length === 0 && skippedFiles.length === 0
        ? [wsState.error ?? 'Workspace indexing completed with partial results.']
        : (wsState.state === 'partial' && wsState.error != null ? [wsState.error] : [])
    const hierarchy = await buildClassHierarchyIndex(
        {
            fileInfoIndex: deps.fileInfoIndex,
            trackedView: deps.trackedView,
            documentManager: deps.documentManager,
            pathResolver: deps.pathResolver,
            externalMetadataProvider: deps.externalMetadataProvider
        },
        snapshot,
        keysToIndex
    )

    if (target.kind === 'external_class_error') {
        const legacy = finalizeImplementationResult(
            [],
            failedFiles,
            skippedFiles,
            [{
                subclassUri: target.subclassUri,
                subclassName: target.subclassName,
                superclassName: target.qualifiedName,
                reason: target.reason
            }],
            [],
            [...wsDiscoveryErrors, target.reason]
        )
        return wrapLegacyResultForAttempt(
            legacy,
            {
                kind: 'external',
                externalTarget: {
                    qualifiedName: target.qualifiedName,
                    kind: 'class'
                }
            },
            CLASS_EXPECTED_KINDS
        )
    }

    if (target.kind === 'workspace_class') {
        const classNode = hierarchy.getWorkspaceClass(target.classKey)
        const ownerEntry = readEntryByKey(target.classKey, deps)
        const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
        const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
        const fallbackQualifiedName = ownerCodeInfo != null && ownerClassdef != null
            ? formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
            : target.classUri
        const isLocalWorkspaceTarget = isUriInConfiguredWorkspace(target.declarationLocation.uri, deps.workspaceIndexer, config)

        if (classNode == null) {
            const extOwner = await resolveExternalOwnerMetadata(target.classKey, hierarchy, deps, pathEpoch, target.originSubclass)
            const resolvedExternalName = extOwner.kind === 'ok'
                ? extOwner.metadata.name
                : (extOwner.kind === 'error' ? extOwner.qualifiedName : fallbackQualifiedName)
            const evaluatedTarget: EvaluatedImplementationTarget = isLocalWorkspaceTarget
                ? {
                        kind: 'local',
                        declarationLocation: target.declarationLocation,
                        expectedKinds: CLASS_EXPECTED_KINDS
                    }
                : {
                        kind: 'external',
                        externalTarget: {
                            qualifiedName: resolvedExternalName,
                            kind: 'class',
                            uri: target.classUri
                        }
                    }

            if (extOwner.kind === 'ok') {
                const extKey = externalClassNodeKey(extOwner.metadata.name)
                const subResult = hierarchy.getTransitiveSubclasses(extKey)
                const legacy = extOwner.metadata.isSealed
                    ? finalizeImplementationResult([], [], [], [], subResult.cycles, [])
                    : finalizeImplementationResult(
                        subResult.subclasses.map(sub =>
                            Location.create(sub.defUri, sub.classdefInfo.declarationNameId.range)
                        ),
                        failedFiles,
                        skippedFiles,
                        hierarchy.getDependentUnresolvedSuperclasses(
                            extKey,
                            new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
                        ),
                        subResult.cycles,
                        [...wsDiscoveryErrors, ...subResult.unknownReasons]
                    )
                return wrapLegacyResultForAttempt(legacy, evaluatedTarget, CLASS_EXPECTED_KINDS)
            }
            if (extOwner.kind === 'error') {
                const legacy = finalizeImplementationResult(
                    [],
                    failedFiles,
                    skippedFiles,
                    [{
                        subclassUri: extOwner.subclassUri,
                        subclassName: extOwner.subclassName,
                        superclassName: extOwner.qualifiedName,
                        reason: extOwner.message
                    }],
                    [],
                    [...wsDiscoveryErrors, extOwner.message]
                )
                return wrapLegacyResultForAttempt(legacy, evaluatedTarget, CLASS_EXPECTED_KINDS)
            }
            return {
                status: 'unsupported',
                target: evaluatedTarget,
                sites: [],
                reason: 'Target classdef is not present in the indexed workspace.',
                failedFiles: [],
                skippedFiles: [],
                unresolvedSuperclasses: [],
                cycles: []
            }
        }

        const evaluatedTarget: EvaluatedImplementationTarget = isLocalWorkspaceTarget
            ? {
                    kind: 'local',
                    declarationLocation: target.declarationLocation,
                    expectedKinds: CLASS_EXPECTED_KINDS
                }
            : {
                    kind: 'external',
                    externalTarget: {
                        qualifiedName: classNode.qualifiedName,
                        kind: 'class',
                        uri: target.classUri
                    }
                }
        const subResult = hierarchy.getTransitiveSubclasses(classNode.canonicalKey)
        const legacy = classNode.attributes.isEffectivelySealed === true
            ? finalizeImplementationResult([], [], [], [], subResult.cycles, [])
            : finalizeImplementationResult(
                subResult.subclasses.map(sub =>
                    Location.create(sub.defUri, sub.classdefInfo.declarationNameId.range)
                ),
                failedFiles,
                skippedFiles,
                hierarchy.getDependentUnresolvedSuperclasses(
                    classNode.canonicalKey,
                    new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
                ),
                subResult.cycles,
                [...wsDiscoveryErrors, ...subResult.unknownReasons]
            )
        return wrapLegacyResultForAttempt(legacy, evaluatedTarget, CLASS_EXPECTED_KINDS)
    }

    if (target.kind === 'external_class') {
        const extNode = hierarchy.getExternalClass(target.qualifiedName)
        const extKey = externalClassNodeKey(target.qualifiedName)
        const subResult = hierarchy.getTransitiveSubclasses(extKey)
        const legacy = (target.isSealed || extNode?.metadata?.isSealed === true)
            ? finalizeImplementationResult([], [], [], [], subResult.cycles, [])
            : finalizeImplementationResult(
                subResult.subclasses.map(sub =>
                    Location.create(sub.defUri, sub.classdefInfo.declarationNameId.range)
                ),
                failedFiles,
                skippedFiles,
                hierarchy.getDependentUnresolvedSuperclasses(
                    extKey,
                    new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
                ),
                subResult.cycles,
                [...wsDiscoveryErrors, ...subResult.unknownReasons]
            )
        return wrapLegacyResultForAttempt(
            legacy,
            {
                kind: 'external',
                externalTarget: {
                    qualifiedName: target.qualifiedName,
                    kind: 'class',
                    ...(target.uri != null ? { uri: target.uri } : {})
                }
            },
            CLASS_EXPECTED_KINDS
        )
    }

    if (target.kind === 'method') {
        const ownerNode = hierarchy.getWorkspaceClass(target.classKey)
        const ownerEntry = readEntryByKey(target.classKey, deps)
        const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
        const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
        const fallbackOwnerName = ownerCodeInfo != null && ownerClassdef != null
            ? formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
            : target.classUri
        const targetDeclUri = target.declarationLocation?.uri ?? target.classUri
        const isLocalWorkspaceTarget = isUriInConfiguredWorkspace(targetDeclUri, deps.workspaceIndexer, config)

        if (ownerNode == null) {
            const extOwner = await resolveExternalOwnerMetadata(target.classKey, hierarchy, deps, pathEpoch, target.originSubclass)
            const resolvedOwnerName = extOwner.kind === 'ok'
                ? extOwner.metadata.name
                : (extOwner.kind === 'error' ? extOwner.qualifiedName : fallbackOwnerName)
            const evaluatedTarget: EvaluatedImplementationTarget = (isLocalWorkspaceTarget && target.declarationLocation != null)
                ? {
                        kind: 'local',
                        declarationLocation: target.declarationLocation,
                        expectedKinds: METHOD_EXPECTED_KINDS
                    }
                : {
                        kind: 'external',
                        externalTarget: {
                            qualifiedName: `${resolvedOwnerName}.${target.methodName}`,
                            kind: 'method',
                            uri: targetDeclUri
                        }
                    }

            if (extOwner.kind === 'ok') {
                const legacy = evaluateExternalMethodImplementations(
                    extOwner.metadata,
                    target.methodName,
                    target.methodInfo,
                    target.isPrototype,
                    ownerCodeInfo?.classDefFolder,
                    hierarchy,
                    deps,
                    failedFiles,
                    skippedFiles,
                    wsDiscoveryErrors
                )
                return wrapLegacyResultForAttempt(legacy, evaluatedTarget, METHOD_EXPECTED_KINDS)
            }
            if (extOwner.kind === 'error') {
                const legacy = finalizeImplementationResult(
                    [],
                    failedFiles,
                    skippedFiles,
                    [{
                        subclassUri: extOwner.subclassUri,
                        subclassName: extOwner.subclassName,
                        superclassName: extOwner.qualifiedName,
                        reason: extOwner.message
                    }],
                    [],
                    [...wsDiscoveryErrors, extOwner.message]
                )
                return wrapLegacyResultForAttempt(legacy, evaluatedTarget, METHOD_EXPECTED_KINDS)
            }
            return {
                status: 'unsupported',
                target: evaluatedTarget,
                sites: [],
                reason: 'Owner classdef is not present in the indexed workspace.',
                failedFiles: [],
                skippedFiles: [],
                unresolvedSuperclasses: [],
                cycles: []
            }
        }

        const evaluatedTarget: EvaluatedImplementationTarget = (isLocalWorkspaceTarget && target.declarationLocation != null)
            ? {
                    kind: 'local',
                    declarationLocation: target.declarationLocation,
                    expectedKinds: METHOD_EXPECTED_KINDS
                }
            : {
                    kind: 'external',
                    externalTarget: {
                        qualifiedName: `${ownerNode.qualifiedName}.${target.methodName}`,
                        kind: 'method',
                        uri: targetDeclUri
                    }
                }
        const legacy = evaluateMethodImplementations(
            ownerNode,
            target.methodName,
            target.methodInfo,
            target.isPrototype,
            hierarchy,
            deps,
            failedFiles,
            skippedFiles,
            wsDiscoveryErrors
        )
        return wrapLegacyResultForAttempt(legacy, evaluatedTarget, METHOD_EXPECTED_KINDS)
    }

    // target.kind === 'property'
    const ownerNode = hierarchy.getWorkspaceClass(target.classKey)
    const ownerEntry = readEntryByKey(target.classKey, deps)
    const ownerCodeInfo = ownerEntry?.status === 'ok' ? ownerEntry.codeInfo : undefined
    const ownerClassdef = ownerCodeInfo?.globalScopeInfo.classScope?.classdefInfo
    const fallbackOwnerName = ownerCodeInfo != null && ownerClassdef != null
        ? formatQualifiedClassName(ownerCodeInfo, ownerClassdef)
        : target.classUri
    const isLocalWorkspaceTarget = isUriInConfiguredWorkspace(target.declarationLocation.uri, deps.workspaceIndexer, config)

    if (ownerNode == null) {
        const extOwner = await resolveExternalOwnerMetadata(target.classKey, hierarchy, deps, pathEpoch, target.originSubclass)
        const resolvedOwnerName = extOwner.kind === 'ok'
            ? extOwner.metadata.name
            : (extOwner.kind === 'error' ? extOwner.qualifiedName : fallbackOwnerName)
        const evaluatedTarget: EvaluatedImplementationTarget = isLocalWorkspaceTarget
            ? {
                    kind: 'local',
                    declarationLocation: target.declarationLocation,
                    expectedKinds: PROPERTY_EXPECTED_KINDS
                }
            : {
                    kind: 'external',
                    externalTarget: {
                        qualifiedName: `${resolvedOwnerName}.${target.propName}`,
                        kind: 'property',
                        uri: target.declarationLocation.uri
                    }
                }

        if (extOwner.kind === 'ok') {
            const legacy = evaluateExternalPropertyImplementations(
                extOwner.metadata,
                target.propName,
                hierarchy,
                failedFiles,
                skippedFiles,
                wsDiscoveryErrors
            )
            return wrapLegacyResultForAttempt(legacy, evaluatedTarget, PROPERTY_EXPECTED_KINDS)
        }
        if (extOwner.kind === 'error') {
            const legacy = finalizeImplementationResult(
                [],
                failedFiles,
                skippedFiles,
                [{
                    subclassUri: extOwner.subclassUri,
                    subclassName: extOwner.subclassName,
                    superclassName: extOwner.qualifiedName,
                    reason: extOwner.message
                }],
                [],
                [...wsDiscoveryErrors, extOwner.message]
            )
            return wrapLegacyResultForAttempt(legacy, evaluatedTarget, PROPERTY_EXPECTED_KINDS)
        }
        return {
            status: 'unsupported',
            target: evaluatedTarget,
            sites: [],
            reason: 'Owner classdef is not present in the indexed workspace.',
            failedFiles: [],
            skippedFiles: [],
            unresolvedSuperclasses: [],
            cycles: []
        }
    }

    const evaluatedTarget: EvaluatedImplementationTarget = isLocalWorkspaceTarget
        ? {
                kind: 'local',
                declarationLocation: target.declarationLocation,
                expectedKinds: PROPERTY_EXPECTED_KINDS
            }
        : {
                kind: 'external',
                externalTarget: {
                    qualifiedName: `${ownerNode.qualifiedName}.${target.propName}`,
                    kind: 'property',
                    uri: target.declarationLocation.uri
                }
            }
    const legacy = evaluatePropertyImplementations(
        ownerNode,
        target.propName,
        target.prop,
        hierarchy,
        failedFiles,
        skippedFiles,
        wsDiscoveryErrors
    )
    return wrapLegacyResultForAttempt(legacy, evaluatedTarget, PROPERTY_EXPECTED_KINDS)
}

/**
 * Standard LSP implementation-lookup engine (`textDocument/implementation`) built on
 * `WorkspaceAnalysisSnapshot`, `ClassHierarchyIndex`, and `evaluateImplementationsSingleAttempt`.
 */
export async function findImplementations (
    uri: string,
    position: Position,
    deps: ImplementationDependencies
): Promise<ImplementationsWithStatusResult> {
    const textDocument = findOpenDocumentByUri(deps.documentManager, uri)
    if (textDocument == null) {
        reportTelemetry(RequestType.Definition, 'No document')
        throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${uri}`)
    }

    const canonicalUri = toCanonicalFileUri(textDocument.uri)
    const flushedTarget = await deps.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
    const targetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
    if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        reportTelemetry(RequestType.Definition, 'File not indexed')
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    const config = await ConfigurationManager.getConfiguration()
    if (!config.indexWorkspace) {
        return {
            locations: [],
            status: 'unsupported',
            reason: 'MATLAB find_implementations requires MATLAB.indexWorkspace to be enabled.'
        }
    }

    const timeoutMs = deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS

    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        // 1. Flush ALL open MATLAB documents so class hierarchy reflects live editor buffers
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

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
            return {
                locations: [],
                status: 'unsupported',
                reason: 'Workspace indexing is disabled or unsupported by the client.'
            }
        }

        // 3. Await MATLAB CWD & search path synchronization
        let pathEpoch: number
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
        }

        // 4. Capture immutable snapshot
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceEpoch: wsState.epoch,
            pathEpoch
        })

        // 5. Evaluate single attempt
        const singleResult = await evaluateImplementationsSingleAttempt(
            canonicalUri,
            position,
            wsState,
            config,
            pathEpoch,
            snapshot,
            deps
        )

        // 6. Verify snapshot consistency post-computation; retry once on mid-query mutation
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            continue
        }

        return toLegacyImplementationsResult(singleResult)
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during implementation search.'
    )
}

class ImplementationProvider {
    private readonly navigationSession: MatlabNavigationSession

    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly fileInfoIndex: FileInfoIndex,
        private readonly indexer: Indexer,
        private readonly documentIndexer: DocumentIndexer,
        private readonly pathResolver: PathResolver,
        private readonly workspaceIndexer: WorkspaceIndexer,
        private readonly pathSynchronizer: PathSynchronizer,
        private readonly externalMetadataProvider?: ExternalClassMetadataProvider,
        private readonly renameEnvProvider?: RenameEnvironmentProvider
    ) {
        this.navigationSession = new MatlabNavigationSession({
            matlabLifecycleManager: this.matlabLifecycleManager,
            fileInfoIndex: this.fileInfoIndex,
            indexer: this.indexer,
            documentIndexer: this.documentIndexer,
            pathResolver: this.pathResolver,
            workspaceIndexer: this.workspaceIndexer,
            pathSynchronizer: this.pathSynchronizer,
            externalMetadataProvider: this.externalMetadataProvider,
            renameEnvProvider: this.renameEnvProvider
        })
    }

    async handleResolveImplementationsRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: { readonly onAttempt?: () => void }
    ): Promise<ImplementationsV7Result> {
        const params = parseImplementationsV7Params(rawParams)
        return await this.navigationSession.resolveImplementationsV7(params, documentManager, options)
    }

    private async resolveImplementationsForStandardLsp (
        params: ImplementationParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<ImplementationsWithStatusResult> {
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        let inheritNestedImports = true
        let missingReleaseEnv = false
        if (this.renameEnvProvider != null) {
            const envInfo = await this.renameEnvProvider.getEnvironmentInfo()
            if (envInfo != null) {
                inheritNestedImports = envInfo.isR2019bOrLater
            } else {
                missingReleaseEnv = true
            }
        }

        const result = await findImplementations(
            params.textDocument.uri,
            params.position,
            {
                fileInfoIndex: this.fileInfoIndex,
                documentManager,
                documentIndexer: this.documentIndexer,
                workspaceIndexer: this.workspaceIndexer,
                pathSynchronizer: this.pathSynchronizer,
                pathResolver: this.pathResolver,
                indexer: this.indexer,
                externalMetadataProvider: this.externalMetadataProvider,
                inheritNestedImports
            }
        )

        if (missingReleaseEnv && result.status === 'complete') {
            return {
                ...result,
                status: 'partial',
                reason: 'Could not determine MATLAB release information from MVM; release-aware import precedence could not be verified as complete.'
            }
        }
        return result
    }

    async handleImplementationRequest (
        params: ImplementationParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Location[]> {
        const result = await this.resolveImplementationsForStandardLsp(params, documentManager)
        if (result.status === 'partial' || result.status === 'unsupported') {
            Logger.warn(
                `textDocument/implementation returned ${result.status} results` +
                (result.reason != null ? `: ${result.reason}` : '')
            )
        }
        return result.locations
    }
}

export default ImplementationProvider
