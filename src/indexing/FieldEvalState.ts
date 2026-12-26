// Copyright 2026 The MathWorks, Inc.

import { CancellationToken, Position } from 'vscode-languageserver'
import Logger from '../logging/Logger'
import { SymbolSourceRecord } from './CommittedSource'
import { FieldCandidates } from './FieldCandidates'
import { FieldCoverageResult, WorkspaceCoverage } from './FieldCoverage'
import { FieldCallAnalysis } from './FieldCallAnalysis'
import {
    BoundScopeFieldIR,
    collectVarMentionsInStmts,
    collectWrittenVarsInStmts,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    findSafeLoopKeyAlias,
    isTrackableLocalVar,
    KeyLiteralItem,
    parseStaticRowStringArrayLiterals,
    SuffixVarMentionIndex
} from './FieldPathExtractor'
import { FieldBlockExecutionResult, LogicalOutcome } from './FieldControlFlow'
import {
    analyzeForLoopIteration,
    executeFieldLoop,
    isEmptyNumericLiteralExpr,
    LoopExecutionResult,
    LoopKeySubstitution
} from './FieldLoopExecution'
import { ClassNameResolutionDeps, resolveStaticReceiverClass } from './StaticReceiverTypeResolver'
import { ScopedVisitContext } from './MatlabSourceRecovery'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    UnsupportedFieldAnalysis,
    FieldAnalysis,
    StructShapeSiteMode,
    FieldPathEngineDependencies,
    VersionId,
    VersionSet,
    PathScope,
    RecordedAccessVisit,
    RecordedAccess,
    RecordedCursorSite,
    RecordedStructCursorSite,
    UnlinkedAccessRecord,
    MAX_SCOPE_UNROLL_STEPS,
    MAX_WORKSPACE_UNROLL_STEPS,
    MAX_SCOPE_LOOP_ITERS,
    pathToKey,
    isPathPrefix,
    unionSets,
    setsEqual,
    VersionGraph,
    RecordedFieldCursor,
    makeUnsupportedResult
} from './FieldVersionGraph'

// ============================================================================
// Workspace Field-Path Analyzer
// ============================================================================

export type EmptyNumericState = 'exact' | 'absent'

/** Owns field-version bindings separately from definite assignment, empty-numeric, and unmodeled-loop facts using copy-on-write maps. */
export class FieldVarEnv {
    private versions: Map<string, VersionSet>
    private assigned: Set<string>
    private emptyNumeric: Map<string, EmptyNumericState>
    private unmodeledLoopInputs: Map<string, VersionSet>
    private nonConvertibleNumeric: Set<string>
    private versionsShared: boolean
    private assignedShared: boolean
    private emptyNumericShared: boolean
    private unmodeledLoopInputsShared: boolean
    private nonConvertibleNumericShared: boolean

    private constructor (
        versions: Map<string, VersionSet>,
        assigned: Set<string>,
        emptyNumeric: Map<string, EmptyNumericState>,
        unmodeledLoopInputs: Map<string, VersionSet>,
        nonConvertibleNumeric: Set<string>,
        versionsShared = false,
        assignedShared = false,
        emptyNumericShared = false,
        unmodeledLoopInputsShared = false,
        nonConvertibleNumericShared = false
    ) {
        this.versions = versions
        this.assigned = assigned
        this.emptyNumeric = emptyNumeric
        this.unmodeledLoopInputs = unmodeledLoopInputs
        this.nonConvertibleNumeric = nonConvertibleNumeric
        this.versionsShared = versionsShared
        this.assignedShared = assignedShared
        this.emptyNumericShared = emptyNumericShared
        this.unmodeledLoopInputsShared = unmodeledLoopInputsShared
        this.nonConvertibleNumericShared = nonConvertibleNumericShared
    }

    static empty (): FieldVarEnv {
        return new FieldVarEnv(new Map(), new Set(), new Map(), new Map(), new Set())
    }

    static fromParts (
        versions: Map<string, VersionSet>,
        assigned: Set<string>,
        emptyNumeric: Map<string, EmptyNumericState> = new Map(),
        unmodeledLoopInputs: Map<string, VersionSet> = new Map(),
        nonConvertibleNumeric: Set<string> = new Set()
    ): FieldVarEnv {
        return new FieldVarEnv(versions, assigned, emptyNumeric, unmodeledLoopInputs, nonConvertibleNumeric)
    }

    clone (): FieldVarEnv {
        this.versionsShared = true
        this.assignedShared = true
        this.emptyNumericShared = true
        this.unmodeledLoopInputsShared = true
        this.nonConvertibleNumericShared = true
        return new FieldVarEnv(
            this.versions,
            this.assigned,
            this.emptyNumeric,
            this.unmodeledLoopInputs,
            this.nonConvertibleNumeric,
            true,
            true,
            true,
            true,
            true
        )
    }

    private ensureOwnVersions (): Map<string, VersionSet> {
        if (this.versionsShared) {
            this.versions = new Map(this.versions)
            this.versionsShared = false
        }
        return this.versions
    }

    private ensureOwnAssigned (): Set<string> {
        if (this.assignedShared) {
            this.assigned = new Set(this.assigned)
            this.assignedShared = false
        }
        return this.assigned
    }

    private ensureOwnEmptyNumeric (): Map<string, EmptyNumericState> {
        if (this.emptyNumericShared) {
            this.emptyNumeric = new Map(this.emptyNumeric)
            this.emptyNumericShared = false
        }
        return this.emptyNumeric
    }

    private ensureOwnUnmodeledLoopInputs (): Map<string, VersionSet> {
        if (this.unmodeledLoopInputsShared) {
            this.unmodeledLoopInputs = new Map(this.unmodeledLoopInputs)
            this.unmodeledLoopInputsShared = false
        }
        return this.unmodeledLoopInputs
    }

    private ensureOwnNonConvertibleNumeric (): Set<string> {
        if (this.nonConvertibleNumericShared) {
            this.nonConvertibleNumeric = new Set(this.nonConvertibleNumeric)
            this.nonConvertibleNumericShared = false
        }
        return this.nonConvertibleNumeric
    }

    getVersions (name: string): VersionSet | undefined {
        return this.versions.get(name)
    }

    hasVersions (name: string): boolean {
        return this.versions.has(name)
    }

    getEmptyNumeric (name: string): EmptyNumericState | undefined {
        return this.emptyNumeric.get(name)
    }

    emptyNumericKeys (): IterableIterator<string> {
        return this.emptyNumeric.keys()
    }

    deleteEmptyNumeric (name: string): void {
        if (this.emptyNumeric.has(name)) {
            this.ensureOwnEmptyNumeric().delete(name)
        }
    }

    getUnmodeledLoopInputs (name: string): VersionSet | undefined {
        return this.unmodeledLoopInputs.get(name)
    }

    unmodeledLoopInputKeys (): IterableIterator<string> {
        return this.unmodeledLoopInputs.keys()
    }

    deleteUnmodeledLoopInputs (name: string): void {
        if (this.unmodeledLoopInputs.has(name)) {
            this.ensureOwnUnmodeledLoopInputs().delete(name)
        }
    }

    isNonConvertibleNumeric (name: string): boolean {
        return this.nonConvertibleNumeric.has(name)
    }

    nonConvertibleNumericCount (): number {
        return this.nonConvertibleNumeric.size
    }

    nonConvertibleNumericNames (): ReadonlySet<string> {
        return this.nonConvertibleNumeric
    }

    deleteNonConvertibleNumeric (name: string): void {
        if (this.nonConvertibleNumeric.has(name)) {
            this.ensureOwnNonConvertibleNumeric().delete(name)
        }
    }

    isDefinitelyAssigned (name: string): boolean {
        return this.assigned.has(name)
    }

    hasBinding (name: string): boolean {
        return this.versions.has(name) || this.assigned.has(name)
    }

    versionKeys (): IterableIterator<string> {
        return this.versions.keys()
    }

    versionEntries (): IterableIterator<[string, VersionSet]> {
        return this.versions.entries()
    }

    assignedCount (): number {
        return this.assigned.size
    }

    assignedNames (): ReadonlySet<string> {
        return this.assigned
    }

