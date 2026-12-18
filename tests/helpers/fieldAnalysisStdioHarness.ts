// Copyright 2026 The MathWorks, Inc.

/**
 * Test-only framed JSON-RPC stdio peer for paired cross-repository MATLAB field-analysis
 * (`matlab/fieldPathUsagesWithStatus` and `matlab/structShapeWithStatus`) attempt-budget
 * verification.
 *
 * Uses standard LSP stdio framing, real `MatlabAnalysisProtocolSession`, real
 * `FileInfoIndex`, real `FieldPathProvider`, and real `FieldPathEngine` while controlling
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

import FileInfoIndex from '../../src/indexing/FileInfoIndex'
import { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { Settings } from '../../src/lifecycle/ConfigurationManager'
import { MATLAB_ANALYSIS_PROTOCOL_KEY, MatlabAnalysisProtocolSession } from '../../src/lifecycle/MatlabAnalysisProtocol'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import {
    FieldPathPathSynchronizer,
    FieldPathReleaseEnvironmentProvider,
    FieldPathWorkspaceIndexer
} from '../../src/providers/navigation/FieldPathProvider'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import type { FieldPathUsagesWithStatusResult, StructShapeWithStatusResult } from '../../src/providers/navigation/FieldAnalysisResponseEncoder'
import {
    canonicalFileKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../src/utils/CanonicalUriUtils'
import {
    buildFunctionCodeInfo,
    computeSourceDigest,
    createTestFieldProvider,
    makeDefaultRenameEnvironmentInfo,
    makeFieldAnalysisSettings,
    makeResolvedPathResult
} from './fieldAnalysisTestSupport'

export interface FieldAnalysisScriptedRevision {
    readonly tag: string
    readonly source: string
}

export interface FieldAnalysisStdioFixture {
    readonly workspaceRootUri: string
    readonly indexWorkspace: boolean
    readonly discoveryError?: string
    readonly releaseAvailable?: boolean
    readonly consumer: {
        readonly uri: string
        readonly source: string
        readonly replacementOnResolve?: string
    }
    readonly helper: {
        readonly symbolName: string
        readonly uri: string
        readonly initial: FieldAnalysisScriptedRevision
        readonly revisionsOnResolve: readonly FieldAnalysisScriptedRevision[]
        readonly continuousInvalidation: boolean
        readonly skippedSizeLimit?: boolean
    }
}

export interface CommittedSourceChangeRecord {
    readonly pass: number
    readonly revisionTag: string
    readonly uri: string
    readonly rawByteSha256: string
}

export interface FieldAnalysisOutcomeRecord {
    readonly method: string
    readonly kind: 'result' | 'error'
    readonly outcome?: 'analyzed' | 'unsupported'
    readonly errorCode?: number
    readonly message?: string
}

export interface FieldAnalysisStdioStats {
    rpcCounts: Record<string, number>
    totalCustomRpcCount: number
    didOpenUris: string[]
    preparationPasses: number
    pathReadyPasses: number
    committedSourceChanges: CommittedSourceChangeRecord[]
    outcomes: FieldAnalysisOutcomeRecord[]
}

export interface FieldAnalysisStdioHarnessOptions {
    readonly fixturePath: string
    readonly statsPath: string
}

function makeContinuousRevisionSource (sequence: number): FieldAnalysisScriptedRevision {
    const source = [
        'function cfg = makeConfig()',
        'cfg = struct();',
        `cfg.continuousField${sequence} = ${sequence};`,
        `cfg.value = ${100 + sequence};`,
        'end',
        ''
    ].join('\n')
    return {
        tag: `continuous_${sequence}`,
        source
    }
}

export function startFieldAnalysisStdioHarness (options: FieldAnalysisStdioHarnessOptions): void {
    // Reserve stdout exclusively for framed JSON-RPC messages.
    console.log = (...args: unknown[]): void => {
        console.error(...args)
    }

    const fixture = JSON.parse(fs.readFileSync(options.fixturePath, 'utf8')) as FieldAnalysisStdioFixture
    const stats: FieldAnalysisStdioStats = {
        rpcCounts: {
            'matlab/fieldPathUsagesWithStatus': 0,
            'matlab/structShapeWithStatus': 0
        },
        totalCustomRpcCount: 0,
        didOpenUris: [],
        preparationPasses: 0,
        pathReadyPasses: 0,
        committedSourceChanges: [],
        outcomes: []
    }

    const writeStats = (): void => {
        fs.writeFileSync(options.statsPath, JSON.stringify(stats, null, 2), 'utf8')
    }
    writeStats()

    ConfigurationManager.getConfiguration = async (): Promise<Settings> =>
        makeFieldAnalysisSettings({ indexWorkspace: fixture.indexWorkspace })

    const fileInfoIndex = new FileInfoIndex()
    const eligibleFileKeys = new Set<string>()

    const consumerUri = toCanonicalFileUri(fixture.consumer.uri)
    const helperUri = toCanonicalFileUri(fixture.helper.uri)
    const consumerFsPath = tryGetNormalizedFsPath(consumerUri)
    if (consumerFsPath == null) throw new Error('Consumer must be a local file')
    const helperFsPath = tryGetNormalizedFsPath(helperUri)
    if (helperFsPath == null) {
        throw new Error(`Helper URI must resolve to a local filesystem path: ${helperUri}`)
    }

    const commitClosedSource = (uri: string, source: string): string => {
        const digest = computeSourceDigest(source)
        const token = fileInfoIndex.invalidateForDiskMutation(uri)
        if (token == null) {
            throw new Error(`Could not acquire closed write token for ${uri}`)
        }
        const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
        const ci = buildFunctionCodeInfo(text)
        const committed = fileInfoIndex.commitCodeInfo(uri, ci, token, text, digest)
        if (committed == null) {
            throw new Error(`Failed to commit closed source for ${uri}`)
        }
        return digest
    }

    // Seed initial closed-file index entries for consumer and helper.
    commitClosedSource(consumerUri, fs.readFileSync(consumerFsPath, 'utf8'))
    commitClosedSource(helperUri, fs.readFileSync(helperFsPath, 'utf8'))
    if (fixture.helper.skippedSizeLimit === true) {
        fileInfoIndex.markFileSkipped(helperUri, 'Scripted size limit')
    }
    eligibleFileKeys.add(canonicalFileKey(consumerUri))
    eligibleFileKeys.add(canonicalFileKey(helperUri))

    const workspaceRootUri = toCanonicalFileUri(fixture.workspaceRootUri)
    const wsState: WorkspaceIndexState = {
        state: fixture.discoveryError == null ? 'complete' : 'partial',
        error: fixture.discoveryError,
        epoch: 1,
        mutationEpoch: 1,
        eligibleFileKeys,
        failedFiles: [],
        skippedFiles: fixture.helper.skippedSizeLimit === true ? [helperUri] : []
    }

    const matlabLifecycleManager = {
        getMatlabConnection: async () => ({} as MatlabConnection)
    }

    const workspaceIndexer: FieldPathWorkspaceIndexer = {
        ensureWorkspaceIndexed: async () => wsState,
        getState: () => wsState,
        getStatus: () => wsState,
        getMutationEpoch: () => wsState.mutationEpoch ?? 1,
        getWorkspaceFolderUris: () => [workspaceRootUri],
        isUriEligibleForWorkspace: () => true
    }

    const documentIndexer = {
        ensureAllOpenDocumentsIndexed: async (docs: readonly TextDocument[]) => {
            stats.preparationPasses += 1
            for (const doc of docs) {
                const docUri = toCanonicalFileUri(doc.uri)
                const docKey = canonicalFileKey(docUri)
                const existing = fileInfoIndex.getEntryByCanonicalKey(docKey)
                if (existing?.lifecycleState !== 'open' || existing.indexedOpenVersion !== doc.version) {
                    const text = doc.getText()
                    const token = fileInfoIndex.markDocumentChanged(docUri, doc.version)
                    const ci = buildFunctionCodeInfo(text)
                    fileInfoIndex.commitCodeInfo(docUri, ci, token, text, computeSourceDigest(text))
                }
                eligibleFileKeys.add(docKey)
            }
            writeStats()
            return true
        }
    }

    const pathSynchronizer: FieldPathPathSynchronizer = {
        ensurePathReady: async () => {
            stats.pathReadyPasses += 1
            writeStats()
            return 1
        },
        getPathEpoch: () => 1
    }

    let scheduledRevisionCursor = 0
    let continuousRevisionSeq = 0
    const consumedPasses = new Set<number>()
    const resolvedHelperResult: PathResolutionResult = makeResolvedPathResult(helperUri)

    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePathDetailed: async (name: string): Promise<PathResolutionResult> => {
            if (name !== fixture.helper.symbolName) {
                return { status: 'not_found' }
            }

            // Consume at most one scripted revision per preparation pass so repeated
            // resolver lookups within the same analysis pass never double-consume.
            const currentPass = stats.preparationPasses
            if (!consumedPasses.has(currentPass)) {
                consumedPasses.add(currentPass)
                const replacement = fixture.consumer.replacementOnResolve
                if (currentPass === 1 && replacement != null) {
                    fs.writeFileSync(consumerFsPath, replacement, 'utf8')
                    stats.committedSourceChanges.push({
                        pass: currentPass,
                        revisionTag: 'target',
                        uri: consumerUri,
                        rawByteSha256: commitClosedSource(consumerUri, replacement)
                    })
                    writeStats()
                }
                let nextRevision: FieldAnalysisScriptedRevision | undefined
                if (scheduledRevisionCursor < fixture.helper.revisionsOnResolve.length) {
                    nextRevision = fixture.helper.revisionsOnResolve[scheduledRevisionCursor]
                    scheduledRevisionCursor += 1
                } else if (fixture.helper.continuousInvalidation) {
                    continuousRevisionSeq += 1
                    nextRevision = makeContinuousRevisionSource(continuousRevisionSeq)
                }

                if (nextRevision != null) {
                    fs.writeFileSync(helperFsPath, nextRevision.source, 'utf8')
                    const digest = commitClosedSource(helperUri, nextRevision.source)
                    stats.committedSourceChanges.push({
                        pass: currentPass,
                        revisionTag: nextRevision.tag,
                        uri: helperUri,
                        rawByteSha256: digest
                    })
                    writeStats()
                }
            }

            return resolvedHelperResult
        }
    } as unknown as PathResolver

    const renameEnvProvider: FieldPathReleaseEnvironmentProvider = {
        getEnvironmentInfo: async () => fixture.releaseAvailable === false ? null : makeDefaultRenameEnvironmentInfo()
    }

    const provider = createTestFieldProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        renameEnvProvider
    }, documentIndexer)

    const connection = createConnection(ProposedFeatures.all)
    const documents = new TextDocuments(TextDocument)
    documents.onDidOpen(({ document }) => {
        stats.didOpenUris.push(document.uri)
        const text = document.getText()
        const token = fileInfoIndex.markDocumentOpen(document.uri, document.version)
        fileInfoIndex.commitCodeInfo(document.uri, buildFunctionCodeInfo(text), token, text, computeSourceDigest(text))
        writeStats()
    })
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
        connection.console.log('MVM attach success (synthetic field-analysis stdio harness peer)')
    })

    connection.onRequest(
        'matlab/fieldPathUsagesWithStatus',
        async (rawParams: unknown): Promise<FieldPathUsagesWithStatusResult> => {
            const method = 'matlab/fieldPathUsagesWithStatus'
            analysisProtocol.requireAccepted(method)
            stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
            stats.totalCustomRpcCount += 1
            writeStats()
            try {
                const result = await provider.handleFieldPathUsagesWithStatusRequest(rawParams, documents)
                stats.outcomes.push({ method, kind: 'result', outcome: result.outcome })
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
        }
    )

    connection.onRequest(
        'matlab/structShapeWithStatus',
        async (rawParams: unknown): Promise<StructShapeWithStatusResult> => {
            const method = 'matlab/structShapeWithStatus'
            analysisProtocol.requireAccepted(method)
            stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
            stats.totalCustomRpcCount += 1
            writeStats()
            try {
                const result = await provider.handleStructShapeWithStatusRequest(rawParams, documents)
                stats.outcomes.push({ method, kind: 'result', outcome: result.outcome })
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
        }
    )

    connection.onShutdown(() => {
        analysisProtocol.reset()
        writeStats()
    })

    connection.onExit(() => {
        process.exit(0)
    })

    connection.listen()
}
