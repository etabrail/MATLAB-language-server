// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import type { Range } from 'vscode-languageserver'
import FileInfoIndex, {
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from '../indexing/FileInfoIndex'
import type { TargetDescriptor } from '../indexing/ReferenceTarget'
import { SourceIndex } from '../indexing/MatlabSourceRecovery'
import { classifyClassFolderRelation } from '../indexing/WorkspaceAnalysisSnapshot'
import { prepareCanonicalFolderKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import type { RenameValidationInput, RenameValidationOutcome } from './RenameValidation'
import {
    ValidatorScopeContext,
    collectValidatorScopes,
    findEnclosingValidatorScope,
    collectOwnScopeBoundVariables,
    resolveScopeVariableBindings,
    hasNestedFunctionInScopeChain,
    ProposedExactImport,
    resolveLexicalStep1Or2,
    FileImportPrecedenceAnalysis,
    hasLocalFunctionInFile,
    bindingConflictMessage,
    collectUneditedBareReferencesInScope,
    classifyBareCallArgumentsForObjectDispatch,
    isPrecededByMemberDot
} from './RenameScopes'
import { checkDirHasShadowingEntry } from './RenamePaths'
import { RenameConflicts } from './RenameConflicts'
import { CollisionLocation, RenameProbeBatch } from './RenameProbeBatch'
import { RenameWildcards } from './RenameWildcards'

type ClassTarget = Extract<TargetDescriptor, { kind: 'local_class' | 'private_static_method' }>

/** Check edited sites and existing bare calls in the class and its private helpers. */
export async function validateClassReferences (input: RenameValidationInput<ClassTarget>): Promise<RenameValidationOutcome> {
    const { target, targetUri, oldName, newName, edits, fileInfoIndex, documentManager, eligibleWorkspaceKeys, renameEnvProvider } = input
    const conflicts = new RenameConflicts()
    const wildcards = new RenameWildcards(input, conflicts)
    const probes = new RenameProbeBatch()
    const classKey = target.canonicalClassDefKey
    const classFileKeys = new Set<string>([
        classKey,
        ...fileInfoIndex.getClassContributionKeys(classKey)
    ])
    // Include ALL files belonging to `@Class/` (including unedited `@Class/private/*.m` helpers!)
    const classEntryForFolder = fileInfoIndex.getEntryByCanonicalKey(classKey)
    let classDefFolder = classEntryForFolder?.status === 'ok' ? classEntryForFolder.codeInfo?.classDefFolder : undefined
    if (classDefFolder == null && classEntryForFolder != null) {
        const cFs = tryGetNormalizedFsPath(classEntryForFolder.uri)
        if (cFs != null && path.basename(path.dirname(cFs)).startsWith('@')) {
            classDefFolder = toCanonicalFileUri(path.dirname(cFs))
        }
    }
    if (classDefFolder != null) {
        const folder = prepareCanonicalFolderKey(classDefFolder)
        for (const entry of fileInfoIndex.getEntriesWithinFolder(folder, false)) {
            if (classifyClassFolderRelation(entry.uri, classDefFolder) !== 'none') {
                classFileKeys.add(entry.canonicalKey)
            }
        }
    }
    // Include any additional files that hold edited locations
    for (const group of edits.fileGroups) {
        classFileKeys.add(group.fileKey)
    }

    // Pre-prepare scopes & batched MVM wildcard collision probes across all class files
    interface ClassFilePrep {
        readonly cKey: string
        readonly cEntry: NonNullable<ReturnType<FileInfoIndex['getEntryByCanonicalKey']>>
        readonly cCodeInfo: MatlabCodeInfo
        readonly cSource: SourceIndex | null
        readonly cDirPath: string
        readonly cBaseName: string
        readonly cScopes: readonly ValidatorScopeContext[]
    }
    const classPreps: ClassFilePrep[] = []
    const skipSelfWildcardQualified = target.kind === 'private_static_method'
        ? `${target.qualifiedClassName}.${newName}`
        : null

    for (const cKey of classFileKeys) {
        const cEntry = fileInfoIndex.getEntryByCanonicalKey(cKey)
        const cCodeInfo = cEntry?.status === 'ok' ? cEntry.codeInfo : undefined
        const cSource = cEntry != null ? SourceIndex.forOpenDocumentUri(cEntry.uri, fileInfoIndex, documentManager) : null
        if (cEntry == null || cCodeInfo == null) {
            continue
        }
        const cFsPath = tryGetNormalizedFsPath(cEntry.uri) ?? ''
        const cDirPath = cFsPath.length > 0 ? path.dirname(cFsPath) : ''
        const cBaseName = path.basename(cFsPath.length > 0 ? cFsPath : cEntry.uri)
        const cScopes = collectValidatorScopes(cCodeInfo, cSource)
        classPreps.push({ cKey, cEntry, cCodeInfo, cSource, cDirPath, cBaseName, cScopes })

        if (target.kind === 'private_static_method' || target.memberKind === 'method') {
            for (const ctx of cScopes) {
                const snap = ctx.importTable.getScopeImports()
                for (const wPrefix of snap.wildcardPrefixes) {
                    const wcQualified = `${wPrefix}.${newName}`
                    if (wcQualified !== skipSelfWildcardQualified && wildcards.workspaceSymbolUri(wcQualified) == null) {
                        probes.addWildcard(wcQualified)
                    }
                }
            }
        }
    }

    const batch = await probes.run(renameEnvProvider, 'class')
    if (!batch.ok) return batch
    const findClassWildcard = (qualified: string): CollisionLocation | undefined => wildcards.find(qualified, batch)

    const classImportAnalyses = new Map<string, FileImportPrecedenceAnalysis>()
    if (target.kind === 'private_static_method') {
        const oldQualifiedStatic = `${target.qualifiedClassName}.${oldName}`
        const postQualifiedStatic = `${target.qualifiedClassName}.${newName}`

        // Check `+Class/newName.m` namespace precedence inside workspace for `Class.newName`
        if (eligibleWorkspaceKeys != null) {
            for (const wsKey of eligibleWorkspaceKeys) {
                const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
                if (e?.status !== 'ok' || e.codeInfo == null) {
                    continue
                }
                if (e.codeInfo.package === target.qualifiedClassName) {
                    const fn = e.codeInfo.globalScopeInfo.functionScopes.get(newName)
                    const cls = e.codeInfo.globalScopeInfo.classScope
                    if (fn?.isPublic === true || cls?.classdefInfo?.declarationNameId.name === newName) {
                        conflicts.destination(
                            'namespace_precedence_shadowing',
                            e.uri,
                            `Private static method "${postQualifiedStatic}" would be shadowed by namespace member in "${e.uri}".`,
                            target.classDefUri
                        )
                    }
                }
            }
        }

        for (const { cKey, cEntry, cCodeInfo, cSource, cDirPath, cBaseName, cScopes } of classPreps) {
            let importAnalysis = classImportAnalyses.get(cKey)
            if (importAnalysis == null) {
                importAnalysis = new FileImportPrecedenceAnalysis(
                    cScopes, cCodeInfo, cEntry.uri, cSource, oldName, newName,
                    oldQualifiedStatic, postQualifiedStatic, edits
                )
                classImportAnalyses.set(cKey, importAnalysis)
            }
            const importProjection = importAnalysis.projection

            // Emit direct same-scope import clashes first at the pre-existing import's identifier.
            for (const ctx of cScopes) {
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

            // Second pass: same-scope exact-import legality + reverse exact/wildcard capture
            let variableBindings: ReadonlyMap<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, Range> | undefined
            for (const ctx of cScopes) {
                const proj = importProjection.get(ctx.scope)
                const ownVars = collectOwnScopeBoundVariables(ctx.scope, cSource)
                if (proj?.introducesDirectImport === true) {
                    if (ownVars.has(newName) && cSource != null) {
                        variableBindings ??= resolveScopeVariableBindings(cScopes, cSource, newName)
                        const variableRange = variableBindings.get(ctx.scope)
                        if (variableRange != null) {
                            conflicts.binding('variable', cEntry.uri, variableRange, bindingConflictMessage('variable', oldName, newName, targetUri, ctx))
                        }
                    }
                    if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                        const nestedFn = ctx.scope.functionScopes.get(newName)
                        if (nestedFn?.functionScopeInfo != null) {
                            conflicts.binding(
                                'nested_function',
                                cEntry.uri,
                                nestedFn.functionScopeInfo.declarationNameId.range,
                                bindingConflictMessage('nested_function', oldName, newName, targetUri, ctx)
                            )
                        }
                    }
                }

                const step12 = importAnalysis.resolve(ctx)
                if (
                    proj?.introducesEffectiveImport === true &&
                    step12.winner === 'exact_import' &&
                    step12.qualifiedName === postQualifiedStatic
                ) {
                    const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                    for (const refRange of uneditedBareRanges) {
                        conflicts.site(
                            'step2_import_hijack',
                            cEntry.uri,
                            refRange,
                            `Renaming import to "${postQualifiedStatic}" would capture existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                        )
                    }
                }

                // Reverse wildcard capture if this scope has `import Class.*` (including unedited `@Class/private` helpers!)
                // Uses own/shared scope variables (NOT unshared outer variables) and stops if an earlier wildcard
                // import already supplies `newName` (matching MATLAB's top-to-bottom wildcard import order).
                const snap = ctx.importTable.getScopeImports()
                const targetWcIdx = snap.wildcardPrefixes.indexOf(target.qualifiedClassName)
                if (targetWcIdx >= 0) {
                    const earlierWildcardWins = snap.wildcardPrefixes
                        .slice(0, targetWcIdx)
                        .some(earlierPrefix => findClassWildcard(`${earlierPrefix}.${newName}`) != null)
                    const shadowedByHigher =
                        ownVars.has(newName) ||
                        proj?.hasEffectiveExactImport === true ||
                        earlierWildcardWins ||
                        hasNestedFunctionInScopeChain(ctx, newName) ||
                        hasLocalFunctionInFile(cCodeInfo, newName)
                    if (!shadowedByHigher) {
                        const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                        for (const refRange of uneditedBareRanges) {
                            conflicts.site(
                                'step5_wildcard_reverse_capture',
                                cEntry.uri,
                                refRange,
                                `Renaming to "${postQualifiedStatic}" would hijack existing bare call "${newName}" via "import ${target.qualifiedClassName}.*" at ${cBaseName}:${refRange.start.line + 1}.`
                            )
                        }
                    }
                }
            }

            // Check every bare edited site inside this class file (Steps 1-6)
            for (const edit of edits.getFile(cKey)?.edits ?? []) {
                const loc = edit.location
                if (edit.role === 'declaration' || edit.role === 'import' || edit.role === 'metaclass' || edit.role === 'layout') {
                    continue
                }
                if (isPrecededByMemberDot(cSource, loc.range)) {
                    continue
                }
                const ctx = findEnclosingValidatorScope(cScopes, loc.range.start)
                if (ctx.scope instanceof MatlabFunctionScopeInfo && isPositionWithinRange(loc.range.start, ctx.scope.declarationNameId.range)) {
                    continue
                }
                const step12 = importAnalysis.resolve(ctx)
                if (step12.winner === 'variable') {
                    conflicts.site(
                        'step1_variable_capture',
                        loc.uri,
                        loc.range,
                        `At ${cBaseName}:${loc.range.start.line + 1}, renamed private static call "${newName}" would be captured by variable "${newName}" (Step 1).`
                    )
                    continue
                }
                if (step12.winner === 'exact_import') {
                    if (step12.qualifiedName === postQualifiedStatic) {
                        continue
                    }
                    conflicts.site(
                        'step2_exact_import_capture',
                        loc.uri,
                        loc.range,
                        `At ${cBaseName}:${loc.range.start.line + 1}, explicit import "${step12.qualifiedName}" would capture "${newName}" (Step 2).`
                    )
                    continue
                }
                if (step12.winner === 'disputed') {
                    continue
                }
                if (hasNestedFunctionInScopeChain(ctx, newName)) {
                    conflicts.site(
                        'step3_nested_function_capture',
                        loc.uri,
                        loc.range,
                        `At ${cBaseName}:${loc.range.start.line + 1}, nested function "${newName}" would capture "${newName}" (Step 3).`
                    )
                    continue
                }
                if (hasLocalFunctionInFile(cCodeInfo, newName)) {
                    conflicts.site(
                        'step4_local_function_capture',
                        loc.uri,
                        loc.range,
                        `At ${cBaseName}:${loc.range.start.line + 1}, local function "${newName}" would capture "${newName}" (Step 4).`
                    )
                    continue
                }
                const wildcard = wildcards.evaluate(
                    ctx, loc, cEntry.uri, cBaseName, postQualifiedStatic, findClassWildcard
                )
                if (wildcard === 'resolved' || wildcard === 'captured') {
                    continue
                }
                if (cDirPath.length > 0) {
                    const privHit = await checkDirHasShadowingEntry(path.join(cDirPath, 'private'), newName, {
                        checkAtClass: false,
                        checkPlusPkg: false
                    })
                    if (privHit != null) {
                        conflicts.site(
                            'step6_private_function_capture',
                            loc.uri,
                            loc.range,
                            `At ${cBaseName}:${loc.range.start.line + 1}, private helper "${path.basename(privHit)}" would capture "${newName}" (Step 6).`,
                            toCanonicalFileUri(privHit)
                        )
                    }
                }
            }
        }
    } else if (target.kind === 'local_class' && target.memberKind === 'method') {
        // Check class methods' bare calls/local vars/imports/wildcards/private helpers won't capture or collide with renamed private method
        for (const { cKey, cEntry, cCodeInfo, cSource, cDirPath, cBaseName, cScopes } of classPreps) {
            const exactImportByScope = new Map<ValidatorScopeContext['scope'], { readonly proposed: ProposedExactImport }>()
            for (const ctx of cScopes) {
                const qName = ctx.importTable.getOwnExactByAlias().get(newName)
                const proposed: ProposedExactImport = qName != null
                    ? { kind: 'unique', qualifiedName: qName, introduced: false }
                    : { kind: 'absent' }
                exactImportByScope.set(ctx.scope, { proposed })
            }
            const privateDirHit = cDirPath.length > 0
                ? await checkDirHasShadowingEntry(path.join(cDirPath, 'private'), newName, {
                    checkAtClass: false,
                    checkPlusPkg: false
                })
                : null

            for (const edit of edits.getFile(cKey)?.edits ?? []) {
                const loc = edit.location
                if (edit.role === 'declaration' || edit.role === 'layout') {
                    continue
                }
                if (isPrecededByMemberDot(cSource, loc.range)) {
                    continue
                }
                const ctx = findEnclosingValidatorScope(cScopes, loc.range.start)
                if (ctx.scope instanceof MatlabFunctionScopeInfo && isPositionWithinRange(loc.range.start, ctx.scope.declarationNameId.range)) {
                    continue
                }
                const step12 = resolveLexicalStep1Or2(ctx, newName, exactImportByScope, cSource)
                if (step12.winner === 'variable') {
                    conflicts.site(
                        'step1_variable_capture',
                        loc.uri,
                        loc.range,
                        `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by variable "${newName}".`
                    )
                    continue
                }
                if (step12.winner === 'exact_import') {
                    conflicts.site(
                        'step2_exact_import_capture',
                        loc.uri,
                        loc.range,
                        `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by explicit import "${step12.qualifiedName}".`
                    )
                    continue
                }
                if (hasNestedFunctionInScopeChain(ctx, newName)) {
                    conflicts.site(
                        'step3_nested_function_capture',
                        loc.uri,
                        loc.range,
                        `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by nested function "${newName}".`
                    )
                    continue
                }
                if (hasLocalFunctionInFile(cCodeInfo, newName)) {
                    conflicts.site(
                        'step4_local_function_capture',
                        loc.uri,
                        loc.range,
                        `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by local function "${newName}".`
                    )
                    continue
                }
                const wildcard = wildcards.evaluate(
                    ctx, loc, cEntry.uri, cBaseName, null, findClassWildcard
                )
                if (wildcard === 'captured') {
                    continue
                }
                if (privateDirHit != null) {
                    conflicts.site(
                        'step6_private_function_capture',
                        loc.uri,
                        loc.range,
                        `At ${cBaseName}:${loc.range.start.line + 1}, private function "${path.basename(privateDirHit)}" would capture "${newName}" (Step 6) ahead of object method dispatch (Step 7).`,
                        toCanonicalFileUri(privateDirHit)
                    )
                }
            }
            // Check if renaming private method to `newName` would hijack any existing bare `newName` call
            // reaching Step 7 (respecting full Steps 1-6 precedence and computed object arguments like `newM(C())`!).
            for (const ctx of cScopes) {
                const step12 = resolveLexicalStep1Or2(ctx, newName, exactImportByScope, cSource)
                if (step12.winner !== 'none') {
                    continue
                }
                const scopeImports = ctx.importTable.getScopeImports()
                const shadowedByWildcard = scopeImports.wildcardPrefixes.some(
                    wPrefix => findClassWildcard(`${wPrefix}.${newName}`) != null
                )
                if (
                    shadowedByWildcard ||
                    hasNestedFunctionInScopeChain(ctx, newName) ||
                    hasLocalFunctionInFile(cCodeInfo, newName) ||
                    privateDirHit != null
                ) {
                    continue
                }
                const uneditedBareRanges = collectUneditedBareReferencesInScope(
                    ctx, cCodeInfo, cEntry.uri, cSource, newName, edits, cScopes
                )
                for (const refRange of uneditedBareRanges) {
                    if (classifyBareCallArgumentsForObjectDispatch(cSource, refRange) === 'may_pass_object') {
                        conflicts.site(
                            'step7_object_function_capture',
                            cEntry.uri,
                            refRange,
                            `Renaming private method "${oldName}" to "${newName}" could intercept existing call "${newName}" at line ${refRange.start.line + 1}.`
                        )
                    }
                }
            }
        }
    }

    return conflicts.result()
}
