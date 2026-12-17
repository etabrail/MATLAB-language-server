// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { TrackedFileInfoView } from './FileInfoIndex'
import WorkspaceIndexer, { WorkspaceIndexState } from './WorkspaceIndexer'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import { Settings } from '../lifecycle/ConfigurationManager'
import PathResolver from '../providers/navigation/PathResolver'
import { computeRawByteSha256 } from './Indexer'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    joinNormalizedPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'

export type ClassFolderRelation = 'direct_method' | 'private_helper' | 'none'

/**
 * Classifies how `uri` relates to an `@ClassName` folder under MATLAB OOP rules:
 * - `'direct_method'`: `.m` file directly inside `@ClassName/`
 * - `'private_helper'`: `.m` file directly inside `@ClassName/private/` (has access to
 *   private static methods, private instance methods, and private properties of `@ClassName`)
 * - `'none'`: unrelated nested descendants (e.g. `@ClassName/nested/foo.m`) or outside files
 */
export function classifyClassFolderRelation (uri: string, classDefFolder: string): ClassFolderRelation {
    if (!FileNameUtils.isMFile(uri)) {
        return 'none'
    }
    const fileFs = tryGetNormalizedFsPath(uri)
    const folderFs = tryGetNormalizedFsPath(classDefFolder)
    if (fileFs == null || folderFs == null) {
        return 'none'
    }
    const fileDir = dirnameNormalizedPath(fileFs)
    const normalizeCase = (p: string): string => process.platform === 'win32' ? p.toLowerCase() : p
    const normFileDir = normalizeCase(fileDir)
    const normFolder = normalizeCase(folderFs)
    if (normFileDir === normFolder) {
        return 'direct_method'
    }
    const normPrivateDir = normalizeCase(joinNormalizedPath(folderFs, 'private'))
    if (normFileDir === normPrivateDir) {
        return 'private_helper'
    }
    return 'none'
}

export interface OpenFileSnapshotRecord {
    readonly generation: number
    readonly version: number
    readonly rawByteSha256?: string
}

/**
 * Immutable consistency snapshot shared across cross-file references, class-hierarchy
 * analysis, implementation lookup, safe-delete planning, and cross-file rename planning.
 *
 * Captures:
 * - Workspace index epoch AND synchronous mutationEpoch (catching watched-file events
 *   before async indexing awaits complete)
 * - MATLAB path epoch AND PathResolver cacheEpoch
 * - All open document versions & lifecycle generations (plus raw-byte SHA-256 when requested)
 * - All indexed closed-file generations (plus raw-byte SHA-256 & scannedFileSetDigest when requested)
 * - Optional `@Class` folder generations for class-scoped queries
 */
export interface WorkspaceAnalysisSnapshot {
    readonly workspaceEpoch: number
    readonly mutationEpoch: number
    readonly indexContentRevision: number
    readonly pathEpoch: number
    readonly resolverCacheEpoch: number
    readonly openFiles: ReadonlyMap<string, OpenFileSnapshotRecord>
    readonly closedFileGenerations: ReadonlyMap<string, number>
    readonly closedFileHashes?: ReadonlyMap<string, string | undefined>
    readonly scannedFileSetDigest?: string
    readonly classDefFolder?: string
    readonly classFileGenerations?: ReadonlyMap<string, number>
}

export interface WorkspaceAnalysisSnapshotDependencies {
    readonly workspaceIndexer: Pick<WorkspaceIndexer, 'getState'> & Partial<Pick<WorkspaceIndexer, 'getMutationEpoch'>>
    readonly pathSynchronizer: Pick<PathSynchronizer, 'getPathEpoch'>
    readonly pathResolver?: Partial<Pick<PathResolver, 'getCacheEpoch'>>
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
}

