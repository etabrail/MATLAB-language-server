// Copyright 2026 The MathWorks, Inc.

import ReadLeases from '../lifecycle/ReadLeases'
import { ErrorCodes, Location, LSPErrorCodes, Position, Range, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { FunctionParentScope, MatlabFunctionScopeInfo } from './FileInfoIndex'
import {
    ReferenceOccurrenceCollector,
    ReferenceOccurrences,
    referenceLocationKey,
    sortedReferenceLocations
} from './ReferenceOccurrences'
import WorkspaceIndexer, {
    WorkspaceIndexDiagnosticState,
    WorkspaceIndexState,
    WorkspaceIndexStatusView
} from './WorkspaceIndexer'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs } from '../lifecycle/ConfigurationManager'
import {
    canonicalFileKey,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import {
    collectOwnedScopes,
    findEnclosingScopeContext,
    findOpenDocumentByUri,
    parsePersistentDeclarations,
    recoverClassRefMember,
    recoverDottedChainAt,
    SourceIndex
} from './MatlabSourceRecovery'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    classifyWorkspaceEntry,
    collectEligibleWorkspaceKeys,
    ClassFolderRelation,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshot
} from './WorkspaceAnalysisSnapshot'
import { buildClassHierarchyIndex, ClassHierarchyIndex } from './ClassHierarchyIndex'
import { analyzeFileDynamicDispatch } from './DynamicDispatchAnalyzer'
import { findLocalReferencesAndDefinitions, reportTelemetry } from './SymbolSearchService'
import { TargetDescriptor, WorkspaceTargetDescriptor } from './ReferenceTarget'
import type {
    ReferenceSymbolScope,
    UnresolvedCandidateInfo,
    ReferencesWithStatusResult,
    CrossFileReferencesDependencies,
    SingleReferenceAttemptOptions,
    ReferenceCoverage
} from './ReferenceSearchTypes'
import { findLocalFunctionOrMethodBinding } from './ReferenceBindings'
import { inspectPrimaryDeclaration, inspectTargetLocally, resolveTargetDescriptor } from './ReferenceTargetResolver'
import { inspectChainedOrDynamicReceiverAccess, skipForwardWsAndContinuations } from './ReceiverExpressions'
import { StaticInheritanceContext, computeStaticInheritanceContext } from './StaticMethodInheritance'
import { verifyAndScanEntries } from './WorkspaceReferenceScan'

interface ReferenceFindings {
    readonly occurrences: ReferenceOccurrenceCollector
    readonly coverage: ReferenceCoverage
}

const MAX_SNAPSHOT_ATTEMPTS = 2

function analyzedReferences (
    symbolScope: ReferenceSymbolScope,
    failedFiles: string[],
    skippedFiles: string[],
    unresolvedCandidates: UnresolvedCandidateInfo[],
    discoveryError?: string
): ReferenceCoverage {
    const partial = discoveryError != null || failedFiles.length > 0 || skippedFiles.length > 0 || unresolvedCandidates.length > 0
    return {
        symbolScope,
        status: partial ? 'partial' : 'complete',
        ...(discoveryError != null ? { discoveryError } : {}),
        ...(failedFiles.length > 0 ? { failedFiles } : {}),
        ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
        ...(unresolvedCandidates.length > 0 ? { unresolvedCandidates } : {})
    }
}

/** Format the reason for standard editor diagnostics and mutation refusals. */
export function partialReferenceReason (coverage: ReferenceCoverage): string {
    const { failedFiles = [], skippedFiles = [], unresolvedCandidates = [], discoveryError } = coverage
    const parts: string[] = []
    if (failedFiles.length > 0) {
        parts.push(`${failedFiles.length} file(s) failed to index`)
    }
    if (skippedFiles.length > 0) {
        parts.push(`${skippedFiles.length} file(s) skipped due to maxFileSizeForAnalysis`)
    }
    if (unresolvedCandidates.length > 0) {
        parts.push(`${unresolvedCandidates.length} candidate reference(s) unresolved or ambiguous`)
    }
    if (discoveryError != null && discoveryError.length > 0) {
        parts.push(discoveryError)
    }
    return parts.length > 0
        ? `Reference search is partial: ${parts.join('; ')}.`
        : 'Reference search is partial.'
}

