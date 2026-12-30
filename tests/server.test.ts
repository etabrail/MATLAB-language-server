// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import childProcess from 'child_process'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    CancellationToken,
    ClientCapabilities,
    CodeAction,
    CodeActionParams,
    DiagnosticSeverity,
    DidChangeTextDocumentParams,
    DidChangeWatchedFilesNotification,
    DidChangeWatchedFilesParams,
    DidCloseTextDocumentParams,
    DidOpenTextDocumentParams,
    DidSaveTextDocumentParams,
    DocumentDiagnosticParams,
    DocumentDiagnosticReport,
    DocumentDiagnosticReportKind,
    ErrorCodes,
    ExecuteCommandParams,
    FileChangeType,
    InitializeParams,
    InitializeResult,
    LSPErrorCodes,
    Range,
    ResponseError,
    SymbolKind,
    TextDocumentSyncKind
} from 'vscode-languageserver'
import { URI } from 'vscode-uri'

import ClientConnection from '../src/ClientConnection'
import ClientCapabilitiesManager from '../src/lifecycle/ClientCapabilitiesManager'
import DocumentIndexer from '../src/indexing/DocumentIndexer'
import WorkspaceIndexer from '../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../src/lifecycle/ConfigurationManager'
import { MATLAB_ANALYSIS_PROTOCOL_VERSION } from '../src/lifecycle/MatlabAnalysisProtocol'
import { MatlabConnection } from '../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../src/lifecycle/MatlabLifecycleManager'
import MVM, { IMVM, MatlabMVMConnectionState } from '../src/mvm/impl/MVM'
import NotificationService from '../src/notifications/NotificationService'
import LintingSupportProvider from '../src/providers/linting/LintingSupportProvider'
import NavigationSupportProvider from '../src/providers/navigation/NavigationSupportProvider'
import FieldPathProvider from '../src/providers/navigation/FieldPathProvider'
import ImplementationProvider from '../src/providers/navigation/ImplementationProvider'
import WorkspaceSymbolProvider from '../src/providers/navigation/WorkspaceSymbolProvider'
import HoverProvider from '../src/providers/hover/HoverProvider'
import RenameSymbolProvider from '../src/providers/rename/RenameSymbolProvider'
import MutationPlanningSession from '../src/refactoring/MutationPlanningSession'
import MutationPlanManager from '../src/refactoring/MutationPlanManager'
import { MvmExternalHelpProvider } from '../src/providers/hover/MvmExternalHelpProvider'
import { MvmExternalClassMetadataProvider } from '../src/indexing/ClassHierarchyIndex'
import { MatlabLSCommands } from '../src/providers/lspCommands/ExecuteCommandProvider'
import PathSynchronizer from '../src/lifecycle/PathSynchronizer'
import PathResolver from '../src/providers/navigation/PathResolver'
import FileInfoIndex, { FileIndexEntry } from '../src/indexing/FileInfoIndex'
import MatlabRenameEnvironmentService from '../src/refactoring/MatlabRenameEnvironmentService'
import { startServer } from '../src/server'

const analysisCapabilities = { matlabAnalysisProtocol: { version: MATLAB_ANALYSIS_PROTOCOL_VERSION } } as const

interface MockLspConnection {
    connection: any
    sendDiagnosticsStub: sinon.SinonStub
    refreshDiagnosticsStub: sinon.SinonStub
    triggerInitialize: (capabilities: ClientCapabilities) => InitializeResult
    triggerInitialized: () => Promise<void>
    triggerShutdown: () => Promise<void>
    triggerExit: () => void
    openDocument: (uri: string, text: string, version?: number) => void
    changeDocument: (uri: string, text: string, version: number) => void
    saveDocument: (uri: string) => void
    closeDocument: (uri: string) => void
    triggerWatchedFilesChanged: (params: DidChangeWatchedFilesParams) => void
    requestCodeActions: (params: CodeActionParams) => CodeAction[]
    requestPullDiagnostics: (params: DocumentDiagnosticParams) => Promise<DocumentDiagnosticReport>
    executeCommand: (params: ExecuteCommandParams) => Promise<void>
}

function createSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.Never,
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

