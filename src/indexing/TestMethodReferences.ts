// Copyright 2026 The MathWorks, Inc.

import { Location, Position, Range } from 'vscode-languageserver'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import type {
    ChainedReceiverInspection,
    CrossFileReferencesDependencies,
    LocalFunctionOrMethodBinding,
    PreparedFile,
    RunBindingSuppressionContext,
    TestMethodTargetDescriptor,
    UnresolvedCandidateInfo
} from './CrossFileReferenceEngine'
import { MatlabClassdefInfo, MatlabCodeInfo, MatlabFunctionScopeInfo } from './FileInfoIndex'
import { resolveExpressionFileOnly } from './ExpressionFileResolver'
import {
    getDirectPresumedClassInstanceName,
    recoverClassRefMember,
    recoverDottedChainAt,
    ScopedVisitContext,
    SourceIndex,
    splitClassRefComponents
} from './MatlabSourceRecovery'
import { ReferenceOccurrenceCollector } from './ReferenceOccurrences'
import { indexedTestSelection } from './ScopedExecution'

export interface TestMethodScanHelpers {
    readonly resolveLocalBinding: (
        name: string,
        firstArgIdName: string | undefined,
        ctx: ScopedVisitContext,
        codeInfo: MatlabCodeInfo,
        inheritNestedImports: boolean
    ) => LocalFunctionOrMethodBinding
    readonly hasNestedWrite: (
        parentScope: MatlabFunctionScopeInfo,
        varName: string,
        sourceIndex: SourceIndex | null
    ) => boolean
    readonly hasSingleWholeVarDef: (
        scope: MatlabFunctionScopeInfo,
        varName: string
    ) => boolean
    readonly isGuaranteedReceiver: (
        scope: MatlabFunctionScopeInfo,
        varName: string,
        sourceIndex?: SourceIndex | null,
        classdefInfo?: MatlabClassdefInfo
    ) => boolean
    readonly hasTrailingAt: (
        source: SourceIndex | null,
        afterPos: Position
    ) => boolean
    readonly inspectChainedAccess: (
        sourceIndex: SourceIndex,
        afterOffset: number,
        targetMemberName: string
    ) => ChainedReceiverInspection
}

function isPositionAfter (pos: Position, threshold: Position): boolean {
    if (pos.line !== threshold.line) {
        return pos.line > threshold.line
    }
    return pos.character > threshold.character
}

/** A test discovered by the framework need not have any source callers.
 * Check explicit calls across the workspace even for such entry points, reusing
 * Phase 1/2 dynamic-dispatch proofs and run-suppression state from verifyAndScanEntries. */
