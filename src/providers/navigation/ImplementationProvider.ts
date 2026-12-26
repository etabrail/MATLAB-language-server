// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    ImplementationParams,
    Location,
    LSPErrorCodes,
    Position,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { ExternalClassMetadataProvider } from '../../indexing/ClassHierarchyIndex'
import {
    hasUtf8Bom,
    lspPositionToAnalysisPosition,
    shiftLocationsForOpenBom
} from '../../utils/PositionUtils'
import { findOpenDocumentByUri } from '../../indexing/MatlabSourceRecovery'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import {
    EMPTY_IMPLEMENTATION_DIAGNOSTICS,
    evaluateImplementations,
    ImplementationDependencies,
    ImplementationDiagnostics,
    ImplementationEvaluation
} from '../../indexing/ImplementationEngine'
import {
    captureWorkspaceAnalysisSnapshot,
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../indexing/WorkspaceAnalysisSnapshot'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import MatlabNavigationSession, { BoundAnalysisOptions } from '../../indexing/MatlabNavigationSession'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs } from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import { ImplementationsResult, parseImplementationsParams } from './MatlabNavigationProtocol'
import PathResolver from './PathResolver'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import { CURRENT_MIN_RELEASE } from '../../utils/DeprecationUtils'
import Logger from '../../logging/Logger'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import { canonicalFileKey, toCanonicalFileUri } from '../../utils/CanonicalUriUtils'

const MAX_SNAPSHOT_ATTEMPTS = 2

interface StandardImplementationResult extends ImplementationDiagnostics {
    readonly locations: Location[]
    readonly status: 'complete' | 'partial' | 'unsupported'
    readonly reason?: string
}

function unsupported (reason: string): StandardImplementationResult {
    return { status: 'unsupported', locations: [], reason, ...EMPTY_IMPLEMENTATION_DIAGNOSTICS }
}

function standardImplementationResult (evaluation: ImplementationEvaluation): StandardImplementationResult {
    if (evaluation.outcome === 'unsupported') return unsupported(evaluation.reason)

    const { diagnostics, discoveryError, unverifiedReasons, metadataError, limitations } = evaluation
    const { failedFiles, skippedFiles, unresolvedSuperclasses, cycles } = diagnostics
    const parts: string[] = []
    if (failedFiles.length > 0) {
        parts.push(`${failedFiles.length} workspace file(s) failed to index`)
    }
    if (skippedFiles.length > 0) {
        parts.push(`${skippedFiles.length} workspace file(s) skipped due to maxFileSizeForAnalysis`)
    }
    if (unresolvedSuperclasses.length > 0) {
        const names = Array.from(new Set(unresolvedSuperclasses.map(u => u.superclassName))).slice(0, 3)
        parts.push(`${unresolvedSuperclasses.length} unresolved superclass(es) (${names.join(', ')})`)
    }
    if (cycles.length > 0) {
        parts.push(`${cycles.length} inheritance cycle(s) detected`)
    }
    if (discoveryError != null) parts.push(discoveryError)
    if (metadataError != null) parts.push(metadataError)
    if (limitations.includes('release_unavailable')) {
        parts.push(`The MATLAB release is unknown or older than ${CURRENT_MIN_RELEASE}. Import precedence could not be verified`)
    }
    parts.push(...new Set(unverifiedReasons))
    const locations = evaluation.sites.map(site => site.location)
    return parts.length === 0
        ? { status: 'complete', locations, ...diagnostics }
        : { status: 'partial', locations, ...diagnostics, reason: `Implementation search is partial: ${parts.join('; ')}.` }
}

/** Run a standard editor lookup against an open document and a consistent workspace. */
export async function findImplementations (
    uri: string,
    position: Position,
    deps: ImplementationDependencies
): Promise<StandardImplementationResult> {
    const textDocument = findOpenDocumentByUri(deps.documentManager, uri)
    if (textDocument == null) {
        reportTelemetry(RequestType.Definition, 'No document')
        throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${uri}`)
    }

    const canonicalUri = toCanonicalFileUri(textDocument.uri)
    const flushedTarget = await deps.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
    const targetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
    if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        reportTelemetry(RequestType.Definition, 'File not indexed')
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    const config = await ConfigurationManager.getConfiguration()
    if (!config.indexWorkspace) {
        return unsupported('MATLAB find_implementations requires MATLAB.indexWorkspace to be enabled.')
    }

    const timeoutMs = resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)

    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        // 1. Capture open versions before flushing so mid-flush edits/opens trigger a retry
        const openVersionsBeforeFlush = new Map<string, number>()
        for (const doc of deps.documentManager.all()) {
            openVersionsBeforeFlush.set(canonicalFileKey(doc.uri), doc.version)
        }
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

        const refreshedTargetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
        if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
            const reason = refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`
            throw new ResponseError(ErrorCodes.InternalError, reason)
        }

        // 2. Await single-flight workspace indexing barrier
        let wsState: WorkspaceIndexState
        try {
            wsState = await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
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
            return unsupported('Workspace indexing is disabled or unsupported by the client.')
        }

        // 3. Await MATLAB CWD & search path synchronization
        let pathEpoch: number
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
        }

        // Verify no open document changed or was added/closed while barriers were in flight
        const currentOpenDocs = deps.documentManager.all()
        let openDocsStale = currentOpenDocs.length !== openVersionsBeforeFlush.size
        if (!openDocsStale) {
            for (const doc of currentOpenDocs) {
                const docKey = canonicalFileKey(doc.uri)
                if (openVersionsBeforeFlush.get(docKey) !== doc.version) {
                    openDocsStale = true
                    break
                }
                if (deps.workspaceIndexer.isUriEligibleForWorkspace(doc.uri, config)) {
                    const docEntry = deps.fileInfoIndex.getEntryByCanonicalKey(docKey)
                    if (docEntry == null || (docEntry.lifecycleState === 'open' && docEntry.indexedOpenVersion !== doc.version)) {
                        openDocsStale = true
                        break
                    }
                }
            }
        }
        if (openDocsStale) {
            continue
        }

        // 4. Capture immutable snapshot
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch
        })

        // 5. Evaluate single attempt
        const evaluation = await evaluateImplementations(
            canonicalUri,
            position,
            wsState,
            config,
            pathEpoch,
            snapshot,
            deps
        )

        // 6. Verify snapshot consistency post-computation; retry once on mid-query mutation
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            continue
        }

        return standardImplementationResult(evaluation)
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during implementation search.'
    )
}

