// Copyright 2026 The MathWorks, Inc.

import { Location, Position } from 'vscode-languageserver'
import { MatlabFunctionScopeInfo, NamedRange } from '../../indexing/FileInfoIndex'
import { findEnclosingScopeContext, ScopedVisitContext } from '../../indexing/MatlabSourceRecovery'
import {
    extractSingleAssignmentConstructorExpr,
    getOwnOrInheritedVariableScope,
    getRootBodyAssignments,
    hasNestedMutationOfVar,
    hasScopeDynamicTaint,
    ResolvedClassHandle,
    resolveStaticReceiverClass as resolveSharedStaticReceiverClass
} from '../../indexing/StaticReceiverTypeResolver'
import { toCanonicalFileUri } from '../../utils/CanonicalUriUtils'
import { PreparedDefinitionSession, DefinitionWithStatusResult, ambiguousDefinition, deduplicateLocations } from './DefinitionResults'
import { inspectArgumentsDefaultInitializer } from './DefinitionSyntax'
import type { DefinitionContext } from './DefinitionContext'
import type { DefinitionMembers } from './DefinitionMembers'

export interface DefinitionReceivers {
    readonly resolveStaticReceiverClass: (
        varName: string,
        ctx: ScopedVisitContext
    ) => Promise<ResolvedClassHandle>
    readonly resolveVariableMemberChain: (
        components: readonly NamedRange[],
        selectedIdx: number,
        ctx: ScopedVisitContext
    ) => Promise<DefinitionWithStatusResult>
    readonly resolveReceiverClassAtScope: PreparedDefinitionSession['resolveReceiverClassAtScope']
}

