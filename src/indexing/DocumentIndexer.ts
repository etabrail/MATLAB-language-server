// Copyright 2022 - 2026 The MathWorks, Inc.

import { TextDocument } from 'vscode-languageserver-textdocument'
import Indexer, { IndexSingleResult } from './Indexer'
import FileInfoIndex, { FileIndexEntry, IndexWriteToken } from './FileInfoIndex'
import { canonicalFileKey, hasNonFileUriScheme, isFileUri } from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import Logger from '../logging/Logger'

const INDEXING_DELAY = 500 // Delay (in ms) after keystroke before attempting to re-index the document
const MAX_FLUSH_PASSES = 10

interface PendingDocumentUpdate {
    readonly token: IndexWriteToken
    readonly textDocument: TextDocument
}

export interface CloseReindexEvent {
    uri: string
    canonicalKey: string
    promise: Promise<IndexSingleResult>
}

export interface OpenDocumentIndexedEvent {
    uri: string
    canonicalKey: string
    version: number
    entry: Readonly<FileIndexEntry> | undefined
}

export interface ClassSiblingCoordinationOptions {
    /**
     * When true, the caller itself is tracked inside WorkspaceIndexer's pendingMutations
     * (e.g. close-to-disk reindexing) and MUST NEVER await activeIndexPromise.
     */
    readonly insidePendingMutation?: boolean
    /**
     * When true, index only the targeted @Class folder via a standalone sibling task
     * without joining an active full-workspace scan (used by on-demand definition requests).
     */
    readonly doNotJoinActiveWorkspaceScan?: boolean
}

export type ClassSiblingCoordinator = (
    classDefFolder: string,
    options?: ClassSiblingCoordinationOptions
) => Promise<void>

/**
 * Handles indexing currently open documents with canonicalized task maps,
 * strict { token, textDocument } pairing, quiescent flushing, tracked @Class
 * sibling coordination, and monotonic lifecycle generation tracking across
 * open/change/close/reopen.
 */
export default class DocumentIndexer {
    private readonly pendingTimers = new Map<string, NodeJS.Timeout>()
    private readonly pendingUpdates = new Map<string, PendingDocumentUpdate>()
    private readonly latestOpenUpdates = new Map<string, PendingDocumentUpdate>()
    private readonly parseTasks = new Map<string, Promise<void>>()
    private readonly indexingTasks = new Map<string, Promise<void>>()
    private readonly closeReindexTasks = new Map<string, Promise<IndexSingleResult>>()
    private onIndexed?: (uri: string) => void
    private classSiblingCoordinator?: ClassSiblingCoordinator
    private readonly closeReindexListeners: Array<(event: CloseReindexEvent) => void> = []
    private readonly openIndexedListeners: Array<(event: OpenDocumentIndexedEvent) => void> = []

    constructor (
        private readonly indexer: Indexer,
        private readonly fileInfoIndex: FileInfoIndex
    ) {}

    /**
     * Handles LSP didOpen by marking the document open (bumping generation to
     * invalidate any close-triggered disk re-index) and indexing immediately.
     */
    handleDocumentOpened (textDocument: TextDocument): void {
        const canonicalKey = canonicalFileKey(textDocument.uri)
        this.clearPendingForKey(canonicalKey)
        const token = this.fileInfoIndex.markDocumentOpen(textDocument.uri, textDocument.version)
        const update: PendingDocumentUpdate = { token, textDocument }
        this.latestOpenUpdates.set(canonicalKey, update)
        void this.startIndexingDocument(update)
    }

