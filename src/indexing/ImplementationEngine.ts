// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    Location,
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
} from './FileInfoIndex'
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
} from './ClassHierarchyIndex'
import {
    classifyPropertyAttributes,
    MethodBlockAttributes,
    SourceIndex
} from './MatlabSourceRecovery'
import { isStaticMethodTarget, resolveTargetDescriptor } from './CrossFileReferenceEngine'
import { keyReference } from './ReferenceOccurrences'
import {
    classifyClassFolderRelation,
    collectEligibleWorkspaceKeys,
    EligibleWorkspaceFilesResult,
    WorkspaceAnalysisSnapshot
} from './WorkspaceAnalysisSnapshot'
import DocumentIndexer from './DocumentIndexer'
import Indexer from './Indexer'
import WorkspaceIndexer, { WorkspaceIndexState } from './WorkspaceIndexer'
import type { Settings } from '../lifecycle/ConfigurationManager'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import {
    createFileExternalTarget,
    createMetadataExternalTarget,
    ExternalFileTargetKind,
    ExternalTarget
} from '../providers/navigation/ExternalTarget'
import type PathResolver from '../providers/navigation/PathResolver'
import type { RenameEnvironmentProvider } from '../refactoring/MatlabRenameEnvironmentService'
import { RequestType } from './SymbolSearchService'
import {
    canonicalFileKey,
    hasPrivateFolderSegment,
    isPathWithinFolder,
    prepareCanonicalFolderKey,
    toCanonicalFileUri
} from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

interface ImplementationDeclarationSite {
    readonly location: Location
    readonly expectedKinds: ReadonlySet<SymbolKind>
}

type EvaluatedImplementationTarget =
    | {
        readonly kind: 'local'
        readonly declarationLocation: Location
        readonly expectedKinds?: ReadonlySet<SymbolKind>
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalTarget
    }
    | {
        readonly kind: 'unresolved_external_class'
    }
    | {
        readonly kind: 'none'
    }

export type ImplementationLimitation = 'workspace_discovery' | 'release_unavailable' | 'unverified_implementation'

export interface ImplementationDiagnostics {
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[]
    readonly cycles: readonly HierarchyCycleInfo[]
}

export const EMPTY_IMPLEMENTATION_DIAGNOSTICS: ImplementationDiagnostics = {
    failedFiles: [], skippedFiles: [], unresolvedSuperclasses: [], cycles: []
}

export type ImplementationUnsupportedDisposition = 'inapplicable' | 'unsupported'

export type ImplementationEvaluation = {
    readonly target: EvaluatedImplementationTarget
    readonly diagnostics: ImplementationDiagnostics
} & (
    | {
        readonly outcome: 'analyzed'
        readonly sites: readonly ImplementationDeclarationSite[]
        readonly limitations: readonly ImplementationLimitation[]
        readonly discoveryError?: string
        readonly metadataError?: string
        readonly unverifiedReasons: readonly string[]
    }
    | {
        readonly outcome: 'unsupported'
        readonly reason: string
        readonly disposition: ImplementationUnsupportedDisposition
    }
)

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
    readonly classHierarchyIndex?: ClassHierarchyIndex
    readonly workspaceIndexTimeoutMs?: number
    /** Null means release information was unavailable for this request. */
    readonly inheritNestedImports: boolean | null
}

export async function implementationImportPolicy (provider?: RenameEnvironmentProvider): Promise<boolean | null> {
    if (provider == null) return true
    return (await provider.getEnvironmentInfo())?.isR2019bOrLater ?? null
}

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
        readonly disposition?: ImplementationUnsupportedDisposition
        readonly declarationLocation?: Location
        readonly expectedKinds?: ReadonlySet<SymbolKind>
        readonly qualifiedName?: string
        readonly externalKind?: ExternalFileTargetKind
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
    const folders = workspaceIndexer.getWorkspaceFolderUris()
    return folders.length > 0
        ? folders.some(folder => isPathWithinFolder(canonicalUri, folder))
        : workspaceIndexer.isUriEligibleForWorkspace(canonicalUri, config)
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

