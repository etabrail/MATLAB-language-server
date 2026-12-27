// Copyright 2026 The MathWorks, Inc.

import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import type {
    PrepareDefinitionSessionOptions,
    DefinitionDependencies,
    PreparedDefinitionSession
} from './DefinitionResults'
import { prepareDefinitionContext } from './DefinitionContext'
import { createDefinitionMembers } from './DefinitionMembers'
import { createDefinitionReceivers } from './DefinitionReceivers'
import { createDefinitionNames } from './DefinitionNames'
import { createPositionResolver } from './DefinitionPosition'

/** Prepare one set of semantic lookups for a document or a tracked navigation attempt. */
export class DefinitionSessions {
    constructor (private readonly deps: DefinitionDependencies) {}

    async prepareTargetSession (
        targetUri: string,
        openDocument: TextDocument | null,
        documentManager: TextDocuments<TextDocument>,
        options: PrepareDefinitionSessionOptions = {}
    ): Promise<PreparedDefinitionSession> {
        const context = await prepareDefinitionContext(this.deps, targetUri, openDocument, documentManager, options)
        const members = createDefinitionMembers(context)
        const receivers = createDefinitionReceivers(context, members)
        const names = createDefinitionNames(context, members, receivers)
        const resolveAtPosition = createPositionResolver(context, members, receivers, names)
        const { canonicalUri, codeInfo, sourceIndex, pathEpoch, isUriInWorkspace, ownedScopes, ensureFileIndexed, checkBuiltins } = context
        return {
            canonicalUri,
            codeInfo,
            sourceIndex,
            pathEpoch,
            isUriInWorkspace,
            ownedScopes,
            ensureFileIndexed,
            resolveAtPosition,
            resolveNameInScope: names.resolveNameInScope,
            resolveReceiverClassAtScope: receivers.resolveReceiverClassAtScope,
            checkBuiltins
        }
    }
}
