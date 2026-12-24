// Copyright 2026 The MathWorks, Inc.

import { FieldCandidates, FieldPathUnresolvedCandidate } from './FieldCandidates'
import { FieldCoverage } from './FieldCoverage'
import {
    FieldOccurrence,
    FieldOccurrences,
    FieldPathOccurrence,
    KeyedFieldOccurrence
} from './FieldOccurrences'
import { isValidMatlabFieldName } from './FieldPathExtractor'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    UnsupportedFieldAnalysis,
    StructFieldPresence,
    StructFieldConsumption,
    ShapeCounts,
    StructShapeSiteMode,
    AnalyzedShapeNode,
    StructShapeAnalysis,
    Traversal,
    runTraversalAsync,
    VersionId,
    VersionSet,
    SubstFrame,
    pushSubstFrame,
    RecordedStructCursorSite,
    UnlinkedAccessRecord,
    STRUCT_INTROSPECTION_TAINT_KINDS,
    ESCAPE_TAINT_KINDS,
    MAX_SHAPE_FIELDS,
    MAX_SHAPE_VISITS,
    MAX_PRODUCED_SHAPE_VISITS,
    MAX_MATERIALIZED_FIELD_NODES,
    MAX_TRAVERSAL_PREFIX_DEPTH,
    MAX_SAME_NODE_ACTIVE_STACK,
    MAX_LAZY_CALL_DEPTH,
    pathToKey,
    isPathPrefix,
    pathsEqual,
    pathScopeOverlaps,
    taintAppliesToPath,
    getMergePrecedence,
    unknownMergePresenceReason,
    dynamicMutationUnresolvedKind,
    unknownOriginUnresolvedKind,
    popActiveNode,
    rangeSpanSize,
    VersionGraph,
    RecursiveVisit,
    makeUnsupportedResult
} from './FieldVersionGraph'
import { CooperativeCancellation } from './FieldCancellation'
import {
    DescribeStructShapeOptions,
    FieldGraphOutcome,
    fieldAnalysis,
    sameCursorRange,
    findSyntaxIssueResult,
    validateSelectedFieldCursor
} from './FieldEvalState'
import { canExcludeUnlinkedAccess } from './FieldPathUsageQuery'

// ============================================================================
// Wave 9b: Cross-File Struct Shape / Contract Discovery
// ============================================================================

type KilledMask = ReadonlyArray<readonly string[]>

function canonicalizeKilledMask (paths: ReadonlyArray<readonly string[]>): KilledMask {
    if (paths.length === 0) {
        return []
    }
    const sorted = [...paths].sort((a, b) => {
        if (a.length !== b.length) {
            return a.length - b.length
        }
        return pathToKey(a).localeCompare(pathToKey(b))
    })
    const minimal: Array<readonly string[]> = []
    for (const p of sorted) {
        if (minimal.some(existing => isPathPrefix(existing, p))) {
            continue
        }
        minimal.push(p)
    }
    minimal.sort((a, b) => pathToKey(a).localeCompare(pathToKey(b)))
    return minimal
}

function intersectKilledMasks (a: KilledMask, b: KilledMask): KilledMask {
    if (a.length === 0 || b.length === 0) {
        return []
    }
    const candidates: Array<readonly string[]> = []
    for (const pa of a) {
        for (const pb of b) {
            if (isPathPrefix(pa, pb)) {
                candidates.push(pb)
            } else if (isPathPrefix(pb, pa)) {
                candidates.push(pa)
            }
        }
    }
    return canonicalizeKilledMask(candidates)
}

function killedMasksEqual (a: KilledMask, b: KilledMask): boolean {
    if (a.length !== b.length) {
        return false
    }
    for (let i = 0; i < a.length; i++) {
        if (!pathsEqual(a[i], b[i])) {
            return false
        }
    }
    return true
}

function nullableKilledMasksEqual (a: KilledMask | null, b: KilledMask | null): boolean {
    if (a == null && b == null) {
        return true
    }
    if (a == null || b == null) {
        return false
    }
    return killedMasksEqual(a, b)
}

function rebaseKilledMask (mask: KilledMask, extra: readonly string[]): KilledMask {
    const out: Array<readonly string[]> = []
    for (const k of mask) {
        if (isPathPrefix(extra, k)) {
            out.push(k.slice(extra.length))
        }
    }
    return canonicalizeKilledMask(out)
}

function maskCoversPath (mask: KilledMask, path: readonly string[]): boolean {
    return mask.some(k => isPathPrefix(k, path))
}

function hasTransitiveStructProvenanceAt (
    graph: VersionGraph,
    vs: VersionSet,
    prefix: readonly string[] = [],
    seen: Set<string> = new Set(),
    activeNodeCounts: Map<string, number> = new Map(),
    frame: SubstFrame | null = null
): boolean {
    if (prefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
        return true
    }
    const pKey = pathToKey(prefix)
    const frameKey = frame == null ? '' : frame.chainKey
    for (const id of vs) {
        const activeKey = frameKey.length === 0 ? id : `${id}|${frameKey}`
        const visitKey = `${activeKey}|${pKey}`
        if (seen.has(visitKey)) {
            continue
        }
        const curStack = activeNodeCounts.get(activeKey) ?? 0
        if (curStack >= MAX_SAME_NODE_ACTIVE_STACK) {
            return true
        }
        seen.add(visitKey)
        const defRes = graph.resolveParamDefaultInFrame(id, frame)
        if (defRes != null) {
            activeNodeCounts.set(activeKey, curStack + 1)
            try {
                if (hasTransitiveStructProvenanceAt(graph, defRes.versions, prefix, seen, activeNodeCounts, defRes.nextFrame)) {
                    return true
                }
            } finally {
                popActiveNode(activeNodeCounts, activeKey, curStack)
            }
            continue
        }
        const node = graph.nodes.get(id)
        if (node == null) {
            continue
        }
        activeNodeCounts.set(activeKey, curStack + 1)
        let found = false
        try {
            switch (node.kind) {
                case 'struct_literal':
                    if (prefix.length === 0) {
                        found = true
                    } else {
                        const child = node.fields.get(prefix[0])
                        if (child != null && child.size > 0 && hasTransitiveStructProvenanceAt(graph, child, prefix.slice(1), seen, activeNodeCounts, frame)) {
                            found = true
                        }
                    }
                    break
                case 'write':
                    if (prefix.length === 0) {
                        found = true
                    } else if (pathsEqual(node.path, prefix)) {
                        found = hasTransitiveStructProvenanceAt(graph, node.rhs, [], seen, activeNodeCounts, frame)
                    } else if (isPathPrefix(node.path, prefix)) {
                        found = hasTransitiveStructProvenanceAt(graph, node.rhs, prefix.slice(node.path.length), seen, activeNodeCounts, frame)
                    } else if (isPathPrefix(prefix, node.path)) {
                        found = true
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.prev, prefix, seen, activeNodeCounts, frame)
                    }
                    break
                case 'kill':
                    if (prefix.length === 0) {
                        found = true
                    } else if (isPathPrefix(node.path, prefix)) {
                        found = false
                    } else if (isPathPrefix(prefix, node.path)) {
                        found = true
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.prev, prefix, seen, activeNodeCounts, frame)
                    }
                    break
                case 'merge':
                    if (prefix.length === 0) {
                        found = true
                    } else {
                        found =
                            hasTransitiveStructProvenanceAt(graph, node.dst, prefix, seen, activeNodeCounts, frame) ||
                            hasTransitiveStructProvenanceAt(graph, node.src, prefix, seen, activeNodeCounts, frame)
                    }
                    break
                case 'dynamic_write':
                case 'dynamic_kill':
                    if (prefix.length === 0 || pathScopeOverlaps(node.pathScope, prefix)) {
                        found = true
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.prev, prefix, seen, activeNodeCounts, frame)
                    }
                    break
                case 'dynamic_project':
                    found = true
                    break
                case 'copy':
                    found = hasTransitiveStructProvenanceAt(graph, node.from, prefix, seen, activeNodeCounts, frame)
                    break
                case 'project':
                    found = hasTransitiveStructProvenanceAt(graph, node.base, [...node.prefix, ...prefix], seen, activeNodeCounts, frame)
                    break
                case 'call_return':
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                            found = true
                        } else {
                            found = hasTransitiveStructProvenanceAt(graph, node.body, prefix, seen, activeNodeCounts, pushSubstFrame(frame, node.lazyBinding))
                        }
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.body, prefix, seen, activeNodeCounts, frame)
                    }
                    break
                case 'branch_join':
                    found = node.branches.some(br => hasTransitiveStructProvenanceAt(graph, br, prefix, seen, activeNodeCounts, frame))
                    break
                case 'persistent':
                    found = node.mode === 'mutated' || hasTransitiveStructProvenanceAt(graph, node.init, prefix, seen, activeNodeCounts, null)
                    break
                case 'param': {
                    const pRes = graph.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        found = hasTransitiveStructProvenanceAt(graph, pRes.versions, prefix, seen, activeNodeCounts, pRes.nextFrame)
                    } else if (pRes.kind === 'omitted') {
                        found = false
                    } else {
                        const incoming = graph.paramIncomingArgs.get(id)
                        if (incoming != null && incoming.size > 0) {
                            found = hasTransitiveStructProvenanceAt(graph, incoming, prefix, seen, activeNodeCounts, null)
                        }
                    }
                    break
                }
                case 'unknown': {
                    const slotRes = graph.resolveCellSlotInFrame(node, frame)
                    if (slotRes != null) {
                        found = hasTransitiveStructProvenanceAt(graph, slotRes.versions, prefix, seen, activeNodeCounts, slotRes.frame)
                    } else if (node.originClass === 'aggregate_element' || node.originClass === 'dependent_external_api') {
                        found = hasTransitiveStructProvenanceAt(graph, node.inputVersions, prefix, seen, activeNodeCounts, frame)
                    }
                    break
                }
            }
        } finally {
            popActiveNode(activeNodeCounts, activeKey, curStack)
        }
        if (found) {
            return true
        }
    }
    return false
}

function hasStructSpecificNodeTaint (graph: VersionGraph, vs: VersionSet, scopeKey?: string): boolean {
    for (const id of vs) {
        for (const t of graph.nodeTaints.get(id) ?? []) {
            if (t.onlyForScopeKey != null && scopeKey != null && t.onlyForScopeKey !== scopeKey) {
                continue
            }
            if (STRUCT_INTROSPECTION_TAINT_KINDS.has(t.kind) || t.kind === 'recursive_cycle') {
                return true
            }
        }
    }
    return false
}

interface ProducedFieldAcc {
    presence: 'always' | 'conditional'
    readonly sites: KeyedFieldOccurrence[]
    readonly children: Map<string, ProducedFieldAcc>
    truncatedByDepth: boolean
    analysisLimited: boolean
    readonly unresolved: FieldCandidates
}

interface ProducedTreeAcc {
    readonly fields: Map<string, ProducedFieldAcc>
    truncatedByDepth: boolean
    analysisLimited: boolean
    readonly unresolved: FieldCandidates
    readonly origins: Set<string>
}

/**
 * An owned working tree: callers may mutate its root map, origins and unresolved findings.
 * Existing fields remain shared until copied along the path being changed.
 */
interface ProducedTreeResult {
    readonly tree: ProducedTreeAcc
    readonly hitCycle: boolean
}

interface MaterializationBudget {
    remaining: number
    exhausted: boolean
}

function chargeMaterialization (budget: MaterializationBudget, count = 1): boolean {
    if (budget.exhausted || budget.remaining < count) {
        budget.remaining = 0
        budget.exhausted = true
        return false
    }
    budget.remaining -= count
    return true
}

interface ConsumedFieldAcc {
    consumed: StructFieldConsumption
    hasExistenceCheck: boolean
    truncatedByDepth: boolean
    readonly readers: FieldOccurrences
    readonly existenceChecks: FieldOccurrences
    readonly children: Map<string, ConsumedFieldAcc>
    hasUnresolved: boolean
}

/** Follow forwarding parameters only through arguments that carry the
 * selected value. A visitor may also process unrelated fixture data. */
interface FramedReceiver {
    readonly id: VersionId
    readonly frame: SubstFrame | null
}

function visitorInputs (
    graph: VersionGraph,
    entries: readonly FramedReceiver[],
    reachable: ReadonlySet<VersionId>
): FramedReceiver[] {
    const pending: FramedReceiver[] = [...entries]
    const seen = new Set<string>()
    const inputs: FramedReceiver[] = []
    while (pending.length > 0) {
        const { id, frame } = pending.pop() as FramedReceiver
        const key = frame == null ? id : `${id}|${frame.chainKey}`
        if (seen.has(key)) continue
        seen.add(key)
        const node = graph.nodes.get(id)
        if (node?.kind !== 'param') {
            inputs.push({ id, frame })
            continue
        }
        const pRes = graph.resolveParamInFrame(node, frame)
        if (pRes.kind === 'supplied') {
            const args = [...pRes.versions].filter(arg => reachable.has(arg))
            if (args.length === 0) return []
            for (const arg of args) pending.push({ id: arg, frame: pRes.nextFrame })
            continue
        }
        if (pRes.kind === 'omitted') return []
        const args = [...graph.paramIncomingArgs.get(id) ?? []].filter(arg => reachable.has(arg))
        if (args.length === 0) return []
        for (const arg of args) pending.push({ id: arg, frame: null })
    }
    return inputs
}

