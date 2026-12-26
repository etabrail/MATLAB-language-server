import { SemanticTokens, SemanticTokensParams, TextDocuments, Range, Connection } from 'vscode-languageserver'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { MatlabClassdefInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo } from '../../indexing/FileInfoIndex'
import DocumentIndexer from '../../indexing/DocumentIndexer'

interface SemanticToken {
    range: Range
    typeIndex: number
}

/**
 * Handles requests for semantic tokens for a document.
 */
class SemanticTokensProvider {
    constructor (
        protected readonly matlabLifecycleManager: MatlabLifecycleManager,
        protected readonly documentIndexer: DocumentIndexer,
        protected readonly fileInfoIndex: FileInfoIndex
    ) { }

    async handleSemanticTokensRequest (
        params: SemanticTokensParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SemanticTokens | null> {
        // This provider will be called constantly, should not connect to MATLAB just because it was called
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(false)
        // If MATLAB is not connected, fall back to default highlighting
        if (matlabConnection == null) return null

        const textDocument = documentManager.get(params.textDocument.uri)
        if (textDocument == null) return null

        const codeInfo = this.fileInfoIndex.getCodeInfo(params.textDocument.uri)
        if (codeInfo == null) return null

        const hasBom = textDocument.getText().startsWith('\uFEFF')
        const tokens: SemanticToken[] = []
        this.collectSemanticTokens(codeInfo.globalScopeInfo, tokens)

        // Sort tokens by their position in the document (line and character)
        // This is necessary to encode them using relative positions
        tokens.sort((a, b) => {
            const lineDiff = a.range.start.line - b.range.start.line
            if (lineDiff !== 0) return lineDiff

            return a.range.start.character - b.range.start.character
        })

        const data: number[] = []
        let prevLine = 0
        let prevStart = 0
        let prevEnd = -1

        // Encode semantic tokens using relative line and character positions
        for (const token of tokens) {
            if (token.range.start.line !== token.range.end.line) {
                continue
            }
            const line = token.range.start.line
            const start = token.range.start.character + (hasBom && line === 0 ? 1 : 0)
            const length = token.range.end.character - token.range.start.character
            if (line < 0 || start < 0 || length <= 0) {
                continue
            }
            if (data.length > 0 && line === prevLine && start < prevEnd) {
                continue
            }

            const deltaLine = line - prevLine
            const deltaStart = deltaLine === 0 ? start - prevStart : start

            data.push(deltaLine, deltaStart, length, token.typeIndex, 0)
            prevLine = line
            prevStart = start
            prevEnd = start + length
        }

        return { data }
    }

    /**
     * Recursively collects semantic tokens for a given scope and its nested scopes.
     * Tokens are appended to 'tokens' in-place.
    * @param scope The scope from which semantic tokens should be collected
    * @param tokens The array to which collected semantic tokens are appended
    */
    private collectSemanticTokens (
        scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
        tokens: SemanticToken[]
    ): void {
        // Variables: highlight only the first component as variable
        for (const item of scope.variables.values()) {
            for (const ref of item.references) {
                tokens.push({ range: ref.components[0].range, typeIndex: 1 }) // variable
            }
        }

        // Functions/unbound: highlight only the first component as function
        for (const item of scope.functionOrUnboundReferences.values()) {
            for (const ref of item.references) {
                tokens.push({ range: ref.components[0].range, typeIndex: 0 }) // function
            }
        }

        // Class scope (only inline methods belonging to this classdef file, not external @Class/*.m methods)
        const classScope = (scope as MatlabGlobalScopeInfo).classScope;
        if (classScope != null) {
            for (const nestedFunc of classScope.functionScopes.values()) {
                if (
                    nestedFunc.functionScopeInfo != null &&
                    nestedFunc.functionScopeInfo.parentScope instanceof MatlabClassdefInfo
                ) {
                    this.collectSemanticTokens(nestedFunc.functionScopeInfo, tokens);
                }
            }
        }

        // Function scopes
        for (const nestedFunc of scope.functionScopes.values()) {
            if (nestedFunc.functionScopeInfo != null) {
                this.collectSemanticTokens(nestedFunc.functionScopeInfo, tokens)
            }
        }
    }
}

export const SEMANTIC_TOKEN_TYPES = ['function', 'variable']
export const SEMANTIC_TOKEN_MODIFIERS: string[] = []
export default SemanticTokensProvider

/**
 * Wires semantic token invalidation to document indexing.
 *
 * When indexing completes, this schedules a debounced refresh request
 * so the client re-requests semantic tokens and updates highlighting.
 */
export function setupSemanticTokensRefresh (
    connection: Connection,
    documentIndexer: DocumentIndexer
): void {
    let refreshTimer: NodeJS.Timeout | undefined

    documentIndexer.setOnIndexed(() => {
        if (refreshTimer != null) clearTimeout(refreshTimer)

        refreshTimer = setTimeout(() => {
            refreshTimer = undefined
            void connection.sendRequest('workspace/semanticTokens/refresh').catch(() => undefined)
        }, 150)
        refreshTimer.unref?.()
    })
}
