// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import childProcess from 'child_process'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    CodeActionParams,
    DiagnosticSeverity,
    DocumentDiagnosticReportKind,
    ErrorCodes,
    ExecuteCommandParams,
    LSPErrorCodes,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { URI } from 'vscode-uri'

import ClientConnection from '../../../src/ClientConnection'
import ClientCapabilitiesManager from '../../../src/lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import LintingSupportProvider from '../../../src/providers/linting/LintingSupportProvider'
import ExecuteCommandProvider, { MatlabLSCommands } from '../../../src/providers/lspCommands/ExecuteCommandProvider'
import getMockMvm from '../../mocks/Mvm.mock'

interface Deferred<T = void> {
    promise: Promise<T>
    resolve: (value: T) => void
}

function createDeferred<T = void> (): Deferred<T> {
    let resolvePromise!: (value: T) => void
    const promise = new Promise<T>(resolve => {
        resolvePromise = resolve
    })
    return { promise, resolve: resolvePromise }
}

function createSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: false,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false,
        ...overrides
    }
}

function makeMdaStringArray (items: string[]): { mwtype: string, mwsize: [number, number], mwdata: string[] } {
    return {
        mwtype: 'string',
        mwsize: [items.length, 1],
        mwdata: items
    }
}

describe('LintingSupportProvider', () => {
    const uri = 'file:///C:/workspace/sample.m'

    let matlabLifecycleManager: MatlabLifecycleManager
    let mockMvm: ReturnType<typeof getMockMvm>
    let provider: LintingSupportProvider
    let executeCommandProvider: ExecuteCommandProvider
    let sendDiagnosticsStub: sinon.SinonStub
    let applyEditStub: sinon.SinonStub
    let tempDirs: string[]

    beforeEach(() => {
        tempDirs = []
        matlabLifecycleManager = new MatlabLifecycleManager()
        mockMvm = getMockMvm()
        mockMvm.isReady.returns(true)
        provider = new LintingSupportProvider(matlabLifecycleManager, mockMvm)
        executeCommandProvider = new ExecuteCommandProvider(provider)

        sendDiagnosticsStub = sinon.stub()
        applyEditStub = sinon.stub().resolves({ applied: true })
        sinon.stub(ClientConnection, 'getConnection').returns({
            sendDiagnostics: sendDiagnosticsStub,
            workspace: {
                applyEdit: applyEditStub
            }
        } as any)
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves(createSettings())
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)
    })

    afterEach(async () => {
        sinon.restore()
        await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })))
    })

    async function createTempMFile (fileName: string, content: string): Promise<{ filePath: string, fileUri: string }> {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-lint-test-'))
        tempDirs.push(dir)
        const filePath = path.join(dir, fileName)
        await fs.writeFile(filePath, content, 'utf8')
        return {
            filePath,
            fileUri: URI.file(filePath).toString()
        }
    }

    describe('pull diagnostics (textDocument/diagnostic)', () => {
        it('returns a Full report with parsed diagnostics and populates quick-fix code actions', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            mockMvm.feval.resolves({
                result: [makeMdaStringArray([
                    'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon to suppress output (in functions). (CAN FIX)',
                    '----FIX MESSAGE<NOPTS> <Add semicolon>',
                    '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 5):  <;>'
                ])]
            })

            const report = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )

            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(report.items.length, 1)
            assert.strictEqual(report.items[0].code, 'NOPTS')
            assert.strictEqual(report.items[0].severity, DiagnosticSeverity.Warning)
            assert.strictEqual(report.items[0].source, 'MATLAB')
            assert.deepStrictEqual(report.items[0].range, Range.create(0, 0, 0, 5))
            assert.strictEqual(sendDiagnosticsStub.called, false)

            const codeActionParams: CodeActionParams = {
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            }
            const actions = provider.handleCodeActionRequest(codeActionParams)
            assert.ok(actions.some(action => action.title === 'Add semicolon'))
        })

        it('handles trailing (CAN FIX) lines without crashing or dropping subsequent diagnostics', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\ny = 2\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            mockMvm.feval.resolves({
                result: [makeMdaStringArray([
                    'L 1 (C 1-5): NOPTS: ML1: Echoed message containing (CAN FIX)',
                    'L 2 (C 1-5): NOPTS: ML1: Trailing diagnostic (CAN FIX)'
                ])]
            })

            const report = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )

            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(report.items.length, 2)
            assert.strictEqual(report.items[0].range.start.line, 0)
            assert.strictEqual(report.items[1].range.start.line, 1)
        })

        it('returns an authoritative empty Full report for clean and empty files', async () => {
            const cleanDoc = TextDocument.create(uri, 'matlab', 1, 'x = 1;\n')
            const documentManager = new TextDocuments(TextDocument)
            const getStub = sinon.stub(documentManager, 'get')
            getStub.withArgs(uri).returns(cleanDoc)
            mockMvm.feval.resolves({ result: [makeMdaStringArray([])] })

            const cleanReport = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )
            assert.deepStrictEqual(cleanReport, { kind: DocumentDiagnosticReportKind.Full, items: [] })

            const emptyDoc = TextDocument.create(uri, 'matlab', 2, '')
            getStub.withArgs(uri).returns(emptyDoc)
            mockMvm.feval.resetHistory()

            const emptyReport = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )
            assert.deepStrictEqual(emptyReport, { kind: DocumentDiagnosticReportKind.Full, items: [] })
            assert.strictEqual(mockMvm.feval.called, false)
        })

        it('throws InvalidParams when the document is not open', async () => {
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').returns(undefined)

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
            )
        })

        it('throws ServerCancelled (retriggerRequest=true) when MVM is not ready instead of returning clean', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)
            mockMvm.isReady.returns(false)

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager),
                (err: unknown) => (
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.ServerCancelled &&
                    (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === true
                )
            )
        })

        it('throws InternalError when MATLAB linting returns an MVM error or rejects', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)
            mockMvm.feval.resolves({ error: { msg: 'checkcode failure' } })

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )

            mockMvm.feval.rejects(new Error('mvm disconnected'))

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )
        })

        it('throws ServerCancelled (retriggerRequest=false) when file exceeds maxFileSizeForAnalysis', async () => {
            (ConfigurationManager.getConfiguration as sinon.SinonStub).resolves(
                createSettings({ maxFileSizeForAnalysis: 4 })
            )
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 12345;\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager),
                (err: unknown) => (
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.ServerCancelled &&
                    (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === false
                )
            )
        })

        it('throws ServerCancelled (retriggerRequest=false) when MATLAB is disconnected and mlint is unavailable', async () => {
            (matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves(null)
            sinon.stub(provider as any, 'getMlintExecutable').resolves(null)
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager),
                (err: unknown) => (
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.ServerCancelled &&
                    (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === false
                )
            )
        })

        it('throws ContentModified if the document changes or closes mid-flight', async () => {
            const docV1 = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const docV2 = TextDocument.create(uri, 'matlab', 2, 'x = 1;\n')
            const documentManager = new TextDocuments(TextDocument)
            const getStub = sinon.stub(documentManager, 'get')
            getStub.withArgs(uri).returns(docV1)

            const fevalDeferred = createDeferred<{ result: unknown[] }>()
            mockMvm.feval.returns(fevalDeferred.promise)

            const pendingReport = provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )

            // Simulate an edit arriving while MATLAB checkcode is in flight
            getStub.withArgs(uri).returns(docV2)
            provider.notifyDocumentChanged(docV2)
            fevalDeferred.resolve({
                result: [makeMdaStringArray([
                    'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.'
                ])]
            })

            await assert.rejects(
                pendingReport,
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )

            // Also verify mid-flight close invalidates the request
            const docClose = TextDocument.create(uri, 'matlab', 3, 'y = 2\n')
            getStub.withArgs(uri).returns(docClose)
            const closeFevalDeferred = createDeferred<{ result: unknown[] }>()
            mockMvm.feval.returns(closeFevalDeferred.promise)

            const pendingCloseReport = provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )
            getStub.withArgs(uri).returns(undefined)
            provider.handleDocumentClosed(docClose, false)
            closeFevalDeferred.resolve({ result: [makeMdaStringArray([])] })

            await assert.rejects(
                pendingCloseReport,
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })
    })

    describe('push diagnostics serialization and freshness', () => {
        it('publishes versioned diagnostics and drops stale overlapping push runs', async () => {
            const docV1 = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const docV2 = TextDocument.create(uri, 'matlab', 2, 'x = 1;\n')

            const firstDeferred = createDeferred<{ result: unknown[] }>()
            mockMvm.feval.onFirstCall().returns(firstDeferred.promise)
            mockMvm.feval.onSecondCall().resolves({ result: [makeMdaStringArray([])] })

            const firstLint = provider.lintDocument(docV1)
            const secondLint = provider.lintDocument(docV2)

            firstDeferred.resolve({
                result: [makeMdaStringArray([
                    'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.'
                ])]
            })

            await Promise.all([firstLint, secondLint])

            assert.strictEqual(sendDiagnosticsStub.callCount, 1)
            assert.deepStrictEqual(sendDiagnosticsStub.firstCall.args[0], {
                uri,
                version: 2,
                diagnostics: []
            })
        })

        it('invalidates in-flight push diagnostics when the document closes', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const fevalDeferred = createDeferred<{ result: unknown[] }>()
            mockMvm.feval.returns(fevalDeferred.promise)

            const pendingLint = provider.lintDocument(doc)
            provider.handleDocumentClosed(doc, true)

            fevalDeferred.resolve({
                result: [makeMdaStringArray([
                    'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.'
                ])]
            })

            await pendingLint

            assert.strictEqual(sendDiagnosticsStub.callCount, 1)
            assert.deepStrictEqual(sendDiagnosticsStub.firstCall.args[0], {
                uri,
                version: 1,
                diagnostics: []
            })
        })

        it('does not publish empty clean diagnostics when MATLAB linting fails in push mode', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            mockMvm.feval.resolves({ error: { msg: 'checkcode failure' } })

            await provider.lintDocument(doc)

            assert.strictEqual(sendDiagnosticsStub.called, false)
        })
    })

    describe('disconnected mlint fallback matrix (pull and push)', () => {
        beforeEach(() => {
            (matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves(null);
            (matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(false)
            sinon.stub(provider as any, 'getMlintExecutable').resolves('mlint.exe')
        })

        it('parses diagnostics and quick fixes from CRLF stderr when saved file matches disk', async () => {
            const code = 'x = 1\n'
            const { fileUri } = await createTempMFile('saved_match.m', code)
            const doc = TextDocument.create(fileUri, 'matlab', 1, code)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            const execFileStub = sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
                callback(
                    null,
                    '',
                    'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon to suppress output (in functions). (CAN FIX)\r\n' +
                    '----FIX MESSAGE<NOPTS> <Add semicolon>\r\n' +
                    '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 5):  <;>\r\n'
                )
                return {} as any
            })

            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager)
            assert.strictEqual(execFileStub.callCount, 1)
            assert.strictEqual(execFileStub.firstCall.args[1][0], URI.parse(fileUri).fsPath)
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(report.items.length, 1)
            assert.strictEqual(report.items[0].code, 'NOPTS')
            assert.strictEqual(report.items[0].message, 'Terminate statement with semicolon to suppress output (in functions).')
            assert.strictEqual(report.items[0].message.includes('\r'), false)

            const actions = provider.handleCodeActionRequest({
                textDocument: { uri: fileUri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            assert.strictEqual(actions.length, 1)
            assert.strictEqual(actions[0].title, 'Add semicolon')

            await provider.lintDocument(doc)
            assert.strictEqual(sendDiagnosticsStub.callCount, 1)
            assert.strictEqual(sendDiagnosticsStub.firstCall.args[0].uri, fileUri)
            assert.strictEqual(sendDiagnosticsStub.firstCall.args[0].version, 1)
            assert.strictEqual(sendDiagnosticsStub.firstCall.args[0].diagnostics.length, 1)
            assert.strictEqual(sendDiagnosticsStub.firstCall.args[0].diagnostics[0].code, 'NOPTS')
        })

        it('treats CRLF and CR-only disk files as matching LF in-memory buffer', async () => {
            const crlf = await createTempMFile('crlf.m', 'x = 1\r\ny = 2;\r\n')
            const crOnly = await createTempMFile('cronly.m', 'x = 1\ry = 2;\r')
            const lfBuffer = 'x = 1\ny = 2;\n'

            sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
                callback(null, '', 'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.\r\n')
                return {} as any
            })

            const documentManager = new TextDocuments(TextDocument)
            const getStub = sinon.stub(documentManager, 'get')

            const crlfDoc = TextDocument.create(crlf.fileUri, 'matlab', 1, lfBuffer)
            getStub.withArgs(crlf.fileUri).returns(crlfDoc)
            const crlfReport = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri: crlf.fileUri } }, documentManager)
            assert.strictEqual(crlfReport.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(crlfReport.items.length, 1)

            const crDoc = TextDocument.create(crOnly.fileUri, 'matlab', 1, lfBuffer)
            getStub.withArgs(crOnly.fileUri).returns(crDoc)
            const crReport = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri: crOnly.fileUri } }, documentManager)
            assert.strictEqual(crReport.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(crReport.items.length, 1)

            await provider.lintDocument(crlfDoc)
            await provider.lintDocument(crDoc)
            assert.strictEqual(sendDiagnosticsStub.callCount, 2)
        })

        it('rejects unsaved/dirty buffers that differ from disk without invoking mlint or publishing diagnostics', async () => {
            const { fileUri } = await createTempMFile('dirty.m', 'x = 1\n')
            const cleanSavedDoc = TextDocument.create(fileUri, 'matlab', 1, 'x = 1\n')
            const dirtyDoc = TextDocument.create(fileUri, 'matlab', 2, 'x = 1;\n')
            const documentManager = new TextDocuments(TextDocument)
            const getStub = sinon.stub(documentManager, 'get')

            const execFileStub = sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
                callback(
                    null,
                    '',
                    'L 1 (C 1-5): NOPTS: ML1: Add semicolon (CAN FIX)\r\n' +
                    '----FIX MESSAGE<NOPTS> <Add semicolon>\r\n' +
                    '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 5):  <;>\r\n'
                )
                return {} as any
            })

            // Populate snapshot/actions from clean saved state first
            getStub.withArgs(fileUri).returns(cleanSavedDoc)
            const initialReport = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager)
            assert.strictEqual(initialReport.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(initialReport.items.length, 1)

            execFileStub.resetHistory()
            getStub.withArgs(fileUri).returns(dirtyDoc)

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager),
                (err: unknown) => (
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.ServerCancelled &&
                    (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === false
                )
            )
            assert.strictEqual(execFileStub.called, false)

            // Prior stale actions must have been cleared on non-ok result
            const staleActions = provider.handleCodeActionRequest({
                textDocument: { uri: fileUri },
                range: initialReport.items[0].range,
                context: { diagnostics: initialReport.items }
            })
            assert.deepStrictEqual(staleActions, [])

            await provider.lintDocument(dirtyDoc)
            assert.strictEqual(execFileStub.called, false)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('rejects missing files on disk and non-file URIs without invoking mlint', async () => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-lint-missing-'))
            tempDirs.push(dir)
            const missingUri = URI.file(path.join(dir, 'unsaved_new.m')).toString()
            const untitledUri = 'untitled:Untitled-1.m'

            const missingDoc = TextDocument.create(missingUri, 'matlab', 1, 'x = 1\n')
            const untitledDoc = TextDocument.create(untitledUri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            const getStub = sinon.stub(documentManager, 'get')
            getStub.withArgs(missingUri).returns(missingDoc)
            getStub.withArgs(untitledUri).returns(untitledDoc)

            const execFileStub = sinon.stub(childProcess, 'execFile')

            for (const targetUri of [missingUri, untitledUri]) {
                await assert.rejects(
                    provider.handleDocumentDiagnosticRequest({ textDocument: { uri: targetUri } }, documentManager),
                    (err: unknown) => (
                        err instanceof ResponseError &&
                        err.code === LSPErrorCodes.ServerCancelled &&
                        (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === false
                    )
                )
            }

            await provider.lintDocument(missingDoc)
            await provider.lintDocument(untitledDoc)
            assert.strictEqual(execFileStub.called, false)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('returns InternalError in pull and suppresses fake clean push on nonzero mlint exit with stderr', async () => {
            const code = 'x = 1\n'
            const { fileUri } = await createTempMFile('nonzero_exit.m', code)
            const doc = TextDocument.create(fileUri, 'matlab', 1, code)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
                const err = Object.assign(new Error('Command failed'), { code: 1 })
                callback(err, '', 'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.\r\n')
                return {} as any
            })

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )

            await provider.lintDocument(doc)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('returns ServerCancelled(retriggerRequest=false) in pull and skips push when mlint executable is missing', async () => {
            (provider as any).getMlintExecutable.resolves(null)
            const code = 'x = 1\n'
            const { fileUri } = await createTempMFile('no_mlint.m', code)
            const doc = TextDocument.create(fileUri, 'matlab', 1, code)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            const execFileStub = sinon.stub(childProcess, 'execFile')

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager),
                (err: unknown) => (
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.ServerCancelled &&
                    (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === false
                )
            )

            await provider.lintDocument(doc)
            assert.strictEqual(execFileStub.called, false)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('returns InternalError in pull and suppresses fake clean push on synchronous execFile throw', async () => {
            const code = 'x = 1\n'
            const { fileUri } = await createTempMFile('sync_throw.m', code)
            const doc = TextDocument.create(fileUri, 'matlab', 1, code)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            sinon.stub(childProcess, 'execFile').throws(new Error('spawn EACCES'))

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )

            await provider.lintDocument(doc)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('returns InternalError in pull and suppresses fake clean push on non-ENOENT disk read errors', async () => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-lint-eisdir-'))
            tempDirs.push(dir)
            const dirPath = path.join(dir, 'directory_as_mfile.m')
            await fs.mkdir(dirPath)
            const dirUri = URI.file(dirPath).toString()

            const doc = TextDocument.create(dirUri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(dirUri).returns(doc)

            const execFileStub = sinon.stub(childProcess, 'execFile')

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri: dirUri } }, documentManager),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )

            await provider.lintDocument(doc)
            assert.strictEqual(execFileStub.called, false)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('rejects stale mlint results in pull and push when disk mutates while mlint is running (N1)', async () => {
            const code = 'x = 1\n'
            const { filePath, fileUri } = await createTempMFile('toctou.m', code)
            const doc = TextDocument.create(fileUri, 'matlab', 1, code)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            sinon.stub(childProcess, 'execFile').callsFake((_cmd: any, _args: any, callback: any) => {
                void fs.writeFile(filePath, 'x = 2;\n', 'utf8').then(() => {
                    callback(null, '', 'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.\r\n')
                })
                return {} as any
            })

            await assert.rejects(
                provider.handleDocumentDiagnosticRequest({ textDocument: { uri: fileUri } }, documentManager),
                (err: unknown) => (
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.ServerCancelled &&
                    (err.data as { retriggerRequest?: boolean } | undefined)?.retriggerRequest === true
                )
            )

            // Restore initial disk content, then mutate again during push execution
            await fs.writeFile(filePath, code, 'utf8')
            await provider.lintDocument(doc)
            assert.strictEqual(sendDiagnosticsStub.called, false)
        })

        it('accepts a UTF-8 BOM-prefixed disk file matching a non-BOM editor buffer (N2)', async () => {
            const bufferCode = 'x = 1\n'
            const { fileUri } = await createTempMFile('bom_saved.m', '\uFEFFx = 1\r\n')
            const doc = TextDocument.create(fileUri, 'matlab', 2, bufferCode)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            const execFileStub = sinon.stub(childProcess, 'execFile').callsFake((_cmd: any, _args: any, callback: any) => {
                callback(null, '', 'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.\r\n')
                return {} as any
            })

            const report = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri: fileUri } },
                documentManager
            )
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(report.items.length, 1)
            assert.strictEqual(report.items[0].code, 'NOPTS')

            await provider.lintDocument(doc)
            assert.strictEqual(execFileStub.callCount, 2)
            assert.strictEqual(sendDiagnosticsStub.callCount, 1)
            assert.strictEqual(sendDiagnosticsStub.firstCall.args[0].version, 2)
            assert.strictEqual(sendDiagnosticsStub.firstCall.args[0].diagnostics.length, 1)
        })

        it('returns empty Full pull report and versioned empty push for a clean saved mlint file', async () => {
            const code = 'x = 1;\n'
            const { fileUri } = await createTempMFile('clean_saved.m', code)
            const doc = TextDocument.create(fileUri, 'matlab', 4, code)
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(fileUri).returns(doc)

            sinon.stub(childProcess, 'execFile').callsFake((_cmd: any, _args: any, callback: any) => {
                callback(null, '', '')
                return {} as any
            })

            const report = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri: fileUri } },
                documentManager
            )
            assert.deepStrictEqual(report, { kind: DocumentDiagnosticReportKind.Full, items: [] })

            await provider.lintDocument(doc)
            assert.strictEqual(sendDiagnosticsStub.callCount, 1)
            assert.deepStrictEqual(sendDiagnosticsStub.firstCall.args[0], {
                uri: fileUri,
                version: 4,
                diagnostics: []
            })
        })
    })

    describe('suppression command ownership and staleness protection (Medium #7)', () => {
        const fixableWarningLintData = [
            'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon. (CAN FIX)',
            '----FIX MESSAGE<NOPTS> <Add semicolon>',
            '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 5):  <;>'
        ]
        const errorLintData = [
            'L 1 (C 1-5): SYTAX: ML2: Parse error at x.'
        ]

        it('emits versioned documentChanges without unversioned changes on quick fixes (N4)', async () => {
            const docV3 = TextDocument.create(uri, 'matlab', 3, 'x = 1\n')
            const docV4 = TextDocument.create(uri, 'matlab', 4, 'x = 1;\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(docV3)
            mockMvm.feval.resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })

            const report = await provider.handleDocumentDiagnosticRequest(
                { textDocument: { uri } },
                documentManager
            )
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
            const actions = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            const quickFix = actions.find(action => action.title === 'Add semicolon')
            assert.ok(quickFix?.edit != null)
            assert.strictEqual(quickFix.edit.changes, undefined)
            assert.strictEqual(quickFix.edit.documentChanges?.length, 1)
            const docEdit = quickFix.edit.documentChanges[0] as { textDocument: { uri: string, version: number }, edits: unknown[] }
            assert.deepStrictEqual(docEdit.textDocument, { uri, version: 3 })
            assert.strictEqual(docEdit.edits.length, 1)

            // Subsequent edit invalidates quick fixes for new requests; previously issued fix carries v3 version guard
            provider.notifyDocumentChanged(docV4)
            const staleActions = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            assert.strictEqual(staleActions.length, 0)
        })

        it('issues suppression commands only for latest non-error diagnostics with valid string codes', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            mockMvm.feval.resolves({
                result: [makeMdaStringArray([...fixableWarningLintData, ...errorLintData])]
            })

            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager)
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(report.items.length, 2)

            const foreignDiag = {
                ...report.items[0],
                code: 'OTHER'
            }
            const numericCodeDiag = {
                ...report.items[0],
                code: 123 as any
            }

            const actions = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: {
                    diagnostics: [report.items[0], report.items[1], foreignDiag, numericCodeDiag]
                }
            })

            // 1 quick fix + 2 suppression commands for warning NOPTS; none for error SYTAX, foreignDiag, or numericCodeDiag
            assert.strictEqual(actions.length, 3)
            const suppressActions = actions.filter(a => a.command != null)
            assert.strictEqual(suppressActions.length, 2)
            assert.strictEqual(suppressActions[0].command?.command, MatlabLSCommands.MLINT_SUPPRESS_ON_LINE)
            assert.strictEqual(suppressActions[1].command?.command, MatlabLSCommands.MLINT_SUPPRESS_IN_FILE)
            assert.deepStrictEqual(suppressActions[0].command?.arguments?.[0], {
                id: 'NOPTS',
                range: report.items[0].range,
                uri,
                version: 1,
                changeGeneration: 0
            })
        })

        it('invalidates both quick fixes and suppression commands after notifyDocumentChanged or queueLintingForDocument', async () => {
            const docV1 = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const docV2 = TextDocument.create(uri, 'matlab', 2, 'y = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(docV1)

            mockMvm.feval.resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })
            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager)
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)

            // Verify actions exist before edit
            const initialActions = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            assert.strictEqual(initialActions.length, 3)

            // Simulate edit via notifyDocumentChanged -> must invalidate both quick fixes and suppression commands
            provider.notifyDocumentChanged(docV2)
            const actionsAfterNotify = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            assert.deepStrictEqual(actionsAfterNotify, [])

            // Re-lint at v2, then simulate queueLintingForDocument -> must also invalidate
            const docManagerV2 = new TextDocuments(TextDocument)
            sinon.stub(docManagerV2, 'get').withArgs(uri).returns(docV2)
            const reportV2 = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, docManagerV2)
            assert.strictEqual(reportV2.kind, DocumentDiagnosticReportKind.Full)
            assert.strictEqual(
                provider.handleCodeActionRequest({
                    textDocument: { uri },
                    range: reportV2.items[0].range,
                    context: { diagnostics: reportV2.items }
                }).length,
                3
            )

            const docV3 = TextDocument.create(uri, 'matlab', 3, 'z = 1\n')
            provider.queueLintingForDocument(docV3)
            const actionsAfterQueue = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: reportV2.items[0].range,
                context: { diagnostics: reportV2.items }
            })
            assert.deepStrictEqual(actionsAfterQueue, [])
            // Clear pending debounce timer
            provider.handleDocumentClosed(docV3, false)
        })

        it('executes valid suppression command and applies workspace edit', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            mockMvm.feval.onFirstCall().resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })
            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager)
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)

            const actions = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            const suppressAction = actions.find(a => a.command?.command === MatlabLSCommands.MLINT_SUPPRESS_ON_LINE)
            assert.ok(suppressAction?.command != null)

            mockMvm.feval.onSecondCall().resolves({
                result: [{
                    mwtype: 'struct',
                    mwsize: [1, 1],
                    mwdata: [{
                        range: { start: { line: 0, character: 5 }, end: { line: 0, character: 5 } },
                        newText: ' %#ok<NOPTS>'
                    }]
                }]
            })

            await executeCommandProvider.handleExecuteCommand({
                command: suppressAction.command.command,
                arguments: suppressAction.command.arguments
            }, documentManager)

            assert.strictEqual(mockMvm.feval.callCount, 2)
            assert.strictEqual(mockMvm.feval.secondCall.args[0], 'matlabls.handlers.linting.getSuppressionEdits')
            assert.strictEqual(applyEditStub.callCount, 1)
            assert.strictEqual(applyEditStub.firstCall.args[0].documentChanges[0].textDocument.version, 1)
        })

        it('rejects stale suppression execution after an edit without calling feval or applyEdit', async () => {
            const docV1 = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const docV2 = TextDocument.create(uri, 'matlab', 2, 'x = 2\n')
            const documentManager = new TextDocuments(TextDocument)
            const getStub = sinon.stub(documentManager, 'get')
            getStub.withArgs(uri).returns(docV1)

            mockMvm.feval.resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })
            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager)
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)

            const actions = provider.handleCodeActionRequest({
                textDocument: { uri },
                range: report.items[0].range,
                context: { diagnostics: report.items }
            })
            const suppressAction = actions.find(a => a.command?.command === MatlabLSCommands.MLINT_SUPPRESS_IN_FILE)
            assert.ok(suppressAction?.command != null)

            // Edit arrives after codeAction was issued
            getStub.withArgs(uri).returns(docV2)
            provider.notifyDocumentChanged(docV2)
            mockMvm.feval.resetHistory()

            await executeCommandProvider.handleExecuteCommand({
                command: suppressAction.command.command,
                arguments: suppressAction.command.arguments
            }, documentManager)

            assert.strictEqual(mockMvm.feval.called, false)
            assert.strictEqual(applyEditStub.called, false)
        })

        it('rejects mid-flight suppression edits including in-place TextDocument.update + re-lint when optional args are omitted', async () => {
            const doc = TextDocument.create(uri, 'matlab', 1, 'x = 1\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(doc)

            mockMvm.feval.onFirstCall().resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })
            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager)
            assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)

            // Case 1: notifyDocumentChanged while suppression feval is in flight
            const suppressDeferred1 = createDeferred<{ result: unknown[] }>()
            mockMvm.feval.onSecondCall().returns(suppressDeferred1.promise)

            const pendingSuppress1 = provider.suppressDiagnostic(doc, report.items[0].range, 'NOPTS', false)
            provider.notifyDocumentChanged(TextDocument.create(uri, 'matlab', 2, 'y = 1\n'))
            suppressDeferred1.resolve({ result: [[]] })
            await pendingSuppress1
            assert.strictEqual(applyEditStub.called, false)

            // Re-establish clean v2 snapshot
            TextDocument.update(doc, [{ text: 'x = 1\n' }], 2)
            mockMvm.feval.onThirdCall().resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })
            await provider.lintDocument(doc)

            // Case 2: in-place TextDocument.update + re-lint while suppression feval is in flight, omitting optional args
            const suppressDeferred2 = createDeferred<{ result: unknown[] }>()
            mockMvm.feval.onCall(3).returns(suppressDeferred2.promise)
            mockMvm.feval.onCall(4).resolves({ result: [makeMdaStringArray(fixableWarningLintData)] })

            const pendingSuppress2 = provider.suppressDiagnostic(doc, report.items[0].range, 'NOPTS', false)
            TextDocument.update(doc, [{ text: 'x = 2\n' }], 3)
            await provider.lintDocument(doc)
            suppressDeferred2.resolve({ result: [[]] })
            await pendingSuppress2

            assert.strictEqual(applyEditStub.called, false)
        })

        it('ignores missing or malformed ExecuteCommandParams arguments without throwing', async () => {
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').returns(undefined)

            const malformedPayloads: ExecuteCommandParams[] = [
                { command: MatlabLSCommands.MLINT_SUPPRESS_ON_LINE },
                { command: MatlabLSCommands.MLINT_SUPPRESS_ON_LINE, arguments: [] },
                { command: MatlabLSCommands.MLINT_SUPPRESS_ON_LINE, arguments: [null] },
                { command: MatlabLSCommands.MLINT_SUPPRESS_ON_LINE, arguments: [{ id: 'NOPTS', range: Range.create(0, 0, 0, 1) }] },
                { command: MatlabLSCommands.MLINT_SUPPRESS_ON_LINE, arguments: [{ uri, range: Range.create(0, 0, 0, 1) }] },
                { command: MatlabLSCommands.MLINT_SUPPRESS_ON_LINE, arguments: [{ uri, id: 'NOPTS', range: { start: { line: 0, character: 0 } } }] },
                { command: MatlabLSCommands.MLINT_SUPPRESS_IN_FILE, arguments: [{ uri, id: 'NOPTS', range: Range.create(0, 0, 0, 1) }] }
            ]

            for (const params of malformedPayloads) {
                await executeCommandProvider.handleExecuteCommand(params, documentManager)
            }

            assert.strictEqual(mockMvm.feval.called, false)
            assert.strictEqual(applyEditStub.called, false)
        })
    })

    describe('ClientCapabilitiesManager pull diagnostics detection', () => {
        it('detects textDocument.diagnostic and workspace.diagnostics.refreshSupport', () => {
            ClientCapabilitiesManager.initialize({
                textDocument: {
                    diagnostic: { dynamicRegistration: false }
                },
                workspace: {
                    diagnostics: { refreshSupport: true }
                }
            })
            assert.strictEqual(ClientCapabilitiesManager.hasPullDiagnostics(), true)
            assert.strictEqual(ClientCapabilitiesManager.hasDiagnosticRefresh(), true)

            ClientCapabilitiesManager.initialize({
                textDocument: {
                    publishDiagnostics: { relatedInformation: true }
                }
            })
            assert.strictEqual(ClientCapabilitiesManager.hasPullDiagnostics(), false)
            assert.strictEqual(ClientCapabilitiesManager.hasDiagnosticRefresh(), false)
        })
    })

    describe('UTF-8 BOM handling in linting', () => {
        it('strips a leading UTF-8 BOM before invoking checkcode so line 1 diagnostics remain aligned', async () => {
            const bomDoc = TextDocument.create(uri, 'matlab', 1, '\uFEFFx = 1;\n')
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').withArgs(uri).returns(bomDoc)
            mockMvm.feval.resolves({ result: [makeMdaStringArray([])] })

            const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, documentManager)
            assert.strictEqual(report.kind, 'full')
            assert.deepStrictEqual(report.items, [])
            assert.strictEqual(mockMvm.feval.calledOnce, true)
            const sentCode = mockMvm.feval.firstCall.args[2][0] as string
            assert.strictEqual(sentCode, 'x = 1;\n')
        })
    })
})
