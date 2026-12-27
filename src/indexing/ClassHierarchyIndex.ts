// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, Position, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    NamedRange,
    TrackedFileInfoView
} from './FileInfoIndex'
import {
    AccessAttributeValue,
    ClassdefAttributes,
    classifyMethodAttributes,
    classifyPropertyAttributes,
    MethodBlockAttributes,
    parseClassdefAttributes,
    parseEventDeclarations,
    PropertyBlockAttributes,
    SourceIndex
} from './MatlabSourceRecovery'
import { WorkspaceAnalysisSnapshot } from './WorkspaceAnalysisSnapshot'
import PathResolver from '../providers/navigation/PathResolver'
import { prefetchExpressions, PathResolverLike } from './ExpressionFileResolver'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import MVM from '../mvm/impl/MVM'
import parse from '../mvm/MdaParser'
import Logger from '../logging/Logger'
import { canonicalFileKey, hasPrivateFolderSegment, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

export interface ExternalMethodMetadata {
    readonly name: string
    readonly definingClass: string
    readonly isAbstract: boolean
    readonly isSealed: boolean
    readonly isStatic: boolean
    readonly access: AccessAttributeValue
}

export interface ExternalPropertyMetadata {
    readonly name: string
    readonly definingClass: string
    readonly isAbstract: boolean
    readonly isConstant: boolean
    readonly getAccess: AccessAttributeValue
    readonly setAccess: AccessAttributeValue
}

export interface ExternalClassMetadata {
    readonly name: string
    readonly isAbstract: boolean
    readonly isSealed: boolean
    readonly restrictsSubclassing: boolean
    readonly directSuperclasses: readonly string[]
    readonly transitiveSuperclasses: readonly string[]
    readonly abstractMethods: readonly string[]
    readonly abstractProperties: readonly string[]
    readonly methods: readonly ExternalMethodMetadata[]
    readonly properties: readonly ExternalPropertyMetadata[]
    readonly events?: readonly string[]
    readonly enumerations?: readonly string[]
}

export type ExternalClassMetadataResult =
    | { readonly status: 'ok', readonly metadata: ExternalClassMetadata }
    | { readonly status: 'not_found', readonly className: string }
    | { readonly status: 'error', readonly className: string, readonly message: string }

export interface ExternalClassMetadataProvider {
    getMetadata: (className: string, pathEpoch: number) => Promise<ExternalClassMetadataResult>
}

export const UNRESOLVED_SUPERCLASS_CAUSES = [
    'failed_file',
    'not_found',
    'metadata_error',
    'metadata_unavailable'
] as const

export type UnresolvedSuperclassCause = typeof UNRESOLVED_SUPERCLASS_CAUSES[number]

export interface UnresolvedSuperclassInfo {
    readonly subclassUri: string
    readonly subclassName: string
    readonly superclassName: string
    readonly cause: UnresolvedSuperclassCause
}

export interface HierarchyCycleInfo {
    readonly classes: readonly string[]
    readonly uris: readonly string[]
}

export type SubclassEdgeLegality = 'legal' | 'illegal_sealed' | 'illegal_not_allowed' | 'unknown'

export interface ClassInheritanceEdge {
    readonly childKey: string
    readonly parentKey: string
    readonly rawBaseName: string
    readonly legality: SubclassEdgeLegality
    readonly reason?: string
}

export interface WorkspaceClassNode {
    readonly kind: 'workspace'
    readonly canonicalKey: string
    readonly defUri: string
    readonly classDefFolder?: string
    readonly name: string
    readonly packageName: string
    readonly qualifiedName: string
    readonly isInPrivateFolder: boolean
    readonly codeInfo: MatlabCodeInfo
    readonly classInfo: MatlabClassInfo
    readonly classdefInfo: MatlabClassdefInfo
    readonly sourceIndex: SourceIndex | null
    readonly attributes: ClassdefAttributes
    readonly events: readonly NamedRange[]
    readonly directBaseNames: readonly string[]
}

export interface ExternalClassNode {
    readonly kind: 'external'
    readonly canonicalKey: string
    readonly qualifiedName: string
    readonly metadata: ExternalClassMetadata | null
}

export type ClassHierarchyNode = WorkspaceClassNode | ExternalClassNode

export interface TransitiveSubclassesResult {
    readonly subclasses: readonly WorkspaceClassNode[]
    readonly cycles: readonly HierarchyCycleInfo[]
    readonly hasUnknownEdgeLegality: boolean
    readonly unknownReasons: readonly string[]
    readonly ancestorsBelowRootBySubclass: ReadonlyMap<string, ReadonlySet<string>>
    readonly ancestorKeysBelowRootBySubclass: ReadonlyMap<string, ReadonlySet<string>>
}

interface TrackedUnresolvedSuperclass {
    readonly info: UnresolvedSuperclassInfo
    readonly subclassKey: string
}

export interface ClassHierarchyDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly trackedView?: TrackedFileInfoView
    readonly documentManager: TextDocuments<TextDocument>
    readonly pathResolver: PathResolverLike
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
}

export function externalClassNodeKey (qualifiedName: string): string {
    return `external:${qualifiedName}`
}

function parseStrictBoolean (raw: unknown): boolean | null {
    if (typeof raw === 'boolean') {
        return raw
    }
    if (raw === 0 || raw === 1) {
        return raw === 1
    }
    return null
}

function parseStrictStringArray (raw: unknown): string[] | null {
    if (!Array.isArray(raw)) {
        return null
    }
    const result: string[] = []
    for (const item of raw) {
        if (typeof item !== 'string' || item.length === 0) {
            return null
        }
        result.push(item)
    }
    return result
}

function parseRawAccessKindStrict (kindRaw: unknown, allowedRaw: unknown): AccessAttributeValue | null {
    if (typeof kindRaw !== 'string') {
        return null
    }
    const kind = kindRaw.toLowerCase()
    if (kind === 'public' || kind === 'protected' || kind === 'private' || kind === 'unknown') {
        return kind
    }
    if (kind === 'access_list') {
        const allowedClasses = parseStrictStringArray(allowedRaw)
        if (allowedClasses == null) {
            return null
        }
        if (allowedClasses.length === 0) {
            return 'private'
        }
        return { kind: 'access_list', allowedClasses }
    }
    return null
}

