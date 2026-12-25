// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    LSPErrorCodes,
    Range,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex
} from './ClassHierarchyIndex'
import {
    CrossFileReferencesDependencies,
    runSingleCrossFileReferencesAttempt
} from './CrossFileReferenceEngine'
import {
    evaluateImplementations,
    ImplementationDependencies
} from './ImplementationEngine'
import {
    buildEntityFromFlattenedNode,
    comparePositions,
    materializeExactSymbolEntityForLocation
} from './MatlabDefinitionResolver'
import {
    BoundAnalysisOptions,
    ConsistencyInvalidatedError,
    createPhysicalOwnerResolver,
    MultiBoundSourceGuard,
    NavigationReadTracker,
    NavigationSessionDependencies,
    PhysicalOwnerResolution
} from './MatlabNavigationSession'
import MatlabSymbolCatalog, { CatalogSymbolRecord } from './MatlabSymbolCatalog'
import {
    classifyMatlabFileKind,
    classifyTestDeclaration,
    isTestNamedScript,
    MatlabTestSelectionKind
} from './MatlabTestSemantics'
import { NavigationFileBuilder } from './NavigationFileBuilder'
import { RequestType } from './SymbolSearchService'
import {
    captureWorkspaceAnalysisSnapshot,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshot
} from './WorkspaceAnalysisSnapshot'
import { WorkspaceIndexState, WorkspaceIndexTimeoutError } from './WorkspaceIndexer'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs, Settings } from '../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../lifecycle/LifecycleNotificationHelper'
import {
    NavigationEntitySpec,
    TestImpactGap,
    TestImpactGapCode,
    TestImpactGapStage,
    TestImpactLimitation,
    TestImpactParams,
    TestImpactResult,
    TestImpactSeedResult,
    TestImpactSelection
} from '../providers/navigation/MatlabNavigationProtocol'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { areRangesEqual } from '../utils/RangeUtils'

const SEEDABLE_SYMBOL_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Class,
    SymbolKind.Interface,
    SymbolKind.Struct,
    SymbolKind.Enum,
    SymbolKind.EnumMember,
    SymbolKind.Function,
    SymbolKind.Method,
    SymbolKind.Constructor,
    SymbolKind.Property,
    SymbolKind.Field,
    SymbolKind.Constant,
    SymbolKind.Variable
])

const DESCENDABLE_CONTAINER_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Class,
    SymbolKind.Interface,
    SymbolKind.Struct,
    SymbolKind.Module,
    SymbolKind.Namespace,
    SymbolKind.Package,
    SymbolKind.Enum
])

const EXPANDABLE_SUBTYPE_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Class,
    SymbolKind.Interface,
    SymbolKind.Method,
    SymbolKind.Property
])

interface ImpactNode {
    readonly key: string
    readonly uri: string
    readonly fileKey: string
    readonly entity: NavigationEntitySpec
}

interface PendingSelection {
    readonly suiteNode: ImpactNode
    readonly kind: MatlabTestSelectionKind
    readonly procedure?: string
    readonly runnable: boolean
    readonly chain: readonly ImpactNode[]
}

interface PendingGap {
    readonly stage: TestImpactGapStage
    readonly code: TestImpactGapCode
    readonly reason: string
    readonly seedIndex?: number
    readonly entity?: ImpactNode
    readonly uri?: string
}

interface QueueEntry {
    readonly node: ImpactNode
    readonly depth: number
    readonly chain: readonly ImpactNode[]
    readonly fromTransitiveSubclassExpansion: boolean
}

function compareStrings (a: string, b: string): number {
    return a < b ? -1 : (a > b ? 1 : 0)
}

function makeNodeKey (entity: NavigationEntitySpec): string {
    const fileKey = canonicalFileKey(entity.uri)
    const sel = entity.selectionRange
    return `${entity.entityKind}|${fileKey}|${entity.symbolKind}|${entity.namePath}|${sel.start.line}:${sel.start.character}-${sel.end.line}:${sel.end.character}`
}

function makeImpactNode (entity: NavigationEntitySpec): ImpactNode {
    const uri = toCanonicalFileUri(entity.uri)
    return {
        key: makeNodeKey(entity),
        uri,
        fileKey: canonicalFileKey(uri),
        entity
    }
}

function compareImpactNodes (a: ImpactNode, b: ImpactNode): number {
    if (a.uri !== b.uri) return compareStrings(a.uri, b.uri)
    const posCmp = comparePositions(a.entity.selectionRange.start, b.entity.selectionRange.start)
    if (posCmp !== 0) return posCmp
    if (a.entity.namePath !== b.entity.namePath) return compareStrings(a.entity.namePath, b.entity.namePath)
    return a.entity.symbolKind - b.entity.symbolKind
}