    /** Records a definite variable value, clearing struct versions when the value is non-struct. */
    assign (
        name: string,
        versions: VersionSet | null,
        emptyState?: EmptyNumericState,
        unmodeledInputs?: VersionSet,
        nonConvertibleNumeric = false
    ): void {
        if (!this.assigned.has(name)) {
            this.ensureOwnAssigned().add(name)
        }
        if (versions != null && versions.size > 0) {
            this.ensureOwnVersions().set(name, versions)
        } else if (this.versions.has(name)) {
            this.ensureOwnVersions().delete(name)
        }
        if (emptyState != null) {
            this.ensureOwnEmptyNumeric().set(name, emptyState)
        } else if (this.emptyNumeric.has(name)) {
            this.ensureOwnEmptyNumeric().delete(name)
        }
        if (unmodeledInputs != null && unmodeledInputs.size > 0) {
            this.ensureOwnUnmodeledLoopInputs().set(name, unmodeledInputs)
        } else if (this.unmodeledLoopInputs.has(name)) {
            this.ensureOwnUnmodeledLoopInputs().delete(name)
        }
        const keepNonConvertible = nonConvertibleNumeric &&
            (versions == null || versions.size === 0) &&
            emptyState == null &&
            (unmodeledInputs == null || unmodeledInputs.size === 0)
        if (keepNonConvertible) {
            if (!this.nonConvertibleNumeric.has(name)) {
                this.ensureOwnNonConvertibleNumeric().add(name)
            }
        } else if (this.nonConvertibleNumeric.has(name)) {
            this.ensureOwnNonConvertibleNumeric().delete(name)
        }
    }

    /** Sets field versions for an existing dynamic mutation result without changing assignment status. */
    replaceVersions (name: string, versions: VersionSet): void {
        this.ensureOwnVersions().set(name, versions)
        this.deleteEmptyNumeric(name)
        this.deleteUnmodeledLoopInputs(name)
        this.deleteNonConvertibleNumeric(name)
    }

    /** Removes both assignment knowledge and struct versions (explicit clear or shadowing). */
    clear (name: string): void {
        if (this.versions.has(name)) {
            this.ensureOwnVersions().delete(name)
        }
        if (this.assigned.has(name)) {
            this.ensureOwnAssigned().delete(name)
        }
        this.deleteEmptyNumeric(name)
        this.deleteUnmodeledLoopInputs(name)
        this.deleteNonConvertibleNumeric(name)
    }

    /** Discards definite assignment facts when workspace-wide mutation may remove locals. */
    clearAllAssigned (): void {
        if (this.assigned.size > 0) {
            this.assigned = new Set()
            this.assignedShared = false
        }
        if (this.emptyNumeric.size > 0) {
            this.emptyNumeric = new Map()
            this.emptyNumericShared = false
        }
        if (this.unmodeledLoopInputs.size > 0) {
            this.unmodeledLoopInputs = new Map()
            this.unmodeledLoopInputsShared = false
        }
        if (this.nonConvertibleNumeric.size > 0) {
            this.nonConvertibleNumeric = new Set()
            this.nonConvertibleNumericShared = false
        }
    }

    /** Records an unknown loop variable binding on an unmodeled serial `for` exit. */
    clearLoopVar (name: string): void {
        this.assign(name, null)
    }

    /** Records a proven empty numeric loop variable binding on a zero-visit serial `for` exit. */
    bindEmptyLoopVar (name: string): void {
        this.assign(name, null, 'exact')
    }

    /** Records the header versions that fed an unmodeled serial `for` loop element. */
    bindUnmodeledLoopVar (name: string, inputs: VersionSet): void {
        this.assign(name, null, undefined, inputs)
    }

    /** Binds a caught exception object without inheriting any prior struct value. */
    bindCatchVar (name: string): void {
        this.assign(name, null)
    }
}

function proveExactScalarStructNode (graph: VersionGraph, rootId: VersionId, proven: Set<VersionId>): boolean {
    const visiting = new Set<VersionId>()
    const stack: Array<{ readonly id: VersionId, readonly leaving: boolean }> = [{ id: rootId, leaving: false }]
    for (let frame = stack.pop(); frame != null; frame = stack.pop()) {
        const { id, leaving } = frame
        if (leaving) {
            visiting.delete(id)
            proven.add(id)
            continue
        }
        if (proven.has(id)) {
            continue
        }
        if (visiting.has(id) || (graph.nodeTaints.get(id)?.length ?? 0) > 0) {
            return false
        }
        const node = graph.nodes.get(id)
        if (node == null) {
            return false
        }
        switch (node.kind) {
            case 'struct_literal':
                if (node.shape !== 'scalar') {
                    return false
                }
                proven.add(id)
                break
            case 'copy':
                if (node.nonScalarReplica === true || node.from.size === 0) {
                    return false
                }
                visiting.add(id)
                stack.push({ id, leaving: true })
                for (const parentId of node.from) {
                    stack.push({ id: parentId, leaving: false })
                }
                break
            case 'branch_join':
                if (node.hasAbsentBranch === true || node.unmodeledAlternative === true || node.branches.length === 0) {
                    return false
                }
                visiting.add(id)
                stack.push({ id, leaving: true })
                for (const branch of node.branches) {
                    if (branch.size === 0) {
                        return false
                    }
                    for (const parentId of branch) {
                        stack.push({ id: parentId, leaving: false })
                    }
                }
                break
            case 'write':
                // Only ordinary dotted writes preserve scalarity of an already-proven scalar struct.
                if (
                    node.nonScalarReplica === true ||
                    (node.occurrence.syntaxKind !== 'dotted_write' && node.occurrence.syntaxKind !== 'helper_write') ||
                    node.prev.size === 0
                ) {
                    return false
                }
                visiting.add(id)
                stack.push({ id, leaving: true })
                for (const parentId of node.prev) {
                    stack.push({ id: parentId, leaving: false })
                }
                break
            default:
                return false
        }
    }
    return proven.has(rootId)
}

function resolveExactScalarStructValue (graph: VersionGraph, versions: VersionSet): VersionSet | null {
    if (versions.size === 0) {
        return null
    }
    const proven = new Set<VersionId>()
    for (const id of versions) {
        if (!proveExactScalarStructNode(graph, id, proven)) {
            return null
        }
    }
    return versions
}

function containsAbsentBranch (graph: VersionGraph, versions: VersionSet): boolean {
    const absentMemo = new Map<VersionId, boolean>()
    for (const id of versions) {
        if (containsAbsentBranchMemo(graph, id, absentMemo)) {
            return true
        }
    }
    return false
}

function containsAbsentBranchMemo (
    graph: VersionGraph,
    startId: VersionId,
    absentMemo: Map<VersionId, boolean>
): boolean {
    const cached = absentMemo.get(startId)
    if (cached != null) {
        return cached
    }
    const seen = new Set<VersionId>()
    const parentOf = new Map<VersionId, VersionId | null>()
    const stack: VersionId[] = [startId]
    parentOf.set(startId, null)

    const markWitnessPathTrue = (leafId: VersionId): void => {
        let cur: VersionId | null | undefined = leafId
        while (cur != null) {
            absentMemo.set(cur, true)
            cur = parentOf.get(cur)
        }
    }

    for (let id = stack.pop(); id != null; id = stack.pop()) {
        const memoVal = absentMemo.get(id)
        if (memoVal === true) {
            markWitnessPathTrue(id)
            return true
        }
        if (memoVal === false || seen.has(id)) {
            continue
        }
        seen.add(id)
        const node = graph.nodes.get(id)
        if (node == null) {
            continue
        }
        if (node.kind === 'copy') {
            for (const parentId of node.from) {
                if (!seen.has(parentId) && !parentOf.has(parentId)) {
                    parentOf.set(parentId, id)
                }
                stack.push(parentId)
            }
        } else if (node.kind === 'write') {
            for (const parentId of node.prev) {
                if (!seen.has(parentId) && !parentOf.has(parentId)) {
                    parentOf.set(parentId, id)
                }
                stack.push(parentId)
            }
        } else if (node.kind === 'branch_join') {
            if (node.hasAbsentBranch === true) {
                markWitnessPathTrue(id)
                return true
            }
            for (const branch of node.branches) {
                for (const parentId of branch) {
                    if (!seen.has(parentId) && !parentOf.has(parentId)) {
                        parentOf.set(parentId, id)
                    }
                    stack.push(parentId)
                }
            }
        }
    }
    for (const visitedId of seen) {
        absentMemo.set(visitedId, false)
    }
    return false
}

