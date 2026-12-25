// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import {
    CancellationToken,
    CancellationTokenSource,
    ErrorCodes,
    LSPErrorCodes,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import MatlabNavigationSession, { BoundAnalysisOptions, ConsistencyInvalidatedError } from '../../indexing/MatlabNavigationSession'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import { ExternalClassMetadataProvider } from '../../indexing/ClassHierarchyIndex'
import {
    captureWorkspaceAnalysisSnapshot,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshot
} from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    buildWorkspaceFieldSolveCache,
    CachedWorkspaceFieldSolve,
    describeStructShape,
    FindFieldPathUsagesOptions,
    findFieldPathUsages,
    makeUnsupportedResult,
    UnsupportedFieldAnalysis
} from '../../indexing/FieldPathEngine'
import { raceWithCancellation, throwIfTokenCancelled } from '../../indexing/FieldCancellation'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs } from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import {
    FieldAnalysisResponseEncoder,
    FieldPathUsagesWithStatusResult,
    StructShapeWithStatusResult
} from './FieldAnalysisResponseEncoder'
import { BoundPositionTarget, parseFieldPathUsagesParams, parseStructShapeParams } from './MatlabNavigationProtocol'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'

export type FieldPathWorkspaceIndexer = Pick<WorkspaceIndexer, 'ensureWorkspaceIndexed' | 'getState' | 'getStatus' | 'getMutationEpoch' | 'getWorkspaceFolderUris' | 'isUriEligibleForWorkspace'>

export type FieldPathPathSynchronizer = Pick<PathSynchronizer, 'ensurePathReady' | 'getPathEpoch'>

export type FieldPathReleaseEnvironmentProvider = Pick<RenameEnvironmentProvider, 'getEnvironmentInfo'>

export interface FieldPathProviderDependencies {
    readonly matlabLifecycleManager: Pick<MatlabLifecycleManager, 'getMatlabConnection'>
    readonly fileInfoIndex: FileInfoIndex
    readonly navigation: MatlabNavigationSession
    readonly pathResolver: PathResolver
    readonly workspaceIndexer: FieldPathWorkspaceIndexer
    readonly pathSynchronizer: FieldPathPathSynchronizer
    readonly renameEnvProvider: FieldPathReleaseEnvironmentProvider
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly workspaceIndexTimeoutMs?: number
}

interface LatestSolveEntry {
    readonly key: string
    readonly promise: Promise<CachedWorkspaceFieldSolve>
    readonly cts?: CancellationTokenSource
    activeWaiters: number
    settled: boolean
    cancelled: boolean
    invalidated: boolean
}

class FieldPathProvider {
    private latestSolve: LatestSolveEntry | null = null
    private truncatedCacheKey: string | null = null
    private budgetExceededCache: { readonly key: string, readonly reason: string } | null = null
    private cacheGeneration = 0

    constructor (private readonly deps: FieldPathProviderDependencies) {}

    invalidateCache (): void {
        const inFlight = this.latestSolve
        if (inFlight != null && !inFlight.settled) {
            inFlight.invalidated = true
            inFlight.cts?.cancel()
        }
        this.cacheGeneration += 1
        this.latestSolve = null
        this.truncatedCacheKey = null
        this.budgetExceededCache = null
    }

