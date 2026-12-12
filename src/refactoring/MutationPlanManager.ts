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
import { WorkspaceAnalysisSnapshot } from '../indexing/WorkspaceAnalysisSnapshot'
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

export type MutationOperationKind = 'safe_delete' | 'rename'

export interface MutationPlanToken {
    readonly planId: string
    readonly editDigest: string
    readonly touchedFileHashes: Readonly<Record<string, string>>
    readonly openedForPlanningUris: readonly string[]
}

export interface ValidatePlanFreshnessParams {
    readonly planId: string
    readonly editDigest: string
    readonly closedPlanningUris?: readonly string[]
}

export interface ValidatePlanFreshnessResult {
    readonly fresh: boolean
    readonly sealedPlanId?: string
    readonly reason?: string
    readonly staleUris?: readonly string[]
}

export interface SyncAfterWorkspaceMutationParams {
    readonly changedUris: readonly string[]
}

export interface SyncAfterWorkspaceMutationResult {
    readonly synced: boolean
    readonly workspaceEpoch?: number
    readonly pathEpoch?: number
    readonly failedUris?: readonly string[]
    readonly reason?: string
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

interface StoredMutationPlan {
    readonly planId: string
    readonly operation: MutationOperationKind
    readonly targetKey: string
    readonly operationParams: string
    readonly editDigest: string
    readonly allowedWorkspaceRoots: readonly string[]
    readonly allowedWorkspaceRootRealpaths: ReadonlyMap<string, string>
    readonly touchedFileHashesByKey: ReadonlyMap<string, string>
    readonly scannedFileSetDigest: string
    readonly eligibleDiskKeys: ReadonlySet<string>
    readonly closedFileHashes: ReadonlyMap<string, string>
    readonly closedFileGenerations: ReadonlyMap<string, number>
    readonly openFileRecords: ReadonlyMap<string, PlanOpenFileRecord>
    readonly declaredPlanningKeys: ReadonlySet<string>
    readonly declaredPlanningUris: readonly string[]
    readonly expectedClassFolderTrees: readonly ExpectedClassFolderTree[]
    readonly expectedRenamedDirTrees: readonly ExpectedRenamedDirTree[]
    readonly expectedAbsentDestinations: readonly ExpectedAbsentDestination[]
    readonly workspaceEpoch: number
    readonly mutationEpoch: number
    readonly indexContentRevision: number
    readonly pathEpoch: number
    readonly resolverCacheEpoch: number
    readonly createdAtMs: number
}

export interface CreateMutationPlanInput {
    readonly operation: MutationOperationKind
    readonly targetKey: string
    readonly operationParams: string
    readonly workspaceEdit: WorkspaceEdit
    readonly snapshot: WorkspaceAnalysisSnapshot
    readonly eligibleWorkspaceKeys: ReadonlySet<string>
    readonly openedForPlanningUris?: readonly string[]
    readonly expectedClassFolderTrees?: readonly ExpectedClassFolderTree[]
}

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
            `Failed to read "${fsPath}" during freshness verification: ${String(err)}`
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
): Promise<{ ok: true } | { ok: false, reason: string }> {
    const normalizedRoot = normalizeFileSystemPath(tree.rootFsPath)
    const normalizedAllowed = normalizeFileSystemPath(tree.allowedFileFsPath)
    const compareKey = (p: string): string => process.platform === 'win32' ? p.toLowerCase() : p
    const allowedKey = compareKey(normalizedAllowed)

    let rootLstat
    try {
        rootLstat = await fs.lstat(normalizedRoot)
    } catch (err: unknown) {
        if (isMissingFsError(err)) {
            return { ok: false, reason: `@Class folder "${tree.rootUri}" no longer exists on disk.` }
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            `Failed to inspect @Class folder "${normalizedRoot}": ${String(err)}`
        )
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        return { ok: false, reason: `@Class folder "${tree.rootUri}" is a symbolic link or not a directory.` }
    }

    const foundSubdirKeys = new Set<string>()
    let foundAllowedFile = false
    let entryCount = 0

    const walk = async (dirFsPath: string): Promise<string | null> => {
        let entries
        try {
            entries = await fs.readdir(dirFsPath, { withFileTypes: true })
        } catch (err: unknown) {
            if (isMissingFsError(err)) {
                return `Subdirectory "${dirFsPath}" disappeared inside @Class folder.`
            }
            throw new ResponseError(
                ErrorCodes.InternalError,
                `Failed to enumerate @Class folder "${dirFsPath}": ${String(err)}`
            )
        }
        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_CLASS_TREE_SEAL_ENTRIES) {
                return `@Class folder "${tree.rootUri}" exceeds maximum verifiable entry count.`
            }
            if (entry.isSymbolicLink()) {
                return `@Class folder "${tree.rootUri}" now contains symbolic link "${entry.name}".`
            }
            const childPath = joinNormalizedPath(dirFsPath, entry.name)
            if (entry.isDirectory()) {
                foundSubdirKeys.add(canonicalFileKey(childPath))
                const subErr = await walk(childPath)
                if (subErr != null) {
                    return subErr
                }
            } else if (entry.isFile()) {
                if (compareKey(normalizeFileSystemPath(childPath)) === allowedKey) {
                    foundAllowedFile = true
                } else {
                    return `@Class folder "${tree.rootUri}" now contains unexpected file "${path.relative(normalizedRoot, childPath)}".`
                }
            } else {
                return `@Class folder "${tree.rootUri}" now contains non-regular entry "${entry.name}".`
            }
        }
        return null
    }

    const walkErr = await walk(normalizedRoot)
    if (walkErr != null) {
        return { ok: false, reason: walkErr }
    }
    if (!foundAllowedFile) {
        return { ok: false, reason: `Expected classdef file "${tree.allowedFileFsPath}" is missing from @Class folder.` }
    }

    const expectedSubdirKeys = new Set(tree.expectedEmptySubdirUris.map(u => canonicalFileKey(u)))
    if (foundSubdirKeys.size !== expectedSubdirKeys.size) {
        return { ok: false, reason: `Subdirectory set inside @Class folder "${tree.rootUri}" changed since planning.` }
    }
    for (const k of expectedSubdirKeys) {
        if (!foundSubdirKeys.has(k)) {
            return { ok: false, reason: `Expected subdirectory changed inside @Class folder "${tree.rootUri}" since planning.` }
        }
    }

    return { ok: true }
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
            expectedSubdirKeys
        },
        fileHashesByUri
    }
}

