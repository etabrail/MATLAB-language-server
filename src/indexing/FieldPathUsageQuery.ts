// Copyright 2026 The MathWorks, Inc.

import { FieldCandidates, FieldPathUnresolvedCandidate } from './FieldCandidates'
import { FieldCoverage } from './FieldCoverage'
import { FieldMatchRole, FieldOccurrences, FieldPathOccurrence } from './FieldOccurrences'
import {
    UnsupportedFieldAnalysis,
    FieldPathUsageAnalysis,
    VersionId,
    RecordedCursorSite,
    UnlinkedAccessRecord,
    MAX_TRAVERSAL_PREFIX_DEPTH,
    MAX_SAME_NODE_ACTIVE_STACK,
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
    RecursiveVisit,
    makeUnsupportedResult
} from './FieldVersionGraph'
import {
    FindFieldPathUsagesOptions,
    FieldGraphOutcome,
    fieldAnalysis,
    sameCursorRange,
    findSyntaxIssueResult,
    validateSelectedFieldCursor
} from './FieldEvalState'

/** Exclude an access only when each origin is independent or already covered by the query. */
export function canExcludeUnlinkedAccess (
    graph: VersionGraph,
    access: UnlinkedAccessRecord,
    isCovered: (id: VersionId) => boolean,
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
    stack.push(access.baseVersions, member, access.isDynamic && !receiverOnly)
    for (let step = stack.pop(); step != null; step = stack.pop()) {
        if ('completedKey' in step) continue
        const { id, path, dynamic } = step
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH) return false
        const key = `${id}|${dynamic ? '*' : pathToKey(path)}`
        if (seen.has(key)) continue
        seen.add(key)
        const node = graph.nodes.get(id)
        if (node == null) return false
        if (isCovered(id)) continue
        if (!stack.enter(id, key)) return false

        switch (node.kind) {
            case 'struct_literal': {
                if (receiverOnly && !dynamic && path.length === 0) break
                if (receiverOnly && path[0] === '*') {
                    for (const child of node.fields.values()) stack.push(child, path.slice(1))
                } else if (dynamic || path.length === 0) {
                    const fields = Array.from(node.fields.values())
                    for (let i = fields.length - 1; i >= 0; i--) stack.push(fields[i], [], true)
                } else {
                    const child = node.fields.get(path[0])
                    if (child != null) stack.push(child, path.slice(1))
                }
                break
            }
            case 'unknown':
                if (node.payload != null) {
                    stack.push(node.payload, path, dynamic)
                    break
                }
                if (node.originClass === 'aggregate_element' && node.container?.size === 0 && node.inputVersions.size === 0) {
                    // A bound scalar slice has no tracked sources after substitution.
                    break
                }
                if (receiverOnly && !dynamic && path.length === 0 && node.container != null && node.container.size > 0) {
                    stack.push(node.container, [])
                } else if (node.originClass === 'opaque_expr' && node.container != null) {
                    stack.push(node.container, path, dynamic)
                } else if (node.originClass === 'aggregate_element' && (node.cell != null || node.nonCell === true || node.inputVersions.size > 0)) {
                    // Trace the values that enter a cell or indexed aggregate. An unbound input
                    // still prevents exclusion even if all other slots are independent.
                    if (receiverOnly && !dynamic && (node.cell != null || node.container == null)) stack.push(node.inputVersions, path)
                    else stack.push(node.inputVersions, [], true)
                } else if (node.originClass !== 'independent_external_api') return false
                break
            case 'copy':
                // An empty copy has only primitive inputs after specialization.
                stack.push(node.from, path, dynamic)
                break
            case 'project':
                if (node.base.size === 0) return false
                stack.push(node.base, [...node.prefix, ...path], dynamic)
                break
            case 'dynamic_project':
                if (node.base.size === 0) return false
                // Preserve the remaining owner path through one dynamic selection.
                // The wildcard stands for a single field, never its descendants.
                if (receiverOnly && !dynamic) stack.push(node.base, ['*', ...path])
                else stack.push(node.base, [], true)
                break
            case 'write':
                if (receiverOnly && !dynamic && path[0] === '*') {
                    stack.push(node.prev, path)
                    stack.push(node.rhs, path.slice(1), node.path.length !== 1)
                } else if (receiverOnly && !dynamic && isPathPrefix(path, node.path) && path.length < node.path.length) {
                    stack.push(node.prev, path)
                } else if (dynamic || path.length === 0) {
                    stack.push(node.rhs, [], true)
                    stack.push(node.prev, [], true)
                } else if (isPathPrefix(node.path, path)) {
                    stack.push(node.rhs, path.slice(node.path.length))
                } else {
                    if (isPathPrefix(path, node.path)) stack.push(node.rhs, [], true)
                    stack.push(node.prev, path)
                }
                break
            case 'kill':
            case 'dynamic_kill':
            case 'dynamic_write':
                if (node.prev.size === 0) return false
                if (node.kind === 'dynamic_write') {
                    if (receiverOnly && !dynamic && path[0] === '*' && node.pathScope.kind === 'all') {
                        stack.push(node.sourceVersions, path.slice(1))
                    } else if (!receiverOnly || dynamic || path.length > 0) stack.push(node.sourceVersions, [], true)
                }
                stack.push(node.prev, path, dynamic)
                break
            case 'call_return':
                if (node.body.size === 0) return false
                stack.push(node.body, path, dynamic)
                break
            case 'branch_join':
                if (node.branches.length === 0) return false
                for (let i = node.branches.length - 1; i >= 0; i--) {
                    if (node.branches[i].size === 0) return false
                    stack.push(node.branches[i], path, dynamic)
                }
                break
            case 'merge':
                if (node.dst.size === 0 && node.src.size === 0) return false
                stack.push(node.src, path, dynamic)
                stack.push(node.dst, path, dynamic)
                break
            case 'persistent':
                if (node.singleton === true) break
                if (receiverOnly && !dynamic && node.ownDictionary === true) {
                    if (path.length === 0) break
                    const members = graph.dictionaryMembers.get(node.scopeKey + '::' + node.varName)
                    if (path[0] === '*' && members != null && members.size > 0) {
                        stack.push(members, path.slice(1))
                        break
                    }
                }
                if (node.mode !== 'init_once' || node.init.size === 0) return false
                stack.push(node.init, path, dynamic)
                break
            case 'param': {
                const incoming = graph.paramIncomingArgs.get(id)
                if (incoming == null && graph.primitiveArguments.has(id)) break
                if (incoming == null || incoming.size === 0) return false
                // Literal-key calls have their own instantiated reads. Do not
                // trace the generic selector back through those calls again.
                if (access.isDynamic && access.baseVersions.has(id)) {
                    for (const arg of incoming) {
                        if (!graph.isParamEdgeSpecializedOnly(id, arg)) stack.push(new Set([arg]), path, dynamic)
                    }
                } else stack.push(incoming, path, dynamic)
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
    const selectedVersions = selected.versions
    const selectedPath = selected.path

    const producerItems = new FieldOccurrences('usage')
    const readerItems = new FieldOccurrences('usage')
    const existenceItems = new FieldOccurrences('usage')
    const candidates = new FieldCandidates()
    const originLabels = new Set<string>()

    // (a) Backward def-use cone for producers
    const backwardVisited = new Set<string>()
    const backwardVisitedNodes = new Set<VersionId>()
    const backProdActive = new Map<VersionId, number>()
    let backwardHasUncertainFieldPresence = false

    const walkBackwardProducers = (nodeId: VersionId, path: readonly string[]): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backProdActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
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
        const memoKey = `${nodeId}|${pathToKey(path)}`
        if (backwardVisited.has(memoKey)) {
            return
        }
        backwardVisited.add(memoKey)
        backwardVisitedNodes.add(nodeId)

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return
        }

        // Check taints attached to this node
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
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

        const prevActive = backProdActive.get(nodeId) ?? 0
        backProdActive.set(nodeId, prevActive + 1)
        try {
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
                                walkBackwardProducers(c, path.slice(1))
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
                                walkBackwardProducers(r, rem)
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
                            walkBackwardProducers(p, path)
                        }
                        return
                    }
                    // Disjoint write: continue into prev
                    for (const p of node.prev) {
                        walkBackwardProducers(p, path)
                    }
                    break
                }
                case 'kill': {
                    if (isPathPrefix(node.path, path)) {
                    // Killed on this branch -> STOP!
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardProducers(p, path)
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
                        walkBackwardProducers(p, path)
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
                        walkBackwardProducers(p, path)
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
                        walkBackwardProducers(p, path)
                    }
                    break
                case 'project':
                    for (const b of node.base) {
                        walkBackwardProducers(b, [...node.prefix, ...path])
                    }
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const b of br) {
                            walkBackwardProducers(b, path)
                        }
                    }
                    break
                case 'merge': {
                    if (path.length === 0) {
                        for (const d of node.dst) {
                            walkBackwardProducers(d, [])
                        }
                        for (const s of node.src) {
                            walkBackwardProducers(s, [])
                        }
                        break
                    }
                    const topKey = path[0]
                    const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                    const pP = graph.getTopLevelKeyPresence(primary, topKey)
                    if (pP === 'always') {
                        for (const p of primary) {
                            walkBackwardProducers(p, path)
                        }
                    } else if (pP === 'never') {
                        for (const s of secondary) {
                            walkBackwardProducers(s, path)
                        }
                    } else {
                        for (const p of primary) {
                            walkBackwardProducers(p, path)
                        }
                        for (const s of secondary) {
                            walkBackwardProducers(s, path)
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
                    for (const b of node.body) {
                        walkBackwardProducers(b, path)
                    }
                    break
                case 'param': {
                    const incoming = graph.paramIncomingArgs.get(node.id)
                    if (incoming != null && incoming.size > 0) {
                        for (const argId of incoming) {
                            walkBackwardProducers(argId, path)
                        }
                    } else {
                        originLabels.add(node.label)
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
                        walkBackwardProducers(i, path)
                    }
                    break
                }
                case 'unknown': {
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
                            walkBackwardProducers(inp, path)
                        }
                    }
                    break
                }
            }
        } finally {
            popActiveNode(backProdActive, nodeId, prevActive)
        }
    }

    for (const v of selectedVersions) {
        walkBackwardProducers(v, selectedPath)
    }

    // (b) Separate Backward & Forward Version-Preserving Walks for Readers & Existence Checks
    //     - Never restart from every backward producer
    //     - Stop at EVERY overlapping write/kill (ancestor, exact, OR descendant)
    //     - Never enter a BranchJoin from one branch and exit backward into another
    //     - Treat overlapping DynamicWrite/DynamicKill as non-traversable taint boundaries
    const slicePairs = new Map<VersionId, Set<string>>() // nodeId -> set of pathKeys reachable in slice
    const addToSlice = (nodeId: VersionId, path: readonly string[]): boolean => {
        const pk = pathToKey(path)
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
    const collectSliceNodeTaints = (nodeId: VersionId, path: readonly string[]): void => {
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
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
    const backVpActive = new Map<VersionId, number>()
    const backVpAnchors: Array<{ readonly nodeId: VersionId, readonly path: readonly string[] }> = []

    const walkBackwardVersionPreserving = (nodeId: VersionId, path: readonly string[]): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backVpActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            addConsumerCandidate({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during version-preserving walk.'
            })
            return
        }
        const key = `${nodeId}|${pathToKey(path)}`
        if (backVpVisited.has(key)) {
            return
        }
        backVpVisited.add(key)
        addToSlice(nodeId, path)
        collectSliceNodeTaints(nodeId, path)

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return
        }

        const prevActive = backVpActive.get(nodeId) ?? 0
        backVpActive.set(nodeId, prevActive + 1)
        try {
            switch (node.kind) {
                case 'write':
                    if (pathsOverlap(node.path, path)) {
                    // Stop at EVERY overlapping write (ancestor, exact, OR descendant)!
                    // Record this node itself as a forward anchor ONLY if it is exact (the selected value's direct writer).
                        if (pathsEqual(node.path, path)) {
                            backVpAnchors.push({ nodeId, path })
                        } else if (isPathPrefix(node.path, path) && node.rhs.size > 0) {
                            const rem = path.slice(node.path.length)
                            for (const r of node.rhs) {
                                walkBackwardVersionPreserving(r, rem)
                            }
                        }
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'kill':
                    if (pathsOverlap(node.path, path)) {
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardVersionPreserving(p, path)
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
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'copy':
                    for (const p of node.from) {
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'project':
                    for (const b of node.base) {
                        walkBackwardVersionPreserving(b, [...node.prefix, ...path])
                    }
                    break
                case 'call_return':
                    for (const b of node.body) {
                        walkBackwardVersionPreserving(b, path)
                    }
                    break
                case 'param': {
                    const incoming = graph.paramIncomingArgs.get(node.id)
                    if (incoming != null && incoming.size > 0) {
                        for (const argId of incoming) {
                            walkBackwardVersionPreserving(argId, path)
                        }
                    }
                    break
                }
                case 'persistent':
                    if (node.mode === 'init_once') {
                        for (const i of node.init) {
                            walkBackwardVersionPreserving(i, path)
                        }
                    }
                    break
                case 'struct_literal':
                    if (path.length > 1) {
                        const child = node.fields.get(path[0])
                        if (child != null && child.size > 0) {
                            for (const c of child) {
                                walkBackwardVersionPreserving(c, path.slice(1))
                            }
                            break
                        }
                    }
                    backVpAnchors.push({ nodeId, path })
                    break
                case 'branch_join':
                // Walk backward into incoming branches (never bouncing forward out of sibling branches)
                    for (const br of node.branches) {
                        for (const b of br) {
                            walkBackwardVersionPreserving(b, path)
                        }
                    }
                    break
                case 'merge': {
                    if (path.length === 0) {
                        for (const d of node.dst) {
                            walkBackwardVersionPreserving(d, [])
                        }
                        for (const s of node.src) {
                            walkBackwardVersionPreserving(s, [])
                        }
                        break
                    }
                    const topKey = path[0]
                    const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                    const pP = graph.getTopLevelKeyPresence(primary, topKey)
                    if (pP === 'always') {
                        for (const p of primary) {
                            walkBackwardVersionPreserving(p, path)
                        }
                    } else if (pP === 'never') {
                        for (const s of secondary) {
                            walkBackwardVersionPreserving(s, path)
                        }
                    } else if (pP === 'conditional') {
                        for (const p of primary) {
                            walkBackwardVersionPreserving(p, path)
                        }
                        for (const s of secondary) {
                            walkBackwardVersionPreserving(s, path)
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
                default:
                    break
            }
        } finally {
            popActiveNode(backVpActive, nodeId, prevActive)
        }
    }

    // Separate forward version-preserving walk
    const fwdVpVisited = new Set<string>()
    const fwdVpActive = new Map<VersionId, number>()
    const walkForwardVersionPreserving = (
        nodeId: VersionId,
        path: readonly string[],
        canCrossSymbolicOutput = true
    ): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (fwdVpActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            addConsumerCandidate({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during forward version-preserving walk.'
            })
            return
        }
        const key = `${nodeId}|${pathToKey(path)}|${canCrossSymbolicOutput ? '1' : '0'}`
        if (fwdVpVisited.has(key)) {
            return
        }
        fwdVpVisited.add(key)
        addToSlice(nodeId, path)
        collectSliceNodeTaints(nodeId, path)

        const prevActive = fwdVpActive.get(nodeId) ?? 0
        fwdVpActive.set(nodeId, prevActive + 1)
        try {
            if (canCrossSymbolicOutput) {
                const symInsts = graph.symbolicOutputInstances.get(nodeId)
                if (symInsts != null) {
                    for (const instId of symInsts.keys()) {
                        walkForwardVersionPreserving(instId, path, true)
                    }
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
                if (child.kind === 'copy' && child.cellInput === true &&
                    (path.length > 0 ? path[0] !== '{}' : graph.isNonCellValue(new Set([nodeId])))) continue
                switch (child.kind) {
                    case 'copy':
                    case 'call_return':
                    case 'branch_join':
                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        break
                    case 'param':
                        if (
                            graph.paramIncomingArgs.get(childId)?.has(nodeId) === true &&
                            !graph.isParamEdgeSpecializedOnly(childId, nodeId)
                        ) {
                            walkForwardVersionPreserving(childId, path, false)
                        }
                        break
                    case 'persistent':
                        if (child.mode === 'init_once') {
                            walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        }
                        break
                    case 'struct_literal': {
                        // Parent struct wraps this value under one of its fields
                        for (const [fieldName, fv] of child.fields.entries()) {
                            if (fv.has(nodeId)) {
                                walkForwardVersionPreserving(childId, [fieldName, ...path], canCrossSymbolicOutput)
                            }
                        }
                        break
                    }
                    case 'project': {
                        if (isPathPrefix(child.prefix, path)) {
                            walkForwardVersionPreserving(childId, path.slice(child.prefix.length), canCrossSymbolicOutput)
                        } else if (isPathPrefix(path, child.prefix)) {
                            // Querying an intermediate struct, e.g. `cfg.jammer`, and code extracts `cfg.jammer.follower`:
                            // propagate with remaining `[]` to capture descendant accesses
                            walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput)
                        }
                        break
                    }
                    case 'write': {
                        // If this node is the RHS of `parent.k = node`, track under `[...child.path, ...path]`
                        if (child.rhs.has(nodeId) && !child.prev.has(nodeId)) {
                            walkForwardVersionPreserving(childId, [...child.path, ...path], canCrossSymbolicOutput)
                        } else if (child.prev.has(nodeId)) {
                            // STOP at EVERY overlapping write (ancestor, exact, OR descendant)!
                            if (pathsOverlap(child.path, path)) {
                                break
                            }
                            // Strictly disjoint write: version of `path` is preserved!
                            walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        }
                        break
                    }
                    case 'kill': {
                        // STOP at EVERY overlapping kill (ancestor, exact, OR descendant)!
                        if (pathsOverlap(child.path, path)) {
                            break
                        }
                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        break
                    }
                    case 'merge': {
                        if (path.length === 0) {
                            if (child.dst.has(nodeId)) {
                                walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput)
                            }
                            if (child.src.has(nodeId)) {
                                const srcKeys = graph.collectKnownTopLevelKeys(child.src)
                                if (srcKeys.isComplete) {
                                    for (const k of srcKeys.keys) {
                                        if (child.mode === 'fill_missing' && graph.getTopLevelKeyPresence(child.dst, k) === 'always') {
                                            continue
                                        }
                                        walkForwardVersionPreserving(childId, [k], canCrossSymbolicOutput)
                                    }
                                } else {
                                    walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput)
                                }
                            }
                            break
                        }
                        const topKey = path[0]
                        const { primary, primaryLabel } = getMergePrecedence(child)
                        if (child.dst.has(nodeId)) {
                            if (child.mode === 'fill_missing') {
                                walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                            } else {
                                const pP = graph.getTopLevelKeyPresence(primary, topKey)
                                if (pP === 'never' || pP === 'conditional') {
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                } else if (pP === 'unknown') {
                                    addConsumerCandidate({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, child.expression)
                                    })
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                }
                            }
                        }
                        if (child.src.has(nodeId)) {
                            if (child.mode === 'overwrite') {
                                if (graph.getTopLevelKeyPresence(child.src, topKey) !== 'never') {
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                }
                            } else {
                                const pP = graph.getTopLevelKeyPresence(primary, topKey)
                                if (pP === 'never' || pP === 'conditional') {
                                    if (graph.getTopLevelKeyPresence(child.src, topKey) !== 'never') {
                                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                    }
                                } else if (pP === 'unknown') {
                                    addConsumerCandidate({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, child.expression)
                                    })
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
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
                                walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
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
                        if (child.elementTransfer != null && path.length > 0) {
                            // A slot adds a cell boundary. Braces remove it, and (:) preserves it.
                            const next = child.elementTransfer === 'read' && path[0] === '{}'
                                ? path.slice(1)
                                : child.elementTransfer === 'slot' && path[0] !== '{}' ? ['{}', ...path] : path
                            walkForwardVersionPreserving(childId, next, canCrossSymbolicOutput)
                        } else if (child.cell != null) {
                            // Exact brace reads link directly to their source versions.
                            // Follow the container as well for unmodelled uses and escapes.
                            walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        } else if (child.originClass === 'aggregate_element' || child.originClass === 'dependent_external_api') {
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
            popActiveNode(fwdVpActive, nodeId, prevActive)
        }
    }

    // Run separate backward & forward walks starting directly at `(selectedVersions, selectedPath)`!
    for (const v of selectedVersions) {
        if (selected.cursorKind !== 'write' && selected.cursorKind !== 'struct_key') {
            walkBackwardVersionPreserving(v, selectedPath)
        }
        walkForwardVersionPreserving(v, selectedPath)
    }
    // For read/existence cursors on a leaf field, also walk forward from exact-write / struct-literal
    // anchors reached without crossing any overlapping write/kill (so sibling consumers of the exact
    // same version are discovered, while linear intermediate versions like `x = s; s.b = 2; y = s` stay isolated!)
    if (selected.cursorKind !== 'write' && selected.cursorKind !== 'struct_key') {
        for (const anchor of backVpAnchors) {
            walkForwardVersionPreserving(anchor.nodeId, anchor.path)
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
        let matchedRole: FieldMatchRole | null = null
        let matchedMandatory = false
        for (const visit of acc.visits) {
            let visitRole: FieldMatchRole | null = null
            for (const bv of visit.baseVersions) {
                const pKeys = slicePairs.get(bv)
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

    for (const [visit, findings] of deferredVisits) {
        if (![...readerItems.values()].some(r => r.range === visit.read && r.matchRole === 'exact') ||
            ![...existenceItems.values()].some(r => r.range === visit.names && r.matchRole === 'exact')) candidates.addAll(findings)
    }

    // Check path overlap before tracing the origins of an unlinked access.
    const isCovered = (id: VersionId): boolean => slicePairs.has(id) || backwardVisitedNodes.has(id)

    const targetLeaf = selectedPath[selectedPath.length - 1]
    for (const ul of unlinkedAccesses) {
        let overlaps = false
        if (ul.isDynamic) {
            if (ul.path.length === 0 && ul.possibleKeys != null && !ul.possibleKeys.some(key => selectedPath.includes(key))) continue
            overlaps = ul.path.length === 0 ||
                selectedPath.some((_, idx) => pathsOverlap(selectedPath.slice(idx), ul.path))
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