function collectNonAbsentScalarBranches (
    graph: VersionGraph,
    versions: VersionSet,
    visiting: Set<VersionId>,
    okIds: Set<VersionId>,
    proven: Set<VersionId>,
    out: VersionSet[]
): boolean {
    if (versions.size === 0) {
        return false
    }
    const absentMemo = new Map<VersionId, boolean>()
    const outIds = new Set<VersionId>()
    const pushUniqueId = (id: VersionId): void => {
        if (!outIds.has(id)) {
            outIds.add(id)
            out.push(new Set([id]))
        }
    }

    interface BranchFrame {
        readonly id: VersionId | null
        readonly childSets: readonly VersionSet[]
        setIdx: number
        iter: Iterator<VersionId> | null
    }

    const frames: BranchFrame[] = [{ id: null, childSets: [versions], setIdx: 0, iter: null }]
    while (frames.length > 0) {
        const frame = frames[frames.length - 1]
        if (frame.iter == null) {
            if (frame.setIdx >= frame.childSets.length) {
                frames.pop()
                if (frame.id != null) {
                    visiting.delete(frame.id)
                    okIds.add(frame.id)
                }
                continue
            }
            const nextSet = frame.childSets[frame.setIdx]
            if (nextSet.size === 0) {
                visiting.clear()
                return false
            }
            frame.iter = nextSet.values()
        }

        const step = frame.iter.next()
        if (step.done === true) {
            frame.iter = null
            frame.setIdx += 1
            continue
        }

        const id = step.value
        if (okIds.has(id)) {
            continue
        }
        if (visiting.has(id) || (graph.nodeTaints.get(id)?.length ?? 0) > 0) {
            visiting.clear()
            return false
        }
        // Keep complete subgraphs intact so shape walks starting at a copy node retain the edge.
        if (!containsAbsentBranchMemo(graph, id, absentMemo)) {
            if (!proveExactScalarStructNode(graph, id, proven)) {
                visiting.clear()
                return false
            }
            okIds.add(id)
            pushUniqueId(id)
            continue
        }
        const node = graph.nodes.get(id)
        if (node == null) {
            visiting.clear()
            return false
        }
        switch (node.kind) {
            case 'copy':
                visiting.add(id)
                frames.push({ id, childSets: [node.from], setIdx: 0, iter: null })
                break
            case 'branch_join':
                if (node.branches.length === 0) {
                    visiting.clear()
                    return false
                }
                visiting.add(id)
                frames.push({ id, childSets: node.branches, setIdx: 0, iter: null })
                break
            default:
                visiting.clear()
                return false
        }
    }
    return out.length > 0
}

function resolveScalarStructWithoutAbsent (graph: VersionGraph, versions: VersionSet): VersionSet | null {
    const branches: VersionSet[] = []
    if (!collectNonAbsentScalarBranches(graph, versions, new Set(), new Set(), new Set(), branches)) {
        return null
    }
    if (branches.length === 1) {
        return branches[0]
    }
    const joinId = graph.addNode({
        kind: 'branch_join',
        id: graph.allocId('join'),
        branches
    })
    return new Set([joinId])
}

export function joinEnvs (envs: readonly FieldVarEnv[], graph: VersionGraph): FieldVarEnv {
    if (envs.length === 0) {
        return FieldVarEnv.empty()
    }
    if (envs.length === 1) {
        return envs[0].clone()
    }
    const joinedAssigned = new Set<string>(envs[0].assignedNames())
    for (let i = 1; i < envs.length; i++) {
        for (const name of joinedAssigned) {
            if (!envs[i].isDefinitelyAssigned(name)) {
                joinedAssigned.delete(name)
            }
        }
    }
    const allVars = new Set<string>()
    for (const e of envs) {
        for (const k of e.versionKeys()) {
            allVars.add(k)
        }
        for (const k of e.emptyNumericKeys()) {
            allVars.add(k)
        }
    }
    const joinedVersions = new Map<string, VersionSet>()
    // A local can be unassigned on one path and primitive on every path
    // where a value exists. Keep the throw edge separate from its value.
    for (const e of envs) {
        for (const name of e.assignedNames()) {
            if (!joinedAssigned.has(name) && !allVars.has(name)) joinedVersions.set(name, new Set())
        }
    }
    const joinedEmptyNumeric = new Map<string, EmptyNumericState>()
    for (const v of allVars) {
        // Fast path: if every incoming env carries the exact same non-empty VersionSet and empty state,
        // reuse it directly instead of allocating a fresh duplicate branch_join node!
        const firstVs = envs[0].getVersions(v)
        const firstEmp = envs[0].getEmptyNumeric(v)
        if (
            firstVs != null &&
            firstVs.size > 0 &&
            envs.every(e => {
                const cur = e.getVersions(v)
                return cur != null && setsEqual(cur, firstVs) && e.getEmptyNumeric(v) === firstEmp
            })
        ) {
            joinedVersions.set(v, firstVs)
            if (firstEmp != null) {
                joinedEmptyNumeric.set(v, firstEmp)
            }
            continue
        }

        const distinctBranches: VersionSet[] = []
        let hasAbsentBranch = false
        let anyBranchHasAbsent = false
        let allAbsentAreEmpty = true
        let allExactEmpty = true
        let hasAnyExactEmpty = false

        const addBranchSet = (bSet: VersionSet): void => {
            if (bSet.size === 0) {
                hasAbsentBranch = true
                anyBranchHasAbsent = true
                return
            }
            // Retain nested branch_join nodes directly so intermediate join identity and node-local
            // taints (try_catch_ambiguous, loop_carried_taint) are never bypassed or discarded;
            // convergence signatures normalize nested joins read-only instead.
            if (!distinctBranches.some(b => setsEqual(b, bSet))) {
                distinctBranches.push(bSet)
            }
        }

        for (const e of envs) {
            const vs = e.getVersions(v)
            const emp = e.getEmptyNumeric(v)
            if (vs == null || vs.size === 0) {
                hasAbsentBranch = true
                anyBranchHasAbsent = true
                if (emp === 'exact') {
                    hasAnyExactEmpty = true
                } else {
                    allExactEmpty = false
                    allAbsentAreEmpty = false
                }
            } else {
                allExactEmpty = false
                if (containsAbsentBranch(graph, vs)) {
                    anyBranchHasAbsent = true
                    if (emp !== 'absent') {
                        allAbsentAreEmpty = false
                    }
                }
                addBranchSet(vs)
            }
        }
        if (distinctBranches.length === 1 && !hasAbsentBranch) {
            joinedVersions.set(v, distinctBranches[0])
            if (anyBranchHasAbsent && allAbsentAreEmpty) {
                joinedEmptyNumeric.set(v, 'absent')
            }
        } else if (distinctBranches.length > 0) {
            const joinId = graph.addNode({
                kind: 'branch_join',
                id: graph.allocId('join'),
                branches: distinctBranches,
                hasAbsentBranch: hasAbsentBranch || undefined,
                unmodeledAlternative: (hasAbsentBranch && envs.some(e => e.getUnmodeledLoopInputs(v) != null)) || undefined
            })
            joinedVersions.set(v, new Set([joinId]))
            if (anyBranchHasAbsent && allAbsentAreEmpty) {
                joinedEmptyNumeric.set(v, 'absent')
            }
        } else if (allExactEmpty && hasAnyExactEmpty) {
            joinedEmptyNumeric.set(v, 'exact')
        } else if (envs.some(e => e.getVersions(v)?.size === 0)) {
            joinedVersions.set(v, new Set())
        }
    }
    const joinedUnmodeledLoopInputs = new Map<string, VersionSet>()
    const unmodeledVars = new Set<string>()
    for (const e of envs) {
        for (const k of e.unmodeledLoopInputKeys()) {
            unmodeledVars.add(k)
        }
    }
    for (const v of unmodeledVars) {
        let merged: Set<VersionId> | null = null
        for (const e of envs) {
            const inputs = e.getUnmodeledLoopInputs(v)
            if (inputs != null && inputs.size > 0) {
                if (merged == null) {
                    merged = new Set(inputs)
                } else {
                    for (const id of inputs) {
                        merged.add(id)
                    }
                }
            }
        }
        if (merged != null && merged.size > 0) {
            joinedUnmodeledLoopInputs.set(v, merged)
        }
    }
    const joinedNonConvertibleNumeric = new Set<string>(envs[0].nonConvertibleNumericNames())
    for (let i = 1; i < envs.length; i++) {
        for (const name of joinedNonConvertibleNumeric) {
            if (!envs[i].isNonConvertibleNumeric(name)) {
                joinedNonConvertibleNumeric.delete(name)
            }
        }
    }
    return FieldVarEnv.fromParts(
        joinedVersions,
        joinedAssigned,
        joinedEmptyNumeric,
        joinedUnmodeledLoopInputs,
        joinedNonConvertibleNumeric
    )
}

