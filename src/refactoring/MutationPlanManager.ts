// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import {
    CreateFile,
    DeleteFile,
    ErrorCodes,
    RenameFile,
    ResponseError,
    TextDocumentEdit,
    TextDocuments,
    WorkspaceEdit
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from '../indexing/FileInfoIndex'
import DocumentIndexer from '../indexing/DocumentIndexer'
import WorkspaceIndexer from '../indexing/WorkspaceIndexer'
import Indexer, { computeRawByteSha256 } from '../indexing/Indexer'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import PathResolver from '../providers/navigation/PathResolver'
import { ExternalClassMetadataProvider } from '../indexing/ClassHierarchyIndex'
import ConfigurationManager from '../lifecycle/ConfigurationManager'
import { isWorkspaceAnalysisSnapshotUnchanged, WorkspaceAnalysisSnapshot } from '../indexing/WorkspaceAnalysisSnapshot'
import { ConsistencyInvalidatedError } from '../indexing/MatlabNavigationSession'
import WorkspaceIgnoreMatcher from '../utils/WorkspaceIgnoreMatcher'
import * as FileNameUtils from '../utils/FileNameUtils'
import {
    canonicalFileKey,
    isPathWithinFolder,
    joinNormalizedPath,
    normalizeFileSystemPath,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { BoundSymbolTarget, parseNonEmptyCanonicalFileUri } from '../providers/navigation/MatlabNavigationProtocol'

export type MutationOperationKind = 'safe_delete' | 'rename'

export interface MutationPlanToken {
    readonly planId: string
    readonly editDigest: string
    readonly touchedFileHashes: Readonly<Record<string, string>>
    readonly touchedDirectoryUris: readonly string[]
}

export interface ValidatePlanFreshnessParams {
    readonly planId: string
    readonly editDigest: string
}

export type StalePlanReasonCode =
    | 'plan_inactive'
    | 'digest_mismatch'
    | 'path_changed'
    | 'workspace_roots_changed'
    | 'open_documents_changed'
    | 'disk_content_changed'
    | 'touched_file_mismatch'
    | 'workspace_changed'
    | 'unverified_symlink'
    | 'file_set_changed'
    | 'directory_changed'
    | 'rename_destination_changed'

interface StalePlan {
    readonly outcome: 'stale'
    readonly reasonCode: StalePlanReasonCode
    readonly affectedUris: readonly string[]
}

export type ValidatePlanFreshnessResult =
    | { readonly outcome: 'fresh', readonly sealedPlanId: string }
    | StalePlan

export interface SyncAfterWorkspaceMutationParams {
    readonly changedUris: readonly string[]
}

export type SyncFailureReasonCode = 'index_incomplete' | 'index_mismatch' | 'workspace_changed' | 'sync_failed'

export type SyncAfterWorkspaceMutationResult =
    | { readonly outcome: 'synced', readonly workspaceEpoch: number, readonly pathEpoch: number }
    | { readonly outcome: 'failed', readonly reasonCode: SyncFailureReasonCode, readonly affectedUris: readonly string[] }

/** Only file identities belong in diagnostics. An untitled buffer can still invalidate a plan. */
function affectedFileUris (uris: readonly string[]): string[] {
    const files = new Map<string, string>()
    for (const uri of uris) {
        if (tryGetNormalizedFsPath(uri) == null) continue
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        if (!files.has(key)) files.set(key, canonical)
    }
    return [...files.values()].sort()
}

function stalePlan (reasonCode: StalePlanReasonCode, uris: readonly string[] = []): StalePlan {
    return { outcome: 'stale', reasonCode, affectedUris: affectedFileUris(uris) }
}

function failedSync (reasonCode: SyncFailureReasonCode, uris: readonly string[]): SyncAfterWorkspaceMutationResult {
    return { outcome: 'failed', reasonCode, affectedUris: affectedFileUris(uris) }
}

export interface MutationPlanManagerDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly documentIndexer: DocumentIndexer
    readonly workspaceIndexer: WorkspaceIndexer
    readonly indexer: Indexer
    readonly pathSynchronizer: PathSynchronizer
    readonly pathResolver: PathResolver
    readonly externalMetadataProvider?: ExternalClassMetadataProvider & { invalidateCache?: () => void }
    readonly renameEnvProvider?: { invalidatePathCache?: () => void }
    readonly workspaceIndexTimeoutMs?: number
}

export interface ExpectedClassFolderTree {
    readonly rootFsPath: string
    readonly rootUri: string
    readonly allowedFileFsPath: string
    readonly expectedEmptySubdirUris: readonly string[]
}

export interface ExpectedRenamedDirTree {
    readonly rootFsPath: string
    readonly rootUri: string
    readonly expectedFileHashesByKey: ReadonlyMap<string, string>
    readonly expectedSubdirKeys: ReadonlySet<string>
    /** Original on-disk URI spelling for every expected subdirectory (case preserved). */
    readonly expectedSubdirUris: readonly string[]
}

export interface ExpectedAbsentDestination {
    readonly uri: string
    readonly fsPath: string
    /** Present only for case-only renames on case-insensitive volumes where destination aliases source. */
    readonly caseOnlySourceFsPath?: string
}

interface PlanOpenFileRecord {
    readonly uri: string
    readonly canonicalKey: string
    readonly version: number
    readonly generation: number
    readonly openRawSha256: string
    readonly openNormalizedSha256: string
    readonly planningDiskExists: boolean
    readonly planningDiskRawSha256?: string
    readonly planningDiskMatchesBuffer: boolean
    readonly isEligibleInWorkspace: boolean
}

interface MutationPlanEvidence {
    readonly operation: MutationOperationKind
    readonly target: BoundSymbolTarget
    readonly newName?: string
    readonly editDigest: string
    readonly allowedWorkspaceRoots: readonly string[]
    readonly allowedWorkspaceRootRealpaths: ReadonlyMap<string, string>
    readonly touchedFileHashesByKey: ReadonlyMap<string, string>
    readonly scannedFileSetDigest: string
    readonly eligibleDiskKeys: ReadonlySet<string>
    readonly closedFileHashes: ReadonlyMap<string, string>
    readonly openFileRecords: ReadonlyMap<string, PlanOpenFileRecord>
    readonly expectedClassFolderTrees: readonly ExpectedClassFolderTree[]
    readonly expectedRenamedDirTrees: readonly ExpectedRenamedDirTree[]
    readonly expectedAbsentDestinations: readonly ExpectedAbsentDestination[]
    readonly workspaceEpoch: number
    readonly mutationEpoch: number
    readonly indexContentRevision: number
    readonly pathEpoch: number
    readonly resolverCacheEpoch: number
}

/** Evidence for one attempt, valid only until the workspace changes or plans are revoked. */
export interface PreparedMutationPlan {
    readonly revision: symbol
    readonly snapshot: WorkspaceAnalysisSnapshot
    readonly evidence: MutationPlanEvidence
    readonly touchedFileHashes: Readonly<Record<string, string>>
    readonly touchedDirectoryUris: readonly string[]
}

interface StoredMutationPlan extends MutationPlanEvidence {
    readonly planId: string
    readonly createdAtMs: number
}

export type PrepareMutationPlanInput = {
    readonly target: BoundSymbolTarget
    readonly workspaceEdit: WorkspaceEdit
    readonly snapshot: WorkspaceAnalysisSnapshot
    readonly eligibleWorkspaceKeys: ReadonlySet<string>
} & (
    | { readonly operation: 'rename', readonly newName: string }
    | { readonly operation: 'safe_delete', readonly expectedClassFolderTrees?: readonly ExpectedClassFolderTree[] }
)

