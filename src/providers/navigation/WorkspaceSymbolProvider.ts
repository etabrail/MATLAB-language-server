// Copyright 2026 The MathWorks, Inc.

import { SymbolInformation, TextDocuments, WorkspaceSymbolParams } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { SymbolQueryResult } from '../../indexing/MatlabSymbolCatalog'
import { collectEligibleWorkspaceKeys } from '../../indexing/WorkspaceAnalysisSnapshot'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import { parseSymbolQueryParams } from './MatlabNavigationProtocol'
import SymbolQueryAnalysisSession, {
    SymbolQueryAnalysisServices,
    SymbolQueryOptions
} from './SymbolQueryAnalysisSession'
import WorkspaceSymbolCatalog from './WorkspaceSymbolCatalog'

class WorkspaceSymbolProvider {
    private readonly workspaceCatalog: WorkspaceSymbolCatalog

    constructor (private readonly services: SymbolQueryAnalysisServices) {
        this.workspaceCatalog = new WorkspaceSymbolCatalog(services.fileInfoIndex)
    }

    /**
     * Handles standard LSP `workspace/symbol` requests (e.g. VS Code Ctrl+T / Cmd+T).
     *
     * Strictly passive: never launches MATLAB, never blocks on startup, and returns `[]`
     * when MATLAB is disconnected, `indexWorkspace` is disabled, or the workspace index is idle/failed.
     */
    async handleWorkspaceSymbolRequest (
        params: WorkspaceSymbolParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolInformation[]> {
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return []
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return []
        }

        const wsState = this.services.workspaceIndexer.getState()
        if (wsState.state === 'idle' || wsState.state === 'failed') {
            return []
        }

        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager,
            fileInfoIndex: this.services.fileInfoIndex,
            workspaceIndexer: this.services.workspaceIndexer
        })

        const catalog = this.workspaceCatalog.get({
            eligibleKeys: eligible.keysToIndex,
            failedFiles: eligible.failedFiles,
            skippedFiles: eligible.skippedFiles
        })

        return catalog.queryForStandardWorkspaceSymbol(params.query ?? '')
    }

    /**
     * Handles custom `matlab/querySymbols` requests, serving authoritative
     * MATLAB qualification, view-projected `@Class` membership, exact selector matching,
     * source revision records, and coverage evidence verified against an
     * immutable analysis snapshot.
     */
    async handleQuerySymbolsRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: SymbolQueryOptions
    ): Promise<SymbolQueryResult> {
        const params = parseSymbolQueryParams(rawParams)
        const session = new SymbolQueryAnalysisSession(this.services, params, documentManager, this.workspaceCatalog, options)
        return await session.run()
    }
}

export default WorkspaceSymbolProvider
