// Copyright 2022 - 2026 The MathWorks, Inc.

import { TextDocument } from 'vscode-languageserver-textdocument'
import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import MatlabLifecycleManager from '../lifecycle/MatlabLifecycleManager'
import FileInfoIndex, { CodeInfo, FileIndexEntry, IndexWriteToken } from './FileInfoIndex'
import updateFunctionParse from './UpdateFunctionParse'
import localCodeInfo from './local/LocalCodeInfo'
import { prepareParser } from './local/MatlabSyntax'
import withLocalReply from '../mvm/LocalReply'
import ParseResultStore, { computeParserId } from './ParseResultStore'
import ConfigurationManager from '../lifecycle/ConfigurationManager'
import MVM from '../mvm/impl/MVM'
import Logger from '../logging/Logger'
import parse from '../mvm/MdaParser'
import * as FileNameUtils from '../utils/FileNameUtils'
import {
    canonicalFileKey,
    hasNonFileUriScheme,
    joinNormalizedPath,
    normalizeFileSystemPath,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import WorkspaceIgnoreMatcher from '../utils/WorkspaceIgnoreMatcher'

export const DEFAULT_INDEX_BATCH_SIZE = 25
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export interface DiscoveredFile {
    readonly fsPath: string
    readonly canonicalKey: string
    readonly uri: string
}

export interface IndexSingleResult {
    status: 'ok' | 'skippedSizeLimit' | 'error' | 'unavailable' | 'stale' | 'deleted'
    errorInfo?: string
    classDefFolder?: string
}

interface DiskSource {
    normalizedSource: string
    rawByteSha256: string
}

type ParseResult = { status: 'ok', codeInfo: CodeInfo } | { status: 'error', errorInfo: string }

interface PendingParse {
    source: string
    limit: number
    session: string
    result: Promise<ParseResult>
}

interface DiskParse {
    uri: string
    source: string
    codeInfo: CodeInfo
}

interface RawBatchFileParseResult {
    filePath: string
    status: 'ok' | 'skippedSizeLimit' | 'error'
    codeData?: CodeInfo
    normalizedSource?: string
    rawByteSha256?: string
    errorInfo?: string
}

export function computeRawByteSha256 (data: Buffer | string): string {
    return crypto.createHash('sha256').update(data).digest('hex')
}

export interface BatchIndexResult {
    status: 'complete' | 'partial' | 'failed' | 'cancelled'
    indexedFiles: string[]
    failedFiles: string[]
    skippedFiles: string[]
    fatalError?: string
}

export interface IndexFoldersResult extends BatchIndexResult {
    discoveredFileKeys: Set<string>
    discoveryErrors: string[]
}

export interface IndexFilesOptions {
    isRunActive?: () => boolean
    batchSize?: number
    reuseUnchangedClosedFiles?: boolean
    /** Supplies stored results for files which did not change and receives the results of all others. */
    parseResults?: ParseResultStore
}

export interface IndexFoldersOptions extends Omit<IndexFilesOptions, 'parseResults'> {
    ignoreMatcher?: WorkspaceIgnoreMatcher
    /** The folder which keeps the parse results between sessions. */
    indexCacheFolder?: string
}

/**
 * Discovers all eligible code files under folderUris using Node.js filesystem traversal,
 * applying the shared ignore matcher, skipping symlinks and deduplicating overlapping
 * roots canonically.
 *
 * @param isCodeFile Decides by path which files to discover
 * @returns `linkedFiles` are the URIs of the symbolic links to code files, which `skippedSymlinks` also reports
 */
export async function discoverCodeFiles (
    folderUris: readonly string[],
    ignoreMatcher: WorkspaceIgnoreMatcher,
    isCodeFile: (fsPath: string) => boolean,
    options?: { rejectRootSymlinks?: boolean }
): Promise<{ files: DiscoveredFile[], linkedFiles: string[], errors: string[], skippedSymlinks: string[] }> {
    const discoveredByKey = new Map<string, DiscoveredFile>()
    const visitedDirKeys = new Set<string>()
    const linkedFiles: string[] = []
    const errors: string[] = []
    const skippedSymlinks: string[] = []
    const rejectRootSymlinks = options?.rejectRootSymlinks === true

    const walkDirectory = async (dirFsPath: string): Promise<void> => {
        const dirKey = canonicalFileKey(dirFsPath)
        if (visitedDirKeys.has(dirKey)) {
            return
        }
        visitedDirKeys.add(dirKey)

        let dirEntries
        try {
            dirEntries = await fs.readdir(dirFsPath, { withFileTypes: true })
        } catch (err) {
            const msg = `Failed to read directory ${dirFsPath}: ${String(err)}`
            Logger.warn(msg)
            errors.push(msg)
            return
        }

        for (const entry of dirEntries) {
            const entryPath = joinNormalizedPath(dirFsPath, entry.name)
            // Skip symlinks to prevent loops and out-of-workspace traversal, but fail closed
            // whenever a symlink could hide a code file or directory (including negated descendants),
            // and escalate hard stat errors (EACCES/ELOOP/EIO) as discovery errors.
            if (entry.isSymbolicLink()) {
                let targetStat: Awaited<ReturnType<typeof fs.stat>> | null = null
                let hardStatErr: unknown = null
                try {
                    targetStat = await fs.stat(entryPath)
                } catch (err: unknown) {
                    const code = (err as NodeJS.ErrnoException)?.code
                    if (code === 'ENOENT' || code === 'ENOTDIR') {
                        targetStat = null
                    } else {
                        hardStatErr = err
                    }
                }
                if (hardStatErr != null) {
                    const msg = `Failed to inspect symbolic link target ${entryPath}: ${String(hardStatErr)}`
                    Logger.warn(msg)
                    errors.push(msg)
                    continue
                }
                let couldAffectMatlabCode = false
                if (targetStat == null) {
                    if (
                        (isCodeFile(entryPath) && !ignoreMatcher.isFileIgnored(entryPath)) ||
                        ignoreMatcher.shouldDescendDirectory(entryPath)
                    ) {
                        couldAffectMatlabCode = true
                    }
                } else if (targetStat.isDirectory()) {
                    // Even when a directory symlink's name ends in `.m`, a later negation rule
                    // could re-include descendants inside it.
                    if (ignoreMatcher.shouldDescendDirectory(entryPath)) {
                        couldAffectMatlabCode = true
                    }
                } else if (isCodeFile(entryPath) && !ignoreMatcher.isFileIgnored(entryPath)) {
                    couldAffectMatlabCode = true
                    linkedFiles.push(toCanonicalFileUri(entryPath))
                }
                if (couldAffectMatlabCode) {
                    const msg = `Skipped symbolic link ${entryPath} during MATLAB workspace discovery`
                    Logger.warn(msg)
                    skippedSymlinks.push(msg)
                }
                continue
            }

            if (entry.isDirectory()) {
                if (!ignoreMatcher.shouldDescendDirectory(entryPath)) {
                    continue
                }
                await walkDirectory(entryPath)
            } else if (entry.isFile()) {
                if (!isCodeFile(entryPath)) {
                    continue
                }
                if (ignoreMatcher.isFileIgnored(entryPath)) {
                    continue
                }

                const normalizedPath = normalizeFileSystemPath(entryPath)
                const key = canonicalFileKey(normalizedPath)
                if (!discoveredByKey.has(key)) {
                    discoveredByKey.set(key, {
                        fsPath: normalizedPath,
                        canonicalKey: key,
                        uri: toCanonicalFileUri(normalizedPath)
                    })
                }
            }
        }
    }

    for (const folderUri of folderUris) {
        const folderFsPath = tryGetNormalizedFsPath(folderUri)
        if (folderFsPath == null) {
            continue
        }
        if (rejectRootSymlinks) {
            try {
                const rootLstat = await fs.lstat(folderFsPath)
                if (rootLstat.isSymbolicLink()) {
                    const msg = `Skipped symbolic link directory ${folderFsPath} during MATLAB workspace discovery`
                    Logger.warn(msg)
                    skippedSymlinks.push(msg)
                    continue
                }
            } catch (err: unknown) {
                const msg = `Failed to inspect directory ${folderFsPath}: ${String(err)}`
                Logger.warn(msg)
                errors.push(msg)
                continue
            }
        }
        await walkDirectory(folderFsPath)
    }

    const files = Array.from(discoveredByKey.values()).sort((a, b) =>
        a.canonicalKey < b.canonicalKey ? -1 : a.canonicalKey > b.canonicalKey ? 1 : 0
    )

    return { files, linkedFiles, errors, skippedSymlinks }
}

export default class Indexer {
    private readonly pendingParses = new Map<string, Set<PendingParse>>()
    private readonly diskParses = new WeakMap<Readonly<FileIndexEntry>, DiskParse>()
    private readonly parseContexts = new WeakMap<CodeInfo, { session: string | null, analysisLimit: number }>()

    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly mvm: MVM,
        private readonly fileInfoIndex: FileInfoIndex,
        private readonly matlabCodeFolder = path.resolve(__dirname, '..', 'matlab')
    ) {}

    /**
     * Indexes the given open TextDocument and returns an explicit structured status
     * without launching untracked fire-and-forget @Class sibling tasks.
     */
    async indexDocumentWithResult (
        textDocument: TextDocument,
        writeToken?: IndexWriteToken
    ): Promise<IndexSingleResult> {
        if (!this.mvm.isReady()) {
            return {
                status: 'unavailable',
                errorInfo: 'MATLAB MVM is not ready.'
            }
        }

        const rawText = textDocument.getText()
        const rawByteSha256 = computeRawByteSha256(Buffer.from(rawText, 'utf8'))
        const normalizedCode = normalizeMatlabSourceText(rawText)
        const analysisLimit = (await ConfigurationManager.getConfiguration()).maxFileSizeForAnalysis

        if (analysisLimit > 0 && normalizedCode.length > analysisLimit) {
            const reason = `File exceeds maxFileSizeForAnalysis (${analysisLimit} UTF-16 code units).`
            const applied = this.fileInfoIndex.markFileSkipped(textDocument.uri, reason, writeToken)
            return applied
                ? { status: 'skippedSizeLimit', errorInfo: reason }
                : { status: 'stale' }
        }

        const parseResult = await this.parseCode(normalizedCode, textDocument.uri, analysisLimit)
        if (parseResult.status === 'error') {
            const applied = this.fileInfoIndex.markFileFailed(textDocument.uri, parseResult.errorInfo, writeToken)
            return applied
                ? { status: 'error', errorInfo: parseResult.errorInfo }
                : { status: 'stale' }
        }

        const committed = this.fileInfoIndex.commitCodeInfo(
            textDocument.uri,
            parseResult.codeInfo,
            writeToken,
            normalizedCode,
            rawByteSha256
        )

        if (committed == null) {
            const currentEntry = this.fileInfoIndex.getEntry(textDocument.uri)
            if (writeToken != null && (currentEntry == null || currentEntry.generation !== writeToken.generation || currentEntry.lifecycleState !== writeToken.source)) {
                return { status: 'stale' }
            }
            return {
                status: 'error',
                errorInfo: currentEntry?.errorInfo ?? 'Failed to commit parsed CodeInfo.'
            }
        }

        return {
            status: 'ok',
            classDefFolder: committed.classDefFolder
        }
    }

    /**
     * Indexes the given open TextDocument and caches the data using generation-checked
     * atomic commits and UTF-16 maxFileSizeForAnalysis enforcement.
     *
     * @param textDocument The document being indexed
     * @param writeToken Optional generation token captured at open/change time
     */
    async indexDocument (textDocument: TextDocument, writeToken?: IndexWriteToken): Promise<void> {
        await this.indexDocumentWithResult(textDocument, writeToken)
    }

    /** Discovers all eligible .m files under folderUris (see `discoverCodeFiles`). */
    async discoverMFiles (
        folderUris: string[],
        ignoreMatcher: WorkspaceIgnoreMatcher,
        options?: { rejectRootSymlinks?: boolean }
    ): Promise<{ files: DiscoveredFile[], errors: string[], skippedSymlinks: string[] }> {
        return await discoverCodeFiles(folderUris, ignoreMatcher, FileNameUtils.isMFile, options)
    }

    /**
     * Sequentially parses discovered closed files in bounded batches in the MATLAB MVM
     * (never using backgroundPool / parfeval), storing normalizedSourceText alongside
     * CodeInfo, tracking per-file ok/skippedSizeLimit/error statuses, and rejecting late
     * writes from cancelled/superseded runs.
     */
    async indexFiles (files: DiscoveredFile[], options: IndexFilesOptions = {}): Promise<BatchIndexResult> {
        const isRunActive = options.isRunActive ?? (() => true)
        const reuseUnchangedClosedFiles = options.reuseUnchangedClosedFiles !== false

        if (files.length === 0) {
            return {
                status: 'complete',
                indexedFiles: [],
                failedFiles: [],
                skippedFiles: []
            }
        }

        if (!this.mvm.isReady()) {
            return {
                status: 'failed',
                indexedFiles: [],
                failedFiles: [],
                skippedFiles: [],
                fatalError: 'MATLAB MVM is not ready.'
            }
        }

        const { maxFileSizeForAnalysis: analysisLimit, workspaceIndexSourceBatchSize } = await ConfigurationManager.getConfiguration()
        const context = { session: this.matlabLifecycleManager.getEstablishedSessionRevision(), analysisLimit }
        if (this.canParseLocally(context.session)) void prepareParser()
        // Keep the disk reader's early size rejection when analysis is limited.
        const sourceBatchSize = analysisLimit === 0 ? workspaceIndexSourceBatchSize : undefined
        const batchSize = Math.max(1, options.batchSize ?? sourceBatchSize ?? DEFAULT_INDEX_BATCH_SIZE)
        const indexedFiles: string[] = []
        const failedFiles: string[] = []
        const skippedFiles: string[] = []

        let parsed = 0
        let grouped = 0
        let batches = 0
        let matlabMs = 0
        let lookupMs = 0
        let sourceMs = 0
        let handlerMs = 0
        let firstBatchMs = 0
        let firstHandlerMs = 0
        let decodeMs = 0
        for (let start = 0; start < files.length; start += batchSize) {
            if (!isRunActive()) {
                return {
                    status: 'cancelled',
                    indexedFiles,
                    failedFiles,
                    skippedFiles
                }
            }

            const slice = files.slice(start, start + batchSize)
            const closedTargets: Array<{ file: DiscoveredFile, token: IndexWriteToken, prior?: DiskParse }> = []
            let checkSiblings = false

            for (const file of slice) {
                const existing = reuseUnchangedClosedFiles ? this.fileInfoIndex.getEntry(file.uri) : undefined
                if (
                    existing != null &&
                    existing.uri === file.uri &&
                    existing.lifecycleState === 'closed' &&
                    existing.status === 'ok' &&
                    existing.codeInfo != null &&
                    typeof existing.rawByteSha256 === 'string' &&
                    typeof existing.normalizedSourceText === 'string' &&
                    (analysisLimit === 0 || existing.normalizedSourceText.length <= analysisLimit)
                ) {
                    const expectedGeneration = existing.generation
                    const expectedSha256 = existing.rawByteSha256
                    let currentSha256: string | null = null
                    try {
                        currentSha256 = computeRawByteSha256(await fs.readFile(file.fsPath))
                    } catch {
                        currentSha256 = null
                    }
                    if (!isRunActive()) {
                        return {
                            status: 'cancelled',
                            indexedFiles,
                            failedFiles,
                            skippedFiles
                        }
                    }
                    const afterRead = this.fileInfoIndex.getEntry(file.uri)
                    if (
                        currentSha256 === expectedSha256 &&
                        afterRead != null &&
                        afterRead.lifecycleState === 'closed' &&
                        afterRead.status === 'ok' &&
                        afterRead.generation === expectedGeneration &&
                        afterRead.rawByteSha256 === expectedSha256
                    ) {
                        indexedFiles.push(file.uri)
                        continue
                    }
                }

                const token = this.fileInfoIndex.beginDiskIndex(file.uri)
                if (token == null) {
                    // Open editor buffer is authoritative; reflect its current status if present.
                    const openEntry = this.fileInfoIndex.getEntry(file.uri)
                    if (openEntry?.status === 'error') {
                        failedFiles.push(file.uri)
                    } else if (openEntry?.status === 'skippedSizeLimit') {
                        skippedFiles.push(file.uri)
                    } else if (openEntry?.status === 'ok') {
                        indexedFiles.push(file.uri)
                    } else {
                        // Open file has not reached a terminal indexed status yet
                        failedFiles.push(file.uri)
                    }
                    continue
                }
                // A sibling scan can observe didClose before the disk reindex finishes.
                // Capture the document record with its generation before reading the next sibling.
                let prior: DiskParse | undefined
                if (existing?.uri === file.uri && existing.generation === token.generation &&
                    existing.status === 'ok' && existing.codeInfo?.classDefFolder != null &&
                    existing.rawByteSha256 == null && existing.normalizedSourceText != null &&
                    existing.rawCodeInfo != null && context.session != null) {
                    const saved = this.parseContexts.get(existing.rawCodeInfo)
                    if (saved?.session === context.session && saved.analysisLimit === analysisLimit) {
                        prior = { uri: file.uri, source: existing.normalizedSourceText, codeInfo: existing.rawCodeInfo }
                        checkSiblings = true
                    }
                }
                closedTargets.push({ file, token, prior })
            }

            if (closedTargets.length === 0) {
                continue
            }

            const resultByKey = new Map<string, RawBatchFileParseResult>()
            const store = options.parseResults
            if (store != null) {
                const lookupStart = performance.now()
                // Limit concurrent reads to the current batch. Commit in discovery order below.
                await Promise.all(closedTargets.map(async ({ file }) => {
                    const stored = await store.find(file.fsPath)
                    if (stored != null) {
                        resultByKey.set(file.canonicalKey, { ...stored, status: 'ok' })
                    }
                }))
                lookupMs += performance.now() - lookupStart
            }
            const sources = new Map<string, DiskSource>()
            if (sourceBatchSize != null || checkSiblings) {
                const sourceStart = performance.now()
                await Promise.all(closedTargets.map(async ({ file, prior }) => {
                    if (resultByKey.has(file.canonicalKey)) return
                    if (sourceBatchSize == null && prior == null) return
                    try {
                        const source = this.diskSource(await fs.readFile(file.fsPath))
                        if (prior?.source === source.normalizedSource) {
                            resultByKey.set(file.canonicalKey, { filePath: file.fsPath, status: 'ok', codeData: prior.codeInfo, ...source })
                        } else if (sourceBatchSize != null) {
                            sources.set(file.fsPath, source)
                        }
                    } catch (err) {
                        if (sourceBatchSize == null) return // Let the MATLAB disk reader handle this file.
                        resultByKey.set(file.canonicalKey, {
                            filePath: file.fsPath,
                            status: 'error',
                            errorInfo: `Failed to read file ${file.fsPath}: ${String(err)}`
                        })
                    }
                }))
                sourceMs += performance.now() - sourceStart
            }
            if (!isRunActive()) {
                return { status: 'cancelled', indexedFiles, failedFiles, skippedFiles }
            }
            const targetsToParse = closedTargets.filter(t => !resultByKey.has(t.file.canonicalKey))
            const mdaFilePaths = {
                mwtype: 'string',
                mwsize: [1, targetsToParse.length],
                mwdata: targetsToParse.map(t => t.file.fsPath)
            }

            const args: unknown[] = [mdaFilePaths, analysisLimit]
            if (sourceBatchSize != null) {
                args.push({
                    ...mdaFilePaths,
                    mwdata: mdaFilePaths.mwdata.map(filePath => sources.get(filePath)?.normalizedSource)
                })
            }

            let rawResponse: { result?: unknown[], error?: { msg?: unknown } } | null | undefined
            try {
                const parseStart = performance.now()
                rawResponse = targetsToParse.length === 0
                    ? { result: [] }
                    : await this.mvm.feval('matlabls.handlers.indexing.parseInfoFromFiles', 3, args)
                if (targetsToParse.length > 0) {
                    const elapsed = performance.now() - parseStart
                    const handler = Number(parse(rawResponse?.result?.[1]) ?? 0)
                    if (batches === 0) {
                        firstBatchMs = elapsed
                        firstHandlerMs = handler
                    }
                    batches++
                    parsed += targetsToParse.length
                    matlabMs += elapsed
                    handlerMs += handler
                    grouped += Number(parse(rawResponse?.result?.[2]) ?? 0)
                }
            } catch (err) {
                const fatalError = `Error caught while indexing file batch: ${String(err)}`
                Logger.error(fatalError)
                return {
                    status: 'failed',
                    indexedFiles,
                    failedFiles,
                    skippedFiles,
                    fatalError
                }
            }

            if (!isRunActive()) {
                return {
                    status: 'cancelled',
                    indexedFiles,
                    failedFiles,
                    skippedFiles
                }
            }

            if (rawResponse == null || 'error' in rawResponse) {
                const fatalError = rawResponse?.error?.msg != null
                    ? String(rawResponse.error.msg)
                    : 'Unknown MVM error while indexing file batch.'
                Logger.error(`Error received while indexing file batch: ${fatalError}`)
                return {
                    status: 'failed',
                    indexedFiles,
                    failedFiles,
                    skippedFiles,
                    fatalError
                }
            }

            const decodeStart = performance.now()
            const parsedPayload = parse(rawResponse.result?.[0])
            decodeMs += performance.now() - decodeStart
            const batchResults: RawBatchFileParseResult[] = Array.isArray(parsedPayload)
                ? parsedPayload
                : (parsedPayload != null ? [parsedPayload] : [])

            for (const item of batchResults) {
                if (item != null && typeof item.filePath === 'string') {
                    const source = sources.get(item.filePath)
                    resultByKey.set(canonicalFileKey(item.filePath), source != null ? { ...item, ...source } : item)
                }
            }

            for (const { file, token } of closedTargets) {
                const item = resultByKey.get(file.canonicalKey)
                if (item == null) {
                    const missingMsg = `No parse result returned for ${file.fsPath}`
                    const applied = this.fileInfoIndex.markFileFailed(file.uri, missingMsg, token)
                    if (applied) {
                        failedFiles.push(file.uri)
                    }
                    continue
                }

                if (item.status === 'ok' && item.codeData != null && item.codeData.errorInfo == null) {
                    if (typeof item.normalizedSource !== 'string') {
                        const missingSourceMsg = `Missing or non-string normalizedSource in batch parse result for ${file.fsPath}`
                        const applied = this.fileInfoIndex.markFileFailed(file.uri, missingSourceMsg, token)
                        if (applied) {
                            failedFiles.push(file.uri)
                        }
                        continue
                    }
                    if (typeof item.rawByteSha256 !== 'string' || !SHA256_HEX_RE.test(item.rawByteSha256)) {
                        const invalidHashMsg = `Missing or malformed rawByteSha256 in batch parse result for ${file.fsPath}`
                        const applied = this.fileInfoIndex.markFileFailed(file.uri, invalidHashMsg, token)
                        if (applied) {
                            failedFiles.push(file.uri)
                        }
                        continue
                    }
                    const committed = this.fileInfoIndex.commitCodeInfo(
                        file.uri,
                        item.codeData,
                        token,
                        item.normalizedSource,
                        item.rawByteSha256
                    )
                    if (committed != null) {
                        this.parseContexts.set(item.codeData, context)
                        indexedFiles.push(file.uri)
                        if (targetsToParse.some(t => t.file === file)) {
                            await options.parseResults?.add({
                                filePath: file.fsPath,
                                codeData: item.codeData,
                                normalizedSource: item.normalizedSource,
                                rawByteSha256: item.rawByteSha256
                            })
                        }
                    } else {
                        // Distinguish malformed schema failure from stale generation rejection
                        const currentEntry = this.fileInfoIndex.getEntry(file.uri)
                        if (currentEntry != null && currentEntry.generation === token.generation && currentEntry.status === 'error') {
                            failedFiles.push(file.uri)
                        }
                    }
                } else if (item.status === 'skippedSizeLimit') {
                    const applied = this.fileInfoIndex.markFileSkipped(file.uri, item.errorInfo, token)
                    if (applied) {
                        skippedFiles.push(file.uri)
                    }
                } else {
                    const errMsg = item.errorInfo ?? item.codeData?.errorInfo ?? 'Failed to parse MATLAB file.'
                    const applied = this.fileInfoIndex.markFileFailed(file.uri, errMsg, token)
                    if (applied) {
                        failedFiles.push(file.uri)
                    }
                }
            }
        }

        Logger.log(`Workspace parse counts ${JSON.stringify({
            parsed,
            grouped,
            batches,
            matlabMs: Math.round(matlabMs),
            lookupMs: Math.round(lookupMs),
            sourceMs: Math.round(sourceMs),
            handlerMs: Math.round(handlerMs),
            decodeMs: Math.round(decodeMs),
            firstBatchMs: Math.round(firstBatchMs),
            firstHandlerMs: Math.round(firstHandlerMs)
        })}`)
        const status = (failedFiles.length > 0 || skippedFiles.length > 0) ? 'partial' : 'complete'
        return {
            status,
            indexedFiles,
            failedFiles,
            skippedFiles
        }
    }

    /**
     * Discovers and sequentially indexes all eligible .m files within the given list of folders.
     * Resolves immediately as complete in TS if zero eligible files are found.
     */
    async indexFolders (folders: string[], options: IndexFoldersOptions = {}): Promise<IndexFoldersResult> {
        let ignoreMatcher = options.ignoreMatcher
        if (ignoreMatcher == null) {
            const config = await ConfigurationManager.getConfiguration()
            ignoreMatcher = new WorkspaceIgnoreMatcher({
                ignoredPaths: config.ignoredPaths,
                ignoredPathsBaseUri: config.ignoredPathsBaseUri,
                workspaceFolderUris: folders
            })
        }

        const { files, errors, skippedSymlinks } = await this.discoverMFiles(folders, ignoreMatcher)
        const discoveryErrors = [...errors, ...skippedSymlinks]
        const discoveredFileKeys = new Set(files.map(f => f.canonicalKey))

        if (files.length === 0) {
            return {
                status: discoveryErrors.length > 0 ? 'partial' : 'complete',
                indexedFiles: [],
                failedFiles: [],
                skippedFiles: [],
                discoveredFileKeys,
                discoveryErrors
            }
        }

        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection()
        if (matlabConnection == null || !this.mvm.isReady()) {
            return {
                status: 'failed',
                indexedFiles: [],
                failedFiles: [],
                skippedFiles: [],
                fatalError: 'MATLAB connection is unavailable.',
                discoveredFileKeys,
                discoveryErrors
            }
        }

        const parseResults = options.indexCacheFolder != null ? this.createParseResultStore(options.indexCacheFolder) : undefined
        const batchResult = await this.indexFiles(files, { ...options, parseResults })
        await parseResults?.save(discoveredFileKeys)
        const finalStatus = batchResult.status === 'complete' && discoveryErrors.length > 0
            ? 'partial'
            : batchResult.status

        return {
            ...batchResult,
            status: finalStatus,
            discoveredFileKeys,
            discoveryErrors
        }
    }

    private createParseResultStore (folder: string): ParseResultStore {
        return new ParseResultStore(folder, async () => {
            const { maxFileSizeForAnalysis } = await ConfigurationManager.getConfiguration()
            let version = this.matlabLifecycleManager.getMatlabVersion()
            if (version == null) {
                const response = await this.mvm.feval('version', 1, [])
                if (response == null || 'error' in response) {
                    throw new Error('MATLAB did not return its version.')
                }
                version = String(parse(response.result[0]))
            }
            return await computeParserId(this.matlabCodeFolder, version, maxFileSizeForAnalysis)
        })
    }

    private diskSource (buffer: Buffer): DiskSource {
        const rawByteSha256 = computeRawByteSha256(buffer)
        const normalizedCode = normalizeMatlabSourceText(buffer.toString('utf8'))
        return { rawByteSha256, normalizedSource: normalizedCode }
    }

    /**
     * Indexes a single closed file from disk with UTF-8/BOM/LF normalization and
     * generation-checked commits. Deletes the cache entry only if the token is still current.
     */
    async indexFileFromDisk (uri: string, writeToken?: IndexWriteToken): Promise<IndexSingleResult> {
        const token = writeToken ?? this.fileInfoIndex.beginDiskIndex(uri)
        if (token == null) {
            return { status: 'stale' }
        }

        const entry = this.fileInfoIndex.getEntryByCanonicalKey(token.canonicalKey)
        let diskParse: DiskParse | undefined
        if (entry?.generation === token.generation) {
            diskParse = this.diskParses.get(entry)
            this.diskParses.delete(entry)
        }

        if (hasNonFileUriScheme(uri)) {
            const deleted = this.fileInfoIndex.deleteFileIfTokenMatches(uri, token)
            return deleted ? { status: 'deleted' } : { status: 'stale' }
        }

        const filePath = FileNameUtils.getFilePathFromUri(uri)
        let buffer: Buffer
        try {
            buffer = await fs.readFile(filePath)
        } catch (err: unknown) {
            const errCode = (err as { code?: unknown } | null)?.code
            if (errCode === 'ENOENT' || errCode === 'ENOTDIR') {
                const deleted = this.fileInfoIndex.deleteFileIfTokenMatches(uri, token)
                return deleted ? { status: 'deleted' } : { status: 'stale' }
            }
            const errMsg = `Failed to read file ${filePath}: ${String(err)}`
            const applied = this.fileInfoIndex.markFileFailed(uri, errMsg, token)
            return applied
                ? { status: 'error', errorInfo: errMsg }
                : { status: 'stale' }
        }

        if (!this.mvm.isReady()) {
            return { status: 'unavailable' }
        }

        const { rawByteSha256, normalizedSource: normalizedCode } = this.diskSource(buffer)
        const analysisLimit = (await ConfigurationManager.getConfiguration()).maxFileSizeForAnalysis

        if (analysisLimit > 0 && normalizedCode.length > analysisLimit) {
            const reason = `File exceeds maxFileSizeForAnalysis (${analysisLimit} UTF-16 code units).`
            const applied = this.fileInfoIndex.markFileSkipped(uri, reason, token)
            return applied
                ? { status: 'skippedSizeLimit', errorInfo: reason }
                : { status: 'stale' }
        }

        const parseResult = await this.parseCode(normalizedCode, uri, analysisLimit, diskParse)
        if (parseResult.status === 'error') {
            const applied = this.fileInfoIndex.markFileFailed(uri, parseResult.errorInfo, token)
            return applied
                ? { status: 'error', errorInfo: parseResult.errorInfo }
                : { status: 'stale' }
        }

        const committed = this.fileInfoIndex.commitCodeInfo(uri, parseResult.codeInfo, token, normalizedCode, rawByteSha256)
        if (committed == null) {
            const currentEntry = this.fileInfoIndex.getEntry(uri)
            if (currentEntry != null && currentEntry.generation === token.generation && currentEntry.status === 'error') {
                return { status: 'error', errorInfo: currentEntry.errorInfo }
            }
            return { status: 'stale' }
        }

        return { status: 'ok', classDefFolder: committed.classDefFolder }
    }

    /**
     * Ensures a closed file's cached `FileInfoIndex` entry matches current on-disk bytes.
     *
     * Returns immediately when an up-to-date `closed` `'ok'` entry already matches the file's
     * raw SHA-256 digest; otherwise invalidates any stale closed generation so `generation`
     * advances monotonically and re-indexes from disk.
     */
    async ensureClosedFileIndexedFromDisk (uri: string): Promise<IndexSingleResult> {
        if (hasNonFileUriScheme(uri)) {
            return { status: 'deleted' }
        }
        const existing = this.fileInfoIndex.getEntry(uri)
        if (existing != null && existing.lifecycleState === 'open') {
            return { status: 'stale' }
        }
        const expectedGeneration = existing?.generation

        const filePath = FileNameUtils.getFilePathFromUri(uri)
        let buffer: Buffer
        try {
            buffer = await fs.readFile(filePath)
        } catch (err: unknown) {
            const errCode = (err as { code?: unknown } | null)?.code
            if (errCode === 'ENOENT' || errCode === 'ENOTDIR') {
                const token = this.fileInfoIndex.invalidateForDiskMutation(uri)
                if (token == null) {
                    return { status: 'stale' }
                }
                const deleted = this.fileInfoIndex.deleteFileIfTokenMatches(uri, token)
                return deleted ? { status: 'deleted' } : { status: 'stale' }
            }
            const errMsg = `Failed to read file ${filePath}: ${String(err)}`
            const token = this.fileInfoIndex.invalidateForDiskMutation(uri)
            if (token == null) {
                return { status: 'stale' }
            }
            const applied = this.fileInfoIndex.markFileFailed(uri, errMsg, token)
            return applied
                ? { status: 'error', errorInfo: errMsg }
                : { status: 'stale' }
        }

        const diskSha256 = computeRawByteSha256(buffer)
        const analysisLimit = (await ConfigurationManager.getConfiguration()).maxFileSizeForAnalysis
        const current = this.fileInfoIndex.getEntry(uri)
        if (current != null && current.lifecycleState === 'open') {
            return { status: 'stale' }
        }
        if (
            existing != null &&
            current === existing &&
            current.uri === toCanonicalFileUri(uri) &&
            current.generation === expectedGeneration &&
            current.lifecycleState === 'closed' &&
            current.status === 'ok' &&
            current.codeInfo != null &&
            current.rawByteSha256 === diskSha256 &&
            (analysisLimit === 0 || (current.normalizedSourceText?.length ?? 0) <= analysisLimit)
        ) {
            return {
                status: 'ok',
                classDefFolder: current.codeInfo.classDefFolder
            }
        }

        const token = current != null
            ? this.fileInfoIndex.invalidateForDiskMutation(uri)
            : this.fileInfoIndex.beginDiskIndex(uri)
        if (token == null) {
            return { status: 'stale' }
        }
        return await this.indexFileFromDisk(uri, token)
    }

    /**
     * Indexes the file for the given URI and caches the data.
     */
    async indexFile (uri: string, writeToken?: IndexWriteToken): Promise<void> {
        await this.indexFileFromDisk(uri, writeToken)
    }

    /** Reuse only the raw MATLAB result. The caller commits the current source and generation. */
    private async parseCode (
        normalizedCode: string,
        uri: string,
        analysisLimit: number,
        diskParse?: DiskParse
    ): Promise<ParseResult> {
        const session = this.matlabLifecycleManager.getEstablishedSessionRevision()
        if (diskParse != null && diskParse.source === normalizedCode && diskParse.uri === toCanonicalFileUri(uri)) {
            const saved = this.parseContexts.get(diskParse.codeInfo)
            if (saved?.session === session && saved.analysisLimit === analysisLimit) {
                return { status: 'ok', codeInfo: diskParse.codeInfo }
            }
        }
        const entry = this.fileInfoIndex.getEntry(uri)
        const context = entry?.rawCodeInfo != null ? this.parseContexts.get(entry.rawCodeInfo) : undefined
        if (entry?.status === 'ok' && entry.rawCodeInfo != null &&
            context?.session === session && context.analysisLimit === analysisLimit &&
            entry.normalizedSourceText != null && entry.codeInfo?.uri === toCanonicalFileUri(uri)) {
            // Keep one pre-edit parse for the visit, including when didOpen supplies unsaved text.
            if (entry.lifecycleState === 'open' && entry.indexedOpenVersion == null) {
                this.diskParses.set(entry, { uri: entry.codeInfo.uri, source: entry.normalizedSourceText, codeInfo: entry.rawCodeInfo })
            }
            if (entry.normalizedSourceText === normalizedCode) return { status: 'ok', codeInfo: entry.rawCodeInfo }
            if (entry.lifecycleState === 'closed' || entry.indexedOpenVersion != null) {
                const codeInfo = updateFunctionParse(entry.rawCodeInfo, entry.normalizedSourceText, normalizedCode)
                if (codeInfo != null) {
                    this.parseContexts.set(codeInfo, context)
                    return { status: 'ok', codeInfo }
                }
            }
        }

        const filePath = FileNameUtils.getFilePathFromUri(uri)
        if (session == null) return await this.requestParse(normalizedCode, filePath, analysisLimit, session)

        // The disk and open-document readers each commit with their own generation token.
        const pending = this.pendingParses.get(filePath) ?? new Set<PendingParse>()
        for (const active of pending) {
            if (active.source === normalizedCode && active.limit === analysisLimit && active.session === session) {
                return await active.result
            }
        }
        const result = this.requestParse(normalizedCode, filePath, analysisLimit, session)
        const work = { source: normalizedCode, limit: analysisLimit, session, result }
        pending.add(work)
        this.pendingParses.set(filePath, pending)
        try {
            return await result
        } finally {
            pending.delete(work)
            if (pending.size === 0) this.pendingParses.delete(filePath)
        }
    }

    private canParseLocally (session: string | null): boolean {
        return session != null && this.matlabLifecycleManager.isLocalSession &&
            this.matlabLifecycleManager.getMatlabRelease() === 'R2026b' && process.env.MATLABLS_LOCAL_PARSER !== 'off'
    }

    private async requestParse (
        normalizedCode: string, filePath: string, analysisLimit: number, session: string | null
    ): Promise<ParseResult> {
        if (this.canParseLocally(session)) {
            const codeInfo = await localCodeInfo(normalizedCode, filePath)
            if (codeInfo != null) {
                this.parseContexts.set(codeInfo, { session, analysisLimit })
                return { status: 'ok', codeInfo }
            }
        }
        const request = async (replyId?: string): Promise<{ result: unknown[] } | { error: { msg?: string } }> => {
            const args: unknown[] = [normalizedCode, filePath, analysisLimit]
            if (replyId != null) args.push(replyId)
            return await this.mvm.feval('matlabls.handlers.indexing.parseInfoFromDocument', 1, args)
        }

        try {
            const localReply = process.platform === 'win32' && this.matlabLifecycleManager.isLocalSession
            const response = localReply
                ? await withLocalReply(request, value => ({ codeInfo: value as CodeInfo }))
                : await request()
            if (response == null || 'error' in response) {
                const msg = response?.error?.msg != null ? String(response.error.msg) : 'MVM error while parsing file'
                Logger.error('Error received while parsing file:')
                Logger.error(msg)
                return { status: 'error', errorInfo: msg }
            }

            const codeInfo: CodeInfo = 'codeInfo' in response ? response.codeInfo : parse(response.result[0])

            if (codeInfo.errorInfo != null && codeInfo.errorInfo.length > 0) {
                return { status: 'error', errorInfo: codeInfo.errorInfo }
            }

            this.parseContexts.set(codeInfo, { session, analysisLimit })
            return { status: 'ok', codeInfo }
        } catch (err) {
            const msg = String(err)
            Logger.error('Error caught while parsing file:')
            Logger.error(msg)
            return { status: 'error', errorInfo: msg }
        }
    }
}
