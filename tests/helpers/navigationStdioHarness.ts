// Copyright 2026 The MathWorks, Inc.

/**
 * Test-only framed JSON-RPC stdio peer for paired cross-repository MATLAB navigation and mutation planning
 * (`matlab/definitionWithStatus`, `matlab/referencesWithStatus`, `matlab/resolveImplementations`,
 * `matlab/resolveOutgoingCalls`, `matlab/planMutation`, `matlab/validatePlanFreshness`
 * and `matlab/syncAfterWorkspaceMutation`) verification.
 *
 * Uses standard LSP stdio framing, real `MatlabAnalysisProtocolSession`, real
 * `FileInfoIndex`, real `NavigationSupportProvider`, real `DefinitionProvider`,
 * real `ImplementationProvider`, real `MatlabNavigationSession`, and real
 * `CrossFileReferenceEngine` while controlling MATLAB availability, indexing,
 * external metadata, and path-resolution boundaries deterministically.
 */

import * as fs from 'fs'
import * as nodePath from 'path'
import {
    createConnection,
    Diagnostic,
    DidChangeWatchedFilesParams,
    InitializeParams,
    InitializeResult,
    ProposedFeatures,
    ResponseError,
    TextDocuments,
    TextDocumentSyncKind
} from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'

import {
    ExternalClassMetadataProvider,
    ExternalClassMetadataResult
} from '../../src/indexing/ClassHierarchyIndex'
import ClientConnection from '../../src/ClientConnection'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import SafeDeleteProvider from '../../src/providers/refactoring/SafeDeleteProvider'
import RenameSymbolProvider from '../../src/providers/rename/RenameSymbolProvider'
import MutationPlanManager, { SyncAfterWorkspaceMutationParams, ValidatePlanFreshnessParams } from '../../src/refactoring/MutationPlanManager'
import MutationPlanningSession from '../../src/refactoring/MutationPlanningSession'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { IndexSingleResult } from '../../src/indexing/Indexer'
import { PackagedCodeMentions } from '../../src/indexing/PackagedCode'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import WorkspaceIgnoreMatcher from '../../src/utils/WorkspaceIgnoreMatcher'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { encodeReferenceRuns } from '../../src/providers/navigation/ReferenceRuns'
import { MatlabAnalysisProtocolSession } from '../../src/lifecycle/MatlabAnalysisProtocol'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import ImplementationProvider from '../../src/providers/navigation/ImplementationProvider'
import NavigationSupportProvider from '../../src/providers/navigation/NavigationSupportProvider'
import TestImpactProvider from '../../src/providers/navigation/TestImpactProvider'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../src/refactoring/MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    isPathWithinFolder,
    normalizeFileSystemPath,
    prepareCanonicalFolderKey,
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
    readonly rawBytesBase64?: string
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
    readonly markSkipped?: string
    readonly includeInEligible?: boolean
    readonly diagnostics?: readonly Diagnostic[]
    /** Reports returned on successive pulls of this URI; the last report repeats. */
    readonly diagnosticReports?: readonly (readonly Diagnostic[])[]
}

export type NavigationMutationTrigger = 'ensurePathReady' | 'resolvePath' | 'indexFile' | 'getMetadata' | 'planMutation' | 'validatePlanFreshness' | 'resolveTestImpact'

export type NavigationScriptedMutation = { readonly onRequest?: number } & NavigationMutation

type NavigationMutation =
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'disk_file'
        readonly uri: string
        readonly source: string
        readonly pkg?: string
        readonly classDefFolder?: string
        readonly isExternalClassMethod?: boolean
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'open_document'
        readonly uri: string
        readonly source: string
        readonly version: number
        readonly pkg?: string
        readonly classDefFolder?: string
        readonly isExternalClassMethod?: boolean
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'bound_input_disk'
        readonly uri: string
        readonly source: string
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'workspace_mutation_epoch'
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'session_change'
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'path_epoch'
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'resolver_cache_epoch'
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'working_directory'
        readonly workingDirectory: string | null
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'lifecycle_open'
        readonly uri: string
        readonly source: string
        readonly version: number
        readonly pkg?: string
        readonly classDefFolder?: string
        readonly isExternalClassMethod?: boolean
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'lifecycle_close'
        readonly uri: string
        readonly source: string
        readonly pkg?: string
        readonly classDefFolder?: string
        readonly isExternalClassMethod?: boolean
    }
    | {
        readonly trigger: NavigationMutationTrigger
        readonly onCall: number
        readonly kind: 'path_error'
        readonly message: string
    }

