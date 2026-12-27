// Copyright 2026 The MathWorks, Inc.

import { Location, Position, Range } from 'vscode-languageserver'
import { MatlabFunctionScopeInfo } from '../../indexing/FileInfoIndex'
import {
    findEnclosingScopeContext,
    parseEventDeclarations,
    parsePersistentDeclarations,
    recoverClassRefMember,
    recoverDottedChainAt,
    skipHorizontalWhitespaceAndContinuations,
    splitClassRefComponents
} from '../../indexing/MatlabSourceRecovery'
import { createFileExternalTarget, createMetadataExternalTarget } from './ExternalTarget'
import { analyzeFileMetaClassReferences } from '../../indexing/DynamicDispatchAnalyzer'
import { findDefinitions, RequestType } from '../../indexing/SymbolSearchService'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'
import {
    DefinitionWithStatusResult,
    PreparedDefinitionSession,
    ambiguousDefinition,
    deduplicateLocations,
    getPreferredMethodLocation,
    getClassdefDeclarationLocation
} from './DefinitionResults'
import { hasEnclosingVariableBinding, inspectSuperclassDispatchAtPosition } from './DefinitionSyntax'
import type { DefinitionContext } from './DefinitionContext'
import type { DefinitionMembers } from './DefinitionMembers'
import type { DefinitionReceivers } from './DefinitionReceivers'
import type { DefinitionNames } from './DefinitionNames'

/** Resolve positions against the scope and source snapshot of a prepared definition session. */
export function createPositionResolver (
    context: DefinitionContext,
    members: DefinitionMembers,
    receivers: DefinitionReceivers,
    names: DefinitionNames
): PreparedDefinitionSession['resolveAtPosition'] {
    const {
        canonicalUri, codeInfo, deps, documentManager, isUriInWorkspace, ownedScopes, resolveClassByName,
        resolveExternalMFileLocation, resolvePrivateFile, sourceIndex, trackedView
    } = context
    const { resolveMember } = members
    const { resolveVariableMemberChain } = receivers
    const { resolveBareOrDottedCall, resolveWithImportsAndPackageCheck } = names
    let metaAnalysis: ReturnType<typeof analyzeFileMetaClassReferences> | undefined

    const findLocalDefinitions = async (position: Position): Promise<Location[]> =>
        await findDefinitions(
            canonicalUri, position, deps.fileInfoIndex, documentManager, deps.pathResolver,
            deps.indexer, RequestType.Definition, trackedView
        )

    return async (position: Position): Promise<DefinitionWithStatusResult> => {
        const enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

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
            metaAnalysis ??= analyzeFileMetaClassReferences(codeInfo, sourceIndex, ownedScopes)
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
                const member = await resolveMember(resolvedSuper, superDispatch.methodName)
                if (member != null) return member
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
                    const localDefs = await findLocalDefinitions(position)
                    if (localDefs.length > 0) {
                        return { locations: deduplicateLocations(localDefs), status: 'resolved' }
                    }
                    return { locations: [], status: 'not_found', reason: `No local definition found for variable "${recovered.components[0].name}".` }
                }
                return await resolveVariableMemberChain(
                    recovered.components,
                    selectedIdx,
                    enclosingCtx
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
                        const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                        return await resolveWithImportsAndPackageCheck(
                            allComponents,
                            selectedIdx,
                            refCtx.importTable.getScopeImports(),
                            false
                        )
                    }
                }

                if (isPositionWithinRange(position, classRef.range)) {
                    const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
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

                // Check Step 1: Enclosing variable shadowing (excluding `@fn` handles)
                if (
                    !recovered.isFunctionHandle &&
                    hasEnclosingVariableBinding(recovered.components[0].name, enclosingCtx, sourceIndex)
                ) {
                    if (selectedIdx === 0) {
                        const localDefs = await findLocalDefinitions(position)
                        if (localDefs.length > 0) {
                            return { locations: deduplicateLocations(localDefs), status: 'resolved' }
                        }
                        return { locations: [], status: 'not_found' }
                    }
                    return await resolveVariableMemberChain(recovered.components, selectedIdx, enclosingCtx)
                }

                return await resolveBareOrDottedCall(
                    recovered.components,
                    selectedIdx,
                    recovered.isFunctionHandle,
                    ref.firstArgIdName,
                    enclosingCtx
                )
            }
        }

        // =====================================================================
        // STEP 9: Fallback to legacy SymbolSearchService for any remaining in-file edge cases
        // =====================================================================
        const fallbackLocs = await findLocalDefinitions(position)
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
}