/** Match the independently reconstructed producer tree against the
 * concrete occurrences emitted at both sites of this particular loop.
 * A missing visit, a cut-off or an open input keeps the original finding. */
function coversRecursiveVisit (
    visit: RecursiveVisit,
    produced: ReadonlyMap<string, ProducedFieldAcc>,
    consumed: ReadonlyMap<string, ConsumedFieldAcc>,
    graph: VersionGraph,
    receivers: readonly FramedReceiver[],
    prefix: readonly string[] = []
): boolean {
    for (const [name, field] of produced) {
        const observed = consumed.get(name)
        // The function output can aggregate more callers than reach this
        // visitor. Require a definite absence at its own receiver.
        const path = [...prefix, name]
        if (field.presence === 'conditional' && receivers.length > 0 &&
            receivers.every(r => graph.getPathPresence(new Set([r.id]), path, undefined, r.frame) === 'never')) continue
        if (observed == null || (field.sites.length === 0 && field.children.size === 0) || field.unresolved.size > 0 || field.analysisLimited ||
            field.truncatedByDepth || observed.truncatedByDepth || observed.hasUnresolved ||
            ![...observed.readers.values()].some(s => s.range === visit.read) ||
            ![...observed.existenceChecks.values()].some(s => s.range === visit.names) ||
            !coversRecursiveVisit(visit, field.children, observed.children, graph, receivers, path)) return false
    }
    return true
}

function shallowCopyProducedFieldAcc (src: ProducedFieldAcc, budget: MaterializationBudget): ProducedFieldAcc {
    chargeMaterialization(budget, 1)
    return {
        presence: src.presence,
        sites: [...src.sites],
        children: new Map(src.children),
        truncatedByDepth: src.truncatedByDepth,
        analysisLimited: src.analysisLimited,
        unresolved: src.unresolved.clone()
    }
}

function shallowCloneProducedTreeAcc (src: ProducedTreeAcc): ProducedTreeAcc {
    return {
        fields: new Map(src.fields),
        truncatedByDepth: src.truncatedByDepth,
        analysisLimited: src.analysisLimited,
        unresolved: src.unresolved.clone(),
        origins: new Set(src.origins)
    }
}

function downgradeProducedFieldMap (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    analysisLimited: boolean,
    unresolvedToAdd: FieldCandidates | readonly FieldPathUnresolvedCandidate[],
    budget: MaterializationBudget
): Map<string, ProducedFieldAcc> {
    const out = new Map<string, ProducedFieldAcc>()
    for (const [k, f] of fields.entries()) {
        if (!chargeMaterialization(budget, 1)) {
            break
        }
        const unresolved = f.unresolved.clone()
        unresolved.addAll(unresolvedToAdd)
        const children = f.children.size > 0
            ? downgradeProducedFieldMap(f.children, analysisLimited, unresolvedToAdd, budget)
            : new Map<string, ProducedFieldAcc>()
        out.set(k, {
            presence: 'conditional',
            sites: [...f.sites],
            children,
            truncatedByDepth: f.truncatedByDepth,
            analysisLimited: f.analysisLimited || analysisLimited,
            unresolved
        })
    }
    return out
}

function anyFieldTruncatedByDepth (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    seen: Set<ReadonlyMap<string, ProducedFieldAcc>> = new Set()
): boolean {
    if (seen.has(fields)) {
        return false
    }
    seen.add(fields)
    for (const f of fields.values()) {
        if (f.truncatedByDepth || (f.children.size > 0 && anyFieldTruncatedByDepth(f.children, seen))) {
            return true
        }
    }
    return false
}

function collectSurvivingProducedDiagnostics (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    outUnresolved: FieldCandidates,
    seen: Set<ReadonlyMap<string, ProducedFieldAcc>> = new Set()
): boolean {
    if (seen.has(fields)) {
        return false
    }
    seen.add(fields)
    let limited = false
    for (const f of fields.values()) {
        if (f.analysisLimited) limited = true
        outUnresolved.addAll(f.unresolved)
        if (f.children.size > 0 && collectSurvivingProducedDiagnostics(f.children, outUnresolved, seen)) {
            limited = true
        }
    }
    return limited
}

function makeEmptyProducedTree (): ProducedTreeAcc {
    return {
        fields: new Map(),
        truncatedByDepth: false,
        analysisLimited: false,
        unresolved: new FieldCandidates(),
        origins: new Set()
    }
}

function joinProducedFieldMaps (
    maps: ReadonlyArray<ReadonlyMap<string, ProducedFieldAcc>>,
    hasAbsentBranch: boolean,
    budget: MaterializationBudget
): Map<string, ProducedFieldAcc> {
    if (maps.length === 0) {
        return new Map()
    }
    if (!hasAbsentBranch && maps.every(m => m === maps[0])) {
        return new Map(maps[0])
    }
    const allKeys = new Set<string>()
    for (const m of maps) {
        for (const k of m.keys()) {
            allKeys.add(k)
        }
    }
    const out = new Map<string, ProducedFieldAcc>()
    for (const k of allKeys) {
        if (!chargeMaterialization(budget, 1)) {
            break
        }

        // Reuse unchanged leaves. Nested joins must still account for children in the materialization budget.
        const shared = maps[0].get(k)
        if (!hasAbsentBranch && shared?.presence === 'always' && shared.children.size === 0 && maps.every(m => m.get(k) === shared)) {
            out.set(k, shared)
            continue
        }

        const presentCount = maps.reduce((acc, m) => acc + (m.has(k) ? 1 : 0), 0)
        const alwaysPresent =
            !hasAbsentBranch &&
            maps.length > 0 &&
            presentCount === maps.length &&
            maps.every(m => m.get(k)?.presence === 'always')
        const sites = new FieldOccurrences('shape')
        let analysisLimited = false
        const unresolved = new FieldCandidates()
        let truncatedByDepth = false
        const childMaps: Array<ReadonlyMap<string, ProducedFieldAcc>> = []
        let childHasAbsent = hasAbsentBranch

        for (const m of maps) {
            const f = m.get(k)
            if (f == null) {
                childHasAbsent = true
                continue
            }
            sites.addKeyed(f.sites)
            if (f.analysisLimited) analysisLimited = true
            unresolved.addAll(f.unresolved)
            if (f.truncatedByDepth) {
                truncatedByDepth = true
            }
            if (f.presence === 'conditional') {
                childHasAbsent = true
            }
            childMaps.push(f.children)
        }

        const joinedChildren = joinProducedFieldMaps(childMaps, childHasAbsent, budget)
        out.set(k, {
            presence: alwaysPresent ? 'always' : 'conditional',
            sites: [...sites.keyed()],
            children: joinedChildren,
            truncatedByDepth,
            analysisLimited,
            unresolved
        })
    }
    return out
}

function joinProducedTrees (
    trees: readonly ProducedTreeAcc[],
    hasAbsentBranch: boolean,
    budget: MaterializationBudget
): ProducedTreeAcc {
    if (trees.length === 0) {
        return makeEmptyProducedTree()
    }
    if (trees.length === 1 && !hasAbsentBranch) {
        return trees[0]
    }
    let analysisLimited = false
    const unresolved = new FieldCandidates()
    const origins = new Set<string>()
    let truncatedByDepth = false
    for (const t of trees) {
        if (t.truncatedByDepth) {
            truncatedByDepth = true
        }
        if (t.analysisLimited) analysisLimited = true
        unresolved.addAll(t.unresolved)
        for (const o of t.origins) {
            origins.add(o)
        }
    }
    const fields = joinProducedFieldMaps(trees.map(t => t.fields), hasAbsentBranch, budget)
    return { fields, truncatedByDepth, analysisLimited: analysisLimited || budget.exhausted, unresolved, origins }
}

function compareShapeSites (a: FieldOccurrence, b: FieldOccurrence): number {
    if (a.conditional !== b.conditional) return a.conditional ? 1 : -1
    const byUri = a.uri.localeCompare(b.uri)
    if (byUri !== 0) return byUri
    const byLine = a.range.start.line - b.range.start.line
    if (byLine !== 0) return byLine
    const byCharacter = a.range.start.character - b.range.start.character
    if (byCharacter !== 0) return byCharacter
    return a.syntaxKind.localeCompare(b.syntaxKind)
}

const NO_SHAPE_SITES: readonly FieldOccurrence[] = []

/** Each occurrence contributes either a site or one count for its source. */
function partitionShapeSites (
    siteMode: StructShapeSiteMode,
    producers: readonly FieldOccurrence[],
    readers: Iterable<FieldOccurrence>,
    existenceChecks: Iterable<FieldOccurrence>
): Pick<AnalyzedShapeNode, 'producers' | 'readers' | 'existenceChecks' | 'omittedBySource'> {
    const omitted = new Map<string, ShapeCounts>()
    const groups = { producers, readers, existenceChecks }
    const sample = (role: keyof typeof groups, limit: number): readonly FieldOccurrence[] => {
        const selected: FieldOccurrence[] = []
        const countOmitted = (site: FieldOccurrence): void => {
            const { uri } = site
            let row = omitted.get(uri)
            if (row == null) {
                row = { uri, producers: 0, readers: 0, existenceChecks: 0 }
                omitted.set(uri, row)
            }
            row[role]++
        }
        for (const site of groups[role]) {
            if (siteMode === 'counts') {
                countOmitted(site)
                continue
            }
            let low = 0
            let high = selected.length
            while (low < high) {
                const mid = (low + high) >>> 1
                if (compareShapeSites(site, selected[mid]) < 0) {
                    high = mid
                } else {
                    low = mid + 1
                }
            }
            if (low >= limit) {
                countOmitted(site)
                continue
            }
            const displaced = selected.length === limit ? selected.pop() : undefined
            selected.splice(low, 0, site)
            if (displaced != null) {
                countOmitted(displaced)
            }
        }
        return siteMode === 'sampled' ? selected : NO_SHAPE_SITES
    }
    const sites = {
        producers: sample('producers', 3),
        readers: sample('readers', 3),
        existenceChecks: sample('existenceChecks', 2)
    }
    if (omitted.size === 0) return sites
    const omittedBySource = Array.from(omitted.values()).sort((a, b) => a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0)
    return { ...sites, omittedBySource }
}

