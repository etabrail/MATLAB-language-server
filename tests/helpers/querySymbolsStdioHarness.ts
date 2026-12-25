// Copyright 2026 The MathWorks, Inc.

/**
 * Test-only framed JSON-RPC stdio peer for paired cross-repository `matlab/querySymbols`
 * attempt-budget verification.
 *
 * Uses standard LSP stdio framing, the real `MatlabAnalysisProtocolSession`, real
 * `FileInfoIndex`, real `WorkspaceSymbolProvider`, and real `MatlabSymbolCatalog`
 * while replacing MATLAB/indexing environment boundaries with deterministic fixtures.
 */

import * as fs from 'fs'
import {
    createConnection,
    InitializeParams,
    InitializeResult,
    ProposedFeatures,
    ResponseError,
    TextDocuments,
    TextDocumentSyncKind
} from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'

import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { IndexSingleResult } from '../../src/indexing/Indexer'
import { SymbolQueryParams, SymbolQueryResult } from '../../src/indexing/MatlabSymbolCatalog'
import WorkspaceIndexer from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { MATLAB_ANALYSIS_PROTOCOL_KEY, MatlabAnalysisProtocolSession } from '../../src/lifecycle/MatlabAnalysisProtocol'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import PathResolver from '../../src/providers/navigation/PathResolver'
import WorkspaceSymbolProvider from '../../src/providers/navigation/WorkspaceSymbolProvider'

export interface StdioFileSnapshotFixture {
    readonly codeInfo: CodeInfo
    readonly normalizedSourceText: string
    readonly rawByteSha256: string
}

export interface StdioHarnessFixture {
    readonly workspaceRootUri: string
    readonly indexWorkspace: boolean
    readonly file: {
        readonly uri: string
        readonly initial: StdioFileSnapshotFixture
        readonly current: StdioFileSnapshotFixture
    }
    readonly indexResults: ReadonlyArray<IndexSingleResult['status']>
    readonly defaultIndexResult: IndexSingleResult['status']
}

export interface StdioIndexRefreshRecord {
    readonly uri: string
    readonly status: IndexSingleResult['status']
}

export interface StdioQueryOutcomeRecord {
    readonly kind: 'result' | 'error'
    readonly outcome?: SymbolQueryResult['outcome']
    readonly errorCode?: number
    readonly message?: string
}

export interface StdioHarnessStats {
    queryRequestCount: number
    indexRefreshes: StdioIndexRefreshRecord[]
    outcomes: StdioQueryOutcomeRecord[]
    unexpectedWorkspaceBarrierCount: number
    unexpectedMatlabConnectionRequests: number
    unexpectedMatlabLaunchRequests: number
}

export interface StdioHarnessOptions {
    readonly fixturePath: string
    readonly statsPath: string
}

function createSettings (indexWorkspace: boolean): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false
    }
}