async function verifyExpectedRenamedDirTree (
    tree: ExpectedRenamedDirTree,
    openKeys: ReadonlySet<string>
): Promise<{ ok: true } | { ok: false, reason: string }> {
    const normalizedRoot = normalizeFileSystemPath(tree.rootFsPath)
    let rootLstat
    try {
        rootLstat = await fs.lstat(normalizedRoot)
    } catch (err: unknown) {
        if (isMissingFsError(err)) {
            return { ok: false, reason: `Renamed directory "${tree.rootUri}" no longer exists on disk.` }
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            `Failed to inspect renamed directory "${normalizedRoot}": ${String(err)}`
        )
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        return { ok: false, reason: `Renamed directory "${tree.rootUri}" is a symbolic link or not a directory.` }
    }

    const foundFileKeys = new Set<string>()
    const foundSubdirKeys = new Set<string>()
    let entryCount = 0

    const walk = async (curDir: string): Promise<string | null> => {
        let entries
        try {
            entries = await fs.readdir(curDir, { withFileTypes: true })
        } catch (err: unknown) {
            if (isMissingFsError(err)) {
                return `Subdirectory "${curDir}" disappeared inside renamed directory.`
            }
            throw new ResponseError(
                ErrorCodes.InternalError,
                `Failed to enumerate renamed directory "${curDir}": ${String(err)}`
            )
        }
        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_CLASS_TREE_SEAL_ENTRIES) {
                return `Renamed directory "${tree.rootUri}" exceeds maximum verifiable entry count.`
            }
            if (entry.isSymbolicLink()) {
                return `Renamed directory "${tree.rootUri}" now contains symbolic link "${entry.name}".`
            }
            const childPath = joinNormalizedPath(curDir, entry.name)
            const childKey = canonicalFileKey(childPath)
            if (entry.isDirectory()) {
                foundSubdirKeys.add(childKey)
                const subErr = await walk(childPath)
                if (subErr != null) {
                    return subErr
                }
            } else if (entry.isFile()) {
                foundFileKeys.add(childKey)
                const expectedHash = tree.expectedFileHashesByKey.get(childKey)
                if (expectedHash == null) {
                    return `Renamed directory "${tree.rootUri}" now contains unexpected file "${path.relative(normalizedRoot, childPath)}".`
                }
                if (!openKeys.has(childKey)) {
                    const diskInfo = await readFileRawSha256Strict(childPath)
                    if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedHash) {
                        return `File "${path.relative(normalizedRoot, childPath)}" inside renamed directory "${tree.rootUri}" changed on disk.`
                    }
                }
            } else {
                return `Renamed directory "${tree.rootUri}" now contains non-regular entry "${entry.name}".`
            }
        }
        return null
    }

    const walkErr = await walk(normalizedRoot)
    if (walkErr != null) {
        return { ok: false, reason: walkErr }
    }
    if (foundFileKeys.size !== tree.expectedFileHashesByKey.size) {
        return { ok: false, reason: `File set inside renamed directory "${tree.rootUri}" changed since planning.` }
    }
    for (const k of tree.expectedFileHashesByKey.keys()) {
        if (!foundFileKeys.has(k)) {
            return { ok: false, reason: `Expected file missing inside renamed directory "${tree.rootUri}".` }
        }
    }
    if (foundSubdirKeys.size !== tree.expectedSubdirKeys.size) {
        return { ok: false, reason: `Subdirectory set inside renamed directory "${tree.rootUri}" changed since planning.` }
    }
    for (const k of tree.expectedSubdirKeys) {
        if (!foundSubdirKeys.has(k)) {
            return { ok: false, reason: `Expected subdirectory changed inside renamed directory "${tree.rootUri}".` }
        }
    }
    return { ok: true }
}