export interface CaptureWorkspaceSnapshotOptions {
    /** Keep discovery and its watcher revision together across asynchronous preparation. */
    readonly workspaceState?: Pick<WorkspaceIndexState, 'epoch' | 'mutationEpoch'>
    readonly pathEpoch?: number
    readonly classDefFolder?: string
    /**
     * When true, captures raw-byte SHA-256 hashes for open & closed entries and
     * computes a deterministic `scannedFileSetDigest` (for mutation plans only;
     * omitted on read-only queries to avoid unnecessary hashing).
     */
    readonly includeContentHashes?: boolean
    /**
     * Optional explicit set of canonical file keys to bind into `scannedFileSetDigest`.
     * Defaults to the union of captured open and closed file keys.
     */
    readonly scannedFileKeys?: ReadonlySet<string>
}

function readMutationEpoch (deps: WorkspaceAnalysisSnapshotDependencies): number {
    if (typeof deps.workspaceIndexer.getMutationEpoch === 'function') {
        return deps.workspaceIndexer.getMutationEpoch()
    }
    return deps.workspaceIndexer.getState().mutationEpoch ?? 0
}

function readResolverCacheEpoch (deps: WorkspaceAnalysisSnapshotDependencies): number {
    if (typeof deps.pathResolver?.getCacheEpoch === 'function') {
        return deps.pathResolver.getCacheEpoch()
    }
    return 0
}

function compareUtf16CodeUnits (a: string, b: string): number {
    if (a < b) {
        return -1
    }
    if (a > b) {
        return 1
    }
    return 0
}

function writeLengthPrefixedUtf8 (hash: crypto.Hash, value: string): void {
    const bytes = Buffer.from(value, 'utf8')
    const lenBuf = Buffer.allocUnsafe(4)
    lenBuf.writeUInt32BE(bytes.length, 0)
    hash.update(lenBuf)
    hash.update(bytes)
}

/**
 * Computes a deterministic, locale-independent, unambiguously framed SHA-256 digest
 * over UTF-16 code-unit sorted `(canonicalKey, lifecycle, rawByteSha256)` tuples
 * representing the scanned file set of an analysis snapshot.
 */
export function computeScannedFileSetDigest (
    fileKeys: Iterable<string>,
    openFiles: ReadonlyMap<string, OpenFileSnapshotRecord>,
    closedFileHashes: ReadonlyMap<string, string | undefined>
): string {
    const sortedKeys = Array.from(new Set(fileKeys)).sort(compareUtf16CodeUnits)
    const hash = crypto.createHash('sha256')
    const countBuf = Buffer.allocUnsafe(4)
    countBuf.writeUInt32BE(sortedKeys.length, 0)
    hash.update(countBuf)
    for (const key of sortedKeys) {
        const openRec = openFiles.get(key)
        const fileHash = openRec != null
            ? (openRec.rawByteSha256 ?? '<missing>')
            : (closedFileHashes.get(key) ?? '<missing>')
        const lifecycle = openRec != null ? `open:${openRec.version}` : 'closed'
        writeLengthPrefixedUtf8(hash, key)
        writeLengthPrefixedUtf8(hash, lifecycle)
        writeLengthPrefixedUtf8(hash, fileHash)
    }
    return hash.digest('hex')
}

/**
 * Captures an immutable `WorkspaceAnalysisSnapshot` of the current workspace, path,
 * resolver cache, index content revision, open documents, and closed file generations.
 */
