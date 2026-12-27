// Copyright 2026 The MathWorks, Inc.

import { Location, Position } from 'vscode-languageserver'
import { MatlabClassdefInfo } from '../../indexing/FileInfoIndex'
import { AmbiguityCode, normalizeAmbiguityCodes } from './MatlabNavigationProtocol'
import {
    AccessAttributeValue,
    classifyMethodAttributes,
    getScopeUri,
    parseEventDeclarations
} from '../../indexing/MatlabSourceRecovery'
import {
    createFileExternalTarget,
    createMetadataExternalTarget,
    ExternalMetadataTargetKind,
    ExternalTarget,
    externalTargetKey
} from './ExternalTarget'
import { ResolvedClassHandle } from '../../indexing/StaticReceiverTypeResolver'
import { parseTypedProperties } from '../../indexing/DynamicDispatchAnalyzer'
import { canonicalFileKey, toCanonicalFileUri } from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import {
    DefinitionUnsupportedCause,
    DefinitionCandidateInfo,
    DefinitionWithStatusResult,
    ambiguousDefinition,
    deduplicateLocations,
    getPreferredMethodLocation
} from './DefinitionResults'
import type { DefinitionContext } from './DefinitionContext'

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

type HierarchyClass = Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>

interface InheritedHit {
    readonly definingClass: HierarchyClass
    readonly definingQualifiedName?: string
}

export interface DefinitionMembers {
    readonly resolveMember: (
        owner: HierarchyClass,
        name: string,
        instanceDispatchOnly?: boolean
    ) => Promise<DefinitionWithStatusResult | null>
    readonly resolveTypedPropertyClass: (
        ownerClass: HierarchyClass,
        propName: string
    ) => Promise<ResolvedClassHandle>
}

/** Resolve direct and inherited members against the calling class and its access rights. */
export function createDefinitionMembers (context: DefinitionContext): DefinitionMembers {
    const {
        codeInfo, canonicalUri, resolveClassByName, isUriInWorkspace,
        resolveExpressionFile, resolveExternalMFileLocation
    } = context
    // Caller Class Context & Access Checking (for Step 7 instance dispatch)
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

    // Look up member on a single workspace class (methods, properties, enums, events)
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

    // Collect strict ancestor keys/names of a class in O(V + E) for diamond dominance pruning
    const collectTransitiveAncestorsOfClass = async (
        cls: HierarchyClass
    ): Promise<{ keys: Set<string>, names: Set<string> }> => {
        const keys = new Set<string>()
        const names = new Set<string>()
        const startKey = cls.kind === 'workspace_class' ? cls.canonicalKey : `ext:${cls.qualifiedName}`
        const visited = new Set<string>([startKey])
        const queue: HierarchyClass[] = [cls]

        while (queue.length > 0) {
            const cur = queue.shift() as HierarchyClass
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

    // A subclass wins only when the two classes do not inherit from each other.
    const pruneOverrides = async <T extends InheritedHit>(hits: T[]): Promise<T[]> => {
        if (hits.length < 2) return hits
        const ancestors = await Promise.all(hits.map(hit => collectTransitiveAncestorsOfClass(hit.definingClass)))
        const reaches = (i: number, j: number): boolean => {
            const { definingClass, definingQualifiedName } = hits[j]
            const name = definingQualifiedName ?? definingClass.qualifiedName
            const key = definingClass.kind === 'workspace_class' ? definingClass.canonicalKey : `ext:${name}`
            return ancestors[i].keys.has(key) || ancestors[i].names.has(name)
        }
        return hits.filter((_, j) => !hits.some((__, i) => i !== j && reaches(i, j) && !reaches(j, i)))
    }

    // Upward Class Hierarchy Member Lookup (O(V + E) with cyclic-diamond & override handling)
    const resolveMemberInClassHierarchy = async (
        startClass: HierarchyClass,
        memberName: string,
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
        const queue: HierarchyClass[] = [startClass]
        const workspaceHits = new Map<string, WorkspaceMemberHit>()
        const externalHits = new Map<string, ExternalMemberHit>()
        const ambiguousCodes = new Set<AmbiguityCode>()
        const ambiguousCandidates: DefinitionCandidateInfo[] = []
        let firstUnsupported: Extract<ResolvedMemberOutcome, { kind: 'unsupported' }> | undefined

        while (queue.length > 0) {
            const cur = queue.shift() as HierarchyClass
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

        const survivingHits = await pruneOverrides<MemberHit>([
            ...workspaceHits.values(),
            ...externalHits.values()
        ])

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

    // Resolve property declared type along a class hierarchy (O(V + E), cyclic-diamond safe)
    const resolveTypedPropertyClass = async (
        ownerClass: HierarchyClass,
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

        const survivingHits = await pruneOverrides(hits)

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

    // Missing members let the caller continue with its own fallback.
    const resolveMember = async (
        owner: HierarchyClass,
        name: string,
        instanceDispatchOnly = false
    ): Promise<DefinitionWithStatusResult | null> => {
        const memberOutcome = await resolveMemberInClassHierarchy(owner, name, instanceDispatchOnly)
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
        return null
    }

    return { resolveMember, resolveTypedPropertyClass }
}
