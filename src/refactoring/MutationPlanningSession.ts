// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, ResponseError, TextDocuments, WorkspaceEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import MatlabNavigationSession, {
    BoundAnalysisAttempt,
    BoundAnalysisOptions
} from '../indexing/MatlabNavigationSession'
import {
    createTargetSelectionError,
    parsePlanMutationParams,
    PlanMutationParams
} from '../providers/navigation/MatlabNavigationProtocol'
import type RenameSymbolProvider from '../providers/rename/RenameSymbolProvider'
import type SafeDeleteProvider from '../providers/refactoring/SafeDeleteProvider'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import { areRangesEqual } from '../utils/RangeUtils'
import {
    analyzeMutation,
    MutationDependencies,
    refuse,
    Refusal,
    RenameDraft,
    RenameRefusal,
    SafeDeleteDraft,
    SafeDeleteRefusal
} from './MutationAnalysis'
import type MutationPlanManager from './MutationPlanManager'
import type { MutationPlanToken, PreparedMutationPlan } from './MutationPlanManager'

export type { RenameRefusal, SafeDeleteRefusal }

export interface PublishedMutation {
    readonly outcome: 'planned'
    readonly workspaceEdit: WorkspaceEdit
    readonly summary: string
    readonly planToken: MutationPlanToken
}

export type PlanningResult = PublishedMutation | RenameRefusal | SafeDeleteRefusal
type StagedResult = RenameRefusal | SafeDeleteRefusal | {
    readonly outcome: 'prepared'
    readonly draft: RenameDraft | SafeDeleteDraft
    readonly plan: PreparedMutationPlan
}

function refuseOperation (params: PlanMutationParams, failure: Refusal): RenameRefusal | SafeDeleteRefusal {
    return params.operation === 'rename'
        ? { ...failure, collisions: [] }
        : { ...failure, blockingReferences: [] }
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
                return {
                    outcome: 'planned',
                    workspaceEdit: result.draft.workspaceEdit,
                    summary: result.draft.summary,
                    planToken: this.manager.publishPlan(result.plan)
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
                return refuseOperation(params, refuse('unsupported', 'MATLAB connection is required for mutation planning.'))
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
        if (analysis.outcome === 'refused') return refuseOperation(params, analysis)
        const draft = params.operation === 'rename'
            ? await this.rename.planRename(analysis, params.newName)
            : await this.safeDelete.planSafeDelete(analysis)
        if (draft.outcome === 'refused') {
            guard.onValidate(analysis.checkCurrent)
            return draft
        }
        analysis.checkCurrent()
        if ((draft.workspaceEdit.documentChanges?.length ?? 0) === 0) {
            throw new ResponseError(ErrorCodes.InternalError, 'MATLAB mutation requires a nonempty edit.')
        }
        const plan = await this.manager.preparePlan({
            ...(draft.operation === 'rename'
                ? { operation: 'rename' as const, newName: draft.newName }
                : { operation: 'safe_delete' as const, expectedClassFolderTrees: draft.expectedClassFolderTrees }),
            target,
            workspaceEdit: draft.workspaceEdit,
            snapshot: analysis.attempt.snapshot,
            eligibleWorkspaceKeys: analysis.eligibleWorkspaceKeys
        })
        if (plan == null) {
            guard.onValidate(analysis.checkCurrent)
            return refuseOperation(params, refuse('partial', 'Could not verify the files required by the mutation plan.'))
        }
        return { outcome: 'prepared', draft, plan }
    }
}