function collectLocalFileDynamicDispatch (
    canonicalUri: string,
    position: Position,
    target: Extract<TargetDescriptor, { kind: 'local_file' }>,
    deps: CrossFileReferencesDependencies,
    occurrences: ReferenceOccurrenceCollector,
    workspaceKeysToCheckCaller?: ReadonlySet<string>
): { extraUnresolved: UnresolvedCandidateInfo[] } {
    const extraUnresolved: UnresolvedCandidateInfo[] = []
    const entry = deps.trackedView != null
        ? deps.trackedView.getEntry(canonicalUri)
        : deps.fileInfoIndex.getEntry(canonicalUri)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    if (entry == null || codeInfo == null) {
        return { extraUnresolved }
    }

    const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
    const fileFsPath = tryGetNormalizedFsPath(entry.uri) ?? ''
    const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes)
    const enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

    const isVariableTarget =
        target.localSubtype === 'function_local_var' ||
        target.localSubtype === 'nested_shared_var' ||
        target.localSubtype === 'persistent_var'

    // Determine which scopes in this file can interact with the target symbol
    const relevantScopeKeys = new Set<string>()
    if (isVariableTarget && enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
        // Find the owning function scope for this variable (walking up for nested_shared_var)
        let ownerScope: MatlabFunctionScopeInfo = enclosingCtx.scope
        if (target.symbolName != null) {
            for (
                let cur: FunctionParentScope = enclosingCtx.scope;
                cur instanceof MatlabFunctionScopeInfo;
                cur = cur.parentScope
            ) {
                if (cur.inputArgs.has(target.symbolName) || cur.outputArgs.has(target.symbolName)) {
                    ownerScope = cur
                    break
                }
                const hasDef = (cur.variables.get(target.symbolName)?.definitions.length ?? 0) > 0
                const isPers = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(target.symbolName)
                if (hasDef || isPers) {
                    ownerScope = cur
                    if (isPers) {
                        break
                    }
                } else if (cur.variables.has(target.symbolName)) {
                    ownerScope = cur
                }
            }
        }
        // Include ownerScope and all nested descendants inside ownerScope
        for (const ctx of ownedScopes) {
            if (ctx.scope === ownerScope || ctx.parentFunctionScopes.includes(ownerScope)) {
                relevantScopeKeys.add(ctx.scopeKey)
            }
        }
    } else if (target.localSubtype === 'nested_function') {
        // Nested function can be invoked from its declaring parent scope and any descendant of that parent
        const declPos = target.localDeclarations[0]?.range.start ?? position
        const declCtx = findEnclosingScopeContext(ownedScopes, declPos)
        const declScope = declCtx.scope instanceof MatlabFunctionScopeInfo
            ? declCtx.scope
            : (enclosingCtx.scope instanceof MatlabFunctionScopeInfo ? enclosingCtx.scope : null)
        if (declScope != null) {
            const container = declScope.parentScope instanceof MatlabFunctionScopeInfo
                ? declScope.parentScope
                : declScope
            for (const ctx of ownedScopes) {
                if (ctx.scope === container || ctx.parentFunctionScopes.includes(container)) {
                    relevantScopeKeys.add(ctx.scopeKey)
                }
            }
        } else {
            for (const ctx of ownedScopes) {
                relevantScopeKeys.add(ctx.scopeKey)
            }
        }
    } else {
        // File-local helper function: visible from every scope in the file
        for (const ctx of ownedScopes) {
            relevantScopeKeys.add(ctx.scopeKey)
        }
    }

    // 1. Enclosing / relevant scope eval* / assignin calls -> partial
    for (const evalCall of dynamic.evalCalls) {
        if (relevantScopeKeys.has(evalCall.scopeKey)) {
            extraUnresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: entry.uri,
                range: evalCall.range,
                expression: evalCall.expression,
                reason: `Dynamic execution via ${evalCall.kind} inside enclosing scope prevents complete reference analysis for "${target.symbolName ?? 'local symbol'}".`
            })
        }
    }

    // 1b. Unassigned `load` or workspace-serializing `save` inside a relevant scope dynamically
    // binds or reads local variables by identifier name -> partial for variable targets.
    if (isVariableTarget) {
        for (const wsCall of dynamic.workspaceLoadSaveCalls) {
            if (!relevantScopeKeys.has(wsCall.scopeKey)) {
                continue
            }
            extraUnresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: entry.uri,
                range: wsCall.range,
                expression: wsCall.expression,
                reason: `${wsCall.kind === 'load' ? 'Unassigned load' : 'Workspace save'} inside enclosing scope dynamically ${wsCall.kind === 'load' ? 'binds or overwrites' : 'references'} local variable "${target.symbolName ?? ''}" by name.`
            })
        }
    }

    // 2. Enclosing / relevant scope run(...) calls
    for (const runCall of dynamic.runCalls) {
        if (!relevantScopeKeys.has(runCall.scopeKey)) {
            continue
        }
        if (isVariableTarget) {
            // Conservatively downgrade all local variables in a calling function that invokes run(...)
            extraUnresolved.push({
                causeCode: 'script_scope_uncertain',
                uri: entry.uri,
                range: runCall.range,
                expression: runCall.expression,
                reason: `Function invokes ${runCall.expression}; local variable "${target.symbolName ?? ''}" cannot be statically verified as disjoint from the executed script.`
            })
        } else {
            // For local/nested functions: script executed inside this function can call local/nested functions
            extraUnresolved.push({
                causeCode: 'script_scope_uncertain',
                uri: entry.uri,
                range: runCall.range,
                expression: runCall.expression,
                reason: `Function invokes ${runCall.expression}, which executes in this scope and may call local/nested function "${target.symbolName ?? ''}".`
            })
        }
    }

    // 3. For local/nested functions: same-file feval / str2func literal matches & dynamic calls
    if (!isVariableTarget && target.symbolName != null) {
        for (const call of dynamic.stringDispatchCalls) {
            if (!relevantScopeKeys.has(call.scopeKey) || call.kind === 'runtests') {
                continue
            }
            if (call.isUnresolved) {
                extraUnresolved.push({
                    causeCode: 'dynamic_dispatch',
                    uri: entry.uri,
                    range: call.range,
                    expression: call.expression,
                    reason: call.unresolvedReason ?? `Dynamic ${call.kind} inside file could invoke local/nested function "${target.symbolName}".`
                })
            } else {
                for (const litTarget of call.literalTargets) {
                    if (litTarget.components.length === 1 && litTarget.components[0].name === target.symbolName) {
                        occurrences.record({
                            location: Location.create(entry.uri, litTarget.components[0].range),
                            role: 'string_dispatch',
                            expression: call.expression
                        })
                    }
                }
            }
        }
    }

    // 4. Cross-workspace `'caller'` propagation for `evalin` / `assignin` targeting `'caller'` or dynamic workspace
    if (isVariableTarget) {
        const keysToScan: Iterable<string> = workspaceKeysToCheckCaller ??
            Array.from(deps.fileInfoIndex.getAllEntries()).map(e => e.canonicalKey)
        const selfKey = canonicalFileKey(canonicalUri)

        for (const key of keysToScan) {
            const otherEntry = deps.trackedView != null
                ? deps.trackedView.getEntryByCanonicalKey(key)
                : deps.fileInfoIndex.getEntryByCanonicalKey(key)
            if (otherEntry == null || otherEntry.status !== 'ok' || otherEntry.codeInfo == null) {
                continue
            }
            let otherDynamic = dynamic
            if (key !== selfKey) {
                const otherSource = SourceIndex.forEntry(otherEntry, deps.documentManager, deps.trackedView)
                const otherScopes = collectOwnedScopes(otherEntry.codeInfo, otherSource)
                const otherFsPath = tryGetNormalizedFsPath(otherEntry.uri) ?? ''
                otherDynamic = analyzeFileDynamicDispatch(otherEntry.codeInfo, otherSource, otherFsPath, otherScopes)
            }
            for (const evalCall of otherDynamic.evalCalls) {
                if (!evalCall.targetsCallerOrDynamicWorkspace) {
                    continue
                }
                // Avoid duplicate entry if already reported in enclosing scope of self
                if (key === selfKey && relevantScopeKeys.has(evalCall.scopeKey)) {
                    continue
                }
                extraUnresolved.push({
                    causeCode: 'dynamic_dispatch',
                    uri: otherEntry.uri,
                    range: evalCall.range,
                    expression: evalCall.expression,
                    reason: `Workspace file invokes ${evalCall.kind} targeting 'caller' or a dynamic workspace, which can read or mutate local variable "${target.symbolName ?? ''}".`
                })
            }
        }
    }

    return { extraUnresolved }
}

