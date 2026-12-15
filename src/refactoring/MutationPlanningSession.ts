// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import MatlabNavigationSession, {
    BoundAnalysisAttempt,
    BoundAnalysisOptions,
    ConsistencyInvalidatedError,
    NavigationReadTracker,
    NavigationSessionDependencies
} from '../indexing/MatlabNavigationSession'
import {
    createTargetSelectionError,
    BoundSymbolTarget,
    parsePlanMutationParams,
    PlanMutationParams
} from '../providers/navigation/MatlabNavigationProtocol'
import type RenameSymbolProvider from '../providers/rename/RenameSymbolProvider'
import type { RenameWithStatusResult } from '../providers/rename/RenameSymbolProvider'
import type SafeDeleteProvider from '../providers/refactoring/SafeDeleteProvider'
import type { SafeDeleteResult } from '../providers/refactoring/SafeDeleteProvider'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import { areRangesEqual } from '../utils/RangeUtils'
import type MutationPlanManager from './MutationPlanManager'

export interface MutationAttemptContext {
    readonly tracker: NavigationReadTracker
    readonly target: BoundSymbolTarget
    verifySelection: (declarations: readonly Location[]) => void
}

type PlanningResult = RenameWithStatusResult | SafeDeleteResult

/** Select and plan against the same committed source. Only dependency changes permit a second attempt. */
export default class MutationPlanningSession {
    private readonly navigation: MatlabNavigationSession
    private readonly lifecycle: NavigationSessionDependencies['matlabLifecycleManager']

    constructor (
        deps: NavigationSessionDependencies,
        private readonly rename: Pick<RenameSymbolProvider, 'planRename'>,
        private readonly safeDelete: Pick<SafeDeleteProvider, 'planSafeDelete'>,
        private readonly manager: Pick<MutationPlanManager, 'discardPlan' | 'isPlanCurrent'>
    ) {
        this.navigation = new MatlabNavigationSession(deps)
        this.lifecycle = deps.matlabLifecycleManager
    }

    async plan (raw: unknown, documents: TextDocuments<TextDocument>, options?: BoundAnalysisOptions): Promise<PlanningResult> {
        const params = parsePlanMutationParams(raw)
        return await this.navigation.runBoundAnalysis(params.target, documents, options, async guard => {
            return await this.runAttempt(params, documents, guard)
        })
    }

    private async runAttempt (
        params: PlanMutationParams,
        documents: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt
    ): Promise<PlanningResult> {
        // Pin a first connection before parsing, without rebinding an established session after a restart.
        if (this.lifecycle.getEstablishedSessionRevision?.() === null) {
            if (await this.lifecycle.getMatlabConnection(true) == null) {
                const reason = 'MATLAB connection is required for mutation planning.'
                return params.operation === 'safeDelete'
                    ? { status: 'unsupported', reason, canDelete: false }
                    : { status: 'unsupported', reason }
            }
            guard.beginSession()
        }

        const { target } = params
        const { canonicalUri } = await guard.prepare()
        const { tracker, entry } = await guard.track()
        const selection = target.kind === 'name'
            ? this.navigation.selectNamedNavigationTarget(canonicalUri, target.selector, entry, tracker)
            : { position: target.position, entity: undefined }
        const context: MutationAttemptContext = {
            tracker,
            target,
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
        }
        const input = { textDocument: { uri: canonicalUri }, position: selection.position }
        const result = params.operation === 'rename'
            ? await this.rename.planRename({ ...input, newName: params.newName }, documents, context)
            : await this.safeDelete.planSafeDelete(input, documents, context)
        const token = result.planToken
        if (token != null) {
            guard.onDiscard(() => this.manager.discardPlan(token.planId))
            guard.onValidate(() => {
                if (!this.manager.isPlanCurrent(token.planId)) {
                    throw new ConsistencyInvalidatedError('Workspace state changed before plan publication.')
                }
            })
        }

        // The standard editor rename path may return a tokenless edit. This protocol never can.
        const complete = result.status === 'complete'
        const validPlan = complete
            ? token != null && (result.workspaceEdit?.documentChanges?.length ?? 0) > 0
            : token == null && result.workspaceEdit == null
        if (!validPlan || ('canDelete' in result && result.canDelete !== complete)) {
            throw new ResponseError(ErrorCodes.InternalError, 'Inconsistent MATLAB mutation plan result.')
        }
        return result
    }
}
