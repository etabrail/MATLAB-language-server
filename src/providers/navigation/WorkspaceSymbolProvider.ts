// Copyright 2026 The MathWorks, Inc.

import {
    LSPErrorCodes,
    ResponseError,
    SymbolInformation,
    TextDocuments,
    WorkspaceSymbolParams
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import {
    captureWorkspaceAnalysisSnapshot,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    collectWorkspaceSymbols,
    makeUnsupportedWorkspaceSymbolsResult,
    WorkspaceSymbolsWithStatusResult
} from '../../indexing/WorkspaceSymbolEngine'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'

export interface WorkspaceSymbolsWithStatusParams {
    readonly query?: string
}

export interface WorkspaceSymbolProviderDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly documentIndexer: DocumentIndexer
    readonly workspaceIndexer?: WorkspaceIndexer
    readonly pathSynchronizer?: PathSynchronizer
    readonly pathResolver?: PathResolver
    readonly workspaceIndexTimeoutMs?: number
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2

class WorkspaceSymbolProvider {
    constructor (private readonly deps: WorkspaceSymbolProviderDependencies) {}

    /**
     * Handles standard LSP `workspace/symbol` requests (e.g. VS Code Ctrl+T / Cmd+T).
     *
     * Strictly passive: never launches MATLAB, never blocks on startup, and returns `[]`
     * when MATLAB is disconnected, `indexWorkspace` is disabled, or the workspace index is idle/failed.
     */
    async handleWorkspaceSymbolRequest (
        params: WorkspaceSymbolParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolInformation[]> {
        if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
            return []
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return []
        }

        const workspaceIndexer = this.deps.workspaceIndexer
        if (workspaceIndexer == null) {
            return []
        }

        const wsState = workspaceIndexer.getState()
        if (wsState.state === 'idle' || wsState.state === 'failed') {
            return []
        }

        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager,
            fileInfoIndex: this.deps.fileInfoIndex,
            workspaceIndexer
        })

        const result = collectWorkspaceSymbols({
            query: params.query ?? '',
            eligibleKeys: eligible.keysToIndex,
            failedFiles: eligible.failedFiles,
            skippedFiles: eligible.skippedFiles,
            fileInfoIndex: this.deps.fileInfoIndex,
            caseInsensitive: true
        })

        return result.symbols.map(entry =>
            SymbolInformation.create(
                entry.qualifiedName ?? entry.name,
                entry.kind,
                entry.range,
                entry.uri,
                entry.containerName
            )
        )
    }

    /**
     * Handles custom `matlab/workspaceSymbolsWithStatus` requests returning a conservative
     * superset of indexed workspace symbols together with tri-state completeness status
     * (`complete | partial | unsupported`) verified against an immutable workspace snapshot.
     */
    async handleWorkspaceSymbolsWithStatusRequest (
        params: WorkspaceSymbolsWithStatusParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<WorkspaceSymbolsWithStatusResult> {
        if (this.deps.workspaceIndexer == null || this.deps.pathSynchronizer == null) {
            return makeUnsupportedWorkspaceSymbolsResult(
                'Workspace indexing services are not initialized.'
            )
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return makeUnsupportedWorkspaceSymbolsResult(
                'MATLAB workspace indexing (indexWorkspace) is disabled.'
            )
        }

        if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
            return makeUnsupportedWorkspaceSymbolsResult(
                'MATLAB is not connected.'
            )
        }

        const workspaceIndexer = this.deps.workspaceIndexer
        const pathSynchronizer = this.deps.pathSynchronizer
        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
        const query = params?.query ?? ''

        const snapshotDeps = {
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager
        }

        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedWorkspaceSymbolsResult(
                    'MATLAB disconnected during workspace symbol query.'
                )
            }

            // 1. Flush ALL open MATLAB documents inside every snapshot attempt
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

            // 2. Await single-flight workspace indexing barrier
            let wsState: WorkspaceIndexState
            try {
                wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                return {
                    status: 'partial',
                    reason: msg,
                    workspaceScope: 'closed_world_indexed_workspace',
                    symbols: [],
                    failedFiles: [],
                    skippedFiles: []
                }
            }

            if (wsState.state === 'idle') {
                return makeUnsupportedWorkspaceSymbolsResult(
                    'Workspace indexing is disabled or unsupported by the client.'
                )
            }
            if (wsState.state === 'failed') {
                return {
                    status: 'partial',
                    reason: wsState.error ?? 'Workspace indexing failed.',
                    workspaceScope: 'closed_world_indexed_workspace',
                    symbols: [],
                    failedFiles: [...wsState.failedFiles],
                    skippedFiles: [...wsState.skippedFiles]
                }
            }

            // 3. Capture immutable workspace snapshot
            const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
                workspaceEpoch: wsState.epoch
            })

            // 4. Reconcile eligible workspace files + open documents + failed/skipped files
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

            // 5. Collect workspace symbols from the shared hierarchical walker
            const result = collectWorkspaceSymbols({
                query,
                eligibleKeys: eligible.keysToIndex,
                failedFiles: eligible.failedFiles,
                skippedFiles: eligible.skippedFiles,
                discoveryError,
                fileInfoIndex: this.deps.fileInfoIndex,
                caseInsensitive: false
            })

            // 6. Verify MATLAB remained connected and workspace snapshot remained unchanged
            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedWorkspaceSymbolsResult(
                    'MATLAB disconnected during workspace symbol query.'
                )
            }
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }

            return result
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Workspace files changed during workspace symbol query; retry request.'
        )
    }
}

export default WorkspaceSymbolProvider
