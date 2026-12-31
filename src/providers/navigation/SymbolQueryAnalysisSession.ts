// Copyright 2026 The MathWorks, Inc.

import ReadLeases from '../../lifecycle/ReadLeases'
import {
    CancellationToken,
    ErrorCodes,
    LSPErrorCodes,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import { raceWithCancellation, throwIfTokenCancelled } from '../../indexing/FieldCancellation'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import Indexer from '../../indexing/Indexer'
import MatlabSymbolCatalog, {
    AnalyzedSymbolQueryResult,
    SymbolQueryLimitation,
    SymbolQueryParams,
    SymbolQueryResult,
    SymbolQueryUnsupportedCode,
    UnsupportedSymbolQueryResult
} from '../../indexing/MatlabSymbolCatalog'
import { parseMatlabPathContext } from '../../indexing/MatlabSymbolTree'
import WorkspaceIndexer, { WorkspaceIndexState, WorkspaceIndexTimeoutError } from '../../indexing/WorkspaceIndexer'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshotDependencies
} from '../../indexing/WorkspaceAnalysisSnapshot'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs, Settings } from '../../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import {
    canonicalFileKey,
    classifyCanonicalFileKey,
    dirnameNormalizedPath,
    isPathWithinFolder,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import PathResolver from './PathResolver'
import WorkspaceSymbolCatalog, { WorkspaceCatalogFiles } from './WorkspaceSymbolCatalog'

export type SymbolQueryDocumentIndexer = Pick<
DocumentIndexer,
'ensureAllOpenDocumentsIndexed' | 'ensureDocumentParsed' | 'awaitCloseReindexForUris'
>

export type SymbolQueryWorkspaceIndexer = Pick<
WorkspaceIndexer,
| 'ensureWorkspaceIndexed'
| 'awaitPendingMutations'
| 'getState'
| 'getStatus'
| 'getMutationEpoch'
| 'getWorkspaceFolderUris'
| 'getClassFolderErrorState'
| 'isUriEligibleForWorkspace'
>

export interface SymbolQueryAnalysisServices {
    readonly matlabLifecycleManager: Pick<MatlabLifecycleManager, 'isMatlabConnected'>
    readonly fileInfoIndex: FileInfoIndex
    readonly documentIndexer: SymbolQueryDocumentIndexer
    readonly indexer: Pick<Indexer, 'ensureClosedFileIndexedFromDisk'>
    readonly workspaceIndexer: SymbolQueryWorkspaceIndexer
    readonly pathSynchronizer: Pick<PathSynchronizer, 'getPathEpoch'>
    readonly pathResolver: Pick<PathResolver, 'getCacheEpoch'>
    readonly workspaceIndexTimeoutMs?: number
}

export interface SymbolQueryOptions {
    readonly cancellationToken?: CancellationToken
}

type AttemptOutcome = SymbolQueryResult | 'retry'

function findOpenDocumentByCanonicalKey (
    documents: TextDocuments<TextDocument>,
    targetCanonicalKey: string
): TextDocument | undefined {
    for (const doc of documents.all()) {
        if (canonicalFileKey(doc.uri) === targetCanonicalKey) {
            return doc
        }
    }
    return undefined
}

function keyToPathCandidate (canonicalKey: string, fileInfoIndex: FileInfoIndex): string {
    const entry = fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
    if (entry != null) {
        return entry.uri
    }
    return canonicalKey.startsWith('file:') ? canonicalKey.slice(5) : canonicalKey
}

/**
 * Request-local owner for a single `matlab/querySymbols` execution.
 *
 * Owns scope routing, indexing preparation, snapshot/evidence capture, catalog
 * execution, freshness verification, and the server's bounded two-attempt budget.
 */
export default class SymbolQueryAnalysisSession {
    private static readonly MAX_ATTEMPTS = 2

    constructor (
        private readonly services: SymbolQueryAnalysisServices,
        private readonly params: SymbolQueryParams,
        private readonly documents: TextDocuments<TextDocument>,
        private readonly workspaceCatalog: WorkspaceSymbolCatalog,
        private readonly options?: SymbolQueryOptions
    ) {}

