// Copyright 2022 - 2025 The MathWorks, Inc.

import * as childProcess from 'child_process'
import { URI } from 'vscode-uri'
import {
    CodeAction,
    CodeActionKind,
    CodeActionParams,
    Command,
    Diagnostic,
    DiagnosticSeverity,
    DocumentDiagnosticParams,
    DocumentDiagnosticReport,
    DocumentDiagnosticReportKind,
    ErrorCodes,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocumentEdit,
    TextDocuments,
    TextEdit,
    VersionedTextDocumentIdentifier,
    WorkspaceEdit
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import Logger from '../../logging/Logger'
import * as fs from 'fs/promises'
import * as path from 'path'
import which = require('which')
import { MatlabLSCommands } from '../lspCommands/ExecuteCommandProvider'
import ClientConnection from '../../ClientConnection'
import MVM from '../../mvm/impl/MVM'
import parse from '../../mvm/MdaParser'
import * as FileNameUtils from '../../utils/FileNameUtils'

type mlintSeverity = '0' | '1' | '2' | '3' | '4'

type RawLintResult =
    | { status: 'ok', lintData: string[] }
    | { status: 'unavailable', message: string, retriggerRequest: boolean }
    | { status: 'error', message: string }

type LintComputationResult =
    | { status: 'ok', diagnostics: Diagnostic[], codeActions: CodeAction[] }
    | { status: 'skipped_size_limit', analysisLimit: number }
    | { status: 'unavailable', message: string, retriggerRequest: boolean }
    | { status: 'error', message: string }

interface DiagnosticSnapshot {
    version: number
    changeGeneration: number
    diagnostics: Diagnostic[]
}

const LINT_DELAY = 500 // Delay (in ms) after keystroke before attempting to lint the document

// Lint result parsing constants
const LINT_MESSAGE_REGEX = /L (\d+) \(C (\d+)-?(\d*)\): ([\dA-Za-z]+): ML(\d): (.*)/
const FIX_FLAG_REGEX = /\(CAN FIX\)/
const FIX_MESSAGE_REGEX = /----FIX MESSAGE<\w+>\s+<(.*)>$/
const FIX_CHANGE_REGEX = /----CHANGE MESSAGE L (\d+) \(C (\d+)\);\s+L (\d+) \(C (\d+)\):\s+<(.*)>$/

/**
 * Handles requests for linting-related features.
 * Currently, this handles displaying diagnostics, providing quick-fixes,
 * and suppressing diagnostics.
 *
 * Note: When MATLAB® is not connected, diagnostics are only updated when
 * the file is saved and suppressing warnings is not available.
 */
class LintingSupportProvider {
    private readonly SEVERITY_MAP = {
        0: DiagnosticSeverity.Information,
        1: DiagnosticSeverity.Warning,
        2: DiagnosticSeverity.Error,
        3: DiagnosticSeverity.Error,
        4: DiagnosticSeverity.Error
    }

    private readonly _pendingFilesToLint = new Map<string, NodeJS.Timeout>()
    private readonly _availableCodeActions = new Map<string, CodeAction[]>()
    private readonly _latestDiagnosticSnapshots = new Map<string, DiagnosticSnapshot>()
    private readonly _lintTasks = new Map<string, Promise<void>>()
    private readonly _changeGenerations = new Map<string, number>()
    private readonly _pushGenerations = new Map<string, number>()
    private _disconnectEpoch = 0

    constructor (private readonly matlabLifecycleManager: MatlabLifecycleManager, private readonly mvm: MVM) {}

    /**
     * Records that a document's content changed, invalidating any in-flight lint results
     * and stale code actions for the previous content.
     */
    notifyDocumentChanged (textDocument: TextDocument): void {
        const uri = textDocument.uri
        this.clearTimerForDocumentUri(uri)
        this.bumpChangeGeneration(uri)
        this.clearCodeActionsForDocumentUri(uri)
        this._latestDiagnosticSnapshots.delete(uri)
    }

    /**
     * Resets pending lint queues and invalidates in-flight push runs when MATLAB disconnects
     * so reconnect cannot be blocked by stale tasks or overwritten by pre-disconnect results.
     */
    handleMatlabDisconnected (): void {
        const trackedUris = new Set<string>([
            ...this._pendingFilesToLint.keys(),
            ...this._lintTasks.keys(),
            ...this._changeGenerations.keys(),
            ...this._pushGenerations.keys(),
            ...this._availableCodeActions.keys(),
            ...this._latestDiagnosticSnapshots.keys()
        ])
        for (const timer of this._pendingFilesToLint.values()) {
            clearTimeout(timer)
        }
        this._disconnectEpoch += 1
        this._pendingFilesToLint.clear()
        this._lintTasks.clear()
        for (const uri of trackedUris) {
            this.bumpPushGeneration(uri)
        }
    }

    /**
     * Queues a document to be linted. This handles debouncing so
     * that linting is not performed on every keystroke.
     *
     * @param textDocument The document to be linted
     */
    queueLintingForDocument (textDocument: TextDocument): void {
        const uri = textDocument.uri
        this.clearTimerForDocumentUri(uri)
        this.bumpChangeGeneration(uri)
        this.clearCodeActionsForDocumentUri(uri)
        this._latestDiagnosticSnapshots.delete(uri)
        const timer = setTimeout(() => {
            this._pendingFilesToLint.delete(uri)
            void this.lintDocument(textDocument).catch(err => {
                Logger.error(`Debounced document linting failed for ${uri}: ${String(err)}`)
            })
        }, LINT_DELAY) // Specify timeout for debouncing, to avoid re-linting every keystroke while a user types
        timer.unref()
        this._pendingFilesToLint.set(uri, timer)
    }

    /**
     * Lints the document and publishes diagnostics (push mode).
     * Per-URI execution is serialized and checked against document version/generation so
     * older async runs or close-time events cannot overwrite newer diagnostics.
     *
     * @param textDocument The document being linted
     */
    async lintDocument (textDocument: TextDocument): Promise<void> {
        const uri = textDocument.uri
        const expectedVersion = textDocument.version
        const code = textDocument.getText()
        this.clearTimerForDocumentUri(uri)
        const startChangeGeneration = this.getChangeGeneration(uri)
        const pushGeneration = this.bumpPushGeneration(uri)

        const isStillCurrent = (): boolean => (
            this.getChangeGeneration(uri) === startChangeGeneration &&
            this.getPushGeneration(uri) === pushGeneration &&
            textDocument.version === expectedVersion
        )

        await this.enqueueLintTask(uri, async () => {
            if (!isStillCurrent()) {
                return
            }

            const result = await this.computeLintResults(uri, code, expectedVersion)

            if (!isStillCurrent()) {
                return
            }

            if (result.status === 'skipped_size_limit') {
                this.clearCodeActionsForDocumentUri(uri)
                this._latestDiagnosticSnapshots.delete(uri)
                void ClientConnection.getConnection().sendDiagnostics({
                    uri,
                    version: expectedVersion,
                    diagnostics: []
                })
                return
            }

            if (result.status !== 'ok') {
                this.clearCodeActionsForDocumentUri(uri)
                this._latestDiagnosticSnapshots.delete(uri)
                return
            }

            this._availableCodeActions.set(uri, result.codeActions)
            this._latestDiagnosticSnapshots.set(uri, {
                version: expectedVersion,
                changeGeneration: startChangeGeneration,
                diagnostics: result.diagnostics
            })

            void ClientConnection.getConnection().sendDiagnostics({
                uri,
                version: expectedVersion,
                diagnostics: result.diagnostics
            })
        })
    }

    /**
     * Handles LSP 3.17 pull diagnostic requests (`textDocument/diagnostic`).
     * Returns an authoritative `Full` diagnostic report on success, or throws an LSP
     * `ResponseError` when diagnostics cannot be computed or the document changed mid-flight.
     *
     * @param params Parameters for the document diagnostic request
     * @param documentManager The text document manager
     */
    async handleDocumentDiagnosticRequest (
        params: DocumentDiagnosticParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DocumentDiagnosticReport> {
        const uri = params.textDocument.uri
        const textDocument = documentManager.get(uri)
        if (textDocument == null) {
            throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${uri}`)
        }

        const expectedVersion = textDocument.version
        const code = textDocument.getText()
        const startChangeGeneration = this.getChangeGeneration(uri)
        const startDisconnectEpoch = this._disconnectEpoch
        this.clearTimerForDocumentUri(uri)

        const assertDocumentFresh = (): void => {
            if (this._disconnectEpoch !== startDisconnectEpoch) {
                throw new ResponseError(
                    LSPErrorCodes.ServerCancelled,
                    `MATLAB disconnected while computing diagnostics: ${uri}`,
                    { retriggerRequest: true }
                )
            }
            const currentDocument = documentManager.get(uri)
            if (
                currentDocument == null ||
                currentDocument.version !== expectedVersion ||
                this.getChangeGeneration(uri) !== startChangeGeneration
            ) {
                throw new ResponseError(
                    LSPErrorCodes.ContentModified,
                    `Document changed or closed while computing diagnostics: ${uri}`
                )
            }
        }

        return await this.enqueueLintTask(uri, async (): Promise<DocumentDiagnosticReport> => {
            assertDocumentFresh()

            const result = await this.computeLintResults(uri, code, expectedVersion)

            assertDocumentFresh()

            switch (result.status) {
                case 'ok':
                    this._availableCodeActions.set(uri, result.codeActions)
                    this._latestDiagnosticSnapshots.set(uri, {
                        version: expectedVersion,
                        changeGeneration: startChangeGeneration,
                        diagnostics: result.diagnostics
                    })
                    return {
                        kind: DocumentDiagnosticReportKind.Full,
                        items: result.diagnostics
                    }
                case 'skipped_size_limit':
                    this.clearCodeActionsForDocumentUri(uri)
                    this._latestDiagnosticSnapshots.delete(uri)
                    throw new ResponseError(
                        LSPErrorCodes.ServerCancelled,
                        `Diagnostics skipped because document exceeds maxFileSizeForAnalysis (${result.analysisLimit}).`,
                        { retriggerRequest: false }
                    )
                case 'unavailable':
                    this.clearCodeActionsForDocumentUri(uri)
                    this._latestDiagnosticSnapshots.delete(uri)
                    throw new ResponseError(
                        LSPErrorCodes.ServerCancelled,
                        result.message,
                        { retriggerRequest: result.retriggerRequest }
                    )
                case 'error':
                    this.clearCodeActionsForDocumentUri(uri)
                    this._latestDiagnosticSnapshots.delete(uri)
                    throw new ResponseError(ErrorCodes.InternalError, result.message)
            }
        })
    }

    /**
     * Cancels pending lint timers, invalidates in-flight lint work, clears cached code actions,
     * and optionally publishes an empty diagnostic list for a closed document.
     */
    handleDocumentClosed (textDocument: TextDocument, clearPublishedDiagnostics = true): void {
        const uri = textDocument.uri
        this.clearTimerForDocumentUri(uri)
        this.bumpChangeGeneration(uri)
        this._availableCodeActions.delete(uri)
        this._latestDiagnosticSnapshots.delete(uri)

        if (clearPublishedDiagnostics) {
            void ClientConnection.getConnection().sendDiagnostics({
                uri,
                version: textDocument.version,
                diagnostics: []
            })
        }
    }

    clearDiagnosticsForDocument (textDocument: TextDocument): void {
        this.handleDocumentClosed(textDocument, true)
    }

    /**
     * Handles a request for code actions.
     *
     * @param params Parameters from the onCodeAction request
     */
    handleCodeActionRequest (params: CodeActionParams): CodeAction[] {
        const uri = params.textDocument.uri
        const snapshot = this._latestDiagnosticSnapshots.get(uri)
        if (snapshot == null || snapshot.changeGeneration !== this.getChangeGeneration(uri)) {
            return []
        }

        const actions = this._availableCodeActions.get(uri) ?? []

        let codeActions = [...actions]

        // Filter to find unique diagnostics
        codeActions = codeActions.filter(action => {
            const diagnostic = action.diagnostics?.[0]
            if (diagnostic == null) {
                return false
            }
            return params.context.diagnostics.some(diag => this.isSameDiagnostic(diagnostic, diag))
        })

        if (!this.matlabLifecycleManager.isMatlabConnected()) {
            // Cannot suppress warnings without MATLAB
            return codeActions
        }

        // Add suppression commands
        const diagnostics = params.context.diagnostics
        const commands: Command[] = []
        diagnostics.forEach(diagnostic => {
            // Don't allow suppressing errors
            if (diagnostic.severity === DiagnosticSeverity.Error) {
                return
            }

            if (typeof diagnostic.code !== 'string' || diagnostic.code.length === 0) {
                return
            }

            if (!snapshot.diagnostics.some(current => this.isSameDiagnostic(current, diagnostic))) {
                return
            }

            const diagnosticCode = diagnostic.code

            // Add suppress-on-line option
            commands.push(Command.create(
                `Suppress message ${diagnosticCode} on this line`,
                MatlabLSCommands.MLINT_SUPPRESS_ON_LINE,
                {
                    id: diagnosticCode,
                    range: diagnostic.range,
                    uri,
                    version: snapshot.version,
                    changeGeneration: snapshot.changeGeneration
                }
            ))

            // Add suppress-in-file option
            commands.push(Command.create(
                `Suppress message ${diagnosticCode} in this file`,
                MatlabLSCommands.MLINT_SUPPRESS_IN_FILE,
                {
                    id: diagnosticCode,
                    range: diagnostic.range,
                    uri,
                    version: snapshot.version,
                    changeGeneration: snapshot.changeGeneration
                }
            ))
        })

        commands.forEach(command => {
            // Add suppression actions as Commands to be processed later.
            codeActions.push(CodeAction.create(command.title, command, CodeActionKind.QuickFix))
        })

        return codeActions
    }

    /**
     * Attempt to suppress a diagnostic.
     *
     * @param textDocument The document
     * @param range The range of the diagnostic being suppress
     * @param id The diagnostic's ID
     * @param shouldSuppressThroughoutFile Whether or not to suppress the diagnostic throughout the entire file
     * @param expectedVersion Optional document version from the issued code action command
     * @param expectedChangeGeneration Optional change generation from the issued code action command
     */
    async suppressDiagnostic (
        textDocument: TextDocument,
        range: Range,
        id: string,
        shouldSuppressThroughoutFile: boolean,
        expectedVersion?: number,
        expectedChangeGeneration?: number
    ): Promise<void> {
        const uri = textDocument.uri
        const targetVersion = expectedVersion ?? textDocument.version
        const targetChangeGeneration = expectedChangeGeneration ?? this.getChangeGeneration(uri)

        if (!this.isSuppressionTargetFresh(uri, textDocument.version, targetVersion, targetChangeGeneration, range, id)) {
            return
        }

        if (!this.mvm.isReady()) {
            // MVM not yet ready
            return
        }

        try {
            const rawText = textDocument.getText()
            const hasBom = rawText.startsWith('\uFEFF')
            const codeForMatlab = hasBom ? rawText.slice(1) : rawText
            const response = await this.mvm.feval(
                'matlabls.handlers.linting.getSuppressionEdits',
                1,
                [codeForMatlab, id, range.start.line + 1, shouldSuppressThroughoutFile]
            )

            if (!this.isSuppressionTargetFresh(uri, textDocument.version, targetVersion, targetChangeGeneration, range, id)) {
                return
            }

            if ('error' in response) {
                // Handle MVMError
                Logger.error('Error received while retrieving diagnostic suppression edits:')
                Logger.error(response.error.msg)
                return
            }

            const rawEdits = parse(response.result[0]) as TextEdit[]
            const edits = hasBom
                ? rawEdits.map(edit => ({
                    ...edit,
                    range: Range.create(
                        Position.create(
                            edit.range.start.line,
                            edit.range.start.line === 0 ? edit.range.start.character + 1 : edit.range.start.character
                        ),
                        Position.create(
                            edit.range.end.line,
                            edit.range.end.line === 0 ? edit.range.end.character + 1 : edit.range.end.character
                        )
                    )
                }))
                : rawEdits

            const wsEdit: WorkspaceEdit = {
                changes: {
                    [uri]: edits
                },
                documentChanges: [
                    TextDocumentEdit.create(
                        VersionedTextDocumentIdentifier.create(uri, targetVersion),
                        edits
                    )
                ]
            }

            await ClientConnection.getConnection().workspace.applyEdit(wsEdit)
        } catch (err) {
            Logger.error('Error caught while retrieving diagnostic suppression edits:')
            Logger.error(err as string)
        }
    }

    private isSuppressionTargetFresh (
        uri: string,
        currentDocVersion: number,
        targetVersion: number,
        targetChangeGeneration: number,
        range: Range,
        id: string
    ): boolean {
        const snapshot = this._latestDiagnosticSnapshots.get(uri)
        if (snapshot == null) {
            return false
        }

        if (currentDocVersion !== snapshot.version || targetVersion !== snapshot.version) {
            return false
        }

        if (this.getChangeGeneration(uri) !== snapshot.changeGeneration || targetChangeGeneration !== snapshot.changeGeneration) {
            return false
        }

        return snapshot.diagnostics.some(d =>
            d.code === id &&
            d.severity !== DiagnosticSeverity.Error &&
            d.range.start.line === range.start.line &&
            d.range.start.character === range.start.character &&
            d.range.end.line === range.end.line &&
            d.range.end.character === range.end.character
        )
    }

    /**
     * Clears any active linting timers for the provided document URI.
     *
     * @param uri The document URI
     */
    private clearTimerForDocumentUri (uri: string): void {
        const timerId = this._pendingFilesToLint.get(uri)
        if (timerId != null) {
            clearTimeout(timerId)
            this._pendingFilesToLint.delete(uri)
        }
    }

    /**
     * Clears any cached code actions for the provided document URI.
     *
     * @param uri The document URI
     */
    private clearCodeActionsForDocumentUri (uri: string): void {
        this._availableCodeActions.set(uri, [])
    }

    private getChangeGeneration (uri: string): number {
        return this._changeGenerations.get(uri) ?? 0
    }

    private bumpChangeGeneration (uri: string): number {
        const nextGeneration = this.getChangeGeneration(uri) + 1
        this._changeGenerations.set(uri, nextGeneration)
        return nextGeneration
    }

    private getPushGeneration (uri: string): number {
        return this._pushGenerations.get(uri) ?? 0
    }

    private bumpPushGeneration (uri: string): number {
        const nextGeneration = this.getPushGeneration(uri) + 1
        this._pushGenerations.set(uri, nextGeneration)
        return nextGeneration
    }

    private enqueueLintTask<T> (uri: string, task: () => Promise<T>): Promise<T> {
        const previousTask = this._lintTasks.get(uri)
        const currentTask = previousTask == null
            ? task()
            : previousTask.then(task, task)

        const settledTask = currentTask.then(() => undefined, () => undefined)
        this._lintTasks.set(uri, settledTask)

        const clearTask = (): void => {
            if (this._lintTasks.get(uri) === settledTask) {
                this._lintTasks.delete(uri)
            }
        }
        void settledTask.then(clearTask)

        return currentTask
    }

    private async computeLintResults (uri: string, code: string, documentVersion: number): Promise<LintComputationResult> {
        let analysisLimit = 0
        let matlabConnection: Awaited<ReturnType<MatlabLifecycleManager['getMatlabConnection']>> = null
        try {
            analysisLimit = (await ConfigurationManager.getConfiguration()).maxFileSizeForAnalysis
        } catch (err) {
            return {
                status: 'error',
                message: `Failed to read configuration for linting: ${String(err)}`
            }
        }
        const hasBom = code.startsWith('\uFEFF')
        const codeWithoutBom = hasBom ? code.slice(1) : code
        if (analysisLimit > 0 && codeWithoutBom.length > analysisLimit) {
            return { status: 'skipped_size_limit', analysisLimit }
        }

        try {
            matlabConnection = await this.matlabLifecycleManager.getMatlabConnection()
        } catch (err) {
            return {
                status: 'error',
                message: `Failed to query MATLAB connection for linting: ${String(err)}`
            }
        }
        const isMatlabAvailable = matlabConnection != null
        const fileName = FileNameUtils.getFilePathFromUri(uri, true)

        let rawResult: RawLintResult
        if (isMatlabAvailable) {
            // Use MATLAB-based linting for unsaved-buffer support, richer results, and fixes
            rawResult = await this.getLintResultsFromMatlab(codeWithoutBom, fileName)
        } else if (FileNameUtils.isMFile(uri)) {
            // Disconnected fallback: mlint executable analyzes the saved file on disk
            rawResult = await this.getLintResultsFromExecutable(uri, fileName, codeWithoutBom)
        } else {
            rawResult = {
                status: 'unavailable',
                message: 'MATLAB is not connected and fallback linting only supports .m files.',
                retriggerRequest: false
            }
        }

        if (rawResult.status !== 'ok') {
            return rawResult
        }

        const lintResults = this.processLintResults(uri, rawResult.lintData, documentVersion, hasBom)
        return {
            status: 'ok',
            diagnostics: lintResults.diagnostics,
            codeActions: lintResults.codeActions
        }
    }

    /**
     * Gets raw linting data from MATLAB.
     *
     * @param code The code to be linted
     * @param fileName The file's name
     * @returns Structured raw lint result distinguishing clean files from unavailable/failed analysis
     */
    private async getLintResultsFromMatlab (code: string, fileName: string): Promise<RawLintResult> {
        if (!this.mvm.isReady()) {
            return {
                status: 'unavailable',
                message: 'MATLAB MVM is not ready to compute diagnostics.',
                retriggerRequest: true
            }
        }

        if (code.length === 0) {
            return { status: 'ok', lintData: [] }
        }

        try {
            const response = await this.mvm.feval(
                'matlabls.handlers.linting.getLintData',
                1,
                [code, fileName]
            )

            if ('error' in response) {
                // Handle MVMError
                Logger.error('Error received while linting document:')
                Logger.error(response.error.msg)
                return {
                    status: 'error',
                    message: `MATLAB linting failed: ${String(response.error.msg)}`
                }
            }

            return {
                status: 'ok',
                lintData: parse(response.result[0]) as string[]
            }
        } catch (err) {
            Logger.error('Error caught while linting document:')
            Logger.error(err as string)
            return {
                status: 'error',
                message: `MATLAB linting failed: ${String(err)}`
            }
        }
    }

    private normalizeComparableText (text: string): string {
        const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
        return withoutBom.replace(/\r\n|\r/g, '\n')
    }

    private async verifyDiskMatchesBuffer (
        fileName: string,
        normalizedCode: string,
        phase: 'preflight' | 'postflight'
    ): Promise<RawLintResult | null> {
        let diskContent: string
        try {
            diskContent = await fs.readFile(fileName, 'utf8')
        } catch (err) {
            const nodeErr = err as NodeJS.ErrnoException
            if (nodeErr.code === 'ENOENT') {
                return {
                    status: 'unavailable',
                    message: phase === 'postflight'
                        ? 'MATLAB is not connected and the file on disk was removed during mlint analysis.'
                        : 'MATLAB is not connected and the document has not been saved to disk.',
                    retriggerRequest: phase === 'postflight'
                }
            }
            return {
                status: 'error',
                message: `Unable to read file from disk for mlint analysis: ${nodeErr.message}`
            }
        }

        if (this.normalizeComparableText(diskContent) !== normalizedCode) {
            return {
                status: 'unavailable',
                message: phase === 'postflight'
                    ? 'MATLAB is not connected and the file on disk changed during mlint analysis.'
                    : 'MATLAB is not connected and document has unsaved changes that differ from disk.',
                retriggerRequest: phase === 'postflight'
            }
        }

        return null
    }

    /**
     * Gets raw linting data using the mlint executable.
     *
     * @param uri The document's URI
     * @param fileName The file's name
     * @param code The in-memory document content
     * @returns Structured raw lint result for the file
     */
    private async getLintResultsFromExecutable (uri: string, fileName: string, code: string): Promise<RawLintResult> {
        if (URI.parse(uri).scheme !== 'file') {
            return {
                status: 'unavailable',
                message: 'MATLAB is not connected and fallback linting only supports files saved on disk.',
                retriggerRequest: false
            }
        }

        const mlintExecutable = await this.getMlintExecutable()

        if (mlintExecutable == null) {
            // Unable to locate executable
            return {
                status: 'unavailable',
                message: 'MATLAB is not connected and mlint executable was not found.',
                retriggerRequest: false
            }
        }

        const normalizedCode = this.normalizeComparableText(code)
        const preflightIssue = await this.verifyDiskMatchesBuffer(fileName, normalizedCode, 'preflight')
        if (preflightIssue != null) {
            return preflightIssue
        }

        const mlintArgs = [
            fileName,
            '-id',
            '-severity',
            '-fix'
        ]

        const execResult = await new Promise<RawLintResult>(resolve => {
            let settled = false
            let child: childProcess.ChildProcess | undefined
            const finish = (res: RawLintResult): void => {
                if (settled) {
                    return
                }
                settled = true
                clearTimeout(timeoutHandle)
                resolve(res)
            }
            const timeoutHandle = setTimeout(() => {
                try {
                    child?.kill()
                } catch {
                    // Ignore kill errors on already-exited child
                }
                Logger.error(`mlint executable timed out at ${mlintExecutable}`)
                finish({
                    status: 'error',
                    message: 'mlint executable timed out'
                })
            }, 30_000)
            timeoutHandle.unref()

            try {
                child = childProcess.execFile(
                    mlintExecutable,
                    mlintArgs,
                    (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => {
                        if (error != null) {
                            Logger.error(`Error from mlint executable: ${error.message}\n${error.stack ?? ''}`)
                            finish({
                                status: 'error',
                                message: `mlint executable failed: ${error.message}`
                            })
                            return
                        }
                        finish({
                            status: 'ok',
                            lintData: stderr.split(/\r?\n/) // For some reason, mlint appears to output on stderr instead of stdout
                        })
                    }
                )
            } catch (e) {
                Logger.error(`Error executing mlint executable at ${mlintExecutable}`)
                finish({
                    status: 'error',
                    message: `Error executing mlint executable at ${mlintExecutable}: ${String(e)}`
                })
            }
        })

        if (execResult.status !== 'ok') {
            return execResult
        }

        const postflightIssue = await this.verifyDiskMatchesBuffer(fileName, normalizedCode, 'postflight')
        if (postflightIssue != null) {
            return postflightIssue
        }

        return execResult
    }

    /**
     * Attempts to determine the path to the mlint executable.
     *
     * @returns The path to the mlint executable, or null if it cannot be determined
     */
    private async getMlintExecutable (): Promise<string | null> {
        const platformDirs = this.getBinDirectoriesForPlatform()
        if (platformDirs == null) {
            // Unable to determine platform
            return null
        }

        const matlabInstallPath = (await ConfigurationManager.getConfiguration()).installPath.trim()
        let binPath = ''

        if (matlabInstallPath !== '') {
            // Find the executable from the root installation directory
            binPath = path.normalize(path.join(matlabInstallPath, 'bin'))
        } else {
            // Try to find the executable based on the location of the `matlab` executable
            try {
                let resolvedPath = await which('matlab')
                if (resolvedPath !== '') {
                    resolvedPath = await fs.realpath(resolvedPath)
                    binPath = path.dirname(resolvedPath)
                }
            } catch {
                // `matlab` not found on path - no action
            }
        }

        if (binPath === '') {
            return null
        }

        for (const platformDir of platformDirs) {
            const mlintExecutablePath = path.normalize(path.join(
                binPath,
                platformDir,
                process.platform === 'win32' ? 'mlint.exe' : 'mlint'
            ))
            try {
                await fs.access(mlintExecutablePath)
                return mlintExecutablePath // return the first existing path
            } catch {
                // continue to the next iteration
            }
        }

        Logger.error(`Error finding mlint executable in ${binPath}`)

        return null
    }

    /**
     * Gets the name of platform-specific binary directory.
     *
     * @returns The binary directory name, or null if the platform is not recognized
     */
    private getBinDirectoriesForPlatform (): string[] | null {
        switch (process.platform) {
            case 'win32':
                return ['win64']
            case 'darwin':
                return ['maci64', 'maca64']
            case 'linux':
                return ['glnxa64']
            default:
                return null
        }
    }

    /**
     * Parses diagnostics and code actions from the raw lint data.
     *
     * @param uri THe linted document's URI
     * @param lintData The lint data for the document
     * @returns Parsed diagnostics and code actions
     */
    private processLintResults (
        uri: string,
        lintData: string[],
        documentVersion: number,
        hasBom = false
    ): { diagnostics: Diagnostic[], codeActions: CodeAction[] } {
        const diagnostics: Diagnostic[] = []
        const codeActions: CodeAction[] = []

        let dataIndex = 0
        while (dataIndex < lintData.length) {
            const message = lintData[dataIndex++]

            if (message === '') {
                continue
            }

            // Parse lint message
            // Diagnostics will be reported with a line like the following:
            //     L {lineNumber} (C {columnNumber}): {diagnosticId}: ML{severity}: {diagnosticMessage} (CAN FIX)
            // If the diagnostic cannot be fixed, the '(CAN FIX)' will not be present
            const parsedLine = message.match(LINT_MESSAGE_REGEX)
            if (parsedLine == null) {
                continue
            }

            const line = Math.max(parseInt(parsedLine[1]) - 1, 0)
            const bomOffset = (hasBom && line === 0) ? 1 : 0
            const startColumn = Math.max(parseInt(parsedLine[2]) - 1, 0) + bomOffset
            const endColumn = (parsedLine[3] !== '') ? parseInt(parsedLine[3]) + bomOffset : startColumn + 1 // +1 for open interval
            const id = parsedLine[4]
            const severity = this.SEVERITY_MAP[parsedLine[5] as mlintSeverity]
            let lintMessage: string = parsedLine[6]

            // Check if there are available fixes for this diagnostic
            const fixMatch = lintMessage.match(FIX_FLAG_REGEX)
            if (fixMatch != null) {
                lintMessage = lintMessage.replace(FIX_FLAG_REGEX, '').trim()
            }

            const diagnostic = Diagnostic.create(Range.create(line, startColumn, line, endColumn), lintMessage, severity, id, 'MATLAB')
            diagnostics.push(diagnostic)

            // Parse fix data for this diagnostic, if it exists
            if (fixMatch == null) {
                continue
            }

            if (dataIndex >= lintData.length) {
                continue
            }

            const fixInfo = lintData[dataIndex]

            // Parse fix message
            // Diagnostic fixes will be reported with lines like the following:
            //     ----FIX MESSAGE<{diagnosticFixId}> <{message}>
            //     ----CHANGE MESSAGE L {lineNumber} (C {columnNumber});  L {lineNumber} (C {columnNumber}):  <{text}>
            const fixMsgMatch = fixInfo.match(FIX_MESSAGE_REGEX)
            if (fixMsgMatch == null) {
                continue
            }
            dataIndex++
            const fixMsg = fixMsgMatch[1]

            // Gather fixes with versioned TextDocumentEdit so stale quick fixes cannot apply after edits
            const edits: TextEdit[] = []

            while (dataIndex < lintData.length) {
                const actionMsg = lintData[dataIndex]
                const actionMsgMatch = actionMsg.match(FIX_CHANGE_REGEX)
                if (actionMsgMatch == null) {
                    break
                }

                // Consume, since we matched
                dataIndex++

                const startLine = parseInt(actionMsgMatch[1]) - 1
                const startBomOffset = (hasBom && startLine === 0) ? 1 : 0
                const startColumn = parseInt(actionMsgMatch[2]) - 1 + startBomOffset
                const endLine = parseInt(actionMsgMatch[3]) - 1
                const endBomOffset = (hasBom && endLine === 0) ? 1 : 0
                const endColumn = parseInt(actionMsgMatch[4]) + endBomOffset
                const replaceText = actionMsgMatch[5]

                // Translate data into edits
                let edit: TextEdit
                if (startLine === endLine && startColumn === endColumn) {
                    // 1. Insert
                    edit = TextEdit.insert(Position.create(startLine, startColumn + 1), replaceText)
                } else if (replaceText.length === 0) {
                    // 2. Delete
                    edit = TextEdit.del(Range.create(startLine, startColumn, endLine, endColumn))
                } else {
                    // 3. Replace
                    edit = TextEdit.replace(Range.create(startLine, startColumn, endLine, endColumn), replaceText)
                }
                edits.push(edit)
            }

            // If a fix has been processed, create a code action
            if (edits.length > 0) {
                const wsEdit: WorkspaceEdit = {
                    documentChanges: [
                        TextDocumentEdit.create(
                            VersionedTextDocumentIdentifier.create(uri, documentVersion),
                            edits
                        )
                    ]
                }
                const action = CodeAction.create(fixMsg, wsEdit, CodeActionKind.QuickFix)
                action.diagnostics = [diagnostics[diagnostics.length - 1]]
                codeActions.push(action)
            }
        }

        return {
            diagnostics,
            codeActions
        }
    }

    /**
     * Determines whether two diagnostics are equivalent.
     *
     * @param a The first diagnostic
     * @param b The second diagnostic
     * @returns True if the diagnostics are the same. False otherwise.
     */
    private isSameDiagnostic (a: Diagnostic, b: Diagnostic): boolean {
        return a.code === b.code &&
            a.message === b.message &&
            a.range.start.character === b.range.start.character &&
            a.range.start.line === b.range.start.line &&
            a.range.end.character === b.range.end.character &&
            a.range.end.line === b.range.end.line &&
            a.severity === b.severity &&
            a.source === b.source
    }
}

export default LintingSupportProvider
