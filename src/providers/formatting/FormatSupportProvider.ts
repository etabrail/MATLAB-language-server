// Copyright 2022 - 2025 The MathWorks, Inc.

import { DocumentFormattingParams, DocumentRangeFormattingParams, FormattingOptions, HandlerResult, Position, Range, TextDocuments, TextEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import { ActionErrorConditions, Actions, reportTelemetryAction } from '../../logging/TelemetryUtils'
import * as TextDocumentUtils from '../../utils/TextDocumentUtils'
import MVM from '../../mvm/impl/MVM'
import Logger from '../../logging/Logger'
import parse from '../../mvm/MdaParser'

/**
 * Handles requests for format-related features.
 * Currently, this handles formatting the entire document. In the future, this may be expanded to
 * include formatting a range witin the documemt.
 */
class FormatSupportProvider {
    constructor (private readonly matlabLifecycleManager: MatlabLifecycleManager, private readonly mvm: MVM) {}

    /**
     * Handles a request for document formatting.
     *
     * @param params Parameters from the onDocumentFormatting request
     * @param documentManager The text document manager
     * @param connection The language server connection
     * @returns An array of text edits required for the formatting operation, or null if the operation cannot be performed
     */
    async handleDocumentFormatRequest (params: DocumentFormattingParams, documentManager: TextDocuments<TextDocument>): Promise<HandlerResult<TextEdit[] | null | undefined, void>> {
        const docToFormat = documentManager.get(params.textDocument.uri)
        if (docToFormat == null) {
            return null
        }

        return await this.formatDocument(docToFormat, params.options)
    }

    async handleDocumentRangeFormatRequest (params: DocumentRangeFormattingParams, documentManager: TextDocuments<TextDocument>): Promise<TextEdit[] | null> {
        const docToFormat = documentManager.get(params.textDocument.uri)
        if (docToFormat == null) {
            return null
        }

        return await this.formatRange(docToFormat, params.range, params.options)
    }

    /**
     * Determines the edits required to format the given document.
     *
     * @param doc The document being formatted
     * @param options The formatting options
     * @returns An array of text edits required to format the document
     */
    private async formatDocument (doc: TextDocument, options: FormattingOptions): Promise<TextEdit[]> {
        return await this.formatWithMatlab(doc, options)
    }

    private async formatRange (doc: TextDocument, range: Range, options: FormattingOptions): Promise<TextEdit[]> {
        return await this.formatWithMatlab(doc, options, range)
    }

    private async formatWithMatlab (doc: TextDocument, options: FormattingOptions, formatRange?: Range): Promise<TextEdit[]> {
        const telemetryAction = (formatRange != null) ? Actions.FormatDocumentRange : Actions.FormatDocument

        // For formatting, we try to instantiate MATLAB® if it is not already running
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)

        // If MATLAB is not available, no-op
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement();
            reportTelemetryAction(telemetryAction, ActionErrorConditions.MatlabUnavailable);
            return [];
        }

        // As this action may have triggered MATLAB to launch, we may
        // need to wait until the MVM is ready before proceeding
        await this.mvm.waitUntilReady()

        try {
            const maxLine = Math.max(0, doc.lineCount - 1)
            let startLine = 0
            let endLine = maxLine

            if (formatRange != null) {
                // Clamp requested range to valid document line bounds and collapse endLine only when
                // end is at character 0 of a strictly subsequent line.
                startLine = Math.max(0, Math.min(maxLine, formatRange.start.line))
                const rawEnd = (formatRange.end.character === 0 && formatRange.end.line > formatRange.start.line)
                    ? formatRange.end.line - 1
                    : formatRange.end.line
                endLine = Math.max(0, Math.min(maxLine, rawEnd))
                if (startLine > endLine) {
                    return []
                }
            }

            const originalText = doc.getText()
            const hasBom = originalText.startsWith('\uFEFF')
            const textForMatlab = hasBom ? originalText.slice(1) : originalText

            // Detect dominant EOL on the formatted region (or full document) so a single stray LF
            // never flips an entire CRLF file and range formatting matches its surrounding lines.
            const eolSample = formatRange != null
                ? originalText.slice(
                    doc.offsetAt(Position.create(startLine, 0)),
                    doc.offsetAt(TextDocumentUtils.getRangeUntilLineEnd(doc, endLine, 0).end)
                )
                : originalText
            const crlfMatches = eolSample.match(/\r\n/g)
            const crlfCount = crlfMatches != null ? crlfMatches.length : 0
            const lfOnlyMatches = eolSample.replace(/\r\n/g, '').match(/\n/g)
            const lfOnlyCount = lfOnlyMatches != null ? lfOnlyMatches.length : 0
            const useCrlf = crlfCount > 0 && crlfCount >= lfOnlyCount

            const formattedText = await this.getFormattedText(textForMatlab, startLine, endLine, options)

            if (formattedText == null) {
                reportTelemetryAction(telemetryAction, 'Error formatting')
                return []
            }

            let textToReplace = (formatRange != null)
                ? formattedText.split('\n').slice(startLine, endLine + 1).join('\n')
                : formattedText

            if (useCrlf) {
                textToReplace = textToReplace.replace(/\r?\n/g, '\r\n')
            }
            if (hasBom && startLine === 0 && !textToReplace.startsWith('\uFEFF')) {
                textToReplace = '\uFEFF' + textToReplace
            }

            // Strip trailing `\r` from the line-end character offset on CRLF files so range formatting
            // does not delete the final line's `\r` and create mixed CRLF/LF line endings.
            const rawLineEnd = TextDocumentUtils.getRangeUntilLineEnd(doc, endLine, 0).end
            const lineText = TextDocumentUtils.getTextOnLine(doc, endLine)
            const endChar = lineText.endsWith('\r') ? rawLineEnd.character - 1 : rawLineEnd.character

            const edit = TextEdit.replace(
                Range.create(
                    Position.create(startLine, 0),
                    Position.create(rawLineEnd.line, endChar)
                ),
                textToReplace
            )

            reportTelemetryAction(telemetryAction)

            return [edit]
        } catch (err) {
            Logger.error(`Error caught while formatting ${(formatRange != null) ? 'range' : 'document'}`)
            Logger.error(err as string)
            return []
        }
    }

    private async getFormattedText (unformattedText: string, startLine: number, endLine: number, options: FormattingOptions): Promise<string | null> {
        const requestOpts = {
            insertSpaces: options.insertSpaces,
            tabSize: options.tabSize
        }

        const response = await this.mvm.feval(
            'matlabls.handlers.formatting.formatCode',
            1,
            [unformattedText, startLine, endLine, requestOpts]
        )

        if ('error' in response) {
            // Handle MVMError
            Logger.error('Error received while formatting document:')
            Logger.error(response.error.msg)
            return null
        }

        const formattedText = parse(response.result[0]) as string
        return formattedText
    }
}

export default FormatSupportProvider
