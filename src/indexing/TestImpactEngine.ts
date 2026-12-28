// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, LSPErrorCodes, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { buildClassHierarchyIndex } from './ClassHierarchyIndex'
import {
    BoundAnalysisOptions,
    ConsistencyInvalidatedError,
    MultiBoundSourceGuard,
    NavigationSessionDependencies
} from './MatlabNavigationSession'
import MatlabSymbolCatalog from './MatlabSymbolCatalog'
import { ReferenceWorkspace } from './ReferenceFiles'
import {
    captureWorkspaceAnalysisSnapshot,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged
} from './WorkspaceAnalysisSnapshot'
import { WorkspaceIndexState, WorkspaceIndexTimeoutError } from './WorkspaceIndexer'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs, Settings } from '../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../lifecycle/LifecycleNotificationHelper'
import {
    TestImpactLimitation,
    TestImpactParams,
    TestImpactResult
} from '../providers/navigation/MatlabNavigationProtocol'
import { TestImpactReport } from './TestImpactReport'
import { TestImpactSeeds } from './TestImpactSeeds'
import { TestImpactGraph } from './TestImpactGraph'
import { TestImpactTraversal } from './TestImpactTraversal'

/**
 * Single-request MATLAB static test-impact engine running bounded reverse caller and
 * inheritance traversal against one consistent workspace snapshot and tracked read view.
 */
export async function resolveMatlabTestImpact (
    params: TestImpactParams,
    deps: NavigationSessionDependencies,
    documentManager: TextDocuments<TextDocument>,
    options?: BoundAnalysisOptions
): Promise<TestImpactResult> {
    if (options?.cancellationToken?.isCancellationRequested === true) {
        throw new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.')
    }
    if (deps.workspaceIndexer == null || deps.pathSynchronizer == null) {
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Workspace cross-file indexing services are not initialized.'
        )
    }
    if (await deps.matlabLifecycleManager.getMatlabConnection(true) == null) {
        LifecycleNotificationHelper.notifyMatlabRequirement()
        return { outcome: 'unsupported', code: 'matlab_unavailable' }
    }
    const initialConfig = await ConfigurationManager.getConfiguration()
    if (!initialConfig.indexWorkspace) {
        return { outcome: 'unsupported', code: 'indexing_disabled' }
    }

    const guard = new MultiBoundSourceGuard(deps, params.sources, documentManager, options?.cancellationToken)
    return await guard.run(async activeGuard => {
        return await runSingleTestImpactAttempt(params, deps, documentManager, activeGuard, initialConfig, options)
    }, result => result)
}