export function captureWorkspaceAnalysisSnapshot (
    deps: WorkspaceAnalysisSnapshotDependencies,
    options: CaptureWorkspaceSnapshotOptions = {}
): WorkspaceAnalysisSnapshot {
    const workspaceEpoch = options.workspaceState?.epoch ?? deps.workspaceIndexer.getState().epoch
    const mutationEpoch = options.workspaceState?.mutationEpoch ?? readMutationEpoch(deps)
    const indexContentRevision = deps.fileInfoIndex.getContentRevision()
    const pathEpoch = options.pathEpoch ?? deps.pathSynchronizer.getPathEpoch()
    const resolverCacheEpoch = readResolverCacheEpoch(deps)
    const includeContentHashes = options.includeContentHashes === true

    const openFiles = new Map<string, OpenFileSnapshotRecord>()
    for (const doc of deps.documentManager.all()) {
        const key = canonicalFileKey(doc.uri)
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        const generation = entry?.generation ?? -1
        let rawByteSha256: string | undefined
        if (includeContentHashes) {
            rawByteSha256 = entry?.rawByteSha256 ?? computeRawByteSha256(Buffer.from(doc.getText(), 'utf8'))
        }
        openFiles.set(key, {
            generation,
            version: doc.version,
            rawByteSha256
        })
    }

    const closedFileGenerations = new Map<string, number>()
    const closedFileHashes = includeContentHashes ? new Map<string, string | undefined>() : undefined
    const classFileGenerations = options.classDefFolder != null ? new Map<string, number>() : undefined

    for (const entry of deps.fileInfoIndex.getAllEntries()) {
        if (entry.lifecycleState === 'closed' && !openFiles.has(entry.canonicalKey)) {
            closedFileGenerations.set(entry.canonicalKey, entry.generation)
            if (closedFileHashes != null) {
                closedFileHashes.set(entry.canonicalKey, entry.rawByteSha256)
            }
        }
        if (options.classDefFolder != null && classFileGenerations != null) {
            if (classifyClassFolderRelation(entry.uri, options.classDefFolder) !== 'none') {
                classFileGenerations.set(entry.canonicalKey, entry.generation)
            }
        }
    }

    let scannedFileSetDigest: string | undefined
    if (includeContentHashes && closedFileHashes != null) {
        const keys: Iterable<string> = options.scannedFileKeys ?? [
            ...openFiles.keys(),
            ...closedFileGenerations.keys()
        ]
        scannedFileSetDigest = computeScannedFileSetDigest(keys, openFiles, closedFileHashes)
    }

    return {
        workspaceEpoch,
        mutationEpoch,
        indexContentRevision,
        pathEpoch,
        resolverCacheEpoch,
        openFiles,
        closedFileGenerations,
        closedFileHashes,
        scannedFileSetDigest,
        classDefFolder: options.classDefFolder,
        classFileGenerations
    }
}

/**
 * Verifies that none of the epochs, index content revision, open document
 * versions/generations, closed file generations, or `@Class` aggregate file
 * generations have changed since `snapshot` was captured.
 */
export function isWorkspaceAnalysisSnapshotUnchanged (
    snapshot: WorkspaceAnalysisSnapshot,
    deps: WorkspaceAnalysisSnapshotDependencies
): boolean {
    if (deps.workspaceIndexer.getState().epoch !== snapshot.workspaceEpoch) {
        return false
    }
    if (readMutationEpoch(deps) !== snapshot.mutationEpoch) {
        return false
    }
    if (deps.fileInfoIndex.getContentRevision() !== snapshot.indexContentRevision) {
        return false
    }
    if (deps.pathSynchronizer.getPathEpoch() !== snapshot.pathEpoch) {
        return false
    }
    if (readResolverCacheEpoch(deps) !== snapshot.resolverCacheEpoch) {
        return false
    }

    const currentDocs = deps.documentManager.all()
    if (currentDocs.length !== snapshot.openFiles.size) {
        return false
    }
    const openKeys = new Set<string>()
    for (const doc of currentDocs) {
        const key = canonicalFileKey(doc.uri)
        openKeys.add(key)
        const expected = snapshot.openFiles.get(key)
        if (expected == null || expected.version !== doc.version) {
            return false
        }
        const actualGen = deps.fileInfoIndex.getEntryByCanonicalKey(key)?.generation ?? -1
        if (expected.generation !== actualGen) {
            return false
        }
    }

    let closedCount = 0
    let classCount = 0
    for (const entry of deps.fileInfoIndex.getAllEntries()) {
        if (entry.lifecycleState === 'closed' && !openKeys.has(entry.canonicalKey)) {
            closedCount += 1
            const expectedGen = snapshot.closedFileGenerations.get(entry.canonicalKey)
            if (expectedGen !== entry.generation) {
                return false
            }
        }
        if (snapshot.classDefFolder != null && snapshot.classFileGenerations != null) {
            if (classifyClassFolderRelation(entry.uri, snapshot.classDefFolder) !== 'none') {
                classCount += 1
                const expectedClassGen = snapshot.classFileGenerations.get(entry.canonicalKey)
                if (expectedClassGen !== entry.generation) {
                    return false
                }
            }
        }
    }

    if (closedCount !== snapshot.closedFileGenerations.size) {
        return false
    }
    if (snapshot.classFileGenerations != null && classCount !== snapshot.classFileGenerations.size) {
        return false
    }

    return true
}

