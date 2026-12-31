// Copyright 2024-2026 The MathWorks, Inc.

import ReadLeases from './ReadLeases'
import { WorkspaceFolder, WorkspaceFoldersChangeEvent } from 'vscode-languageserver'
import ClientConnection, { Connection } from '../ClientConnection'
import ClientCapabilitiesManager from './ClientCapabilitiesManager'
import Logger from '../logging/Logger'
import MatlabLifecycleManager from './MatlabLifecycleManager'
import * as os from 'os'
import path from 'path'
import MVM, { IMVM, MatlabMVMConnectionState } from '../mvm/impl/MVM'
import parse from '../mvm/MdaParser'
import { isPathWithinFolder, normalizeFileSystemPath } from '../utils/CanonicalUriUtils'

class StaleConnectionError extends Error {
    constructor () {
        super('MATLAB connection changed during path synchronization.')
        this.name = 'StaleConnectionError'
    }
}

const MAX_PATH_READY_CONVERGENCE_PASSES = 20

/**
 * Synchronizes MATLAB's CWD and search path with LSP workspace folders on a single
 * serialized async queue so CWD/path mutations and CWD-using helpers (such as
 * resolveNameToPath.m) never race.
 *
 * Tracks desired vs. successfully applied workspace paths per monotonic connection
 * generation so:
 * - Failed addpath/rmpath/cd deltas are replayed before clearing lastPathSyncError.
 * - Pre-disconnect completions or rejections can never populate or poison a newer
 *   connection's applied paths, readiness, or error state.
 *
 * NOTE: External/interactive MATLAB path mutations performed outside PathSynchronizer
 * (e.g. manual addpath/rmpath in an external console) are unsupported/untracked.
 */