    private throwIfCancelled (): void {
        throwIfTokenCancelled(this.options?.cancellationToken)
    }

    private async raceCancel<T> (promise: Promise<T>): Promise<T> {
        return await raceWithCancellation(promise, this.options?.cancellationToken)
    }

    async run (): Promise<SymbolQueryResult> {
        this.throwIfCancelled()
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return this.unsupported('matlab_unavailable')
        }

        const { scope, view, depth } = this.params
        let classDefFolder: string | undefined
        if (scope.kind === 'file') {
            if (!FileNameUtils.isMFile(scope.uri)) {
                return this.unsupported('not_indexed')
            }
            const ctx = parseMatlabPathContext(scope.uri)
            if (view !== 'logical' || ctx.isPrivate || !ctx.isClassdefFile || depth === 0) {
                const key = canonicalFileKey(scope.uri)
                return await this.executeWithAttempts(
                    async () => await this.runTargetedFileAttempt(scope.uri, key),
                    'Target file changed during symbol query; retry request.'
                )
            }

            const filePath = tryGetNormalizedFsPath(scope.uri)
            if (filePath == null) {
                throw new ResponseError(
                    ErrorCodes.InvalidParams,
                    'Invalid matlab/querySymbols parameters: scope.uri must resolve to a valid local filesystem path.'
                )
            }
            classDefFolder = toCanonicalFileUri(dirnameNormalizedPath(filePath))
        }

        const config = await this.raceCancel(ConfigurationManager.getConfiguration())
        if (!config.indexWorkspace) {
            return this.unsupported('indexing_disabled')
        }