export interface ScopeLoopRuntime {
    readonly mandatoryThrow: Error
    readonly iterGraph: VersionGraph
    readonly fieldCalls: FieldCallAnalysis
    readonly evalExpr: (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv) => VersionSet
    readonly evalEmptyNumericKind: (expr: FieldExpr, curEnv: FieldVarEnv) => EmptyNumericState | undefined
    readonly evalLogicalExpr: (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv) => LogicalOutcome
    readonly execStmts: (
        stmts: readonly FieldStmt[],
        startEnv: FieldVarEnv,
        conditional: boolean,
        captureThrowPoints: boolean
    ) => FieldBlockExecutionResult<FieldVarEnv>
    readonly computeEnvVarSig: (vs: VersionSet | undefined) => { readonly sig: string, readonly truncated: boolean }
    readonly hasWorkspaceUnrollBudget: () => boolean
    readonly consumeWorkspaceUnrollStep: () => void
}

/** Owns per-invocation key substitutions, handler destinations, loop counters, and loop runner wiring. */
export class ScopeExecutionState {
    private static readonly MAX_LOOP_ITERS = 4
    activeKeySubst: ReadonlyMap<string, KeyLiteralItem> | null
    activeLambdaParams: ReadonlySet<string> = new Set()
    readonly scalarCounters = new Set<string>()
    activeEnforcingIsfields: ReadonlySet<FieldExpr> | null = null
    activeEnforcedVisits: RecordedAccessVisit[] | null = null
    activeThrowEnvs: FieldVarEnv[] | null = null
    readonly specializedKeyParamNames: Set<string>
    private readonly keyListParamNames: ReadonlySet<string>
    private readonly outputParamSet: ReadonlySet<string>
    private readonly suffixMentionIndexes = new Map<readonly FieldStmt[], SuffixVarMentionIndex>()
    private scopeUnrollSteps = 0
    private scopeLoopIters = 0

    constructor (
        private readonly sc: BoundScopeFieldIR,
        initialKeySubst: ReadonlyMap<string, KeyLiteralItem> | null,
        private readonly keyListSubst: ReadonlyMap<string, readonly KeyLiteralItem[]> | null,
        private readonly isUnspecializedLocalHelper: boolean
    ) {
        this.activeKeySubst = initialKeySubst
        this.specializedKeyParamNames = new Set<string>(
            isUnspecializedLocalHelper
                ? sc.keyParamIndices
                    .map(idx => sc.inputParams[idx])
                    .filter((n): n is string => n != null)
                : []
        )
        this.outputParamSet = new Set(sc.outputParams.filter((name): name is string => name != null))
        this.keyListParamNames = new Set(
            sc.keyListParamIndices
                .map(index => sc.inputParams[index])
                .filter((name): name is string => name != null)
        )
    }

    hasLaterMention (stmts: readonly FieldStmt[], statementIndex: number, name: string): boolean {
        let index = this.suffixMentionIndexes.get(stmts)
        if (index == null) {
            index = new SuffixVarMentionIndex(stmts)
            this.suffixMentionIndexes.set(stmts, index)
        }
        return index.hasAfter(statementIndex, name)
    }

    resolveSafeLoopKeyAlias (
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        body: readonly FieldStmt[],
        loopVar: string,
        fieldCalls: FieldCallAnalysis
    ): { readonly aliasVar: string, readonly assignStmtIdx: number, readonly builtinName: 'char' | 'string' } | null {
        const alias = findSafeLoopKeyAlias(body, loopVar, {
            shadowedBuiltins: this.sc.shadowedBuiltins,
            hasWildcardImport: this.sc.hasWildcardImport,
            nestedMutatedVars: this.sc.nestedMutatedVars,
            persistentVars: this.sc.persistentVars,
            globalVars: this.sc.globalVars,
            outputParams: this.sc.outputParams
        })
        if (
            alias == null ||
            this.hasLaterMention(stmts, stmtIdx, alias.aliasVar) ||
            fieldCalls.isBuiltinShadowedInWorkspace(this.sc, alias.builtinName)
        ) {
            return null
        }
        return alias
    }

    withThrowEnvs<R> (throwEnvs: FieldVarEnv[] | null, fn: () => R): R {
        const prev = this.activeThrowEnvs
        this.activeThrowEnvs = throwEnvs
        try {
            return fn()
        } finally {
            this.activeThrowEnvs = prev
        }
    }

    withLambdaParams<R> (params: readonly string[], fn: () => R): R {
        const prevLambdaParams = this.activeLambdaParams
        if (params.length > 0) {
            const nextLambdaParams = new Set(prevLambdaParams)
            for (const p of params) {
                nextLambdaParams.add(p)
            }
            this.activeLambdaParams = nextLambdaParams
        }
        try {
            return this.withThrowEnvs(null, fn)
        } finally {
            this.activeLambdaParams = prevLambdaParams
        }
    }

    withEnforcingIsfields<R> (
        enforcingNodes: ReadonlySet<FieldExpr> | null,
        visits: RecordedAccessVisit[] | null,
        fn: () => R
    ): R {
        const prevEnforcing = this.activeEnforcingIsfields
        const prevVisits = this.activeEnforcedVisits
        this.activeEnforcingIsfields = enforcingNodes != null && enforcingNodes.size > 0 ? enforcingNodes : null
        this.activeEnforcedVisits = visits
        try {
            return fn()
        } finally {
            this.activeEnforcingIsfields = prevEnforcing
            this.activeEnforcedVisits = prevVisits
        }
    }

    private buildKeySubstitution (
        stmt: Extract<FieldStmt, { kind: 'loop' }>,
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        staticKeys: readonly KeyLiteralItem[] | null,
        fieldCalls: FieldCallAnalysis
    ): LoopKeySubstitution | null {
        if (staticKeys == null || staticKeys.length < 1 || stmt.loopVar == null) {
            return null
        }
        const bodyWritten = new Set<string>()
        collectWrittenVarsInStmts(stmt.body, bodyWritten)
        if (
            bodyWritten.has(stmt.loopVar) ||
            !isTrackableLocalVar(this.sc, stmt.loopVar) ||
            this.outputParamSet.has(stmt.loopVar)
        ) {
            return null
        }
        const safeAlias = this.resolveSafeLoopKeyAlias(stmts, stmtIdx, stmt.body, stmt.loopVar, fieldCalls)
        return {
            keys: staticKeys,
            safeAliasVars: safeAlias != null ? [safeAlias.aliasVar] : [],
            withKeySubst: (keyItem, fn) => {
                const iterMap = new Map<string, KeyLiteralItem>(this.activeKeySubst ?? [])
                if (stmt.loopVar != null) {
                    iterMap.set(stmt.loopVar, keyItem)
                }
                if (safeAlias != null) {
                    iterMap.set(safeAlias.aliasVar, keyItem)
                }
                const prevKeySubst = this.activeKeySubst
                this.activeKeySubst = iterMap
                try {
                    return fn()
                } finally {
                    this.activeKeySubst = prevKeySubst
                }
            }
        }
    }

    private withUnspecializedLoopVars<R> (
        stmt: Extract<FieldStmt, { kind: 'loop' }>,
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        fieldCalls: FieldCallAnalysis,
        fn: () => R
    ): R {
        const tempSpecKeyVars: string[] = []
        if (
            this.isUnspecializedLocalHelper &&
            stmt.loopKind === 'for' &&
            stmt.isParfor !== true &&
            stmt.loopVar != null &&
            stmt.iterOrCondExpr?.kind === 'var' &&
            this.keyListParamNames.has(stmt.iterOrCondExpr.name)
        ) {
            if (!this.specializedKeyParamNames.has(stmt.loopVar)) {
                this.specializedKeyParamNames.add(stmt.loopVar)
                tempSpecKeyVars.push(stmt.loopVar)
            }
            const unspecAlias = this.resolveSafeLoopKeyAlias(stmts, stmtIdx, stmt.body, stmt.loopVar, fieldCalls)
            if (unspecAlias != null && !this.specializedKeyParamNames.has(unspecAlias.aliasVar)) {
                this.specializedKeyParamNames.add(unspecAlias.aliasVar)
                tempSpecKeyVars.push(unspecAlias.aliasVar)
            }
        }
        try {
            return fn()
        } finally {
            for (const tv of tempSpecKeyVars) {
                this.specializedKeyParamNames.delete(tv)
            }
        }
    }