/**
 * Manages server-side immutable mutation plans, close-and-settle freshness sealing
 * (`matlab/validatePlanFreshness`), and post-mutation synchronization barriers
 * (`matlab/syncAfterWorkspaceMutation`) shared across Wave 5 safe delete and Wave 6 rename.
 */
export default class MutationPlanManager {
    private readonly plans = new Map<string, StoredMutationPlan>()

    constructor (private readonly deps: MutationPlanManagerDependencies) {}

    /**
     * Clears all stored mutation plans (e.g. on MATLAB disconnect or after workspace mutation).
     */
    clearAllPlans (): void {
        this.plans.clear()
    }

    /**
     * Evicts expired plans and enforces bounded store capacity (LRU by insertion order).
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

    /**
     * Creates and stores an immutable mutation plan bound to the planning snapshot's
     * scanned file hashes, open buffer states, workspace roots, and epochs.
     *
     * Returns `null` (fail closed) if any closed scanned file or touched file lacks a
     * verifiable raw-byte SHA-256 hash.
     */
    async createPlan (input: CreateMutationPlanInput): Promise<MutationPlanToken | null> {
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

        const openedForPlanningUris = (input.openedForPlanningUris ?? []).map(u => toCanonicalFileUri(u))
        const declaredPlanningKeys = new Set<string>(openedForPlanningUris.map(u => canonicalFileKey(u)))

        const editDigest = computeWorkspaceEditDigest(workspaceEdit)
        const planId = crypto.randomBytes(16).toString('hex')
        const nowMs = Date.now()
        this.prunePlans(nowMs)

        const stored: StoredMutationPlan = {
            planId,
            operation: input.operation,
            targetKey: input.targetKey,
            operationParams: input.operationParams,
            editDigest,
            allowedWorkspaceRoots: workspaceRoots,
            allowedWorkspaceRootRealpaths,
            touchedFileHashesByKey,
            scannedFileSetDigest: snapshot.scannedFileSetDigest,
            eligibleDiskKeys,
            closedFileHashes,
            closedFileGenerations: new Map(snapshot.closedFileGenerations),
            openFileRecords,
            declaredPlanningKeys,
            declaredPlanningUris: openedForPlanningUris,
            expectedClassFolderTrees: input.expectedClassFolderTrees ?? [],
            expectedRenamedDirTrees,
            expectedAbsentDestinations,
            workspaceEpoch: snapshot.workspaceEpoch,
            mutationEpoch: snapshot.mutationEpoch,
            indexContentRevision: snapshot.indexContentRevision,
            pathEpoch: snapshot.pathEpoch,
            resolverCacheEpoch: snapshot.resolverCacheEpoch,
            createdAtMs: nowMs
        }

        this.plans.set(planId, stored)

        return {
            planId,
            editDigest,
            touchedFileHashes,
            openedForPlanningUris
        }
    }