function declarationSites (
    locations: readonly Location[],
    expectedKinds: ReadonlySet<SymbolKind>
): ImplementationDeclarationSite[] {
    const seen = new Set<string>()
    const unique: Array<{ key: string, location: Location }> = []
    for (const loc of locations) {
        const reference = keyReference(loc)
        if (seen.has(reference.key)) continue
        seen.add(reference.key)
        unique.push({ key: reference.fileKey, location: reference.location })
    }

    unique.sort((a, b) => {
        if (a.key !== b.key) return a.key < b.key ? -1 : 1
        const left = a.location.range.start
        const right = b.location.range.start
        return left.line !== right.line ? left.line - right.line : left.character - right.character
    })
    return unique.map(({ location }) => ({ location, expectedKinds }))
}

function getEnclosingFunctionScopeAt (
    codeInfo: MatlabCodeInfo,
    position: Position
): MatlabFunctionScopeInfo | null {
    let best: MatlabFunctionScopeInfo | null = null
    let bestSpan = Number.POSITIVE_INFINITY
    const fileKey = canonicalFileKey(codeInfo.uri)

    const visit = (fnScope: MatlabFunctionScopeInfo): void => {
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

    const visitOwnedRoot = (fnScope: MatlabFunctionScopeInfo): void => {
        let root = fnScope.parentScope
        while ('parentScope' in root) {
            root = root.parentScope
        }
        if (canonicalFileKey(root.codeInfo.uri) === fileKey) {
            visit(fnScope)
        }
    }

    const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
    if (classdef != null && codeInfo.globalScopeInfo.classScope != null) {
        for (const method of codeInfo.globalScopeInfo.classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null && method.functionScopeInfo.parentScope === classdef) {
                visitOwnedRoot(method.functionScopeInfo)
            }
        }
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            visitOwnedRoot(fn.functionScopeInfo)
        }
    }
    return best
}