function snapshotsMatch (outer: WorkspaceAnalysisSnapshot, inner: WorkspaceAnalysisSnapshot): boolean {
    if (
        outer.workspaceEpoch !== inner.workspaceEpoch ||
        outer.mutationEpoch !== inner.mutationEpoch ||
        outer.indexContentRevision !== inner.indexContentRevision ||
        outer.pathEpoch !== inner.pathEpoch ||
        outer.resolverCacheEpoch !== inner.resolverCacheEpoch ||
        outer.openFiles.size !== inner.openFiles.size
    ) {
        return false
    }
    for (const [key, rec] of outer.openFiles.entries()) {
        const other = inner.openFiles.get(key)
        if (other == null || other.version !== rec.version || other.generation !== rec.generation) {
            return false
        }
    }
    return true
}

function makeEmptySeedResults (seedCount: number): TestImpactSeedResult[] {
    const out: TestImpactSeedResult[] = []
    for (let seedIndex = 0; seedIndex < seedCount; seedIndex++) {
        out.push({ seedIndex, rootIds: [] })
    }
    return out
}

function materializeCatalogRecord (
    record: CatalogSymbolRecord,
    uri: string,
    tracker: NavigationReadTracker
): ImpactNode | null {
    const canonicalUri = toCanonicalFileUri(uri)
    const physical = tracker.getPhysicalFile(canonicalUri)
    if (physical == null) {
        return null
    }
    const matched = physical.symbols.find(flat =>
        flat.leaf.symbol.kind === record.kind &&
        areRangesEqual(flat.leaf.symbol.selectionRange, record.selectionRange) &&
        flat.namePath === record.namePath
    ) ?? physical.symbols.find(flat =>
        flat.leaf.symbol.kind === record.kind &&
        areRangesEqual(flat.leaf.symbol.selectionRange, record.selectionRange)
    )
    if (matched == null) {
        return null
    }
    return makeImpactNode(buildEntityFromFlattenedNode(canonicalUri, matched))
}

function materializeClassNode (
    classDefUri: string,
    tracker: NavigationReadTracker
): ImpactNode | null {
    const canonicalUri = toCanonicalFileUri(classDefUri)
    const physical = tracker.getPhysicalFile(canonicalUri)
    if (physical == null) {
        return null
    }
    const cls = physical.symbols.find(flat => flat.leaf.symbol.kind === SymbolKind.Class)
    if (cls == null) {
        return null
    }
    return makeImpactNode(buildEntityFromFlattenedNode(canonicalUri, cls))
}

function materializeFileNode (
    uri: string,
    tracker: NavigationReadTracker
): ImpactNode | null {
    const canonicalUri = toCanonicalFileUri(uri)
    const physical = tracker.getPhysicalFile(canonicalUri)
    if (physical == null) {
        return null
    }
    return makeImpactNode(physical.fileEntity)
}

/**
 * Single-request MATLAB static test-impact engine running bounded reverse caller and
 * inheritance traversal against one consistent workspace snapshot and tracked read view.
 */
export async function resolveMatlabTestImpact (
    params: TestImpactParams,
    deps: NavigationSessionDependencies,
    documentManager: TextDocuments<TextDocument>,
    options?: BoundAnalysisOptions
): Promise<TestImpactResult> {
    if (options?.cancellationToken?.isCancellationRequested === true) {
        throw new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.')
    }
    if (deps.workspaceIndexer == null || deps.pathSynchronizer == null) {
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Workspace cross-file indexing services are not initialized.'
        )
    }
    if (await deps.matlabLifecycleManager.getMatlabConnection(true) == null) {
        LifecycleNotificationHelper.notifyMatlabRequirement()
        return { outcome: 'unsupported', code: 'matlab_unavailable' }
    }
    const initialConfig = await ConfigurationManager.getConfiguration()
    if (!initialConfig.indexWorkspace) {
        return { outcome: 'unsupported', code: 'indexing_disabled' }
    }

    const guard = new MultiBoundSourceGuard(deps, params.sources, documentManager, options?.cancellationToken)
    return await guard.run(async activeGuard => {
        return await runSingleTestImpactAttempt(params, deps, documentManager, activeGuard, initialConfig, options)
    }, result => result)
}