function collectLocalClassDynamicDispatch (
    classFileKeys: ReadonlySet<string>,
    memberName: string,
    memberKind: 'method' | 'property',
    deps: CrossFileReferencesDependencies,
    occurrences: ReferenceOccurrenceCollector
): { extraUnresolved: UnresolvedCandidateInfo[] } {
    const extraUnresolved: UnresolvedCandidateInfo[] = []

    for (const key of classFileKeys) {
        const entry = deps.trackedView != null
            ? deps.trackedView.getEntryByCanonicalKey(key)
            : deps.fileInfoIndex.getEntryByCanonicalKey(key)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            continue
        }
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
        const fileFsPath = tryGetNormalizedFsPath(entry.uri) ?? ''
        const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes)

        for (const evalCall of dynamic.evalCalls) {
            extraUnresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: entry.uri,
                range: evalCall.range,
                expression: evalCall.expression,
                reason: `Dynamic execution via ${evalCall.kind} inside class file prevents complete analysis for private ${memberKind} "${memberName}".`
            })
        }
        for (const runCall of dynamic.runCalls) {
            extraUnresolved.push({
                causeCode: 'script_scope_uncertain',
                uri: entry.uri,
                range: runCall.range,
                expression: runCall.expression,
                reason: `${runCall.expression} inside class file prevents complete analysis for private ${memberKind} "${memberName}".`
            })
        }
        if (memberKind === 'method') {
            for (const call of dynamic.stringDispatchCalls) {
                if (call.kind === 'runtests') {
                    continue
                }
                if (call.isUnresolved) {
                    extraUnresolved.push({
                        causeCode: 'dynamic_dispatch',
                        uri: entry.uri,
                        range: call.range,
                        expression: call.expression,
                        reason: call.unresolvedReason ?? `Dynamic ${call.kind} inside class file could invoke private method "${memberName}".`
                    })
                } else {
                    for (const litTarget of call.literalTargets) {
                        if (litTarget.components.length === 1 && litTarget.components[0].name === memberName) {
                            occurrences.record({
                                location: Location.create(entry.uri, litTarget.components[0].range),
                                role: 'string_dispatch',
                                expression: call.expression
                            })
                        }
                    }
                }
            }
        }
    }

    return { extraUnresolved }
}

interface LocalCallerWorkspaceCoverage {
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly discoveryError?: string
}

function collectLocalClassUnresolvedReceiverCandidates (
    classFileKeys: ReadonlySet<string>,
    memberName: string,
    memberKind: 'method' | 'property',
    recordedKeys: ReadonlySet<string>,
    deps: CrossFileReferencesDependencies,
    skipKeys?: ReadonlySet<string>
): UnresolvedCandidateInfo[] {
    const unresolved: UnresolvedCandidateInfo[] = []
    const seen = new Set<string>()

    const pushCandidate = (
        causeCode: UnresolvedCandidateInfo['causeCode'],
        uri: string,
        range: Range,
        expression: string,
        reason: string
    ): void => {
        const key = `${canonicalFileKey(uri)}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}|${causeCode}`
        if (seen.has(key)) {
            return
        }
        seen.add(key)
        unresolved.push({ causeCode, uri, range, expression, reason })
    }

    for (const fileKey of classFileKeys) {
        if (skipKeys?.has(fileKey) === true) {
            continue
        }
        const entry = deps.trackedView != null
            ? deps.trackedView.getEntryByCanonicalKey(fileKey)
            : deps.fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            continue
        }
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)

        for (const ctx of ownedScopes) {
            // 1. Variable dotted accesses (`other.secret`, `b.helper()` in Static methods, `obj(1).secret`, `obj.(k)`)
            for (const varInfo of ctx.scope.variables.values()) {
                for (const varRef of varInfo.references) {
                    const recovered = sourceIndex != null
                        ? recoverDottedChainAt(sourceIndex, varRef.components)
                        : {
                                components: varRef.components,
                                recoveredCount: 0,
                                isFunctionHandle: false,
                                hasChainedAccessAfterCallOrIndex: false,
                                hasDynamicMemberAccess: false,
                                parseAmbiguous: false
                            }
                    const comps = recovered.components
                    if (comps.length === 0) {
                        continue
                    }
                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== memberName) {
                            continue
                        }
                        if (recordedKeys.has(referenceLocationKey(Location.create(entry.uri, comps[k].range)))) {
                            continue
                        }
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            comps[k].range,
                            comps.slice(0, k + 1).map(c => c.name).join('.'),
                            `Untyped or non-self receiver access to private class ${memberKind} "${memberName}" cannot be statically proven disjoint.`
                        )
                    }

                    if (
                        sourceIndex != null &&
                        (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous)
                    ) {
                        const tailEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(comps[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            const exprRange = Range.create(
                                sourceIndex.offsetToPosition(exprStart),
                                sourceIndex.offsetToPosition(exprEnd)
                            )
                            const exprText = sourceIndex.text.slice(exprStart, exprEnd).trim()
                            pushCandidate(
                                'dynamic_dispatch',
                                entry.uri,
                                exprRange,
                                exprText.length > 0 ? exprText : `${comps[0].name}.${memberName}`,
                                `Indexed, chained, or dynamic receiver access inside class file could target private ${memberKind} "${memberName}".`
                            )
                        }
                    }
                }
            }

            // 2. Call-result chained/dynamic accesses (`getSelf().secret`, `Box().helper()`) & non-self function-syntax calls (`helper(other)`)
            for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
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
                    const comps = recovered.components
                    if (comps.length === 0) {
                        continue
                    }

                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== memberName) {
                            continue
                        }
                        if (recordedKeys.has(referenceLocationKey(Location.create(entry.uri, comps[k].range)))) {
                            continue
                        }
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            comps[k].range,
                            comps.slice(0, k + 1).map(c => c.name).join('.'),
                            `Unresolved dotted access to private class ${memberKind} "${memberName}" inside class file.`
                        )
                    }

                    if (
                        sourceIndex != null &&
                        (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous)
                    ) {
                        const tailEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(comps[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            const exprRange = Range.create(
                                sourceIndex.offsetToPosition(exprStart),
                                sourceIndex.offsetToPosition(exprEnd)
                            )
                            const exprText = sourceIndex.text.slice(exprStart, exprEnd).trim()
                            pushCandidate(
                                'dynamic_dispatch',
                                entry.uri,
                                exprRange,
                                exprText.length > 0 ? exprText : `${comps[0].name}.${memberName}`,
                                `Chained or dynamic call-result access inside class file could target private ${memberKind} "${memberName}".`
                            )
                        }
                    }

                    if (memberKind === 'method' && comps.length === 1 && comps[0].name === memberName) {
                        if (recordedKeys.has(referenceLocationKey(Location.create(entry.uri, comps[0].range)))) {
                            continue
                        }
                        const localBinding = findLocalFunctionOrMethodBinding(memberName, ref.firstArgIdName, ctx, codeInfo)
                        if (localBinding != null && localBinding.kind !== 'ambiguous_import') {
                            continue
                        }
                        // Non-static private method function-syntax calls require at least one argument (unless passed as a function handle `@helper`).
                        if (!recovered.isFunctionHandle && (ref.firstArgIdName == null || ref.firstArgIdName.length === 0) && sourceIndex != null) {
                            const afterEnd = skipForwardWsAndContinuations(sourceIndex.text, sourceIndex.positionToOffset(comps[0].range.end))
                            if (/^\(\s*\)/.test(sourceIndex.text.slice(afterEnd))) {
                                continue
                            }
                        }
                        pushCandidate(
                            'unverified_reference',
                            entry.uri,
                            comps[0].range,
                            memberName,
                            `Potential function-syntax call to private class method "${memberName}" with non-self or untyped argument cannot be statically resolved.`
                        )
                    }
                }
            }
        }

        // 3. Constructor/class-reference chained or dynamic accesses (`MyClass().secretProp`, `MyClass().secretMethod()`, `MyClass.(k)`)
        if (sourceIndex != null) {
            for (const classRefInfo of codeInfo.classReferences.values()) {
                for (const classRef of classRefInfo.references) {
                    const recovered = recoverClassRefMember(sourceIndex, classRef)
                    const firstMember = recovered.trailingComponents[0]
                    if (
                        firstMember != null &&
                        firstMember.name === memberName &&
                        !recordedKeys.has(referenceLocationKey(Location.create(entry.uri, firstMember.range)))
                    ) {
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            firstMember.range,
                            `${classRef.name}.${memberName}`,
                            `Class-qualified access to private class ${memberKind} "${memberName}" inside class file cannot be statically excluded.`
                        )
                    } else if (firstMember == null && recovered.hasDynamicMemberAccess) {
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            classRef.range,
                            `${classRef.name}.(...)`,
                            `Dynamic class-qualified access inside class file could target private ${memberKind} "${memberName}".`
                        )
                    }

                    const classEndOffset = sourceIndex.positionToOffset(classRef.range.end)
                    const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, classEndOffset, memberName)
                    if (inspected.kind !== 'no_match') {
                        const exprStart = sourceIndex.positionToOffset(classRef.range.start)
                        const exprRange = Range.create(
                            sourceIndex.offsetToPosition(exprStart),
                            sourceIndex.offsetToPosition(inspected.endOffset)
                        )
                        const exprText = sourceIndex.text.slice(exprStart, inspected.endOffset).trim()
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            exprRange,
                            exprText.length > 0 ? exprText : `${classRef.name}().${memberName}`,
                            `Chained or dynamic constructor-result access inside class file could target private ${memberKind} "${memberName}".`
                        )
                    }
                }
            }
        }
    }

    return unresolved
}