    private computeSnapshotSolveKey (
        snapshot: WorkspaceAnalysisSnapshot,
        eligibleKeys: ReadonlySet<string>,
        failedFiles: readonly string[],
        skippedFiles: readonly string[],
        workspaceRootPaths: readonly string[],
        inheritNestedImports: boolean,
        missingReleaseEnv: boolean,
        workspaceDiscoveryIncomplete: boolean
    ): string {
        const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
        const hash = crypto.createHash('sha256')
        const writeFramed = (tag: string, value: unknown): void => {
            const payload = JSON.stringify(value)
            hash.update(`${tag}:${payload.length}:${payload};`)
        }
        writeFramed('meta', [
            snapshot.workspaceEpoch,
            snapshot.mutationEpoch,
            snapshot.indexContentRevision,
            snapshot.pathEpoch,
            snapshot.resolverCacheEpoch,
            inheritNestedImports,
            missingReleaseEnv,
            workspaceDiscoveryIncomplete
        ])
        writeFramed('roots', [...workspaceRootPaths].sort(cmpCodeUnit))
        const sortedOpen = Array.from(snapshot.openFiles.entries())
            .sort((a, b) => cmpCodeUnit(a[0], b[0]))
            .map(([k, rec]) => [k, rec.version, rec.generation])
        writeFramed('open', sortedOpen)
        writeFramed('eligible', Array.from(eligibleKeys).sort(cmpCodeUnit))
        writeFramed('failed', [...failedFiles].sort(cmpCodeUnit))
        writeFramed('skipped', [...skippedFiles].sort(cmpCodeUnit))
        return hash.digest('hex')
    }