function parseRawExternalMetadata (rawObj: unknown, requestedName: string): ExternalClassMetadataResult {
    const unwrapped = Array.isArray(rawObj) && rawObj.length === 1 ? rawObj[0] : rawObj
    if (unwrapped == null || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) {
        return {
            status: 'error',
            className: requestedName,
            message: 'Malformed external class metadata payload.'
        }
    }
    const rec = unwrapped as Record<string, unknown>
    const status = typeof rec.status === 'string' ? rec.status : 'error'
    if (status === 'not_found') {
        return { status: 'not_found', className: requestedName }
    }
    if (status !== 'ok') {
        const msg = typeof rec.errorInfo === 'string' && rec.errorInfo.length > 0
            ? rec.errorInfo
            : `Failed to inspect external class "${requestedName}".`
        return { status: 'error', className: requestedName, message: msg }
    }

    if (typeof rec.name !== 'string' || rec.name.length === 0) {
        return {
            status: 'error',
            className: requestedName,
            message: `Malformed external class metadata for "${requestedName}": missing name.`
        }
    }
    const name = rec.name
    const isAbstract = parseStrictBoolean(rec.isAbstract)
    const isSealed = parseStrictBoolean(rec.isSealed)
    const restrictsSubclassing = parseStrictBoolean(rec.restrictsSubclassing)
    const directSuperclasses = parseStrictStringArray(rec.directSuperclasses)
    const transitiveSuperclasses = parseStrictStringArray(rec.transitiveSuperclasses)
    const abstractMethods = parseStrictStringArray(rec.abstractMethods)
    const abstractProperties = parseStrictStringArray(rec.abstractProperties)

    if (
        isAbstract == null ||
        isSealed == null ||
        restrictsSubclassing == null ||
        directSuperclasses == null ||
        transitiveSuperclasses == null ||
        abstractMethods == null ||
        abstractProperties == null ||
        !Array.isArray(rec.methods) ||
        !Array.isArray(rec.properties)
    ) {
        return {
            status: 'error',
            className: requestedName,
            message: `Malformed external class metadata payload for "${requestedName}".`
        }
    }

    const methods: ExternalMethodMetadata[] = []
    for (const item of rec.methods) {
        if (item == null || typeof item !== 'object' || Array.isArray(item)) {
            return {
                status: 'error',
                className: requestedName,
                message: `Malformed method metadata entry for external class "${requestedName}".`
            }
        }
        const m = item as Record<string, unknown>
        const mIsAbstract = parseStrictBoolean(m.isAbstract)
        const mIsSealed = parseStrictBoolean(m.isSealed)
        const mIsStatic = parseStrictBoolean(m.isStatic)
        const mAccess = parseRawAccessKindStrict(m.accessKind, m.allowedClasses)
        if (
            typeof m.name !== 'string' ||
            m.name.length === 0 ||
            typeof m.definingClass !== 'string' ||
            mIsAbstract == null ||
            mIsSealed == null ||
            mIsStatic == null ||
            mAccess == null
        ) {
            return {
                status: 'error',
                className: requestedName,
                message: `Malformed method metadata fields for external class "${requestedName}".`
            }
        }
        methods.push({
            name: m.name,
            definingClass: m.definingClass.length > 0 ? m.definingClass : name,
            isAbstract: mIsAbstract,
            isSealed: mIsSealed,
            isStatic: mIsStatic,
            access: mAccess
        })
    }

    const properties: ExternalPropertyMetadata[] = []
    for (const item of rec.properties) {
        if (item == null || typeof item !== 'object' || Array.isArray(item)) {
            return {
                status: 'error',
                className: requestedName,
                message: `Malformed property metadata entry for external class "${requestedName}".`
            }
        }
        const p = item as Record<string, unknown>
        const pIsAbstract = parseStrictBoolean(p.isAbstract)
        const pIsConstant = parseStrictBoolean(p.isConstant)
        const pGetAccess = parseRawAccessKindStrict(p.getAccessKind, p.getAllowedClasses)
        const pSetAccess = parseRawAccessKindStrict(p.setAccessKind, p.setAllowedClasses)
        if (
            typeof p.name !== 'string' ||
            p.name.length === 0 ||
            typeof p.definingClass !== 'string' ||
            pIsAbstract == null ||
            pIsConstant == null ||
            pGetAccess == null ||
            pSetAccess == null
        ) {
            return {
                status: 'error',
                className: requestedName,
                message: `Malformed property metadata fields for external class "${requestedName}".`
            }
        }
        properties.push({
            name: p.name,
            definingClass: p.definingClass.length > 0 ? p.definingClass : name,
            isAbstract: pIsAbstract,
            isConstant: pIsConstant,
            getAccess: pGetAccess,
            setAccess: pSetAccess
        })
    }

    const events = rec.events == null ? [] : parseStrictStringArray(rec.events)
    const enumerations = rec.enumerations == null ? [] : parseStrictStringArray(rec.enumerations)
    if (events == null || enumerations == null) {
        return {
            status: 'error',
            className: requestedName,
            message: `Malformed external class events/enumerations payload for "${requestedName}".`
        }
    }

    return {
        status: 'ok',
        metadata: {
            name,
            isAbstract,
            isSealed,
            restrictsSubclassing,
            directSuperclasses,
            transitiveSuperclasses,
            abstractMethods,
            abstractProperties,
            methods,
            properties,
            events,
            enumerations
        }
    }
}

/**
 * Serialized, pathEpoch-cached external class metadata provider backed by
 * `matlabls.handlers.navigation.getExternalClassMetadata`.
 */
export class MvmExternalClassMetadataProvider implements ExternalClassMetadataProvider {
    private cachedPathEpoch = -1
    private cachedResolverEpoch = -1
    private readonly cache = new Map<string, ExternalClassMetadataResult>()

    constructor (
        private readonly mvm: MVM,
        private readonly pathSynchronizer?: PathSynchronizer,
        private readonly pathResolver?: PathResolver
    ) {}

    invalidateCache (): void {
        this.cache.clear()
        this.cachedPathEpoch = -1
        this.cachedResolverEpoch = -1
    }

    async getMetadata (className: string, pathEpoch: number): Promise<ExternalClassMetadataResult> {
        const resolverEpoch = this.pathResolver?.getCacheEpoch() ?? 0
        if (this.cachedPathEpoch !== pathEpoch || this.cachedResolverEpoch !== resolverEpoch) {
            this.cache.clear()
            this.cachedPathEpoch = pathEpoch
            this.cachedResolverEpoch = resolverEpoch
        }

        const cached = this.cache.get(className)
        if (cached != null) {
            return cached
        }

        if (!this.mvm.isReady()) {
            return {
                status: 'error',
                className,
                message: 'MATLAB MVM is not ready.'
            }
        }

        const executeQuery = async (): Promise<ExternalClassMetadataResult> => {
            try {
                const response = await this.mvm.feval(
                    'matlabls.handlers.navigation.getExternalClassMetadata',
                    1,
                    [className]
                )
                if (response == null || 'error' in response) {
                    const message = response?.error?.msg != null
                        ? String(response.error.msg)
                        : `Unknown MVM error while inspecting external class "${className}".`
                    Logger.error(message)
                    return { status: 'error', className, message }
                }
                const parsed = parse(response.result?.[0])
                return parseRawExternalMetadata(parsed, className)
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err)
                Logger.error(`Error inspecting external class "${className}": ${message}`)
                return { status: 'error', className, message }
            }
        }

        const result = this.pathSynchronizer != null
            ? await this.pathSynchronizer.runSerializedPathOp(executeQuery)
            : await executeQuery()

        const currentResolverEpoch = this.pathResolver?.getCacheEpoch() ?? 0
        const currentPathEpoch = this.pathSynchronizer?.getPathEpoch() ?? pathEpoch
        if (
            result.status !== 'error' &&
            currentPathEpoch === pathEpoch &&
            currentResolverEpoch === resolverEpoch &&
            this.cachedPathEpoch === pathEpoch &&
            this.cachedResolverEpoch === resolverEpoch
        ) {
            this.cache.set(className, result)
        }

        return result
    }
}

function evaluateWorkspaceSubclassEdgeLegality (
    child: WorkspaceClassNode,
    parent: WorkspaceClassNode
): { legality: SubclassEdgeLegality, reason?: string } {
    if (parent.attributes.isEffectivelySealed === true) {
        return {
            legality: 'illegal_sealed',
            reason: `Superclass "${parent.qualifiedName}" is Sealed or defines AllowedSubclasses = {}.`
        }
    }
    if (parent.attributes.isEffectivelySealed === 'unknown') {
        return {
            legality: 'unknown',
            reason: `Superclass "${parent.qualifiedName}" has undetermined Sealed/AllowedSubclasses attributes.`
        }
    }
    if (parent.attributes.allowedSubclasses !== 'unrestricted') {
        if (parent.attributes.allowedSubclasses === 'none') {
            return {
                legality: 'illegal_sealed',
                reason: `Superclass "${parent.qualifiedName}" defines AllowedSubclasses = {}.`
            }
        }
        if (parent.attributes.allowedSubclasses === 'unknown') {
            return {
                legality: 'unknown',
                reason: `Superclass "${parent.qualifiedName}" has undetermined AllowedSubclasses attribute.`
            }
        }
        const allowed = parent.attributes.allowedSubclasses.allowedClasses
        if (!allowed.includes(child.qualifiedName)) {
            return {
                legality: 'illegal_not_allowed',
                reason: `Subclass "${child.qualifiedName}" is not listed in AllowedSubclasses of "${parent.qualifiedName}".`
            }
        }
    }
    return { legality: 'legal' }
}

