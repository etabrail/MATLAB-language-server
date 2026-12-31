// Copyright 2022 - 2026 The MathWorks, Inc.

import ReadLeases from './lifecycle/ReadLeases'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    CancellationToken,
    DidChangeWatchedFilesNotification,
    DidChangeWatchedFilesRegistrationOptions,
    Disposable,
    FileEvent,
    InitializeParams,
    InitializeResult,
    TextDocuments,
    SemanticTokensRequest,
    SemanticTokensParams,
    WatchKind
} from 'vscode-languageserver/node'
import DocumentIndexer from './indexing/DocumentIndexer'
import WorkspaceIndexer from './indexing/WorkspaceIndexer'
import ClientCapabilitiesManager from './lifecycle/ClientCapabilitiesManager'
import { MatlabAnalysisProtocolSession } from './lifecycle/MatlabAnalysisProtocol'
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
import { encodeReferencesResult } from './providers/navigation/ReferenceRuns'
import ReferenceDeltas, { ReferenceReply } from './providers/navigation/ReferenceDeltas'
import ImplementationProvider from './providers/navigation/ImplementationProvider'
import TypeHierarchyProvider from './providers/navigation/TypeHierarchyProvider'
import MatlabNavigationSession, { BoundAnalysisOptions } from './indexing/MatlabNavigationSession'
import FieldPathProvider from './providers/navigation/FieldPathProvider'
import TestImpactProvider from './providers/navigation/TestImpactProvider'
import WorkspaceSymbolProvider from './providers/navigation/WorkspaceSymbolProvider'
import MutationPlanningSession from './refactoring/MutationPlanningSession'
import SafeDeleteProvider from './providers/refactoring/SafeDeleteProvider'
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
import PackagedCodeReader from './indexing/PackagedCode'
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
import { handleInstallPathSettingChanged, handleSignInChanged, setLicensingLifecycleManager, setupLicensingNotificationListenersAndUpdateClient } from './utils/LicensingUtils'
import PathSynchronizer from './lifecycle/PathSynchronizer'
import { URI } from 'vscode-uri'
import GraphicsPrewarmService from './lifecycle/GraphicsPrewarmService'
import TestingService from './providers/testing/TestingService'

