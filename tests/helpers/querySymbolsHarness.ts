// Copyright 2026 The MathWorks, Inc.

/**
 * Server-owned test harness for bidirectional cross-repository `matlab/querySymbols` verification.
 *
 * Accepts newline-delimited JSON commands on stdin and emits strictly one JSON response line per
 * command on stdout, exercising the real `FileInfoIndex`, `MatlabSymbolTree`, `MatlabSymbolCatalog`,
 * and `WorkspaceSymbolProvider.handleQuerySymbolsRequest` with synthetic `CodeInfo` fixtures.
 */

import * as readline from 'readline'
import { ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer from '../../src/indexing/Indexer'
import { SymbolQueryParams } from '../../src/indexing/MatlabSymbolCatalog'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import PathResolver from '../../src/providers/navigation/PathResolver'
import WorkspaceSymbolProvider from '../../src/providers/navigation/WorkspaceSymbolProvider'
import { canonicalFileKey } from '../../src/utils/CanonicalUriUtils'

interface OpenDocumentFixture {
    readonly version: number
    readonly text: string
}

interface HarnessFileFixture {
    readonly uri: string
    readonly codeInfo: CodeInfo
    readonly normalizedSourceText?: string
    readonly rawByteSha256?: string
    readonly textUtf8Sha256?: string
    readonly omitDigestForTest?: boolean
    readonly openDocument?: OpenDocumentFixture
}

type HarnessCommand =
    | {
        readonly op: 'init'
        readonly workspaceFolderUris: readonly string[]
        readonly indexWorkspace?: boolean
        readonly files: readonly HarnessFileFixture[]
        readonly failedFiles?: readonly string[]
        readonly skippedFiles?: readonly string[]
        readonly discoveryError?: string
    }
    | {
        readonly op: 'setFile'
        readonly file: HarnessFileFixture
    }
    | {
        readonly op: 'query'
        readonly params: SymbolQueryParams
    }

// Reserve stdout exclusively for protocol JSON responses.
console.log = (...args: unknown[]): void => {
    console.error(...args)
}

function writeJsonLine (payload: unknown): void {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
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

async function main (): Promise<void> {
    const fileInfoIndex = new FileInfoIndex()
    const eligibleKeys = new Set<string>()
    const openDocs = new Map<string, TextDocument>()
    let workspaceFolderUris: string[] = []
    let indexWorkspace = true
    let discoveryError: string | undefined

    ConfigurationManager.getConfiguration = async (): Promise<Settings> => createSettings(indexWorkspace)

    const matlabLifecycleManager = {
        isMatlabConnected: () => true,
        getMatlabConnection: async () => null
    } as unknown as MatlabLifecycleManager

    const documentIndexer = {
        ensureAllOpenDocumentsIndexed: async () => true,
        ensureDocumentParsed: async () => true,
        awaitCloseReindexForUris: async () => {}
    } as unknown as DocumentIndexer

    const indexer = {
        ensureClosedFileIndexedFromDisk: async () => ({ status: 'ok' as const })
    } as unknown as Indexer

    const makeWsState = (): WorkspaceIndexState => {
        const entries = Array.from(fileInfoIndex.getAllEntries())
        const failedFiles = entries.filter(entry => entry.status === 'error').map(entry => entry.uri)
        const skippedFiles = entries.filter(entry => entry.status === 'skippedSizeLimit').map(entry => entry.uri)
        return {
            state: discoveryError != null || failedFiles.length > 0 || skippedFiles.length > 0 ? 'partial' : 'complete',
            epoch: 1,
            mutationEpoch: 0,
            eligibleFileKeys: eligibleKeys,
            failedFiles,
            skippedFiles,
            error: discoveryError
        }
    }

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => makeWsState(),
        awaitPendingMutations: async () => {},
        getState: () => makeWsState(),
        getStatus: () => makeWsState(),
        getMutationEpoch: () => 0,
        getWorkspaceFolderUris: () => workspaceFolderUris,
        getClassFolderErrorState: () => ({ status: 'ok' as const }),
        isUriEligibleForWorkspace: () => false
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        getPathEpoch: () => 1
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => 1
    } as unknown as PathResolver

    const documentManager = {
        all: () => Array.from(openDocs.values()),
        get: (uri: string) => openDocs.get(canonicalFileKey(uri))
    } as unknown as TextDocuments<TextDocument>

    const provider = new WorkspaceSymbolProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        documentIndexer,
        indexer,
        workspaceIndexer,
        pathSynchronizer,
        pathResolver
    })

    const applyFileFixture = (file: HarnessFileFixture): void => {
        const key = canonicalFileKey(file.uri)
        if (file.openDocument != null) {
            if (file.omitDigestForTest !== true && (typeof file.textUtf8Sha256 !== 'string' || file.textUtf8Sha256.length === 0)) {
                throw new Error(`Open fixture ${file.uri} requires explicit textUtf8Sha256 unless omitDigestForTest is true`)
            }
            const digest = file.omitDigestForTest === true ? undefined : file.textUtf8Sha256
            const doc = TextDocument.create(file.uri, 'matlab', file.openDocument.version, file.openDocument.text)
            openDocs.set(key, doc)
            const tok = fileInfoIndex.markDocumentOpen(file.uri, file.openDocument.version)
            const committed = fileInfoIndex.commitCodeInfo(
                file.uri,
                file.codeInfo,
                tok,
                file.normalizedSourceText ?? file.openDocument.text,
                digest
            )
            if (committed == null) {
                throw new Error(`Failed to commit open fixture for ${file.uri}`)
            }
        } else {
            if (file.omitDigestForTest !== true && (typeof file.rawByteSha256 !== 'string' || file.rawByteSha256.length === 0)) {
                throw new Error(`Closed fixture ${file.uri} requires explicit rawByteSha256 unless omitDigestForTest is true`)
            }
            const digest = file.omitDigestForTest === true ? undefined : file.rawByteSha256
            if (openDocs.delete(key)) {
                fileInfoIndex.markDocumentClosed(file.uri)
            }
            fileInfoIndex.parseAndStoreCodeInfo(
                file.uri,
                file.codeInfo,
                file.normalizedSourceText,
                digest
            )
        }
        eligibleKeys.add(key)
    }

    const rl = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity
    })

    for await (const rawLine of rl) {
        const line = rawLine.trim()
        if (line.length === 0) {
            continue
        }
        try {
            const cmd = JSON.parse(line) as HarnessCommand
            if (cmd.op === 'init') {
                workspaceFolderUris = [...cmd.workspaceFolderUris]
                indexWorkspace = cmd.indexWorkspace ?? true
                discoveryError = cmd.discoveryError
                for (const uri of cmd.failedFiles ?? []) {
                    fileInfoIndex.markFileFailed(uri, 'Indexing failed.')
                    eligibleKeys.add(canonicalFileKey(uri))
                }
                for (const uri of cmd.skippedFiles ?? []) {
                    fileInfoIndex.markFileSkipped(uri, 'File exceeds maxFileSizeForAnalysis.')
                    eligibleKeys.add(canonicalFileKey(uri))
                }
                for (const file of cmd.files) {
                    applyFileFixture(file)
                }
                writeJsonLine({ ok: true })
            } else if (cmd.op === 'setFile') {
                applyFileFixture(cmd.file)
                writeJsonLine({ ok: true })
            } else if (cmd.op === 'query') {
                const result = await provider.handleQuerySymbolsRequest(cmd.params, documentManager)
                writeJsonLine({ ok: true, result })
            } else {
                writeJsonLine({ ok: false, error: { code: -32601, message: 'Unknown harness operation.' } })
            }
        } catch (err: unknown) {
            if (err instanceof ResponseError) {
                writeJsonLine({ ok: false, error: { code: err.code, message: err.message } })
            } else {
                const message = err instanceof Error ? err.message : String(err)
                writeJsonLine({ ok: false, error: { code: -32603, message } })
            }
        }
    }
}

void main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
})