const MAX_STORED_PLANS = 64
const PLAN_TTL_MS = 5 * 60 * 1000 // 5 minutes
const DEFAULT_SYNC_TIMEOUT_MS = 60_000

/**
 * Produces a deterministic canonical JSON representation (recursively sorting object
 * keys, preserving array order, omitting undefined properties) for stable SHA-256 digests.
 */
function canonicalJsonValue (value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
        return value
    }
    if (Array.isArray(value)) {
        return value.map(item => canonicalJsonValue(item))
    }
    const obj = value as Record<string, unknown>
    const sortedKeys = Object.keys(obj).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)))
    const out: Record<string, unknown> = {}
    for (const k of sortedKeys) {
        if (obj[k] !== undefined) {
            out[k] = canonicalJsonValue(obj[k])
        }
    }
    return out
}

export function computeWorkspaceEditDigest (edit: WorkspaceEdit): string {
    const serialized = JSON.stringify(canonicalJsonValue(edit))
    return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex')
}

function isTextDocumentEdit (change: unknown): change is TextDocumentEdit {
    return change != null && typeof change === 'object' && 'textDocument' in change && 'edits' in change
}

function isCreateFile (change: unknown): change is CreateFile {
    return change != null && typeof change === 'object' && (change as { kind?: unknown }).kind === 'create'
}

function isRenameFile (change: unknown): change is RenameFile {
    return change != null && typeof change === 'object' && (change as { kind?: unknown }).kind === 'rename'
}

function isDeleteFile (change: unknown): change is DeleteFile {
    return change != null && typeof change === 'object' && (change as { kind?: unknown }).kind === 'delete'
}

/**
 * Collects all existing source file URIs touched by a WorkspaceEdit (text edits,
 * deleted files, rename sources). Excludes newly created destinations and directories.
 */
function collectTouchedSourceFileUris (edit: WorkspaceEdit): string[] {
    const uris: string[] = []
    const seen = new Set<string>()
    const add = (rawUri: string): void => {
        const canonical = toCanonicalFileUri(rawUri)
        const key = canonicalFileKey(canonical)
        if (!seen.has(key)) {
            seen.add(key)
            uris.push(canonical)
        }
    }

    if (Array.isArray(edit.documentChanges)) {
        for (const change of edit.documentChanges) {
            if (isTextDocumentEdit(change)) {
                add(change.textDocument.uri)
            } else if (isDeleteFile(change)) {
                add(change.uri)
            } else if (isRenameFile(change)) {
                add(change.oldUri)
            } else if (isCreateFile(change)) {
                // Created files do not exist prior to apply
            }
        }
    } else if (edit.changes != null) {
        for (const uri of Object.keys(edit.changes)) {
            add(uri)
        }
    }

    return uris
}

function computeNormalizedSha256 (text: string): string {
    return computeRawByteSha256(Buffer.from(normalizeMatlabSourceText(text), 'utf8'))
}

function isMissingFsError (err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
}

type DiskHashReadResult =
    | { readonly status: 'ok', readonly rawSha256: string, readonly normalizedSha256: string }
    | { readonly status: 'missing' }
    | { readonly status: 'not_file' }

/**
 * Reads exact raw-byte and normalized SHA-256 hashes from disk, distinguishing
 * `ENOENT`/`ENOTDIR` (missing/stale) from hard I/O failures (`EACCES`, `EIO`, etc.)
 * which throw an LSP `ResponseError(ErrorCodes.InternalError)`.
 */
async function readFileRawSha256Strict (fsPath: string): Promise<DiskHashReadResult> {
    try {
        const lstat = await fs.lstat(fsPath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
            return { status: 'not_file' }
        }
        const buf = await fs.readFile(fsPath)
        return {
            status: 'ok',
            rawSha256: computeRawByteSha256(buf),
            normalizedSha256: computeNormalizedSha256(buf.toString('utf8'))
        }
    } catch (err: unknown) {
        if (err instanceof ResponseError) {
            throw err
        }
        if (isMissingFsError(err)) {
            return { status: 'missing' }
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Failed to read a file during freshness verification.'
        )
    }
}

const MAX_CLASS_TREE_SEAL_ENTRIES = 1000

/**
 * Re-verifies the complete filesystem tree of an `@Class` folder bound into a mutation plan
 * (rejecting symlinks, non-`.m` additions, extra files, or directory tree drift).
 * Hard I/O errors throw `ResponseError(ErrorCodes.InternalError)`.
 */
async function verifyExpectedClassFolderTree (
    tree: ExpectedClassFolderTree
): Promise<boolean> {
    const normalizedRoot = normalizeFileSystemPath(tree.rootFsPath)
    const normalizedAllowed = normalizeFileSystemPath(tree.allowedFileFsPath)
    const compareKey = (p: string): string => process.platform === 'win32' ? p.toLowerCase() : p
    const allowedKey = compareKey(normalizedAllowed)

    let rootLstat
    try {
        rootLstat = await fs.lstat(normalizedRoot)
    } catch (err: unknown) {
        if (isMissingFsError(err)) {
            return false
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Failed to inspect the class folder during freshness verification.'
        )
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        return false
    }

    const foundSubdirKeys = new Set<string>()
    let foundAllowedFile = false
    let entryCount = 0

    const walk = async (dirFsPath: string): Promise<boolean> => {
        let entries
        try {
            entries = await fs.readdir(dirFsPath, { withFileTypes: true })
        } catch (err: unknown) {
            if (isMissingFsError(err)) {
                return false
            }
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Failed to enumerate the class folder during freshness verification.'
            )
        }
        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_CLASS_TREE_SEAL_ENTRIES) {
                return false
            }
            if (entry.isSymbolicLink()) {
                return false
            }
            const childPath = joinNormalizedPath(dirFsPath, entry.name)
            if (entry.isDirectory()) {
                foundSubdirKeys.add(canonicalFileKey(childPath))
                if (!(await walk(childPath))) {
                    return false
                }
            } else if (entry.isFile()) {
                if (compareKey(normalizeFileSystemPath(childPath)) === allowedKey) {
                    foundAllowedFile = true
                } else {
                    return false
                }
            } else {
                return false
            }
        }
        return true
    }

    if (!(await walk(normalizedRoot))) {
        return false
    }
    if (!foundAllowedFile) {
        return false
    }

    const expectedSubdirKeys = new Set(tree.expectedEmptySubdirUris.map(u => canonicalFileKey(u)))
    if (foundSubdirKeys.size !== expectedSubdirKeys.size) {
        return false
    }
    for (const k of expectedSubdirKeys) {
        if (!foundSubdirKeys.has(k)) {
            return false
        }
    }

    return true
}

function isCaseOnlyRenamePair (oldFsPath: string, newFsPath: string): boolean {
    const normOld = normalizeFileSystemPath(oldFsPath)
    const normNew = normalizeFileSystemPath(newFsPath)
    const oldDir = path.dirname(normOld)
    const newDir = path.dirname(normNew)
    const oldBase = path.basename(normOld)
    const newBase = path.basename(normNew)
    const sameParent = process.platform === 'win32'
        ? oldDir.toLowerCase() === newDir.toLowerCase()
        : oldDir === newDir
    return sameParent && oldBase !== newBase && oldBase.toLowerCase() === newBase.toLowerCase()
}

