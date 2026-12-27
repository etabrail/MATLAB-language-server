// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import type { Range } from 'vscode-languageserver'
import { MatlabCodeInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo } from '../indexing/FileInfoIndex'
import { getWorkspaceMethodAttributes, WorkspaceClassNode } from '../indexing/ClassHierarchyIndex'
import type { RenameEdit } from './RenameEditSet'
import {
    classifyMethodAttributes,
    classifyPropertyAttributes,
    getScopeUri,
    SourceIndex
} from '../indexing/MatlabSourceRecovery'
import type { SymbolCollisionProbeResult } from './MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import type { WorkspaceTargetDescriptor } from '../indexing/ReferenceTarget'
import type { RenameValidationInput, RenameValidationOutcome } from './RenameValidation'
import {
    ValidatorScopeContext,
    collectValidatorScopes,
    findEnclosingValidatorScope,
    collectOwnScopeBoundVariables,
    resolveScopeVariableBindings,
    hasNestedFunctionInScopeChain,
    FileImportPrecedenceAnalysis,
    hasLocalFunctionInFile,
    bindingConflictMessage,
    classifyBareCallArgumentsForObjectDispatch,
    isPrecededByMemberDot
} from './RenameScopes'
import {
    getPackageRootDir,
    sameNormalizedPath,
    isCaseOnlyFsRename,
    isSamePathOrDescendant,
    checkDirHasShadowingEntry
} from './RenamePaths'
import { RenameConflicts } from './RenameConflicts'
import { parseWhichEntry, CollisionLocation, probeLocation, RenameProbeBatch } from './RenameProbeBatch'
import { RenameWildcards } from './RenameWildcards'