export interface NavigationStdioRenameProbeSpec {
    readonly entries?: readonly string[]
    readonly isBuiltin?: boolean
    readonly hasLoadedSimulinkModel?: boolean
    readonly existCode?: number
    readonly error?: string
}

export interface NavigationStdioFixture {
    readonly recordStats?: boolean
    readonly workspaceRootUri: string
    readonly workspaceFolderUris?: readonly string[]
    readonly indexWorkspace: boolean
    readonly matlabAvailable?: boolean
    readonly workingDirectory?: string | null
    readonly builtins?: readonly string[]
    /** Rename probe overrides keyed by `candidate` or `candidate|normalizedContextDir`. */
    readonly renameProbes?: Readonly<Record<string, NavigationStdioRenameProbeSpec>>
    readonly files: readonly NavigationStdioFileSpec[]
    readonly pathMap?: Readonly<Record<string, string>>
    readonly externalMetadata?: Readonly<Record<string, ExternalClassMetadataResult>>
    readonly mutations?: readonly NavigationScriptedMutation[]
    readonly syncFailedUris?: readonly string[]
    readonly envInfo?: RenameEnvironmentInfo | null
    readonly ignoredPaths?: readonly string[]
    readonly ignoredPathsBaseUri?: string
}

export interface NavigationStdioOutcomeRecord {
    readonly method: string
    readonly kind: 'result' | 'error'
    readonly status?: string
    readonly outcome?: 'analyzed' | 'unsupported'
    readonly errorCode?: number
    readonly message?: string
}

export interface NavigationStdioStats {
    rpcCounts: Record<string, number>
    totalCustomRpcCount: number
    resolvePathCalls: number
    externalMetadataCalls: number
    implementationAttempts: number
    outgoingAttempts: number
    testImpactAttempts: number
    planningAttempts: number[]
    didOpenUris: string[]
    lazyIndexedUris: string[]
    mutationsApplied: string[]
    outcomes: NavigationStdioOutcomeRecord[]
    outgoingResults: unknown[]
    diagnosticPullUris: string[]
    watchedFileBatches: Array<Array<{ uri: string, type: number }>>
    syncMutationUris: string[][]
    syncEligibleFileKeys: string[][]
    syncClassContributions: Array<Record<string, string[]>>
}

export interface NavigationStdioHarnessOptions {
    readonly fixturePath: string
    readonly statsPath: string
}

