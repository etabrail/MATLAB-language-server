// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    ResponseError,
    TextDocumentIdentifier,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import { ExternalClassMetadataProvider } from '../../indexing/ClassHierarchyIndex'
import {
    captureWorkspaceAnalysisSnapshot,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    FieldPathUsagesWithStatusResult,
    findFieldPathUsages,
    makeUnsupportedResult
} from '../../indexing/FieldPathEngine'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import {
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'

export interface FieldPathUsagesParams {
    readonly textDocument: TextDocumentIdentifier
    readonly position: Position
}

export interface FieldPathProviderDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly indexer: Indexer
    readonly documentIndexer: DocumentIndexer
    readonly pathResolver: PathResolver
    readonly workspaceIndexer?: WorkspaceIndexer
    readonly pathSynchronizer?: PathSynchronizer
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly renameEnvProvider?: RenameEnvironmentProvider
    readonly workspaceIndexTimeoutMs?: number
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2

class FieldPathProvider {
    constructor (private readonly deps: FieldPathProviderDependencies) {}

    /**
     * Handles custom `matlab/fieldPathUsagesWithStatus` requests returning cross-file
     * struct field-path producers, readers, and existence checks with per-category
     * tri-state completeness (`complete | partial | unsupported`).
     */
    async handleFieldPathUsagesWithStatusRequest (
        params: FieldPathUsagesParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<FieldPathUsagesWithStatusResult> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        if (this.deps.workspaceIndexer == null || this.deps.pathSynchronizer == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Workspace cross-file indexing services are not initialized.'
            )
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return makeUnsupportedResult(
                'MATLAB workspace indexing (indexWorkspace) is disabled; cross-file field-path analysis requires workspace indexing.'
            )
        }

        let inheritNestedImports = true
        let missingReleaseEnv = false
        if (this.deps.renameEnvProvider != null) {
            const envInfo = await this.deps.renameEnvProvider.getEnvironmentInfo()
            if (envInfo != null) {
                inheritNestedImports = envInfo.isR2019bOrLater
            } else {
                missingReleaseEnv = true
            }
        }

        const canonicalUri = toCanonicalFileUri(params.textDocument.uri)
        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
        const workspaceIndexer = this.deps.workspaceIndexer
        const pathSynchronizer = this.deps.pathSynchronizer

        const snapshotDeps = {
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager
        }

        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            // 1. Flush ALL open MATLAB documents inside every snapshot attempt
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

            const refreshedTargetEntry = this.deps.fileInfoIndex.getEntry(canonicalUri)
            if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
                const reason = refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`
                throw new ResponseError(ErrorCodes.InternalError, reason)
            }

            // 2. Await single-flight workspace indexing barrier
            let wsState: WorkspaceIndexState
            try {
                wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, msg)
            }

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
            const workspaceRoots = typeof workspaceIndexer.getWorkspaceFolderUris === 'function'
                ? workspaceIndexer.getWorkspaceFolderUris()
                : []
            const workspaceRootPaths = workspaceRoots
                .map(u => tryGetNormalizedFsPath(u))
                .filter((p): p is string => p != null)
            const isUriInWorkspace = (uri: string): boolean => {
                if (workspaceRootPaths.length === 0) {
                    return this.deps.fileInfoIndex.getEntry(uri) != null
                }
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath == null) {
                    return false
                }
                return workspaceRootPaths.some(root => isPathWithinFolder(fsPath, root))
            }

            // 3. Await MATLAB CWD & search path synchronization
            let pathEpoch: number
            try {
                pathEpoch = await pathSynchronizer.ensurePathReady()
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
            }

            // 4. Capture immutable workspace snapshot
            const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
                workspaceEpoch: wsState.epoch,
                pathEpoch
            })

            // 5. Reconcile eligible workspace files + open documents + failed/skipped files
            const eligible = collectEligibleWorkspaceKeys(wsState, config, {
                documentManager,
                fileInfoIndex: this.deps.fileInfoIndex,
                workspaceIndexer
            })
            let discoveryError: string | undefined
            if (wsState.state === 'partial') {
                if (wsState.error != null) {
                    discoveryError = wsState.error
                } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                    discoveryError = 'Workspace discovery completed with partial results.'
                }
            }

            // 6. Execute directed value-version field-path analysis
            const result = await findFieldPathUsages({
                targetUri: canonicalUri,
                position: params.position,
                eligibleKeys: eligible.keysToIndex,
                failedFiles: eligible.failedFiles,
                skippedFiles: eligible.skippedFiles,
                discoveryError,
                missingReleaseEnv,
                deps: {
                    fileInfoIndex: this.deps.fileInfoIndex,
                    documentManager,
                    pathResolver: this.deps.pathResolver,
                    externalMetadataProvider: this.deps.externalMetadataProvider,
                    pathEpoch,
                    isUriInWorkspace,
                    inheritNestedImports
                }
            })

            // 7. Verify snapshot remained unchanged throughout analysis
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }

            return result
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Workspace files or MATLAB search path changed during field-path analysis; retry request.'
        )
    }
}

export default FieldPathProvider