    /** Track resets along each arm. A branch-local value need not exist on
     * every path, but each read must follow a reset on its own path. */
    private iterationLocals (stmt: Extract<FieldStmt, { kind: 'loop' }>, fieldCalls: FieldCallAnalysis): Set<string> {
        const locals = new Set<string>()
        if (stmt.loopKind !== 'for' || stmt.loopVar == null || this.sc.hasCallerWorkspaceMutation || fieldCalls.stmtsMayMutateOwnWorkspace(this.sc, stmt.body)) return locals
        const written = new Set<string>()
        collectWrittenVarsInStmts(stmt.body, written)
        const carried = new Set<string>()
        const visit = (body: readonly FieldStmt[], fresh: Set<string>): Set<string> => {
            for (const item of body) {
                const reads = new Set<string>()
                if (item.kind === 'branch') {
                    collectVarMentionsInStmts([{ ...item, branches: item.branches.map(b => ({ ...b, body: [] })) }], reads)
                } else if (item.kind === 'loop' && item.loopKind === 'for') {
                    collectVarMentionsInStmts([{ ...item, body: [] }], reads)
                } else collectVarMentionsInStmts([item], reads)
                const prior = [...reads].filter(v => (written.has(v) && !fresh.has(v)) || carried.has(v))
                for (const name of prior) carried.add(name)
                if (item.kind === 'branch') {
                    const arms = item.branches.map(b => visit(b.body, new Set(fresh)))
                    if (!item.hasElseOrOtherwise) arms.push(fresh)
                    fresh = new Set([...arms[0]].filter(v => arms.every(arm => arm.has(v))))
                    continue
                }
                if (item.kind === 'loop' && item.loopKind === 'for' && item.loopVar != null) {
                    const inner = visit(item.body, new Set([...fresh, item.loopVar]))
                    // The nested loop may execute zero times.
                    for (const v of fresh) if (!inner.has(v)) fresh.delete(v)
                    continue
                }
                if (item.kind !== 'assign' && item.kind !== 'multi_assign') {
                    const otherWrites = new Set<string>()
                    collectWrittenVarsInStmts([item], otherWrites)
                    for (const name of otherWrites) {
                        fresh.delete(name)
                        carried.add(name)
                    }
                    continue
                }
                for (const target of item.kind === 'assign' ? [item.lhs] : item.targets) {
                    const v = target.kind === 'var' ? target.name : 'rootName' in target ? target.rootName : undefined
                    if (v == null) continue
                    if (prior.length === 0 && !carried.has(v) && isTrackableLocalVar(this.sc, v) &&
                        (target.kind === 'var' || (target.kind === 'dotted' && fresh.has(v)))) {
                        fresh.add(v)
                        locals.add(v)
                    } else {
                        fresh.delete(v)
                        carried.add(v)
                    }
                }
            }
            return fresh
        }
        // Propagate carried dependencies transitively across statements (e.g. `y = x; x = s; s = next(s)`).
        const maxPasses = written.size + 2
        for (let pass = 0; pass < maxPasses; pass++) {
            const prevCarriedSize = carried.size
            locals.clear()
            visit(stmt.body, new Set([stmt.loopVar]))
            if (carried.size === prevCarriedSize) break
        }
        for (const v of carried) locals.delete(v)
        // A straight-line sweep can overwrite a member and then publish
        // a fresh cell. Reject a dependency on any prior iteration, including
        // one carried through an intermediate variable or a second write.
        const defined = new Set([stmt.loopVar])
        const independent = new Set<string>()
        const indexed = new Set<string>()
        for (const item of stmt.body) {
            if (item.kind !== 'assign') return locals
            const lhs = item.lhs
            const slot = lhs.kind === 'indexed' && lhs.indexKind === 'brace' && lhs.staticPrefix.length === 0 &&
                lhs.trailingStatic.length === 0 && !lhs.hasTrailingDynamic && lhs.indexExprs.length === 1 &&
                lhs.indexExprs[0].kind === 'var' && lhs.indexExprs[0].name === stmt.loopVar
            const member = lhs.kind === 'indexed' && lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 &&
                lhs.trailingStatic.length === 1 && !lhs.hasTrailingDynamic && lhs.indexExprs.length === 1 &&
                lhs.indexExprs[0].kind === 'var' && lhs.indexExprs[0].name === stmt.loopVar
            if (lhs.kind !== 'var' && lhs.kind !== 'dotted' && !slot && !member) return locals
            const name = lhs.kind === 'var' ? lhs.name : lhs.rootName
            if (!isTrackableLocalVar(this.sc, name) || (defined.has(name) && !(member && indexed.has(name)))) return locals
            if (member) indexed.add(name)
            const reads = new Set<string>()
            collectVarMentionsInStmts([{ kind: 'expr', expr: item.rhs, range: item.range }], reads)
            for (const v of reads) if ((written.has(v) && !defined.has(v)) || indexed.has(v)) return locals
            independent.add(name)
            defined.add(name)
        }
        for (const v of independent) locals.add(v)
        return locals
    }

    private loopWriteScope (stmt: Extract<FieldStmt, { kind: 'loop' }>, name: string): PathScope {
        let prefix: string[] | undefined
        for (const item of stmt.body) {
            const written = new Set<string>()
            collectWrittenVarsInStmts([item], written)
            if (!written.has(name)) continue
            if (item.kind !== 'assign' || item.lhs.kind !== 'dotted' || item.lhs.rootName !== name) return { kind: 'all' }
            const fields = item.lhs.path
            if (prefix == null) prefix = [...fields]
            else while (prefix.length > 0 && !isPathPrefix(prefix, fields)) prefix.pop()
        }
        return prefix != null && prefix.length > 0 ? { kind: 'subtree', path: prefix } : { kind: 'all' }
    }

    private hasLoopEnvChanged (
        prevEnv: FieldVarEnv,
        nextEnv: FieldVarEnv,
        computeEnvVarSig: ScopeLoopRuntime['computeEnvVarSig']
    ): { readonly changed: boolean, readonly hitDepthCap: boolean } {
        let envChanged = prevEnv.assignedCount() !== nextEnv.assignedCount()
        if (!envChanged) {
            for (const name of prevEnv.assignedNames()) {
                if (!nextEnv.isDefinitelyAssigned(name)) {
                    envChanged = true
                    break
                }
            }
        }
        if (!envChanged) {
            if (prevEnv.nonConvertibleNumericCount() !== nextEnv.nonConvertibleNumericCount()) {
                envChanged = true
            } else {
                for (const name of prevEnv.nonConvertibleNumericNames()) {
                    if (!nextEnv.isNonConvertibleNumeric(name)) {
                        envChanged = true
                        break
                    }
                }
            }
        }
        if (!envChanged) {
            const emptyVars = new Set<string>([...prevEnv.emptyNumericKeys(), ...nextEnv.emptyNumericKeys()])
            for (const name of emptyVars) {
                if (prevEnv.getEmptyNumeric(name) !== nextEnv.getEmptyNumeric(name)) {
                    envChanged = true
                    break
                }
            }
        }
        if (!envChanged) {
            const unmodeledVars = new Set<string>([...prevEnv.unmodeledLoopInputKeys(), ...nextEnv.unmodeledLoopInputKeys()])
            for (const name of unmodeledVars) {
                const prevIn = prevEnv.getUnmodeledLoopInputs(name)
                const nextIn = nextEnv.getUnmodeledLoopInputs(name)
                if (prevIn == null && nextIn == null) {
                    continue
                }
                if (prevIn == null || nextIn == null || !setsEqual(prevIn, nextIn)) {
                    envChanged = true
                    break
                }
            }
        }
        let hitDepthCap = false
        const allVars = new Set<string>([...prevEnv.versionKeys(), ...nextEnv.versionKeys()])
        for (const v of allVars) {
            const prevVs = prevEnv.getVersions(v)
            const nextVs = nextEnv.getVersions(v)
            const prevEmpty = prevVs == null || prevVs.size === 0
            const nextEmpty = nextVs == null || nextVs.size === 0
            if ((prevEmpty && nextEmpty) || (prevVs != null && nextVs != null && (prevVs === nextVs || setsEqual(prevVs, nextVs)))) {
                continue
            }
            const sPrev = computeEnvVarSig(prevVs)
            const sNext = computeEnvVarSig(nextVs)
            if (sNext.truncated) {
                hitDepthCap = true
            }
            if (sPrev.sig !== sNext.sig) {
                envChanged = true
            }
        }
        return { changed: envChanged, hitDepthCap }
    }

