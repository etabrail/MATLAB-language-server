// Copyright 2026 The MathWorks, Inc.

import { CooperativeCancellation } from './FieldCancellation'
import { FieldCandidates, FieldPathUnresolvedCandidate } from './FieldCandidates'
import { FieldCoverage } from './FieldCoverage'
import { FieldMatchRole, FieldOccurrences, FieldPathOccurrence } from './FieldOccurrences'
import { isValidMatlabFieldName } from './FieldPathExtractor'
import { UnsupportedFieldAnalysis, FieldPathUsageAnalysis, makeUnsupportedResult } from './FieldAnalysis'
import {
    VersionId,
    SubstFrame,
    pushSubstFrame,
    Traversal,
    runTraversalAsync,
    RecordedCursorSite,
    UnlinkedAccessRecord,
    MAX_TRAVERSAL_PREFIX_DEPTH,
    MAX_SAME_NODE_ACTIVE_STACK,
    MAX_LAZY_CALL_DEPTH,
    pathToKey,
    isPathPrefix,
    pathsEqual,
    pathsOverlap,
    pathScopeOverlaps,
    taintAppliesToPath,
    getMergePrecedence,
    unknownMergePresenceReason,
    dynamicMutationUnresolvedKind,
    unknownOriginUnresolvedKind,
    popActiveNode,
    rangeSpanSize,
    VersionPathStack,
    VersionGraph,
    RecursiveVisit
} from './FieldVersionGraph'
import { FindFieldPathUsagesOptions } from './FieldWorkspace'
import {
    FieldGraphOutcome,
    fieldAnalysis,
    sameCursorRange,
    findSyntaxIssueResult,
    validateSelectedFieldCursor
} from './FieldQuery'

/** Exclude an access only when each origin is independent or already covered by the query. */
export function canExcludeUnlinkedAccess (
    graph: VersionGraph,
    access: UnlinkedAccessRecord,
    isCovered: (id: VersionId, frame?: SubstFrame | null) => boolean,
    selectedPath?: readonly string[]
): boolean {
    if (access.baseVersions.size === 0) return false
    const seen = new Set<string>()
    const stack = new VersionPathStack()
    // A shape consumer reads a member of the selected structure. In a.b.c the
    // receiver is a.b. An opaque result for c cannot change the identity of a.b.
    // Usage queries also include ancestor reads, so they must follow the value.
    const receiverOnly = selectedPath == null
        ? access.directMember === true || (!access.isDynamic && access.path.length > 0)
        : access.directMember === true && (access.role !== 'reader' || graph.recursiveVisits.has(access.range))
    let member = access.path
    if (receiverOnly && !access.isDynamic) member = access.path.slice(0, -1)
    else if (selectedPath != null && !access.isDynamic && access.path.length > 0 &&
        selectedPath.length > 1 && access.path[access.path.length - 1] === selectedPath[0] && selectedPath.lastIndexOf(selectedPath[0]) === 0) {
        // A read of the parent can only carry the selected field through the remaining suffix.
        member = [...access.path.slice(0, -1), ...selectedPath]
    }
    stack.push(access.baseVersions, member, access.isDynamic && !receiverOnly, null)
    for (let step = stack.pop(); step != null; step = stack.pop()) {
        if ('completedKey' in step) continue
        const { id, path, dynamic, frame } = step
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH) return false
        const key = `${id}|${frame?.chainKey ?? ''}|${dynamic ? '*' : pathToKey(path)}`
        if (seen.has(key)) continue
        seen.add(key)
        const node = graph.nodes.get(id)
        if (node == null) return false
        if (isCovered(id, frame)) continue
        if (!stack.enter(id, key, frame)) return false

        const defRes = graph.resolveParamDefaultInFrame(id, frame)
        if (defRes != null) {
            stack.push(defRes.versions, path, dynamic, defRes.nextFrame)
            continue
        }

        switch (node.kind) {
            case 'struct_literal': {
                if (receiverOnly && !dynamic && path.length === 0) break
                if (receiverOnly && path[0] === '*') {
                    for (const child of node.fields.values()) stack.push(child, path.slice(1), false, frame)
                } else if (dynamic || path.length === 0) {
                    const fields = Array.from(node.fields.values())
                    for (let i = fields.length - 1; i >= 0; i--) stack.push(fields[i], [], true, frame)
                } else {
                    const child = node.fields.get(path[0])
                    if (child != null) stack.push(child, path.slice(1), false, frame)
                }
                break
            }
            case 'unknown': {
                const slotRes = graph.resolveCellSlotInFrame(node, frame)
                if (slotRes != null) {
                    stack.push(slotRes.versions, path, dynamic, slotRes.frame)
                    break
                }
                const payloadRes = graph.resolveCellPayloadInFrame(node, frame)
                if (payloadRes != null) {
                    stack.push(payloadRes.versions, path, dynamic, payloadRes.frame)
                    break
                }
                if (node.originClass === 'aggregate_element' && node.container?.size === 0 && node.inputVersions.size === 0) {
                    // A bound scalar slice has no tracked sources after substitution.
                    break
                }
                if (receiverOnly && !dynamic && path.length === 0 && node.container != null && node.container.size > 0) {
                    stack.push(node.container, [], false, frame)
                } else if (node.originClass === 'opaque_expr' && node.container != null) {
                    stack.push(node.container, path, dynamic, frame)
                } else if (node.originClass === 'aggregate_element' && (node.cell != null || node.nonCell === true || node.inputVersions.size > 0)) {
                    // Trace the values that enter a cell or indexed aggregate. An unbound input
                    // still prevents exclusion even if all other slots are independent.
                    if (receiverOnly && !dynamic && (node.cell != null || node.container == null)) stack.push(node.inputVersions, path, false, frame)
                    else stack.push(node.inputVersions, [], true, frame)
                } else if (node.originClass !== 'independent_external_api') return false
                break
            }
            case 'copy':
                // An empty copy has only primitive inputs after specialization.
                stack.push(node.from, path, dynamic, frame)
                break
            case 'project':
                if (node.base.size === 0) return false
                stack.push(node.base, [...node.prefix, ...path], dynamic, frame)
                break
            case 'dynamic_project':
                if (node.base.size === 0) return false
                // Preserve the remaining owner path through one dynamic selection.
                // The wildcard stands for a single field, never its descendants.
                if (receiverOnly && !dynamic) stack.push(node.base, ['*', ...path], false, frame)
                else stack.push(node.base, [], true, frame)
                break
            case 'write':
                if (receiverOnly && !dynamic && path[0] === '*') {
                    stack.push(node.prev, path, false, frame)
                    stack.push(node.rhs, path.slice(1), node.path.length !== 1, frame)
                } else if (receiverOnly && !dynamic && isPathPrefix(path, node.path) && path.length < node.path.length) {
                    stack.push(node.prev, path, false, frame)
                } else if (dynamic || path.length === 0) {
                    stack.push(node.rhs, [], true, frame)
                    stack.push(node.prev, [], true, frame)
                } else if (isPathPrefix(node.path, path)) {
                    stack.push(node.rhs, path.slice(node.path.length), false, frame)
                } else {
                    if (isPathPrefix(path, node.path)) stack.push(node.rhs, [], true, frame)
                    stack.push(node.prev, path, false, frame)
                }
                break
            case 'kill':
            case 'dynamic_kill':
            case 'dynamic_write':
                if (node.prev.size === 0) return false
                if (node.kind === 'dynamic_write') {
                    if (receiverOnly && !dynamic && path[0] === '*' && node.pathScope.kind === 'all') {
                        stack.push(node.sourceVersions, path.slice(1), false, frame)
                    } else if (!receiverOnly || dynamic || path.length > 0) stack.push(node.sourceVersions, [], true, frame)
                }
                stack.push(node.prev, path, dynamic, frame)
                break
            case 'call_return':
                if (node.body.size === 0) return false
                if (node.lazyBinding != null) {
                    if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return false
                    stack.push(node.body, path, dynamic, pushSubstFrame(frame, node.lazyBinding))
                } else {
                    stack.push(node.body, path, dynamic, frame)
                }
                break
            case 'branch_join':
                if (node.branches.length === 0 || node.unmodeledAlternative === true) return false
                for (let i = node.branches.length - 1; i >= 0; i--) {
                    if (node.branches[i].size === 0) return false
                    stack.push(node.branches[i], path, dynamic, frame)
                }
                break
            case 'merge':
                if (node.dst.size === 0 && node.src.size === 0) return false
                stack.push(node.src, path, dynamic, frame)
                stack.push(node.dst, path, dynamic, frame)
                break
            case 'persistent':
                if (node.singleton === true) break
                if (receiverOnly && !dynamic && node.ownDictionary === true) {
                    if (path.length === 0) break
                    const members = graph.dictionaryMembers.get(node.scopeKey + '::' + node.varName)
                    if (path[0] === '*' && members != null && members.size > 0) {
                        stack.push(members, path.slice(1), false, null)
                        break
                    }
                }
                if (node.mode !== 'init_once' || node.init.size === 0) return false
                stack.push(node.init, path, dynamic, null)
                break
            case 'param': {
                const pRes = graph.resolveParamInFrame(node, frame)
                if (pRes.kind === 'supplied') {
                    stack.push(pRes.versions, path, dynamic, pRes.nextFrame)
                    break
                }
                if (pRes.kind === 'omitted') return false
                if (graph.isParamOpen(node)) return false
                const incoming = graph.paramIncomingArgs.get(id)
                if (incoming == null && graph.primitiveArguments.has(id)) break
                if (incoming == null || incoming.size === 0) return false
                // Literal-key calls have their own instantiated reads. Do not
                // trace the generic selector back through those calls again.
                if (access.isDynamic && access.baseVersions.has(id)) {
                    for (const arg of incoming) {
                        if (!graph.isParamEdgeSpecializedOnly(id, arg)) stack.push(new Set([arg]), path, dynamic, null)
                    }
                } else stack.push(incoming, path, dynamic, null)
                break
            }
        }
    }
    return true
}

