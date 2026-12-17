// Copyright 2022 - 2024 The MathWorks, Inc.

import { ExecuteCommandParams, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import LintingSupportProvider from '../linting/LintingSupportProvider'

interface LintSuppressionArgs {
    id: string
    range: Range
    uri: string
    version?: number
    changeGeneration?: number
}

export const MatlabLSCommands = {
    MLINT_SUPPRESS_ON_LINE: 'matlabls.lint.suppress.line',
    MLINT_SUPPRESS_IN_FILE: 'matlabls.lint.suppress.file'
}

/**
 * Handles requests to execute commands
 */
class ExecuteCommandProvider {
    constructor (private readonly lintingSupportProvider: LintingSupportProvider) {}

    /**
     * Handles command execution requests.
     *
     * @param params Parameters from the onExecuteCommand request
     * @param documentManager The text document manager
     * @param connection The language server connection
     */
    async handleExecuteCommand (params: ExecuteCommandParams, documentManager: TextDocuments<TextDocument>): Promise<void> {
        switch (params.command) {
            case MatlabLSCommands.MLINT_SUPPRESS_ON_LINE:
            case MatlabLSCommands.MLINT_SUPPRESS_IN_FILE:
                await this.handleLintingSuppression(params, documentManager)
        }
    }

    /**
     * Handles command to suppress a linting diagnostic.
     *
     * @param params Parameters from the onExecuteCommand request
     * @param documentManager The text document manager
     */
    private async handleLintingSuppression (params: ExecuteCommandParams, documentManager: TextDocuments<TextDocument>): Promise<void> {
        const rawArgs = params.arguments?.[0]
        if (rawArgs == null || typeof rawArgs !== 'object') {
            return
        }

        const args = rawArgs as Partial<LintSuppressionArgs>
        if (
            typeof args.uri !== 'string' ||
            typeof args.id !== 'string' ||
            args.range == null ||
            args.range.start == null ||
            args.range.end == null ||
            typeof args.range.start.line !== 'number' ||
            typeof args.range.start.character !== 'number' ||
            typeof args.range.end.line !== 'number' ||
            typeof args.range.end.character !== 'number'
        ) {
            return
        }

        const doc = documentManager.get(args.uri)

        if (doc == null) {
            return
        }

        const shouldSuppressThroughoutFile = params.command === MatlabLSCommands.MLINT_SUPPRESS_IN_FILE
        const expectedVersion = typeof args.version === 'number' ? args.version : undefined
        const expectedChangeGeneration = typeof args.changeGeneration === 'number' ? args.changeGeneration : undefined

        await this.lintingSupportProvider.suppressDiagnostic(
            doc,
            args.range,
            args.id,
            shouldSuppressThroughoutFile,
            expectedVersion,
            expectedChangeGeneration
        )
    }
}

export default ExecuteCommandProvider
