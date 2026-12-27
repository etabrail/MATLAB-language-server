// Copyright 2026 The MathWorks, Inc.

import { Location, Position, TextDocuments, WorkspaceEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { buildClassHierarchyIndex, ClassHierarchyIndex } from '../indexing/ClassHierarchyIndex'
import { AnalyzedReferenceAttempt, runSingleCrossFileReferencesAttempt } from '../indexing/CrossFileReferenceEngine'
import type { UnresolvedCandidateInfo } from '../indexing/ReferenceSearchTypes'
import {
    BoundAnalysisAttempt,
    ConsistencyInvalidatedError,
    NavigationReadTracker,
    NavigationSessionDependencies
} from '../indexing/MatlabNavigationSession'
import type PackagedCodeReader from '../indexing/PackagedCode'
import { RequestType } from '../indexing/SymbolSearchService'
import type { ExpectedAbsentRenamePath } from './MatlabRenameValidator'
import { isWorkspaceAnalysisSnapshotUnchanged } from '../indexing/WorkspaceAnalysisSnapshot'
import { WorkspaceIndexState, WorkspaceIndexTimeoutError } from '../indexing/WorkspaceIndexer'
import ClientCapabilitiesManager from '../lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs } from '../lifecycle/ConfigurationManager'
import { PlanMutationParams } from '../providers/navigation/MatlabNavigationProtocol'
import { RecordedReferenceOccurrence } from '../indexing/ReferenceOccurrences'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import { isMFile } from '../utils/FileNameUtils'
import type { ContractReasonCode } from './MatlabContractGuards'
import { RenameEnvironmentInfo } from './MatlabRenameEnvironmentService'
import { CURRENT_MIN_RELEASE } from '../utils/DeprecationUtils'
import { RenameCollisionInfo } from './MatlabRenameValidator'
import type { ExpectedDirectoryTree } from './MutationResourceInventory'

type RequiredServices = 'workspaceIndexer' | 'pathSynchronizer' | 'renameEnvProvider'
export type MutationDependencies = NavigationSessionDependencies & Required<Pick<NavigationSessionDependencies, RequiredServices>> & {
    readonly packagedCode: Pick<PackagedCodeReader, 'findMentions'>
}

export type RefusalCode = 'partial' | 'unsupported' | 'rejected'

export type MutationReasonCode =
    | ContractReasonCode
    | 'matlab_unavailable' | 'indexing_disabled' | 'edit_unsupported' | 'release_unavailable'
    | 'indexing_failed' | 'indexing_timeout' | 'workspace_incomplete'
    | 'global_variable' | 'references_incomplete' | 'rename_collision' | 'same_name'
    | 'invalid_identifier' | 'name_too_long' | 'reserved_keyword' | 'context_keyword'
    | 'unsupported_layout' | 'no_occurrences' | 'edit_unverified' | 'validation_incomplete'
    | 'variable_delete' | 'blocking_references' | 'local_helpers' | 'symbolic_link' | 'workspace_root_conflict' | 'plan_unverified'

interface Diagnostics {
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly unresolvedCandidates: readonly UnresolvedCandidateInfo[]
}

export interface Refusal extends Diagnostics {
    readonly outcome: 'refused'
    readonly code: RefusalCode
    readonly reasonCode: MutationReasonCode
    readonly reason: string
    readonly blockingSites: readonly RecordedReferenceOccurrence[]
}

export interface RenameRefusal extends Refusal {
    readonly collisions: readonly RenameCollisionInfo[]
}

export type SafeDeleteRefusal = Refusal

export function refuse (
    code: RefusalCode,
    reasonCode: MutationReasonCode,
    reason: string,
    evidence: Partial<Diagnostics> = {}
): Refusal {
    return {
        outcome: 'refused',
        code,
        reasonCode,
        reason,
        failedFiles: evidence.failedFiles ?? [],
        skippedFiles: evidence.skippedFiles ?? [],
        unresolvedCandidates: evidence.unresolvedCandidates ?? [],
        blockingSites: []
    }
}

interface EditDraft {
    readonly outcome: 'draft'
    readonly workspaceEdit: WorkspaceEdit
    readonly summary: string
}

export interface RenameDraft extends EditDraft {
    readonly operation: 'rename'
    readonly newName: string
    readonly hasResourceOperations: boolean
    readonly expectedAbsentPath?: ExpectedAbsentRenamePath
    /** Unchanged places which could not be verified and need a check by the user. */
    readonly sitesToReview: readonly UnresolvedCandidateInfo[]
}

export interface SafeDeleteDraft extends EditDraft {
    readonly operation: 'safe_delete'
    readonly expectedDirectoryTrees?: readonly ExpectedDirectoryTree[]
}

interface BoundSelection {
    readonly guard: BoundAnalysisAttempt
    readonly tracker: NavigationReadTracker
    verifySelection: (declarations: readonly Location[]) => void
}

export interface MutationAnalysis {
    readonly outcome: 'analyzed'
    readonly canonicalUri: string
    readonly position: Position
    readonly documentManager: TextDocuments<TextDocument>
    readonly attempt: AnalyzedReferenceAttempt
    readonly eligibleWorkspaceKeys: ReadonlySet<string>
    readonly hierarchy?: ClassHierarchyIndex
    readonly environment: RenameEnvironmentInfo
    checkCurrent: () => void
}

/** Analyze one workspace snapshot. An incomplete scan still supplies confirmed matches. */
export async function analyzeMutation (
    deps: MutationDependencies,
    documentManager: TextDocuments<TextDocument>,
    canonicalUri: string,
    position: Position,
    operation: PlanMutationParams['operation'],
    selection?: BoundSelection
): Promise<MutationAnalysis | Refusal> {
    const { documentIndexer, workspaceIndexer } = deps
    const rename = operation === 'rename'
    const resource = rename ? 'rename' : 'delete'
    if (selection != null && !deps.matlabLifecycleManager.isMatlabConnected()) {
        return refuse('unsupported', 'matlab_unavailable', 'MATLAB connection is required for mutation planning.')
    }
    const config = await ConfigurationManager.getConfiguration()
    if (!config.indexWorkspace) {
        return refuse('unsupported', 'indexing_disabled', 'MATLAB.indexWorkspace must be enabled for mutation planning.')
    }
    if (selection != null && (!ClientCapabilitiesManager.hasWorkspaceEditDocumentChanges() ||
        !ClientCapabilitiesManager.hasWorkspaceEditResourceOperation(resource))) {
        return refuse('unsupported', 'edit_unsupported', `Mutation planning requires workspace.workspaceEdit.documentChanges and resourceOperations: ["${resource}"].`)
    }

    selection?.guard.throwIfCancelled()
    const environment = await deps.renameEnvProvider.getEnvironmentInfo()
    if (environment == null) {
        return refuse('partial', 'release_unavailable', `Cannot verify name resolution because the MATLAB release is unknown or older than ${CURRENT_MIN_RELEASE}.`)
    }

    selection?.guard.throwIfCancelled()
    await documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
    selection?.guard.throwIfCancelled()
    let workspace: WorkspaceIndexState
    try {
        workspace = await workspaceIndexer.ensureWorkspaceIndexed(
            resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)
        )
    } catch (error) {
        return refuse('partial', error instanceof WorkspaceIndexTimeoutError ? 'indexing_timeout' : 'indexing_failed',
            `Workspace indexing failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    selection?.guard.throwIfCancelled()
    if (workspace.state !== 'complete') {
        // An open file can finish indexing during the final read of a closed target.
        selection?.guard.onValidate(() => {
            const current = workspaceIndexer.getStatus()
            if (current.epoch !== workspace.epoch || current.mutationEpoch !== workspace.mutationEpoch) {
                throw new ConsistencyInvalidatedError('Workspace coverage changed during mutation planning.')
            }
        })
        return refuse(workspace.state === 'idle' ? 'unsupported' : 'partial',
            workspace.state === 'failed' ? 'indexing_failed' : 'workspace_incomplete',
            workspace.error ?? `Workspace indexing is ${workspace.state}.`, workspace)
    }

    const view = { ...deps, documentManager, trackedView: selection?.tracker }
    const attempt = await runSingleCrossFileReferencesAttempt(canonicalUri, position, {
        ...view,
        requestType: rename ? RequestType.RenameSymbol : RequestType.References
    }, {
        includeContentHashes: selection != null,
        preparedWorkspace: workspace,
        packagedCode: deps.packagedCode
    })
    selection?.guard.throwIfCancelled()
    if (attempt.kind === 'invalidated') throw new ConsistencyInvalidatedError(attempt.reason)

    const { snapshot } = attempt
    if (snapshot.workspaceEpoch !== workspace.epoch ||
        (workspace.mutationEpoch != null && snapshot.mutationEpoch !== workspace.mutationEpoch)) {
        throw new ConsistencyInvalidatedError('Workspace changed between discovery and reference analysis.')
    }
    const checkCurrent = (): void => {
        selection?.guard.throwIfCancelled()
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, view)) {
            throw new ConsistencyInvalidatedError('Workspace changed during mutation planning.')
        }
    }
    if (attempt.kind !== 'analyzed') selection?.guard.onValidate(checkCurrent)
    if (attempt.kind === 'noPositionTarget') {
        return refuse('unsupported', 'unsupported_target', `No ${rename ? 'renameable' : 'deletable'} MATLAB symbol found at the specified position.`)
    }
    if (attempt.target.kind !== 'unsupported') selection?.verifySelection(attempt.targetDeclarations)
    if (attempt.kind === 'unsupported') {
        const globalVariable = attempt.target.kind === 'unsupported' && attempt.target.selectedDeclarationKind === 'global_var'
        return refuse('unsupported', globalVariable ? 'global_variable' : 'unsupported_target', attempt.reason)
    }

    const kind = attempt.target.kind
    const classRelated = kind === 'class' || kind === 'static_method' || kind === 'private_static_method' || kind === 'local_class'
    let hierarchy = attempt.hierarchy
    // an incomplete scan always prevents the other operations on classes and their members
    const canProceed = attempt.coverage.status === 'complete' || (rename && kind === 'class')
    if (classRelated && hierarchy == null && canProceed) {
        const candidates = new Set(attempt.effectiveEligibleKeys ?? workspace.eligibleFileKeys)
        for (const doc of documentManager.all()) {
            if (isMFile(doc.uri)) candidates.add(canonicalFileKey(doc.uri))
        }
        hierarchy = await buildClassHierarchyIndex(view, snapshot, candidates)
        checkCurrent()
    }
    return {
        outcome: 'analyzed',
        canonicalUri,
        position,
        documentManager,
        attempt,
        eligibleWorkspaceKeys: workspace.eligibleFileKeys,
        hierarchy,
        environment,
        checkCurrent
    }
}