    /**
     * Handles LSP didChangeContent by immediately bumping generation (invalidating
     * any in-flight parse of the previous version) and optionally queueing a debounced re-index
     * paired with the exact TextDocument snapshot for that token.
     */
    handleDocumentChanged (textDocument: TextDocument, shouldQueueIndexing: boolean = true): void {
        const canonicalKey = canonicalFileKey(textDocument.uri)
        this.clearPendingForKey(canonicalKey)
        const token = this.fileInfoIndex.markDocumentChanged(textDocument.uri, textDocument.version)
        const update: PendingDocumentUpdate = { token, textDocument }
        this.latestOpenUpdates.set(canonicalKey, update)

        if (!shouldQueueIndexing) {
            return
        }

        this.pendingUpdates.set(canonicalKey, update)
        this.pendingTimers.set(
            canonicalKey,
            setTimeout(() => {
                this.pendingTimers.delete(canonicalKey)
                const queued = this.pendingUpdates.get(canonicalKey)
                this.pendingUpdates.delete(canonicalKey)
                if (queued != null) {
                    void this.startIndexingDocument(queued)
                }
            }, INDEXING_DELAY)
        )
    }

    /**
     * Handles LSP didClose by cancelling debounced indexing, bumping generation to
     * reject any in-flight open commits, and scheduling a generation-checked disk re-index
     * (or eviction if deleted on disk).
     */
    handleDocumentClosed (uri: string): Promise<IndexSingleResult> {
        const canonicalKey = canonicalFileKey(uri)
        this.clearPendingForKey(canonicalKey)
        this.latestOpenUpdates.delete(canonicalKey)
        const closedToken = this.fileInfoIndex.markDocumentClosed(uri)

        // Decouple close-to-disk reindexing from any earlier open-document task:
        // markDocumentClosed() already bumped the monotonic generation token so stale open
        // commits are rejected, and decoupling prevents a close mutation tracked in
        // WorkspaceIndexer.pendingMutations from transitively awaiting an open task that
        // joined activeIndexPromise.
        const runDiskReindex = async (): Promise<IndexSingleResult> => {
            if (hasNonFileUriScheme(uri) || (isFileUri(uri) && !FileNameUtils.isMFile(uri))) {
                const deleted = this.fileInfoIndex.deleteFileIfTokenMatches(uri, closedToken)
                return deleted ? { status: 'deleted' } : { status: 'stale' }
            }
            const res = await this.indexer.indexFileFromDisk(uri, closedToken)
            if (res.status === 'unavailable') {
                this.fileInfoIndex.deleteFileIfTokenMatches(uri, closedToken)
            }
            if (res.status === 'ok' && res.classDefFolder != null && this.classSiblingCoordinator != null) {
                await this.classSiblingCoordinator(res.classDefFolder, { insidePendingMutation: true })
            }
            return res
        }

        const diskReindexPromise = runDiskReindex()
        this.closeReindexTasks.set(canonicalKey, diskReindexPromise)
        const clearCloseTask = (): void => {
            if (this.closeReindexTasks.get(canonicalKey) === diskReindexPromise) {
                this.closeReindexTasks.delete(canonicalKey)
            }
        }
        void diskReindexPromise.then(clearCloseTask, clearCloseTask)

        const trackingTask = diskReindexPromise.then(() => undefined, () => undefined)
        this.trackTaskForKey(canonicalKey, trackingTask)

        const event: CloseReindexEvent = {
            uri,
            canonicalKey,
            promise: diskReindexPromise
        }
        for (const listener of this.closeReindexListeners) {
            listener(event)
        }

        return diskReindexPromise
    }

    /**
     * Queues a document to be indexed. This handles debouncing so that
     * indexing is not performed on every keystroke.
     *
     * @param textDocument The document to be indexed
     */
    queueIndexingForDocument (textDocument: TextDocument): void {
        this.handleDocumentChanged(textDocument, true)
    }

    /**
     * Indexes the document immediately and caches the data.
     *
     * @param textDocument The document being indexed
     */
    indexDocument (textDocument: TextDocument): void {
        this.handleDocumentOpened(textDocument)
    }

    /**
     * Starts indexing immediately, or queues indexing behind the current task for the same canonical key.
     * Always parses the exact TextDocument paired with its IndexWriteToken.
     */
    private startIndexingDocument (update: PendingDocumentUpdate): Promise<void> {
        return this.startIndexingDocumentTasks(update).fullTask
    }