    executeLoop (
        stmt: Extract<FieldStmt, { kind: 'loop' }>,
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        entryEnv: FieldVarEnv,
        incomingConditional: boolean,
        captureThrowPoints: boolean,
        runtime: ScopeLoopRuntime
    ): LoopExecutionResult<FieldVarEnv> {
        const { iterGraph, fieldCalls } = runtime
        const loopFacts = analyzeForLoopIteration(
            stmt,
            varName => {
                const prev = stmts[stmtIdx - 1]
                if (prev?.kind === 'assign' && prev.lhs.kind === 'var' && prev.lhs.name === varName &&
                    isTrackableLocalVar(this.sc, varName) && !this.sc.hasSelfWorkspaceMutation && !this.sc.hasCallerWorkspaceMutation) {
                    return parseStaticRowStringArrayLiterals(prev.rhs)
                }
                return this.keyListSubst?.get(varName) ?? null
            }
        )
        const keySubstitution = this.buildKeySubstitution(stmt, stmts, stmtIdx, loopFacts.staticKeys, fieldCalls)
        return executeFieldLoop<FieldVarEnv, VersionSet>({
            statement: stmt,
            entryEnv,
            incomingConditional,
            captureThrowPoints,
            unroll: {
                facts: loopFacts,
                keySubstitution,
                canConsumeUnrollStep: () =>
                    this.scopeUnrollSteps < MAX_SCOPE_UNROLL_STEPS &&
                    runtime.hasWorkspaceUnrollBudget(),
                consumeUnrollStep: () => {
                    this.scopeUnrollSteps += 1
                    runtime.consumeWorkspaceUnrollStep()
                }
            },
            budgets: {
                canContinueLoopIter: () => this.scopeLoopIters < MAX_SCOPE_LOOP_ITERS,
                consumeLoopIter: () => {
                    this.scopeLoopIters += 1
                },
                maxIterations: ScopeExecutionState.MAX_LOOP_ITERS
            },
            ops: {
                cloneEnv: env => env.clone(),
                joinEnvs: envs => joinEnvs(envs, iterGraph),
                deleteVars: (targetEnv, vars) => {
                    for (const v of vars) {
                        targetEnv.clear(v)
                    }
                },
                clearLoopVar: (targetEnv, loopVar) => {
                    targetEnv.clearLoopVar(loopVar)
                },
                bindEmptyLoopVar: (targetEnv, loopVar) => {
                    if (isTrackableLocalVar(this.sc, loopVar)) {
                        targetEnv.bindEmptyLoopVar(loopVar)
                    } else {
                        targetEnv.clearLoopVar(loopVar)
                    }
                },
                bindUnmodeledLoopVar: (targetEnv, loopVar, input) => {
                    targetEnv.bindUnmodeledLoopVar(loopVar, input)
                },
                bindLoopVar: (targetEnv, loopVar, value) => {
                    const cpId = iterGraph.addNode({
                        kind: 'copy',
                        id: iterGraph.allocId('copy'),
                        from: value,
                        uri: this.sc.uri,
                        range: stmt.range
                    })
                    targetEnv.assign(loopVar, new Set([cpId]))
                },
                evaluateForHeader: (expr, conditional, targetEnv, facts) => {
                    const headerEmpty = runtime.evalEmptyNumericKind(expr, targetEnv)
                    let headerVs: VersionSet
                    try {
                        headerVs = runtime.evalExpr(expr, conditional, targetEnv)
                    } catch (error) {
                        if (error !== runtime.mandatoryThrow) {
                            throw error
                        }
                        return { kind: 'always_throws' }
                    }
                    // MATLAB iterates over columns. Bind each column of a rectangular cell literal
                    // to its exact 1-column cell node so struct slots and cell-ness are never discarded.
                    if (expr.kind === 'cell_literal') {
                        const layout = iterGraph.cellLayout(headerVs)
                        if (expr.dimensions != null && expr.dimensions.columns > 0 && layout != null &&
                            layout.columns === expr.dimensions.columns && layout.rows === expr.dimensions.rows) {
                            const columnValues: VersionSet[] = []
                            for (let c = 0; c < layout.columns; c++) {
                                const colSlots: VersionSet[] = []
                                for (let r = 0; r < layout.rows; r++) {
                                    colSlots.push(layout.slots[r * layout.columns + c] ?? new Set())
                                }
                                const colInput = unionSets(...colSlots)
                                const colNode = iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('column'),
                                    uri: this.sc.uri,
                                    range: expr.range,
                                    originClass: 'aggregate_element',
                                    inputVersions: colInput,
                                    reason: colInput.size > 0 ? 'Cell literal column.' : 'Primitive cell column.',
                                    cell: { rows: layout.rows, columns: 1, slots: colSlots }
                                })
                                columnValues.push(new Set([colNode]))
                            }
                            return { kind: 'exact', count: layout.columns, canThrow: false, columnValues, unmodeledInput: headerVs }
                        }
                        if (expr.dimensions != null && expr.dimensions.columns === 0) {
                            return { kind: 'known_empty', canThrow: false }
                        }
                        if (headerVs.size > 0) {
                            return { kind: 'unknown', canThrow: false, unmodeledInput: headerVs }
                        }
                    }
                    if (facts.count.kind === 'exact') {
                        if (facts.count.value === 0) {
                            return {
                                kind: 'known_empty',
                                canThrow: false,
                                emptyNumeric: isEmptyNumericLiteralExpr(expr) || (expr.kind === 'composite' && expr.integerRange != null)
                            }
                        }
                        if (headerVs.size > 0) {
                            if (facts.count.value === 1) {
                                const exactScalar = resolveExactScalarStructValue(iterGraph, headerVs)
                                if (exactScalar != null) {
                                    return { kind: 'exact', count: 1, canThrow: false, scalarValue: exactScalar }
                                }
                            }
                            return { kind: 'unknown', canThrow: false, unmodeledInput: headerVs }
                        }
                        return { kind: 'exact', count: facts.count.value, canThrow: false }
                    }
                    if (headerEmpty === 'exact') {
                        return { kind: 'known_empty', canThrow: false, emptyNumeric: true }
                    }
                    if (headerVs.size === 0) {
                        return { kind: 'unknown', canThrow: false }
                    }
                    const scalarValue = resolveExactScalarStructValue(iterGraph, headerVs)
                    if (scalarValue != null) {
                        return { kind: 'exact', count: 1, canThrow: false, scalarValue }
                    }
                    if (headerEmpty === 'absent') {
                        const nonAbsentScalar = resolveScalarStructWithoutAbsent(iterGraph, headerVs)
                        if (nonAbsentScalar != null) {
                            return { kind: 'maybe_scalar', canThrow: false, scalarValue: nonAbsentScalar }
                        }
                    }
                    return { kind: 'unknown', canThrow: false, unmodeledInput: headerVs }
                },
                evaluateControlExpr: (expr, conditional, targetEnv) =>
                    runtime.evalLogicalExpr(expr, conditional, targetEnv),
                execBody: (body, startEnv, conditional, capture) => {
                    const counter = stmt.loopVar
                    if (counter == null) return runtime.execStmts(body, startEnv, conditional, capture)
                    const original = this.scalarCounters.delete(counter)
                    const written = new Set<string>()
                    collectWrittenVarsInStmts(body, written)
                    const iter = stmt.iterOrCondExpr
                    if (isTrackableLocalVar(this.sc, counter) && iter != null && 'rawText' in iter && /^\s*1\s*:/.test(iter.rawText) && !written.has(counter)) {
                        this.scalarCounters.add(counter)
                    }
                    try {
                        return runtime.execStmts(body, startEnv, conditional, capture)
                    } finally {
                        if (original) this.scalarCounters.add(counter)
                        else this.scalarCounters.delete(counter)
                    }
                },
                hasEnvChanged: (prevEnv, nextEnv) =>
                    this.hasLoopEnvChanged(prevEnv, nextEnv, runtime.computeEnvVarSig),
                onUnrollBudgetExceeded: (preLoopEnv, exitEnvs) => {
                    const touchedVars = new Set<string>()
                    collectVarMentionsInStmts(stmt.body, touchedVars)
                    collectWrittenVarsInStmts(stmt.body, touchedVars)
                    const budgetReason = `Static loop unrolling exceeded aggregate budget (${MAX_SCOPE_UNROLL_STEPS} per scope / ${MAX_WORKSPACE_UNROLL_STEPS} per workspace pass); fell back to conservative loop analysis.`
                    for (const v of touchedVars) {
                        const sets: VersionSet[] = [preLoopEnv.getVersions(v) ?? new Set<VersionId>()]
                        for (const exitEnv of exitEnvs) {
                            sets.push(exitEnv.getVersions(v) ?? new Set<VersionId>())
                        }
                        const vs = unionSets(...sets)
                        if (vs.size > 0) {
                            iterGraph.addTaint(vs, {
                                uri: this.sc.uri,
                                range: stmt.range,
                                expression: v,
                                pathScope: { kind: 'all' },
                                kind: 'loop_carried_taint',
                                role: 'all',
                                reason: budgetReason
                            })
                        }
                    }
                },
                onNonConverged: (preLoopEnv, exitEnvs) => {
                    const local = this.iterationLocals(stmt, fieldCalls)
                    const allVars = new Set<string>(preLoopEnv.versionKeys())
                    for (const exitEnv of exitEnvs) {
                        for (const v of exitEnv.versionKeys()) allVars.add(v)
                    }
                    for (const v of allVars) {
                        if (local.has(v)) continue
                        const preVs = preLoopEnv.getVersions(v)
                        const preEmpty = preVs == null || preVs.size === 0
                        const toTaint = new Set<VersionId>()
                        let preRes: { readonly sig: string, readonly truncated: boolean } | null = null
                        let sawChange = false
                        for (const exitEnv of exitEnvs) {
                            const postVs = exitEnv.getVersions(v)
                            const postEmpty = postVs == null || postVs.size === 0
                            if (preEmpty && postEmpty) {
                                continue
                            }
                            if (postEmpty) {
                                sawChange = true
                                continue
                            }
                            if (!preEmpty && (preVs === postVs || setsEqual(preVs, postVs))) {
                                continue
                            }
                            if (preRes == null) {
                                preRes = runtime.computeEnvVarSig(preVs)
                            }
                            const postRes = runtime.computeEnvVarSig(postVs)
                            if (preRes.sig !== postRes.sig || preRes.truncated || postRes.truncated) {
                                sawChange = true
                                for (const id of postVs) toTaint.add(id)
                            }
                        }
                        if (sawChange) {
                            if (preVs != null) {
                                for (const id of preVs) toTaint.add(id)
                            }
                            // Taint all intermediate body-entry versions of any changed non-local variable too.
                            for (const exitEnv of exitEnvs) {
                                const interVs = exitEnv.getVersions(v)
                                if (interVs != null) {
                                    for (const id of interVs) toTaint.add(id)
                                }
                            }
                        }
                        if (toTaint.size > 0) {
                            iterGraph.addTaint(toTaint, {
                                uri: this.sc.uri,
                                range: stmt.range,
                                expression: v,
                                pathScope: this.loopWriteScope(stmt, v),
                                kind: 'loop_carried_taint',
                                role: 'all',
                                reason: `Loop-carried struct value "${v}" did not converge within ${ScopeExecutionState.MAX_LOOP_ITERS} iterations.`
                            })
                        }
                    }
                },
                withUnspecializedLoopVars: fn =>
                    this.withUnspecializedLoopVars(stmt, stmts, stmtIdx, fieldCalls, fn)
            }
        })
    }
}