/**
 * Computes full `MethodBlockAttributes` for a method on a workspace class node.
 * Unprototyped external `@Class/method.m` methods default to public, concrete, non-sealed.
 */
export function getWorkspaceMethodAttributes (
    classNode: WorkspaceClassNode,
    methodInfo: MatlabFunctionInfo
): MethodBlockAttributes {
    const classdefKey = classNode.canonicalKey
    let memberPos: Position | null = null
    if (
        methodInfo.prototypeDeclaration != null &&
        canonicalFileKey(methodInfo.prototypeDeclaration.uri) === classdefKey
    ) {
        memberPos = methodInfo.prototypeDeclaration.declarationNameId.range.start
    } else if (
        methodInfo.functionScopeInfo != null &&
        methodInfo.functionScopeInfo.parentScope === classNode.classdefInfo
    ) {
        memberPos = methodInfo.functionScopeInfo.declarationNameId.range.start
    }

    if (memberPos != null) {
        const parsed = classifyMethodAttributes(classNode.sourceIndex, classNode.classdefInfo, memberPos)
        if (parsed != null) {
            return parsed
        }
        // Unable to locate enclosing methods block or missing source -> fail closed (`'unknown'`)
        return {
            blockRange: classNode.classdefInfo.range,
            accessLevel: 'unknown',
            isStrictlyPrivateAccess: 'unknown',
            isAbstract: 'unknown',
            isSealed: 'unknown',
            isStatic: methodInfo.isStaticMethod,
            isTest: 'unknown',
            isTestMethodSetup: 'unknown',
            isTestClassSetup: 'unknown',
            isTestMethodTeardown: 'unknown',
            isTestClassTeardown: 'unknown',
            isTestParameterDefinition: 'unknown'
        }
    }

    // Unprototyped external `@Class/method.m` defaults to public, non-abstract, non-sealed
    return {
        blockRange: classNode.classdefInfo.range,
        accessLevel: 'public',
        isStrictlyPrivateAccess: false,
        isAbstract: false,
        isSealed: false,
        isStatic: methodInfo.isStaticMethod,
        isTest: false,
        isTestMethodSetup: false,
        isTestClassSetup: false,
        isTestMethodTeardown: false,
        isTestClassTeardown: false,
        isTestParameterDefinition: false
    }
}

/**
 * Returns the concrete declaration `Location` of a workspace class method
 * (inline `function` in `Class.m` or external `function` in `@Class/method.m`),
 * or `null` if the method is prototype-only (e.g., `methods (Abstract)`).
 */
export function getConcreteMethodDeclarationLocation (methodInfo: MatlabFunctionInfo): Location | null {
    const fnScope = methodInfo.functionScopeInfo
    if (fnScope == null) {
        return null
    }
    let cur = fnScope.parentScope
    while ('parentScope' in cur) {
        cur = cur.parentScope
    }
    return Location.create(toCanonicalFileUri(cur.codeInfo.uri), fnScope.declarationNameId.range)
}

/**
 * Evaluates whether subclass `subNode` (with `ancestorsBelowBase` containing `subNode.qualifiedName`
 * and every legal intermediate class name strictly below `baseClass`) is legally permitted to
 * override a method declared on `baseClass` with `baseMethodAttrs`.
 */
export function evaluateMethodOverrideLegality (
    baseMethodAttrs: Pick<MethodBlockAttributes, 'accessLevel' | 'isSealed' | 'isStrictlyPrivateAccess'>,
    ancestorsBelowBase: ReadonlySet<string>,
    definingClassQualifiedName?: string
): 'legal' | 'illegal' | 'unknown' {
    if (baseMethodAttrs.isSealed === true || baseMethodAttrs.isStrictlyPrivateAccess === true) {
        return 'illegal'
    }
    if (baseMethodAttrs.isSealed === 'unknown' || baseMethodAttrs.accessLevel === 'unknown') {
        return 'unknown'
    }
    if (baseMethodAttrs.accessLevel === 'public' || baseMethodAttrs.accessLevel === 'protected') {
        return 'legal'
    }
    if (baseMethodAttrs.accessLevel === 'private') {
        return 'illegal'
    }
    // Access = {?Friend1, ?Friend2}:
    // Per MathWorks docs & live R2026b verification, specifying the defining class itself in an
    // access list (`Access = {?DefiningClass}`) grants access to that class and all its subclasses.
    // Otherwise a subclass may override iff it or one of its superclasses below the defining class
    // is granted access (`MATLAB:class:MethodOverrideWithoutAccess`).
    if (
        definingClassQualifiedName != null &&
        baseMethodAttrs.accessLevel.allowedClasses.includes(definingClassQualifiedName)
    ) {
        return 'legal'
    }
    for (const allowed of baseMethodAttrs.accessLevel.allowedClasses) {
        if (ancestorsBelowBase.has(allowed)) {
            return 'legal'
        }
    }
    return 'illegal'
}

/**
 * Immutable MATLAB OOP class hierarchy graph built over a Wave 3.1 `WorkspaceAnalysisSnapshot`.
 *
 * - Direct superclasses resolve via `PathResolver` with NO import expansion and NO implicit
 *   same-package fallback (matching MathWorks `classdef` rules).
 * - External superclasses (e.g., `matlab.unittest.TestCase`, `handle`, or external intermediaries)
 *   are inspected via serialized MVM metadata cached per `pathEpoch`.
 * - Maintains forward & reverse graphs, diamond-safe transitive subclass traversal, cycle
 *   detection, `AllowedSubclasses` / `Sealed` legality, and `Access = {?Friend}` override checks.
 */
export class ClassHierarchyIndex {
    constructor (
        readonly snapshot: WorkspaceAnalysisSnapshot,
        private readonly workspaceClassesByKey: ReadonlyMap<string, WorkspaceClassNode>,
        private readonly workspaceClassesByQualifiedName: ReadonlyMap<string, WorkspaceClassNode[]>,
        private readonly externalClassesByKey: ReadonlyMap<string, ExternalClassNode>,
        private readonly forwardEdgesByChild: ReadonlyMap<string, readonly ClassInheritanceEdge[]>,
        private readonly reverseEdgesByParent: ReadonlyMap<string, readonly ClassInheritanceEdge[]>,
        private readonly trackedUnresolvedSuperclasses: readonly TrackedUnresolvedSuperclass[]
    ) {}

    getWorkspaceClass (canonicalKey: string): WorkspaceClassNode | undefined {
        return this.workspaceClassesByKey.get(canonicalKey)
    }

    getWorkspaceClassesByQualifiedName (qualifiedName: string): readonly WorkspaceClassNode[] {
        return this.workspaceClassesByQualifiedName.get(qualifiedName) ?? []
    }

    getExternalClass (qualifiedName: string): ExternalClassNode | undefined {
        return this.externalClassesByKey.get(externalClassNodeKey(qualifiedName))
    }

