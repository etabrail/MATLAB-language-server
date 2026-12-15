// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, LSPErrorCodes, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import MatlabNavigationSession, {
    BoundInputStaleError,
    ConsistencyInvalidatedError,
    NavigationReadTracker,
    NavigationSessionDependencies
} from '../indexing/MatlabNavigationSession'
import {
    createTargetSelectionError,
    MutationTarget,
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

export type { MutationTarget }
export interface MutationAttemptContext {
    readonly tracker: NavigationReadTracker
    readonly target: MutationTarget
    verifySelection: (declarations: readonly Location[]) => void
}

type PlanningResult = RenameWithStatusResult | SafeDeleteResult

/** Select and plan against the same committed source. Only dependency changes permit a second attempt. */
export default class MutationPlanningSession {
    private readonly navigation: MatlabNavigationSession

    constructor (
        private readonly deps: NavigationSessionDependencies,
        private readonly rename: Pick<RenameSymbolProvider, 'planRename'>,
        private readonly safeDelete: Pick<SafeDeleteProvider, 'planSafeDelete'>,
        private readonly manager: Pick<MutationPlanManager, 'discardPlan' | 'isPlanCurrent'>
    ) {
        this.navigation = new MatlabNavigationSession(deps)
    }

    async plan (raw: unknown, documents: TextDocuments<TextDocument>): Promise<PlanningResult> {
        const params = parsePlanMutationParams(raw)
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.runAttempt(params, documents)
            } catch (error) {
                if (error instanceof ConsistencyInvalidatedError && attempt === 0) continue
                if (error instanceof BoundInputStaleError || error instanceof ConsistencyInvalidatedError) {
                    throw new ResponseError(LSPErrorCodes.ContentModified, error.message)
                }
                throw error
            }
        }
    }

    private async runAttempt (
        params: PlanMutationParams,
        documents: TextDocuments<TextDocument>
    ): Promise<PlanningResult> {
        const { target } = params
        const { fileInfoIndex, pathSynchronizer, pathResolver, matlabLifecycleManager } = this.deps
        const { canonicalUri, entry: prepared } = await this.navigation.prepareBoundSource(target.source, documents)
        const generation = prepared.generation
        const pathEpoch = await pathSynchronizer?.ensurePathReady() ?? 0
        const tracker = new NavigationReadTracker(
            fileInfoIndex, pathSynchronizer, pathResolver, matlabLifecycleManager,
            pathEpoch, pathResolver.getCacheEpoch(), matlabLifecycleManager.getEstablishedSessionRevision?.() ?? null,
            canonicalFileKey(canonicalUri)
        )
        const entry = tracker.getEntry(canonicalUri)
        if (entry?.generation !== generation) {
            throw new BoundInputStaleError('Source lifecycle changed during MATLAB path synchronization.')
        }
        this.navigation.verifyCommittedEntryMatchesBoundSource(entry, target.source)
        let result: PlanningResult | undefined
        let failure: unknown
        try {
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
            result = params.operation === 'rename'
                ? await this.rename.planRename({ ...input, newName: params.newName }, documents, context)
                : await this.safeDelete.planSafeDelete(input, documents, context)
        } catch (error) {
            failure = error
        }

        // Validate the bound source first, including refusal and error paths.
        const token = result?.planToken
        try {
            await this.navigation.verifyBoundSourceMatchesCurrent(target.source, documents)
            const check = tracker.checkConsistency()
            if (!check.consistent && check.kind === 'bound_input') {
                throw new BoundInputStaleError(check.reason)
            }
            if (result == null && !(failure instanceof ResponseError && failure.data?.reason != null)) {
                throw failure
            }
            if (!check.consistent) throw new ConsistencyInvalidatedError(check.reason)
            if (result == null) throw failure

            // The standard editor rename path may return a tokenless edit. This protocol never can.
            const complete = result.status === 'complete'
            const validPlan = complete
                ? token != null && (result.workspaceEdit?.documentChanges?.length ?? 0) > 0
                : token == null && result.workspaceEdit == null
            if (!validPlan || ('canDelete' in result && result.canDelete !== complete)) {
                throw new ResponseError(ErrorCodes.InternalError, 'Inconsistent MATLAB mutation plan result.')
            }
            if (token != null && !this.manager.isPlanCurrent(token.planId)) {
                throw new ConsistencyInvalidatedError('Workspace state changed before plan publication.')
            }
            return result
        } catch (error) {
            if (token != null) this.manager.discardPlan(token.planId)
            throw error
        }
    }
}