export interface WorkspaceFieldSolveOptions extends WorkspaceCoverage {
    readonly eligibleKeys: ReadonlySet<string>
    readonly deps: FieldPathEngineDependencies
    readonly cancellationToken?: CancellationToken
    readonly eagerInstantiateNodeLimit?: number
    readonly maxWorkspaceGraphNodes?: number
}

export interface CachedWorkspaceFieldSolve {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly cursorsByFileKey: ReadonlyMap<string, {
        readonly usage: readonly RecordedCursorSite[]
        readonly shape: readonly RecordedStructCursorSite[]
    }>
    readonly cursorMapTruncated: boolean
    readonly hadResolverErrors: boolean
    readonly budgetExceededReason?: string
}

export interface FindFieldPathUsagesOptions extends WorkspaceFieldSolveOptions {
    readonly targetUri: string
    readonly position: Position
    readonly cachedSolve?: CachedWorkspaceFieldSolve
}

export interface DescribeStructShapeOptions extends FindFieldPathUsagesOptions {
    readonly maxDepth: number
    readonly siteMode: StructShapeSiteMode
}

const MAX_CACHED_WORKSPACE_CURSORS = 200_000

/**
 * Collects recorded field/struct cursors for a solver pass.
 *
 * When `dedup` is true (whole-workspace cache mode), entries sharing an exact cursor identity
 * merge their version sets in place so repeated helper specializations and unrolled loops never
 * inflate cursor storage or trigger spurious cache truncation.
 */
export class CursorCollector {
    private readonly list: RecordedFieldCursor[] = []
    private readonly usageByKey = new Map<string, { readonly site: RecordedCursorSite, readonly versions: Set<VersionId> }>()
    private readonly shapeByKey = new Map<string, { readonly site: RecordedStructCursorSite, readonly versions: Set<VersionId> }>()
    private readonly paramKeysByScopeAndVar = new Map<string, Set<string>>()
    private _truncated = false

    constructor (private readonly dedup: boolean) {}

    get truncated (): boolean {
        return this._truncated
    }

    push (item: RecordedFieldCursor): void {
        if (!this.dedup) {
            this.list.push(item)
            return
        }
        if ('path' in item) {
            const r = item.range
            const key = `${item.scopeKey}\0${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}\0${item.cursorKind}\0${item.rootVarName}\0${pathToKey(item.basePath ?? [])}\0${pathToKey(item.path)}\0${item.unsupportedReason ?? ''}`
            const existing = this.usageByKey.get(key)
            if (existing != null) {
                for (const v of item.versions) existing.versions.add(v)
                return
            }
            if (this.usageByKey.size + this.shapeByKey.size >= MAX_CACHED_WORKSPACE_CURSORS) {
                this._truncated = true
                return
            }
            const versions = new Set(item.versions)
            this.usageByKey.set(key, { site: { ...item, versions }, versions })
            return
        }
        const r = item.range
        const key = `${item.scopeKey}\0${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}\0${item.cursorKind}\0${item.rootVarName}\0${pathToKey(item.prefixPath)}\0${item.unsupportedReason ?? ''}`
        const effVersions = item.guardedValues ?? item.versions
        const existing = this.shapeByKey.get(key)
        if (existing != null) {
            for (const v of effVersions) existing.versions.add(v)
            return
        }
        if (this.usageByKey.size + this.shapeByKey.size >= MAX_CACHED_WORKSPACE_CURSORS) {
            this._truncated = true
            return
        }
        const versions = new Set(effVersions)
        const site: RecordedStructCursorSite = {
            range: item.range,
            rootVarName: item.rootVarName,
            prefixPath: item.prefixPath,
            enclosingScope: item.enclosingScope,
            scopeKey: item.scopeKey,
            cursorKind: item.cursorKind,
            versions,
            ...(item.unsupportedReason != null ? { unsupportedReason: item.unsupportedReason } : {})
        }
        this.shapeByKey.set(key, { site, versions })
        if (item.cursorKind === 'param') {
            const mapKey = `${item.scopeKey}\0${item.rootVarName}`
            let keys = this.paramKeysByScopeAndVar.get(mapKey)
            if (keys == null) {
                keys = new Set<string>()
                this.paramKeysByScopeAndVar.set(mapKey, keys)
            }
            keys.add(key)
        }
    }