        return await this.executeWithAttempts(
            async () => await this.runWorkspaceAttempt(config, classDefFolder),
            'Workspace files changed during symbol query; retry request.'
        )
    }

    private unsupported (code: SymbolQueryUnsupportedCode): UnsupportedSymbolQueryResult {
        return { outcome: 'unsupported', scopeKind: this.params.scope.kind, view: this.params.view, code }
    }

    private query (
        files: WorkspaceCatalogFiles,
        limitations?: ReadonlySet<SymbolQueryLimitation>
    ): AnalyzedSymbolQueryResult {
        const { scope, view, selector, includeKinds, excludeKinds, depth } = this.params
        const catalog = scope.kind === 'workspace'
            ? this.workspaceCatalog.get(files)
            : MatlabSymbolCatalog.build({ ...files, fileInfoIndex: this.services.fileInfoIndex })
        return catalog.query({
            scopeKind: scope.kind,
            view,
            selector,
            includeKinds,
            excludeKinds,
            depth,
            rootFileKey: scope.kind === 'file' ? canonicalFileKey(scope.uri) : undefined,
            limitations
        })
    }

    private async executeWithAttempts (
        runAttempt: () => Promise<AttemptOutcome>,
        exhaustedMessage: string
    ): Promise<SymbolQueryResult> {
        for (let attempt = 0; attempt < SymbolQueryAnalysisSession.MAX_ATTEMPTS; attempt++) {
            this.throwIfCancelled()
            if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
                return this.unsupported('matlab_unavailable')
            }
            const outcome = await runAttempt()
            this.throwIfCancelled()
            if (outcome !== 'retry') {
                return outcome
            }
        }

        throw new ResponseError(LSPErrorCodes.ContentModified, exhaustedMessage)
    }

    private getWorkspaceIndexTimeoutMs (config?: Settings): number {
        return resolveWorkspaceIndexTimeoutMs(this.services.workspaceIndexTimeoutMs, config?.workspaceIndexTimeoutMs)
    }

    private createSnapshotDeps (): WorkspaceAnalysisSnapshotDependencies {
        return {
            workspaceIndexer: this.services.workspaceIndexer,
            pathSynchronizer: this.services.pathSynchronizer,
            pathResolver: this.services.pathResolver,
            fileInfoIndex: this.services.fileInfoIndex,
            documentManager: this.documents
        }
    }

    private async runTargetedFileAttempt (fileUri: string, fileKey: string): Promise<AttemptOutcome> {
        const openDoc = findOpenDocumentByCanonicalKey(this.documents, fileKey)
        const initialOpenVersion = openDoc?.version
        let failure: 'failed' | 'skipped' | undefined
        if (openDoc != null) {
            await this.raceCancel(this.services.documentIndexer.ensureDocumentParsed(openDoc))
            const postFlushOpen = findOpenDocumentByCanonicalKey(this.documents, fileKey)
            if (postFlushOpen == null || postFlushOpen.version !== initialOpenVersion) {
                return 'retry'
            }
            const entry = this.services.fileInfoIndex.getEntryByCanonicalKey(fileKey)
            if (entry?.lifecycleState !== 'open' || entry.indexedOpenVersion !== initialOpenVersion) {
                failure = 'failed'
            } else if (entry.status === 'skippedSizeLimit') {
                failure = 'skipped'
            } else if (entry.status !== 'ok' || entry.codeInfo == null) {
                failure = 'failed'
            }
        } else {
            await this.raceCancel(this.services.workspaceIndexer.awaitPendingMutations())
            await this.raceCancel(this.services.documentIndexer.awaitCloseReindexForUris([fileUri]))
            const { status } = await this.raceCancel(this.services.indexer.ensureClosedFileIndexedFromDisk(fileUri))
            if (status === 'stale') {
                return 'retry'
            }
            if (status === 'unavailable') {
                return this.unsupported('matlab_unavailable')
            }
            if (status !== 'ok') {
                failure = status === 'skippedSizeLimit' ? 'skipped' : 'failed'
            }
        }

        // Synchronous consistency section: capture evidence, query catalog, and verify freshness without awaits.
        const currentOpenAfterFlush = findOpenDocumentByCanonicalKey(this.documents, fileKey)
        if ((openDoc != null) !== (currentOpenAfterFlush != null)) {
            return 'retry'
        }
        if (openDoc != null && currentOpenAfterFlush != null && initialOpenVersion !== currentOpenAfterFlush.version) {
            return 'retry'
        }

        const entry = this.services.fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const snapGeneration = entry?.generation
        const snapSha256 = entry?.rawByteSha256
        const snapWasOpen = openDoc != null
        const snapOpenVersion = openDoc?.version

        const result = this.query({
            eligibleKeys: new Set(failure == null ? [fileKey] : []),
            failedFiles: failure === 'failed' ? [fileUri] : [],
            skippedFiles: failure === 'skipped' ? [fileUri] : []
        })

        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return this.unsupported('matlab_unavailable')
        }

        const verifyOpenDoc = findOpenDocumentByCanonicalKey(this.documents, fileKey)
        const verifyEntry = this.services.fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const unchanged =
            snapWasOpen === (verifyOpenDoc != null) &&
            (!snapWasOpen || verifyOpenDoc?.version === snapOpenVersion) &&
            verifyEntry?.generation === snapGeneration &&
            verifyEntry?.rawByteSha256 === snapSha256

        if (unchanged && !snapWasOpen && failure == null && result.files.length > 0) ReadLeases.confirm('file')
        return unchanged ? result : 'retry'
    }

    private async runWorkspaceAttempt (config: Settings, classDefFolder?: string): Promise<AttemptOutcome> {
        const { workspaceIndexer, fileInfoIndex, documentIndexer } = this.services
        const { scope } = this.params
        const inScope = (uri: string): boolean => {
            if (classDefFolder != null) {
                return classifyClassFolderRelation(uri, classDefFolder) === 'direct_method'
            }
            return scope.kind !== 'directory' || isPathWithinFolder(uri, scope.uri)
        }

        // Capture open document versions BEFORE flushing so edits or newly opened documents
        // arriving during ensureAllOpenDocumentsIndexed or ensureWorkspaceIndexed trigger a retry.
        const openVersionsBeforeFlush = new Map<string, number>()
        for (const doc of this.documents.all()) {
            openVersionsBeforeFlush.set(canonicalFileKey(doc.uri), doc.version)
        }
        await this.raceCancel(documentIndexer.ensureAllOpenDocumentsIndexed(this.documents.all()))

        let wsState: WorkspaceIndexState
        try {
            wsState = await this.raceCancel(workspaceIndexer.ensureWorkspaceIndexed(this.getWorkspaceIndexTimeoutMs(config)))
        } catch (err: unknown) {
            if (err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled) {
                throw err
            }
            this.throwIfCancelled()
            const limitation = err instanceof WorkspaceIndexTimeoutError ? 'indexing_timeout' : 'indexing_failed'
            return this.query({ eligibleKeys: new Set(), failedFiles: [], skippedFiles: [] }, new Set([limitation]))
        }

        // If any open document was opened, closed, or edited while flushing or ensureWorkspaceIndexed
        // was in flight, or if any open eligible document is not indexed at its current version,
        // retry so the next attempt flushes the updated open buffer instead of misclassifying it as failed.
        const currentDocsAfterBarrier = this.documents.all()
        if (currentDocsAfterBarrier.length !== openVersionsBeforeFlush.size) {
            return 'retry'
        }
        for (const doc of currentDocsAfterBarrier) {
            const key = canonicalFileKey(doc.uri)
            if (openVersionsBeforeFlush.get(key) !== doc.version) {
                return 'retry'
            }
            if (workspaceIndexer.isUriEligibleForWorkspace(doc.uri, config)) {
                const openEntry = fileInfoIndex.getEntryByCanonicalKey(key)
                if (openEntry?.lifecycleState !== 'open' || openEntry.indexedOpenVersion !== doc.version) {
                    return 'retry'
                }
            }
        }

        if (wsState.state === 'idle') {
            return this.unsupported('indexing_disabled')
        }
        if (wsState.state === 'failed') {
            return this.query({
                eligibleKeys: new Set(),
                failedFiles: wsState.failedFiles.filter(inScope),
                skippedFiles: wsState.skippedFiles.filter(inScope)
            }, new Set(['indexing_failed']))
        }

        // Capture, project and verify one workspace snapshot without intervening awaits.
        if (scope.kind !== 'workspace') {
            const roots = workspaceIndexer.getWorkspaceFolderUris()
            if (roots.length > 0 && !roots.some(root => isPathWithinFolder(scope.uri, root))) {
                return this.unsupported('outside_workspace')
            }
        }

        const snapshotDeps = this.createSnapshotDeps()
        const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, { workspaceState: wsState })
        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager: this.documents, fileInfoIndex, workspaceIndexer
        })

        const failedFiles = eligible.failedFiles.filter(inScope)
        const skippedFiles = eligible.skippedFiles.filter(inScope)
        if (scope.kind === 'file') {
            const key = canonicalFileKey(scope.uri)
            const tracked = eligible.keysToIndex.has(key) ||
                failedFiles.some(uri => canonicalFileKey(uri) === key) ||
                skippedFiles.some(uri => canonicalFileKey(uri) === key)
            if (!tracked) {
                return this.unsupported('not_indexed')
            }
        }

        const limitations = new Set<SymbolQueryLimitation>()
        if (eligible.discoveryError != null) {
            limitations.add('workspace_discovery')
        }
        if (classDefFolder != null) {
            const folder = workspaceIndexer.getClassFolderErrorState(classDefFolder)
            if (folder.status === 'partial') {
                limitations.add('workspace_discovery')
            } else if (folder.status !== 'ok') {
                limitations.add('indexing_failed')
            }
        }

        let eligibleKeys = eligible.keysToIndex
        if (scope.kind !== 'workspace') {
            const requestedFolder = prepareCanonicalFolderKey(classDefFolder ?? scope.uri)
            const filtered = new Set<string>()
            for (const key of eligibleKeys) {
                if (classifyCanonicalFileKey(key, requestedFolder) === 'outside') {
                    continue
                }
                if (scope.kind === 'directory' || inScope(keyToPathCandidate(key, fileInfoIndex))) {
                    filtered.add(key)
                }
            }
            eligibleKeys = filtered
        }

        const result = this.query({ eligibleKeys, failedFiles, skippedFiles }, limitations)
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return this.unsupported('matlab_unavailable')
        }
        return isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps) ? result : 'retry'
    }
}