export async function describeStructShapeFromGraph (
    built: FieldGraphOutcome<RecordedStructCursorSite>,
    options: DescribeStructShapeOptions
): Promise<StructShapeAnalysis | UnsupportedFieldAnalysis> {
    const {
        position,
        workspaceDiscoveryIncomplete,
        missingReleaseEnv,
        deps,
        maxDepth,
        siteMode,
        cancellationToken
    } = options
    const cancel = new CooperativeCancellation(cancellationToken)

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
        workspaceCandidates,
        unspecializedLocalHelperScopes
    } = built.data

    // Fail closed if cursor is directly on a syntax issue in the target file
    const syntaxIssue = findSyntaxIssueResult(built, position)
    if (syntaxIssue != null) {
        return syntaxIssue
    }

    // Reject cursors inside arguments blocks or persistent/global declaration statements,
    // EXCEPT explicitly extracted name-value struct declarations (`opts.FieldName`).
    const isNameValueDeclCursor = targetIR.scopes.some(sc =>
        sc.nameValueParams.some(nv =>
            nv.fields.some(f => isPositionWithinRange(position, f.rootRange) || isPositionWithinRange(position, f.fieldRange))
        )
    )
    if (!isNameValueDeclCursor) {
        for (const sc of targetIR.scopes) {
            for (const declRange of sc.nonStructDeclRanges) {
                if (isPositionWithinRange(position, declRange)) {
                    return makeUnsupportedResult(
                        'Cursor is inside an arguments block or persistent/global declaration rather than an executable struct variable or parameter.',
                        failedFiles,
                        skippedFiles
                    )
                }
            }
        }
    }

    // Locate innermost struct cursor target
    const cursorPriority = (kind: RecordedStructCursorSite['cursorKind']): number => {
        switch (kind) {
            case 'param': return 0
            case 'output': return 1
            case 'dotted_segment': return 2
            case 'var_write': return 3
            case 'var_read': return 4
            case 'dotted_root': return 5
            case 'unsupported': return 6
        }
    }
    if (matchingCursors.length === 0) {
        return makeUnsupportedResult(
            'No struct variable, function parameter, output parameter, or dotted struct prefix found at cursor position.',
            failedFiles,
            skippedFiles
        )
    }
    matchingCursors.sort((a, b) => {
        const spanCmp = rangeSpanSize(a.range) - rangeSpanSize(b.range)
        if (spanCmp !== 0) {
            return spanCmp
        }
        return cursorPriority(a.cursorKind) - cursorPriority(b.cursorKind)
    })
    const bestCursor = matchingCursors[0]
    const mergedStructVersions = new Set<VersionId>()
    const enumerationValues = new Set<VersionId>()
    for (const c of matchingCursors) {
        if (
            c.cursorKind === bestCursor.cursorKind &&
            c.rootVarName === bestCursor.rootVarName &&
            pathsEqual(c.prefixPath, bestCursor.prefixPath) &&
            sameCursorRange(c, bestCursor)
        ) {
            for (const v of c.guardedValues ?? c.versions) {
                mergedStructVersions.add(v)
            }
            for (const v of c.guardedValues ?? c.versions) enumerationValues.add(v)
        }
    }
    const selected: RecordedStructCursorSite = { ...bestCursor, versions: mergedStructVersions }

    const unsupportedTarget = await validateSelectedFieldCursor(selected, built, deps, {
        defaultUnsupportedReason: 'Selected target is not supported for struct shape analysis.',
        nonStructMessage: className =>
            `Target is an object of class "${className}", not a struct; use get_symbols_overview or find_declaration instead.`
    })
    if (unsupportedTarget != null) {
        return unsupportedTarget
    }

    // Read-only prefix projection: never call `graph.projectVersions(...)` here so shared
    // snapshot-cached `VersionGraph` instances stay 100% immutable across queries!
    const canProjectPrefix = selected.prefixPath.length === 0 || graph.canProjectAsNonScalar(selected.versions, selected.prefixPath)
    const projBase: VersionSet = canProjectPrefix ? selected.versions : new Set<VersionId>()
    const projPrefix: readonly string[] = canProjectPrefix ? selected.prefixPath : []

    // ========================================================================
    // Step 1: Monotone Worklist Forward Consumed Tree (Correlated Two-Mask Lattice)
    // ========================================================================
    // Keep a cell boundary distinct from a named field during forward
    // traversal. A brace read consumes exactly one boundary.
    const cellElement = '{}'
    interface ConsumedReachState {
        readonly nodeId: VersionId
        readonly currentPath: readonly string[]
        readonly consumerRelPrefix: readonly string[]
        readonly canCrossSymbolicOutput: boolean
        readonly fwdStack: SubstFrame | null
        anyMask: KilledMask
        uncondMask: KilledMask | null
    }

    const convergedStates = new Map<string, ConsumedReachState>()
    const queue: string[] = []
    const queuedSet = new Set<string>()
    const consumedVisitedNodes = new Set<VersionId>()
    const consumedVisitedFrames = new Set<string>()
    const candidates = new FieldCandidates()
    const consumedTree = new Map<string, ConsumedFieldAcc>()
    const consumedSubtreeTaints = new Map<string, FieldCandidates>()
    const escapedPaths = new Set<string>()
    interface SynthesizedLazyMergeAccess {
        readonly st: ConsumedReachState
        readonly role: 'reader' | 'existence_check'
        readonly path: readonly string[]
        readonly siteKey: string
        readonly occurrence: FieldPathOccurrence
        readonly conditional: boolean
    }
    const synthesizedLazyMergeAccesses: SynthesizedLazyMergeAccess[] = []
    const seenLazyMergeSynthKeys = new Set<string>()
    interface PendingVisit {
        findings: FieldCandidates
        nodes: Map<string, FramedReceiver>
        prefix: readonly string[]
    }
    const pendingVisits = new Map<RecursiveVisit, Map<string, PendingVisit>>()
    let consumedTruncatedByDepth = false
    let sawStructTaintInForward = false
    let consumedVisitCount = 0

    const addConsumedUnresolved = (cand: FieldPathUnresolvedCandidate, relScopePath?: readonly string[]): void => {
        if (relScopePath == null || relScopePath.length === 0) return candidates.add(cand)
        const key = pathToKey(relScopePath)
        const findings = consumedSubtreeTaints.get(key) ?? new FieldCandidates()
        findings.add(cand)
        consumedSubtreeTaints.set(key, findings)
    }

    const deferVisit = (st: ConsumedReachState, candidate: FieldPathUnresolvedCandidate): boolean => {
        if (selected.prefixPath.length !== 0 || st.anyMask.length !== 0) return false
        const visit = graph.recursiveVisits.get(candidate.range)
        if (visit == null) return false
        // A visitor can receive just one member of the selected result.
        // Require independent evidence for each unmasked subtree.
        const prefix = st.consumerRelPrefix
        const branches = pendingVisits.get(visit) ?? new Map<string, PendingVisit>()
        const key = pathToKey(prefix)
        const entry = branches.get(key) ?? { findings: new FieldCandidates(), nodes: new Map<string, FramedReceiver>(), prefix }
        const recKey = st.fwdStack == null ? st.nodeId : `${st.nodeId}|${st.fwdStack.chainKey}`
        entry.nodes.set(recKey, { id: st.nodeId, frame: st.fwdStack })
        entry.findings.add(candidate)
        branches.set(key, entry)
        pendingVisits.set(visit, branches)
        return true
    }

    const enqueueConsumedState = (
        nodeId: VersionId,
        currentPath: readonly string[],
        consumerRelPrefix: readonly string[],
        canCrossSymbolicOutput: boolean,
        incomingAnyMask: KilledMask,
        incomingUncondMask: KilledMask | null,
        fwdStack: SubstFrame | null = null
    ): void => {
        if (currentPath.length > MAX_TRAVERSAL_PREFIX_DEPTH || consumerRelPrefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            addConsumedUnresolved({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'reader',
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during forward consumption walk.'
            }, consumerRelPrefix.slice(0, maxDepth))
            return
        }
        const canonAny = canonicalizeKilledMask(incomingAnyMask)
        const canonUncond = incomingUncondMask != null ? canonicalizeKilledMask(incomingUncondMask) : null
        const stackKey = fwdStack == null ? '' : fwdStack.chainKey
        const stateKey = stackKey.length === 0
            ? `${nodeId}|${pathToKey(currentPath)}|${pathToKey(consumerRelPrefix)}|${canCrossSymbolicOutput ? '1' : '0'}`
            : `${nodeId}|${pathToKey(currentPath)}|${pathToKey(consumerRelPrefix)}|${canCrossSymbolicOutput ? '1' : '0'}|${stackKey}`
        const existing = convergedStates.get(stateKey)
        if (existing == null) {
            convergedStates.set(stateKey, {
                nodeId,
                currentPath,
                consumerRelPrefix,
                canCrossSymbolicOutput,
                fwdStack,
                anyMask: canonAny,
                uncondMask: canonUncond
            })
            queue.push(stateKey)
            queuedSet.add(stateKey)
            return
        }
        const mergedAny = intersectKilledMasks(existing.anyMask, canonAny)
        let mergedUncond: KilledMask | null
        if (existing.uncondMask == null && canonUncond == null) {
            mergedUncond = null
        } else if (existing.uncondMask == null) {
            mergedUncond = canonUncond
        } else if (canonUncond == null) {
            mergedUncond = existing.uncondMask
        } else {
            mergedUncond = intersectKilledMasks(existing.uncondMask, canonUncond)
        }
        if (!killedMasksEqual(existing.anyMask, mergedAny) || !nullableKilledMasksEqual(existing.uncondMask, mergedUncond)) {
            existing.anyMask = mergedAny
            existing.uncondMask = mergedUncond
            if (!queuedSet.has(stateKey)) {
                queue.push(stateKey)
                queuedSet.add(stateKey)
            }
        }
    }

    const unmodeledLoopAccessesByHeader = new Map<VersionId, UnlinkedAccessRecord[]>()
    const unmodeledLoopOpaqueNodes = new Set<VersionId>()
    for (const ul of unlinkedAccesses) {
        if (ul.unmodeledLoopHeaders == null || ul.unmodeledLoopHeaders.size === 0) {
            continue
        }
        for (const bv of ul.unmodeledLoopHeaders) {
            let list = unmodeledLoopAccessesByHeader.get(bv)
            if (list == null) {
                list = []
                unmodeledLoopAccessesByHeader.set(bv, list)
            }
            list.push(ul)
        }
    }
    if (unmodeledLoopAccessesByHeader.size > 0) {
        // Only opaque_expr nodes feeding an actual unmodeled loop read/check are traversed.
        const seenBack = new Set<VersionId>()
        const backStack = Array.from(unmodeledLoopAccessesByHeader.keys())
        for (let id = backStack.pop(); id != null; id = backStack.pop()) {
            if (seenBack.has(id)) {
                continue
            }
            seenBack.add(id)
            const node = graph.nodes.get(id)
            if (node == null) {
                continue
            }
            if (node.kind === 'unknown' && node.originClass === 'opaque_expr') {
                unmodeledLoopOpaqueNodes.add(id)
                for (const inp of node.inputVersions) {
                    backStack.push(inp)
                }
            } else if (node.kind === 'copy') {
                for (const parentId of node.from) {
                    backStack.push(parentId)
                }
            } else if (node.kind === 'branch_join') {
                for (const br of node.branches) {
                    for (const parentId of br) {
                        backStack.push(parentId)
                    }
                }
            } else if (node.kind === 'project') {
                for (const parentId of node.base) {
                    backStack.push(parentId)
                }
            } else if (node.kind === 'write') {
                for (const parentId of node.prev) {
                    backStack.push(parentId)
                }
            } else if (node.kind === 'call_return') {
                for (const bodyId of node.body) {
                    backStack.push(bodyId)
                }
            } else if (node.kind === 'persistent') {
                for (const initId of node.init) {
                    backStack.push(initId)
                }
            } else if (node.kind === 'param') {
                const incoming = graph.paramIncomingArgs.get(id)
                if (incoming != null) {
                    for (const argId of incoming) {
                        backStack.push(argId)
                    }
                }
            }
        }
    }

    for (const v of selected.versions) {
        enqueueConsumedState(v, selected.prefixPath, [], true, [], [])
    }

    let qHead = 0
    while (qHead < queue.length) {
        await cancel.checkpoint()
        const stateKey = queue[qHead]
        qHead += 1
        queuedSet.delete(stateKey)
        consumedVisitCount += 1
        if (consumedVisitCount > MAX_SHAPE_VISITS) {
            break
        }

        const st = convergedStates.get(stateKey)
        if (st == null) {
            continue
        }
        consumedVisitedNodes.add(st.nodeId)
        consumedVisitedFrames.add(st.fwdStack == null ? st.nodeId : `${st.nodeId}|${st.fwdStack.chainKey}`)

        const unmodeledAccessesHere = unmodeledLoopAccessesByHeader.get(st.nodeId)
        if (unmodeledAccessesHere != null) {
            for (const ul of unmodeledAccessesHere) {
                const candKind = ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'non_scalar_indexing')
                const headerPath = ul.unmodeledLoopPrefix != null && ul.unmodeledLoopPrefix.length > 0
                    ? [...ul.unmodeledLoopPrefix, ...ul.path]
                    : ul.path
                if (headerPath.length === 0) {
                    escapedPaths.add(pathToKey(st.consumerRelPrefix))
                    addConsumedUnresolved({
                        uri: ul.uri,
                        range: ul.range,
                        expression: ul.expression,
                        category: ul.role,
                        kind: candKind,
                        reason: ul.reason
                    }, st.consumerRelPrefix)
                } else if (isPathPrefix(st.currentPath, headerPath)) {
                    const rel = headerPath.slice(st.currentPath.length)
                    if (rel.length === 0) {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                    }
                    if (rel.length === 0 || !maskCoversPath(st.anyMask, rel)) {
                        addConsumedUnresolved({
                            uri: ul.uri,
                            range: ul.range,
                            expression: ul.expression,
                            category: ul.role,
                            kind: candKind,
                            reason: ul.reason
                        }, [...st.consumerRelPrefix, ...rel])
                    }
                } else if (isPathPrefix(headerPath, st.currentPath)) {
                    addConsumedUnresolved({
                        uri: ul.uri,
                        range: ul.range,
                        expression: ul.expression,
                        category: ul.role,
                        kind: candKind,
                        reason: ul.reason
                    }, st.consumerRelPrefix)
                }
            }
        }

        // Check taints attached to st.nodeId
        const stNode = graph.nodes.get(st.nodeId)
        for (const t of graph.nodeTaints.get(st.nodeId) ?? []) {
            if (t.elementTransfer === true && (st.currentPath.length > 0 || t.role === 'all')) continue
            if (graph.shouldSuppressNodeTaint(stNode, t, st.fwdStack)) continue
            if (!taintAppliesToPath(t, selected.scopeKey, st.currentPath)) {
                continue
            }
            if (t.role !== 'reader' && t.role !== 'existence_check' && t.role !== 'all') {
                continue
            }
            if (STRUCT_INTROSPECTION_TAINT_KINDS.has(t.kind)) {
                sawStructTaintInForward = true
            }
            if (ESCAPE_TAINT_KINDS.has(t.kind)) {
                escapedPaths.add(pathToKey(st.consumerRelPrefix))
            }
            let relScope: readonly string[] | undefined = st.consumerRelPrefix.length > 0 ? st.consumerRelPrefix : undefined
            if (t.pathScope.kind !== 'all' && isPathPrefix(st.currentPath, t.pathScope.path)) {
                const sub = t.pathScope.path.slice(st.currentPath.length)
                if (maskCoversPath(st.anyMask, sub)) {
                    continue
                }
                relScope = [...st.consumerRelPrefix, ...sub]
            }
            const candidate: FieldPathUnresolvedCandidate = {
                uri: t.uri,
                range: t.range,
                expression: t.expression,
                category: t.role === 'all' ? 'reader' : t.role,
                kind: t.kind,
                reason: t.reason
            }
            if (!deferVisit(st, candidate)) addConsumedUnresolved(candidate, relScope)
        }

        // Bridge symbolic helper outputs to their call-site returns using CFL-reachability (exact frame matching)
        // when inside a lazy call frame, or fanning out when starting from inside the callee (fwdStack == null).
        if (st.fwdStack != null) {
            for (const [outIdx, symOut] of st.fwdStack.binding.symOutsByOutput.entries()) {
                if (symOut.has(st.nodeId)) {
                    const retId = st.fwdStack.binding.retIdsByOutput.get(outIdx)
                    if (retId != null) {
                        enqueueConsumedState(
                            retId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask,
                            st.fwdStack.parent
                        )
                    }
                }
            }
        } else if (st.canCrossSymbolicOutput) {
            const symInsts = graph.symbolicOutputInstances.get(st.nodeId)
            const lazyRets = graph.lazyOutputCallReturns.get(st.nodeId)
            const totalTargets = (symInsts?.size ?? 0) + (lazyRets?.size ?? 0)
            if (symInsts != null) {
                for (const [instId, instCond] of symInsts.entries()) {
                    const nextUncond = (totalTargets === 1 && !instCond) ? st.uncondMask : null
                    enqueueConsumedState(instId, st.currentPath, st.consumerRelPrefix, true, st.anyMask, nextUncond, null)
                }
            }
            if (lazyRets != null) {
                for (const [retId, meta] of lazyRets.entries()) {
                    const nextUncond = (totalTargets === 1 && !meta.isConditional) ? st.uncondMask : null
                    enqueueConsumedState(retId, st.currentPath, st.consumerRelPrefix, true, st.anyMask, nextUncond, null)
                }
            }
        }

        // Enter lazy callees with exact CFL-reachability frame push (preserving st.canCrossSymbolicOutput unchanged!)
        const lazyEdges = graph.lazyCallArgEdges.get(st.nodeId)
        if (lazyEdges != null) {
            for (const edge of lazyEdges) {
                if (edge.specializedOnly) continue
                if ((st.fwdStack?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                    consumedVisitCount = MAX_SHAPE_VISITS + 1
                    break
                }
                const nextStack = pushSubstFrame(st.fwdStack, edge.frame)
                const nextUncond = edge.isConditional ? null : st.uncondMask
                enqueueConsumedState(
                    edge.paramId,
                    st.currentPath,
                    st.consumerRelPrefix,
                    st.canCrossSymbolicOutput,
                    st.anyMask,
                    nextUncond,
                    nextStack
                )
            }
        }

        const children = graph.consumers(st.nodeId)
        if (children == null) {
            continue
        }
        for (const childId of children) {
            const child = graph.nodes.get(childId)
            if (child == null) {
                continue
            }
            if (child.kind === 'call_return' && child.lazyBinding != null && child.callerForwardInputs?.has(st.nodeId) !== true) {
                continue
            }
            if (child.kind === 'copy' && child.cellInput === true &&
                (st.currentPath.length > 0 ? st.currentPath[0] !== cellElement : graph.isNonCellValue(new Set([st.nodeId]), undefined, st.fwdStack))) continue
            switch (child.kind) {
                case 'copy':
                case 'call_return':
                    enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                    break
                case 'branch_join': {
                    if (st.fwdStack != null) {
                        const defSpec = graph.paramDefaultBranches.get(childId)
                        if (defSpec != null && defSpec.scopeKey === st.fwdStack.binding.calleeScopeKey) {
                            const isOmitted = defSpec.paramIndex >= st.fwdStack.binding.callerArgs.length ||
                                st.fwdStack.binding.omittedArgIndices?.has(defSpec.paramIndex) === true
                            const paramId = graph.paramNodes.get(`${defSpec.scopeKey}::param::${defSpec.paramIndex}`)
                            if (!isOmitted && st.nodeId !== paramId) {
                                break
                            }
                            if (isOmitted && st.nodeId === paramId) {
                                break
                            }
                        }
                    }
                    enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                    break
                }
                case 'param':
                    if (
                        graph.eagerParamIncomingArgs.get(childId)?.has(st.nodeId) === true &&
                        !graph.isParamEdgeSpecializedOnly(childId, st.nodeId)
                    ) {
                        const edgeCond = graph.isParamEdgeConditional(childId, st.nodeId)
                        enqueueConsumedState(
                            childId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            false,
                            st.anyMask,
                            edgeCond ? null : st.uncondMask,
                            st.fwdStack
                        )
                    }
                    break
                case 'persistent':
                    if (child.mode === 'init_once') {
                        enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, null)
                    } else {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                        addConsumedUnresolved({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: child.label,
                            category: 'reader',
                            kind: 'mutated_persistent_storage',
                            reason: `Persistent variable "${child.varName}" is mutated across invocations.`
                        }, st.consumerRelPrefix)
                    }
                    break
                case 'struct_literal':
                    for (const [fieldName, fv] of child.fields.entries()) {
                        if (fv.has(st.nodeId)) {
                            enqueueConsumedState(
                                childId,
                                [fieldName, ...st.currentPath],
                                st.consumerRelPrefix,
                                st.canCrossSymbolicOutput,
                                st.anyMask,
                                st.uncondMask,
                                st.fwdStack
                            )
                        }
                    }
                    break
                case 'project': {
                    if (isPathPrefix(child.prefix, st.currentPath)) {
                        enqueueConsumedState(
                            childId,
                            st.currentPath.slice(child.prefix.length),
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask,
                            st.fwdStack
                        )
                    } else if (isPathPrefix(st.currentPath, child.prefix)) {
                        const extra = child.prefix.slice(st.currentPath.length)
                        if (maskCoversPath(st.anyMask, extra)) {
                            break
                        }
                        // The member read itself is recorded on the receiver. Numeric
                        // operations on a proven leaf cannot read any descendants.
                        if (graph.isPrimitiveField(projBase, [...projPrefix, ...st.consumerRelPrefix, ...extra])) break
                        const rebasedAny = rebaseKilledMask(st.anyMask, extra)
                        const rebasedUncond = (st.uncondMask == null || maskCoversPath(st.uncondMask, extra))
                            ? null
                            : rebaseKilledMask(st.uncondMask, extra)
                        enqueueConsumedState(
                            childId,
                            [],
                            [...st.consumerRelPrefix, ...extra],
                            st.canCrossSymbolicOutput,
                            rebasedAny,
                            rebasedUncond,
                            st.fwdStack
                        )
                    }
                    break
                }
                case 'write': {
                    if (child.rhs.has(st.nodeId) && !child.prev.has(st.nodeId)) {
                        enqueueConsumedState(
                            childId,
                            [...child.path, ...st.currentPath],
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask,
                            st.fwdStack
                        )
                    }
                    if (child.prev.has(st.nodeId)) {
                        if (isPathPrefix(child.path, st.currentPath)) {
                            break
                        }
                        if (isPathPrefix(st.currentPath, child.path)) {
                            const killedRel = child.path.slice(st.currentPath.length)
                            enqueueConsumedState(
                                childId,
                                st.currentPath,
                                st.consumerRelPrefix,
                                st.canCrossSymbolicOutput,
                                [...st.anyMask, killedRel],
                                st.uncondMask != null ? [...st.uncondMask, killedRel] : null,
                                st.fwdStack
                            )
                        } else {
                            enqueueConsumedState(
                                childId,
                                st.currentPath,
                                st.consumerRelPrefix,
                                st.canCrossSymbolicOutput,
                                st.anyMask,
                                st.uncondMask,
                                st.fwdStack
                            )
                        }
                    }
                    break
                }
                case 'kill': {
                    if (isPathPrefix(child.path, st.currentPath)) {
                        break
                    }
                    if (isPathPrefix(st.currentPath, child.path)) {
                        const killedRel = child.path.slice(st.currentPath.length)
                        enqueueConsumedState(
                            childId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            [...st.anyMask, killedRel],
                            st.uncondMask != null ? [...st.uncondMask, killedRel] : null,
                            st.fwdStack
                        )
                    } else {
                        enqueueConsumedState(
                            childId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask,
                            st.fwdStack
                        )
                    }
                    break
                }
                case 'merge': {
                    const mergeFrame = st.fwdStack
                    const synthesizeLazyMerge = (fromDst: boolean): void => {
                        if (mergeFrame == null) return
                        const meta = graph.mergeMetaById.get(childId)
                        if (meta == null) return
                        const synthKey = `${childId}|${mergeFrame.chainKey}|${fromDst ? 'd' : 's'}|${pathToKey(st.currentPath)}|${pathToKey(st.consumerRelPrefix)}`
                        if (seenLazyMergeSynthKeys.has(synthKey)) return
                        seenLazyMergeSynthKeys.add(synthKey)
                        const srcKeyInfo = graph.collectKnownTopLevelKeys(child.src, [], undefined, mergeFrame)
                        const mergeCond = meta.conditional || mergeFrame.binding.isConditional
                        if (!fromDst) {
                            for (const k of srcKeyInfo.keys) {
                                if (!isValidMatlabFieldName(k)) continue
                                if (meta.mode === 'overwrite' || graph.getTopLevelKeyPresence(child.dst, k, undefined, mergeFrame) !== 'always') {
                                    synthesizedLazyMergeAccesses.push({
                                        st,
                                        role: 'reader',
                                        path: [k],
                                        siteKey: `merge|${childId}|${mergeFrame.chainKey}|reader|${k}`,
                                        occurrence: {
                                            uri: meta.uri,
                                            range: meta.range,
                                            expression: meta.expression,
                                            enclosingScope: meta.enclosingScope,
                                            syntaxKind: 'helper_read',
                                            matchRole: 'exact',
                                            conditional: true,
                                            viaHelper: meta.viaHelper ?? meta.enclosingScope
                                        },
                                        conditional: true
                                    })
                                }
                            }
                            if (!srcKeyInfo.isComplete) {
                                sawStructTaintInForward = true
                                addConsumedUnresolved({
                                    uri: meta.uri,
                                    range: meta.range,
                                    expression: meta.expression,
                                    category: 'reader',
                                    kind: 'fieldnames_introspection',
                                    reason: `Struct merge "${meta.expression}" copies fields from a source struct with statically unknown or dynamic keys.`
                                }, st.consumerRelPrefix)
                            }
                        } else if (meta.mode === 'fill_missing') {
                            for (const k of srcKeyInfo.keys) {
                                if (!isValidMatlabFieldName(k)) continue
                                synthesizedLazyMergeAccesses.push({
                                    st,
                                    role: 'existence_check',
                                    path: [k],
                                    siteKey: `merge|${childId}|${mergeFrame.chainKey}|check|${k}`,
                                    occurrence: {
                                        uri: meta.uri,
                                        range: meta.range,
                                        expression: meta.expression,
                                        enclosingScope: meta.enclosingScope,
                                        syntaxKind: 'helper_existence_check',
                                        matchRole: 'exact',
                                        conditional: mergeCond,
                                        viaHelper: meta.viaHelper ?? meta.enclosingScope
                                    },
                                    conditional: mergeCond
                                })
                            }
                            if (!srcKeyInfo.isComplete) {
                                sawStructTaintInForward = true
                                addConsumedUnresolved({
                                    uri: meta.uri,
                                    range: meta.range,
                                    expression: meta.expression,
                                    category: 'existence_check',
                                    kind: 'fieldnames_introspection',
                                    reason: `Struct merge "${meta.expression}" copies fields from a source struct with statically unknown or dynamic keys.`
                                }, st.consumerRelPrefix)
                            }
                        }
                    }
                    const stepMerge = (fromDst: boolean): void => {
                        synthesizeLazyMerge(fromDst)
                        const selfSet = fromDst ? child.dst : child.src
                        const otherSet = fromDst ? child.src : child.dst
                        const otherShadows = (fromDst && child.mode === 'overwrite') || (!fromDst && child.mode === 'fill_missing')
                        if (st.currentPath.length > 0) {
                            const topKey = st.currentPath[0]
                            const selfP = graph.getTopLevelKeyPresence(selfSet, topKey, undefined, mergeFrame)
                            const otherP = graph.getTopLevelKeyPresence(otherSet, topKey, undefined, mergeFrame)
                            if (!fromDst && selfP === 'never') {
                                return
                            }
                            if (fromDst && child.mode === 'fill_missing' && selfP === 'never' && otherP !== 'never') {
                                return
                            }
                            let nextUncond = st.uncondMask
                            if (otherShadows) {
                                if (otherP === 'always') {
                                    return
                                }
                                if (otherP === 'conditional') {
                                    nextUncond = null
                                } else if (otherP === 'unknown') {
                                    nextUncond = null
                                    sawStructTaintInForward = true
                                    addConsumedUnresolved({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        category: 'reader',
                                        kind: 'fieldnames_introspection',
                                        reason: `Presence of top-level key "${topKey}" in ${child.expression} is statically unknown.`
                                    }, st.consumerRelPrefix)
                                }
                            } else if (!fromDst && selfP === 'conditional' && otherP !== 'never') {
                                nextUncond = null
                            } else if (fromDst && selfP === 'conditional' && otherP === 'always') {
                                nextUncond = null
                            }
                            enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, nextUncond, mergeFrame)
                            return
                        }

                        // Whole-struct propagation at currentPath === []: enforce shallow per-key ownership & conditional shadowing
                        if (!fromDst) {
                            const selfKeys = graph.collectKnownTopLevelKeys(child.src, [], undefined, mergeFrame)
                            if (selfKeys.isComplete) {
                                for (const k of selfKeys.keys) {
                                    if (!isValidMatlabFieldName(k) || maskCoversPath(st.anyMask, [k])) {
                                        continue
                                    }
                                    const rebasedAny = rebaseKilledMask(st.anyMask, [k])
                                    let nextUncond: KilledMask | null = (st.uncondMask == null || maskCoversPath(st.uncondMask, [k]))
                                        ? null
                                        : rebaseKilledMask(st.uncondMask, [k])
                                    const otherP = graph.getTopLevelKeyPresence(child.dst, k, undefined, mergeFrame)
                                    const selfP = graph.getTopLevelKeyPresence(child.src, k, undefined, mergeFrame)
                                    if (child.mode === 'fill_missing') {
                                        if (otherP === 'always') {
                                            continue
                                        }
                                        if (otherP === 'conditional') {
                                            nextUncond = null
                                        } else if (otherP === 'unknown') {
                                            nextUncond = null
                                            sawStructTaintInForward = true
                                            addConsumedUnresolved({
                                                uri: child.uri,
                                                range: child.range,
                                                expression: child.expression,
                                                category: 'reader',
                                                kind: 'fieldnames_introspection',
                                                reason: `Presence of top-level key "${k}" in ${child.expression} is statically unknown.`
                                            }, [...st.consumerRelPrefix, k])
                                        }
                                    } else {
                                        if ((selfP === 'conditional' && otherP !== 'never') || selfP === 'unknown') {
                                            nextUncond = null
                                        }
                                    }
                                    enqueueConsumedState(
                                        childId,
                                        [k],
                                        [...st.consumerRelPrefix, k],
                                        st.canCrossSymbolicOutput,
                                        rebasedAny,
                                        nextUncond,
                                        mergeFrame
                                    )
                                }
                                return
                            }
                            // Unknown/incomplete src keys: propagate at root while masking keys owned or shadowed by dst
                            const otherKeys = graph.collectKnownTopLevelKeys(child.dst, [], undefined, mergeFrame)
                            const addedAny: Array<readonly string[]> = [...st.anyMask]
                            let addedUncond: Array<readonly string[]> | null = st.uncondMask != null ? [...st.uncondMask] : null
                            for (const ok of otherKeys.keys) {
                                const otherP = graph.getTopLevelKeyPresence(child.dst, ok, undefined, mergeFrame)
                                if (child.mode === 'fill_missing') {
                                    if (otherP === 'always') {
                                        addedAny.push([ok])
                                        addedUncond?.push([ok])
                                    } else if (otherP === 'conditional' || otherP === 'unknown') {
                                        addedUncond?.push([ok])
                                    }
                                } else if (otherP !== 'never') {
                                    addedUncond?.push([ok])
                                }
                            }
                            if (child.mode === 'fill_missing' && !otherKeys.isComplete) {
                                sawStructTaintInForward = true
                                addedUncond = null
                                addConsumedUnresolved({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.expression,
                                    category: 'reader',
                                    kind: 'fieldnames_introspection',
                                    reason: `Other operand of ${child.expression} has statically unknown top-level keys.`
                                }, st.consumerRelPrefix)
                            }
                            enqueueConsumedState(childId, [], st.consumerRelPrefix, st.canCrossSymbolicOutput, addedAny, addedUncond, mergeFrame)
                            return
                        }

                        // Coming from dst at currentPath === []
                        const otherKeys = graph.collectKnownTopLevelKeys(child.src, [], undefined, mergeFrame)
                        const addedAny: Array<readonly string[]> = [...st.anyMask]
                        let addedUncond: Array<readonly string[]> | null = st.uncondMask != null ? [...st.uncondMask] : null
                        for (const ok of otherKeys.keys) {
                            const otherP = graph.getTopLevelKeyPresence(child.src, ok, undefined, mergeFrame)
                            if (child.mode === 'overwrite') {
                                if (otherP === 'always') {
                                    addedAny.push([ok])
                                    addedUncond?.push([ok])
                                } else if (otherP === 'conditional' || otherP === 'unknown') {
                                    addedUncond?.push([ok])
                                }
                            } else {
                                const dstP = graph.getTopLevelKeyPresence(child.dst, ok, undefined, mergeFrame)
                                if (dstP === 'never' && otherP !== 'never') {
                                    addedAny.push([ok])
                                    addedUncond?.push([ok])
                                } else if (dstP === 'conditional' && otherP === 'always') {
                                    addedUncond?.push([ok])
                                }
                            }
                        }
                        if (child.mode === 'overwrite' && !otherKeys.isComplete) {
                            sawStructTaintInForward = true
                            addedUncond = null
                            addConsumedUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.expression,
                                category: 'reader',
                                kind: 'fieldnames_introspection',
                                reason: `Other operand of ${child.expression} has statically unknown top-level keys.`
                            }, st.consumerRelPrefix)
                        }
                        enqueueConsumedState(childId, [], st.consumerRelPrefix, st.canCrossSymbolicOutput, addedAny, addedUncond, mergeFrame)
                    }
                    if (child.dst.has(st.nodeId)) {
                        stepMerge(true)
                    }
                    if (child.src.has(st.nodeId)) {
                        stepMerge(false)
                    }
                    break
                }
                case 'dynamic_write':
                case 'dynamic_kill': {
                    const kindTag = dynamicMutationUnresolvedKind(child)
                    if (child.kind === 'dynamic_write' && child.sourceVersions.has(st.nodeId)) {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                        sawStructTaintInForward = true
                        addConsumedUnresolved({
                            uri: child.uri,
                            range: child.range,
                            expression: child.keyExpr,
                            category: 'reader',
                            kind: kindTag,
                            reason: child.reason
                        }, st.consumerRelPrefix)
                    }
                    if (child.prev.has(st.nodeId)) {
                        const primitiveUpdate = child.kind === 'dynamic_write' && child.kindTag === 'non_scalar_indexing' &&
                            child.sourceVersions.size === 0 && child.pathScope.kind === 'subtree' && st.currentPath.length === 0 &&
                            graph.isPrimitiveField(projBase, [...projPrefix, ...st.consumerRelPrefix, ...child.pathScope.path])
                        if (primitiveUpdate || !pathScopeOverlaps(child.pathScope, st.currentPath)) {
                            enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                        } else if (
                            child.pathScope.kind !== 'all' &&
                            isPathPrefix(st.currentPath, child.pathScope.path) &&
                            child.pathScope.path.length > st.currentPath.length
                        ) {
                            const killedRel = child.pathScope.path.slice(st.currentPath.length)
                            if (maskCoversPath(st.anyMask, killedRel)) {
                                enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                            } else {
                                sawStructTaintInForward = true
                                addConsumedUnresolved({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.keyExpr,
                                    category: 'reader',
                                    kind: kindTag,
                                    reason: child.reason
                                }, [...st.consumerRelPrefix, ...killedRel])
                                enqueueConsumedState(
                                    childId,
                                    st.currentPath,
                                    st.consumerRelPrefix,
                                    st.canCrossSymbolicOutput,
                                    [...st.anyMask, killedRel],
                                    st.uncondMask != null ? [...st.uncondMask, killedRel] : null,
                                    st.fwdStack
                                )
                            }
                        } else {
                            sawStructTaintInForward = true
                            addConsumedUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                category: 'reader',
                                kind: kindTag,
                                reason: child.reason
                            }, st.consumerRelPrefix)
                        }
                    }
                    break
                }
                case 'dynamic_project': {
                    if (pathScopeOverlaps(child.pathScope, st.currentPath)) {
                        sawStructTaintInForward = true
                        const candidate: FieldPathUnresolvedCandidate = {
                            uri: child.uri,
                            range: child.range,
                            expression: child.keyExpr,
                            category: 'reader',
                            kind: 'dynamic_field_access',
                            reason: child.reason
                        }
                        if (!deferVisit(st, candidate)) addConsumedUnresolved(candidate, st.consumerRelPrefix)
                    }
                    break
                }
                case 'unknown': {
                    if (((child.cell != null || child.elementTransfer != null) && st.currentPath.length > 0) ||
                        child.elementTransfer === 'slot') {
                        let path = st.currentPath
                        if (child.elementTransfer === 'read' && path[0] === cellElement) path = path.slice(1)
                        else if ((child.elementTransfer === 'slot' || child.cell != null) && path[0] !== cellElement) path = [cellElement, ...path]
                        enqueueConsumedState(childId, path, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                    } else if (child.cell != null || (child.indexedMember != null && st.currentPath.length === 0 &&
                        graph.isPrimitiveField(projBase, [...projPrefix, ...st.consumerRelPrefix, ...child.indexedMember]))) {
                        enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                    } else if (child.originClass === 'aggregate_element' || child.originClass === 'dependent_external_api') {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                        addConsumedUnresolved({
                            uri: child.uri,
                            range: child.range,
                            expression: child.originClass,
                            category: 'reader',
                            kind: unknownOriginUnresolvedKind(child.originClass),
                            reason: child.reason
                        }, st.consumerRelPrefix)
                    } else if (child.originClass === 'opaque_expr' && unmodeledLoopOpaqueNodes.has(childId)) {
                        enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask, st.fwdStack)
                    }
                    break
                }
            }
        }
    }

    // Index converged states by nodeId and run final sweep over recordedAccesses
    const statesByNode = new Map<VersionId, ConsumedReachState[]>()
    for (const st of convergedStates.values()) {
        let arr = statesByNode.get(st.nodeId)
        if (arr == null) {
            arr = []
            statesByNode.set(st.nodeId, arr)
        }
        arr.push(st)
    }

    // A recursive visitor needs the full descendant evidence, even when
    // the caller asks for a shallow view. Use the protocol's depth limit.
    const analysisDepth = pendingVisits.size === 0 ? maxDepth : 8
    let responseTruncated = false
    const ensureConsumedNode = (relPath: readonly string[]): ConsumedFieldAcc => {
        let curMap = consumedTree
        let curNode: ConsumedFieldAcc | undefined
        for (const seg of relPath) {
            curNode = curMap.get(seg)
            if (curNode == null) {
                curNode = {
                    consumed: 'never',
                    hasExistenceCheck: false,
                    truncatedByDepth: false,
                    readers: new FieldOccurrences('shape'),
                    existenceChecks: new FieldOccurrences('shape'),
                    children: new Map(),
                    hasUnresolved: false
                }
                curMap.set(seg, curNode)
            }
            curMap = curNode.children
        }
        return curNode as ConsumedFieldAcc
    }

    const consumedParentPaths = new Set<string>()
    for (const acc of recordedAccesses) {
        if (acc.onlyForFormalQueryScope != null && acc.onlyForFormalQueryScope !== selected.scopeKey) {
            continue
        }
        const perField = new Map<string, {
            readonly rel: readonly string[]
            anyMandatoryVisit: boolean
            anyRequiredHere: boolean
        }>()
        for (const visit of acc.visits) {
            for (const bv of visit.baseVersions) {
                const states = statesByNode.get(bv)
                if (states == null) {
                    continue
                }
                for (const st of states) {
                    if (acc.onlyForFormalQueryScope != null && st.fwdStack != null) {
                        continue
                    }
                    if (!isPathPrefix(st.currentPath, acc.path)) {
                        continue
                    }
                    const accSuffix = acc.path.slice(st.currentPath.length)
                    if (maskCoversPath(st.anyMask, accSuffix)) {
                        continue
                    }
                    const rel = [...st.consumerRelPrefix, ...accSuffix]
                    if (rel.length === 0 || !rel.every(isValidMatlabFieldName)) {
                        continue
                    }
                    // An enumeration on a union of returned structures can
                    // visit fields that belong only to another alternative.
                    if (graph.recursiveVisits.has(acc.occurrence.range) &&
                        graph.getPathPresence(enumerationValues, [...selected.prefixPath, ...rel]) === 'never') continue
                    for (let j = 1; j < rel.length; j++) {
                        consumedParentPaths.add(pathToKey(rel.slice(0, j)))
                    }
                    const isRequiredHere =
                        st.uncondMask != null &&
                        !maskCoversPath(st.uncondMask, accSuffix) &&
                        ((!visit.conditional && acc.role === 'reader') || visit.enforcesPresence === true)
                    const relKey = pathToKey(rel)
                    let agg = perField.get(relKey)
                    if (agg == null) {
                        agg = { rel, anyMandatoryVisit: false, anyRequiredHere: false }
                        perField.set(relKey, agg)
                    }
                    if (!visit.conditional) {
                        agg.anyMandatoryVisit = true
                    }
                    if (isRequiredHere) {
                        agg.anyRequiredHere = true
                    }
                }
            }
        }
        for (const { rel, anyMandatoryVisit, anyRequiredHere } of perField.values()) {
            if (rel.length > maxDepth) {
                const capNode = ensureConsumedNode(rel.slice(0, maxDepth))
                responseTruncated = true
                if (anyRequiredHere) {
                    capNode.consumed = 'required'
                } else if (acc.role === 'reader' && capNode.consumed === 'never') {
                    capNode.consumed = 'optional'
                }
                if (acc.role === 'existence_check') {
                    capNode.hasExistenceCheck = true
                }
            }
            if (rel.length > analysisDepth) {
                ensureConsumedNode(rel.slice(0, analysisDepth)).truncatedByDepth = true
                consumedTruncatedByDepth = true
            } else {
                const targetNode = ensureConsumedNode(rel)
                if (anyRequiredHere) {
                    targetNode.consumed = 'required'
                } else if (acc.role === 'reader' && targetNode.consumed === 'never') {
                    targetNode.consumed = 'optional'
                }
                const occ: FieldPathOccurrence = {
                    ...acc.occurrence,
                    conditional: !anyMandatoryVisit
                }
                if (acc.role === 'existence_check') {
                    targetNode.hasExistenceCheck = true
                    targetNode.existenceChecks.add(occ, acc.siteKey)
                } else {
                    targetNode.readers.add(occ, acc.siteKey)
                }
            }
        }
    }

    for (const synth of synthesizedLazyMergeAccesses) {
        const { st } = synth
        if (!isPathPrefix(st.currentPath, synth.path)) {
            continue
        }
        const accSuffix = synth.path.slice(st.currentPath.length)
        if (maskCoversPath(st.anyMask, accSuffix)) {
            continue
        }
        const rel = [...st.consumerRelPrefix, ...accSuffix]
        if (rel.length === 0 || !rel.every(isValidMatlabFieldName)) {
            continue
        }
        for (let j = 1; j < rel.length; j++) {
            consumedParentPaths.add(pathToKey(rel.slice(0, j)))
        }
        const isRequiredHere =
            st.uncondMask != null &&
            !maskCoversPath(st.uncondMask, accSuffix) &&
            !synth.conditional &&
            synth.role === 'reader'
        if (rel.length > maxDepth) {
            const capNode = ensureConsumedNode(rel.slice(0, maxDepth))
            responseTruncated = true
            if (isRequiredHere) capNode.consumed = 'required'
            else if (synth.role === 'reader' && capNode.consumed === 'never') capNode.consumed = 'optional'
            if (synth.role === 'existence_check') capNode.hasExistenceCheck = true
        }
        if (rel.length > analysisDepth) {
            ensureConsumedNode(rel.slice(0, analysisDepth)).truncatedByDepth = true
            consumedTruncatedByDepth = true
        } else {
            const targetNode = ensureConsumedNode(rel)
            if (isRequiredHere) targetNode.consumed = 'required'
            else if (synth.role === 'reader' && targetNode.consumed === 'never') targetNode.consumed = 'optional'
            if (synth.role === 'existence_check') {
                targetNode.hasExistenceCheck = true
                targetNode.existenceChecks.add(synth.occurrence, synth.siteKey)
            } else {
                targetNode.readers.add(synth.occurrence, synth.siteKey)
            }
        }
    }

    // Attach subtree-scoped consumed taints to matching nodes
    for (const [pk, findings] of consumedSubtreeTaints) {
        const segs = pk.split('.')
        // Preserve optional reads and existence checks. A default or a
        // different caller supplies the value if this producer lacks the key.
        const target = ensureConsumedNode(segs.slice(0, analysisDepth))
        if (segs.length <= analysisDepth && target.hasExistenceCheck && target.consumed === 'optional' &&
            graph.getPathPresence(projBase, [...projPrefix, ...segs]) === 'never') {
            escapedPaths.delete(pk)
            continue
        }
        candidates.addAll(findings)
        target.hasUnresolved = true
    }
    const consumedHasEscapeTaint = escapedPaths.size > 0

    // ========================================================================
    // Step 2: Non-Struct / Scalar-Leaf Guard (on Projected Version!)
    // ========================================================================
    const hasStructProv = hasTransitiveStructProvenanceAt(graph, projBase, projPrefix)
    const hasProjStructTaint = selected.prefixPath.length === 0 && hasStructSpecificNodeTaint(graph, selected.versions, selected.scopeKey)
    if (!hasStructProv && !hasProjStructTaint && consumedTree.size === 0 && !sawStructTaintInForward) {
        return makeUnsupportedResult(
            'Target expression does not resolve to a struct value (it appears to be a scalar, array, or non-struct leaf).',
            failedFiles,
            skippedFiles
        )
    }

    // ========================================================================
    // Step 3: Memoized, Bounded, Cycle-Safe Backward Produced Tree
    // ========================================================================
    const producedMemo = new Map<string, ProducedTreeAcc>()
    const producedInProgress = new Set<string>()
    const producedActiveNodeCounts = new Map<string, number>()
    const backwardVisitedNodes = new Set<VersionId>()
    const backwardVisitedFrames = new Set<string>()
    const materializationBudget: MaterializationBudget = {
        remaining: MAX_MATERIALIZED_FIELD_NODES,
        exhausted: false
    }
    let producedVisitCount = 0
    let backwardHasEscapeTaint = false

    const shouldTreatValueAsStruct = (valVs: VersionSet, relPath: readonly string[], frame: SubstFrame | null): boolean => {
        if (valVs.size === 0) {
            return false
        }
        if (hasTransitiveStructProvenanceAt(graph, valVs, [], new Set(), new Map(), frame)) {
            return true
        }
        if (hasStructSpecificNodeTaint(graph, valVs, selected.scopeKey)) {
            return true
        }
        return consumedParentPaths.has(pathToKey(relPath))
    }

    const getConsumedContextSig = (relPrefix: readonly string[]): string => {
        if (consumedParentPaths.size === 0) {
            return ''
        }
        const relKey = pathToKey(relPrefix)
        const prefixDot = relKey.length === 0 ? '' : `${relKey}.`
        const matched: string[] = []
        for (const cp of consumedParentPaths) {
            if (relKey.length === 0) {
                matched.push(cp)
            } else if (cp === relKey) {
                matched.push('.')
            } else if (cp.startsWith(prefixDot)) {
                matched.push(cp.slice(prefixDot.length))
            }
        }
        if (matched.length === 0) {
            return ''
        }
        matched.sort()
        return matched.join(',')
    }

    function * overlayWriteOnProducedTree (
        base: ProducedTreeAcc,
        rel: readonly string[],
        occurrence: FieldPathOccurrence,
        siteId: string | undefined,
        rhsVs: VersionSet,
        baseDepth: number,
        parentRelPrefix: readonly string[],
        frame: SubstFrame | null
    ): Traversal<ProducedTreeResult> {
        const out = base
        if (rel.length === 0) {
            return { tree: out, hitCycle: false }
        }
        const remainingBudget = analysisDepth - baseDepth
        if (remainingBudget <= 0) {
            out.truncatedByDepth = true
            return { tree: out, hitCycle: false }
        }
        const effectiveLen = Math.min(rel.length, remainingBudget)
        let curMap = out.fields
        let curField: ProducedFieldAcc | undefined
        for (let i = 0; i < effectiveLen; i++) {
            const seg = rel[i]
            if (!isValidMatlabFieldName(seg)) {
                return { tree: out, hitCycle: false }
            }
            const existing = curMap.get(seg)
            let f: ProducedFieldAcc
            if (existing == null) {
                if (!chargeMaterialization(materializationBudget, 1)) {
                    out.analysisLimited = true
                    return { tree: out, hitCycle: true }
                }
                f = {
                    presence: 'always',
                    sites: [],
                    children: new Map(),
                    truncatedByDepth: false,
                    analysisLimited: false,
                    unresolved: new FieldCandidates()
                }
                curMap.set(seg, f)
            } else {
                f = shallowCopyProducedFieldAcc(existing, materializationBudget)
                f.presence = 'always'
                curMap.set(seg, f)
                if (materializationBudget.exhausted) {
                    out.analysisLimited = true
                    return { tree: out, hitCycle: true }
                }
            }
            curField = f
            curMap = f.children
        }
        if (curField == null) {
            return { tree: out, hitCycle: false }
        }
        if (rel.length > remainingBudget) {
            curField.truncatedByDepth = true
            out.truncatedByDepth = true
            return { tree: out, hitCycle: false }
        }
        // Exact write at rel: replace prior value, children, and subtree diagnostics at this node
        curField.sites.length = 0
        curField.sites.push({ occurrence, siteId })
        curField.children.clear()
        curField.truncatedByDepth = false
        curField.analysisLimited = false
        curField.unresolved.clear()
        let hitCycle = false
        const fullRel = [...parentRelPrefix, ...rel]
        if (shouldTreatValueAsStruct(rhsVs, fullRel, frame)) {
            const rhsRes = yield computeProducedSet(rhsVs, [], baseDepth + rel.length, fullRel, frame)
            hitCycle = rhsRes.hitCycle
            for (const [ck, cf] of rhsRes.tree.fields.entries()) {
                curField.children.set(ck, cf)
            }
            if (rhsRes.tree.truncatedByDepth) {
                curField.truncatedByDepth = true
            }
            curField.analysisLimited = rhsRes.tree.analysisLimited
            curField.unresolved.addAll(rhsRes.tree.unresolved)
            for (const o of rhsRes.tree.origins) {
                out.origins.add(o)
            }
        }
        out.truncatedByDepth = anyFieldTruncatedByDepth(out.fields)
        return { tree: out, hitCycle }
    }

    const deletePathFromProducedTree = (base: ProducedTreeAcc, rel: readonly string[]): ProducedTreeAcc => {
        const out = base
        if (rel.length === 0) {
            out.fields.clear()
            out.truncatedByDepth = false
            return out
        }
        let curMap = out.fields
        for (let i = 0; i < rel.length - 1; i++) {
            const existing = curMap.get(rel[i])
            if (existing == null) {
                return out
            }
            const copy = shallowCopyProducedFieldAcc(existing, materializationBudget)
            curMap.set(rel[i], copy)
            curMap = copy.children
        }
        curMap.delete(rel[rel.length - 1])
        out.truncatedByDepth = anyFieldTruncatedByDepth(out.fields)
        return out
    }

    const semanticFrameKeyCache = new WeakMap<SubstFrame, string>()
    const resolveSemanticArgToken = (id: VersionId, curFrame: SubstFrame | null, out: Set<string>, depth = 0): void => {
        if (depth > MAX_LAZY_CALL_DEPTH) {
            out.add(`${id}@${curFrame?.chainKey ?? ''}`)
            return
        }
        if (curFrame == null) {
            out.add(id)
            return
        }
        const defRes = graph.resolveParamDefaultInFrame(id, curFrame)
        if (defRes != null) {
            if (defRes.versions.size === 0) {
                out.add('_')
            } else {
                for (const v of defRes.versions) {
                    resolveSemanticArgToken(v, defRes.nextFrame, out, depth + 1)
                }
            }
            return
        }
        const node = graph.nodes.get(id)
        if (node?.kind === 'param') {
            const pRes = graph.resolveParamInFrame(node, curFrame)
            if (pRes.kind === 'supplied') {
                if (pRes.versions.size === 0) {
                    out.add('_')
                } else {
                    for (const v of pRes.versions) {
                        resolveSemanticArgToken(v, pRes.nextFrame, out, depth + 1)
                    }
                }
                return
            }
            if (pRes.kind === 'omitted') {
                out.add(`omit@${pRes.uri}:${pRes.range.start.line}:${pRes.range.start.character}`)
                return
            }
            out.add(`${id}@`)
            return
        }
        if (!graph.hasNodeParamDependency(id)) {
            out.add(id)
            return
        }
        out.add(`${id}@${getSemanticFrameKey(curFrame)}`)
    }
    const getSemanticFrameKey = (frame: SubstFrame): string => {
        const cached = semanticFrameKeyCache.get(frame)
        if (cached != null) return cached
        const b = frame.binding
        const argParts = b.callerArgs.map(argVs => {
            if (argVs.size === 0) return '_'
            const tokens = new Set<string>()
            for (const id of argVs) {
                resolveSemanticArgToken(id, frame.parent, tokens)
            }
            return [...tokens].sort().join(',')
        })
        const omitPart = b.omittedArgIndices != null && b.omittedArgIndices.size > 0
            ? `|o:${[...b.omittedArgIndices].sort((a, c) => a - c).join(',')}@${b.callSiteUri}:${b.callSiteRange.start.line}:${b.callSiteRange.start.character}`
            : ''
        const key = `${b.calleeScopeKey}(${argParts.join(';')}${omitPart})`
        semanticFrameKeyCache.set(frame, key)
        return key
    }

    function * computeProducedNode (
        nodeId: VersionId,
        prefixPath: readonly string[],
        depth: number,
        relPrefix: readonly string[],
        frame: SubstFrame | null
    ): Traversal<ProducedTreeResult> {
        if (materializationBudget.exhausted) {
            const cap = makeEmptyProducedTree()
            cap.analysisLimited = true
            return { tree: cap, hitCycle: true }
        }
        const frameKey = frame == null ? '' : frame.chainKey
        const activeKey = frameKey.length === 0 ? nodeId : `${nodeId}|${frameKey}`
        const curStackCount = producedActiveNodeCounts.get(activeKey) ?? 0
        if (prefixPath.length > MAX_TRAVERSAL_PREFIX_DEPTH || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
            const cyc = makeEmptyProducedTree()
            const reason = 'Recursive or growing-prefix struct value cycle encountered while reconstructing produced shape.'
            cyc.unresolved.add({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason
            })
            return { tree: cyc, hitCycle: true }
        }
        const effectiveFrameKey = frame == null || !graph.hasNodeParamDependency(nodeId) ? '' : getSemanticFrameKey(frame)
        const memoKey = effectiveFrameKey.length === 0
            ? `${nodeId}|${pathToKey(prefixPath)}|${depth}|${getConsumedContextSig(relPrefix)}`
            : `${nodeId}|${effectiveFrameKey}|${pathToKey(prefixPath)}|${depth}|${getConsumedContextSig(relPrefix)}`

        const cached = producedMemo.get(memoKey)
        if (cached != null) {
            return { tree: shallowCloneProducedTreeAcc(cached), hitCycle: false }
        }
        if (producedInProgress.has(memoKey)) {
            const cyc = makeEmptyProducedTree()
            const reason = 'Recursive struct value cycle encountered while reconstructing produced shape.'
            cyc.unresolved.add({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason
            })
            return { tree: cyc, hitCycle: true }
        }
        producedVisitCount += 1
        if (producedVisitCount > MAX_PRODUCED_SHAPE_VISITS) {
            const cap = makeEmptyProducedTree()
            cap.analysisLimited = true
            return { tree: cap, hitCycle: true }
        }

        const defRes = graph.resolveParamDefaultInFrame(nodeId, frame)
        if (defRes != null) {
            backwardVisitedNodes.add(nodeId)
            backwardVisitedFrames.add(activeKey)
            producedInProgress.add(memoKey)
            producedActiveNodeCounts.set(activeKey, curStackCount + 1)
            try {
                return yield computeProducedSet(defRes.versions, prefixPath, depth, relPrefix, defRes.nextFrame)
            } finally {
                producedInProgress.delete(memoKey)
                popActiveNode(producedActiveNodeCounts, activeKey, curStackCount)
            }
        }

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return { tree: makeEmptyProducedTree(), hitCycle: false }
        }

        backwardVisitedNodes.add(nodeId)
        backwardVisitedFrames.add(activeKey)
        producedInProgress.add(memoKey)
        producedActiveNodeCounts.set(activeKey, curStackCount + 1)

        let resTree = makeEmptyProducedTree()
        let hitCycle = false

        try {
            // If at depth cap, detect whether any child fields exist under prefixPath without expanding them
            if (depth >= analysisDepth) {
                const keyInfo = graph.collectKnownTopLevelKeys(new Set([nodeId]), prefixPath, undefined, frame)
                if (keyInfo.keys.size > 0) {
                    resTree.truncatedByDepth = true
                }
            } else {
                switch (node.kind) {
                    case 'struct_literal': {
                        resTree.origins.add(node.label)
                        if (prefixPath.length > 0) {
                            const head = prefixPath[0]
                            const childVs = node.fields.get(head)
                            if (childVs != null && childVs.size > 0) {
                                const sub = yield computeProducedSet(childVs, prefixPath.slice(1), depth, relPrefix, frame)
                                resTree = sub.tree
                                resTree.origins.add(node.label)
                                hitCycle = sub.hitCycle
                            }
                        } else {
                            for (const [k, valVs] of node.fields.entries()) {
                                if (!isValidMatlabFieldName(k)) {
                                    continue
                                }
                                if (!chargeMaterialization(materializationBudget, 1)) {
                                    resTree.analysisLimited = true
                                    hitCycle = true
                                    break
                                }
                                const fw = node.fieldWrites.get(k)
                                const fieldAcc: ProducedFieldAcc = {
                                    presence: 'always',
                                    sites: fw != null ? [{ occurrence: fw }] : [],
                                    children: new Map(),
                                    truncatedByDepth: false,
                                    analysisLimited: false,
                                    unresolved: new FieldCandidates()
                                }
                                const childRel = [...relPrefix, k]
                                if (shouldTreatValueAsStruct(valVs, childRel, frame)) {
                                    const sub = yield computeProducedSet(valVs, [], depth + 1, childRel, frame)
                                    if (sub.hitCycle) {
                                        hitCycle = true
                                    }
                                    for (const [ck, cf] of sub.tree.fields.entries()) {
                                        fieldAcc.children.set(ck, cf)
                                    }
                                    if (sub.tree.truncatedByDepth) {
                                        fieldAcc.truncatedByDepth = true
                                        resTree.truncatedByDepth = true
                                    }
                                    fieldAcc.analysisLimited = sub.tree.analysisLimited
                                    fieldAcc.unresolved.addAll(sub.tree.unresolved)
                                    for (const o of sub.tree.origins) {
                                        resTree.origins.add(o)
                                    }
                                }
                                resTree.fields.set(k, fieldAcc)
                            }
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, prefixPath)) {
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            const sub = yield computeProducedSet(node.rhs, [], depth, relPrefix, frame)
                            resTree = sub.tree
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            hitCycle = sub.hitCycle
                        } else if (isPathPrefix(node.path, prefixPath)) {
                            const sub = yield computeProducedSet(node.rhs, prefixPath.slice(node.path.length), depth, relPrefix, frame)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        } else if (isPathPrefix(prefixPath, node.path)) {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix, frame)
                            const rel = node.path.slice(prefixPath.length)
                            const overlaid = yield overlayWriteOnProducedTree(
                                prevSub.tree,
                                rel,
                                node.occurrence,
                                node.siteId,
                                node.rhs,
                                depth,
                                relPrefix,
                                frame
                            )
                            resTree = overlaid.tree
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            hitCycle = prevSub.hitCycle || overlaid.hitCycle
                        } else {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix, frame)
                            resTree = prevSub.tree
                            hitCycle = prevSub.hitCycle
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, prefixPath)) {
                            resTree = makeEmptyProducedTree()
                        } else if (isPathPrefix(prefixPath, node.path)) {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix, frame)
                            resTree = deletePathFromProducedTree(prevSub.tree, node.path.slice(prefixPath.length))
                            hitCycle = prevSub.hitCycle
                        } else {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix, frame)
                            resTree = prevSub.tree
                            hitCycle = prevSub.hitCycle
                        }
                        break
                    }
                    case 'dynamic_write': {
                        const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix, frame)
                        resTree = prevSub.tree
                        hitCycle = prevSub.hitCycle
                        // Replacing elements of an existing primitive array preserves
                        // its leaf type. Keep the indexed write visible for a query on the container.
                        const primitiveLeaf = node.kindTag === 'non_scalar_indexing' && node.pathScope.kind === 'subtree' &&
                            isPathPrefix(node.pathScope.path, prefixPath) && graph.isPrimitiveField(node.prev, node.pathScope.path, frame)
                        if (!primitiveLeaf && pathScopeOverlaps(node.pathScope, prefixPath)) {
                            resTree.unresolved.add({
                                uri: node.uri,
                                range: node.range,
                                expression: node.keyExpr,
                                category: 'producer',
                                kind: node.kindTag,
                                reason: node.reason
                            })
                        }
                        break
                    }
                    case 'dynamic_kill': {
                        const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix, frame)
                        resTree = prevSub.tree
                        hitCycle = prevSub.hitCycle
                        if (pathScopeOverlaps(node.pathScope, prefixPath)) {
                            const killCand: FieldPathUnresolvedCandidate = {
                                uri: node.uri,
                                range: node.range,
                                expression: node.keyExpr,
                                category: 'producer',
                                kind: 'dynamic_rmfield',
                                reason: node.reason
                            }
                            resTree.unresolved.add(killCand)
                            if (node.pathScope.kind === 'all' || isPathPrefix(node.pathScope.path, prefixPath)) {
                                const downgraded = downgradeProducedFieldMap(resTree.fields, false, [killCand], materializationBudget)
                                resTree.fields.clear()
                                for (const [dk, df] of downgraded.entries()) {
                                    resTree.fields.set(dk, df)
                                }
                            } else if (isPathPrefix(prefixPath, node.pathScope.path)) {
                                const relKill = node.pathScope.path.slice(prefixPath.length)
                                let curMap = resTree.fields
                                for (let i = 0; i < relKill.length - 1; i++) {
                                    const existing = curMap.get(relKill[i])
                                    if (existing == null) {
                                        curMap = new Map()
                                        break
                                    }
                                    const copy = shallowCopyProducedFieldAcc(existing, materializationBudget)
                                    curMap.set(relKill[i], copy)
                                    curMap = copy.children
                                }
                                const leafKey = relKill[relKill.length - 1]
                                const leafField = curMap.get(leafKey)
                                if (leafField != null) {
                                    const copy = shallowCopyProducedFieldAcc(leafField, materializationBudget)
                                    copy.presence = 'conditional'
                                    copy.unresolved.add(killCand)
                                    const downgradedChildren = downgradeProducedFieldMap(copy.children, false, [killCand], materializationBudget)
                                    copy.children.clear()
                                    for (const [ck, cf] of downgradedChildren.entries()) {
                                        copy.children.set(ck, cf)
                                    }
                                    curMap.set(leafKey, copy)
                                }
                            }
                        }
                        break
                    }
                    case 'dynamic_project': {
                        resTree.unresolved.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'producer',
                            kind: 'dynamic_field_access',
                            reason: node.reason
                        })
                        break
                    }
                    case 'copy': {
                        const sub = yield computeProducedSet(node.from, prefixPath, depth, relPrefix, frame)
                        resTree = sub.tree
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'project': {
                        const sub = yield computeProducedSet(node.base, [...node.prefix, ...prefixPath], depth, relPrefix, frame)
                        resTree = sub.tree
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'call_return': {
                        if (node.lazyBinding != null) {
                            if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                                resTree.analysisLimited = true
                                hitCycle = true
                                break
                            }
                            const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                            const sub = yield computeProducedSet(node.body, prefixPath, depth, relPrefix, nextFrame)
                            resTree = sub.tree
                            resTree.origins.add(node.label)
                            hitCycle = sub.hitCycle
                        } else {
                            const sub = yield computeProducedSet(node.body, prefixPath, depth, relPrefix, frame)
                            resTree = sub.tree
                            resTree.origins.add(node.label)
                            hitCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'branch_join': {
                        const brTrees: ProducedTreeAcc[] = []
                        for (const br of node.branches) {
                            const sub = yield computeProducedSet(br, prefixPath, depth, relPrefix, frame)
                            if (sub.hitCycle) {
                                hitCycle = true
                            }
                            brTrees.push(sub.tree)
                        }
                        resTree = joinProducedTrees(brTrees, node.hasAbsentBranch === true, materializationBudget)
                        break
                    }
                    case 'merge': {
                        if (prefixPath.length > 0) {
                            const topKey = prefixPath[0]
                            const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                            const pP = graph.getTopLevelKeyPresence(primary, topKey, undefined, frame)
                            if (pP === 'always') {
                                const sub = yield computeProducedSet(primary, prefixPath, depth, relPrefix, frame)
                                resTree = sub.tree
                                hitCycle = sub.hitCycle
                            } else if (pP === 'never') {
                                const sub = yield computeProducedSet(secondary, prefixPath, depth, relPrefix, frame)
                                resTree = sub.tree
                                hitCycle = sub.hitCycle
                            } else {
                                const pSub = yield computeProducedSet(primary, prefixPath, depth, relPrefix, frame)
                                const sSub = yield computeProducedSet(secondary, prefixPath, depth, relPrefix, frame)
                                resTree = joinProducedTrees([pSub.tree, sSub.tree], false, materializationBudget)
                                hitCycle = pSub.hitCycle || sSub.hitCycle
                                if (pP === 'unknown') {
                                    resTree.unresolved.add({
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

                        // Shallow 1-level merge at prefixPath === []
                        const dSub = yield computeProducedSet(node.dst, [], depth, relPrefix, frame)
                        const sSub = yield computeProducedSet(node.src, [], depth, relPrefix, frame)
                        hitCycle = dSub.hitCycle || sSub.hitCycle
                        const merged = makeEmptyProducedTree()
                        merged.truncatedByDepth = dSub.tree.truncatedByDepth || sSub.tree.truncatedByDepth
                        merged.analysisLimited = dSub.tree.analysisLimited || sSub.tree.analysisLimited
                        merged.unresolved.addAll(dSub.tree.unresolved)
                        merged.unresolved.addAll(sSub.tree.unresolved)
                        for (const o of [...dSub.tree.origins, ...sSub.tree.origins]) {
                            merged.origins.add(o)
                        }
                        const primaryTree = node.mode === 'fill_missing' ? dSub.tree : sSub.tree
                        const primaryTainted = primaryTree.analysisLimited || primaryTree.unresolved.size > 0
                        const allTopKeys = new Set<string>([...dSub.tree.fields.keys(), ...sSub.tree.fields.keys()])
                        for (const k of allTopKeys) {
                            if (!isValidMatlabFieldName(k)) {
                                continue
                            }
                            const df = dSub.tree.fields.get(k)
                            const sf = sSub.tree.fields.get(k)
                            const primary = node.mode === 'fill_missing' ? df : sf
                            const fallback = node.mode === 'fill_missing' ? sf : df

                            if (primary != null && primary.presence === 'always' && !primaryTainted) {
                                // Strictly shallow: primary wins whole-value without recursive child merge!
                                merged.fields.set(k, shallowCopyProducedFieldAcc(primary, materializationBudget))
                            } else if (primary == null && fallback != null) {
                                if (!primaryTainted) {
                                    merged.fields.set(k, shallowCopyProducedFieldAcc(fallback, materializationBudget))
                                } else {
                                    // Copying keys from an unknown primary cannot delete an existing fallback key:
                                    // preserve fallback's top-level presence while marking value/children partial!
                                    const preserved = shallowCopyProducedFieldAcc(fallback, materializationBudget)
                                    preserved.analysisLimited = preserved.analysisLimited || primaryTree.analysisLimited
                                    preserved.unresolved.addAll(primaryTree.unresolved)
                                    if (preserved.children.size > 0) {
                                        const downgradedChildren = downgradeProducedFieldMap(
                                            preserved.children,
                                            primaryTree.analysisLimited,
                                            primaryTree.unresolved,
                                            materializationBudget
                                        )
                                        preserved.children.clear()
                                        for (const [ck, cf] of downgradedChildren.entries()) {
                                            preserved.children.set(ck, cf)
                                        }
                                    }
                                    merged.fields.set(k, preserved)
                                }
                            } else if (primary != null && fallback == null) {
                                merged.fields.set(k, shallowCopyProducedFieldAcc(primary, materializationBudget))
                            } else if (primary != null && fallback != null) {
                                // Primary may or may not exist: top-level key is always present if either is always,
                                // while child subtrees come exclusively from whichever operand wins at runtime!
                                if (!chargeMaterialization(materializationBudget, 1)) {
                                    break
                                }
                                const sites = new FieldOccurrences('shape')
                                sites.addKeyed(primary.sites)
                                sites.addKeyed(fallback.sites)
                                const unresolved = primary.unresolved.clone()
                                unresolved.addAll(fallback.unresolved)
                                if (primaryTainted) {
                                    unresolved.addAll(primaryTree.unresolved)
                                }
                                const children = joinProducedFieldMaps([primary.children, fallback.children], primaryTainted, materializationBudget)
                                merged.fields.set(k, {
                                    presence: (primary.presence === 'always' || fallback.presence === 'always') ? 'always' : 'conditional',
                                    sites: [...sites.keyed()],
                                    children,
                                    truncatedByDepth: primary.truncatedByDepth || fallback.truncatedByDepth,
                                    analysisLimited: primary.analysisLimited || fallback.analysisLimited || primaryTree.analysisLimited,
                                    unresolved
                                })
                            }
                        }
                        if (materializationBudget.exhausted) {
                            merged.analysisLimited = true
                        }
                        resTree = merged
                        break
                    }
                    case 'param': {
                        const pRes = graph.resolveParamInFrame(node, frame)
                        if (pRes.kind === 'supplied') {
                            const sub = yield computeProducedSet(pRes.versions, prefixPath, depth, relPrefix, pRes.nextFrame)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        } else if (pRes.kind === 'omitted') {
                            backwardHasEscapeTaint = true
                            resTree.unresolved.add({
                                uri: pRes.uri,
                                range: pRes.range,
                                expression: 'opaque_expr',
                                category: 'producer',
                                kind: 'unknown_origin_access',
                                reason: pRes.reason
                            })
                        } else {
                            const incoming = graph.paramIncomingArgs.get(node.id)
                            if (incoming != null && incoming.size > 0) {
                                const argTrees: ProducedTreeAcc[] = []
                                for (const argId of incoming) {
                                    const sub = yield computeProducedNode(argId, prefixPath, depth, relPrefix, null)
                                    if (sub.hitCycle) {
                                        hitCycle = true
                                    }
                                    argTrees.push(sub.tree)
                                }
                                resTree = joinProducedTrees(argTrees, false, materializationBudget)
                            } else {
                                resTree.origins.add(node.label)
                                const reason = `Input parameter "${node.label}" has no statically linked callers in the indexed workspace.`
                                resTree.unresolved.add({
                                    uri: targetIR.uri,
                                    range: selected.range,
                                    expression: node.label,
                                    category: 'producer',
                                    kind: 'unbound_param',
                                    reason
                                })
                            }
                        }
                        break
                    }
                    case 'persistent': {
                        resTree.origins.add(node.label)
                        if (node.mode === 'mutated') {
                            backwardHasEscapeTaint = true
                            const reason = `Persistent variable "${node.varName}" is mutated across invocations.`
                            resTree.unresolved.add({
                                uri: targetIR.uri,
                                range: selected.range,
                                expression: node.label,
                                category: 'producer',
                                kind: 'mutated_persistent_storage',
                                reason
                            })
                            break
                        }
                        const sub = yield computeProducedSet(node.init, prefixPath, depth, relPrefix, null)
                        resTree = sub.tree
                        resTree.origins.add(node.label)
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'unknown': {
                        const slotRes = graph.resolveCellSlotInFrame(node, frame)
                        if (slotRes != null) {
                            const sub = yield computeProducedSet(slotRes.versions, prefixPath, depth, relPrefix, slotRes.frame)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                            break
                        }
                        const payloadRes = graph.resolveCellPayloadInFrame(node, frame)
                        if (payloadRes != null) {
                            const sub = yield computeProducedSet(payloadRes.versions, prefixPath, depth, relPrefix, payloadRes.frame)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                            break
                        }
                        if (node.cell != null && relPrefix.length > 0) {
                            const sub = yield computeProducedSet(node.inputVersions, prefixPath, depth, relPrefix, frame)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                            break
                        }
                        if (node.originClass !== 'independent_external_api') {
                            backwardHasEscapeTaint = true
                        }
                        if (node.inputVersions.size > 0) {
                            const sub = yield computeProducedSet(node.inputVersions, prefixPath, depth, relPrefix, frame)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        }
                        resTree.unresolved.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.originClass,
                            category: 'producer',
                            kind: unknownOriginUnresolvedKind(node.originClass),
                            reason: node.reason
                        })
                        break
                    }
                }
            }

            // Apply node-level producer taints overlapping prefixPath
            for (const t of graph.nodeTaints.get(nodeId) ?? []) {
                if (graph.shouldSuppressNodeTaint(node, t, frame)) {
                    continue
                }
                if (!taintAppliesToPath(t, selected.scopeKey, prefixPath)) {
                    continue
                }
                if (t.role !== 'producer' && t.role !== 'all') {
                    continue
                }
                if (ESCAPE_TAINT_KINDS.has(t.kind)) {
                    backwardHasEscapeTaint = true
                }
                resTree.unresolved.add({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: 'producer',
                    kind: t.kind,
                    reason: t.reason
                })
            }
        } finally {
            producedInProgress.delete(memoKey)
            popActiveNode(producedActiveNodeCounts, activeKey, curStackCount)
        }

        // Memoization costs a root clone and only pays off when another consumer (or caller frame) can reuse it.
        if (!hitCycle && !materializationBudget.exhausted && (
            graph.hasMultipleConsumers(nodeId) ||
            effectiveFrameKey === '' ||
            graph.lazyOutputCallReturns.has(nodeId) ||
            graph.lazyCallArgEdges.has(nodeId) ||
            node?.kind === 'call_return'
        )) {
            producedMemo.set(memoKey, shallowCloneProducedTreeAcc(resTree))
        }
        return { tree: resTree, hitCycle }
    }

    function * computeProducedSet (
        vs: VersionSet,
        prefixPath: readonly string[],
        depth: number,
        relPrefix: readonly string[],
        frame: SubstFrame | null
    ): Traversal<ProducedTreeResult> {
        if (vs.size === 0) {
            return { tree: makeEmptyProducedTree(), hitCycle: false }
        }
        const trees: ProducedTreeAcc[] = []
        let anyCycle = false
        for (const id of vs) {
            const sub = yield computeProducedNode(id, prefixPath, depth, relPrefix, frame)
            if (sub.hitCycle) {
                anyCycle = true
            }
            trees.push(sub.tree)
        }
        return { tree: joinProducedTrees(trees, false, materializationBudget), hitCycle: anyCycle }
    }

    const producedRootRes = await runTraversalAsync(computeProducedSet(selected.versions, selected.prefixPath, 0, [], null), cancel)
    const producedTree = producedRootRes.tree

    // ========================================================================
    // Step 4: Scoped Anti-Silent-Exclusion + Workspace Completeness Downgrades
    // ========================================================================
    candidates.addAll(producedTree.unresolved)
    const subtreeLimit = collectSurvivingProducedDiagnostics(producedTree.fields, candidates)
    candidates.addAll(workspaceCandidates)
    const closedTree = producedTree.fields.size > 0 && !producedRootRes.hitCycle && !producedTree.analysisLimited &&
        !producedTree.truncatedByDepth && !consumedTruncatedByDepth && !materializationBudget.exhausted && !subtreeLimit &&
        producedTree.unresolved.size === 0 && workspaceCandidates.size === 0 && consumedVisitCount <= MAX_SHAPE_VISITS
    for (const [visit, branches] of pendingVisits) {
        for (const { findings, nodes, prefix } of branches.values()) {
            let produced: ReadonlyMap<string, ProducedFieldAcc> | undefined = producedTree.fields
            let consumed: ReadonlyMap<string, ConsumedFieldAcc> | undefined = consumedTree
            for (const key of prefix) {
                produced = produced?.get(key)?.children
                consumed = consumed?.get(key)?.children
            }
            const receivers = prefix.length === 0 ? visitorInputs(graph, [...nodes.values()], consumedVisitedNodes) : []
            if (!closedTree || produced == null || produced.size === 0 || consumed == null ||
                !coversRecursiveVisit(visit, produced, consumed, graph, receivers)) {
                if (prefix.length === 0) candidates.addAll(findings)
                else {
                    const key = pathToKey(prefix)
                    const output = consumedSubtreeTaints.get(key) ?? new FieldCandidates()
                    output.addAll(findings)
                    consumedSubtreeTaints.set(key, output)
                }
            }
        }
    }

    const isCovered = (id: VersionId, frame: SubstFrame | null = null): boolean => {
        const key = frame == null ? id : `${id}|${frame.chainKey}`
        return consumedVisitedFrames.has(key) || backwardVisitedFrames.has(key)
    }
    for (const ul of unlinkedAccesses) {
        if (ul.unmodeledLoopHeaders != null && ul.unmodeledLoopHeaders.size > 0) {
            continue
        }
        let directlyReachable = false
        for (const bv of ul.baseVersions) {
            if (isCovered(bv)) {
                directlyReachable = true
                break
            }
        }
        if (directlyReachable) {
            // Directly reachable dynamic nodes & taints are already evaluated with exact
            // direction, path-scope, and kill-mask precision in Steps 1 and 3.
            continue
        }
        const escapeRelevant =
            (ul.role === 'producer' && backwardHasEscapeTaint) ||
            ((ul.role === 'reader' || ul.role === 'existence_check') && consumedHasEscapeTaint) ||
            (ul.role === 'all' && (backwardHasEscapeTaint || consumedHasEscapeTaint))
        if (!escapeRelevant || canExcludeUnlinkedAccess(graph, ul, isCovered)) {
            continue
        }
        candidates.add({
            uri: ul.uri,
            range: ul.range,
            expression: ul.expression,
            category: ul.role,
            kind: ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'unknown_origin_access'),
            reason: ul.reason
        }, 'unlinked')
    }

    // ========================================================================
    // Step 5: Assemble Unified Nested StructShapeFieldNode Tree (Capped)
    // ========================================================================
    let totalFieldCount = 0
    let hitFieldCap = false

    const mergeShapeNodes = (
        pMap: ReadonlyMap<string, ProducedFieldAcc> | undefined,
        cMap: ReadonlyMap<string, ConsumedFieldAcc> | undefined,
        depth = 1
    ): { readonly record: Record<string, AnalyzedShapeNode>, readonly anyPartial: boolean } => {
        const keySet = new Set<string>()
        if (pMap != null) {
            for (const k of pMap.keys()) {
                keySet.add(k)
            }
        }
        if (cMap != null) {
            for (const k of cMap.keys()) {
                keySet.add(k)
            }
        }
        const sortedKeys = Array.from(keySet).filter(isValidMatlabFieldName).sort()
        const record: Record<string, AnalyzedShapeNode> = {}
        let anyPartial = false

        for (const k of sortedKeys) {
            if (totalFieldCount >= MAX_SHAPE_FIELDS) {
                hitFieldCap = true
                anyPartial = true
                break
            }
            totalFieldCount += 1

            const pf = pMap?.get(k)
            const cf = cMap?.get(k)
            const childRes = mergeShapeNodes(pf?.children, cf?.children, depth + 1)
            const hidden = depth === maxDepth && ((pf?.children.size ?? 0) > 0 || (cf?.children.size ?? 0) > 0)
            if (hidden) responseTruncated = true

            const produced: StructFieldPresence = pf?.presence ?? 'never'
            const consumed: StructFieldConsumption = cf?.consumed ?? 'never'
            const hasExistenceCheck = cf?.hasExistenceCheck === true
            const nodeTruncated = hidden || pf?.truncatedByDepth === true || cf?.truncatedByDepth === true

            const rawProducers = produced === 'never' ? [] : (pf?.sites.map(entry => entry.occurrence) ?? [])
            const rawReaders = consumed === 'never' ? [] : (cf?.readers.values() ?? [])
            const rawChecks = !hasExistenceCheck ? [] : (cf?.existenceChecks.values() ?? [])

            const nodeHasProducedPartial = pf != null && (pf.analysisLimited || pf.unresolved.size > 0)
            const nodeHasConsumedPartial = cf?.hasUnresolved === true

            const nodeStatus =
                nodeHasProducedPartial || nodeHasConsumedPartial || childRes.anyPartial
                    ? 'partial'
                    : 'complete'
            if (nodeStatus === 'partial') {
                anyPartial = true
            }

            Object.defineProperty(record, k, {
                value: {
                    produced,
                    consumed,
                    hasExistenceCheck,
                    status: nodeStatus,
                    ...(nodeTruncated ? { truncatedByDepth: true } : {}),
                    ...partitionShapeSites(siteMode, rawProducers, rawReaders, rawChecks),
                    children: hidden ? {} : childRes.record
                },
                enumerable: true,
                writable: true,
                configurable: true
            })
        }
        return { record, anyPartial }
    }

    const assembled = mergeShapeNodes(producedTree.fields, consumedTree)

    const coverage = FieldCoverage.shape(
        { failedFiles, skippedFiles, workspaceDiscoveryIncomplete, missingReleaseEnv },
        candidates,
        {
            producedLimit: materializationBudget.exhausted || producedTree.analysisLimited || subtreeLimit,
            consumedLimit: consumedVisitCount > MAX_SHAPE_VISITS,
            fieldLimit: hitFieldCap,
            unspecializedHelper: unspecializedLocalHelperScopes.has(selected.scopeKey)
        }
    )
    return {
        ...fieldAnalysis(built, selected, producedTree.origins, candidates, coverage),
        maxDepth,
        siteMode,
        truncatedByDepth: responseTruncated || producedTree.truncatedByDepth || consumedTruncatedByDepth,
        fields: assembled.record
    }
}