function createMockLspConnection (): MockLspConnection {
    let onInitializeHandler: ((params: InitializeParams) => InitializeResult) | undefined
    let onInitializedHandler: (() => Promise<void> | void) | undefined
    let onShutdownHandler: (() => Promise<void> | void) | undefined
    let onExitHandler: (() => void) | undefined
    let onCodeActionHandler: ((params: CodeActionParams) => CodeAction[]) | undefined
    let onPullDiagnosticHandler: ((params: DocumentDiagnosticParams) => Promise<DocumentDiagnosticReport>) | undefined
    let onDidOpenHandler: ((params: DidOpenTextDocumentParams) => void) | undefined
    let onDidChangeHandler: ((params: DidChangeTextDocumentParams) => void) | undefined
    let onDidCloseHandler: ((params: DidCloseTextDocumentParams) => void) | undefined
    let onDidSaveHandler: ((params: DidSaveTextDocumentParams) => void) | undefined
    let onExecuteCommandHandler: ((params: ExecuteCommandParams) => Promise<void> | void) | undefined
    let onDidChangeWatchedFilesHandler: ((params: DidChangeWatchedFilesParams) => void) | undefined

    const sendDiagnosticsStub = sinon.stub()
    const refreshDiagnosticsStub = sinon.stub()

    const connection = {
        console: {
            connection: {},
            error: sinon.stub(),
            warn: sinon.stub(),
            info: sinon.stub(),
            log: sinon.stub()
        },
        sendNotification: sinon.stub(),
        sendDiagnostics: sendDiagnosticsStub,
        onNotification: sinon.stub().returns({ dispose: sinon.stub() }),
        onInitialize: (handler: (params: InitializeParams) => InitializeResult) => {
            onInitializeHandler = handler
        },
        onInitialized: (handler: () => Promise<void> | void) => {
            onInitializedHandler = handler
        },
        onShutdown: (handler: () => Promise<void> | void) => {
            onShutdownHandler = handler
        },
        onExit: (handler: () => void) => {
            onExitHandler = handler
        },
        onExecuteCommand: (handler: (params: ExecuteCommandParams) => Promise<void> | void) => {
            onExecuteCommandHandler = handler
        },
        onCompletion: sinon.stub(),
        onSignatureHelp: sinon.stub(),
        onFoldingRanges: sinon.stub(),
        onDocumentFormatting: sinon.stub(),
        onDocumentRangeFormatting: sinon.stub(),
        onCodeAction: (handler: (params: CodeActionParams) => CodeAction[]) => {
            onCodeActionHandler = handler
        },
        onDefinition: sinon.stub(),
        onHover: sinon.stub(),
        onImplementation: sinon.stub(),
        onReferences: sinon.stub(),
        onDocumentSymbol: sinon.stub(),
        onWorkspaceSymbol: sinon.stub(),
        onPrepareRename: sinon.stub(),
        onRenameRequest: sinon.stub(),
        onDocumentHighlight: sinon.stub(),
        onRequest: sinon.stub(),
        onDidChangeConfiguration: sinon.stub(),
        onDidChangeWatchedFiles: (handler: (params: DidChangeWatchedFilesParams) => void) => {
            onDidChangeWatchedFilesHandler = handler
        },
        onDidOpenTextDocument: (handler: (params: DidOpenTextDocumentParams) => void) => {
            onDidOpenHandler = handler
            return { dispose: sinon.stub() }
        },
        onDidChangeTextDocument: (handler: (params: DidChangeTextDocumentParams) => void) => {
            onDidChangeHandler = handler
            return { dispose: sinon.stub() }
        },
        onDidCloseTextDocument: (handler: (params: DidCloseTextDocumentParams) => void) => {
            onDidCloseHandler = handler
            return { dispose: sinon.stub() }
        },
        onWillSaveTextDocument: sinon.stub().returns({ dispose: sinon.stub() }),
        onWillSaveTextDocumentWaitUntil: sinon.stub().returns({ dispose: sinon.stub() }),
        onDidSaveTextDocument: (handler: (params: DidSaveTextDocumentParams) => void) => {
            onDidSaveHandler = handler
            return { dispose: sinon.stub() }
        },
        languages: {
            diagnostics: {
                on: (handler: (params: DocumentDiagnosticParams) => Promise<DocumentDiagnosticReport>) => {
                    onPullDiagnosticHandler = handler
                },
                refresh: refreshDiagnosticsStub
            },
            typeHierarchy: {
                onPrepare: sinon.stub(),
                onSupertypes: sinon.stub(),
                onSubtypes: sinon.stub()
            }
        },
        workspace: {
            applyEdit: sinon.stub().resolves({ applied: true }),
            getConfiguration: sinon.stub().resolves(createSettings()),
            getWorkspaceFolders: sinon.stub().resolves([]),
            onDidChangeWorkspaceFolders: sinon.stub()
        },
        client: {
            register: sinon.stub().resolves()
        }
    }

    return {
        connection,
        sendDiagnosticsStub,
        refreshDiagnosticsStub,
        triggerInitialize: (capabilities: ClientCapabilities) => {
            assert.ok(onInitializeHandler != null)
            return onInitializeHandler({
                processId: null,
                rootUri: null,
                capabilities
            } as InitializeParams)
        },
        triggerInitialized: async () => {
            assert.ok(onInitializedHandler != null)
            await onInitializedHandler()
        },
        triggerShutdown: async () => {
            assert.ok(onShutdownHandler != null)
            await onShutdownHandler()
        },
        triggerExit: () => {
            assert.ok(onExitHandler != null)
            onExitHandler()
        },
        openDocument: (uri: string, text: string, version = 1) => {
            assert.ok(onDidOpenHandler != null)
            onDidOpenHandler({
                textDocument: {
                    uri,
                    languageId: 'matlab',
                    version,
                    text
                }
            })
        },
        changeDocument: (uri: string, text: string, version: number) => {
            assert.ok(onDidChangeHandler != null)
            assert.strictEqual((connection as { __textDocumentSync?: number }).__textDocumentSync, TextDocumentSyncKind.Incremental)
            onDidChangeHandler({
                textDocument: { uri, version },
                contentChanges: [{ text }]
            })
        },
        saveDocument: (uri: string) => {
            assert.ok(onDidSaveHandler != null)
            onDidSaveHandler({ textDocument: { uri } })
        },
        closeDocument: (uri: string) => {
            assert.ok(onDidCloseHandler != null)
            onDidCloseHandler({ textDocument: { uri } })
        },
        triggerWatchedFilesChanged: (params: DidChangeWatchedFilesParams) => {
            assert.ok(onDidChangeWatchedFilesHandler != null)
            onDidChangeWatchedFilesHandler(params)
        },
        requestCodeActions: (params: CodeActionParams) => {
            assert.ok(onCodeActionHandler != null)
            return onCodeActionHandler(params)
        },
        requestPullDiagnostics: async (params: DocumentDiagnosticParams) => {
            assert.ok(onPullDiagnosticHandler != null)
            return await onPullDiagnosticHandler(params)
        },
        executeCommand: async (params: ExecuteCommandParams) => {
            assert.ok(onExecuteCommandHandler != null)
            return await onExecuteCommandHandler(params)
        }
    }
}

async function waitForCondition (predicate: () => boolean, timeoutMs = 1000): Promise<void> {
    const start = Date.now()
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('Timed out waiting for async server condition')
        }
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

async function flushMicrotasks (): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 30))
}

