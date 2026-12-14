// Copyright 2026 The MathWorks, Inc.

/**
 * Test-only framed JSON-RPC stdio peer for paired cross-repository MATLAB navigation v6
 * (`matlab/definitionWithStatus` and `matlab/referencesWithStatus`) verification.
 *
 * Uses standard LSP stdio framing, real `MatlabAnalysisProtocolSession`, real
 * `FileInfoIndex`, real `NavigationSupportProvider`, real `DefinitionProvider`,
 * real `MatlabNavigationSession`, and real `CrossFileReferenceEngine` while controlling
 * MATLAB availability, indexing, and path-resolution boundaries deterministically.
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
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { MATLAB_ANALYSIS_PROTOCOL_KEY, MatlabAnalysisProtocolSession } from '../../src/lifecycle/MatlabAnalysisProtocol'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import NavigationSupportProvider from '../../src/providers/navigation/NavigationSupportProvider'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../src/refactoring/MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../src/utils/CanonicalUriUtils'
import {
    buildNavigationCodeInfo,
    commitNavigationFixtureSource
} from './navigationAnalysisTestSupport'

export interface NavigationStdioFileSpec {
    readonly uri: string
    readonly source: string
    readonly pkg?: string
    readonly classDefFolder?: string
    readonly isExternalClassMethod?: boolean
    readonly codeInfo?: CodeInfo
    readonly lifecycleState: 'open' | 'closed'
    readonly openVersion?: number
    /** When true, file exists on disk only until lazily indexed during a request. */
    readonly lazyOnly?: boolean
    /** When set, marks this file failed in FileInfoIndex with this error message. */
    readonly markFailed?: string
    readonly includeInEligible?: boolean
}

export type NavigationScriptedMutation =
    | {
        readonly trigger: 'resolvePath' | 'indexFile'
        readonly onCall: number
        readonly kind: 'disk_file'
        readonly uri: string
        readonly source: string
        readonly pkg?: string
        readonly classDefFolder?: string
        readonly isExternalClassMethod?: boolean
    }
    | {
        readonly trigger: 'resolvePath' | 'indexFile'
        readonly onCall: number
        readonly kind: 'bound_input_disk'
        readonly uri: string
        readonly source: string
    }
    | {
        readonly trigger: 'resolvePath' | 'indexFile'
        readonly onCall: number
        readonly kind: 'session_change'
    }
    | {
        readonly trigger: 'resolvePath' | 'indexFile'
        readonly onCall: number
        readonly kind: 'path_epoch'
    }
    | {
        readonly trigger: 'resolvePath' | 'indexFile'
        readonly onCall: number
        readonly kind: 'path_error'
        readonly message: string
    }

export interface NavigationStdioFixture {
    readonly workspaceRootUri: string
    readonly indexWorkspace: boolean
    readonly matlabAvailable?: boolean
    readonly files: readonly NavigationStdioFileSpec[]
    readonly pathMap?: Readonly<Record<string, string>>
    readonly mutations?: readonly NavigationScriptedMutation[]
    readonly envInfo?: RenameEnvironmentInfo | null
}

export interface NavigationStdioOutcomeRecord {
    readonly method: string
    readonly kind: 'result' | 'error'
    readonly status?: string
    readonly errorCode?: number
    readonly message?: string
}

export interface NavigationStdioStats {
    rpcCounts: Record<string, number>
    totalCustomRpcCount: number
    resolvePathCalls: number
    lazyIndexedUris: string[]
    mutationsApplied: string[]
    outcomes: NavigationStdioOutcomeRecord[]
}

