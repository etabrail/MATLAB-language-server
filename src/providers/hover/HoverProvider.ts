// Copyright 2026 The MathWorks, Inc.

import {
    Hover,
    HoverParams,
    MarkupKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import Logger from '../../logging/Logger'
import NavigationSupportProvider from '../navigation/NavigationSupportProvider'
import {
    formatNotFoundFallbackHover,
    formatResolvedHover
} from './MatlabHoverFormatter'
import { ExternalHelpProvider } from './MvmExternalHelpProvider'
import { findOpenDocumentByUri } from '../../indexing/MatlabSourceRecovery'
import { hasUtf8Bom, lspPositionToAnalysisPosition } from '../../utils/PositionUtils'

export interface HoverProviderDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly mvm: { isReady: () => boolean }
    readonly fileInfoIndex: FileInfoIndex
    readonly navigationSupportProvider: NavigationSupportProvider
    readonly externalHelpProvider?: ExternalHelpProvider
}

/**
 * Handles LSP `textDocument/hover` requests using Wave 7 status-preserving semantic
 * definition resolution, pure `SourceIndex` declaration/arguments/help extraction for
 * in-repo targets, and response-bounded `MvmExternalHelpProvider` lookups for external
 * MATLAB and toolbox symbols.
 *
 * Intentionally omits `Hover.range` so cross-file definition ranges are never returned
 * as source-document ranges, and checks `isMatlabConnected() && mvm.isReady()` upfront
 * so passive hover never launches MATLAB or blocks on an in-progress startup.
 */
export default class HoverProvider {
    constructor (private readonly deps: HoverProviderDependencies) {}

    async handleHoverRequest (
        params: HoverParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Hover | null> {
        try {
            const lm = this.deps.matlabLifecycleManager
            const hasSession = typeof lm.hasEstablishedMatlabSession === 'function'
                ? lm.hasEstablishedMatlabSession()
                : lm.isMatlabConnected()
            if (!hasSession || !lm.isMatlabConnected() || !this.deps.mvm.isReady()) {
                return null
            }

            const openDoc = findOpenDocumentByUri(documentManager, params.textDocument.uri)
            const analysisPos = lspPositionToAnalysisPosition(params.position, hasUtf8Bom(openDoc))
            if (analysisPos == null) {
                return null
            }
            const normalizedParams: HoverParams = analysisPos === params.position
                ? params
                : { ...params, position: analysisPos }

            const defResult = await this.deps.navigationSupportProvider.resolveDefinitionForHover(
                normalizedParams,
                documentManager
            )
            if (defResult == null) {
                return null
            }

            if (defResult.status === 'ambiguous' || defResult.status === 'unsupported') {
                return null
            }

            if (defResult.status === 'not_found') {
                const fallbackMd = formatNotFoundFallbackHover(
                    params.textDocument.uri,
                    analysisPos,
                    this.deps.fileInfoIndex
                )
                if (fallbackMd == null) {
                    return null
                }
                return {
                    contents: {
                        kind: MarkupKind.Markdown,
                        value: fallbackMd
                    }
                }
            }

            if (defResult.status === 'resolved') {
                const resolvedMd = formatResolvedHover(defResult.locations, this.deps.fileInfoIndex)
                if (resolvedMd == null) {
                    return null
                }
                return {
                    contents: {
                        kind: MarkupKind.Markdown,
                        value: resolvedMd
                    }
                }
            }

            if (defResult.status === 'external') {
                if (defResult.externalTarget == null || this.deps.externalHelpProvider == null) {
                    return null
                }
                const externalMd = await this.deps.externalHelpProvider.getExternalHoverMarkdown(
                    defResult.externalTarget,
                    params.textDocument.uri
                )
                return {
                    contents: {
                        kind: MarkupKind.Markdown,
                        value: externalMd
                    }
                }
            }

            return null
        } catch (err) {
            Logger.error(`Error handling textDocument/hover: ${String(err)}`)
            return null
        }
    }
}
