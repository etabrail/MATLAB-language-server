// Copyright 2026 The MathWorks, Inc.

import {
    DefinitionParams,
    ErrorCodes,
    HoverParams,
    Location,
    LSPErrorCodes,
    Position,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import type MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import type { DefinitionWithStatusResult } from './DefinitionResults'
import { findOpenDocumentByUri } from '../../indexing/MatlabSourceRecovery'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import Logger from '../../logging/Logger'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import { hasUtf8Bom, lspPositionToAnalysisPosition, shiftLocationsForOpenBom } from '../../utils/PositionUtils'
import type { DefinitionSessions } from './DefinitionSessions'

class DefinitionProvider {
    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly sessions: Pick<DefinitionSessions, 'prepareTargetSession'>
    ) {}

    /**
     * Handles standard LSP `textDocument/definition` requests.
     * Preserves backward-compatible graceful `[]` when MATLAB or the document is unavailable,
     * while benefiting from Wave 7 semantic resolution for all workspace and external `.m` targets.
     */
    async handleDefinitionRequest (
        params: DefinitionParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Location[]> {
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            return []
        }

        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.Definition, 'No document')
            return []
        }

        const analysisPosition = lspPositionToAnalysisPosition(params.position, hasUtf8Bom(textDocument))
        if (analysisPosition == null) {
            return []
        }

        try {
            const result = await this.resolveDefinitionWithStatus(textDocument, analysisPosition, documentManager)
            if (result.status === 'ambiguous' || result.status === 'unsupported') {
                Logger.warn(
                    `textDocument/definition returned ${result.status}` +
                    (result.reason != null ? `: ${result.reason}` : '')
                )
            }
            return shiftLocationsForOpenBom(result.locations, documentManager)
        } catch (err) {
            Logger.error(`Error handling textDocument/definition: ${String(err)}`)
            return []
        }
    }

    /**
     * Resolves definition status for an open document (internal location projection used
     * by standard LSP `textDocument/definition` and passive hover).
     */
    async resolveDefinitionStatusForDocument (
        params: DefinitionParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult> {
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.Definition, 'No document')
            throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${params.textDocument.uri}`)
        }

        return await this.resolveDefinitionWithStatus(textDocument, params.position, documentManager)
    }

    /**
     * Resolves definition status for passive `textDocument/hover` requests without
     * launching MATLAB, showing lifecycle popups, or blocking on an in-progress startup.
     */
    async resolveDefinitionForHover (
        params: HoverParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult | null> {
        const lm = this.matlabLifecycleManager
        const hasSession = typeof lm.hasEstablishedMatlabSession === 'function'
            ? lm.hasEstablishedMatlabSession()
            : lm.isMatlabConnected()
        if (!hasSession || !lm.isMatlabConnected()) {
            return null
        }
        try {
            const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
            if (textDocument == null) {
                return null
            }

            return await this.resolveDefinitionWithStatus(textDocument, params.position, documentManager)
        } catch (err) {
            Logger.error(`Error resolving definition for hover: ${String(err)}`)
            return null
        }
    }

    private async resolveDefinitionWithStatus (
        textDocument: TextDocument,
        position: Position,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult> {
        const session = await this.sessions.prepareTargetSession(textDocument.uri, textDocument, documentManager)
        reportTelemetry(RequestType.Definition)
        return await session.resolveAtPosition(position)
    }
}

export default DefinitionProvider
