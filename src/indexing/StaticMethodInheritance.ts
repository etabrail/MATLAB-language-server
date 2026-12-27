// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import { Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { TrackedFileInfoView } from './FileInfoIndex'
import { prepareCanonicalFolderKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import { SourceIndex } from './MatlabSourceRecovery'
import { classifyClassFolderRelation } from './WorkspaceAnalysisSnapshot'
import { ClassHierarchyIndex, getWorkspaceMethodAttributes } from './ClassHierarchyIndex'
import { getCachedOrExtractFileFieldPathIR } from './FieldPathExtractor'
import { StaticMethodTargetDescriptor, deriveClassDefFolder } from './ReferenceTarget'
import type { UnresolvedCandidateInfo } from './ReferenceSearchTypes'

export interface StaticMatchClassDescriptor {
    readonly canonicalClassDefKey: string
    readonly className: string
    readonly packageName: string
    readonly qualifiedClassName: string
}

export interface ExternalStaticMatchClassDescriptor {
    readonly className: string
    readonly packageName: string
    readonly qualifiedClassName: string
}

export interface StaticInheritanceContext {
    readonly matchClasses: readonly StaticMatchClassDescriptor[]
    readonly externalMatchClasses: readonly ExternalStaticMatchClassDescriptor[]
    readonly inheritingSubclassKeys: ReadonlySet<string>
    readonly hierarchy: ClassHierarchyIndex | null
    readonly hierarchyIssues: readonly UnresolvedCandidateInfo[]
    /** True iff the target static method authoritatively declares zero outputs (`function m(...)`). */
    readonly targetHasZeroDeclaredOutputs: boolean
    readonly requiresInput: boolean
    /** True if the defining class or any inheriting subclass overrides `subsref`/`subsasgn`/`dotReference`/`dotAssign`. */
    readonly hasCustomIndexingOverload: boolean
}

const CUSTOM_INDEXING_METHOD_NAMES: ReadonlySet<string> = new Set([
    'subsref',
    'subsasgn',
    'dotReference',
    'dotAssign'
])

/** In a straight-line method a direct argument read before any assignment
 * requires a supplied input. A field access cannot supply that argument. */
function staticMethodRequiresInput (
    target: StaticMethodTargetDescriptor,
    index: FileInfoIndex,
    documents: TextDocuments<TextDocument>,
    view?: TrackedFileInfoView
): boolean {
    const entry = view != null ? view.getEntryByCanonicalKey(target.canonicalClassDefKey) : index.getEntryByCanonicalKey(target.canonicalClassDefKey)
    const fn = entry?.codeInfo?.globalScopeInfo.classScope?.functionScopes.get(target.memberName)?.functionScopeInfo
    if (entry?.status !== 'ok' || fn == null || fn.argumentsBlocks.length > 0 || fn.functionScopes.size > 0) return false
    const source = SourceIndex.forEntry(entry, documents, view)
    if (source == null) return false
    const code = entry.codeInfo
    const file = tryGetNormalizedFsPath(target.classDefUri)
    if (code == null || file == null) return false
    const ir = getCachedOrExtractFileFieldPathIR(code, source.text, file)
    const scope = ir.scopes.find(s => s.scope === fn)
    if (scope == null || ir.syntaxIssues.length > 0) return false
    for (const stmt of scope.statements) {
        if (stmt.kind !== 'assign' || stmt.lhs.kind !== 'var' || fn.inputArgs.has(stmt.lhs.name)) return false
        if (stmt.rhs.kind === 'literal') continue
        // Direct arguments are evaluated before the call. Lambda bodies
        // and conditional expressions do not supply this proof.
        return stmt.rhs.kind === 'call' && stmt.rhs.args.some(arg => arg.kind === 'var' &&
            arg.name !== 'varargin' && fn.inputArgs.has(arg.name))
    }
    return false
}

function hasZeroDeclaredOutputsForStaticTarget (
    target: StaticMethodTargetDescriptor,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    trackedView?: TrackedFileInfoView
): boolean {
    const classEntry = trackedView != null
        ? trackedView.getEntryByCanonicalKey(target.canonicalClassDefKey)
        : fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
    const classInfo = classEntry?.status === 'ok' ? classEntry.codeInfo?.globalScopeInfo.classScope : undefined
    const methodInfo = classInfo?.functionScopes.get(target.memberName)
    const fnScope = methodInfo?.functionScopeInfo
    if (fnScope == null || fnScope.outputArgs.size > 0) {
        return false
    }
    let parent = fnScope.parentScope
    while ('parentScope' in parent) {
        parent = parent.parentScope
    }
    const defEntry = trackedView != null
        ? trackedView.getEntry(parent.codeInfo.uri)
        : fileInfoIndex.getEntry(parent.codeInfo.uri)
    const defSource = SourceIndex.forEntry(defEntry, documentManager, trackedView)
    if (defSource == null) {
        return false
    }
    const startOffset = defSource.positionToOffset(fnScope.range.start)
    const nameOffset = defSource.positionToOffset(fnScope.declarationNameId.range.start)
    if (startOffset < 0 || nameOffset <= startOffset || nameOffset > defSource.text.length) {
        return false
    }
    const headerPrefix = defSource.text.slice(startOffset, nameOffset)
    return /\bfunction\b/.test(headerPrefix) && !headerPrefix.includes('=')
}

function classHasCustomIndexingOverload (
    classKey: string,
    fileInfoIndex: FileInfoIndex,
    trackedView?: TrackedFileInfoView
): boolean {
    const entry = trackedView != null
        ? trackedView.getEntryByCanonicalKey(classKey)
        : fileInfoIndex.getEntryByCanonicalKey(classKey)
    if (entry?.status !== 'ok' || entry.codeInfo == null) {
        return true
    }
    const classInfo = entry.codeInfo.globalScopeInfo.classScope
    if (classInfo == null) {
        return true
    }
    for (const mName of CUSTOM_INDEXING_METHOD_NAMES) {
        if (classInfo.functionScopes.has(mName)) {
            return true
        }
    }
    const classDefFolder = deriveClassDefFolder(entry.codeInfo)
    if (classDefFolder != null) {
        const folder = prepareCanonicalFolderKey(classDefFolder)
        for (const otherEntry of fileInfoIndex.getEntriesWithinFolder(folder, false)) {
            if (classifyClassFolderRelation(otherEntry.uri, classDefFolder) !== 'direct_method') {
                continue
            }
            if (otherEntry.status !== 'ok') {
                return true
            }
            const fileBaseName = path.parse(FileNameUtils.getFilePathFromUri(otherEntry.uri)).name
            if (CUSTOM_INDEXING_METHOD_NAMES.has(fileBaseName)) {
                return true
            }
            const fnName = otherEntry.codeInfo?.globalScopeInfo.functionScopes.keys().next().value
            if (typeof fnName === 'string' && CUSTOM_INDEXING_METHOD_NAMES.has(fnName)) {
                return true
            }
        }
    }
    return false
}

function classOrAncestorsHaveCustomIndexingOverload (
    startNodeKey: string,
    hierarchy: ClassHierarchyIndex | null,
    fileInfoIndex: FileInfoIndex,
    trackedView?: TrackedFileInfoView
): boolean {
    if (hierarchy == null) {
        if (classHasCustomIndexingOverload(startNodeKey, fileInfoIndex, trackedView)) {
            return true
        }
        // Without a class hierarchy, fail closed if the class declares any superclass!
        const entry = trackedView != null
            ? trackedView.getEntryByCanonicalKey(startNodeKey)
            : fileInfoIndex.getEntryByCanonicalKey(startNodeKey)
        const baseClasses = entry?.status === 'ok' ? entry.codeInfo?.globalScopeInfo.classScope?.classdefInfo?.baseClasses : undefined
        return (baseClasses?.length ?? 0) > 0
    }
    const startNode = hierarchy.getNode(startNodeKey)
    if (startNode == null) {
        return true
    }
    const visited = new Set<string>([startNodeKey])
    const queue: string[] = [startNodeKey]

    while (queue.length > 0) {
        const curKey = queue.shift() as string
        const curNode = hierarchy.getNode(curKey)
        if (curNode == null) {
            return true
        }
        const parentEdges = hierarchy.getDirectParentEdges(curKey)
        if (curNode.kind === 'workspace') {
            if (classHasCustomIndexingOverload(curNode.canonicalKey, fileInfoIndex)) {
                return true
            }
            if (parentEdges.length < curNode.directBaseNames.length) {
                // At least one direct superclass failed to resolve -> fail closed.
                return true
            }
        } else {
            if (curNode.qualifiedName.startsWith('matlab.mixin.indexing.')) {
                return true
            }
            const meta = curNode.metadata
            if (meta == null) {
                return true
            }
            if (meta.methods.some(m => CUSTOM_INDEXING_METHOD_NAMES.has(m.name))) {
                return true
            }
            if (parentEdges.length < meta.directSuperclasses.length) {
                return true
            }
        }
        for (const edge of parentEdges) {
            if (!visited.has(edge.parentKey)) {
                visited.add(edge.parentKey)
                queue.push(edge.parentKey)
            }
        }
    }
    return false
}

export function computeStaticInheritanceContext (
    target: StaticMethodTargetDescriptor,
    hierarchy: ClassHierarchyIndex | null,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    trackedView?: TrackedFileInfoView
): StaticInheritanceContext {
    const baseDesc: StaticMatchClassDescriptor = {
        canonicalClassDefKey: target.canonicalClassDefKey,
        className: target.className,
        packageName: target.packageName,
        qualifiedClassName: target.qualifiedClassName
    }
    const requiresInput = staticMethodRequiresInput(target, fileInfoIndex, documentManager, trackedView)
    const targetHasZeroDeclaredOutputs = hasZeroDeclaredOutputsForStaticTarget(target, fileInfoIndex, documentManager, trackedView)
    let hasCustomIndexingOverload = classOrAncestorsHaveCustomIndexingOverload(
        target.canonicalClassDefKey,
        hierarchy,
        fileInfoIndex,
        trackedView
    )

    if (target.kind === 'private_static_method' || hierarchy == null) {
        return {
            matchClasses: [baseDesc],
            externalMatchClasses: [],
            inheritingSubclassKeys: new Set(),
            hierarchy,
            hierarchyIssues: [],
            targetHasZeroDeclaredOutputs,
            requiresInput,
            hasCustomIndexingOverload
        }
    }

    const hierarchyIssues: UnresolvedCandidateInfo[] = []
    const baseDeclRange = target.declarations[0]?.range ?? Range.create(0, 0, 0, 0)
    const baseNode = hierarchy.getWorkspaceClass(target.canonicalClassDefKey)
    if (baseNode != null) {
        const baseMethod = baseNode.classInfo.functionScopes.get(target.memberName)
        if (baseMethod != null) {
            const baseAttrs = getWorkspaceMethodAttributes(baseNode, baseMethod)
            if (baseAttrs.accessLevel === 'unknown') {
                hierarchyIssues.push({
                    causeCode: 'inheritance',
                    uri: target.classDefUri,
                    range: baseDeclRange,
                    expression: `${target.qualifiedClassName}.${target.memberName}`,
                    reason: `Static method "${target.qualifiedClassName}.${target.memberName}" has undetermined Access attribute.`
                })
            }
        }
    }

    const subRes = hierarchy.getTransitiveSubclasses(target.canonicalClassDefKey)
    const reachableKeys = new Set<string>(subRes.subclasses.map(s => s.canonicalKey))
    if (subRes.cycles.length > 0) {
        hierarchyIssues.push({
            causeCode: 'inheritance',
            uri: target.classDefUri,
            range: baseDeclRange,
            expression: target.qualifiedClassName,
            reason: `Inheritance cycle detected involving "${target.qualifiedClassName}": ${subRes.cycles.map(c => c.classes.join(' -> ')).join('; ')}.`
        })
    }
    if (subRes.hasUnknownEdgeLegality) {
        for (const reason of subRes.unknownReasons) {
            hierarchyIssues.push({
                causeCode: 'inheritance',
                uri: target.classDefUri,
                range: baseDeclRange,
                expression: target.qualifiedClassName,
                reason
            })
        }
    }
    const dependentUnresolved = hierarchy.getDependentUnresolvedSuperclasses(target.canonicalClassDefKey, reachableKeys)
    for (const u of dependentUnresolved) {
        hierarchyIssues.push({
            causeCode: 'inheritance',
            uri: u.subclassUri,
            range: Range.create(0, 0, 0, 0),
            expression: u.superclassName,
            reason: `Unresolved superclass "${u.superclassName}" on "${u.subclassName}" (${u.cause}).`
        })
    }

    // Walk direct legal child edges from base across BOTH workspace and external descendants;
    // exclude subclasses redefining/shadowing memberName (and their descendants) while checking
    // ancestor-aware custom indexing overloads on every inheriting workspace and external descendant.
    const matchClasses: StaticMatchClassDescriptor[] = [baseDesc]
    const externalMatchClasses: ExternalStaticMatchClassDescriptor[] = []
    const inheritingSubclassKeys = new Set<string>()
    const visitedInheriting = new Set<string>([target.canonicalClassDefKey])
    const queue: string[] = [target.canonicalClassDefKey]

    while (queue.length > 0) {
        const curKey = queue.shift() as string
        const childEdges = hierarchy.getDirectChildEdges(curKey)
        for (const edge of childEdges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            const childKey = edge.childKey
            if (visitedInheriting.has(childKey)) {
                continue
            }
            const rawChildNode = hierarchy.getNode(childKey)
            if (rawChildNode == null) {
                hasCustomIndexingOverload = true
                continue
            }

            if (rawChildNode.kind === 'external') {
                const extMeta = rawChildNode.metadata
                const lastDot = rawChildNode.qualifiedName.lastIndexOf('.')
                const extClassName = lastDot >= 0 ? rawChildNode.qualifiedName.slice(lastDot + 1) : rawChildNode.qualifiedName
                const extPkgName = lastDot >= 0 ? rawChildNode.qualifiedName.slice(0, lastDot) : ''
                if (extMeta == null) {
                    hasCustomIndexingOverload = true
                    externalMatchClasses.push({
                        className: extClassName,
                        packageName: extPkgName,
                        qualifiedClassName: rawChildNode.qualifiedName
                    })
                    visitedInheriting.add(childKey)
                    queue.push(childKey)
                    continue
                }
                const shadowsExternally =
                    extMeta.methods.some(m => m.name === target.memberName && m.definingClass === rawChildNode.qualifiedName) ||
                    extMeta.properties.some(p => p.name === target.memberName && p.definingClass === rawChildNode.qualifiedName)
                if (shadowsExternally) {
                    continue
                }
                externalMatchClasses.push({
                    className: extClassName,
                    packageName: extPkgName,
                    qualifiedClassName: rawChildNode.qualifiedName
                })
                visitedInheriting.add(childKey)
                if (!hasCustomIndexingOverload && classOrAncestorsHaveCustomIndexingOverload(childKey, hierarchy, fileInfoIndex)) {
                    hasCustomIndexingOverload = true
                }
                queue.push(childKey)
                continue
            }

            if (!reachableKeys.has(childKey)) {
                continue
            }
            const childNode = rawChildNode

            // Check whether childNode redefines or shadows target.memberName
            let shadowsMember = false
            const subMethod = childNode.classInfo.functionScopes.get(target.memberName)
            if (subMethod != null) {
                const subAttrs = getWorkspaceMethodAttributes(childNode, subMethod)
                if (subAttrs.isStrictlyPrivateAccess === 'unknown') {
                    hierarchyIssues.push({
                        causeCode: 'inheritance',
                        uri: childNode.defUri,
                        range: subMethod.functionScopeInfo?.declarationNameId.range ??
                            subMethod.prototypeDeclaration?.declarationNameId.range ??
                            Range.create(0, 0, 0, 0),
                        expression: `${childNode.qualifiedName}.${target.memberName}`,
                        reason: `Subclass "${childNode.qualifiedName}" redeclares "${target.memberName}" with undetermined Access attribute.`
                    })
                }
                shadowsMember = true
            } else if (
                childNode.classInfo.properties.has(target.memberName) ||
                childNode.events.some(e => e.name === target.memberName)
            ) {
                shadowsMember = true
            }

            if (shadowsMember) {
                continue
            }

            visitedInheriting.add(childKey)
            inheritingSubclassKeys.add(childKey)
            matchClasses.push({
                canonicalClassDefKey: childNode.canonicalKey,
                className: childNode.name,
                packageName: childNode.packageName,
                qualifiedClassName: childNode.qualifiedName
            })
            if (!hasCustomIndexingOverload && classOrAncestorsHaveCustomIndexingOverload(childNode.canonicalKey, hierarchy, fileInfoIndex)) {
                hasCustomIndexingOverload = true
            }
            queue.push(childKey)
        }
    }

    return {
        matchClasses,
        externalMatchClasses,
        inheritingSubclassKeys,
        hierarchy,
        hierarchyIssues,
        targetHasZeroDeclaredOutputs,
        requiresInput,
        hasCustomIndexingOverload
    }
}