function analyzeLocalReferences (
    target: Extract<TargetDescriptor, { kind: 'local_file' | 'local_class' }>,
    canonicalUri: string,
    position: Position,
    deps: CrossFileReferencesDependencies,
    workspaceKeysToCheckCaller?: ReadonlySet<string>,
    callerWorkspaceCoverage?: LocalCallerWorkspaceCoverage
): ReferenceFindings {
    const occurrences = new ReferenceOccurrenceCollector()
    for (const location of target.localLocations) {
        occurrences.record({ location, role: 'identifier' })
    }
    const localClassFileKeys = target.kind === 'local_class'
        ? new Set([target.canonicalClassDefKey, ...deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey)])
        : null
    const dynamic = target.kind === 'local_file'
        ? collectLocalFileDynamicDispatch(canonicalUri, position, target, deps, occurrences, workspaceKeysToCheckCaller)
        : collectLocalClassDynamicDispatch(
            localClassFileKeys as ReadonlySet<string>,
            target.memberName, target.memberKind, deps, occurrences
        )
    const recordedKeys = target.kind === 'local_class'
        ? new Set<string>([
            ...target.localLocations.map(loc => referenceLocationKey(loc)),
            ...target.localDeclarations.map(loc => referenceLocationKey(loc))
        ])
        : null
    const unresolved = target.kind === 'local_file'
        ? (target.unresolvedLocalCandidates ?? [])
        : collectLocalClassUnresolvedReceiverCandidates(
            localClassFileKeys as ReadonlySet<string>,
            target.memberName,
            target.memberKind,
            recordedKeys as ReadonlySet<string>,
            deps
        )
    return {
        occurrences,
        coverage: analyzedReferences(
            target.symbolScope,
            [...(callerWorkspaceCoverage?.failedFiles ?? [])],
            [...(callerWorkspaceCoverage?.skippedFiles ?? [])],
            [...unresolved, ...dynamic.extraUnresolved],
            callerWorkspaceCoverage?.discoveryError
        )
    }
}

interface ClassFolderDiagnostics {
    readonly validDirectMemberKeys: Set<string>
    readonly validPrivateHelperKeys: Set<string>
    readonly failedFiles: string[]
    readonly skippedFiles: string[]
}

function resolveClassFolderErrorState (
    classDefFolder: string | undefined,
    workspaceIndexer: WorkspaceIndexer,
    wsState: WorkspaceIndexStatusView
): { status: 'ok' | 'indexing' | 'partial' | 'failed', error?: string } {
    if (classDefFolder == null) {
        return { status: 'ok' }
    }
    if (typeof workspaceIndexer.getClassFolderErrorState === 'function') {
        const direct = workspaceIndexer.getClassFolderErrorState(classDefFolder)
        if (direct.status !== 'ok') {
            return direct
        }
    }
    if (wsState.state === 'indexing') {
        return {
            status: 'indexing',
            error: `Indexing is still in progress for ${classDefFolder}.`
        }
    }
    if (wsState.state === 'failed') {
        return {
            status: 'failed',
            error: wsState.error ?? 'Workspace indexing failed.'
        }
    }
    if (wsState.state === 'partial' && wsState.error != null && wsState.error.length > 0) {
        return {
            status: 'partial',
            error: wsState.error
        }
    }
    return { status: 'ok' }
}