describe('server lifecycle and diagnostics orchestration', () => {
    let tempDirs: string[]
    let capturedMvm: MVM | undefined

    function getCapturedMvm (): MVM {
        assert.ok(capturedMvm != null)
        return capturedMvm
    }

    beforeEach(() => {
        tempDirs = []
        capturedMvm = undefined

        sinon.stub(ConfigurationManager, 'setup')
        sinon.stub(ConfigurationManager, 'addSettingCallback')
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves(createSettings())
        sinon.stub(NotificationService, 'registerNotificationListener').returns({ dispose: sinon.stub() })
        sinon.stub(NotificationService, 'sendNotification')
        sinon.stub(WorkspaceIndexer.prototype, 'setupCallbacks')
        sinon.stub(WorkspaceIndexer.prototype, 'indexWorkspace').resolves({
            state: 'idle',
            epoch: 0,
            eligibleFileKeys: new Set(),
            failedFiles: [],
            skippedFiles: []
        })
        sinon.stub(DocumentIndexer.prototype, 'indexDocument')
        sinon.stub(DocumentIndexer.prototype, 'handleDocumentOpened')
        sinon.stub(DocumentIndexer.prototype, 'handleDocumentChanged')
        sinon.stub(DocumentIndexer.prototype, 'handleDocumentClosed').resolves({ status: 'ok' })
        sinon.stub(DocumentIndexer.prototype, 'queueIndexingForDocument')
        sinon.stub(NavigationSupportProvider.prototype, 'handleDocumentSymbol').resolves([])

        const originalMvmOn = MVM.prototype.on
        sinon.stub(MVM.prototype, 'on').callsFake(function (this: MVM, event: string | symbol, listener: (...args: any[]) => void) {
            if (event === IMVM.Events.stateChange) {
                capturedMvm = this
            }
            return originalMvmOn.call(this, event, listener)
        })
    })

    afterEach(async () => {
        sinon.restore()
        ClientConnection._clearConnection()
        await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })))
    })

    async function createTempMFile (fileName: string, content: string): Promise<string> {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-server-test-'))
        tempDirs.push(dir)
        const filePath = path.join(dir, fileName)
        await fs.writeFile(filePath, content, 'utf8')
        return URI.file(filePath).toString()
    }

    it('publishes initial disconnected mlint diagnostics on didOpen despite TextDocuments synthetic onDidChangeContent (High #2)', async () => {
        const mockLsp = createMockLspConnection()
        ClientConnection._setConnection(mockLsp.connection)

        const fileUri = await createTempMFile('open_lint.m', 'x = 1\n')
        sinon.stub(MatlabLifecycleManager.prototype, 'getMatlabConnection').resolves(null)
        sinon.stub(MatlabLifecycleManager.prototype, 'isMatlabConnected').returns(false)
        sinon.stub(LintingSupportProvider.prototype as any, 'getMlintExecutable').resolves('mlint.exe')
        const execFileStub = sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
            callback(
                null,
                '',
                'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon. (CAN FIX)\r\n' +
                '----FIX MESSAGE<NOPTS> <Add semicolon>\r\n' +
                '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 5):  <;>\r\n'
            )
            return {} as any
        })

        await startServer()
        const initResult = mockLsp.triggerInitialize({
            textDocument: {
                publishDiagnostics: { relatedInformation: true }
            }
        })
        assert.strictEqual(initResult.capabilities.diagnosticProvider, undefined)
        await mockLsp.triggerInitialized()

        // Firing didOpen on real TextDocuments synchronously emits onDidOpen followed by synthetic onDidChangeContent
        mockLsp.openDocument(fileUri, 'x = 1\n', 1)

        await waitForCondition(() => mockLsp.sendDiagnosticsStub.callCount === 1)
        assert.strictEqual(execFileStub.callCount, 1)
        const published = mockLsp.sendDiagnosticsStub.firstCall.args[0]
        assert.strictEqual(published.uri, fileUri)
        assert.strictEqual(published.version, 1)
        assert.strictEqual(published.diagnostics.length, 1)
        assert.strictEqual(published.diagnostics[0].code, 'NOPTS')
        assert.strictEqual(published.diagnostics[0].severity, DiagnosticSeverity.Warning)

        // Quick-fix actions are populated from the initial lint run
        const actions = mockLsp.requestCodeActions({
            textDocument: { uri: fileUri },
            range: published.diagnostics[0].range,
            context: { diagnostics: published.diagnostics }
        })
        assert.strictEqual(actions.length, 1)
        assert.strictEqual(actions[0].title, 'Add semicolon')

        // Closing and re-opening the same URI clears any pending synthetic marker and lints cleanly again
        mockLsp.closeDocument(fileUri)
        assert.strictEqual(mockLsp.sendDiagnosticsStub.callCount, 2)
        assert.deepStrictEqual(mockLsp.sendDiagnosticsStub.secondCall.args[0].diagnostics, [])

        mockLsp.openDocument(fileUri, 'x = 1\n', 1)
        await waitForCondition(() => mockLsp.sendDiagnosticsStub.callCount === 3)
        assert.strictEqual(mockLsp.sendDiagnosticsStub.thirdCall.args[0].diagnostics.length, 1)
    })

    it('invalidates cached actions and avoids pushing stale disk diagnostics on real didChange when disconnected', async () => {
        const mockLsp = createMockLspConnection()
        ClientConnection._setConnection(mockLsp.connection)

        const fileUri = await createTempMFile('edit_invalidate.m', 'x = 1\n')
        sinon.stub(MatlabLifecycleManager.prototype, 'getMatlabConnection').resolves(null)
        sinon.stub(MatlabLifecycleManager.prototype, 'isMatlabConnected').returns(false)
        sinon.stub(LintingSupportProvider.prototype as any, 'getMlintExecutable').resolves('mlint.exe')
        const execFileStub = sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
            callback(
                null,
                '',
                'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon. (CAN FIX)\r\n' +
                '----FIX MESSAGE<NOPTS> <Add semicolon>\r\n' +
                '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 5):  <;>\r\n'
            )
            return {} as any
        })

        await startServer()
        mockLsp.triggerInitialize({
            textDocument: {
                publishDiagnostics: { relatedInformation: true }
            }
        })
        await mockLsp.triggerInitialized()

        mockLsp.openDocument(fileUri, 'x = 1\n', 1)
        await waitForCondition(() => mockLsp.sendDiagnosticsStub.callCount === 1)
        const initialDiagnostics = mockLsp.sendDiagnosticsStub.firstCall.args[0].diagnostics

        execFileStub.resetHistory()
        mockLsp.changeDocument(fileUri, 'x = 1;\n', 2)
        await flushMicrotasks()

        // Must invalidate quick fixes / suppressions and must NOT push stale disk diagnostics
        const actionsAfterEdit = mockLsp.requestCodeActions({
            textDocument: { uri: fileUri },
            range: initialDiagnostics[0].range,
            context: { diagnostics: initialDiagnostics }
        })
        assert.deepStrictEqual(actionsAfterEdit, [])
        assert.strictEqual(mockLsp.sendDiagnosticsStub.callCount, 1)
        assert.strictEqual(execFileStub.called, false)
    })

    it('advertises diagnosticProvider and suppresses push sendDiagnostics across document lifecycle when pull is enabled', async () => {
        const mockLsp = createMockLspConnection()
        ClientConnection._setConnection(mockLsp.connection)

        const fileUri = await createTempMFile('pull_lifecycle.m', 'x = 1\n')
        sinon.stub(MatlabLifecycleManager.prototype, 'getMatlabConnection').resolves(null)
        sinon.stub(MatlabLifecycleManager.prototype, 'isMatlabConnected').returns(false)
        sinon.stub(LintingSupportProvider.prototype as any, 'getMlintExecutable').resolves('mlint.exe')
        sinon.stub(childProcess, 'execFile').callsFake((_exe, _args, callback: any) => {
            callback(null, '', 'L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.\r\n')
            return {} as any
        })

        await startServer()
        const initResult = mockLsp.triggerInitialize({
            textDocument: {
                diagnostic: { dynamicRegistration: false }
            }
        })
        assert.deepStrictEqual(initResult.capabilities.diagnosticProvider, {
            interFileDependencies: false,
            workspaceDiagnostics: false
        })
        await mockLsp.triggerInitialized()

        mockLsp.openDocument(fileUri, 'x = 1\n', 1)
        const report = await mockLsp.requestPullDiagnostics({ textDocument: { uri: fileUri } })
        assert.strictEqual(report.kind, DocumentDiagnosticReportKind.Full)
        if (report.kind === DocumentDiagnosticReportKind.Full) {
            assert.strictEqual(report.items.length, 1)
            assert.strictEqual(report.items[0].code, 'NOPTS')
        }

        mockLsp.changeDocument(fileUri, 'x = 1;\n', 2)
        mockLsp.saveDocument(fileUri)
        mockLsp.closeDocument(fileUri)
        await flushMicrotasks()

        assert.strictEqual(mockLsp.sendDiagnosticsStub.called, false)
    })

    it('handles MVM stateChange CONNECTED by refreshing pull diagnostics or linting open docs in push mode', async () => {
        // 1. Pull mode + refreshSupport: true -> calls languages.diagnostics.refresh() and does not push sendDiagnostics
        const pullLsp = createMockLspConnection()
        ClientConnection._setConnection(pullLsp.connection)

        sinon.stub(MatlabLifecycleManager.prototype, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(MatlabLifecycleManager.prototype, 'isMatlabConnected').returns(true)
        sinon.stub(MVM.prototype, 'isReady').returns(true)
        const fevalStub = sinon.stub(MVM.prototype, 'feval').callsFake(async (fn: string) => {
            if (fn === 'matlabls.handlers.linting.getLintData') {
                return {
                    result: [{
                        mwtype: 'string',
                        mwsize: [1, 1],
                        mwdata: ['L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.']
                    }]
                }
            }
            return { result: [] }
        })

        await startServer()
        pullLsp.triggerInitialize({
            textDocument: {
                diagnostic: { dynamicRegistration: false }
            },
            workspace: {
                diagnostics: { refreshSupport: true }
            }
        })
        await pullLsp.triggerInitialized()

        const pullUri = 'file:///C:/workspace/pull_refresh.m'
        pullLsp.openDocument(pullUri, 'x = 1\n', 1)
        getCapturedMvm().emit(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)
        await flushMicrotasks()

        assert.strictEqual(pullLsp.refreshDiagnosticsStub.callCount, 1)
        assert.strictEqual(pullLsp.sendDiagnosticsStub.called, false)
        assert.strictEqual(fevalStub.calledWith('matlabls.utils.startupHelper', 0, []), true)
        assert.strictEqual(fevalStub.calledWith('matlabls.handlers.linting.getLintData'), false)

        // Reset stubs & connection for non-pull push mode test
        ClientConnection._clearConnection()
        fevalStub.resetHistory()
        capturedMvm = undefined

        const pushLsp = createMockLspConnection()
        ClientConnection._setConnection(pushLsp.connection)

        await startServer()
        pushLsp.triggerInitialize({
            textDocument: {
                publishDiagnostics: { relatedInformation: true }
            }
        })
        await pushLsp.triggerInitialized()

        const pushUri = 'file:///C:/workspace/push_mvm_connected.m'
        pushLsp.openDocument(pushUri, 'x = 1\n', 1)
        await waitForCondition(() => pushLsp.sendDiagnosticsStub.callCount === 1)
        pushLsp.sendDiagnosticsStub.resetHistory()

        getCapturedMvm().emit(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)
        await waitForCondition(() => pushLsp.sendDiagnosticsStub.callCount === 1)

        assert.strictEqual(pushLsp.refreshDiagnosticsStub.called, false)
        assert.strictEqual(pushLsp.sendDiagnosticsStub.firstCall.args[0].uri, pushUri)
        assert.strictEqual(pushLsp.sendDiagnosticsStub.firstCall.args[0].diagnostics.length, 1)
        assert.strictEqual(pushLsp.sendDiagnosticsStub.firstCall.args[0].diagnostics[0].code, 'NOPTS')
    })

    it('awaits suppression applyEdit completion before settling workspace/executeCommand (N3)', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        sinon.stub(MatlabLifecycleManager.prototype, 'getMatlabConnection').resolves({
            subscribe: sinon.stub(),
            unsubscribe: sinon.stub(),
            publish: sinon.stub(),
            getChannelId: sinon.stub().returns('chan-1')
        } as unknown as MatlabConnection)
        sinon.stub(MatlabLifecycleManager.prototype, 'isMatlabConnected').returns(true)
        sinon.stub(MVM.prototype, 'isReady').returns(true)
        sinon.stub(MVM.prototype, 'feval').callsFake(async (fn: string) => {
            if (fn === 'matlabls.handlers.linting.getLintData') {
                return {
                    result: [{
                        mwtype: 'string',
                        mwsize: [1, 1],
                        mwdata: ['L 1 (C 1-5): NOPTS: ML1: Terminate statement with semicolon.']
                    }]
                }
            }
            if (fn === 'matlabls.handlers.linting.getSuppressionEdits') {
                return {
                    result: [{
                        mwtype: 'struct',
                        mwsize: [1, 1],
                        mwdata: [{
                            range: { start: { line: 0, character: 5 }, end: { line: 0, character: 5 } },
                            newText: ' %#ok<NOPTS>'
                        }]
                    }]
                }
            }
            return { result: [] }
        })

        let resolveApplyEdit!: (value: { applied: boolean }) => void
        const applyEditPromise = new Promise<{ applied: boolean }>(resolve => {
            resolveApplyEdit = resolve
        })
        lsp.connection.workspace.applyEdit.returns(applyEditPromise)

        await startServer()
        lsp.triggerInitialize({
            textDocument: {
                diagnostic: { dynamicRegistration: false }
            }
        })
        await lsp.triggerInitialized()

        const docUri = 'file:///C:/workspace/suppress_await.m'
        lsp.openDocument(docUri, 'x = 1\n', 1)
        const report = await lsp.requestPullDiagnostics({ textDocument: { uri: docUri } })
        assert.ok(report.kind === DocumentDiagnosticReportKind.Full)
        assert.strictEqual(report.items.length, 1)

        const actions = lsp.requestCodeActions({
            textDocument: { uri: docUri },
            range: report.items[0].range,
            context: { diagnostics: report.items }
        })
        const suppressAction = actions.find(a => a.command?.command === MatlabLSCommands.MLINT_SUPPRESS_ON_LINE)
        assert.ok(suppressAction?.command != null)

        let commandSettled = false
        const commandPromise = lsp.executeCommand({
            command: suppressAction.command.command,
            arguments: suppressAction.command.arguments
        }).then(() => {
            commandSettled = true
        })

        await waitForCondition(() => lsp.connection.workspace.applyEdit.calledOnce)
        await flushMicrotasks()
        assert.strictEqual(commandSettled, false)

        resolveApplyEdit({ applied: true })
        await commandPromise
        assert.strictEqual(commandSettled, true)
    })

    it('initializes PathSynchronizer before MATLAB connects and wires watched-file and didClose invalidation (Phase 1)', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const initSyncSpy = sinon.spy(PathSynchronizer.prototype, 'initialize')
        const invalidateResolverSpy = sinon.spy(PathResolver.prototype, 'invalidateCache')
        const handleWatchedStub = sinon.stub(WorkspaceIndexer.prototype, 'handleDidChangeWatchedFiles').resolves()

        await startServer()
        // PathSynchronizer.initialize() must already have registered before onInitialize/onInitialized or MVM connect
        assert.strictEqual(initSyncSpy.calledOnce, true)

        lsp.triggerInitialize({
            workspace: {
                workspaceFolders: true,
                configuration: true,
                didChangeWatchedFiles: { dynamicRegistration: true }
            }
        })
        await lsp.triggerInitialized()

        const docUri = 'file:///C:/workspace/watched_file.m'
        lsp.openDocument(docUri, 'function watched_file()\nend\n', 1)

        lsp.triggerWatchedFilesChanged({
            changes: [{ uri: docUri, type: FileChangeType.Changed }]
        })
        assert.strictEqual(invalidateResolverSpy.calledOnce, true)
        assert.strictEqual(handleWatchedStub.calledOnce, true)

        lsp.closeDocument(docUri)
        assert.strictEqual(invalidateResolverSpy.calledTwice, true)
        assert.strictEqual((DocumentIndexer.prototype.handleDocumentClosed as sinon.SinonStub).calledWith(docUri), true)

        // Dynamic DidChangeWatchedFilesNotification must be registered when client supports it (#10)
        const registerCalls = lsp.connection.client.register.getCalls()
        const watchedRegCall = registerCalls.find((c: any) => c.args[0] === DidChangeWatchedFilesNotification.type)
        assert.ok(watchedRegCall != null, 'Expected dynamic DidChangeWatchedFilesNotification registration')
        const patterns = (watchedRegCall.args[1]?.watchers ?? []).map((w: any) => w.globPattern)
        assert.ok(patterns.includes('**/*.m'))
        assert.ok(patterns.includes('**/*.M'))
        assert.ok(patterns.includes('**/*.p'))
        assert.ok(patterns.includes('**/*.P'))
        const pcode = 'file:///workspace/callee.p'
        lsp.triggerWatchedFilesChanged({ changes: [{ uri: pcode, type: FileChangeType.Created }] })
        assert.deepStrictEqual(invalidateResolverSpy.lastCall.args, [[pcode]])
    })

    it('accepts experimental.matlabAnalysisProtocol and routes matlab/referencesWithStatus (Phase 2)', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const mockReferencesResult = {
            outcome: 'unsupported',
            reason: 'Workspace indexing disabled.',
            files: [],
            failedFiles: [],
            skippedFiles: [],
            unresolvedCandidates: []
        } as const
        const refsWithStatusStub = sinon.stub(
            NavigationSupportProvider.prototype,
            'handleReferencesWithStatusRequest'
        ).resolves(mockReferencesResult)
        const refsStub = sinon.stub(
            NavigationSupportProvider.prototype,
            'handleReferencesRequest'
        ).resolves([])
        const defStub = sinon.stub(
            NavigationSupportProvider.prototype,
            'handleDefinitionRequest'
        ).resolves([])

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        assert.deepStrictEqual(initResult.capabilities.experimental, analysisCapabilities)

        // Verify custom `matlab/referencesWithStatus` request handler is registered and dispatches
        const customReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/referencesWithStatus')
        assert.ok(customReqCall != null, 'Expected matlab/referencesWithStatus handler to be registered')

        const refParams = {
            textDocument: { uri: 'file:///C:/repo/foo.m' },
            position: { line: 0, character: 10 },
            context: { includeDeclaration: true }
        }
        const customParams = {
            target: {
                kind: 'position',
                source: { uri: refParams.textDocument.uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                position: refParams.position
            },
            includeDeclaration: true,
            includeImports: false
        }
        const customRes = await customReqCall.args[1](customParams)
        assert.deepStrictEqual(customRes, mockReferencesResult)
        assert.strictEqual(refsWithStatusStub.calledOnce, true)
        assert.deepStrictEqual(refsWithStatusStub.firstCall.args[0], customParams)

        // Verify standard textDocument/references and textDocument/definition handlers dispatch cleanly
        const onRefsHandler = lsp.connection.onReferences.firstCall.args[0]
        await onRefsHandler(refParams)
        assert.strictEqual(refsStub.calledOnce, true)

        const onDefHandler = lsp.connection.onDefinition.firstCall.args[0]
        await onDefHandler({ textDocument: refParams.textDocument, position: refParams.position })
        assert.strictEqual(defStub.calledOnce, true)
    })

    it('advertises implementationProvider and routes matlab/resolveImplementations under matlabAnalysisProtocol', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const mockImplResult = {
            outcome: 'unsupported' as const,
            reason: 'Unsupported target',
            implementationIds: [] as const,
            files: [] as const,
            failedFiles: [] as const,
            skippedFiles: [] as const,
            unresolvedSuperclasses: [] as const,
            cycles: [] as const
        }
        const resolveImplStub = sinon.stub(
            ImplementationProvider.prototype,
            'handleResolveImplementationsRequest'
        ).resolves(mockImplResult)
        const implStub = sinon.stub(
            ImplementationProvider.prototype,
            'handleImplementationRequest'
        ).resolves([])
        const invalidateExtMetaSpy = sinon.spy(
            MvmExternalClassMetadataProvider.prototype,
            'invalidateCache'
        )

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        assert.strictEqual(initResult.capabilities.implementationProvider, true)
        assert.deepStrictEqual(initResult.capabilities.experimental, analysisCapabilities)

        const customReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/resolveImplementations')
        assert.ok(customReqCall != null, 'Expected matlab/resolveImplementations handler to be registered')

        const resolveParams = {
            target: {
                kind: 'name' as const,
                source: { uri: 'file:///C:/repo/Base.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                selector: { kind: 'namePath' as const, segments: [{ name: 'Base' }], matchMode: 'exact' as const }
            }
        }
        const customRes = await customReqCall.args[1](resolveParams)
        assert.deepStrictEqual(customRes, mockImplResult)
        assert.strictEqual(resolveImplStub.calledOnce, true)

        const implParams = {
            textDocument: { uri: 'file:///C:/repo/Base.m' },
            position: { line: 0, character: 10 }
        }
        const onImplHandler = lsp.connection.onImplementation.firstCall.args[0]
        await onImplHandler(implParams)
        assert.strictEqual(implStub.calledOnce, true)

        await lsp.triggerInitialized()
        lsp.triggerWatchedFilesChanged({
            changes: [{ uri: 'file:///C:/repo/Sub.m', type: FileChangeType.Changed }]
        })
        assert.strictEqual(invalidateExtMetaSpy.calledOnce, true)

        getCapturedMvm().emit(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        assert.strictEqual(invalidateExtMetaSpy.calledTwice, true)
    })

    it('routes matlab/definitionWithStatus under matlabAnalysisProtocol (Wave 7)', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const mockDefResult = {
            status: 'not_found' as const,
            reason: 'Not found',
            files: [] as const
        }
        const defWithStatusStub = sinon.stub(
            NavigationSupportProvider.prototype,
            'handleDefinitionWithStatusRequest'
        ).resolves(mockDefResult)
        const defStub = sinon.stub(
            NavigationSupportProvider.prototype,
            'handleDefinitionRequest'
        ).resolves([])

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        assert.strictEqual(initResult.capabilities.definitionProvider, true)
        assert.strictEqual(initResult.capabilities.typeHierarchyProvider, true)
        assert.deepStrictEqual(initResult.capabilities.experimental, analysisCapabilities)

        const customReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/definitionWithStatus')
        assert.ok(customReqCall != null, 'Expected matlab/definitionWithStatus handler to be registered')

        const defV6Params = {
            target: {
                kind: 'position' as const,
                source: {
                    uri: 'file:///C:/repo/caller.m',
                    lifecycleState: 'closed' as const,
                    rawByteSha256: 'a'.repeat(64)
                },
                position: { line: 1, character: 10 }
            }
        }
        const customRes = await customReqCall.args[1](defV6Params)
        assert.deepStrictEqual(customRes, mockDefResult)
        assert.strictEqual(defWithStatusStub.calledOnce, true)

        const defParams = {
            textDocument: { uri: 'file:///C:/repo/caller.m' },
            position: { line: 1, character: 10 }
        }
        const onDefHandler = lsp.connection.onDefinition.firstCall.args[0]
        await onDefHandler(defParams)
        assert.strictEqual(defStub.calledOnce, true)
    })

    it('advertises hoverProvider, routes connection.onHover, and invalidates externalHelpProvider across lifecycle (Wave 8)', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const hoverStub = sinon.stub(HoverProvider.prototype, 'handleHoverRequest').resolves({
            contents: { kind: 'markdown', value: '```matlab\nfunction foo()\n```' }
        })
        const invalidateStub = sinon.spy(MvmExternalHelpProvider.prototype, 'invalidateCache')

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true }
        })
        assert.strictEqual(initResult.capabilities.hoverProvider, true)
        assert.strictEqual(initResult.capabilities.experimental, undefined)
        assert.strictEqual(lsp.connection.onHover.calledOnce, true)

        await lsp.triggerInitialized()

        const hoverParams = {
            textDocument: { uri: 'file:///C:/repo/caller.m' },
            position: { line: 0, character: 4 }
        }
        const onHoverHandler = lsp.connection.onHover.firstCall.args[0]
        const hoverRes = await onHoverHandler(hoverParams)
        assert.deepStrictEqual(hoverRes, {
            contents: { kind: 'markdown', value: '```matlab\nfunction foo()\n```' }
        })
        assert.strictEqual(hoverStub.calledOnce, true)

        const prevInvalidations = invalidateStub.callCount
        lsp.openDocument('file:///C:/repo/caller.m', 'function caller()\nend', 1)
        lsp.changeDocument('file:///C:/repo/caller.m', 'function caller()\nx = 1;\nend', 2)
        lsp.saveDocument('file:///C:/repo/caller.m')
        lsp.triggerWatchedFilesChanged({
            changes: [{ uri: 'file:///C:/repo/caller.m', type: FileChangeType.Changed }]
        })
        lsp.closeDocument('file:///C:/repo/caller.m')
        assert.ok(invalidateStub.callCount >= prevInvalidations + 5)
    })

    it('routes matlab/fieldPathUsagesWithStatus & matlab/structShapeWithStatus under matlabAnalysisProtocol (Waves 9a & 9b)', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const mockFieldResult = {
            outcome: 'unsupported' as const,
            reason: 'Unsupported field path',
            failedFiles: [],
            skippedFiles: []
        }
        const mockShapeResult = { ...mockFieldResult, reason: 'Unsupported struct shape' }
        const fieldStub = sinon.stub(
            FieldPathProvider.prototype,
            'handleFieldPathUsagesWithStatusRequest'
        ).resolves(mockFieldResult)
        const shapeStub = sinon.stub(
            FieldPathProvider.prototype,
            'handleStructShapeWithStatusRequest'
        ).resolves(mockShapeResult)

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        assert.deepStrictEqual(initResult.capabilities.experimental, analysisCapabilities)

        const customReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/fieldPathUsagesWithStatus')
        assert.ok(customReqCall != null, 'Expected matlab/fieldPathUsagesWithStatus handler to be registered')

        const params = {
            target: {
                kind: 'position',
                source: { uri: 'file:///C:/repo/caller.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                position: { line: 1, character: 10 }
            }
        }
        const customRes = await customReqCall.args[1](params)
        assert.deepStrictEqual(customRes, mockFieldResult)
        assert.strictEqual(fieldStub.calledOnce, true)

        const shapeReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/structShapeWithStatus')
        assert.ok(shapeReqCall != null, 'Expected matlab/structShapeWithStatus handler to be registered')

        const shapeParams = { ...params, maxDepth: 4, siteMode: 'counts' }
        const shapeRes = await shapeReqCall.args[1](shapeParams)
        assert.deepStrictEqual(shapeRes, mockShapeResult)
        assert.strictEqual(shapeStub.calledOnce, true)
    })

    it('routes matlab/resolveOutgoingCalls (without standard callHierarchyProvider) under matlabAnalysisProtocol', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const mockOutgoingResult = {
            outcome: 'analyzed' as const,
            callerId: 'e1',
            callerKind: 'function' as const,
            callees: [],
            issues: [],
            sites: [],
            files: []
        }
        const outgoingStub = sinon.stub(
            NavigationSupportProvider.prototype,
            'handleResolveOutgoingCallsRequest' as any
        ).resolves(mockOutgoingResult)

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        assert.strictEqual(initResult.capabilities.callHierarchyProvider, undefined)
        assert.deepStrictEqual(initResult.capabilities.experimental, analysisCapabilities)

        const customReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/resolveOutgoingCalls')
        assert.ok(customReqCall != null, 'Expected matlab/resolveOutgoingCalls handler to be registered')

        const legacyReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/outgoingCallsWithStatus')
        assert.strictEqual(legacyReqCall, undefined, 'Deleted matlab/outgoingCallsWithStatus must not be registered')

        const params = {
            target: {
                kind: 'name',
                source: { uri: 'file:///C:/repo/caller.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' }
            }
        }
        const customRes = await customReqCall.args[1](params)
        assert.deepStrictEqual(customRes, mockOutgoingResult)
        assert.strictEqual(outgoingStub.calledOnce, true)
    })

    it('advertises workspaceSymbolProvider and routes matlab/querySymbols under matlabAnalysisProtocol', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const mockQueryRes = {
            outcome: 'analyzed' as const,
            limitations: [],
            scopeKind: 'workspace' as const,
            view: 'logical' as const,
            matchedRootIds: [],
            files: [],
            failedFiles: [],
            skippedFiles: []
        }
        const stdStub = sinon.stub(
            WorkspaceSymbolProvider.prototype,
            'handleWorkspaceSymbolRequest'
        ).resolves([])
        const queryStub = sinon.stub(
            WorkspaceSymbolProvider.prototype,
            'handleQuerySymbolsRequest'
        ).resolves(mockQueryRes)

        await startServer()

        const initResult = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        assert.strictEqual(initResult.capabilities.workspaceSymbolProvider, true)
        assert.deepStrictEqual(initResult.capabilities.experimental, analysisCapabilities)

        assert.strictEqual(lsp.connection.onWorkspaceSymbol.calledOnce, true)
        const stdHandler = lsp.connection.onWorkspaceSymbol.firstCall.args[0]
        const stdRes = await stdHandler({ query: 'compile' })
        assert.deepStrictEqual(stdRes, [])
        assert.strictEqual(stdStub.calledOnce, true)

        const customReqCall = lsp.connection.onRequest.getCalls()
            .find((call: any) => call.args[0] === 'matlab/querySymbols')
        assert.ok(customReqCall != null, 'Expected matlab/querySymbols handler to be registered')
        const cancellationToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
        const customRes = await customReqCall.args[1]({
            scope: { kind: 'workspace' },
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'exact' },
            view: 'logical',
            depth: 0
        }, cancellationToken)
        assert.deepStrictEqual(customRes, mockQueryRes)
        assert.strictEqual(queryStub.calledOnce, true)
        assert.strictEqual(queryStub.firstCall.args[2]?.cancellationToken, cancellationToken)
    })

    const source = { uri: 'file:///C:/repo/caller.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }
    const positionTarget = { kind: 'position', source, position: { line: 0, character: 10 } }

    for (const compact of [false, true]) {
        it(`keeps the negotiated reference ${compact ? 'runs' : 'sites'} for a request in flight at shutdown`, async () => {
            const lsp = createMockLspConnection()
            ClientConnection._setConnection(lsp.connection)
            const revision = { ...source, lifecycleState: 'closed' as const }
            const selectionRange = Range.create(0, 9, 0, 15)
            const entities = [{
                id: 'e0', entityKind: 'symbol', name: 'caller', namePath: 'caller', containerName: '',
                symbolKind: SymbolKind.Function, range: Range.create(0, 0, 3, 3), selectionRange
            }] as const
            const sites = [
                { span: Range.create(1, 4, 1, 10), role: 'identifier', ownerId: 'e0' },
                { span: Range.create(2, 4, 2, 10), role: 'identifier', ownerId: 'e0' }
            ] as const
            const result = {
                outcome: 'analyzed', limitations: [], targetEntityId: 'e0', symbolScope: 'workspace',
                failedFiles: [], skippedFiles: [], unresolvedCandidates: [],
                files: [{ revision, entities, sites }]
            } as const
            sinon.stub(NavigationSupportProvider.prototype, 'handleReferencesWithStatusRequest').resolves(result)
            await startServer()
            const experimental = compact ? { ...analysisCapabilities, matlabReferenceRuns: true } : analysisCapabilities
            assert.deepStrictEqual(lsp.triggerInitialize({ experimental }).capabilities.experimental, experimental)
            const route = lsp.connection.onRequest.getCalls().find((call: sinon.SinonSpyCall) => call.args[0] === 'matlab/referencesWithStatus')
            assert.ok(route != null)
            const request = route.args[1]({ target: positionTarget, includeDeclaration: false, includeImports: false })
            await lsp.triggerShutdown()
            const runs = [{ role: 'identifier', ownerId: 'e0', spans: [1, 4, 1, 10, 2, 4, 2, 10] }]
            assert.deepStrictEqual(await request, compact ? { ...result, files: [{ revision, entities, runs }] } : result)
        })
    }

    for (const [method, params] of [
        ['matlab/definitionWithStatus', { target: positionTarget }],
        ['matlab/referencesWithStatus', { target: positionTarget, includeDeclaration: true, includeImports: false }],
        ['matlab/resolveImplementations', { target: positionTarget }],
        ['matlab/resolveOutgoingCalls', { target: { kind: 'script', source } }],
        ['matlab/fieldPathUsagesWithStatus', { target: positionTarget }],
        ['matlab/structShapeWithStatus', { target: positionTarget, maxDepth: 2, siteMode: 'sampled' }],
        ['matlab/resolveTestImpact', { sources: [source], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 4, maxNodes: 128 }],
        ['matlab/planMutation', { operation: 'safeDelete', target: positionTarget }]
    ] as const) {
        it('honors client cancellation before MATLAB startup for ' + method, async () => {
            const lsp = createMockLspConnection()
            ClientConnection._setConnection(lsp.connection)
            const connect = sinon.stub(MatlabLifecycleManager.prototype, 'getMatlabConnection').resolves(null)
            await startServer()
            lsp.triggerInitialize({ experimental: analysisCapabilities })
            const route = lsp.connection.onRequest.getCalls().find((call: sinon.SinonSpyCall) => call.args[0] === method)
            assert.ok(route != null)
            connect.resetHistory()
            await assert.rejects(route.args[1](params, CancellationToken.Cancelled),
                (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.RequestCancelled)
            assert.ok(connect.notCalled)
        })
    }

    it('routes mutation protocol endpoints and enforces accepted matlabAnalysisProtocol across all 11 custom methods', async () => {
        const allCustomMethods = [
            'matlab/definitionWithStatus',
            'matlab/resolveImplementations',
            'matlab/referencesWithStatus',
            'matlab/fieldPathUsagesWithStatus',
            'matlab/structShapeWithStatus',
            'matlab/resolveOutgoingCalls',
            'matlab/resolveTestImpact',
            'matlab/querySymbols',
            'matlab/planMutation',
            'matlab/validatePlanFreshness',
            'matlab/syncAfterWorkspaceMutation'
        ] as const

        const getCustomHandler = (lsp: MockLspConnection, method: string): ((params: any) => Promise<any>) => {
            const call = lsp.connection.onRequest.getCalls().find((c: any) => c.args[0] === method)
            assert.ok(call != null, `Expected handler for ${method}`)
            return call.args[1]
        }

        const assertAllCustomRejected = async (lsp: MockLspConnection): Promise<void> => {
            for (const method of allCustomMethods) {
                const handler = getCustomHandler(lsp, method)
                await assert.rejects(
                    async () => await handler({}),
                    (err: unknown) => {
                        assert.ok(err instanceof ResponseError, `Expected ResponseError for ${method}`)
                        assert.strictEqual(err.code, ErrorCodes.InvalidRequest)
                        assert.ok(err.message.includes('matlabAnalysisProtocol'))
                        return true
                    }
                )
            }
        }

        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const planStub = sinon.stub(MutationPlanningSession.prototype, 'plan').callsFake(async params => ({
            outcome: 'refused' as const,
            code: 'unsupported' as const,
            reasonCode: 'unsupported_target' as const,
            scan: 'not_run' as const,
            failedFiles: [],
            skippedFiles: [],
            unresolvedCandidates: [],
            blockingSites: [],
            ...((params as { operation: string }).operation === 'rename' ? { collisions: [] } : {})
        }))
        const freshnessStub = sinon.stub(MutationPlanManager.prototype, 'validatePlanFreshness').resolves({
            outcome: 'stale',
            reasonCode: 'plan_inactive',
            affectedUris: []
        })
        const syncStub = sinon.stub(MutationPlanManager.prototype, 'syncAfterWorkspaceMutation').resolves({
            outcome: 'synced',
            workspaceEpoch: 1,
            pathEpoch: 1
        })
        const stdRenameStub = sinon.stub(RenameSymbolProvider.prototype, 'handleRenameRequest').resolves(null)
        const stdDefStub = sinon.stub(NavigationSupportProvider.prototype, 'handleDefinitionRequest').resolves([])

        await startServer()

        const routes: string[] = lsp.connection.onRequest.getCalls()
            .map((call: sinon.SinonSpyCall) => call.args[0])
            .filter((method: string) => method.startsWith('matlab/'))
        assert.deepStrictEqual(routes.sort(), [...allCustomMethods].sort())

        // 1. Before initialize: every custom request is rejected with InvalidRequest
        await assertAllCustomRejected(lsp)

        // 2. Standard editor client (no matlabAnalysisProtocol, unrelated experimental key allowed):
        //    initialize succeeds without experimental.matlabAnalysisProtocol, standard LSP works, custom requests fail
        const unversioned = lsp.triggerInitialize({})
        assert.strictEqual(unversioned.capabilities.renameProvider, false)
        assert.strictEqual(await lsp.connection.onPrepareRename.firstCall.args[0]({
            textDocument: { uri: 'file:///C:/repo/a.m' }, position: { line: 0, character: 0 }
        }), null)

        const editorInit = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true, workspaceEdit: { documentChanges: true } },
            experimental: { otherEditorExtension: true }
        })
        assert.strictEqual(editorInit.capabilities.experimental, undefined)
        assert.strictEqual(editorInit.capabilities.definitionProvider, true)
        assert.deepStrictEqual(editorInit.capabilities.renameProvider, { prepareProvider: true })
        await lsp.connection.onDefinition.firstCall.args[0]({ textDocument: { uri: 'file:///C:/repo/a.m' }, position: { line: 0, character: 0 } })
        await lsp.connection.onRenameRequest.firstCall.args[0]({ textDocument: { uri: 'file:///C:/repo/a.m' }, position: { line: 0, character: 0 }, newName: 'b' })
        assert.strictEqual(stdDefStub.calledOnce, true)
        assert.strictEqual(stdRenameStub.calledOnce, true)
        await assertAllCustomRejected(lsp)

        // 3. Matching matlabAnalysisProtocol v56 accepts and routes mutation endpoints
        assert.strictEqual(MATLAB_ANALYSIS_PROTOCOL_VERSION, 56)
        const protoInit = lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            textDocument: { diagnostic: { dynamicRegistration: false } },
            experimental: { matlabAnalysisProtocol: { version: 56 } }
        })
        assert.deepStrictEqual(protoInit.capabilities.experimental, { matlabAnalysisProtocol: { version: 56 } })
        assert.strictEqual(ClientCapabilitiesManager.hasPullDiagnostics(), true)

        const source = { uri: 'file:///C:/repo/a.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }
        const target = { kind: 'name', source, selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'a' }] } }
        const plan = getCustomHandler(lsp, 'matlab/planMutation')
        const rename = { operation: 'rename', target, newName: 'b' }
        const safeDelete = { operation: 'safeDelete', target }
        const renameRefusal = await plan(rename)
        const deleteRefusal = await plan(safeDelete)
        assert.ok('blockingSites' in renameRefusal && 'collisions' in renameRefusal)
        assert.ok('blockingSites' in deleteRefusal && !('collisions' in deleteRefusal))
        await getCustomHandler(lsp, 'matlab/validatePlanFreshness')({ planId: 'p1', editDigest: 'a'.repeat(64) })
        await getCustomHandler(lsp, 'matlab/syncAfterWorkspaceMutation')({ changedUris: [] })
        assert.deepStrictEqual(planStub.args.map(args => args[0]), [rename, safeDelete])
        assert.strictEqual(freshnessStub.calledOnce, true)
        assert.strictEqual(syncStub.calledOnce, true)

        // 4. Malformed or mismatched matlabAnalysisProtocol (including all retired versions) throws
        //    ResponseError(InvalidParams, retry=false), does NOT overwrite ClientCapabilitiesManager,
        //    and revokes any previously accepted session
        const invalidProtocolValues: unknown[] = [
            ...Array.from({ length: MATLAB_ANALYSIS_PROTOCOL_VERSION }, (_, version) => ({ version })),
            { version: 45 },
            { version: 46 },
            { version: 47 },
            { version: 48 },
            { version: 49 },
            { version: 50 },
            { version: 51 },
            { version: 52 },
            { version: 53 },
            { version: 54 },
            { version: 55 },
            { version: MATLAB_ANALYSIS_PROTOCOL_VERSION + 1 },
            { version: String(MATLAB_ANALYSIS_PROTOCOL_VERSION) },
            { version: MATLAB_ANALYSIS_PROTOCOL_VERSION + 0.5 },
            { version: true },
            { version: MATLAB_ANALYSIS_PROTOCOL_VERSION, extra: true },
            {},
            null,
            true,
            []
        ]
        for (const badValue of invalidProtocolValues) {
            assert.throws(
                () => lsp.triggerInitialize({
                    textDocument: {},
                    experimental: { matlabAnalysisProtocol: badValue }
                }),
                (err: unknown) => {
                    assert.ok(err instanceof ResponseError, `Expected ResponseError for ${JSON.stringify(badValue)}`)
                    assert.strictEqual(err.code, ErrorCodes.InvalidParams)
                    assert.deepStrictEqual(err.data, { retry: false })
                    return true
                }
            )
            // Singleton ClientCapabilitiesManager retains prior valid state (hasPullDiagnostics === true)
            assert.strictEqual(ClientCapabilitiesManager.hasPullDiagnostics(), true)
        }
        await assertAllCustomRejected(lsp)

        // 5. Re-accept the current version, then verify onShutdown resets session synchronously BEFORE awaiting getConfiguration()
        lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        let resolveConfig!: (settings: Settings) => void
        const pendingConfig = new Promise<Settings>(resolve => {
            resolveConfig = resolve
        })
        ;(ConfigurationManager.getConfiguration as sinon.SinonStub).returns(pendingConfig)

        const shutdownPromise = lsp.triggerShutdown()
        // While shutdown is still awaiting getConfiguration(), custom requests must already be rejected
        await assertAllCustomRejected(lsp)
        resolveConfig(createSettings())
        await shutdownPromise
        await assertAllCustomRejected(lsp)

        // 6. onShutdown completes cleanly even if getConfiguration() rejects on a closing client, and onExit tears down MATLAB
        lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        ;(ConfigurationManager.getConfiguration as sinon.SinonStub).rejects(new Error('client closed'))
        await lsp.triggerShutdown()
        await assertAllCustomRejected(lsp)

        const disconnectSpy = sinon.spy(MatlabLifecycleManager.prototype, 'disconnectFromMatlab')
        lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true },
            experimental: analysisCapabilities
        })
        lsp.triggerExit()
        assert.strictEqual(disconnectSpy.callCount, 1)
        await assertAllCustomRejected(lsp)
    })

    it('preserves MATLAB external caches across unmodified read-only didOpen/didClose while still invalidating on edits or disk divergence', async () => {
        const lsp = createMockLspConnection()
        ClientConnection._setConnection(lsp.connection)

        const docUri = 'file:///C:/repo/DerivedModel.m'
        const originalText = 'classdef DerivedModel < BaseModel\nend\n'
        let storedEntry: FileIndexEntry | undefined = {
            canonicalKey: docUri.toLowerCase(),
            uri: docUri,
            lifecycleState: 'closed',
            generation: 1,
            status: 'ok',
            rawByteSha256: 'a'.repeat(64),
            normalizedSourceText: originalText
        }
        sinon.stub(FileInfoIndex.prototype, 'getEntryByCanonicalKey').callsFake(() => storedEntry)

        const invalidateResolverSpy = sinon.spy(PathResolver.prototype, 'invalidateCache')
        const invalidateExtMetaSpy = sinon.spy(MvmExternalClassMetadataProvider.prototype, 'invalidateCache')
        const invalidateHelpSpy = sinon.spy(MvmExternalHelpProvider.prototype, 'invalidateCache')
        const invalidateRenameEnvSpy = sinon.spy(MatlabRenameEnvironmentService.prototype, 'invalidatePathCache')

        await startServer()
        lsp.triggerInitialize({
            workspace: { workspaceFolders: true, configuration: true }
        })
        await lsp.triggerInitialized()

        // 1. Clean read-only open/close (including CRLF/BOM equivalent text) must NOT wipe external caches
        lsp.openDocument(docUri, `\uFEFF${originalText.replace(/\n/g, '\r\n')}`, 1)
        lsp.closeDocument(docUri)
        await flushMicrotasks()

        assert.strictEqual(invalidateResolverSpy.callCount, 0)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 0)
        assert.strictEqual(invalidateHelpSpy.callCount, 0)
        assert.strictEqual(invalidateRenameEnvSpy.callCount, 0)

        // 2. Clean open followed by silent disk mutation detected during close reindex MUST invalidate
        lsp.openDocument(docUri, originalText, 1)
        storedEntry = {
            ...storedEntry,
            normalizedSourceText: 'classdef DerivedModel < OtherBase\nend\n'
        }
        lsp.closeDocument(docUri)
        await flushMicrotasks()

        assert.strictEqual(invalidateResolverSpy.callCount, 1)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 1)
        assert.strictEqual(invalidateHelpSpy.callCount, 1)
        assert.strictEqual(invalidateRenameEnvSpy.callCount, 1)

        // 3. Open with unsaved content differing from disk MUST invalidate synchronously on close
        storedEntry = {
            ...storedEntry,
            normalizedSourceText: originalText
        }
        lsp.openDocument(docUri, 'classdef DerivedModel < UnsavedBase\nend\n', 1)
        assert.strictEqual(invalidateHelpSpy.callCount, 2)
        lsp.closeDocument(docUri)

        assert.strictEqual(invalidateResolverSpy.callCount, 2)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 2)
        assert.strictEqual(invalidateHelpSpy.callCount, 3)
        assert.strictEqual(invalidateRenameEnvSpy.callCount, 2)

        // 4. Clean open followed by in-memory edit and close (discarding edit) MUST invalidate on both change and close
        lsp.openDocument(docUri, originalText, 1)
        lsp.changeDocument(docUri, 'classdef DerivedModel < EditedBase\nend\n', 2)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 3)
        lsp.closeDocument(docUri)

        assert.strictEqual(invalidateResolverSpy.callCount, 4)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 4)
        assert.strictEqual(invalidateHelpSpy.callCount, 5)
        assert.strictEqual(invalidateRenameEnvSpy.callCount, 4)

        // 5. Parent-directory watched deletion clears clean-open tracking for child files
        lsp.openDocument(docUri, originalText, 1)
        lsp.triggerWatchedFilesChanged({
            changes: [{ uri: 'file:///C:/repo', type: FileChangeType.Deleted }]
        })
        assert.strictEqual(invalidateExtMetaSpy.callCount, 5)
        lsp.closeDocument(docUri)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 6)

        // 6. Clean open whose close reindex settles stale (e.g. concurrent reopen) MUST invalidate
        ;(DocumentIndexer.prototype.handleDocumentClosed as sinon.SinonStub).resolves({ status: 'stale' })
        lsp.openDocument(docUri, originalText, 1)
        lsp.closeDocument(docUri)
        await flushMicrotasks()
        assert.strictEqual(invalidateResolverSpy.callCount, 7)
        assert.strictEqual(invalidateExtMetaSpy.callCount, 7)
    })
})
