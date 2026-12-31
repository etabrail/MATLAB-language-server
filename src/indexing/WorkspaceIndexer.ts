// Copyright 2022 - 2026 The MathWorks, Inc.

import ReadLeases from '../lifecycle/ReadLeases'
import * as fs from 'fs/promises'
import * as path from 'path'
import {
    DidChangeWatchedFilesParams,
    FileChangeType,
    FileEvent,
    WorkspaceFoldersChangeEvent
} from 'vscode-languageserver'
import ClientCapabilitiesManager from '../lifecycle/ClientCapabilitiesManager'
import Logger from '../logging/Logger'
import ConfigurationManager, { Settings } from '../lifecycle/ConfigurationManager'
import Indexer, { computeRawByteSha256 } from './Indexer'
import FileInfoIndex from './FileInfoIndex'
import ClientConnection from '../ClientConnection'
import {
    ClassSiblingCoordinationOptions,
    CloseReindexEvent,
    OpenDocumentIndexedEvent
} from './DocumentIndexer'
import {
    canonicalFileKey,
    isPathWithinFolder,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import WorkspaceIgnoreMatcher from '../utils/WorkspaceIgnoreMatcher'
import * as FileNameUtils from '../utils/FileNameUtils'

export type WorkspaceIndexStatus = 'idle' | 'indexing' | 'complete' | 'partial' | 'failed'

export class WorkspaceIndexTimeoutError extends Error {}

export interface WorkspaceIndexStatusView {
    state: WorkspaceIndexStatus
    epoch: number
    mutationEpoch?: number
    error?: string
}

export interface WorkspaceIndexState extends WorkspaceIndexStatusView {
    eligibleFileKeys: Set<string>
    failedFiles: string[]
    skippedFiles: string[]
}

export type WorkspaceIndexDiagnosticState = Omit<WorkspaceIndexState, 'eligibleFileKeys'>

export interface ClassFolderErrorState {
    readonly status: 'ok' | 'indexing' | 'partial' | 'failed'
    readonly error?: string
}

interface StoredClassFolderError {
    readonly folderUri: string
    readonly status: 'partial' | 'failed'
    readonly error: string
    readonly discoveryErrors?: readonly string[]
}

const MAX_REINDEX_CONVERGENCE_PASSES = 5

interface BarrierCancellationToken {
    cancelled: boolean
    timedOut?: boolean
    reason?: string
    cancelledState?: WorkspaceIndexState
    readonly onCancel: Set<(reason: string) => void>
}

type ActiveSiblingTaskEntry =
    | {
        readonly kind: 'standalone'
        readonly promise: Promise<void>
    }
    | {
        readonly kind: 'joined'
        readonly promise: Promise<void>
        readonly coveringToken: BarrierCancellationToken
    }

/**
 * Coordinates workspace-wide MATLAB indexing behind a single-flight barrier that
 * integrates workspace folder changes, watched-file mutations, config changes,
 * tracked @Class sibling indexing, open-document status reconciliation, and
 * document close-to-disk transitions on one monotonic epoch.
 */
export interface DirCasingEntries {
    exact: Set<string>
    byLower: Map<string, string>
}

export async function resolveExactOnDiskPath (
    targetFsPath: string,
    workspaceRootFsPaths: readonly string[],
    dirEntryCasingCache: Map<string, DirCasingEntries>
): Promise<string | null> {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
        return targetFsPath
    }
    const lowerTarget = targetFsPath.toLowerCase()
    let baseDir = path.dirname(targetFsPath)
    let relSegments: string[] = [path.basename(targetFsPath)]
    for (const rootFs of workspaceRootFsPaths) {
        const lowerRoot = rootFs.toLowerCase()
        const rootPrefix = lowerRoot.endsWith(path.sep) ? lowerRoot : `${lowerRoot}${path.sep}`
        if (lowerTarget === lowerRoot) {
            return rootFs
        }
        if (lowerTarget.startsWith(rootPrefix)) {
            const rootParts = rootFs.split(path.sep).filter(s => s.length > 0)
            const targetParts = targetFsPath.split(path.sep).filter(s => s.length > 0)
            if (targetParts.length >= rootParts.length) {
                baseDir = rootFs
                relSegments = targetParts.slice(rootParts.length)
                break
            }
        }
    }
    let cur = baseDir
    for (const seg of relSegments) {
        const cacheKey = process.platform === 'win32' ? cur.toLowerCase() : cur
        let entries = dirEntryCasingCache.get(cacheKey)
        if (entries == null) {
            let names: string[]
            try {
                names = await fs.readdir(cur)
            } catch {
                return null
            }
            const exact = new Set<string>()
            const byLower = new Map<string, string>()
            for (const name of names) {
                exact.add(name)
                const lower = name.toLowerCase()
                if (!byLower.has(lower)) {
                    byLower.set(lower, name)
                }
            }
            entries = { exact, byLower }
            dirEntryCasingCache.set(cacheKey, entries)
        }
        const exactName = entries.exact.has(seg) ? seg : entries.byLower.get(seg.toLowerCase())
        if (exactName == null) {
            return null
        }
        cur = path.join(cur, exactName)
    }
    return cur
}

export default class WorkspaceIndexer {
    private isWorkspaceIndexingSupported = false
    private epoch = 0
    private mutationEpoch = 0
    private needsReindex = true
    private needsFullReparse = false
    private activeIndexPromise: Promise<WorkspaceIndexState> | null = null
    private activeBarrierToken: BarrierCancellationToken | null = null
    private cachedWorkspaceFolderUris: string[] = []
    private pendingMutations = new Set<Promise<void>>()
    private readonly activeSiblingFolderTasks = new Map<string, ActiveSiblingTaskEntry>()
    private readonly failedFilesByKey = new Map<string, string>()
    private readonly skippedFilesByKey = new Map<string, string>()
    private readonly eligibleFileKeys = new Set<string>()
    private readonly classFolderErrorsByKey = new Map<string, StoredClassFolderError>()
    private discoveryErrors: string[] = []
    private lastMutationError?: string
    private currentState: WorkspaceIndexStatus = 'idle'
    private currentError?: string

    constructor (
        private readonly indexer: Indexer,
        private readonly fileInfoIndex: FileInfoIndex
    ) {}

    /**
     * Sets up workspace change and configuration listeners, if supported.
     */
    setupCallbacks (): void {
        this.isWorkspaceIndexingSupported = ClientCapabilitiesManager.hasWorkspaceFolders()

        ConfigurationManager.addSettingCallback('indexWorkspace', (config) => {
            void this.handleConfigurationChanged(config)
        })
        ConfigurationManager.addSettingCallback('ignoredPaths', (config) => {
            void this.handleConfigurationChanged(config)
        })
        ConfigurationManager.addSettingCallback('ignoredPathsBaseUri', (config) => {
            void this.handleConfigurationChanged(config)
        })
        ConfigurationManager.addSettingCallback('maxFileSizeForAnalysis', (config) => {
            void this.handleConfigurationChanged(config)
        })

        if (!this.isWorkspaceIndexingSupported) {
            return
        }

        ClientConnection.getConnection().workspace.onDidChangeWorkspaceFolders((params: WorkspaceFoldersChangeEvent) => {
            void this.handleWorkspaceFoldersChanged(params)
        })
    }

    /**
     * Returns the monotonic mutation epoch, incremented synchronously upon every
     * accepted filesystem, workspace-folder, configuration, or lifecycle mutation
     * before any async await.
     */
    getMutationEpoch (): number {
        return this.mutationEpoch
    }

    /**
     * Returns a snapshot of the configured workspace folder URIs known to WorkspaceIndexer.
     */
    getWorkspaceFolderUris (): readonly string[] {
        return [...this.cachedWorkspaceFolderUris]
    }

    /**
     * Awaits all currently tracked pending mutations (watched files, close-to-disk
     * re-indexing, sibling tasks, folder/config changes).
     */
    async awaitPendingMutations (): Promise<void> {
        await this.drainPendingMutations()
    }

    protected async lstatPath (fsPath: string): Promise<Awaited<ReturnType<typeof fs.lstat>>> {
        return await fs.lstat(fsPath)
    }

