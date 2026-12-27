// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Range, ResponseError, TextDocuments, WorkspaceEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import MatlabNavigationSession, {
    BoundAnalysisAttempt,
    BoundAnalysisOptions
} from '../indexing/MatlabNavigationSession'
import type { ReferenceCandidateDiagnostic } from '../indexing/CrossFileReferenceEngine'
import type { RecordedReferenceOccurrence } from '../indexing/ReferenceOccurrences'
import type {
    RenameBindingKind,
    RenameDestinationConflictCause,
    RenameResourceConflictCause,
    RenameSiteConflictCause
} from './MatlabRenameValidator'
import {
    createTargetSelectionError,
    encodeReferenceCandidates,
    parsePlanMutationParams,
    PlanMutationParams
} from '../providers/navigation/MatlabNavigationProtocol'
import type RenameSymbolProvider from '../providers/rename/RenameSymbolProvider'
import type SafeDeleteProvider from '../providers/refactoring/SafeDeleteProvider'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { areRangesEqual } from '../utils/RangeUtils'
import {
    analyzeMutation,
    MutationDependencies,
    refuse,
    Refusal,
    RenameDraft,
    RenameRefusal as InternalRenameRefusal,
    SafeDeleteDraft,
    SafeDeleteRefusal as InternalSafeDeleteRefusal
} from './MutationAnalysis'
import type MutationPlanManager from './MutationPlanManager'
import type { MutationPlanToken, PreparedMutationPlan } from './MutationPlanManager'

type ScanStatus = 'not_run' | 'partial' | 'complete'

interface WireBlockingSite {
    readonly uri: string
    readonly range: Range
    readonly role: RecordedReferenceOccurrence['role']
    readonly expression?: string
}

interface MutationRefusal {
    readonly outcome: 'refused'
    readonly code: Refusal['code']
    readonly reasonCode: Refusal['reasonCode']
    readonly scan: ScanStatus
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly unresolvedCandidates: readonly ReferenceCandidateDiagnostic[]
    readonly blockingSites: readonly WireBlockingSite[]
}

type WireRenameCollision =
    | {
        readonly kind: 'resource_conflict'
        readonly uri: string
        readonly causes: readonly RenameResourceConflictCause[]
    }
    | {
        readonly kind: 'binding_conflict'
        readonly bindingKind: RenameBindingKind
        readonly uri: string
        readonly range: Range
    }
    | {
        readonly kind: 'site_conflict'
        readonly uri: string
        readonly range: Range
        readonly cause: RenameSiteConflictCause
        readonly relatedUri?: string
    }
    | {
        readonly kind: 'destination_conflict'
        readonly uri: string
        readonly cause: RenameDestinationConflictCause
        readonly relatedUri?: string
    }

export interface RenameRefusal extends MutationRefusal {
    readonly collisions: readonly WireRenameCollision[]
}

export type SafeDeleteRefusal = MutationRefusal

export interface PublishedMutation {
    readonly outcome: 'planned'
    readonly workspaceEdit: WorkspaceEdit
    readonly summary: string
    readonly planToken: MutationPlanToken
    readonly unresolvedCandidates?: readonly ReferenceCandidateDiagnostic[]
}

export type PlanningResult = PublishedMutation | RenameRefusal | SafeDeleteRefusal
type StagedResult = RenameRefusal | SafeDeleteRefusal | {
    readonly outcome: 'prepared'
    readonly draft: RenameDraft | SafeDeleteDraft
    readonly plan: PreparedMutationPlan
}

function canonicalizeWireUriList (uris: readonly string[]): string[] {
    const byKey = new Map<string, string>()
    for (const uri of uris) {
        const normalized = uri.startsWith('file:') && !uri.startsWith('file://')
            ? toCanonicalFileUri(uri.slice(5))
            : toCanonicalFileUri(uri)
        const key = canonicalFileKey(normalized)
        if (!byKey.has(key)) {
            byKey.set(key, normalized)
        }
    }
    return Array.from(byKey.values()).sort()
}

// Project only structured evidence. Standard LSP error text can include other files.
function encodeRefusal (
    failure: InternalRenameRefusal | InternalSafeDeleteRefusal,
    scan: ScanStatus
): RenameRefusal | SafeDeleteRefusal {
    const result: MutationRefusal = {
        outcome: 'refused',
        code: failure.code,
        reasonCode: failure.reasonCode,
        scan,
        failedFiles: canonicalizeWireUriList(failure.failedFiles),
        skippedFiles: canonicalizeWireUriList(failure.skippedFiles),
        unresolvedCandidates: encodeReferenceCandidates(failure.unresolvedCandidates),
        blockingSites: failure.blockingSites.map((site): WireBlockingSite => ({
            uri: site.location.uri,
            range: site.location.range,
            role: site.role,
            ...('expression' in site ? { expression: site.expression } : {})
        }))
    }
    if ('collisions' in failure) {
        const collisions: WireRenameCollision[] = failure.collisions.map(collision =>
            collision.kind === 'resource_conflict'
                ? { kind: 'resource_conflict', uri: collision.uri, causes: collision.causes }
                : collision.kind === 'binding_conflict'
                    ? { kind: 'binding_conflict', bindingKind: collision.bindingKind, uri: collision.uri, range: collision.range }
                    : collision.kind === 'site_conflict'
                        ? {
                                kind: 'site_conflict',
                                uri: collision.uri,
                                range: collision.range,
                                cause: collision.cause,
                                ...(collision.relatedUri != null ? { relatedUri: collision.relatedUri } : {})
                            }
                        : {
                                kind: 'destination_conflict',
                                uri: collision.uri,
                                cause: collision.cause,
                                ...(collision.relatedUri != null ? { relatedUri: collision.relatedUri } : {})
                            })
        return { ...result, collisions }
    }
    return result
}