class ImplementationProvider {
    private readonly navigationSession: MatlabNavigationSession

    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly fileInfoIndex: FileInfoIndex,
        private readonly indexer: Indexer,
        private readonly documentIndexer: DocumentIndexer,
        private readonly pathResolver: PathResolver,
        private readonly workspaceIndexer: WorkspaceIndexer,
        private readonly pathSynchronizer: PathSynchronizer,
        private readonly externalMetadataProvider?: ExternalClassMetadataProvider,
        private readonly renameEnvProvider?: RenameEnvironmentProvider
    ) {
        this.navigationSession = new MatlabNavigationSession({
            matlabLifecycleManager: this.matlabLifecycleManager,
            fileInfoIndex: this.fileInfoIndex,
            indexer: this.indexer,
            documentIndexer: this.documentIndexer,
            pathResolver: this.pathResolver,
            workspaceIndexer: this.workspaceIndexer,
            pathSynchronizer: this.pathSynchronizer,
            externalMetadataProvider: this.externalMetadataProvider,
            renameEnvProvider: this.renameEnvProvider
        })
    }

    async handleResolveImplementationsRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<ImplementationsResult> {
        const params = parseImplementationsParams(rawParams)
        return await this.navigationSession.resolveImplementations(params, documentManager, options)
    }

    private async resolveImplementationsForStandardLsp (
        params: ImplementationParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<StandardImplementationResult> {
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        const openDoc = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        const analysisPos = lspPositionToAnalysisPosition(params.position, hasUtf8Bom(openDoc))
        if (analysisPos == null) {
            return { locations: [], status: 'complete', ...EMPTY_IMPLEMENTATION_DIAGNOSTICS }
        }

        const releaseUnavailable = this.renameEnvProvider != null &&
            await this.renameEnvProvider.getEnvironmentInfo() == null
        const result = await findImplementations(
            params.textDocument.uri,
            analysisPos,
            {
                fileInfoIndex: this.fileInfoIndex,
                documentManager,
                documentIndexer: this.documentIndexer,
                workspaceIndexer: this.workspaceIndexer,
                pathSynchronizer: this.pathSynchronizer,
                pathResolver: this.pathResolver,
                indexer: this.indexer,
                externalMetadataProvider: this.externalMetadataProvider,
                releaseUnavailable
            }
        )
        return {
            ...result,
            locations: shiftLocationsForOpenBom(result.locations, documentManager)
        }
    }

    async handleImplementationRequest (
        params: ImplementationParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Location[]> {
        const result = await this.resolveImplementationsForStandardLsp(params, documentManager)
        if (result.status === 'partial' || result.status === 'unsupported') {
            Logger.warn(
                `textDocument/implementation returned ${result.status} results` +
                (result.reason != null ? `: ${result.reason}` : '')
            )
        }
        return result.locations
    }
}

export default ImplementationProvider