async function captureRenamedDirTreeSnapshot (
    dirUri: string,
    dirFsPath: string,
    openFileRecords: ReadonlyMap<string, PlanOpenFileRecord>,
    closedFileHashes: ReadonlyMap<string, string>
): Promise<{ ok: true, tree: ExpectedRenamedDirTree, fileHashesByUri: Array<{ uri: string, sha256: string }> } | { ok: false }> {
    const normalizedRoot = normalizeFileSystemPath(dirFsPath)
    let rootLstat
    try {
        rootLstat = await fs.lstat(normalizedRoot)
    } catch {
        return { ok: false }
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        return { ok: false }
    }

    const expectedFileHashesByKey = new Map<string, string>()
    const expectedSubdirKeys = new Set<string>()
    const expectedSubdirUris: string[] = []
    const fileHashesByUri: Array<{ uri: string, sha256: string }> = []
    let entryCount = 0

    const walk = async (curDir: string): Promise<boolean> => {
        let entries
        try {
            entries = await fs.readdir(curDir, { withFileTypes: true })
        } catch {
            return false
        }
        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_CLASS_TREE_SEAL_ENTRIES || entry.isSymbolicLink()) {
                return false
            }
            const childPath = joinNormalizedPath(curDir, entry.name)
            const childUri = toCanonicalFileUri(childPath)
            const childKey = canonicalFileKey(childUri)
            if (entry.isDirectory()) {
                expectedSubdirKeys.add(childKey)
                expectedSubdirUris.push(childUri)
                if (!(await walk(childPath))) {
                    return false
                }
            } else if (entry.isFile()) {
                let sha256: string | undefined
                const openRec = openFileRecords.get(childKey)
                if (openRec != null) {
                    sha256 = (openRec.planningDiskMatchesBuffer && openRec.planningDiskRawSha256 != null)
                        ? openRec.planningDiskRawSha256
                        : openRec.openRawSha256
                } else {
                    sha256 = closedFileHashes.get(childKey)
                }
                if (sha256 == null) {
                    try {
                        const diskInfo = await readFileRawSha256Strict(childPath)
                        if (diskInfo.status !== 'ok') {
                            return false
                        }
                        sha256 = diskInfo.rawSha256
                    } catch {
                        return false
                    }
                }
                expectedFileHashesByKey.set(childKey, sha256)
                fileHashesByUri.push({ uri: childUri, sha256 })
            } else {
                return false
            }
        }
        return true
    }

    if (!(await walk(normalizedRoot))) {
        return { ok: false }
    }

    return {
        ok: true,
        tree: {
            rootFsPath: normalizedRoot,
            rootUri: toCanonicalFileUri(dirUri),
            expectedFileHashesByKey,
            expectedSubdirKeys,
            expectedSubdirUris
        },
        fileHashesByUri
    }
}

async function verifyExpectedRenamedDirTree (
    tree: ExpectedRenamedDirTree,
    openKeys: ReadonlySet<string>
): Promise<boolean> {
    const normalizedRoot = normalizeFileSystemPath(tree.rootFsPath)
    let rootLstat
    try {
        rootLstat = await fs.lstat(normalizedRoot)
    } catch (err: unknown) {
        if (isMissingFsError(err)) {
            return false
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Failed to inspect the rename source directory during freshness verification.'
        )
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        return false
    }

    const foundFileKeys = new Set<string>()
    const foundSubdirKeys = new Set<string>()
    let entryCount = 0

    const walk = async (curDir: string): Promise<boolean> => {
        let entries
        try {
            entries = await fs.readdir(curDir, { withFileTypes: true })
        } catch (err: unknown) {
            if (isMissingFsError(err)) {
                return false
            }
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Failed to enumerate the rename source directory during freshness verification.'
            )
        }
        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_CLASS_TREE_SEAL_ENTRIES) {
                return false
            }
            if (entry.isSymbolicLink()) {
                return false
            }
            const childPath = joinNormalizedPath(curDir, entry.name)
            const childKey = canonicalFileKey(childPath)
            if (entry.isDirectory()) {
                foundSubdirKeys.add(childKey)
                if (!(await walk(childPath))) {
                    return false
                }
            } else if (entry.isFile()) {
                foundFileKeys.add(childKey)
                const expectedHash = tree.expectedFileHashesByKey.get(childKey)
                if (expectedHash == null) {
                    return false
                }
                if (!openKeys.has(childKey)) {
                    const diskInfo = await readFileRawSha256Strict(childPath)
                    if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedHash) {
                        return false
                    }
                }
            } else {
                return false
            }
        }
        return true
    }

    if (!(await walk(normalizedRoot))) {
        return false
    }
    if (foundFileKeys.size !== tree.expectedFileHashesByKey.size) {
        return false
    }
    for (const k of tree.expectedFileHashesByKey.keys()) {
        if (!foundFileKeys.has(k)) {
            return false
        }
    }
    if (foundSubdirKeys.size !== tree.expectedSubdirKeys.size) {
        return false
    }
    for (const k of tree.expectedSubdirKeys) {
        if (!foundSubdirKeys.has(k)) {
            return false
        }
    }
    return true
}

/**
 * Stores verified plans and checks workspace freshness before and after edits.
 */
export default class MutationPlanManager {
    private readonly plans = new Map<string, StoredMutationPlan>()
    private revision = Symbol('mutation plan revision')

    constructor (private readonly deps: MutationPlanManagerDependencies) {}

    /**
     * Clears all stored mutation plans (e.g. on MATLAB disconnect or after workspace mutation).
     */
    clearAllPlans (): void {
        this.revision = Symbol('mutation plan revision')
        this.plans.clear()
    }

    /**
     * Evicts expired plans and makes room for one new plan in insertion order.
     */
    private prunePlans (nowMs: number): void {
        for (const [id, plan] of Array.from(this.plans.entries())) {
            if (nowMs - plan.createdAtMs > PLAN_TTL_MS) {
                this.plans.delete(id)
            }
        }
        while (this.plans.size >= MAX_STORED_PLANS) {
            const oldestKey = this.plans.keys().next().value
            if (oldestKey == null) {
                break
            }
            this.plans.delete(oldestKey)
        }
    }

