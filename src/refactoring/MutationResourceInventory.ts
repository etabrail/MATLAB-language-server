// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import { ErrorCodes, ResponseError } from 'vscode-languageserver'
import { computeRawByteSha256 } from '../indexing/Indexer'
import {
    canonicalFileKey,
    joinNormalizedPath,
    normalizeFileSystemPath,
    toCanonicalFileUri
} from '../utils/CanonicalUriUtils'

/**
 * The single server-owned inventory of filesystem resources bound into a mutation plan.
 *
 * Every file the edit reads and every directory the edit touches is recorded here exactly
 * once while the plan is prepared. The published plan token and every freshness check
 * derive from this inventory, so the server never maintains parallel touched-file or
 * touched-directory records.
 */
export class MutationResourceInventory {
    private readonly files = new Map<string, ResourceInventoryFile>()
    private readonly directories = new Map<string, ResourceInventoryDirectory>()

    recordFile (uri: string, rawSha256: string): void {
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        if (!this.files.has(key)) {
            this.files.set(key, { uri: canonical, key, rawSha256 })
        }
    }

    recordDirectory (uri: string): void {
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        if (!this.directories.has(key)) {
            this.directories.set(key, { uri: canonical, key })
        }
    }

    getFile (key: string): ResourceInventoryFile | undefined {
        return this.files.get(key)
    }

    hasFile (key: string): boolean {
        return this.files.has(key)
    }

    hasDirectory (key: string): boolean {
        return this.directories.has(key)
    }

    /** Canonical URI of every inventoried directory, ordered by canonical key. */
    directoryUris (): string[] {
        return [...this.directories.values()]
            .sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)))
            .map(directory => directory.uri)
    }

    /** Immutable wire snapshot for the plan token: `resources.files` and `resources.directories`. */
    toTokenResources (): MutationResourceInventorySnapshot {
        const files: Record<string, string> = {}
        for (const file of this.files.values()) {
            files[file.uri] = file.rawSha256
        }
        return Object.freeze({ files: Object.freeze(files), directories: Object.freeze(this.directoryUris()) })
    }
}

export interface ResourceInventoryFile {
    readonly uri: string
    readonly key: string
    readonly rawSha256: string
}

interface ResourceInventoryDirectory {
    readonly uri: string
    readonly key: string
}

export interface MutationResourceInventorySnapshot {
    readonly files: Readonly<Record<string, string>>
    readonly directories: readonly string[]
}

export const MAX_DIRECTORY_TREE_SEAL_ENTRIES = 1000

/**
 * Expected on-disk state of one directory tree bound into a mutation plan.
 *
 * Both mutation operations share this record and its verification traversal:
 * safe delete seals the `@Class` folder that disappears with the class, and
 * rename seals every directory tree moved by the edit.
 */
export type ExpectedDirectoryTree =
    | {
        readonly kind: 'class_folder'
        readonly rootFsPath: string
        readonly rootUri: string
        readonly allowedFileFsPath: string
        readonly expectedEmptySubdirUris: readonly string[]
    }
    | {
        readonly kind: 'renamed_dir'
        readonly rootFsPath: string
        readonly rootUri: string
        readonly expectedFileHashesByKey: ReadonlyMap<string, string>
        readonly expectedSubdirKeys: ReadonlySet<string>
        /** Original on-disk URI spelling for every expected subdirectory (case preserved). */
        readonly expectedSubdirUris: readonly string[]
    }

function isMissingFsError (err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
}

type DiskHashReadResult =
    | { readonly status: 'ok', readonly rawSha256: string }
    | { readonly status: 'missing' }
    | { readonly status: 'not_file' }

/**
 * Reads the exact raw-byte SHA-256 hash from disk, distinguishing
 * `ENOENT`/`ENOTDIR` (missing/stale) from hard I/O failures (`EACCES`, `EIO`, etc.)
 * which throw an LSP `ResponseError(ErrorCodes.InternalError)`.
 */
async function readFileRawSha256 (fsPath: string): Promise<DiskHashReadResult> {
    try {
        const lstat = await fs.lstat(fsPath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
            return { status: 'not_file' }
        }
        return { status: 'ok', rawSha256: computeRawByteSha256(await fs.readFile(fsPath)) }
    } catch (err: unknown) {
        if (err instanceof ResponseError) {
            throw err
        }
        if (isMissingFsError(err)) {
            return { status: 'missing' }
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Failed to read a file during directory freshness verification.'
        )
    }
}

async function lstatDirectoryRoot (
    normalizedRoot: string,
    operation: string
): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
    try {
        const rootLstat = await fs.lstat(normalizedRoot)
        if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
            return null
        }
        return rootLstat
    } catch (err: unknown) {
        if (isMissingFsError(err)) {
            return null
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            `Failed to inspect the ${operation} directory during freshness verification.`
        )
    }
}

interface DirectoryWalkState {
    foundSubdirKeys: Set<string>
    fileCount: number
}

/**
 * Shared recursive traversal for sealed directory trees.
 *
 * Visits every entry once, refusing symlinks, non-regular entries and trees that exceed
 * the seal budget. The file predicate decides per file whether the tree is still intact;
 * it returns false as soon as one file breaks the seal.
 */