function collectClassFolderDiagnostics (
    classDefFolder: string | undefined,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    wsState: WorkspaceIndexDiagnosticState
): ClassFolderDiagnostics {
    const validDirectMemberKeys = new Set<string>()
    const validPrivateHelperKeys = new Set<string>()
    const failedByKey = new Map<string, string>()
    const skippedByKey = new Map<string, string>()

    if (classDefFolder == null) {
        return { validDirectMemberKeys, validPrivateHelperKeys, failedFiles: [], skippedFiles: [] }
    }

    const addValidKey = (relation: ClassFolderRelation, key: string): void => {
        if (relation === 'direct_method') {
            validDirectMemberKeys.add(key)
        } else if (relation === 'private_helper') {
            validPrivateHelperKeys.add(key)
        }
    }

    const removeValidKey = (key: string): void => {
        validDirectMemberKeys.delete(key)
        validPrivateHelperKeys.delete(key)
    }

    // 1. Inspect indexed/failed/skipped descendants for direct `@Class/*.m`
    //    and direct `@Class/private/*.m` (excluding unrelated nested subtrees like `@Class/nested/`).
    const folder = prepareCanonicalFolderKey(classDefFolder)
    for (const entry of fileInfoIndex.getEntriesWithinFolder(folder, false)) {
        const relation = classifyClassFolderRelation(entry.uri, classDefFolder)
        if (relation === 'none') {
            continue
        }
        if (entry.status === 'ok' && entry.codeInfo != null) {
            addValidKey(relation, entry.canonicalKey)
        } else if (entry.status === 'skippedSizeLimit') {
            skippedByKey.set(entry.canonicalKey, entry.uri)
        } else {
            failedByKey.set(entry.canonicalKey, entry.uri)
        }
    }

    // 2. Reconcile every open document in `@Class/*.m` and `@Class/private/*.m`
    for (const doc of documentManager.all()) {
        const canonicalDocUri = toCanonicalFileUri(doc.uri)
        const relation = classifyClassFolderRelation(canonicalDocUri, classDefFolder)
        if (relation === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalDocUri)
        const entry = fileInfoIndex.getEntryByCanonicalKey(key)
        const classification = classifyWorkspaceEntry(entry, doc.version)

        if (classification === 'usable') {
            addValidKey(relation, key)
            failedByKey.delete(key)
            skippedByKey.delete(key)
        } else if (classification === 'size-skipped') {
            removeValidKey(key)
            failedByKey.delete(key)
            skippedByKey.set(key, canonicalDocUri)
        } else {
            removeValidKey(key)
            skippedByKey.delete(key)
            failedByKey.set(key, canonicalDocUri)
        }
    }

    // 3. Merge workspace failed/skipped metadata for any `@Class` or `@Class/private` file
    for (const uri of wsState.failedFiles) {
        const canonicalUri = toCanonicalFileUri(uri)
        if (classifyClassFolderRelation(canonicalUri, classDefFolder) === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalUri)
        if (!validDirectMemberKeys.has(key) && !validPrivateHelperKeys.has(key) && !skippedByKey.has(key)) {
            failedByKey.set(key, canonicalUri)
        }
    }
    for (const uri of wsState.skippedFiles) {
        const canonicalUri = toCanonicalFileUri(uri)
        if (classifyClassFolderRelation(canonicalUri, classDefFolder) === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalUri)
        if (!validDirectMemberKeys.has(key) && !validPrivateHelperKeys.has(key) && !failedByKey.has(key)) {
            skippedByKey.set(key, canonicalUri)
        }
    }

    return {
        validDirectMemberKeys,
        validPrivateHelperKeys,
        failedFiles: Array.from(failedByKey.values()).sort(),
        skippedFiles: Array.from(skippedByKey.values()).sort()
    }
}

/**
 * Inspects valid `@Class/private/*.m` helper files for potential dynamic-receiver accesses
 * to a private instance method or private property (`obj.member` or `member(obj)`).
 * MATLAB grants `@Class/private/` functions private access to the owning class while
 * `computeCodeData` emits `hasClassInfo = 0` for them, so any matching member reference
 * inside `@Class/private/` must be reported as an unresolved candidate (`partial`).
 */
function analyzeClassFolderReferences (
    target: Extract<TargetDescriptor, { kind: 'local_class' }>,
    deps: CrossFileReferencesDependencies,
    wsState: WorkspaceIndexDiagnosticState
): ReferenceFindings {
    const folderErrorState = resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, wsState)
    if (folderErrorState.status === 'indexing') {
        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            folderErrorState.error ?? 'Class folder indexing is still in progress.'
        )
    }
    if (folderErrorState.status === 'failed') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            folderErrorState.error ?? 'Class folder indexing failed.'
        )
    }
    const discoveryError = folderErrorState.status === 'partial' ? folderErrorState.error : undefined

    const diag = collectClassFolderDiagnostics(
        target.classDefFolder,
        deps.fileInfoIndex,
        deps.documentManager,
        wsState
    )
    const classFileKeys = new Set<string>([
        target.canonicalClassDefKey,
        ...deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey),
        ...diag.validDirectMemberKeys,
        ...diag.validPrivateHelperKeys
    ])
    const occurrences = new ReferenceOccurrenceCollector()
    for (const location of target.localLocations) {
        occurrences.record({ location, role: 'identifier' })
    }
    const dyn = collectLocalClassDynamicDispatch(classFileKeys, target.memberName, target.memberKind, deps, occurrences)
    const recordedKeys = new Set<string>([
        ...target.localLocations.map(loc => referenceLocationKey(loc)),
        ...target.localDeclarations.map(loc => referenceLocationKey(loc))
    ])
    const unresolvedCandidates = [
        ...collectLocalClassUnresolvedReceiverCandidates(
            classFileKeys,
            target.memberName,
            target.memberKind,
            recordedKeys,
            deps
        ),
        ...dyn.extraUnresolved
    ]
    return {
        occurrences,
        coverage: analyzedReferences('class', diag.failedFiles, diag.skippedFiles, unresolvedCandidates, discoveryError)
    }
}

async function analyzePrivateStaticMethodReferences (
    target: Extract<TargetDescriptor, { kind: 'private_static_method' }>,
    deps: CrossFileReferencesDependencies,
    wsState: WorkspaceIndexDiagnosticState
): Promise<ReferenceFindings> {
    const folderErrorState = resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, wsState)
    if (folderErrorState.status === 'indexing') {
        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            folderErrorState.error ?? 'Class folder indexing is still in progress.'
        )
    }
    if (folderErrorState.status === 'failed') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            folderErrorState.error ?? 'Class folder indexing failed.'
        )
    }
    const discoveryError = folderErrorState.status === 'partial' ? folderErrorState.error : undefined

    const classKeys = deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey)
    const diag = collectClassFolderDiagnostics(
        target.classDefFolder,
        deps.fileInfoIndex,
        deps.documentManager,
        wsState
    )
    const keysToScan = new Set<string>([
        target.canonicalClassDefKey,
        ...classKeys,
        ...diag.validDirectMemberKeys,
        ...diag.validPrivateHelperKeys
    ])
    const skippedKeySet = new Set(diag.skippedFiles.map(u => canonicalFileKey(u)))
    const privateStaticContext = computeStaticInheritanceContext(
        target,
        null,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.trackedView
    )
    const scan = await verifyAndScanEntries(keysToScan, target, deps, skippedKeySet, privateStaticContext)
    const failedByKey = new Map<string, string>()
    for (const uri of [...diag.failedFiles, ...scan.extraFailedFiles]) {
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        if (!failedByKey.has(key)) {
            failedByKey.set(key, canonical)
        }
    }
    const failedFiles = Array.from(failedByKey.values()).sort()
    const skippedFiles = [...diag.skippedFiles].sort()
    return {
        occurrences: scan.occurrences,
        coverage: analyzedReferences('class', failedFiles, skippedFiles, scan.unresolvedCandidates, discoveryError)
    }
}