    /** Collect evidence without consuming a plan slot. Return null if a required hash is unavailable. */
    async preparePlan (input: PrepareMutationPlanInput): Promise<PreparedMutationPlan | null> {
        const revision = this.revision
        const { snapshot, workspaceEdit, eligibleWorkspaceKeys } = input
        if (snapshot.scannedFileSetDigest == null || snapshot.closedFileHashes == null) {
            return null
        }

        const workspaceRoots = this.deps.workspaceIndexer.getWorkspaceFolderUris().map(u => toCanonicalFileUri(u))
        const allowedWorkspaceRootRealpaths = new Map<string, string>()
        for (const rootUri of workspaceRoots) {
            const rootFsPath = tryGetNormalizedFsPath(rootUri)
            if (rootFsPath == null) {
                return null
            }
            try {
                const realRoot = normalizeFileSystemPath(await fs.realpath(rootFsPath))
                allowedWorkspaceRootRealpaths.set(canonicalFileKey(rootUri), canonicalFileKey(realRoot))
            } catch {
                return null
            }
        }
        const config = await ConfigurationManager.getConfiguration()
        const ignoreMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: config.ignoredPaths,
            ignoredPathsBaseUri: config.ignoredPathsBaseUri,
            workspaceFolderUris: workspaceRoots
        })

        // Capture open file records including independent planning-time disk state for EVERY open
        // document (even dirty buffers and unsaved files) so disk drift behind open docs is caught.
        const openFileRecords = new Map<string, PlanOpenFileRecord>()
        for (const doc of this.deps.documentManager.all()) {
            const canonicalUri = toCanonicalFileUri(doc.uri)
            const key = canonicalFileKey(canonicalUri)
            const snapRec = snapshot.openFiles.get(key)
            if (snapRec == null) {
                return null
            }
            const rawText = doc.getText()
            const openRawSha256 = snapRec.rawByteSha256 ?? computeRawByteSha256(Buffer.from(rawText, 'utf8'))
            const openNormalizedSha256 = computeNormalizedSha256(rawText)
            let planningDiskExists = false
            let planningDiskRawSha256: string | undefined
            let planningDiskMatchesBuffer = false
            const fsPath = tryGetNormalizedFsPath(canonicalUri)
            if (fsPath != null) {
                let diskInfo: DiskHashReadResult
                try {
                    diskInfo = await readFileRawSha256Strict(fsPath)
                } catch {
                    return null
                }
                if (diskInfo.status === 'not_file') {
                    return null
                }
                if (diskInfo.status === 'ok') {
                    planningDiskExists = true
                    planningDiskRawSha256 = diskInfo.rawSha256
                    planningDiskMatchesBuffer = diskInfo.normalizedSha256 === openNormalizedSha256
                }
            }
            const isEligibleInWorkspace =
                FileNameUtils.isMFile(canonicalUri) &&
                workspaceRoots.some(root => isPathWithinFolder(canonicalUri, root)) &&
                !ignoreMatcher.isFileIgnored(canonicalUri)

            openFileRecords.set(key, {
                uri: canonicalUri,
                canonicalKey: key,
                version: snapRec.version,
                generation: snapRec.generation,
                openRawSha256,
                openNormalizedSha256,
                planningDiskExists,
                planningDiskRawSha256,
                planningDiskMatchesBuffer,
                isEligibleInWorkspace
            })
        }

        // Capture closed file hashes for every closed scanned file; fail closed if any hash is missing.
        const closedFileHashes = new Map<string, string>()
        for (const [key, hash] of snapshot.closedFileHashes.entries()) {
            if (openFileRecords.has(key)) {
                continue
            }
            if (hash == null || hash.length !== 64) {
                return null
            }
            closedFileHashes.set(key, hash)
        }

        // Compute touchedFileHashes (exact expected raw-byte SHA-256 on disk for every existing touched file,
        // including every regular file inside any renamed directory such as `@OldClass/`).
        const touchedFileHashes: Record<string, string> = {}
        const expectedRenamedDirTrees: ExpectedRenamedDirTree[] = []
        const expectedAbsentDestinations: ExpectedAbsentDestination[] = []
        const seenAbsentDestKeys = new Set<string>()
        const renameDirKeys = new Set<string>()
        const directorySourceUris: string[] = []

        if (Array.isArray(workspaceEdit.documentChanges)) {
            for (const change of workspaceEdit.documentChanges) {
                if (!isRenameFile(change)) {
                    continue
                }
                const oldUri = toCanonicalFileUri(change.oldUri)
                const newUri = toCanonicalFileUri(change.newUri)
                const oldFsPath = tryGetNormalizedFsPath(oldUri)
                const newFsPath = tryGetNormalizedFsPath(newUri)
                if (oldFsPath == null || newFsPath == null) {
                    return null
                }
                let oldLstat
                try {
                    oldLstat = await fs.lstat(oldFsPath)
                    if (oldLstat.isSymbolicLink()) {
                        return null
                    }
                } catch {
                    return null
                }
                const isDir = oldLstat.isDirectory()
                if (change.options?.overwrite !== true) {
                    const normOldFs = normalizeFileSystemPath(oldFsPath)
                    const normNewFs = normalizeFileSystemPath(newFsPath)
                    let caseOnlySourceFsPath: string | undefined
                    if (isCaseOnlyRenamePair(normOldFs, normNewFs)) {
                        const parentDir = path.dirname(normOldFs)
                        const oldBase = path.basename(normOldFs)
                        const newBase = path.basename(normNewFs)
                        try {
                            const dirEntries = await fs.readdir(parentDir)
                            if (!dirEntries.includes(oldBase) || dirEntries.includes(newBase)) {
                                return null
                            }
                        } catch {
                            return null
                        }
                        try {
                            const destLstat = await fs.lstat(normNewFs)
                            const isSameEntity =
                                !destLstat.isSymbolicLink() &&
                                destLstat.dev === oldLstat.dev &&
                                destLstat.ino === oldLstat.ino &&
                                (isDir || oldLstat.nlink <= 1)
                            if (!isSameEntity) {
                                return null
                            }
                            caseOnlySourceFsPath = normOldFs
                        } catch (err: unknown) {
                            if (!isMissingFsError(err)) {
                                return null
                            }
                            // Case-sensitive volume: destination does not exist now and must remain absent!
                        }
                    }
                    if (!seenAbsentDestKeys.has(normNewFs)) {
                        seenAbsentDestKeys.add(normNewFs)
                        expectedAbsentDestinations.push({
                            uri: newUri,
                            fsPath: normNewFs,
                            ...(caseOnlySourceFsPath != null ? { caseOnlySourceFsPath } : {})
                        })
                    }
                }
                if (isDir) {
                    const dirKey = canonicalFileKey(oldUri)
                    if (!renameDirKeys.has(dirKey)) {
                        renameDirKeys.add(dirKey)
                        const snap = await captureRenamedDirTreeSnapshot(oldUri, oldFsPath, openFileRecords, closedFileHashes)
                        if (!snap.ok) {
                            return null
                        }
                        expectedRenamedDirTrees.push(snap.tree)
                        for (const item of snap.fileHashesByUri) {
                            touchedFileHashes[item.uri] = item.sha256
                        }
                    }
                }
            }
        }

        for (const uri of collectTouchedSourceFileUris(workspaceEdit)) {
            const key = canonicalFileKey(uri)
            if (touchedFileHashes[uri] != null) {
                continue
            }
            const fsPath = tryGetNormalizedFsPath(uri)
            if (fsPath != null) {
                let isDir = false
                try {
                    const lstat = await fs.lstat(fsPath)
                    if (lstat.isSymbolicLink()) {
                        return null
                    }
                    isDir = lstat.isDirectory()
                } catch {
                    isDir = false
                }
                if (isDir) {
                    // Every directory source referenced by the edit must appear in the
                    // directory inventory discovered during planning (see the check below).
                    directorySourceUris.push(uri)
                    continue
                }
            }

            const openRec = openFileRecords.get(key)
            if (openRec != null) {
                touchedFileHashes[uri] = (openRec.planningDiskMatchesBuffer && openRec.planningDiskRawSha256 != null)
                    ? openRec.planningDiskRawSha256
                    : openRec.openRawSha256
                continue
            }

            const closedHash = closedFileHashes.get(key)
            if (closedHash != null) {
                touchedFileHashes[uri] = closedHash
                continue
            }

            // Fallback: read directly from disk if it's a valid existing file (e.g., non-.m or sibling file)
            if (fsPath != null) {
                let diskInfo: DiskHashReadResult
                try {
                    diskInfo = await readFileRawSha256Strict(fsPath)
                } catch {
                    return null
                }
                if (diskInfo.status === 'ok') {
                    touchedFileHashes[uri] = diskInfo.rawSha256
                    continue
                }
            }
            return null
        }

        // Build eligibleDiskKeys = all workspace eligible keys that exist on disk (closed OR open-and-on-disk).
        // Explicitly remove open files that do NOT exist on disk at planning time.
        const eligibleDiskKeys = new Set<string>(eligibleWorkspaceKeys)
        for (const openRec of openFileRecords.values()) {
            if (openRec.isEligibleInWorkspace) {
                if (openRec.planningDiskExists) {
                    eligibleDiskKeys.add(openRec.canonicalKey)
                } else {
                    eligibleDiskKeys.delete(openRec.canonicalKey)
                }
            }
        }

        const touchedFileHashesByKey = new Map<string, string>()
        for (const [uri, hash] of Object.entries(touchedFileHashes)) {
            touchedFileHashesByKey.set(canonicalFileKey(uri), hash)
        }

        // Compute touchedDirectoryUris: every original directory the edit touches, including
        // empty subdirectories, in canonical order with original on-disk URI spelling preserved
        // (matters for Windows case-only renames where the destination aliases the source).
        const expectedClassFolderTrees = input.operation === 'safe_delete' ? input.expectedClassFolderTrees ?? [] : []
        const touchedDirectoryUris: string[] = []
        const seenTouchedDirectoryKeys = new Set<string>()
        const addTouchedDirectory = (uri: string): void => {
            const key = canonicalFileKey(uri)
            if (!seenTouchedDirectoryKeys.has(key)) {
                seenTouchedDirectoryKeys.add(key)
                touchedDirectoryUris.push(toCanonicalFileUri(uri))
            }
        }
        for (const tree of expectedRenamedDirTrees) {
            addTouchedDirectory(tree.rootUri)
            for (const subdirUri of tree.expectedSubdirUris) {
                addTouchedDirectory(subdirUri)
            }
        }
        for (const classTree of expectedClassFolderTrees) {
            addTouchedDirectory(classTree.rootUri)
            for (const subdirUri of classTree.expectedEmptySubdirUris) {
                addTouchedDirectory(subdirUri)
            }
        }
        touchedDirectoryUris.sort((a, b) => {
            const keyA = canonicalFileKey(a)
            const keyB = canonicalFileKey(b)
            return keyA < keyB ? -1 : (keyA > keyB ? 1 : 0)
        })

        // Fail closed if the edit references a directory the planner did not inventory.
        for (const uri of directorySourceUris) {
            if (!seenTouchedDirectoryKeys.has(canonicalFileKey(uri))) {
                return null
            }
        }

        const evidence: MutationPlanEvidence = {
            operation: input.operation,
            target: input.target,
            ...(input.operation === 'rename' ? { newName: input.newName } : {}),
            editDigest: computeWorkspaceEditDigest(workspaceEdit),
            allowedWorkspaceRoots: workspaceRoots,
            allowedWorkspaceRootRealpaths,
            touchedFileHashesByKey,
            scannedFileSetDigest: snapshot.scannedFileSetDigest,
            eligibleDiskKeys,
            closedFileHashes,
            openFileRecords,
            expectedClassFolderTrees,
            expectedRenamedDirTrees,
            expectedAbsentDestinations,
            workspaceEpoch: snapshot.workspaceEpoch,
            mutationEpoch: snapshot.mutationEpoch,
            indexContentRevision: snapshot.indexContentRevision,
            pathEpoch: snapshot.pathEpoch,
            resolverCacheEpoch: snapshot.resolverCacheEpoch
        }
        return { revision, snapshot, evidence, touchedFileHashes, touchedDirectoryUris }
    }

    /** Verify and publish synchronously so only a successful attempt can evict another plan. */
    publishPlan (prepared: PreparedMutationPlan): MutationPlanToken {
        const { revision, snapshot, evidence, touchedFileHashes, touchedDirectoryUris } = prepared
        if (revision !== this.revision || !isWorkspaceAnalysisSnapshotUnchanged(snapshot, this.deps)) {
            throw new ConsistencyInvalidatedError('Workspace state changed before plan publication.')
        }

        const planId = crypto.randomBytes(16).toString('hex')
        const createdAtMs = Date.now()
        this.prunePlans(createdAtMs)
        this.plans.set(planId, { ...evidence, planId, createdAtMs })
        return { planId, editDigest: evidence.editDigest, touchedFileHashes, touchedDirectoryUris }
    }

    private getActivePlan (planId: string): StoredMutationPlan | undefined {
        const plan = this.plans.get(planId)
        if (plan != null && Date.now() - plan.createdAtMs > PLAN_TTL_MS) {
            this.plans.delete(planId)
            return undefined
        }
        return plan
    }

    /** Verify unchanged buffers, workspace membership, root identities and exact disk bytes. */
    async validatePlanFreshness (params: ValidatePlanFreshnessParams): Promise<ValidatePlanFreshnessResult> {
        if (
            params == null ||
            typeof params !== 'object' ||
            Array.isArray(params) ||
            Object.keys(params).length !== 2 ||
            typeof params.planId !== 'string' ||
            params.planId.trim().length === 0 ||
            typeof params.editDigest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(params.editDigest)
        ) {
            throw new ResponseError(
                ErrorCodes.InvalidParams,
                'Expected exactly planId and a SHA-256 editDigest for matlab/validatePlanFreshness.'
            )
        }
        const plan = this.getActivePlan(params.planId)
        if (plan == null) {
            return stalePlan('plan_inactive')
        }

        if (plan.editDigest !== params.editDigest) {
            return stalePlan('digest_mismatch')
        }

        // Drain pending workspace changes before comparing the snapshot.
        await this.deps.workspaceIndexer.awaitPendingMutations()

        // 2. Verify workspace roots and pathEpoch have not changed.
        if (this.deps.pathSynchronizer.getPathEpoch() !== plan.pathEpoch) {
            return stalePlan('path_changed')
        }

        const currentRoots = this.deps.workspaceIndexer.getWorkspaceFolderUris().map(u => toCanonicalFileUri(u))
        if (
            currentRoots.length !== plan.allowedWorkspaceRoots.length ||
            currentRoots.some((r, idx) => canonicalFileKey(r) !== canonicalFileKey(plan.allowedWorkspaceRoots[idx]))
        ) {
            return stalePlan('workspace_roots_changed')
        }

        const verifyWorkspaceRootRealpaths = async (): Promise<StalePlan | null> => {
            for (const rootUri of plan.allowedWorkspaceRoots) {
                const rootKey = canonicalFileKey(rootUri)
                const expectedRealKey = plan.allowedWorkspaceRootRealpaths.get(rootKey)
                const rootFsPath = tryGetNormalizedFsPath(rootUri)
                if (expectedRealKey == null || rootFsPath == null) {
                    return stalePlan('workspace_roots_changed', [rootUri])
                }
                let actualRealKey: string
                try {
                    actualRealKey = canonicalFileKey(normalizeFileSystemPath(await fs.realpath(rootFsPath)))
                } catch (err: unknown) {
                    if (isMissingFsError(err)) {
                        return stalePlan('workspace_roots_changed', [rootUri])
                    }
                    throw new ResponseError(
                        ErrorCodes.InternalError,
                        'Failed to verify the identity of a workspace root.'
                    )
                }
                if (actualRealKey !== expectedRealKey) {
                    return stalePlan('workspace_roots_changed', [rootUri])
                }
            }
            return null
        }

        const preScanRootCheck = await verifyWorkspaceRootRealpaths()
        if (preScanRootCheck != null) {
            return preScanRootCheck
        }

        // Helper verifying open buffer membership/versions/contents AND underlying disk state
        // behind every remaining-open document (run both pre-scan and post-scan to eliminate TOCTOU).
        type OpenBuffersCheckResult =
            | { ok: true, currentOpenByKey: Map<string, TextDocument> }
            | { ok: false, failure: StalePlan }
        const verifyOpenBuffersAndDisk = async (): Promise<OpenBuffersCheckResult> => {
            const currentOpenDocs = this.deps.documentManager.all()
            const openByKey = new Map<string, TextDocument>()
            for (const doc of currentOpenDocs) {
                openByKey.set(canonicalFileKey(doc.uri), doc)
            }

            if (openByKey.size !== plan.openFileRecords.size) {
                const changedOpenUris: string[] = []
                for (const [k, doc] of openByKey.entries()) {
                    if (!plan.openFileRecords.has(k)) {
                        changedOpenUris.push(toCanonicalFileUri(doc.uri))
                    }
                }
                for (const [k, rec] of plan.openFileRecords.entries()) {
                    if (!openByKey.has(k)) {
                        changedOpenUris.push(rec.uri)
                    }
                }
                return { ok: false, failure: stalePlan('open_documents_changed', changedOpenUris) }
            }

            for (const [key, doc] of openByKey.entries()) {
                const rec = plan.openFileRecords.get(key)
                if (rec == null) {
                    return { ok: false, failure: stalePlan('open_documents_changed', [doc.uri]) }
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(key)
                const actualGen = entry?.generation ?? -1
                if (doc.version !== rec.version || actualGen !== rec.generation) {
                    return { ok: false, failure: stalePlan('open_documents_changed', [rec.uri]) }
                }
                const currentOpenHash = computeRawByteSha256(Buffer.from(doc.getText(), 'utf8'))
                if (currentOpenHash !== rec.openRawSha256) {
                    return { ok: false, failure: stalePlan('open_documents_changed', [rec.uri]) }
                }

                const fsPath = tryGetNormalizedFsPath(rec.uri)
                if (fsPath != null) {
                    const diskInfo = await readFileRawSha256Strict(fsPath)
                    if (rec.planningDiskExists) {
                        if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== rec.planningDiskRawSha256) {
                            return { ok: false, failure: stalePlan('disk_content_changed', [rec.uri]) }
                        }
                    } else if (diskInfo.status !== 'missing') {
                        return { ok: false, failure: stalePlan('disk_content_changed', [rec.uri]) }
                    }
                    // Enforce touchedFileHashesByKey on disk even for documents left open!
                    // Prevents a dirty open touched file (e.g. unsaved `@Class/method.m`) from
                    // sealing when disk bytes do not match immutable `planToken.touchedFileHashes`.
                    const expectedTouchedHash = plan.touchedFileHashesByKey.get(key)
                    if (expectedTouchedHash != null && (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedTouchedHash)) {
                        return { ok: false, failure: stalePlan('touched_file_mismatch', [rec.uri]) }
                    }
                }
            }

            return { ok: true, currentOpenByKey: openByKey }
        }

        // 3. Verify open documents and their underlying disk state before the workspace scan.
        const preScanOpenCheck = await verifyOpenBuffersAndDisk()
        if (!preScanOpenCheck.ok) {
            return preScanOpenCheck.failure
        }
        const currentOpenByKey = preScanOpenCheck.currentOpenByKey

        // Require the exact planning epochs before enumeration.
        const preScanWorkspaceEpoch = this.deps.workspaceIndexer.getState().epoch
        const preScanMutationEpoch = this.deps.workspaceIndexer.getMutationEpoch()
        const preScanContentRevision = this.deps.fileInfoIndex.getContentRevision()
        const preScanPathEpoch = this.deps.pathSynchronizer.getPathEpoch()
        const preScanResolverEpoch = this.deps.pathResolver.getCacheEpoch()

        if (
            preScanWorkspaceEpoch !== plan.workspaceEpoch ||
            preScanMutationEpoch !== plan.mutationEpoch ||
            preScanContentRevision !== plan.indexContentRevision ||
            preScanPathEpoch !== plan.pathEpoch ||
            preScanResolverEpoch !== plan.resolverCacheEpoch
        ) {
            return stalePlan('workspace_changed')
        }

        // Verify membership and raw bytes of every eligible closed file on disk.
        const config = await ConfigurationManager.getConfiguration()
        const ignoreMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: config.ignoredPaths,
            ignoredPathsBaseUri: config.ignoredPathsBaseUri,
            workspaceFolderUris: [...plan.allowedWorkspaceRoots]
        })

        const discovered = await this.deps.indexer.discoverMFiles([...plan.allowedWorkspaceRoots], ignoreMatcher)
        if (discovered.errors.length > 0) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Failed to enumerate workspace files during freshness verification.'
            )
        }
        if ((discovered.skippedSymlinks?.length ?? 0) > 0) {
            return stalePlan('unverified_symlink')
        }

        const discoveredByKey = new Map<string, { fsPath: string, uri: string }>()
        for (const file of discovered.files) {
            discoveredByKey.set(file.canonicalKey, { fsPath: file.fsPath, uri: file.uri })
        }

        const changedFiles: string[] = []
        let missingFileIdentity = false

        // Check for newly created eligible `.m` files unobserved by watcher
        for (const [key, info] of discoveredByKey.entries()) {
            if (!plan.eligibleDiskKeys.has(key)) {
                changedFiles.push(info.uri)
            }
        }

        // Check for deleted eligible `.m` files unobserved by watcher
        for (const plannedKey of plan.eligibleDiskKeys) {
            if (!discoveredByKey.has(plannedKey)) {
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(plannedKey)
                const openRec = plan.openFileRecords.get(plannedKey)
                const uri = entry?.uri ?? openRec?.uri
                if (uri != null) {
                    changedFiles.push(uri)
                } else {
                    missingFileIdentity = true
                }
            }
        }

        if (missingFileIdentity || changedFiles.length > 0) {
            return stalePlan('file_set_changed', changedFiles)
        }

        // Verify exact raw-byte SHA-256 of EVERY closed discovered file on disk
        for (const [key, info] of discoveredByKey.entries()) {
            if (currentOpenByKey.has(key)) {
                continue
            }
            const expectedHash = plan.closedFileHashes.get(key)
            if (expectedHash == null) {
                changedFiles.push(info.uri)
                continue
            }
            const diskInfo = await readFileRawSha256Strict(info.fsPath)
            if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedHash) {
                changedFiles.push(info.uri)
            }
        }

        if (changedFiles.length > 0) {
            return stalePlan('disk_content_changed', changedFiles)
        }

        // 6b. Re-verify complete filesystem tree for any `@Class` folder bound into this plan
        //     (catches non-`.m` files, new empty subdirectories, or symlinks added after planning).
        for (const classTree of plan.expectedClassFolderTrees) {
            if (!(await verifyExpectedClassFolderTree(classTree))) {
                return stalePlan('directory_changed', [classTree.rootUri])
            }
        }

        // 6c. Re-verify complete filesystem tree for any renamed directory (e.g. `@OldClass`)
        //     and verify non-case-only RenameFile destinations still do not exist on disk.
        const openKeySet = new Set<string>(currentOpenByKey.keys())
        for (const renamedTree of plan.expectedRenamedDirTrees) {
            if (!(await verifyExpectedRenamedDirTree(renamedTree, openKeySet))) {
                return stalePlan('directory_changed', [renamedTree.rootUri])
            }
        }
        for (const dest of plan.expectedAbsentDestinations) {
            try {
                const destLstat = await fs.lstat(dest.fsPath)
                if (dest.caseOnlySourceFsPath != null) {
                    const parentDir = path.dirname(dest.caseOnlySourceFsPath)
                    const oldBase = path.basename(dest.caseOnlySourceFsPath)
                    const newBase = path.basename(dest.fsPath)
                    let dirEntries: string[]
                    try {
                        dirEntries = await fs.readdir(parentDir)
                    } catch {
                        return stalePlan('rename_destination_changed', [dest.uri])
                    }
                    if (!dirEntries.includes(oldBase) || dirEntries.includes(newBase)) {
                        return stalePlan('rename_destination_changed', [dest.uri])
                    }
                    let srcLstat
                    try {
                        srcLstat = await fs.lstat(dest.caseOnlySourceFsPath)
                    } catch {
                        return stalePlan('rename_destination_changed', [dest.uri])
                    }
                    const stillSamePhysicalEntity =
                        !destLstat.isSymbolicLink() &&
                        !srcLstat.isSymbolicLink() &&
                        destLstat.dev === srcLstat.dev &&
                        destLstat.ino === srcLstat.ino &&
                        (srcLstat.isDirectory() || srcLstat.nlink <= 1)
                    if (stillSamePhysicalEntity) {
                        continue
                    }
                }
                return stalePlan('rename_destination_changed', [dest.uri])
            } catch (err: unknown) {
                if (!isMissingFsError(err)) {
                    throw new ResponseError(
                        ErrorCodes.InternalError,
                        'Failed to inspect the rename destination.'
                    )
                }
                if (dest.caseOnlySourceFsPath != null) {
                    return stalePlan('rename_destination_changed', [dest.uri])
                }
            }
        }

        // Recheck live buffers, workspace roots and epochs after the disk scan.
        const postScanOpenCheck = await verifyOpenBuffersAndDisk()
        if (!postScanOpenCheck.ok) {
            return postScanOpenCheck.failure
        }
        const postScanRootCheck = await verifyWorkspaceRootRealpaths()
        if (postScanRootCheck != null) {
            return postScanRootCheck
        }

        if (
            this.deps.workspaceIndexer.getState().epoch !== preScanWorkspaceEpoch ||
            this.deps.workspaceIndexer.getMutationEpoch() !== preScanMutationEpoch ||
            this.deps.fileInfoIndex.getContentRevision() !== preScanContentRevision ||
            this.deps.pathSynchronizer.getPathEpoch() !== preScanPathEpoch ||
            this.deps.pathResolver.getCacheEpoch() !== preScanResolverEpoch
        ) {
            return stalePlan('workspace_changed')
        }

        // The disk scan can outlive the plan or overlap a disconnect, sync or eviction.
        if (this.getActivePlan(plan.planId) !== plan) {
            return stalePlan('plan_inactive')
        }

        return { outcome: 'fresh', sealedPlanId: plan.planId }
    }

    /**
     * Post-mutation synchronization barrier (`matlab/syncAfterWorkspaceMutation`).
     *
     * Drains close-to-disk re-index tasks and watched-file mutations, reconciles any
     * `changedUris` directly against disk, runs serialized MATLAB `rehash` (advancing
     * `pathEpoch`), invalidates resolver/external-class caches and stored mutation plans,
     * awaits `ensureWorkspaceIndexed()` convergence, and inspects terminal index status
     * so only a stable, complete index yields the new epochs.
     */
    async syncAfterWorkspaceMutation (
        params: SyncAfterWorkspaceMutationParams
    ): Promise<SyncAfterWorkspaceMutationResult> {
        if (
            params == null ||
            typeof params !== 'object' ||
            Array.isArray(params) ||
            Object.keys(params).length !== 1 ||
            !Array.isArray(params.changedUris)
        ) {
            throw new ResponseError(
                ErrorCodes.InvalidParams,
                'Expected only a changedUris array for matlab/syncAfterWorkspaceMutation.'
            )
        }
        const changedUris = params.changedUris.map((uri, i) =>
            parseNonEmptyCanonicalFileUri(uri, 'matlab/syncAfterWorkspaceMutation', `changedUris[${i}]`)
        )

        // Any workspace mutation invalidates all pre-existing mutation plans.
        this.clearAllPlans()

        try {
            // 1. Drain close-to-disk re-index tasks and pending watched-file mutations.
            if (changedUris.length > 0) {
                await this.deps.documentIndexer.awaitCloseReindexForUris(changedUris)
            }
            await this.deps.workspaceIndexer.awaitPendingMutations()

            // 2. Reconcile changedUris directly against disk (handles missed/reordered watcher events).
            await this.deps.workspaceIndexer.syncChangedUrisFromDisk(changedUris)
            await this.deps.workspaceIndexer.awaitPendingMutations()

            // 3. Execute MATLAB `rehash` via serialized MVM path op.
            await this.deps.pathSynchronizer.runRehash()
            this.deps.pathResolver.invalidateCache()
            this.deps.externalMetadataProvider?.invalidateCache?.()

            // 4. Await workspace indexing barrier convergence.
            const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS
            const wsState = await this.deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)

            if (wsState.state !== 'complete') {
                const incomplete = [...wsState.failedFiles, ...wsState.skippedFiles]
                return failedSync('index_incomplete', incomplete.length > 0 ? incomplete : changedUris)
            }

            // 5. Capture stability-barrier epochs BEFORE async terminal inspection so any
            //    concurrent watcher/index/path change during Step 5 cannot produce a successful result.
            const preVerifyWorkspaceEpoch = wsState.epoch
            const preVerifyMutationEpoch = this.deps.workspaceIndexer.getMutationEpoch()
            const preVerifyContentRevision = this.deps.fileInfoIndex.getContentRevision()
            const preVerifyPathEpoch = this.deps.pathSynchronizer.getPathEpoch()
            const preVerifyResolverEpoch = this.deps.pathResolver.getCacheEpoch()

            // Inspect terminal per-URI index state for every changedUri (files AND directories),
            // including `eligibleFileKeys` membership, exact file->dir eviction, and symlink refusal.
            const failedUris: string[] = []
            const workspaceRoots = this.deps.workspaceIndexer.getWorkspaceFolderUris().map(u => toCanonicalFileUri(u))
            const workspaceRootKeys = new Set<string>(workspaceRoots.map(r => canonicalFileKey(r)))
            const config = await ConfigurationManager.getConfiguration()
            const ignoreMatcher = new WorkspaceIgnoreMatcher({
                ignoredPaths: config.ignoredPaths,
                ignoredPathsBaseUri: config.ignoredPathsBaseUri,
                workspaceFolderUris: workspaceRoots
            })

            for (const uri of changedUris) {
                const key = canonicalFileKey(uri)
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath == null) {
                    failedUris.push(uri)
                    continue
                }
                const isWorkspaceRoot = workspaceRootKeys.has(key)
                let stat: Awaited<ReturnType<typeof fs.stat>> | null = null
                try {
                    const lstat = await fs.lstat(fsPath)
                    if (lstat.isSymbolicLink()) {
                        if (!isWorkspaceRoot) {
                            failedUris.push(uri)
                            continue
                        }
                        stat = await fs.stat(fsPath)
                    } else {
                        stat = lstat
                    }
                } catch (err: unknown) {
                    if (isMissingFsError(err)) {
                        stat = null
                    } else {
                        failedUris.push(uri)
                        continue
                    }
                }

                if (stat == null) {
                    // Deleted file or directory: must be absent from index and eligible set (including descendants)
                    const residualEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(key)
                    const hasResidualDescendant = Array.from(this.deps.fileInfoIndex.getAllEntries()).some(e =>
                        isPathWithinFolder(e.uri, uri)
                    )
                    if (residualEntry != null || wsState.eligibleFileKeys.has(key) || hasResidualDescendant) {
                        failedUris.push(uri)
                    }
                    continue
                }

                if (stat.isDirectory()) {
                    // File-to-directory replacement (e.g. `foo.m` file replaced by `foo.m/` directory):
                    // exact former file key MUST NOT remain indexed or eligible!
                    if (this.deps.fileInfoIndex.getEntryByCanonicalKey(key) != null || wsState.eligibleFileKeys.has(key)) {
                        failedUris.push(uri)
                        continue
                    }
                    const discovered = await this.deps.indexer.discoverMFiles(
                        [uri],
                        ignoreMatcher,
                        { rejectRootSymlinks: !isWorkspaceRoot }
                    )
                    if (discovered.errors.length > 0 || (discovered.skippedSymlinks?.length ?? 0) > 0) {
                        failedUris.push(uri)
                        continue
                    }
                    const discoveredKeys = new Set<string>()
                    let dirConverged = true
                    for (const file of discovered.files) {
                        discoveredKeys.add(file.canonicalKey)
                        const isEligible = workspaceRoots.some(r => isPathWithinFolder(file.uri, r)) && !ignoreMatcher.isFileIgnored(file.uri)
                        if (!isEligible) {
                            continue
                        }
                        if (!wsState.eligibleFileKeys.has(file.canonicalKey)) {
                            dirConverged = false
                            break
                        }
                        const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(file.canonicalKey)
                        let diskInfo: DiskHashReadResult
                        try {
                            diskInfo = await readFileRawSha256Strict(file.fsPath)
                        } catch {
                            dirConverged = false
                            break
                        }
                        const openDoc = entry?.lifecycleState === 'open' ? this.deps.documentManager.get(file.uri) : undefined
                        if (
                            entry == null ||
                            entry.status !== 'ok' ||
                            diskInfo.status !== 'ok' ||
                            (entry.lifecycleState === 'closed' && entry.rawByteSha256 !== diskInfo.rawSha256) ||
                            (entry.lifecycleState === 'open' && (
                                entry.openVersion == null ||
                                entry.indexedOpenVersion !== entry.openVersion ||
                                (openDoc != null && entry.indexedOpenVersion !== openDoc.version)
                            ))
                        ) {
                            dirConverged = false
                            break
                        }
                    }
                    if (dirConverged) {
                        // Verify ZERO stale tracked closed descendants remain under this directory
                        for (const tracked of this.deps.fileInfoIndex.getAllEntries()) {
                            if (
                                tracked.lifecycleState === 'closed' &&
                                isPathWithinFolder(tracked.uri, uri) &&
                                !discoveredKeys.has(tracked.canonicalKey)
                            ) {
                                dirConverged = false
                                break
                            }
                        }
                    }
                    if (!dirConverged) {
                        failedUris.push(uri)
                    }
                    continue
                }

                // Non-directory path on disk: reject unexpected non-regular types (FIFO/socket/device)
                // and verify ZERO stale tracked descendants remain from any formerly indexed directory
                // replaced by a file (e.g. `pkg/` -> regular file `pkg` or `pkg.m/` -> file `pkg.m`).
                if (!stat.isFile()) {
                    failedUris.push(uri)
                    continue
                }
                const hasResidualDescendant = Array.from(this.deps.fileInfoIndex.getAllEntries()).some(e =>
                    e.canonicalKey !== key && isPathWithinFolder(e.uri, uri)
                )
                if (hasResidualDescendant) {
                    failedUris.push(uri)
                    continue
                }

                if (!FileNameUtils.isMFile(uri)) {
                    if (this.deps.fileInfoIndex.getEntryByCanonicalKey(key) != null || wsState.eligibleFileKeys.has(key)) {
                        failedUris.push(uri)
                    }
                    continue
                }

                const isEligible = workspaceRoots.some(r => isPathWithinFolder(uri, r)) && !ignoreMatcher.isFileIgnored(uri)
                if (!isEligible) {
                    continue
                }
                if (!wsState.eligibleFileKeys.has(key)) {
                    failedUris.push(uri)
                    continue
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(key)
                let diskInfo: DiskHashReadResult
                try {
                    diskInfo = await readFileRawSha256Strict(fsPath)
                } catch {
                    failedUris.push(uri)
                    continue
                }
                const openDoc = entry?.lifecycleState === 'open' ? this.deps.documentManager.get(uri) : undefined
                if (
                    entry == null ||
                    entry.status !== 'ok' ||
                    diskInfo.status !== 'ok' ||
                    (entry.lifecycleState === 'closed' && entry.rawByteSha256 !== diskInfo.rawSha256) ||
                    (entry.lifecycleState === 'open' && (
                        entry.openVersion == null ||
                        entry.indexedOpenVersion !== entry.openVersion ||
                        (openDoc != null && entry.indexedOpenVersion !== openDoc.version)
                    ))
                ) {
                    failedUris.push(uri)
                }
            }

            if (failedUris.length > 0) {
                return failedSync('index_mismatch', failedUris)
            }

            // 6. Final stability barrier: drain pending mutations and verify zero workspace,
            //    mutation, index-content, path, or resolver epochs changed during Step 5!
            await this.deps.workspaceIndexer.awaitPendingMutations()
            const postVerifyWsState = this.deps.workspaceIndexer.getState()
            const postVerifyPathEpoch = this.deps.pathSynchronizer.getPathEpoch()
            if (
                postVerifyWsState.state !== 'complete' ||
                postVerifyWsState.epoch !== preVerifyWorkspaceEpoch ||
                this.deps.workspaceIndexer.getMutationEpoch() !== preVerifyMutationEpoch ||
                this.deps.fileInfoIndex.getContentRevision() !== preVerifyContentRevision ||
                postVerifyPathEpoch !== preVerifyPathEpoch ||
                this.deps.pathResolver.getCacheEpoch() !== preVerifyResolverEpoch
            ) {
                return failedSync('workspace_changed', changedUris)
            }

            return {
                outcome: 'synced',
                workspaceEpoch: postVerifyWsState.epoch,
                pathEpoch: postVerifyPathEpoch
            }
        } catch (err: unknown) {
            if (err instanceof ResponseError) {
                throw new ResponseError(err.code, 'Unable to synchronize the workspace after the mutation.')
            }
            return failedSync('sync_failed', changedUris)
        } finally {
            // Always invalidate resolver, external-metadata, & rename-collision caches even when steps before runRehash fail!
            this.deps.pathResolver.invalidateCache()
            this.deps.externalMetadataProvider?.invalidateCache?.()
            this.deps.renameEnvProvider?.invalidatePathCache?.()
        }
    }
}