/** Cache static receiver types per scope and follow typed fields in dotted references. */
export function createDefinitionReceivers (context: DefinitionContext, members: DefinitionMembers): DefinitionReceivers {
    const { codeInfo, canonicalUri, sourceIndex, ownedScopes, classResolutionDeps } = context
    const { resolveTypedPropertyClass, resolveMember } = members
    const staticReceiverCache = new Map<string, ResolvedClassHandle>()

    // Resolve static receiver class of a variable (`obj` in `obj.member`)
    const resolveStaticReceiverClass = async (
        varName: string,
        ctx: ScopedVisitContext
    ): Promise<ResolvedClassHandle> => {
        const cacheKey = `${ctx.scopeKey}\0${varName}`
        const cached = staticReceiverCache.get(cacheKey)
        if (cached != null) {
            return cached
        }
        const res = await resolveSharedStaticReceiverClass(
            varName,
            ctx,
            codeInfo,
            canonicalUri,
            sourceIndex,
            ownedScopes,
            classResolutionDeps
        )
        staticReceiverCache.set(cacheKey, res)
        return res
    }

    // Guarded local struct-field write fallback (used for untyped/struct receivers)
    const resolveLocalStructFieldWrites = (
        varName: string,
        components: readonly NamedRange[],
        selectedIdx: number,
        ctx: ScopedVisitContext,
        isProvenStruct: boolean
    ): DefinitionWithStatusResult | null => {
        const ownerScope = getOwnOrInheritedVariableScope(varName, ctx, sourceIndex)
        if (hasScopeDynamicTaint(ownerScope)) {
            return null
        }
        if (ownerScope instanceof MatlabFunctionScopeInfo && hasNestedMutationOfVar(ownerScope, varName)) {
            return null
        }
        const varInfo = ownerScope.variables.get(varName)
        if (varInfo == null) {
            return null
        }
        if (!isProvenStruct && ownerScope instanceof MatlabFunctionScopeInfo) {
            // Reject untyped input parameters whose `arguments` block gives a non-struct
            // default initializer (e.g. `s = ClassB()`) or an explicit non-struct class type.
            if (inspectArgumentsDefaultInitializer(varName, ownerScope, sourceIndex) === 'non_struct') {
                return null
            }
        }
        const rootDefs = getRootBodyAssignments(varName, ownerScope, sourceIndex)
        if (rootDefs.length > 1) {
            // Conflicting root reassignments (e.g. `obj = ClassA(); obj = ClassB(); obj.field = 1`) fail closed!
            return null
        }
        if (rootDefs.length === 1 && !isProvenStruct) {
            // Input parameter reassigned at root (`function f(obj); obj = B(); obj.x = 1`) or single
            // non-struct root assignment must NOT bypass receiver typing via struct-field fallback.
            if (ownerScope instanceof MatlabFunctionScopeInfo && ownerScope.inputArgs.has(varName)) {
                return null
            }
            const ctorExpr = extractSingleAssignmentConstructorExpr(varName, ownerScope, sourceIndex)
            if (ctorExpr == null || ctorExpr.expr.toLowerCase() !== 'struct') {
                return null
            }
        }
        const targetPrefix = components.slice(0, selectedIdx + 1).map(c => c.name)
        const fieldWriteLocs: Location[] = []
        for (const def of varInfo.definitions) {
            if (
                def.components.length === targetPrefix.length &&
                def.components.every((c, idx) => c.name === targetPrefix[idx])
            ) {
                fieldWriteLocs.push(Location.create(toCanonicalFileUri(codeInfo.uri), def.components[selectedIdx].range))
            }
        }
        if (fieldWriteLocs.length > 0) {
            return { locations: deduplicateLocations(fieldWriteLocs), status: 'resolved' }
        }
        return null
    }

    // Resolve chained dotted member access on a variable (`obj.a.b`)
    const resolveVariableMemberChain = async (
        components: readonly NamedRange[],
        selectedIdx: number,
        ctx: ScopedVisitContext
    ): Promise<DefinitionWithStatusResult> => {
        const varName = components[0].name
        const exprText = components.slice(0, selectedIdx + 1).map(c => c.name).join('.')
        const receiverClass = await resolveStaticReceiverClass(varName, ctx)

        if (receiverClass.kind === 'ambiguous') {
            return ambiguousDefinition(receiverClass.ambiguityCodes, receiverClass.candidates)
        }

        // Explicit `struct(...)` receiver: resolve direct or nested local field writes (`s.field`, `s.a.b`)
        if (receiverClass.kind === 'primitive_type') {
            if (receiverClass.qualifiedName.toLowerCase() === 'struct') {
                const structHit = resolveLocalStructFieldWrites(varName, components, selectedIdx, ctx, true)
                if (structHit != null) {
                    return structHit
                }
                return {
                    locations: [],
                    status: 'unsupported',
                    reason: `Cannot statically resolve struct field "${exprText}": no matching untainted local field write found.`
                }
            }
            return {
                locations: [],
                status: 'not_found',
                reason: `Member "${components[selectedIdx].name}" was not found on primitive type "${receiverClass.qualifiedName}".`
            }
        }

        if (receiverClass.kind === 'not_found') {
            const structHit = resolveLocalStructFieldWrites(varName, components, selectedIdx, ctx, false)
            if (structHit != null) {
                return structHit
            }
            return {
                locations: [],
                status: 'unsupported',
                reason: `Cannot statically resolve dotted member access "${exprText}": receiver "${varName}" has no statically known class type.`
            }
        }

        let currentClass: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }> = receiverClass
        for (let k = 1; k < selectedIdx; k++) {
            const intermediateProp = components[k].name
            const nextClass = await resolveTypedPropertyClass(currentClass, intermediateProp)
            if (nextClass.kind === 'ambiguous') {
                return ambiguousDefinition(nextClass.ambiguityCodes, nextClass.candidates)
            }
            if (nextClass.kind === 'primitive_type') {
                return {
                    locations: [],
                    status: 'not_found',
                    reason: `Member "${components[selectedIdx].name}" was not found on primitive type "${nextClass.qualifiedName}".`
                }
            }
            if (nextClass.kind === 'not_found') {
                return {
                    locations: [],
                    status: 'unsupported',
                    reason: `Cannot statically resolve chained member "${exprText}": intermediate property "${currentClass.qualifiedName}.${intermediateProp}" has no declared class type.`
                }
            }
            currentClass = nextClass
        }

        const targetMember = components[selectedIdx].name
        const member = await resolveMember(currentClass, targetMember)
        if (member != null) return member

        return {
            locations: [],
            status: 'not_found',
            reason: `Member "${targetMember}" was not found on class "${currentClass.qualifiedName}" or its superclasses.`
        }
    }

    const resolveReceiverClassAtScope = async (
        varName: string,
        scopePosition: Position
    ): Promise<ResolvedClassHandle> => {
        return await resolveStaticReceiverClass(varName, findEnclosingScopeContext(ownedScopes, scopePosition))
    }

    return { resolveStaticReceiverClass, resolveVariableMemberChain, resolveReceiverClassAtScope }
}