    /**
     * Starts indexing immediately, or queues parsing behind the current parse task for the same
     * canonical key. Decouples document parse completion (`parseTask`) from post-parse `@Class`
     * sibling coordination (`fullTask`) so targeted on-demand callers (e.g. `DefinitionProvider`)
     * can flush dirty open buffers without blocking on an active full-workspace scan.
     */
    private startIndexingDocumentTasks (update: PendingDocumentUpdate): { parseTask: Promise<void>, fullTask: Promise<void> } {
        const canonicalKey = canonicalFileKey(update.textDocument.uri)
        const previousParseTask = this.parseTasks.get(canonicalKey)

        const runParse = async (): Promise<void> => {
            await this.indexer.indexDocument(update.textDocument, update.token)
        }

        const parseTask = previousParseTask == null
            ? runParse()
            : previousParseTask.then(runParse, runParse)

        this.trackParseTaskForKey(canonicalKey, parseTask)

        const runPostParse = async (): Promise<void> => {
            const entry = this.fileInfoIndex.getEntry(update.textDocument.uri)
            if (entry == null || entry.lifecycleState !== 'open' || entry.generation !== update.token.generation) {
                return
            }
            if (entry.status === 'ok' && entry.codeInfo?.classDefFolder != null && this.classSiblingCoordinator != null) {
                try {
                    await this.classSiblingCoordinator(entry.codeInfo.classDefFolder)
                } catch (err) {
                    Logger.error(`@Class sibling indexing failed for ${entry.codeInfo.classDefFolder}: ${String(err)}`)
                }
            }

            const refreshedEntry = this.fileInfoIndex.getEntry(update.textDocument.uri)
            if (
                refreshedEntry == null ||
                refreshedEntry.lifecycleState !== 'open' ||
                refreshedEntry.generation !== update.token.generation
            ) {
                return
            }
            for (const listener of this.openIndexedListeners) {
                listener({
                    uri: update.textDocument.uri,
                    canonicalKey,
                    version: update.textDocument.version,
                    entry: refreshedEntry
                })
            }

            this.onIndexed?.(update.textDocument.uri)
        }

        const fullTask = parseTask.then(runPostParse, runPostParse)
        this.trackTaskForKey(canonicalKey, fullTask)
        return { parseTask, fullTask }
    }

    private trackParseTaskForKey (canonicalKey: string, task: Promise<void>): void {
        this.parseTasks.set(canonicalKey, task)

        const clearParseTask = (): void => {
            if (this.parseTasks.get(canonicalKey) === task) {
                this.parseTasks.delete(canonicalKey)
            }
        }
        void task.then(clearParseTask, clearParseTask)
    }

    private trackTaskForKey (canonicalKey: string, task: Promise<void>): void {
        this.indexingTasks.set(canonicalKey, task)

        const clearIndexingTask = (): void => {
            if (this.indexingTasks.get(canonicalKey) === task) {
                this.indexingTasks.delete(canonicalKey)
            }
        }
        void task.then(clearIndexingTask, clearIndexingTask)
    }

    private clearPendingForKey (canonicalKey: string): void {
        const timerId = this.pendingTimers.get(canonicalKey)
        if (timerId != null) {
            clearTimeout(timerId)
            this.pendingTimers.delete(canonicalKey)
        }
        this.pendingUpdates.delete(canonicalKey)
    }

    /**
     * Returns true if textDocument's current open version has reached a terminal
     * indexed status ('ok' | 'skippedSizeLimit' | 'error').
     */
    isDocumentIndexedAtVersion (textDocument: TextDocument): boolean {
        const entry = this.fileInfoIndex.getEntry(textDocument.uri)
        if (entry == null) {
            return false
        }
        if (entry.lifecycleState === 'open') {
            return entry.indexedOpenVersion === textDocument.version && entry.status != null
        }
        return this.fileInfoIndex.hasCodeInfo(textDocument.uri)
    }