    getNode (nodeKey: string): ClassHierarchyNode | undefined {
        return this.workspaceClassesByKey.get(nodeKey) ?? this.externalClassesByKey.get(nodeKey)
    }

    getAllWorkspaceClasses (): readonly WorkspaceClassNode[] {
        return Array.from(this.workspaceClassesByKey.values())
    }

    getDirectParentEdges (childKey: string): readonly ClassInheritanceEdge[] {
        return this.forwardEdgesByChild.get(childKey) ?? []
    }

    getDirectChildEdges (parentKey: string): readonly ClassInheritanceEdge[] {
        return this.reverseEdgesByParent.get(parentKey) ?? []
    }

    /**
     * Returns all legal direct workspace superclasses of `childKey`, sorted deterministically
     * by `(qualifiedName, defUri)`. Excludes illegal `Sealed` / `AllowedSubclasses` edges and
     * non-workspace external classes.
     */
    getLegalDirectSuperclasses (childKey: string): readonly WorkspaceClassNode[] {
        if (!this.evaluateAllParentEdges(childKey).valid) {
            return []
        }
        const result = new Map<string, WorkspaceClassNode>()
        const edges = this.forwardEdgesByChild.get(childKey) ?? []
        for (const edge of edges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            const parentNode = this.getNode(edge.parentKey)
            if (parentNode?.kind === 'workspace' && parentNode.canonicalKey !== childKey) {
                result.set(parentNode.canonicalKey, parentNode)
            }
        }
        return Array.from(result.values()).sort((a, b) =>
            a.qualifiedName < b.qualifiedName
                ? -1
                : a.qualifiedName > b.qualifiedName
                    ? 1
                    : a.defUri < b.defUri
                        ? -1
                        : a.defUri > b.defUri
                            ? 1
                            : 0
        )
    }

    /**
     * Returns all legal direct workspace subclasses of `parentKey`, sorted deterministically
     * by `(qualifiedName, defUri)`. Respects root `Sealed` / `AllowedSubclasses` attributes
     * and validates all direct parent edges of each candidate child for multiple inheritance.
     */
    getLegalDirectSubclasses (parentKey: string): readonly WorkspaceClassNode[] {
        const rootNode = this.getNode(parentKey)
        if (rootNode?.kind === 'workspace' && rootNode.attributes.isEffectivelySealed === true) {
            return []
        }
        if (rootNode?.kind === 'external' && rootNode.metadata?.isSealed === true) {
            return []
        }
        const result = new Map<string, WorkspaceClassNode>()
        const edges = this.reverseEdgesByParent.get(parentKey) ?? []
        for (const edge of edges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            const childNode = this.getNode(edge.childKey)
            if (childNode?.kind !== 'workspace' || childNode.canonicalKey === parentKey) {
                continue
            }
            if (!this.evaluateAllParentEdges(childNode.canonicalKey).valid) {
                continue
            }
            result.set(childNode.canonicalKey, childNode)
        }
        return Array.from(result.values()).sort((a, b) =>
            a.qualifiedName < b.qualifiedName
                ? -1
                : a.qualifiedName > b.qualifiedName
                    ? 1
                    : a.defUri < b.defUri
                        ? -1
                        : a.defUri > b.defUri
                            ? 1
                            : 0
        )
    }

    getUnresolvedSuperclasses (): readonly UnresolvedSuperclassInfo[] {
        return this.trackedUnresolvedSuperclasses.map(u => u.info)
    }

    /**
     * Returns only the unresolved superclass diagnostics relevant to a query rooted at `rootKey`
     * with reachable subclasses `reachableSubclassKeys`.
     *
     * Always includes external metadata/failed-file errors (which could hide an indirect ancestry
     * link to `rootKey`), unresolved bases on `rootKey` or any reachable subclass (multiple
     * inheritance legality), and unresolved bases whose name matches `rootKey`.
     */
    getDependentUnresolvedSuperclasses (
        rootKey: string,
        reachableSubclassKeys: ReadonlySet<string>
    ): UnresolvedSuperclassInfo[] {
        const rootNode = this.getNode(rootKey)
        const result: UnresolvedSuperclassInfo[] = []
        const seenWireKeys = new Set<string>()
        for (const item of this.trackedUnresolvedSuperclasses) {
            const isGlobalRisk = item.info.cause !== 'not_found'
            const isReachableSubclass = item.subclassKey === rootKey || reachableSubclassKeys.has(item.subclassKey)
            const matchesRootName = rootNode != null && (
                item.info.superclassName === rootNode.qualifiedName ||
                (rootNode.kind === 'workspace' && item.info.superclassName === rootNode.name)
            )
            if (isGlobalRisk || isReachableSubclass || matchesRootName) {
                const wireKey = JSON.stringify([
                    canonicalFileKey(item.info.subclassUri),
                    item.info.subclassName,
                    item.info.superclassName,
                    item.info.cause
                ])
                if (!seenWireKeys.has(wireKey)) {
                    seenWireKeys.add(wireKey)
                    result.push(item.info)
                }
            }
        }
        return result
    }