async function awaitActiveClassFolderIndexing (
    classDefFolder: string | undefined,
    deps: CrossFileReferencesDependencies
): Promise<WorkspaceIndexDiagnosticState> {
    const timeoutMs = resolveWorkspaceIndexTimeoutMs(
        deps.workspaceIndexTimeoutMs,
        (await ConfigurationManager.getConfiguration()).workspaceIndexTimeoutMs
    )
    if (classDefFolder != null && typeof deps.workspaceIndexer.ensureClassFolderReady === 'function') {
        try {
            await deps.workspaceIndexer.ensureClassFolderReady(classDefFolder, timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }
    }
    let wsState = deps.workspaceIndexer.getDiagnosticState()
    if (classDefFolder != null && wsState.state === 'indexing' && typeof deps.workspaceIndexer.ensureWorkspaceIndexed === 'function') {
        try {
            wsState = await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }
    }
    return wsState
}

type AnalyzedTarget = Exclude<TargetDescriptor, { kind: 'none' | 'unsupported' }>

export interface AnalyzedReferenceAttempt {
    readonly kind: 'analyzed'
    readonly target: AnalyzedTarget
    readonly snapshot: WorkspaceAnalysisSnapshot
    readonly occurrences: ReferenceOccurrences
    readonly coverage: ReferenceCoverage
    readonly effectiveEligibleKeys?: ReadonlySet<string>
    readonly hierarchy?: ClassHierarchyIndex
    readonly targetDeclarations: readonly Location[]
}

export type SingleReferenceAttemptOutcome =
    | { readonly kind: 'invalidated', readonly reason: string }
    | { readonly kind: 'noPositionTarget', readonly snapshot: WorkspaceAnalysisSnapshot }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly target: Extract<TargetDescriptor, { kind: 'unsupported' | 'test_method' }> | WorkspaceTargetDescriptor
        readonly targetDeclarations: readonly Location[]
        readonly snapshot: WorkspaceAnalysisSnapshot
    }
    | AnalyzedReferenceAttempt

