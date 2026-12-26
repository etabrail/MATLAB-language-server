// Copyright 2026 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'
import Logger from '../logging/Logger'
import { buildCommittedSource, matchesIndexedFile, SymbolSourceRecord } from './CommittedSource'
import { FieldCandidates } from './FieldCandidates'
import { classifyEvalWorkspaceCall, classifyIndirectWorkspaceMutationCall, FieldCallAnalysis } from './FieldCallAnalysis'
import { FieldKeyFacts } from './FieldKeyFacts'
import { projectedKeys } from './FieldCellKeys'
import { FieldStructGuards } from './FieldStructGuards'
import { FieldNumericFacts } from './FieldNumericFacts'
import { CellPayloads, persistentCellChannels, PersistentCellFlow } from './PersistentCellFlow'
import { MemoizedValue } from './MemoizedValue'
import { registerSingletonCells } from './SingletonCellFlow'
import { FieldNameLoops } from './FieldNameLoops'
import { callbackTable, onlyCallbackRows } from './FieldCallbackRows'
import { FieldOccurrenceSyntaxKind, FieldPathOccurrence } from './FieldOccurrences'
import { MatlabClassdefInfo, MatlabFunctionScopeInfo } from './FileInfoIndex'
import {
    AssignLhsTarget,
    BoundScopeFieldIR,
    collectWrittenVarsInStmts,
    deriveStructLiteralShape,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    getCachedOrExtractFileFieldPathIR,
    isTrackableLocalVar,
    isProvenNonCellValueExpr,
    isValidMatlabFieldName,
    KeyLiteralItem,
    KeyTargetSpec,
    parseStaticRowStringArrayLiterals,
    ScopeFieldIR
} from './FieldPathExtractor'
import {
    ALWAYS_THROW_OUTCOME,
    alwaysThrowsOutcome,
    analyzeOrderedBranches,
    evaluateLogicalExpr,
    FALSE_LOGICAL_OUTCOME,
    FieldBlockExecutionResult,
    FieldStaticValue,
    LogicalOutcome,
    staticFieldValue,
    someAssignmentTargetExpr,
    TRUE_LOGICAL_OUTCOME,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'
import { isEmptyNumericLiteralExpr } from './FieldLoopExecution'
import { FieldBlockExecution, FieldScopeEvaluator } from './FieldScopeEvaluator'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    UnsupportedFieldAnalysis,
    FieldPathUsageAnalysis,
    StructShapeAnalysis,
    VersionId,
    VersionSet,
    CellLayout,
    readCellSlots,
    PathScope,
    ValueVersionNode,
    RecordedAccessVisit,
    RecordedAccess,
    FieldReceiver,
    fieldReceiver,
    RecordedCursorSite,
    RecordedStructCursorSite,
    PendingStructMerge,
    UnmodeledLoopTarget,
    UnlinkedAccessRecord,
    ScopeSummary,
    FieldSolverPassResult,
    OVERLOADABLE_OPERATOR_METHODS,
    INDEPENDENT_STATELESS_EXTERNAL_APIS,
    HARMLESS_PURE_EXTERNAL_BUILTINS,
    CELL_PRESERVING_EXTERNAL_BUILTINS,
    MAX_FIXED_POINT_ITERS,
    MAX_SCOPE_UNROLL_STEPS,
    MAX_WORKSPACE_UNROLL_STEPS,
    EAGER_INSTANTIATE_NODE_LIMIT,
    MAX_TOTAL_EAGER_CLONE_NODES,
    MAX_LAZY_CALL_DEPTH,
    MAX_WORKSPACE_GRAPH_NODES,
    CallBindingFrame,
    SubstFrame,
    pushSubstFrame,
    isPathPrefix,
    pathScopeOverlaps,
    pathToKey,
    unionSets,
    VersionGraph,
    RecordedFieldCursor
} from './FieldVersionGraph'
import { CooperativeCancellation, GraphNodeBudgetExceededError } from './FieldCancellation'
import {
    EmptyNumericState,
    FieldVarEnv,
    joinEnvs,
    ScopeLoopRuntime,
    ScopeExecutionState,
    WorkspaceFieldSolveOptions,
    CachedWorkspaceFieldSolve,
    FindFieldPathUsagesOptions,
    DescribeStructShapeOptions,
    CursorCollector,
    FieldGraphOutcome,
    FieldCursorRequest,
    collectEnforcingIsfieldNodes
} from './FieldEvalState'
import { findFieldPathUsagesFromGraph } from './FieldPathUsageQuery'
import { describeStructShapeFromGraph } from './StructShapeQuery'

const NON_CONVERTIBLE_NUMERIC_BUILTINS: ReadonlySet<string> = new Set([
    'complex', 'zeros', 'ones', 'nan', 'inf', 'single', 'double', 'logical',
    'int8', 'uint8', 'int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64',
    'true', 'false', 'rand', 'randn', 'sparse'
])

export {
    FieldAnalysis,
    FieldPathEngineDependencies,
    FieldPathUsageAnalysis,
    FieldSourceCounts,
    SelectedField,
    StructFieldConsumption,
    StructFieldPresence,
    StructShapeAnalysis,
    StructShapeFieldNode,
    StructShapeSiteMode,
    StructShapeSites,
    UnsupportedFieldAnalysis,
    makeUnsupportedResult
} from './FieldVersionGraph'
export {
    CachedWorkspaceFieldSolve,
    DescribeStructShapeOptions,
    FindFieldPathUsagesOptions,
    WorkspaceFieldSolveOptions
} from './FieldEvalState'

/**
 * Builds a cursor-independent, frozen workspace field-graph solve that can be reused across
 * repeated `findFieldPathUsages` and `describeStructShape` queries on the same immutable
 * `WorkspaceAnalysisSnapshot`.
 */
export async function buildWorkspaceFieldSolveCache (
    options: WorkspaceFieldSolveOptions
): Promise<CachedWorkspaceFieldSolve> {
    const built = await buildWorkspaceFieldGraphCore(options, null, { kind: 'all' })
    const cursorsByFileKey = new Map<string, { usage: RecordedCursorSite[], shape: RecordedStructCursorSite[] }>()
    for (const c of built.matchingCursors) {
        const sepIdx = c.scopeKey.lastIndexOf('::')
        const fileKey = sepIdx >= 0 ? c.scopeKey.slice(0, sepIdx) : c.scopeKey
        let bucket = cursorsByFileKey.get(fileKey)
        if (bucket == null) {
            bucket = { usage: [], shape: [] }
            cursorsByFileKey.set(fileKey, bucket)
        }
        if ('path' in c) {
            bucket.usage.push(c)
        } else {
            bucket.shape.push(c)
        }
    }
    built.graph.freeze()
    return {
        sourcesByUri: built.sourcesByUri,
        fileIRs: built.fileIRs,
        graph: built.graph,
        recordedAccesses: built.recordedAccesses,
        unlinkedAccesses: built.unlinkedAccesses,
        workspaceCandidates: built.workspaceCandidates,
        unspecializedLocalHelperScopes: built.unspecializedLocalHelperScopes,
        failedFiles: built.failedFiles,
        skippedFiles: built.skippedFiles,
        cursorsByFileKey,
        cursorMapTruncated: built.cursorMapTruncated,
        hadResolverErrors: built.hadResolverErrors,
        budgetExceededReason: built.budgetExceededReason
    }
}

async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    cursorRequest: { readonly kind: 'usage', readonly position: Position }
): Promise<FieldGraphOutcome<RecordedCursorSite>>
async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    cursorRequest: { readonly kind: 'shape', readonly position: Position }
): Promise<FieldGraphOutcome<RecordedStructCursorSite>>
async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    cursorRequest: { readonly kind: 'usage' | 'shape', readonly position: Position }
): Promise<FieldGraphOutcome<RecordedFieldCursor>> {
    const canonicalTargetUri = toCanonicalFileUri(options.targetUri)
    const targetKey = canonicalFileKey(canonicalTargetUri)

    if (!options.eligibleKeys.has(targetKey)) {
        return {
            ok: false,
            failedFiles: options.failedFiles,
            skippedFiles: options.skippedFiles,
            reason: `Target file is excluded from indexed workspace analysis: ${canonicalTargetUri}`
        }
    }

    // Fast path: reuse an immutable snapshot-keyed workspace field solve without re-running fixed-point propagation
    const cached = options.cachedSolve
    if (cached?.budgetExceededReason != null) {
        return {
            ok: false,
            failedFiles: cached.failedFiles,
            skippedFiles: cached.skippedFiles,
            reason: cached.budgetExceededReason
        }
    }
    if (cached != null && !cached.cursorMapTruncated) {
        const targetIR = cached.fileIRs.get(targetKey)
        if (targetIR == null) {
            return {
                ok: false,
                failedFiles: cached.failedFiles,
                skippedFiles: cached.skippedFiles,
                reason: `Target file lacks a verified indexed source: ${canonicalTargetUri}`
            }
        }
        const bucket = cached.cursorsByFileKey.get(targetKey)
        const matchingCursors: RecordedFieldCursor[] = []
        if (bucket != null) {
            const list = cursorRequest.kind === 'usage' ? bucket.usage : bucket.shape
            for (const c of list) {
                if (isPositionWithinRange(cursorRequest.position, c.range)) {
                    matchingCursors.push(c)
                }
            }
        }
        return {
            ok: true,
            failedFiles: cached.failedFiles,
            skippedFiles: cached.skippedFiles,
            data: {
                sourcesByUri: cached.sourcesByUri,
                targetIR,
                graph: cached.graph,
                recordedAccesses: cached.recordedAccesses,
                matchingCursors,
                unlinkedAccesses: cached.unlinkedAccesses,
                workspaceCandidates: cached.workspaceCandidates.clone(),
                unspecializedLocalHelperScopes: cached.unspecializedLocalHelperScopes
            }
        }
    }

    const core = await buildWorkspaceFieldGraphCore(options, targetKey, cursorRequest)
    if (core.budgetExceededReason != null) {
        return {
            ok: false,
            failedFiles: core.failedFiles,
            skippedFiles: core.skippedFiles,
            reason: core.budgetExceededReason
        }
    }
    const targetIR = core.fileIRs.get(targetKey)
    if (targetIR == null) {
        return {
            ok: false,
            failedFiles: core.failedFiles,
            skippedFiles: core.skippedFiles,
            reason: `Target file lacks a verified indexed source: ${canonicalTargetUri}`
        }
    }
    return {
        ok: true,
        failedFiles: core.failedFiles,
        skippedFiles: core.skippedFiles,
        data: {
            sourcesByUri: core.sourcesByUri,
            targetIR,
            graph: core.graph,
            recordedAccesses: core.recordedAccesses,
            matchingCursors: core.matchingCursors,
            unlinkedAccesses: core.unlinkedAccesses,
            workspaceCandidates: core.workspaceCandidates,
            unspecializedLocalHelperScopes: core.unspecializedLocalHelperScopes
        }
    }
}

interface WorkspaceFieldGraphCoreResult {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly matchingCursors: RecordedFieldCursor[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly cursorMapTruncated: boolean
    readonly hadResolverErrors: boolean
    readonly budgetExceededReason?: string
}

async function buildWorkspaceFieldGraphCore (
    options: WorkspaceFieldSolveOptions,
    targetKey: string | null,
    cursorRequest: FieldCursorRequest
): Promise<WorkspaceFieldGraphCoreResult> {
    const { eligibleKeys, deps } = options
    const cancel = new CooperativeCancellation(options.cancellationToken)
    const eagerInstantiateNodeLimit = options.eagerInstantiateNodeLimit ?? EAGER_INSTANTIATE_NODE_LIMIT
    const maxWorkspaceGraphNodes = options.maxWorkspaceGraphNodes ?? MAX_WORKSPACE_GRAPH_NODES

    // 1. Capture an immutable synchronous snapshot of all eligible FileInfoIndex entries
    //    BEFORE any async yield so incoming didChange notifications cannot tear the snapshot.
    const fileIRs = new Map<string, FileFieldPathIR>()
    const allScopesByKey = new Map<string, ScopeFieldIR>()
    const workspaceCandidates = new FieldCandidates()
    const workspaceResolvableNamesLower = new Set<string>()

    const sourcesByUri = new Map<string, SymbolSourceRecord>()
    const failed = new Map(options.failedFiles.map(uri => [canonicalFileKey(uri), uri]))
    const skipped = new Map(options.skippedFiles.map(uri => [canonicalFileKey(uri), uri]))

    interface CapturedFileEntry {
        readonly key: string
        readonly source: SymbolSourceRecord
        readonly sourceText: string
        readonly codeInfo: NonNullable<NonNullable<ReturnType<typeof deps.fileInfoIndex.getEntryByCanonicalKey>>['codeInfo']>
        readonly entryFsPath: string
    }
    const capturedEntries: CapturedFileEntry[] = []

    for (const key of eligibleKeys) {
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null || !matchesIndexedFile(entry, key)) {
            if (!skipped.has(key) && !failed.has(key)) {
                failed.set(key, key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : key)
            }
            continue
        }
        const entryFsPath = tryGetNormalizedFsPath(entry.uri) ?? entry.uri
        const baseMatch = /([^/\\]+)\.m$/i.exec(entryFsPath)
        if (baseMatch != null) {
            workspaceResolvableNamesLower.add(baseMatch[1].toLowerCase())
        }
        if (entry.status === 'skippedSizeLimit') {
            skipped.set(key, entry.uri)
            failed.delete(key)
            continue
        }
        // Capture proof with the graph input, before asynchronous call resolution can change the index.
        const source = buildCommittedSource(entry, key)
        const sourceText = entry.normalizedSourceText
        if (source == null || sourceText == null || entry.codeInfo == null) {
            if (!skipped.has(key)) failed.set(key, entry.uri)
            continue
        }
        capturedEntries.push({ key, source, sourceText, codeInfo: entry.codeInfo, entryFsPath })
    }

    const tIrStart = Date.now()
    for (const item of capturedEntries) {
        await cancel.checkpointNow()
        const ir = getCachedOrExtractFileFieldPathIR(item.codeInfo, item.sourceText, item.entryFsPath, deps.inheritNestedImports)
        sourcesByUri.set(ir.uri, item.source)
        fileIRs.set(item.key, ir)
        for (const sc of ir.scopes) {
            allScopesByKey.set(sc.scopeKey, sc)
            if (sc.isPrimaryFunction || (sc.isClassMethod && sc.isStaticMethod)) {
                workspaceResolvableNamesLower.add(sc.shortName.toLowerCase())
            }
        }
        for (const issue of ir.syntaxIssues) {
            workspaceCandidates.add({
                uri: issue.uri,
                range: issue.range,
                expression: issue.expression,
                category: 'all',
                kind: 'unsupported_syntax',
                reason: issue.reason
            }, 'unlinked')
        }
    }
    const irMs = Date.now() - tIrStart
    Logger.log(`Field solve IR extracted ${JSON.stringify({ files: fileIRs.size, scopes: allScopesByKey.size, irMs })}`)

    const coverage = {
        failedFiles: Array.from(failed.values()).sort(),
        skippedFiles: Array.from(skipped.values()).sort()
    }
    if (targetKey != null && !fileIRs.has(targetKey)) {
        return {
            sourcesByUri,
            fileIRs,
            graph: new VersionGraph(maxWorkspaceGraphNodes),
            recordedAccesses: [],
            matchingCursors: [],
            unlinkedAccesses: [],
            workspaceCandidates,
            unspecializedLocalHelperScopes: new Set(),
            ...coverage,
            cursorMapTruncated: false,
            hadResolverErrors: false
        }
    }

    // 2. Resolve calls, select specialized or ordinary statements, and evaluate definite throws.
    const tResolveStart = Date.now()
    const fieldCalls = await FieldCallAnalysis.create(fileIRs, allScopesByKey, workspaceResolvableNamesLower, deps, cancel)
    Logger.log(`Field solve calls resolved ${JSON.stringify({ boundScopes: fieldCalls.boundScopes.size, resolveCallsMs: Date.now() - tResolveStart, hadResolverErrors: fieldCalls.hadResolverErrors })}`)
    const keyFacts = new FieldKeyFacts(fieldCalls, fileIRs)
    const numericFacts = new FieldNumericFacts(fieldCalls)
    const structGuards = new FieldStructGuards(fieldCalls)
    const fieldLoops = new FieldNameLoops(fieldCalls)
    const cellFlows = new Map<string, Pick<PersistentCellFlow, 'bind'>>()
    const memoized = new MemoizedValue(fieldCalls, keyFacts)
    const singletonFactories = new Set<string>()
    for (const file of fileIRs.values()) registerSingletonCells(file, fieldCalls, memoized, cellFlows, singletonFactories)
    const classDefsByName = new Map<string, { readonly cls: MatlabClassdefInfo, readonly qualifiedName: string }>()
    for (const file of fileIRs.values()) {
        const cls = file.codeInfo.globalScopeInfo.classScope?.classdefInfo
        if (cls != null) {
            const clsName = cls.declarationNameId.name
            const pkg = file.codeInfo.package
            const qualifiedName = pkg.length > 0 ? `${pkg}.${clsName}` : clsName
            const entry = { cls, qualifiedName }
            classDefsByName.set(qualifiedName, entry)
            classDefsByName.set(qualifiedName.toLowerCase(), entry)
            if (!classDefsByName.has(clsName)) {
                classDefsByName.set(clsName, entry)
            }
            if (!classDefsByName.has(clsName.toLowerCase())) {
                classDefsByName.set(clsName.toLowerCase(), entry)
            }
        }
    }
    const KNOWN_HANDLE_BASES = new Set([
        'handle',
        'matlab.mixin.setget',
        'matlab.mixin.setgetexactnames',
        'matlab.mixin.heterogeneous',
        'matlab.mixin.copyable',
        'matlab.system',
        'matlab.unittest.testcase'
    ])
    const handleClassCache = new Map<string, boolean>()
    const isHandleClassInfo = (cls: MatlabClassdefInfo, qualifiedKey?: string, seen = new Set<string>()): boolean => {
        const key = (qualifiedKey ?? cls.declarationNameId.name).toLowerCase()
        const cached = handleClassCache.get(key)
        if (cached != null) return cached
        if (seen.has(key)) return false
        seen.add(key)
        for (const base of cls.baseClasses) {
            const baseLower = base.name.toLowerCase()
            if (KNOWN_HANDLE_BASES.has(baseLower)) {
                handleClassCache.set(key, true)
                return true
            }
            const baseEntry = classDefsByName.get(base.name) ?? classDefsByName.get(baseLower)
            if (baseEntry != null && isHandleClassInfo(baseEntry.cls, baseEntry.qualifiedName, seen)) {
                handleClassCache.set(key, true)
                return true
            }
        }
        handleClassCache.set(key, false)
        return false
    }
    for (const sc of fieldCalls.boundScopes.values()) {
        if (sc.persistentVars.size > 0 && sc.hasVarargin && sc.hasVarargout) {
            cellFlows.set(sc.scopeKey, new PersistentCellFlow(sc, fieldCalls, memoized))
        }
    }

    // 3. Joint Bounded Fixed-Point Construction of Directed Value-Version Graph & Summaries
    //    Use a deterministic single-pass graph per iteration while tracking convergence by
    //    structural summary & call-edge signatures (not ephemeral node IDs).
    let summaries = new Map<string, ScopeSummary>()
    let prevCallEdgeSigs = new Set<string>()
    const scopeCallerEvalTainted = new Set<string>()
    const scopeBaseEvalTainted = new Set<string>()
    const persistentArgDependentGuards = new Set<string>()
    const handleParams = new Set<string>()
    const nonLogicalParams = new Set<string>()
    const helperCalledUnspecialized = new Set<string>()

    const collectFlattenedBranchJoinIds = (
        g: VersionGraph,
        joinNode: Extract<ValueVersionNode, { kind: 'branch_join' }>,
        outIds: Set<VersionId>,
        seenJoins: Set<VersionId> = new Set()
    ): boolean => {
        let hasAbsent = false
        const stack: Array<Extract<ValueVersionNode, { kind: 'branch_join' }>> = [joinNode]
        seenJoins.add(joinNode.id)
        while (stack.length > 0) {
            const cur = stack.pop() as Extract<ValueVersionNode, { kind: 'branch_join' }>
            if (cur.hasAbsentBranch === true) {
                hasAbsent = true
            }
            for (const br of cur.branches) {
                if (br.size === 0) {
                    hasAbsent = true
                    continue
                }
                for (const bid of br) {
                    const bNode = g.nodes.get(bid)
                    if (bNode?.kind === 'branch_join') {
                        if (!seenJoins.has(bid)) {
                            seenJoins.add(bid)
                            stack.push(bNode)
                        }
                    } else {
                        outIds.add(bid)
                    }
                }
            }
        }
        return hasAbsent
    }

    const describeVersionSetSig = (g: VersionGraph, vs: VersionSet, depth = 0, memo: Map<string, string> = new Map()): string => {
        if (vs.size === 0 || depth > 3) {
            return ''
        }
        const parts: string[] = []
        for (const id of vs) {
            const mKey = `${id}|${depth}`
            const cached = memo.get(mKey)
            if (cached != null) {
                if (cached.length > 0) {
                    parts.push(cached)
                }
                continue
            }
            const n = g.nodes.get(id)
            if (n == null) {
                continue
            }
            memo.set(mKey, '')
            let sig = ''
            switch (n.kind) {
                case 'struct_literal':
                    sig = `sl:${n.label}:${Array.from(n.fields.keys()).sort().join(',')}`
                    break
                case 'param':
                    sig = `p:${n.scopeKey}:${n.paramIndex}`
                    break
                case 'write':
                    sig = `w:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1, memo)})`
                    break
                case 'kill':
                    sig = `k:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1, memo)})`
                    break
                case 'copy':
                    sig = `c(${describeVersionSetSig(g, n.from, depth + 1, memo)})`
                    break
                case 'project':
                    sig = `pr:${n.prefix.join('.')}(${describeVersionSetSig(g, n.base, depth + 1, memo)})`
                    break
                case 'call_return':
                    if (n.lazyBinding != null) {
                        const argSigs = n.lazyBinding.callerArgs.map(a => describeVersionSetSig(g, a, depth + 1, memo)).join(',')
                        const omittedSig = n.lazyBinding.omittedArgIndices != null
                            ? [...n.lazyBinding.omittedArgIndices].sort((a, b) => a - b).join(',')
                            : ''
                        sig = `r:${n.calleeScopeKey}:${n.outputIndex}:L(${argSigs}|${omittedSig})`
                    } else {
                        sig = `r:${n.calleeScopeKey}:${n.outputIndex}(${describeVersionSetSig(g, n.body, depth + 1, memo)})`
                    }
                    break
                case 'persistent':
                    sig = `ps:${n.varName}:${n.mode}(${describeVersionSetSig(g, n.init, depth + 1, memo)})`
                    break
                case 'branch_join': {
                    const flatIds = new Set<VersionId>()
                    const flatHasAbsent = collectFlattenedBranchJoinIds(g, n, flatIds)
                    const flatSigs = Array.from(flatIds).map(fid => describeVersionSetSig(g, new Set([fid]), depth + 1, memo))
                    sig = `bj${flatHasAbsent ? ':abs' : ''}[${Array.from(new Set(flatSigs)).sort().join('|')}]`
                    break
                }
                case 'merge':
                    sig = `mg:${n.mode}(${describeVersionSetSig(g, n.dst, depth + 1, memo)}|${describeVersionSetSig(g, n.src, depth + 1, memo)})`
                    break
                case 'dynamic_write':
                    sig = `dw:${n.keyExpr}`
                    break
                case 'dynamic_kill':
                    sig = `dk:${n.keyExpr}`
                    break
                case 'dynamic_project':
                    sig = `dp:${n.keyExpr}`
                    break
                case 'unknown':
                    sig = `u:${n.originClass}`
                    break
            }
            memo.set(mKey, sig)
            if (sig.length > 0) {
                parts.push(sig)
            }
        }
        return Array.from(new Set(parts)).sort().join(';')
    }

    const activeGraphRef: { current: VersionGraph | null } = { current: null }

