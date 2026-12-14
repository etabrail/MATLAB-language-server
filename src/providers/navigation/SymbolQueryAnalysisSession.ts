// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    LSPErrorCodes,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import Indexer from '../../indexing/Indexer'
import MatlabSymbolCatalog, {
    makePartialEmptySymbolQueryResult,
    makeUnsupportedSymbolQueryResult,
    SymbolQueryParams,
    SymbolQueryResult
} from '../../indexing/MatlabSymbolCatalog'
import { parseMatlabPathContext } from '../../indexing/MatlabSymbolTree'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshotDependencies
} from '../../indexing/WorkspaceAnalysisSnapshot'
import ConfigurationManager, { Settings } from '../../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import PathResolver from './PathResolver'

export type SymbolQueryDocumentIndexer = Pick<
DocumentIndexer,
'ensureAllOpenDocumentsIndexed' | 'ensureDocumentParsed' | 'awaitCloseReindexForUris'
>

export type SymbolQueryWorkspaceIndexer = Pick<
WorkspaceIndexer,
| 'ensureWorkspaceIndexed'
| 'awaitPendingMutations'
| 'getState'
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

type AttemptOutcome =
    | { readonly kind: 'result', readonly result: SymbolQueryResult }
    | { readonly kind: 'retry' }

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
    private static readonly DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000

    constructor (
        private readonly services: SymbolQueryAnalysisServices,
        private readonly params: SymbolQueryParams,
        private readonly documents: TextDocuments<TextDocument>
    ) {}

    async run (): Promise<SymbolQueryResult> {
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return makeUnsupportedSymbolQueryResult(
                this.params.scope.kind,
                this.params.view,
                'MATLAB is not connected.'
            )
        }

        if (this.params.scope.kind === 'file') {
            const fileUri = this.params.scope.uri
            const fileKey = canonicalFileKey(fileUri)
            const ctx = parseMatlabPathContext(fileUri)
            const needsLogicalClassSiblings =
                this.params.view === 'logical' &&
                !ctx.isPrivate &&
                ctx.isClassdefFile &&
                this.params.depth > 0

            if (needsLogicalClassSiblings) {
                const config = await ConfigurationManager.getConfiguration()
                if (!config.indexWorkspace) {
                    return makeUnsupportedSymbolQueryResult(
                        'file',
                        'logical',
                        'MATLAB workspace indexing (indexWorkspace) is disabled; logical @Class symbol queries require workspace indexing.'
                    )
                }

                const fileFsPath = tryGetNormalizedFsPath(fileUri)
                if (fileFsPath == null) {
                    throw new ResponseError(
                        ErrorCodes.InvalidParams,
                        'Invalid matlab/querySymbols parameters: scope.uri must resolve to a valid local filesystem path.'
                    )
                }
                const classDefFolder = toCanonicalFileUri(dirnameNormalizedPath(fileFsPath))

                return await this.executeWithAttempts(
                    async () => await this.runLogicalClassAttempt(fileUri, fileKey, classDefFolder, config),
                    'Workspace files changed during symbol query; retry request.'
                )
            }

            return await this.executeWithAttempts(
                async () => await this.runTargetedFileAttempt(fileUri, fileKey),
                'Target file changed during symbol query; retry request.'
            )
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return makeUnsupportedSymbolQueryResult(
                this.params.scope.kind,
                this.params.view,
                'MATLAB workspace indexing (indexWorkspace) is disabled.'
            )
        }

        return await this.executeWithAttempts(
            async () => await this.runWorkspaceOrDirectoryAttempt(config),
            'Workspace files changed during symbol query; retry request.'
        )
    }

    private async executeWithAttempts (
        runAttempt: () => Promise<AttemptOutcome>,
        exhaustedMessage: string
    ): Promise<SymbolQueryResult> {
        for (let attempt = 0; attempt < SymbolQueryAnalysisSession.MAX_ATTEMPTS; attempt++) {
            const outcome = await runAttempt()
            if (outcome.kind === 'result') {
                return outcome.result
            }
        }

        throw new ResponseError(LSPErrorCodes.ContentModified, exhaustedMessage)
    }

    private getWorkspaceIndexTimeoutMs (): number {
        return this.services.workspaceIndexTimeoutMs ?? SymbolQueryAnalysisSession.DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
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
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    this.params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }
        }

        const openDoc = findOpenDocumentByCanonicalKey(this.documents, fileKey)
        let directFailureReason: string | undefined
        let directSkippedReason: string | undefined

        if (openDoc != null) {
            await this.services.documentIndexer.ensureDocumentParsed(openDoc)
            const entry = this.services.fileInfoIndex.getEntryByCanonicalKey(fileKey)
            const isCurrentOpenVersion =
                entry != null &&
                entry.lifecycleState === 'open' &&
                entry.indexedOpenVersion === openDoc.version
            if (!isCurrentOpenVersion) {
                directFailureReason = entry?.errorInfo ?? 'Open MATLAB document could not be indexed at its current version.'
            } else if (entry.status === 'skippedSizeLimit') {
                directSkippedReason = entry.errorInfo ?? 'File exceeded maxFileSizeForAnalysis.'
            } else if (entry.status !== 'ok' || entry.codeInfo == null) {
                directFailureReason = entry.errorInfo ?? 'Failed to parse open MATLAB document.'
            }
        } else {
            await this.services.workspaceIndexer.awaitPendingMutations()
            await this.services.documentIndexer.awaitCloseReindexForUris([fileUri])
            const indexRes = await this.services.indexer.ensureClosedFileIndexedFromDisk(fileUri)
            if (indexRes.status === 'stale') {
                return { kind: 'retry' }
            }
            if (indexRes.status === 'unavailable') {
                return {
                    kind: 'result',
                    result: makeUnsupportedSymbolQueryResult(
                        'file',
                        this.params.view,
                        indexRes.errorInfo ?? 'MATLAB MVM is not ready.'
                    )
                }
            }
            if (indexRes.status === 'deleted') {
                directFailureReason = 'Requested file does not exist on disk.'
            } else if (indexRes.status === 'skippedSizeLimit') {
                directSkippedReason = indexRes.errorInfo ?? 'File exceeded maxFileSizeForAnalysis.'
            } else if (indexRes.status === 'error') {
                directFailureReason = indexRes.errorInfo ?? 'Failed to index MATLAB file from disk.'
            }
        }

        // Synchronous consistency section: capture evidence, query catalog, and verify freshness without awaits.
        const currentOpenAfterFlush = findOpenDocumentByCanonicalKey(this.documents, fileKey)
        if ((openDoc != null) !== (currentOpenAfterFlush != null)) {
            return { kind: 'retry' }
        }
        if (openDoc != null && currentOpenAfterFlush != null && openDoc.version !== currentOpenAfterFlush.version) {
            return { kind: 'retry' }
        }

        const entry = this.services.fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const snapGeneration = entry?.generation
        const snapSha256 = entry?.rawByteSha256
        const snapWasOpen = openDoc != null
        const snapOpenVersion = openDoc?.version

        let result: SymbolQueryResult
        if (directSkippedReason != null) {
            result = makePartialEmptySymbolQueryResult('file', this.params.view, directSkippedReason, [], [fileUri])
        } else if (directFailureReason != null) {
            result = makePartialEmptySymbolQueryResult('file', this.params.view, directFailureReason, [fileUri], [])
        } else {
            const catalog = MatlabSymbolCatalog.build({
                eligibleKeys: new Set<string>([fileKey]),
                failedFiles: [],
                skippedFiles: [],
                fileInfoIndex: this.services.fileInfoIndex
            })
            result = catalog.query({
                scopeKind: 'file',
                view: this.params.view,
                selector: this.params.selector,
                includeKinds: this.params.includeKinds,
                excludeKinds: this.params.excludeKinds,
                depth: this.params.depth,
                rootFileKey: fileKey
            })
        }

        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    this.params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }
        }

        const verifyOpenDoc = findOpenDocumentByCanonicalKey(this.documents, fileKey)
        const verifyEntry = this.services.fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const unchanged =
            snapWasOpen === (verifyOpenDoc != null) &&
            (!snapWasOpen || verifyOpenDoc?.version === snapOpenVersion) &&
            verifyEntry?.generation === snapGeneration &&
            verifyEntry?.rawByteSha256 === snapSha256

        if (!unchanged) {
            return { kind: 'retry' }
        }

        return { kind: 'result', result }
    }

    private async runLogicalClassAttempt (
        fileUri: string,
        fileKey: string,
        classDefFolder: string,
        config: Settings
    ): Promise<AttemptOutcome> {
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'MATLAB disconnected during symbol query.'
                )
            }
        }

        await this.services.documentIndexer.ensureAllOpenDocumentsIndexed(this.documents.all())

        let wsState: WorkspaceIndexState
        try {
            wsState = await this.services.workspaceIndexer.ensureWorkspaceIndexed(this.getWorkspaceIndexTimeoutMs())
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            return {
                kind: 'result',
                result: makePartialEmptySymbolQueryResult('file', 'logical', msg)
            }
        }

        if (wsState.state === 'idle') {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'Workspace indexing is disabled or unsupported by the client.'
                )
            }
        }
        if (wsState.state === 'failed') {
            return {
                kind: 'result',
                result: makePartialEmptySymbolQueryResult(
                    'file',
                    'logical',
                    wsState.error ?? 'Workspace indexing failed.',
                    wsState.failedFiles.filter(u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method'),
                    wsState.skippedFiles.filter(u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method')
                )
            }
        }

        // Synchronous consistency section: capture snapshot, query catalog, and verify freshness without awaits.
        const workspaceRoots = this.services.workspaceIndexer.getWorkspaceFolderUris()
        if (
            workspaceRoots.length > 0 &&
            !workspaceRoots.some(root => isPathWithinFolder(fileUri, root))
        ) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'Requested @Class file is outside the indexed workspace folders.'
                )
            }
        }

        const snapshotDeps = this.createSnapshotDeps()
        const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
            workspaceEpoch: wsState.epoch,
            classDefFolder
        })

        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager: this.documents,
            fileInfoIndex: this.services.fileInfoIndex,
            workspaceIndexer: this.services.workspaceIndexer
        })

        const inClassFailed = eligible.failedFiles.filter(
            u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method'
        )
        const inClassSkipped = eligible.skippedFiles.filter(
            u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method'
        )
        const targetIsTracked =
            eligible.keysToIndex.has(fileKey) ||
            inClassFailed.some(u => canonicalFileKey(u) === fileKey) ||
            inClassSkipped.some(u => canonicalFileKey(u) === fileKey)

        if (!targetIsTracked) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'Requested @Class file is not within the eligible indexed workspace.'
                )
            }
        }

        const classEligibleKeys = new Set<string>()
        for (const key of eligible.keysToIndex) {
            const candidate = keyToPathCandidate(key, this.services.fileInfoIndex)
            if (classifyClassFolderRelation(candidate, classDefFolder) === 'direct_method') {
                classEligibleKeys.add(key)
            }
        }

        const errorParts: string[] = []
        if (wsState.state === 'partial') {
            if (wsState.error != null) {
                errorParts.push(wsState.error)
            } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                errorParts.push('Workspace discovery completed with partial results.')
            }
        }
        const folderErr = this.services.workspaceIndexer.getClassFolderErrorState(classDefFolder)
        if (folderErr.status !== 'ok' && folderErr.error != null && !errorParts.includes(folderErr.error)) {
            errorParts.push(folderErr.error)
        }
        const discoveryError = errorParts.length > 0 ? errorParts.join('; ') : undefined

        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: classEligibleKeys,
            failedFiles: inClassFailed,
            skippedFiles: inClassSkipped,
            discoveryError,
            fileInfoIndex: this.services.fileInfoIndex
        })

        const result = catalog.query({
            scopeKind: 'file',
            view: 'logical',
            selector: this.params.selector,
            includeKinds: this.params.includeKinds,
            excludeKinds: this.params.excludeKinds,
            depth: this.params.depth,
            rootFileKey: fileKey
        })

        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'MATLAB disconnected during symbol query.'
                )
            }
        }
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
            return { kind: 'retry' }
        }

        return { kind: 'result', result }
    }

    private async runWorkspaceOrDirectoryAttempt (config: Settings): Promise<AttemptOutcome> {
        const scopeKind = this.params.scope.kind
        const dirUri = this.params.scope.kind === 'directory' ? this.params.scope.uri : null

        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    scopeKind,
                    this.params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }
        }

        await this.services.documentIndexer.ensureAllOpenDocumentsIndexed(this.documents.all())

        let wsState: WorkspaceIndexState
        try {
            wsState = await this.services.workspaceIndexer.ensureWorkspaceIndexed(this.getWorkspaceIndexTimeoutMs())
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            return {
                kind: 'result',
                result: makePartialEmptySymbolQueryResult(scopeKind, this.params.view, msg)
            }
        }

        if (wsState.state === 'idle') {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    scopeKind,
                    this.params.view,
                    'Workspace indexing is disabled or unsupported by the client.'
                )
            }
        }
        if (wsState.state === 'failed') {
            const failed = dirUri != null
                ? wsState.failedFiles.filter(u => isPathWithinFolder(u, dirUri))
                : wsState.failedFiles
            const skipped = dirUri != null
                ? wsState.skippedFiles.filter(u => isPathWithinFolder(u, dirUri))
                : wsState.skippedFiles
            return {
                kind: 'result',
                result: makePartialEmptySymbolQueryResult(
                    scopeKind,
                    this.params.view,
                    wsState.error ?? 'Workspace indexing failed.',
                    failed,
                    skipped
                )
            }
        }

        // Synchronous consistency section: capture snapshot, query catalog, and verify freshness without awaits.
        if (dirUri != null) {
            const workspaceRoots = this.services.workspaceIndexer.getWorkspaceFolderUris()
            if (
                workspaceRoots.length > 0 &&
                !workspaceRoots.some(root => isPathWithinFolder(dirUri, root))
            ) {
                return {
                    kind: 'result',
                    result: makeUnsupportedSymbolQueryResult(
                        'directory',
                        this.params.view,
                        'Requested directory is outside the indexed workspace folders.'
                    )
                }
            }
        }

        const snapshotDeps = this.createSnapshotDeps()
        const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
            workspaceEpoch: wsState.epoch
        })

        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager: this.documents,
            fileInfoIndex: this.services.fileInfoIndex,
            workspaceIndexer: this.services.workspaceIndexer
        })

        let scopedKeys: ReadonlySet<string> = eligible.keysToIndex
        let scopedFailed: readonly string[] = eligible.failedFiles
        let scopedSkipped: readonly string[] = eligible.skippedFiles

        if (dirUri != null) {
            const filteredKeys = new Set<string>()
            for (const key of eligible.keysToIndex) {
                const candidate = keyToPathCandidate(key, this.services.fileInfoIndex)
                if (isPathWithinFolder(candidate, dirUri)) {
                    filteredKeys.add(key)
                }
            }
            scopedKeys = filteredKeys
            scopedFailed = eligible.failedFiles.filter(u => isPathWithinFolder(u, dirUri))
            scopedSkipped = eligible.skippedFiles.filter(u => isPathWithinFolder(u, dirUri))
        }

        let discoveryError: string | undefined
        if (wsState.state === 'partial') {
            if (wsState.error != null) {
                discoveryError = wsState.error
            } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                discoveryError = 'Workspace discovery completed with partial results.'
            }
        }

        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: scopedKeys,
            failedFiles: scopedFailed,
            skippedFiles: scopedSkipped,
            discoveryError,
            fileInfoIndex: this.services.fileInfoIndex
        })

        const result = catalog.query({
            scopeKind,
            view: this.params.view,
            selector: this.params.selector,
            includeKinds: this.params.includeKinds,
            excludeKinds: this.params.excludeKinds,
            depth: this.params.depth
        })

        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return {
                kind: 'result',
                result: makeUnsupportedSymbolQueryResult(
                    scopeKind,
                    this.params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }
        }
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
            return { kind: 'retry' }
        }

        return { kind: 'result', result }
    }
}