export function startQuerySymbolsStdioHarness (options: StdioHarnessOptions): void {
    // Reserve stdout exclusively for framed JSON-RPC messages.
    console.log = (...args: unknown[]): void => {
        console.error(...args)
    }

    const fixture = JSON.parse(fs.readFileSync(options.fixturePath, 'utf8')) as StdioHarnessFixture
    const stats: StdioHarnessStats = {
        queryRequestCount: 0,
        indexRefreshes: [],
        outcomes: [],
        unexpectedWorkspaceBarrierCount: 0,
        unexpectedMatlabConnectionRequests: 0,
        unexpectedMatlabLaunchRequests: 0
    }

    const writeStats = (): void => {
        fs.writeFileSync(options.statsPath, JSON.stringify(stats, null, 2), 'utf8')
    }
    writeStats()

    ConfigurationManager.getConfiguration = async (): Promise<Settings> => createSettings(fixture.indexWorkspace)

    const fileInfoIndex = new FileInfoIndex()
    fileInfoIndex.parseAndStoreCodeInfo(
        fixture.file.uri,
        fixture.file.initial.codeInfo,
        fixture.file.initial.normalizedSourceText,
        fixture.file.initial.rawByteSha256
    )

    const matlabLifecycleManager = {
        isMatlabConnected: () => true,
        getMatlabConnection: async () => {
            stats.unexpectedMatlabConnectionRequests += 1
            writeStats()
            throw new Error('Unexpected real MATLAB connection request in stdio harness.')
        },
        connectToMatlab: async () => {
            stats.unexpectedMatlabLaunchRequests += 1
            writeStats()
            throw new Error('Unexpected real MATLAB launch request in stdio harness.')
        }
    } as unknown as MatlabLifecycleManager

    const documentIndexer = {
        ensureAllOpenDocumentsIndexed: async () => true,
        ensureDocumentParsed: async () => true,
        awaitCloseReindexForUris: async () => {}
    } as unknown as DocumentIndexer

    let refreshCallIndex = 0
    const indexer = {
        ensureClosedFileIndexedFromDisk: async (uri: string): Promise<IndexSingleResult> => {
            const status = refreshCallIndex < fixture.indexResults.length
                ? fixture.indexResults[refreshCallIndex]
                : fixture.defaultIndexResult
            refreshCallIndex += 1

            if (status === 'ok') {
                fileInfoIndex.parseAndStoreCodeInfo(
                    fixture.file.uri,
                    fixture.file.current.codeInfo,
                    fixture.file.current.normalizedSourceText,
                    fixture.file.current.rawByteSha256
                )
            }

            stats.indexRefreshes.push({ uri, status })
            writeStats()
            return { status }
        }
    } as unknown as Indexer

    const idleWorkspaceState = {
        state: 'idle' as const,
        epoch: 0,
        mutationEpoch: 0,
        eligibleFileKeys: new Set<string>(),
        failedFiles: [] as string[],
        skippedFiles: [] as string[]
    }

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => {
            stats.unexpectedWorkspaceBarrierCount += 1
            writeStats()
            throw new Error('Unexpected full-workspace indexing barrier in targeted physical-file harness.')
        },
        awaitPendingMutations: async () => {},
        getState: () => idleWorkspaceState,
        getStatus: () => idleWorkspaceState,
        getMutationEpoch: () => 0,
        getWorkspaceFolderUris: () => [fixture.workspaceRootUri],
        getClassFolderErrorState: () => ({ status: 'ok' as const }),
        isUriEligibleForWorkspace: () => false
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        getPathEpoch: () => 1
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => 1
    } as unknown as PathResolver

    const provider = new WorkspaceSymbolProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        documentIndexer,
        indexer,
        workspaceIndexer,
        pathSynchronizer,
        pathResolver
    })

    const connection = createConnection(ProposedFeatures.all)
    const documents = new TextDocuments(TextDocument)
    documents.listen(connection)

    const analysisProtocol = new MatlabAnalysisProtocolSession()

    connection.onInitialize((params: InitializeParams): InitializeResult => {
        const acceptedProtocol = analysisProtocol.negotiateFromInitialize(params?.capabilities)
        const initResult: InitializeResult = {
            capabilities: {
                textDocumentSync: TextDocumentSyncKind.Incremental,
                hoverProvider: true,
                documentSymbolProvider: true,
                workspaceSymbolProvider: true,
                diagnosticProvider: {
                    interFileDependencies: false,
                    workspaceDiagnostics: false
                }
            }
        }
        if (acceptedProtocol != null) {
            initResult.capabilities.experimental = {
                [MATLAB_ANALYSIS_PROTOCOL_KEY]: acceptedProtocol
            }
        }
        return initResult
    })

    connection.onInitialized(() => {
        // Emit the readiness log notification already expected by MatlabLanguageServer._start_server().
        connection.console.log('MVM attach success (synthetic stdio harness peer)')
    })

    connection.onRequest('matlab/querySymbols', async (rawParams: SymbolQueryParams, cancellationToken): Promise<SymbolQueryResult> => {
        analysisProtocol.requireAccepted('matlab/querySymbols')
        stats.queryRequestCount += 1
        writeStats()
        try {
            const result = await provider.handleQuerySymbolsRequest(rawParams, documents, { cancellationToken })
            stats.outcomes.push({ kind: 'result', outcome: result.outcome })
            writeStats()
            return result
        } catch (err: unknown) {
            stats.outcomes.push({
                kind: 'error',
                errorCode: err instanceof ResponseError ? err.code : undefined,
                message: err instanceof Error ? err.message : String(err)
            })
            writeStats()
            throw err
        }
    })

    connection.onShutdown(() => {
        analysisProtocol.reset()
        writeStats()
    })

    connection.onExit(() => {
        process.exit(0)
    })

    connection.listen()
}