async function walkExpectedDirectoryTree (
    tree: ExpectedDirectoryTree,
    curDir: string,
    state: DirectoryWalkState,
    checkFile: (childPath: string, childKey: string) => Promise<boolean>
): Promise<boolean> {
    let entries
    try {
        entries = await fs.readdir(curDir, { withFileTypes: true })
    } catch (err: unknown) {
        if (isMissingFsError(err)) {
            return false
        }
        throw new ResponseError(
            ErrorCodes.InternalError,
            'Failed to enumerate a sealed directory during freshness verification.'
        )
    }
    for (const entry of entries) {
        state.fileCount += 1
        if (state.fileCount > MAX_DIRECTORY_TREE_SEAL_ENTRIES) {
            return false
        }
        if (entry.isSymbolicLink()) {
            return false
        }
        const childPath = joinNormalizedPath(curDir, entry.name)
        if (entry.isDirectory()) {
            state.foundSubdirKeys.add(canonicalFileKey(childPath))
            if (!(await walkExpectedDirectoryTree(tree, childPath, state, checkFile))) {
                return false
            }
        } else if (entry.isFile()) {
            if (!(await checkFile(childPath, canonicalFileKey(childPath)))) {
                return false
            }
        } else {
            return false
        }
    }
    return true
}

/**
 * Re-verifies the complete filesystem tree of a directory bound into a mutation plan.
 *
 * Both `class_folder` and `renamed_dir` seals reject added files, removed files, symlinks
 * and directory drift. `renamed_dir` additionally enforces the exact raw-byte hash of
 * every sealed file (skipping files whose open buffer the plan already verified).
 * Hard I/O errors throw `ResponseError(ErrorCodes.InternalError)`.
 */
export async function verifyExpectedDirectoryTree (
    tree: ExpectedDirectoryTree,
    openKeys?: ReadonlySet<string>
): Promise<boolean> {
    const normalizedRoot = normalizeFileSystemPath(tree.rootFsPath)
    if (await lstatDirectoryRoot(normalizedRoot, tree.kind === 'class_folder' ? 'class folder' : 'rename source') == null) {
        return false
    }

    const compareKey = (p: string): string => process.platform === 'win32' ? p.toLowerCase() : p
    const state: DirectoryWalkState = { foundSubdirKeys: new Set<string>(), fileCount: 0 }

    let checkFile: (childPath: string, childKey: string) => Promise<boolean>
    if (tree.kind === 'class_folder') {
        const allowedKey = compareKey(normalizeFileSystemPath(tree.allowedFileFsPath))
        let foundAllowedFile = false
        checkFile = async (childPath) => {
            if (compareKey(normalizeFileSystemPath(childPath)) !== allowedKey) {
                return false
            }
            foundAllowedFile = true
            return true
        }
        if (!(await walkExpectedDirectoryTree(tree, normalizedRoot, state, checkFile)) || !foundAllowedFile) {
            return false
        }
        const expectedSubdirKeys = new Set(tree.expectedEmptySubdirUris.map(u => canonicalFileKey(u)))
        return state.foundSubdirKeys.size === expectedSubdirKeys.size &&
            [...expectedSubdirKeys].every(k => state.foundSubdirKeys.has(k))
    }

    const foundFileKeys = new Set<string>()
    checkFile = async (childPath, childKey) => {
        foundFileKeys.add(childKey)
        const expectedHash = tree.expectedFileHashesByKey.get(childKey)
        if (expectedHash == null) {
            return false
        }
        if (openKeys?.has(childKey) === true) {
            return true
        }
        const diskInfo = await readFileRawSha256(childPath)
        return diskInfo.status === 'ok' && diskInfo.rawSha256 === expectedHash
    }
    if (!(await walkExpectedDirectoryTree(tree, normalizedRoot, state, checkFile))) {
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
    return state.foundSubdirKeys.size === tree.expectedSubdirKeys.size &&
        [...tree.expectedSubdirKeys].every(k => state.foundSubdirKeys.has(k))
}

export interface RenamedDirectorySnapshot {
    readonly ok: true
    readonly tree: ExpectedDirectoryTree
    readonly fileHashesByUri: ReadonlyArray<{ uri: string, sha256: string }>
}

/**
 * Captures the immutable expected state of a directory tree moved by a rename.
 *
 * File hashes come from the planning index first (open buffers whose disk state matches,
 * then their buffer hash; closed files from the scanned snapshot) and fall back to a
 * direct disk read for any other regular file inside the tree.
 */
export async function captureRenamedDirectoryTree (
    dirUri: string,
    dirFsPath: string,
    resolveFileSha256: (key: string, fsPath: string) => Promise<string | null>
): Promise<RenamedDirectorySnapshot | { readonly ok: false }> {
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
            if (entryCount > MAX_DIRECTORY_TREE_SEAL_ENTRIES || entry.isSymbolicLink()) {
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
                const sha256 = await resolveFileSha256(childKey, childPath)
                if (sha256 == null) {
                    return false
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
            kind: 'renamed_dir',
            rootFsPath: normalizedRoot,
            rootUri: toCanonicalFileUri(dirUri),
            expectedFileHashesByKey,
            expectedSubdirKeys,
            expectedSubdirUris
        },
        fileHashesByUri
    }
}
