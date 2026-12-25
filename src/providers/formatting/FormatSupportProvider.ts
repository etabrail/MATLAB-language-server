// Copyright 2022 - 2025 The MathWorks, Inc.

import { DocumentFormattingParams, DocumentRangeFormattingParams, FormattingOptions, Position, Range, TextDocuments, TextEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import { ActionErrorConditions, Actions, reportTelemetryAction } from '../../logging/TelemetryUtils'
import * as TextDocumentUtils from '../../utils/TextDocumentUtils'
import MVM from '../../mvm/impl/MVM'
import Logger from '../../logging/Logger'
import parse from '../../mvm/MdaParser'

/** Handles document and range formatting requests. */
class FormatSupportProvider {
    constructor (private readonly matlabLifecycleManager: MatlabLifecycleManager, private readonly mvm: MVM) {}

    /**
     * Handles a request for document formatting.
     *
     * @param params Parameters from the onDocumentFormatting request
     * @param documentManager The text document manager
     * @returns An array of text edits required for the formatting operation, or null if the operation cannot be performed
     */
    async handleDocumentFormatRequest (params: DocumentFormattingParams, documentManager: TextDocuments<TextDocument>): Promise<TextEdit[] | null> {
        const docToFormat = documentManager.get(params.textDocument.uri)
        if (docToFormat == null) {
            return null
        }

        return await this.formatWithMatlab(docToFormat, documentManager, params.options)
    }

    async handleDocumentRangeFormatRequest (params: DocumentRangeFormattingParams, documentManager: TextDocuments<TextDocument>): Promise<TextEdit[] | null> {
        const docToFormat = documentManager.get(params.textDocument.uri)
        if (docToFormat == null) {
            return null
        }

        return await this.formatWithMatlab(docToFormat, documentManager, params.options, params.range)
    }

    private async formatWithMatlab (
        doc: TextDocument,
        documentManager: TextDocuments<TextDocument>,
        options: FormattingOptions,
        formatRange?: Range
    ): Promise<TextEdit[]> {
        const telemetryAction = (formatRange != null) ? Actions.FormatDocumentRange : Actions.FormatDocument
        const initialVersion = doc.version
        const isDocUnchanged = (): boolean => documentManager.get(doc.uri) === doc && doc.version === initialVersion

        // For formatting, we try to instantiate MATLAB® if it is not already running
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)

        // If MATLAB is not available, no-op
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement();
            reportTelemetryAction(telemetryAction, ActionErrorConditions.MatlabUnavailable);
            return [];
        }

        try {
            // As this action may have triggered MATLAB to launch, we may
            // need to wait until the MVM is ready before proceeding
            await this.mvm.waitUntilReady()
            if (!isDocUnchanged()) {
                return []
            }

            const originalText = doc.getText()
            const snapshotDoc = TextDocument.create(doc.uri, doc.languageId, initialVersion, originalText)
            const maxLine = Math.max(0, snapshotDoc.lineCount - 1)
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

            const hasBom = originalText.startsWith('\uFEFF')
            const textForMatlab = hasBom ? originalText.slice(1) : originalText

            // Detect dominant EOL on the formatted region (or full document) so a single stray LF
            // never flips an entire CRLF file and range formatting matches its surrounding lines.
            const eolSample = formatRange != null
                ? originalText.slice(
                    snapshotDoc.offsetAt(Position.create(startLine, 0)),
                    snapshotDoc.offsetAt(TextDocumentUtils.getRangeUntilLineEnd(snapshotDoc, endLine, 0).end)
                )
                : originalText
            const crlfMatches = eolSample.match(/\r\n/g)
            const crlfCount = crlfMatches != null ? crlfMatches.length : 0
            const lfOnlyMatches = eolSample.replace(/\r\n/g, '').match(/\n/g)
            const lfOnlyCount = lfOnlyMatches != null ? lfOnlyMatches.length : 0
            const useCrlf = crlfCount > 0 && crlfCount >= lfOnlyCount

            const formattedText = await this.getFormattedText(textForMatlab, startLine, endLine, options)

            if (!isDocUnchanged()) {
                return []
            }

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

            // Compute replacement range strictly against the snapshotted document, stripping trailing
            // `\r` on CRLF lines so range formatting never creates mixed CRLF/LF line endings.
            const rawLineEnd = TextDocumentUtils.getRangeUntilLineEnd(snapshotDoc, endLine, 0).end
            const lineText = TextDocumentUtils.getTextOnLine(snapshotDoc, endLine)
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