export interface NavigationStdioHarnessOptions {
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

export function startNavigationStdioHarness (options: NavigationStdioHarnessOptions): void {
    // Reserve stdout exclusively for framed JSON-RPC messages.
    console.log = (...args: unknown[]): void => {
        console.error(...args)
    }

    const fixture = JSON.parse(fs.readFileSync(options.fixturePath, 'utf8')) as NavigationStdioFixture
    const stats: NavigationStdioStats = {
        rpcCounts: {},
        totalCustomRpcCount: 0,
        resolvePathCalls: 0,
        lazyIndexedUris: [],
        mutationsApplied: [],
        outcomes: []
    }

    const writeStats = (): void => {
        fs.writeFileSync(options.statsPath, JSON.stringify(stats, null, 2), 'utf8')
    }
    writeStats()

    ConfigurationManager.getConfiguration = async (): Promise<Settings> => createSettings(fixture.indexWorkspace)

    const fileInfoIndex = new FileInfoIndex()
    const eligibleFileKeys = new Set<string>()
    const fileSpecsByKey = new Map<string, NavigationStdioFileSpec>()

    const buildCodeInfoForSpec = (spec: {
        source: string
        pkg?: string
        classDefFolder?: string
        isExternalClassMethod?: boolean
        codeInfo?: CodeInfo
    }): CodeInfo => {
        return spec.codeInfo ?? buildNavigationCodeInfo(spec.source, {
            pkg: spec.pkg,
            classDefFolder: spec.classDefFolder,
            isExternalClassMethod: spec.isExternalClassMethod
        })
    }

    // Seed initial files (closed or open) through normal commit methods
    for (const fileSpec of fixture.files) {
        const canonicalUri = toCanonicalFileUri(fileSpec.uri)
        const key = canonicalFileKey(canonicalUri)
        fileSpecsByKey.set(key, { ...fileSpec, uri: canonicalUri })
        if (fileSpec.markFailed != null) {
            fileInfoIndex.markFileFailed(canonicalUri, fileSpec.markFailed)
            if (fileSpec.includeInEligible !== false) {
                eligibleFileKeys.add(key)
            }
        } else if (!fileSpec.lazyOnly) {
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: canonicalUri,
                rawSource: fileSpec.source,
                codeInfo: buildCodeInfoForSpec(fileSpec),
                lifecycleState: fileSpec.lifecycleState,
                openVersion: fileSpec.openVersion
            })
            if (fileSpec.includeInEligible !== false) {
                eligibleFileKeys.add(key)
            }
        }
    }

    const workspaceRootUri = toCanonicalFileUri(fixture.workspaceRootUri)
    let pathEpoch = 1
    let resolverCacheEpoch = 1
    let sessionRevSeq = 1
    let workspaceMutationEpoch = 1

    const wsState: WorkspaceIndexState = {
        state: fixture.indexWorkspace ? 'complete' : 'idle',
        epoch: 1,
        mutationEpoch: workspaceMutationEpoch,
        eligibleFileKeys,
        failedFiles: [],
        skippedFiles: []
    }

    const matlabLifecycleManager = {
        isMatlabConnected: () => fixture.matlabAvailable !== false,
        hasEstablishedMatlabSession: () => fixture.matlabAvailable !== false,
        getEstablishedSessionRevision: () => fixture.matlabAvailable !== false ? `${sessionRevSeq}:1` : null,
        getMatlabConnection: async () => fixture.matlabAvailable !== false ? ({} as MatlabConnection) : null
    } as unknown as MatlabLifecycleManager

    const applyMatchingMutations = (trigger: 'resolvePath' | 'indexFile', callNum: number): PathResolutionResult | null => {
        const mutations = fixture.mutations ?? []
        for (const mut of mutations) {
            if (mut.trigger !== trigger || mut.onCall !== callNum) {
                continue
            }
            stats.mutationsApplied.push(`${trigger}#${callNum}:${mut.kind}`)
            if (mut.kind === 'disk_file') {
                const uri = toCanonicalFileUri(mut.uri)
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath != null) {
                    fs.writeFileSync(fsPath, mut.source, 'utf8')
                }
                const prevSpec = fileSpecsByKey.get(canonicalFileKey(uri))
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri,
                    rawSource: mut.source,
                    codeInfo: buildCodeInfoForSpec({
                        source: mut.source,
                        pkg: mut.pkg ?? prevSpec?.pkg,
                        classDefFolder: mut.classDefFolder ?? prevSpec?.classDefFolder,
                        isExternalClassMethod: mut.isExternalClassMethod ?? prevSpec?.isExternalClassMethod
                    }),
                    lifecycleState: 'closed'
                })
                workspaceMutationEpoch += 1
            } else if (mut.kind === 'bound_input_disk') {
                const uri = toCanonicalFileUri(mut.uri)
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath != null) {
                    fs.writeFileSync(fsPath, mut.source, 'utf8')
                }
            } else if (mut.kind === 'session_change') {
                sessionRevSeq += 1
            } else if (mut.kind === 'path_epoch') {
                pathEpoch += 1
            } else if (mut.kind === 'path_error') {
                writeStats()
                return { status: 'error', message: mut.message }
            }
            writeStats()
        }
        return null
    }

    let indexFileCalls = 0
    const indexClosedFromDisk = async (uri: string): Promise<IndexSingleResult> => {
        indexFileCalls += 1
        applyMatchingMutations('indexFile', indexFileCalls)
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        const fsPath = tryGetNormalizedFsPath(canonicalUri)
        if (fsPath == null || !fs.existsSync(fsPath)) {
            return { status: 'error' }
        }
        const prevSpec = fileSpecsByKey.get(key)
        if (prevSpec?.markFailed != null) {
            fileInfoIndex.markFileFailed(canonicalUri, prevSpec.markFailed)
            return { status: 'error' }
        }
        const rawBytes = fs.readFileSync(fsPath)
        const rawText = rawBytes.toString('utf8')
        commitNavigationFixtureSource(fileInfoIndex, {
            uri: canonicalUri,
            rawSource: rawBytes,
            codeInfo: buildCodeInfoForSpec({
                source: rawText,
                pkg: prevSpec?.pkg,
                classDefFolder: prevSpec?.classDefFolder,
                isExternalClassMethod: prevSpec?.isExternalClassMethod
            }),
            lifecycleState: 'closed'
        })
        stats.lazyIndexedUris.push(canonicalUri)
        writeStats()
        return { status: 'ok' }
    }

    const indexer = {
        ensureClosedFileIndexedFromDisk: indexClosedFromDisk,
        indexFileFromDisk: indexClosedFromDisk,
        indexFile: async (uri: string) => {
            await indexClosedFromDisk(uri)
        },
        indexFolders: async () => ({
            status: 'complete' as const,
            indexedFiles: [],
            failedFiles: [],
            skippedFiles: [],
            discoveredFileKeys: new Set<string>(),
            discoveryErrors: []
        })
    } as unknown as Indexer

    const documentIndexer = {
        ensureDocumentParsed: async (doc: TextDocument) => {
            const canonicalUri = toCanonicalFileUri(doc.uri)
            const key = canonicalFileKey(canonicalUri)
            const existing = fileInfoIndex.getEntryByCanonicalKey(key)
            if (existing?.lifecycleState !== 'open' || existing.indexedOpenVersion !== doc.version) {
                const prevSpec = fileSpecsByKey.get(key)
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri: canonicalUri,
                    rawSource: doc.getText(),
                    codeInfo: buildCodeInfoForSpec({
                        source: doc.getText(),
                        pkg: prevSpec?.pkg,
                        classDefFolder: prevSpec?.classDefFolder,
                        isExternalClassMethod: prevSpec?.isExternalClassMethod
                    }),
                    lifecycleState: 'open',
                    openVersion: doc.version
                })
            }
            return true
        },
        ensureDocumentIndexIsUpdated: async (doc: TextDocument) => {
            return await documentIndexer.ensureDocumentParsed(doc)
        },
        ensureAllOpenDocumentsParsed: async (docs: readonly TextDocument[]) => {
            for (const doc of docs) {
                await documentIndexer.ensureDocumentParsed(doc)
            }
            return true
        },
        ensureAllOpenDocumentsIndexed: async (docs: readonly TextDocument[]) => {
            for (const doc of docs) {
                await documentIndexer.ensureDocumentParsed(doc)
            }
            return true
        },
        handleDocumentOpened: (doc: TextDocument) => {
            const canonicalUri = toCanonicalFileUri(doc.uri)
            const key = canonicalFileKey(canonicalUri)
            const prevSpec = fileSpecsByKey.get(key)
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: canonicalUri,
                rawSource: doc.getText(),
                codeInfo: buildCodeInfoForSpec({
                    source: doc.getText(),
                    pkg: prevSpec?.pkg,
                    classDefFolder: prevSpec?.classDefFolder,
                    isExternalClassMethod: prevSpec?.isExternalClassMethod
                }),
                lifecycleState: 'open',
                openVersion: doc.version
            })
        },
        handleDocumentChanged: (doc: TextDocument) => {
            const canonicalUri = toCanonicalFileUri(doc.uri)
            const key = canonicalFileKey(canonicalUri)
            const prevSpec = fileSpecsByKey.get(key)
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: canonicalUri,
                rawSource: doc.getText(),
                codeInfo: buildCodeInfoForSpec({
                    source: doc.getText(),
                    pkg: prevSpec?.pkg,
                    classDefFolder: prevSpec?.classDefFolder,
                    isExternalClassMethod: prevSpec?.isExternalClassMethod
                }),
                lifecycleState: 'open',
                openVersion: doc.version
            })
        },
        handleDocumentClosed: async (uri: string) => {
            const canonicalUri = toCanonicalFileUri(uri)
            fileInfoIndex.markDocumentClosed(canonicalUri)
            return await indexClosedFromDisk(canonicalUri)
        }
    } as unknown as DocumentIndexer

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => ({
            ...wsState,
            mutationEpoch: workspaceMutationEpoch
        }),
        awaitPendingMutations: async () => {},
        indexClassFolderSiblings: async () => {},
        getState: () => ({
            ...wsState,
            mutationEpoch: workspaceMutationEpoch
        }),
        getMutationEpoch: () => workspaceMutationEpoch,
        getWorkspaceFolderUris: () => [workspaceRootUri],
        isUriEligibleForWorkspace: () => true
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        ensurePathReady: async () => pathEpoch,
        getPathEpoch: () => pathEpoch
    } as unknown as PathSynchronizer

    const pathMap = fixture.pathMap ?? {}
    const pathResolver = {
        getCacheEpoch: () => resolverCacheEpoch,
        invalidateCache: () => {
            resolverCacheEpoch += 1
        },
        resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
            stats.resolvePathCalls += 1
            writeStats()
            const mutOverride = applyMatchingMutations('resolvePath', stats.resolvePathCalls)
            if (mutOverride != null) {
                return mutOverride
            }
            const mapped = pathMap[expr]
            if (mapped == null) {
                return { status: 'not_found' }
            }
            const uri = toCanonicalFileUri(mapped)
            const fsPath = tryGetNormalizedFsPath(uri)
            if (fsPath == null) {
                return { status: 'not_found' }
            }
            return {
                status: 'resolved',
                uri,
                canonicalKey: canonicalFileKey(uri),
                fsPath
            }
        }
    } as unknown as PathResolver

    const defaultEnvInfo: RenameEnvironmentInfo = {
        namelengthmax: 63,
        keywords: new Set(['if', 'end', 'function']),
        matlabRelease: 'R2026b',
        isR2019bOrLater: true,
        isR2026aOrLater: true
    }
    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => fixture.envInfo !== undefined ? fixture.envInfo : defaultEnvInfo,
        probeSymbolCollisions: async () => []
    }

    const provider = new NavigationSupportProvider(
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        undefined,
        renameEnvProvider
    )

    const connection = createConnection(ProposedFeatures.all)
    const documents = new TextDocuments(TextDocument)
    documents.onDidOpen(params => {
        documentIndexer.handleDocumentOpened(params.document)
    })
    documents.onDidChangeContent(params => {
        documentIndexer.handleDocumentChanged(params.document, true)
    })
    documents.onDidClose(params => {
        void documentIndexer.handleDocumentClosed(params.document.uri)
    })
    documents.listen(connection)

    const analysisProtocol = new MatlabAnalysisProtocolSession()

    connection.onInitialize((params: InitializeParams): InitializeResult => {
        const acceptedProtocol = analysisProtocol.negotiateFromInitialize(params?.capabilities)
        const initResult: InitializeResult = {
            capabilities: {
                textDocumentSync: TextDocumentSyncKind.Incremental,
                definitionProvider: true,
                referencesProvider: true,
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
        connection.console.log('MVM attach success (synthetic navigation v6 stdio harness peer)')
    })

    connection.onRequest('matlab/definitionWithStatus', async (rawParams: unknown) => {
        const method = 'matlab/definitionWithStatus'
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
        try {
            const result = await provider.handleDefinitionWithStatusRequest(rawParams, documents)
            stats.outcomes.push({ method, kind: 'result', status: result.status })
            writeStats()
            return result
        } catch (err: unknown) {
            stats.outcomes.push({
                method,
                kind: 'error',
                errorCode: err instanceof ResponseError ? err.code : undefined,
                message: err instanceof Error ? err.message : String(err)
            })
            writeStats()
            throw err
        }
    })

    connection.onRequest('matlab/referencesWithStatus', async (rawParams: unknown) => {
        const method = 'matlab/referencesWithStatus'
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
        try {
            const result = await provider.handleReferencesWithStatusRequest(rawParams as any, documents)
            stats.outcomes.push({ method, kind: 'result', status: result.status })
            writeStats()
            return result
        } catch (err: unknown) {
            stats.outcomes.push({
                method,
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