/** Analyze a prepared open or closed target once. The caller owns consistency retries. */
export async function runSingleCrossFileReferencesAttempt (
    uri: string,
    position: Position,
    deps: CrossFileReferencesDependencies,
    { includeContentHashes, preparedWorkspace, preparedConfig, preparedPathEpoch, packagedCode }: SingleReferenceAttemptOptions = {
        includeContentHashes: false
    }
): Promise<SingleReferenceAttemptOutcome> {
    function analyzed (
        target: AnalyzedTarget,
        snapshot: WorkspaceAnalysisSnapshot,
        findings: ReferenceFindings,
        effectiveEligibleKeys?: ReadonlySet<string>,
        hierarchy?: ClassHierarchyIndex
    ): AnalyzedReferenceAttempt {
        const targetDeclarations = 'localDeclarations' in target ? target.localDeclarations : target.declarations
        return {
            kind: 'analyzed',
            target,
            snapshot,
            occurrences: findings.occurrences.finalize(targetDeclarations),
            coverage: findings.coverage,
            effectiveEligibleKeys,
            hierarchy,
            targetDeclarations
        }
    }

    function localOutcome (
        target: Extract<TargetDescriptor, { kind: 'none' | 'unsupported' | 'local_file' | 'local_class' }>,
        snapshot: WorkspaceAnalysisSnapshot,
        callerKeys?: ReadonlySet<string>,
        coverage?: LocalCallerWorkspaceCoverage
    ): SingleReferenceAttemptOutcome {
        if (target.kind === 'none') return { kind: 'noPositionTarget', snapshot }
        if (target.kind === 'unsupported') {
            return { kind: 'unsupported', target, reason: target.reason, targetDeclarations: target.localDeclarations, snapshot }
        }
        const findings = analyzeLocalReferences(target, canonicalUri, position, deps, callerKeys, coverage)
        return analyzed(target, snapshot, findings, callerKeys)
    }

    const canonicalUri = toCanonicalFileUri(uri)
    const targetEntry = deps.trackedView != null
        ? deps.trackedView.getEntry(canonicalUri)
        : deps.fileInfoIndex.getEntry(canonicalUri)
    if (targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        throw new ResponseError(LSPErrorCodes.RequestFailed, reason)
    }

    const primary = deps.referenceWorkspace == null ? undefined : inspectPrimaryDeclaration(targetEntry.codeInfo, position, deps.requestType)
    const initialInspection = primary ?? inspectTargetLocally(
        canonicalUri,
        position,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType,
        deps.trackedView
    )

    if (initialInspection.kind === 'none' || initialInspection.kind === 'unsupported') {
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, { includeContentHashes })
        return localOutcome(initialInspection, snapshot)
    }

    if (initialInspection.kind === 'local_file') {
        const isVarLocal =
            initialInspection.localSubtype === 'function_local_var' ||
            initialInspection.localSubtype === 'nested_shared_var' ||
            initialInspection.localSubtype === 'persistent_var'

        let wsState: WorkspaceIndexState | undefined
        let workspaceKeysForCallerCheck: ReadonlySet<string> | undefined
        let callerWorkspaceCoverage: LocalCallerWorkspaceCoverage | undefined
        if (isVarLocal) {
            const inspectedCodeInfo = targetEntry.codeInfo
            const inspectedGeneration = targetEntry.generation
            if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())
            const cfg = preparedConfig ?? await ConfigurationManager.getConfiguration()
            if (!cfg.indexWorkspace || typeof deps.workspaceIndexer.ensureWorkspaceIndexed !== 'function') {
                callerWorkspaceCoverage = {
                    failedFiles: [],
                    skippedFiles: [],
                    discoveryError: 'Workspace indexing is disabled or unavailable for cross-workspace caller analysis.'
                }
            } else {
                let wsEnsureError: string | undefined
                try {
                    wsState = preparedWorkspace ?? await deps.workspaceIndexer.ensureWorkspaceIndexed(
                        resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, cfg.workspaceIndexTimeoutMs)
                    )
                } catch (err: unknown) {
                    wsEnsureError = err instanceof Error ? err.message : String(err)
                }
                if (wsState == null || (wsState.state !== 'complete' && wsState.state !== 'partial')) {
                    callerWorkspaceCoverage = {
                        failedFiles: wsState?.failedFiles ?? [],
                        skippedFiles: wsState?.skippedFiles ?? [],
                        discoveryError: wsEnsureError ?? wsState?.error ?? `Workspace indexing is unavailable (${wsState?.state ?? 'error'}) for cross-workspace caller analysis.`
                    }
                } else {
                    const eligible = deps.referenceWorkspace?.eligible ?? collectEligibleWorkspaceKeys(wsState, cfg, deps)
                    workspaceKeysForCallerCheck = eligible.keysToIndex
                    callerWorkspaceCoverage = eligible
                }
            }
            const current = deps.trackedView != null
                ? deps.trackedView.getEntry(canonicalUri)
                : deps.fileInfoIndex.getEntry(canonicalUri)
            if (current?.codeInfo !== inspectedCodeInfo || current.generation !== inspectedGeneration) {
                return { kind: 'invalidated', reason: 'Target changed during local variable caller discovery.' }
            }
        }

        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            includeContentHashes,
            workspaceState: wsState,
            scannedFileKeys: workspaceKeysForCallerCheck
        })
        const outcome = localOutcome(initialInspection, snapshot, workspaceKeysForCallerCheck, callerWorkspaceCoverage)
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            return { kind: 'invalidated', reason: 'Index state changed during local-file reference analysis.' }
        }
        return outcome
    }

    if (initialInspection.kind === 'local_class') {
        if (initialInspection.classDefFolder == null) {
            const snapshot = captureWorkspaceAnalysisSnapshot(deps, { includeContentHashes })
            const outcome = localOutcome(initialInspection, snapshot)
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
                return { kind: 'invalidated', reason: 'Index state changed during single-file class reference analysis.' }
            }
            return outcome
        }

        if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())
        const wsState = await awaitActiveClassFolderIndexing(initialInspection.classDefFolder, deps)
        if (resolveClassFolderErrorState(initialInspection.classDefFolder, deps.workspaceIndexer, wsState).status === 'indexing') {
            return { kind: 'invalidated', reason: 'Class folder indexing was in progress during local-class reference analysis.' }
        }
        const pathEpoch = deps.pathSynchronizer.getPathEpoch()
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch,
            includeContentHashes
        })
        const refreshed = inspectTargetLocally(
            canonicalUri,
            position,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.requestType,
            deps.trackedView
        )
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(initialInspection.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder or open documents changed during local-class reference analysis.' }
        }
        if (refreshed.kind === 'local_class') {
            return analyzed(refreshed, snapshot, analyzeClassFolderReferences(refreshed, deps, wsState))
        }
        if (refreshed.kind === 'none' || refreshed.kind === 'local_file' || refreshed.kind === 'unsupported') {
            return localOutcome(refreshed, snapshot)
        }
        // Scope transitioned from local_class to workspace/private_static_method -> consumes this attempt!
        return { kind: 'invalidated', reason: `Target scope transitioned from local_class to ${refreshed.kind} during attempt.` }
    }

    if (initialInspection.kind === 'private_static_method') {
        if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())
        const wsState = await awaitActiveClassFolderIndexing(initialInspection.classDefFolder, deps)
        if (resolveClassFolderErrorState(initialInspection.classDefFolder, deps.workspaceIndexer, wsState).status === 'indexing') {
            return { kind: 'invalidated', reason: 'Class folder indexing was in progress during private-static reference analysis.' }
        }
        let pathEpoch: number
        if (preparedPathEpoch != null) {
            pathEpoch = preparedPathEpoch
        } else {
            try {
                pathEpoch = await deps.pathSynchronizer.ensurePathReady()
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
            }
        }
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch,
            includeContentHashes
        })
        const refreshed = inspectTargetLocally(
            canonicalUri,
            position,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.requestType,
            deps.trackedView
        )
        if (refreshed.kind !== 'private_static_method') {
            // Scope transitioned from private_static_method -> consumes this attempt!
            return { kind: 'invalidated', reason: `Target scope transitioned from private_static_method to ${refreshed.kind} during attempt.` }
        }
        const privateOutcome = await analyzePrivateStaticMethodReferences(refreshed, deps, wsState)
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(refreshed.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder or open documents changed during private-static reference analysis.' }
        }
        return analyzed(refreshed, snapshot, privateOutcome)
    }

    // Workspace-scoped target or external usage site: single attempt!
    const config = preparedConfig ?? await ConfigurationManager.getConfiguration()
    if (!config.indexWorkspace) {
        throw new ResponseError(
            LSPErrorCodes.ServerCancelled,
            'Cross-file references require MATLAB.indexWorkspace to be enabled.'
        )
    }

    const timeoutMs = resolveWorkspaceIndexTimeoutMs(
        deps.workspaceIndexTimeoutMs,
        config.workspaceIndexTimeoutMs
    )
    if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

    const refreshedTargetEntry = deps.trackedView != null
        ? deps.trackedView.getEntry(canonicalUri)
        : deps.fileInfoIndex.getEntry(canonicalUri)
    if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
        const reason = refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    let wsState: WorkspaceIndexState
    try {
        wsState = preparedWorkspace ?? await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new ResponseError(ErrorCodes.InternalError, msg)
    }
    if (wsState.state === 'failed') {
        throw new ResponseError(ErrorCodes.InternalError, wsState.error ?? 'Workspace indexing failed.')
    }
    if (wsState.state === 'idle') {
        throw new ResponseError(LSPErrorCodes.ServerCancelled, 'Workspace indexing is disabled or unsupported by the client.')
    }

    let pathEpoch: number
    if (preparedPathEpoch != null) {
        pathEpoch = preparedPathEpoch
    } else {
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
        }
    }

    const eligible = deps.referenceWorkspace?.eligible ?? collectEligibleWorkspaceKeys(wsState, config, deps)
    const effectiveEligibleKeys = eligible.keysToIndex
    const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
        workspaceState: wsState,
        pathEpoch,
        includeContentHashes,
        scannedFileKeys: effectiveEligibleKeys
    })

    // A prepared traversal has no indexing, configuration or path waits between inspection and capture.
    const target = preparedWorkspace != null && preparedConfig != null && preparedPathEpoch != null &&
        initialInspection.kind !== 'external_usage'
        ? initialInspection
        : await resolveTargetDescriptor(canonicalUri, position, deps)

    if (target.kind === 'none' || target.kind === 'local_file' || target.kind === 'unsupported') {
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            return { kind: 'invalidated', reason: 'Workspace changed while resolving target descriptor.' }
        }
        return localOutcome(target, snapshot, effectiveEligibleKeys, eligible)
    }

    if (target.kind === 'local_class') {
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder changed during workspace-resolved local-class reference analysis.' }
        }
        const lc = analyzeClassFolderReferences(target, deps, wsState)
        return analyzed(target, snapshot, lc, effectiveEligibleKeys)
    }

    if (target.kind === 'private_static_method') {
        if (resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing') {
            return { kind: 'invalidated', reason: 'Class folder indexing started during private-static reference analysis.' }
        }
        const classSnapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch,
            includeContentHashes,
            scannedFileKeys: effectiveEligibleKeys
        })
        const privateOutcome = await analyzePrivateStaticMethodReferences(target, deps, wsState)
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(classSnapshot, deps) ||
            resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder changed during private-static reference analysis.' }
        }
        return analyzed(target, classSnapshot, privateOutcome, effectiveEligibleKeys)
    }

    const targetFileKey = target.kind === 'static_method'
        ? target.canonicalClassDefKey
        : target.canonicalDefKey

    if (!effectiveEligibleKeys.has(targetFileKey)) {
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            return { kind: 'invalidated', reason: 'Workspace changed while checking target eligibility.' }
        }
        return {
            kind: 'unsupported',
            reason: 'Target declaration is outside the indexed workspace or excluded by workspace ignore rules.',
            target,
            targetDeclarations: target.declarations,
            snapshot
        }
    }

    let hierarchy: ClassHierarchyIndex | undefined = deps.classHierarchyIndex
    let staticInheritance: StaticInheritanceContext | undefined
    if (target.kind === 'static_method') {
        if (hierarchy == null) {
            hierarchy = await buildClassHierarchyIndex(
                {
                    fileInfoIndex: deps.fileInfoIndex,
                    trackedView: deps.trackedView,
                    documentManager: deps.documentManager,
                    pathResolver: deps.pathResolver,
                    externalMetadataProvider: deps.externalMetadataProvider
                },
                snapshot,
                effectiveEligibleKeys
            )
        }
        staticInheritance = computeStaticInheritanceContext(
            target,
            hierarchy,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.trackedView
        )
    }

    const packaged = await packagedCode?.findMentions(
        deps.workspaceIndexer.getWorkspaceFolderUris(),
        target.kind === 'static_method' ? target.memberName : target.name
    )
    const skippedFiles = [...eligible.skippedFiles, ...(packaged?.skippedFiles ?? [])]
    const skippedKeySet = new Set(skippedFiles.map(uri => canonicalFileKey(uri)))
    // Navigation snapshots validate the whole index revision, including unreturned files.
    const cache = target.kind === 'public_function' && packaged == null ? deps.referenceFileCache : undefined
    const workspace = cache?.open(eligible, snapshot.indexContentRevision, deps.fileInfoIndex)
    const scan = packaged == null || packaged.fileKeys.size === 0
        ? await verifyAndScanEntries(effectiveEligibleKeys, target, workspace == null ? deps : { ...deps, referenceWorkspace: workspace }, skippedKeySet, staticInheritance)
        : await verifyAndScanEntries(
            new Set([...effectiveEligibleKeys, ...packaged.fileKeys]),
            target,
            { ...deps, trackedView: packaged.createView(deps.fileInfoIndex, deps.trackedView) },
            skippedKeySet,
            staticInheritance
        )

    if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
        return { kind: 'invalidated', reason: 'Workspace or open documents changed during cross-file reference scan.' }
    }

    if (target.kind === 'public_function' && packaged == null) ReadLeases.confirm('references', effectiveEligibleKeys)
    if (workspace != null) cache?.remember(workspace, snapshot.indexContentRevision)
    const mergedFailedByKey = new Map(eligible.failedFiles.map(uri => [canonicalFileKey(uri), uri]))
    for (const uri of [...scan.extraFailedFiles, ...(packaged?.failedFiles ?? [])]) {
        const key = canonicalFileKey(uri)
        if (!skippedKeySet.has(key)) {
            mergedFailedByKey.set(key, toCanonicalFileUri(uri))
        }
    }

    const failedFiles = Array.from(mergedFailedByKey.values()).sort()
    const unresolvedCandidates = scan.unresolvedCandidates
    return analyzed(target, snapshot, {
        occurrences: scan.occurrences,
        coverage: analyzedReferences('workspace', failedFiles, skippedFiles, unresolvedCandidates, eligible.discoveryError)
    }, effectiveEligibleKeys, hierarchy)
}