    /**
     * Reconciles a set of mutated URIs directly against current disk state so that
     * deleted files/directories are evicted and modified/created closed `.m` files
     * are re-indexed even if a client watcher notification was delayed or omitted.
     */
    async syncChangedUrisFromDisk (changedUris: readonly string[]): Promise<void> {
        if (changedUris.length === 0) {
            return
        }
        await this.drainPendingMutations()

        const events: FileEvent[] = []
        const seenKeys = new Set<string>()
        const config = await ConfigurationManager.getConfiguration()
        const ignoreMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: config.ignoredPaths,
            ignoredPathsBaseUri: config.ignoredPathsBaseUri,
            workspaceFolderUris: this.cachedWorkspaceFolderUris
        })
        const workspaceRootKeys = new Set<string>(
            this.cachedWorkspaceFolderUris.map(folderUri => canonicalFileKey(toCanonicalFileUri(folderUri)))
        )
        const workspaceRootFsPaths = this.cachedWorkspaceFolderUris
            .map(folderUri => tryGetNormalizedFsPath(toCanonicalFileUri(folderUri)))
            .filter((p): p is string => p != null)
            .sort((a, b) => b.length - a.length)
        const dirEntryCasingCache = new Map<string, DirCasingEntries>()
        const changedFolderKeys = changedUris.map(rawUri => prepareCanonicalFolderKey(toCanonicalFileUri(rawUri)))
        const getChangedDescendants = this.fileInfoIndex.createFolderEntryLookup(changedFolderKeys, false)

        try {
            for (let changedIndex = 0; changedIndex < changedUris.length; changedIndex++) {
                const rawUri = changedUris[changedIndex]
                let canonicalUri = toCanonicalFileUri(rawUri)
                let canonicalKey = canonicalFileKey(canonicalUri)
                if (seenKeys.has(canonicalKey)) {
                    continue
                }
                seenKeys.add(canonicalKey)
                const canonicalFolderKey = changedFolderKeys[changedIndex]

                let fsPath = tryGetNormalizedFsPath(canonicalUri)
                if (fsPath == null) {
                    throw new Error(`Cannot reconcile non-file or invalid URI "${rawUri}" against disk.`)
                }

                const enqueueFormerDeletions = (includeExact: boolean): void => {
                    for (const tracked of getChangedDescendants(canonicalFolderKey)) {
                        events.push({ uri: tracked.uri, type: FileChangeType.Deleted })
                    }
                    if (
                        includeExact &&
                        (this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey) != null || this.eligibleFileKeys.has(canonicalKey))
                    ) {
                        events.push({ uri: canonicalUri, type: FileChangeType.Deleted })
                    }
                }

                const isWorkspaceRoot = workspaceRootKeys.has(canonicalKey)
                let stat: Awaited<ReturnType<typeof fs.stat>> | null = null
                let caseRenamedActualUri: string | null = null
                try {
                    const lstat = await this.lstatPath(fsPath)
                    if (lstat.isSymbolicLink()) {
                        if (!isWorkspaceRoot) {
                            enqueueFormerDeletions(true)
                            throw new Error(`Refusing to follow symbolic link "${fsPath}" during disk reconciliation.`)
                        }
                        stat = await fs.stat(fsPath)
                    } else {
                        stat = lstat
                        if (!isWorkspaceRoot && (process.platform === 'win32' || process.platform === 'darwin')) {
                            const exactFsPath = await resolveExactOnDiskPath(fsPath, workspaceRootFsPaths, dirEntryCasingCache)
                            if (exactFsPath == null) {
                                stat = null
                            } else if (exactFsPath !== fsPath) {
                                const exactUri = toCanonicalFileUri(exactFsPath)
                                if (process.platform === 'darwin') {
                                    // On case-insensitive APFS with case-sensitive canonical keys, the old casing is gone.
                                    stat = null
                                } else {
                                    // On Windows, switch reconciliation to the true on-disk casing so stale Deleted-first
                                    // URIs cannot re-index under pre-rename casing.
                                    caseRenamedActualUri = exactUri
                                    fsPath = exactFsPath
                                    canonicalUri = exactUri
                                    canonicalKey = canonicalFileKey(exactUri)
                                }
                            }
                        }
                    }
                } catch (err: unknown) {
                    const code = (err as NodeJS.ErrnoException)?.code
                    if (code === 'ENOENT' || code === 'ENOTDIR') {
                        stat = null
                    } else if (err instanceof Error && err.message.startsWith('Refusing to follow symbolic link')) {
                        throw err
                    } else {
                        throw new Error(`Failed to inspect "${fsPath}" during disk reconciliation: ${String(err)}`)
                    }
                }

                if (stat == null) {
                    const hasTrackedEntry = this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey) != null ||
                    this.eligibleFileKeys.has(canonicalKey) ||
                    getChangedDescendants(canonicalFolderKey).length > 0
                    if (hasTrackedEntry) {
                        events.push({ uri: canonicalUri, type: FileChangeType.Deleted })
                    }
                    continue
                }

                if (stat.isDirectory()) {
                // File-to-directory replacement (e.g. `foo.m` replaced by `foo.m/`): explicitly
                // evict any exact former file entry or eligibility key before reconciling children.
                    if (this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey) != null || this.eligibleFileKeys.has(canonicalKey)) {
                        events.push({ uri: canonicalUri, type: FileChangeType.Deleted })
                    }
                    const discovered = await this.indexer.discoverMFiles(
                        [canonicalUri],
                        ignoreMatcher,
                        { rejectRootSymlinks: !isWorkspaceRoot }
                    )
                    if (discovered.errors.length > 0 || (discovered.skippedSymlinks?.length ?? 0) > 0) {
                        const firstErr = discovered.errors[0] ?? discovered.skippedSymlinks?.[0] ?? 'Directory discovery failed'
                        throw new Error(`Failed to reconcile directory "${canonicalUri}": ${firstErr}`)
                    }
                    const discoveredKeys = new Set<string>()
                    for (const file of discovered.files) {
                        discoveredKeys.add(file.canonicalKey)
                        const entry = this.fileInfoIndex.getEntryByCanonicalKey(file.canonicalKey)
                        const isEligible = this.isUriEligibleForWorkspace(file.uri, config, ignoreMatcher)
                        if (entry?.lifecycleState === 'open') {
                            if (isEligible && !this.eligibleFileKeys.has(file.canonicalKey)) {
                                this.eligibleFileKeys.add(file.canonicalKey)
                            }
                            continue
                        }
                        let diskHash: string | null = null
                        try {
                            diskHash = computeRawByteSha256(await fs.readFile(file.fsPath))
                        } catch (err: unknown) {
                            const code = (err as NodeJS.ErrnoException)?.code
                            if (code === 'ENOENT' || code === 'ENOTDIR') {
                                if (entry != null || this.eligibleFileKeys.has(file.canonicalKey)) {
                                    events.push({ uri: file.uri, type: FileChangeType.Deleted })
                                }
                                continue
                            }
                            throw new Error(`Failed to read "${file.fsPath}" during disk reconciliation: ${String(err)}`)
                        }
                        if (entry != null && entry.uri !== file.uri) {
                            events.push({ uri: entry.uri, type: FileChangeType.Deleted })
                        }
                        if (
                            entry == null ||
                        entry.status !== 'ok' ||
                        entry.uri !== file.uri ||
                        entry.rawByteSha256 !== diskHash ||
                        (isEligible && !this.eligibleFileKeys.has(file.canonicalKey))
                        ) {
                            events.push({ uri: file.uri, type: FileChangeType.Changed })
                        }
                    }
                    // Reconcile tracked descendants that no longer exist on disk under this directory
                    for (const tracked of getChangedDescendants(canonicalFolderKey)) {
                        if (tracked.lifecycleState !== 'open' && !discoveredKeys.has(tracked.canonicalKey)) {
                            events.push({ uri: tracked.uri, type: FileChangeType.Deleted })
                        }
                    }
                    continue
                }

                // Non-directory path on disk (regular file or non-regular filesystem entry):
                // First evict ANY former tracked descendants if this path used to be an indexed directory
                // (e.g. `pkg/` replaced by regular file `pkg` or `pkg.m/` replaced by file `pkg.m`).
                enqueueFormerDeletions(false)

                if (!stat.isFile()) {
                    if (this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey) != null || this.eligibleFileKeys.has(canonicalKey)) {
                        events.push({ uri: canonicalUri, type: FileChangeType.Deleted })
                    }
                    throw new Error(`Unexpected non-regular filesystem entry "${fsPath}" during disk reconciliation.`)
                }

                if (!FileNameUtils.isMFile(canonicalUri)) {
                    if (this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey) != null || this.eligibleFileKeys.has(canonicalKey)) {
                        events.push({ uri: canonicalUri, type: FileChangeType.Deleted })
                    }
                    continue
                }

                const entry = this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
                const isEligible = this.isUriEligibleForWorkspace(canonicalUri, config, ignoreMatcher)
                if (entry?.lifecycleState === 'open') {
                    if (isEligible && !this.eligibleFileKeys.has(canonicalKey)) {
                        this.eligibleFileKeys.add(canonicalKey)
                    }
                    continue
                }
                let diskHash: string | null = null
                try {
                    diskHash = computeRawByteSha256(await fs.readFile(fsPath))
                } catch (err: unknown) {
                    const code = (err as NodeJS.ErrnoException)?.code
                    if (code === 'ENOENT' || code === 'ENOTDIR') {
                        if (entry != null || this.eligibleFileKeys.has(canonicalKey)) {
                            events.push({ uri: canonicalUri, type: FileChangeType.Deleted })
                        }
                        continue
                    }
                    throw new Error(`Failed to read "${fsPath}" during disk reconciliation: ${String(err)}`)
                }
                const uriCasingChanged = entry != null && entry.uri !== canonicalUri
                if (uriCasingChanged) {
                    events.push({ uri: entry.uri, type: FileChangeType.Deleted })
                }
                if (
                    entry == null ||
                entry.status !== 'ok' ||
                uriCasingChanged ||
                caseRenamedActualUri != null ||
                entry.rawByteSha256 !== diskHash ||
                (isEligible && !this.eligibleFileKeys.has(canonicalKey))
                ) {
                    events.push({ uri: canonicalUri, type: FileChangeType.Changed })
                }
            }
        } finally {
            // Always flush accumulated deletion/change events BEFORE propagating any error
            // (e.g. non-regular FIFO/device rejection after a former directory was replaced)
            // so stale descendants are never left cached in the index.
            if (events.length > 0) {
                await this.handleDidChangeWatchedFiles({ changes: events })
            }
        }
    }

    private advanceMutationEpoch (): void {
        ReadLeases.revoke()
        this.mutationEpoch++
    }

    canLease (workspace: boolean): boolean {
        return this.activeIndexPromise == null && this.pendingMutations.size === 0 &&
            this.activeSiblingFolderTasks.size === 0 && (!workspace ||
                (this.currentState === 'complete' && !this.needsReindex && !this.needsFullReparse))
    }

    /** Returns freshness and terminal-state fields without copying discovery inventories. */
    getStatus (): WorkspaceIndexStatusView {
        return {
            state: this.currentState,
            epoch: this.epoch,
            mutationEpoch: this.mutationEpoch,
            error: this.currentError
        }
    }

    /** Returns status and diagnostics without copying the workspace-wide eligible-file set. */
    getDiagnosticState (): WorkspaceIndexDiagnosticState {
        return {
            ...this.getStatus(),
            failedFiles: Array.from(this.failedFilesByKey.values()).sort(),
            skippedFiles: Array.from(this.skippedFilesByKey.values()).sort()
        }
    }

    /**
     * Returns an immutable snapshot of the current workspace index state.
     */
    getState (): WorkspaceIndexState {
        return {
            ...this.getDiagnosticState(),
            eligibleFileKeys: new Set(this.eligibleFileKeys)
        }
    }

    /**
     * Checks whether a file URI is an eligible `.m` file inside the current workspace
     * folders and not excluded by workspace ignore rules.
     */
    isUriEligibleForWorkspace (uri: string, config: Settings, ignoreMatcher?: WorkspaceIgnoreMatcher): boolean {
        if (!FileNameUtils.isMFile(uri) || this.cachedWorkspaceFolderUris.length === 0) {
            return false
        }
        const canonicalUri = toCanonicalFileUri(uri)
        const isInWorkspace = this.cachedWorkspaceFolderUris.some(folderUri =>
            isPathWithinFolder(canonicalUri, folderUri)
        )
        if (!isInWorkspace) {
            return false
        }
        const matcher = ignoreMatcher ?? new WorkspaceIgnoreMatcher({
            ignoredPaths: config.ignoredPaths,
            ignoredPathsBaseUri: config.ignoredPathsBaseUri,
            workspaceFolderUris: this.cachedWorkspaceFolderUris
        })
        return !matcher.isFileIgnored(canonicalUri)
    }

    /**
     * Reports whether indexing/discovery for `classDefFolder` (or its covering workspace
     * index run) is currently in progress, encountered a non-file discovery error, or
     * encountered a fatal indexing failure.
     */
    getClassFolderErrorState (classDefFolder: string): ClassFolderErrorState {
        const folderKey = canonicalFileKey(classDefFolder)
        const coveredByWorkspace = this.cachedWorkspaceFolderUris.length === 0 ||
            this.cachedWorkspaceFolderUris.some(root => isPathWithinFolder(classDefFolder, root))

        if (
            this.activeSiblingFolderTasks.has(folderKey) ||
            (coveredByWorkspace && this.currentState === 'indexing')
        ) {
            return {
                status: 'indexing',
                error: `Indexing is still in progress for ${classDefFolder}.`
            }
        }

        const direct = this.classFolderErrorsByKey.get(folderKey)
        if (direct != null) {
            return { status: direct.status, error: direct.error }
        }

        if (coveredByWorkspace) {
            if (this.currentState === 'failed') {
                return {
                    status: 'failed',
                    error: this.currentError ?? 'Workspace indexing failed.'
                }
            }
            if (this.discoveryErrors.length > 0) {
                return {
                    status: 'partial',
                    error: this.discoveryErrors.join('; ')
                }
            }
            if (this.currentState === 'partial' && this.currentError != null && this.currentError.length > 0) {
                return {
                    status: 'partial',
                    error: this.currentError
                }
            }
        }

        return { status: 'ok' }
    }

    /**
     * Awaits any in-flight `@Class` sibling indexing task, pending workspace mutation, or
     * covering workspace indexing run for `classDefFolder` without triggering a full workspace
     * index when workspace indexing is disabled/idle.
     */
    async ensureClassFolderReady (classDefFolder: string, timeoutMs?: number): Promise<void> {
        const folderKey = canonicalFileKey(classDefFolder)

        for (let pass = 0; pass < MAX_REINDEX_CONVERGENCE_PASSES; pass++) {
            const activeSibling = this.activeSiblingFolderTasks.get(folderKey)
            if (activeSibling != null) {
                await activeSibling.promise
                continue
            }

            const coveredByWorkspace = this.cachedWorkspaceFolderUris.length === 0 ||
                this.cachedWorkspaceFolderUris.some(root => isPathWithinFolder(classDefFolder, root))
            if (coveredByWorkspace && this.currentState === 'indexing' && this.activeIndexPromise != null) {
                await this.ensureWorkspaceIndexed(timeoutMs)
                continue
            }

            if (this.pendingMutations.size > 0) {
                await this.drainPendingMutations()
                continue
            }

            return
        }

        const stillActiveSibling = this.activeSiblingFolderTasks.has(folderKey)
        const coveredByWorkspace = this.cachedWorkspaceFolderUris.length === 0 ||
            this.cachedWorkspaceFolderUris.some(root => isPathWithinFolder(classDefFolder, root))
        if (
            stillActiveSibling ||
            this.pendingMutations.size > 0 ||
            (coveredByWorkspace && this.currentState === 'indexing')
        ) {
            throw new Error(`Class folder indexing for ${classDefFolder} did not settle due to continuous mutations.`)
        }
    }

    /**
     * Resets workspace index state when MATLAB disconnects so reconnect triggers a clean index.
     */
    handleMatlabDisconnected (): void {
        this.epoch++
        this.advanceMutationEpoch()
        this.needsReindex = true
        this.needsFullReparse = true
        this.lastMutationError = undefined
        this.discoveryErrors = []
        this.classFolderErrorsByKey.clear()
        this.currentState = 'idle'
        this.currentError = undefined
        const activeToken = this.activeBarrierToken
        if (activeToken != null && !activeToken.cancelled) {
            activeToken.cancelled = true
            activeToken.reason = 'MATLAB disconnected.'
            activeToken.cancelledState = this.getState()
            for (const listener of Array.from(activeToken.onCancel)) {
                listener(activeToken.reason)
            }
            activeToken.onCancel.clear()
        }
        this.activeBarrierToken = null
        this.activeIndexPromise = null
        this.pendingMutations = new Set()
        this.activeSiblingFolderTasks.clear()
    }

    /**
     * Initiates workspace indexing via the single-flight barrier.
     */
    async indexWorkspace (): Promise<WorkspaceIndexState> {
        return await this.ensureWorkspaceIndexed()
    }

    /**
     * Single-flight barrier guaranteeing workspace indexing and all pending
     * watched-file / folder / @Class-sibling / close-to-disk mutations have settled
     * and open-document statuses are reconciled before returning.
     *
     * If timeoutMs expires, the active run epoch is superseded/cancelled so late
     * responses cannot commit, and the barrier transitions to failed (retryable).
     */
    async ensureWorkspaceIndexed (timeoutMs?: number): Promise<WorkspaceIndexState> {
        let promise: Promise<WorkspaceIndexState>
        let barrierToken: BarrierCancellationToken

        if (this.activeIndexPromise != null && this.activeBarrierToken != null) {
            promise = this.activeIndexPromise
            barrierToken = this.activeBarrierToken
        } else if (
            this.lastMutationError != null ||
            this.needsReindex ||
            this.currentState === 'idle' ||
            this.currentState === 'failed' ||
            this.pendingMutations.size > 0
        ) {
            // Create and store the single-flight promise and cancellation token synchronously BEFORE any await.
            barrierToken = { cancelled: false, onCancel: new Set() }
            ReadLeases.revoke()
            this.activeBarrierToken = barrierToken
            promise = this.runSingleFlightEnsure(barrierToken)
            this.activeIndexPromise = promise
        } else {
            // Fast path: reconcile authoritative open-document statuses before returning
            this.reconcileEligibleOpenEntries()
            return this.getState()
        }

        if (timeoutMs == null || timeoutMs <= 0) {
            if (barrierToken.cancelled) {
                return barrierToken.cancelledState ?? this.getState()
            }
            let onCancelListener: ((reason: string) => void) | undefined
            try {
                return await Promise.race([
                    promise,
                    new Promise<WorkspaceIndexState>(resolve => {
                        onCancelListener = () => {
                            resolve(barrierToken.cancelledState ?? this.getState())
                        }
                        barrierToken.onCancel.add(onCancelListener)
                    })
                ])
            } finally {
                if (onCancelListener != null) {
                    barrierToken.onCancel.delete(onCancelListener)
                }
            }
        }

        let timer: NodeJS.Timeout | undefined
        let onCancelListener: ((reason: string) => void) | undefined
        try {
            const state = await Promise.race([
                promise,
                new Promise<WorkspaceIndexState>((_resolve, reject) => {
                    onCancelListener = (reason: string) => {
                        if (barrierToken.timedOut === true) {
                            reject(new WorkspaceIndexTimeoutError(reason))
                        } else {
                            reject(new Error(reason))
                        }
                    }
                    barrierToken.onCancel.add(onCancelListener)
                    timer = setTimeout(() => {
                        if (!barrierToken.cancelled) {
                            const msg = `Workspace indexing timed out after ${timeoutMs}ms`
                            barrierToken.cancelled = true
                            barrierToken.timedOut = true
                            barrierToken.reason = msg
                            this.epoch++
                            this.needsReindex = true
                            this.currentState = 'failed'
                            this.currentError = msg
                            barrierToken.cancelledState = this.getState()
                            if (this.activeIndexPromise === promise) {
                                this.activeIndexPromise = null
                                this.activeBarrierToken = null
                            }
                            for (const listener of Array.from(barrierToken.onCancel)) {
                                listener(msg)
                            }
                            barrierToken.onCancel.clear()
                        }
                        if (barrierToken.timedOut === true) {
                            reject(new WorkspaceIndexTimeoutError(barrierToken.reason ?? `Workspace indexing timed out after ${timeoutMs}ms`))
                        } else {
                            reject(new Error(barrierToken.reason ?? 'Workspace indexing cancelled.'))
                        }
                    }, timeoutMs)
                })
            ])
            // A shorter deadline or disconnect can cancel the shared run before this caller's timer fires.
            if (barrierToken.cancelled) {
                if (barrierToken.timedOut === true) {
                    throw new WorkspaceIndexTimeoutError(barrierToken.reason)
                }
                throw new Error(barrierToken.reason ?? 'Workspace indexing cancelled.')
            }
            return state
        } finally {
            if (onCancelListener != null) {
                barrierToken.onCancel.delete(onCancelListener)
            }
            if (timer != null) {
                clearTimeout(timer)
            }
        }
    }

    /**
     * Handles LSP workspace/didChangeWatchedFiles events, invalidating closed-file
     * generations immediately (even mid-run), filtering with the shared ignore matcher,
     * and joining mutations into the barrier.
     */
    handleDidChangeWatchedFiles (params: DidChangeWatchedFilesParams): Promise<void> {
        const mutation = this.applyWatchedFilesMutation(params)
        return this.trackPendingMutation(mutation)
    }

    /**
     * Tracks and serializes @Class sibling-folder indexing inside the workspace barrier
     * so open-document flushes and workspace queries never observe half-built aggregates.
     *
     * Invariants:
     * - Nothing inside pendingMutations (e.g. close-to-disk reindexing) may ever depend on
     *   activeIndexPromise; when insidePendingMutation is true, we always start or join a
     *   standalone tracked sibling task so sibling indexing still completes even if a
     *   covering barrier exits idle or failed.
     * - When joining a current covering run from outside pendingMutations, the returned waiter
     *   is untracked, bound to that covering run's BarrierCancellationToken (evicted and rejected
     *   immediately on supersession/timeout), and accepts only 'complete' or 'partial'.
     * - Standalone tracked sibling tasks never switch to awaiting activeIndexPromise on retries.
     */
    indexClassFolderSiblings (
        classDefFolder: string,
        options?: ClassSiblingCoordinationOptions
    ): Promise<void> {
        const folderKey = canonicalFileKey(classDefFolder)
        const folderInWorkspace = this.cachedWorkspaceFolderUris.some(root =>
            isPathWithinFolder(classDefFolder, root)
        )

        if (options?.insidePendingMutation === true || options?.doNotJoinActiveWorkspaceScan === true) {
            const existing = this.activeSiblingFolderTasks.get(folderKey)
            if (existing != null && existing.kind === 'standalone') {
                return existing.promise
            }
            return this.startStandaloneSiblingTask(folderKey, classDefFolder)
        }

        const existing = this.activeSiblingFolderTasks.get(folderKey)
        if (existing != null) {
            if (existing.kind === 'standalone') {
                return existing.promise
            }
            if (existing.coveringToken === this.activeBarrierToken && !existing.coveringToken.cancelled) {
                return existing.promise
            }
            // Evict obsolete joined entry whose covering run was superseded
            this.activeSiblingFolderTasks.delete(folderKey)
        }

        // Check for a current covering active run BEFORE calling trackPendingMutation to avoid
        // a circular wait between activeIndexPromise -> drainPendingMutations -> siblingTask.
        if (
            this.currentState === 'indexing' &&
            folderInWorkspace &&
            this.activeIndexPromise != null &&
            this.activeBarrierToken != null &&
            !this.activeBarrierToken.cancelled
        ) {
            const coveringPromise = this.activeIndexPromise
            const coveringToken = this.activeBarrierToken

            const joinedWaiter = new Promise<void>((resolve, reject) => {
                let settled = false
                const cleanup = (): void => {
                    coveringToken.onCancel.delete(onCoveringCancelled)
                    if (this.activeSiblingFolderTasks.get(folderKey)?.promise === joinedWaiter) {
                        this.activeSiblingFolderTasks.delete(folderKey)
                    }
                }
                const onCoveringCancelled = (reason: string): void => {
                    if (settled) {
                        return
                    }
                    settled = true
                    cleanup()
                    reject(new Error(reason))
                }
                coveringToken.onCancel.add(onCoveringCancelled)

                void coveringPromise.then(state => {
                    if (settled) {
                        return
                    }
                    settled = true
                    cleanup()
                    if (coveringToken.cancelled) {
                        reject(new Error(coveringToken.reason ?? `Covering workspace index run was cancelled for ${classDefFolder}`))
                        return
                    }
                    if (state.state === 'complete' || state.state === 'partial') {
                        resolve()
                        return
                    }
                    reject(new Error(state.error ?? `Covering workspace index run ended in state '${state.state}' for ${classDefFolder}`))
                }, err => {
                    if (settled) {
                        return
                    }
                    settled = true
                    cleanup()
                    reject(err instanceof Error ? err : new Error(String(err)))
                })
            })

            const entry: ActiveSiblingTaskEntry = {
                kind: 'joined',
                promise: joinedWaiter,
                coveringToken
            }
            ReadLeases.revoke()
            this.activeSiblingFolderTasks.set(folderKey, entry)
            return joinedWaiter
        }

        return this.startStandaloneSiblingTask(folderKey, classDefFolder)
    }

    private startStandaloneSiblingTask (folderKey: string, classDefFolder: string): Promise<void> {
        // Advance mutationEpoch synchronously upon accepting standalone sibling work
        // so concurrent snapshots observe the in-flight rebuild before any await.
        this.advanceMutationEpoch()
        const mutationSet = this.pendingMutations
        // Standalone tracked sibling task: NEVER switches to awaiting activeIndexPromise on retries!
        const runTask = (async () => {
            for (let pass = 0; pass < MAX_REINDEX_CONVERGENCE_PASSES; pass++) {
                if (this.pendingMutations !== mutationSet) {
                    return
                }
                const isFolderInWorkspace = this.cachedWorkspaceFolderUris.some(root =>
                    isPathWithinFolder(classDefFolder, root)
                )

                const siblingEpoch = this.epoch
                const result = await this.indexer.indexFolders([classDefFolder], {
                    isRunActive: () => this.pendingMutations === mutationSet && this.epoch === siblingEpoch
                })

                if (this.pendingMutations !== mutationSet) {
                    return
                }

                if (result.status === 'cancelled' || this.epoch !== siblingEpoch) {
                    // Retry against the newer stable epoch instead of returning silent success
                    continue
                }

                if (result.status === 'failed') {
                    const errMsg = result.fatalError ?? `Failed indexing @Class folder ${classDefFolder}`
                    this.classFolderErrorsByKey.set(folderKey, {
                        folderUri: toCanonicalFileUri(classDefFolder),
                        status: 'failed',
                        error: errMsg
                    })
                    throw new Error(errMsg)
                }

                if (result.discoveryErrors.length > 0) {
                    this.classFolderErrorsByKey.set(folderKey, {
                        folderUri: toCanonicalFileUri(classDefFolder),
                        status: 'partial',
                        error: result.discoveryErrors.join('; '),
                        discoveryErrors: [...result.discoveryErrors]
                    })
                    for (const errMsg of result.discoveryErrors) {
                        if (!this.discoveryErrors.includes(errMsg)) {
                            this.discoveryErrors.push(errMsg)
                        }
                    }
                } else {
                    const prevErr = this.classFolderErrorsByKey.get(folderKey)
                    this.classFolderErrorsByKey.delete(folderKey)
                    const prevDiscovery = prevErr?.discoveryErrors
                    if (prevDiscovery != null) {
                        this.discoveryErrors = this.discoveryErrors.filter(e => !prevDiscovery.includes(e))
                    }
                }

                if (isFolderInWorkspace && (this.currentState === 'complete' || this.currentState === 'partial')) {
                    for (const key of result.discoveredFileKeys) {
                        this.eligibleFileKeys.add(key)
                        this.failedFilesByKey.delete(key)
                        this.skippedFilesByKey.delete(key)
                    }
                    for (const uri of result.failedFiles) {
                        this.failedFilesByKey.set(canonicalFileKey(uri), toCanonicalFileUri(uri))
                    }
                    for (const uri of result.skippedFiles) {
                        this.skippedFilesByKey.set(canonicalFileKey(uri), toCanonicalFileUri(uri))
                    }
                    this.reconcileEligibleOpenEntries()
                    this.recomputeSettledStatus()
                } else if (result.discoveryErrors.length > 0 && this.currentState === 'complete') {
                    this.recomputeSettledStatus()
                }

                this.epoch++
                this.advanceMutationEpoch()
                return
            }

            if (this.pendingMutations !== mutationSet) {
                return
            }

            const convMsg = `@Class sibling indexing for ${classDefFolder} did not converge due to continuous mutations.`
            this.classFolderErrorsByKey.set(folderKey, {
                folderUri: toCanonicalFileUri(classDefFolder),
                status: 'failed',
                error: convMsg
            })
            this.needsReindex = true
            throw new Error(convMsg)
        })()

        const tracked = this.trackPendingMutation(runTask)
        const entry: ActiveSiblingTaskEntry = {
            kind: 'standalone',
            promise: tracked
        }
        ReadLeases.revoke()
        this.activeSiblingFolderTasks.set(folderKey, entry)
        const cleanup = (): void => {
            if (this.activeSiblingFolderTasks.get(folderKey) === entry) {
                this.activeSiblingFolderTasks.delete(folderKey)
            }
        }
        void tracked.then(cleanup, cleanup)
        return tracked
    }

    /**
     * Reconciles workspace completeness when an open document finishes indexing.
     */
    handleOpenDocumentIndexed (event: OpenDocumentIndexedEvent): void {
        if (!this.eligibleFileKeys.has(event.canonicalKey)) {
            return
        }
        this.advanceMutationEpoch()
        this.reconcileSingleEntry(event.canonicalKey)
        this.reconcileEligibleOpenEntries()
    }

    /**
     * Joins a document close-to-disk re-index transition into the workspace barrier
     * so ensureWorkspaceIndexed awaits close transitions and tracks failed/skipped status.
     */
    trackCloseReindex (event: CloseReindexEvent): void {
        this.advanceMutationEpoch()
        const mutation = (async () => {
            const result = await event.promise
            // Ignore stale close writes so an older close-read cannot corrupt a reopened document,
            // EXCEPT if a previously unsaved file was saved, closed, and immediately reopened before
            // the close-read settled: verify regular-file disk existence & eligibility and admit it!
            if (result.status === 'stale') {
                if (!this.eligibleFileKeys.has(event.canonicalKey)) {
                    const openEntry = this.fileInfoIndex.getEntryByCanonicalKey(event.canonicalKey)
                    const fsPath = tryGetNormalizedFsPath(event.uri)
                    if (openEntry?.lifecycleState === 'open' && fsPath != null) {
                        const config = await ConfigurationManager.getConfiguration()
                        if (this.isUriEligibleForWorkspace(event.uri, config)) {
                            try {
                                const lstat = await fs.lstat(fsPath)
                                if (lstat.isFile() && !lstat.isSymbolicLink()) {
                                    this.eligibleFileKeys.add(event.canonicalKey)
                                    this.reconcileSingleEntry(event.canonicalKey)
                                    if (this.currentState === 'complete' || this.currentState === 'partial') {
                                        this.recomputeSettledStatus()
                                    }
                                    this.epoch++
                                    this.advanceMutationEpoch()
                                }
                            } catch {
                                // Not an existing regular file on disk; remain excluded from eligibleFileKeys
                            }
                        }
                    }
                }
                return
            }

            if (!this.eligibleFileKeys.has(event.canonicalKey)) {
                if (result.status === 'deleted') {
                    return
                }
                const config = await ConfigurationManager.getConfiguration()
                if (!this.isUriEligibleForWorkspace(event.uri, config)) {
                    return
                }
                this.eligibleFileKeys.add(event.canonicalKey)
            }

            if (result.status === 'deleted') {
                this.eligibleFileKeys.delete(event.canonicalKey)
                this.failedFilesByKey.delete(event.canonicalKey)
                this.skippedFilesByKey.delete(event.canonicalKey)
            } else if (result.status === 'ok') {
                this.failedFilesByKey.delete(event.canonicalKey)
                this.skippedFilesByKey.delete(event.canonicalKey)
            } else if (result.status === 'skippedSizeLimit') {
                this.failedFilesByKey.delete(event.canonicalKey)
                this.skippedFilesByKey.set(event.canonicalKey, toCanonicalFileUri(event.uri))
            } else if (result.status === 'error') {
                this.skippedFilesByKey.delete(event.canonicalKey)
                this.failedFilesByKey.set(event.canonicalKey, toCanonicalFileUri(event.uri))
            } else if (result.status === 'unavailable') {
                this.skippedFilesByKey.delete(event.canonicalKey)
                this.failedFilesByKey.set(event.canonicalKey, toCanonicalFileUri(event.uri))
                this.needsReindex = true
            }

            this.reconcileEligibleOpenEntries()
            if (this.currentState === 'complete' || this.currentState === 'partial') {
                this.recomputeSettledStatus()
            }
            this.epoch++
            this.advanceMutationEpoch()
        })()

        void this.trackPendingMutation(mutation)
    }

    /**
     * Handles runtime configuration changes to indexWorkspace or ignoredPaths.
     */
    handleConfigurationChanged (config: Settings): Promise<void> {
        this.advanceMutationEpoch()
        const mutation = (async () => {
            this.epoch++
            if (!config.indexWorkspace) {
                for (const folderUri of this.cachedWorkspaceFolderUris) {
                    this.fileInfoIndex.clearFolder(folderUri, { preserveOpen: true })
                }
                this.eligibleFileKeys.clear()
                this.failedFilesByKey.clear()
                this.skippedFilesByKey.clear()
                for (const [fKey, fErr] of Array.from(this.classFolderErrorsByKey.entries())) {
                    if (this.cachedWorkspaceFolderUris.some(root => isPathWithinFolder(fErr.folderUri, root))) {
                        this.classFolderErrorsByKey.delete(fKey)
                    }
                }
                this.discoveryErrors = []
                this.lastMutationError = undefined
                this.currentState = 'idle'
                this.currentError = undefined
                this.needsReindex = true
                return
            }

            // Evict any currently cached closed files that are now ignored by updated rules
            const matcher = new WorkspaceIgnoreMatcher({
                ignoredPaths: config.ignoredPaths,
                ignoredPathsBaseUri: config.ignoredPathsBaseUri,
                workspaceFolderUris: this.cachedWorkspaceFolderUris
            })
            for (const entry of Array.from(this.fileInfoIndex.getAllEntries())) {
                if (entry.lifecycleState === 'open') {
                    continue
                }
                if (matcher.isFileIgnored(entry.uri)) {
                    this.fileInfoIndex.deleteFile(entry.uri)
                    this.eligibleFileKeys.delete(entry.canonicalKey)
                    this.failedFilesByKey.delete(entry.canonicalKey)
                    this.skippedFilesByKey.delete(entry.canonicalKey)
                }
            }

            this.needsReindex = true
        })()

        const tracked = this.trackPendingMutation(mutation)
        if (config.indexWorkspace && this.isWorkspaceIndexingSupported) {
            void tracked.then(() => {
                void this.indexWorkspace().catch(() => undefined)
            })
        }
        return tracked
    }

    private handleWorkspaceFoldersChanged (event: WorkspaceFoldersChangeEvent): Promise<void> {
        this.advanceMutationEpoch()
        const mutation = (async () => {
            const folderEpoch = ++this.epoch

            const currentFolders = await ClientConnection.getConnection().workspace.getWorkspaceFolders()
            if (this.epoch !== folderEpoch) {
                this.needsReindex = true
                return
            }
            const remainingUris = (currentFolders ?? []).map(f => f.uri)
            this.cachedWorkspaceFolderUris = remainingUris

            // Evict closed files inside removed folders ONLY if not still covered by another remaining folder
            if (event.removed.length > 0) {
                for (const entry of Array.from(this.fileInfoIndex.getAllEntries())) {
                    if (entry.lifecycleState === 'open') {
                        continue
                    }
                    const wasInRemoved = event.removed.some(f => isPathWithinFolder(entry.uri, f.uri))
                    if (!wasInRemoved) {
                        continue
                    }
                    const stillInRemaining = remainingUris.some(uri => isPathWithinFolder(entry.uri, uri))
                    if (!stillInRemaining) {
                        this.fileInfoIndex.deleteFile(entry.uri)
                        this.eligibleFileKeys.delete(entry.canonicalKey)
                        this.failedFilesByKey.delete(entry.canonicalKey)
                        this.skippedFilesByKey.delete(entry.canonicalKey)
                    }
                }
                for (const [fKey, fErr] of Array.from(this.classFolderErrorsByKey.entries())) {
                    const wasInRemoved = event.removed.some(f => isPathWithinFolder(fErr.folderUri, f.uri))
                    if (!wasInRemoved) {
                        continue
                    }
                    const stillInRemaining = remainingUris.some(uri => isPathWithinFolder(fErr.folderUri, uri))
                    if (!stillInRemaining) {
                        this.clearStoredClassFolderError(fKey, fErr)
                    }
                }
            }

            this.needsReindex = true
        })()

        const tracked = this.trackPendingMutation(mutation)
        void tracked.then(async () => {
            if (await this.shouldIndexWorkspace()) {
                void this.indexWorkspace().catch(() => undefined)
            }
        })
        return tracked
    }

    private clearStoredClassFolderError (folderKey: string, folderError: StoredClassFolderError): void {
        this.classFolderErrorsByKey.delete(folderKey)
        const folderDiscovery = folderError.discoveryErrors
        if (folderDiscovery != null) {
            this.discoveryErrors = this.discoveryErrors.filter(e => !folderDiscovery.includes(e))
            if (this.currentState === 'partial') {
                this.recomputeSettledStatus()
            }
        }
        if (this.currentState === 'failed' && this.currentError === folderError.error) {
            this.currentState = 'idle'
            this.currentError = undefined
            if (this.lastMutationError === folderError.error) {
                this.lastMutationError = undefined
            }
            this.needsReindex = true
        }
    }

    private async applyWatchedFilesMutation (params: DidChangeWatchedFilesParams): Promise<void> {
        if (params.changes.length === 0) {
            return
        }

        // Phase A (SYNCHRONOUS — runs before any await, even mid-indexing):
        // 1. Advance mutationEpoch synchronously so any concurrent read/hierarchy/mutation
        //    snapshot immediately detects this watched-file event before async work runs.
        // 2. Evict deleted files AND descendants of deleted directories (including dirs ending in .m),
        //    and advance epoch immediately so no in-flight sibling/workspace parse can re-add them.
        // 3. Bump closed-file generations for every watched create/change immediately.
        this.advanceMutationEpoch()
        const preInvalidatedTokens = new Map<string, ReturnType<FileInfoIndex['invalidateForDiskMutation']>>()
        const preInvalidatedUris = new Map<string, string>()
        const deletedEvents: Array<{ idx: number, uri: string, key: string }> = []
        let hadDeletion = false
        for (let idx = 0; idx < params.changes.length; idx++) {
            const change = params.changes[idx]
            const canonicalUri = toCanonicalFileUri(change.uri)
            if (change.type === FileChangeType.Deleted) {
                hadDeletion = true
                const canonicalKey = canonicalFileKey(canonicalUri)
                deletedEvents.push({ idx, uri: canonicalUri, key: canonicalKey })
                // Always run clearFolder so directories (even named foo.m/) evict all closed descendants,
                // as well as matching an exact closed file URI.
                const removedKeys = this.fileInfoIndex.clearFolder(canonicalUri, { preserveOpen: true })
                for (const key of removedKeys) {
                    this.eligibleFileKeys.delete(key)
                    this.failedFilesByKey.delete(key)
                    this.skippedFilesByKey.delete(key)
                    preInvalidatedTokens.delete(key)
                    preInvalidatedUris.delete(key)
                }
                this.eligibleFileKeys.delete(canonicalKey)
                this.failedFilesByKey.delete(canonicalKey)
                this.skippedFilesByKey.delete(canonicalKey)
                preInvalidatedTokens.delete(canonicalKey)
                preInvalidatedUris.delete(canonicalKey)
                for (const [pendingKey, pendingUri] of Array.from(preInvalidatedUris.entries())) {
                    if (isPathWithinFolder(pendingUri, canonicalUri)) {
                        preInvalidatedTokens.delete(pendingKey)
                        preInvalidatedUris.delete(pendingKey)
                    }
                }
                for (const [fKey, fErr] of Array.from(this.classFolderErrorsByKey.entries())) {
                    if (fKey === canonicalKey || isPathWithinFolder(fErr.folderUri, canonicalUri)) {
                        this.clearStoredClassFolderError(fKey, fErr)
                    }
                }
                // Advance epoch synchronously BEFORE any await so concurrent sibling completions cannot race
                this.epoch++
            } else if (FileNameUtils.isMFile(canonicalUri)) {
                const canonicalKey = canonicalFileKey(canonicalUri)
                // Only invalidate entries that already exist in FileInfoIndex during Phase A so ignored
                // or out-of-workspace files never leak blank entries before Phase B checks eligibility.
                if (this.fileInfoIndex.getEntry(canonicalUri) != null) {
                    preInvalidatedTokens.set(canonicalKey, this.fileInfoIndex.invalidateForDiskMutation(canonicalUri))
                    preInvalidatedUris.set(canonicalKey, canonicalUri)
                }
            }
        }

        // If a full workspace index run is mid-flight, invalidate its epoch so it converges on post-mutation state.
        // Evict any pre-invalidated closed entries outside the workspace folders or matching ignore rules
        // immediately since the workspace scan only discovers eligible files inside cachedWorkspaceFolderUris.
        if (this.currentState === 'indexing') {
            let activeIgnoreMatcher: WorkspaceIgnoreMatcher | null = null
            if (preInvalidatedUris.size > 0) {
                const activeConfig = await ConfigurationManager.getConfiguration()
                activeIgnoreMatcher = new WorkspaceIgnoreMatcher({
                    ignoredPaths: activeConfig.ignoredPaths,
                    ignoredPathsBaseUri: activeConfig.ignoredPathsBaseUri,
                    workspaceFolderUris: this.cachedWorkspaceFolderUris
                })
            }
            for (const [key, uri] of preInvalidatedUris.entries()) {
                const preToken = preInvalidatedTokens.get(key)
                const isInWorkspace = this.cachedWorkspaceFolderUris.some(folderUri =>
                    isPathWithinFolder(uri, folderUri)
                )
                const isIgnored = activeIgnoreMatcher?.isFileIgnored(uri) === true
                if (preToken != null && (!isInWorkspace || isIgnored)) {
                    this.fileInfoIndex.deleteFileIfTokenMatches(uri, preToken)
                }
            }
            if (!hadDeletion) {
                this.epoch++
            }
            this.needsReindex = true
            return
        }

        if (!(await this.shouldIndexWorkspace())) {
            // Re-index any pre-invalidated closed entries (e.g. @Class siblings cached on demand)
            // so in-file features on open documents never observe stale cached codeInfo.
            for (const [key, uri] of preInvalidatedUris.entries()) {
                const diskToken = preInvalidatedTokens.get(key) ?? null
                if (diskToken != null) {
                    const res = await this.indexer.indexFileFromDisk(uri, diskToken)
                    if (res.status === 'unavailable') {
                        this.fileInfoIndex.deleteFileIfTokenMatches(uri, diskToken)
                    }
                }
            }
            return
        }

        if (this.cachedWorkspaceFolderUris.length === 0) {
            const folders = await ClientConnection.getConnection().workspace.getWorkspaceFolders()
            this.cachedWorkspaceFolderUris = (folders ?? []).map(f => f.uri)
        }

        const config = await ConfigurationManager.getConfiguration()
        const ignoreMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: config.ignoredPaths,
            ignoredPathsBaseUri: config.ignoredPathsBaseUri,
            workspaceFolderUris: this.cachedWorkspaceFolderUris
        })

        for (let idx = 0; idx < params.changes.length; idx++) {
            const change = params.changes[idx]
            if (change.type === FileChangeType.Deleted) {
                this.reconcileEligibleOpenEntries()
                continue
            }

            if (!FileNameUtils.isMFile(change.uri)) {
                continue
            }

            const canonicalUri = toCanonicalFileUri(change.uri)
            const canonicalKey = canonicalFileKey(canonicalUri)

            // Skip create/change events superseded by a later deletion in the same watched-file batch
            // so deleted files are never re-added to eligibleFileKeys. Match exact URI casing (not
            // folded Windows keys) so a case-only rename `[Created Foo.m, Deleted foo.m]` is preserved.
            const supersededByLaterDelete = deletedEvents.some(del => {
                if (del.idx <= idx) {
                    return false
                }
                if (del.uri === canonicalUri) {
                    return true
                }
                const delDirPrefix = del.uri.endsWith('/') ? del.uri : `${del.uri}/`
                return canonicalUri.startsWith(delDirPrefix)
            })
            if (supersededByLaterDelete) {
                continue
            }

            const isInWorkspace = this.cachedWorkspaceFolderUris.some(folderUri =>
                isPathWithinFolder(canonicalUri, folderUri)
            )
            if (!isInWorkspace || ignoreMatcher.isFileIgnored(canonicalUri)) {
                const preToken = preInvalidatedTokens.get(canonicalKey)
                if (preToken != null) {
                    this.fileInfoIndex.deleteFileIfTokenMatches(canonicalUri, preToken)
                }
                continue
            }

            this.epoch++
            this.eligibleFileKeys.add(canonicalKey)

            const diskToken = preInvalidatedTokens.has(canonicalKey)
                ? preInvalidatedTokens.get(canonicalKey) ?? null
                : this.fileInfoIndex.invalidateForDiskMutation(canonicalUri)

            if (diskToken == null) {
                // Document is open; open buffer remains authoritative — mirror its live status
                this.reconcileSingleEntry(canonicalKey)
                this.reconcileEligibleOpenEntries()
                continue
            }

            if (this.currentState === 'complete' || this.currentState === 'partial') {
                const res = await this.indexer.indexFileFromDisk(canonicalUri, diskToken)
                if (res.status === 'stale') {
                    continue
                }
                if (res.status === 'ok') {
                    this.failedFilesByKey.delete(canonicalKey)
                    this.skippedFilesByKey.delete(canonicalKey)
                } else if (res.status === 'skippedSizeLimit') {
                    this.failedFilesByKey.delete(canonicalKey)
                    this.skippedFilesByKey.set(canonicalKey, canonicalUri)
                } else if (res.status === 'error') {
                    this.skippedFilesByKey.delete(canonicalKey)
                    this.failedFilesByKey.set(canonicalKey, canonicalUri)
                } else if (res.status === 'deleted') {
                    this.eligibleFileKeys.delete(canonicalKey)
                    this.failedFilesByKey.delete(canonicalKey)
                    this.skippedFilesByKey.delete(canonicalKey)
                } else if (res.status === 'unavailable') {
                    this.fileInfoIndex.deleteFileIfTokenMatches(canonicalUri, diskToken)
                    this.skippedFilesByKey.delete(canonicalKey)
                    this.failedFilesByKey.set(canonicalKey, canonicalUri)
                    this.needsReindex = true
                }
                this.reconcileEligibleOpenEntries()
                this.recomputeSettledStatus()
            } else {
                this.fileInfoIndex.deleteFileIfTokenMatches(canonicalUri, diskToken)
                this.needsReindex = true
            }
        }
    }

    private trackPendingMutation (mutation: Promise<void>): Promise<void> {
        const mutationSet = this.pendingMutations
        const tracked = mutation.catch((err: unknown) => {
            if (this.pendingMutations !== mutationSet) {
                return
            }
            const msg = err instanceof Error ? err.message : String(err)
            this.epoch++
            this.advanceMutationEpoch()
            this.needsReindex = true
            this.lastMutationError = msg
            this.currentState = 'failed'
            this.currentError = msg
        })
        ReadLeases.revoke()
        mutationSet.add(tracked)
        const cleanup = (): void => {
            mutationSet.delete(tracked)
        }
        void tracked.then(cleanup, cleanup)
        return tracked
    }

    private async drainPendingMutations (): Promise<void> {
        while (this.pendingMutations.size > 0) {
            const snapshot = Array.from(this.pendingMutations)
            await Promise.all(snapshot)
        }
    }

    private getCancelledState (barrierToken: BarrierCancellationToken): WorkspaceIndexState {
        if (barrierToken.cancelledState != null) {
            return {
                state: barrierToken.cancelledState.state,
                epoch: barrierToken.cancelledState.epoch,
                mutationEpoch: barrierToken.cancelledState.mutationEpoch,
                eligibleFileKeys: new Set(barrierToken.cancelledState.eligibleFileKeys),
                failedFiles: [...barrierToken.cancelledState.failedFiles],
                skippedFiles: [...barrierToken.cancelledState.skippedFiles],
                error: barrierToken.cancelledState.error
            }
        }
        return {
            state: 'failed',
            epoch: this.epoch,
            mutationEpoch: this.mutationEpoch,
            eligibleFileKeys: new Set(this.eligibleFileKeys),
            failedFiles: Array.from(this.failedFilesByKey.values()).sort(),
            skippedFiles: Array.from(this.skippedFilesByKey.values()).sort(),
            error: barrierToken.reason ?? 'Workspace indexing cancelled'
        }
    }

    private async runSingleFlightEnsure (barrierToken: BarrierCancellationToken): Promise<WorkspaceIndexState> {
        try {
            for (let pass = 0; pass < MAX_REINDEX_CONVERGENCE_PASSES; pass++) {
                if (barrierToken.cancelled) {
                    return this.getCancelledState(barrierToken)
                }

                await this.drainPendingMutations()
                if (barrierToken.cancelled) {
                    return this.getCancelledState(barrierToken)
                }

                // Never certify an older snapshot if a tracked mutation rejected
                if (this.lastMutationError != null) {
                    const msg = this.lastMutationError
                    this.lastMutationError = undefined
                    this.needsReindex = true
                    this.currentState = 'failed'
                    this.currentError = msg
                    return this.getState()
                }

                const shouldIndex = await this.shouldIndexWorkspace()
                if (barrierToken.cancelled) {
                    return this.getCancelledState(barrierToken)
                }
                if (!shouldIndex) {
                    this.currentState = 'idle'
                    this.currentError = undefined
                    this.discoveryErrors = []
                    this.needsReindex = false
                    return this.getState()
                }

                if (!this.needsReindex && (this.currentState === 'complete' || this.currentState === 'partial')) {
                    if (this.pendingMutations.size === 0) {
                        this.reconcileEligibleOpenEntries()
                        return this.getState()
                    }
                    continue
                }

                const runEpoch = ++this.epoch
                this.needsReindex = false
                this.currentState = 'indexing'
                this.currentError = undefined

                const folders = await ClientConnection.getConnection().workspace.getWorkspaceFolders()
                if (barrierToken.cancelled) {
                    return this.getCancelledState(barrierToken)
                }
                if (this.epoch !== runEpoch) {
                    this.needsReindex = true
                    continue
                }

                const folderUris = (folders ?? []).map(folder => folder.uri)
                this.cachedWorkspaceFolderUris = folderUris

                const config = await ConfigurationManager.getConfiguration()
                if (barrierToken.cancelled) {
                    return this.getCancelledState(barrierToken)
                }
                if (this.epoch !== runEpoch) {
                    this.needsReindex = true
                    continue
                }

                const ignoreMatcher = new WorkspaceIgnoreMatcher({
                    ignoredPaths: config.ignoredPaths,
                    ignoredPathsBaseUri: config.ignoredPathsBaseUri,
                    workspaceFolderUris: folderUris
                })

                const started = performance.now()
                const result = await this.indexer.indexFolders(folderUris, {
                    ignoreMatcher,
                    isRunActive: () => !barrierToken.cancelled && this.epoch === runEpoch,
                    reuseUnchangedClosedFiles: !this.needsFullReparse,
                    indexCacheFolder: config.indexCacheFolder
                })

                if (barrierToken.cancelled) {
                    return this.getCancelledState(barrierToken)
                }

                if (this.lastMutationError != null) {
                    const msg = this.lastMutationError
                    this.lastMutationError = undefined
                    this.needsReindex = true
                    this.currentState = 'failed'
                    this.currentError = msg
                    return this.getState()
                }

                if (result.status === 'cancelled' || this.epoch !== runEpoch || this.needsReindex || this.pendingMutations.size > 0) {
                    this.needsReindex = true
                    continue
                }

                // Evict stale closed entries that were previously tracked or indexed on demand inside
                // the workspace folders but are no longer present in the discovered eligible set.
                for (const prevKey of Array.from(this.eligibleFileKeys)) {
                    if (!result.discoveredFileKeys.has(prevKey)) {
                        const prevEntry = this.fileInfoIndex.getEntryByCanonicalKey(prevKey)
                        if (prevEntry != null && prevEntry.lifecycleState !== 'open') {
                            this.fileInfoIndex.deleteFile(prevEntry.uri)
                        }
                    }
                }
                for (const entry of this.fileInfoIndex.getAllEntries()) {
                    if (
                        entry.lifecycleState !== 'open' &&
                        !result.discoveredFileKeys.has(entry.canonicalKey) &&
                        folderUris.some(root => isPathWithinFolder(entry.uri, root))
                    ) {
                        this.fileInfoIndex.deleteFile(entry.uri)
                    }
                }

                this.eligibleFileKeys.clear()
                for (const key of result.discoveredFileKeys) {
                    this.eligibleFileKeys.add(key)
                }

                this.failedFilesByKey.clear()
                for (const uri of result.failedFiles) {
                    this.failedFilesByKey.set(canonicalFileKey(uri), toCanonicalFileUri(uri))
                }

                this.skippedFilesByKey.clear()
                for (const uri of result.skippedFiles) {
                    this.skippedFilesByKey.set(canonicalFileKey(uri), toCanonicalFileUri(uri))
                }

                this.discoveryErrors = [...result.discoveryErrors]

                if (result.status === 'failed') {
                    this.currentState = 'failed'
                    this.currentError = result.fatalError
                    this.needsReindex = true
                } else {
                    this.needsFullReparse = false
                    // Clear stale standalone errors for @Class folders covered by this fresh workspace pass
                    for (const [fKey, fErr] of Array.from(this.classFolderErrorsByKey.entries())) {
                        if (folderUris.some(root => isPathWithinFolder(fErr.folderUri, root))) {
                            this.classFolderErrorsByKey.delete(fKey)
                        }
                    }
                    // Reconcile every eligible open document's live authoritative status before certifying
                    this.reconcileEligibleOpenEntries()
                    this.recomputeSettledStatus()
                }

                Logger.log(`Workspace index counts ${JSON.stringify({
                    state: this.currentState,
                    eligible: this.eligibleFileKeys.size,
                    indexed: result.indexedFiles.length,
                    failed: this.failedFilesByKey.size,
                    skipped: this.skippedFilesByKey.size,
                    discoveryErrors: this.discoveryErrors.length,
                    elapsedMs: Math.round(performance.now() - started)
                })}`)
                return this.getState()
            }

            if (barrierToken.cancelled) {
                return this.getCancelledState(barrierToken)
            }

            this.currentState = 'failed'
            this.currentError = 'Workspace indexing did not converge due to continuous filesystem mutations.'
            this.needsReindex = true
            return this.getState()
        } catch (err: unknown) {
            if (barrierToken.cancelled) {
                return this.getCancelledState(barrierToken)
            }
            // Never strand barrier in 'indexing' on unexpected rejection
            const msg = err instanceof Error ? err.message : String(err)
            this.currentState = 'failed'
            this.currentError = msg
            this.needsReindex = true
            return this.getState()
        } finally {
            if (this.activeBarrierToken === barrierToken) {
                this.activeBarrierToken = null
                this.activeIndexPromise = null
            }
        }
    }

    private reconcileSingleEntry (canonicalKey: string): void {
        const entry = this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
        if (entry == null) {
            return
        }
        if (entry.lifecycleState === 'open') {
            const isTerminalForCurrentVersion = entry.status != null && entry.indexedOpenVersion === entry.openVersion
            if (isTerminalForCurrentVersion && entry.status === 'ok' && entry.codeInfo != null) {
                this.failedFilesByKey.delete(canonicalKey)
                this.skippedFilesByKey.delete(canonicalKey)
            } else if (isTerminalForCurrentVersion && entry.status === 'skippedSizeLimit') {
                this.failedFilesByKey.delete(canonicalKey)
                this.skippedFilesByKey.set(canonicalKey, entry.uri)
            } else {
                // Open error, invalidated classdef member, or unindexed/unavailable open version
                this.skippedFilesByKey.delete(canonicalKey)
                this.failedFilesByKey.set(canonicalKey, entry.uri)
            }
        } else {
            if (entry.status === 'ok' && entry.codeInfo != null) {
                this.failedFilesByKey.delete(canonicalKey)
                this.skippedFilesByKey.delete(canonicalKey)
            } else if (entry.status === 'skippedSizeLimit') {
                this.failedFilesByKey.delete(canonicalKey)
                this.skippedFilesByKey.set(canonicalKey, entry.uri)
            } else {
                this.skippedFilesByKey.delete(canonicalKey)
                this.failedFilesByKey.set(canonicalKey, entry.uri)
            }
        }
    }

    private reconcileEligibleOpenEntries (): void {
        for (const key of this.eligibleFileKeys) {
            const entry = this.fileInfoIndex.getEntryByCanonicalKey(key)
            if (
                entry != null &&
                (entry.lifecycleState === 'open' ||
                    entry.status === 'error' ||
                    this.failedFilesByKey.has(key) ||
                    this.skippedFilesByKey.has(key))
            ) {
                this.reconcileSingleEntry(key)
            }
        }
        if (this.currentState === 'complete' || this.currentState === 'partial') {
            this.recomputeSettledStatus()
        }
    }

    private recomputeSettledStatus (): void {
        if (
            this.failedFilesByKey.size > 0 ||
            this.skippedFilesByKey.size > 0 ||
            this.discoveryErrors.length > 0
        ) {
            this.currentState = 'partial'
            this.currentError = this.discoveryErrors.length > 0
                ? this.discoveryErrors.join('; ')
                : undefined
        } else {
            this.currentState = 'complete'
            this.currentError = undefined
        }
    }

    /**
     * Determines whether or not the workspace should be indexed.
     * The workspace should be indexed if the client supports workspaces, and if the
     * workspace indexing setting is true.
     */
    private async shouldIndexWorkspace (): Promise<boolean> {
        const shouldIndexWorkspace = (await ConfigurationManager.getConfiguration()).indexWorkspace
        return this.isWorkspaceIndexingSupported && shouldIndexWorkspace
    }
}