function createSettings (fixture: NavigationStdioFixture): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: fixture.indexWorkspace,
        ignoredPaths: [...(fixture.ignoredPaths ?? [])],
        ...(fixture.ignoredPathsBaseUri != null ? { ignoredPathsBaseUri: fixture.ignoredPathsBaseUri } : {}),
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
        externalMetadataCalls: 0,
        implementationAttempts: 0,
        outgoingAttempts: 0,
        testImpactAttempts: 0,
        planningAttempts: [],
        didOpenUris: [],
        lazyIndexedUris: [],
        mutationsApplied: [],
        outcomes: [],
        outgoingResults: [],
        diagnosticPullUris: [],
        watchedFileBatches: [],
        syncMutationUris: [],
        syncEligibleFileKeys: [],
        syncClassContributions: []
    }

    const writeStats = (): void => {
        if (fixture.recordStats === false) return
        fs.writeFileSync(options.statsPath, JSON.stringify(stats, null, 2), 'utf8')
    }
    writeStats()

    ConfigurationManager.getConfiguration = async (): Promise<Settings> => createSettings(fixture)

    const fileInfoIndex = new FileInfoIndex()
    const eligibleFileKeys = new Set<string>()
    const skippedFiles: string[] = []
    const fileSpecsByKey = new Map<string, NavigationStdioFileSpec>()
    const liveDocs = new Map<string, TextDocument>()

    const buildCodeInfoForSpec = (spec: {
        source: string
        pkg?: string
        classDefFolder?: string
        isExternalClassMethod?: boolean
        codeInfo?: CodeInfo
    }): CodeInfo => {
        return spec.codeInfo ?? buildNavigationCodeInfo(spec.source, {
            pkg: spec.pkg,
            classDefFolder: spec.classDefFolder != null ? toCanonicalFileUri(spec.classDefFolder) : undefined,
            isExternalClassMethod: spec.isExternalClassMethod,
            parseEventsBlocks: true,
            parseNestedFunctions: true
        })
    }

    // Seed initial files (closed or open) through normal commit methods
    for (const fileSpec of fixture.files) {
        const canonicalUri = toCanonicalFileUri(fileSpec.uri)
        const key = canonicalFileKey(canonicalUri)
        fileSpecsByKey.set(key, {
            ...fileSpec,
            uri: canonicalUri,
            classDefFolder: fileSpec.classDefFolder != null ? toCanonicalFileUri(fileSpec.classDefFolder) : undefined
        })
        if (fileSpec.lifecycleState === 'open') {
            liveDocs.set(key, TextDocument.create(canonicalUri, 'matlab', fileSpec.openVersion ?? 1, fileSpec.source))
        }
        if (fileSpec.markFailed != null) {
            fileInfoIndex.markFileFailed(canonicalUri, fileSpec.markFailed)
        } else if (fileSpec.markSkipped != null) {
            fileInfoIndex.markFileSkipped(canonicalUri, fileSpec.markSkipped)
            if (fileSpec.includeInEligible !== false) skippedFiles.push(canonicalUri)
        } else if (fileSpec.lazyOnly) {
            continue
        } else {
            const initialRawSource: string | Buffer = fileSpec.rawBytesBase64 != null
                ? Buffer.from(fileSpec.rawBytesBase64, 'base64')
                : fileSpec.source
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: canonicalUri,
                rawSource: initialRawSource,
                codeInfo: buildCodeInfoForSpec(fileSpec),
                lifecycleState: fileSpec.lifecycleState,
                openVersion: fileSpec.openVersion
            })
        }
        if (fileSpec.includeInEligible !== false) {
            eligibleFileKeys.add(key)
        }
    }

    const workspaceFolderUris = (
        fixture.workspaceFolderUris != null && fixture.workspaceFolderUris.length > 0
            ? fixture.workspaceFolderUris
            : [fixture.workspaceRootUri]
    ).map(u => toCanonicalFileUri(u))
    let pathEpoch = 1
    let resolverCacheEpoch = 1
    let sessionRevSeq = 1
    let workspaceMutationEpoch = 1
    let currentWorkingDirectory: string | null = fixture.workingDirectory !== undefined
        ? fixture.workingDirectory
        : (tryGetNormalizedFsPath(toCanonicalFileUri(fixture.workspaceRootUri)) ?? null)
    const builtinSet = new Set<string>(fixture.builtins ?? [])

    const wsState: WorkspaceIndexState = {
        state: !fixture.indexWorkspace ? 'idle' : skippedFiles.length > 0 ? 'partial' : 'complete',
        epoch: 1,
        mutationEpoch: workspaceMutationEpoch,
        eligibleFileKeys,
        failedFiles: [],
        skippedFiles
    }

    const matlabLifecycleManager = {
        isMatlabConnected: () => fixture.matlabAvailable !== false,
        hasEstablishedMatlabSession: () => fixture.matlabAvailable !== false,
        getEstablishedSessionRevision: () => fixture.matlabAvailable !== false ? `${sessionRevSeq}:1` : null,
        getMatlabConnection: async () => fixture.matlabAvailable !== false ? ({} as MatlabConnection) : null
    } as unknown as MatlabLifecycleManager

    const applyMatchingMutations = (trigger: NavigationMutationTrigger, callNum: number, request?: number): PathResolutionResult | null => {
        const mutations = fixture.mutations ?? []
        for (const mut of mutations) {
            if (mut.trigger !== trigger || mut.onCall !== callNum || mut.onRequest !== request) {
                continue
            }
            const name = request == null ? trigger : `${trigger}[${request}]`
            stats.mutationsApplied.push(`${name}#${callNum}:${mut.kind}`)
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
                eligibleFileKeys.add(canonicalFileKey(uri))
                workspaceMutationEpoch += 1
            } else if (mut.kind === 'open_document') {
                const uri = toCanonicalFileUri(mut.uri)
                const key = canonicalFileKey(uri)
                const prevSpec = fileSpecsByKey.get(key)
                liveDocs.set(key, TextDocument.create(uri, 'matlab', mut.version, mut.source))
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri,
                    rawSource: mut.source,
                    codeInfo: buildCodeInfoForSpec({
                        source: mut.source,
                        pkg: mut.pkg ?? prevSpec?.pkg,
                        classDefFolder: mut.classDefFolder ?? prevSpec?.classDefFolder,
                        isExternalClassMethod: mut.isExternalClassMethod ?? prevSpec?.isExternalClassMethod
                    }),
                    lifecycleState: 'open',
                    openVersion: mut.version
                })
                workspaceMutationEpoch += 1
            } else if (mut.kind === 'bound_input_disk') {
                const uri = toCanonicalFileUri(mut.uri)
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath != null) {
                    fs.writeFileSync(fsPath, mut.source, 'utf8')
                }
            } else if (mut.kind === 'workspace_mutation_epoch') {
                workspaceMutationEpoch += 1
            } else if (mut.kind === 'session_change') {
                sessionRevSeq += 1
            } else if (mut.kind === 'path_epoch') {
                pathEpoch += 1
            } else if (mut.kind === 'resolver_cache_epoch') {
                resolverCacheEpoch += 1
            } else if (mut.kind === 'working_directory') {
                currentWorkingDirectory = mut.workingDirectory
            } else if (mut.kind === 'lifecycle_open') {
                const uri = toCanonicalFileUri(mut.uri)
                const key = canonicalFileKey(uri)
                const prevSpec = fileSpecsByKey.get(key)
                liveDocs.set(key, TextDocument.create(uri, 'matlab', mut.version, mut.source))
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri,
                    rawSource: mut.source,
                    codeInfo: buildCodeInfoForSpec({
                        source: mut.source,
                        pkg: mut.pkg ?? prevSpec?.pkg,
                        classDefFolder: mut.classDefFolder ?? prevSpec?.classDefFolder,
                        isExternalClassMethod: mut.isExternalClassMethod ?? prevSpec?.isExternalClassMethod,
                        codeInfo: prevSpec?.source === mut.source ? prevSpec?.codeInfo : undefined
                    }),
                    lifecycleState: 'open',
                    openVersion: mut.version
                })
                workspaceMutationEpoch += 1
            } else if (mut.kind === 'lifecycle_close') {
                const uri = toCanonicalFileUri(mut.uri)
                const key = canonicalFileKey(uri)
                const prevSpec = fileSpecsByKey.get(key)
                liveDocs.delete(key)
                fileInfoIndex.markDocumentClosed(uri)
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath != null) {
                    fs.writeFileSync(fsPath, mut.source, 'utf8')
                }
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
        if (prevSpec?.markSkipped != null) {
            fileInfoIndex.markFileSkipped(canonicalUri, prevSpec.markSkipped)
            return { status: 'skippedSizeLimit', errorInfo: prevSpec.markSkipped }
        }
        const rawBytes = fs.readFileSync(fsPath)
        const rawText = rawBytes.toString('utf8')
        const parentFsPath = nodePath.dirname(fsPath)
        const inferredClassDefFolder = nodePath.basename(parentFsPath).startsWith('@')
            ? toCanonicalFileUri(parentFsPath)
            : undefined
        const classDefFolder = prevSpec?.classDefFolder ?? inferredClassDefFolder
        const reuseExplicitCodeInfo = prevSpec?.codeInfo != null && (
            prevSpec.rawBytesBase64 != null
                ? Buffer.from(prevSpec.rawBytesBase64, 'base64').equals(rawBytes)
                : prevSpec.source === rawText
        )
        commitNavigationFixtureSource(fileInfoIndex, {
            uri: canonicalUri,
            rawSource: rawBytes,
            codeInfo: buildCodeInfoForSpec({
                source: rawText,
                pkg: prevSpec?.pkg,
                classDefFolder,
                isExternalClassMethod: prevSpec?.isExternalClassMethod ??
                    (classDefFolder != null && !/^\s*classdef\b/m.test(rawText)),
                codeInfo: reuseExplicitCodeInfo ? prevSpec?.codeInfo : undefined
            }),
            lifecycleState: 'closed'
        })
        stats.lazyIndexedUris.push(canonicalUri)
        writeStats()
        return { status: 'ok' }
    }

    const indexer = {
        discoverMFiles: Indexer.prototype.discoverMFiles,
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
        awaitCloseReindexForUris: async () => {},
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
        syncChangedUrisFromDisk: async (uris: readonly string[]) => {
            const removeIndexedFolder = (uri: string): void => {
                for (const removedKey of fileInfoIndex.clearFolder(uri)) {
                    eligibleFileKeys.delete(removedKey)
                }
                eligibleFileKeys.delete(canonicalFileKey(uri))
            }
            for (const uri of uris) {
                const canonicalUri = toCanonicalFileUri(uri)
                const key = canonicalFileKey(canonicalUri)
                const fsPath = tryGetNormalizedFsPath(canonicalUri)
                if (fsPath == null || !fs.existsSync(fsPath)) {
                    removeIndexedFolder(canonicalUri)
                    continue
                }
                if (fs.statSync(fsPath).isDirectory()) {
                    removeIndexedFolder(canonicalUri)
                    const discovered = await indexer.discoverMFiles(
                        [canonicalUri],
                        new WorkspaceIgnoreMatcher({
                            ignoredPaths: fixture.ignoredPaths ?? [],
                            ignoredPathsBaseUri: fixture.ignoredPathsBaseUri,
                            workspaceFolderUris
                        })
                    )
                    if (discovered.errors.length > 0 || discovered.skippedSymlinks.length > 0) {
                        throw new Error(discovered.errors[0] ?? discovered.skippedSymlinks[0])
                    }
                    for (const file of discovered.files) {
                        await indexClosedFromDisk(file.uri)
                        eligibleFileKeys.add(file.canonicalKey)
                    }
                    continue
                }
                const folderKey = prepareCanonicalFolderKey(canonicalUri)
                for (const tracked of fileInfoIndex.getEntriesWithinFolder(folderKey, false)) {
                    eligibleFileKeys.delete(tracked.canonicalKey)
                    fileInfoIndex.deleteFile(tracked.uri)
                }
                await indexClosedFromDisk(canonicalUri)
                eligibleFileKeys.add(key)
            }
            workspaceMutationEpoch += 1
            if (fixture.syncFailedUris != null && fixture.syncFailedUris.length > 0) {
                wsState.state = 'partial'
                wsState.failedFiles = [...fixture.syncFailedUris]
            }
        },
        indexClassFolderSiblings: async (classFolderUri: string) => {
            const canonicalFolder = toCanonicalFileUri(classFolderUri)
            for (const [key, spec] of fileSpecsByKey.entries()) {
                if (spec.classDefFolder === canonicalFolder && fileInfoIndex.getEntryByCanonicalKey(key) == null && !liveDocs.has(key)) {
                    await indexClosedFromDisk(spec.uri)
                }
            }
        },
        getState: () => ({
            ...wsState,
            mutationEpoch: workspaceMutationEpoch
        }),
        getStatus: () => ({
            ...wsState,
            mutationEpoch: workspaceMutationEpoch
        }),
        getDiagnosticState: () => ({
            ...wsState,
            mutationEpoch: workspaceMutationEpoch
        }),
        getMutationEpoch: () => workspaceMutationEpoch,
        getWorkspaceFolderUris: () => workspaceFolderUris,
        isUriEligibleForWorkspace: (uri: string) => {
            const canonical = toCanonicalFileUri(uri)
            const key = canonicalFileKey(canonical)
            const spec = fileSpecsByKey.get(key)
            if (spec?.includeInEligible === false) {
                return false
            }
            return workspaceFolderUris.some(folderUri => isPathWithinFolder(canonical, folderUri))
        }
    } as unknown as WorkspaceIndexer

    let ensurePathReadyCalls = 0
    const pathSynchronizer = {
        ensurePathReady: async () => {
            ensurePathReadyCalls += 1
            applyMatchingMutations('ensurePathReady', ensurePathReadyCalls)
            return pathEpoch
        },
        runRehash: async () => ++pathEpoch,
        getPathEpoch: () => pathEpoch,
        getSynchronizedWorkingDirectory: async () => currentWorkingDirectory
    } as unknown as PathSynchronizer

    const pathMap = fixture.pathMap ?? {}
    const pathResolver = {
        getCacheEpoch: () => resolverCacheEpoch,
        invalidateCache: () => {
            resolverCacheEpoch += 1
        },
        checkBuiltins: async (names: readonly string[]): Promise<ReadonlySet<string>> => {
            const confirmed = new Set<string>()
            for (const name of names) {
                if (builtinSet.has(name)) {
                    confirmed.add(name)
                }
            }
            return confirmed
        },
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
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
        matlabRelease: 'R2026b'
    }
    const renameProbes = fixture.renameProbes ?? {}
    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => fixture.envInfo !== undefined ? fixture.envInfo : defaultEnvInfo,
        probeSymbolCollisions: async requests => requests.map(({ candidate, contextDir }) => {
            const dir = contextDir ?? ''
            const normDir = dir.length > 0 ? normalizeFileSystemPath(dir) : ''
            const dirKey = process.platform === 'win32' ? normDir.toLowerCase() : normDir
            const spec = renameProbes[`${candidate}|${dirKey}`] ?? renameProbes[`${candidate}|${normDir}`] ?? renameProbes[candidate]
            const isBuiltin = spec?.isBuiltin ?? builtinSet.has(candidate)
            return {
                candidate,
                contextDir: dir,
                entries: spec?.entries ?? [],
                isBuiltin,
                hasLoadedSimulinkModel: spec?.hasLoadedSimulinkModel ?? false,
                existCode: spec?.existCode ?? (isBuiltin ? 5 : 0),
                ...(spec?.error != null ? { error: spec.error } : {})
            }
        })
    }

    const externalMetadataMap = fixture.externalMetadata ?? {}
    const hasExternalMetadataConfig = Object.keys(externalMetadataMap).length > 0 ||
        (fixture.mutations ?? []).some(m => m.trigger === 'getMetadata')
    const externalMetadataProvider: ExternalClassMetadataProvider | undefined = hasExternalMetadataConfig
        ? {
                getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                    stats.externalMetadataCalls += 1
                    writeStats()
                    applyMatchingMutations('getMetadata', stats.externalMetadataCalls)
                    const configured = externalMetadataMap[className]
                    if (configured != null) {
                        return configured
                    }
                    return { status: 'not_found', className }
                }
            }
        : undefined

    const provider = new NavigationSupportProvider(
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalMetadataProvider,
        renameEnvProvider
    )

    const implementationProvider = new ImplementationProvider(
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalMetadataProvider,
        renameEnvProvider
    )

    const connection = createConnection(ProposedFeatures.all)
    ClientConnection._setConnection(connection)
    const documents = new TextDocuments(TextDocument)
    const liveDocumentManager = {
        get: (uri: string) => liveDocs.get(canonicalFileKey(toCanonicalFileUri(uri))),
        all: () => Array.from(liveDocs.values())
    } as unknown as TextDocuments<TextDocument>

    documents.onDidOpen(params => {
        const canonicalUri = toCanonicalFileUri(params.document.uri)
        liveDocs.set(canonicalFileKey(canonicalUri), params.document)
        stats.didOpenUris.push(canonicalUri)
        writeStats()
        documentIndexer.handleDocumentOpened(params.document)
    })
    documents.onDidChangeContent(params => {
        const canonicalUri = toCanonicalFileUri(params.document.uri)
        liveDocs.set(canonicalFileKey(canonicalUri), params.document)
        documentIndexer.handleDocumentChanged(params.document, true)
    })
    documents.onDidClose(params => {
        const canonicalUri = toCanonicalFileUri(params.document.uri)
        liveDocs.delete(canonicalFileKey(canonicalUri))
        void documentIndexer.handleDocumentClosed(params.document.uri)
    })
    documents.listen(connection)

    const analysisProtocol = new MatlabAnalysisProtocolSession()

    connection.onInitialize((params: InitializeParams): InitializeResult => {
        const acceptedProtocol = analysisProtocol.negotiateFromInitialize(params?.capabilities)
        ClientCapabilitiesManager.initialize(params.capabilities)
        const initResult: InitializeResult = {
            capabilities: {
                textDocumentSync: TextDocumentSyncKind.Incremental,
                definitionProvider: true,
                implementationProvider: true,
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
            initResult.capabilities.experimental = acceptedProtocol
        }
        return initResult
    })

    connection.onInitialized(() => {
        connection.console.log('MVM attach success (synthetic navigation stdio harness peer)')
    })

    const diagnosticPullCounts = new Map<string, number>()
    connection.onRequest('textDocument/diagnostic', (params: { textDocument: { uri: string } }) => {
        const method = 'textDocument/diagnostic'
        const canonicalUri = toCanonicalFileUri(params.textDocument.uri)
        const key = canonicalFileKey(canonicalUri)
        const pullIndex = diagnosticPullCounts.get(key) ?? 0
        diagnosticPullCounts.set(key, pullIndex + 1)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.diagnosticPullUris.push(canonicalUri)

        const spec = fileSpecsByKey.get(key)
        const reports = spec?.diagnosticReports
        const items = reports?.[Math.min(pullIndex, reports.length - 1)] ?? spec?.diagnostics ?? []
        writeStats()
        return { kind: 'full', items }
    })

    connection.onHover(params => {
        const method = 'textDocument/hover'
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        writeStats()
        const canonicalUri = toCanonicalFileUri(params.textDocument.uri)
        const openDoc = liveDocs.get(canonicalFileKey(canonicalUri))
        const text = openDoc?.getText() ?? ''
        const lines = text.split(/\r\n|\r|\n/)
        const lineText = (lines[params.position.line] ?? '').trim()
        return {
            contents: {
                kind: 'markdown',
                value: lineText.length > 0 ? `\`\`\`matlab\n${lineText}\n\`\`\`` : 'MATLAB symbol'
            }
        }
    })

    const deps = {
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        workspaceIndexer,
        pathSynchronizer,
        pathResolver,
        externalMetadataProvider,
        renameEnvProvider,
        packagedCode: { findMentions: async () => new PackagedCodeMentions(new FileInfoIndex(), new Set(), [], []) }
    }
    const mutationPlanManager = new MutationPlanManager({ ...deps, documentManager: liveDocumentManager })
    const testImpactProvider = new TestImpactProvider(deps)
    const rename = new RenameSymbolProvider(matlabLifecycleManager, documentIndexer, fileInfoIndex, deps)
    const safeDelete = new SafeDeleteProvider(deps)
    const recordRequest = (method: string): void => {
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
    }

    const mutations = new MutationPlanningSession(deps, rename, safeDelete, mutationPlanManager)
    connection.onRequest('matlab/planMutation', async (params: unknown, cancellationToken) => {
        recordRequest('matlab/planMutation')
        const request = stats.planningAttempts.push(0)
        return await mutations.plan(params, liveDocumentManager, {
            cancellationToken,
            onAttempt: () => {
                stats.planningAttempts[request - 1] += 1
                applyMatchingMutations('planMutation', stats.planningAttempts[request - 1], request)
                writeStats()
            }
        })
    })

    connection.onRequest('matlab/validatePlanFreshness', async (params: ValidatePlanFreshnessParams) => {
        recordRequest('matlab/validatePlanFreshness')
        applyMatchingMutations('validatePlanFreshness', stats.rpcCounts['matlab/validatePlanFreshness'])
        return await mutationPlanManager.validatePlanFreshness(params)
    })

    connection.onNotification('workspace/didChangeWatchedFiles', (params: DidChangeWatchedFilesParams) => {
        stats.watchedFileBatches.push(params.changes.map(change => ({ uri: change.uri, type: change.type })))
        writeStats()
    })

    connection.onRequest('matlab/syncAfterWorkspaceMutation', async (params: SyncAfterWorkspaceMutationParams) => {
        recordRequest('matlab/syncAfterWorkspaceMutation')
        stats.syncMutationUris.push([...params.changedUris])
        writeStats()
        const result = await mutationPlanManager.syncAfterWorkspaceMutation(params)
        stats.syncEligibleFileKeys.push([...eligibleFileKeys].sort())
        const classContributions: Record<string, string[]> = {}
        for (const entry of fileInfoIndex.getAllEntries()) {
            const contributions = fileInfoIndex.getClassContributionKeys(entry.canonicalKey)
            if (contributions.length > 0) {
                classContributions[entry.canonicalKey] = contributions
            }
        }
        stats.syncClassContributions.push(classContributions)
        writeStats()
        return result
    })

    connection.onRequest('matlab/definitionWithStatus', async (rawParams: unknown) => {
        const method = 'matlab/definitionWithStatus'
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
        try {
            const result = await provider.handleDefinitionWithStatusRequest(rawParams, liveDocumentManager)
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
            const result = await provider.handleReferencesWithStatusRequest(rawParams as any, liveDocumentManager)
            stats.outcomes.push({ method, kind: 'result', outcome: result.outcome })
            writeStats()
            return analysisProtocol.referenceRuns ? { ...result, files: result.files.map(encodeReferenceRuns) } : result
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

    connection.onRequest('matlab/resolveImplementations', async (rawParams: unknown) => {
        const method = 'matlab/resolveImplementations'
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
        try {
            const result = await implementationProvider.handleResolveImplementationsRequest(
                rawParams,
                liveDocumentManager,
                {
                    onAttempt: () => {
                        stats.implementationAttempts += 1
                        writeStats()
                    }
                }
            )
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
    })

    connection.onRequest('matlab/resolveOutgoingCalls', async (rawParams: unknown) => {
        const method = 'matlab/resolveOutgoingCalls'
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
        try {
            const result = await provider.handleResolveOutgoingCallsRequest(
                rawParams,
                liveDocumentManager,
                {
                    onAttempt: () => {
                        stats.outgoingAttempts += 1
                        writeStats()
                    }
                }
            )
            stats.outcomes.push({ method, kind: 'result', outcome: result.outcome })
            stats.outgoingResults.push(result)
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

    connection.onRequest('matlab/resolveTestImpact', async (rawParams: unknown, cancellationToken) => {
        const method = 'matlab/resolveTestImpact'
        analysisProtocol.requireAccepted(method)
        stats.rpcCounts[method] = (stats.rpcCounts[method] ?? 0) + 1
        stats.totalCustomRpcCount += 1
        writeStats()
        try {
            const result = await testImpactProvider.handleResolveTestImpactRequest(
                rawParams,
                liveDocumentManager,
                {
                    cancellationToken,
                    onAttempt: () => {
                        stats.testImpactAttempts += 1
                        applyMatchingMutations('resolveTestImpact', stats.testImpactAttempts)
                        writeStats()
                    }
                }
            )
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