    rebindParam (scopeKey: string, rootVarName: string, versions: VersionSet): void {
        if (!this.dedup) {
            for (let ci = 0; ci < this.list.length; ci++) {
                const c = this.list[ci]
                if (c.cursorKind === 'param' && c.rootVarName === rootVarName && c.scopeKey === scopeKey) {
                    this.list[ci] = { ...c, versions }
                }
            }
            return
        }
        const keys = this.paramKeysByScopeAndVar.get(`${scopeKey}\0${rootVarName}`)
        if (keys == null) return
        for (const key of keys) {
            const existing = this.shapeByKey.get(key)
            if (existing != null) {
                const nextVersions = new Set(versions)
                this.shapeByKey.set(key, { site: { ...existing.site, versions: nextVersions }, versions: nextVersions })
            }
        }
    }

    toArray (): RecordedFieldCursor[] {
        if (!this.dedup) {
            return this.list
        }
        const out: RecordedFieldCursor[] = []
        for (const entry of this.usageByKey.values()) out.push(entry.site)
        for (const entry of this.shapeByKey.values()) out.push(entry.site)
        return out
    }
}

interface WorkspaceFieldGraphBuildResult<C extends RecordedFieldCursor> {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly targetIR: FileFieldPathIR
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly matchingCursors: C[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
}

export type FieldGraphOutcome<C extends RecordedFieldCursor> = Pick<FindFieldPathUsagesOptions, 'failedFiles' | 'skippedFiles'> & (
    | { readonly ok: true, readonly data: WorkspaceFieldGraphBuildResult<C> }
    | { readonly ok: false, readonly reason: string }
)

export type FieldCursorRequest =
    | { readonly kind: 'usage' | 'shape', readonly position: Position }
    | { readonly kind: 'all' }

/** Preserve the committed revisions of this attempt until its selected sites can be encoded. */
export function fieldAnalysis<D> (
    workspace: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    selected: RecordedCursorSite | RecordedStructCursorSite,
    origins: ReadonlySet<string>,
    candidates: FieldCandidates,
    coverage: FieldCoverageResult<D>
): FieldAnalysis<D> {
    const { data, failedFiles, skippedFiles } = workspace
    if (candidates.size > 0) {
        Logger.log(`Field candidate counts ${JSON.stringify(candidates.breakdown())}`)
    }
    return {
        outcome: 'analyzed',
        ...coverage,
        query: {
            uri: data.targetIR.uri,
            range: selected.range,
            rootVariable: selected.rootVarName,
            segments: 'path' in selected ? [...(selected.basePath ?? []), ...selected.path] : selected.prefixPath,
            enclosingScope: selected.enclosingScope,
            origins: Array.from(origins).sort()
        },
        sourcesByUri: data.sourcesByUri,
        unresolvedCandidates: candidates.examples(),
        failedFiles,
        skippedFiles
    }
}

function isProvablyScalarLogical (
    expr: FieldExpr,
    keySubst: ReadonlyMap<string, KeyLiteralItem> | null
): boolean {
    if (expr.kind === 'isfield') {
        if (expr.literalKeys != null) return expr.literalKeys.length === 1
        return expr.keyVarName != null && keySubst?.has(expr.keyVarName) === true
    }
    if (expr.kind === 'unary_not') {
        return isProvablyScalarLogical(expr.operand, keySubst)
    }
    if (expr.kind === 'short_circuit') {
        return expr.operands.length > 0 && expr.operands.every(op => isProvablyScalarLogical(op, keySubst))
    }
    if (expr.kind === 'literal') {
        return expr.logicalValue != null || expr.numericValue != null
    }
    return false
}

export function collectEnforcingIsfieldNodes (
    condExpr: FieldExpr,
    keySubst: ReadonlyMap<string, KeyLiteralItem> | null,
    out: Set<FieldExpr>,
    negated = false
): void {
    if (!negated) {
        if (
            condExpr.kind === 'short_circuit' &&
            (condExpr.operator === '||' ||
                (condExpr.operator === '|' && condExpr.operands.every(op => isProvablyScalarLogical(op, keySubst))))
        ) {
            for (const op of condExpr.operands) {
                collectEnforcingIsfieldNodes(op, keySubst, out, false)
            }
        } else if (condExpr.kind === 'unary_not') {
            collectEnforcingIsfieldNodes(condExpr.operand, keySubst, out, true)
        }
        return
    }
    if (
        condExpr.kind === 'short_circuit' &&
        (condExpr.operator === '&&' ||
            (condExpr.operator === '&' && condExpr.operands.every(op => isProvablyScalarLogical(op, keySubst))))
    ) {
        for (const op of condExpr.operands) {
            collectEnforcingIsfieldNodes(op, keySubst, out, true)
        }
    } else if (condExpr.kind === 'isfield') {
        if (condExpr.literalKeys != null) {
            if (condExpr.literalKeys.length === 1) {
                out.add(condExpr)
            }
        } else if (condExpr.keyVarName != null && keySubst?.has(condExpr.keyVarName) === true) {
            out.add(condExpr)
        }
    }
}

async function checkNonStructClassReceiver (
    rootVarName: string,
    scopeKey: string,
    targetIR: FileFieldPathIR,
    deps: FieldPathEngineDependencies
): Promise<string | null> {
    if (rootVarName === '<struct>' || rootVarName === '<expr>') {
        return null
    }
    const ownedScopeContexts: ScopedVisitContext[] = targetIR.scopes.map(s => ({
        scope: s.scope,
        scopeKey: s.scopeKey,
        importTable: s.importTable,
        parentFunctionScopes: s.parentFunctionScopes,
        parentImportTables: s.parentFunctionScopes.map(
            pFn => targetIR.scopes.find(ts => ts.scope === pFn)?.importTable ?? s.importTable
        )
    }))
    const curCtx = ownedScopeContexts.find(c => c.scopeKey === scopeKey)
    if (curCtx == null) {
        return null
    }
    const classDeps: ClassNameResolutionDeps = {
        fileInfoIndex: deps.fileInfoIndex,
        pathResolver: deps.pathResolver,
        externalMetadataProvider: deps.externalMetadataProvider,
        pathEpoch: deps.pathEpoch,
        isUriInWorkspace: deps.isUriInWorkspace,
        inheritNestedImports: deps.inheritNestedImports,
        requireSingleParamForSelfReceiver: true
    }
    const receiverClass = await resolveStaticReceiverClass(
        rootVarName,
        curCtx,
        targetIR.codeInfo,
        targetIR.uri,
        targetIR.sourceIndex,
        ownedScopeContexts,
        classDeps
    )
    if (
        (receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class' || receiverClass.kind === 'primitive_type') &&
        receiverClass.qualifiedName.toLowerCase() !== 'struct'
    ) {
        return receiverClass.qualifiedName
    }
    return null
}

export function sameCursorRange (a: RecordedFieldCursor, b: RecordedFieldCursor): boolean {
    return a.scopeKey === b.scopeKey &&
        a.range.start.line === b.range.start.line &&
        a.range.start.character === b.range.start.character &&
        a.range.end.line === b.range.end.line &&
        a.range.end.character === b.range.end.character
}

export function findSyntaxIssueResult (
    built: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    position: Position
): UnsupportedFieldAnalysis | null {
    for (const issue of built.data.targetIR.syntaxIssues) {
        if (isPositionWithinRange(position, issue.range)) {
            return makeUnsupportedResult(
                `Target expression failed syntax recovery (${issue.reason}).`,
                built.failedFiles,
                built.skippedFiles
            )
        }
    }
    return null
}

export async function validateSelectedFieldCursor (
    selected: RecordedFieldCursor,
    built: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    deps: FieldPathEngineDependencies,
    messages: {
        readonly defaultUnsupportedReason: string
        readonly nonStructMessage: (className: string) => string
    }
): Promise<UnsupportedFieldAnalysis | null> {
    if (selected.cursorKind === 'unsupported') {
        return makeUnsupportedResult(
            selected.unsupportedReason ?? messages.defaultUnsupportedReason,
            built.failedFiles,
            built.skippedFiles
        )
    }
    // Struct-literal keys (including call-site `Name=Value` argument keys) are struct field names,
    // not receiver variable lookups in the caller scope.
    if (selected.cursorKind === 'struct_key') {
        return null
    }
    const nonStructClass = await checkNonStructClassReceiver(
        selected.rootVarName,
        selected.scopeKey,
        built.data.targetIR,
        deps
    )
    if (nonStructClass != null) {
        return makeUnsupportedResult(
            messages.nonStructMessage(nonStructClass),
            built.failedFiles,
            built.skippedFiles
        )
    }
    return null
}
