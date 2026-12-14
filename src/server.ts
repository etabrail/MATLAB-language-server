// Copyright 2022 - 2026 The MathWorks, Inc.

import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    DefinitionParams,
    DidChangeWatchedFilesNotification,
    DidChangeWatchedFilesRegistrationOptions,
    ImplementationParams,
    InitializeParams,
    InitializeResult,
    ReferenceParams,
    RenameParams,
    TextDocuments,
    SemanticTokensRequest,
    SemanticTokensParams,
    WatchKind
} from 'vscode-languageserver/node'
import DocumentIndexer from './indexing/DocumentIndexer'
import WorkspaceIndexer from './indexing/WorkspaceIndexer'
import ClientCapabilitiesManager from './lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, { ConnectionTiming } from './lifecycle/ConfigurationManager'
import MatlabLifecycleManager from './lifecycle/MatlabLifecycleManager'
import Logger from './logging/Logger'
import { Actions, reportTelemetryAction } from './logging/TelemetryUtils'
import NotificationService, { Notification } from './notifications/NotificationService'
import CompletionSupportProvider from './providers/completion/CompletionSupportProvider'
import FormatSupportProvider from './providers/formatting/FormatSupportProvider'
import LintingSupportProvider from './providers/linting/LintingSupportProvider'
import ExecuteCommandProvider, { MatlabLSCommands } from './providers/lspCommands/ExecuteCommandProvider'
import NavigationSupportProvider from './providers/navigation/NavigationSupportProvider'
import ImplementationProvider from './providers/navigation/ImplementationProvider'
import FieldPathProvider, { FieldPathUsagesParams } from './providers/navigation/FieldPathProvider'
import { OutgoingCallsParams } from './providers/navigation/OutgoingCallsProvider'
import WorkspaceSymbolProvider, { WorkspaceSymbolsWithStatusParams } from './providers/navigation/WorkspaceSymbolProvider'
import SafeDeleteProvider, { SafeDeleteParams } from './providers/refactoring/SafeDeleteProvider'
import MutationPlanManager, {
    SyncAfterWorkspaceMutationParams,
    ValidatePlanFreshnessParams
} from './refactoring/MutationPlanManager'
import MatlabRenameEnvironmentService from './refactoring/MatlabRenameEnvironmentService'
import { MvmExternalClassMetadataProvider } from './indexing/ClassHierarchyIndex'
import LifecycleNotificationHelper from './lifecycle/LifecycleNotificationHelper'
import MVM, { IMVM, MatlabMVMConnectionState } from './mvm/impl/MVM'
import FoldingSupportProvider from './providers/folding/FoldingSupportProvider'
import ClientConnection from './ClientConnection'
import PathResolver from './providers/navigation/PathResolver'
import Indexer from './indexing/Indexer'
import RenameSymbolProvider from './providers/rename/RenameSymbolProvider'
import HighlightSymbolProvider from './providers/highlighting/HighlightSymbolProvider'
import HoverProvider from './providers/hover/HoverProvider'
import { MvmExternalHelpProvider } from './providers/hover/MvmExternalHelpProvider'
import SemanticTokensProvider, { SEMANTIC_TOKEN_TYPES, SEMANTIC_TOKEN_MODIFIERS, setupSemanticTokensRefresh } from './providers/semanticTokens/SemanticTokensProvider'
import { RequestType } from './indexing/SymbolSearchService'
import { cacheAndClearProxyEnvironmentVariables } from './utils/ProxyUtils'
import MatlabDebugAdaptorServer from './debug/MatlabDebugAdaptorServer'
import { DebugServices } from './debug/DebugServices'
import MVMServer from './mvm/MVMServer'

import { stopLicensingServer } from './licensing/server'
import { setInstallPath } from './licensing/config'
import { handleInstallPathSettingChanged, handleSignInChanged, setupLicensingNotificationListenersAndUpdateClient } from './utils/LicensingUtils'
import PathSynchronizer from './lifecycle/PathSynchronizer'
import { URI } from 'vscode-uri'
import GraphicsPrewarmService from './lifecycle/GraphicsPrewarmService'
import TestingService from './providers/testing/TestingService'