    /**
     * Close-and-settle freshness sealing (`matlab/validatePlanFreshness`).
     *
     * Verifies `planId` + `editDigest`, awaits any close-to-disk re-index for
     * `closedPlanningUris`, proves hash-equivalent `open -> closed` transitions,
     * validates unchanged open buffers and workspace roots, enumerates ALL eligible
     * `.m` files across configured workspace roots and verifies exact raw-byte SHA-256
     * equality for every closed file, and re-checks epochs after the async disk scan.
     */
    async validatePlanFreshness (params: ValidatePlanFreshnessParams): Promise<ValidatePlanFreshnessResult> {
        if (
            params == null ||
            typeof params !== 'object' ||
            typeof params.planId !== 'string' ||
            params.planId.trim().length === 0 ||
            typeof params.editDigest !== 'string' ||
            params.editDigest.trim().length === 0
        ) {
            throw new ResponseError(
                ErrorCodes.InvalidParams,
                'Invalid matlab/validatePlanFreshness parameters: non-empty string planId and editDigest are required.'
            )
        }
        if (params.closedPlanningUris !== undefined) {
            if (
                !Array.isArray(params.closedPlanningUris) ||
                params.closedPlanningUris.some(u => typeof u !== 'string' || u.trim().length === 0)
            ) {
                throw new ResponseError(
                    ErrorCodes.InvalidParams,
                    'Invalid matlab/validatePlanFreshness parameters: closedPlanningUris must be an array of non-empty URI strings.'
                )
            }
        }

        const plan = this.plans.get(params.planId)
        if (plan == null) {
            return {
                fresh: false,
                reason: 'Mutation plan not found or has already been invalidated.'
            }
        }

        if (Date.now() - plan.createdAtMs > PLAN_TTL_MS) {
            this.plans.delete(params.planId)
            return {
                fresh: false,
                reason: 'Mutation plan has expired; re-plan before applying.'
            }
        }

        if (plan.editDigest !== params.editDigest) {
            return {
                fresh: false,
                reason: 'WorkspaceEdit digest does not match the stored server mutation plan.'
            }
        }

        // Normalize and validate closedPlanningUris — require EVERY declared planning URI to be closed
        const closedPlanningUris = (params.closedPlanningUris ?? []).map(u => toCanonicalFileUri(u))
        const closedPlanningKeys = new Set<string>()
        for (const uri of closedPlanningUris) {
            const key = canonicalFileKey(uri)
            if (!plan.openFileRecords.has(key)) {
                return {
                    fresh: false,
                    reason: `URI "${uri}" in closedPlanningUris was not open when the plan was created.`,
                    staleUris: [uri]
                }
            }
            closedPlanningKeys.add(key)
        }

        const missingDeclaredPlanningUris: string[] = []
        for (const declaredUri of plan.declaredPlanningUris) {
            const declaredKey = canonicalFileKey(declaredUri)
            if (plan.openFileRecords.has(declaredKey) && !closedPlanningKeys.has(declaredKey)) {
                missingDeclaredPlanningUris.push(declaredUri)
            }
        }
        if (missingDeclaredPlanningUris.length > 0) {
            return {
                fresh: false,
                reason: 'All declared planning buffers must be closed and listed in closedPlanningUris before sealing.',
                staleUris: missingDeclaredPlanningUris
            }
        }

        // 1. Await any in-flight close-to-disk reindex for closedPlanningUris and pending mutations.
        if (closedPlanningUris.length > 0) {
            await this.deps.documentIndexer.awaitCloseReindexForUris(closedPlanningUris)
        }
        await this.deps.workspaceIndexer.awaitPendingMutations()

        // 2. Verify workspace roots and pathEpoch have not changed.
        if (this.deps.pathSynchronizer.getPathEpoch() !== plan.pathEpoch) {
            return {
                fresh: false,
                reason: 'MATLAB search path changed since the mutation plan was created.'
            }
        }

        const currentRoots = this.deps.workspaceIndexer.getWorkspaceFolderUris().map(u => toCanonicalFileUri(u))
        if (
            currentRoots.length !== plan.allowedWorkspaceRoots.length ||
            currentRoots.some((r, idx) => canonicalFileKey(r) !== canonicalFileKey(plan.allowedWorkspaceRoots[idx]))
        ) {
            return {
                fresh: false,
                reason: 'Workspace folders changed since the mutation plan was created.'
            }
        }

        const verifyWorkspaceRootRealpaths = async (): Promise<ValidatePlanFreshnessResult | null> => {
            for (const rootUri of plan.allowedWorkspaceRoots) {
                const rootKey = canonicalFileKey(rootUri)
                const expectedRealKey = plan.allowedWorkspaceRootRealpaths.get(rootKey)
                const rootFsPath = tryGetNormalizedFsPath(rootUri)
                if (expectedRealKey == null || rootFsPath == null) {
                    return {
                        fresh: false,
                        reason: `Workspace folder "${rootUri}" realpath binding is invalid.`
                    }
                }
                let actualRealKey: string
                try {
                    actualRealKey = canonicalFileKey(normalizeFileSystemPath(await fs.realpath(rootFsPath)))
                } catch (err: unknown) {
                    if (isMissingFsError(err)) {
                        return {
                            fresh: false,
                            reason: `Workspace folder "${rootUri}" no longer exists on disk.`
                        }
                    }
                    throw new ResponseError(
                        ErrorCodes.InternalError,
                        `Failed to verify workspace root realpath "${rootFsPath}": ${String(err)}`
                    )
                }
                if (actualRealKey !== expectedRealKey) {
                    return {
                        fresh: false,
                        reason: `Workspace folder "${rootUri}" symlink target changed since the mutation plan was created.`
                    }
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
            | { ok: false, failure: ValidatePlanFreshnessResult }
        const verifyOpenBuffersAndDisk = async (): Promise<OpenBuffersCheckResult> => {
            const currentOpenDocs = this.deps.documentManager.all()
            const openByKey = new Map<string, TextDocument>()
            for (const doc of currentOpenDocs) {
                openByKey.set(canonicalFileKey(doc.uri), doc)
            }

            const stillOpenPlanning: string[] = []
            for (const key of closedPlanningKeys) {
                if (openByKey.has(key)) {
                    const rec = plan.openFileRecords.get(key)
                    stillOpenPlanning.push(rec?.uri ?? key)
                }
            }
            if (stillOpenPlanning.length > 0) {
                return {
                    ok: false,
                    failure: {
                        fresh: false,
                        reason: 'One or more planning buffers are still open; close them before sealing the plan.',
                        staleUris: stillOpenPlanning
                    }
                }
            }

            const expectedRemainingOpenCount = plan.openFileRecords.size - closedPlanningKeys.size
            if (openByKey.size !== expectedRemainingOpenCount) {
                const changedOpenUris: string[] = []
                for (const [k, doc] of openByKey.entries()) {
                    if (!plan.openFileRecords.has(k)) {
                        changedOpenUris.push(toCanonicalFileUri(doc.uri))
                    }
                }
                for (const [k, rec] of plan.openFileRecords.entries()) {
                    if (!closedPlanningKeys.has(k) && !openByKey.has(k)) {
                        changedOpenUris.push(rec.uri)
                    }
                }
                return {
                    ok: false,
                    failure: {
                        fresh: false,
                        reason: 'Set of open editor documents changed since the mutation plan was created.',
                        staleUris: changedOpenUris
                    }
                }
            }

            for (const [key, doc] of openByKey.entries()) {
                const rec = plan.openFileRecords.get(key)
                if (rec == null) {
                    return {
                        ok: false,
                        failure: {
                            fresh: false,
                            reason: `Unexpected open document "${doc.uri}" appeared after planning.`,
                            staleUris: [toCanonicalFileUri(doc.uri)]
                        }
                    }
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(key)
                const actualGen = entry?.generation ?? -1
                if (doc.version !== rec.version || actualGen !== rec.generation) {
                    return {
                        ok: false,
                        failure: {
                            fresh: false,
                            reason: `Open document "${rec.uri}" changed since planning.`,
                            staleUris: [rec.uri]
                        }
                    }
                }
                const currentOpenHash = computeRawByteSha256(Buffer.from(doc.getText(), 'utf8'))
                if (currentOpenHash !== rec.openRawSha256) {
                    return {
                        ok: false,
                        failure: {
                            fresh: false,
                            reason: `Open document content for "${rec.uri}" changed since planning.`,
                            staleUris: [rec.uri]
                        }
                    }
                }

                const fsPath = tryGetNormalizedFsPath(rec.uri)
                if (fsPath != null) {
                    const diskInfo = await readFileRawSha256Strict(fsPath)
                    if (rec.planningDiskExists) {
                        if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== rec.planningDiskRawSha256) {
                            return {
                                ok: false,
                                failure: {
                                    fresh: false,
                                    reason: `Disk content behind open document "${rec.uri}" changed since planning.`,
                                    staleUris: [rec.uri]
                                }
                            }
                        }
                    } else if (diskInfo.status !== 'missing') {
                        return {
                            ok: false,
                            failure: {
                                fresh: false,
                                reason: `File appeared on disk behind previously unsaved open document "${rec.uri}" since planning.`,
                                staleUris: [rec.uri]
                            }
                        }
                    }
                    // Enforce touchedFileHashesByKey on disk even for documents left open!
                    // Prevents a dirty open touched file (e.g. unsaved `@Class/method.m`) from
                    // sealing when disk bytes do not match immutable `planToken.touchedFileHashes`.
                    const expectedTouchedHash = plan.touchedFileHashesByKey.get(key)
                    if (expectedTouchedHash != null && (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedTouchedHash)) {
                        return {
                            ok: false,
                            failure: {
                                fresh: false,
                                reason: `Open touched document "${rec.uri}" does not match planToken.touchedFileHashes on disk; save and close it before sealing.`,
                                staleUris: [rec.uri]
                            }
                        }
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

        // 4. Verify epoch invariants before async disk enumeration:
        //    - If zero planning docs were closed, ALL epochs MUST match the original plan epochs.
        //    - If planning docs were closed, non-closed-planning closed files MUST still have their
        //      original generations, and we capture postCloseEpochs to verify zero mid-scan drift.
        const preScanWorkspaceEpoch = this.deps.workspaceIndexer.getState().epoch
        const preScanMutationEpoch = this.deps.workspaceIndexer.getMutationEpoch()
        const preScanContentRevision = this.deps.fileInfoIndex.getContentRevision()
        const preScanPathEpoch = this.deps.pathSynchronizer.getPathEpoch()
        const preScanResolverEpoch = this.deps.pathResolver.getCacheEpoch()

        if (closedPlanningKeys.size === 0) {
            if (
                preScanWorkspaceEpoch !== plan.workspaceEpoch ||
                preScanMutationEpoch !== plan.mutationEpoch ||
                preScanContentRevision !== plan.indexContentRevision ||
                preScanResolverEpoch !== plan.resolverCacheEpoch
            ) {
                return {
                    fresh: false,
                    reason: 'Workspace or index epochs changed since the mutation plan was created.'
                }
            }
        } else {
            // Verify every non-closed-planning closed entry still matches its exact planned generation
            for (const [key, expectedGen] of plan.closedFileGenerations.entries()) {
                if (closedPlanningKeys.has(key) || currentOpenByKey.has(key)) {
                    continue
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(key)
                if (entry == null || entry.lifecycleState !== 'closed' || entry.generation !== expectedGen) {
                    return {
                        fresh: false,
                        reason: 'An unrelated closed file changed in the index since the mutation plan was created.',
                        staleUris: entry != null ? [entry.uri] : undefined
                    }
                }
            }
        }

        // 5. Verify hash-equivalent `open -> closed` transition for every closedPlanningUri!
        const verifiedClosedPlanningHashes = new Map<string, string>()
        for (const key of closedPlanningKeys) {
            const rec = plan.openFileRecords.get(key) as PlanOpenFileRecord
            const fsPath = tryGetNormalizedFsPath(rec.uri)
            if (fsPath == null) {
                return {
                    fresh: false,
                    reason: `Cannot verify disk file for closed planning document "${rec.uri}".`,
                    staleUris: [rec.uri]
                }
            }
            const diskInfo = await readFileRawSha256Strict(fsPath)
            if (diskInfo.status !== 'ok') {
                return {
                    fresh: false,
                    reason: `Closed planning document "${rec.uri}" is missing or no longer a regular file on disk.`,
                    staleUris: [rec.uri]
                }
            }
            // Accept planning-disk bytes ONLY when `planningDiskMatchesBuffer` was true at planning
            // time (preventing a dirty buffer closed WITHOUT saving from silently sealing against
            // pre-edit disk content!). Otherwise require closed disk content to match the planned
            // buffer by raw or normalized hash. For files touched by the WorkspaceEdit, additionally
            // enforce exact raw-byte preservation matching immutable `planToken.touchedFileHashes`.
            const matchesPlanningContent =
                (rec.planningDiskMatchesBuffer && rec.planningDiskRawSha256 != null && diskInfo.rawSha256 === rec.planningDiskRawSha256) ||
                diskInfo.rawSha256 === rec.openRawSha256 ||
                diskInfo.normalizedSha256 === rec.openNormalizedSha256
            if (!matchesPlanningContent) {
                return {
                    fresh: false,
                    reason: `Closed planning document "${rec.uri}" drifted from the planned buffer content (unsaved edits or external disk change).`,
                    staleUris: [rec.uri]
                }
            }
            const expectedTouchedHash = plan.touchedFileHashesByKey.get(key)
            if (expectedTouchedHash != null && diskInfo.rawSha256 !== expectedTouchedHash) {
                return {
                    fresh: false,
                    reason: `Touched file "${rec.uri}" changed raw byte encoding/line-endings on disk since planning; exact raw bytes matching planToken.touchedFileHashes are required before mutation.`,
                    staleUris: [rec.uri]
                }
            }
            // Verify close-to-disk reindex succeeded cleanly on this exact disk hash
            const closedEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(key)
            if (
                closedEntry == null ||
                closedEntry.lifecycleState !== 'closed' ||
                closedEntry.status !== 'ok' ||
                closedEntry.rawByteSha256 !== diskInfo.rawSha256
            ) {
                return {
                    fresh: false,
                    reason: `Close-to-disk re-index for "${rec.uri}" did not settle cleanly with matching raw-byte hash.`,
                    staleUris: [rec.uri]
                }
            }
            verifiedClosedPlanningHashes.set(key, diskInfo.rawSha256)
        }

        // 6. Enumerate ALL eligible `.m` files on disk across configured workspace roots and verify
        //    exact set equality AND raw-byte SHA-256 of EVERY closed file against the planned set!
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
                `Failed to enumerate workspace files during freshness check: ${discovered.errors[0]}`
            )
        }
        if ((discovered.skippedSymlinks?.length ?? 0) > 0) {
            return {
                fresh: false,
                reason: `Unverified symbolic link detected during freshness check: ${discovered.skippedSymlinks[0]}`
            }
        }

        const discoveredByKey = new Map<string, { fsPath: string, uri: string }>()
        for (const file of discovered.files) {
            discoveredByKey.set(file.canonicalKey, { fsPath: file.fsPath, uri: file.uri })
        }

        const staleUris: string[] = []

        // Check for newly created eligible `.m` files unobserved by watcher
        for (const [key, info] of discoveredByKey.entries()) {
            if (!plan.eligibleDiskKeys.has(key)) {
                staleUris.push(info.uri)
            }
        }

        // Check for deleted eligible `.m` files unobserved by watcher
        for (const plannedKey of plan.eligibleDiskKeys) {
            if (!discoveredByKey.has(plannedKey)) {
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(plannedKey)
                const openRec = plan.openFileRecords.get(plannedKey)
                staleUris.push(entry?.uri ?? openRec?.uri ?? plannedKey)
            }
        }

        if (staleUris.length > 0) {
            return {
                fresh: false,
                reason: `Workspace eligible .m file set changed on disk (${staleUris.length} created/deleted file(s)).`,
                staleUris
            }
        }

        // Verify exact raw-byte SHA-256 of EVERY closed discovered file on disk
        for (const [key, info] of discoveredByKey.entries()) {
            if (currentOpenByKey.has(key)) {
                continue
            }
            const expectedHash = verifiedClosedPlanningHashes.get(key) ?? plan.closedFileHashes.get(key)
            if (expectedHash == null) {
                staleUris.push(info.uri)
                continue
            }
            const diskInfo = await readFileRawSha256Strict(info.fsPath)
            if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedHash) {
                staleUris.push(info.uri)
            }
        }

        if (staleUris.length > 0) {
            return {
                fresh: false,
                reason: `Disk content changed in ${staleUris.length} file(s) since the mutation plan was created.`,
                staleUris
            }
        }

        // 6b. Re-verify complete filesystem tree for any `@Class` folder bound into this plan
        //     (catches non-`.m` files, new empty subdirectories, or symlinks added after planning).
        for (const classTree of plan.expectedClassFolderTrees) {
            const treeCheck = await verifyExpectedClassFolderTree(classTree)
            if (!treeCheck.ok) {
                return {
                    fresh: false,
                    reason: treeCheck.reason,
                    staleUris: [classTree.rootUri]
                }
            }
        }

        // 6c. Re-verify complete filesystem tree for any renamed directory (e.g. `@OldClass`)
        //     and verify non-case-only RenameFile destinations still do not exist on disk.
        const openKeySet = new Set<string>(currentOpenByKey.keys())
        for (const renamedTree of plan.expectedRenamedDirTrees) {
            const treeCheck = await verifyExpectedRenamedDirTree(renamedTree, openKeySet)
            if (!treeCheck.ok) {
                return {
                    fresh: false,
                    reason: treeCheck.reason,
                    staleUris: [renamedTree.rootUri]
                }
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
                        return {
                            fresh: false,
                            reason: `Case-only rename parent directory "${parentDir}" is no longer accessible.`,
                            staleUris: [dest.uri]
                        }
                    }
                    if (!dirEntries.includes(oldBase) || dirEntries.includes(newBase)) {
                        return {
                            fresh: false,
                            reason: `Case-only rename target "${dest.uri}" changed on disk after planning.`,
                            staleUris: [dest.uri]
                        }
                    }
                    let srcLstat
                    try {
                        srcLstat = await fs.lstat(dest.caseOnlySourceFsPath)
                    } catch {
                        return {
                            fresh: false,
                            reason: `Case-only rename source "${dest.caseOnlySourceFsPath}" disappeared after planning.`,
                            staleUris: [dest.uri]
                        }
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
                return {
                    fresh: false,
                    reason: `Rename destination "${dest.uri}" appeared on disk after planning.`,
                    staleUris: [dest.uri]
                }
            } catch (err: unknown) {
                if (!isMissingFsError(err)) {
                    throw new ResponseError(
                        ErrorCodes.InternalError,
                        `Failed to inspect rename destination "${dest.fsPath}": ${String(err)}`
                    )
                }
                if (dest.caseOnlySourceFsPath != null) {
                    return {
                        fresh: false,
                        reason: `Case-only rename source "${dest.caseOnlySourceFsPath}" disappeared after planning.`,
                        staleUris: [dest.uri]
                    }
                }
            }
        }

        // 7. POST-SCAN RE-VERIFICATION: re-verify remaining-open docs' buffers & disk state
        //    (closing the mid-scan TOCTOU), workspace root realpaths, and all LSP/path/index epochs!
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
            return {
                fresh: false,
                reason: 'Concurrent workspace or editor mutation occurred during plan freshness verification.'
            }
        }

        return {
            fresh: true,
            sealedPlanId: plan.planId
        }
    }

    /**
     * Post-mutation synchronization barrier (`matlab/syncAfterWorkspaceMutation`).
     *
     * Drains close-to-disk re-index tasks and watched-file mutations, reconciles any
     * `changedUris` directly against disk, runs serialized MATLAB `rehash` (advancing
     * `pathEpoch`), invalidates resolver/external-class caches and stored mutation plans,
     * awaits `ensureWorkspaceIndexed()` convergence, and inspects terminal index status
     * so `{ synced: true }` is returned ONLY when indexing settled cleanly.
     */
    async syncAfterWorkspaceMutation (
        params: SyncAfterWorkspaceMutationParams
    ): Promise<SyncAfterWorkspaceMutationResult> {
        if (
            params == null ||
            typeof params !== 'object' ||
            !Array.isArray(params.changedUris) ||
            params.changedUris.some(u => typeof u !== 'string' || u.trim().length === 0)
        ) {
            throw new ResponseError(
                ErrorCodes.InvalidParams,
                'Invalid matlab/syncAfterWorkspaceMutation parameters: changedUris must be an array of non-empty URI strings.'
            )
        }
        const changedUris: string[] = []
        for (const rawUri of params.changedUris) {
            const canonicalUri = toCanonicalFileUri(rawUri)
            if (tryGetNormalizedFsPath(canonicalUri) == null) {
                throw new ResponseError(
                    ErrorCodes.InvalidParams,
                    `Invalid matlab/syncAfterWorkspaceMutation parameter: "${String(rawUri)}" is not a valid local file URI.`
                )
            }
            changedUris.push(canonicalUri)
        }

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
            const pathEpoch = await this.deps.pathSynchronizer.runRehash()
            this.deps.pathResolver.invalidateCache()
            this.deps.externalMetadataProvider?.invalidateCache?.()

            // 4. Await workspace indexing barrier convergence.
            const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS
            const wsState = await this.deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)

            if (wsState.state !== 'complete') {
                const failedUris = Array.from(new Set([...wsState.failedFiles, ...wsState.skippedFiles]))
                return {
                    synced: false,
                    workspaceEpoch: wsState.epoch,
                    pathEpoch,
                    failedUris: failedUris.length > 0 ? failedUris : changedUris,
                    reason: wsState.error ?? `Workspace indexing settled in non-complete state "${wsState.state}".`
                }
            }

            // 5. Capture stability-barrier epochs BEFORE async terminal inspection so any
            //    concurrent watcher/index/path change during Step 5 cannot produce false `synced: true`.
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
                return {
                    synced: false,
                    workspaceEpoch: wsState.epoch,
                    pathEpoch,
                    failedUris,
                    reason: `Post-mutation index state did not converge cleanly for ${failedUris.length} URI(s).`
                }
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
                return {
                    synced: false,
                    workspaceEpoch: postVerifyWsState.epoch,
                    pathEpoch: postVerifyPathEpoch,
                    failedUris: changedUris,
                    reason: 'Concurrent workspace or index mutation occurred during post-mutation terminal verification.'
                }
            }

            return {
                synced: true,
                workspaceEpoch: postVerifyWsState.epoch,
                pathEpoch: postVerifyPathEpoch
            }
        } catch (err: unknown) {
            if (err instanceof ResponseError) {
                throw err
            }
            const msg = err instanceof Error ? err.message : String(err)
            return {
                synced: false,
                failedUris: changedUris,
                reason: `Post-mutation synchronization failed: ${msg}`
            }
        } finally {
            // Always invalidate resolver, external-metadata, & rename-collision caches even when steps before runRehash fail!
            this.deps.pathResolver.invalidateCache()
            this.deps.externalMetadataProvider?.invalidateCache?.()
            this.deps.renameEnvProvider?.invalidatePathCache?.()
        }
    }
}