    /**
     * Evaluates whether `nodeKey` has legal forward edges to ALL of its direct superclasses
     * (multiple inheritance fails if ANY parent edge is illegal, and degrades if ANY is unknown).
     */
    private evaluateAllParentEdges (nodeKey: string): { valid: boolean, unknownReasons: string[] } {
        const fwdEdges = this.forwardEdgesByChild.get(nodeKey) ?? []
        const unknownReasons: string[] = []
        for (const edge of fwdEdges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                return { valid: false, unknownReasons: [] }
            }
            if (edge.legality === 'unknown') {
                const reason = edge.reason ?? `Undetermined inheritance legality for "${edge.rawBaseName}".`
                if (!unknownReasons.includes(reason)) {
                    unknownReasons.push(reason)
                }
            }
        }
        return { valid: true, unknownReasons }
    }

    /**
     * Detects all inheritance cycles reachable from `rootKey` in the raw graph (including
     * `Sealed` self-cycles and cycles behind `illegal_sealed` / `illegal_not_allowed` edges).
     */
    detectRawCyclesFromRoot (rootKey: string): HierarchyCycleInfo[] {
        const cycles: HierarchyCycleInfo[] = []
        const seenSigs = new Set<string>()
        const activeStack: string[] = [rootKey]
        const activeSet = new Set<string>([rootKey])
        const visited = new Set<string>()

        interface RawDfsFrame {
            readonly edges: readonly ClassInheritanceEdge[]
            edgeIdx: number
            readonly pushedKey: string | null
        }

        const frames: RawDfsFrame[] = [{
            edges: this.reverseEdgesByParent.get(rootKey) ?? [],
            edgeIdx: 0,
            pushedKey: null
        }]

        while (frames.length > 0) {
            const frame = frames[frames.length - 1]
            if (frame.edgeIdx >= frame.edges.length) {
                frames.pop()
                if (frame.pushedKey != null) {
                    activeSet.delete(frame.pushedKey)
                    activeStack.pop()
                    visited.add(frame.pushedKey)
                }
                continue
            }
            const edge = frame.edges[frame.edgeIdx++]
            const childKey = edge.childKey
            if (activeSet.has(childKey)) {
                const startIdx = activeStack.indexOf(childKey)
                const cycleKeys = [...activeStack.slice(startIdx), childKey]
                const sig = cycleKeys.join('->')
                if (!seenSigs.has(sig)) {
                    seenSigs.add(sig)
                    const classes = cycleKeys.map(k => this.getNode(k)?.qualifiedName ?? k)
                    const uris = cycleKeys
                        .map(k => {
                            const n = this.getNode(k)
                            return n?.kind === 'workspace' ? n.defUri : ''
                        })
                        .filter(u => u.length > 0)
                    cycles.push({ classes, uris })
                }
                continue
            }
            if (visited.has(childKey)) {
                continue
            }
            activeStack.push(childKey)
            activeSet.add(childKey)
            frames.push({
                edges: this.reverseEdgesByParent.get(childKey) ?? [],
                edgeIdx: 0,
                pushedKey: childKey
            })
        }

        return cycles
    }

    /**
     * Computes the set of qualified class names lying strictly below `ancestorKey` on any legal
     * inheritance path down to `targetKey` (including `targetKey` itself). Used for intervening
     * `Access = {?Friend}` override checks.
     */
    getAncestorsStrictlyBelow (ancestorKey: string, targetKey: string): ReadonlySet<string> {
        const subResult = this.getTransitiveSubclasses(ancestorKey)
        return subResult.ancestorsBelowRootBySubclass.get(targetKey) ?? new Set<string>()
    }

    /**
     * Collects all legal transitive workspace superclass nodes for `classKey`.
     */
    getTransitiveWorkspaceAncestors (classKey: string): WorkspaceClassNode[] {
        const ancestors: WorkspaceClassNode[] = []
        const visited = new Set<string>([classKey])
        const queue: string[] = [classKey]
        while (queue.length > 0) {
            const curKey = queue.shift() as string
            if (!this.evaluateAllParentEdges(curKey).valid) {
                continue
            }
            const edges = this.forwardEdgesByChild.get(curKey) ?? []
            for (const edge of edges) {
                if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                    continue
                }
                if (visited.has(edge.parentKey)) {
                    continue
                }
                visited.add(edge.parentKey)
                queue.push(edge.parentKey)
                const parentNode = this.getNode(edge.parentKey)
                if (parentNode?.kind === 'workspace') {
                    ancestors.push(parentNode)
                }
            }
        }
        return ancestors
    }

    /**
     * Checks whether `classKey` transitively inherits from a class named `ancestorQualifiedName`
     * (across workspace classes and external MVM metadata intermediaries).
     */
    hasTransitiveAncestorByName (classKey: string, ancestorQualifiedName: string): boolean {
        const visited = new Set<string>([classKey])
        const queue: string[] = [classKey]
        while (queue.length > 0) {
            const curKey = queue.shift() as string
            if (!this.evaluateAllParentEdges(curKey).valid) {
                continue
            }
            const edges = this.forwardEdgesByChild.get(curKey) ?? []
            for (const edge of edges) {
                if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                    continue
                }
                const parentNode = this.getNode(edge.parentKey)
                if (parentNode == null) {
                    continue
                }
                if (parentNode.qualifiedName === ancestorQualifiedName) {
                    return true
                }
                if (
                    parentNode.kind === 'external' &&
                    parentNode.metadata?.transitiveSuperclasses.includes(ancestorQualifiedName) === true
                ) {
                    return true
                }
                if (!visited.has(edge.parentKey)) {
                    visited.add(edge.parentKey)
                    queue.push(edge.parentKey)
                }
            }
        }
        return false
    }

    /**
     * Case-insensitive variant of {@link hasTransitiveAncestorByName} for checking built-in
     * primitive/datatype superclass names (e.g. `classdef MyDouble < double`).
     */
    hasTransitiveAncestorByNameCaseInsensitive (classKey: string, ancestorName: string): boolean {
        const targetLower = ancestorName.toLowerCase()
        const visited = new Set<string>([classKey])
        const queue: string[] = [classKey]
        while (queue.length > 0) {
            const curKey = queue.shift() as string
            if (!this.evaluateAllParentEdges(curKey).valid) {
                continue
            }
            const edges = this.forwardEdgesByChild.get(curKey) ?? []
            for (const edge of edges) {
                if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                    continue
                }
                if (edge.rawBaseName.toLowerCase() === targetLower) {
                    return true
                }
                const parentNode = this.getNode(edge.parentKey)
                if (parentNode == null) {
                    continue
                }
                if (parentNode.qualifiedName.toLowerCase() === targetLower) {
                    return true
                }
                if (
                    parentNode.kind === 'external' &&
                    parentNode.metadata?.transitiveSuperclasses.some(sup => sup.toLowerCase() === targetLower) === true
                ) {
                    return true
                }
                if (!visited.has(edge.parentKey)) {
                    visited.add(edge.parentKey)
                    queue.push(edge.parentKey)
                }
            }
        }
        return false
    }

    /**
     * Returns `true` ONLY when the entire upward superclass graph reachable from `classKey` is
     * acyclic and completely resolved (no unresolved superclasses, no `unknown` edge legality,
     * and no external ancestors missing metadata).
     */
    hasCompleteUpwardAncestry (classKey: string): boolean {
        const unresolvedSubclasses = new Set<string>()
        for (const item of this.trackedUnresolvedSuperclasses) {
            unresolvedSubclasses.add(item.subclassKey)
        }

        const visited = new Set<string>()
        const active = new Set<string>()

        const dfs = (nodeKey: string): boolean => {
            if (active.has(nodeKey)) {
                return false
            }
            if (visited.has(nodeKey)) {
                return true
            }
            if (unresolvedSubclasses.has(nodeKey)) {
                return false
            }
            const node = this.getNode(nodeKey)
            if (node == null) {
                return false
            }
            if (node.kind === 'external' && node.metadata == null) {
                return false
            }
            active.add(nodeKey)
            const edges = this.forwardEdgesByChild.get(nodeKey) ?? []
            for (const edge of edges) {
                if (edge.legality === 'unknown') {
                    active.delete(nodeKey)
                    return false
                }
                if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                    continue
                }
                if (!dfs(edge.parentKey)) {
                    active.delete(nodeKey)
                    return false
                }
            }
            active.delete(nodeKey)
            visited.add(nodeKey)
            return true
        }

        return dfs(classKey)
    }

    /**
     * Computes all legal transitive workspace subclasses of `rootKey` (supporting diamond and
     * multiple inheritance without false cycle alerts), while detecting reachable inheritance
     * cycles and tracking unknown `Sealed`/`AllowedSubclasses` edges.
     */
    getTransitiveSubclasses (rootKey: string): TransitiveSubclassesResult {
        const subclassesByKey = new Map<string, WorkspaceClassNode>()
        const ancestorsBelowRootBySubclass = new Map<string, Set<string>>()
        const ancestorKeysBelowRootBySubclass = new Map<string, Set<string>>()
        const cycles: HierarchyCycleInfo[] = []
        const seenCycleSignatures = new Set<string>()
        let hasUnknownEdgeLegality = false
        const unknownReasons: string[] = []

        const pushUnknownReason = (reason: string): void => {
            hasUnknownEdgeLegality = true
            if (!unknownReasons.includes(reason)) {
                unknownReasons.push(reason)
            }
        }

        const cycleSignature = (c: HierarchyCycleInfo): string => `${c.classes.join('->')}|${c.uris.join('->')}`

        // Always run raw cycle detection independently of legality filtering so cycles behind
        // Sealed roots or illegal edges (e.g. `AllowedSubclasses={?X} A < B; B < A`) are never missed.
        const rawCycles = this.detectRawCyclesFromRoot(rootKey)
        for (const rawCycle of rawCycles) {
            const sig = cycleSignature(rawCycle)
            if (!seenCycleSignatures.has(sig)) {
                seenCycleSignatures.add(sig)
                cycles.push(rawCycle)
            }
        }

        // Check root's own sealed/unknown attributes
        const rootNode = this.getNode(rootKey)
        if (rootNode?.kind === 'workspace') {
            if (rootNode.attributes.isEffectivelySealed === true) {
                return {
                    subclasses: [],
                    cycles,
                    hasUnknownEdgeLegality: false,
                    unknownReasons: [],
                    ancestorsBelowRootBySubclass,
                    ancestorKeysBelowRootBySubclass
                }
            }
            if (rootNode.attributes.isEffectivelySealed === 'unknown') {
                pushUnknownReason(`Class "${rootNode.qualifiedName}" has undetermined Sealed/AllowedSubclasses attributes.`)
            }
        } else if (rootNode?.kind === 'external' && rootNode.metadata != null) {
            if (rootNode.metadata.isSealed) {
                return {
                    subclasses: [],
                    cycles,
                    hasUnknownEdgeLegality: false,
                    unknownReasons: [],
                    ancestorsBelowRootBySubclass,
                    ancestorKeysBelowRootBySubclass
                }
            }
            if (rootNode.metadata.restrictsSubclassing) {
                pushUnknownReason(`External class "${rootNode.qualifiedName}" restricts subclassing.`)
            }
        }

        const recordAncestors = (
            subKey: string,
            namesOnPath: readonly string[],
            keysOnPath: readonly string[]
        ): void => {
            let nameSet = ancestorsBelowRootBySubclass.get(subKey)
            if (nameSet == null) {
                nameSet = new Set<string>()
                ancestorsBelowRootBySubclass.set(subKey, nameSet)
            }
            for (const name of namesOnPath) {
                nameSet.add(name)
            }

            let keySet = ancestorKeysBelowRootBySubclass.get(subKey)
            if (keySet == null) {
                keySet = new Set<string>()
                ancestorKeysBelowRootBySubclass.set(subKey, keySet)
            }
            for (const key of keysOnPath) {
                keySet.add(key)
            }
        }

        const activeStack: string[] = [rootKey]
        const activeSet = new Set<string>([rootKey])
        // Memoize already-explored child nodes' descendant sets to handle diamond graphs in polynomial time
        // while still propagating path ancestor sets for Access={?Friend} and intermediate Sealed checks.
        const fullyExplored = new Set<string>()

        const propagateAncestorsToDescendants = (
            startKey: string,
            extraAncestorNames: readonly string[],
            extraAncestorKeys: readonly string[]
        ): void => {
            const seen = new Set<string>([startKey])
            const stack: string[] = [startKey]
            while (stack.length > 0) {
                const cur = stack.pop() as string
                const curNode = this.getNode(cur)
                if (curNode?.kind === 'workspace') {
                    recordAncestors(cur, extraAncestorNames, extraAncestorKeys)
                }
                const children = this.reverseEdgesByParent.get(cur) ?? []
                for (const edge of children) {
                    if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                        continue
                    }
                    const childCheck = this.evaluateAllParentEdges(edge.childKey)
                    if (!childCheck.valid) {
                        continue
                    }
                    if (!seen.has(edge.childKey) && edge.childKey !== rootKey && this.getNode(edge.childKey) != null) {
                        seen.add(edge.childKey)
                        stack.push(edge.childKey)
                    }
                }
            }
        }

        interface SubclassDfsFrame {
            readonly edges: readonly ClassInheritanceEdge[]
            edgeIdx: number
            readonly pushedKey: string | null
            readonly pathNamesBelowRoot: readonly string[]
            readonly pathKeysBelowRoot: readonly string[]
        }

        const frames: SubclassDfsFrame[] = [{
            edges: this.reverseEdgesByParent.get(rootKey) ?? [],
            edgeIdx: 0,
            pushedKey: null,
            pathNamesBelowRoot: [],
            pathKeysBelowRoot: []
        }]

        while (frames.length > 0) {
            const frame = frames[frames.length - 1]
            if (frame.edgeIdx >= frame.edges.length) {
                frames.pop()
                if (frame.pushedKey != null) {
                    activeSet.delete(frame.pushedKey)
                    activeStack.pop()
                    fullyExplored.add(frame.pushedKey)
                }
                continue
            }
            const edge = frame.edges[frame.edgeIdx++]
            const childKey = edge.childKey
            if (activeSet.has(childKey)) {
                const cycleStart = activeStack.indexOf(childKey)
                const cycleKeys = [...activeStack.slice(cycleStart), childKey]
                const classes = cycleKeys.map(k => this.getNode(k)?.qualifiedName ?? k)
                const uris = cycleKeys
                    .map(k => {
                        const n = this.getNode(k)
                        return n?.kind === 'workspace' ? n.defUri : ''
                    })
                    .filter(u => u.length > 0)
                const cycleObj: HierarchyCycleInfo = { classes, uris }
                const sig = cycleSignature(cycleObj)
                if (!seenCycleSignatures.has(sig)) {
                    seenCycleSignatures.add(sig)
                    cycles.push(cycleObj)
                }
                continue
            }

            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            if (edge.legality === 'unknown') {
                pushUnknownReason(edge.reason ?? `Undetermined inheritance legality for "${edge.rawBaseName}".`)
            }

            const childNode = this.getNode(childKey)
            if (childNode == null) {
                continue
            }

            // Multiple inheritance check: validate ALL direct parent edges of `childNode`
            const allParentsCheck = this.evaluateAllParentEdges(childKey)
            if (!allParentsCheck.valid) {
                continue
            }
            for (const unknownReason of allParentsCheck.unknownReasons) {
                pushUnknownReason(unknownReason)
            }

            const nextPathNames = [...frame.pathNamesBelowRoot, childNode.qualifiedName]
            const nextPathKeys = [...frame.pathKeysBelowRoot, childKey]
            if (childNode.kind === 'workspace') {
                subclassesByKey.set(childKey, childNode)
                recordAncestors(childKey, nextPathNames, nextPathKeys)
            }

            if (fullyExplored.has(childKey)) {
                // Diamond path: propagate new ancestor names & keys without re-walking cycles
                propagateAncestorsToDescendants(childKey, nextPathNames, nextPathKeys)
                continue
            }

            if (childNode.kind === 'workspace' && childNode.attributes.isEffectivelySealed === 'unknown') {
                pushUnknownReason(`Subclass "${childNode.qualifiedName}" has undetermined Sealed/AllowedSubclasses attributes.`)
            }

            activeStack.push(childKey)
            activeSet.add(childKey)
            frames.push({
                edges: this.reverseEdgesByParent.get(childKey) ?? [],
                edgeIdx: 0,
                pushedKey: childKey,
                pathNamesBelowRoot: nextPathNames,
                pathKeysBelowRoot: nextPathKeys
            })
        }

        const sortedSubclasses = Array.from(subclassesByKey.values()).sort((a, b) =>
            a.defUri < b.defUri ? -1 : (a.defUri > b.defUri ? 1 : 0)
        )

        return {
            subclasses: sortedSubclasses,
            cycles,
            hasUnknownEdgeLegality,
            unknownReasons,
            ancestorsBelowRootBySubclass,
            ancestorKeysBelowRootBySubclass
        }
    }

    /**
     * Helper exposing property attributes for a workspace class property.
     */
    getWorkspacePropertyAttributes (
        classNode: WorkspaceClassNode,
        propName: string
    ): PropertyBlockAttributes | null {
        const prop = classNode.classInfo.properties.get(propName)
        if (prop == null) {
            return null
        }
        return classifyPropertyAttributes(classNode.sourceIndex, classNode.classdefInfo, prop)
    }
}