async function runSingleTestImpactAttempt (
    params: TestImpactParams,
    deps: NavigationSessionDependencies,
    documentManager: TextDocuments<TextDocument>,
    guard: MultiBoundSourceGuard,
    initialConfig: Settings,
    options?: BoundAnalysisOptions
): Promise<TestImpactResult> {
    guard.throwIfCancelled()

    const workspaceIndexer = deps.workspaceIndexer
    const pathSynchronizer = deps.pathSynchronizer
    if (workspaceIndexer == null || pathSynchronizer == null) {
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Workspace cross-file indexing services are not initialized.'
        )
    }

    if (await deps.matlabLifecycleManager.getMatlabConnection(true) == null) {
        LifecycleNotificationHelper.notifyMatlabRequirement()
        return { outcome: 'unsupported', code: 'matlab_unavailable' }
    }
    guard.beginSession()

    const config = await ConfigurationManager.getConfiguration() ?? initialConfig
    if (!config.indexWorkspace) {
        return { outcome: 'unsupported', code: 'indexing_disabled' }
    }

    options?.onAttempt?.()

    const missingReleaseEnv = deps.renameEnvProvider != null &&
        await deps.renameEnvProvider.getEnvironmentInfo() == null

    const preparedSeeds = await guard.prepareAllSources()

    // Flush open documents BEFORE ensureWorkspaceIndexed so workspace reconciliation sees
    // current open versions without triggering spurious partial/ConsistencyInvalidatedError churn.
    if (typeof deps.documentIndexer.ensureAllOpenDocumentsIndexed === 'function') {
        await deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
    } else if (typeof deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
        await deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
    }

    const report = new TestImpactReport(params.seeds.length)
    const timeoutMs = resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)
    let wsState: WorkspaceIndexState
    try {
        wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
    } catch (err: unknown) {
        if (err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled) {
            throw err
        }
        const limitation: TestImpactLimitation = err instanceof WorkspaceIndexTimeoutError
            ? 'indexing_timeout'
            : 'indexing_failed'
        return report.indexingFailure(limitation)
    }

    if (wsState.state === 'idle') {
        return { outcome: 'unsupported', code: 'indexing_disabled' }
    }
    if (wsState.state === 'failed') {
        report.recordFiles(wsState)
        return report.indexingFailure('indexing_failed')
    }

    // Re-check any open documents edited while ensureWorkspaceIndexed was in flight
    if (typeof deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
        await deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
    }

    let pathEpoch: number
    try {
        pathEpoch = await pathSynchronizer.ensurePathReady()
    } catch (err: unknown) {
        if (err instanceof ResponseError) throw err
        throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${String(err)}`)
    }

    const tracker = await guard.createTracker(pathEpoch, preparedSeeds)

    const eligible = collectEligibleWorkspaceKeys(wsState, config, {
        documentManager,
        fileInfoIndex: deps.fileInfoIndex,
        workspaceIndexer,
        trackedView: tracker
    })

    const snapshotDeps = {
        workspaceIndexer,
        pathSynchronizer,
        pathResolver: deps.pathResolver,
        fileInfoIndex: deps.fileInfoIndex,
        documentManager
    }
    const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
        workspaceState: wsState,
        pathEpoch
    })
    guard.onValidate(() => {
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
            throw new ConsistencyInvalidatedError('Workspace changed during test-impact analysis.')
        }
    })

    report.recordFiles(eligible)
    if (eligible.discoveryError != null) report.limit('workspace_discovery')
    if (missingReleaseEnv) report.limit('release_unavailable')

    // Include ok seed keys so seed catalog queries can inspect bound files even if not yet discovered.
    const catalogKeys = new Set<string>(eligible.keysToIndex)
    for (const seedFile of preparedSeeds) {
        if (seedFile.status === 'ok') {
            catalogKeys.add(seedFile.fileKey)
        }
    }
    const catalog = MatlabSymbolCatalog.build({
        eligibleKeys: catalogKeys,
        ...report.fileDiagnostics,
        fileInfoIndex: deps.fileInfoIndex,
        trackedView: tracker
    })

    const traversal = new TestImpactTraversal(params, guard, report)
    traversal.seed(new TestImpactSeeds(preparedSeeds, catalog, tracker, report))
    guard.throwIfCancelled()
    if (traversal.size > 0) {
        const services = {
            fileInfoIndex: deps.fileInfoIndex,
            trackedView: tracker,
            documentManager,
            documentIndexer: deps.documentIndexer,
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: deps.pathResolver,
            indexer: deps.indexer,
            externalMetadataProvider: deps.externalMetadataProvider,
            workspaceIndexTimeoutMs: timeoutMs
        }
        const classHierarchyIndex = await buildClassHierarchyIndex(services, snapshot, catalogKeys)
        const graph = new TestImpactGraph({
            ...services,
            classHierarchyIndex,
            releaseUnavailable: missingReleaseEnv,
            snapshot,
            referenceWorkspace: new ReferenceWorkspace(eligible),
            workspace: wsState,
            config
        }, report)
        await traversal.trace(graph)
    }

    guard.throwIfCancelled()
    return report.finish(tracker, traversal.size)
}