export async function scanTestMethodFiles (
    target: TestMethodTargetDescriptor,
    preparedByKey: ReadonlyMap<string, PreparedFile>,
    deps: CrossFileReferencesDependencies,
    runSuppression: RunBindingSuppressionContext,
    helpers: TestMethodScanHelpers,
    occurrences: ReferenceOccurrenceCollector,
    unresolvedCandidates: UnresolvedCandidateInfo[],
    extraFailedFiles: string[]
): Promise<void> {
    const name = target.name
    const isSelfTaintedAt = (fileKey: string, scopeKey: string, varName: string, pos: Position): boolean => {
        const scopeId = `${fileKey}|${scopeKey}`
        const evalPositions = runSuppression.unresolvedRunOrEvalAfterByScope.get(scopeId)
        if (evalPositions?.some(threshold => isPositionAfter(pos, threshold)) === true) {
            return true
        }
        const injected = runSuppression.scriptInjectedVarsAfterRunByScope.get(scopeId)
        if (injected?.some(item => item.varName === varName && isPositionAfter(pos, item.afterPos)) === true) {
            return true
        }
        return false
    }

    for (const prep of preparedByKey.values()) {
        const { key, uri, codeInfo, sourceIndex: source } = prep
        if (source == null) {
            extraFailedFiles.push(uri)
            continue
        }
        const uncertain = (range: Range, expression: string): void => {
            unresolvedCandidates.push({
                uri,
                range,
                expression,
                causeCode: 'dynamic_dispatch',
                reason: 'Cannot prove the receiver or selection of test method "' + name + '".'
            })
        }

        const classdefInfo = codeInfo.globalScopeInfo.classScope?.classdefInfo
        const seenAmbiguousImportPos = new Set<string>()
        for (const ctx of prep.ownedScopes) {
            for (const ev of ctx.importTable.events) {
                if (ev.kind === 'ambiguous' && ev.isInherited !== true) {
                    const posKey = `${ev.position.line}:${ev.position.character}:${ev.reason}`
                    if (prep.verifiedClears.has(posKey)) continue
                    if (!seenAmbiguousImportPos.has(posKey)) {
                        seenAmbiguousImportPos.add(posKey)
                        unresolvedCandidates.push({
                            causeCode: ev.specialForm === 'conditional_import' ? 'conditional_import' : 'ambiguous_reference',
                            uri,
                            range: Range.create(ev.position, ev.position),
                            expression: ev.expression ?? (ev.specialForm === 'clear_import' ? 'clear import' : 'import'),
                            reason: ev.reason
                        })
                    }
                }
            }
            const { scope } = ctx
            const receiver = key === target.canonicalDefKey &&
                scope instanceof MatlabFunctionScopeInfo &&
                classdefInfo != null &&
                scope.parentScope === classdefInfo
                ? getDirectPresumedClassInstanceName(scope)
                : null
            const self = receiver != null &&
                scope instanceof MatlabFunctionScopeInfo &&
                helpers.isGuaranteedReceiver(scope, receiver, source, classdefInfo) &&
                helpers.hasSingleWholeVarDef(scope, receiver) &&
                !helpers.hasNestedWrite(scope, receiver, source)
                ? receiver
                : null

            for (const [root, variable] of scope.variables) {
                for (const [isDef, list] of [[false, variable.references], [true, variable.definitions]] as const) {
                    for (const ref of list) {
                        const chain = recoverDottedChainAt(source, ref.components)
                        if (chain.components.length === 0) continue
                        const isReceiver = root === receiver
                        for (let i = 1; i < chain.components.length; i++) {
                            const member = chain.components[i]
                            if (member.name !== name) continue
                            if (!isDef && root === self && i === 1 && !chain.hasChainedAccessAfterCallOrIndex &&
                                !chain.hasDynamicMemberAccess && !chain.parseAmbiguous &&
                                !isSelfTaintedAt(key, ctx.scopeKey, self, member.range.start)) {
                                occurrences.record({ role: 'identifier', location: Location.create(uri, member.range) })
                            } else uncertain(member.range, ref.name)
                        }
                        if (isReceiver && chain.hasDynamicMemberAccess) {
                            uncertain(ref.range, ref.name)
                        } else if (chain.hasDynamicMemberAccess || chain.hasChainedAccessAfterCallOrIndex || chain.parseAmbiguous) {
                            const tailEndOffset = source.positionToOffset(chain.components[chain.components.length - 1].range.end)
                            const inspected = helpers.inspectChainedAccess(source, tailEndOffset, name)
                            if (isReceiver) {
                                if (inspected.kind !== 'no_match' || chain.parseAmbiguous) uncertain(ref.range, ref.name)
                            } else if (inspected.kind === 'matched_member' || inspected.kind === 'ambiguous' || chain.parseAmbiguous) {
                                uncertain(inspected.kind === 'matched_member' && inspected.memberRange != null ? inspected.memberRange : ref.range, ref.name)
                            }
                        }
                    }
                }
            }

            for (const info of scope.functionOrUnboundReferences.values()) {
                for (const ref of info.references) {
                    const chain = recoverDottedChainAt(source, ref.components)
                    if (chain.components.length === 0) continue
                    if (chain.components.length === 1 && chain.components[0].name === name) {
                        if (helpers.hasTrailingAt(source, chain.components[0].range.end)) {
                            uncertain(chain.components[0].range, ref.name)
                        } else {
                            const binding = helpers.resolveLocalBinding(name, ref.firstArgIdName, ctx, codeInfo, prep.inheritNestedImports)
                            const activeImports = ctx.importTable.getActiveImportsAt(ref.range.start)
                            if (binding?.kind === 'function' && !binding.fnInfo.isPublic) {
                                // Shadowed by a nested or file-local subfunction (outranks class methods in MATLAB).
                            } else if (binding?.kind === 'ambiguous_import') {
                                uncertain(chain.components[0].range, ref.name)
                            } else if (binding == null && !chain.isFunctionHandle &&
                                !activeImports.isAmbiguous && activeImports.exactByAlias.has(name)) {
                                // Bound to an unambiguous explicit exact import; cannot dispatch to the test method.
                            } else if (
                                binding?.kind === 'method' &&
                                !chain.isFunctionHandle &&
                                self != null &&
                                ref.firstArgIdName === self &&
                                !chain.hasChainedAccessAfterCallOrIndex &&
                                !chain.hasDynamicMemberAccess &&
                                !chain.parseAmbiguous &&
                                !isSelfTaintedAt(key, ctx.scopeKey, self, chain.components[0].range.start) &&
                                !activeImports.isAmbiguous &&
                                activeImports.wildcardPrefixes.length === 0
                            ) {
                                occurrences.record({ role: 'identifier', location: Location.create(uri, chain.components[0].range) })
                            } else {
                                uncertain(chain.components[0].range, ref.name)
                            }
                        }
                    } else if (chain.components.length > 1) {
                        for (const member of chain.components) {
                            if (member.name === name) uncertain(member.range, ref.name)
                        }
                    }
                    if (chain.hasDynamicMemberAccess || chain.hasChainedAccessAfterCallOrIndex || chain.parseAmbiguous) {
                        const tailEndOffset = source.positionToOffset(chain.components[chain.components.length - 1].range.end)
                        const inspected = helpers.inspectChainedAccess(source, tailEndOffset, name)
                        if (inspected.kind === 'matched_member' || inspected.kind === 'ambiguous' || chain.parseAmbiguous) {
                            uncertain(inspected.kind === 'matched_member' && inspected.memberRange != null ? inspected.memberRange : ref.range, ref.name)
                        }
                    }
                }
            }
        }

        for (const classRefInfo of codeInfo.classReferences.values()) {
            for (const classRef of classRefInfo.references) {
                const recovered = recoverClassRefMember(source, classRef)
                const split = splitClassRefComponents(source, classRef)
                const isTargetClassRef = classRef.name === target.className ||
                    classRef.name === target.qualifiedClassName ||
                    split[split.length - 1]?.name === target.className
                for (const trailing of recovered.trailingComponents) {
                    if (trailing.name === name) uncertain(trailing.range, `${classRef.name}.${trailing.name}`)
                }
                if (recovered.hasDynamicMemberAccess && isTargetClassRef) {
                    uncertain(classRef.range, classRef.name)
                } else if (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous) {
                    const lastComp = recovered.trailingComponents[recovered.trailingComponents.length - 1] ?? classRef
                    const tailEndOffset = source.positionToOffset(lastComp.range.end)
                    const inspected = helpers.inspectChainedAccess(source, tailEndOffset, name)
                    if (inspected.kind === 'matched_member' || inspected.kind === 'ambiguous' ||
                        recovered.parseAmbiguous || (isTargetClassRef && inspected.kind === 'dynamic')) {
                        uncertain(inspected.kind === 'matched_member' && inspected.memberRange != null ? inspected.memberRange : classRef.range, classRef.name)
                    }
                }
            }
        }

        for (const call of prep.dynamic.stringDispatchCalls) {
            const verifiedSelection = call.testSelection != null &&
                prep.dynamic.runCalls.length === 0 &&
                prep.dynamic.evalCalls.length === 0 &&
                await indexedTestSelection(call.testSelection, preparedByKey)
            if (call.isUnresolved && !verifiedSelection) uncertain(call.range, call.expression)
            if (verifiedSelection && call.testSelection?.procedure === name && canonicalFileKey(call.testSelection.path) === target.canonicalDefKey) {
                occurrences.record({ role: 'string_dispatch', location: Location.create(uri, call.range), expression: call.expression })
            }
            for (const literal of call.literalTargets) {
                if (literal.testMethodName === name && literal.testMethodRange != null) {
                    const resolved = await resolveExpressionFileOnly(literal.targetName, uri, call.scopeKey, deps.pathResolver)
                    if (resolved.status !== 'resolved') uncertain(call.range, call.expression)
                    else if (resolved.canonicalKey === target.canonicalDefKey) {
                        occurrences.record({ role: 'string_dispatch', location: Location.create(uri, literal.testMethodRange), expression: call.expression })
                    }
                } else if (literal.components[literal.components.length - 1]?.name === name) uncertain(call.range, call.expression)
            }
        }
    }
}