/**
 * Builds an immutable `ClassHierarchyIndex` over all indexed classdef files in `candidateFileKeys`
 * under `snapshot`.
 */
export async function buildClassHierarchyIndex (
    deps: ClassHierarchyDependencies,
    snapshot: WorkspaceAnalysisSnapshot,
    candidateFileKeys: ReadonlySet<string>
): Promise<ClassHierarchyIndex> {
    const workspaceClassesByKey = new Map<string, WorkspaceClassNode>()
    const workspaceClassesByQualifiedName = new Map<string, WorkspaceClassNode[]>()
    const externalClassesByKey = new Map<string, ExternalClassNode>()
    const forwardEdgesByChild = new Map<string, ClassInheritanceEdge[]>()
    const reverseEdgesByParent = new Map<string, ClassInheritanceEdge[]>()
    const trackedUnresolvedSuperclasses: TrackedUnresolvedSuperclass[] = []
    const seenUnresolvedKeys = new Set<string>()
    const recordUnresolvedSuperclass = (subclassKey: string, info: UnresolvedSuperclassInfo): void => {
        const dedupKey = JSON.stringify([subclassKey, canonicalFileKey(info.subclassUri), info.subclassName, info.superclassName, info.cause])
        if (!seenUnresolvedKeys.has(dedupKey)) {
            seenUnresolvedKeys.add(dedupKey)
            trackedUnresolvedSuperclasses.push({ subclassKey, info })
        }
    }

    const addEdge = (edge: ClassInheritanceEdge): void => {
        let fwd = forwardEdgesByChild.get(edge.childKey)
        if (fwd == null) {
            fwd = []
            forwardEdgesByChild.set(edge.childKey, fwd)
        }
        if (!fwd.some(e => e.parentKey === edge.parentKey && e.rawBaseName === edge.rawBaseName)) {
            fwd.push(edge)
        }

        let rev = reverseEdgesByParent.get(edge.parentKey)
        if (rev == null) {
            rev = []
            reverseEdgesByParent.set(edge.parentKey, rev)
        }
        if (!rev.some(e => e.childKey === edge.childKey && e.rawBaseName === edge.rawBaseName)) {
            rev.push(edge)
        }
    }

    const ensureExternalNode = (
        qualifiedName: string,
        metadata: ExternalClassMetadata | null
    ): ExternalClassNode => {
        const key = externalClassNodeKey(qualifiedName)
        const existing = externalClassesByKey.get(key)
        if (existing != null) {
            if (existing.metadata == null && metadata != null) {
                const upgraded: ExternalClassNode = {
                    kind: 'external',
                    canonicalKey: key,
                    qualifiedName,
                    metadata
                }
                externalClassesByKey.set(key, upgraded)
                return upgraded
            }
            return existing
        }
        const created: ExternalClassNode = {
            kind: 'external',
            canonicalKey: key,
            qualifiedName,
            metadata
        }
        externalClassesByKey.set(key, created)
        return created
    }

    const readEntryByKey = (key: string): Readonly<FileIndexEntry> | undefined =>
        deps.trackedView != null ? deps.trackedView.getEntryByCanonicalKey(key) : deps.fileInfoIndex.getEntryByCanonicalKey(key)

    // 1. Collect all valid workspace classdef nodes
    for (const fileKey of candidateFileKeys) {
        const entry = readEntryByKey(fileKey)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        const classInfo = codeInfo?.globalScopeInfo.classScope
        const classdefInfo = classInfo?.classdefInfo
        if (entry == null || codeInfo == null || classInfo == null || classdefInfo == null) {
            continue
        }

        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const attributes: ClassdefAttributes = sourceIndex != null
            ? parseClassdefAttributes(sourceIndex, classdefInfo.range)
            : {
                    classdefRange: classdefInfo.range,
                    isAbstract: 'unknown',
                    isSealed: 'unknown',
                    allowedSubclasses: 'unknown',
                    isEffectivelySealed: 'unknown'
                }
        const events = sourceIndex != null
            ? parseEventDeclarations(sourceIndex, classdefInfo)
            : []

        const name = classdefInfo.declarationNameId.name
        const packageName = codeInfo.package
        const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

        const node: WorkspaceClassNode = {
            kind: 'workspace',
            canonicalKey: fileKey,
            defUri: toCanonicalFileUri(codeInfo.uri),
            classDefFolder: codeInfo.classDefFolder,
            name,
            packageName,
            qualifiedName,
            isInPrivateFolder: hasPrivateFolderSegment(codeInfo.uri),
            codeInfo,
            classInfo,
            classdefInfo,
            sourceIndex,
            attributes,
            events,
            directBaseNames: classdefInfo.baseClasses.map(b => b.name)
        }

        workspaceClassesByKey.set(fileKey, node)
        const list = workspaceClassesByQualifiedName.get(qualifiedName)
        if (list != null) {
            list.push(node)
        } else {
            workspaceClassesByQualifiedName.set(qualifiedName, [node])
        }
    }

    // Collect basenames of failed/skipped workspace files so external-chain expansion only queries
    // PathResolver when a direct external parent name could plausibly match an indexed or failed workspace class.
    const failedOrSkippedBasenames = new Set<string>()
    for (const fileKey of candidateFileKeys) {
        const entry = readEntryByKey(fileKey)
        if (entry != null && entry.status !== 'ok') {
            const match = /([^/\\]+)\.m$/i.exec(entry.uri)
            if (match != null) {
                failedOrSkippedBasenames.add(match[1])
            }
        }
    }

    const expandedExternalNames = new Set<string>()

    const evaluateExternalToWorkspaceLegality = (
        extQualifiedName: string,
        wsParent: WorkspaceClassNode
    ): { legality: SubclassEdgeLegality, reason?: string } => {
        if (wsParent.attributes.isEffectivelySealed === true) {
            return {
                legality: 'illegal_sealed',
                reason: `Superclass "${wsParent.qualifiedName}" is Sealed or defines AllowedSubclasses = {}.`
            }
        }
        if (wsParent.attributes.isEffectivelySealed === 'unknown') {
            return {
                legality: 'unknown',
                reason: `Superclass "${wsParent.qualifiedName}" has undetermined Sealed/AllowedSubclasses attributes.`
            }
        }
        if (wsParent.attributes.allowedSubclasses !== 'unrestricted') {
            if (wsParent.attributes.allowedSubclasses === 'unknown') {
                return {
                    legality: 'unknown',
                    reason: `Superclass "${wsParent.qualifiedName}" has undetermined AllowedSubclasses attribute.`
                }
            }
            if (wsParent.attributes.allowedSubclasses === 'none') {
                return {
                    legality: 'illegal_sealed',
                    reason: `Superclass "${wsParent.qualifiedName}" defines AllowedSubclasses = {}.`
                }
            }
            if (!wsParent.attributes.allowedSubclasses.allowedClasses.includes(extQualifiedName)) {
                return {
                    legality: 'illegal_not_allowed',
                    reason: `External subclass "${extQualifiedName}" is not listed in AllowedSubclasses of "${wsParent.qualifiedName}".`
                }
            }
        }
        return { legality: 'legal' }
    }

    /**
     * Recursively expands the TRUE direct-superclass chain of an external class (at most once
     * per external class per build) so multi-level chains like
     * `Workspace Base <- ExtA <- ExtB <- Workspace Sub` preserve exact intermediate nodes,
     * `AllowedSubclasses` enforcement on direct children, and intermediate `Sealed`/`Access` rules.
     */
    const expandExternalDirectChain = async (
        startExtNode: ExternalClassNode,
        contextUri: string
    ): Promise<void> => {
        if (deps.externalMetadataProvider == null) {
            return
        }
        const queue: ExternalClassNode[] = [startExtNode]
        while (queue.length > 0) {
            const curExt = queue.shift() as ExternalClassNode
            if (expandedExternalNames.has(curExt.qualifiedName) || curExt.metadata == null) {
                continue
            }
            expandedExternalNames.add(curExt.qualifiedName)

            for (const directParentName of curExt.metadata.directSuperclasses) {
                const terminalName = directParentName.includes('.')
                    ? directParentName.slice(directParentName.lastIndexOf('.') + 1)
                    : directParentName

                // Check whether `directParentName` could refer to a workspace class (indexed or failed)
                if (
                    workspaceClassesByQualifiedName.has(directParentName) ||
                    failedOrSkippedBasenames.has(terminalName)
                ) {
                    const ancPathRes = await deps.pathResolver.resolvePath(directParentName, contextUri, '')
                    if (ancPathRes.status === 'error') {
                        throw new ResponseError(
                            ErrorCodes.InternalError,
                            `PathResolver failed while resolving external ancestor "${directParentName}" of "${curExt.qualifiedName}": ${ancPathRes.message}`
                        )
                    }
                    if (ancPathRes.status === 'resolved') {
                        const wsAnc = workspaceClassesByKey.get(ancPathRes.canonicalKey)
                        if (wsAnc != null) {
                            const { legality, reason } = evaluateExternalToWorkspaceLegality(curExt.qualifiedName, wsAnc)
                            addEdge({
                                childKey: curExt.canonicalKey,
                                parentKey: wsAnc.canonicalKey,
                                rawBaseName: directParentName,
                                legality,
                                reason
                            })
                            continue
                        }
                        const ancEntry = readEntryByKey(ancPathRes.canonicalKey)
                        if (ancEntry != null && ancEntry.status !== 'ok') {
                            recordUnresolvedSuperclass(curExt.canonicalKey, {
                                subclassUri: contextUri,
                                subclassName: curExt.qualifiedName,
                                superclassName: directParentName,
                                cause: 'failed_file'
                            })
                            continue
                        }
                    }
                }

                // Direct parent is itself external -> fetch its metadata once and add a true direct edge
                const parentMetaRes = await deps.externalMetadataProvider.getMetadata(directParentName, snapshot.pathEpoch)
                if (parentMetaRes.status === 'ok') {
                    const parentMeta = parentMetaRes.metadata
                    const parentExt = ensureExternalNode(parentMeta.name, parentMeta)
                    let edgeLegality: SubclassEdgeLegality = 'legal'
                    let edgeReason: string | undefined
                    if (parentMeta.isSealed) {
                        edgeLegality = 'illegal_sealed'
                        edgeReason = `External superclass "${parentMeta.name}" is Sealed.`
                    } else if (parentMeta.restrictsSubclassing) {
                        edgeLegality = 'unknown'
                        edgeReason = `External superclass "${parentMeta.name}" restricts subclassing.`
                    }
                    addEdge({
                        childKey: curExt.canonicalKey,
                        parentKey: parentExt.canonicalKey,
                        rawBaseName: directParentName,
                        legality: edgeLegality,
                        reason: edgeReason
                    })
                    if (!expandedExternalNames.has(parentExt.qualifiedName)) {
                        queue.push(parentExt)
                    }
                } else {
                    const parentExt = ensureExternalNode(directParentName, null)
                    const unresolvedReason = parentMetaRes.status === 'error'
                        ? parentMetaRes.message
                        : `External superclass "${directParentName}" metadata could not be found.`
                    addEdge({
                        childKey: curExt.canonicalKey,
                        parentKey: parentExt.canonicalKey,
                        rawBaseName: directParentName,
                        legality: 'unknown',
                        reason: unresolvedReason
                    })
                    recordUnresolvedSuperclass(curExt.canonicalKey, {
                        subclassUri: contextUri,
                        subclassName: curExt.qualifiedName,
                        superclassName: directParentName,
                        cause: parentMetaRes.status === 'error' ? 'metadata_error' : 'not_found'
                    })
                }
            }
        }
    }

    // 2. Resolve direct superclasses for each workspace class (NO import expansion, NO implicit same-package)
    await prefetchExpressions(Array.from(workspaceClassesByKey.values()).flatMap(node =>
        node.directBaseNames.map(expression => ({ expression, contextUri: node.defUri, scopeKey: '' }))
    ), deps.pathResolver)
    for (const childNode of workspaceClassesByKey.values()) {
        for (const baseName of childNode.directBaseNames) {
            const pathRes = await deps.pathResolver.resolvePath(baseName, childNode.defUri, '')
            if (pathRes.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `PathResolver failed while resolving superclass "${baseName}" of "${childNode.qualifiedName}": ${pathRes.message}`
                )
            }

            if (pathRes.status === 'resolved') {
                const wsBase = workspaceClassesByKey.get(pathRes.canonicalKey)
                if (wsBase != null) {
                    const { legality, reason } = evaluateWorkspaceSubclassEdgeLegality(childNode, wsBase)
                    addEdge({
                        childKey: childNode.canonicalKey,
                        parentKey: wsBase.canonicalKey,
                        rawBaseName: baseName,
                        legality,
                        reason
                    })
                    continue
                }

                // If the resolved file is in the workspace/index (including an open buffer edited
                // into a non-classdef), never fall through to stale on-disk MVM metadata.
                const resolvedEntry = readEntryByKey(pathRes.canonicalKey)
                if (resolvedEntry != null) {
                    recordUnresolvedSuperclass(childNode.canonicalKey, {
                        subclassUri: childNode.defUri,
                        subclassName: childNode.qualifiedName,
                        superclassName: baseName,
                        cause: resolvedEntry.status !== 'ok' ? 'failed_file' : 'not_found'
                    })
                    continue
                }
            }

            // External (non-workspace or built-in) superclass -> query serialized MVM metadata
            if (deps.externalMetadataProvider != null) {
                const metaRes = await deps.externalMetadataProvider.getMetadata(baseName, snapshot.pathEpoch)
                if (metaRes.status === 'ok') {
                    const meta = metaRes.metadata
                    const extNode = ensureExternalNode(meta.name, meta)
                    let legality: SubclassEdgeLegality = 'legal'
                    let reason: string | undefined
                    if (meta.isSealed) {
                        legality = 'illegal_sealed'
                        reason = `External superclass "${meta.name}" is Sealed.`
                    } else if (meta.restrictsSubclassing) {
                        legality = 'unknown'
                        reason = `External superclass "${meta.name}" restricts subclassing.`
                    }
                    addEdge({
                        childKey: childNode.canonicalKey,
                        parentKey: extNode.canonicalKey,
                        rawBaseName: baseName,
                        legality,
                        reason
                    })

                    await expandExternalDirectChain(extNode, childNode.defUri)
                    continue
                }

                recordUnresolvedSuperclass(childNode.canonicalKey, {
                    subclassUri: childNode.defUri,
                    subclassName: childNode.qualifiedName,
                    superclassName: baseName,
                    cause: metaRes.status === 'error' ? 'metadata_error' : 'not_found'
                })
            } else {
                recordUnresolvedSuperclass(childNode.canonicalKey, {
                    subclassUri: childNode.defUri,
                    subclassName: childNode.qualifiedName,
                    superclassName: baseName,
                    cause: 'metadata_unavailable'
                })
            }
        }
    }

    return new ClassHierarchyIndex(
        snapshot,
        workspaceClassesByKey,
        workspaceClassesByQualifiedName,
        externalClassesByKey,
        forwardEdgesByChild,
        reverseEdgesByParent,
        trackedUnresolvedSuperclasses
    )
}