async function runSingleTestImpactAttempt (
    params: TestImpactParams,
    deps: NavigationSessionDependencies,
    documentManager: TextDocuments<TextDocument>,
    guard: MultiBoundSourceGuard,
    initialConfig: Settings,
    options?: BoundAnalysisOptions
): Promise<TestImpactResult> {
    guard.throwIfCancelled()

    const workspaceIndexer = deps.workspaceIndexer
    const pathSynchronizer = deps.pathSynchronizer
    if (workspaceIndexer == null || pathSynchronizer == null) {
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Workspace cross-file indexing services are not initialized.'
        )
    }

    if (await deps.matlabLifecycleManager.getMatlabConnection(true) == null) {
        LifecycleNotificationHelper.notifyMatlabRequirement()
        return { outcome: 'unsupported', code: 'matlab_unavailable' }
    }
    guard.beginSession()

    const config = await ConfigurationManager.getConfiguration() ?? initialConfig
    if (!config.indexWorkspace) {
        return { outcome: 'unsupported', code: 'indexing_disabled' }
    }

    options?.onAttempt?.()

    let inheritNestedImports = true
    let missingReleaseEnv = false
    if (deps.renameEnvProvider != null) {
        const envInfo = await deps.renameEnvProvider.getEnvironmentInfo()
        if (envInfo != null) {
            inheritNestedImports = envInfo.isR2019bOrLater
        } else {
            missingReleaseEnv = true
        }
    }

    const preparedSeeds = await guard.prepareAllSources()
    const preparedBySourceId = new Map(preparedSeeds.map(p => [p.sourceId, p]))

    const timeoutMs = resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)
    let wsState: WorkspaceIndexState
    try {
        wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
    } catch (err: unknown) {
        const limitation: TestImpactLimitation = err instanceof WorkspaceIndexTimeoutError
            ? 'indexing_timeout'
            : 'indexing_failed'
        return {
            outcome: 'analyzed',
            files: [],
            seedResults: makeEmptySeedResults(params.seeds.length),
            selections: [],
            visitedSymbolCount: 0,
            analyzedNonTestCount: 0,
            gaps: [],
            limitations: [limitation],
            failedFiles: [],
            skippedFiles: []
        }
    }

    if (wsState.state === 'idle') {
        return { outcome: 'unsupported', code: 'indexing_disabled' }
    }
    if (wsState.state === 'failed') {
        const failedSet = new Set(wsState.failedFiles.map(u => toCanonicalFileUri(u)))
        const skippedSet = new Set(
            wsState.skippedFiles.map(u => toCanonicalFileUri(u)).filter(u => !failedSet.has(u))
        )
        return {
            outcome: 'analyzed',
            files: [],
            seedResults: makeEmptySeedResults(params.seeds.length),
            selections: [],
            visitedSymbolCount: 0,
            analyzedNonTestCount: 0,
            gaps: [],
            limitations: ['indexing_failed'],
            failedFiles: Array.from(failedSet).sort(compareStrings),
            skippedFiles: Array.from(skippedSet).sort(compareStrings)
        }
    }

    if (typeof deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
        await deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
    } else if (typeof deps.documentIndexer.ensureAllOpenDocumentsIndexed === 'function') {
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
    }

    let pathEpoch: number
    try {
        pathEpoch = await pathSynchronizer.ensurePathReady()
    } catch (err: unknown) {
        if (err instanceof ResponseError) throw err
        throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${String(err)}`)
    }

    const tracker = await guard.createTracker(pathEpoch, preparedSeeds)

    const eligible = collectEligibleWorkspaceKeys(wsState, config, {
        documentManager,
        fileInfoIndex: deps.fileInfoIndex,
        workspaceIndexer,
        trackedView: tracker
    })

    const snapshotDeps = {
        workspaceIndexer,
        pathSynchronizer,
        pathResolver: deps.pathResolver,
        fileInfoIndex: deps.fileInfoIndex,
        documentManager
    }
    const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
        workspaceState: wsState,
        pathEpoch
    })
    guard.onValidate(() => {
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
            throw new ConsistencyInvalidatedError('Workspace changed during test-impact analysis.')
        }
    })

    const failedFilesSet = new Set<string>(eligible.failedFiles.map(u => toCanonicalFileUri(u)))
    const skippedFilesSet = new Set<string>(eligible.skippedFiles.map(u => toCanonicalFileUri(u)))
    const limitationsSet = new Set<TestImpactLimitation>()
    if (eligible.discoveryError != null) {
        limitationsSet.add('workspace_discovery')
    }
    if (missingReleaseEnv) {
        limitationsSet.add('release_unavailable')
    }

    // Include ok seed keys so seed catalog queries can inspect bound files even if not yet discovered.
    const catalogKeys = new Set<string>(eligible.keysToIndex)
    for (const seedFile of preparedSeeds) {
        if (seedFile.status === 'ok') {
            catalogKeys.add(seedFile.fileKey)
        }
    }
    const catalog = MatlabSymbolCatalog.build({
        eligibleKeys: catalogKeys,
        failedFiles: Array.from(failedFilesSet),
        skippedFiles: Array.from(skippedFilesSet),
        fileInfoIndex: deps.fileInfoIndex,
        trackedView: tracker
    })

    let cachedHierarchy: ClassHierarchyIndex | null = null
    const getHierarchy = async (): Promise<ClassHierarchyIndex> => {
        if (cachedHierarchy == null) {
            cachedHierarchy = await buildClassHierarchyIndex(
                {
                    fileInfoIndex: deps.fileInfoIndex,
                    trackedView: tracker,
                    documentManager,
                    pathResolver: deps.pathResolver,
                    externalMetadataProvider: deps.externalMetadataProvider
                },
                snapshot,
                catalogKeys
            )
        }
        return cachedHierarchy
    }

    const pendingGaps: PendingGap[] = []
    const seenGapKeys = new Set<string>()
    const addGap = (gap: PendingGap): void => {
        const anchorKey = gap.seedIndex != null
            ? `seed:${gap.seedIndex}`
            : (gap.entity != null ? `ent:${gap.entity.key}` : (gap.uri != null ? `uri:${toCanonicalFileUri(gap.uri)}` : 'none'))
        const dedupKey = `${gap.stage}|${gap.code}|${anchorKey}|${gap.reason}`
        if (!seenGapKeys.has(dedupKey)) {
            seenGapKeys.add(dedupKey)
            pendingGaps.push(gap)
        }
    }

    const seedRootNodesBySeedIndex: ImpactNode[][] = params.seeds.map(() => [])
    const visitedNodes = new Map<string, ImpactNode>()
    const queue: QueueEntry[] = []
    let hitSeedNodeCap = false

    // 1. Resolve all seeds and enqueue distinct roots up to maxNodes before expanding any.
    for (let seedIndex = 0; seedIndex < params.seeds.length; seedIndex++) {
        guard.throwIfCancelled()
        const seed = params.seeds[seedIndex]
        const prepared = preparedBySourceId.get(seed.sourceId)
        if (prepared == null) {
            continue
        }

        if (hitSeedNodeCap) {
            addGap({
                stage: 'budget',
                code: 'max_nodes_reached',
                seedIndex,
                reason: `Reached maxNodes=${params.maxNodes} while seeding symbols.`
            })
            continue
        }

        if (prepared.status === 'failed') {
            failedFilesSet.add(prepared.canonicalUri)
            skippedFilesSet.delete(prepared.canonicalUri)
            addGap({
                stage: 'seed',
                code: 'seed_failed',
                seedIndex,
                reason: prepared.errorReason ?? `Failed to index seed file "${prepared.canonicalUri}".`
            })
            continue
        }

        if (prepared.status === 'skippedSizeLimit') {
            if (!failedFilesSet.has(prepared.canonicalUri)) {
                skippedFilesSet.add(prepared.canonicalUri)
            }
            addGap({
                stage: 'seed',
                code: 'seed_skipped_size_limit',
                seedIndex,
                reason: prepared.errorReason ?? `Seed file exceeds MATLAB.maxFileSizeForAnalysis: ${prepared.canonicalUri}`
            })
            continue
        }

        const resolvedRoots: ImpactNode[] = []
        const seenSeedRootKeys = new Set<string>()
        const pushSeedRoot = (node: ImpactNode | null): void => {
            if (node != null && !seenSeedRootKeys.has(node.key)) {
                seenSeedRootKeys.add(node.key)
                resolvedRoots.push(node)
            }
        }

        if (seed.kind === 'name') {
            const queryRes = catalog.query({
                scopeKind: 'file',
                view: 'physical',
                selector: seed.selector,
                depth: 0,
                rootFileKey: prepared.fileKey
            })
            const recordById = new Map<string, { record: CatalogSymbolRecord, uri: string }>()
            for (const fileGroup of queryRes.files) {
                for (const sym of fileGroup.symbols) {
                    recordById.set(sym.id, { record: sym, uri: fileGroup.revision.uri })
                }
            }
            for (const rootId of queryRes.matchedRootIds) {
                const found = recordById.get(rootId)
                if (found != null) {
                    pushSeedRoot(materializeCatalogRecord(found.record, found.uri, tracker))
                }
            }
            if (resolvedRoots.length === 0) {
                addGap({
                    stage: 'seed',
                    code: 'unresolved_seed',
                    seedIndex,
                    reason: `No symbol matching the requested selector was found in "${prepared.canonicalUri}".`
                })
                continue
            }
        } else {
            const entry = tracker.getEntry(prepared.canonicalUri)
            const physical = tracker.getPhysicalFile(prepared.canonicalUri)
            const fileKind = entry != null ? classifyMatlabFileKind(entry, physical?.sourceIndex ?? null) : 'empty'

            const queryRes = catalog.query({
                scopeKind: 'file',
                view: 'logical',
                selector: { kind: 'all', topLevelOnly: true },
                depth: 2,
                rootFileKey: prepared.fileKey
            })

            const recordById = new Map<string, { record: CatalogSymbolRecord, uri: string }>()
            for (const fileGroup of queryRes.files) {
                for (const sym of fileGroup.symbols) {
                    recordById.set(sym.id, { record: sym, uri: fileGroup.revision.uri })
                }
            }

            // Descend containers up to depth 2 collecting seedable symbol kinds.
            const walkQueue: string[] = [...queryRes.matchedRootIds]
            const walkedIds = new Set<string>()
            while (walkQueue.length > 0) {
                const curId = walkQueue.shift() as string
                if (walkedIds.has(curId)) continue
                walkedIds.add(curId)
                const found = recordById.get(curId)
                if (found == null) continue
                if (SEEDABLE_SYMBOL_KINDS.has(found.record.kind)) {
                    pushSeedRoot(materializeCatalogRecord(found.record, found.uri, tracker))
                }
                if (DESCENDABLE_CONTAINER_KINDS.has(found.record.kind) && found.record.childIds != null) {
                    for (const childId of found.record.childIds) {
                        if (!walkedIds.has(childId)) {
                            walkQueue.push(childId)
                        }
                    }
                }
            }

            if (fileKind === 'script') {
                if (isTestNamedScript(prepared.canonicalUri)) {
                    const fileNode = materializeFileNode(prepared.canonicalUri, tracker)
                    if (fileNode != null && !seenSeedRootKeys.has(fileNode.key)) {
                        seenSeedRootKeys.add(fileNode.key)
                        resolvedRoots.unshift(fileNode)
                    }
                } else {
                    addGap({
                        stage: 'seed',
                        code: 'unsupported_script',
                        seedIndex,
                        reason: `MATLAB script "${prepared.canonicalUri}" cannot be statically traced for top-level script callers.`
                    })
                }
                if (resolvedRoots.length === 0) {
                    continue
                }
            } else if (resolvedRoots.length === 0) {
                addGap({
                    stage: 'seed',
                    code: 'no_symbols_in_file',
                    seedIndex,
                    reason: `No named symbols found in "${prepared.canonicalUri}"; cannot statically trace callers.`
                })
                continue
            }
        }

        for (const root of resolvedRoots) {
            const existing = visitedNodes.get(root.key)
            if (existing != null) {
                seedRootNodesBySeedIndex[seedIndex].push(existing)
                continue
            }
            if (visitedNodes.size >= params.maxNodes) {
                addGap({
                    stage: 'budget',
                    code: 'max_nodes_reached',
                    seedIndex,
                    reason: `Reached maxNodes=${params.maxNodes} while seeding symbols.`
                })
                hitSeedNodeCap = true
                break
            }
            visitedNodes.set(root.key, root)
            seedRootNodesBySeedIndex[seedIndex].push(root)
            queue.push({
                node: root,
                depth: 0,
                chain: [root],
                fromTransitiveSubclassExpansion: false
            })
        }
    }

    // 2. Bounded reverse BFS
    const selectionsByKey = new Map<string, PendingSelection>()
    const recordSelection = (selection: PendingSelection): void => {
        const key = `${selection.suiteNode.key}|${selection.kind}|${selection.procedure ?? ''}|${String(selection.runnable)}`
        const existing = selectionsByKey.get(key)
        if (existing == null || selection.chain.length < existing.chain.length) {
            selectionsByKey.set(key, selection)
        }
    }

    const ownerResolversByKey = new Map<string, (range: Range) => PhysicalOwnerResolution>()
    const getOwnerResolver = (uri: string): ((range: Range) => PhysicalOwnerResolution) => {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        let resolver = ownerResolversByKey.get(key)
        if (resolver == null) {
            const entry = tracker.getEntry(canonicalUri)
            if (entry == null) {
                resolver = () => ({ kind: 'unresolved', reason: 'Committed source or AST unavailable for owner attribution.' })
            } else {
                resolver = createPhysicalOwnerResolver(canonicalUri, entry, tracker.getPhysicalFile(canonicalUri))
            }
            ownerResolversByKey.set(key, resolver)
        }
        return resolver
    }

    const enqueueCandidates = (
        candidates: readonly ImpactNode[],
        parentNode: ImpactNode,
        parentChain: readonly ImpactNode[],
        nextDepth: number,
        fromTransitiveSubclassExpansion: boolean
    ): void => {
        const sorted = [...candidates].sort(compareImpactNodes)
        for (const cand of sorted) {
            if (cand.key === parentNode.key) {
                continue
            }
            if (visitedNodes.has(cand.key)) {
                continue
            }
            if (visitedNodes.size >= params.maxNodes) {
                addGap({
                    stage: 'budget',
                    code: 'max_nodes_reached',
                    entity: parentNode,
                    reason: `Stopped reverse traversal at maxNodes=${params.maxNodes}.`
                })
                return
            }
            visitedNodes.set(cand.key, cand)
            queue.push({
                node: cand,
                depth: nextDepth,
                chain: [...parentChain, cand],
                fromTransitiveSubclassExpansion
            })
        }
    }

    const expandImplementationsForNode = async (
        targetNode: ImpactNode,
        originNode: ImpactNode,
        chain: readonly ImpactNode[],
        depth: number,
        subclassesOnly: boolean
    ): Promise<void> => {
        guard.throwIfCancelled()
        const hierarchy = await getHierarchy()
        const implDeps: ImplementationDependencies = {
            fileInfoIndex: deps.fileInfoIndex,
            trackedView: tracker,
            documentManager,
            documentIndexer: deps.documentIndexer,
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: deps.pathResolver,
            indexer: deps.indexer,
            externalMetadataProvider: deps.externalMetadataProvider,
            classHierarchyIndex: hierarchy,
            workspaceIndexTimeoutMs: timeoutMs,
            inheritNestedImports: missingReleaseEnv ? null : inheritNestedImports
        }
        const evalOutcome = await evaluateImplementations(
            targetNode.uri,
            targetNode.entity.selectionRange.start,
            wsState,
            config,
            pathEpoch,
            snapshot,
            implDeps
        )

        for (const f of evalOutcome.diagnostics.failedFiles) {
            const u = toCanonicalFileUri(f)
            failedFilesSet.add(u)
            skippedFilesSet.delete(u)
        }
        for (const s of evalOutcome.diagnostics.skippedFiles) {
            const u = toCanonicalFileUri(s)
            if (!failedFilesSet.has(u)) {
                skippedFilesSet.add(u)
            }
        }
        for (const unresolved of evalOutcome.diagnostics.unresolvedSuperclasses) {
            addGap({
                stage: 'implementations',
                code: 'unresolved_superclass',
                uri: toCanonicalFileUri(unresolved.subclassUri),
                reason: `Unresolved superclass "${unresolved.superclassName}" on "${unresolved.subclassName}" could not be resolved in the workspace or MATLAB metadata.`
            })
        }
        for (const cycle of evalOutcome.diagnostics.cycles) {
            if (cycle.uris.length === 0) {
                addGap({
                    stage: 'implementations',
                    code: 'hierarchy_cycle',
                    reason: 'An inheritance cycle was detected in the class hierarchy.'
                })
            } else {
                for (const rawCycleUri of cycle.uris) {
                    addGap({
                        stage: 'implementations',
                        code: 'hierarchy_cycle',
                        uri: toCanonicalFileUri(rawCycleUri),
                        reason: 'An inheritance cycle involves a class defined in this file.'
                    })
                }
            }
        }

        if (evalOutcome.outcome === 'unsupported') {
            if (evalOutcome.disposition !== 'inapplicable') {
                addGap({
                    stage: 'implementations',
                    code: 'unsupported_implementation',
                    entity: originNode,
                    reason: `Implementation analysis for "${originNode.entity.namePath}" could not be completed.`
                })
            }
            return
        }

        for (const lim of evalOutcome.limitations) {
            limitationsSet.add(lim)
        }
        if (evalOutcome.unverifiedReasons.length > 0) {
            addGap({
                stage: 'implementations',
                code: 'unverified_implementation',
                entity: originNode,
                reason: `Implementation or subclass verification for "${originNode.entity.namePath}" was incomplete due to undetermined class or member attributes.`
            })
        }

        const materialized: ImpactNode[] = []
        for (const site of evalOutcome.sites) {
            const siteUri = toCanonicalFileUri(site.location.uri)
            const siteEntity = materializeExactSymbolEntityForLocation(
                site.location,
                tracker.getPhysicalFile(siteUri),
                { expectedKinds: site.expectedKinds, allowSection: false }
            )
            if (siteEntity == null || siteEntity.entityKind !== 'symbol') {
                limitationsSet.add('unverified_implementation')
                addGap({
                    stage: 'implementations',
                    code: 'unverified_implementation',
                    uri: siteUri,
                    reason: `Could not align implementation declaration at "${siteUri}" with a unique physical symbol.`
                })
                continue
            }
            materialized.push(makeImpactNode(siteEntity))
        }

        enqueueCandidates(materialized, originNode, chain, depth + 1, subclassesOnly)
    }

    let analyzedNonTestCount = 0

    for (let qIdx = 0; qIdx < queue.length; qIdx++) {
        guard.throwIfCancelled()
        const { node, depth, chain, fromTransitiveSubclassExpansion } = queue[qIdx]
        const entry = tracker.getEntry(node.uri)
        const physical = tracker.getPhysicalFile(node.uri)
        const hierarchy = await getHierarchy()

        if (entry != null) {
            const classification = classifyTestDeclaration({
                entry,
                sourceIndex: physical?.sourceIndex ?? null,
                symbolKind: node.entity.symbolKind,
                selectionPosition: node.entity.selectionRange.start,
                symbolName: node.entity.name,
                hierarchy
            })

            for (const cGap of classification.gaps) {
                if (cGap.uri != null) {
                    addGap({
                        stage: 'classification',
                        code: cGap.code,
                        uri: toCanonicalFileUri(cGap.uri),
                        reason: cGap.reason
                    })
                } else {
                    addGap({
                        stage: 'classification',
                        code: cGap.code,
                        entity: node,
                        reason: cGap.reason
                    })
                }
            }

            if (classification.match != null) {
                const match = classification.match
                const suiteNode = match.suiteClassNode != null
                    ? (materializeClassNode(match.suiteClassNode.defUri, tracker) ?? node)
                    : (materializeFileNode(match.suiteUri, tracker) ?? node)

                recordSelection({
                    suiteNode,
                    kind: match.kind,
                    ...(match.procedure != null ? { procedure: match.procedure } : {}),
                    runnable: match.runnable,
                    chain
                })

                if (
                    (match.kind === 'unittest_class' || match.kind === 'unittest_method') &&
                    match.suiteClassNode != null &&
                    !fromTransitiveSubclassExpansion
                ) {
                    const sealedAttr = match.suiteClassNode.attributes.isEffectivelySealed
                    if (sealedAttr === 'unknown') {
                        addGap({
                            stage: 'classification',
                            code: 'unknown_class_attribute',
                            entity: suiteNode,
                            reason: `Test class "${match.suiteClassNode.qualifiedName}" has undetermined Sealed/AllowedSubclasses attributes.`
                        })
                    }
                    if (sealedAttr !== true) {
                        if (depth >= params.maxDepth) {
                            addGap({
                                stage: 'budget',
                                code: 'max_depth_reached',
                                entity: suiteNode,
                                reason: `Stopped TestCase subclass propagation at maxDepth=${params.maxDepth}.`
                            })
                        } else {
                            await expandImplementationsForNode(suiteNode, node, chain, depth, true)
                        }
                    }
                }
                continue
            }
        }

        // Never query references at (0, 0) on non-test scripts or %% sections, nor on unsupported Event declarations.
        if (
            node.entity.entityKind === 'file' ||
            node.entity.entityKind === 'section' ||
            node.entity.symbolKind === SymbolKind.File ||
            node.entity.symbolKind === SymbolKind.Module
        ) {
            addGap({
                stage: 'references',
                code: 'unsupported_symbol',
                entity: node,
                reason: `Non-test script/module symbol "${node.entity.namePath}" cannot be traced further by symbol position.`
            })
            continue
        }

        if (node.entity.symbolKind === SymbolKind.Event) {
            addGap({
                stage: 'references',
                code: 'unsupported_symbol',
                entity: node,
                reason: `Cross-file references for class event "${node.entity.namePath}" are not supported.`
            })
            continue
        }

        if (depth >= params.maxDepth) {
            addGap({
                stage: 'budget',
                code: 'max_depth_reached',
                entity: node,
                reason: `Stopped reverse traversal at maxDepth=${params.maxDepth}; callers beyond this depth were not inspected.`
            })
            continue
        }

        // 2a. Reverse references
        const refDeps: CrossFileReferencesDependencies = {
            fileInfoIndex: deps.fileInfoIndex,
            documentManager,
            documentIndexer: deps.documentIndexer,
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: deps.pathResolver,
            indexer: deps.indexer,
            requestType: RequestType.References,
            externalMetadataProvider: deps.externalMetadataProvider,
            classHierarchyIndex: hierarchy,
            workspaceIndexTimeoutMs: timeoutMs,
            inheritNestedImports,
            trackedView: tracker
        }

        const refOutcome = await runSingleCrossFileReferencesAttempt(
            node.uri,
            node.entity.selectionRange.start,
            refDeps,
            {
                includeContentHashes: false,
                preparedWorkspace: wsState,
                preparedConfig: config,
                preparedPathEpoch: pathEpoch
            }
        )

        if (refOutcome.kind === 'invalidated') {
            throw new ConsistencyInvalidatedError(refOutcome.reason)
        }
        if (!snapshotsMatch(snapshot, refOutcome.snapshot)) {
            throw new ConsistencyInvalidatedError('Workspace snapshot drifted during cross-file reference lookup.')
        }

        if (refOutcome.kind === 'noPositionTarget') {
            addGap({
                stage: 'references',
                code: 'unsupported_symbol',
                entity: node,
                reason: `No referenceable MATLAB symbol target could be resolved at "${node.entity.namePath}".`
            })
        } else if (refOutcome.kind === 'unsupported') {
            addGap({
                stage: 'references',
                code: 'unsupported_symbol',
                entity: node,
                reason: refOutcome.reason
            })
        } else {
            analyzedNonTestCount += 1
            const { coverage, occurrences } = refOutcome
            if (coverage.discoveryError != null) {
                limitationsSet.add('workspace_discovery')
            }
            for (const f of coverage.failedFiles ?? []) {
                const u = toCanonicalFileUri(f)
                failedFilesSet.add(u)
                skippedFilesSet.delete(u)
            }
            for (const s of coverage.skippedFiles ?? []) {
                const u = toCanonicalFileUri(s)
                if (!failedFilesSet.has(u)) {
                    skippedFilesSet.add(u)
                }
            }
            for (const cand of coverage.unresolvedCandidates ?? []) {
                addGap({
                    stage: 'references',
                    code: 'unresolved_candidate',
                    uri: toCanonicalFileUri(cand.uri),
                    reason: cand.causeCode === 'inheritance'
                        ? 'Class hierarchy verification for this file was incomplete due to unresolved superclasses, cycles, or undetermined attributes.'
                        : cand.reason
                })
            }

            const retained = occurrences.filter({ includeDeclaration: false, includeImports: false })
            const callerNodes: ImpactNode[] = []
            for (const occ of retained) {
                const occUri = toCanonicalFileUri(occ.location.uri)
                const owner = getOwnerResolver(occUri)(occ.location.range)
                if (owner.kind === 'unresolved') {
                    addGap({
                        stage: 'references',
                        code: 'unresolved_owner',
                        uri: occUri,
                        reason: owner.reason
                    })
                    continue
                }
                callerNodes.push(makeImpactNode(owner.entity))
            }
            enqueueCandidates(callerNodes, node, chain, depth + 1, false)
        }

        // 2b. Implementations / subclasses for classes, interfaces, and methods
        if (EXPANDABLE_SUBTYPE_KINDS.has(node.entity.symbolKind)) {
            await expandImplementationsForNode(node, node, chain, depth, false)
        }
    }

    // 3. Finalize into NavigationFileBuilder with exact 1-to-1 entity closure
    guard.throwIfCancelled()
    const builder = new NavigationFileBuilder()
    const registeredIdsByNodeKey = new Map<string, string>()

    const registerNode = (node: ImpactNode): string => {
        const cached = registeredIdsByNodeKey.get(node.key)
        if (cached != null) {
            return cached
        }
        const entry = tracker.getEntry(node.uri)
        const source = builder.pinSource(node.uri, entry)
        const id = source != null ? builder.addEntity(node.entity, source) : null
        if (id == null) {
            throw new ConsistencyInvalidatedError(`Committed source evidence missing while finalizing "${node.uri}".`)
        }
        registeredIdsByNodeKey.set(node.key, id)
        return id
    }

    const seedResults: TestImpactSeedResult[] = seedRootNodesBySeedIndex.map((roots, seedIndex) => {
        const ids: string[] = []
        const seenIds = new Set<string>()
        for (const root of roots) {
            const id = registerNode(root)
            if (!seenIds.has(id)) {
                seenIds.add(id)
                ids.push(id)
            }
        }
        return { seedIndex, rootIds: ids }
    })

    const sortedSelections = Array.from(selectionsByKey.values()).sort((a, b) => {
        const distCmp = (a.chain.length - 1) - (b.chain.length - 1)
        if (distCmp !== 0) return distCmp
        if (a.suiteNode.uri !== b.suiteNode.uri) return compareStrings(a.suiteNode.uri, b.suiteNode.uri)
        const procCmp = compareStrings(a.procedure ?? '', b.procedure ?? '')
        if (procCmp !== 0) return procCmp
        return compareStrings(a.kind, b.kind)
    })

    const selections: TestImpactSelection[] = sortedSelections.map(sel => {
        const suiteId = registerNode(sel.suiteNode)
        const chainIds = sel.chain.map(n => registerNode(n))
        if (sel.kind === 'unittest_method') {
            return {
                suiteId,
                kind: 'unittest_method',
                procedure: sel.procedure ?? sel.chain[sel.chain.length - 1].entity.name,
                runnable: sel.runnable,
                chainIds
            }
        }
        return {
            suiteId,
            kind: sel.kind,
            runnable: sel.runnable,
            chainIds
        }
    })

    const gaps: TestImpactGap[] = pendingGaps.map(gap => {
        if (gap.seedIndex != null) {
            return {
                stage: gap.stage,
                code: gap.code,
                reason: gap.reason,
                seedIndex: gap.seedIndex
            }
        }
        if (gap.entity != null) {
            return {
                stage: gap.stage,
                code: gap.code,
                reason: gap.reason,
                entityId: registerNode(gap.entity)
            }
        }
        if (gap.uri != null) {
            return {
                stage: gap.stage,
                code: gap.code,
                reason: gap.reason,
                uri: toCanonicalFileUri(gap.uri)
            }
        }
        return {
            stage: gap.stage,
            code: gap.code,
            reason: gap.reason
        }
    })

    const failedFiles = Array.from(failedFilesSet).sort(compareStrings)
    const skippedFiles = Array.from(skippedFilesSet).filter(u => !failedFilesSet.has(u)).sort(compareStrings)

    return {
        outcome: 'analyzed',
        files: builder.buildFiles(),
        seedResults,
        selections,
        visitedSymbolCount: visitedNodes.size,
        analyzedNonTestCount,
        gaps,
        limitations: Array.from(limitationsSet).sort(compareStrings),
        failedFiles,
        skippedFiles
    }
}