    /**
     * Clears in-flight task references when MATLAB disconnects so abandoned MVM RPCs
     * cannot deadlock subsequent document parses or close re-indexes after reconnect.
     */
    handleMatlabDisconnected (): void {
        this.parseTasks.clear()
        this.indexingTasks.clear()
        this.closeReindexTasks.clear()
    }

    /**
     * Ensures that textDocument (and any newer open edit that arrives while flushing)
     * is fully flushed to a terminal indexed state, always parsing each token's exact
     * paired TextDocument.
     *
     * Returns true if the latest open version reached a terminal indexed status,
     * or false if indexing could not complete (e.g. MVM unavailable or document closed).
     */
    async ensureDocumentIndexIsUpdated (textDocument: TextDocument): Promise<boolean> {
        return await this.flushDocument(textDocument, false)
    }

    /**
     * Ensures that textDocument's open-buffer AST parse reaches a terminal indexed state
     * WITHOUT awaiting post-parse `@Class` sibling coordination (which may join an active
     * full-workspace scan). Used by targeted on-demand operations (`DefinitionProvider`)
     * that manage `@Class` sibling indexing explicitly via non-joining standalone tasks.
     */
    async ensureDocumentParsed (textDocument: TextDocument): Promise<boolean> {
        return await this.flushDocument(textDocument, true)
    }

    private async flushDocument (textDocument: TextDocument, parseOnly: boolean): Promise<boolean> {
        const canonicalKey = canonicalFileKey(textDocument.uri)
        const initialOpen = this.latestOpenUpdates.get(canonicalKey)
        let attemptedUnavailableState: { readonly doc: TextDocument, readonly version: number, readonly generation: number } | null = null

        for (let pass = 0; pass < MAX_FLUSH_PASSES; pass++) {
            const activeTask = parseOnly
                ? this.parseTasks.get(canonicalKey)
                : this.indexingTasks.get(canonicalKey)
            if (activeTask != null) {
                await activeTask
                continue
            }

            const pendingUpdate = this.pendingUpdates.get(canonicalKey)
            if (pendingUpdate != null) {
                this.clearPendingForKey(canonicalKey)
                if (parseOnly) {
                    await this.startIndexingDocumentTasks(pendingUpdate).parseTask
                } else {
                    await this.startIndexingDocument(pendingUpdate)
                }
                continue
            }

            const latestOpen = this.latestOpenUpdates.get(canonicalKey)
            const existingEntry = this.fileInfoIndex.getEntry(textDocument.uri)

            // Whenever a live open session exists in `latestOpenUpdates`, ALWAYS use its
            // authoritative document/token regardless of version number (preventing a stale
            // pre-close v5 flush from resurrecting over a reopened v1 document!).
            if (latestOpen != null) {
                const targetDoc = latestOpen.textDocument
                if (this.isDocumentIndexedAtVersion(targetDoc)) {
                    return true
                }
                const targetGen = existingEntry?.generation ?? latestOpen.token.generation
                if (
                    attemptedUnavailableState != null &&
                    attemptedUnavailableState.doc === targetDoc &&
                    attemptedUnavailableState.version === targetDoc.version &&
                    attemptedUnavailableState.generation === targetGen
                ) {
                    return false
                }
                const token: typeof latestOpen.token = (
                    existingEntry != null &&
                    existingEntry.generation === latestOpen.token.generation &&
                    existingEntry.lifecycleState === 'open'
                )
                    ? latestOpen.token
                    : this.fileInfoIndex.markDocumentOpen(targetDoc.uri, targetDoc.version)

                const update: PendingDocumentUpdate = { token, textDocument: targetDoc }
                this.latestOpenUpdates.set(canonicalKey, update)
                attemptedUnavailableState = { doc: targetDoc, version: targetDoc.version, generation: token.generation }
                if (parseOnly) {
                    await this.startIndexingDocumentTasks(update).parseTask
                } else {
                    await this.startIndexingDocument(update)
                }
                continue
            }

            // No live open session: if the document closed (either before this flush started
            // or while waiting), NEVER call markDocumentOpen() to resurrect the stale snapshot!
            if (initialOpen != null || existingEntry?.lifecycleState === 'closed') {
                return false
            }

            // Direct flush call on a document that was never opened/closed through handleDocumentOpened
            if (this.isDocumentIndexedAtVersion(textDocument)) {
                return true
            }
            const directGen = existingEntry?.generation ?? -1
            if (
                attemptedUnavailableState != null &&
                attemptedUnavailableState.doc === textDocument &&
                attemptedUnavailableState.version === textDocument.version &&
                attemptedUnavailableState.generation === directGen
            ) {
                return false
            }

            const token = this.fileInfoIndex.markDocumentOpen(textDocument.uri, textDocument.version)
            const update: PendingDocumentUpdate = { token, textDocument }
            this.latestOpenUpdates.set(canonicalKey, update)
            attemptedUnavailableState = { doc: textDocument, version: textDocument.version, generation: token.generation }
            if (parseOnly) {
                await this.startIndexingDocumentTasks(update).parseTask
            } else {
                await this.startIndexingDocument(update)
            }
        }

        const finalOpen = this.latestOpenUpdates.get(canonicalKey)
        if (finalOpen != null) {
            return this.isDocumentIndexedAtVersion(finalOpen.textDocument)
        }
        if (initialOpen != null || this.fileInfoIndex.getEntry(textDocument.uri)?.lifecycleState === 'closed') {
            return false
        }
        return this.isDocumentIndexedAtVersion(textDocument)
    }

