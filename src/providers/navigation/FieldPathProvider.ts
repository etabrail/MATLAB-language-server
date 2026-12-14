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
    describeStructShape,
    FieldPathEngineDependencies,
    FieldPathUsagesWithStatusResult,
    findFieldPathUsages,
    makeUnsupportedResult,
    makeUnsupportedStructShapeResult,
    StructShapeWithStatusResult
} from '../../indexing/FieldPathEngine'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'

export interface FieldPathUsagesParams {
    readonly textDocument: TextDocumentIdentifier
    readonly position: Position
}

export interface StructShapeParams {
    readonly textDocument: TextDocumentIdentifier
    readonly position: Position
    readonly maxDepth?: number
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

interface WorkspaceSnapshotExecutionContext {
    readonly canonicalUri: string
    readonly eligibleKeys: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly discoveryError?: string
    readonly missingReleaseEnv: boolean
    readonly engineDeps: FieldPathEngineDependencies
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
        return await this.runWithWorkspaceSnapshot(
            params.textDocument.uri,
            documentManager,
            reason => makeUnsupportedResult(reason),
            async ctx => await findFieldPathUsages({
                targetUri: ctx.canonicalUri,
                position: params.position,
                eligibleKeys: ctx.eligibleKeys,
                failedFiles: ctx.failedFiles,
                skippedFiles: ctx.skippedFiles,
                discoveryError: ctx.discoveryError,
                missingReleaseEnv: ctx.missingReleaseEnv,
                deps: ctx.engineDeps
            })
        )
    }

    /**
     * Handles custom `matlab/structShapeWithStatus` requests returning a unified
     * cross-file produced & consumed struct contract tree with tri-state completeness.
     */
    async handleStructShapeWithStatusRequest (
        params: StructShapeParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<StructShapeWithStatusResult> {
        const maxDepth = typeof params.maxDepth === 'number' && Number.isInteger(params.maxDepth)
            ? Math.min(8, Math.max(1, params.maxDepth))
            : 4
        return await this.runWithWorkspaceSnapshot(
            params.textDocument.uri,
            documentManager,
            reason => makeUnsupportedStructShapeResult(reason, maxDepth),
            async ctx => await describeStructShape({
                targetUri: ctx.canonicalUri,
                position: params.position,
                maxDepth,
                eligibleKeys: ctx.eligibleKeys,
                failedFiles: ctx.failedFiles,
                skippedFiles: ctx.skippedFiles,
                discoveryError: ctx.discoveryError,
                missingReleaseEnv: ctx.missingReleaseEnv,
                deps: ctx.engineDeps
            })
        )
    }

    private async runWithWorkspaceSnapshot<T> (
        uri: string,
        documentManager: TextDocuments<TextDocument>,
        makeUnsupported: (reason: string) => T,
        execute: (ctx: WorkspaceSnapshotExecutionContext) => Promise<T>
    ): Promise<T> {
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
            return makeUnsupported(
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

        const canonicalUri = toCanonicalFileUri(uri)
        const targetKey = canonicalFileKey(canonicalUri)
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
                return makeUnsupported(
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

            // 5b. Verify every eligible open document (including the target) is indexed at its
            // current editor buffer version before executing analysis; retry if any changed
            // during workspace indexing or MATLAB path readiness awaits.
            let hasStaleOpenDocument = false
            for (const doc of documentManager.all()) {
                const docKey = canonicalFileKey(toCanonicalFileUri(doc.uri))
                if (!eligible.keysToIndex.has(docKey) && docKey !== targetKey) {
                    continue
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(docKey)
                if (entry == null) {
                    hasStaleOpenDocument = true
                    break
                }
                if (entry.lifecycleState === 'open' && entry.indexedOpenVersion !== doc.version) {
                    hasStaleOpenDocument = true
                    break
                }
            }
            if (hasStaleOpenDocument) {
                continue
            }

            let discoveryError: string | undefined
            if (wsState.state === 'partial') {
                if (wsState.error != null) {
                    discoveryError = wsState.error
                } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                    discoveryError = 'Workspace discovery completed with partial results.'
                }
            }

            // 6. Execute directed value-version analysis
            const result = await execute({
                canonicalUri,
                eligibleKeys: eligible.keysToIndex,
                failedFiles: eligible.failedFiles,
                skippedFiles: eligible.skippedFiles,
                discoveryError,
                missingReleaseEnv,
                engineDeps: {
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