    const runFixedPointIteration = async (): Promise<FieldSolverPassResult> => {
        const initialCallerTaintCount = scopeCallerEvalTainted.size
        const initialBaseTaintCount = scopeBaseEvalTainted.size
        const initialPersistentGuardCount = persistentArgDependentGuards.size
        const initialHandleParamCount = handleParams.size
        const initialNonLogicalParamCount = nonLogicalParams.size
        // A new unspecialized call only invalidates work which already
        // assumed that the helper was exclusively specialized.
        const suppressedCallees = new Set<string>()
        const iterGraph = new VersionGraph(maxWorkspaceGraphNodes)
        iterGraph.setScopeOpenToIndirectCalls(scopeKey => keyFacts.isScopeOpenToIndirectCalls(scopeKey))
        activeGraphRef.current = iterGraph
        const inspectedHandleParamIds = new Set<VersionId>()
        const inspectedNonLogicalParamIds = new Set<VersionId>()
        let nextLazyFrameId = 1
        let totalEagerClonedNodes = 0
        const symOutSizeCache = new Map<string, number>()
        const symOutMergeIdsCache = new Map<string, readonly VersionId[]>()
        const scopePendingMerges = new Map<string, PendingStructMerge[]>()
        const payloads = new CellPayloads(label => {
            const id = iterGraph.getOrCreateParam(label, 0, label)
            iterGraph.payloadParameters.add(id)
            return id
        },
        (param, values) => {
            iterGraph.linkCallArgToParam(param, values, true)
            iterGraph.linkEagerCallArgToParam(param, values)
        })
        const nextSummaries = new Map<string, ScopeSummary>()
        const iterCallEdgeSigs = new Set<string>()
        const iterAccesses: RecordedAccess[] = []
        const finishEnumerations: Array<() => void> = []
        const iterAccessesBySiteKey = new Map<string, RecordedAccess>()
        const recordAccessVisit = (
            siteKey: string,
            role: 'reader' | 'existence_check',
            baseVersions: VersionSet,
            path: readonly string[],
            occurrence: FieldPathOccurrence,
            rootVarName: string,
            conditional: boolean,
            onlyForFormalQueryScope?: string
        ): RecordedAccessVisit => {
            const visit: RecordedAccessVisit = { baseVersions, conditional }
            const existing = iterAccessesBySiteKey.get(siteKey)
            if (existing != null) {
                existing.visits.push(visit)
                return visit
            }
            const created: RecordedAccess = {
                siteKey,
                role,
                path,
                occurrence,
                rootVarName,
                onlyForFormalQueryScope,
                visits: [visit]
            }
            iterAccessesBySiteKey.set(siteKey, created)
            iterAccesses.push(created)
            return visit
        }
        const iterCursors = new CursorCollector(cursorRequest.kind === 'all')
        const iterUnlinked: UnlinkedAccessRecord[] = []
        const iterPendingMerges: PendingStructMerge[] = []
        const iterPendingMergesById = new Map<VersionId, PendingStructMerge>()
        const iterUnspecializedHelpers = new Set<string>()
        const dirtyScopes = new Set<string>()
        let changed = false
        let iterUnrollSteps = 0
        const mandatoryThrow = new Error('Mandatory operand evaluation terminated')

        const versionSetSigMemo = new Map<string, string>()
        const envVarSigNodeMemo = new Map<string, string>()
        const truncatedEnvVarSigKeys = new Set<string>()
        const handleCtorIds = new Set<VersionId>()
        const isHandleVersion = (vs: VersionSet, initialPath: readonly string[] = []): boolean => {
            if (vs.size === 0 || (handleCtorIds.size === 0 && handleParams.size === 0)) return false
            const seen = new Set<string>()
            const stack: Array<{ readonly id: VersionId, readonly path: readonly string[] }> = []
            for (const id of vs) stack.push({ id, path: initialPath })
            while (stack.length > 0) {
                const { id, path } = stack.pop() as { readonly id: VersionId, readonly path: readonly string[] }
                if (path.length === 0 && handleCtorIds.has(id)) return true
                if (path.length > 12) continue
                const visitKey = `${id}|${pathToKey(path)}`
                if (seen.has(visitKey)) continue
                seen.add(visitKey)
                const node = iterGraph.nodes.get(id)
                if (node == null) continue
                switch (node.kind) {
                    case 'copy':
                        for (const f of node.from) stack.push({ id: f, path })
                        break
                    case 'project':
                        for (const b of node.base) stack.push({ id: b, path: [...node.prefix, ...path] })
                        break
                    case 'write':
                        if (path.length === 0) {
                            for (const p of node.prev) stack.push({ id: p, path })
                            for (const r of node.rhs) stack.push({ id: r, path })
                        } else if (isPathPrefix(node.path, path)) {
                            const rem = path.slice(node.path.length)
                            for (const r of node.rhs) stack.push({ id: r, path: rem })
                        } else {
                            for (const p of node.prev) stack.push({ id: p, path })
                            if (isPathPrefix(path, node.path)) {
                                for (const r of node.rhs) stack.push({ id: r, path: [] })
                            }
                        }
                        break
                    case 'kill':
                    case 'dynamic_kill':
                        for (const p of node.prev) stack.push({ id: p, path })
                        break
                    case 'dynamic_write':
                        for (const p of node.prev) stack.push({ id: p, path })
                        for (const s of node.sourceVersions) stack.push({ id: s, path: [] })
                        break
                    case 'struct_literal':
                        if (path.length > 0) {
                            const child = node.fields.get(path[0])
                            if (child != null) {
                                for (const c of child) stack.push({ id: c, path: path.slice(1) })
                            }
                        } else {
                            for (const fv of node.fields.values()) {
                                for (const c of fv) stack.push({ id: c, path: [] })
                            }
                        }
                        break
                    case 'merge':
                        for (const d of node.dst) stack.push({ id: d, path })
                        for (const s of node.src) stack.push({ id: s, path })
                        break
                    case 'persistent':
                        for (const initId of node.init) stack.push({ id: initId, path })
                        break
                    case 'param': {
                        inspectedHandleParamIds.add(id)
                        if (path.length === 0 && handleParams.has(`${node.scopeKey}#${node.paramIndex}`)) {
                            return true
                        }
                        const incoming = iterGraph.paramIncomingArgs.get(id)
                        if (incoming != null) {
                            for (const argId of incoming) stack.push({ id: argId, path })
                        }
                        break
                    }
                    case 'call_return':
                        for (const b of node.body) stack.push({ id: b, path })
                        break
                    case 'branch_join':
                        for (const br of node.branches) {
                            for (const b of br) stack.push({ id: b, path })
                        }
                        break
                    case 'unknown':
                        if (node.inputVersions.size > 0 && (node.originClass === 'aggregate_element' || node.cell != null)) {
                            for (const inp of node.inputVersions) stack.push({ id: inp, path: [] })
                        }
                        break
                    default:
                        break
                }
            }
            return false
        }
        const isDefiniteNonScalarStruct = (
            vs: VersionSet,
            initialPath: readonly string[] = [],
            followParams = false,
            initialFrame: SubstFrame | null = null
        ): boolean => {
            if (vs.size === 0) return false
            const seen = new Set<string>()
            const stack: Array<{ readonly id: VersionId, readonly path: readonly string[], readonly frame: SubstFrame | null }> = []
            for (const id of vs) stack.push({ id, path: initialPath, frame: initialFrame })
            while (stack.length > 0) {
                const top = stack.pop()
                if (top == null) continue
                const { id, path, frame } = top
                const frameKey = frame == null ? '' : frame.chainKey
                const key = `${id}|${frameKey}|${path.length === 0 ? '' : pathToKey(path)}`
                if (seen.has(key)) continue
                seen.add(key)
                const defRes = iterGraph.resolveParamDefaultInFrame(id, frame)
                if (defRes != null) {
                    for (const dId of defRes.versions) stack.push({ id: dId, path, frame: defRes.nextFrame })
                    continue
                }
                const node = iterGraph.nodes.get(id)
                if (path.length === 0) {
                    const taints = iterGraph.nodeTaints.get(id)
                    if (taints?.some(t => t.kind === 'non_scalar_indexing' && !iterGraph.shouldSuppressNodeTaint(node, t, frame)) === true) return true
                }
                if (node == null) continue
                switch (node.kind) {
                    case 'struct_literal':
                        if (path.length === 0) {
                            if (node.shape === 'non_scalar' || (node.shape === 'unknown_cell' && !iterGraph.isResolvedScalarStructLiteral(node, frame))) {
                                return true
                            }
                        } else {
                            const fieldVs = node.fields.get(path[0])
                            if (fieldVs != null) {
                                for (const fId of fieldVs) stack.push({ id: fId, path: path.slice(1), frame })
                            }
                        }
                        break
                    case 'project':
                        for (const bId of node.base) stack.push({ id: bId, path: [...node.prefix, ...path], frame })
                        break
                    case 'copy':
                        if (path.length === 0 && node.nonScalarReplica === true) return true
                        for (const fId of node.from) stack.push({ id: fId, path, frame })
                        break
                    case 'write':
                        if (path.length === 0 && node.nonScalarReplica === true) return true
                        if (path.length > 0 && node.path.length > 0 && node.path.length <= path.length &&
                            node.path.every((seg, idx) => seg === path[idx])) {
                            const rest = path.slice(node.path.length)
                            for (const rId of node.rhs) stack.push({ id: rId, path: rest, frame })
                            if (node.occurrence.conditional) {
                                for (const pId of node.prev) stack.push({ id: pId, path, frame })
                            }
                        } else {
                            for (const pId of node.prev) stack.push({ id: pId, path, frame })
                        }
                        break
                    case 'call_return':
                        if (node.lazyBinding != null) {
                            if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return true
                            const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                            for (const bId of node.body) stack.push({ id: bId, path, frame: nextFrame })
                        } else {
                            for (const bId of node.body) stack.push({ id: bId, path, frame })
                        }
                        break
                    case 'branch_join':
                        if (path.length === 0 && node.unmodeledAlternative === true) return true
                        for (const br of node.branches) {
                            for (const bId of br) stack.push({ id: bId, path, frame })
                        }
                        break
                    case 'merge':
                        for (const dId of node.dst) stack.push({ id: dId, path, frame })
                        for (const sId of node.src) stack.push({ id: sId, path, frame })
                        break
                    case 'persistent':
                        for (const iId of node.init) stack.push({ id: iId, path, frame })
                        break
                    case 'param': {
                        const pRes = iterGraph.resolveParamInFrame(node, frame)
                        if (pRes.kind === 'supplied') {
                            for (const argId of pRes.versions) stack.push({ id: argId, path, frame: pRes.nextFrame })
                        } else if (pRes.kind === 'unmatched' && followParams) {
                            if (iterGraph.isParamOpen(node)) return true
                            const incoming = iterGraph.paramIncomingArgs.get(id)
                            if (incoming != null) {
                                for (const argId of incoming) stack.push({ id: argId, path, frame: null })
                            }
                        }
                        break
                    }
                    case 'unknown':
                        if (
                            node.originClass === 'aggregate_element' ||
                            node.cell != null ||
                            ((node.originClass === 'independent_external_api' || node.originClass === 'dependent_external_api') &&
                                /\b(?:dir|ver|whos|dbstack|regexp|regexpi)\b/.test(node.reason))
                        ) {
                            return true
                        }
                        break
                    default:
                        break
                }
            }
            return false
        }
        const isNonLogicalControlValue = (vs: VersionSet): boolean => {
            if (vs.size === 0) return false
            const seen = new Set<VersionId>()
            const stack = [...vs]
            while (stack.length > 0) {
                const id = stack.pop() as VersionId
                if (seen.has(id)) continue
                seen.add(id)
                const node = iterGraph.nodes.get(id)
                if (node == null) continue
                switch (node.kind) {
                    case 'struct_literal':
                    case 'write':
                    case 'kill':
                    case 'dynamic_write':
                    case 'dynamic_kill':
                    case 'merge':
                    case 'persistent':
                        return true
                    case 'unknown':
                        if (
                            node.cell != null ||
                            node.originClass === 'aggregate_element' ||
                            node.originClass === 'opaque_expr' ||
                            ((node.originClass === 'independent_external_api' || node.originClass === 'dependent_external_api') &&
                                node.nonCell !== true)
                        ) {
                            return true
                        }
                        break
                    case 'copy':
                        stack.push(...node.from)
                        break
                    case 'call_return':
                        stack.push(...node.body)
                        break
                    case 'branch_join':
                        for (const br of node.branches) stack.push(...br)
                        break
                    case 'param': {
                        inspectedNonLogicalParamIds.add(id)
                        if (iterGraph.isParamOpen(node) || nonLogicalParams.has(`${node.scopeKey}#${node.paramIndex}`)) {
                            return true
                        }
                        const incoming = iterGraph.paramIncomingArgs.get(id)
                        if (incoming != null) {
                            stack.push(...incoming)
                        }
                        break
                    }
                    default:
                        break
                }
            }
            return false
        }
        const hasSynthesizedStaticFields = (vs: VersionSet): boolean => {
            if (vs.size === 0) return false
            const seen = new Set<VersionId>()
            const stack = [...vs]
            while (stack.length > 0) {
                const id = stack.pop() as VersionId
                if (seen.has(id)) continue
                seen.add(id)
                const node = iterGraph.nodes.get(id)
                if (node == null) continue
                switch (node.kind) {
                    case 'struct_literal':
                        if (node.fields.size > 0) return true
                        break
                    case 'write':
                        return true
                    case 'copy':
                        stack.push(...node.from)
                        break
                    case 'branch_join':
                        for (const br of node.branches) stack.push(...br)
                        break
                    case 'call_return':
                        stack.push(...node.body)
                        break
                    case 'merge':
                        stack.push(...node.dst, ...node.src)
                        break
                    case 'dynamic_write':
                        stack.push(...node.prev, ...node.sourceVersions)
                        break
                    case 'kill':
                    case 'dynamic_kill':
                        stack.push(...node.prev)
                        break
                    case 'unknown':
                        if (node.originClass === 'aggregate_element' || node.cell != null) {
                            stack.push(...node.inputVersions)
                        }
                        break
                    default:
                        break
                }
            }
            return false
        }
        // Pre-compute symbolic output summaries in the current iterGraph on demand (memoized per scopeKey)
        const currentIterSummaries = new Map<string, { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean }>()

        const evaluateScope = (
            sc: BoundScopeFieldIR,
            argBindings: readonly VersionSet[] | null,
            keySubst: ReadonlyMap<string, KeyLiteralItem> | null,
            keyListSubst: ReadonlyMap<string, readonly KeyLiteralItem[]> | null,
            helperContext: { readonly helperName: string, readonly callSiteUri: string, readonly callSiteRange: Range, readonly callSiteExpr: string } | null,
            callStack: ReadonlySet<string>,
            specializationDepth: number,
            callSiteConditional = false,
            switchInput?: { expr: FieldExpr, value: FieldStaticValue, emptyRest?: boolean },
            omittedArgIndices?: ReadonlySet<number>
        ): { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean } => {
            cancel.checkSync()
            const recordTarget = (cursorRequest.kind === 'all' || sc.fileKey === targetKey) && switchInput == null
            const hasKeySpecParams = sc.keyParamIndices.length > 0 || sc.keyListParamIndices.length > 0 || keyFacts.domains.fallback(sc) != null
            const isUnspecializedLocalHelper =
                helperContext == null &&
                hasKeySpecParams &&
                !sc.isPrimaryFunction &&
                !sc.isClassMethod &&
                !sc.isScriptGlobal &&
                !helperCalledUnspecialized.has(sc.scopeKey)
            if (isUnspecializedLocalHelper) {
                iterUnspecializedHelpers.add(sc.scopeKey)
            }
            const scopeState = new ScopeExecutionState(sc, keySubst, keyListSubst, isUnspecializedLocalHelper)
            const activeSubstKey = (): string => {
                const subst = scopeState.activeKeySubst
                if (subst == null || subst.size === 0) return ''
                return Array.from(subst.entries())
                    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                    .map(([k, v]) => `${k}=${v.key}`)
                    .join(',')
            }
            const sortedSetKey = (vs: VersionSet | undefined): string => {
                if (vs == null || vs.size === 0) return ''
                if (vs.size === 1) return vs.values().next().value as string
                return Array.from(vs).sort().join(',')
            }
            const siteInternMap = new Map<string, VersionId>()
            const internProject = (base: VersionSet, prefix: readonly string[], uri: string, range: Range): VersionSet => {
                if (prefix.length === 0 || base.size === 0) return base
                const key = `proj|${activeSubstKey()}|${uri}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}|${pathToKey(prefix)}|${sortedSetKey(base)}`
                const cached = siteInternMap.get(key)
                if (cached != null) return new Set([cached])
                const res = iterGraph.projectVersions(base, prefix, uri, range)
                if (res.size === 1) {
                    siteInternMap.set(key, res.values().next().value as VersionId)
                }
                return res
            }
            const internCopy = (from: VersionSet, uri: string, range: Range): VersionId => {
                const key = `copy|${activeSubstKey()}|${uri}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}|${sortedSetKey(from)}`
                const cached = siteInternMap.get(key)
                if (cached != null) return cached
                const id = iterGraph.addNode({
                    kind: 'copy',
                    id: iterGraph.allocId('copy'),
                    from,
                    uri,
                    range
                })
                siteInternMap.set(key, id)
                return id
            }
            const internUnknown = (key: string, create: () => VersionId): VersionId => {
                const fullKey = `unk|${activeSubstKey()}|${key}`
                const cached = siteInternMap.get(fullKey)
                if (cached != null) return cached
                const id = create()
                siteInternMap.set(fullKey, id)
                return id
            }
            const unwrapUnknownWithFrame = (
                start: VersionSet | undefined,
                initialFrame: SubstFrame | null = null
            ): { readonly node: Extract<ValueVersionNode, { kind: 'unknown' }>, readonly frame: SubstFrame | null } | undefined => {
                let ids = start
                let frame = initialFrame
                const seen = new Set<string>()
                while (ids?.size === 1) {
                    const id = [...ids][0]
                    const key = frame == null ? id : `${id}|${frame.chainKey}`
                    if (seen.has(key)) break
                    seen.add(key)
                    const defRes = iterGraph.resolveParamDefaultInFrame(id, frame)
                    if (defRes != null) {
                        ids = defRes.versions
                        frame = defRes.nextFrame
                        continue
                    }
                    const node = iterGraph.nodes.get(id)
                    if (node?.kind === 'unknown') {
                        if (node.missingNamesSource != null && frame != null) {
                            return {
                                node: {
                                    ...node,
                                    fieldNames: iterGraph.missingFieldNames(node.missingNamesSource.src, node.missingNamesSource.dst, frame)
                                },
                                frame
                            }
                        }
                        return { node, frame }
                    }
                    if (node?.kind === 'copy') ids = node.from
                    else if (node?.kind === 'call_return') {
                        if (node.lazyBinding != null) {
                            if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) break
                            frame = pushSubstFrame(frame, node.lazyBinding)
                        }
                        ids = node.body
                    } else if (node?.kind === 'param') {
                        const pRes = iterGraph.resolveParamInFrame(node, frame)
                        if (pRes.kind === 'supplied') {
                            ids = pRes.versions
                            frame = pRes.nextFrame
                        } else {
                            break
                        }
                    } else break
                }
                return undefined
            }
            const resolveFieldNamesNode = (
                expr: FieldExpr | undefined,
                env: FieldVarEnv
            ): Extract<ValueVersionNode, { kind: 'unknown' }> | undefined => {
                if (expr?.kind === 'indexed_access' && expr.indexKind === 'brace' && expr.base.kind === 'var' &&
                    expr.trailingSegments.length === 0 && expr.indexExprs.length === 1 &&
                    ['literal', 'var'].includes(expr.indexExprs[0].kind)) {
                    return unwrapUnknownWithFrame(env.getVersions(expr.base.name))?.node
                }
                if (expr?.kind === 'var') {
                    const elemRes = unwrapUnknownWithFrame(env.getVersions(expr.name))
                    if (elemRes?.node.originClass === 'aggregate_element' && elemRes.node.elementTransfer === 'read' && elemRes.node.inputVersions.size === 1) {
                        return unwrapUnknownWithFrame(elemRes.node.inputVersions, elemRes.frame)?.node
                    }
                }
                return undefined
            }
            const namesAt = (expr: FieldExpr | undefined, env: FieldVarEnv): readonly string[] | undefined => {
                const known = keyFacts.get(expr)
                if (known != null) return known
                return resolveFieldNamesNode(expr, env)?.fieldNames
            }
            const missingNamesAt = (expr: FieldExpr | undefined, env: FieldVarEnv): readonly string[] | undefined => {
                const node = resolveFieldNamesNode(expr, env)
                if (node?.missingNamesSource == null || node.fieldNames == null) return undefined
                return node.fieldNames.every(isValidMatlabFieldName) ? node.fieldNames : undefined
            }
            const keyAt = (expr: FieldExpr | undefined, env: FieldVarEnv): KeyLiteralItem | undefined => {
                if (expr == null) return undefined
                const subst = expr.kind === 'var' ? scopeState.activeKeySubst?.get(expr.name) : undefined
                if (subst != null) return subst
                const keys = namesAt(expr, env)
                return keys?.length === 1 ? { key: keys[0], range: expr.range } : undefined
            }
            const emitUnlinkedHere = !isUnspecializedLocalHelper
            const env = FieldVarEnv.empty()
            const returnExitEnvs: FieldVarEnv[] = []
            let callerEvalMutated = sc.hasCallerWorkspaceMutation
            let baseEvalMutated = sc.hasBaseWorkspaceMutation

            const shouldRecordUsageCursor = (range: Range): boolean => {
                if (!recordTarget) return false
                if (cursorRequest.kind === 'all') return !iterCursors.truncated
                return cursorRequest.kind === 'usage' && isPositionWithinRange(cursorRequest.position, range)
            }
            const shouldRecordStructCursor = (range: Range): boolean => {
                if (!recordTarget || helperContext != null) return false
                if (cursorRequest.kind === 'all') return !iterCursors.truncated
                return cursorRequest.kind === 'shape' && isPositionWithinRange(cursorRequest.position, range)
            }

            // Initialize formal input parameters
            const isGuaranteedSelfReceiver =
                sc.isClassMethod &&
                !sc.isStaticMethod &&
                !sc.isConstructor &&
                !OVERLOADABLE_OPERATOR_METHODS.has(sc.shortName) &&
                !sc.hasRepeatingArgs &&
                sc.inputParams.length === 1 &&
                sc.inputParams[0] != null &&
                sc.inputParams[0] !== 'varargin'
            for (let k = 0; k < sc.inputParams.length; k++) {
                const pName = sc.inputParams[k]
                if (pName == null) {
                    continue
                }
                if (argBindings != null) {
                    env.assign(pName, argBindings[k] != null ? new Set(argBindings[k]) : null)
                } else if (isGuaranteedSelfReceiver && k === 0) {
                    // First parameter of a non-static, non-constructor classdef method is a class instance, not a plain struct.
                    const objId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('cls_recv'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'independent_external_api',
                        inputVersions: new Set(),
                        reason: `Instance method receiver "${pName}" in ${sc.qualifiedName} is a class instance.`
                    })
                    env.assign(pName, new Set([objId]))
                } else {
                    const paramId = iterGraph.getOrCreateParam(sc.scopeKey, k, `${sc.qualifiedName}#param[${k}](${pName})`)
                    env.assign(pName, new Set([paramId]))
                }
                const paramRange = sc.inputParamRanges[k]
                if (paramRange != null) {
                    if (shouldRecordStructCursor(paramRange)) {
                        iterCursors.push({
                            range: paramRange,
                            rootVarName: pName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'param',
                            versions: env.getVersions(pName) ?? new Set()
                        })
                    }
                }
            }
            if (sc.isConstructor && sc.outputParams.length > 0 && sc.outputParams[0] != null) {
                const ctorObjName = sc.outputParams[0]
                if (!env.hasBinding(ctorObjName)) {
                    const ctorPkg = fileIRs.get(sc.fileKey)?.codeInfo.package ?? ''
                    const ctorQualified = sc.scope instanceof MatlabFunctionScopeInfo && sc.scope.parentScope instanceof MatlabClassdefInfo
                        ? (ctorPkg.length > 0 ? `${ctorPkg}.${sc.scope.parentScope.declarationNameId.name}` : sc.scope.parentScope.declarationNameId.name)
                        : undefined
                    const isHandleCtor = sc.scope instanceof MatlabFunctionScopeInfo &&
                        sc.scope.parentScope instanceof MatlabClassdefInfo &&
                        isHandleClassInfo(sc.scope.parentScope, ctorQualified) &&
                        !singletonFactories.has(sc.scopeKey)
                    const ctorObjId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('cls_ctor'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: isHandleCtor ? 'opaque_expr' : 'independent_external_api',
                        inputVersions: new Set(),
                        reason: isHandleCtor
                            ? `Handle class constructor output "${ctorObjName}" in ${sc.qualifiedName} has reference semantics.`
                            : `Constructor output "${ctorObjName}" in ${sc.qualifiedName} is a class instance.`
                    })
                    if (isHandleCtor) {
                        handleCtorIds.add(ctorObjId)
                    }
                    env.assign(ctorObjName, new Set([ctorObjId]))
                }
            }

            const retainedCells = persistentCellChannels(sc)
            // Initialize persistent variables
            for (const [pName, cls] of sc.persistentClassifications.entries()) {
                const channel = retainedCells.get(pName)
                if (channel != null) {
                    env.assign(pName, new Set([iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('retained_cells'),
                        originClass: 'aggregate_element',
                        elementTransfer: 'slot',
                        inputVersions: new Set([payloads.bind(channel, undefined)]),
                        uri: sc.uri,
                        range: sc.range,
                        reason: 'Persistent cell with known publications.'
                    })]))
                    continue
                }
                const persId = iterGraph.addNode({
                    kind: 'persistent',
                    id: iterGraph.allocId('pers'),
                    scopeKey: sc.scopeKey,
                    varName: pName,
                    mode: cls.mode,
                    singleton: singletonFactories.has(sc.scopeKey),
                    ownDictionary: keyFacts.fields(sc, pName) != null,
                    init: new Set(),
                    label: `${sc.qualifiedName}#persistent(${pName})`
                })
                if (cls.mode === 'mutated') {
                    iterGraph.addTaint(new Set([persId]), {
                        uri: sc.uri,
                        range: sc.range,
                        expression: `persistent ${pName}`,
                        pathScope: { kind: 'all' },
                        kind: 'mutated_persistent_storage',
                        role: 'all',
                        reason: `Persistent variable "${pName}" in ${sc.qualifiedName} is mutated outside a single init-once guard.`
                    })
                }
                env.assign(pName, new Set([persId]))
            }

            // Initialize global variables conservatively as unknown
            for (const gName of sc.globalVars) {
                if (!env.hasBinding(gName)) {
                    const gId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('glob'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'opaque_expr',
                        inputVersions: new Set(),
                        reason: `Global variable "${gName}" may be read or mutated across workspaces.`
                    })
                    env.assign(gName, new Set([gId]))
                }
            }

            // Helper: apply post-statement dynamic mutation versions to all tracked variables in `targetEnv`
            // without retroactively tainting historical versions created before the eval/load/clear/base-mutation!
            const applyWorkspaceDynamicMutation = (
                targetEnv: FieldVarEnv,
                mutationRange: Range,
                mutationExpr: string,
                mutationReason: string,
                options?: { readonly onlyScriptOrGlobal?: boolean, readonly onlyGlobals?: boolean, readonly mayReadPreState?: boolean }
            ): void => {
                const onlyScriptOrGlobal = options?.onlyScriptOrGlobal === true
                const onlyGlobals = options?.onlyGlobals === true
                const mayReadPreState = options?.mayReadPreState === true
                for (const [vName, vs] of Array.from(targetEnv.versionEntries())) {
                    if (onlyGlobals && !sc.globalVars.has(vName)) {
                        continue
                    }
                    if (onlyScriptOrGlobal && !sc.isScriptGlobal && !sc.globalVars.has(vName)) {
                        continue
                    }
                    if (vs.size === 0) {
                        targetEnv.clear(vName)
                        continue
                    }
                    if (mayReadPreState) {
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: mutationRange,
                            expression: mutationExpr,
                            pathScope: { kind: 'all' },
                            kind: 'eval_or_assignin_taint',
                            role: 'reader',
                            reason: mutationReason
                        })
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: mutationRange,
                            expression: mutationExpr,
                            pathScope: { kind: 'all' },
                            kind: 'eval_or_assignin_taint',
                            role: 'existence_check',
                            reason: mutationReason
                        })
                    }
                    const dynId = iterGraph.addNode({
                        kind: 'dynamic_write',
                        id: iterGraph.allocId('dyn_ws'),
                        prev: vs,
                        sourceVersions: new Set(),
                        keyExpr: mutationExpr,
                        uri: sc.uri,
                        range: mutationRange,
                        pathScope: { kind: 'all' },
                        kindTag: 'eval_or_assignin_taint',
                        reason: mutationReason
                    })
                    targetEnv.replaceVersions(vName, new Set([dynId]))
                }
                for (const vName of Array.from(targetEnv.emptyNumericKeys())) {
                    if (onlyGlobals ? sc.globalVars.has(vName) : (!onlyScriptOrGlobal || sc.isScriptGlobal || sc.globalVars.has(vName))) {
                        targetEnv.deleteEmptyNumeric(vName)
                    }
                }
                for (const vName of Array.from(targetEnv.unmodeledLoopInputKeys())) {
                    if (onlyGlobals ? sc.globalVars.has(vName) : (!onlyScriptOrGlobal || sc.isScriptGlobal || sc.globalVars.has(vName))) {
                        targetEnv.deleteUnmodeledLoopInputs(vName)
                    }
                }
                for (const vName of Array.from(targetEnv.nonConvertibleNumericNames())) {
                    if (onlyGlobals ? sc.globalVars.has(vName) : (!onlyScriptOrGlobal || sc.isScriptGlobal || sc.globalVars.has(vName))) {
                        targetEnv.deleteNonConvertibleNumeric(vName)
                    }
                }
                if (!onlyGlobals && (!onlyScriptOrGlobal || sc.isScriptGlobal)) {
                    targetEnv.clearAllAssigned()
                    scopeState.activeKeySubst = null
                }
            }

            // Apply inline read/mutation taints to variables shared with nested or enclosing scopes
            // at nested calls and calls that can invoke escaped nested handles.
            const taintNestedSharedVarsInEnv = (
                targetEnv: FieldVarEnv,
                callRange: Range,
                callExprText: string,
                includeMutations: boolean
            ): void => {
                if (sc.nestedSharedVars.size === 0) return
                for (const sharedVar of sc.nestedSharedVars) {
                    const vs = targetEnv.getVersions(sharedVar)
                    if (vs == null || vs.size === 0) continue
                    const reason = `Shared variable "${sharedVar}" may be read or mutated by a nested/enclosing function during "${callExprText}".`
                    iterGraph.addTaint(vs, {
                        uri: sc.uri,
                        range: callRange,
                        expression: sharedVar,
                        pathScope: { kind: 'all' },
                        kind: 'nested_shared_mutation',
                        role: 'reader',
                        reason
                    })
                    iterGraph.addTaint(vs, {
                        uri: sc.uri,
                        range: callRange,
                        expression: sharedVar,
                        pathScope: { kind: 'all' },
                        kind: 'nested_shared_mutation',
                        role: 'existence_check',
                        reason
                    })
                    if (includeMutations && sc.nestedMutatedVars.has(sharedVar)) {
                        const dynId = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dyn_nested'),
                            prev: vs,
                            sourceVersions: new Set(),
                            keyExpr: callExprText,
                            uri: sc.uri,
                            range: callRange,
                            pathScope: { kind: 'all' },
                            kindTag: 'nested_shared_mutation',
                            reason
                        })
                        iterGraph.addTaint(new Set([dynId]), {
                            uri: sc.uri,
                            range: callRange,
                            expression: sharedVar,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'all',
                            reason
                        })
                        targetEnv.replaceVersions(sharedVar, new Set([dynId]))
                    }
                }
            }

            const invalidateHandleArgIfNeeded = (
                argExpr: FieldExpr,
                argVs: VersionSet,
                targetEnv: FieldVarEnv,
                callRange: Range,
                callExprText: string
            ): void => {
                if (argVs.size === 0 || !isHandleVersion(argVs)) return
                const reason = `Handle class instance passed to "${callExprText}" may have properties mutated by reference.`
                iterGraph.addTaint(argVs, {
                    uri: sc.uri,
                    range: callRange,
                    expression: callExprText,
                    pathScope: { kind: 'all' },
                    kind: 'unknown_origin_access',
                    role: 'all',
                    reason
                })
                if (argExpr.kind === 'var') {
                    const liveVs = targetEnv.getVersions(argExpr.name) ?? argVs
                    if (liveVs.size > 0) {
                        const dynId = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dyn_handle'),
                            prev: liveVs,
                            sourceVersions: new Set(),
                            keyExpr: callExprText,
                            uri: sc.uri,
                            range: callRange,
                            pathScope: { kind: 'all' },
                            kindTag: 'unknown_origin_access',
                            reason
                        })
                        targetEnv.replaceVersions(argExpr.name, new Set([dynId]))
                    }
                } else if (argExpr.kind === 'dotted_access') {
                    const rootVs = targetEnv.getVersions(argExpr.rootName)
                    if (rootVs != null && rootVs.size > 0) {
                        const subScope: PathScope = { kind: 'subtree', path: argExpr.path }
                        iterGraph.addTaint(rootVs, {
                            uri: sc.uri,
                            range: callRange,
                            expression: callExprText,
                            pathScope: subScope,
                            kind: 'unknown_origin_access',
                            role: 'all',
                            reason
                        })
                        const dynId = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dyn_handle'),
                            prev: rootVs,
                            sourceVersions: new Set(),
                            keyExpr: callExprText,
                            uri: sc.uri,
                            range: callRange,
                            pathScope: subScope,
                            kindTag: 'unknown_origin_access',
                            reason
                        })
                        targetEnv.replaceVersions(argExpr.rootName, new Set([dynId]))
                    }
                }
            }

            // Attach nested-shared mutation/read taints at scope exit as a safety net alongside inline call/write taints.
            const attachScopeTaints = (targetEnv: FieldVarEnv): void => {
                for (const sharedVar of sc.nestedSharedVars) {
                    const vs = targetEnv.getVersions(sharedVar)
                    if (vs == null || vs.size === 0) continue
                    if (sc.nestedMutatedVars.has(sharedVar)) {
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: sc.range,
                            expression: sharedVar,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'all',
                            reason: `Shared variable "${sharedVar}" is mutated inside a nested or enclosing function in ${sc.qualifiedName}.`
                        })
                    } else {
                        const reason = `Shared variable "${sharedVar}" is captured and read by a nested function in ${sc.qualifiedName}.`
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: sc.range,
                            expression: sharedVar,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'reader',
                            reason
                        })
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: sc.range,
                            expression: sharedVar,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'existence_check',
                            reason
                        })
                    }
                }
            }

            const getVarVersions = (curEnv: FieldVarEnv, name: string, range: Range): VersionSet => {
                const existing = curEnv.getVersions(name)
                if (existing != null && existing.size > 0) {
                    return existing
                }
                // Uninitialized or inherited/external identifier
                const unkId = iterGraph.addNode({
                    kind: 'unknown',
                    id: iterGraph.allocId('unk_var'),
                    uri: sc.uri,
                    range,
                    originClass: 'opaque_expr',
                    inputVersions: new Set(),
                    reason: `Variable "${name}" has no statically proven prior assignment in ${sc.qualifiedName}.`
                })
                return new Set([unkId])
            }

            const rangeKey = (r: Range): string =>
                `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`

            const makeAccessSiteKey = (
                effUri: string,
                effRange: Range,
                role: 'producer' | 'reader' | 'existence_check',
                syntaxKind: FieldOccurrenceSyntaxKind,
                sourceSiteRange: Range,
                path: readonly string[]
            ): string => {
                const callCtx = helperContext != null
                    ? `${helperContext.callSiteUri}|${rangeKey(helperContext.callSiteRange)}|${helperContext.helperName}`
                    : ''
                return `${effUri}|${rangeKey(effRange)}|${sc.scopeKey}|${rangeKey(sourceSiteRange)}|${callCtx}|${role}|${syntaxKind}|${pathToKey(path)}`
            }

            const unmodeledLoopBase = (curEnv: FieldVarEnv, rootVarName: string | undefined): VersionSet | undefined => {
                if (rootVarName == null || scopeState.activeKeySubst?.has(rootVarName) === true || scopeState.activeLambdaParams.has(rootVarName)) {
                    return undefined
                }
                return curEnv.getUnmodeledLoopInputs(rootVarName)
            }

            const unmodeledLoopTargetForBase = (baseExpr: FieldExpr, curEnv: FieldVarEnv): UnmodeledLoopTarget | undefined => {
                let cur: FieldExpr = baseExpr
                const suffixSegs: string[] = []
                while (cur.kind === 'indexed_access' || cur.kind === 'orderfields') {
                    if (cur.kind === 'indexed_access') {
                        const segs: string[] = []
                        for (const seg of cur.trailingSegments) {
                            if (seg.kind !== 'static') {
                                suffixSegs.length = 0
                                segs.length = 0
                                break
                            }
                            segs.push(seg.name)
                        }
                        suffixSegs.unshift(...segs)
                    }
                    cur = cur.base
                }
                let rootName: string | undefined
                let prefix: readonly string[] = []
                if (cur.kind === 'var') {
                    rootName = cur.name
                } else if (cur.kind === 'dotted_access') {
                    rootName = cur.rootName
                    prefix = cur.path
                } else if (cur.kind === 'call' && cur.calleeComponents.length >= 1) {
                    rootName = cur.calleeComponents[0].name
                    prefix = cur.calleeComponents.slice(1).map(c => c.name)
                }
                const headers = unmodeledLoopBase(curEnv, rootName)
                if (headers == null || headers.size === 0) {
                    return undefined
                }
                return {
                    headers,
                    prefix: suffixSegs.length > 0 ? [...prefix, ...suffixSegs] : prefix
                }
            }

            const unmodeledLoopTargetFromVar = (curEnv: FieldVarEnv, rootVarName: string | undefined): UnmodeledLoopTarget | undefined => {
                const headers = unmodeledLoopBase(curEnv, rootVarName)
                return headers != null && headers.size > 0 ? { headers, prefix: [] } : undefined
            }

            const unmodeledLoopRecordFields = (target: UnmodeledLoopTarget | undefined): Pick<UnlinkedAccessRecord, 'unmodeledLoopHeaders' | 'unmodeledLoopPrefix'> =>
                target != null
                    ? {
                            unmodeledLoopHeaders: target.headers,
                            unmodeledLoopPrefix: target.prefix.length > 0 ? target.prefix : undefined
                        }
                    : {}

            const unmodeledLoopInputsForValue = (expr: FieldExpr, curEnv: FieldVarEnv): VersionSet | undefined => {
                let cur: FieldExpr = expr
                while (cur.kind === 'orderfields') {
                    cur = cur.base
                }
                return cur.kind === 'var' ? unmodeledLoopBase(curEnv, cur.name) : undefined
            }

            const resolveFieldCallKeyPath = (
                expr: Extract<FieldExpr, { kind: 'setfield' | 'getfield' }>,
                keyArgExprs: readonly FieldExpr[]
            ): {
                readonly items: readonly KeyLiteralItem[]
                readonly path: readonly string[]
                readonly lastKey: KeyLiteralItem
                readonly viaSubst: boolean
            } | null => {
                let items: readonly KeyLiteralItem[] | undefined =
                    !expr.isDynamicOrIndexed && expr.literalPath != null && expr.literalPath.length > 0
                        ? expr.literalPath
                        : undefined
                let viaSubst = false
                if (items == null && scopeState.activeKeySubst != null && keyArgExprs.length > 0) {
                    const substPath: KeyLiteralItem[] = []
                    for (const kArg of keyArgExprs) {
                        if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                            substPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
                        } else if (kArg.kind === 'var') {
                            const substItem = scopeState.activeKeySubst.get(kArg.name)
                            if (substItem == null) {
                                return null
                            }
                            substPath.push(substItem)
                            viaSubst = true
                        } else {
                            return null
                        }
                    }
                    items = substPath
                }
                if (items == null || items.length === 0 || !items.every(k => isValidMatlabFieldName(k.key))) {
                    return null
                }
                return {
                    items,
                    path: items.map(k => k.key),
                    lastKey: items[items.length - 1],
                    viaSubst
                }
            }

            const canDeferSpecializedKeyArgs = (keyArgExprs: readonly FieldExpr[], baseVs: VersionSet): boolean =>
                isUnspecializedLocalHelper &&
                keyArgExprs.length > 0 &&
                keyArgExprs.every(kArg =>
                    (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) ||
                    (kArg.kind === 'var' && scopeState.specializedKeyParamNames.has(kArg.name))
                ) &&
                hasParamDependency(baseVs)

            const recordFieldPathCursors = (
                items: readonly KeyLiteralItem[],
                path: readonly string[],
                receiver: FieldReceiver,
                cursorKind: RecordedCursorSite['cursorKind'],
                versions: VersionSet,
                viaSubst: boolean
            ): void => {
                if (viaSubst && helperContext != null) {
                    return
                }
                for (let i = 0; i < items.length; i++) {
                    if (shouldRecordUsageCursor(items[i].range)) {
                        iterCursors.push({
                            range: items[i].range,
                            ...receiver,
                            path: path.slice(0, i + 1),
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind,
                            versions
                        })
                    }
                }
            }

            const emitAccess = (
                role: 'reader' | 'existence_check',
                baseVersions: VersionSet,
                path: readonly string[],
                rootVarName: string,
                occRange: Range,
                exprText: string,
                syntaxKind: FieldOccurrenceSyntaxKind,
                conditional: boolean,
                sourceSiteRange: Range = occRange,
                unmodeledTarget?: UnmodeledLoopTarget,
                linkedEnumeration = false
            ): RecordedAccessVisit => {
                const effUri = helperContext?.callSiteUri ?? sc.uri
                const effRange = helperContext?.callSiteRange ?? occRange
                const effExpr = helperContext?.callSiteExpr ?? exprText
                const effKind: FieldOccurrenceSyntaxKind = helperContext != null
                    ? (role === 'reader' ? 'helper_read' : 'helper_existence_check')
                    : syntaxKind
                const occ: FieldPathOccurrence = {
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    enclosingScope: sc.qualifiedName,
                    syntaxKind: effKind,
                    matchRole: 'exact',
                    conditional,
                    viaHelper: helperContext?.helperName
                }
                const visit = recordAccessVisit(
                    makeAccessSiteKey(effUri, effRange, role, effKind, sourceSiteRange, path),
                    role,
                    baseVersions,
                    path,
                    occ,
                    rootVarName,
                    conditional
                )
                // The dynamic site already carries the uncertainty. A concrete
                // instance of that site belongs only to the supplying argument.
                if (linkedEnumeration) return visit
                const fromUnmodeled = unmodeledTarget != null
                const label = role === 'reader' ? 'Read' : 'Existence check'
                iterUnlinked.push({
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    role,
                    isDynamic: false,
                    path,
                    baseVersions,
                    ...unmodeledLoopRecordFields(unmodeledTarget),
                    reason: fromUnmodeled
                        ? `${label} "${effExpr}" through unmodeled serial for-loop element.`
                        : `Unlinked ${label.toLowerCase()} "${effExpr}".`
                })
                return visit
            }

            const recordPossibleThrow = (targetEnv: FieldVarEnv): void => {
                if (scopeState.activeThrowEnvs != null) {
                    scopeState.activeThrowEnvs.push(targetEnv.clone())
                }
            }

            const isSinglePosIntLiteralArg = (exprs: readonly FieldExpr[]): boolean =>
                exprs.length === 1 &&
                exprs[0].kind === 'literal' &&
                exprs[0].numericValue != null &&
                Number.isInteger(exprs[0].numericValue) &&
                exprs[0].numericValue >= 1

            const isScalarIndexExpr = (e: FieldExpr): boolean =>
                (e.kind === 'literal' && e.numericValue != null && Number.isInteger(e.numericValue) && e.numericValue >= 1) ||
                (e.kind === 'var' && scopeState.scalarCounters.has(e.name))

            const isSingleScalarIndexArg = (exprs: readonly FieldExpr[]): boolean =>
                exprs.length >= 1 && exprs.every(isScalarIndexExpr)

            const isPotentialCslArg = (arg: FieldExpr, curEnv: FieldVarEnv): boolean => {
                if (arg.kind === 'indexed_access') {
                    if (arg.indexKind === 'brace') {
                        if (!isSingleScalarIndexArg(arg.indexExprs)) return true
                        if (arg.trailingSegments.length > 0) {
                            if (arg.base.kind !== 'var' || !arg.trailingSegments.every(seg => seg.kind === 'static')) {
                                return true
                            }
                            const baseVs = curEnv.getVersions(arg.base.name)
                            const layout = baseVs != null ? iterGraph.cellLayout(baseVs) : null
                            const cellRes = layout != null
                                ? { versions: readCellSlots(layout, arg.indexExprs, scopeState.scalarCounters), frame: null }
                                : (baseVs != null ? iterGraph.cellContentsWithFrame(baseVs, null) : undefined)
                            const slotVs = cellRes?.versions
                            const slotFrame = cellRes?.frame ?? null
                            const trailPrefix = arg.trailingSegments
                                .slice(0, -1)
                                .map(seg => seg.kind === 'static' ? seg.name : '')
                            if (slotVs != null && slotVs.size > 0) {
                                if (isDefiniteNonScalarStruct(slotVs, [], true, slotFrame)) return true
                                if (trailPrefix.length > 0 && isDefiniteNonScalarStruct(slotVs, trailPrefix, true, slotFrame)) {
                                    return true
                                }
                                if (!iterGraph.isScalarStructValue(slotVs, trailPrefix, undefined, slotFrame)) {
                                    return true
                                }
                            }
                        }
                    }
                    if (arg.indexKind === 'paren' && arg.trailingSegments.length > 0 && (
                        !isSingleScalarIndexArg(arg.indexExprs) || arg.trailingSegments.length > 1
                    )) return true
                    if (arg.trailingSegments.some((seg, idx) =>
                        seg.kind === 'index' && (
                            (seg.indexKind === 'brace' && !isSingleScalarIndexArg(seg.indexExprs)) ||
                            (seg.indexKind === 'paren' && idx < arg.trailingSegments.length - 1 && !isSingleScalarIndexArg(seg.indexExprs))
                        )
                    )) return true
                }
                if (arg.kind === 'dotted_access') {
                    const rootVs = curEnv.getVersions(arg.rootName)
                    if (rootVs != null && isDefiniteNonScalarStruct(rootVs, [], true)) return true
                    if (rootVs != null && arg.path.length > 1) {
                        if (isDefiniteNonScalarStruct(rootVs, arg.path.slice(0, -1), true)) return true
                    }
                }
                if (arg.kind === 'dynamic_field') {
                    if (arg.base.kind === 'var') {
                        const baseVs = curEnv.getVersions(arg.base.name)
                        if (baseVs != null && isDefiniteNonScalarStruct(baseVs, [], true)) return true
                    } else if (arg.base.kind === 'dotted_access') {
                        const r = curEnv.getVersions(arg.base.rootName)
                        if (r != null && (isDefiniteNonScalarStruct(r, [], true) || isDefiniteNonScalarStruct(r, arg.base.path, true))) return true
                    }
                }
                return false
            }

            const evalExpr = (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv, suppressBaseRead = false): VersionSet => {
                const result = evalExprBody(expr, conditional, curEnv, suppressBaseRead)
                if (expr.kind !== 'var' && expr.kind !== 'call' && expr.kind !== 'unary_not' && fieldCalls.mayThrowExprSelf(sc, expr)) {
                    recordPossibleThrow(curEnv)
                }
                return result
            }

            const selectedFields = new WeakMap<VersionSet, { name: string, values: Map<string, VersionSet> }>()
            const bindStructs = (env: FieldVarEnv, facts: ReturnType<FieldStructGuards['after']>, range: Range): void => {
                if (facts.length === 0) return
                const paths = new Map<string, Set<string>>()
                for (const fact of facts) {
                    const known = paths.get(fact.name) ?? new Set<string>()
                    known.add(pathToKey(fact.path))
                    paths.set(fact.name, known)
                }
                for (const [name, structPaths] of paths) {
                    const from = env.getVersions(name)
                    if (from == null || from.size === 0 || !isTrackableLocalVar(sc, name)) continue
                    const id = iterGraph.addNode({
                        kind: 'copy', id: iterGraph.allocId('validated_struct'), from, structPaths, uri: sc.uri, range
                    })
                    env.assign(name, new Set([id]))
                }
            }
            const validatedValues = new Set<VersionId>()
            const validatedNonCellValues = new Set<VersionId>()
            const validatedCopies = new Map<string, VersionId>()
            const isValidatedSet = (vs: VersionSet, requireNonCell: boolean): boolean => {
                const stack = [...vs]
                const seen = new Set<VersionId>()
                while (stack.length > 0) {
                    const id = stack.pop() as VersionId
                    if (seen.has(id)) continue
                    seen.add(id)
                    if (requireNonCell ? validatedNonCellValues.has(id) : validatedValues.has(id)) continue
                    const node = iterGraph.nodes.get(id)
                    if (node?.kind === 'copy' && node.nonScalarReplica !== true && node.from.size > 0) {
                        for (const f of node.from) stack.push(f)
                        continue
                    }
                    if (node?.kind === 'branch_join' && node.unmodeledAlternative !== true) {
                        for (const branch of node.branches) {
                            for (const b of branch) stack.push(b)
                        }
                        continue
                    }
                    return false
                }
                return true
            }
            let suppressArithmeticRefineDepth = 0
            const withSuppressedArithmeticRefine = <T>(fn: () => T): T => {
                suppressArithmeticRefineDepth += 1
                try {
                    return fn()
                } finally {
                    suppressArithmeticRefineDepth -= 1
                }
            }
            const structVectors = new Set<VersionId>()
            const emptyReplicas = new Set<VersionId>()
            const replicas = new Set<VersionId>()
            const isVectorView = (versions: VersionSet, replicated = false): boolean => {
                const stack = [...versions]
                let guarded = false
                const seen = new Set<VersionId>()
                while (stack.length > 0) {
                    const id = stack.pop() as VersionId
                    if ((replicated ? replicas : structVectors).has(id)) {
                        guarded = true
                        continue
                    }
                    if (seen.has(id)) continue
                    seen.add(id)
                    const node = iterGraph.nodes.get(id)
                    if (node?.kind === 'copy') stack.push(...node.from)
                    else if (node?.kind === 'branch_join' && node.unmodeledAlternative !== true) {
                        for (const branch of node.branches) stack.push(...branch)
                    } else if (replicated || !emptyReplicas.has(id)) return false
                }
                return guarded
            }
            // Calls in this evaluation can share the same substituted value graph.
            // Each call still records its own argument edges and return nodes.
            const boundOutputs = new Map<string, VersionSet[]>()
            const boundLazyOutputs = new Map<string, VersionSet[]>()
            const cacheHits = new Map<FieldExpr, VersionSet>()
            const comparedSlices = new Set<FieldExpr>()
            const callbackRows = new WeakMap<FieldExpr, VersionSet>()
            const projectedCells = new Map<VersionId, { layout: CellLayout, keys: string[] }>()
            const recordComparedSlices = (args: readonly FieldExpr[], numeric = false): void => {
                for (const arg of args.slice(0, 2)) {
                    const values = numeric && arg.kind === 'composite' ? arg.subExprs : [arg]
                    for (const v of values) {
                        if (v.kind === 'indexed_access' && v.indexKind === 'paren' && v.trailingSegments.length === 0 &&
                            (!numeric || v.base.kind === 'dotted_access' || v.indexExprs.some(e => e.kind === 'composite' && e.rawText.trim() === ':')) &&
                            (v.base.kind === 'var' || v.base.kind === 'dotted_access')) comparedSlices.add(v)
                    }
                }
            }
            const refineNonStruct = (env: FieldVarEnv, arg: Extract<FieldExpr, { kind: 'var' }>, isNonCell = true): void => {
                const from = env.getVersions(arg.name)
                if (from == null || from.size === 0) return
                if (isValidatedSet(from, isNonCell)) return
                // Unwrap untainted previously-validated copy nodes and transparent branch joins so loop iterations converge cleanly.
                const unwrapped = new Set<VersionId>()
                const stack = [...from]
                const seen = new Set<VersionId>()
                while (stack.length > 0) {
                    const id = stack.pop() as VersionId
                    if (seen.has(id)) continue
                    seen.add(id)
                    const node = iterGraph.nodes.get(id)
                    if (!iterGraph.nodeTaints.has(id) && node?.kind === 'copy' && validatedValues.has(id) &&
                        node.structPaths == null && node.cellInput !== true && node.nonScalarReplica !== true) {
                        for (const f of node.from) stack.push(f)
                    } else if (!iterGraph.nodeTaints.has(id) && node?.kind === 'branch_join' && node.unmodeledAlternative !== true) {
                        for (const branch of node.branches) {
                            for (const b of branch) stack.push(b)
                        }
                    } else {
                        unwrapped.add(id)
                    }
                }
                const targetFrom = unwrapped.size > 0 ? unwrapped : from
                const cacheKey = `${isNonCell ? '1' : '0'}:${[...targetFrom].sort().join(',')}`
                let id = validatedCopies.get(cacheKey)
                if (id == null) {
                    id = iterGraph.addNode({ kind: 'copy', id: iterGraph.allocId('validated'), uri: sc.uri, range: arg.range, from: targetFrom })
                    validatedValues.add(id)
                    if (isNonCell) validatedNonCellValues.add(id)
                    validatedCopies.set(cacheKey, id)
                }
                env.assign(arg.name, new Set([id]))
            }
            const immediateCallbacks = new Set<FieldExpr>()
            const testClass = sc.scope instanceof MatlabFunctionScopeInfo && sc.scope.parentScope instanceof MatlabClassdefInfo &&
                sc.scope.parentScope.baseClasses.some(b => b.name === 'matlab.unittest.TestCase')
                ? sc.scope.parentScope
                : null
            const markImmediateCallback = (callee: string, args: readonly FieldExpr[]): FieldExpr | undefined => {
                const callback = args[0]
                // TestCase assertions call their literal zero-argument handle
                // synchronously. Its body still receives ordinary call analysis.
                if (testClass == null || sc.inputParams[0] !== 'testCase' || callback?.kind !== 'anonymous_func' ||
                    callback.params.length !== 0 || callback.bodyExpr.kind !== 'call') return
                const method = /^testCase\.((?:verify|assert)(?:Error|Warning|WarningFree))$/.exec(callee)?.[1]
                if (method == null || testClass.classInfo.functionScopes.has(method)) return
                immediateCallbacks.add(callback)
                // A warning-free qualification forwards the handle's output.
                // Keep other assertions and replaced receivers opaque.
                if (method.endsWith('WarningFree') && args.length === 1 && isGuaranteedSelfReceiver) {
                    const writes = new Set<string>()
                    collectWrittenVarsInStmts(sc.statements, writes)
                    if (!writes.has('testCase')) return callback.bodyExpr
                }
            }
            const evalExprBody = (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv, suppressBaseRead = false): VersionSet => {
                switch (expr.kind) {
                    case 'literal':
                        return new Set()
                    case 'var': {
                        if (scopeState.activeLambdaParams.has(expr.name)) return curEnv.getVersions(expr.name) ?? new Set()
                        if (scopeState.activeKeySubst?.has(expr.name) === true) {
                            return new Set()
                        }
                        if (
                            !curEnv.hasBinding(expr.name) &&
                            !sc.localVarNames.has(expr.name) &&
                            !sc.globalVars.has(expr.name) &&
                            !sc.persistentVars.has(expr.name)
                        ) {
                            const resolvedBare = fieldCalls.getBound(sc, expr.name)
                            if (resolvedBare != null && resolvedBare !== 'external' && resolvedBare !== 'ambiguous' && resolvedBare !== 'unavailable') {
                                const outs = evalCallExpr({
                                    kind: 'call',
                                    calleeName: expr.name,
                                    calleeComponents: [{ name: expr.name, range: expr.range }],
                                    args: [],
                                    isCommandSyntax: false,
                                    range: expr.range,
                                    rawText: expr.name
                                }, conditional, curEnv, 1)
                                return outs[0] ?? new Set()
                            }
                        }
                        // A definite non-struct value has no version. Keep it distinct from an unbound input.
                        const primitive = (curEnv.isDefinitelyAssigned(expr.name) && !curEnv.hasVersions(expr.name)) ||
                            (curEnv.getVersions(expr.name)?.size === 0 && sc.localVarNames.has(expr.name) && !sc.hasSelfWorkspaceMutation && !sc.hasCallerWorkspaceMutation)
                        const unmodeledLoopInputs = !suppressBaseRead ? curEnv.getUnmodeledLoopInputs(expr.name) : undefined
                        const varVs = unmodeledLoopInputs != null && unmodeledLoopInputs.size > 0 && !curEnv.hasVersions(expr.name)
                            ? new Set([iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('loop_elem'),
                                container: unmodeledLoopInputs,
                                uri: sc.uri,
                                range: expr.range,
                                originClass: 'aggregate_element',
                                inputVersions: unmodeledLoopInputs,
                                reason: `Loop variable "${expr.name}" iterates over an unmodeled aggregate in ${sc.qualifiedName}.`
                            })])
                            : (!suppressBaseRead && primitive &&
                                curEnv.getUnmodeledLoopInputs(expr.name) == null && isTrackableLocalVar(sc, expr.name)
                                    ? new Set<VersionId>()
                                    : getVarVersions(curEnv, expr.name, expr.range))
                        if (
                            !curEnv.isDefinitelyAssigned(expr.name) &&
                            !sc.globalVars.has(expr.name) &&
                            !sc.persistentVars.has(expr.name)
                        ) {
                            recordPossibleThrow(curEnv)
                        }
                        if (
                            curEnv.hasBinding(expr.name) ||
                            sc.localVarNames.has(expr.name) ||
                            sc.globalVars.has(expr.name) ||
                            sc.persistentVars.has(expr.name)
                        ) {
                            if (shouldRecordStructCursor(expr.range)) {
                                iterCursors.push({
                                    range: expr.range,
                                    rootVarName: expr.name,
                                    prefixPath: [],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'var_read',
                                    guardedValues: cacheHits.get(expr),
                                    versions: varVs
                                })
                            }
                        }
                        return varVs
                    }
                    case 'dotted_access': {
                        const rootVs = getVarVersions(curEnv, expr.rootName, expr.componentRanges[0])
                        if (shouldRecordStructCursor(expr.componentRanges[0])) {
                            iterCursors.push({
                                range: expr.componentRanges[0],
                                rootVarName: expr.rootName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'dotted_root',
                                versions: rootVs
                            })
                        }
                        // Record cursor site for each field segment in the dotted chain!
                        for (let i = 0; i < expr.path.length; i++) {
                            const componentRange = expr.componentRanges[i + 1]
                            if (!shouldRecordUsageCursor(componentRange) && !shouldRecordStructCursor(componentRange)) continue
                            const prefixPath = expr.path.slice(0, i + 1)
                            if (shouldRecordUsageCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: expr.rootName,
                                    path: prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'read',
                                    versions: rootVs
                                })
                            }
                            if (shouldRecordStructCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: expr.rootName,
                                    prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'dotted_segment',
                                    versions: rootVs
                                })
                            }
                        }
                        if (!suppressBaseRead) {
                            emitAccess(
                                'reader',
                                rootVs,
                                expr.path,
                                expr.rootName,
                                expr.componentRanges[expr.componentRanges.length - 1],
                                expr.rawText,
                                'dotted_read',
                                conditional,
                                undefined,
                                unmodeledLoopTargetFromVar(curEnv, expr.rootName)
                            )
                        }
                        return internProject(rootVs, expr.path, sc.uri, expr.range)
                    }
                    case 'dynamic_field': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const loop = fieldLoops.get(expr)
                        if (loop != null && expr.base.kind === 'var') {
                            const owner = expr.base.name
                            if (loop.recursive && helperContext == null) {
                                const visit = { read: expr.range, names: loop.names.range }
                                iterGraph.recursiveVisits.set(visit.read, visit)
                                iterGraph.recursiveVisits.set(visit.names, visit)
                            }
                            const visitFields = (source: VersionSet, path: readonly string[], key: string): void => {
                                const full = [...path, key]
                                emitAccess('reader', source, full, owner, expr.range, expr.rawText, 'helper_read', true, expr.range, undefined, true)
                                emitAccess('existence_check', source, full, owner, loop.names.range, loop.names.rawText, 'helper_existence_check',
                                    true, loop.names.range, undefined, true)
                            }
                            const concrete = !hasParamDependency(baseVs) && baseVs.size > 0
                            const known = concrete ? iterGraph.collectKnownTopLevelKeys(baseVs) : undefined
                            if (known?.isComplete === true && !loop.recursive) {
                                const values = new Set<VersionId>()
                                for (const key of known.keys) {
                                    visitFields(baseVs, [], key)
                                    for (const id of iterGraph.projectVersions(baseVs, [key], sc.uri, expr.range)) values.add(id)
                                }
                                return values
                            }
                            // Callers may be analyzed later. Bind each concrete value separately,
                            // retaining the original uncertainty for dynamic and recursive inputs.
                            finishEnumerations.push(() => iterGraph.visitEnumeratedFields(baseVs, loop.recursive, (source, path, key) => {
                                visitFields(source, path, key)
                                if (loop.recursive && [...baseVs].some(id => iterGraph.nodes.get(id)?.kind === 'param')) {
                                    visitFields(baseVs, path, key)
                                }
                            }))
                        }
                        // Check parametric key substitution!
                        const subst = keyAt(expr.keyExpr, curEnv)
                        const choices = subst == null
                            ? keyFacts.selector(sc, expr.keyExpr) ?? keyFacts.domains.names(sc, expr.keyExpr) ?? missingNamesAt(expr.keyExpr, curEnv)
                            : undefined
                        if (choices != null) {
                            const result = new Set<VersionId>()
                            const values = new Map<string, VersionSet>()
                            for (const key of choices) {
                                emitAccess('reader', baseVs, [key], fieldReceiver(expr.base).rootVarName,
                                    expr.keyRange, expr.rawText, 'helper_read', true, expr.range,
                                    unmodeledLoopTargetForBase(expr.base, curEnv))
                                const projected = iterGraph.projectVersions(baseVs, [key], sc.uri, expr.range)
                                values.set(key, projected)
                                for (const id of projected) result.add(id)
                            }
                            if (expr.keyExpr.kind === 'var') selectedFields.set(result, { name: expr.keyExpr.name, values })
                            return result
                        }
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return new Set()
                            }
                            const receiver = fieldReceiver(expr.base)
                            if (helperContext == null) {
                                if (shouldRecordUsageCursor(subst.range)) {
                                    iterCursors.push({
                                        range: subst.range,
                                        ...receiver,
                                        path: [subst.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'helper_key',
                                        versions: baseVs
                                    })
                                }
                            }
                            emitAccess(
                                'reader',
                                baseVs,
                                [subst.key],
                                receiver.rootVarName,
                                subst.range,
                                expr.rawText,
                                'helper_read',
                                conditional,
                                expr.range,
                                unmodeledLoopTargetForBase(expr.base, curEnv)
                            )
                            return iterGraph.projectVersions(baseVs, [subst.key], sc.uri, expr.range)
                        }
                        if (expr.keyVarName != null && scopeState.specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                            // Handled by per-call-site specialization; do not taint symbolic struct params when no unspecialized call exists
                            return new Set()
                        }
                        evalExpr(expr.keyExpr, conditional, curEnv)
                        if (shouldRecordUsageCursor(expr.keyRange)) {
                            iterCursors.push({
                                range: expr.keyRange,
                                rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                path: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'unsupported',
                                versions: baseVs,
                                unsupportedReason: `Dynamic field selector "${expr.rawText}" cannot be statically targeted.`
                            })
                        }
                        const excluded = keyFacts.excluded.get(expr)
                        if (excluded != null) iterGraph.excludedKeys.set(expr.range, excluded)
                        const reason = `Dynamic field read "${expr.rawText}".`
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'dynamic_field_access',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere) {
                            const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: true,
                                possibleKeys: namesAt(expr.keyExpr, curEnv) ?? keyFacts.argumentNames(sc, expr.keyExpr),
                                directMember: true,
                                path: [],
                                baseVersions: baseVs,
                                ...unmodeledLoopRecordFields(unmodeledTarget),
                                reason
                            })
                        }
                        const dynProj = iterGraph.addNode({
                            kind: 'dynamic_project',
                            id: iterGraph.allocId('dynproj'),
                            base: baseVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            reason
                        })
                        return new Set([dynProj])
                    }
                    case 'indexed_access': {
                        if (expr.indexKind === 'paren') {
                            const body = markImmediateCallback(expr.rawText.split('(', 1)[0].trim(), expr.indexExprs)
                            if (body != null && expr.trailingSegments.length === 0) return evalExpr(body, conditional, curEnv)
                        }
                        if (isGuaranteedSelfReceiver && expr.indexKind === 'paren' && expr.trailingSegments.length === 0 &&
                            expr.base.kind === 'dotted_access' && expr.base.rootName === sc.inputParams[0] &&
                            !scopeState.activeLambdaParams.has(expr.base.rootName) && expr.base.path.length === 1) {
                            const method = fieldCalls.privateStaticCall(sc, expr.base.path[0])
                            if (method != null) {
                                const call = {
                                    kind: 'call' as const,
                                    calleeName: method.qualifiedName,
                                    calleeComponents: [],
                                    args: expr.indexExprs,
                                    isCommandSyntax: false,
                                    range: expr.range,
                                    rawText: expr.rawText
                                }
                                return evalCallExprUnchecked(call, conditional, curEnv, 1, method)[0]
                            }
                        }
                        const handle = fieldCalls.handle(sc, expr)
                        if (handle != null) {
                            return evalCallExprUnchecked({
                                kind: 'call',
                                calleeName: handle.qualifiedName,
                                calleeComponents: [],
                                args: expr.indexExprs,
                                isCommandSyntax: false,
                                range: expr.range,
                                rawText: expr.rawText
                            }, true, curEnv, 1, handle)[0]
                        }
                        // A method on a formal receiver is parsed as indexing.
                        const isTestCaseAssertion = expr.indexKind === 'paren' && expr.trailingSegments.length === 0 &&
                            expr.base.kind === 'dotted_access' &&
                            expr.base.rootName === 'testCase' && sc.inputParams.includes(expr.base.rootName) &&
                            /^(verify|assert|assume|fatalAssert)/.test(expr.base.path.join('.'))
                        if (isTestCaseAssertion && /Equal$/.test(expr.base.kind === 'dotted_access' ? expr.base.path.join('.') : '')) {
                            recordComparedSlices(expr.indexExprs)
                        }
                        const taintCallIndexArg = (idx: FieldExpr, idxVs: VersionSet, includePositional: boolean, outInputs?: Set<VersionId>): void => {
                            if (idxVs.size === 0) return
                            const nonValidated = [...idxVs].filter(id => !isValidatedSet(new Set([id]), false))
                            if (nonValidated.length === 0) return
                            if (idx.kind === 'name_value_arg' || includePositional) {
                                const targetSet = new Set(nonValidated)
                                const taintBase = {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' as const },
                                    kind: 'unresolved_call_edge' as const,
                                    reason: idx.kind === 'name_value_arg'
                                        ? `Struct value passed via named argument "${idx.rawText}" to unmodeled method/handle call "${expr.rawText}".`
                                        : `Struct value passed as positional argument "${'rawText' in idx ? idx.rawText : idx.kind}" to unmodeled method/handle call "${expr.rawText}".`
                                }
                                iterGraph.addTaint(targetSet, { ...taintBase, role: 'reader' })
                                iterGraph.addTaint(targetSet, { ...taintBase, role: 'existence_check' })
                                if (outInputs != null) {
                                    for (const id of targetSet) outInputs.add(id)
                                }
                            }
                        }
                        const baseVs = evalExpr(expr.base, conditional, curEnv)
                        const evaluatedIdxArgs: Array<{ readonly idx: FieldExpr, readonly vs: VersionSet }> = []
                        for (const idx of expr.indexExprs) {
                            const idxVs = evalExpr(idx, conditional, curEnv)
                            evaluatedIdxArgs.push({ idx, vs: idxVs })
                        }
                        // A direct slice passed to a read-only comparison has no
                        // field selector. Only take the shortcut when no argument carries
                        // tracked versions/named args and no shared/global state or callable handle can run.
                        if (
                            comparedSlices.has(expr) &&
                            evaluatedIdxArgs.every(({ idx, vs }) => idx.kind !== 'name_value_arg' && vs.size === 0) &&
                            sc.nestedSharedVars.size === 0 &&
                            sc.globalVars.size === 0 &&
                            !isHandleVersion(baseVs)
                        ) {
                            return baseVs
                        }
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && expr.base.kind === 'var' &&
                            expr.indexExprs.length === 1 && isVectorView(baseVs)) {
                            const isSingleLiteralOne = isSinglePosIntLiteralArg(expr.indexExprs) &&
                                expr.indexExprs[0].kind === 'literal' && expr.indexExprs[0].numericValue === 1
                            if (isSingleLiteralOne && iterGraph.isScalarStructValue(baseVs, [])) {
                                return baseVs
                            }
                            const sliceId = iterGraph.addNode({
                                kind: 'copy',
                                id: iterGraph.allocId('vec_slice'),
                                from: baseVs,
                                nonScalarReplica: true,
                                uri: sc.uri,
                                range: expr.range
                            })
                            structVectors.add(sliceId)
                            return new Set([sliceId])
                        }
                        // A static selection on a function result has no intervening array index.
                        if (expr.base.kind === 'call' && expr.indexKind === 'paren' && expr.indexExprs.length === 0 &&
                            expr.trailingSegments.length > 0 && expr.trailingSegments.every(s => s.kind === 'static') &&
                            typeof fieldCalls.getBound(sc, expr.base.calleeName) === 'object') {
                            const path = expr.trailingSegments.map(s => s.name)
                            const range = expr.trailingSegments[path.length - 1].range
                            emitAccess('reader', baseVs, path, '<expr>', range, expr.rawText, 'dotted_read', conditional)
                            return iterGraph.projectVersions(baseVs, path, sc.uri, range)
                        }
                        const parenArgInputs = new Set<VersionId>()
                        if (!isTestCaseAssertion) {
                            for (const { idx, vs } of evaluatedIdxArgs) {
                                taintCallIndexArg(idx, vs, expr.indexKind === 'paren', parenArgInputs)
                            }
                        }
                        if (expr.indexKind === 'brace' && expr.trailingSegments.length === 0) {
                            const channel = expr.base.kind === 'var' ? retainedCells.get(expr.base.name) : undefined
                            if (channel != null && expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'var') {
                                return new Set([payloads.bind(channel, undefined)])
                            }
                            const layout = iterGraph.cellLayout(baseVs)
                            if (layout != null) {
                                const values = readCellSlots(layout, expr.indexExprs, scopeState.scalarCounters)
                                if (values != null) return values
                                // A logical mask selects one record only when the projection
                                // belongs to this exact cell version and the match is unique.
                                const mask = expr.indexExprs[0]
                                if (expr.indexExprs.length === 1 && mask.kind === 'call' && mask.calleeName === 'strcmp' &&
                                    mask.args.length === 2 && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'strcmp')) {
                                    const [names, key] = mask.args
                                    const ids = names.kind === 'var' ? curEnv.getVersions(names.name) : undefined
                                    const source = ids != null ? iterGraph.singleValue(ids) : undefined
                                    const projected = source != null ? projectedCells.get(source.id) : undefined
                                    if (projected?.layout === layout && key.kind === 'literal' && key.stringValue != null) {
                                        const i = projected.keys.indexOf(key.stringValue)
                                        if (i >= 0 && i === projected.keys.lastIndexOf(key.stringValue)) return layout.slots[i]
                                    }
                                }
                            }
                            const index = expr.indexExprs[0]
                            if (keyFacts.canBindSlots(sc) && expr.base.kind === 'var' && expr.base.name === 'varargin' &&
                                expr.indexExprs.length === 1 && index?.kind === 'literal' && index.numericValue != null &&
                                Number.isInteger(index.numericValue) && index.numericValue > 0 && baseVs.size === 1) {
                                const formal = iterGraph.nodes.get([...baseVs][0])
                                if (formal?.kind === 'param' && formal.scopeKey === sc.scopeKey &&
                                    formal.paramIndex === sc.inputParams.length - 1) {
                                    // Bind a constant varargin subscript independently of the other slots.
                                    const slot = formal.paramIndex + index.numericValue
                                    return new Set([iterGraph.getOrCreateParam(sc.scopeKey, slot,
                                        sc.qualifiedName + '#varargin{' + String(index.numericValue) + '}')])
                                }
                            }
                        }
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && baseVs.size === 0 && parenArgInputs.size === 0) return new Set()
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && baseVs.size > 0 && parenArgInputs.size === 0 &&
                            isValidatedSet(baseVs, true)) return new Set()
                        let hasDynamic = false
                        const staticTrail: string[] = []
                        for (const seg of expr.trailingSegments) {
                            if (seg.kind === 'static') {
                                staticTrail.push(seg.name)
                                if (shouldRecordUsageCursor(seg.range)) {
                                    iterCursors.push({
                                        range: seg.range,
                                        rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                        path: staticTrail,
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'unsupported',
                                        versions: baseVs,
                                        unsupportedReason: `Non-scalar indexed field access "${expr.rawText}" is not supported as a static target.`
                                    })
                                }
                            } else if (seg.kind === 'dynamic') {
                                hasDynamic = true
                                evalExpr(seg.keyExpr, conditional, curEnv)
                            } else {
                                for (const idx of seg.indexExprs) {
                                    const idxVs = evalExpr(idx, conditional, curEnv)
                                    taintCallIndexArg(idx, idxVs, seg.kind === 'index' && seg.indexKind === 'paren', parenArgInputs)
                                }
                            }
                        }
                        if (expr.indexKind === 'paren' && !isTestCaseAssertion) {
                            if (sc.nestedSharedVars.size > 0) {
                                taintNestedSharedVarsInEnv(curEnv, expr.range, expr.rawText, true)
                            }
                            if (sc.globalVars.size > 0) {
                                applyWorkspaceDynamicMutation(
                                    curEnv,
                                    expr.range,
                                    expr.rawText,
                                    `Unmodeled call "${expr.rawText}" may read or mutate global variables.`,
                                    { onlyGlobals: true, mayReadPreState: true }
                                )
                            }
                            for (const { idx, vs } of evaluatedIdxArgs) {
                                invalidateHandleArgIfNeeded(idx, vs, curEnv, expr.range, expr.rawText)
                            }
                        }
                        const combinedInputs = parenArgInputs.size > 0 ? unionSets(baseVs, parenArgInputs) : baseVs
                        // An individual cell and a flattened array preserve
                        // the fields of the element. Keep uncertainty about
                        // the container itself and about arbitrary subscripts.
                        const index = expr.indexExprs[0]
                        const scalarSlot = (index?.kind === 'literal' && index.numericValue != null) ||
                            (index?.kind === 'var' && scopeState.scalarCounters.has(index.name))
                        const elementTransfer = expr.indexExprs.length === 1 &&
                            ((expr.indexKind === 'brace' && scalarSlot && expr.trailingSegments.length === staticTrail.length) ||
                                (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && /\(\s*:\s*\)$/.test(expr.rawText)))
                        const payload = elementTransfer && expr.indexKind === 'brace' ? iterGraph.cellContents(baseVs) : undefined
                        const reason = hasDynamic
                            ? `Indexed dynamic field access "${expr.rawText}".`
                            : `Non-scalar indexed access "${expr.rawText}".`
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            elementTransfer,
                            pathScope: { kind: 'all' },
                            kind: 'non_scalar_indexing',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere && (hasDynamic || staticTrail.length > 0)) {
                            const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: hasDynamic,
                                directMember: hasDynamic && expr.indexKind === 'paren' && expr.trailingSegments.length === 1,
                                path: staticTrail,
                                baseVersions: baseVs,
                                ...unmodeledLoopRecordFields(unmodeledTarget),
                                reason
                            })
                        }
                        const unkElem = internUnknown(
                            `agg_elem|${sc.uri}|${rangeKey(expr.range)}|${elementTransfer ? (expr.indexKind === 'brace' ? 'read' : 'slice') : ''}|${expr.indexKind}|${sortedSetKey(combinedInputs)}|${sortedSetKey(payload)}|${expr.indexKind === 'brace' && expr.trailingSegments.length === 0 && expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'literal' && expr.indexExprs[0].numericValue != null && Number.isInteger(expr.indexExprs[0].numericValue) ? String(expr.indexExprs[0].numericValue - 1) : ''}`,
                            () => iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('agg_elem'),
                                payload,
                                elementTransfer: elementTransfer ? (expr.indexKind === 'brace' ? 'read' : 'slice') : undefined,
                                uri: sc.uri,
                                range: expr.range,
                                originClass: 'aggregate_element',
                                container: expr.indexKind === 'paren' && expr.trailingSegments.length === 0 ? baseVs : undefined,
                                cellSlot: expr.indexKind === 'brace' && expr.trailingSegments.length === 0 &&
                                    expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'literal' &&
                                    expr.indexExprs[0].numericValue != null && Number.isInteger(expr.indexExprs[0].numericValue)
                                    ? expr.indexExprs[0].numericValue - 1
                                    : undefined,
                                inputVersions: combinedInputs,
                                reason
                            })
                        )
                        const last = expr.trailingSegments[staticTrail.length - 1]
                        if (elementTransfer && last?.kind === 'static') {
                            const source = new Set([unkElem])
                            const range = last.range
                            emitAccess('reader', source, staticTrail, fieldReceiver(expr.base).rootVarName, range, expr.rawText, 'dotted_read', true)
                            return internProject(source, staticTrail, sc.uri, range)
                        }
                        return new Set([unkElem])
                    }
                    case 'struct_conversion': {
                        const convVs = evalExpr(expr.valueExpr, conditional, curEnv)
                        const unkId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('struct_conv'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: convVs.size > 0 ? 'dependent_external_api' : 'opaque_expr',
                            inputVersions: convVs,
                            reason: expr.reason
                        })
                        return new Set([unkId])
                    }
                    case 'struct_literal': {
                        const isNonCell = (value: FieldExpr): boolean => {
                            if (value.kind === 'struct_literal') return true
                            if (numericFacts.proves(sc, value)) return true
                            if (value.kind === 'indexed_access' && value.indexKind === 'brace' &&
                                value.base.kind === 'var' && value.trailingSegments.length === 0) {
                                const source = curEnv.getVersions(value.base.name)
                                const layout = source == null ? undefined : iterGraph.cellLayout(source)
                                const slots = layout == null ? null : readCellSlots(layout, value.indexExprs, scopeState.scalarCounters)
                                return slots != null && (slots.size === 0 || iterGraph.isNonCellValue(slots))
                            }
                            const ids = value.kind === 'var' ? curEnv.getVersions(value.name) : undefined
                            const definitePrimitiveLocal = value.kind === 'var' &&
                                !isUnspecializedLocalHelper &&
                                !scopeState.activeLambdaParams.has(value.name) &&
                                curEnv.isDefinitelyAssigned(value.name) &&
                                (ids == null || ids.size === 0) &&
                                curEnv.getUnmodeledLoopInputs(value.name) == null &&
                                isTrackableLocalVar(sc, value.name)
                            return definitePrimitiveLocal ||
                                (value.kind === 'var' && curEnv.isNonConvertibleNumeric(value.name)) ||
                                (ids != null && (iterGraph.isNonCellValue(ids) ||
                                    (ids.size > 0 && isValidatedSet(ids, true)))) ||
                                isProvenNonCellValueExpr(value, name => fieldCalls.getBound(sc, name) === 'external' &&
                                    !fieldCalls.isBuiltinShadowedInWorkspace(sc, name))
                        }
                        let hasNonScalarSingletonCsl = false
                        const scalarCheckBases: Array<{ readonly versions: VersionSet, readonly prefix: readonly string[] }> = []
                        for (const op of expr.operands) {
                            if (op.valueWrapper !== 'singleton_cell' || op.valueExpr == null) continue
                            if (op.valueExpr.kind === 'dotted_access') {
                                const rootVs = curEnv.getVersions(op.valueExpr.rootName)
                                const basePrefix = op.valueExpr.path.slice(0, -1)
                                if (rootVs == null || rootVs.size === 0 || isDefiniteNonScalarStruct(rootVs)) {
                                    hasNonScalarSingletonCsl = true
                                } else if (!iterGraph.isScalarStructValue(rootVs, basePrefix)) {
                                    scalarCheckBases.push({ versions: rootVs, prefix: basePrefix })
                                }
                            } else if (op.valueExpr.kind === 'dynamic_field') {
                                const baseRoot = op.valueExpr.base.kind === 'var' ? curEnv.getVersions(op.valueExpr.base.name) : undefined
                                if (baseRoot == null || baseRoot.size === 0 || isDefiniteNonScalarStruct(baseRoot)) {
                                    hasNonScalarSingletonCsl = true
                                } else if (!iterGraph.isScalarStructValue(baseRoot, [])) {
                                    scalarCheckBases.push({ versions: baseRoot, prefix: [] })
                                }
                            } else if (op.valueExpr.kind === 'indexed_access' && op.valueExpr.trailingSegments.length > 0) {
                                if (op.valueExpr.indexKind === 'brace' && op.valueExpr.base.kind === 'var' &&
                                    isSinglePosIntLiteralArg(op.valueExpr.indexExprs) &&
                                    op.valueExpr.trailingSegments.every(seg => seg.kind === 'static')) {
                                    const baseVs = curEnv.getVersions(op.valueExpr.base.name)
                                    const layout = baseVs != null ? iterGraph.cellLayout(baseVs) : null
                                    const cellRes = layout != null
                                        ? { versions: readCellSlots(layout, op.valueExpr.indexExprs, scopeState.scalarCounters), frame: null }
                                        : (baseVs != null ? iterGraph.cellContentsWithFrame(baseVs, null) : undefined)
                                    const slotVs = cellRes?.versions
                                    const slotFrame = cellRes?.frame ?? null
                                    const trailPrefix = op.valueExpr.trailingSegments
                                        .slice(0, -1)
                                        .map(seg => seg.kind === 'static' ? seg.name : '')
                                    if (slotVs == null || slotVs.size === 0 || isDefiniteNonScalarStruct(slotVs) ||
                                        !iterGraph.isScalarStructValue(slotVs, trailPrefix, undefined, slotFrame)) {
                                        hasNonScalarSingletonCsl = true
                                    }
                                } else if (!(op.valueExpr.indexKind === 'paren' && isSinglePosIntLiteralArg(op.valueExpr.indexExprs) &&
                                    op.valueExpr.trailingSegments.length === 1 && op.valueExpr.trailingSegments[0].kind === 'static')) {
                                    hasNonScalarSingletonCsl = true
                                }
                            }
                        }
                        const baseShape = expr.shape === 'unknown_cell'
                            ? deriveStructLiteralShape(expr.operands, isNonCell)
                            : expr
                        let shape = baseShape
                        if (hasNonScalarSingletonCsl && baseShape.shape !== 'non_scalar') {
                            shape = { shape: 'non_scalar' as const, shapeReason: 'Cell wrapper contains a field access on a potentially non-scalar struct array.' }
                        } else if (scalarCheckBases.length > 0 && baseShape.shape === 'scalar') {
                            shape = { shape: 'unknown_cell' as const, shapeReason: 'Cell wrapper contains a field access on a potentially non-scalar struct array.' }
                        }
                        const fields = new Map<string, VersionSet>()
                        const fieldWrites = new Map<string, FieldPathOccurrence>()
                        let literals: Map<string, FieldStaticValue> | undefined
                        const aliasedHandleFields: Array<{ readonly key?: string, readonly valVs: VersionSet }> = []
                        const isDirectStructArgCsl = (arg: FieldExpr): boolean => isPotentialCslArg(arg, curEnv)

                        let hasDynamicKey = false
                        const dynamicOperandVersions = new Set<VersionId>()
                        for (const operand of expr.operands) {
                            const keyVs = evalExpr(operand.keyExpr, conditional, curEnv)
                            const valVs = operand.valueExpr != null
                                ? evalExpr(operand.valueExpr, conditional, curEnv)
                                : new Set<VersionId>()
                            if (operand.valueExpr != null && operand.valueExpr.kind !== 'call' && isHandleVersion(valVs)) {
                                aliasedHandleFields.push({ key: operand.knownKey?.key, valVs })
                            }
                            const operandHasDirectCsl =
                                isDirectStructArgCsl(operand.keyExpr) ||
                                (operand.valueWrapper === 'direct' && operand.valueExpr != null && isDirectStructArgCsl(operand.valueExpr))
                            if (operandHasDirectCsl) {
                                hasDynamicKey = true
                                for (const id of keyVs) dynamicOperandVersions.add(id)
                                for (const id of valVs) dynamicOperandVersions.add(id)
                                if (shape.shape === 'scalar') {
                                    shape = {
                                        shape: 'unknown_cell' as const,
                                        shapeReason: 'struct() argument may expand as a comma-separated list.'
                                    }
                                }
                                continue
                            }
                            const knownKey = operand.knownKey
                            if (knownKey == null) {
                                hasDynamicKey = true
                                for (const id of keyVs) dynamicOperandVersions.add(id)
                                for (const id of valVs) dynamicOperandVersions.add(id)
                                continue
                            }
                            if (!isValidMatlabFieldName(knownKey.key) || operand.valueExpr == null) {
                                continue
                            }
                            const literal = staticFieldValue(operand.valueExpr)
                            if (literal != null && operand.valueWrapper === 'direct') {
                                literals ??= new Map()
                                literals.set(knownKey.key, literal)
                            }
                            fields.set(knownKey.key, isValidatedSet(valVs, true) ? new Set() : valVs)
                            fieldWrites.set(knownKey.key, {
                                uri: sc.uri,
                                range: knownKey.range,
                                expression: expr.rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: 'struct_literal',
                                matchRole: 'exact',
                                conditional,
                                originLabel: `${sc.qualifiedName}#struct`
                            })
                        }

                        const traceable = (value: FieldExpr): boolean => value.kind === 'var' || value.kind === 'dotted_access' ||
                            value.kind === 'call' || value.kind === 'indexed_access'
                        const checkAtCall = shape.shape === 'unknown_cell' &&
                            fields.size === expr.operands.length && expr.operands.every(op => op.valueExpr != null &&
                                (op.valueWrapper !== 'direct' || traceable(op.valueExpr) || isNonCell(op.valueExpr)))
                            ? expr.operands.flatMap(op => op.valueWrapper === 'direct' && op.valueExpr != null &&
                                traceable(op.valueExpr) && op.knownKey != null && !isNonCell(op.valueExpr)
                                ? [op.knownKey.key]
                                : [])
                            : undefined
                        const scalarCheckBasesAttr = shape.shape === 'unknown_cell' && scalarCheckBases.length > 0
                            ? scalarCheckBases
                            : undefined
                        let slId: VersionId
                        const closedKeys = !hasDynamicKey && fields.size === expr.operands.length
                        if (!hasDynamicKey) {
                            const fieldsSig = Array.from(fields.entries())
                                .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                                .map(([k, fv]) => `${k}=${sortedSetKey(fv)}`)
                                .join(';')
                            const scalarBasesSig = scalarCheckBasesAttr != null
                                ? scalarCheckBasesAttr.map(b => `${b.prefix.join('.')}:${sortedSetKey(b.versions)}`).join('|')
                                : ''
                            const litSig = literals != null && fields.size === expr.operands.length
                                ? Array.from(literals.entries())
                                    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                                    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                                    .join(';')
                                : ''
                            const slInternKey = `sl|${activeSubstKey()}|${sc.uri}|${rangeKey(expr.range)}|${conditional ? '1' : '0'}|${shape.shape}|${closedKeys ? '1' : '0'}|${checkAtCall?.join(',') ?? ''}|${scalarBasesSig}|${fieldsSig}|${litSig}`
                            const existingSl = siteInternMap.get(slInternKey)
                            if (existingSl != null) {
                                slId = existingSl
                            } else {
                                slId = iterGraph.allocId('sl')
                                iterGraph.addNode({
                                    kind: 'struct_literal',
                                    id: slId,
                                    checkAtCall,
                                    scalarCheckBases: scalarCheckBasesAttr,
                                    closedKeys,
                                    uri: sc.uri,
                                    range: expr.range,
                                    shape: shape.shape,
                                    literals: fields.size === expr.operands.length ? literals : undefined,
                                    fields,
                                    fieldWrites,
                                    label: `${sc.qualifiedName}#struct@${expr.range.start.line + 1}`
                                })
                                siteInternMap.set(slInternKey, slId)
                            }
                        } else {
                            slId = iterGraph.allocId('sl')
                            iterGraph.addNode({
                                kind: 'struct_literal',
                                id: slId,
                                checkAtCall,
                                scalarCheckBases: scalarCheckBasesAttr,
                                closedKeys,
                                uri: sc.uri,
                                range: expr.range,
                                shape: shape.shape,
                                literals: fields.size === expr.operands.length ? literals : undefined,
                                fields,
                                fieldWrites,
                                label: `${sc.qualifiedName}#struct@${expr.range.start.line + 1}`
                            })
                        }
                        for (const aliased of aliasedHandleFields) {
                            const aliasReason = `Handle class instance embedded in struct literal "${expr.rawText.slice(0, 80)}" shares reference semantics.`
                            iterGraph.addTaint(aliased.valVs, {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                            iterGraph.addTaint(new Set([slId]), {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: aliased.key != null ? { kind: 'subtree', path: [aliased.key] } : { kind: 'all' },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                        }

                        // Register cursor sites directly on StructLiteralVersion.fields/fieldWrites (not synthetic WriteVersion!)
                        for (const operand of expr.operands) {
                            const knownKey = operand.knownKey
                            if (knownKey == null || !isValidMatlabFieldName(knownKey.key)) {
                                continue
                            }
                            if (shouldRecordUsageCursor(knownKey.range)) {
                                iterCursors.push({
                                    range: knownKey.range,
                                    rootVarName: '<struct>',
                                    path: [knownKey.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'struct_key',
                                    versions: new Set([slId])
                                })
                            }
                        }

                        if (shape.shape !== 'scalar') {
                            iterGraph.addTaint(new Set([slId]), {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'all',
                                reason: shape.shapeReason ?? 'struct(...) literal is not provably scalar.'
                            })
                        }
                        if (hasDynamicKey) {
                            iterGraph.addTaint(new Set([slId]), {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'dynamic_field_access',
                                role: 'producer',
                                reason: `Dynamic field key in struct(...) literal "${expr.rawText}".`
                            })
                            if (dynamicOperandVersions.size > 0) {
                                iterGraph.addTaint(dynamicOperandVersions, {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' },
                                    kind: 'dynamic_field_access',
                                    role: 'reader',
                                    reason: `Struct payload passed through dynamic struct(...) operand in "${expr.rawText}" may have untracked field reads.`
                                })
                                iterGraph.addTaint(dynamicOperandVersions, {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' },
                                    kind: 'dynamic_field_access',
                                    role: 'existence_check',
                                    reason: `Struct payload passed through dynamic struct(...) operand in "${expr.rawText}" may have untracked field checks.`
                                })
                            }
                        }
                        return new Set([slId])
                    }
                    case 'isfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const receiver = fieldReceiver(expr.base)
                        const isEnforcedNode = scopeState.activeEnforcingIsfields?.has(expr) === true
                        if (expr.literalKeys != null) {
                            for (const lk of expr.literalKeys) {
                                // Skip legal MATLAB probes of impossible field names (e.g. "", "__proto__", "1bad")
                                if (!isValidMatlabFieldName(lk.key)) {
                                    continue
                                }
                                if (shouldRecordUsageCursor(lk.range)) {
                                    iterCursors.push({
                                        range: lk.range,
                                        ...receiver,
                                        path: [lk.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'isfield_key',
                                        versions: baseVs
                                    })
                                }
                                const visit = emitAccess(
                                    'existence_check',
                                    baseVs,
                                    [lk.key],
                                    receiver.rootVarName,
                                    lk.range,
                                    expr.rawText,
                                    'isfield_literal',
                                    conditional,
                                    expr.range,
                                    unmodeledLoopTargetForBase(expr.base, curEnv)
                                )
                                if (isEnforcedNode && scopeState.activeEnforcedVisits != null) {
                                    scopeState.activeEnforcedVisits.push(visit)
                                }
                            }
                        } else {
                            const subst = keyAt(expr.dynamicKey, curEnv)
                            const choices = expr.dynamicKey != null && subst == null
                                ? keyFacts.selector(sc, expr.dynamicKey) ?? keyFacts.domains.names(sc, expr.dynamicKey)
                                : undefined
                            if (choices != null && expr.dynamicKey != null) {
                                for (const key of choices) {
                                    emitAccess('existence_check', baseVs, [key], fieldReceiver(expr.base).rootVarName,
                                        expr.dynamicKey.range, expr.rawText, 'helper_existence_check', true, expr.range,
                                        unmodeledLoopTargetForBase(expr.base, curEnv))
                                }
                            } else if (subst != null) {
                                if (isValidMatlabFieldName(subst.key)) {
                                    if (helperContext == null) {
                                        if (shouldRecordUsageCursor(subst.range)) {
                                            iterCursors.push({
                                                range: subst.range,
                                                ...receiver,
                                                path: [subst.key],
                                                enclosingScope: sc.qualifiedName,
                                                scopeKey: sc.scopeKey,
                                                cursorKind: 'helper_key',
                                                versions: baseVs
                                            })
                                        }
                                    }
                                    const visit = emitAccess(
                                        'existence_check',
                                        baseVs,
                                        [subst.key],
                                        receiver.rootVarName,
                                        subst.range,
                                        expr.rawText,
                                        'isfield_literal',
                                        conditional,
                                        expr.range,
                                        unmodeledLoopTargetForBase(expr.base, curEnv)
                                    )
                                    if (isEnforcedNode && scopeState.activeEnforcedVisits != null) {
                                        scopeState.activeEnforcedVisits.push(visit)
                                    }
                                }
                            } else if (expr.keyVarName != null && scopeState.specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                                // Handled by per-call-site specialization; skip symbolic taint when no unspecialized call exists
                            } else {
                                if (expr.dynamicKey != null) {
                                    evalExpr(expr.dynamicKey, conditional, curEnv)
                                }
                                const reason = `Dynamic isfield check "${expr.rawText}".`
                                iterGraph.addTaint(baseVs, {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' },
                                    kind: 'dynamic_field_access',
                                    role: 'existence_check',
                                    reason
                                })
                                if (emitUnlinkedHere) {
                                    const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                                    iterUnlinked.push({
                                        uri: sc.uri,
                                        range: expr.range,
                                        expression: expr.rawText,
                                        role: 'existence_check',
                                        isDynamic: true,
                                        possibleKeys: namesAt(expr.dynamicKey, curEnv),
                                        directMember: true,
                                        path: [],
                                        baseVersions: baseVs,
                                        ...unmodeledLoopRecordFields(unmodeledTarget),
                                        reason
                                    })
                                }
                            }
                        }
                        return new Set()
                    }
                    case 'fieldnames': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        let fieldNames = expr.base.kind === 'var' ? keyFacts.fields(sc, expr.base.name) : undefined
                        if (fieldNames == null && baseVs.size > 0 && !hasParamDependency(baseVs)) {
                            const keys = iterGraph.collectKnownTopLevelKeys(baseVs)
                            if (keys.isComplete) fieldNames = [...keys.keys]
                        }
                        const reason = `fieldnames(...) introspection "${expr.rawText}".`
                        const excluded = keyFacts.excluded.get(expr)
                        if (excluded != null) {
                            iterGraph.excludedKeys.set(expr.range, excluded)
                            for (const name of excluded) {
                                emitAccess('existence_check', baseVs, [name], fieldReceiver(expr.base).rootVarName,
                                    expr.range, expr.rawText, 'helper_existence_check', true)
                            }
                        }
                        const first = sc.statements[0]
                        const selection = first?.kind === 'assign' && first.rhs === expr && first.lhs.kind === 'var'
                            ? keySubst?.get(first.lhs.name)
                            : undefined
                        const allowed = selection != null ? [selection.key] : keyFacts.checkedFields.get(expr)
                        if (allowed != null || (fieldLoops.enumerated(expr) && fieldNames != null && !hasParamDependency(baseVs))) {
                            const extraKeys = allowed != null && allowed.length > 0 && baseVs.size > 0 && !hasParamDependency(baseVs)
                                ? iterGraph.collectKnownTopLevelKeys(baseVs).keys
                                : undefined
                            const emitKeys = new Set<string>(allowed ?? fieldNames ?? [])
                            if (extraKeys != null) {
                                for (const k of extraKeys) emitKeys.add(k)
                            }
                            for (const name of emitKeys) {
                                emitAccess('existence_check', baseVs, [name], fieldReceiver(expr.base).rootVarName,
                                    expr.range, expr.rawText, 'helper_existence_check', true)
                            }
                        } else {
                            iterGraph.addTaint(baseVs, {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'fieldnames_introspection',
                                role: 'existence_check',
                                reason
                            })
                            if (emitUnlinkedHere) {
                                const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    role: 'existence_check',
                                    isDynamic: true,
                                    path: [],
                                    baseVersions: baseVs,
                                    possibleKeys: fieldNames,
                                    directMember: true,
                                    kind: unmodeledTarget != null ? 'fieldnames_introspection' : undefined,
                                    ...unmodeledLoopRecordFields(unmodeledTarget),
                                    reason
                                })
                            }
                        }
                        const namesId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('fieldnames_ret'),
                            fieldNames,
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'independent_external_api',
                            inputVersions: new Set(),
                            reason: 'fieldnames(...) returns a cell array of field names, not a struct.'
                        })
                        return new Set([namesId])
                    }
                    case 'rmfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const receiver = fieldReceiver(expr.base)
                        if (expr.literalKeys != null) {
                            let curVs = baseVs
                            for (const lk of expr.literalKeys) {
                                if (!isValidMatlabFieldName(lk.key)) {
                                    continue
                                }
                                // Cursor on rmfield key selects pre-kill `(prev, [key])`!
                                if (shouldRecordUsageCursor(lk.range)) {
                                    iterCursors.push({
                                        range: lk.range,
                                        ...receiver,
                                        path: [lk.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'rmfield_key',
                                        versions: curVs
                                    })
                                }
                                const killReason = `Field "${lk.key}" removed by ${expr.rawText}.`
                                const killId = iterGraph.addNode({
                                    kind: 'kill',
                                    id: iterGraph.allocId('kill'),
                                    prev: curVs,
                                    path: [lk.key],
                                    uri: sc.uri,
                                    range: expr.range,
                                    reason: killReason
                                })
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    role: 'producer',
                                    isDynamic: false,
                                    path: [lk.key],
                                    baseVersions: curVs,
                                    kind: 'unknown_origin_access',
                                    reason: killReason
                                })
                                curVs = new Set([killId])
                            }
                            return curVs
                        }
                        const subst = keyAt(expr.dynamicKey, curEnv)
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return baseVs
                            }
                            if (helperContext == null) {
                                if (shouldRecordUsageCursor(subst.range)) {
                                    iterCursors.push({
                                        range: subst.range,
                                        ...receiver,
                                        path: [subst.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'helper_key',
                                        versions: baseVs
                                    })
                                }
                            }
                            const killReason = `Field "${subst.key}" removed via helper ${expr.rawText}.`
                            const killId = iterGraph.addNode({
                                kind: 'kill',
                                id: iterGraph.allocId('kill'),
                                prev: baseVs,
                                path: [subst.key],
                                uri: sc.uri,
                                range: expr.range,
                                reason: killReason
                            })
                            if (emitUnlinkedHere) {
                                iterUnlinked.push({
                                    uri: helperContext?.callSiteUri ?? sc.uri,
                                    range: helperContext?.callSiteRange ?? expr.range,
                                    expression: helperContext?.callSiteExpr ?? expr.rawText,
                                    role: 'producer',
                                    isDynamic: false,
                                    path: [subst.key],
                                    baseVersions: baseVs,
                                    kind: 'unknown_origin_access',
                                    reason: killReason
                                })
                            }
                            return new Set([killId])
                        }
                        if (expr.keyVarName != null && scopeState.specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                            return baseVs
                        }
                        if (expr.dynamicKey != null) {
                            evalExpr(expr.dynamicKey, conditional, curEnv)
                        }
                        const reason = `Dynamic rmfield "${expr.rawText}".`
                        const dynKill = iterGraph.addNode({
                            kind: 'dynamic_kill',
                            id: iterGraph.allocId('dynkill'),
                            prev: baseVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            reason
                        })
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'producer',
                                isDynamic: true,
                                possibleKeys: namesAt(expr.dynamicKey, curEnv),
                                directMember: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_rmfield',
                                reason
                            })
                        }
                        return new Set([dynKill])
                    }
                    case 'setfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        // Always evaluate all key/index subexpressions so reads like `setfield(s, k.a, 1)` are never lost
                        const keyArgExprs = expr.allArgs.slice(1, Math.max(1, expr.allArgs.length - 1))
                        for (const kArg of keyArgExprs) {
                            evalExpr(kArg, conditional, curEnv)
                        }
                        const valVs = expr.valueExpr != null ? evalExpr(expr.valueExpr, conditional, curEnv) : new Set<VersionId>()
                        const hasCslArg = expr.allArgs.some(a => isPotentialCslArg(a, curEnv))

                        // Resolve static path either directly from literalPath or via keySubst
                        const resolvedKeyPath = hasCslArg ? null : resolveFieldCallKeyPath(expr, keyArgExprs)
                        if (resolvedKeyPath != null) {
                            const { items, path, lastKey, viaSubst } = resolvedKeyPath
                            const occ: FieldPathOccurrence = {
                                uri: viaSubst ? (helperContext?.callSiteUri ?? sc.uri) : sc.uri,
                                range: viaSubst ? (helperContext?.callSiteRange ?? lastKey.range) : lastKey.range,
                                expression: viaSubst ? (helperContext?.callSiteExpr ?? expr.rawText) : expr.rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: viaSubst ? 'helper_write' : 'setfield_literal',
                                matchRole: 'exact',
                                conditional,
                                originLabel: sc.qualifiedName,
                                viaHelper: viaSubst ? helperContext?.helperName : undefined
                            }
                            const wrId = iterGraph.addNode({
                                kind: 'write',
                                id: iterGraph.allocId('wr_sf'),
                                prev: baseVs,
                                path,
                                occurrence: occ,
                                siteId: viaSubst
                                    ? makeAccessSiteKey(occ.uri, occ.range, 'producer', occ.syntaxKind, expr.range, path)
                                    : undefined,
                                rhs: valVs
                            })
                            recordFieldPathCursors(
                                items,
                                path,
                                fieldReceiver(expr.base),
                                viaSubst ? 'helper_key' : 'write',
                                new Set([wrId]),
                                viaSubst
                            )
                            iterUnlinked.push({
                                uri: occ.uri,
                                range: occ.range,
                                expression: occ.expression,
                                role: 'producer',
                                isDynamic: false,
                                path,
                                baseVersions: baseVs,
                                kind: 'unknown_origin_access',
                                reason: `Unlinked setfield write "${occ.expression}".`
                            })
                            return new Set([wrId])
                        }
                        if (!hasCslArg && canDeferSpecializedKeyArgs(keyArgExprs, baseVs)) {
                            return baseVs
                        }
                        const reason = hasCslArg
                            ? `Comma-separated list expansion in setfield "${expr.rawText}".`
                            : (expr.dynamicReason ?? `Dynamic or indexed setfield "${expr.rawText}".`)
                        const dynWr = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dynwr_sf'),
                            prev: baseVs,
                            sourceVersions: valVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            kindTag: 'dynamic_setfield_getfield',
                            reason
                        })
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'producer',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_setfield_getfield',
                                reason
                            })
                        }
                        return new Set([dynWr])
                    }
                    case 'getfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        // Always evaluate all key/index subexpressions so reads like `getfield(s, k.a)` are never lost
                        const keyArgExprs = expr.allArgs.slice(1)
                        for (const kArg of keyArgExprs) {
                            evalExpr(kArg, conditional, curEnv)
                        }
                        const receiver = fieldReceiver(expr.base)
                        const hasCslArg = expr.allArgs.some(a => isPotentialCslArg(a, curEnv))

                        const resolvedKeyPath = hasCslArg ? null : resolveFieldCallKeyPath(expr, keyArgExprs)
                        if (resolvedKeyPath != null) {
                            const { items, path, lastKey, viaSubst } = resolvedKeyPath
                            recordFieldPathCursors(
                                items,
                                path,
                                receiver,
                                viaSubst ? 'helper_key' : 'read',
                                baseVs,
                                viaSubst
                            )
                            emitAccess(
                                'reader',
                                baseVs,
                                path,
                                receiver.rootVarName,
                                lastKey.range,
                                expr.rawText,
                                viaSubst ? 'helper_read' : 'getfield_literal',
                                conditional,
                                expr.range,
                                unmodeledLoopTargetForBase(expr.base, curEnv)
                            )
                            return iterGraph.projectVersions(baseVs, path, sc.uri, expr.range)
                        }
                        if (!hasCslArg && canDeferSpecializedKeyArgs(keyArgExprs, baseVs)) {
                            return new Set()
                        }
                        const reason = hasCslArg
                            ? `Comma-separated list expansion in getfield "${expr.rawText}".`
                            : (expr.dynamicReason ?? `Dynamic or indexed getfield "${expr.rawText}".`)
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'dynamic_setfield_getfield',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere) {
                            const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_setfield_getfield',
                                ...unmodeledLoopRecordFields(unmodeledTarget),
                                reason
                            })
                        }
                        const dynProj = iterGraph.addNode({
                            kind: 'dynamic_project',
                            id: iterGraph.allocId('dynproj_gf'),
                            base: baseVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            reason
                        })
                        return new Set([dynProj])
                    }
                    case 'orderfields': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, suppressBaseRead)
                        const secondArgVs = expr.allArgs.length >= 2 ? evalExpr(expr.allArgs[1], conditional, curEnv) : undefined
                        for (let i = 2; i < expr.allArgs.length; i++) {
                            evalExpr(expr.allArgs[i], conditional, curEnv)
                        }
                        if (expr.allArgs.length >= 2) {
                            if (secondArgVs != null && secondArgVs.size > 0) {
                                const reason = `orderfields("${expr.rawText}") inspects field names of its second struct argument.`
                                iterGraph.addTaint(secondArgVs, {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' },
                                    role: 'existence_check',
                                    kind: 'fieldnames_introspection',
                                    reason
                                })
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    role: 'existence_check',
                                    isDynamic: true,
                                    path: [],
                                    baseVersions: secondArgVs,
                                    kind: 'fieldnames_introspection',
                                    reason
                                })
                            }
                            if (baseVs.size > 0) {
                                const orderArg = expr.allArgs[1]
                                const staticKeys: string[] = []
                                let allStaticKeys = orderArg?.kind === 'cell_literal' && orderArg.elements.length > 0
                                if (allStaticKeys && orderArg.kind === 'cell_literal') {
                                    for (const el of orderArg.elements) {
                                        if (el.kind === 'literal' && el.scalarType === 'string' && el.stringValue != null && isValidMatlabFieldName(el.stringValue)) {
                                            staticKeys.push(el.stringValue)
                                        } else {
                                            allStaticKeys = false
                                            break
                                        }
                                    }
                                }
                                if (allStaticKeys) {
                                    for (const key of staticKeys) {
                                        recordAccessVisit(
                                            `${sc.uri}:${expr.range.start.line}:${expr.range.start.character}:orderfields:${key}`,
                                            'existence_check',
                                            baseVs,
                                            [key],
                                            {
                                                uri: sc.uri,
                                                range: expr.range,
                                                enclosingScope: sc.qualifiedName,
                                                expression: expr.rawText,
                                                syntaxKind: 'helper_existence_check',
                                                matchRole: 'exact',
                                                conditional,
                                                originLabel: sc.qualifiedName
                                            },
                                            expr.base.kind === 'var' ? expr.base.name : expr.rawText,
                                            conditional
                                        )
                                    }
                                } else {
                                    const reason = `orderfields("${expr.rawText}") validates field names against a dynamic or struct ordering argument.`
                                    iterGraph.addTaint(baseVs, {
                                        uri: sc.uri,
                                        range: expr.range,
                                        expression: expr.rawText,
                                        pathScope: { kind: 'all' },
                                        role: 'existence_check',
                                        kind: 'fieldnames_introspection',
                                        reason
                                    })
                                    iterUnlinked.push({
                                        uri: sc.uri,
                                        range: expr.range,
                                        expression: expr.rawText,
                                        role: 'existence_check',
                                        isDynamic: true,
                                        path: [],
                                        baseVersions: baseVs,
                                        kind: 'fieldnames_introspection',
                                        reason
                                    })
                                }
                            }
                        }
                        const cpId = iterGraph.addNode({
                            kind: 'copy',
                            id: iterGraph.allocId('ord'),
                            from: baseVs,
                            uri: sc.uri,
                            range: expr.range
                        })
                        return new Set([cpId])
                    }
                    case 'call': {
                        return evalCallExpr(expr, conditional, curEnv, 0)[0] ?? new Set()
                    }
                    case 'name_value_arg': {
                        return evalExpr(expr.valueExpr, conditional, curEnv)
                    }
                    case 'anonymous_func': {
                        // Capture free variables at handle-creation time and evaluate inline body reads!
                        const capturedSet = new Set<VersionId>()
                        for (const capVar of expr.capturedVars) {
                            const cv = curEnv.getVersions(capVar)
                            if (cv != null) {
                                for (const id of cv) {
                                    capturedSet.add(id)
                                }
                            }
                        }
                        const lambdaEnv = curEnv.clone()
                        for (const p of expr.params) {
                            lambdaEnv.clear(p)
                        }
                        const row = callbackRows.get(expr)
                        if (row != null) lambdaEnv.assign(expr.params[0], row)
                        scopeState.withLambdaParams(expr.params, () => {
                            withSuppressedArithmeticRefine(() => {
                                try {
                                    evalExpr(expr.bodyExpr, true, lambdaEnv)
                                } catch (error) {
                                    if (error !== mandatoryThrow) {
                                        throw error
                                    }
                                }
                            })
                        })
                        if (immediateCallbacks.has(expr)) {
                            return new Set()
                        }
                        // If handle is stored/escaped (returned as a value), attach conservative capture taint
                        const unkHandle = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('anon_fn'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'opaque_expr',
                            inputVersions: capturedSet,
                            reason: `Anonymous function handle "${expr.rawText}" captures struct state for deferred invocation.`
                        })
                        if (capturedSet.size > 0) {
                            iterGraph.addTaint(capturedSet, {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unresolved_call_edge',
                                role: 'reader',
                                reason: `Anonymous function "${expr.rawText}" captures struct variables; deferred invocation is modeled conservatively.`
                            })
                        }
                        return new Set([unkHandle])
                    }
                    case 'cell_literal': {
                        const inputs = new Set<VersionId>()
                        const slots: VersionSet[] = []
                        let hasPotentialCslElement = false
                        for (const el of expr.elements) {
                            const ev = evalExpr(el, conditional, curEnv)
                            slots.push(ev)
                            for (const id of ev) {
                                inputs.add(id)
                            }
                            if (!hasPotentialCslElement && expr.dimensions != null) {
                                if (el.kind === 'dotted_access') {
                                    const rootVs = curEnv.getVersions(el.rootName)
                                    const basePrefix = el.path.slice(0, -1)
                                    if (rootVs == null || rootVs.size === 0 || isDefiniteNonScalarStruct(rootVs) ||
                                        !iterGraph.isScalarStructValue(rootVs, basePrefix)) {
                                        hasPotentialCslElement = true
                                    }
                                } else if (el.kind === 'dynamic_field') {
                                    let baseVs: VersionSet | undefined
                                    let basePrefix: readonly string[] = []
                                    if (el.base.kind === 'var') {
                                        baseVs = curEnv.getVersions(el.base.name)
                                    } else if (el.base.kind === 'dotted_access') {
                                        baseVs = curEnv.getVersions(el.base.rootName)
                                        basePrefix = el.base.path
                                    }
                                    if (baseVs == null || baseVs.size === 0 || isDefiniteNonScalarStruct(baseVs) ||
                                        !iterGraph.isScalarStructValue(baseVs, basePrefix)) {
                                        hasPotentialCslElement = true
                                    }
                                } else if (el.kind === 'indexed_access' && el.trailingSegments.length > 0) {
                                    if (el.indexKind === 'brace' && el.base.kind === 'var' &&
                                        el.trailingSegments.every(seg => seg.kind === 'static')) {
                                        const baseVs = curEnv.getVersions(el.base.name)
                                        const layout = baseVs != null ? iterGraph.cellLayout(baseVs) : null
                                        const cellRes = layout != null
                                            ? { versions: readCellSlots(layout, el.indexExprs, scopeState.scalarCounters), frame: null }
                                            : (baseVs != null ? iterGraph.cellContentsWithFrame(baseVs, null) : undefined)
                                        const slotVs = cellRes?.versions
                                        const slotFrame = cellRes?.frame ?? null
                                        const trailPrefix = el.trailingSegments
                                            .slice(0, -1)
                                            .map(seg => seg.kind === 'static' ? seg.name : '')
                                        if (slotVs == null || slotVs.size === 0 || isDefiniteNonScalarStruct(slotVs) ||
                                            !iterGraph.isScalarStructValue(slotVs, trailPrefix, undefined, slotFrame)) {
                                            hasPotentialCslElement = true
                                        }
                                    } else if (!(el.indexKind === 'paren' && el.trailingSegments.length === 1 && el.trailingSegments[0].kind === 'static')) {
                                        hasPotentialCslElement = true
                                    }
                                }
                            }
                        }
                        const cellId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cell'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'aggregate_element',
                            inputVersions: inputs,
                            cell: expr.dimensions == null || hasPotentialCslElement
                                ? undefined
                                : { ...expr.dimensions, slots, entries: { scope: sc, values: expr.elements } },
                            reason: 'Cell array literal.'
                        })
                        return new Set([cellId])
                    }
                    case 'short_circuit':
                    case 'unary_not': {
                        const outcome = evalLogicalExpr(expr, conditional, curEnv)
                        if (alwaysThrowsOutcome(outcome)) {
                            throw mandatoryThrow
                        }
                        return new Set()
                    }
                    case 'composite': {
                        if (expr.transpose === true && expr.subExprs.length === 1) {
                            const subVs = evalExpr(expr.subExprs[0], conditional, curEnv)
                            if (/^\w+\s*\(\s*:\s*\)\s*\.?'$/.test(expr.rawText) && isVectorView(subVs)) {
                                return subVs
                            }
                            const layout = iterGraph.cellLayout(subVs)
                            if (layout != null) {
                                const rows = layout.columns
                                const columns = layout.rows
                                const slots: VersionSet[] = new Array(rows * columns)
                                for (let r = 0; r < rows; r++) {
                                    for (let c = 0; c < columns; c++) {
                                        slots[r * columns + c] = layout.slots[c * layout.columns + r] ?? new Set()
                                    }
                                }
                                return new Set([iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('cell_t'),
                                    cell: { rows, columns, slots },
                                    inputVersions: subVs,
                                    uri: sc.uri,
                                    range: expr.range,
                                    originClass: 'aggregate_element',
                                    reason: 'Transposed cell array.'
                                })])
                            }
                            const transposeUnshadowed = !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'transpose') &&
                                !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'ctranspose')
                            if (subVs.size === 0 && (expr.isProvenNonCellScalar ||
                                (scopeState.activeLambdaParams.size === 0 && transposeUnshadowed))) {
                                return new Set()
                            }
                            const compId = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('comp'),
                                container: transposeUnshadowed && subVs.size > 0 ? subVs : undefined,
                                nonCell: expr.isProvenNonCellScalar,
                                uri: sc.uri,
                                range: expr.range,
                                originClass: 'opaque_expr',
                                inputVersions: subVs,
                                reason: `Transposed expression "${expr.rawText.slice(0, 80)}".`
                            })
                            return new Set([compId])
                        }
                        const inputs = new Set<VersionId>()
                        const arithmetic = expr.arithmetic?.every(op => !workspaceResolvableNamesLower.has(op) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, op)) === true
                        const relational = expr.relational?.every(op => !workspaceResolvableNamesLower.has(op) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, op)) === true
                        if (arithmetic || relational) recordComparedSlices(expr.subExprs, true)
                        // A vertical concatenation of known cell blocks retains
                        // the row order and boundaries of every component.
                        const vertical = expr.subExprs.length > 1 && expr.rawText.startsWith('[') &&
                            expr.subExprs.every(e => e.kind === 'call' && e.args.length === 0) &&
                            expr.rawText.replace(/\.\.\.[^\n]*\n/g, '').replace(/\s/g, '') ===
                                '[' + expr.subExprs.map(e => e.kind === 'call' ? e.calleeName + '()' : '').join(';') + ']' &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'vertcat')
                        const blocks: CellLayout[] = []
                        for (const sub of expr.subExprs) {
                            const sv = evalExpr(sub, conditional, curEnv)
                            if (vertical) {
                                const layout = iterGraph.cellLayout(sv)
                                if (layout != null) blocks.push(layout)
                            }
                            for (const id of sv) {
                                inputs.add(id)
                            }
                        }
                        if (vertical && blocks.length === expr.subExprs.length && blocks.every(b => b.columns === blocks[0].columns)) {
                            const cell = {
                                columns: blocks[0].columns,
                                rows: blocks.reduce((count, b) => count + b.rows, 0),
                                slots: blocks.flatMap(b => b.slots)
                            }
                            return new Set([iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('cell_stack'),
                                cell,
                                inputVersions: inputs,
                                uri: sc.uri,
                                range: expr.range,
                                originClass: 'aggregate_element',
                                reason: 'Vertical cell concatenation.'
                            })])
                        }
                        if (expr.subExprs.length === 1 && /^\w+\s*\(\s*:\s*\)\s*\.?'$/.test(expr.rawText) &&
                            isVectorView(inputs)) return inputs
                        if (arithmetic && suppressArithmeticRefineDepth === 0 && scopeState.activeThrowEnvs == null) {
                            if (fieldCalls.mayThrowExprSelf(sc, expr)) {
                                recordPossibleThrow(curEnv)
                            }
                            for (const sub of expr.subExprs) {
                                if (sub.kind === 'var' && isTrackableLocalVar(sc, sub.name)) refineNonStruct(curEnv, sub)
                            }
                        }
                        const numericRange = /^\s*[-+]?\w+\s*:\s*[-+]?\w+\s*$/.test(expr.rawText) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'colon')
                        if (arithmetic || relational || ((expr.isProvenNonCellScalar || numericRange) && isValidatedSet(inputs, false))) {
                            return new Set()
                        }
                        const simpleBracketConcat = /^\s*\[\s*(?:[A-Za-z]\w*(?:\.[A-Za-z]\w*)*|"(?:[^"\r\n]|"")*"|'(?:[^'\r\n]|'')*'|[-+]?\d+(?:\.\d+)?)(?:(?:\s*[,;]\s*|\s+)(?:[A-Za-z]\w*(?:\.[A-Za-z]\w*)*|"(?:[^"\r\n]|"")*"|'(?:[^'\r\n]|'')*'|[-+]?\d+(?:\.\d+)?))*\s*\]\s*$/.test(expr.rawText) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'horzcat') && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'vertcat')
                        const indexedBracketConcat = !simpleBracketConcat &&
                            /^\s*\[\s*(?:[A-Za-z]\w*(?:\.[A-Za-z]\w*)*(?:\([^(){}[\]]*\))?|"(?:[^"\r\n]|"")*"|'(?:[^'\r\n]|'')*'|[-+]?\d+(?:\.\d+)?)(?:(?:\s*[,;]\s*|\s+)(?:[A-Za-z]\w*(?:\.[A-Za-z]\w*)*(?:\([^(){}[\]]*\))?|"(?:[^"\r\n]|"")*"|'(?:[^'\r\n]|'')*'|[-+]?\d+(?:\.\d+)?))*\s*\]\s*$/.test(expr.rawText) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'horzcat') && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'vertcat')
                        if ((simpleBracketConcat || indexedBracketConcat) && scopeState.activeLambdaParams.size === 0 &&
                            isValidatedSet(inputs, true)) {
                            return new Set()
                        }
                        const compId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('comp'),
                            container: simpleBracketConcat && inputs.size > 0
                                ? inputs
                                : undefined,
                            nonCell: expr.isProvenNonCellScalar || (simpleBracketConcat && inputs.size === 0),
                            numericProduct: expr.isProvenNonCellScalar &&
                                /^\s*\w+(?:\([^()]*\))?\s*\.\*/.test(expr.rawText) &&
                                !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'times'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'opaque_expr',
                            inputVersions: inputs,
                            reason: `Composite expression "${expr.rawText.slice(0, 80)}".`
                        })
                        return new Set([compId])
                    }
                    case 'unsupported': {
                        const unkId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('unsup'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'opaque_expr',
                            inputVersions: new Set(),
                            reason: expr.reason
                        })
                        return new Set([unkId])
                    }
                }
            }

            const evalLogicalExpr = (
                expr: FieldExpr,
                conditional: boolean,
                curEnv: FieldVarEnv
            ): LogicalOutcome => {
                return evaluateLogicalExpr(
                    expr,
                    conditional,
                    (other, otherConditional) => {
                        if (other.kind === 'literal') {
                            const throwsOnLogical =
                                other.handleName != null ||
                                (other.scalarType === 'string' && other.quoteStyle === 'double') ||
                                (other.numericText != null && /[ij]$/i.test(other.numericText.trim())) ||
                                (other.numericValue != null && Number.isNaN(other.numericValue))
                            if (throwsOnLogical) {
                                recordPossibleThrow(curEnv)
                                return { canBeTrue: true, canBeFalse: true, canThrow: true }
                            }
                            return UNKNOWN_LOGICAL_OUTCOME
                        }
                        if (switchInput?.emptyRest != null && other.kind === 'call' && other.calleeName === 'isempty' &&
                            other.args.length === 1 && other.args[0].kind === 'var' && other.args[0].name === 'varargin' &&
                            fieldCalls.getBound(sc, 'isempty') === 'external' && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'isempty')) {
                            return switchInput.emptyRest ? TRUE_LOGICAL_OUTCOME : FALSE_LOGICAL_OUTCOME
                        }
                        let evalVs: VersionSet
                        try {
                            evalVs = withSuppressedArithmeticRefine(() => evalExpr(other, otherConditional, curEnv))
                        } catch (error) {
                            if (error !== mandatoryThrow) {
                                throw error
                            }
                            recordPossibleThrow(curEnv)
                            return ALWAYS_THROW_OUTCOME
                        }
                        if (isNonLogicalControlValue(evalVs) || (other.kind === 'composite' && other.matrixShape != null)) {
                            recordPossibleThrow(curEnv)
                            return { canBeTrue: true, canBeFalse: true, canThrow: true }
                        }
                        return UNKNOWN_LOGICAL_OUTCOME
                    },
                    unaryExpr => {
                        if (fieldCalls.mayThrowExprSelf(sc, unaryExpr)) {
                            recordPossibleThrow(curEnv)
                        }
                    }
                )
            }

            const propagateCalleeWorkspaceMutations = (
                callee: BoundScopeFieldIR,
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                curEnv: FieldVarEnv,
                mutatedCaller: boolean,
                mutatedBase: boolean
            ): void => {
                if (mutatedCaller) {
                    if (!scopeCallerEvalTainted.has(sc.scopeKey)) {
                        scopeCallerEvalTainted.add(sc.scopeKey)
                        changed = true
                        dirtyScopes.add(sc.scopeKey)
                    }
                    callerEvalMutated = true
                    applyWorkspaceDynamicMutation(
                        curEnv,
                        callExpr.range,
                        callExpr.rawText,
                        `Callee "${callee.qualifiedName}" executes evalin/assignin('caller', ...).`,
                        { mayReadPreState: true }
                    )
                }
                if (mutatedBase) {
                    if (!scopeBaseEvalTainted.has(sc.scopeKey)) {
                        scopeBaseEvalTainted.add(sc.scopeKey)
                        changed = true
                        dirtyScopes.add(sc.scopeKey)
                    }
                    baseEvalMutated = true
                    if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                        applyWorkspaceDynamicMutation(
                            curEnv,
                            callExpr.range,
                            callExpr.rawText,
                            `Callee "${callee.qualifiedName}" executes evalin/assignin('base', ...).`,
                            { onlyScriptOrGlobal: true, mayReadPreState: true }
                        )
                    }
                }
            }

            const boundCapturedInput = (arg: FieldExpr): boolean => {
                if (arg.kind === 'struct_literal') {
                    return !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'struct') &&
                        arg.originalCall?.args.every(boundCapturedInput) === true
                }
                return arg.kind !== 'call' || (fieldCalls.getBound(sc, arg.calleeName) === 'external' &&
                    !fieldCalls.isBuiltinShadowedInWorkspace(sc, arg.calleeName))
            }

            const evalCallExprUnchecked = (
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                conditional: boolean,
                curEnv: FieldVarEnv,
                minOutputs: number,
                method?: BoundScopeFieldIR
            ): VersionSet[] => {
                const resolved = method ?? fieldCalls.getBound(sc, callExpr.calleeName) ?? 'external'
                if (resolved === 'external') {
                    const first = callExpr.args[0]
                    const fevalTarget = first?.kind === 'literal' ? (first.stringValue ?? first.handleName) : undefined
                    if (callExpr.calleeName === 'feval' && fevalTarget != null &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'feval')) {
                        const fn = fieldCalls.getBound(sc, fevalTarget)
                        if (typeof fn === 'object') {
                            return evalCallExprUnchecked({ ...callExpr, calleeName: fevalTarget, args: callExpr.args.slice(1) },
                                conditional, curEnv, minOutputs, fn)
                        }
                    }
                    const body = markImmediateCallback(callExpr.calleeName, callExpr.args)
                    if (body != null && minOutputs <= 1) return [evalExpr(body, conditional, curEnv)]
                }
                const assertion = resolved === 'external' && callExpr.calleeComponents.length === 2 &&
                    callExpr.calleeComponents[0].name === 'testCase' &&
                    /^(verify|assert|assume|fatalAssert)/.test(callExpr.calleeComponents[1].name)
                if (assertion && /Equal$/.test(callExpr.calleeName)) recordComparedSlices(callExpr.args)
                if (resolved === 'external' && /^(isfinite|isnan|isinf|double|single|all|any|abs)$/.test(callExpr.calleeName) &&
                    !fieldCalls.isBuiltinShadowedInWorkspace(sc, callExpr.calleeName)) recordComparedSlices(callExpr.args, true)
                const argVersions: VersionSet[] = []
                if (resolved === 'external' && callExpr.calleeName === 'cellfun' && minOutputs <= 1 && callExpr.args[1]?.kind === 'var') {
                    const rows = curEnv.getVersions(callExpr.args[1].name)
                    const layout = rows == null ? undefined : iterGraph.cellLayout(rows)
                    if (layout?.entries != null && layout.slots.length > 0 && layout.slots.length <= MAX_SCOPE_UNROLL_STEPS &&
                        layout.slots.every(slot => {
                            const value = iterGraph.singleValue(slot)
                            return value?.kind === 'struct_literal' && value.shape === 'scalar'
                        })) {
                        const keys = projectedKeys(callExpr, layout.entries, sc, fieldCalls)
                        if (keys != null) {
                            // Evaluate the callback on all records. Its character results
                            // do not carry arbitrary fields from their source records.
                            const callback = callExpr.args[0]
                            callbackRows.set(callback, unionSets(...layout.slots))
                            evalExpr(callback, conditional, curEnv)
                            callbackRows.delete(callback)
                            recordPossibleThrow(curEnv)
                            const id = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('cell_keys'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'independent_external_api',
                                inputVersions: new Set(),
                                reason: 'Cell array of literal keys.'
                            })
                            projectedCells.set(id, { layout, keys })
                            return [new Set([id])]
                        }
                    }
                }
                const boundTables = new Set<number>()
                const firstCallCslIdx = callExpr.args.findIndex(arg => isPotentialCslArg(arg, curEnv))
                for (const [index, a] of callExpr.args.entries()) {
                    if (
                        a.kind === 'anonymous_func' &&
                        a.params.length > 0 &&
                        typeof resolved === 'object' &&
                        (firstCallCslIdx < 0 || index < firstCallCslIdx)
                    ) {
                        callbackRows.delete(a)
                        const table = callbackTable(resolved, index)
                        const layout = table == null ? undefined : iterGraph.cellLayout(argVersions[table])
                        if (layout != null && table != null) {
                            const columns = Array.from({ length: layout.columns }, () => new Set<VersionId>())
                            const columnHasEmpty = new Array<boolean>(layout.columns).fill(false)
                            layout.slots.forEach((slot, i) => {
                                const colIdx = i % layout.columns
                                if (slot.size === 0) {
                                    columnHasEmpty[colIdx] = true
                                } else {
                                    for (const id of slot) columns[colIdx].add(id)
                                }
                            })
                            const hasMixedPrimitiveColumn = columns.some((c, colIdx) => c.size > 0 && columnHasEmpty[colIdx])
                            if (!hasMixedPrimitiveColumn) {
                                if (fieldCalls.getBound(resolved, 'size') === 'external' &&
                                    !fieldCalls.isBuiltinShadowedInWorkspace(resolved, 'size') &&
                                    onlyCallbackRows(resolved, table, index, columns.map(c => c.size === 0))) boundTables.add(table)
                                callbackRows.set(a, new Set([iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('row'),
                                    uri: sc.uri,
                                    range: a.range,
                                    originClass: 'aggregate_element',
                                    cell: { rows: 1, columns: columns.length, slots: columns },
                                    inputVersions: unionSets(...columns),
                                    reason: 'Callback receives one row of the cell table.'
                                })]))
                            }
                        }
                    }
                    const ids = evalExpr(a, conditional, curEnv)
                    argVersions.push(ids.size > 0 && isValidatedSet(ids, true) ? new Set<VersionId>() : ids)
                }
                const outCount = Math.max(1, minOutputs)
                if (fieldCalls.classifyBoundCallEffect(sc, callExpr) === 'possible_throw') {
                    recordPossibleThrow(curEnv)
                }

                if (resolved === 'ambiguous' || resolved === 'unavailable') {
                    const allInputs = unionSets(...argVersions)
                    const reason = resolved === 'ambiguous'
                        ? `Ambiguous call target "${callExpr.calleeName}" (conflicting imports).`
                        : `Selected workspace target "${callExpr.calleeName}" has no analyzed body.`
                    iterGraph.addTaint(allInputs, {
                        uri: sc.uri,
                        range: callExpr.range,
                        expression: callExpr.rawText,
                        pathScope: { kind: 'all' },
                        kind: 'unresolved_call_edge',
                        role: 'all',
                        reason
                    })
                    const implicitClsEntry = resolved === 'unavailable'
                        ? (classDefsByName.get(callExpr.calleeName) ?? classDefsByName.get(callExpr.calleeName.toLowerCase()))
                        : undefined
                    const isImplicitHandleCtor = implicitClsEntry != null &&
                        isHandleClassInfo(implicitClsEntry.cls, implicitClsEntry.qualifiedName) &&
                        !singletonFactories.has(sc.scopeKey)
                    return Array.from({ length: outCount }, () => {
                        const retNodeId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('ambig_ret'),
                            uri: sc.uri,
                            range: callExpr.range,
                            // The verified factory has a single no-argument constructor
                            // and initializes its private store with an empty struct.
                            originClass: resolved === 'unavailable' && singletonFactories.has(sc.scopeKey) && callExpr.args.length === 0
                                ? 'independent_external_api'
                                : 'dependent_external_api',
                            inputVersions: allInputs,
                            reason
                        })
                        if (isImplicitHandleCtor) {
                            handleCtorIds.add(retNodeId)
                        }
                        return new Set([retNodeId])
                    })
                }

                if (resolved === 'external') {
                    const lowerName = callExpr.calleeName.toLowerCase()
                    const allInputs = unionSets(...argVersions)
                    if (lowerName === 'randstream') {
                        const stream = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('stream'),
                            stream: !fieldCalls.isBuiltinShadowedInWorkspace(sc, callExpr.calleeName),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'independent_external_api',
                            inputVersions: new Set(),
                            reason: 'RandStream returns a class instance.'
                        })
                        return [new Set([stream])]
                    }

                    // Inline non-retroactive dynamic workspace mutations (`eval`/`evalc`/`evalin`/`assignin`/`run`)
                    const captured = callExpr.capturedCall
                    if (captured != null && minOutputs <= 1 && typeof fieldCalls.getBound(sc, captured.calleeName) === 'object' &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'evalc') && captured.args.every(boundCapturedInput)) {
                        evalCallExpr(captured, conditional, curEnv, 0)
                        return [new Set()]
                    }
                    const evalTarget = !sc.shadowedBuiltins.has(lowerName)
                        ? classifyEvalWorkspaceCall(callExpr.calleeName, callExpr.args)
                        : null
                    const indirectMut = evalTarget == null && !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)
                        ? classifyIndirectWorkspaceMutationCall(callExpr.calleeName, callExpr.args)
                        : null
                    if (evalTarget != null || indirectMut != null) {
                        const mutReason = indirectMut != null
                            ? `${callExpr.rawText.slice(0, 80)} invokes dynamic workspace operation via ${lowerName}(...).`
                            : `${lowerName}(...) executes or mutates dynamic workspace state.`
                        const effTarget = evalTarget ?? indirectMut?.target
                        const effBuiltin = evalTarget != null ? lowerName : (indirectMut?.targetName ?? lowerName)
                        if (effTarget === 'base') {
                            baseEvalMutated = true
                            scopeBaseEvalTainted.add(sc.scopeKey)
                            if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                                applyWorkspaceDynamicMutation(curEnv, callExpr.range, callExpr.rawText, mutReason, {
                                    onlyScriptOrGlobal: true,
                                    mayReadPreState: effBuiltin === 'evalin'
                                })
                            }
                        } else {
                            if (effTarget === 'caller_or_dynamic') {
                                callerEvalMutated = true
                                scopeCallerEvalTainted.add(sc.scopeKey)
                            }
                            applyWorkspaceDynamicMutation(curEnv, callExpr.range, callExpr.rawText, mutReason, {
                                mayReadPreState: effTarget === 'dynamic' || (effTarget !== 'self_clear_or_load' && effBuiltin !== 'assignin')
                            })
                        }
                        if (effTarget === 'dynamic' && allInputs.size > 0) {
                            iterGraph.addTaint(allInputs, {
                                uri: sc.uri,
                                range: callExpr.range,
                                expression: callExpr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unresolved_call_edge',
                                role: 'all',
                                reason: mutReason
                            })
                        }
                        return Array.from({ length: outCount }, () => new Set([
                            iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('eval_ret'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'opaque_expr',
                                inputVersions: allInputs,
                                reason: mutReason
                            })
                        ]))
                    }

                    // The recursive projection already records the field reads.
                    // Encoding its result returns text with no record aliases only when the visitor
                    // does not synthesize static struct fields outside the visited input.
                    if (lowerName === 'jsonencode' && callExpr.args.length === 1 &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)) {
                        const input = callExpr.args[0]
                        const visitor = input.kind === 'call' ? fieldCalls.getBound(sc, input.calleeName) : undefined
                        const visitorSymOut = typeof visitor === 'object' ? currentIterSummaries.get(visitor.scopeKey)?.outputs[0] : undefined
                        if (
                            typeof visitor === 'object' &&
                            fieldLoops.visitsFields(visitor) &&
                            (visitorSymOut != null ? !hasSynthesizedStaticFields(visitorSymOut) : argVersions[0].size === 0)
                        ) return [new Set()]
                    }
                    if (lowerName === 'cell' && !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)) {
                        return [new Set([iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cell_alloc'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'aggregate_element',
                            inputVersions: new Set(),
                            elements: new Set(),
                            reason: 'Preallocated cell array.'
                        })])]
                    }
                    // Harmless pure MATLAB scalar/validation builtins (e.g. `isstruct(cfg)`, `isscalar(cfg)`, `numel(x)`)
                    const builtinUnshadowed = !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName) && !sc.hasWildcardImport
                    const isPureBuiltin = builtinUnshadowed && (HARMLESS_PURE_EXTERNAL_BUILTINS.has(lowerName) ||
                        (lowerName === 'repmat' && (argVersions[0]?.size === 0 ||
                            /^repmat\(\s*\(\s*1\s*:\s*[A-Za-z]\w*\s*\)\s*\.?'\s*,/.test(callExpr.rawText))))
                    if (isPureBuiltin) {
                        return Array.from({ length: outCount }, () => new Set())
                    }
                    // Cell-preserving builtins (`sort`, `unique`, `lower`, `upper`, `strtrim`, `fullfile`)
                    // return non-cell only when every argument is proven non-cell.
                    if (builtinUnshadowed && CELL_PRESERVING_EXTERNAL_BUILTINS.has(lowerName)) {
                        const allArgsNonCell = allInputs.size === 0 && callExpr.args.every(a =>
                            isProvenNonCellValueExpr(a, name => fieldCalls.getBound(sc, name) === 'external' &&
                                !fieldCalls.isBuiltinShadowedInWorkspace(sc, name)) ||
                            numericFacts.proves(sc, a)
                        )
                        if (allArgsNonCell) {
                            return Array.from({ length: outCount }, () => new Set())
                        }
                    }

                    // Dimensions affect the layout, but only the first argument supplies elements.
                    // Retain aggregate uncertainty for queries about a particular element.
                    if ((lowerName === 'repmat' || lowerName === 'reshape' || (lowerName === 'permute' && !sc.hasWildcardImport)) &&
                        argVersions.length >= 2 &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)) {
                        const input = argVersions[0]
                        if (input.size === 0) return [new Set()]
                        if (isVectorView(input)) return [input]
                        const template = iterGraph.singleValue(input)
                        if (lowerName === 'repmat' && template?.kind === 'struct_literal' &&
                            template.shape === 'scalar' && template.fields.size > 0) {
                            const id = iterGraph.addNode({
                                kind: 'copy', id: iterGraph.allocId('replica'), from: input, nonScalarReplica: true, uri: sc.uri, range: callExpr.range
                            })
                            replicas.add(id)
                            return [new Set([id])]
                        }
                        const array = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('array'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'aggregate_element',
                            container: input,
                            inputVersions: input,
                            reason: lowerName + ' preserves element values.'
                        })
                        const first = callExpr.args[0]
                        if (first?.kind === 'struct_literal' && first.operands.length === 0) emptyReplicas.add(array)
                        return [new Set([array])]
                    }

                    // Independent stateless external constructor allowlist (`jsondecode(fileread(...))`)
                    // ONLY when NO tracked struct/unknown argument flows in and not shadowed!
                    if (builtinUnshadowed && INDEPENDENT_STATELESS_EXTERNAL_APIS.has(lowerName) && allInputs.size === 0) {
                        return Array.from({ length: outCount }, (_, outIdx) => new Set([
                            internUnknown(
                                `indep_ext|${sc.uri}|${rangeKey(callExpr.range)}|${outIdx}|${callExpr.calleeName}`,
                                () => iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('indep_ext'),
                                    uri: sc.uri,
                                    range: callExpr.range,
                                    originClass: 'independent_external_api',
                                    inputVersions: new Set(),
                                    reason: `Stateless external API call "${callExpr.calleeName}".`
                                })
                            )
                        ]))
                    }

                    // TestCase assertion methods (`testCase.verifyEqual(a, b)`): read-only verification calls,
                    // NOT unknown struct mutations!
                    if (assertion) {
                        return Array.from({ length: outCount }, () => new Set())
                    }

                    if (sc.globalVars.size > 0) {
                        applyWorkspaceDynamicMutation(
                            curEnv,
                            callExpr.range,
                            callExpr.rawText,
                            `External call "${callExpr.calleeName}" may read or mutate global variables.`,
                            { onlyGlobals: true, mayReadPreState: true }
                        )
                    }
                    if (sc.nestedSharedVars.size > 0) {
                        taintNestedSharedVarsInEnv(curEnv, callExpr.range, callExpr.rawText, true)
                    }
                    for (let aIdx = 0; aIdx < callExpr.args.length; aIdx++) {
                        invalidateHandleArgIfNeeded(callExpr.args[aIdx], argVersions[aIdx] ?? new Set(), curEnv, callExpr.range, callExpr.rawText)
                    }

                    // Channel constructors return new System objects. Keep
                    // uncertain input reads, but do not alias a struct argument
                    // with the object returned by the constructor.
                    const newObject = (callExpr.calleeName === 'comm.RicianChannel' || callExpr.calleeName === 'comm.RayleighChannel') &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, callExpr.calleeName)
                    if (allInputs.size > 0) {
                        const reason = `External or unindexed call "${callExpr.calleeName}" receives struct arguments.`
                        iterGraph.addTaint(allInputs, {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'unresolved_call_edge',
                            role: 'reader',
                            reason
                        })
                        iterGraph.addTaint(allInputs, {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'unresolved_call_edge',
                            role: 'existence_check',
                            reason
                        })
                        if (newObject) return [new Set()]
                        const inputSig = sortedSetKey(allInputs)
                        return Array.from({ length: outCount }, (_, outIdx) => new Set([
                            internUnknown(
                                `dep_ext|${sc.uri}|${rangeKey(callExpr.range)}|${outIdx}|${callExpr.calleeName}|${inputSig}`,
                                () => iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('dep_ext'),
                                    uri: sc.uri,
                                    range: callExpr.range,
                                    originClass: 'dependent_external_api',
                                    inputVersions: allInputs,
                                    reason
                                })
                            )
                        ]))
                    }

                    if (newObject) return [new Set()]
                    // Zero-struct-arg external call NOT on stateless allowlist -> opaque_expr (cannot assume disjoint!)
                    return Array.from({ length: outCount }, (_, outIdx) => new Set([
                        internUnknown(
                            `ext_opaque|${sc.uri}|${rangeKey(callExpr.range)}|${outIdx}|${callExpr.calleeName}`,
                            () => iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('ext_opaque'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'opaque_expr',
                                inputVersions: new Set(),
                                reason: `External call "${callExpr.calleeName}" is outside the stateless allowlist.`
                            })
                        )
                    ]))
                }

                // Resolved workspace callee `resolved`!
                const callee = resolved
                const omittedArgIndices = new Set<number>()
                const firstCslIdx = callExpr.args.findIndex(a => isPotentialCslArg(a, curEnv))
                const rawCslInputs = firstCslIdx >= 0 ? unionSets(...argVersions.slice(firstCslIdx)) : undefined
                let cslApplyStart = firstCslIdx
                // Bind MATLAB R2021a+ `arguments` name-value struct parameters (Name=Value, 'Name', Value, or scalar struct)
                if (callee.nameValueParams.length > 0) {
                    const sortedNvParams = [...callee.nameValueParams].sort((a, b) => a.paramIndex - b.paramIndex)
                    const firstNvIdxInSignature = sortedNvParams[0].paramIndex
                    const anyClassExpansion = sortedNvParams.some(p => p.classPropertyExpansions.length > 0)
                    const resolveNvTarget = (rawName: string): { nvParam: typeof sortedNvParams[number], fieldName: string } | null => {
                        if (rawName.length === 0) {
                            return null
                        }
                        const exactMatches: Array<{ nvParam: typeof sortedNvParams[number], fieldName: string }> = []
                        for (const p of sortedNvParams) {
                            const exactCase = p.fields.find(f => f.fieldName === rawName)
                            if (exactCase != null) {
                                exactMatches.push({ nvParam: p, fieldName: exactCase.fieldName })
                            }
                        }
                        if (exactMatches.length === 1) {
                            return exactMatches[0]
                        }
                        if (exactMatches.length > 1) {
                            return null
                        }
                        const lower = rawName.toLowerCase()
                        const ciMatches: Array<{ nvParam: typeof sortedNvParams[number], fieldName: string }> = []
                        for (const p of sortedNvParams) {
                            for (const f of p.fields) {
                                if (f.fieldName.toLowerCase() === lower) {
                                    ciMatches.push({ nvParam: p, fieldName: f.fieldName })
                                }
                            }
                        }
                        if (ciMatches.length === 1) {
                            return ciMatches[0]
                        }
                        if (ciMatches.length > 1) {
                            return null
                        }
                        // Prefix matching is unsound when any `opts.?Class` expansion can introduce additional fields
                        if (anyClassExpansion) {
                            return null
                        }
                        const prefixMatches: Array<{ nvParam: typeof sortedNvParams[number], fieldName: string }> = []
                        for (const p of sortedNvParams) {
                            for (const f of p.fields) {
                                if (f.fieldName.toLowerCase().startsWith(lower)) {
                                    prefixMatches.push({ nvParam: p, fieldName: f.fieldName })
                                }
                            }
                        }
                        return prefixMatches.length === 1 ? prefixMatches[0] : null
                    }

                    const nvStates = new Map<typeof sortedNvParams[number], {
                        fields: Map<string, VersionSet>
                        fieldWrites: Map<string, FieldPathOccurrence>
                        cursorPlaceholders: Map<string, Omit<RecordedCursorSite, 'versions'>>
                    }>()
                    for (const p of sortedNvParams) {
                        nvStates.set(p, {
                            fields: new Map(),
                            fieldWrites: new Map(),
                            cursorPlaceholders: new Map()
                        })
                    }
                    const recordResolvedNv = (
                        resolvedTarget: { nvParam: typeof sortedNvParams[number], fieldName: string },
                        valVs: VersionSet,
                        keyRange: Range,
                        expression: string
                    ): void => {
                        const state = nvStates.get(resolvedTarget.nvParam)
                        if (state == null) {
                            return
                        }
                        state.fields.set(resolvedTarget.fieldName, valVs)
                        state.fieldWrites.set(resolvedTarget.fieldName, {
                            uri: sc.uri,
                            range: keyRange,
                            enclosingScope: sc.qualifiedName,
                            expression,
                            syntaxKind: 'struct_literal',
                            matchRole: 'exact',
                            conditional,
                            originLabel: sc.qualifiedName
                        })
                        if (shouldRecordUsageCursor(keyRange)) {
                            state.cursorPlaceholders.set(resolvedTarget.fieldName, {
                                range: keyRange,
                                rootVarName: resolvedTarget.nvParam.paramName,
                                path: [resolvedTarget.fieldName],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'struct_key'
                            })
                        } else {
                            state.cursorPlaceholders.delete(resolvedTarget.fieldName)
                        }
                    }

                    const dynamicSources = new Set<VersionId>()
                    let hasDynamicNv = false
                    let directStructVs: VersionSet | null = null
                    let positionalProvidedCount = Math.min(callExpr.args.length, firstNvIdxInSignature)

                    if (callee.hasRepeatingArgs || callee.hasVarargin) {
                        // Variable-length positional args before NV structs: bind explicit `Name=Value` args cleanly,
                        // and conservatively taint any positional arg at or past `firstRepeatingParamIndex` (or `firstNvIdxInSignature`).
                        const repeatingBoundary = callee.firstRepeatingParamIndex ?? firstNvIdxInSignature
                        let positionalCount = 0
                        for (let aIdx = 0; aIdx < callExpr.args.length; aIdx++) {
                            const arg = callExpr.args[aIdx]
                            const aVs = argVersions[aIdx] ?? new Set<VersionId>()
                            if (arg.kind === 'name_value_arg') {
                                const resolvedTarget = resolveNvTarget(arg.name)
                                if (resolvedTarget != null) {
                                    recordResolvedNv(resolvedTarget, aVs, arg.nameRange, arg.rawText)
                                } else {
                                    hasDynamicNv = true
                                    for (const id of aVs) dynamicSources.add(id)
                                }
                            } else {
                                const posIdx = positionalCount
                                positionalCount += 1
                                if (posIdx >= repeatingBoundary) {
                                    hasDynamicNv = true
                                    for (const id of aVs) dynamicSources.add(id)
                                }
                            }
                        }
                        positionalProvidedCount = Math.min(positionalCount, firstNvIdxInSignature)
                    } else {
                        // Omitted optional positional arguments may precede `Name=Value` arguments:
                        // start NV parsing at `min(firstNvIdxInSignature, firstNvIdx)` and mark skipped positional slots omitted.
                        const firstNvIdx = callExpr.args.findIndex(a => a.kind === 'name_value_arg')
                        const nvStartIdx = firstNvIdx >= 0 ? Math.min(firstNvIdxInSignature, firstNvIdx) : firstNvIdxInSignature
                        positionalProvidedCount = Math.min(callExpr.args.length, nvStartIdx)
                        const trailingArgs = callExpr.args.slice(nvStartIdx)
                        const trailingVs = argVersions.slice(nvStartIdx)
                        if (
                            trailingArgs.length === 1 &&
                            trailingArgs[0].kind !== 'name_value_arg' &&
                            !(trailingArgs[0].kind === 'literal' && trailingArgs[0].scalarType === 'string')
                        ) {
                            // MATLAB allows passing a scalar struct directly in place of name-value pairs (`f(x, s)`)
                            if (sortedNvParams.length === 1) {
                                directStructVs = trailingVs[0] ?? new Set<VersionId>()
                            } else {
                                hasDynamicNv = true
                                for (const id of trailingVs[0] ?? []) dynamicSources.add(id)
                            }
                        } else {
                            let t = 0
                            while (t < trailingArgs.length) {
                                const arg = trailingArgs[t]
                                if (arg.kind === 'name_value_arg') {
                                    const valVs = trailingVs[t] ?? new Set<VersionId>()
                                    const resolvedTarget = resolveNvTarget(arg.name)
                                    if (resolvedTarget != null) {
                                        recordResolvedNv(resolvedTarget, valVs, arg.nameRange, arg.rawText)
                                    } else {
                                        hasDynamicNv = true
                                        for (const id of valVs) dynamicSources.add(id)
                                    }
                                    t += 1
                                } else if (
                                    arg.kind === 'literal' &&
                                    arg.scalarType === 'string' &&
                                    arg.stringValue != null &&
                                    t + 1 < trailingArgs.length &&
                                    trailingArgs[t + 1].kind !== 'name_value_arg'
                                ) {
                                    const valVs = trailingVs[t + 1] ?? new Set<VersionId>()
                                    const keyRange = arg.innerRange ?? arg.range
                                    const resolvedTarget = resolveNvTarget(arg.stringValue)
                                    if (resolvedTarget != null) {
                                        recordResolvedNv(resolvedTarget, valVs, keyRange, `${arg.stringValue}`)
                                    } else {
                                        hasDynamicNv = true
                                        for (const id of valVs) dynamicSources.add(id)
                                    }
                                    t += 2
                                } else {
                                    hasDynamicNv = true
                                    const aVs = trailingVs[t] ?? new Set<VersionId>()
                                    for (const id of aVs) dynamicSources.add(id)
                                    t += 1
                                }
                            }
                        }
                    }

                    if (firstCslIdx >= 0) {
                        hasDynamicNv = true
                        directStructVs = null
                        if (rawCslInputs != null) {
                            for (const id of rawCslInputs) dynamicSources.add(id)
                        }
                        cslApplyStart = Math.min(firstCslIdx, firstNvIdxInSignature)
                    }

                    // Mark positional slots [positionalProvidedCount .. firstNvIdxInSignature - 1] explicitly omitted unless a CSL precedes them
                    for (let k = positionalProvidedCount; k < firstNvIdxInSignature; k++) {
                        if (firstCslIdx < 0 || k < firstCslIdx) {
                            omittedArgIndices.add(k)
                        }
                    }
                    const maxNvIdx = sortedNvParams[sortedNvParams.length - 1].paramIndex
                    const nextArgVersions: VersionSet[] = argVersions.slice(0, positionalProvidedCount)
                    while (nextArgVersions.length <= maxNvIdx) {
                        nextArgVersions.push(new Set())
                    }
                    for (const nvParam of sortedNvParams) {
                        const state = nvStates.get(nvParam)
                        if (state == null) {
                            continue
                        }
                        let nvOverrideSet: VersionSet
                        if (directStructVs != null && sortedNvParams.length === 1) {
                            nvOverrideSet = directStructVs
                        } else {
                            const nvSlId = iterGraph.addNode({
                                kind: 'struct_literal',
                                id: iterGraph.allocId('nv_call'),
                                closedKeys: !hasDynamicNv && nvParam.classPropertyExpansions.length === 0,
                                uri: sc.uri,
                                range: callExpr.range,
                                shape: 'scalar',
                                fields: state.fields,
                                fieldWrites: state.fieldWrites,
                                label: `${sc.qualifiedName}#nvCall(${callee.qualifiedName}:${nvParam.paramName})@${callExpr.range.start.line + 1}`
                            })
                            nvOverrideSet = new Set([nvSlId])
                            if (hasDynamicNv) {
                                const dynNvId = iterGraph.addNode({
                                    kind: 'dynamic_write',
                                    id: iterGraph.allocId('dyn_nv'),
                                    prev: nvOverrideSet,
                                    sourceVersions: dynamicSources,
                                    keyExpr: callExpr.rawText,
                                    uri: sc.uri,
                                    range: callExpr.range,
                                    pathScope: { kind: 'all' },
                                    kindTag: 'dynamic_field_access',
                                    reason: `Dynamic, repeating, or unrecognized name-value argument in "${callExpr.rawText}" cannot be statically resolved.`
                                })
                                nvOverrideSet = new Set([dynNvId])
                            }
                            for (const placeholder of state.cursorPlaceholders.values()) {
                                iterCursors.push({ ...placeholder, versions: nvOverrideSet })
                            }
                        }
                        nextArgVersions[nvParam.paramIndex] = nvOverrideSet
                    }
                    argVersions.splice(0, argVersions.length, ...nextArgVersions)
                } else if (callee.hasRepeatingArgs && callee.firstRepeatingParamIndex != null) {
                    const repStart = callee.firstRepeatingParamIndex
                    const repCount = Math.max(1, callee.inputParams.length - repStart)
                    for (let k = argVersions.length; k < repStart; k++) {
                        if (firstCslIdx < 0 || k < firstCslIdx) {
                            omittedArgIndices.add(k)
                        }
                    }
                    const nextArgs: VersionSet[] = argVersions.slice(0, repStart)
                    while (nextArgs.length < repStart) {
                        nextArgs.push(new Set())
                    }
                    for (let j = 0; j < repCount; j++) {
                        const slots: VersionSet[] = []
                        for (let aIdx = repStart + j; aIdx < argVersions.length; aIdx += repCount) {
                            slots.push(argVersions[aIdx] ?? new Set())
                        }
                        const slotUnion = unionSets(...slots)
                        const repNode = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('rep_args'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'aggregate_element',
                            cell: firstCslIdx >= 0 ? undefined : { rows: 1, columns: slots.length, slots },
                            inputVersions: slotUnion,
                            reason: `Repeating argument group in "${callExpr.rawText}".`
                        })
                        nextArgs.push(new Set([repNode]))
                    }
                    if (firstCslIdx >= 0) {
                        cslApplyStart = Math.min(firstCslIdx, repStart)
                    }
                    argVersions.splice(0, argVersions.length, ...nextArgs)
                } else {
                    for (let k = argVersions.length; k < callee.inputParams.length; k++) {
                        if (firstCslIdx < 0 || k < firstCslIdx) {
                            omittedArgIndices.add(k)
                        }
                    }
                }
                if (firstCslIdx >= 0) {
                    const cslInputs = rawCslInputs ?? unionSets(...argVersions.slice(cslApplyStart))
                    const cslNode = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('csl_arg'),
                        uri: sc.uri,
                        range: callExpr.range,
                        originClass: 'aggregate_element',
                        inputVersions: cslInputs,
                        reason: `Comma-separated list expansion in "${callExpr.rawText}" may shift subsequent arguments.`
                    })
                    const cslSet = new Set([cslNode])
                    if (cslInputs.size > 0) {
                        iterGraph.addTaint(cslInputs, {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'non_scalar_indexing',
                            role: 'reader',
                            reason: `Comma-separated list expansion in "${callExpr.rawText}" passes elements across call arguments.`
                        })
                    }
                    const targetLen = Math.max(argVersions.length, callee.inputParams.length)
                    for (let k = cslApplyStart; k < targetLen; k++) {
                        omittedArgIndices.delete(k)
                        argVersions[k] = unionSets(argVersions[k] ?? new Set(), cslSet)
                    }
                }
                const rest = callee.inputParams.length - 1
                if (callee.inputParams[rest] === 'varargin') {
                    const slots = argVersions.splice(rest)
                    argVersions.push(new Set([iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('args'),
                        uri: sc.uri,
                        range: callExpr.range,
                        originClass: 'aggregate_element',
                        cell: firstCslIdx >= 0 ? undefined : { rows: 1, columns: slots.length, slots },
                        inputVersions: unionSets(...slots),
                        reason: 'Variable-length input argument list.'
                    })]))
                    argVersions.push(...slots)
                }
                const callSiteId = `${sc.scopeKey}@${callExpr.range.start.line}:${callExpr.range.start.character}->${callee.scopeKey}`
                const checked = keyFacts.membershipKeys.get(callExpr)
                if (checked != null) {
                    const receiver = fieldReceiver(callExpr.args[0])
                    for (const name of checked) {
                        emitAccess('existence_check', argVersions[0], [name], receiver.rootVarName,
                            callExpr.range, callExpr.rawText, 'helper_existence_check', true)
                    }
                }
                const publication = memoized.publications.get(callExpr)
                if (publication != null) payloads.bind(publication.channel, undefined, curEnv.getVersions(publication.value) ?? new Set())
                const direct = memoized.directReads.get(callExpr)
                const retained = new Map<number, Set<VersionId>>()
                cellFlows.get(callee.scopeKey)?.bind(callExpr.args, keyFacts, (channel, transfer, key) => {
                    if (transfer.direction === 'input') {
                        const values = argVersions[transfer.index]
                        if (values != null) payloads.bind(channel, key, values)
                    } else {
                        const param = payloads.bind(channel, key)
                        const ids = retained.get(transfer.index) ?? new Set<VersionId>()
                        ids.add(param)
                        retained.set(transfer.index, ids)
                    }
                })

                // Cycle check
                if (callStack.has(callee.scopeKey)) {
                    const allInputs = unionSets(...argVersions)
                    const reason = `Recursive call cycle involving "${callee.qualifiedName}".`
                    iterGraph.addTaint(allInputs, {
                        uri: sc.uri,
                        range: callExpr.range,
                        expression: callExpr.rawText,
                        pathScope: { kind: 'all' },
                        kind: 'recursive_cycle',
                        role: 'all',
                        reason
                    })
                    return Array.from({ length: outCount }, () => {
                        const cycleId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cycle_ret'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'dependent_external_api',
                            inputVersions: allInputs,
                            reason
                        })
                        iterGraph.addTaint(new Set([cycleId]), {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'recursive_cycle',
                            role: 'all',
                            reason
                        })
                        return new Set([cycleId])
                    })
                }

                // Parametric 1-level literal-key / static key-list helper specialization (e.g., `getField`, `copyConfiguredKnobs`, `resolveNumericAxis`)
                const fallback = keyFacts.domains.fallbackKey(callee, callExpr)
                if (firstCslIdx < 0 && !callee.hasSelfWorkspaceMutation && !callee.hasCallerWorkspaceMutation && (callee.keyParamIndices.length > 0 || callee.keyListParamIndices.length > 0 || fallback != null) && specializationDepth < 1) {
                    const literalSubst = new Map<string, KeyLiteralItem>()
                    if (fallback != null) literalSubst.set(...fallback)
                    const listSubst = new Map<string, readonly KeyLiteralItem[]>()
                    let allKeyParamsLiteral = true
                    for (const kIdx of callee.keyParamIndices) {
                        const kParamName = callee.inputParams[kIdx]
                        const kArgExpr = callExpr.args[kIdx]
                        if (
                            kParamName != null &&
                            kArgExpr != null &&
                            kArgExpr.kind === 'literal' &&
                            kArgExpr.scalarType === 'string' &&
                            kArgExpr.stringValue != null
                        ) {
                            literalSubst.set(kParamName, {
                                key: kArgExpr.stringValue,
                                range: kArgExpr.innerRange ?? kArgExpr.range
                            })
                        } else {
                            allKeyParamsLiteral = false
                            break
                        }
                    }
                    if (allKeyParamsLiteral) {
                        for (const klIdx of callee.keyListParamIndices) {
                            const klParamName = callee.inputParams[klIdx]
                            const klArgExpr = callExpr.args[klIdx]
                            const parsedList = klArgExpr != null ? parseStaticRowStringArrayLiterals(klArgExpr) : null
                            if (klParamName != null && parsedList != null && parsedList.length > 0) {
                                listSubst.set(klParamName, parsedList)
                            } else {
                                allKeyParamsLiteral = false
                                break
                            }
                        }
                    }

                    if (allKeyParamsLiteral && (literalSubst.size > 0 || listSubst.size > 0)) {
                        // Always link non-key caller arguments to callee's symbolic ParamVersion nodes so
                        // formal producer queries inside primary or mixed helpers see specialized callers.
                        // Mark edges as specializedOnly when the callee's unspecialized body carries dynamic
                        // taints so forward consumption walks from specialized callers stay isolated!
                        const calleeSuppressesUnspecialized =
                            !callee.isPrimaryFunction &&
                            !callee.isClassMethod &&
                            !callee.isScriptGlobal &&
                            !helperCalledUnspecialized.has(callee.scopeKey)
                        if (!isUnspecializedLocalHelper) {
                            if (calleeSuppressesUnspecialized) suppressedCallees.add(callee.scopeKey)
                            const specializedOnly = !calleeSuppressesUnspecialized
                            for (let k = 0; k < Math.min(argVersions.length, callee.inputParams.length); k++) {
                                const pName = callee.inputParams[k]
                                if (
                                    pName != null &&
                                    !callee.keyParamIndices.includes(k) &&
                                    !callee.keyListParamIndices.includes(k) &&
                                    argVersions[k].size > 0
                                ) {
                                    const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                                    iterGraph.linkCallArgToParam(paramId, argVersions[k], conditional, specializedOnly)
                                    if (!specializedOnly) {
                                        iterGraph.linkEagerCallArgToParam(paramId, argVersions[k])
                                    }
                                    const edgeSig = `${callSiteId}|${k}|${conditional ? '1' : '0'}|${specializedOnly ? 's' : 'u'}|${describeVersionSetSig(iterGraph, argVersions[k], 0, versionSetSigMemo)}`
                                    iterCallEdgeSigs.add(edgeSig)
                                    if (!prevCallEdgeSigs.has(edgeSig)) {
                                        changed = true
                                        dirtyScopes.add(callee.scopeKey)
                                    }
                                }
                            }
                        }

                        // Record cursor sites on the literal key argument(s) at the call site!
                        const recordSpecializedKeyCursor = (
                            item: KeyLiteralItem,
                            targetSpec: KeyTargetSpec | undefined,
                            paramKindLabel: string
                        ): void => {
                            if (!shouldRecordUsageCursor(item.range)) {
                                return
                            }
                            // Bind cursor strictly to the uniquely proven struct parameter + prefix; never guess arg 0!
                            if (targetSpec == null || targetSpec === 'ambiguous') {
                                iterCursors.push({
                                    range: item.range,
                                    rootVarName: '<expr>',
                                    path: [item.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'unsupported',
                                    versions: new Set(),
                                    unsupportedReason: `Helper ${paramKindLabel} parameter in "${callee.qualifiedName}" targets multiple or non-parameter structs and cannot be uniquely bound at the call site.`
                                })
                                return
                            }
                            const structArgIdx = targetSpec.paramIndex
                            iterCursors.push({
                                range: item.range,
                                ...fieldReceiver(callExpr.args[structArgIdx]),
                                path: [...targetSpec.prefix, item.key],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'helper_key',
                                versions: argVersions[structArgIdx] ?? new Set<VersionId>()
                            })
                        }
                        for (const kIdx of callee.keyParamIndices) {
                            const kArgExpr = callExpr.args[kIdx]
                            if (kArgExpr?.kind === 'literal' && kArgExpr.stringValue != null && isValidMatlabFieldName(kArgExpr.stringValue)) {
                                recordSpecializedKeyCursor(
                                    { key: kArgExpr.stringValue, range: kArgExpr.innerRange ?? kArgExpr.range },
                                    callee.keyTargetSpecByKeyParam.get(kIdx),
                                    'key'
                                )
                            }
                        }
                        for (const klIdx of callee.keyListParamIndices) {
                            const klParamName = callee.inputParams[klIdx]
                            const items = klParamName != null ? listSubst.get(klParamName) : undefined
                            if (items == null) {
                                continue
                            }
                            const targetSpec = callee.keyListTargetSpecByParam.get(klIdx)
                            for (const item of items) {
                                recordSpecializedKeyCursor(item, targetSpec, 'key-list')
                            }
                        }

                        const nextStack = new Set(callStack)
                        nextStack.add(callee.scopeKey)
                        const specRes = evaluateScope(
                            callee,
                            argVersions,
                            literalSubst.size > 0 ? literalSubst : null,
                            listSubst.size > 0 ? listSubst : null,
                            {
                                helperName: callee.qualifiedName,
                                callSiteUri: sc.uri,
                                callSiteRange: callExpr.range,
                                callSiteExpr: callExpr.rawText
                            },
                            nextStack,
                            specializationDepth + 1,
                            conditional,
                            undefined,
                            omittedArgIndices.size > 0 ? omittedArgIndices : undefined
                        )
                        propagateCalleeWorkspaceMutations(
                            callee,
                            callExpr,
                            curEnv,
                            specRes.callerEvalMutated,
                            specRes.baseEvalMutated
                        )
                        if (sc.nestedSharedVars.size > 0) {
                            taintNestedSharedVarsInEnv(curEnv, callExpr.range, callExpr.rawText, true)
                        }
                        if (sc.globalVars.size > 0) {
                            applyWorkspaceDynamicMutation(
                                curEnv,
                                callExpr.range,
                                callExpr.rawText,
                                `Call "${callee.qualifiedName}" may read or mutate global variables.`,
                                { onlyGlobals: true, mayReadPreState: true }
                            )
                        }
                        for (let aIdx = 0; aIdx < callExpr.args.length; aIdx++) {
                            invalidateHandleArgIfNeeded(callExpr.args[aIdx], argVersions[aIdx] ?? new Set(), curEnv, callExpr.range, callExpr.rawText)
                        }
                        return Array.from({ length: Math.max(outCount, specRes.outputs.length) }, (_, r) => {
                            const body = specRes.outputs[r] ?? new Set()
                            if (body.size === 0) {
                                return new Set()
                            }
                            const retId = iterGraph.addNode({
                                kind: 'call_return',
                                id: iterGraph.allocId('ret_spec'),
                                callSiteId,
                                calleeScopeKey: callee.scopeKey,
                                outputIndex: r,
                                body,
                                label: `${callee.qualifiedName}#out[${r}]`
                            })
                            return new Set([retId])
                        })
                    }
                }

                // Normal workspace call: link caller arg versions -> callee ParamVersion nodes!
                const boundParamIds: Array<{ readonly index: number, readonly paramId: VersionId }> = []
                if (!isUnspecializedLocalHelper) {
                    if (callee.keyParamIndices.length > 0 || callee.keyListParamIndices.length > 0 || keyFacts.domains.fallback(callee) != null) {
                        if (!helperCalledUnspecialized.has(callee.scopeKey)) {
                            helperCalledUnspecialized.add(callee.scopeKey)
                            changed = true
                            dirtyScopes.add(callee.scopeKey)
                        }
                    }
                    for (let k = 0; k < Math.max(argVersions.length, callee.inputParams.length); k++) {
                        const pName = callee.hasVarargin && k > rest ? 'varargin{' + String(k - rest) + '}' : callee.inputParams[k]
                        if (omittedArgIndices.has(k)) {
                            if (pName != null && !callee.positionalParamDefaults.some(d => d.paramIndex === k)) {
                                const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                                iterGraph.omittedParamCallers.add(paramId)
                            }
                            continue
                        }
                        if (k >= argVersions.length) continue
                        if (pName != null) {
                            const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                            if (argVersions[k].size === 0) {
                                iterGraph.primitiveArguments.add(paramId)
                                continue
                            }
                            boundParamIds.push({ index: k, paramId })
                            iterGraph.linkCallArgToParam(paramId, argVersions[k], conditional, boundTables.has(k))
                            const edgeSig = `${callSiteId}|${k}|${conditional ? '1' : '0'}|${describeVersionSetSig(iterGraph, argVersions[k], 0, versionSetSigMemo)}`
                            iterCallEdgeSigs.add(edgeSig)
                            if (!prevCallEdgeSigs.has(edgeSig)) {
                                changed = true
                                dirtyScopes.add(callee.scopeKey)
                            }
                        }
                    }
                }

                // A switch on an unchanged argument or one of its literal fields
                // selects the return layout for this call. Keep the generic summary
                // for other callers.
                let summaryKey = callee.scopeKey
                let selector: typeof switchInput
                if (!callee.hasSelfWorkspaceMutation && !callee.hasCallerWorkspaceMutation) {
                    const branch = callee.statements.find(s => s.kind === 'branch' && s.switchExpr != null)
                    const test = branch?.kind === 'branch' ? branch.switchExpr : undefined
                    if ((test?.kind === 'var' && callee.hasVarargout) || (test?.kind === 'dotted_access' && test.path.length === 1)) {
                        const name = test.kind === 'var' ? test.name : test.rootName
                        const input = callee.inputParams.indexOf(name)
                        if (input >= 0 && (firstCslIdx < 0 || input < firstCslIdx)) {
                            const singleRes = test.kind === 'dotted_access' && argVersions[input] != null
                                ? iterGraph.singleValueWithFrame(argVersions[input], null)
                                : undefined
                            const record = singleRes?.node
                            const literal = test.kind === 'var'
                                ? staticFieldValue(callExpr.args[input])
                                : record?.kind === 'struct_literal' && iterGraph.isResolvedScalarStructLiteral(record, singleRes?.frame ?? null)
                                    ? record.literals?.get(test.path[0])
                                    : undefined
                            const writes = new Set<string>()
                            collectWrittenVarsInStmts(callee.statements, writes)
                            if (literal != null && !writes.has(name) && isTrackableLocalVar(callee, name)) {
                                const emptyRest = callee.hasVarargin && !writes.has('varargin') && firstCslIdx < 0
                                    ? callExpr.args.length === rest
                                    : undefined
                                selector = { expr: test, value: literal, emptyRest }
                                summaryKey += '|switch:' + JSON.stringify([literal, emptyRest])
                            }
                        }
                    }
                }
                let curCalleeSummary = currentIterSummaries.get(summaryKey)
                if (curCalleeSummary == null) {
                    const nextStack = new Set(callStack)
                    nextStack.add(callee.scopeKey)
                    curCalleeSummary = evaluateScope(callee, null, null, null, null, nextStack, specializationDepth, false, selector)
                    currentIterSummaries.set(summaryKey, curCalleeSummary)
                }

                // Propagate caller-workspace and base-workspace eval/assignin mutations inline at this call point!
                const prevSummary = summaries.get(callee.scopeKey)
                propagateCalleeWorkspaceMutations(
                    callee,
                    callExpr,
                    curEnv,
                    callee.hasCallerWorkspaceMutation || prevSummary?.hasCallerEvalMutation === true || curCalleeSummary.callerEvalMutated,
                    callee.hasBaseWorkspaceMutation || prevSummary?.hasBaseEvalMutation === true || curCalleeSummary.baseEvalMutated
                )
                if (sc.nestedSharedVars.size > 0) {
                    taintNestedSharedVarsInEnv(curEnv, callExpr.range, callExpr.rawText, true)
                }
                if (sc.globalVars.size > 0) {
                    applyWorkspaceDynamicMutation(
                        curEnv,
                        callExpr.range,
                        callExpr.rawText,
                        `Call "${callee.qualifiedName}" may read or mutate global variables.`,
                        { onlyGlobals: true, mayReadPreState: true }
                    )
                }
                for (let aIdx = 0; aIdx < callExpr.args.length; aIdx++) {
                    invalidateHandleArgIfNeeded(callExpr.args[aIdx], argVersions[aIdx] ?? new Set(), curEnv, callExpr.range, callExpr.rawText)
                }

                // Decide eager instantiation (small callees <= eagerInstantiateNodeLimit) vs lazy contextual call_return binding.
                const restOutput = callee.outputParams.length - 1
                let maxSymOutSize = 0
                for (let r = 0; r < outCount; r++) {
                    const variableOutput = callee.outputParams[restOutput] === 'varargout' && r >= restOutput
                    const outputIndex = variableOutput ? restOutput : r
                    const symOut = curCalleeSummary?.outputs[outputIndex]
                    if (symOut == null || symOut.size === 0) continue
                    const sizeKey = `${summaryKey}#${outputIndex}`
                    let sz = symOutSizeCache.get(sizeKey)
                    if (sz == null) {
                        sz = iterGraph.countReachable(symOut, eagerInstantiateNodeLimit)
                        symOutSizeCache.set(sizeKey, sz)
                    }
                    if (sz > maxSymOutSize) maxSymOutSize = sz
                    if (maxSymOutSize > eagerInstantiateNodeLimit) break
                }

                const useLazyBinding =
                    maxSymOutSize > eagerInstantiateNodeLimit ||
                    totalEagerClonedNodes + maxSymOutSize > MAX_TOTAL_EAGER_CLONE_NODES

                if (useLazyBinding) {
                    const sortedArgSigs = argVersions.map(vs => sortedSetKey(vs))
                    const omittedKey = omittedArgIndices.size > 0
                        ? [...omittedArgIndices].sort((a, b) => a - b).join(',')
                        : ''
                    const lazyCacheKey = JSON.stringify([
                        callSiteId,
                        activeSubstKey(),
                        summaryKey,
                        conditional,
                        isUnspecializedLocalHelper,
                        outCount,
                        omittedKey,
                        sortedArgSigs
                    ])
                    const cachedLazy = boundLazyOutputs.get(lazyCacheKey)
                    if (cachedLazy != null) {
                        return cachedLazy
                    }

                    const frame: CallBindingFrame = {
                        frameId: nextLazyFrameId++,
                        calleeScopeKey: callee.scopeKey,
                        callerArgs: argVersions.map(vs => new Set(vs)),
                        omittedArgIndices: omittedArgIndices.size > 0 ? new Set(omittedArgIndices) : undefined,
                        callSiteUri: sc.uri,
                        callSiteRange: callExpr.range,
                        isConditional: conditional,
                        isUnspecializedLocalHelper,
                        retIdsByOutput: new Map(),
                        symOutsByOutput: new Map()
                    }
                    const rootFrame = pushSubstFrame(null, frame)

                    const lazyResults = Array.from({ length: outCount }, (_, r): VersionSet => {
                        const variableOutput = callee.outputParams[restOutput] === 'varargout' && r >= restOutput
                        const outputIndex = variableOutput ? restOutput : r
                        const symOut = curCalleeSummary?.outputs[outputIndex]
                        const stored = retained.get(variableOutput ? r - restOutput : r)
                        if (stored != null && r === 1) {
                            const hit = memoized.hit(callExpr)
                            if (hit != null) cacheHits.set(hit, stored)
                        }
                        if (direct != null && r === 1) {
                            const directBody = new Set([payloads.bind(direct, undefined)])
                            const retId = iterGraph.addNode({
                                kind: 'call_return',
                                id: iterGraph.allocId('ret'),
                                callSiteId,
                                calleeScopeKey: callee.scopeKey,
                                outputIndex: r,
                                body: directBody,
                                label: `${callee.qualifiedName}#out[${r}]`
                            })
                            return new Set([retId])
                        }
                        if (symOut == null || symOut.size === 0) {
                            if (stored == null || stored.size === 0) return new Set()
                            const retId = iterGraph.addNode({
                                kind: 'call_return',
                                id: iterGraph.allocId('ret'),
                                callSiteId,
                                calleeScopeKey: callee.scopeKey,
                                outputIndex: r,
                                body: stored,
                                label: `${callee.qualifiedName}#out[${r}]`
                            })
                            return new Set([retId])
                        }

                        // Mark reachable merges in symOut (and directly in callee scope) as instantiated so
                        // formal queries stay scoped to callee while forward walks synthesize merges live under fwdStack.
                        const mergeCacheKey = `${summaryKey}#${outputIndex}`
                        let reachableMerges = symOutMergeIdsCache.get(mergeCacheKey)
                        if (reachableMerges == null) {
                            reachableMerges = iterGraph.collectReachableMergeIds(symOut)
                            symOutMergeIdsCache.set(mergeCacheKey, reachableMerges)
                        }
                        if (!isUnspecializedLocalHelper) {
                            for (const mId of reachableMerges) {
                                const origPending = iterPendingMergesById.get(mId)
                                if (origPending != null) {
                                    origPending.wasInstantiated = true
                                    origPending.wasLazilyInstantiated = true
                                }
                            }
                        }

                        let resultSym: VersionSet = symOut
                        let attachFrame: CallBindingFrame | undefined = frame
                        let deferredCellSlot: number | undefined
                        if (variableOutput) {
                            const rawSlot = iterGraph.cellElement(symOut, r - restOutput)
                            if (rawSlot != null) {
                                resultSym = rawSlot
                                attachFrame = frame
                            } else {
                                const framedSlot = iterGraph.cellElementWithFrame(symOut, r - restOutput, rootFrame)
                                if (framedSlot != null && framedSlot.frame === rootFrame) {
                                    resultSym = framedSlot.versions
                                    attachFrame = frame
                                } else {
                                    // Nested lazy frame: keep outer `frame` intact and extract the slot on a wrapper node.
                                    resultSym = symOut
                                    attachFrame = frame
                                    deferredCellSlot = r - restOutput
                                }
                            }
                        }

                        const checkFrame = attachFrame != null ? pushSubstFrame(null, attachFrame) : null
                        if (resultSym.size > 0 && !iterGraph.canYieldNonEmpty(resultSym, checkFrame)) {
                            resultSym = new Set()
                        }

                        const body = stored == null ? resultSym : unionSets(resultSym, stored)
                        if (body.size === 0) {
                            return new Set()
                        }

                        const retId = iterGraph.addNode({
                            kind: 'call_return',
                            id: iterGraph.allocId('ret'),
                            callSiteId,
                            calleeScopeKey: callee.scopeKey,
                            outputIndex: r,
                            body,
                            label: `${callee.qualifiedName}#out[${r}]`,
                            lazyBinding: resultSym.size > 0 ? attachFrame : undefined,
                            callerForwardInputs: stored
                        })

                        if (resultSym.size > 0 && attachFrame === frame) {
                            frame.retIdsByOutput.set(r, retId)
                            frame.symOutsByOutput.set(r, resultSym)
                            iterGraph.addLazyOutputCallReturn(resultSym, retId, frame.frameId, conditional)
                        }
                        if (deferredCellSlot != null) {
                            const slotNodeId = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('varargout_slot'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'aggregate_element',
                                cellSlot: deferredCellSlot,
                                inputVersions: new Set([retId]),
                                reason: `Lazy varargout slot #${deferredCellSlot + 1} from "${callee.qualifiedName}".`
                            })
                            return new Set([slotNodeId])
                        }
                        return new Set([retId])
                    })

                    if (!isUnspecializedLocalHelper) {
                        const directMerges = scopePendingMerges.get(callee.scopeKey)
                        if (directMerges != null) {
                            for (const pm of directMerges) {
                                pm.wasInstantiated = true
                                pm.wasLazilyInstantiated = true
                            }
                        }
                        for (const { index, paramId } of boundParamIds) {
                            iterGraph.addLazyCallArgEdge(argVersions[index], {
                                frame,
                                paramId,
                                isConditional: conditional,
                                specializedOnly: boundTables.has(index)
                            })
                        }
                    }

                    boundLazyOutputs.set(lazyCacheKey, lazyResults)
                    return lazyResults
                }

                // Eager path (small callees <= eagerInstantiateNodeLimit)
                if (!isUnspecializedLocalHelper) {
                    for (const { index, paramId } of boundParamIds) {
                        if (!boundTables.has(index)) {
                            iterGraph.linkEagerCallArgToParam(paramId, argVersions[index])
                        }
                    }
                }
                // Outputs of a single invocation share bindings. Keep the return
                // wrappers distinct, but instantiate their common dependencies once.
                const bindings = new Map<VersionId, VersionSet>()
                // Omitted arguments carry caller-specific locations. For complete
                // bindings within the same call site, match summary, control flow, arity and sorted inputs.
                let shared: VersionSet[] | undefined
                if (
                    omittedArgIndices.size === 0 &&
                    !callee.hasVarargin &&
                    argVersions.length >= callee.inputParams.length &&
                    argVersions.some(vs => vs.size > 0)
                ) {
                    const key = JSON.stringify([
                        callSiteId,
                        activeSubstKey(),
                        summaryKey,
                        conditional,
                        isUnspecializedLocalHelper,
                        outCount,
                        argVersions.map(vs => sortedSetKey(vs))
                    ])
                    shared = boundOutputs.get(key)
                    if (shared == null) {
                        shared = []
                        boundOutputs.set(key, shared)
                    }
                }
                return Array.from({ length: outCount }, (_, r) => {
                    const variableOutput = callee.outputParams[restOutput] === 'varargout' && r >= restOutput
                    const outputIndex = variableOutput ? restOutput : r
                    const symOut = curCalleeSummary?.outputs[outputIndex]
                    if (symOut == null || symOut.size === 0) {
                        return new Set()
                    }
                    const nodesBefore = iterGraph.nodes.size
                    const instantiated = shared?.[outputIndex] ?? iterGraph.instantiateForCallSite(
                        symOut,
                        callee.scopeKey,
                        argVersions,
                        callSiteId,
                        sc.uri,
                        callExpr.range,
                        bindings,
                        (origMergeId, clonedMergeId, clonedDst, clonedSrc) => {
                            if (isUnspecializedLocalHelper) {
                                return
                            }
                            const origPending = iterPendingMergesById.get(origMergeId)
                            if (origPending == null) {
                                return
                            }
                            origPending.wasInstantiated = true
                            const clonedPending: PendingStructMerge = {
                                mergeId: clonedMergeId,
                                dstVs: clonedDst,
                                srcVs: clonedSrc,
                                mode: origPending.mode,
                                dstVar: origPending.dstVar,
                                srcRootName: origPending.srcRootName,
                                uri: origPending.uri,
                                range: origPending.range,
                                expression: origPending.expression,
                                enclosingScope: origPending.enclosingScope,
                                enclosingScopeKey: origPending.enclosingScopeKey,
                                conditional: origPending.conditional || conditional,
                                viaHelper: origPending.viaHelper ?? callee.qualifiedName,
                                wasInstantiated: false
                            }
                            iterPendingMerges.push(clonedPending)
                            iterPendingMergesById.set(clonedMergeId, clonedPending)
                            iterGraph.mergeMetaById.set(clonedMergeId, clonedPending)
                        },
                        omittedArgIndices
                    )
                    if (shared?.[outputIndex] == null) {
                        totalEagerClonedNodes += Math.max(0, iterGraph.nodes.size - nodesBefore)
                    }
                    if (shared != null) shared[outputIndex] = instantiated
                    const result = variableOutput ? iterGraph.cellElement(instantiated, r - restOutput) ?? instantiated : instantiated
                    const stored = retained.get(variableOutput ? r - restOutput : r)
                    if (stored != null && r === 1) {
                        const hit = memoized.hit(callExpr)
                        if (hit != null) cacheHits.set(hit, stored)
                    }
                    const body = direct != null && r === 1
                        ? new Set([payloads.bind(direct, undefined)])
                        : stored == null ? result : unionSets(result, stored)
                    if (body.size === 0) {
                        return new Set()
                    }
                    const retId = iterGraph.addNode({
                        kind: 'call_return',
                        id: iterGraph.allocId('ret'),
                        callSiteId,
                        calleeScopeKey: callee.scopeKey,
                        outputIndex: r,
                        body,
                        label: `${callee.qualifiedName}#out[${r}]`
                    })
                    for (const origOutId of symOut) {
                        if (!instantiated.has(origOutId)) {
                            iterGraph.linkSymbolicOutputInstance(origOutId, retId, conditional)
                        }
                    }
                    return new Set([retId])
                })
            }

            const evalCallExpr = (
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                conditional: boolean,
                curEnv: FieldVarEnv,
                minOutputs: number
            ): VersionSet[] => {
                const outputs = evalCallExprUnchecked(callExpr, conditional, curEnv, minOutputs)
                if (fieldCalls.isDirectAlwaysThrowExpr(sc, callExpr)) {
                    throw mandatoryThrow
                }
                return outputs
            }

            const evalEmptyNumericKind = (expr: FieldExpr, curEnv: FieldVarEnv): EmptyNumericState | undefined => {
                if (isEmptyNumericLiteralExpr(expr)) {
                    return 'exact'
                }
                if (expr.kind === 'var' && scopeState.activeKeySubst?.has(expr.name) !== true && !scopeState.activeLambdaParams.has(expr.name)) {
                    if (
                        !isTrackableLocalVar(sc, expr.name) ||
                        (!curEnv.hasBinding(expr.name) && !sc.localVarNames.has(expr.name))
                    ) {
                        return undefined
                    }
                    return curEnv.getEmptyNumeric(expr.name)
                }
                return undefined
            }

            const evalIsNonConvertibleNumeric = (expr: FieldExpr, curEnv: FieldVarEnv): boolean => {
                if (expr.kind === 'var' && scopeState.activeKeySubst?.has(expr.name) !== true && !scopeState.activeLambdaParams.has(expr.name)) {
                    return isTrackableLocalVar(sc, expr.name) && curEnv.isNonConvertibleNumeric(expr.name)
                }
                if (expr.kind === 'call' && !sc.hasWildcardImport) {
                    const lower = expr.calleeName.toLowerCase()
                    if (
                        NON_CONVERTIBLE_NUMERIC_BUILTINS.has(lower) &&
                        fieldCalls.getBound(sc, expr.calleeName) === 'external' &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, lower) &&
                        !expr.args.some(a => a.kind === 'literal' && a.stringValue?.toLowerCase() === 'like')
                    ) {
                        return true
                    }
                }
                return false
            }

            const applyAssignTarget = (
                lhs: AssignLhsTarget,
                rhsVs: VersionSet,
                rawText: string,
                conditional: boolean,
                curEnv: FieldVarEnv,
                emptyState?: EmptyNumericState,
                unmodeledInputs?: VersionSet,
                rhs?: FieldExpr,
                nonScalarReplicaWrite = false,
                nonConvertibleNumeric = false
            ): void => {
                const taintSharedVarWrite = (varName: string, writtenSet: VersionSet, range: Range): void => {
                    if (writtenSet.size === 0 || !sc.nestedSharedVars.has(varName)) return
                    const reason = `Variable "${varName}" is shared with nested or enclosing scopes in ${sc.qualifiedName}.`
                    if (sc.parentScopeKey != null || sc.nestedMutatedVars.has(varName)) {
                        iterGraph.addTaint(writtenSet, {
                            uri: sc.uri,
                            range,
                            expression: rawText,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'all',
                            reason
                        })
                    } else {
                        iterGraph.addTaint(writtenSet, {
                            uri: sc.uri,
                            range,
                            expression: rawText,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'reader',
                            reason
                        })
                        iterGraph.addTaint(writtenSet, {
                            uri: sc.uri,
                            range,
                            expression: rawText,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'existence_check',
                            reason
                        })
                    }
                }
                const taintGlobalOrMutatedPersistentEscape = (
                    varName: string,
                    writtenSet: VersionSet,
                    escapedRhs: VersionSet,
                    range: Range,
                    exprText: string
                ): void => {
                    const isGlobalTarget = sc.globalVars.has(varName)
                    const isMutatedPersistentTarget = sc.persistentClassifications.get(varName)?.mode === 'mutated'
                    if (!isGlobalTarget && !isMutatedPersistentTarget) return
                    const storageKind = isMutatedPersistentTarget ? 'mutated_persistent_storage' : 'unknown_origin_access'
                    const storageReason = isMutatedPersistentTarget
                        ? `Persistent variable "${varName}" in ${sc.qualifiedName} is mutated across invocations.`
                        : `Global variable "${varName}" in ${sc.qualifiedName} escapes across workspaces.`
                    if (escapedRhs.size > 0) {
                        iterGraph.addTaint(escapedRhs, {
                            uri: sc.uri,
                            range,
                            expression: exprText,
                            pathScope: { kind: 'all' },
                            kind: storageKind,
                            role: 'reader',
                            reason: storageReason
                        })
                        iterGraph.addTaint(escapedRhs, {
                            uri: sc.uri,
                            range,
                            expression: exprText,
                            pathScope: { kind: 'all' },
                            kind: storageKind,
                            role: 'existence_check',
                            reason: storageReason
                        })
                    }
                    if (writtenSet.size > 0) {
                        iterGraph.addTaint(writtenSet, {
                            uri: sc.uri,
                            range,
                            expression: exprText,
                            pathScope: { kind: 'all' },
                            kind: storageKind,
                            role: 'all',
                            reason: storageReason
                        })
                    }
                }
                const hasOverlappingHandleAliasTaint = (vs: VersionSet, targetPath: readonly string[]): boolean => {
                    for (const id of vs) {
                        const taints = iterGraph.nodeTaints.get(id)
                        if (taints?.some(t =>
                            t.kind === 'unknown_origin_access' &&
                            (t.role === 'all' || t.role === 'producer') &&
                            pathScopeOverlaps(t.pathScope, targetPath)
                        ) === true) {
                            return true
                        }
                    }
                    return false
                }
                switch (lhs.kind) {
                    case 'discard':
                        return
                    case 'var': {
                        const trackedEmptyState = isTrackableLocalVar(sc, lhs.name) ? emptyState : undefined
                        const trackedNonConvertible = isTrackableLocalVar(sc, lhs.name) && nonConvertibleNumeric
                        if (
                            rhsVs.size === 0 ||
                            trackedEmptyState === 'exact' ||
                            (unmodeledInputs != null && unmodeledInputs.size > 0)
                        ) {
                            if (unmodeledInputs != null && unmodeledInputs.size > 0) {
                                taintGlobalOrMutatedPersistentEscape(lhs.name, new Set(), unmodeledInputs, lhs.range, rawText)
                                taintSharedVarWrite(lhs.name, unmodeledInputs, lhs.range)
                            }
                            curEnv.assign(lhs.name, null, trackedEmptyState, unmodeledInputs, trackedNonConvertible)
                            if (shouldRecordStructCursor(lhs.range)) {
                                iterCursors.push({
                                    range: lhs.range,
                                    rootVarName: lhs.name,
                                    prefixPath: [],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'var_write',
                                    versions: new Set()
                                })
                            }
                            return
                        }
                        // Copy-on-assign value semantics!
                        const cpId = internCopy(rhsVs, sc.uri, lhs.range)
                        const nextSet = new Set([cpId])
                        taintGlobalOrMutatedPersistentEscape(lhs.name, nextSet, rhsVs, lhs.range, rawText)
                        if (
                            rhs != null &&
                            rhs.kind !== 'call' &&
                            (rhs.kind !== 'var' || rhs.name !== lhs.name) &&
                            isHandleVersion(rhsVs)
                        ) {
                            const aliasReason = `Handle class instance aliased to "${lhs.name}"; property mutations via either alias affect both.`
                            iterGraph.addTaint(rhsVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                            iterGraph.addTaint(nextSet, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                            if (rhs.kind === 'dotted_access') {
                                const rootVs = curEnv.getVersions(rhs.rootName)
                                if (rootVs != null && rootVs.size > 0) {
                                    iterGraph.addTaint(rootVs, {
                                        uri: sc.uri,
                                        range: lhs.range,
                                        expression: rawText,
                                        pathScope: { kind: 'subtree', path: rhs.path },
                                        kind: 'unknown_origin_access',
                                        role: 'all',
                                        reason: aliasReason
                                    })
                                }
                            }
                        }
                        taintSharedVarWrite(lhs.name, rhsVs, lhs.range)
                        taintSharedVarWrite(lhs.name, nextSet, lhs.range)
                        curEnv.assign(lhs.name, nextSet, trackedEmptyState)
                        if (shouldRecordStructCursor(lhs.range)) {
                            iterCursors.push({
                                range: lhs.range,
                                rootVarName: lhs.name,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'var_write',
                                versions: nextSet
                            })
                        }
                        return
                    }
                    case 'dotted': {
                        recordPossibleThrow(curEnv)
                        let prevVs = curEnv.getVersions(lhs.rootName) ?? new Set<VersionId>()
                        const receiver = iterGraph.singleValue(prevVs)
                        // Updating a RandStream property preserves the handle.
                        if (receiver?.kind === 'unknown' && receiver.stream === true && lhs.path.length === 1) return
                        if (
                            prevVs.size === 0 &&
                            (sc.isScriptGlobal || sc.parentScopeKey != null || sc.globalVars.has(lhs.rootName))
                        ) {
                            const preUnkId = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('pre_wr'),
                                uri: sc.uri,
                                range: lhs.componentRanges[0],
                                originClass: 'opaque_expr',
                                inputVersions: new Set(),
                                reason: `Variable "${lhs.rootName}" in ${sc.qualifiedName} may already exist in caller/base/enclosing workspace before dotted write.`
                            })
                            prevVs = new Set([preUnkId])
                        }
                        const lastRange = lhs.componentRanges[lhs.componentRanges.length - 1]
                        const occ: FieldPathOccurrence = {
                            uri: helperContext?.callSiteUri ?? sc.uri,
                            range: helperContext?.callSiteRange ?? lastRange,
                            expression: helperContext?.callSiteExpr ?? rawText,
                            enclosingScope: sc.qualifiedName,
                            syntaxKind: helperContext != null ? 'helper_write' : 'dotted_write',
                            matchRole: 'exact',
                            conditional,
                            originLabel: sc.qualifiedName,
                            viaHelper: helperContext?.helperName
                        }
                        const wrId = iterGraph.addNode({
                            kind: 'write',
                            id: iterGraph.allocId('wr'),
                            prev: prevVs,
                            path: lhs.path,
                            occurrence: occ,
                            siteId: helperContext != null
                                ? makeAccessSiteKey(occ.uri, occ.range, 'producer', occ.syntaxKind, lhs.range, lhs.path)
                                : undefined,
                            nonScalarReplica: nonScalarReplicaWrite ? true : undefined,
                            rhs: isValidatedSet(rhsVs, false) ? new Set() : rhsVs
                        })
                        const nextSet = new Set([wrId])
                        taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextSet, rhsVs, lhs.range, rawText)
                        if (rhs != null && rhs.kind !== 'call' && isHandleVersion(rhsVs)) {
                            const aliasReason = `Handle class instance assigned into "${lhs.rawText}" shares reference semantics.`
                            iterGraph.addTaint(rhsVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                            iterGraph.addTaint(nextSet, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'subtree', path: lhs.path },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                        } else if (hasOverlappingHandleAliasTaint(prevVs, lhs.path)) {
                            const aliasReason = `Write "${lhs.rawText}" mutates a field on an aliased handle class instance.`
                            iterGraph.addTaint(nextSet, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'subtree', path: lhs.path },
                                kind: 'unknown_origin_access',
                                role: 'all',
                                reason: aliasReason
                            })
                            if (rhsVs.size > 0) {
                                iterGraph.addTaint(rhsVs, {
                                    uri: sc.uri,
                                    range: lhs.range,
                                    expression: rawText,
                                    pathScope: { kind: 'all' },
                                    kind: 'unknown_origin_access',
                                    role: 'all',
                                    reason: aliasReason
                                })
                            }
                        }
                        taintSharedVarWrite(lhs.rootName, nextSet, lhs.range)
                        curEnv.assign(lhs.rootName, nextSet)
                        if (shouldRecordStructCursor(lhs.componentRanges[0])) {
                            iterCursors.push({
                                range: lhs.componentRanges[0],
                                rootVarName: lhs.rootName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'dotted_root',
                                versions: nextSet
                            })
                        }
                        for (let i = 0; i < lhs.path.length; i++) {
                            const componentRange = lhs.componentRanges[i + 1]
                            if (!shouldRecordUsageCursor(componentRange) && !shouldRecordStructCursor(componentRange)) continue
                            const prefixPath = lhs.path.slice(0, i + 1)
                            if (shouldRecordUsageCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: lhs.rootName,
                                    path: prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'write',
                                    versions: nextSet
                                })
                            }
                            if (shouldRecordStructCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: lhs.rootName,
                                    prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'dotted_segment',
                                    versions: nextSet
                                })
                            }
                        }
                        const isFreshLocalStruct =
                            prevVs.size === 0 &&
                            !sc.isScriptGlobal &&
                            sc.parentScopeKey == null &&
                            !sc.globalVars.has(lhs.rootName) &&
                            !sc.persistentVars.has(lhs.rootName) &&
                            !sc.inputParams.includes(lhs.rootName)
                        iterUnlinked.push({
                            uri: occ.uri,
                            range: occ.range,
                            expression: occ.expression,
                            role: 'producer',
                            isDynamic: false,
                            path: lhs.path,
                            baseVersions: isFreshLocalStruct ? nextSet : prevVs,
                            reason: `Unlinked write "${occ.expression}".`
                        })
                        return
                    }
                    case 'dynamic_field': {
                        const prevVs = curEnv.getVersions(lhs.rootName) ?? new Set<VersionId>()
                        const subst = lhs.hasTrailingDynamicOrIndex !== true ? keyAt(lhs.keyExpr, curEnv) : undefined
                        const skipSpecializedKey = lhs.keyVarName != null && scopeState.specializedKeyParamNames.has(lhs.keyVarName) && hasParamDependency(prevVs)
                        someAssignmentTargetExpr(lhs, targetExpr => {
                            if (targetExpr === lhs.keyExpr) {
                                if (subst != null && !isValidMatlabFieldName(subst.key)) {
                                    return true
                                }
                                if (subst != null || skipSpecializedKey) {
                                    return false
                                }
                            }
                            evalExpr(targetExpr, conditional, curEnv)
                            return false
                        })
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                recordPossibleThrow(curEnv)
                                return
                            }
                            recordPossibleThrow(curEnv)
                            const fullPath = [...lhs.staticPrefix, subst.key, ...lhs.trailingStatic]
                            const occ: FieldPathOccurrence = {
                                uri: helperContext?.callSiteUri ?? sc.uri,
                                range: helperContext?.callSiteRange ?? subst.range,
                                expression: helperContext?.callSiteExpr ?? rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: 'helper_write',
                                matchRole: 'exact',
                                conditional,
                                originLabel: sc.qualifiedName,
                                viaHelper: helperContext?.helperName
                            }
                            const wrId = iterGraph.addNode({
                                kind: 'write',
                                id: iterGraph.allocId('wr_h'),
                                prev: prevVs,
                                path: fullPath,
                                occurrence: occ,
                                siteId: makeAccessSiteKey(occ.uri, occ.range, 'producer', occ.syntaxKind, lhs.range, fullPath),
                                rhs: rhsVs
                            })
                            if (helperContext == null) {
                                if (shouldRecordUsageCursor(subst.range)) {
                                    iterCursors.push({
                                        range: subst.range,
                                        rootVarName: lhs.rootName,
                                        path: fullPath,
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'helper_key',
                                        versions: new Set([wrId])
                                    })
                                }
                            }
                            const nextSet = new Set([wrId])
                            taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextSet, rhsVs, lhs.range, rawText)
                            taintSharedVarWrite(lhs.rootName, nextSet, lhs.range)
                            curEnv.assign(lhs.rootName, nextSet)
                            return
                        }
                        if (skipSpecializedKey) {
                            return
                        }
                        recordPossibleThrow(curEnv)
                        // In dst.(k) = src.(k) each destination receives only its
                        // matching projection. The other keys retain the old value.
                        const selection = selectedFields.get(rhsVs)
                        if (lhs.keyExpr.kind === 'var' && selection?.name === lhs.keyExpr.name &&
                            lhs.hasTrailingDynamicOrIndex !== true && selection.values.size > 0 &&
                            isTrackableLocalVar(sc, lhs.keyExpr.name) && !sc.hasSelfWorkspaceMutation && !sc.hasCallerWorkspaceMutation) {
                            const branches: VersionSet[] = []
                            for (const [key, rhs] of selection.values) {
                                const path = [...lhs.staticPrefix, key, ...lhs.trailingStatic]
                                const occurrence: FieldPathOccurrence = {
                                    uri: sc.uri,
                                    range: lhs.keyRange,
                                    expression: rawText,
                                    enclosingScope: sc.qualifiedName,
                                    syntaxKind: 'helper_write',
                                    matchRole: 'exact',
                                    conditional: conditional || selection.values.size > 1,
                                    originLabel: sc.qualifiedName
                                }
                                const id = iterGraph.addNode({
                                    kind: 'write',
                                    id: iterGraph.allocId('wr_key'),
                                    prev: prevVs,
                                    path,
                                    occurrence,
                                    rhs,
                                    siteId: makeAccessSiteKey(sc.uri, lhs.keyRange, 'producer', occurrence.syntaxKind, lhs.range, path)
                                })
                                branches.push(new Set([id]))
                            }
                            const nextSet = branches.length === 1
                                ? branches[0]
                                : new Set([iterGraph.addNode({
                                    kind: 'branch_join', id: iterGraph.allocId('key_join'), branches
                                })])
                            taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextSet, rhsVs, lhs.range, rawText)
                            taintSharedVarWrite(lhs.rootName, nextSet, lhs.range)
                            curEnv.assign(lhs.rootName, nextSet)
                            return
                        }
                        if (shouldRecordUsageCursor(lhs.keyRange)) {
                            iterCursors.push({
                                range: lhs.keyRange,
                                rootVarName: lhs.rootName,
                                path: lhs.staticPrefix,
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'unsupported',
                                versions: prevVs,
                                unsupportedReason: `Dynamic field write "${lhs.rawText}" cannot be statically targeted.`
                            })
                        }
                        const pathScope: PathScope = lhs.staticPrefix.length > 0
                            ? { kind: 'subtree', path: lhs.staticPrefix }
                            : { kind: 'all' }
                        const reason = `Dynamic field write "${rawText}".`
                        const dynWr = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dynwr'),
                            prev: prevVs,
                            sourceVersions: rhsVs,
                            keyExpr: rawText,
                            uri: sc.uri,
                            range: lhs.range,
                            pathScope,
                            kindTag: 'dynamic_field_access',
                            reason
                        })
                        const nextDynSet = new Set([dynWr])
                        taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextDynSet, rhsVs, lhs.range, rawText)
                        taintSharedVarWrite(lhs.rootName, nextDynSet, lhs.range)
                        curEnv.assign(lhs.rootName, nextDynSet)
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                role: 'producer',
                                isDynamic: true,
                                possibleKeys: lhs.hasTrailingDynamicOrIndex !== true
                                    ? namesAt(lhs.keyExpr, curEnv)?.concat(lhs.trailingStatic)
                                    : undefined,
                                directMember: lhs.hasTrailingDynamicOrIndex !== true && lhs.trailingStatic.length === 0,
                                path: lhs.staticPrefix,
                                baseVersions: prevVs,
                                reason
                            })
                        }
                        return
                    }
                    case 'indexed': {
                        someAssignmentTargetExpr(lhs, targetExpr => {
                            evalExpr(targetExpr, conditional, curEnv)
                            return false
                        })
                        recordPossibleThrow(curEnv)
                        const prevVs = curEnv.getVersions(lhs.rootName) ?? new Set<VersionId>()
                        const channel = retainedCells.get(lhs.rootName)
                        if (channel != null) {
                            if (lhs.indexKind === 'brace') payloads.bind(channel, undefined, rhsVs)
                            return
                        }
                        const index = lhs.indexExprs[0]
                        if (lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 && !lhs.hasTrailingDynamic &&
                            lhs.trailingStatic.length === 1 && lhs.indexExprs.length === 1 &&
                            index.kind === 'var' && scopeState.scalarCounters.has(index.name) &&
                            isVectorView(prevVs, true) && iterGraph.getTopLevelKeyPresence(prevVs, lhs.trailingStatic[0]) === 'always') {
                            // A scalar update changes one element. Keep the pre-update
                            // values as possible producers for the remaining elements.
                            applyAssignTarget({ ...lhs, kind: 'dotted', path: lhs.trailingStatic }, rhsVs, rawText, true, curEnv, undefined, undefined, undefined, true)
                            const next = curEnv.getVersions(lhs.rootName)
                            if (next != null) {
                                for (const id of next) replicas.add(id)
                                curEnv.assign(lhs.rootName, unionSets(prevVs, next))
                            }
                            return
                        }
                        const shortRaw = rawText.replace(/\s+/g, ' ').trim()
                        const preserveNonConvertible = isTrackableLocalVar(sc, lhs.rootName) && curEnv.isNonConvertibleNumeric(lhs.rootName)
                        if (lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 && !lhs.hasTrailingDynamic &&
                            lhs.trailingStatic.length === 0 && prevVs.size === 0 &&
                            (rhsVs.size === 0 || preserveNonConvertible) &&
                            curEnv.isDefinitelyAssigned(lhs.rootName) && curEnv.getUnmodeledLoopInputs(lhs.rootName) == null) {
                            taintGlobalOrMutatedPersistentEscape(lhs.rootName, new Set(), rhsVs, lhs.range, rawText)
                            taintSharedVarWrite(lhs.rootName, new Set(), lhs.range)
                            curEnv.assign(lhs.rootName, null, undefined, undefined, preserveNonConvertible)
                            return
                        }
                        if (lhs.indexKind === 'brace' && /^\w+\s*\{\s*end\s*\+\s*1\s*\}$/.test(lhs.rawText.trim())) {
                            const prev = iterGraph.cellLayout(prevVs)
                            if (prev != null && prev.rows <= 1 && prev.columns < MAX_SCOPE_UNROLL_STEPS) {
                                const entries = rhs != null && prev.entries?.scope === sc
                                    ? { scope: sc, values: [...prev.entries.values, rhs] }
                                    : undefined
                                const cell = { rows: 1, columns: prev.columns + 1, slots: [...prev.slots, rhsVs], entries }
                                const id = iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('cell_append'),
                                    uri: sc.uri,
                                    range: lhs.range,
                                    originClass: 'aggregate_element',
                                    inputVersions: unionSets(prevVs, rhsVs),
                                    reason: 'Ordered cell append.',
                                    cell
                                })
                                const nextSet = new Set([id])
                                taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextSet, rhsVs, lhs.range, rawText)
                                taintSharedVarWrite(lhs.rootName, nextSet, lhs.range)
                                curEnv.assign(lhs.rootName, nextSet)
                                return
                            }
                        }
                        const boundedRaw = shortRaw.length > 100 ? `${shortRaw.slice(0, 97)}...` : shortRaw
                        const reason = `Indexed aggregate write "${boundedRaw}".`
                        const aggInputs = unionSets(prevVs, rhsVs)
                        // A subscript on a named member cannot replace its siblings.
                        if (lhs.staticPrefix.length > 0 && !lhs.hasTrailingDynamic &&
                            lhs.trailingStatic.length === 0 && prevVs.size > 0) {
                            const id = iterGraph.addNode({
                                kind: 'dynamic_write',
                                id: iterGraph.allocId('indexed_member'),
                                prev: prevVs,
                                sourceVersions: rhsVs,
                                keyExpr: boundedRaw,
                                uri: sc.uri,
                                range: lhs.range,
                                pathScope: { kind: 'subtree', path: lhs.staticPrefix },
                                kindTag: 'non_scalar_indexing',
                                reason
                            })
                            if (emitUnlinkedHere) {
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: lhs.range,
                                    expression: boundedRaw,
                                    role: 'producer',
                                    isDynamic: false,
                                    path: lhs.staticPrefix,
                                    baseVersions: prevVs,
                                    kind: 'non_scalar_indexing',
                                    reason
                                })
                            }
                            const nextSet = new Set([id])
                            taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextSet, rhsVs, lhs.range, rawText)
                            taintSharedVarWrite(lhs.rootName, nextSet, lhs.range)
                            curEnv.assign(lhs.rootName, nextSet)
                            return
                        }
                        // Escaping `c` into `badCfgs{end + 1} = c`: keep rhsVs connected via aggregate_element!
                        const slot = lhs.indexExprs[0]
                        const elementTransfer = lhs.indexKind === 'brace' && lhs.staticPrefix.length === 0 &&
                            !lhs.hasTrailingDynamic && lhs.trailingStatic.length === 0 && lhs.indexExprs.length === 1 &&
                            slot.kind === 'var' && scopeState.scalarCounters.has(slot.name)
                        const previous = elementTransfer ? iterGraph.cellContents(prevVs) : undefined
                        const aggElements = previous == null ? undefined : unionSets(previous, rhsVs)
                        const aggNonCell = lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 && !lhs.hasTrailingDynamic &&
                            (lhs.trailingStatic.length > 0 || (prevVs.size === 0 && rhsVs.size === 0 &&
                            rhs?.kind !== 'cell_literal' &&
                            curEnv.isDefinitelyAssigned(lhs.rootName) &&
                            curEnv.getUnmodeledLoopInputs(lhs.rootName) == null))
                        const aggIndexedMember = lhs.indexKind === 'paren' && lhs.staticPrefix.length > 0 &&
                            lhs.trailingStatic.length === 0 && !lhs.hasTrailingDynamic && rhsVs.size === 0
                            ? lhs.staticPrefix
                            : undefined
                        const aggContainer = lhs.staticPrefix.length > 0
                            ? prevVs
                            : lhs.indexKind === 'paren' && !lhs.hasTrailingDynamic && lhs.trailingStatic.length === 0
                                ? aggInputs
                                : undefined
                        const aggId = internUnknown(
                            `agg_wr|${sc.uri}|${rangeKey(lhs.range)}|${elementTransfer ? 'slot' : ''}|${aggNonCell ? '1' : '0'}|${aggIndexedMember?.join('.') ?? ''}|${sortedSetKey(aggInputs)}|${sortedSetKey(aggElements)}|${sortedSetKey(aggContainer)}`,
                            () => iterGraph.addNode({
                                elements: aggElements,
                                kind: 'unknown',
                                id: iterGraph.allocId('agg_wr'),
                                elementTransfer: elementTransfer ? 'slot' : undefined,
                                nonCell: aggNonCell,
                                uri: sc.uri,
                                range: lhs.range,
                                originClass: 'aggregate_element',
                                inputVersions: aggInputs,
                                indexedMember: aggIndexedMember,
                                container: aggContainer,
                                reason
                            })
                        )
                        if (rhsVs.size > 0 && previous == null) {
                            iterGraph.addTaint(rhsVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                elementTransfer,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'all',
                                reason
                            })
                        }
                        if (prevVs.size > 0 && (lhs.staticPrefix.length > 0 || lhs.trailingStatic.length > 0 || lhs.hasTrailingDynamic)) {
                            iterGraph.addTaint(prevVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'producer',
                                reason
                            })
                        }
                        if (emitUnlinkedHere && (lhs.staticPrefix.length > 0 || lhs.trailingStatic.length > 0 || lhs.hasTrailingDynamic)) {
                            const indexedPath = [...lhs.staticPrefix, ...lhs.trailingStatic]
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: lhs.range,
                                expression: boundedRaw,
                                role: 'producer',
                                isDynamic: lhs.hasTrailingDynamic || indexedPath.length === 0,
                                path: indexedPath,
                                baseVersions: prevVs,
                                kind: 'non_scalar_indexing',
                                reason
                            })
                        }
                        const nextAggSet = new Set([aggId])
                        taintGlobalOrMutatedPersistentEscape(lhs.rootName, nextAggSet, rhsVs, lhs.range, rawText)
                        taintSharedVarWrite(lhs.rootName, nextAggSet, lhs.range)
                        curEnv.assign(lhs.rootName, nextAggSet)
                        break
                    }
                    case 'unsupported':
                        recordPossibleThrow(curEnv)
                        break
                }
            }

            const hasParamDependency = (vs: VersionSet): boolean => iterGraph.hasParamDependency(vs)

            const computeEnvVarSig = (vs: VersionSet | undefined): { readonly sig: string, readonly truncated: boolean } => {
                if (vs == null || vs.size === 0) {
                    return { sig: '', truncated: false }
                }
                let truncationCount = 0
                const walkSig = (s: VersionSet, d: number): string => {
                    if (s.size === 0) {
                        return ''
                    }
                    if (d > 5) {
                        truncationCount += 1
                        return '#TRUNC'
                    }
                    const parts: string[] = []
                    for (const id of s) {
                        const mKey = `${id}|${d}`
                        const cached = envVarSigNodeMemo.get(mKey)
                        if (cached != null) {
                            if (truncatedEnvVarSigKeys.has(mKey)) {
                                truncationCount += 1
                            }
                            if (cached.length > 0) {
                                parts.push(cached)
                            }
                            continue
                        }
                        const n = iterGraph.nodes.get(id)
                        if (n == null) {
                            continue
                        }
                        envVarSigNodeMemo.set(mKey, '')
                        const truncationBefore = truncationCount
                        let sig = ''
                        switch (n.kind) {
                            case 'struct_literal':
                                sig = `sl:${n.label}:${Array.from(n.fields.entries()).map(([k, fv]) => `${k}=${walkSig(fv, d + 1)}`).sort().join(',')}`
                                break
                            case 'param':
                                sig = `p:${n.scopeKey}:${n.paramIndex}`
                                break
                            case 'write':
                                sig = `w:${n.path.join('.')}(${walkSig(n.prev, d + 1)}|${walkSig(n.rhs, d + 1)})`
                                break
                            case 'kill':
                                sig = `k:${n.path.join('.')}(${walkSig(n.prev, d + 1)})`
                                break
                            case 'copy':
                                sig = `c(${walkSig(n.from, d + 1)})`
                                break
                            case 'project':
                                sig = `pr:${n.prefix.join('.')}(${walkSig(n.base, d + 1)})`
                                break
                            case 'call_return':
                                if (n.lazyBinding != null) {
                                    const argSigs = n.lazyBinding.callerArgs.map(a => walkSig(a, d + 1)).join(',')
                                    const omittedSig = n.lazyBinding.omittedArgIndices != null
                                        ? [...n.lazyBinding.omittedArgIndices].sort((a, b) => a - b).join(',')
                                        : ''
                                    sig = `r:${n.calleeScopeKey}:${n.outputIndex}:L(${argSigs}|${omittedSig})`
                                } else {
                                    sig = `r:${n.calleeScopeKey}:${n.outputIndex}(${walkSig(n.body, d + 1)})`
                                }
                                break
                            case 'persistent':
                                sig = `ps:${n.varName}:${n.mode}(${walkSig(n.init, d + 1)})`
                                break
                            case 'branch_join': {
                                const flatIds = new Set<VersionId>()
                                const flatHasAbsent = collectFlattenedBranchJoinIds(iterGraph, n, flatIds)
                                const flatSigs = Array.from(flatIds).map(fid => walkSig(new Set([fid]), d + 1))
                                sig = `bj${flatHasAbsent ? ':abs' : ''}[${Array.from(new Set(flatSigs)).sort().join('|')}]`
                                break
                            }
                            case 'merge':
                                sig = `mg:${n.mode}(${walkSig(n.dst, d + 1)}|${walkSig(n.src, d + 1)})`
                                break
                            case 'dynamic_write':
                                sig = `dw:${n.keyExpr}(${walkSig(n.prev, d + 1)})`
                                break
                            case 'dynamic_kill':
                                sig = `dk:${n.keyExpr}(${walkSig(n.prev, d + 1)})`
                                break
                            case 'dynamic_project':
                                sig = `dp:${n.keyExpr}(${walkSig(n.base, d + 1)})`
                                break
                            case 'unknown':
                                sig = n.missingNamesSource != null
                                    ? `u:${n.originClass}:mn(${n.fieldNames?.join(',') ?? '?'}|${walkSig(n.missingNamesSource.dst, d + 1)}|${walkSig(n.missingNamesSource.src, d + 1)})`
                                    : `u:${n.originClass}`
                                break
                        }
                        envVarSigNodeMemo.set(mKey, sig)
                        if (truncationCount > truncationBefore) {
                            truncatedEnvVarSigKeys.add(mKey)
                        }
                        if (sig.length > 0) {
                            parts.push(sig)
                        }
                    }
                    return Array.from(new Set(parts)).sort().join(';')
                }
                return { sig: walkSig(vs, 0), truncated: truncationCount > 0 }
            }

            const execStmts = (
                stmts: readonly FieldStmt[],
                startEnv: FieldVarEnv,
                conditional: boolean,
                captureThrowPoints = false
            ): FieldBlockExecutionResult<FieldVarEnv> => {
                const block = new FieldBlockExecution(startEnv, conditional, env => env.clone())
                const { returnEnvs, breakEnvs, continueEnvs, throwEnvs } = block

                const execStatement = (stmt: FieldStmt, stmtIdx: number): FieldBlockExecutionResult<FieldVarEnv> | null => {
                    switch (stmt.kind) {
                        case 'return': {
                            attachScopeTaints(block.env)
                            return block.recordReturn()
                        }
                        case 'break': {
                            return block.recordBreak()
                        }
                        case 'continue': {
                            return block.recordContinue()
                        }
                        case 'clear': {
                            recordPossibleThrow(block.env)
                            if (stmt.targets === 'all') {
                                applyWorkspaceDynamicMutation(
                                    block.env,
                                    stmt.range,
                                    stmt.rawText,
                                    `Bare "${stmt.rawText}" clears workspace variables.`,
                                    { mayReadPreState: false }
                                )
                            } else {
                                for (const v of stmt.targets) {
                                    block.env.clear(v)
                                }
                            }
                            break
                        }
                        case 'bare_load': {
                            recordPossibleThrow(block.env)
                            applyWorkspaceDynamicMutation(
                                block.env,
                                stmt.range,
                                stmt.rawText,
                                `Bare "${stmt.rawText}" injects dynamic variables into function workspace.`,
                                { mayReadPreState: false }
                            )
                            break
                        }
                        case 'syntax_error':
                            break
                        case 'expr': {
                            evalExpr(stmt.expr, block.conditional, block.env)
                            const call = stmt.expr
                            if (call.kind === 'call') {
                                bindStructs(block.env, structGuards.after(sc, call), call.range)
                            }
                            if (call.kind === 'call' && call.args[0]?.kind === 'var' && numericFacts.validatesNumeric(sc, call)) {
                                // Give the successful path its own version. Sibling branches keep the original.
                                refineNonStruct(block.env, call.args[0])
                            } else {
                                const member = numericFacts.validatedMember(sc, call)
                                if (member != null) refineNonStruct(block.env, member.expr, member.isNonCell)
                            }
                            break
                        }
                        case 'assign': {
                            const unmodeledInputs = stmt.lhs.kind === 'var'
                                ? unmodeledLoopInputsForValue(stmt.rhs, block.env)
                                : undefined
                            const rhsVs = evalExpr(
                                stmt.rhs,
                                block.conditional,
                                block.env,
                                unmodeledInputs != null && unmodeledInputs.size > 0
                            )
                            const lhs = stmt.lhs
                            if ((lhs.kind === 'dynamic_field' && lhs.staticPrefix.length === 0 && lhs.trailingStatic.length === 0) ||
                                (lhs.kind === 'dotted' && lhs.path.length === 1)) {
                                if (keyFacts.fields(sc, lhs.rootName) != null) {
                                    const slot = sc.scopeKey + '::' + lhs.rootName
                                    const members = iterGraph.dictionaryMembers.get(slot) ?? new Set<VersionId>()
                                    for (const id of rhsVs) members.add(id)
                                    iterGraph.dictionaryMembers.set(slot, members)
                                }
                            }
                            const emptyState = stmt.lhs.kind === 'var'
                                ? evalEmptyNumericKind(stmt.rhs, block.env)
                                : undefined
                            const hit = cacheHits.get(stmt.rhs)
                            const assigned = hit == null ? rhsVs : iterGraph.cacheHit(rhsVs, hit, sc.uri, stmt.rhs.range)
                            const nonConvertibleNumeric = stmt.lhs.kind === 'var' &&
                                assigned.size === 0 &&
                                emptyState == null &&
                                (unmodeledInputs == null || unmodeledInputs.size === 0) &&
                                evalIsNonConvertibleNumeric(stmt.rhs, block.env)
                            applyAssignTarget(
                                stmt.lhs,
                                assigned,
                                stmt.rawText,
                                block.conditional,
                                block.env,
                                emptyState,
                                unmodeledInputs,
                                stmt.rhs,
                                false,
                                nonConvertibleNumeric
                            )
                            break
                        }
                        case 'multi_assign': {
                            let outs: VersionSet[]
                            if (stmt.rhs.kind === 'call') {
                                outs = evalCallExpr(stmt.rhs, block.conditional, block.env, stmt.targets.length)
                            } else {
                                const single = evalExpr(stmt.rhs, block.conditional, block.env)
                                if (stmt.targets.length > 1) {
                                    const multiReason = `Multi-output assignment "${stmt.rawText}" unpacks comma-separated list elements.`
                                    const multiElemId = iterGraph.addNode({
                                        kind: 'unknown',
                                        id: iterGraph.allocId('multi_elem'),
                                        uri: sc.uri,
                                        range: stmt.range,
                                        originClass: 'aggregate_element',
                                        inputVersions: single,
                                        reason: multiReason
                                    })
                                    const multiSet = new Set([multiElemId])
                                    if (single.size > 0) {
                                        iterGraph.addTaint(single, {
                                            uri: sc.uri,
                                            range: stmt.range,
                                            expression: stmt.rawText,
                                            pathScope: { kind: 'all' },
                                            kind: 'non_scalar_indexing',
                                            role: 'reader',
                                            reason: multiReason
                                        })
                                    }
                                    outs = [single, ...Array.from({ length: stmt.targets.length - 1 }, () => multiSet)]
                                } else {
                                    outs = [single]
                                }
                            }
                            for (let i = 0; i < stmt.targets.length; i++) {
                                applyAssignTarget(stmt.targets[i], outs[i] ?? new Set(), stmt.rawText, block.conditional, block.env)
                            }
                            break
                        }
                        case 'struct_merge': {
                            const dstVs = block.env.getVersions(stmt.dstVar) ?? new Set<VersionId>()
                            const srcVs = evalExpr(stmt.srcExpr, block.conditional, block.env, true)
                            recordPossibleThrow(block.env)
                            const mergeId = iterGraph.addNode({
                                kind: 'merge',
                                id: iterGraph.allocId('merge'),
                                dst: dstVs,
                                src: srcVs,
                                mode: stmt.mode,
                                uri: sc.uri,
                                range: stmt.range,
                                expression: stmt.rawText,
                                enclosingScope: sc.qualifiedName
                            })
                            const mergeSet = new Set([mergeId])
                            if (sc.globalVars.has(stmt.dstVar) || sc.persistentClassifications.get(stmt.dstVar)?.mode === 'mutated') {
                                const isMutPers = sc.persistentClassifications.get(stmt.dstVar)?.mode === 'mutated'
                                const storageKind = isMutPers ? 'mutated_persistent_storage' : 'unknown_origin_access'
                                const storageReason = isMutPers
                                    ? `Persistent variable "${stmt.dstVar}" in ${sc.qualifiedName} is mutated across invocations.`
                                    : `Global variable "${stmt.dstVar}" in ${sc.qualifiedName} escapes across workspaces.`
                                if (srcVs.size > 0) {
                                    iterGraph.addTaint(srcVs, {
                                        uri: sc.uri,
                                        range: stmt.range,
                                        expression: stmt.rawText,
                                        pathScope: { kind: 'all' },
                                        kind: storageKind,
                                        role: 'reader',
                                        reason: storageReason
                                    })
                                    iterGraph.addTaint(srcVs, {
                                        uri: sc.uri,
                                        range: stmt.range,
                                        expression: stmt.rawText,
                                        pathScope: { kind: 'all' },
                                        kind: storageKind,
                                        role: 'existence_check',
                                        reason: storageReason
                                    })
                                }
                                iterGraph.addTaint(mergeSet, {
                                    uri: sc.uri,
                                    range: stmt.range,
                                    expression: stmt.rawText,
                                    pathScope: { kind: 'all' },
                                    kind: storageKind,
                                    role: 'all',
                                    reason: storageReason
                                })
                            }
                            block.env.assign(stmt.dstVar, mergeSet)
                            if (stmt.missingNamesOutput != null) {
                                const names = iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('missing_names'),
                                    fieldNames: iterGraph.missingFieldNames(srcVs, dstVs),
                                    missingNamesSource: { dst: dstVs, src: srcVs },
                                    uri: sc.uri,
                                    range: stmt.range,
                                    originClass: 'independent_external_api',
                                    inputVersions: new Set(),
                                    reason: 'The filtered field list contains the names copied into the destination.'
                                })
                                block.env.assign(stmt.missingNamesOutput, new Set([names]))
                            }
                            if (!isUnspecializedLocalHelper) {
                                const srcRootName = stmt.srcExpr.kind === 'var'
                                    ? stmt.srcExpr.name
                                    : (stmt.srcExpr.kind === 'dotted_access' ? stmt.srcExpr.rootName : '<expr>')
                                const pending: PendingStructMerge = {
                                    mergeId,
                                    dstVs,
                                    srcVs,
                                    mode: stmt.mode,
                                    dstVar: stmt.dstVar,
                                    srcRootName,
                                    uri: helperContext?.callSiteUri ?? sc.uri,
                                    range: helperContext?.callSiteRange ?? stmt.range,
                                    expression: helperContext?.callSiteExpr ?? stmt.rawText,
                                    enclosingScope: sc.qualifiedName,
                                    enclosingScopeKey: sc.scopeKey,
                                    conditional: block.conditional,
                                    viaHelper: helperContext?.helperName,
                                    wasInstantiated: false
                                }
                                iterPendingMerges.push(pending)
                                iterPendingMergesById.set(mergeId, pending)
                                iterGraph.mergeMetaById.set(mergeId, pending)
                                let scopeMerges = scopePendingMerges.get(sc.scopeKey)
                                if (scopeMerges == null) {
                                    scopeMerges = []
                                    scopePendingMerges.set(sc.scopeKey, scopeMerges)
                                }
                                scopeMerges.push(pending)
                            }
                            break
                        }
                        case 'branch': {
                            if (stmt.switchExpr != null) {
                                const switchVs = evalExpr(stmt.switchExpr, block.conditional, block.env)
                                if (isNonLogicalControlValue(switchVs)) {
                                    recordPossibleThrow(block.env)
                                }
                            }
                            // Special handling: shared persistent init-once guard (`if isempty(expected) ... end`)
                            if (
                                stmt.branchKind === 'if' &&
                                stmt.branches.length === 1 &&
                                !stmt.hasElseOrOtherwise &&
                                stmt.branches[0].isEmptyPersistentGuard != null &&
                                sc.persistentClassifications.get(stmt.branches[0].isEmptyPersistentGuard)?.mode === 'init_once'
                            ) {
                                const initEnv = block.env.clone()
                                const initRes = execStmts(stmt.branches[0].body, initEnv, block.conditional, captureThrowPoints)
                                returnEnvs.push(...initRes.returnEnvs)
                                throwEnvs.push(...initRes.throwEnvs)
                                const persistedBindings = new Map<string, VersionSet>()
                                for (const [pName, cls] of sc.persistentClassifications.entries()) {
                                    if (cls.mode === 'init_once' && cls.guardVar === stmt.branches[0].isEmptyPersistentGuard) {
                                        const initVal = initRes.env.getVersions(pName)
                                        if (initVal != null && initVal.size > 0) {
                                            const guardKey = `${sc.scopeKey}|${cls.guardVar}|${pName}`
                                            const computedParamDep = hasParamDependency(initVal)
                                            if (argBindings == null && computedParamDep) {
                                                persistentArgDependentGuards.add(guardKey)
                                            }
                                            const argDep =
                                                cls.argDependent === true ||
                                                computedParamDep ||
                                                persistentArgDependentGuards.has(guardKey)
                                            const pNode = iterGraph.addNode({
                                                kind: 'persistent',
                                                id: iterGraph.allocId('pers_init'),
                                                scopeKey: sc.scopeKey,
                                                varName: pName,
                                                mode: argDep ? 'mutated' : 'init_once',
                                                init: initVal,
                                                label: `${sc.qualifiedName}#persistent(${pName})`
                                            })
                                            if (argDep) {
                                                iterGraph.addTaint(new Set([pNode]), {
                                                    uri: sc.uri,
                                                    range: stmt.range,
                                                    expression: pName,
                                                    pathScope: { kind: 'all' },
                                                    kind: 'mutated_persistent_storage',
                                                    role: 'all',
                                                    reason: `Persistent variable "${pName}" initialization depends on caller arguments (first-call order sensitive).`
                                                })
                                            }
                                            persistedBindings.set(pName, new Set([pNode]))
                                        }
                                    }
                                }
                                if (initRes.canFallThrough) {
                                    block.env = joinEnvs([block.env, initRes.env], iterGraph)
                                }
                                for (const [pName, pSet] of persistedBindings.entries()) {
                                    block.env.assign(pName, pSet)
                                }
                                break
                            }

                            const liveBranchEnvs: FieldVarEnv[] = []
                            let numericInput: string | undefined
                            let vectorInput: string | undefined
                            const isSingleUncondIf =
                                !block.conditional &&
                                stmt.branchKind === 'if' &&
                                stmt.branches.length === 1 &&
                                !stmt.hasElseOrOtherwise
                            let branchTestEnv = block.env.clone()
                            const switchSelector = switchInput != null && stmt.switchExpr === switchInput.expr
                                ? switchInput.value
                                : staticFieldValue(stmt.switchExpr)
                            const branchAnalysis = analyzeOrderedBranches(
                                stmt,
                                () => ({ env: branchTestEnv.clone(), enforcedCandidateVisits: new Array<RecordedAccessVisit>() }),
                                (condition, context, brIdx, conditionConditional) => {
                                    const condEvalConditional = block.conditional || conditionConditional
                                    let enforcingNodes: Set<FieldExpr> | null = null
                                    let visits: RecordedAccessVisit[] | null = null
                                    if (isSingleUncondIf && brIdx === 0) {
                                        enforcingNodes = new Set<FieldExpr>()
                                        collectEnforcingIsfieldNodes(condition, scopeState.activeKeySubst, enforcingNodes, false)
                                        visits = context.enforcedCandidateVisits
                                    }
                                    const outcome = scopeState.withEnforcingIsfields(
                                        enforcingNodes,
                                        visits,
                                        () => evalLogicalExpr(condition, condEvalConditional, context.env)
                                    )
                                    branchTestEnv = context.env.clone()
                                    if (outcome.canThrow && (captureThrowPoints || alwaysThrowsOutcome(outcome))) {
                                        throwEnvs.push(context.env.clone())
                                    }
                                    return outcome
                                },
                                (body, context, brIdx, bodyConditional) => {
                                    const guard = stmt.branches[brIdx]?.condExpr
                                    if (stmt.branchKind === 'if' && guard?.kind === 'call' && guard.args[0]?.kind === 'var' &&
                                        /^(isnumeric|islogical|isinteger|isfloat|isstring|ischar)$/.test(guard.calleeName) &&
                                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, guard.calleeName)) {
                                        refineNonStruct(context.env, guard.args[0])
                                    } else if (stmt.branchKind === 'if' && guard?.kind === 'call' && guard.calleeName === 'iscell' &&
                                        guard.args.length === 1 && guard.args[0].kind === 'var' &&
                                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'iscell')) {
                                        // Preserve this condition across helper instantiation. A struct
                                        // cannot take the cell arm of a recursive encoder.
                                        const arg = guard.args[0]
                                        const from = context.env.getVersions(arg.name)
                                        if (from != null && from.size > 0 && isTrackableLocalVar(sc, arg.name)) {
                                            const id = iterGraph.addNode({
                                                kind: 'copy', id: iterGraph.allocId('cell_input'), cellInput: true, from, uri: sc.uri, range: arg.range
                                            })
                                            context.env.assign(arg.name, new Set([id]))
                                        }
                                    }
                                    const brRes = execStmts(body, context.env, block.conditional || bodyConditional, captureThrowPoints)
                                    returnEnvs.push(...brRes.returnEnvs)
                                    breakEnvs.push(...brRes.breakEnvs)
                                    continueEnvs.push(...brRes.continueEnvs)
                                    throwEnvs.push(...brRes.throwEnvs)
                                    const brStrictlyThrows =
                                        brRes.allPathsThrow &&
                                        !brRes.canFallThrough &&
                                        !brRes.hasNormalReturn &&
                                        brRes.breakEnvs.length === 0 &&
                                        brRes.continueEnvs.length === 0
                                    if (brStrictlyThrows && stmt.branchKind === 'if' && stmt.branches.length === 1 &&
                                        !stmt.hasElseOrOtherwise && guard?.kind === 'short_circuit' && guard.operator === '||' &&
                                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'isstruct') && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'isvector')) {
                                        const checked = (test: FieldExpr, predicate: string): string | undefined =>
                                            test.kind === 'unary_not' && test.operand.kind === 'call' && test.operand.calleeName === predicate &&
                                            test.operand.args.length === 1 && test.operand.args[0].kind === 'var'
                                                ? test.operand.args[0].name
                                                : undefined
                                        const input = checked(guard.operands[0], 'isstruct')
                                        if (input != null && isTrackableLocalVar(sc, input) &&
                                            guard.operands.some(test => checked(test, 'isvector') === input)) vectorInput = input
                                    }
                                    // A throwing guard narrows the local on this fall-through path
                                    // even when an earlier branch has already returned.
                                    if (brStrictlyThrows && stmt.branchKind === 'if' && stmt.branches.length === 1 && !stmt.hasElseOrOtherwise) {
                                        numericInput = numericFacts.guardedInput(sc, stmt.branches[0].condExpr)
                                    }
                                    if (isSingleUncondIf && brIdx === 0 && brStrictlyThrows) {
                                        for (const visit of context.enforcedCandidateVisits) {
                                            visit.enforcesPresence = true
                                        }
                                    }
                                    if (brRes.canFallThrough) {
                                        liveBranchEnvs.push(brRes.env)
                                    }
                                    return brRes
                                },
                                brRes => ({
                                    canFallThrough: brRes.canFallThrough,
                                    allPathsThrow: brRes.allPathsThrow,
                                    hasNormalReturn: brRes.hasNormalReturn,
                                    hasBreak: brRes.breakEnvs.length > 0,
                                    hasContinue: brRes.continueEnvs.length > 0,
                                    mayThrow: brRes.throwEnvs.length > 0
                                }),
                                switchSelector
                            )
                            if (branchAnalysis.fellThroughWithoutBody) {
                                liveBranchEnvs.push(branchTestEnv.clone())
                            }
                            if (!branchAnalysis.exit.canFallThrough) {
                                return block.outcome(
                                    false,
                                    !block.sawNormalReturn && branchAnalysis.exit.allPathsThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    block.sawNormalReturn || branchAnalysis.exit.hasNormalReturn
                                )
                            }
                            block.noteExit(
                                branchAnalysis.exit.hasNormalReturn,
                                branchAnalysis.exit.hasBreak || branchAnalysis.exit.hasContinue
                            )
                            block.env = joinEnvs(liveBranchEnvs, iterGraph)
                            bindStructs(block.env, structGuards.afterGuard(sc, stmt), stmt.range)
                            if (vectorInput != null) {
                                const from = block.env.getVersions(vectorInput)
                                if (from != null && from.size > 0) {
                                    const id = iterGraph.addNode({ kind: 'copy', id: iterGraph.allocId('vector'), uri: sc.uri, range: stmt.range, from })
                                    structVectors.add(id)
                                    block.env.assign(vectorInput, new Set([id]))
                                }
                            }
                            if (numericInput != null) block.env.assign(numericInput, new Set())
                            break
                        }
                        case 'loop': {
                            const loopRes = scopeState.executeLoop(
                                stmt,
                                stmts,
                                stmtIdx,
                                block.env,
                                block.conditional,
                                captureThrowPoints,
                                loopRuntime
                            )

                            returnEnvs.push(...loopRes.returnEnvs)
                            throwEnvs.push(...loopRes.throwEnvs)
                            if (!loopRes.canFallThrough) {
                                return block.outcome(
                                    false,
                                    !block.sawNormalReturn && loopRes.allPathsThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    block.sawNormalReturn || loopRes.hasNormalReturn
                                )
                            }
                            block.env = loopRes.env
                            bindStructs(block.env, structGuards.afterLoop(sc, stmt), stmt.range)
                            block.noteExit(loopRes.hasNormalReturn)
                            break
                        }
                        case 'try_catch': {
                            const tryRes = execStmts(stmt.tryBody, block.env.clone(), true, true)
                            const exitEnvs: FieldVarEnv[] = []
                            let tryCatchHadNormalReturn = tryRes.hasNormalReturn
                            let tryCatchHadBreakOrContinue = tryRes.breakEnvs.length > 0 || tryRes.continueEnvs.length > 0
                            let tryCatchAllThrow = false
                            returnEnvs.push(...tryRes.returnEnvs)
                            breakEnvs.push(...tryRes.breakEnvs)
                            continueEnvs.push(...tryRes.continueEnvs)
                            if (tryRes.canFallThrough) {
                                exitEnvs.push(tryRes.env)
                            }
                            if (tryRes.throwEnvs.length > 0) {
                                const catchEntrySources: FieldVarEnv[] = tryRes.throwEnvs
                                const catchEntry = joinEnvs(catchEntrySources, iterGraph)
                                if (stmt.catchVar != null) {
                                    catchEntry.bindCatchVar(stmt.catchVar)
                                }
                                // Flag variables with multiple distinct throw-point versions in try/catch when ordering may be ambiguous
                                for (const [vName, vs] of catchEntry.versionEntries()) {
                                    const distinctSigs = new Set(
                                        catchEntrySources.map(e => computeEnvVarSig(e.getVersions(vName)).sig).filter(s => s.length > 0)
                                    )
                                    if (distinctSigs.size > 1 && vs.size > 0) {
                                        iterGraph.addTaint(vs, {
                                            uri: sc.uri,
                                            range: stmt.range,
                                            expression: vName,
                                            pathScope: { kind: 'all' },
                                            kind: 'try_catch_ambiguous',
                                            role: 'all',
                                            reason: `Variable "${vName}" has multiple throw-point states entering catch block.`
                                        })
                                    }
                                }
                                const catchRes = execStmts(stmt.catchBody, catchEntry, true, captureThrowPoints)
                                returnEnvs.push(...catchRes.returnEnvs)
                                breakEnvs.push(...catchRes.breakEnvs)
                                continueEnvs.push(...catchRes.continueEnvs)
                                throwEnvs.push(...catchRes.throwEnvs)
                                if (catchRes.hasNormalReturn) {
                                    tryCatchHadNormalReturn = true
                                }
                                if (catchRes.breakEnvs.length > 0 || catchRes.continueEnvs.length > 0) {
                                    tryCatchHadBreakOrContinue = true
                                }
                                if (catchRes.canFallThrough) {
                                    exitEnvs.push(catchRes.env)
                                }
                                tryCatchAllThrow =
                                    tryRes.allPathsThrow &&
                                    !tryRes.canFallThrough &&
                                    !tryRes.hasNormalReturn &&
                                    catchRes.allPathsThrow &&
                                    !catchRes.canFallThrough &&
                                    !catchRes.hasNormalReturn
                            }
                            if (exitEnvs.length === 0) {
                                return block.outcome(
                                    false,
                                    !block.sawNormalReturn && tryCatchAllThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    block.sawNormalReturn || tryCatchHadNormalReturn
                                )
                            }
                            block.noteExit(tryCatchHadNormalReturn, tryCatchHadBreakOrContinue)
                            block.env = joinEnvs(exitEnvs, iterGraph)
                            break
                        }
                    }
                    return null
                }

                return scopeState.withThrowEnvs(
                    captureThrowPoints ? throwEnvs : null,
                    () => new FieldScopeEvaluator(block, {
                        executeStatement: execStatement,
                        isMandatoryThrow: error => error === mandatoryThrow
                    }).execute(stmts)
                )
            }

            const loopRuntime: ScopeLoopRuntime = {
                mandatoryThrow,
                iterGraph,
                fieldCalls,
                evalExpr,
                evalEmptyNumericKind,
                evalLogicalExpr,
                execStmts,
                computeEnvVarSig,
                hasWorkspaceUnrollBudget: () => iterUnrollSteps < MAX_WORKSPACE_UNROLL_STEPS,
                consumeWorkspaceUnrollStep: () => {
                    iterUnrollSteps += 1
                }
            }

            // Apply MATLAB `arguments` block positional defaults and name-value struct declarations
            // after `evalExpr` is in scope so default expressions can reference earlier parameters or helpers.
            for (const posDef of sc.positionalParamDefaults) {
                if (argBindings != null) {
                    // Specialized call: evaluate & apply default when the slot was genuinely omitted
                    // (either past `argBindings.length` or explicitly omitted before `Name=Value`),
                    // never when a primitive argument (`new Set()`) was explicitly passed.
                    if (argBindings[posDef.paramIndex] != null && omittedArgIndices?.has(posDef.paramIndex) !== true) {
                        continue
                    }
                    const defVs = evalExpr(posDef.defaultExpr, false, env)
                    env.assign(posDef.paramName, defVs)
                    continue
                }
                const defVs = withSuppressedArithmeticRefine(() => evalExpr(posDef.defaultExpr, true, env))
                const existing = env.getVersions(posDef.paramName)
                if (existing != null && existing.size > 0) {
                    const joinedId = iterGraph.addNode({
                        kind: 'branch_join',
                        id: iterGraph.allocId('arg_def'),
                        branches: defVs.size > 0 ? [existing, defVs] : [existing],
                        hasAbsentBranch: defVs.size === 0 ? true : undefined
                    })
                    iterGraph.paramDefaultBranches.set(joinedId, {
                        scopeKey: sc.scopeKey,
                        paramIndex: posDef.paramIndex,
                        defaultVs: defVs
                    })
                    const joinedSet = new Set([joinedId])
                    env.assign(posDef.paramName, joinedSet)
                    if (recordTarget && helperContext == null) {
                        iterCursors.rebindParam(sc.scopeKey, posDef.paramName, joinedSet)
                    }
                } else if (defVs.size > 0) {
                    env.assign(posDef.paramName, defVs)
                }
            }
            for (const nvParam of sc.nameValueParams) {
                const incoming = env.getVersions(nvParam.paramName)
                const specializedSingleRes = argBindings != null && incoming != null
                    ? iterGraph.singleValueWithFrame(incoming, null)
                    : undefined
                const specializedSingleIncoming = specializedSingleRes?.node
                const specializedClosedIncoming =
                    specializedSingleIncoming?.kind === 'struct_literal' &&
                    iterGraph.isResolvedScalarStructLiteral(specializedSingleIncoming, specializedSingleRes?.frame ?? null) &&
                    specializedSingleIncoming.closedKeys === true
                        ? specializedSingleIncoming
                        : null

                const defaultFields = new Map<string, VersionSet>()
                const defaultFieldWrites = new Map<string, FieldPathOccurrence>()
                for (const fieldDecl of nvParam.fields) {
                    if (fieldDecl.hasDefault && fieldDecl.defaultExpr != null) {
                        if (specializedClosedIncoming?.fields.has(fieldDecl.fieldName) === true) {
                            // Specialized call provably overrides this field; default expression never executes.
                            continue
                        }
                        const defaultGuaranteed = argBindings != null && (
                            incoming == null ||
                            incoming.size === 0 ||
                            (specializedClosedIncoming != null && !specializedClosedIncoming.fields.has(fieldDecl.fieldName))
                        )
                        const defaultExpr = fieldDecl.defaultExpr
                        const valVs = defaultGuaranteed
                            ? evalExpr(defaultExpr, false, env)
                            : withSuppressedArithmeticRefine(() => evalExpr(defaultExpr, true, env))
                        defaultFields.set(fieldDecl.fieldName, valVs)
                        defaultFieldWrites.set(fieldDecl.fieldName, {
                            uri: sc.uri,
                            range: fieldDecl.fieldRange,
                            enclosingScope: sc.qualifiedName,
                            expression: `${nvParam.paramName}.${fieldDecl.fieldName}`,
                            syntaxKind: 'struct_literal',
                            matchRole: 'exact',
                            conditional: false,
                            originLabel: sc.qualifiedName
                        })
                    }
                }
                const defaultStructId = iterGraph.addNode({
                    kind: 'struct_literal',
                    id: iterGraph.allocId('nv_def'),
                    closedKeys: nvParam.classPropertyExpansions.length === 0,
                    uri: sc.uri,
                    range: sc.range,
                    shape: 'scalar',
                    fields: defaultFields,
                    fieldWrites: defaultFieldWrites,
                    label: `${sc.qualifiedName}#nvDefaults(${nvParam.paramName})`
                })
                const defaultSet: VersionSet = new Set([defaultStructId])
                let optsSet: VersionSet = incoming != null && incoming.size > 0
                    ? new Set([iterGraph.addNode({
                        kind: 'merge',
                        id: iterGraph.allocId('nv_merge'),
                        mode: 'overwrite',
                        dst: defaultSet,
                        src: incoming,
                        uri: sc.uri,
                        range: sc.range,
                        enclosingScope: sc.qualifiedName,
                        expression: `arguments ${nvParam.paramName}`
                    })])
                    : defaultSet
                if (nvParam.classPropertyExpansions.length > 0) {
                    const exp = nvParam.classPropertyExpansions[0]
                    optsSet = new Set([iterGraph.addNode({
                        kind: 'dynamic_write',
                        id: iterGraph.allocId('nv_cls_exp'),
                        prev: optsSet,
                        sourceVersions: new Set(),
                        keyExpr: `${nvParam.paramName}.?${exp.className}`,
                        uri: sc.uri,
                        range: exp.range,
                        pathScope: { kind: 'all' },
                        kindTag: 'unknown_origin_access',
                        reason: `Name-value class property expansion "${nvParam.paramName}.?${exp.className}" may introduce additional fields.`
                    })])
                }
                env.assign(nvParam.paramName, optsSet)
                // Rebind header parameter cursor (if recorded) only in unspecialized target pass
                const paramRange = sc.inputParamRanges[nvParam.paramIndex]
                if (paramRange != null && recordTarget && helperContext == null) {
                    iterCursors.rebindParam(sc.scopeKey, nvParam.paramName, optsSet)
                }
                // Record cursors directly on `opts.FieldName` declarations inside the `arguments` block
                for (const fieldDecl of nvParam.fields) {
                    if (shouldRecordStructCursor(fieldDecl.rootRange)) {
                        iterCursors.push({
                            range: fieldDecl.rootRange,
                            rootVarName: nvParam.paramName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'param',
                            versions: optsSet
                        })
                    }
                    if (shouldRecordUsageCursor(fieldDecl.fieldRange)) {
                        iterCursors.push({
                            range: fieldDecl.fieldRange,
                            rootVarName: nvParam.paramName,
                            path: [fieldDecl.fieldName],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'struct_key',
                            versions: optsSet
                        })
                    }
                    if (shouldRecordStructCursor(fieldDecl.fieldRange)) {
                        iterCursors.push({
                            range: fieldDecl.fieldRange,
                            rootVarName: nvParam.paramName,
                            prefixPath: [fieldDecl.fieldName],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'dotted_segment',
                            versions: optsSet
                        })
                    }
                }
            }

            const finalRes = execStmts(sc.statements, env, helperContext != null ? callSiteConditional : false)
            returnExitEnvs.push(...finalRes.returnEnvs)
            if (finalRes.canFallThrough) {
                attachScopeTaints(finalRes.env)
                returnExitEnvs.push(finalRes.env)
            }

            const mergedExit = joinEnvs(returnExitEnvs, iterGraph)
            const outputs: VersionSet[] = sc.outputParams.map((outName, outIdx) => {
                const outRange = sc.outputParamRanges[outIdx]
                if (outName == null) {
                    return new Set<VersionId>()
                }
                let outVs = mergedExit.getVersions(outName) ?? new Set<VersionId>()
                if (outVs.size === 0) {
                    const unmodeledOut = mergedExit.getUnmodeledLoopInputs(outName)
                    if (unmodeledOut != null && unmodeledOut.size > 0) {
                        const aggId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('loop_out'),
                            uri: sc.uri,
                            range: outRange ?? sc.range,
                            originClass: 'aggregate_element',
                            inputVersions: unmodeledOut,
                            reason: `Output "${outName}" holds an unmodeled loop element in ${sc.qualifiedName}.`
                        })
                        outVs = new Set([aggId])
                    }
                }
                if (outRange != null) {
                    if (returnExitEnvs.length === 0) {
                        if (shouldRecordStructCursor(outRange)) {
                            iterCursors.push({
                                range: outRange,
                                rootVarName: outName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'unsupported',
                                versions: new Set(),
                                unsupportedReason: `Function "${sc.qualifiedName}" never returns normally (always throws); output struct shape is unreachable.`
                            })
                        }
                    } else {
                        if (shouldRecordStructCursor(outRange)) {
                            iterCursors.push({
                                range: outRange,
                                rootVarName: outName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'output',
                                versions: outVs
                            })
                        }
                    }
                }
                return outVs
            })
            return { outputs, callerEvalMutated, baseEvalMutated }
        }

        for (const sc of fieldCalls.boundScopes.values()) {
            await cancel.checkpointNow()
            let res = currentIterSummaries.get(sc.scopeKey)
            if (res == null) {
                res = evaluateScope(sc, null, null, null, null, new Set([sc.scopeKey]), 0, false)
                currentIterSummaries.set(sc.scopeKey, res)
            }
            const outKindsSig = res.outputs.map(o => describeVersionSetSig(iterGraph, o, 0, versionSetSigMemo)).join(',')
            const sig = `${outKindsSig}|${res.callerEvalMutated ? '1' : '0'}|${res.baseEvalMutated ? '1' : '0'}|${scopeCallerEvalTainted.has(sc.scopeKey) ? '1' : '0'}|${scopeBaseEvalTainted.has(sc.scopeKey) ? '1' : '0'}`
            const prev = summaries.get(sc.scopeKey)
            if (prev == null || prev.signature !== sig) {
                changed = true
                dirtyScopes.add(sc.scopeKey)
            }
            nextSummaries.set(sc.scopeKey, {
                hasCallerEvalMutation: res.callerEvalMutated,
                hasBaseEvalMutation: res.baseEvalMutated,
                signature: sig
            })
        }

        await cancel.checkpointNow()
        iterGraph.resolveConstructors(fieldCalls.boundScopes, scopeKey => keyFacts.isScopeOpenToIndirectCalls(scopeKey))
        for (const finish of finishEnumerations) {
            await cancel.checkpointNow()
            finish()
        }
        // Synthesize merge-local consumption AFTER all scope call edges are populated so
        // evaluation order never affects top-level key discovery or per-call-site instantiation.
        if (iterPendingMerges.length > 0) {
            for (const pm of iterPendingMerges) {
                await cancel.checkpointNow()
                const onlyForScope = pm.wasInstantiated ? pm.enclosingScopeKey : undefined
                const srcKeyInfo = iterGraph.collectKnownTopLevelKeys(pm.srcVs)
                for (const key of srcKeyInfo.keys) {
                    if (!isValidMatlabFieldName(key)) {
                        continue
                    }
                    if (pm.mode === 'overwrite') {
                        const occ: FieldPathOccurrence = {
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            enclosingScope: pm.enclosingScope,
                            syntaxKind: 'helper_read',
                            matchRole: 'exact',
                            // Iterating `fieldnames(src)` only reads keys present in `src` at runtime — never requires `src.<key>` to exist.
                            conditional: true,
                            viaHelper: pm.viaHelper
                        }
                        recordAccessVisit(
                            `merge|${pm.mergeId}|reader|${key}|${onlyForScope ?? ''}`,
                            'reader',
                            pm.srcVs,
                            [key],
                            occ,
                            pm.srcRootName,
                            true,
                            onlyForScope
                        )
                    } else {
                        const checkOcc: FieldPathOccurrence = {
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            enclosingScope: pm.enclosingScope,
                            syntaxKind: 'helper_existence_check',
                            matchRole: 'exact',
                            conditional: pm.conditional,
                            viaHelper: pm.viaHelper
                        }
                        recordAccessVisit(
                            `merge|${pm.mergeId}|check|${key}|${onlyForScope ?? ''}`,
                            'existence_check',
                            pm.dstVs,
                            [key],
                            checkOcc,
                            pm.dstVar,
                            pm.conditional,
                            onlyForScope
                        )
                        const dstPres = iterGraph.getTopLevelKeyPresence(pm.dstVs, key)
                        if (dstPres !== 'always') {
                            const readOcc: FieldPathOccurrence = {
                                uri: pm.uri,
                                range: pm.range,
                                expression: pm.expression,
                                enclosingScope: pm.enclosingScope,
                                syntaxKind: 'helper_read',
                                matchRole: 'exact',
                                // Iterating `fieldnames(src)` only reads keys present in `src` at runtime — never requires `src.<key>` to exist.
                                conditional: true,
                                viaHelper: pm.viaHelper
                            }
                            recordAccessVisit(
                                `merge|${pm.mergeId}|reader|${key}|${onlyForScope ?? ''}`,
                                'reader',
                                pm.srcVs,
                                [key],
                                readOcc,
                                pm.srcRootName,
                                true,
                                onlyForScope
                            )
                        }
                    }
                }
                if (!srcKeyInfo.isComplete) {
                    const reason = `Struct merge "${pm.expression}" copies fields from a source struct with statically unknown or dynamic keys.`
                    iterGraph.addTaint(pm.srcVs, {
                        uri: pm.uri,
                        range: pm.range,
                        expression: pm.expression,
                        pathScope: { kind: 'all' },
                        kind: 'fieldnames_introspection',
                        role: 'reader',
                        reason,
                        onlyForScopeKey: onlyForScope
                    })
                    if (pm.mode === 'fill_missing') {
                        iterGraph.addTaint(pm.dstVs, {
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            pathScope: { kind: 'all' },
                            kind: 'fieldnames_introspection',
                            role: 'existence_check',
                            reason,
                            onlyForScopeKey: onlyForScope
                        })
                    }
                    // Preserve equivalent unknown-origin anti-exclusion records for Wave 9a when not superseded by eager clones
                    if (!pm.wasInstantiated || pm.wasLazilyInstantiated === true) {
                        iterUnlinked.push({
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            role: 'reader',
                            isDynamic: true,
                            path: [],
                            baseVersions: pm.srcVs,
                            kind: 'fieldnames_introspection',
                            reason
                        })
                        iterUnlinked.push({
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            role: 'producer',
                            isDynamic: true,
                            path: [],
                            baseVersions: new Set([pm.mergeId]),
                            kind: 'fieldnames_introspection',
                            reason
                        })
                        if (pm.mode === 'fill_missing') {
                            iterUnlinked.push({
                                uri: pm.uri,
                                range: pm.range,
                                expression: pm.expression,
                                role: 'existence_check',
                                isDynamic: true,
                                path: [],
                                baseVersions: pm.dstVs,
                                kind: 'fieldnames_introspection',
                                reason
                            })
                        }
                    }
                }
            }
        }

        let hasWorkspaceMutation = false
        for (const summary of nextSummaries.values()) {
            if (summary.hasCallerEvalMutation || summary.hasBaseEvalMutation) {
                hasWorkspaceMutation = true
                break
            }
        }
        // Harvest cross-iteration monotonic parameter facts ONLY for params actually inspected by each predicate,
        // so an earlier-evaluated callee observes arguments supplied by a later-evaluated caller on the next pass
        // without forcing spurious re-iterations on unrelated struct parameters.
        for (const paramId of inspectedHandleParamIds) {
            const incoming = iterGraph.paramIncomingArgs.get(paramId)
            if (incoming == null || incoming.size === 0) continue
            const paramNode = iterGraph.nodes.get(paramId)
            if (paramNode?.kind !== 'param') continue
            const paramKey = `${paramNode.scopeKey}#${paramNode.paramIndex}`
            if (!handleParams.has(paramKey) && isHandleVersion(incoming)) {
                handleParams.add(paramKey)
            }
        }
        for (const paramId of inspectedNonLogicalParamIds) {
            const incoming = iterGraph.paramIncomingArgs.get(paramId)
            if (incoming == null || incoming.size === 0) continue
            const paramNode = iterGraph.nodes.get(paramId)
            if (paramNode?.kind !== 'param') continue
            const paramKey = `${paramNode.scopeKey}#${paramNode.paramIndex}`
            if (!nonLogicalParams.has(paramKey) && isNonLogicalControlValue(incoming)) {
                nonLogicalParams.add(paramKey)
            }
        }
        const paramFactsChanged =
            handleParams.size > initialHandleParamCount ||
            nonLogicalParams.size > initialNonLogicalParamCount
        const persistentGuardChanged = persistentArgDependentGuards.size > initialPersistentGuardCount
        const canFinishAfterFirstPass = !hasWorkspaceMutation &&
            !paramFactsChanged &&
            scopeCallerEvalTainted.size === initialCallerTaintCount &&
            scopeBaseEvalTainted.size === initialBaseTaintCount &&
            !persistentGuardChanged &&
            ![...helperCalledUnspecialized].some(key => iterUnspecializedHelpers.has(key) || suppressedCallees.has(key))

        return {
            graph: iterGraph,
            summaries: nextSummaries,
            callEdgeSigs: iterCallEdgeSigs,
            recordedAccesses: iterAccesses,
            matchingCursors: iterCursors.toArray(),
            cursorMapTruncated: iterCursors.truncated,
            unlinkedAccesses: iterUnlinked,
            unspecializedLocalHelperScopes: iterUnspecializedHelpers,
            changed,
            dirtyScopes,
            persistentGuardChanged,
            paramFactsChanged,
            canFinishAfterFirstPass
        }
    }

    const successfulCoreOutcome = (pass: FieldSolverPassResult): WorkspaceFieldGraphCoreResult => ({
        sourcesByUri,
        fileIRs,
        graph: pass.graph,
        recordedAccesses: pass.recordedAccesses,
        matchingCursors: pass.matchingCursors,
        unlinkedAccesses: pass.unlinkedAccesses,
        workspaceCandidates,
        unspecializedLocalHelperScopes: pass.unspecializedLocalHelperScopes,
        ...coverage,
        cursorMapTruncated: pass.cursorMapTruncated,
        hadResolverErrors: fieldCalls.hadResolverErrors
    })

    // Record each candidate result with its graph so a stable pass needs no extra replay.
    let lastDirty = new Set<string>()
    const tFpStart = Date.now()
    try {
        for (let iter = 0; iter < MAX_FIXED_POINT_ITERS; iter++) {
            await cancel.checkpointNow()
            const tIter = Date.now()
            const res = await runFixedPointIteration()
            Logger.log(`Field solve fixed-point iter ${JSON.stringify({ iter, ms: Date.now() - tIter, nodes: res.graph.nodes.size, changed: res.changed, dirty: res.dirtyScopes.size, truncated: res.cursorMapTruncated })}`)
            lastDirty = res.dirtyScopes
            summaries = res.summaries
            prevCallEdgeSigs = res.callEdgeSigs
            if (
                (iter === 0 && res.canFinishAfterFirstPass) ||
                (iter > 0 && !res.changed && !res.persistentGuardChanged && res.paramFactsChanged !== true)
            ) {
                Logger.log(`Field solve converged ${JSON.stringify({ iterations: iter + 1, fixedPointMs: Date.now() - tFpStart, nodes: res.graph.nodes.size })}`)
                return successfulCoreOutcome(res)
            }
            res.graph.discardVersions()
        }

        for (const dk of lastDirty) {
            const sc = fieldCalls.boundScopes.get(dk)
            if (sc == null) continue
            workspaceCandidates.add({
                uri: sc.uri,
                range: sc.range,
                expression: sc.qualifiedName,
                category: 'all',
                kind: 'fixed_point_not_converged',
                reason: `Fixed-point propagation did not converge within ${MAX_FIXED_POINT_ITERS} iterations for "${sc.qualifiedName}".`
            }, 'unlinked')
        }

        // Preserve one final pass when the bounded solver does not converge.
        return successfulCoreOutcome(await runFixedPointIteration())
    } catch (err: unknown) {
        if (err instanceof GraphNodeBudgetExceededError) {
            activeGraphRef.current?.discardVersions()
            return {
                sourcesByUri,
                fileIRs,
                graph: new VersionGraph(maxWorkspaceGraphNodes),
                recordedAccesses: [],
                matchingCursors: [],
                unlinkedAccesses: [],
                workspaceCandidates,
                unspecializedLocalHelperScopes: new Set(),
                ...coverage,
                cursorMapTruncated: false,
                hadResolverErrors: fieldCalls.hadResolverErrors,
                budgetExceededReason: err.message
            }
        }
        throw err
    }
}

export async function findFieldPathUsages (
    options: FindFieldPathUsagesOptions
): Promise<FieldPathUsageAnalysis | UnsupportedFieldAnalysis> {
    const built = await buildWorkspaceFieldGraph(options, { kind: 'usage', position: options.position })
    return await findFieldPathUsagesFromGraph(built, options)
}

export async function describeStructShape (
    options: DescribeStructShapeOptions
): Promise<StructShapeAnalysis | UnsupportedFieldAnalysis> {
    const built = await buildWorkspaceFieldGraph(options, { kind: 'shape', position: options.position })
    return await describeStructShapeFromGraph(built, options)
}
