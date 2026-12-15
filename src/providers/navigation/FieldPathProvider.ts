// Copyright 2026 The MathWorks, Inc.

import {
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
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    describeStructShape,
    FindFieldPathUsagesOptions,
    FieldPathUsagesWithStatusResult,
    findFieldPathUsages,
    makeUnsupportedResult,
    makeUnsupportedStructShapeResult
} from '../../indexing/FieldPathEngine'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import { encodeStructShape, StructShapeWithStatusResult } from './StructShapeResponse'
import { BoundPositionTarget, parseFieldPathUsagesParams, parseStructShapeParams } from './MatlabNavigationProtocol'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'

export type FieldPathWorkspaceIndexer = Pick<WorkspaceIndexer, 'ensureWorkspaceIndexed' | 'getState' | 'getMutationEpoch' | 'getWorkspaceFolderUris' | 'isUriEligibleForWorkspace'>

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

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000

class FieldPathProvider {
    constructor (private readonly deps: FieldPathProviderDependencies) {}

    /**
     * Handles custom `matlab/fieldPathUsagesWithStatus` requests returning cross-file
     * struct field-path producers, readers, and existence checks with per-category
     * tri-state completeness (`complete | partial | unsupported`).
     */
    async handleFieldPathUsagesWithStatusRequest (
        raw: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<FieldPathUsagesWithStatusResult> {
        const { target } = parseFieldPathUsagesParams(raw)
        return await this.runWithWorkspaceSnapshot(target, documentManager, options, makeUnsupportedResult, findFieldPathUsages)
    }

    async handleStructShapeWithStatusRequest (
        raw: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<StructShapeWithStatusResult> {
        const { target, maxDepth } = parseStructShapeParams(raw)
        const analysis = await this.runWithWorkspaceSnapshot(
            target,
            documentManager,
            options,
            reason => makeUnsupportedStructShapeResult(reason, maxDepth),
            async context => await describeStructShape({ ...context, maxDepth })
        )
        return encodeStructShape(analysis)
    }

    private async runWithWorkspaceSnapshot<T> (
        target: BoundPositionTarget,
        documentManager: TextDocuments<TextDocument>,
        options: BoundAnalysisOptions | undefined,
        makeUnsupported: (reason: string) => T,
        execute: (ctx: FindFieldPathUsagesOptions) => Promise<T>
    ): Promise<T> {
        return await this.deps.navigation.runBoundAnalysis(target, documentManager, options, async guard => {
            const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
            if (matlabConnection == null) {
                LifecycleNotificationHelper.notifyMatlabRequirement()
                throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
            }

            guard.beginSession()
            const config = await ConfigurationManager.getConfiguration()
            if (!config.indexWorkspace) {
                return makeUnsupported(
                    'MATLAB workspace indexing (indexWorkspace) is disabled; cross-file field-path analysis requires workspace indexing.'
                )
            }

            const envInfo = await this.deps.renameEnvProvider.getEnvironmentInfo()
            const inheritNestedImports = envInfo != null ? envInfo.isR2019bOrLater : true
            const missingReleaseEnv = envInfo == null

            const { canonicalUri } = await guard.prepare()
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

            let wsState: WorkspaceIndexState
            try {
                wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                if (err instanceof ResponseError) throw err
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

            let discoveryError: string | undefined
            if (wsState.state === 'partial') {
                if (wsState.error != null) {
                    discoveryError = wsState.error
                } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                    discoveryError = 'Workspace discovery completed with partial results.'
                }
            }

            return await execute({
                targetUri: canonicalUri,
                position: target.position,
                eligibleKeys: eligible.keysToIndex,
                failedFiles: eligible.failedFiles,
                skippedFiles: eligible.skippedFiles,
                discoveryError,
                missingReleaseEnv,
                deps: {
                    fileInfoIndex: this.deps.fileInfoIndex,
                    pathResolver: this.deps.pathResolver,
                    externalMetadataProvider: this.deps.externalMetadataProvider,
                    pathEpoch,
                    isUriInWorkspace,
                    inheritNestedImports
                }
            })
        })
    }
}

export default FieldPathProvider
