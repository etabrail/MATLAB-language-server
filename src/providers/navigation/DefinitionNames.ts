// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, Position, Range, ResponseError } from 'vscode-languageserver'
import { MatlabFunctionScopeInfo, NamedRange } from '../../indexing/FileInfoIndex'
import {
    ActiveImportsSnapshot,
    findEnclosingScopeContext,
    ScopeImportTable,
    ScopedVisitContext,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import {
    createBuiltinExternalTarget,
    createFileExternalTarget,
    createMetadataExternalTarget,
    ExternalFileTargetKind,
    ExternalMetadataTargetKind,
    externalTargetKey
} from './ExternalTarget'
import { getImportAmbiguityForAlias, ResolvedClassHandle } from '../../indexing/StaticReceiverTypeResolver'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import {
    DefinitionCandidateInfo,
    PreparedDefinitionSession,
    DefinitionWithStatusResult,
    ambiguousDefinition,
    getClassdefDeclarationLocation
} from './DefinitionResults'
import type { DefinitionContext } from './DefinitionContext'
import type { DefinitionMembers } from './DefinitionMembers'
import type { DefinitionReceivers } from './DefinitionReceivers'

export interface DefinitionNames {
    readonly resolveBareOrDottedCall: (
        components: readonly NamedRange[],
        selectedIdx: number,
        isFunctionHandle: boolean,
        firstArgIdName: string | undefined,
        ctx: ScopedVisitContext
    ) => Promise<DefinitionWithStatusResult>
    readonly resolveWithImportsAndPackageCheck: (
        allComponents: readonly NamedRange[],
        selectedIdx: number,
        activeImports: ActiveImportsSnapshot | null,
        allowPrivate: boolean,
        options?: { readonly wildcardOnly?: boolean, readonly allowBuiltin?: boolean }
    ) => Promise<DefinitionWithStatusResult>
    readonly resolveNameInScope: PreparedDefinitionSession['resolveNameInScope']
}

/** Resolve bare calls, qualified names and imports using the same MATLAB precedence rules. */
export function createDefinitionNames (
    context: DefinitionContext,
    members: DefinitionMembers,
    receivers: DefinitionReceivers
): DefinitionNames {
    const {
        canonicalUri, codeInfo, deps, documentManager, ensureFileIndexed, isUriInWorkspace, ownedScopes,
        pathEpoch, readEntry, resolveClassByName, resolveExpressionFile, resolveExternalMFileLocation,
        resolvePrivateFile, skipBuiltinFallback, trackedView
    } = context
    const { resolveMember } = members
    const { resolveStaticReceiverClass } = receivers

    // Resolve a qualified (or single-name) symbol expression on disk/path/MVM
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
                    const member = await resolveMember(ownerHandle, selectedName)
                    if (member != null) return member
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
            if (deps.externalMetadataProvider != null) {
                const metaRes = await deps.externalMetadataProvider.getMetadata(expr, pathEpoch)
                if (metaRes.status === 'ok') {
                    qualifiedName = metaRes.metadata.name
                    finalKind = 'class'
                } else if (expr.includes('.')) {
                    const lastDot = expr.lastIndexOf('.')
                    const clsPrefix = expr.slice(0, lastDot)
                    const memName = expr.slice(lastDot + 1)
                    const clsMeta = await deps.externalMetadataProvider.getMetadata(clsPrefix, pathEpoch)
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
                const member = await resolveMember(resolvedClass, memberName)
                if (member != null) return member
            }
        }

        // 4. Built-in / MVM-only external class fallback (no .m path returned by PathResolver)
        if (deps.externalMetadataProvider != null) {
            const metaRes = await deps.externalMetadataProvider.getMetadata(expr, pathEpoch)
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
            typeof deps.pathResolver.checkBuiltins === 'function'
        ) {
            const confirmed = await deps.pathResolver.checkBuiltins([expr])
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

    // Resolve expression with optional scope imports & package-segment detection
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

    const resolveBareOrDottedCall = async (
        components: readonly NamedRange[],
        selectedIdx: number,
        isFunctionHandle: boolean,
        firstArgIdName: string | undefined,
        ctx: ScopedVisitContext
    ): Promise<DefinitionWithStatusResult> => {
        const leadingComp = components[0]
        if (components.length === 1 && selectedIdx === 0) {
            const bareName = leadingComp.name
            const scopeImports = ctx.importTable.getScopeImports()

            if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                const frameScopes: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
                const frameTables: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]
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
                const ownAmbiguity = ctx.importTable.getOwnAmbiguityForAlias(bareName)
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
                const wildcard = await resolveWithImportsAndPackageCheck(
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
                if (wildcard.status === 'resolved' || wildcard.status === 'external' || wildcard.status === 'ambiguous') {
                    return wildcard
                }
            }

            // Step 6: Enclosing folder `private/` (or `@Class/private/`) helper ONLY
            const privHit = await resolveSingleQualifiedExpression(bareName, bareName, canonicalUri, true, true)
            if (privHit !== 'not_found' && privHit !== 'directory') {
                return privHit
            }

            // Step 7: Function-syntax object method call `method(obj, ...)`
            if (!isFunctionHandle && firstArgIdName != null) {
                const firstArgClass = await resolveStaticReceiverClass(firstArgIdName, ctx)
                if (firstArgClass.kind === 'ambiguous') {
                    return ambiguousDefinition(firstArgClass.ambiguityCodes, firstArgClass.candidates)
                }
                if (firstArgClass.kind === 'workspace_class' || firstArgClass.kind === 'external_class') {
                    const member = await resolveMember(firstArgClass, bareName, true)
                    if (member != null) return member
                }
            }

            // Steps 8–10: Class / path / external fallback
            return await resolveWithImportsAndPackageCheck(components, 0, null, false, { allowBuiltin: true })
        }

        // Multi-component dotted reference
        return await resolveWithImportsAndPackageCheck(
            components,
            selectedIdx,
            ctx.importTable.getScopeImports(),
            false
        )
    }

    const resolveNameInScope = async (
        dottedName: string,
        scopePosition: Position,
        options?: { isFunctionHandle?: boolean }
    ): Promise<DefinitionWithStatusResult> => {
        const ctx = findEnclosingScopeContext(ownedScopes, scopePosition)
        const parts = dottedName.split('.').filter(p => p.length > 0)
        if (parts.length === 0) {
            return { locations: [], status: 'not_found', reason: `Empty target name "${dottedName}".` }
        }
        const dummyRange = Range.create(scopePosition, scopePosition)
        const components: NamedRange[] = parts.map(name => ({ name, range: dummyRange }))
        return await resolveBareOrDottedCall(
            components,
            components.length - 1,
            options?.isFunctionHandle ?? false,
            undefined,
            ctx
        )
    }

    return { resolveBareOrDottedCall, resolveWithImportsAndPackageCheck, resolveNameInScope }
}