import { handleDefaultEditorConfigChange, setDefaultEditorVsCode } from './utils/DefaultEditorUtils'
import FileInfoIndex from './indexing/FileInfoIndex'
import ProjectEventNotifier from './projects/ProjectEventNotifier'

export async function startServer (): Promise<void> {
    cacheAndClearProxyEnvironmentVariables()

    // Create a connection for the server
    const connection = ClientConnection.getConnection()

    // Initialize Logger
    Logger.initialize(connection.console)

    // Instantiate services
    const matlabLifecycleManager = new MatlabLifecycleManager()

    const mvm = new MVM(matlabLifecycleManager, Logger);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const mvmServer = new MVMServer(mvm, NotificationService);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const matlabDebugAdaptor = new MatlabDebugAdaptorServer(mvm, new DebugServices(mvm));

    const pathSynchronizer = new PathSynchronizer(matlabLifecycleManager, mvm)
    pathSynchronizer.initialize()

    const pathResolver = new PathResolver(mvm, pathSynchronizer)
    const fileInfoIndex = new FileInfoIndex()
    const indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
    const workspaceIndexer = new WorkspaceIndexer(indexer, fileInfoIndex)
    const documentIndexer = new DocumentIndexer(indexer, fileInfoIndex)
    documentIndexer.addCloseReindexListener(event => {
        workspaceIndexer.trackCloseReindex(event)
    })
    documentIndexer.addOpenIndexedListener(event => {
        workspaceIndexer.handleOpenDocumentIndexed(event)
    })
    documentIndexer.setClassSiblingCoordinator(async (classDefFolder, options) => {
        await workspaceIndexer.indexClassFolderSiblings(classDefFolder, options)
    })

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const graphicsPrewarmService = new GraphicsPrewarmService(mvm, ConfigurationManager)

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const testingService = new TestingService(matlabLifecycleManager, mvm)

    const formatSupportProvider = new FormatSupportProvider(matlabLifecycleManager, mvm)
    const foldingSupportProvider = new FoldingSupportProvider(matlabLifecycleManager, mvm)
    const lintingSupportProvider = new LintingSupportProvider(matlabLifecycleManager, mvm)
    const executeCommandProvider = new ExecuteCommandProvider(lintingSupportProvider)
    const completionSupportProvider = new CompletionSupportProvider(matlabLifecycleManager, mvm)
    const externalClassMetadataProvider = new MvmExternalClassMetadataProvider(
        mvm,
        pathSynchronizer,
        pathResolver
    )
    const externalHelpProvider = new MvmExternalHelpProvider(
        mvm,
        pathSynchronizer,
        pathResolver
    )
    const renameEnvironmentService = new MatlabRenameEnvironmentService(mvm, pathSynchronizer)
    const navigationSupportProvider = new NavigationSupportProvider(
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalClassMetadataProvider,
        renameEnvironmentService
    )
    const hoverProvider = new HoverProvider({
        matlabLifecycleManager,
        mvm,
        fileInfoIndex,
        navigationSupportProvider,
        externalHelpProvider
    })
    const implementationProvider = new ImplementationProvider(
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalClassMetadataProvider,
        renameEnvironmentService
    )
    const fieldPathProvider = new FieldPathProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalMetadataProvider: externalClassMetadataProvider,
        renameEnvProvider: renameEnvironmentService
    })
    const workspaceSymbolProvider = new WorkspaceSymbolProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        documentIndexer,
        workspaceIndexer,
        pathSynchronizer,
        pathResolver
    })
    const documentManager: TextDocuments<TextDocument> = new TextDocuments(TextDocument)
    const mutationPlanManager = new MutationPlanManager({
        fileInfoIndex,
        documentManager,
        documentIndexer,
        workspaceIndexer,
        indexer,
        pathSynchronizer,
        pathResolver,
        externalMetadataProvider: externalClassMetadataProvider,
        renameEnvProvider: renameEnvironmentService
    })
    const safeDeleteProvider = new SafeDeleteProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        mutationPlanManager,
        externalMetadataProvider: externalClassMetadataProvider,
        renameEnvProvider: renameEnvironmentService
    })
    let supportsHierarchicalDocumentSymbols = false
    let supportsPullDiagnostics = false
    const renameSymbolProvider = new RenameSymbolProvider(
        matlabLifecycleManager,
        documentIndexer,
        fileInfoIndex,
        {
            indexer,
            pathResolver,
            workspaceIndexer,
            pathSynchronizer,
            mutationPlanManager,
            renameEnvProvider: renameEnvironmentService,
            externalMetadataProvider: externalClassMetadataProvider
        }
    )
    const highlightSymbolProvider = new HighlightSymbolProvider(matlabLifecycleManager, documentIndexer, indexer, fileInfoIndex)
    const semanticTokensProvider = new SemanticTokensProvider(matlabLifecycleManager, documentIndexer, fileInfoIndex)

    const projectEventNotifier = new ProjectEventNotifier(matlabLifecycleManager)

    const pendingSyntheticOpenChanges = new Map<string, { version: number, text: string }>()

    let hasMatlabBeenRequested: boolean = false

    matlabLifecycleManager.eventEmitter.on('connected', () => {
        // Handle things after MATLAB® has launched

        hasMatlabBeenRequested = false
    })

    mvm.on(IMVM.Events.stateChange, (state: MatlabMVMConnectionState) => {
        if (state === MatlabMVMConnectionState.CONNECTED) {
            // Handle when the MVM has connected
            void mvm.feval('matlabls.utils.startupHelper', 0, [])

            // Initiate workspace indexing
            void workspaceIndexer.indexWorkspace().catch(err => {
                Logger.error(`Initial workspace indexing failed: ${String(err)}`)
            })

            if (supportsPullDiagnostics && ClientCapabilitiesManager.hasDiagnosticRefresh()) {
                connection.languages.diagnostics.refresh()
            }

            documentManager.all().forEach(textDocument => {
                if (!supportsPullDiagnostics) {
                    // Lint the open documents
                    void lintingSupportProvider.lintDocument(textDocument)
                }

                // Index the open document
                documentIndexer.indexDocument(textDocument)

                void navigationSupportProvider.handleDocumentSymbol(textDocument.uri, documentManager, RequestType.DocumentSymbol)
            })
        } else if (state === MatlabMVMConnectionState.DISCONNECTED) {
            mutationPlanManager.clearAllPlans()
            externalClassMetadataProvider.invalidateCache()
            externalHelpProvider.invalidateCache()
            renameEnvironmentService.invalidateSessionCache()
            workspaceIndexer.handleMatlabDisconnected()
        }
    })

    // Handles an initialization request
    connection.onInitialize((params: InitializeParams) => {
        supportsHierarchicalDocumentSymbols = params.capabilities.textDocument?.documentSymbol?.hierarchicalDocumentSymbolSupport === true
        ClientCapabilitiesManager.initialize(params.capabilities)
        supportsPullDiagnostics = ClientCapabilitiesManager.hasPullDiagnostics()

        // Defines the capabilities supported by this language server
        const initResult: InitializeResult = {
            capabilities: {
                codeActionProvider: true,
                completionProvider: {
                    triggerCharacters: [
                        '.', // Struct/class properties, package names, etc.
                        '(', // Function call
                        ' ', // Command-style function call
                        ',', // Function arguments
                        '/', // File path
                        '\\' // File path
                    ]
                },
                definitionProvider: true,
                documentFormattingProvider: true,
                documentRangeFormattingProvider: true,
                executeCommandProvider: {
                    commands: Object.values(MatlabLSCommands)
                },
                foldingRangeProvider: true,
                hoverProvider: true,
                implementationProvider: true,
                referencesProvider: true,
                signatureHelpProvider: {
                    triggerCharacters: ['(', ',']
                },
                documentSymbolProvider: true,
                workspaceSymbolProvider: true,
                renameProvider: {
                    prepareProvider: true
                },
                documentHighlightProvider: true,
                semanticTokensProvider: {
                    legend: {
                        tokenTypes: SEMANTIC_TOKEN_TYPES,
                        tokenModifiers: SEMANTIC_TOKEN_MODIFIERS
                    },
                    full: true
                },
                experimental: {
                    matlabCrossFileReferences: {
                        version: 1,
                        supportsReferenceStatus: true
                    },
                    matlabImplementations: {
                        version: 1,
                        supportsImplementationStatus: true
                    },
                    matlabSafeDelete: {
                        version: 1,
                        supportsDeletePlan: true,
                        supportsFreshnessValidation: true,
                        supportsMutationBarrier: true
                    },
                    matlabCrossFileRename: {
                        version: 1,
                        supportsFileAndClassFolderRename: true,
                        supportsRenameStatus: true,
                        supportsFreshnessValidation: true,
                        supportsMutationBarrier: true
                    },
                    matlabDefinition: {
                        version: 1,
                        supportsDefinitionStatus: true
                    },
                    matlabFieldPaths: {
                        version: 1,
                        supportsFieldPathStatus: true
                    },
                    matlabCallHierarchy: {
                        version: 1,
                        supportsOutgoingCallsStatus: true
                    },
                    matlabWorkspaceSymbols: {
                        version: 1,
                        supportsWorkspaceSymbolStatus: true
                    }
                }
            }
        }

        if (supportsPullDiagnostics) {
            initResult.capabilities.diagnosticProvider = {
                interFileDependencies: false,
                workspaceDiagnostics: false
            }
        }

        return initResult
    })

    // Handles the initialized notification
    /* eslint-disable @typescript-eslint/no-explicit-any */
    connection.onInitialized(async () => {
        ConfigurationManager.setup()

        // Add callbacks when settings change.
        ConfigurationManager.addSettingCallback('signIn', handleSignInChanged)
        ConfigurationManager.addSettingCallback('installPath', handleInstallPathSettingChanged)
        ConfigurationManager.addSettingCallback('defaultEditor', configuration => handleDefaultEditorConfigChange(configuration, mvm))

        const configuration = await ConfigurationManager.getConfiguration()

        // If "signIn" setting is checked, setup notification listeners for it.
        if (configuration.signIn) {
            await setupLicensingNotificationListenersAndUpdateClient(matlabLifecycleManager)

            // If installPath setting is not empty, update installPath in licensing config required for its workflows.
            if (configuration.installPath !== '') {
                setInstallPath(configuration.installPath)
            }
        }

        workspaceIndexer.setupCallbacks()
        pathSynchronizer.setupWorkspaceListeners()

        connection.onDidChangeWatchedFiles(params => {
            pathResolver.invalidateCache()
            externalClassMetadataProvider.invalidateCache()
            externalHelpProvider.invalidateCache()
            renameEnvironmentService.invalidatePathCache()
            void workspaceIndexer.handleDidChangeWatchedFiles(params)
        })

        if (ClientCapabilitiesManager.hasDidChangeWatchedFilesDynamicRegistration()) {
            const watcherOptions: DidChangeWatchedFilesRegistrationOptions = {
                watchers: [
                    { globPattern: '**/*.m' },
                    { globPattern: '**/*.M' },
                    { globPattern: '**', kind: WatchKind.Delete }
                ]
            }
            await connection.client.register(DidChangeWatchedFilesNotification.type, watcherOptions).catch(err => {
                Logger.warn(`Failed to register dynamic watched-file notifications: ${String(err)}`)
            })
        }

        // Enable semantic token refresh if supported by client
        if (ClientCapabilitiesManager.hasSemanticTokensRefresh()) {
            setupSemanticTokensRefresh(connection, documentIndexer)
        }

        void startMatlabIfOnStartLaunch()

        matlabLifecycleManager.eventEmitter.on('connected', async () => {
            const connection = await matlabLifecycleManager.getMatlabConnection();
            // Connect to Workspace Browser
            connection?.subscribe('/MobileWSB/ServerMsg', (data) => {
                NotificationService.sendNotification(Notification.WSBServerMessage, data);
            });
            NotificationService.registerNotificationListener(Notification.WSBClientMessage, (data) => {
                connection?.publish('/MobileWSB/ClientMsg', data);
            });

            // Connect to Variable Viewer
            connection?.subscribe('/VariableViewer/ServerMsg', (data) => {
                NotificationService.sendNotification(Notification.VVServerMessage, data);
            });
            NotificationService.registerNotificationListener(Notification.VVClientMessage, (data) => {
                connection?.publish('/VariableViewer/ClientMsg', data);
            });
        });
    })

    async function startMatlabIfOnStartLaunch (): Promise<void> {
        // Launch MATLAB if it should be launched early
        const connectionTiming = (await ConfigurationManager.getConfiguration()).matlabConnectionTiming
        if (connectionTiming === ConnectionTiming.OnStart) {
            void matlabLifecycleManager.connectToMatlab().catch(reason => {
                // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                Logger.error(`MATLAB onStart connection failed: ${reason}`)
            })
        }
    }

    // Handles a shutdown request
    connection.onShutdown(async () => {
        // Shut down MATLAB
        matlabLifecycleManager.disconnectFromMatlab()

        // If licensing workflows are enabled, shutdown the licensing server too.
        if ((await ConfigurationManager.getConfiguration()).signIn) {
            stopLicensingServer();
        }
    })

    interface MatlabConnectionStatusParam {
        connectionAction: 'connect' | 'disconnect'
    }

    // Set up connection notification listeners
    NotificationService.registerNotificationListener(
        Notification.MatlabConnectionClientUpdate,
        (data: MatlabConnectionStatusParam) => {
            switch (data.connectionAction) {
                case 'connect':
                    void matlabLifecycleManager.connectToMatlab().catch(reason => {
                        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                        Logger.error(`Connection request failed: ${reason}`)
                    })
                    break
                case 'disconnect':
                    matlabLifecycleManager.disconnectFromMatlab()
            }
        }
    )

    // Set up MATLAB startup request listener
    NotificationService.registerNotificationListener(
        Notification.MatlabRequestInstance,
        async () => { // eslint-disable-line @typescript-eslint/no-misused-promises
            if (hasMatlabBeenRequested) {
                return;
            }
            hasMatlabBeenRequested = true;
            const matlabConnection = await matlabLifecycleManager.getMatlabConnection(true);
            if (matlabConnection === null) {
                LifecycleNotificationHelper.notifyMatlabRequirement()
            }
        }
    )

    NotificationService.registerNotificationListener(
        Notification.TerminalCompletionRequest,
        async (data) => { // eslint-disable-line @typescript-eslint/no-misused-promises
            NotificationService.sendNotification(Notification.TerminalCompletionResponse, {
                requestId: data.requestId,
                result: await completionSupportProvider.getCompletions(data.code, data.offset)
            });
        }
    )

    // Notification service to recieve VS Code executable path during in-session config changes and trigger updating MATLAB settings
    NotificationService.registerNotificationListener(
        Notification.EditorExecutablePath,
        async (data) => {
            const configuration = await ConfigurationManager.getConfiguration()
            await setDefaultEditorVsCode(configuration, mvm, data)
        }
    )

    // Handles files opened
    documentManager.onDidOpen(params => {
        pendingSyntheticOpenChanges.set(params.document.uri, {
            version: params.document.version,
            text: params.document.getText()
        })
        externalHelpProvider.invalidateCache()
        reportFileOpened(params.document)
        if (!supportsPullDiagnostics) {
            void lintingSupportProvider.lintDocument(params.document)
        }
        documentIndexer.handleDocumentOpened(params.document)

        void navigationSupportProvider.handleDocumentSymbol(params.document.uri, documentManager, RequestType.DocumentSymbol)
    })

    documentManager.onDidClose(params => {
        pendingSyntheticOpenChanges.delete(params.document.uri)
        pathResolver.invalidateCache()
        externalClassMetadataProvider.invalidateCache()
        externalHelpProvider.invalidateCache()
        renameEnvironmentService.invalidatePathCache()
        lintingSupportProvider.handleDocumentClosed(params.document, !supportsPullDiagnostics)
        void documentIndexer.handleDocumentClosed(params.document.uri)
    })

    // Handles files saved
    documentManager.onDidSave(params => {
        pathResolver.invalidateCache()
        externalClassMetadataProvider.invalidateCache()
        externalHelpProvider.invalidateCache()
        renameEnvironmentService.invalidatePathCache()
        // Trigger any post-save operations
        if (mvm.isReady()) {
            const filePath = URI.parse(params.document.uri).fsPath
            void mvm.feval('matlabls.utils.saveHelper', 0, [filePath])
        }

        if (!supportsPullDiagnostics) {
            void lintingSupportProvider.lintDocument(params.document)
        }
    })

    // Handles changes to the text document
    documentManager.onDidChangeContent(params => {
        const pendingOpen = pendingSyntheticOpenChanges.get(params.document.uri)
        if (pendingOpen != null) {
            pendingSyntheticOpenChanges.delete(params.document.uri)
            if (pendingOpen.version === params.document.version && pendingOpen.text === params.document.getText()) {
                return
            }
        }

        pathResolver.invalidateCache()
        externalClassMetadataProvider.invalidateCache()
        externalHelpProvider.invalidateCache()
        renameEnvironmentService.invalidatePathCache()
        lintingSupportProvider.notifyDocumentChanged(params.document)
        const isConnected = matlabLifecycleManager.isMatlabConnected()
        if (isConnected && !supportsPullDiagnostics) {
            // Only want to lint on content changes when linting is being backed by MATLAB
            lintingSupportProvider.queueLintingForDocument(params.document)
        }
        documentIndexer.handleDocumentChanged(params.document, isConnected)
    })

    // Handle execute command requests
    connection.onExecuteCommand(async params => {
        return await executeCommandProvider.handleExecuteCommand(params, documentManager)
    })

    /** -------------------- COMPLETION SUPPORT -------------------- **/
    connection.onCompletion(async params => {
        // Gather a list of possible completions to be displayed by the IDE
        return await completionSupportProvider.handleCompletionRequest(params, documentManager)
    })

    connection.onSignatureHelp(async params => {
        // Gather a list of possible function signatures to be displayed by the IDE
        return await completionSupportProvider.handleSignatureHelpRequest(params, documentManager)
    })

    /** -------------------- FOLDING SUPPORT -------------------- **/
    connection.onFoldingRanges(async params => {
        // Retrieve the folding ranges
        // If there are valid folding ranges, hand them back to the IDE
        // Else, return null, so the IDE falls back to indent-based folding
        return await foldingSupportProvider.handleFoldingRangeRequest(params, documentManager)
    })

    /** -------------------- FORMATTING SUPPORT -------------------- **/
    connection.onDocumentFormatting(async params => {
        // Gather a set of document edits required for formatting, which the IDE will execute
        return await formatSupportProvider.handleDocumentFormatRequest(params, documentManager)
    })

    connection.onDocumentRangeFormatting(async params => {
        return await formatSupportProvider.handleDocumentRangeFormatRequest(params, documentManager)
    })

    /** --------------------  LINTING SUPPORT   -------------------- **/
    connection.onCodeAction(params => {
        // Retrieve a list of possible code actions to be displayed by the IDE
        return lintingSupportProvider.handleCodeActionRequest(params)
    })

    connection.languages.diagnostics.on(async params => {
        return await lintingSupportProvider.handleDocumentDiagnosticRequest(params, documentManager)
    })

    /** --------------------  NAVIGATION SUPPORT   -------------------- **/
    connection.onHover(async params => {
        return await hoverProvider.handleHoverRequest(params, documentManager)
    })

    connection.onDefinition(async params => {
        return await navigationSupportProvider.handleDefinitionRequest(params, documentManager)
    })

    connection.onRequest('matlab/definitionWithStatus', async (params: DefinitionParams) => {
        return await navigationSupportProvider.handleDefinitionWithStatusRequest(params, documentManager)
    })

    connection.onImplementation(async params => {
        return await implementationProvider.handleImplementationRequest(params, documentManager)
    })

    connection.onRequest('matlab/implementationsWithStatus', async (params: ImplementationParams) => {
        return await implementationProvider.handleImplementationsWithStatusRequest(params, documentManager)
    })

    connection.onReferences(async params => {
        return await navigationSupportProvider.handleReferencesRequest(params, documentManager)
    })

    connection.onRequest('matlab/referencesWithStatus', async (params: ReferenceParams) => {
        return await navigationSupportProvider.handleReferencesWithStatusRequest(params, documentManager)
    })

    connection.onRequest('matlab/fieldPathUsagesWithStatus', async (params: FieldPathUsagesParams) => {
        return await fieldPathProvider.handleFieldPathUsagesWithStatusRequest(params, documentManager)
    })

    connection.onRequest('matlab/outgoingCallsWithStatus', async (params: OutgoingCallsParams) => {
        return await navigationSupportProvider.handleOutgoingCallsWithStatusRequest(params, documentManager)
    })

    connection.onDocumentSymbol(async params => {
        return await navigationSupportProvider.handleDocumentSymbol(
            params.textDocument.uri, documentManager, RequestType.DocumentSymbol, supportsHierarchicalDocumentSymbols
        )
    })

    connection.onWorkspaceSymbol(async params => {
        return await workspaceSymbolProvider.handleWorkspaceSymbolRequest(params, documentManager)
    })

    connection.onRequest('matlab/workspaceSymbolsWithStatus', async (params: WorkspaceSymbolsWithStatusParams) => {
        return await workspaceSymbolProvider.handleWorkspaceSymbolsWithStatusRequest(params, documentManager)
    })

    // Start listening to open/change/close text document events
    documentManager.listen(connection)

    /** --------------------  RENAME & SAFE DELETE SUPPORT   -------------------- **/
    connection.onPrepareRename(async params => {
        return await renameSymbolProvider.prepareRename(params, documentManager)
    })

    connection.onRenameRequest(async params => {
        return await renameSymbolProvider.handleRenameRequest(params, documentManager)
    })

    connection.onRequest('matlab/renameWithStatus', async (params: RenameParams) => {
        return await renameSymbolProvider.handleRenameWithStatusRequest(params, documentManager)
    })

    connection.onRequest('matlab/safeDelete', async (params: SafeDeleteParams) => {
        return await safeDeleteProvider.handleSafeDeleteRequest(params, documentManager)
    })

    connection.onRequest('matlab/validatePlanFreshness', async (params: ValidatePlanFreshnessParams) => {
        return await mutationPlanManager.validatePlanFreshness(params)
    })

    connection.onRequest('matlab/syncAfterWorkspaceMutation', async (params: SyncAfterWorkspaceMutationParams) => {
        return await mutationPlanManager.syncAfterWorkspaceMutation(params)
    })

    /** -------------- VARIABLE HIGHLIGHTING SUPPORT --------------- **/
    connection.onDocumentHighlight(async params => {
        return await highlightSymbolProvider.handleDocumentHighlightRequest(params, documentManager)
    })

    /** -------------- SEMANTIC TOKENS SUPPORT --------------- **/
    connection.onRequest(SemanticTokensRequest.method, async (params: SemanticTokensParams) => {
        return await semanticTokensProvider.handleSemanticTokensRequest(params, documentManager)
    })
}

/** -------------------- Helper Functions -------------------- **/
function reportFileOpened (document: TextDocument): void {
    const roughSize = Math.ceil(document.getText().length / 1024) // in KB
    reportTelemetryAction(Actions.OpenFile, roughSize.toString())
}