export interface EligibleWorkspaceFilesResult {
    readonly keysToIndex: ReadonlySet<string>
    readonly discoveryError?: string
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface CollectEligibleWorkspaceKeysDeps {
    readonly documentManager: TextDocuments<TextDocument>
    readonly fileInfoIndex: FileInfoIndex
    readonly workspaceIndexer: Pick<WorkspaceIndexer, 'isUriEligibleForWorkspace'>
    readonly trackedView?: TrackedFileInfoView
}

/**
 * Reconciles workspace-discovered eligible file keys with currently open MATLAB documents
 * and merges failed/skipped file sets (favoring currently indexed open buffer versions).
 */
export function collectEligibleWorkspaceKeys (
    wsState: WorkspaceIndexState,
    config: Settings,
    deps: CollectEligibleWorkspaceKeysDeps
): EligibleWorkspaceFilesResult {
    const keysToIndex = new Set<string>(wsState.eligibleFileKeys)
    const extraOpenFailedByKey = new Map<string, string>()
    const extraOpenSkippedByKey = new Map<string, string>()
    const eligibleOpenOkKeys = new Set<string>()

    for (const doc of deps.documentManager.all()) {
        const canonicalDocUri = toCanonicalFileUri(doc.uri)
        const docKey = canonicalFileKey(canonicalDocUri)
        const isDiscovered = keysToIndex.has(docKey)
        const isEligibleOpen = isDiscovered || (
            (doc.languageId === 'matlab' || FileNameUtils.isMFile(canonicalDocUri)) &&
            typeof deps.workspaceIndexer.isUriEligibleForWorkspace === 'function' &&
            deps.workspaceIndexer.isUriEligibleForWorkspace(canonicalDocUri, config)
        )
        if (!isEligibleOpen) {
            continue
        }
        keysToIndex.add(docKey)
        const entry = deps.trackedView != null
            ? deps.trackedView.getEntryByCanonicalKey(docKey)
            : deps.fileInfoIndex.getEntryByCanonicalKey(docKey)
        const isCurrentVersion = entry != null &&
            (entry.lifecycleState !== 'open' || entry.indexedOpenVersion === doc.version)
        if (isCurrentVersion && entry.status === 'ok' && entry.codeInfo != null) {
            eligibleOpenOkKeys.add(docKey)
        } else if (isCurrentVersion && entry.status === 'skippedSizeLimit') {
            extraOpenSkippedByKey.set(docKey, canonicalDocUri)
        } else {
            extraOpenFailedByKey.set(docKey, canonicalDocUri)
        }
    }

    const mergedSkippedByKey = new Map<string, string>()
    for (const u of wsState.skippedFiles) {
        const k = canonicalFileKey(u)
        if (!eligibleOpenOkKeys.has(k) && !extraOpenFailedByKey.has(k)) {
            mergedSkippedByKey.set(k, toCanonicalFileUri(u))
        }
    }
    for (const [k, u] of extraOpenSkippedByKey.entries()) {
        mergedSkippedByKey.set(k, u)
    }

    const mergedFailedByKey = new Map<string, string>()
    for (const u of wsState.failedFiles) {
        const k = canonicalFileKey(u)
        if (!eligibleOpenOkKeys.has(k) && !mergedSkippedByKey.has(k)) {
            mergedFailedByKey.set(k, toCanonicalFileUri(u))
        }
    }
    for (const [k, u] of extraOpenFailedByKey.entries()) {
        mergedFailedByKey.set(k, u)
    }

    return {
        keysToIndex,
        discoveryError: wsState.state === 'partial'
            ? wsState.error ?? (mergedFailedByKey.size === 0 && mergedSkippedByKey.size === 0
                ? 'Workspace indexing completed with partial results.'
                : undefined)
            : undefined,
        failedFiles: Array.from(mergedFailedByKey.values()).sort(),
        skippedFiles: Array.from(mergedSkippedByKey.values()).sort()
    }
}