async function resolveBaseClassRefTarget (
    baseName: string,
    contextUri: string,
    deps: ImplementationDependencies,
    config: Settings,
    pathEpoch: number
): Promise<ResolvedImplementationTarget> {
    const originSubclass = getSubclassContextInfo(contextUri, deps)
    const pathRes = await deps.pathResolver.resolvePath(baseName, contextUri, '')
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
                isInPrivateFolder: hasPrivateFolderSegment(classUri),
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
        const inPrivate = hasPrivateFolderSegment(classUri)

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
                        disposition: 'inapplicable',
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
                    disposition: 'inapplicable',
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
                disposition: 'inapplicable',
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
                isInPrivateFolder: hasPrivateFolderSegment(classDefUri)
            }
        }
        return {
            kind: 'unsupported',
            disposition: 'inapplicable',
            reason: 'find_implementations is only supported for MATLAB classes, methods, and Abstract properties (not standalone, local, or nested functions).',
            declarationLocation: fnLoc,
            expectedKinds: FUNCTION_EXPECTED_KINDS,
            qualifiedName: codeInfo.package.length > 0 ? `${codeInfo.package}.${fnName}` : fnName,
            externalKind: 'function'
        }
    }

    // 3. Usage site resolution via resolveTargetDescriptor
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
        inheritNestedImports: deps.inheritNestedImports ?? true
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
                isInPrivateFolder: hasPrivateFolderSegment(classUri)
            }
        }
    }

    if (isStaticMethodTarget(target)) {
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
                isInPrivateFolder: hasPrivateFolderSegment(classUri)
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
                        isInPrivateFolder: hasPrivateFolderSegment(classUri)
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
                        isInPrivateFolder: hasPrivateFolderSegment(classUri)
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
            disposition: 'inapplicable',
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
            disposition: 'inapplicable',
            reason: `find_implementations is not supported for file-local symbol (${target.localSubtype}).`,
            ...(declLoc != null ? { declarationLocation: Location.create(toCanonicalFileUri(declLoc.uri), declLoc.range), expectedKinds: FUNCTION_EXPECTED_KINDS } : {})
        }
    }

    return {
        kind: 'unsupported',
        reason: 'No MATLAB class, method, or Abstract property found at the requested position.'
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
        : deps.fileInfoIndex.getEntriesWithinFolder(prepareCanonicalFolderKey(classDefFolder), false)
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
    externalFallback?: ExternalTarget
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
                externalTarget: externalFallback.origin === 'file'
                    ? externalFallback
                    : (externalFallback.origin === 'metadata'
                            ? createFileExternalTarget(externalFallback.qualifiedName, externalFallback.kind, canonicalDeclUri)
                            : externalFallback)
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

type WorkspaceEvidence = Pick<EligibleWorkspaceFilesResult, 'failedFiles' | 'skippedFiles' | 'discoveryError'>
type ClassMemberTarget = Extract<ResolvedImplementationTarget, { classKey: string }>
type MethodAttributes = Pick<MethodBlockAttributes, 'accessLevel' | 'isSealed' | 'isStrictlyPrivateAccess' | 'isStatic' | 'isAbstract'>

function unsupported (
    target: EvaluatedImplementationTarget,
    reason: string,
    disposition: ImplementationUnsupportedDisposition = 'unsupported'
): ImplementationEvaluation {
    return { outcome: 'unsupported', target, reason, disposition, diagnostics: EMPTY_IMPLEMENTATION_DIAGNOSTICS }
}

/** Bind findings to a single selection and retain all independent limitations. */
class ImplementationSelection {
    constructor (
        readonly target: EvaluatedImplementationTarget,
        private readonly expectedKinds: ReadonlySet<SymbolKind>,
        private readonly releaseUnavailable: boolean
    ) {}

    analyzed (
        locations: readonly Location[],
        cycles: readonly HierarchyCycleInfo[],
        workspace: WorkspaceEvidence = EMPTY_IMPLEMENTATION_DIAGNOSTICS,
        unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[] = [],
        unverifiedReasons: readonly string[] = [],
        metadataError?: string
    ): ImplementationEvaluation {
        const { failedFiles, skippedFiles, discoveryError } = workspace
        const limitations: ImplementationLimitation[] = []
        if (this.releaseUnavailable) limitations.push('release_unavailable')
        if (unverifiedReasons.length > 0) limitations.push('unverified_implementation')
        if (discoveryError != null) limitations.push('workspace_discovery')
        return {
            outcome: 'analyzed',
            target: this.target,
            sites: declarationSites(locations, this.expectedKinds),
            diagnostics: { failedFiles, skippedFiles, unresolvedSuperclasses, cycles },
            limitations,
            discoveryError,
            unverifiedReasons,
            metadataError
        }
    }

    unresolved (workspace: WorkspaceEvidence, issue: UnresolvedSuperclassInfo, metadataError?: string): ImplementationEvaluation {
        return this.analyzed([], [], workspace, [issue], [], metadataError)
    }
}

function evaluateClass (
    selection: ImplementationSelection,
    key: string,
    sealed: boolean,
    hierarchy: ClassHierarchyIndex,
    workspace: WorkspaceEvidence
): ImplementationEvaluation {
    const { subclasses, cycles, unknownReasons } = hierarchy.getTransitiveSubclasses(key)
    if (sealed) return selection.analyzed([], cycles)
    return selection.analyzed(
        subclasses.map(sub => Location.create(sub.defUri, sub.classdefInfo.declarationNameId.range)),
        cycles,
        workspace,
        hierarchy.getDependentUnresolvedSuperclasses(key, new Set(subclasses.map(sub => sub.canonicalKey))),
        unknownReasons
    )
}

function externalMethodAttributes (
    metadata: ExternalClassMetadata,
    methodName: string,
    methodInfo: MatlabFunctionInfo
): MethodAttributes {
    const method = metadata.methods.find(m => m.name === methodName)
    const isAbstract = method?.isAbstract === true || metadata.abstractMethods.includes(methodName)
    return {
        isAbstract,
        accessLevel: method?.access ?? (isAbstract ? 'public' : 'unknown'),
        isSealed: method?.isSealed ?? (isAbstract ? false : 'unknown'),
        isStrictlyPrivateAccess: method?.access === 'private',
        isStatic: method?.isStatic ?? methodInfo.isStaticMethod
    }
}

interface ImplementationOwner {
    readonly key: string
    readonly name: string
    readonly sealed: boolean
    readonly classDefFolder?: string
}

function evaluateMethod (
    selection: ImplementationSelection,
    owner: ImplementationOwner,
    target: Extract<ResolvedImplementationTarget, { kind: 'method' }>,
    attrs: MethodAttributes,
    hierarchy: ClassHierarchyIndex,
    workspace: WorkspaceEvidence,
    deps: ImplementationDependencies
): ImplementationEvaluation {
    const { methodInfo, methodName } = target
    const locations: Location[] = []
    const reasons: string[] = []
    const qualifiedName = `${owner.name}.${methodName}`
    const hasPrototype = target.isPrototype && attrs.isAbstract !== true
    if (hasPrototype) {
        const concrete = getConcreteMethodDeclarationLocation(methodInfo)
        if (concrete != null) {
            locations.push(concrete)
        } else {
            reasons.push(`Missing indexed concrete implementation file for non-abstract prototype "${qualifiedName}".`)
        }
    }

    // A sealed or private method can still have a separate concrete declaration.
    const noOverrides = attrs.isSealed === true || attrs.isStrictlyPrivateAccess === true
    if (noOverrides || owner.sealed) {
        const cycles = noOverrides
            ? hierarchy.detectRawCyclesFromRoot(owner.key)
            : hierarchy.getTransitiveSubclasses(owner.key).cycles
        if (!hasPrototype) return selection.analyzed(locations, cycles)
        if (attrs.isAbstract === 'unknown') {
            reasons.push(`Method "${qualifiedName}" has undetermined Abstract attribute.`)
        }
        const { folderFailed, folderSkipped } = collectClassFolderSiblingDiagnostics(
            owner.classDefFolder, workspace.failedFiles, workspace.skippedFiles, deps
        )
        return selection.analyzed(locations, cycles, {
            failedFiles: folderFailed, skippedFiles: folderSkipped, discoveryError: workspace.discoveryError
        }, [], reasons)
    }

    for (const [name, value] of Object.entries({
        Abstract: attrs.isAbstract, Sealed: attrs.isSealed, Static: attrs.isStatic, Access: attrs.accessLevel
    })) {
        if (value === 'unknown') reasons.push(`Method "${qualifiedName}" has undetermined ${name} attribute.`)
    }
    const scan = collectSubclassMethodOverrides(owner.key, owner.name, attrs, methodName, hierarchy, reasons)
    locations.push(...scan.locations)
    return selection.analyzed(
        locations, scan.cycles, workspace,
        hierarchy.getDependentUnresolvedSuperclasses(owner.key, scan.reachableKeys), reasons
    )
}

function evaluateProperty (
    selection: ImplementationSelection,
    owner: ImplementationOwner,
    propName: string,
    isAbstract: boolean | 'unknown',
    hierarchy: ClassHierarchyIndex,
    workspace: WorkspaceEvidence
): ImplementationEvaluation {
    if (isAbstract === false) {
        return unsupported(selection.target,
            `find_implementations is only supported for Abstract properties; "${owner.name}.${propName}" is concrete.`,
            'inapplicable')
    }
    const extraReasons: string[] = []
    if (isAbstract === 'unknown') {
        extraReasons.push(`Property "${owner.name}.${propName}" has undetermined Abstract attribute.`)
    }
    const subResult = hierarchy.getTransitiveSubclasses(owner.key)
    if (owner.sealed) {
        return selection.analyzed([], subResult.cycles, EMPTY_IMPLEMENTATION_DIAGNOSTICS, [], extraReasons)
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

    return selection.analyzed(
        locations, subResult.cycles, workspace,
        hierarchy.getDependentUnresolvedSuperclasses(owner.key, reachableKeys), extraReasons
    )
}

function selectMember (
    target: ClassMemberTarget,
    ownerName: string,
    deps: ImplementationDependencies,
    config: Settings
): ImplementationSelection {
    const kind = target.kind === 'workspace_class' ? 'class' : target.kind
    const kinds = kind === 'class' ? CLASS_EXPECTED_KINDS : kind === 'method' ? METHOD_EXPECTED_KINDS : PROPERTY_EXPECTED_KINDS
    const name = target.kind === 'workspace_class'
        ? ownerName
        : `${ownerName}.${target.kind === 'method' ? target.methodName : target.propName}`
    const uri = target.declarationLocation?.uri ?? target.classUri
    const evaluated: EvaluatedImplementationTarget = target.declarationLocation != null &&
        isUriInConfiguredWorkspace(uri, deps.workspaceIndexer, config)
        ? { kind: 'local', declarationLocation: target.declarationLocation, expectedKinds: kinds }
        : { kind: 'external', externalTarget: createFileExternalTarget(name, kind, uri) }
    return new ImplementationSelection(evaluated, kinds, deps.inheritNestedImports === null)
}

/**
 * Pure single-attempt MATLAB OOP implementation evaluation over an already-prepared
 * workspace analysis snapshot and optional tracked read view.
 *
 * Performs zero internal snapshot checks and zero internal retry loops; callers own
 * final consistency verification and retry budgeting.
 */
export async function evaluateImplementations (
    canonicalUri: string,
    position: Position,
    wsState: WorkspaceIndexState,
    config: Settings,
    pathEpoch: number,
    snapshot: WorkspaceAnalysisSnapshot,
    deps: ImplementationDependencies
): Promise<ImplementationEvaluation> {
    const target = await resolveImplementationTarget(canonicalUri, position, deps, config, pathEpoch)

    if (target.kind === 'constructor') {
        const evaluatedTarget = buildEvaluatedDeclarationTarget(
            target.declarationLocation,
            target.expectedKinds ?? METHOD_EXPECTED_KINDS,
            deps.workspaceIndexer,
            config,
            target.qualifiedName != null
                ? (target.classUri != null
                        ? createFileExternalTarget(target.qualifiedName, 'method', target.classUri)
                        : createMetadataExternalTarget(target.qualifiedName, 'method'))
                : undefined
        )
        return new ImplementationSelection(evaluatedTarget, METHOD_EXPECTED_KINDS, deps.inheritNestedImports === null).analyzed([], [])
    }

    if (target.kind === 'unsupported') {
        const externalFallback: ExternalTarget | undefined = target.qualifiedName != null
            ? (target.declarationLocation != null
                    ? createFileExternalTarget(target.qualifiedName, target.externalKind ?? 'unknown', target.declarationLocation.uri)
                    : (target.externalKind === 'class' || target.externalKind === 'method' || target.externalKind === 'property'
                            ? createMetadataExternalTarget(target.qualifiedName, target.externalKind)
                            : undefined))
            : undefined
        const evaluatedTarget = buildEvaluatedDeclarationTarget(
            target.declarationLocation,
            target.expectedKinds,
            deps.workspaceIndexer,
            config,
            externalFallback
        )
        return unsupported(evaluatedTarget, target.reason, target.disposition ?? 'unsupported')
    }

    if (target.kind === 'external_class' || target.kind === 'external_class_error') {
        const workspace = collectEligibleWorkspaceKeys(wsState, config, deps)
        if (target.kind === 'external_class_error') {
            const selection = new ImplementationSelection(
                { kind: 'unresolved_external_class' }, CLASS_EXPECTED_KINDS, deps.inheritNestedImports === null
            )
            return selection.unresolved(workspace, {
                subclassUri: target.subclassUri,
                subclassName: target.subclassName,
                superclassName: target.qualifiedName,
                cause: 'metadata_error'
            }, target.reason)
        }
        const hierarchy = deps.classHierarchyIndex ?? await buildClassHierarchyIndex(deps, snapshot, workspace.keysToIndex)
        const externalTarget = target.uri != null
            ? createFileExternalTarget(target.qualifiedName, 'class', target.uri)
            : createMetadataExternalTarget(target.qualifiedName, 'class')
        const selection = new ImplementationSelection(
            { kind: 'external', externalTarget }, CLASS_EXPECTED_KINDS, deps.inheritNestedImports === null
        )
        const sealed = target.isSealed || hierarchy.getExternalClass(target.qualifiedName)?.metadata?.isSealed === true
        return evaluateClass(selection, externalClassNodeKey(target.qualifiedName), sealed, hierarchy, workspace)
    }

    const entry = readEntryByKey(target.classKey, deps)
    const info = entry?.status === 'ok' ? entry.codeInfo : undefined
    const classdef = info?.globalScopeInfo.classScope?.classdefInfo
    const ownerName = info != null && classdef != null ? formatQualifiedClassName(info, classdef) : target.classUri
    if (target.isInPrivateFolder) {
        return unsupported(
            selectMember(target, ownerName, deps, config).target,
            'find_implementations is not supported for classes or members inside private/ folders.',
            'inapplicable'
        )
    }

    // A concrete property needs no hierarchy traversal.
    if (target.kind === 'property' && info != null && classdef != null) {
        const source = SourceIndex.forUri(info.uri, deps.fileInfoIndex, deps.documentManager, deps.trackedView)
        if (classifyPropertyAttributes(source, classdef, target.prop).isAbstract === false) {
            return unsupported(
                selectMember(target, ownerName, deps, config).target,
                `find_implementations is only supported for Abstract properties; "${ownerName}.${target.propName}" is concrete.`,
                'inapplicable'
            )
        }
    }

    const workspace = collectEligibleWorkspaceKeys(wsState, config, deps)
    const hierarchy = deps.classHierarchyIndex ?? await buildClassHierarchyIndex(deps, snapshot, workspace.keysToIndex)
    const node = hierarchy.getWorkspaceClass(target.classKey)
    if (node != null) {
        const selection = selectMember(target, node.qualifiedName, deps, config)
        const owner = {
            key: node.canonicalKey,
            name: node.qualifiedName,
            sealed: node.attributes.isEffectivelySealed === true,
            classDefFolder: node.classDefFolder
        }
        switch (target.kind) {
            case 'workspace_class':
                return evaluateClass(selection, owner.key, owner.sealed, hierarchy, workspace)
            case 'method':
                return evaluateMethod(
                    selection, owner, target, getWorkspaceMethodAttributes(node, target.methodInfo), hierarchy, workspace, deps
                )
            case 'property':
                return evaluateProperty(
                    selection, owner, target.propName,
                    classifyPropertyAttributes(node.sourceIndex, node.classdefInfo, target.prop).isAbstract, hierarchy, workspace
                )
        }
    }

    const external = await resolveExternalOwnerMetadata(target.classKey, hierarchy, deps, pathEpoch, target.originSubclass)
    if (external.kind === 'unavailable') {
        const subject = target.kind === 'workspace_class' ? 'Target' : 'Owner'
        return unsupported(selectMember(target, ownerName, deps, config).target,
            `${subject} classdef is not present in the indexed workspace.`)
    }
    if (external.kind === 'error') {
        return selectMember(target, external.qualifiedName, deps, config).unresolved(workspace, {
            subclassUri: external.subclassUri,
            subclassName: external.subclassName,
            superclassName: external.qualifiedName,
            cause: 'metadata_error'
        }, external.message)
    }

    const { metadata } = external
    const selection = selectMember(target, metadata.name, deps, config)
    const owner = {
        key: externalClassNodeKey(metadata.name),
        name: metadata.name,
        sealed: metadata.isSealed,
        classDefFolder: info?.classDefFolder
    }
    switch (target.kind) {
        case 'workspace_class':
            return evaluateClass(selection, owner.key, owner.sealed, hierarchy, workspace)
        case 'method':
            return evaluateMethod(
                selection, owner, target, externalMethodAttributes(metadata, target.methodName, target.methodInfo),
                hierarchy, workspace, deps
            )
        case 'property': {
            const property = metadata.properties.find(p => p.name === target.propName)
            const isAbstract = property?.isAbstract ?? metadata.abstractProperties.includes(target.propName)
            return evaluateProperty(selection, owner, target.propName, isAbstract, hierarchy, workspace)
        }
    }
}