import { handleDefaultEditorConfigChange, setDefaultEditorVsCode } from './utils/DefaultEditorUtils'
import { canonicalFileKey, normalizeMatlabSourceText } from './utils/CanonicalUriUtils'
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

    const pathResolver = new PathResolver(mvm, pathSynchronizer, matlabLifecycleManager)
    const fileInfoIndex = new FileInfoIndex()
    const indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
    const workspaceIndexer = new WorkspaceIndexer(indexer, fileInfoIndex)
    const documentIndexer = new DocumentIndexer(indexer, fileInfoIndex)
    const pendingSyntheticOpenChanges = new Map<string, { version: number, text: string }>()
    // Maps canonical file keys opened cleanly against an already-indexed closed disk entry
    // to their normalized text, so unmodified read-only didOpen/didClose cycles do not wipe
    // expensive MATLAB path/class-metadata caches unless disk content actually diverged.
    const cleanReadOnlyOpens = new Map<string, string>()
    const pendingCleanCloseExpectedText = new Map<string, string>()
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

    const invalidateExternalCaches = (cause: 'buffer' | 'path' | ReadonlyArray<string | FileEvent> = 'path'): void => {
        pathResolver.invalidateCache(cause)
        externalClassMetadataProvider.invalidateCache()
        externalHelpProvider.invalidateCache()
        renameEnvironmentService.invalidatePathCache()
    }

    const attachCleanCloseDivergenceCheck = (
        canonicalKey: string,
        expectedNormalizedText: string,
        promise: Promise<{ status: string }>
    ): void => {
        void promise.then(result => {
            const currentEntry = fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
            if (
                result.status !== 'ok' ||
                currentEntry == null ||
                currentEntry.lifecycleState !== 'closed' ||
                currentEntry.status !== 'ok' ||
                typeof currentEntry.rawByteSha256 !== 'string' ||
                currentEntry.normalizedSourceText !== expectedNormalizedText
            ) {
                invalidateExternalCaches()
            }
        }, () => {
            invalidateExternalCaches()
        })
    }

    // Register divergence check BEFORE workspaceIndexer.trackCloseReindex so any cache
    // invalidation runs before ensureWorkspaceIndexed() observes pendingMutations drained.
    documentIndexer.addCloseReindexListener(event => {
        const expectedNormalizedText = pendingCleanCloseExpectedText.get(event.canonicalKey)
        if (expectedNormalizedText == null) {
            return
        }
        pendingCleanCloseExpectedText.delete(event.canonicalKey)
        attachCleanCloseDivergenceCheck(event.canonicalKey, expectedNormalizedText, event.promise)
    })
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
    const workspaceSymbolProvider = new WorkspaceSymbolProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        documentIndexer,
        indexer,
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
    const analysisDeps = {
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalMetadataProvider: externalClassMetadataProvider,
        renameEnvProvider: renameEnvironmentService,
        packagedCode: new PackagedCodeReader(matlabLifecycleManager, mvm)
    }
    const fieldPathProvider = new FieldPathProvider({
        ...analysisDeps,
        navigation: new MatlabNavigationSession(analysisDeps)
    })
    const testImpactProvider = new TestImpactProvider(analysisDeps)
    const safeDeleteProvider = new SafeDeleteProvider(analysisDeps)
    const typeHierarchyProvider = new TypeHierarchyProvider(analysisDeps)
    let supportsHierarchicalDocumentSymbols = false
    let supportsPullDiagnostics = false
    const analysisProtocol = new MatlabAnalysisProtocolSession()
    const referenceDeltas = new ReferenceDeltas()
    connection.onNotification('matlab/workspaceNamespaceChanged', () => {
        if (analysisProtocol.readLeases) invalidateExternalCaches('path')
    })

    function registerAnalysisRequest<P, R> (method: string, handler: (params: P, options: BoundAnalysisOptions) => Promise<R> | R): void {
        connection.onRequest(method, async (params: P, cancellationToken: CancellationToken): Promise<R> => {
            analysisProtocol.requireAccepted(method)
            if (analysisProtocol.readLeases && typeof params === 'object' && params != null &&
                'readLease' in params && params.readLease === true &&
                (method === 'matlab/querySymbols' || method === 'matlab/referencesWithStatus')) {
                const request = { ...params }
                Reflect.deleteProperty(request, 'readLease')
                const cursor = method === 'matlab/referencesWithStatus' && analysisProtocol.referenceDeltas &&
                    'referenceCursor' in request && typeof request.referenceCursor === 'number' &&
                    Number.isSafeInteger(request.referenceCursor) && request.referenceCursor >= 0
                    ? request.referenceCursor
                    : undefined
                if (cursor != null) Reflect.deleteProperty(request, 'referenceCursor')
                const result = await ReadLeases.run(method === 'matlab/querySymbols' ? 'file' : 'references', {
                    workspaceIndexer,
                    fileInfoIndex,
                    pathSynchronizer,
                    matlabLifecycleManager,
                    ready: () => analysisProtocol.readLeases && documentManager.all().length === 0 &&
                        mvm.isReady() && ConfigurationManager.canLease()
                }, () => handler(request, { cancellationToken }), cursor != null)
                return cursor == null ? result : referenceDeltas.encode(result as ReferenceReply, cursor) as R
            }
            return await handler(params, { cancellationToken })
        })
    }
    const renameSymbolProvider = new RenameSymbolProvider(
        matlabLifecycleManager,
        documentIndexer,
        fileInfoIndex,
        analysisDeps
    )
    const highlightSymbolProvider = new HighlightSymbolProvider(matlabLifecycleManager, documentIndexer, indexer, fileInfoIndex)
    const semanticTokensProvider = new SemanticTokensProvider(matlabLifecycleManager, documentIndexer, fileInfoIndex)

    void new ProjectEventNotifier(matlabLifecycleManager)

    let hasMatlabBeenRequested: boolean = false

    matlabLifecycleManager.eventEmitter.on('connected', () => {
        ReadLeases.revoke()
        // Handle things after MATLAB® has launched

        hasMatlabBeenRequested = false
    })

    mvm.on(IMVM.Events.stateChange, (state: MatlabMVMConnectionState) => {
        ReadLeases.revoke()
        if (state === MatlabMVMConnectionState.CONNECTED) {
            cleanReadOnlyOpens.clear()
            pendingCleanCloseExpectedText.clear()
            // Handle when the MVM has connected
            void mvm.feval('matlabls.utils.startupHelper', 0, []).catch(err => {
                Logger.error(`startupHelper failed: ${String(err)}`)
            })

            // Initiate workspace indexing
            void workspaceIndexer.indexWorkspace().catch(err => {
                Logger.error(`Initial workspace indexing failed: ${String(err)}`)
            })

            if (supportsPullDiagnostics && ClientCapabilitiesManager.hasDiagnosticRefresh()) {
                void Promise.resolve(connection.languages.diagnostics.refresh()).catch((err: unknown) => {
                    Logger.warn(`Failed to refresh client diagnostics: ${String(err)}`)
                })
            }

            documentManager.all().forEach(textDocument => {
                if (!supportsPullDiagnostics) {
                    // Lint the open documents
                    void lintingSupportProvider.lintDocument(textDocument).catch(err => {
                        Logger.error(`Initial document linting failed: ${String(err)}`)
                    })
                }

                // Index the open document
                documentIndexer.indexDocument(textDocument)

                void navigationSupportProvider.handleDocumentSymbol(textDocument.uri, documentManager, RequestType.DocumentSymbol).catch(err => {
                    Logger.error(`Initial document symbol scan failed: ${String(err)}`)
                })
            })
        } else if (state === MatlabMVMConnectionState.DISCONNECTED) {
            cleanReadOnlyOpens.clear()
            pendingCleanCloseExpectedText.clear()
            mutationPlanManager.clearAllPlans()
            fieldPathProvider.invalidateCache()
            externalClassMetadataProvider.invalidateCache()
            externalHelpProvider.invalidateCache()
            renameEnvironmentService.invalidateSessionCache()
            lintingSupportProvider.handleMatlabDisconnected()
            documentIndexer.handleMatlabDisconnected()
            workspaceIndexer.handleMatlabDisconnected()
        }
    })

    // Handles an initialization request
    let wsbVvSessionCleanup: (() => void) | null = null
    let wsbVvConnectGen = 0
    const cleanupWsbVvBridge = (): void => {
        const cleanup = wsbVvSessionCleanup
        wsbVvSessionCleanup = null
        cleanup?.()
    }

    connection.onInitialize((params: InitializeParams) => {
        const acceptedProtocol = analysisProtocol.negotiateFromInitialize(params?.capabilities)
        const clientCapabilities = params?.capabilities ?? {}
        supportsHierarchicalDocumentSymbols = clientCapabilities.textDocument?.documentSymbol?.hierarchicalDocumentSymbolSupport === true
        ClientCapabilitiesManager.initialize(clientCapabilities)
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
                typeHierarchyProvider: true,
                signatureHelpProvider: {
                    triggerCharacters: ['(', ',']
                },
                documentSymbolProvider: true,
                workspaceSymbolProvider: true,
                renameProvider: ClientCapabilitiesManager.hasWorkspaceEditDocumentChanges() ? { prepareProvider: true } : false,
                documentHighlightProvider: true,
                semanticTokensProvider: {
                    legend: {
                        tokenTypes: SEMANTIC_TOKEN_TYPES,
                        tokenModifiers: SEMANTIC_TOKEN_MODIFIERS
                    },
                    full: true
                }
            }
        }

        if (ClientCapabilitiesManager.hasWorkspaceFolders()) {
            initResult.capabilities.workspace = {
                workspaceFolders: {
                    supported: true,
                    changeNotifications: true
                }
            }
        }

        if (acceptedProtocol != null) {
            initResult.capabilities.experimental = acceptedProtocol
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

        // Always bind the lifecycle manager so toggling signIn at runtime works safely.
        setLicensingLifecycleManager(matlabLifecycleManager)

        // Register workspace, path, and watched-file listeners synchronously before awaiting
        // workspace/configuration or licensing RPCs so early client events are never dropped.
        workspaceIndexer.setupCallbacks()
        pathSynchronizer.setupWorkspaceListeners()
        connection.onDidChangeWatchedFiles(params => {
            cleanReadOnlyOpens.clear()
            invalidateExternalCaches(analysisProtocol.referenceDeltas ? params.changes : params.changes.map(change => change.uri))
            void workspaceIndexer.handleDidChangeWatchedFiles(params)
        })

        // Add callbacks when settings change.
        ConfigurationManager.addSettingCallback('signIn', handleSignInChanged)
        ConfigurationManager.addSettingCallback('installPath', handleInstallPathSettingChanged)
        ConfigurationManager.addSettingCallback('defaultEditor', configuration => handleDefaultEditorConfigChange(configuration, mvm))
        ConfigurationManager.addSettingCallback('maxFileSizeForAnalysis', () => {
            for (const textDocument of documentManager.all()) {
                documentIndexer.indexDocument(textDocument)
            }
        })

        const configuration = await ConfigurationManager.getConfiguration()

        // If "signIn" setting is checked, configure installPath before initializing licensing so
        // MATLAB version detection during cached-license verification uses the configured path.
        if (configuration.signIn) {
            if (configuration.installPath !== '') {
                setInstallPath(configuration.installPath)
            }
            await setupLicensingNotificationListenersAndUpdateClient(matlabLifecycleManager)
        }

        if (ClientCapabilitiesManager.hasDidChangeWatchedFilesDynamicRegistration()) {
            const watcherOptions: DidChangeWatchedFilesRegistrationOptions = {
                watchers: [
                    { globPattern: '**/*.m' },
                    { globPattern: '**/*.M' },
                    { globPattern: '**/*.p' },
                    { globPattern: '**/*.P' },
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
    })

    // Register WSB/VV bridge listeners synchronously during server startup (before onInitialized awaits)
    // so early MATLAB connections (e.g. --matlabUrl or cached signIn) never miss the initial 'connected' event.
    matlabLifecycleManager.eventEmitter.on('disconnected', () => {
        ReadLeases.revoke()
        wsbVvConnectGen++
        cleanupWsbVvBridge()
    })

    matlabLifecycleManager.eventEmitter.on('connected', () => {
        const connectGen = ++wsbVvConnectGen
        cleanupWsbVvBridge()
        void (async () => {
            try {
                const matlabConn = await matlabLifecycleManager.getMatlabConnection()
                if (matlabConn == null || connectGen !== wsbVvConnectGen) {
                    return
                }
                const disposables: Disposable[] = []
                const subscriptions: Array<ReturnType<typeof matlabConn.subscribe>> = []

                // Connect to Workspace Browser
                subscriptions.push(matlabConn.subscribe('/MobileWSB/ServerMsg', (data) => {
                    NotificationService.sendNotification(Notification.WSBServerMessage, data)
                }))
                disposables.push(NotificationService.registerNotificationListener(Notification.WSBClientMessage, (data) => {
                    matlabConn.publish('/MobileWSB/ClientMsg', data)
                }))

                // Connect to Variable Viewer
                subscriptions.push(matlabConn.subscribe('/VariableViewer/ServerMsg', (data) => {
                    NotificationService.sendNotification(Notification.VVServerMessage, data)
                }))
                disposables.push(NotificationService.registerNotificationListener(Notification.VVClientMessage, (data) => {
                    matlabConn.publish('/VariableViewer/ClientMsg', data)
                }))

                wsbVvSessionCleanup = () => {
                    for (const disposable of disposables) {
                        disposable.dispose()
                    }
                    for (const subscription of subscriptions) {
                        try {
                            matlabConn.unsubscribe(subscription)
                        } catch {
                            // Ignore unsubscribe failures on closed connections
                        }
                    }
                }
            } catch (err) {
                Logger.warn(`Failed to initialize WSB/VV bridge after MATLAB connect: ${String(err)}`)
            }
        })()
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
        wsbVvConnectGen++
        cleanupWsbVvBridge()
        analysisProtocol.reset()
        referenceDeltas.reset()
        cleanReadOnlyOpens.clear()
        pendingCleanCloseExpectedText.clear()

        // Shut down MATLAB and wait (bounded) for the child process tree to exit
        await matlabLifecycleManager.disconnectFromMatlabAndWait()

        // Always stop the licensing server if it was started (even if signIn was toggled off).
        try {
            stopLicensingServer()
        } catch {
            // Ignore shutdown errors
        }
    })

    // Ensure MATLAB child processes and licensing server are torn down if the client exits without completing shutdown
    connection.onExit(() => {
        wsbVvConnectGen++
        cleanupWsbVvBridge()
        analysisProtocol.reset()
        referenceDeltas.reset()
        cleanReadOnlyOpens.clear()
        pendingCleanCloseExpectedText.clear()
        matlabLifecycleManager.disconnectFromMatlab()
        try {
            stopLicensingServer()
        } catch {
            // Ignore exit errors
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
                    void matlabLifecycleManager.disconnectFromMatlabAndWait().catch(reason => {
                        Logger.error(`Disconnect request failed: ${String(reason)}`)
                    })
                    break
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
            try {
                const matlabConnection = await matlabLifecycleManager.getMatlabConnection(true);
                if (matlabConnection === null) {
                    LifecycleNotificationHelper.notifyMatlabRequirement()
                }
            } catch (err) {
                Logger.error(`MATLAB startup request failed: ${String(err)}`)
            } finally {
                hasMatlabBeenRequested = false
            }
        }
    )

    NotificationService.registerNotificationListener(
        Notification.TerminalCompletionRequest,
        async (data) => { // eslint-disable-line @typescript-eslint/no-misused-promises
            try {
                NotificationService.sendNotification(Notification.TerminalCompletionResponse, {
                    requestId: data.requestId,
                    result: await completionSupportProvider.getCompletions(data.code, data.offset)
                });
            } catch (err) {
                Logger.error(`Terminal completion request failed: ${String(err)}`)
            }
        }
    )

    // Notification service to recieve VS Code executable path during in-session config changes and trigger updating MATLAB settings
    NotificationService.registerNotificationListener(
        Notification.EditorExecutablePath,
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        async (data) => {
            try {
                const configuration = await ConfigurationManager.getConfiguration()
                await setDefaultEditorVsCode(configuration, mvm, data)
            } catch (err) {
                Logger.error(`Failed to update default MATLAB editor: ${String(err)}`)
            }
        }
    )

    // Handles files opened
    documentManager.onDidOpen(params => {
        ReadLeases.revoke()
        const canonicalKey = canonicalFileKey(params.document.uri)
        const openedNormalizedText = normalizeMatlabSourceText(params.document.getText())
        const existingEntry = fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
        const matchesClosedDiskIndex =
            existingEntry != null &&
            existingEntry.lifecycleState === 'closed' &&
            existingEntry.status === 'ok' &&
            typeof existingEntry.rawByteSha256 === 'string' &&
            existingEntry.normalizedSourceText === openedNormalizedText

        if (matchesClosedDiskIndex) {
            cleanReadOnlyOpens.set(canonicalKey, openedNormalizedText)
        } else {
            cleanReadOnlyOpens.delete(canonicalKey)
            externalHelpProvider.invalidateCache()
        }

        pendingSyntheticOpenChanges.set(params.document.uri, {
            version: params.document.version,
            text: params.document.getText()
        })
        reportFileOpened(params.document)
        if (!supportsPullDiagnostics) {
            void lintingSupportProvider.lintDocument(params.document).catch(err => {
                Logger.error(`Document open linting failed: ${String(err)}`)
            })
        }
        documentIndexer.handleDocumentOpened(params.document)

        void navigationSupportProvider.handleDocumentSymbol(params.document.uri, documentManager, RequestType.DocumentSymbol).catch(err => {
            Logger.error(`Document open symbol scan failed: ${String(err)}`)
        })
    })

    documentManager.onDidClose(params => {
        ReadLeases.revoke()
        const canonicalKey = canonicalFileKey(params.document.uri)
        const expectedNormalizedText = cleanReadOnlyOpens.get(canonicalKey)
        cleanReadOnlyOpens.delete(canonicalKey)
        pendingSyntheticOpenChanges.delete(params.document.uri)
        lintingSupportProvider.handleDocumentClosed(params.document, !supportsPullDiagnostics)

        if (expectedNormalizedText == null) {
            pendingCleanCloseExpectedText.delete(canonicalKey)
            invalidateExternalCaches([params.document.uri])
            void documentIndexer.handleDocumentClosed(params.document.uri)
        } else {
            pendingCleanCloseExpectedText.set(canonicalKey, expectedNormalizedText)
            const closeReindexPromise = documentIndexer.handleDocumentClosed(params.document.uri)
            if (pendingCleanCloseExpectedText.delete(canonicalKey)) {
                attachCleanCloseDivergenceCheck(canonicalKey, expectedNormalizedText, closeReindexPromise)
            }
        }
    })

    // Handles files saved
    documentManager.onDidSave(params => {
        cleanReadOnlyOpens.delete(canonicalFileKey(params.document.uri))
        invalidateExternalCaches([params.document.uri])
        // Trigger any post-save operations
        if (mvm.isReady()) {
            const filePath = URI.parse(params.document.uri).fsPath
            void mvm.feval('matlabls.utils.saveHelper', 0, [filePath]).catch(err => {
                Logger.error(`saveHelper failed: ${String(err)}`)
            })
        }

        if (!supportsPullDiagnostics) {
            void lintingSupportProvider.lintDocument(params.document).catch(err => {
                Logger.error(`Document save linting failed: ${String(err)}`)
            })
        }
    })

    // Handles changes to the text document
    documentManager.onDidChangeContent(params => {
        ReadLeases.revoke()
        const pendingOpen = pendingSyntheticOpenChanges.get(params.document.uri)
        if (pendingOpen != null) {
            pendingSyntheticOpenChanges.delete(params.document.uri)
            if (pendingOpen.version === params.document.version && pendingOpen.text === params.document.getText()) {
                return
            }
        }

        cleanReadOnlyOpens.delete(canonicalFileKey(params.document.uri))
        invalidateExternalCaches('buffer')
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

    registerAnalysisRequest('matlab/definitionWithStatus', async (params: unknown, options) => {
        return await navigationSupportProvider.handleDefinitionWithStatusRequest(params, documentManager, options)
    })

    connection.onImplementation(async params => {
        return await implementationProvider.handleImplementationRequest(params, documentManager)
    })

    registerAnalysisRequest('matlab/resolveImplementations', async (params: unknown, options) => {
        return await implementationProvider.handleResolveImplementationsRequest(params, documentManager, options)
    })

    connection.languages.typeHierarchy.onPrepare(async params => {
        return await typeHierarchyProvider.handlePrepareTypeHierarchy(params, documentManager)
    })

    connection.languages.typeHierarchy.onSupertypes(async params => {
        return await typeHierarchyProvider.handleSupertypes(params, documentManager)
    })

    connection.languages.typeHierarchy.onSubtypes(async params => {
        return await typeHierarchyProvider.handleSubtypes(params, documentManager)
    })

    connection.onReferences(async params => {
        return await navigationSupportProvider.handleReferencesRequest(params, documentManager)
    })

    registerAnalysisRequest('matlab/referencesWithStatus', async (params: unknown, options) => {
        // Shutdown can reset the session while the provider is resolving references.
        const { referenceRuns } = analysisProtocol
        const result = await navigationSupportProvider.handleReferencesWithStatusRequest(params, documentManager, options)
        return encodeReferencesResult(result, referenceRuns)
    })

    registerAnalysisRequest('matlab/fieldPathUsagesWithStatus', async (params: unknown, options) => {
        return await fieldPathProvider.handleFieldPathUsagesWithStatusRequest(params, documentManager, options)
    })

    registerAnalysisRequest('matlab/structShapeWithStatus', async (params: unknown, options) => {
        return await fieldPathProvider.handleStructShapeWithStatusRequest(params, documentManager, options)
    })

    registerAnalysisRequest('matlab/resolveOutgoingCalls', async (params: unknown, options) => {
        return await navigationSupportProvider.handleResolveOutgoingCallsRequest(params, documentManager, options)
    })

    registerAnalysisRequest('matlab/resolveTestImpact', async (params: unknown, options) => {
        return await testImpactProvider.handleResolveTestImpactRequest(params, documentManager, options)
    })

    connection.onDocumentSymbol(async (params, cancellationToken) => {
        return await navigationSupportProvider.handleDocumentSymbol(
            params.textDocument.uri, documentManager, RequestType.DocumentSymbol, supportsHierarchicalDocumentSymbols, cancellationToken
        )
    })

    connection.onWorkspaceSymbol(async params => {
        return await workspaceSymbolProvider.handleWorkspaceSymbolRequest(params, documentManager)
    })

    registerAnalysisRequest('matlab/querySymbols', async (params: unknown, options) => {
        return await workspaceSymbolProvider.handleQuerySymbolsRequest(params, documentManager, options)
    })

    // Start listening to open/change/close text document events
    documentManager.listen(connection)

    /** --------------------  RENAME & SAFE DELETE SUPPORT   -------------------- **/
    connection.onPrepareRename(async params => {
        if (!ClientCapabilitiesManager.hasWorkspaceEditDocumentChanges()) return null
        return await renameSymbolProvider.prepareRename(params, documentManager)
    })

    connection.onRenameRequest(async params => {
        return await renameSymbolProvider.handleRenameRequest(params, documentManager)
    })

    const mutationSession = new MutationPlanningSession(
        analysisDeps, renameSymbolProvider, safeDeleteProvider, mutationPlanManager
    )
    registerAnalysisRequest('matlab/planMutation', async (params: unknown, options) => {
        return await mutationSession.plan(params, documentManager, options)
    })

    registerAnalysisRequest('matlab/validatePlanFreshness', async (params: ValidatePlanFreshnessParams) => {
        return await mutationPlanManager.validatePlanFreshness(params)
    })

    registerAnalysisRequest('matlab/syncAfterWorkspaceMutation', async (params: SyncAfterWorkspaceMutationParams) => {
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