export async function findFieldPathUsagesFromGraph (
    built: FieldGraphOutcome<RecordedCursorSite>,
    options: FindFieldPathUsagesOptions
): Promise<FieldPathUsageAnalysis | UnsupportedFieldAnalysis> {
    const {
        position,
        workspaceDiscoveryIncomplete,
        missingReleaseEnv,
        deps
    } = options

    const { failedFiles, skippedFiles } = built
    if (!built.ok) {
        return makeUnsupportedResult(built.reason, failedFiles, skippedFiles)
    }

    const {
        targetIR,
        graph,
        recordedAccesses,
        matchingCursors,
        unlinkedAccesses,
        workspaceCandidates
    } = built.data

    // Fail closed immediately if cursor is directly on a syntax issue in the target file
    const syntaxIssue = findSyntaxIssueResult(built, position)
    if (syntaxIssue != null) {
        return syntaxIssue
    }

    // 4. Locate innermost cursor target at `(targetIR.uri, position)`
    if (matchingCursors.length === 0) {
        return makeUnsupportedResult(
            'No struct field access, struct(...) literal key, isfield/rmfield/setfield/getfield literal key, or literal-key helper argument found at cursor position.',
            failedFiles,
            skippedFiles
        )
    }
    matchingCursors.sort((a, b) => rangeSpanSize(a.range) - rangeSpanSize(b.range))
    const bestCursor = matchingCursors[0]
    const sameRangeCursors = matchingCursors.filter(c => sameCursorRange(c, bestCursor))
    const sameTarget = (c: RecordedCursorSite): boolean =>
        c.rootVarName === bestCursor.rootVarName &&
        pathsEqual(c.basePath ?? [], bestCursor.basePath ?? []) &&
        pathsEqual(c.path, bestCursor.path)
    if (
        bestCursor.cursorKind === 'helper_key' &&
        sameRangeCursors.some(c => c.cursorKind === 'helper_key' && !sameTarget(c))
    ) {
        return makeUnsupportedResult(
            'Literal key in unrolled loop or helper targets multiple distinct struct targets and cannot be uniquely bound.',
            failedFiles,
            skippedFiles
        )
    }
    const mergedCursorVersions = new Set<VersionId>()
    for (const c of sameRangeCursors) {
        if (c.cursorKind === bestCursor.cursorKind && sameTarget(c)) {
            for (const v of c.versions) {
                mergedCursorVersions.add(v)
            }
        }
    }
    const selected: RecordedCursorSite = { ...bestCursor, versions: mergedCursorVersions }

    const unsupportedTarget = await validateSelectedFieldCursor(selected, built, deps, {
        defaultUnsupportedReason: 'Selected target is not supported for static struct field-path analysis.',
        nonStructMessage: className =>
            `Target is an object property or method of class "${className}", not a struct field; use find_declaration or find_referencing_symbols instead.`
    })
    if (unsupportedTarget != null) {
        return unsupportedTarget
    }

    // 6. Execute Directed Value-Version Cone Queries!
    const cancel = new CooperativeCancellation(options.cancellationToken)
    cancel.checkSync()

    const selectedVersions = selected.versions
    const selectedPath = selected.path

    const producerItems = new FieldOccurrences('usage')
    const readerItems = new FieldOccurrences('usage')
    const existenceItems = new FieldOccurrences('usage')
    const candidates = new FieldCandidates()
    const originLabels = new Set<string>()

    // (a) Backward def-use cone for producers
    const backwardVisited = new Set<string>()
    const backwardVisitedFrames = new Set<string>()
    const backProdActive = new Map<string, number>()
    let backwardHasUncertainFieldPresence = false

    function * walkBackwardProducers (nodeId: VersionId, path: readonly string[], frame: SubstFrame | null): Traversal<void> {
        const activeKey = frame == null ? nodeId : `${nodeId}|${frame.chainKey}`
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backProdActive.get(activeKey) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            backwardHasUncertainFieldPresence = true
            candidates.add({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during backward producer walk.'
            })
            return
        }
        const memoKey = `${activeKey}|${pathToKey(path)}`
        if (backwardVisited.has(memoKey)) {
            return
        }
        backwardVisited.add(memoKey)
        backwardVisitedFrames.add(activeKey)

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return
        }

        // Check taints attached to this node
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
            if (graph.shouldSuppressNodeTaint(node, t, frame)) {
                continue
            }
            if (!taintAppliesToPath(t, selected.scopeKey, path)) {
                continue
            }
            if (t.role === 'producer' || t.role === 'all') {
                candidates.add({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: t.role,
                    kind: t.kind,
                    reason: t.reason
                })
                if (t.role === 'all') {
                    backwardHasUncertainFieldPresence = true
                }
            }
        }

        const prevActive = backProdActive.get(activeKey) ?? 0
        backProdActive.set(activeKey, prevActive + 1)
        try {
            const defRes = graph.resolveParamDefaultInFrame(nodeId, frame)
            if (defRes != null) {
                for (const v of defRes.versions) {
                    yield walkBackwardProducers(v, path, defRes.nextFrame)
                }
                return
            }
            switch (node.kind) {
                case 'struct_literal': {
                    originLabels.add(node.label)
                    if (path.length === 0) {
                        for (const fw of node.fieldWrites.values()) {
                            producerItems.add({ ...fw, matchRole: 'descendant_write' })
                        }
                        return
                    }
                    const head = path[0]
                    const fw = node.fieldWrites.get(head)
                    const childVs = node.fields.get(head)
                    if (fw != null) {
                        if (path.length === 1) {
                            producerItems.add({ ...fw, matchRole: 'exact' })
                        } else if (childVs != null && childVs.size > 0) {
                            for (const c of childVs) {
                                yield walkBackwardProducers(c, path.slice(1), frame)
                            }
                        } else {
                            producerItems.add({ ...fw, matchRole: 'ancestor_write' })
                        }
                    }
                    break
                }
                case 'write': {
                    if (pathsEqual(node.path, path)) {
                        originLabels.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                        producerItems.add({ ...node.occurrence, matchRole: 'exact' })
                        // STOP: exact write completely defines this path!
                        return
                    }
                    if (isPathPrefix(node.path, path)) {
                        // Ancestor write replaces the whole subtree: switch into rhs with remaining path and STOP on prev!
                        const rem = path.slice(node.path.length)
                        if (node.rhs.size > 0) {
                            for (const r of node.rhs) {
                                yield walkBackwardProducers(r, rem, frame)
                            }
                        } else {
                            producerItems.add({ ...node.occurrence, matchRole: 'ancestor_write' })
                        }
                        return
                    }
                    if (isPathPrefix(path, node.path)) {
                        // Querying an intermediate struct: descendant write contributes descendant_write AND continue into prev
                        producerItems.add({ ...node.occurrence, matchRole: 'descendant_write' })
                        for (const p of node.prev) {
                            yield walkBackwardProducers(p, path, frame)
                        }
                        return
                    }
                    // Disjoint write: continue into prev
                    for (const p of node.prev) {
                        yield walkBackwardProducers(p, path, frame)
                    }
                    break
                }
                case 'kill': {
                    if (isPathPrefix(node.path, path)) {
                        // Killed on this branch -> STOP!
                        return
                    }
                    for (const p of node.prev) {
                        yield walkBackwardProducers(p, path, frame)
                    }
                    break
                }
                case 'dynamic_write': {
                    if (pathScopeOverlaps(node.pathScope, path)) {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'producer',
                            kind: node.kindTag,
                            reason: node.reason
                        })
                    }
                    for (const p of node.prev) {
                        yield walkBackwardProducers(p, path, frame)
                    }
                    break
                }
                case 'dynamic_kill': {
                    if (pathScopeOverlaps(node.pathScope, path)) {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'producer',
                            kind: 'dynamic_rmfield',
                            reason: node.reason
                        })
                    }
                    for (const p of node.prev) {
                        yield walkBackwardProducers(p, path, frame)
                    }
                    break
                }
                case 'dynamic_project': {
                    backwardHasUncertainFieldPresence = true
                    candidates.add({
                        uri: node.uri,
                        range: node.range,
                        expression: node.keyExpr,
                        category: 'producer',
                        kind: 'dynamic_field_access',
                        reason: node.reason
                    })
                    break
                }
                case 'copy':
                    for (const p of node.from) {
                        yield walkBackwardProducers(p, path, frame)
                    }
                    break
                case 'project':
                    for (const b of node.base) {
                        yield walkBackwardProducers(b, [...node.prefix, ...path], frame)
                    }
                    break
                case 'branch_join':
                    if (node.unmodeledAlternative === true) {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: selected.rootVarName,
                            category: 'producer',
                            kind: 'non_scalar_indexing',
                            reason: 'Branch join includes an unmodeled serial for-loop element branch.'
                        })
                    }
                    for (const br of node.branches) {
                        for (const b of br) {
                            yield walkBackwardProducers(b, path, frame)
                        }
                    }
                    break
                case 'merge': {
                    if (path.length === 0) {
                        for (const d of node.dst) {
                            yield walkBackwardProducers(d, [], frame)
                        }
                        for (const s of node.src) {
                            yield walkBackwardProducers(s, [], frame)
                        }
                        break
                    }
                    const topKey = path[0]
                    const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                    const pP = graph.getTopLevelKeyPresence(primary, topKey, undefined, frame)
                    if (pP === 'always') {
                        for (const p of primary) {
                            yield walkBackwardProducers(p, path, frame)
                        }
                    } else if (pP === 'never') {
                        for (const s of secondary) {
                            yield walkBackwardProducers(s, path, frame)
                        }
                    } else {
                        for (const p of primary) {
                            yield walkBackwardProducers(p, path, frame)
                        }
                        for (const s of secondary) {
                            yield walkBackwardProducers(s, path, frame)
                        }
                        if (pP === 'unknown') {
                            backwardHasUncertainFieldPresence = true
                            candidates.add({
                                uri: node.uri,
                                range: node.range,
                                expression: node.expression,
                                category: 'producer',
                                kind: 'fieldnames_introspection',
                                reason: unknownMergePresenceReason(primaryLabel, topKey, node.expression)
                            })
                        }
                    }
                    break
                }
                case 'call_return':
                    originLabels.add(node.label)
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                            backwardHasUncertainFieldPresence = true
                            candidates.add({
                                uri: targetIR.uri,
                                range: selected.range,
                                expression: selected.rootVarName,
                                category: 'producer',
                                kind: 'recursive_cycle',
                                reason: 'Recursive or deep lazy call chain encountered during backward producer walk.'
                            })
                            return
                        }
                        const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                        for (const b of node.body) {
                            yield walkBackwardProducers(b, path, nextFrame)
                        }
                    } else {
                        for (const b of node.body) {
                            yield walkBackwardProducers(b, path, frame)
                        }
                    }
                    break
                case 'param': {
                    const pRes = graph.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        for (const argId of pRes.versions) {
                            yield walkBackwardProducers(argId, path, pRes.nextFrame)
                        }
                    } else if (pRes.kind === 'omitted') {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: pRes.uri,
                            range: pRes.range,
                            expression: 'opaque_expr',
                            category: 'producer',
                            kind: 'unknown_origin_access',
                            reason: pRes.reason
                        })
                    } else {
                        const isOpen = graph.isParamOpen(node)
                        if (isOpen) {
                            backwardHasUncertainFieldPresence = true
                            originLabels.add(node.label)
                            candidates.add({
                                uri: targetIR.uri,
                                range: selected.range,
                                expression: node.label,
                                category: 'producer',
                                kind: 'unresolved_call_edge',
                                reason: `Input parameter "${node.label}" belongs to a scope reachable via indirect or dynamic calls.`
                            })
                        }
                        const incoming = graph.paramIncomingArgs.get(node.id)
                        if (incoming != null && incoming.size > 0) {
                            for (const argId of incoming) {
                                yield walkBackwardProducers(argId, path, null)
                            }
                        } else {
                            originLabels.add(node.label)
                        }
                    }
                    break
                }
                case 'persistent': {
                    originLabels.add(node.label)
                    if (node.mode === 'mutated') {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: node.label,
                            category: 'all',
                            kind: 'mutated_persistent_storage',
                            reason: `Persistent variable "${node.varName}" is mutated across invocations.`
                        })
                    }
                    for (const i of node.init) {
                        yield walkBackwardProducers(i, path, null)
                    }
                    break
                }
                case 'unknown': {
                    const slotRes = graph.resolveCellSlotInFrame(node, frame)
                    if (slotRes != null) {
                        for (const v of slotRes.versions) {
                            yield walkBackwardProducers(v, path, slotRes.frame)
                        }
                        break
                    }
                    if (node.originClass !== 'independent_external_api') {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.originClass,
                            category: 'producer',
                            kind: unknownOriginUnresolvedKind(node.originClass),
                            reason: node.reason
                        })
                        // Also trace into aggregate/dependent inputs to report possible producers while staying partial
                        for (const inp of node.inputVersions) {
                            yield walkBackwardProducers(inp, path, frame)
                        }
                    }
                    break
                }
            }
        } finally {
            popActiveNode(backProdActive, activeKey, prevActive)
        }
    }

    for (const v of selectedVersions) {
        await runTraversalAsync(walkBackwardProducers(v, selectedPath, null), cancel)
    }

    // (b) Separate Backward & Forward Version-Preserving Walks for Readers & Existence Checks
    //     - Never restart from every backward producer
    //     - Stop at EVERY overlapping write/kill (ancestor, exact, OR descendant)
    //     - Never enter a BranchJoin from one branch and exit backward into another
    //     - Treat overlapping DynamicWrite/DynamicKill as non-traversable taint boundaries
    const slicePairs = new Map<VersionId, Set<string>>() // nodeId -> set of pathKeys reachable in slice
    const formalSlicePairs = new Map<VersionId, Set<string>>() // nodeId -> pathKeys reached with frame == null
    const sliceVisitedFrames = new Set<string>()
    const addToSlice = (nodeId: VersionId, path: readonly string[], frame: SubstFrame | null): boolean => {
        const frameKey = frame == null ? nodeId : `${nodeId}|${frame.chainKey}`
        sliceVisitedFrames.add(frameKey)
        const pk = pathToKey(path)
        if (frame == null) {
            let fs = formalSlicePairs.get(nodeId)
            if (fs == null) {
                fs = new Set()
                formalSlicePairs.set(nodeId, fs)
            }
            fs.add(pk)
        }
        let s = slicePairs.get(nodeId)
        if (s == null) {
            s = new Set()
            slicePairs.set(nodeId, s)
        }
        if (s.has(pk)) {
            return false
        }
        s.add(pk)
        return true
    }

    const addConsumerCandidate = (entry: Omit<FieldPathUnresolvedCandidate, 'category'>): void => {
        candidates.add({ ...entry, category: 'reader' })
        candidates.add({ ...entry, category: 'existence_check' })
    }

    // Wait for the version-preserving slice before checking whether both
    // sites of an enumerator have concrete occurrences for this exact path.
    const deferredVisits = new Map<RecursiveVisit, FieldCandidates>()
    const collectSliceNodeTaints = (nodeId: VersionId, path: readonly string[], frame: SubstFrame | null): void => {
        const node = graph.nodes.get(nodeId)
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
            if (graph.shouldSuppressNodeTaint(node, t, frame)) {
                continue
            }
            if (!taintAppliesToPath(t, selected.scopeKey, path)) {
                continue
            }
            if (graph.excludedKeys.get(t.range)?.includes(path[0]) === true) continue
            if (t.elementTransfer === true && path.length > 0) continue
            // Forward slice taints NEVER retroactively downgrade producers!
            if (t.role === 'reader' || t.role === 'existence_check') {
                const visitor = graph.recursiveVisits.get(t.range)
                const results = visitor == null ? candidates : deferredVisits.get(visitor) ?? new FieldCandidates()
                if (visitor != null) deferredVisits.set(visitor, results)
                results.add({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: t.role,
                    kind: t.kind,
                    reason: t.reason
                })
            } else if (t.role === 'all') {
                addConsumerCandidate({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    kind: t.kind,
                    reason: t.reason
                })
            }
        }
    }

    // Separate backward version-preserving walk (only for non-write cursors so we reach the owning version anchor
    // without crossing any overlapping write/kill or bouncing across BranchJoin branches)
    const backVpVisited = new Set<string>()
    const backVpActive = new Map<string, number>()
    const backVpAnchors: Array<{ readonly nodeId: VersionId, readonly path: readonly string[], readonly frame: SubstFrame | null }> = []

    function * walkBackwardVersionPreserving (nodeId: VersionId, path: readonly string[], frame: SubstFrame | null): Traversal<void> {
        const activeKey = frame == null ? nodeId : `${nodeId}|${frame.chainKey}`
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backVpActive.get(activeKey) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            addConsumerCandidate({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during version-preserving walk.'
            })
            return
        }
        const key = `${activeKey}|${pathToKey(path)}`
        if (backVpVisited.has(key)) {
            return
        }
        backVpVisited.add(key)
        addToSlice(nodeId, path, frame)
        collectSliceNodeTaints(nodeId, path, frame)

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return
        }

        const prevActive = backVpActive.get(activeKey) ?? 0
        backVpActive.set(activeKey, prevActive + 1)
        try {
            const defRes = graph.resolveParamDefaultInFrame(nodeId, frame)
            if (defRes != null) {
                for (const v of defRes.versions) {
                    yield walkBackwardVersionPreserving(v, path, defRes.nextFrame)
                }
                return
            }
            switch (node.kind) {
                case 'write':
                    if (pathsOverlap(node.path, path)) {
                        // Stop at EVERY overlapping write (ancestor, exact, OR descendant)!
                        // Record this node as a forward anchor for exact or descendant writes so sibling readers
                        // sharing this post-write version are discovered.
                        if (pathsEqual(node.path, path) || isPathPrefix(path, node.path)) {
                            backVpAnchors.push({ nodeId, path, frame })
                        } else if (isPathPrefix(node.path, path) && node.rhs.size > 0) {
                            const rem = path.slice(node.path.length)
                            for (const r of node.rhs) {
                                yield walkBackwardVersionPreserving(r, rem, frame)
                            }
                        }
                        return
                    }
                    for (const p of node.prev) {
                        yield walkBackwardVersionPreserving(p, path, frame)
                    }
                    break
                case 'kill':
                    if (pathsOverlap(node.path, path)) {
                        return
                    }
                    for (const p of node.prev) {
                        yield walkBackwardVersionPreserving(p, path, frame)
                    }
                    break
                case 'dynamic_write':
                case 'dynamic_kill':
                    if (pathScopeOverlaps(node.pathScope, path)) {
                        addConsumerCandidate({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            kind: dynamicMutationUnresolvedKind(node),
                            reason: node.reason
                        })
                        return
                    }
                    for (const p of node.prev) {
                        yield walkBackwardVersionPreserving(p, path, frame)
                    }
                    break
                case 'copy':
                    for (const p of node.from) {
                        yield walkBackwardVersionPreserving(p, path, frame)
                    }
                    break
                case 'project':
                    for (const b of node.base) {
                        yield walkBackwardVersionPreserving(b, [...node.prefix, ...path], frame)
                    }
                    break
                case 'call_return':
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                            addConsumerCandidate({
                                uri: targetIR.uri,
                                range: selected.range,
                                expression: selected.rootVarName,
                                kind: 'recursive_cycle',
                                reason: 'Recursive or deep lazy call chain encountered during version-preserving walk.'
                            })
                            return
                        }
                        const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                        for (const b of node.body) {
                            yield walkBackwardVersionPreserving(b, path, nextFrame)
                        }
                    } else {
                        for (const b of node.body) {
                            yield walkBackwardVersionPreserving(b, path, frame)
                        }
                    }
                    break
                case 'param': {
                    const pRes = graph.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        for (const argId of pRes.versions) {
                            yield walkBackwardVersionPreserving(argId, path, pRes.nextFrame)
                        }
                    } else if (pRes.kind === 'unmatched') {
                        const incoming = graph.paramIncomingArgs.get(node.id)
                        if (incoming != null && incoming.size > 0) {
                            for (const argId of incoming) {
                                yield walkBackwardVersionPreserving(argId, path, null)
                            }
                        } else {
                            backVpAnchors.push({ nodeId, path, frame })
                        }
                    } else {
                        backVpAnchors.push({ nodeId, path, frame })
                    }
                    break
                }
                case 'persistent':
                    if (node.mode === 'init_once') {
                        for (const i of node.init) {
                            yield walkBackwardVersionPreserving(i, path, null)
                        }
                    } else {
                        backVpAnchors.push({ nodeId, path, frame })
                    }
                    break
                case 'struct_literal':
                    if (path.length > 1) {
                        const child = node.fields.get(path[0])
                        if (child != null && child.size > 0) {
                            for (const c of child) {
                                yield walkBackwardVersionPreserving(c, path.slice(1), frame)
                            }
                            break
                        }
                    }
                    backVpAnchors.push({ nodeId, path, frame })
                    break
                case 'branch_join':
                    if (node.unmodeledAlternative === true) {
                        addConsumerCandidate({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: selected.rootVarName,
                            kind: 'non_scalar_indexing',
                            reason: 'Branch join includes an unmodeled serial for-loop element branch.'
                        })
                    }
                    // Walk backward into incoming branches (never bouncing forward out of sibling branches)
                    for (const br of node.branches) {
                        for (const b of br) {
                            yield walkBackwardVersionPreserving(b, path, frame)
                        }
                    }
                    break
                case 'merge': {
                    if (path.length === 0) {
                        for (const d of node.dst) {
                            yield walkBackwardVersionPreserving(d, [], frame)
                        }
                        for (const s of node.src) {
                            yield walkBackwardVersionPreserving(s, [], frame)
                        }
                        break
                    }
                    const topKey = path[0]
                    const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                    const pP = graph.getTopLevelKeyPresence(primary, topKey, undefined, frame)
                    if (pP === 'always') {
                        for (const p of primary) {
                            yield walkBackwardVersionPreserving(p, path, frame)
                        }
                    } else if (pP === 'never') {
                        for (const s of secondary) {
                            yield walkBackwardVersionPreserving(s, path, frame)
                        }
                    } else if (pP === 'conditional') {
                        for (const p of primary) {
                            yield walkBackwardVersionPreserving(p, path, frame)
                        }
                        for (const s of secondary) {
                            yield walkBackwardVersionPreserving(s, path, frame)
                        }
                    } else {
                        addConsumerCandidate({
                            uri: node.uri,
                            range: node.range,
                            expression: node.expression,
                            kind: 'fieldnames_introspection',
                            reason: unknownMergePresenceReason(primaryLabel, topKey, node.expression)
                        })
                    }
                    break
                }
                case 'unknown': {
                    const slotRes = graph.resolveCellSlotInFrame(node, frame)
                    if (slotRes != null) {
                        for (const v of slotRes.versions) {
                            yield walkBackwardVersionPreserving(v, path, slotRes.frame)
                        }
                    } else {
                        backVpAnchors.push({ nodeId, path, frame })
                    }
                    break
                }
                default:
                    break
            }
        } finally {
            popActiveNode(backVpActive, activeKey, prevActive)
        }
    }

    // Separate forward version-preserving walk
    const fwdVpVisited = new Set<string>()
    const fwdVpActive = new Map<string, number>()
    const seenLazyMergeSynthKeys = new Set<string>()
    const synthesizedLazyMergeAccesses = new Map<string, {
        readonly role: 'reader' | 'existence_check'
        readonly occurrence: FieldPathOccurrence
        readonly siteKey: string
        matchedRole: FieldMatchRole
        matchedMandatory: boolean
    }>()
    const recordSynthesizedMergeMatch = (
        siteKey: string,
        role: 'reader' | 'existence_check',
        occurrence: FieldPathOccurrence,
        slicePath: readonly string[],
        accPath: readonly string[],
        conditional: boolean
    ): void => {
        let visitRole: FieldMatchRole | null = null
        if (pathsEqual(slicePath, accPath)) {
            visitRole = 'exact'
        } else if (isPathPrefix(slicePath, accPath)) {
            visitRole = 'descendant_access'
        } else if (accPath.length > 0 && isPathPrefix(accPath, slicePath)) {
            visitRole = 'ancestor_access'
        }
        if (visitRole == null) return
        const existing = synthesizedLazyMergeAccesses.get(siteKey)
        if (existing == null) {
            synthesizedLazyMergeAccesses.set(siteKey, {
                role,
                occurrence,
                siteKey,
                matchedRole: visitRole,
                matchedMandatory: !conditional
            })
            return
        }
        const strictlyHigher =
            (visitRole === 'exact' && existing.matchedRole !== 'exact') ||
            (visitRole === 'descendant_access' && existing.matchedRole === 'ancestor_access')
        if (strictlyHigher) {
            existing.matchedRole = visitRole
            existing.matchedMandatory = !conditional
        } else if (visitRole === existing.matchedRole && !conditional) {
            existing.matchedMandatory = true
        }
    }

    function * walkForwardVersionPreserving (
        nodeId: VersionId,
        path: readonly string[],
        canCrossSymbolicOutput = true,
        fwdStack: SubstFrame | null = null
    ): Traversal<void> {
        const activeKey = fwdStack == null ? nodeId : `${nodeId}|${fwdStack.chainKey}`
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (fwdVpActive.get(activeKey) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            addConsumerCandidate({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during forward version-preserving walk.'
            })
            return
        }
        const key = `${activeKey}|${pathToKey(path)}|${canCrossSymbolicOutput ? '1' : '0'}`
        if (fwdVpVisited.has(key)) {
            return
        }
        fwdVpVisited.add(key)
        addToSlice(nodeId, path, fwdStack)
        collectSliceNodeTaints(nodeId, path, fwdStack)

        const prevActive = fwdVpActive.get(activeKey) ?? 0
        fwdVpActive.set(activeKey, prevActive + 1)
        try {
            if (fwdStack != null) {
                for (const [outIdx, symOut] of fwdStack.binding.symOutsByOutput.entries()) {
                    if (symOut.has(nodeId)) {
                        const retId = fwdStack.binding.retIdsByOutput.get(outIdx)
                        if (retId != null) {
                            yield walkForwardVersionPreserving(retId, path, canCrossSymbolicOutput, fwdStack.parent)
                        }
                    }
                }
            } else if (canCrossSymbolicOutput) {
                const symInsts = graph.symbolicOutputInstances.get(nodeId)
                if (symInsts != null) {
                    for (const instId of symInsts.keys()) {
                        yield walkForwardVersionPreserving(instId, path, true, null)
                    }
                }
                const lazyRets = graph.lazyOutputCallReturns.get(nodeId)
                if (lazyRets != null) {
                    for (const retId of lazyRets.keys()) {
                        yield walkForwardVersionPreserving(retId, path, true, null)
                    }
                }
            }

            const lazyEdges = graph.lazyCallArgEdges.get(nodeId)
            if (lazyEdges != null) {
                for (const edge of lazyEdges) {
                    if (edge.specializedOnly) continue
                    if ((fwdStack?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                        addConsumerCandidate({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: selected.rootVarName,
                            kind: 'recursive_cycle',
                            reason: 'Recursive or deep lazy call chain encountered during forward version-preserving walk.'
                        })
                        break
                    }
                    yield walkForwardVersionPreserving(edge.paramId, path, canCrossSymbolicOutput, pushSubstFrame(fwdStack, edge.frame))
                }
            }

            const children = graph.consumers(nodeId)
            if (children == null) {
                return
            }

            for (const childId of children) {
                const child = graph.nodes.get(childId)
                if (child == null) {
                    continue
                }
                if (child.kind === 'call_return' && child.lazyBinding != null && child.callerForwardInputs?.has(nodeId) !== true) {
                    continue
                }
                if (child.kind === 'copy' && child.cellInput === true &&
                    (path.length > 0 ? path[0] !== '{}' : graph.isNonCellValue(new Set([nodeId]), undefined, fwdStack))) continue
                switch (child.kind) {
                    case 'copy':
                    case 'call_return':
                        yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, fwdStack)
                        break
                    case 'branch_join': {
                        if (fwdStack != null) {
                            const defSpec = graph.paramDefaultBranches.get(childId)
                            if (defSpec != null && defSpec.scopeKey === fwdStack.binding.calleeScopeKey) {
                                const isOmitted = defSpec.paramIndex >= fwdStack.binding.callerArgs.length ||
                                    fwdStack.binding.omittedArgIndices?.has(defSpec.paramIndex) === true
                                const paramId = graph.paramNodes.get(`${defSpec.scopeKey}::param::${defSpec.paramIndex}`)
                                if (!isOmitted && nodeId !== paramId) {
                                    break
                                }
                                if (isOmitted && nodeId === paramId) {
                                    break
                                }
                            }
                        }
                        yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, fwdStack)
                        break
                    }
                    case 'param':
                        if (
                            graph.eagerParamIncomingArgs.get(childId)?.has(nodeId) === true &&
                            !graph.isParamEdgeSpecializedOnly(childId, nodeId)
                        ) {
                            yield walkForwardVersionPreserving(childId, path, false, null)
                        }
                        break
                    case 'persistent':
                        if (child.mode === 'init_once') {
                            yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, null)
                        }
                        break
                    case 'struct_literal': {
                        // Parent struct wraps this value under one of its fields
                        for (const [fieldName, fv] of child.fields.entries()) {
                            if (fv.has(nodeId)) {
                                yield walkForwardVersionPreserving(childId, [fieldName, ...path], canCrossSymbolicOutput, fwdStack)
                            }
                        }
                        break
                    }
                    case 'project': {
                        if (isPathPrefix(child.prefix, path)) {
                            yield walkForwardVersionPreserving(childId, path.slice(child.prefix.length), canCrossSymbolicOutput, fwdStack)
                        } else if (isPathPrefix(path, child.prefix)) {
                            // Querying an intermediate struct, e.g. `cfg.jammer`, and code extracts `cfg.jammer.follower`:
                            // propagate with remaining `[]` to capture descendant accesses
                            yield walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput, fwdStack)
                        }
                        break
                    }
                    case 'write': {
                        // If this node is the RHS of `parent.k = node`, track under `[...child.path, ...path]`
                        if (child.rhs.has(nodeId)) {
                            yield walkForwardVersionPreserving(childId, [...child.path, ...path], canCrossSymbolicOutput, fwdStack)
                        }
                        if (child.prev.has(nodeId)) {
                            // STOP at EVERY overlapping write (ancestor, exact, OR descendant)!
                            if (!pathsOverlap(child.path, path)) {
                                // Strictly disjoint write: version of `path` is preserved!
                                yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, fwdStack)
                            }
                        }
                        break
                    }
                    case 'kill': {
                        // STOP at EVERY overlapping kill (ancestor, exact, OR descendant)!
                        if (pathsOverlap(child.path, path)) {
                            break
                        }
                        yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, fwdStack)
                        break
                    }
                    case 'merge': {
                        const mergeFrame = fwdStack
                        const synthesizeLazyMerge = (fromDst: boolean): void => {
                            if (mergeFrame == null) return
                            const meta = graph.mergeMetaById.get(childId)
                            if (meta == null || meta.enclosingScopeKey !== mergeFrame.binding.calleeScopeKey) return
                            const synthKey = `${childId}|${mergeFrame.chainKey}|${fromDst ? 'd' : 's'}|${pathToKey(path)}`
                            if (seenLazyMergeSynthKeys.has(synthKey)) return
                            seenLazyMergeSynthKeys.add(synthKey)
                            const srcKeyInfo = graph.collectKnownTopLevelKeys(child.src, [], undefined, mergeFrame)
                            const mergeCond = meta.conditional || mergeFrame.binding.isConditional
                            const viaHelper = meta.viaHelper ?? meta.enclosingScope
                            if (!fromDst) {
                                for (const k of srcKeyInfo.keys) {
                                    if (!isValidMatlabFieldName(k)) continue
                                    if (meta.mode === 'overwrite' || graph.getTopLevelKeyPresence(child.dst, k, undefined, mergeFrame) !== 'always') {
                                        recordSynthesizedMergeMatch(
                                            `merge|${childId}|${mergeFrame.chainKey}|reader|${k}`,
                                            'reader',
                                            {
                                                uri: meta.uri,
                                                range: meta.range,
                                                expression: meta.expression,
                                                enclosingScope: meta.enclosingScope,
                                                syntaxKind: 'helper_read',
                                                matchRole: 'exact',
                                                conditional: true,
                                                viaHelper
                                            },
                                            path,
                                            [k],
                                            true
                                        )
                                    }
                                }
                                if (!srcKeyInfo.isComplete) {
                                    candidates.add({
                                        uri: meta.uri,
                                        range: meta.range,
                                        expression: meta.expression,
                                        category: 'reader',
                                        kind: 'fieldnames_introspection',
                                        reason: `Struct merge "${meta.expression}" copies fields from a source struct with statically unknown or dynamic keys.`
                                    })
                                }
                            } else if (meta.mode === 'fill_missing') {
                                for (const k of srcKeyInfo.keys) {
                                    if (!isValidMatlabFieldName(k)) continue
                                    recordSynthesizedMergeMatch(
                                        `merge|${childId}|${mergeFrame.chainKey}|check|${k}`,
                                        'existence_check',
                                        {
                                            uri: meta.uri,
                                            range: meta.range,
                                            expression: meta.expression,
                                            enclosingScope: meta.enclosingScope,
                                            syntaxKind: 'helper_existence_check',
                                            matchRole: 'exact',
                                            conditional: mergeCond,
                                            viaHelper
                                        },
                                        path,
                                        [k],
                                        mergeCond
                                    )
                                }
                                if (!srcKeyInfo.isComplete) {
                                    candidates.add({
                                        uri: meta.uri,
                                        range: meta.range,
                                        expression: meta.expression,
                                        category: 'existence_check',
                                        kind: 'fieldnames_introspection',
                                        reason: `Struct merge "${meta.expression}" copies fields from a source struct with statically unknown or dynamic keys.`
                                    })
                                }
                            }
                        }
                        if (child.dst.has(nodeId)) {
                            synthesizeLazyMerge(true)
                        }
                        if (child.src.has(nodeId)) {
                            synthesizeLazyMerge(false)
                        }
                        if (path.length === 0) {
                            if (child.dst.has(nodeId)) {
                                yield walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput, mergeFrame)
                            }
                            if (child.src.has(nodeId)) {
                                const srcKeys = graph.collectKnownTopLevelKeys(child.src, [], undefined, mergeFrame)
                                if (srcKeys.isComplete) {
                                    for (const k of srcKeys.keys) {
                                        if (child.mode === 'fill_missing' && graph.getTopLevelKeyPresence(child.dst, k, undefined, mergeFrame) === 'always') {
                                            continue
                                        }
                                        yield walkForwardVersionPreserving(childId, [k], canCrossSymbolicOutput, mergeFrame)
                                    }
                                } else {
                                    yield walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput, mergeFrame)
                                }
                            }
                            break
                        }
                        const topKey = path[0]
                        const { primary, primaryLabel } = getMergePrecedence(child)
                        if (child.dst.has(nodeId)) {
                            if (child.mode === 'fill_missing') {
                                yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, mergeFrame)
                            } else {
                                const pP = graph.getTopLevelKeyPresence(primary, topKey, undefined, mergeFrame)
                                if (pP === 'never' || pP === 'conditional') {
                                    yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, mergeFrame)
                                } else if (pP === 'unknown') {
                                    addConsumerCandidate({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, child.expression)
                                    })
                                    yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, mergeFrame)
                                }
                            }
                        }
                        if (child.src.has(nodeId)) {
                            if (child.mode === 'overwrite') {
                                if (graph.getTopLevelKeyPresence(child.src, topKey, undefined, mergeFrame) !== 'never') {
                                    yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, mergeFrame)
                                }
                            } else {
                                const pP = graph.getTopLevelKeyPresence(primary, topKey, undefined, mergeFrame)
                                if (pP === 'never' || pP === 'conditional') {
                                    if (graph.getTopLevelKeyPresence(child.src, topKey, undefined, mergeFrame) !== 'never') {
                                        yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, mergeFrame)
                                    }
                                } else if (pP === 'unknown') {
                                    addConsumerCandidate({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, child.expression)
                                    })
                                    yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, mergeFrame)
                                }
                            }
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill': {
                        const kindTag = dynamicMutationUnresolvedKind(child)
                        if (child.kind === 'dynamic_write' && child.sourceVersions.has(nodeId)) {
                            addConsumerCandidate({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                kind: kindTag,
                                reason: child.reason
                            })
                        }
                        if (child.prev.has(nodeId)) {
                            // Treat overlapping dynamic mutation as a non-traversable taint boundary; propagate over strictly disjoint mutations!
                            if (pathScopeOverlaps(child.pathScope, path)) {
                                addConsumerCandidate({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.keyExpr,
                                    kind: kindTag,
                                    reason: child.reason
                                })
                            } else {
                                yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, fwdStack)
                            }
                        }
                        break
                    }
                    case 'dynamic_project': {
                        if (pathScopeOverlaps(child.pathScope, path) && graph.excludedKeys.get(child.range)?.includes(path[0]) !== true) {
                            const visitor = graph.recursiveVisits.get(child.range)
                            const results = visitor == null ? candidates : deferredVisits.get(visitor) ?? new FieldCandidates()
                            if (visitor != null) deferredVisits.set(visitor, results)
                            results.add({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                category: 'reader',
                                kind: 'dynamic_field_access',
                                reason: child.reason
                            })
                        }
                        break
                    }
                    case 'unknown': {
                        if (((child.cell != null || child.elementTransfer != null) && path.length > 0) ||
                            child.elementTransfer === 'slot') {
                            // A slot or cell container adds a cell boundary. Braces remove it, and (:) preserves it.
                            let next = path
                            if (child.elementTransfer === 'read' && path[0] === '{}') {
                                next = path.slice(1)
                            } else if ((child.elementTransfer === 'slot' || child.cell != null) && path[0] !== '{}') {
                                next = ['{}', ...path]
                            }
                            yield walkForwardVersionPreserving(childId, next, canCrossSymbolicOutput, fwdStack)
                        } else if (child.cell != null || (child.originClass === 'opaque_expr' && child.container != null)) {
                            // Exact brace reads link directly to their source versions.
                            // Follow cell and array containers for downstream indexed reads and escapes.
                            yield walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput, fwdStack)
                        } else if (
                            child.originClass === 'aggregate_element' ||
                            child.originClass === 'dependent_external_api' ||
                            (child.originClass === 'opaque_expr' && child.inputVersions.has(nodeId))
                        ) {
                            addConsumerCandidate({
                                uri: child.uri,
                                range: child.range,
                                expression: child.originClass,
                                kind: unknownOriginUnresolvedKind(child.originClass),
                                reason: child.reason
                            })
                        }
                        break
                    }
                }
            }
        } finally {
            popActiveNode(fwdVpActive, activeKey, prevActive)
        }
    }

    // Run separate backward & forward walks starting directly at `(selectedVersions, selectedPath)`!
    for (const v of selectedVersions) {
        if (selected.cursorKind !== 'write' && selected.cursorKind !== 'struct_key') {
            await runTraversalAsync(walkBackwardVersionPreserving(v, selectedPath, null), cancel)
        }
        await runTraversalAsync(walkForwardVersionPreserving(v, selectedPath, true, null), cancel)
    }
    // For read/existence cursors on a leaf field, also walk forward from exact-write / struct-literal
    // anchors reached without crossing any overlapping write/kill (so sibling consumers of the exact
    // same version are discovered, while linear intermediate versions like `x = s; s.b = 2; y = s` stay isolated!)
    if (selected.cursorKind !== 'write' && selected.cursorKind !== 'struct_key') {
        for (const anchor of backVpAnchors) {
            await runTraversalAsync(walkForwardVersionPreserving(anchor.nodeId, anchor.path, true, anchor.frame), cancel)
        }
    }

    // Only uncertainty already present in the backward cone propagates to readers and checks.
    const directCategories = candidates.categories
    const uncertainPresence = backwardHasUncertainFieldPresence &&
        (directCategories.has('producer') || directCategories.has('all'))

    // Match all recorded reader & existence-check occurrences against the version-preserving slice
    for (const acc of recordedAccesses) {
        if (acc.onlyForFormalQueryScope != null && acc.onlyForFormalQueryScope !== selected.scopeKey) {
            continue
        }
        const pairsLookup = acc.onlyForFormalQueryScope != null ? formalSlicePairs : slicePairs
        let matchedRole: FieldMatchRole | null = null
        let matchedMandatory = false
        for (const visit of acc.visits) {
            let visitRole: FieldMatchRole | null = null
            for (const bv of visit.baseVersions) {
                const pKeys = pairsLookup.get(bv)
                if (pKeys == null) {
                    continue
                }
                for (const pk of pKeys) {
                    const slicePath = pk.length === 0 ? [] : pk.split('.')
                    if (pathsEqual(slicePath, acc.path)) {
                        visitRole = 'exact'
                        break
                    } else if (isPathPrefix(slicePath, acc.path)) {
                        visitRole = 'descendant_access'
                    } else if (acc.path.length > 0 && isPathPrefix(acc.path, slicePath)) {
                        if (visitRole == null) {
                            visitRole = 'ancestor_access'
                        }
                    }
                }
                if (visitRole === 'exact') {
                    break
                }
            }
            if (visitRole != null) {
                const strictlyHigher =
                    matchedRole == null ||
                    (visitRole === 'exact' && matchedRole !== 'exact') ||
                    (visitRole === 'descendant_access' && matchedRole === 'ancestor_access')
                if (strictlyHigher) {
                    matchedRole = visitRole
                    matchedMandatory = !visit.conditional
                } else if (visitRole === matchedRole && !visit.conditional) {
                    matchedMandatory = true
                }
            }
        }
        if (matchedRole != null) {
            const occ: FieldPathOccurrence = {
                ...acc.occurrence,
                conditional: !matchedMandatory,
                matchRole: matchedRole
            }
            if (acc.role === 'reader') {
                readerItems.add(occ, acc.siteKey)
            } else {
                existenceItems.add(occ, acc.siteKey)
            }
        }
    }

    for (const synth of synthesizedLazyMergeAccesses.values()) {
        const occ: FieldPathOccurrence = {
            ...synth.occurrence,
            conditional: !synth.matchedMandatory,
            matchRole: synth.matchedRole
        }
        if (synth.role === 'reader') {
            readerItems.add(occ, synth.siteKey)
        } else {
            existenceItems.add(occ, synth.siteKey)
        }
    }

    for (const [visit, findings] of deferredVisits) {
        if (![...readerItems.values()].some(r => r.range === visit.read && r.matchRole === 'exact') ||
            ![...existenceItems.values()].some(r => r.range === visit.names && r.matchRole === 'exact')) candidates.addAll(findings)
    }

    // Check path overlap before tracing the origins of an unlinked access.
    const isCovered = (id: VersionId, frame: SubstFrame | null = null): boolean => {
        const key = frame == null ? id : `${id}|${frame.chainKey}`
        return sliceVisitedFrames.has(key) || backwardVisitedFrames.has(key)
    }

    const targetLeaf = selectedPath[selectedPath.length - 1]
    for (const ul of unlinkedAccesses) {
        let overlaps = false
        if (ul.isDynamic) {
            if (ul.path.length === 0 && ul.possibleKeys != null && !ul.possibleKeys.some(key => selectedPath.includes(key))) continue
            overlaps = ul.path.length === 0 ||
                selectedPath.some((_, idx) => pathsOverlap(selectedPath.slice(idx), ul.path)) ||
                ul.path.some((_, idx) => pathsOverlap(ul.path.slice(idx), selectedPath))
        } else if (ul.path.length > 0 && targetLeaf != null) {
            const ulLeaf = ul.path[ul.path.length - 1]
            overlaps =
                ulLeaf === targetLeaf ||
                selectedPath.includes(ulLeaf) ||
                ul.path.includes(targetLeaf)
        }
        if (overlaps && !canExcludeUnlinkedAccess(graph, ul, isCovered, selectedPath)) {
            candidates.add({
                uri: ul.uri,
                range: ul.range,
                expression: ul.expression,
                category: ul.role,
                kind: ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'unknown_origin_access'),
                reason: ul.reason
            }, 'unlinked')
        }
    }

    candidates.addAll(workspaceCandidates)

    const sortOccurrences = (items: FieldOccurrences): FieldPathOccurrence[] => {
        return [...items.values()].sort((a, b) => {
            const uriCmp = a.uri.localeCompare(b.uri)
            if (uriCmp !== 0) {
                return uriCmp
            }
            const lineCmp = a.range.start.line - b.range.start.line
            if (lineCmp !== 0) {
                return lineCmp
            }
            return a.range.start.character - b.range.start.character
        })
    }

    const coverage = FieldCoverage.usages(
        { failedFiles, skippedFiles, workspaceDiscoveryIncomplete, missingReleaseEnv },
        candidates,
        uncertainPresence
    )
    return {
        ...fieldAnalysis(built, selected, originLabels, candidates, coverage),
        producers: sortOccurrences(producerItems),
        readers: sortOccurrences(readerItems),
        existenceChecks: sortOccurrences(existenceItems)
    }
}