export default class PathSynchronizer {
    private queue: Promise<void> = Promise.resolve()
    private pathEpoch = 0
    private synchronizedCwd = ''
    private connectionGeneration = 0
    private isSynchronized = false
    private hasSeededDesiredPaths = false
    private connectSyncPromise: Promise<number> | null = null
    private lastPathSyncError: Error | null = null
    private isMvmListenerRegistered = false
    private isWorkspaceListenerRegistered = false
    private readonly desiredPaths = new Map<string, string>()
    private readonly appliedPaths = new Map<string, string>()
    private readonly pathEpochListeners = new Set<(epoch: number) => void>()
    private cachedActivePathEpoch = -1
    private cachedActivePaths: readonly string[] | null = null
    private cachedMatlabRootGeneration = -1
    private cachedMatlabRoot: string | null = null

    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly mvm: MVM
    ) {}

    /**
     * Registers MVM connection state listeners BEFORE MATLAB can connect so the
     * initial CONNECTED event is never missed.
     */
    initialize (): void {
        if (!this.isMvmListenerRegistered) {
            this.isMvmListenerRegistered = true
            this.mvm.on(IMVM.Events.stateChange, (state: MatlabMVMConnectionState) => {
                if (state === MatlabMVMConnectionState.CONNECTED) {
                    this.handleMatlabConnected()
                } else if (state === MatlabMVMConnectionState.DISCONNECTED) {
                    this.handleMatlabDisconnected()
                }
            })
        }

        if (this.mvm.isReady() && !this.isSynchronized && this.connectSyncPromise == null) {
            this.startConnectSync(true, true)
        }
    }

    /**
     * Registers LSP workspace-folder change listeners once client capabilities are initialized.
     */
    setupWorkspaceListeners (): void {
        if (this.isWorkspaceListenerRegistered || !ClientCapabilitiesManager.hasWorkspaceFolders()) {
            return
        }

        this.isWorkspaceListenerRegistered = true
        const clientConnection = ClientConnection.getConnection()
        clientConnection.workspace.onDidChangeWorkspaceFolders(event => {
            void this.handleWorkspaceFoldersChanged(event).catch(err => {
                if (!(err instanceof StaleConnectionError)) {
                    Logger.error(`Workspace folder path synchronization failed: ${String(err)}`)
                }
            })
        })
    }

    /** Whether MATLAB selected this folder as its working directory in the current session. */
    isSynchronizedWorkingFolder (folder: string): boolean {
        return this.isSynchronized && this.normalizePathKey(folder) === this.synchronizedCwd &&
            this.appliedPaths.has(this.synchronizedCwd)
    }

    getPathEpoch (): number {
        return this.pathEpoch
    }

    getLastPathSyncError (): Error | null {
        return this.lastPathSyncError
    }

    onPathEpochChanged (listener: (epoch: number) => void): () => void {
        this.pathEpochListeners.add(listener)
        return () => {
            this.pathEpochListeners.delete(listener)
        }
    }

    /**
     * Ensures initial MATLAB CWD + addpath synchronization and any queued folder
     * mutations have stabilized across connection generations and queue updates,
     * returning the committed pathEpoch.
     * Throws if MATLAB is unavailable, synchronization cannot stabilize, or any
     * desired vs. applied path delta remains failed.
     */
    async ensurePathReady (): Promise<number> {
        let attemptedGeneration = -1

        for (let pass = 0; pass < MAX_PATH_READY_CONVERGENCE_PASSES; pass++) {
            if (!this.mvm.isReady()) {
                throw new Error(
                    pass === 0
                        ? 'MATLAB MVM is not ready.'
                        : 'MATLAB MVM disconnected during path synchronization.'
                )
            }

            if (
                this.connectSyncPromise == null &&
                !this.isSynchronized &&
                attemptedGeneration !== this.connectionGeneration
            ) {
                attemptedGeneration = this.connectionGeneration
                this.startConnectSync(!this.hasSeededDesiredPaths, !this.isSynchronized)
            }

            const observedGeneration = this.connectionGeneration
            const observedConnect = this.connectSyncPromise
            const observedQueue = this.queue
            if (observedConnect != null) {
                attemptedGeneration = observedGeneration
            }

            let observedConnectError: Error | null = null
            if (observedConnect != null) {
                try {
                    await observedConnect
                } catch (err: unknown) {
                    if (!(err instanceof StaleConnectionError)) {
                        observedConnectError = err instanceof Error ? err : new Error(String(err))
                    }
                }
            }

            await observedQueue

            if (!this.mvm.isReady()) {
                throw new Error('MATLAB MVM disconnected during path synchronization.')
            }

            if (this.connectionGeneration !== observedGeneration) {
                continue
            }

            if (this.queue !== observedQueue) {
                continue
            }

            if (this.connectSyncPromise !== observedConnect && this.connectSyncPromise != null) {
                continue
            }

            if (this.lastPathSyncError != null) {
                throw this.lastPathSyncError
            }

            if (this.isSynchronized) {
                return this.pathEpoch
            }

            if (observedConnectError != null) {
                throw observedConnectError
            }
        }

        throw new Error('MATLAB path synchronization did not stabilize due to continuous connection or workspace folder changes.')
    }

    /**
     * Replays all outstanding desired vs. applied path deltas (including initial CWD if not
     * yet synchronized, plus all pending additions and removals) on the serialized queue,
     * clearing lastPathSyncError only when full reconciliation succeeds.
     */
    resyncPath (): Promise<number> {
        const clientConnection = ClientConnection.getConnection()
        const capturedGeneration = this.connectionGeneration
        return this.enqueue(async () => {
            return await this.reconcileDesiredPaths(
                clientConnection,
                capturedGeneration,
                !this.hasSeededDesiredPaths,
                !this.isSynchronized
            )
        })
    }

    /**
     * Runs an operation on the same single serialized queue as cd/addpath/rmpath
     * so CWD-touching MATLAB helpers (e.g. resolveNameToPath.m) never interleave.
     * Errors from unrelated operations do NOT poison lastPathSyncError.
     */
    runSerializedPathOp<T> (operation: () => Promise<T>): Promise<T> {
        return this.enqueue(operation)
    }

    /**
     * Returns the current ordered MATLAB search path folders (cached per pathEpoch).
     * Queries MATLAB's live `path` via MVM on the serialized path queue, returning null
     * if MATLAB is unavailable or the query fails.
     */
    async getOrderedActivePaths (): Promise<readonly string[] | null> {
        if (!this.mvm.isReady() || this.lastPathSyncError != null) {
            return null
        }

        const currentEpoch = this.pathEpoch
        if (this.cachedActivePathEpoch === currentEpoch && this.cachedActivePaths != null) {
            return this.cachedActivePaths
        }

        const capturedGeneration = this.connectionGeneration
        try {
            return await this.runSerializedPathOp(async () => {
                if (!this.isGenerationCurrent(capturedGeneration) || this.lastPathSyncError != null) {
                    return null
                }
                if (this.cachedActivePathEpoch === this.pathEpoch && this.cachedActivePaths != null) {
                    return this.cachedActivePaths
                }
                const response = await this.mvm.feval('path', 1, [])
                if (response == null || 'error' in response) {
                    return null
                }
                const rawPath = parse(response.result?.[0])
                if (typeof rawPath !== 'string') {
                    return null
                }
                const dirs = rawPath
                    .split(path.delimiter)
                    .map(segment => segment.trim())
                    .filter(segment => segment.length > 0)
                    .map(segment => normalizeFileSystemPath(segment))
                if (this.lastPathSyncError != null) {
                    return null
                }
                if (this.isGenerationCurrent(capturedGeneration) && this.pathEpoch === currentEpoch) {
                    this.cachedActivePathEpoch = currentEpoch
                    this.cachedActivePaths = dirs
                }
                return dirs
            })
        } catch {
            return null
        }
    }

    /**
     * Returns MATLAB's current working directory (`pwd`) via MVM on the serialized path queue,
     * returning null if MATLAB is unavailable, path sync has an error, or the query fails.
     */
    async getSynchronizedWorkingDirectory (): Promise<string | null> {
        if (!this.mvm.isReady() || this.lastPathSyncError != null) {
            return null
        }

        const capturedGeneration = this.connectionGeneration
        try {
            return await this.runSerializedPathOp(async () => {
                if (!this.isGenerationCurrent(capturedGeneration) || this.lastPathSyncError != null) {
                    return null
                }
                const response = await this.mvm.feval('pwd', 1, [])
                if (response == null || 'error' in response) {
                    return null
                }
                const rawCwd = parse(response.result?.[0])
                if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
                    return null
                }
                return normalizeFileSystemPath(rawCwd.trim())
            })
        } catch {
            return null
        }
    }

    /**
     * Returns MATLAB's installation root (`matlabroot`) via MVM on the serialized path queue,
     * cached per connection generation. Returns null if MATLAB is unavailable or the query fails.
     */
    async getMatlabRoot (): Promise<string | null> {
        if (!this.mvm.isReady()) {
            return null
        }

        const capturedGeneration = this.connectionGeneration
        if (this.cachedMatlabRootGeneration === capturedGeneration && this.cachedMatlabRoot != null) {
            return this.cachedMatlabRoot
        }

        try {
            return await this.runSerializedPathOp(async () => {
                if (!this.isGenerationCurrent(capturedGeneration)) {
                    return null
                }
                if (this.cachedMatlabRootGeneration === capturedGeneration && this.cachedMatlabRoot != null) {
                    return this.cachedMatlabRoot
                }
                const response = await this.mvm.feval('matlabroot', 1, [])
                if (response == null || typeof response !== 'object' || Array.isArray(response) || 'error' in response) {
                    return null
                }
                const rawRoot = parse(response.result?.[0])
                if (typeof rawRoot !== 'string' || rawRoot.trim().length === 0) {
                    return null
                }
                const normalized = normalizeFileSystemPath(rawRoot.trim())
                if (this.isGenerationCurrent(capturedGeneration)) {
                    this.cachedMatlabRootGeneration = capturedGeneration
                    this.cachedMatlabRoot = normalized
                }
                return normalized
            })
        } catch {
            return null
        }
    }

    /**
     * Runs MATLAB `rehash` on the serialized path queue after workspace filesystem
     * mutations (file/folder deletion or rename) and advances `pathEpoch` so dependent
     * caches (`PathResolver`, external metadata, active path snapshot) invalidate cleanly.
     */
    async runRehash (): Promise<number> {
        // Reconcile path readiness first so a known path synchronization failure cannot be masked.
        await this.ensurePathReady()
        if (!this.mvm.isReady()) {
            throw new Error('MATLAB MVM is not ready for rehash.')
        }
        const capturedGeneration = this.connectionGeneration
        return await this.runSerializedPathOp(async () => {
            this.assertGenerationCurrent(capturedGeneration)
            if (this.lastPathSyncError != null) {
                throw this.lastPathSyncError
            }
            const response = await this.mvm.feval('rehash', 0, [])
            if (response == null || typeof response !== 'object' || Array.isArray(response)) {
                throw new Error('MATLAB rehash returned a malformed MVM response.')
            }
            if ('error' in response) {
                const msg = String(response.error?.msg ?? 'Unknown error')
                throw new Error(`MATLAB rehash failed: ${msg}`)
            }
            const resultVal = (response as { result?: unknown }).result
            if (!('result' in response) || !Array.isArray(resultVal) || resultVal.length !== 0) {
                throw new Error('MATLAB rehash returned a malformed MVM response (expected empty result array).')
            }
            this.assertGenerationCurrent(capturedGeneration)
            return this.advanceEpoch()
        })
    }

    private pendingOperations = 0

    canLease (): boolean {
        return this.isSynchronized && this.lastPathSyncError == null && this.pendingOperations === 0
    }

    private enqueue<T> (operation: () => Promise<T>): Promise<T> {
        ReadLeases.revoke()
        this.pendingOperations++
        const resultPromise = this.queue.then(operation, operation).finally(() => { this.pendingOperations-- })
        this.queue = resultPromise.then(() => undefined, () => undefined)
        return resultPromise
    }

    private normalizePathKey (folderPath: string): string {
        return os.platform() === 'win32' ? folderPath.toLowerCase() : folderPath
    }

    private isGenerationCurrent (generation: number): boolean {
        return this.connectionGeneration === generation && this.mvm.isReady()
    }

    private assertGenerationCurrent (generation: number): void {
        if (!this.isGenerationCurrent(generation)) {
            throw new StaleConnectionError()
        }
    }

    private advanceEpoch (): number {
        ReadLeases.revoke()
        this.pathEpoch += 1
        this.cachedActivePathEpoch = -1
        this.cachedActivePaths = null
        for (const listener of this.pathEpochListeners) {
            listener(this.pathEpoch)
        }
        return this.pathEpoch
    }

    private handleMatlabDisconnected (): void {
        ReadLeases.revoke()
        this.connectionGeneration += 1
        this.queue = Promise.resolve()
        this.isSynchronized = false
        this.hasSeededDesiredPaths = false
        this.connectSyncPromise = null
        this.lastPathSyncError = null
        this.desiredPaths.clear()
        this.appliedPaths.clear()
        this.synchronizedCwd = ''
        this.advanceEpoch()
    }

    private handleMatlabConnected (): void {
        ReadLeases.revoke()
        this.connectionGeneration += 1
        this.queue = Promise.resolve()
        this.isSynchronized = false
        this.hasSeededDesiredPaths = false
        this.connectSyncPromise = null
        this.lastPathSyncError = null
        this.cachedActivePathEpoch = -1
        this.cachedActivePaths = null
        this.desiredPaths.clear()
        this.appliedPaths.clear()
        this.synchronizedCwd = ''
        this.startConnectSync(true, true)
    }

    private startConnectSync (seedFromWorkspace = true, updateCwd = true): void {
        const clientConnection = ClientConnection.getConnection()
        const capturedGeneration = this.connectionGeneration
        const syncPromise = this.enqueue(async () => {
            return await this.reconcileDesiredPaths(
                clientConnection,
                capturedGeneration,
                seedFromWorkspace || !this.hasSeededDesiredPaths,
                updateCwd || !this.isSynchronized
            )
        })
        this.connectSyncPromise = syncPromise

        // Avoid unhandled rejection if connect sync fires from background event before a caller awaits ensurePathReady
        void syncPromise.catch(err => {
            if (this.connectSyncPromise === syncPromise) {
                this.connectSyncPromise = null
            }
            if (!(err instanceof StaleConnectionError)) {
                Logger.error(`MATLAB initial path synchronization failed: ${String(err)}`)
            }
        })
    }

    /**
     * Reconciles all desired vs. applied workspace paths strictly sequentially:
     * cd (when requested) -> addpath (all pending additions) -> rmpath (all pending removals).
     *
     * Guards every await and every state mutation against connectionGeneration so stale
     * pre-disconnect completions or rejections can never corrupt a newer connection.
     */
    private async reconcileDesiredPaths (
        clientConnection: Connection,
        generation: number,
        seedFromWorkspace: boolean,
        updateCwd: boolean
    ): Promise<number> {
        let mutatedMatlabState = false
        try {
            this.assertGenerationCurrent(generation)

            if (!ClientCapabilitiesManager.hasWorkspaceFolders()) {
                this.isSynchronized = true
                this.lastPathSyncError = null
                return this.advanceEpoch()
            }

            if (seedFromWorkspace || !this.hasSeededDesiredPaths) {
                const workspaceFolders = await clientConnection.workspace.getWorkspaceFolders()
                this.assertGenerationCurrent(generation)
                this.desiredPaths.clear()
                for (const folderPath of this.convertWorkspaceFoldersToFilePaths(workspaceFolders ?? [])) {
                    this.desiredPaths.set(this.normalizePathKey(folderPath), folderPath)
                }
                this.hasSeededDesiredPaths = true
            }

            const desiredEntries = Array.from(this.desiredPaths.entries())
            const toAdd = desiredEntries
                .filter(([key]) => !this.appliedPaths.has(key))
                .map(([, folderPath]) => folderPath)
            const toRemove = Array.from(this.appliedPaths.entries())
                .filter(([key]) => !this.desiredPaths.has(key))
                .map(([, folderPath]) => folderPath)

            if (updateCwd && desiredEntries.length > 0) {
                await this.setWorkingDirectory(desiredEntries[0][1])
                mutatedMatlabState = true
                this.assertGenerationCurrent(generation)
                this.synchronizedCwd = this.normalizePathKey(desiredEntries[0][1])
            }

            if (toAdd.length > 0) {
                await this.addToPath(toAdd)
                mutatedMatlabState = true
                this.assertGenerationCurrent(generation)
                for (const folderPath of toAdd) {
                    this.appliedPaths.set(this.normalizePathKey(folderPath), folderPath)
                }
            }

            if (toRemove.length > 0) {
                const cwd = await this.getCurrentWorkingDirectory()
                this.assertGenerationCurrent(generation)
                if (cwd.length > 0 && this.isCwdInPaths(toRemove, cwd)) {
                    if (desiredEntries.length > 0) {
                        await this.setWorkingDirectory(desiredEntries[0][1])
                        mutatedMatlabState = true
                        this.assertGenerationCurrent(generation)
                        this.synchronizedCwd = this.normalizePathKey(desiredEntries[0][1])
                    } else {
                        Logger.warn('The current working directory was removed from the workspace.')
                    }
                }
                await this.removeFromPath(toRemove)
                mutatedMatlabState = true
                this.assertGenerationCurrent(generation)
                for (const folderPath of toRemove) {
                    this.appliedPaths.delete(this.normalizePathKey(folderPath))
                }
            }

            this.assertGenerationCurrent(generation)
            this.isSynchronized = true
            this.lastPathSyncError = null
            return this.advanceEpoch()
        } catch (err: unknown) {
            // Stale pre-disconnect completions/rejections MUST NOT touch newer connection state
            if (err instanceof StaleConnectionError || !this.isGenerationCurrent(generation)) {
                throw err instanceof StaleConnectionError ? err : new StaleConnectionError()
            }
            if (mutatedMatlabState) {
                this.advanceEpoch()
            }
            const syncError = err instanceof Error ? err : new Error(String(err))
            this.lastPathSyncError = syncError
            throw syncError
        }
    }

    /**
     * Updates desired workspace folders and reconciles all pending additions, removals,
     * and (if initial synchronization had failed) initial CWD on the serialized queue.
     */
    handleWorkspaceFoldersChanged (event: WorkspaceFoldersChangeEvent): Promise<number> {
        const clientConnection = ClientConnection.getConnection()
        const capturedGeneration = this.connectionGeneration
        return this.enqueue(async () => {
            if (!this.isGenerationCurrent(capturedGeneration)) {
                throw new StaleConnectionError()
            }

            if (!this.hasSeededDesiredPaths && ClientCapabilitiesManager.hasWorkspaceFolders()) {
                const workspaceFolders = await clientConnection.workspace.getWorkspaceFolders()
                this.assertGenerationCurrent(capturedGeneration)
                this.desiredPaths.clear()
                for (const folderPath of this.convertWorkspaceFoldersToFilePaths(workspaceFolders ?? [])) {
                    this.desiredPaths.set(this.normalizePathKey(folderPath), folderPath)
                }
                this.hasSeededDesiredPaths = true
            }

            for (const folderPath of this.convertWorkspaceFoldersToFilePaths(event.added)) {
                this.desiredPaths.set(this.normalizePathKey(folderPath), folderPath)
            }
            for (const folderPath of this.convertWorkspaceFoldersToFilePaths(event.removed)) {
                this.desiredPaths.delete(this.normalizePathKey(folderPath))
            }

            return await this.reconcileDesiredPaths(
                clientConnection,
                capturedGeneration,
                false,
                !this.isSynchronized
            )
        })
    }

    private async setWorkingDirectory (targetPath: string): Promise<void> {
        const response = await this.mvm.feval('cd', 0, [targetPath])
        if (response != null && 'error' in response) {
            const msg = String(response.error?.msg ?? 'Unknown error')
            Logger.error('Error received while setting MATLAB\'s working directory:')
            Logger.error(msg)
            throw new Error(`Failed to set MATLAB working directory to "${targetPath}": ${msg}`)
        }
        Logger.log(`CWD set to: ${targetPath}`)
    }

    private async getCurrentWorkingDirectory (): Promise<string> {
        try {
            const response = await this.mvm.feval('pwd', 1, [])
            if (response == null || 'error' in response) {
                Logger.error('Error received while getting MATLAB\'s working directory:')
                if (response?.error?.msg != null) {
                    Logger.error(String(response.error.msg))
                }
                return ''
            }
            const parsed = parse(response.result?.[0])
            return typeof parsed === 'string' && parsed.trim().length > 0 ? normalizeFileSystemPath(parsed.trim()) : ''
        } catch (err) {
            Logger.error('Error caught while getting MATLAB\'s working directory:')
            Logger.error(String(err))
            return ''
        }
    }

    private async addToPath (paths: string[]): Promise<void> {
        if (paths.length === 0) {
            return
        }

        Logger.log(`Adding workspace folder(s) to the MATLAB Path: \n\t${paths.join('\n\t')}`)

        const response = await this.mvm.feval('addpath', 0, [paths.join(path.delimiter)])
        if (response != null && 'error' in response) {
            const msg = String(response.error?.msg ?? 'Unknown error')
            Logger.error('Error received while adding paths to the MATLAB path:')
            Logger.error(msg)
            throw new Error(`Failed to add workspace folders to MATLAB path: ${msg}`)
        }
    }

    private async removeFromPath (paths: string[]): Promise<void> {
        if (paths.length === 0) {
            return
        }

        Logger.log(`Removing workspace folder(s) from the MATLAB Path: \n\t${paths.join('\n\t')}`)

        const response = await this.mvm.feval('rmpath', 0, [paths.join(path.delimiter)])
        if (response != null && 'error' in response) {
            const msg = String(response.error?.msg ?? 'Unknown error')
            Logger.error('Error received while removing paths from the MATLAB path:')
            Logger.error(msg)
            throw new Error(`Failed to remove workspace folders from MATLAB path: ${msg}`)
        }
    }

    private convertWorkspaceFoldersToFilePaths (workspaceFolders: WorkspaceFolder[]): string[] {
        return workspaceFolders.map(folder => {
            return normalizeFileSystemPath(folder.uri)
        })
    }

    private isCwdInPaths (folderPaths: string[], cwd: string): boolean {
        if (cwd.length === 0) {
            return false
        }
        return folderPaths.some(folderPath => isPathWithinFolder(cwd, folderPath))
    }
}