    private async getOrBuildWorkspaceSolve (
        cacheKey: string,
        solveOptions: Parameters<typeof buildWorkspaceFieldSolveCache>[0],
        callerToken?: CancellationToken
    ): Promise<CachedWorkspaceFieldSolve | { readonly budgetExceededReason: string } | undefined> {
        throwIfTokenCancelled(callerToken)
        if (this.budgetExceededCache?.key === cacheKey) {
            return { budgetExceededReason: this.budgetExceededCache.reason }
        }
        if (this.truncatedCacheKey === cacheKey) {
            return undefined
        }
        const gen = this.cacheGeneration
        const current = this.latestSolve
        let entry: LatestSolveEntry
        if (current != null && current.key === cacheKey && !current.cancelled && !current.invalidated) {
            entry = current
        } else {
            const cts = new CancellationTokenSource()
            const created: LatestSolveEntry = {
                key: cacheKey,
                promise: undefined as unknown as Promise<CachedWorkspaceFieldSolve>,
                cts,
                activeWaiters: 0,
                settled: false,
                cancelled: false,
                invalidated: false
            }
            const promise = buildWorkspaceFieldSolveCache({
                ...solveOptions,
                cancellationToken: cts.token
            }).then(
                solved => {
                    created.settled = true
                    cts.dispose()
                    if (this.cacheGeneration === gen && this.latestSolve === created) {
                        if (solved.budgetExceededReason != null) {
                            this.budgetExceededCache = { key: cacheKey, reason: solved.budgetExceededReason }
                            this.latestSolve = null
                        } else if (solved.cursorMapTruncated) {
                            this.truncatedCacheKey = cacheKey
                            this.latestSolve = null
                        } else if (solved.hadResolverErrors) {
                            this.latestSolve = null
                        }
                    }
                    return solved
                },
                err => {
                    created.settled = true
                    cts.dispose()
                    if (this.latestSolve === created) {
                        this.latestSolve = null
                    }
                    throw err
                }
            )
            // Sink rejections on the shared promise so cancelling all waiters never triggers UnhandledPromiseRejection.
            void promise.catch(() => undefined)
            entry = Object.assign(created, { promise })
            this.latestSolve = entry
        }

        // Normalize legacy injected test entries without ref-count fields cleanly
        if (typeof entry.activeWaiters !== 'number' || Number.isNaN(entry.activeWaiters)) {
            entry.activeWaiters = 0
        }
        entry.activeWaiters += 1
        let released = false
        const releaseWaiter = (dueToCallerCancel: boolean): void => {
            if (released) return
            released = true
            entry.activeWaiters = Math.max(0, entry.activeWaiters - 1)
            if (dueToCallerCancel && entry.activeWaiters === 0 && !entry.settled) {
                entry.cancelled = true
                if (this.latestSolve === entry) {
                    this.latestSolve = null
                }
                entry.cts?.cancel()
            }
        }

        let cancelDisposable: { dispose: () => void } | undefined
        try {
            let solved: CachedWorkspaceFieldSolve
            if (callerToken != null) {
                const cancelPromise = new Promise<never>((_resolve, reject) => {
                    cancelDisposable = callerToken.onCancellationRequested(() => {
                        releaseWaiter(true)
                        reject(new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.'))
                    })
                })
                // Attach a no-op rejection sink so synchronous cancellation during subscription
                // never leaks an unhandled promise rejection before Promise.race attaches.
                cancelPromise.catch(() => undefined)
                if (callerToken.isCancellationRequested) {
                    releaseWaiter(true)
                    throw new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.')
                }
                solved = await Promise.race([entry.promise, cancelPromise])
            } else {
                solved = await entry.promise
            }
            if (solved.budgetExceededReason != null) {
                return { budgetExceededReason: solved.budgetExceededReason }
            }
            if (this.cacheGeneration === gen && !solved.hadResolverErrors && !solved.cursorMapTruncated) {
                return solved
            }
            return undefined
        } catch (err: unknown) {
            if (entry.invalidated && callerToken?.isCancellationRequested !== true) {
                return undefined
            }
            throw err
        } finally {
            cancelDisposable?.dispose()
            releaseWaiter(callerToken?.isCancellationRequested === true)
        }
    }

    async handleFieldPathUsagesWithStatusRequest (
        raw: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<FieldPathUsagesWithStatusResult> {
        const { target } = parseFieldPathUsagesParams(raw)
        const analysis = await this.runWithWorkspaceSnapshot(target, documentManager, options, findFieldPathUsages)
        return analysis.outcome === 'unsupported' ? analysis : FieldAnalysisResponseEncoder.usages(analysis)
    }

    async handleStructShapeWithStatusRequest (
        raw: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<StructShapeWithStatusResult> {
        const { target, maxDepth, siteMode } = parseStructShapeParams(raw)
        const analysis = await this.runWithWorkspaceSnapshot(
            target,
            documentManager,
            options,
            async context => await describeStructShape({ ...context, maxDepth, siteMode })
        )
        return analysis.outcome === 'unsupported' ? analysis : FieldAnalysisResponseEncoder.shape(analysis)
    }

    private async runWithWorkspaceSnapshot<T> (
        target: BoundPositionTarget,
        documentManager: TextDocuments<TextDocument>,
        options: BoundAnalysisOptions | undefined,
        execute: (ctx: FindFieldPathUsagesOptions) => Promise<T>
    ): Promise<T | UnsupportedFieldAnalysis> {
        return await this.deps.navigation.runBoundAnalysis(target, documentManager, options, async guard => {
            const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
            if (matlabConnection == null) {
                LifecycleNotificationHelper.notifyMatlabRequirement()
                throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
            }

            guard.beginSession()
            const config = await ConfigurationManager.getConfiguration()
            if (!config.indexWorkspace) {
                return makeUnsupportedResult(
                    'MATLAB workspace indexing (indexWorkspace) is disabled; cross-file field-path analysis requires workspace indexing.'
                )
            }

            const envInfo = await this.deps.renameEnvProvider.getEnvironmentInfo()
            const inheritNestedImports = envInfo != null ? envInfo.isR2019bOrLater : true
            const missingReleaseEnv = envInfo == null

            const { canonicalUri } = await guard.prepare()
            const targetKey = canonicalFileKey(canonicalUri)
            const timeoutMs = resolveWorkspaceIndexTimeoutMs(this.deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)
            const workspaceIndexer = this.deps.workspaceIndexer
            const pathSynchronizer = this.deps.pathSynchronizer

            const snapshotDeps = {
                workspaceIndexer,
                pathSynchronizer,
                pathResolver: this.deps.pathResolver,
                fileInfoIndex: this.deps.fileInfoIndex,
                documentManager
            }

            let wsState: WorkspaceIndexState
            try {
                wsState = await raceWithCancellation(
                    workspaceIndexer.ensureWorkspaceIndexed(timeoutMs),
                    options?.cancellationToken
                )
            } catch (err: unknown) {
                if (err instanceof ResponseError) throw err
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, msg)
            }
            guard.throwIfCancelled()

            if (wsState.state === 'failed') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    wsState.error ?? 'Workspace indexing failed.'
                )
            }
            if (wsState.state === 'idle') {
                return makeUnsupportedResult(
                    'Workspace indexing is disabled or unsupported by the client.'
                )
            }

            // Rebuild workspace roots per attempt so folder updates invalidating attempt 1 are reflected on retry
            const workspaceRoots = workspaceIndexer.getWorkspaceFolderUris()
            const workspaceRootPaths = workspaceRoots
                .map(u => tryGetNormalizedFsPath(u))
                .filter((p): p is string => p != null)
            const isUriInWorkspace = (targetUri: string): boolean => {
                if (workspaceRootPaths.length === 0) {
                    return this.deps.fileInfoIndex.getEntry(targetUri) != null
                }
                const fsPath = tryGetNormalizedFsPath(targetUri)
                if (fsPath == null) {
                    return false
                }
                return workspaceRootPaths.some(root => isPathWithinFolder(fsPath, root))
            }

            const { pathEpoch } = await guard.track()
            const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
                workspaceState: wsState,
                pathEpoch
            })

            guard.onValidate(() => {
                if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                    throw new ConsistencyInvalidatedError('Workspace files or MATLAB search path changed during field analysis.')
                }
            })