function refuseOperation (
    params: PlanMutationParams,
    failure: Refusal,
    scan: ScanStatus
): RenameRefusal | SafeDeleteRefusal {
    return encodeRefusal(params.operation === 'rename'
        ? { ...failure, collisions: [], blockingSites: [] }
        : { ...failure, blockingSites: [] }, scan)
}

/** Bind one selection across retries. Only the final successful attempt can publish a token. */
export default class MutationPlanningSession {
    private readonly navigation: MatlabNavigationSession

    constructor (
        private readonly deps: MutationDependencies,
        private readonly rename: Pick<RenameSymbolProvider, 'planRename'>,
        private readonly safeDelete: Pick<SafeDeleteProvider, 'planSafeDelete'>,
        private readonly manager: Pick<MutationPlanManager, 'preparePlan' | 'publishPlan'>
    ) {
        this.navigation = new MatlabNavigationSession(deps)
    }

    async plan (raw: unknown, documents: TextDocuments<TextDocument>, options?: BoundAnalysisOptions): Promise<PlanningResult> {
        const params = parsePlanMutationParams(raw)
        return await this.navigation.runBoundAnalysis(params.target, documents, options,
            async guard => await this.runAttempt(params, documents, guard, options),
            (result): PlanningResult => {
                if (result.outcome === 'refused') return result
                const { draft, plan } = result
                return {
                    outcome: 'planned',
                    workspaceEdit: draft.workspaceEdit,
                    summary: draft.summary,
                    planToken: this.manager.publishPlan(plan),
                    ...(draft.operation === 'rename' && draft.sitesToReview.length > 0
                        ? { unresolvedCandidates: encodeReferenceCandidates(draft.sitesToReview) }
                        : {})
                }
            })
    }

    private async runAttempt (
        params: PlanMutationParams,
        documents: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt,
        options?: BoundAnalysisOptions
    ): Promise<StagedResult> {
        const lifecycle = this.deps.matlabLifecycleManager
        if (lifecycle.getEstablishedSessionRevision?.() === null) {
            if (await lifecycle.getMatlabConnection(true) == null) {
                return refuseOperation(params,
                    refuse('unsupported', 'matlab_unavailable', 'MATLAB connection is required for mutation planning.'), 'not_run')
            }
            guard.beginSession()
        }

        const { target } = params
        const { canonicalUri } = await guard.prepare()
        const { tracker, entry } = await guard.track()
        const selection = target.kind === 'name'
            ? this.navigation.selectNamedNavigationTarget(canonicalUri, target.selector, entry, tracker)
            : { position: target.position, entity: undefined }

        options?.onAttempt?.()
        const analysis = await analyzeMutation(this.deps, documents, canonicalUri, selection.position, params.operation, {
            guard,
            tracker,
            verifySelection: declarations => {
                const selected = selection.entity
                if (selected == null) return
                const matches = declarations.some(decl =>
                    canonicalFileKey(decl.uri) === canonicalFileKey(selected.uri) &&
                    areRangesEqual(decl.range, selected.selectionRange)
                )
                if (!matches) {
                    throw createTargetSelectionError(
                        'target_incomplete', 'The resolved declaration does not match the selected symbol.'
                    )
                }
            }
        })
        if (analysis.outcome === 'refused') return refuseOperation(params, analysis, 'not_run')
        const draft = params.operation === 'rename'
            ? await this.rename.planRename(analysis, params.newName)
            : await this.safeDelete.planSafeDelete(analysis)
        if (draft.outcome === 'refused') {
            guard.onValidate(analysis.checkCurrent)
            return encodeRefusal(draft, analysis.attempt.coverage.status)
        }
        analysis.checkCurrent()
        if ((draft.workspaceEdit.documentChanges?.length ?? 0) === 0) {
            throw new ResponseError(ErrorCodes.InternalError, 'MATLAB mutation requires a nonempty edit.')
        }
        const plan = await this.manager.preparePlan({
            ...(draft.operation === 'rename'
                ? { operation: 'rename' as const, newName: draft.newName, expectedAbsentPath: draft.expectedAbsentPath }
                : { operation: 'safe_delete' as const, expectedDirectoryTrees: draft.expectedDirectoryTrees }),
            target,
            workspaceEdit: draft.workspaceEdit,
            snapshot: analysis.attempt.snapshot,
            eligibleWorkspaceKeys: analysis.eligibleWorkspaceKeys
        })
        if (plan == null) {
            guard.onValidate(analysis.checkCurrent)
            return refuseOperation(params,
                refuse('partial', 'plan_unverified', 'Could not verify the files required by the mutation plan.'), analysis.attempt.coverage.status)
        }
        return { outcome: 'prepared', draft, plan }
    }
}
