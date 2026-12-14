// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    ResponseError,
    TextDocumentIdentifier,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import {
    analyzeOutgoingCalls,
    OutgoingCallsWithStatusResult
} from '../../indexing/OutgoingCallsEngine'
import { findOpenDocumentByUri } from '../../indexing/CrossFileReferenceEngine'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import DefinitionProvider, { PreparedDefinitionSession } from './DefinitionProvider'
import { toCanonicalFileUri, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'

export interface OutgoingCallsParams {
    readonly textDocument: TextDocumentIdentifier
    readonly position: Position
}

export interface OutgoingCallsProviderDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly definitionProvider: DefinitionProvider
}

class OutgoingCallsProvider {
    constructor (private readonly deps: OutgoingCallsProviderDependencies) {}

    /**
     * Handles custom `matlab/outgoingCallsWithStatus` requests returning depth-1
     * outgoing workspace callees, external callees, and unresolved call sites with
     * tri-state completeness (`complete | partial | unsupported`).
     *
     * Uses targeted on-demand resolution (via `DefinitionProvider.prepareDocumentSession`)
     * so it works with both `indexWorkspace=true` and `indexWorkspace=false`.
     */
    async handleOutgoingCallsWithStatusRequest (
        params: OutgoingCallsParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<OutgoingCallsWithStatusResult> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            throw new ResponseError(
                ErrorCodes.InvalidParams,
                `Document is not open: ${params.textDocument.uri}`
            )
        }

        const session = await this.deps.definitionProvider.prepareDocumentSession(textDocument, documentManager)

        const prepareSessionForUri = async (uri: string): Promise<PreparedDefinitionSession | null> => {
            const canonical = toCanonicalFileUri(uri)
            const openDoc = findOpenDocumentByUri(documentManager, canonical)
            if (openDoc != null) {
                return await this.deps.definitionProvider.prepareDocumentSession(openDoc, documentManager)
            }
            const entry = await session.ensureFileIndexed(canonical)
            const text = entry?.normalizedSourceText ?? await (async () => {
                const fsPath = tryGetNormalizedFsPath(canonical)
                if (fsPath == null) {
                    return null
                }
                try {
                    return await fs.readFile(fsPath, 'utf-8')
                } catch {
                    return null
                }
            })()
            if (text == null) {
                return null
            }
            const syntheticDoc = TextDocument.create(canonical, 'matlab', 0, text)
            return await this.deps.definitionProvider.prepareDocumentSession(syntheticDoc, documentManager)
        }

        return await analyzeOutgoingCalls({
            session,
            position: params.position,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager,
            prepareSessionForUri
        })
    }
}

export default OutgoingCallsProvider