            const eligible = collectEligibleWorkspaceKeys(wsState, config, {
                documentManager,
                fileInfoIndex: this.deps.fileInfoIndex,
                workspaceIndexer
            })

            // A dependency can change while the workspace and the MATLAB path are prepared.
            for (const doc of documentManager.all()) {
                const docKey = canonicalFileKey(toCanonicalFileUri(doc.uri))
                if (!eligible.keysToIndex.has(docKey) && docKey !== targetKey) {
                    continue
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(docKey)
                if (entry?.lifecycleState !== 'open' || entry.indexedOpenVersion !== doc.version) {
                    throw new ConsistencyInvalidatedError('An open document changed during field analysis preparation.')
                }
            }

            const workspaceDiscoveryIncomplete = Boolean(eligible.discoveryError)
            const solveDeps = {
                fileInfoIndex: this.deps.fileInfoIndex,
                pathResolver: this.deps.pathResolver,
                externalMetadataProvider: this.deps.externalMetadataProvider,
                pathEpoch,
                isUriInWorkspace,
                inheritNestedImports
            }
            const cacheKey = this.computeSnapshotSolveKey(
                snapshot,
                eligible.keysToIndex,
                eligible.failedFiles,
                eligible.skippedFiles,
                workspaceRootPaths,
                inheritNestedImports,
                missingReleaseEnv,
                workspaceDiscoveryIncomplete
            )
            const solveResult = eligible.keysToIndex.has(targetKey)
                ? await this.getOrBuildWorkspaceSolve(cacheKey, {
                    eligibleKeys: eligible.keysToIndex,
                    failedFiles: eligible.failedFiles,
                    skippedFiles: eligible.skippedFiles,
                    workspaceDiscoveryIncomplete,
                    missingReleaseEnv,
                    deps: solveDeps
                }, options?.cancellationToken)
                : undefined

            guard.throwIfCancelled()
            if (solveResult?.budgetExceededReason != null) {
                return makeUnsupportedResult(
                    solveResult.budgetExceededReason,
                    eligible.failedFiles,
                    eligible.skippedFiles
                )
            }
            const cachedSolve = solveResult != null && 'graph' in solveResult ? solveResult : undefined
            if (cachedSolve == null && !isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                throw new ConsistencyInvalidatedError('Workspace files or MATLAB search path changed during field analysis.')
            }

            return await execute({
                targetUri: canonicalUri,
                position: target.position,
                eligibleKeys: eligible.keysToIndex,
                failedFiles: eligible.failedFiles,
                skippedFiles: eligible.skippedFiles,
                workspaceDiscoveryIncomplete,
                missingReleaseEnv,
                cachedSolve,
                cancellationToken: options?.cancellationToken,
                deps: solveDeps
            })
        })
    }
}

export default FieldPathProvider