/** Check workspace destinations, then simulate MATLAB precedence at edited and unedited calls. */
export async function validateWorkspaceReferences (
    input: RenameValidationInput<WorkspaceTargetDescriptor>
): Promise<RenameValidationOutcome> {
    const {
        target, targetUri, oldName, newName, plannedRenames, edits, fileInfoIndex,
        documentManager, eligibleWorkspaceKeys, hierarchy, renameEnvProvider
    } = input
    const conflicts = new RenameConflicts()
    const wildcards = new RenameWildcards(input, conflicts)
    const probes = new RenameProbeBatch()
    const targetDefUri = target.kind === 'static_method' ? target.classDefUri : target.defUri
    const targetDefFsPath = tryGetNormalizedFsPath(targetDefUri) ?? ''
    const targetDefDir = targetDefFsPath.length > 0 ? path.dirname(targetDefFsPath) : ''
    const targetPackageRootDir = targetDefFsPath.length > 0 ? getPackageRootDir(targetDefFsPath) : ''
    const targetPackage = target.packageName
    const postRenameQualified = target.kind === 'static_method'
        ? `${target.qualifiedClassName}.${newName}`
        : (targetPackage.length > 0 ? `${targetPackage}.${newName}` : newName)

    // Collect self paths to ignore ONLY on genuine case-only renames
    const caseOnlySelfRoots: string[] = []
    for (const rOp of plannedRenames) {
        if (isCaseOnlyFsRename(rOp.oldFsPath, rOp.newFsPath)) {
            caseOnlySelfRoots.push(rOp.oldFsPath)
        }
    }
    const isCaseOnlySelfPath = (fsPath: string | null): boolean =>
        fsPath != null && caseOnlySelfRoots.some(root => isSamePathOrDescendant(fsPath, root))

    // Inheriting subclasses (for static methods: `Sub.newName` and `+Sub/newName.m` checks)
    const inheritingSubclasses: WorkspaceClassNode[] = []
    if (target.kind === 'static_method' && hierarchy != null) {
        const subRes = hierarchy.getTransitiveSubclasses(target.canonicalClassDefKey)
        for (const sub of subRes.subclasses) {
            if (!sub.classInfo.functionScopes.has(oldName)) {
                inheritingSubclasses.push(sub)
            }
        }
    }

    // Build workspace class dispatch-eligible instance-method index for Step 7 (object-function capture).
    // Excludes constructors, static methods (cannot participate in unimported bare object dispatch),
    // and strictly-private methods (invisible outside their own class), working even when `hierarchy` is absent.
    const isWorkspaceClassEntryMethodDispatchEligible = (classKey: string): boolean | null => {
        const e = fileInfoIndex.getEntryByCanonicalKey(classKey)
        const cls = e?.status === 'ok' ? e.codeInfo?.globalScopeInfo.classScope : undefined
        if (e == null || cls == null) {
            return null
        }
        const mInfo = cls.functionScopes.get(newName)
        if (mInfo == null) {
            return null
        }
        if (mInfo.isConstructor || mInfo.isStaticMethod) {
            return false
        }
        const wsNode = hierarchy?.getWorkspaceClass(classKey)
        if (wsNode != null) {
            const attrs = getWorkspaceMethodAttributes(wsNode, mInfo)
            return attrs.isStatic !== true && attrs.isStrictlyPrivateAccess !== true
        }
        const classdefInfo = cls.classdefInfo
        const declRange = mInfo.prototypeDeclaration?.declarationNameId.range ??
            mInfo.functionScopeInfo?.declarationNameId.range
        if (classdefInfo != null && declRange != null && isPositionWithinRange(declRange.start, classdefInfo.range)) {
            const srcIdx = SourceIndex.forOpenDocumentUri(e.uri, fileInfoIndex, documentManager)
            const parsed = classifyMethodAttributes(srcIdx, classdefInfo, declRange.start)
            if (parsed != null) {
                return parsed.isStatic !== true && parsed.isStrictlyPrivateAccess !== true
            }
            // Unknown source attributes -> fail closed (treat as dispatch-eligible)
            return true
        }
        // Unprototyped external `@Class/method.m` defaults to public instance method
        return true
    }

    interface DispatchMethod { detail: string, location: CollisionLocation }
    let firstDispatchClass: DispatchMethod | undefined
    const workspaceClassKeysByQualifiedName = new Map<string, string[]>()
    if (eligibleWorkspaceKeys != null) {
        for (const key of eligibleWorkspaceKeys) {
            const e = fileInfoIndex.getEntryByCanonicalKey(key)
            const cls = e?.status === 'ok' ? e.codeInfo?.globalScopeInfo.classScope : undefined
            if (e == null || cls == null) {
                continue
            }
            const clsName = cls.classdefInfo?.declarationNameId.name
            if (clsName != null) {
                const pkg = e.codeInfo?.package ?? ''
                const qName = pkg.length > 0 ? `${pkg}.${clsName}` : clsName
                let list = workspaceClassKeysByQualifiedName.get(qName)
                if (list == null) {
                    list = []
                    workspaceClassKeysByQualifiedName.set(qName, list)
                }
                list.push(key)
            }
            if (firstDispatchClass == null && isWorkspaceClassEntryMethodDispatchEligible(key) === true) {
                firstDispatchClass = {
                    detail: `workspace class method "${clsName ?? key}.${newName}"`,
                    location: { relatedUri: e.uri }
                }
            }
        }
    }

    const rootDestProbeIdx = probes.add(postRenameQualified, '')
    const pkgRootDestProbeIdx = targetPackageRootDir.length > 0
        ? probes.add(postRenameQualified, targetPackageRootDir)
        : rootDestProbeIdx

    // For static methods, probe `Class.newName` / `pkg.Class.newName` AND every `Sub.newName`
    // (catches `+Class/newName.m` or `+pkg/+Class/newName.m` namespace precedence over `@Class/newName.m`!).
    // For class renames, collect static methods, enumerations, and constant properties (own + non-private
    // inherited workspace ancestors) and probe `NewClass.<member>` so external/non-.m `+NewClass/` shadows are caught too.
    const staticSubProbeIndices: Array<{ qualified: string, idx: number, ancestorSelfPaths?: ReadonlySet<string> }> = []
    const classQualifiedMembers = new Set<string>()
    const ancestorSelfPathsByMember = new Map<string, Set<string>>()
    const recordAncestorSelfPath = (memberName: string, uri: string): void => {
        const fsPath = tryGetNormalizedFsPath(uri)
        if (fsPath == null) {
            return
        }
        let set = ancestorSelfPathsByMember.get(memberName)
        if (set == null) {
            set = new Set<string>()
            ancestorSelfPathsByMember.set(memberName, set)
        }
        set.add(fsPath)
    }
    if (target.kind === 'static_method') {
        for (const sub of inheritingSubclasses) {
            const subQualified = `${sub.qualifiedName}.${newName}`
            staticSubProbeIndices.push({ qualified: subQualified, idx: probes.add(subQualified, '') })
        }
    } else if (target.kind === 'class') {
        const classKeysToInspect: Array<{ key: string, includePrivate: boolean, isAncestor: boolean }> = [
            { key: target.canonicalDefKey, includePrivate: true, isAncestor: false }
        ]
        if (hierarchy != null) {
            for (const anc of hierarchy.getTransitiveWorkspaceAncestors(target.canonicalDefKey)) {
                classKeysToInspect.push({ key: anc.canonicalKey, includePrivate: false, isAncestor: true })
            }
        }
        for (const { key: cKey, includePrivate, isAncestor } of classKeysToInspect) {
            const cEntry = fileInfoIndex.getEntryByCanonicalKey(cKey)
            const cInfo = cEntry?.status === 'ok' ? cEntry.codeInfo?.globalScopeInfo.classScope : undefined
            if (cEntry == null || cInfo == null) {
                continue
            }
            for (const [mName, mInfo] of cInfo.functionScopes.entries()) {
                if (mInfo.isStaticMethod && (includePrivate || mInfo.isPublic)) {
                    classQualifiedMembers.add(mName)
                    if (isAncestor) {
                        recordAncestorSelfPath(mName, cEntry.uri)
                        if (mInfo.functionScopeInfo != null) {
                            recordAncestorSelfPath(mName, getScopeUri(mInfo.functionScopeInfo))
                        }
                    }
                }
            }
            for (const enumName of cInfo.enumerations.keys()) {
                classQualifiedMembers.add(enumName)
                if (isAncestor) {
                    recordAncestorSelfPath(enumName, cEntry.uri)
                }
            }
            const cSourceIndex = SourceIndex.forEntry(cEntry, documentManager)
            if (cSourceIndex != null && cInfo.classdefInfo != null) {
                for (const prop of cInfo.properties.values()) {
                    const attrs = classifyPropertyAttributes(cSourceIndex, cInfo.classdefInfo, prop)
                    if (attrs.isConstant === true && (includePrivate || attrs.getAccess !== 'private')) {
                        classQualifiedMembers.add(prop.name)
                        if (isAncestor) {
                            recordAncestorSelfPath(prop.name, cEntry.uri)
                        }
                    }
                }
            }
        }
        for (const memberName of classQualifiedMembers) {
            const memberQualified = `${postRenameQualified}.${memberName}`
            staticSubProbeIndices.push({
                qualified: memberQualified,
                idx: probes.add(memberQualified, ''),
                ancestorSelfPaths: caseOnlySelfRoots.length > 0 ? ancestorSelfPathsByMember.get(memberName) : undefined
            })
        }
    }

    // Collect scopes once per workspace file and attempt, shared by edited-caller and reverse-wildcard passes.
    interface WorkspaceFileScopes {
        readonly fileKey: string
        readonly uri: string
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex | null
        readonly scopes: readonly ValidatorScopeContext[]
    }
    const workspaceScopesByFileKey = new Map<string, WorkspaceFileScopes | null>()
    const prepareWorkspaceFileScopes = (fileKey: string): WorkspaceFileScopes | null => {
        const cached = workspaceScopesByFileKey.get(fileKey)
        if (cached !== undefined) {
            return cached
        }
        const entry = fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            workspaceScopesByFileKey.set(fileKey, null)
            return null
        }
        const sourceIndex = SourceIndex.forOpenDocumentUri(entry.uri, fileInfoIndex, documentManager)
        const scopes = collectValidatorScopes(codeInfo, sourceIndex)
        const prepared: WorkspaceFileScopes = { fileKey, uri: entry.uri, codeInfo, sourceIndex, scopes }
        workspaceScopesByFileKey.set(fileKey, prepared)
        return prepared
    }
    const oldTargetQualified = target.kind === 'static_method'
        ? `${target.qualifiedClassName}.${oldName}`
        : target.qualifiedName
    const workspaceImportAnalyses = new Map<string, FileImportPrecedenceAnalysis>()
    const getWorkspaceImportAnalysis = (file: WorkspaceFileScopes): FileImportPrecedenceAnalysis => {
        let analysis = workspaceImportAnalyses.get(file.fileKey)
        if (analysis == null) {
            analysis = new FileImportPrecedenceAnalysis(
                file.scopes, file.codeInfo, file.uri, file.sourceIndex, oldName, newName,
                oldTargetQualified, postRenameQualified, edits
            )
            workspaceImportAnalyses.set(file.fileKey, analysis)
        }
        return analysis
    }

    // Pre-collect per-caller probe requests (wildcard imports, bare caller dirs) so we make ONE MVM batch call!
    interface CallerFilePrep extends WorkspaceFileScopes {
        readonly fsPath: string
        readonly dirPath: string
        readonly edits: readonly RenameEdit[]
    }
    const callerPreps: CallerFilePrep[] = []
    const callerDirProbeMap = new Map<string, number>()

    for (const group of edits.fileGroups) {
        const fileKey = group.fileKey
        const prepared = prepareWorkspaceFileScopes(fileKey)
        if (prepared == null) {
            continue
        }
        const fsPath = tryGetNormalizedFsPath(prepared.uri) ?? ''
        const dirPath = fsPath.length > 0 ? path.dirname(fsPath) : ''
        callerPreps.push({ ...prepared, fsPath, dirPath, edits: group.edits })

        if (dirPath.length > 0) {
            callerDirProbeMap.set(fileKey, probes.add(newName, dirPath))
        }
        for (const ctx of prepared.scopes) {
            const snap = ctx.importTable.getScopeImports()
            for (const wPrefix of snap.wildcardPrefixes) {
                const wcCand = `${wPrefix}.${newName}`
                if (wcCand !== postRenameQualified) {
                    probes.addWildcard(wcCand)
                }
            }
        }
    }

    // Pre-collect reverse-wildcard workspace scopes AND any earlier competing wildcard prefixes
    // (before `targetWildcardOwner`) into the SAME single batched MVM probe call!
    const targetWildcardOwner = target.kind === 'static_method'
        ? target.qualifiedClassName
        : targetPackage
    const reverseWildcardPreps: WorkspaceFileScopes[] = []
    if (targetWildcardOwner.length > 0 && eligibleWorkspaceKeys != null) {
        for (const wsKey of eligibleWorkspaceKeys) {
            const prepared = prepareWorkspaceFileScopes(wsKey)
            if (prepared == null) {
                continue
            }
            let hasTargetWc = false
            for (const ctx of prepared.scopes) {
                const snap = ctx.importTable.getScopeImports()
                const targetWcIdx = snap.wildcardPrefixes.indexOf(targetWildcardOwner)
                if (targetWcIdx < 0) {
                    continue
                }
                hasTargetWc = true
                for (let idx = 0; idx < targetWcIdx; idx++) {
                    const wcCand = `${snap.wildcardPrefixes[idx]}.${newName}`
                    if (wcCand !== postRenameQualified) {
                        probes.addWildcard(wcCand)
                    }
                }
            }
            if (hasTargetWc) {
                reverseWildcardPreps.push(prepared)
            }
        }
    }

    const batch = await probes.run(renameEnvProvider, 'workspace')
    if (!batch.ok) return batch
    const probeResults = batch.results

    // Check root/package/static destination shadowing from MVM `which(..., '-all')` + `exist(..., 'builtin')`
    const inspectDestinationProbe = (
        probe: SymbolCollisionProbeResult,
        label: string,
        isStaticDest: boolean,
        allowedAncestorSelfPaths?: ReadonlySet<string>
    ): void => {
        if (probe.isBuiltin) {
            conflicts.destination(
                'builtin_shadowing',
                targetDefUri,
                `Target name "${label}" shadows a MATLAB built-in function.`
            )
            return
        }
        if (probe.hasLoadedSimulinkModel) {
            conflicts.destination(
                'simulink_model_shadowing',
                targetDefUri,
                `Target name "${label}" collides with a loaded Simulink model.`
            )
            return
        }
        for (const rawEntry of probe.entries) {
            const parsed = parseWhichEntry(rawEntry)
            if (parsed.isNotFound) {
                continue
            }
            if (isCaseOnlySelfPath(parsed.fsPath)) {
                continue
            }
            if (
                allowedAncestorSelfPaths != null &&
                parsed.fsPath != null &&
                Array.from(allowedAncestorSelfPaths).some(ancPath => isSamePathOrDescendant(parsed.fsPath as string, ancPath))
            ) {
                continue
            }
            if (parsed.isBuiltin) {
                conflicts.destination(
                    'builtin_shadowing',
                    targetDefUri,
                    `Target name "${label}" shadows MATLAB built-in (${rawEntry}).`
                )
                return
            }
            const { relatedUri } = probeLocation(parsed)
            if (parsed.isSimulink) {
                conflicts.destination(
                    'simulink_model_shadowing',
                    targetDefUri,
                    `Target name "${label}" collides with Simulink model (${rawEntry}).`,
                    relatedUri
                )
                return
            }
            if (isStaticDest) {
                // Any non-self entry for `Class.newName` or `Sub.newName` (e.g. `+Class/newName.m` namespace precedence!)
                conflicts.destination(
                    'namespace_or_path_shadowing',
                    targetDefUri,
                    `Static method destination "${label}" collides with or is shadowed by "${rawEntry}".`,
                    relatedUri
                )
                return
            }
            // For `public_function` / `class`: an unrelated `% OtherClass method` is checked per-caller at Step 7;
            // any top-level file, package member, class constructor, or `@NewName` folder is a direct collision!
            const isClassConstructorMatch = parsed.isClassFolderEntry && parsed.fsPath != null &&
                path.basename(path.dirname(parsed.fsPath)).toLowerCase() === `@${newName.toLowerCase()}`
            if (!parsed.isMethod || isClassConstructorMatch) {
                conflicts.destination(
                    'path_shadowing',
                    targetDefUri,
                    `Destination "${label}" collides with existing MATLAB symbol on path: "${rawEntry}".`,
                    relatedUri
                )
                return
            }
        }
    }

    const isStaticTarget = target.kind === 'static_method'
    inspectDestinationProbe(probeResults[rootDestProbeIdx], postRenameQualified, isStaticTarget)
    if (pkgRootDestProbeIdx !== rootDestProbeIdx) {
        inspectDestinationProbe(probeResults[pkgRootDestProbeIdx], postRenameQualified, isStaticTarget)
    }
    for (const subProbe of staticSubProbeIndices) {
        inspectDestinationProbe(probeResults[subProbe.idx], subProbe.qualified, true, subProbe.ancestorSelfPaths)
    }

    // Also check `+Class/newName.*` on disk inside workspace folders for static methods and class renames
    // (in case `+Class` is in a sibling workspace root not yet matched by `which` or with an unsaved/case-differing name)
    if (target.kind === 'static_method' && eligibleWorkspaceKeys != null) {
        const expectedClassNamespaces = new Set<string>([
            target.qualifiedClassName,
            ...inheritingSubclasses.map(s => s.qualifiedName)
        ])
        for (const wsKey of eligibleWorkspaceKeys) {
            const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
            if (e?.status !== 'ok' || e.codeInfo == null) {
                continue
            }
            if (expectedClassNamespaces.has(e.codeInfo.package)) {
                const fn = e.codeInfo.globalScopeInfo.functionScopes.get(newName)
                const cls = e.codeInfo.globalScopeInfo.classScope
                if ((fn?.isPublic === true) || (cls?.classdefInfo?.declarationNameId.name === newName)) {
                    conflicts.destination(
                        'namespace_precedence_shadowing',
                        e.uri,
                        `Static method "${e.codeInfo.package}.${newName}" would be shadowed by namespace member in "${e.uri}".`,
                        target.classDefUri
                    )
                }
            }
        }
    } else if (target.kind === 'class' && eligibleWorkspaceKeys != null) {
        if (classQualifiedMembers.size > 0) {
            for (const wsKey of eligibleWorkspaceKeys) {
                const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
                if (e?.status !== 'ok' || e.codeInfo == null || e.codeInfo.package !== postRenameQualified) {
                    continue
                }
                for (const memberName of classQualifiedMembers) {
                    const fn = e.codeInfo.globalScopeInfo.functionScopes.get(memberName)
                    const cls = e.codeInfo.globalScopeInfo.classScope
                    if ((fn?.isPublic === true) || (cls?.classdefInfo?.declarationNameId.name === memberName)) {
                        conflicts.destination(
                            'namespace_precedence_shadowing',
                            e.uri,
                            `Class member "${postRenameQualified}.${memberName}" would be shadowed by namespace member in "${e.uri}".`,
                            targetDefUri
                        )
                    }
                }
            }
        }
    }

    if (conflicts.hasSymbolConflicts) return conflicts.result()

    // Per-caller MathWorks 10-step Function Precedence Order simulation
    const privateDirCache = new Map<string, string | null>()
    const currentDirCache = new Map<string, string | null>()

    const checkPrivateDirShadow = async (callerDir: string): Promise<string | null> => {
        if (callerDir.length === 0) {
            return null
        }
        const k = process.platform === 'win32' ? callerDir.toLowerCase() : callerDir
        if (privateDirCache.has(k)) {
            return privateDirCache.get(k) ?? null
        }
        const hit = await checkDirHasShadowingEntry(path.join(callerDir, 'private'), newName, {
            checkAtClass: false,
            checkPlusPkg: false
        })
        privateDirCache.set(k, hit)
        return hit
    }

    const checkCurrentDirShadow = async (callerDir: string): Promise<string | null> => {
        if (callerDir.length === 0) {
            return null
        }
        // Only check current-folder shadowing if caller lives in a DIFFERENT folder from the target definition
        if (targetDefDir.length > 0 && sameNormalizedPath(callerDir, targetDefDir)) {
            return null
        }
        const k = process.platform === 'win32' ? callerDir.toLowerCase() : callerDir
        if (currentDirCache.has(k)) {
            return currentDirCache.get(k) ?? null
        }
        // On a genuine case-only rename of `@MyClass -> @myClass`, exclude `@MyClass` itself when
        // checking its parent directory so we don't flag our own class folder as a Step 9 shadow
        // (while still catching a real sibling collision like `myClass.m`!).
        let excludeSelfBase: string | undefined
        for (const rOp of plannedRenames) {
            if (isCaseOnlyFsRename(rOp.oldFsPath, rOp.newFsPath) && sameNormalizedPath(path.dirname(rOp.oldFsPath), callerDir)) {
                excludeSelfBase = path.basename(rOp.oldFsPath)
                break
            }
        }
        const hit = await checkDirHasShadowingEntry(callerDir, newName, {
            checkAtClass: true,
            checkPlusPkg: true,
            excludeExactBase: excludeSelfBase
        })
        currentDirCache.set(k, hit)
        return hit
    }

    const findWorkspaceWildcard = (qualified: string): CollisionLocation | undefined =>
        wildcards.find(qualified, batch, isCaseOnlySelfPath)

    // Helper to exclude static and known strictly-private workspace class methods from MVM Step 7 entries
    const isWhichEntryDispatchEligibleMethod = (p: ReturnType<typeof parseWhichEntry>): boolean => {
        if (!p.isMethod || p.isStaticMethod || isCaseOnlySelfPath(p.fsPath)) {
            return false
        }
        if (p.fsPath != null) {
            const directKey = canonicalFileKey(toCanonicalFileUri(p.fsPath))
            const directRes = isWorkspaceClassEntryMethodDispatchEligible(directKey)
            if (directRes != null) {
                return directRes
            }
            // `@Class/method.m`: check associated `@Class/Class.m`
            const parentBase = path.basename(path.dirname(p.fsPath))
            if (parentBase.startsWith('@')) {
                const classDefFs = path.join(path.dirname(p.fsPath), `${parentBase.slice(1)}.m`)
                const folderRes = isWorkspaceClassEntryMethodDispatchEligible(
                    canonicalFileKey(toCanonicalFileUri(classDefFs))
                )
                if (folderRes != null) {
                    return folderRes
                }
            }
        }
        if (p.methodClassName != null) {
            const matches = workspaceClassKeysByQualifiedName.get(p.methodClassName)
            if (matches != null && matches.length === 1) {
                const nameRes = isWorkspaceClassEntryMethodDispatchEligible(matches[0])
                if (nameRes != null) {
                    return nameRes
                }
            }
        }
        return true
    }

    const findDispatchMethod = (entries: readonly string[], primitiveOnly: boolean): DispatchMethod | undefined => {
        for (const raw of entries) {
            const entry = parseWhichEntry(raw)
            if (!isWhichEntryDispatchEligibleMethod(entry)) {
                continue
            }
            if (primitiveOnly && !/%\s*(?:double|single|char|string|logical|cell|struct)\s+method\b/i.test(raw)) {
                continue
            }
            return { detail: raw, location: probeLocation(entry) }
        }
        return undefined
    }

    for (const caller of callerPreps) {
        const callerBaseName = path.basename(caller.fsPath.length > 0 ? caller.fsPath : caller.uri)
        const importAnalysis = getWorkspaceImportAnalysis(caller)
        const importProjection = importAnalysis.projection

        // Emit direct same-scope import clashes first at the pre-existing import's identifier.
        for (const ctx of caller.scopes) {
            const proposed = importProjection.get(ctx.scope)?.proposed
            if (proposed?.kind === 'disputed' && proposed.competingItem.components.length > 0) {
                const item = proposed.competingItem
                conflicts.binding(
                    'explicit_import',
                    item.uri,
                    item.components[item.components.length - 1].range,
                    bindingConflictMessage('explicit_import', oldName, newName, targetUri, ctx, item.qualifiedName)
                )
            }
        }

        // Second pass over caller scopes: same-scope exact-import legality + reverse exact-import capture
        let variableBindings: ReadonlyMap<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, Range> | undefined
        for (const ctx of caller.scopes) {
            const proj = importProjection.get(ctx.scope)
            if (proj?.introducesDirectImport === true) {
                if (collectOwnScopeBoundVariables(ctx.scope, caller.sourceIndex).has(newName) && caller.sourceIndex != null) {
                    variableBindings ??= resolveScopeVariableBindings(caller.scopes, caller.sourceIndex, newName)
                    const variableRange = variableBindings.get(ctx.scope)
                    if (variableRange != null) {
                        conflicts.binding('variable', caller.uri, variableRange, bindingConflictMessage('variable', oldName, newName, targetUri, ctx))
                    }
                }
                if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                    const nestedFn = ctx.scope.functionScopes.get(newName)
                    if (nestedFn?.functionScopeInfo != null) {
                        conflicts.binding(
                            'nested_function',
                            caller.uri,
                            nestedFn.functionScopeInfo.declarationNameId.range,
                            bindingConflictMessage('nested_function', oldName, newName, targetUri, ctx)
                        )
                    }
                }
            }
            if (proj?.introducesEffectiveImport === true) {
                const step12 = importAnalysis.resolve(ctx)
                if (step12.winner === 'exact_import' && step12.qualifiedName === postRenameQualified) {
                    const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                    for (const refRange of uneditedBareRanges) {
                        conflicts.site(
                            'step2_import_hijack',
                            caller.uri,
                            refRange,
                            `Renaming import to "${postRenameQualified}" would capture existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                        )
                    }
                }
            }
            // Under MATLAB Function Precedence Step 4, a non-packaged primary function (`foo.m -> bar.m`)
            // outranks wildcard imports, `private/` functions, and object methods inside its own
            // defining file (primary, nested, and local functions). Block if any unedited bare call to
            // `newName` exists in a scope where `newName` is not already shadowed by Steps 1-3.
            if (
                target.kind === 'public_function' &&
                targetPackage.length === 0 &&
                canonicalFileKey(caller.uri) === canonicalFileKey(targetDefUri)
            ) {
                const step12 = importAnalysis.resolve(ctx)
                const shadowedByHigherStep =
                    step12.winner !== 'none' ||
                    hasNestedFunctionInScopeChain(ctx, newName)
                if (!shadowedByHigherStep) {
                    const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                    for (const refRange of uneditedBareRanges) {
                        conflicts.site(
                            'shadows_bare_reference',
                            caller.uri,
                            refRange,
                            `Renaming primary function "${oldName}" to "${newName}" would cause Step 4 primary-function precedence to hijack existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                        )
                    }
                }
            }
        }

        // Simulate MathWorks 10-step Function Precedence Order at EVERY edited site in this caller!
        for (const edit of caller.edits) {
            const loc = edit.location
            // Declarations, imports, layout string literals, and meta-class expressions do not resolve via bare call precedence
            if (edit.role === 'declaration' || edit.role === 'import' || edit.role === 'metaclass' || edit.role === 'layout') {
                continue
            }
            // Classdef `baseClasses` (`classdef Sub < OldClass`) resolves via direct qualified path, not local call precedence
            const classdefInfo = caller.codeInfo.globalScopeInfo.classScope?.classdefInfo
            if (classdefInfo?.baseClasses.some(bc => isPositionWithinRange(loc.range.start, bc.range)) === true) {
                continue
            }

            // If the site is preceded by `.` (e.g. `pkg.oldFn`, `pkg.OldClass.fn`, `Class.oldStatic`),
            // it is a qualified segment, NOT a bare leading identifier — destination probes already verified it!
            if (isPrecededByMemberDot(caller.sourceIndex, loc.range)) {
                continue
            }

            const ctx = findEnclosingValidatorScope(caller.scopes, loc.range.start)

            // STEPS 1 & 2: Lexical Variables vs Explicit (exact) `import` statements (`import pkg.foo`)
            const step12 = importAnalysis.resolve(ctx)
            if (step12.winner === 'variable') {
                conflicts.site(
                    'step1_variable_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, renamed reference "${newName}" would be captured by variable "${newName}" (Step 1).`
                )
                continue
            }
            if (step12.winner === 'exact_import') {
                if (step12.qualifiedName === postRenameQualified) {
                    // Exact import legally outranks Steps 3-10 -> preserves exact resolution!
                    continue
                }
                conflicts.site(
                    'step2_exact_import_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, explicit import "${step12.qualifiedName}" would capture "${newName}" (Step 2).`
                )
                continue
            }
            if (step12.winner === 'disputed') {
                continue
            }

            // STEP 3: Nested functions
            if (hasNestedFunctionInScopeChain(ctx, newName)) {
                conflicts.site(
                    'step3_nested_function_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, nested function "${newName}" would capture "${newName}" (Step 3).`
                )
                continue
            }

            // STEP 4: Local functions
            const isDefiningFile = canonicalFileKey(caller.uri) === canonicalFileKey(targetDefUri)
            if (hasLocalFunctionInFile(caller.codeInfo, newName, isDefiningFile ? oldName : undefined)) {
                conflicts.site(
                    'step4_local_function_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, local function "${newName}" would capture "${newName}" (Step 4).`
                )
                continue
            }

            // STEP 5: Wildcard `import` statements (`import pkg.*`)
            const wildcard = wildcards.evaluate(
                ctx, loc, caller.uri, callerBaseName, postRenameQualified, findWorkspaceWildcard
            )
            if (wildcard === 'resolved' || wildcard === 'captured') {
                continue
            }

            // STEP 6: `private/` functions (caller folder or `@Class/private/`)
            const privateHit = await checkPrivateDirShadow(caller.dirPath)
            if (privateHit != null) {
                conflicts.site(
                    'step6_private_function_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, private function "${path.basename(privateHit)}" would capture "${newName}" (Step 6).`,
                    toCanonicalFileUri(privateHit)
                )
                continue
            }

            // STEP 7: Object functions (methods dispatched via argument class types / `@Class` methods)
            const argClass = classifyBareCallArgumentsForObjectDispatch(caller.sourceIndex, loc.range)
            const callerProbeIdx = callerDirProbeMap.get(caller.fileKey)
            const callerProbe = callerProbeIdx != null ? probeResults[callerProbeIdx] : undefined
            if (argClass === 'may_pass_object') {
                const method = findDispatchMethod(callerProbe?.entries ?? [], false) ?? firstDispatchClass
                if (method != null) {
                    conflicts.site(
                        'step7_object_function_capture',
                        caller.uri,
                        loc.range,
                        `At ${callerBaseName}:${loc.range.start.line + 1}, bare call with arguments could dispatch to object method (${method.detail}) instead of "${postRenameQualified}" (Step 7).`,
                        method.location.relatedUri
                    )
                    continue
                }
            } else if (argClass === 'primitive_only') {
                // Primitive literals (double/char/string/logical/cell) can still dispatch to @double/@char/@string/@logical methods
                const method = findDispatchMethod(callerProbe?.entries ?? [], true)
                if (method != null) {
                    conflicts.site(
                        'step7_object_function_capture',
                        caller.uri,
                        loc.range,
                        `At ${callerBaseName}:${loc.range.start.line + 1}, bare call with literal arguments could dispatch to primitive method (${method.detail}) instead of "${postRenameQualified}" (Step 7).`,
                        method.location.relatedUri
                    )
                    continue
                }
            }

            // STEP 8: Loaded Simulink models
            if (callerProbe?.hasLoadedSimulinkModel === true) {
                conflicts.site(
                    'step8_simulink_model_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, loaded Simulink model "${newName}" would capture "${newName}" (Step 8).`
                )
                continue
            }

            // STEP 9: Current folder (caller's directory for same-folder `.m`/`.p`/`.mlx`/`@Class`/`+pkg`)
            const curDirHit = await checkCurrentDirShadow(caller.dirPath)
            if (curDirHit != null) {
                conflicts.site(
                    'step9_current_folder_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, same-folder entry "${path.basename(curDirHit)}" would capture "${newName}" (Step 9).`,
                    toCanonicalFileUri(curDirHit)
                )
                continue
            }

            // STEP 10: Remaining MATLAB path (built-ins, path order)
            if (callerProbe != null) {
                if (callerProbe.isBuiltin) {
                    conflicts.site(
                        'step10_builtin_capture',
                        caller.uri,
                        loc.range,
                        `At ${callerBaseName}:${loc.range.start.line + 1}, MATLAB built-in "${newName}" would capture "${newName}" (Step 10).`
                    )
                    continue
                }
                for (const rawEntry of callerProbe.entries) {
                    const parsed = parseWhichEntry(rawEntry)
                    if (parsed.isNotFound || isCaseOnlySelfPath(parsed.fsPath)) {
                        continue
                    }
                    if (parsed.isBuiltin) {
                        conflicts.site(
                            'step10_builtin_capture',
                            caller.uri,
                            loc.range,
                            `At ${callerBaseName}:${loc.range.start.line + 1}, MATLAB built-in (${rawEntry}) would capture "${newName}" (Step 10).`
                        )
                        break
                    }
                    const isClassCtor = parsed.isClassFolderEntry && parsed.fsPath != null &&
                        path.basename(path.dirname(parsed.fsPath)).toLowerCase() === `@${newName.toLowerCase()}`
                    const { relatedUri } = probeLocation(parsed)
                    if (!parsed.isMethod || isClassCtor) {
                        conflicts.site(
                            'step10_path_capture',
                            caller.uri,
                            loc.range,
                            `At ${callerBaseName}:${loc.range.start.line + 1}, MATLAB path entry "${rawEntry}" would capture "${newName}" (Step 10).`,
                            relatedUri
                        )
                        break
                    }
                }
            }
        }
    }

    // Reverse wildcard-import capture check: if renaming `pkg.oldName -> pkg.newName` (or `Class.oldStatic -> Class.newStatic`),
    //     check every indexed workspace file that already has `import pkg.*` (or `import Class.*`) to ensure we do NOT
    //     silently hijack an existing unedited bare `newName` call in that scope (stopping if an earlier wildcard wins)!
    //     Uses the SAME per-scope lexical winners and unedited-reference ranges as 5c so an effective exact import
    //     always wins over a wildcard without rescanning mixed-import scopes.
    for (const rwPrep of reverseWildcardPreps) {
        const wsCodeInfo = rwPrep.codeInfo
        const wsSource = rwPrep.sourceIndex
        const wsScopes = rwPrep.scopes
        const importAnalysis = getWorkspaceImportAnalysis(rwPrep)
        const importProjection = importAnalysis.projection
        for (const ctx of wsScopes) {
            const snap = ctx.importTable.getScopeImports()
            const targetWcIdx = snap.wildcardPrefixes.indexOf(targetWildcardOwner)
            if (targetWcIdx < 0) {
                continue
            }
            const proj = importProjection.get(ctx.scope)
            const step12 = importAnalysis.resolve(ctx)
            if (step12.winner === 'disputed') {
                continue
            }
            const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
            if (
                proj?.introducesEffectiveImport === true &&
                step12.winner === 'exact_import' &&
                step12.qualifiedName === postRenameQualified
            ) {
                // A renamed exact import (Step 2) outranks this scope's wildcard import (Step 5):
                // select the exact-import hijack cause once per call site in both import orders.
                for (const refRange of uneditedBareRanges) {
                    conflicts.site(
                        'step2_import_hijack',
                        rwPrep.uri,
                        refRange,
                        `Renaming import to "${postRenameQualified}" would capture existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                    )
                }
                continue
            }
            const earlierWildcardWins = snap.wildcardPrefixes
                .slice(0, targetWcIdx)
                .some(earlierPrefix => findWorkspaceWildcard(`${earlierPrefix}.${newName}`) != null)
            // Check if higher precedence steps (or an earlier winning wildcard import) already shadow `newName` in this scope.
            // Uses own/shared scope variables (NOT unshared outer variables!) so nested `newName()`
            // calls with `import pkg.*` are never skipped.
            const ownVars = collectOwnScopeBoundVariables(ctx.scope, wsSource)
            if (
                ownVars.has(newName) ||
                proj?.hasEffectiveExactImport === true ||
                earlierWildcardWins ||
                hasNestedFunctionInScopeChain(ctx, newName) ||
                hasLocalFunctionInFile(wsCodeInfo, newName)
            ) {
                continue
            }
            for (const refRange of uneditedBareRanges) {
                conflicts.site(
                    'step5_wildcard_reverse_capture',
                    rwPrep.uri,
                    refRange,
                    `Renaming to "${postRenameQualified}" would hijack existing bare call "${newName}" via "import ${targetWildcardOwner}.*" at ${path.basename(tryGetNormalizedFsPath(rwPrep.uri) ?? rwPrep.uri)}:${refRange.start.line + 1}.`
                )
            }
        }
    }

    return conflicts.result()
}