/** Search an open editor document with one retry. A position without a target returns null. */
export async function findCrossFileReferences (
    uri: string,
    position: Position,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies
): Promise<ReferencesWithStatusResult | null> {
    const textDocument = findOpenDocumentByUri(deps.documentManager, uri)
    if (textDocument == null) {
        reportTelemetry(deps.requestType, 'No document')
        throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${uri}`)
    }

    const canonicalUri = toCanonicalFileUri(textDocument.uri)
    const flushedTarget = await deps.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
    const targetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
    if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        reportTelemetry(deps.requestType, 'File not indexed')
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        const outcome = await runSingleCrossFileReferencesAttempt(canonicalUri, position, deps, {
            includeContentHashes: false
        })
        if (outcome.kind === 'invalidated') {
            continue
        }
        reportTelemetry(deps.requestType)
        if (outcome.kind === 'noPositionTarget') return null
        if (outcome.kind === 'unsupported') {
            const { target, targetDeclarations, reason } = outcome
            const local = target.kind === 'unsupported'
                ? target.localLocations
                : findLocalReferencesAndDefinitions(
                    canonicalUri, position, deps.fileInfoIndex, deps.documentManager, deps.requestType
                ).references
            return {
                status: 'unsupported',
                reason,
                symbolScope: target.symbolScope,
                locations: sortedReferenceLocations(local, includeDeclaration ? [] : targetDeclarations)
            }
        }
        const { coverage, occurrences } = outcome
        return {
            locations: occurrences.toLocations({ includeDeclaration }),
            status: coverage.status,
            symbolScope: coverage.symbolScope,
            ...(coverage.failedFiles != null ? { failedFiles: [...coverage.failedFiles] } : {}),
            ...(coverage.skippedFiles != null ? { skippedFiles: [...coverage.skippedFiles] } : {}),
            ...(coverage.unresolvedCandidates != null
                ? { unresolvedCandidates: [...coverage.unresolvedCandidates] }
                : {}),
            ...(coverage.status === 'partial' ? { reason: partialReferenceReason(coverage) } : {})
        }
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during cross-file reference search.'
    )
}