    /**
     * Flushes open-buffer parses for all open MATLAB documents without awaiting `@Class`
     * sibling joins onto an active full-workspace scan.
     */
    async ensureAllOpenDocumentsParsed (openDocuments: TextDocument[]): Promise<boolean> {
        const matlabDocs = openDocuments.filter(doc =>
            doc.languageId === 'matlab' || FileNameUtils.isMFile(doc.uri)
        )
        const results = await Promise.all(matlabDocs.map(async doc => {
            return await this.ensureDocumentParsed(doc)
        }))
        return results.every(Boolean)
    }

    /**
     * Flushes all open MATLAB documents so workspace reference queries observe
     * up-to-date open-buffer ASTs across every open editor tab.
     * Returns true iff every open MATLAB document reached a terminal indexed status.
     */
    async ensureAllOpenDocumentsIndexed (openDocuments: TextDocument[]): Promise<boolean> {
        const matlabDocs = openDocuments.filter(doc =>
            doc.languageId === 'matlab' || FileNameUtils.isMFile(doc.uri)
        )
        const results = await Promise.all(matlabDocs.map(async doc => {
            return await this.ensureDocumentIndexIsUpdated(doc)
        }))
        return results.every(Boolean)
    }

    /**
     * Awaits any in-flight close-to-disk re-index or open indexing tasks for the given URIs.
     */
    async awaitCloseReindexForUris (uris: readonly string[]): Promise<void> {
        for (const uri of uris) {
            const key = canonicalFileKey(uri)
            const closeTask = this.closeReindexTasks.get(key)
            if (closeTask != null) {
                await closeTask.catch(() => undefined)
            }
            const indexingTask = this.indexingTasks.get(key)
            if (indexingTask != null) {
                await indexingTask.catch(() => undefined)
            }
        }
    }

    setOnIndexed (callback: (uri: string) => void): void {
        this.onIndexed = callback
    }

    setClassSiblingCoordinator (coordinator: ClassSiblingCoordinator): void {
        this.classSiblingCoordinator = coordinator
    }

    addCloseReindexListener (listener: (event: CloseReindexEvent) => void): void {
        this.closeReindexListeners.push(listener)
    }

    addOpenIndexedListener (listener: (event: OpenDocumentIndexedEvent) => void): void {
        this.openIndexedListeners.push(listener)
    }
}
