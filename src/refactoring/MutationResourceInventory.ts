// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import { ErrorCodes, ResponseError } from 'vscode-languageserver'
import { computeRawByteSha256 } from '../indexing/Indexer'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { captureDirectoryTree } from './MutationDirectoryTree'
import type { DirectoryTree } from './MutationDirectoryTree'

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

    /** All inventoried files. */
    fileEntries (): IterableIterator<ResourceInventoryFile> {
        return this.files.values()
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

interface ExpectedClassFolderTree extends DirectoryTree {
    readonly kind: 'class_folder'
    readonly allowedFileKey: string
}

export interface ExpectedRenamedDirectoryTree extends DirectoryTree {
    readonly kind: 'renamed_dir'
    readonly expectedFileHashesByKey: ReadonlyMap<string, string>
}

/** Expected on-disk state of a class folder deleted or a directory tree moved by a plan. */
export type ExpectedDirectoryTree = ExpectedClassFolderTree | ExpectedRenamedDirectoryTree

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

function hasSameDirectoryKeys (actual: DirectoryTree, expected: DirectoryTree): boolean {
    if (actual.directories.length !== expected.directories.length) {
        return false
    }
    const expectedKeys = new Set(expected.directories.map(directory => directory.key))
    if (expectedKeys.size !== expected.directories.length) {
        return false
    }
    const actualKeys = new Set<string>()
    for (const directory of actual.directories) {
        if (!expectedKeys.has(directory.key) || actualKeys.has(directory.key)) {
            return false
        }
        actualKeys.add(directory.key)
    }
    return actualKeys.size === expectedKeys.size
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
    const captured = await captureDirectoryTree(tree.rootFsPath, tree.rootUri)
    if (!captured.ok) {
        if (captured.reason === 'io') {
            throw new ResponseError(
                ErrorCodes.InternalError,
                captured.operation === 'inspect'
                    ? `Failed to inspect the ${tree.kind === 'class_folder' ? 'class folder' : 'rename source'} directory during freshness verification.`
                    : 'Failed to enumerate a sealed directory during freshness verification.'
            )
        }
        return false
    }

    const actual = captured.tree
    if (!hasSameDirectoryKeys(actual, tree)) {
        return false
    }
    if (tree.kind === 'class_folder') {
        return actual.files.length === 1 && actual.files[0].key === tree.allowedFileKey
    }
    if (actual.files.length !== tree.expectedFileHashesByKey.size) {
        return false
    }
    const seenFileKeys = new Set<string>()
    for (const file of actual.files) {
        if (seenFileKeys.has(file.key)) {
            return false
        }
        const expectedHash = tree.expectedFileHashesByKey.get(file.key)
        if (expectedHash == null) {
            return false
        }
        seenFileKeys.add(file.key)
        if (openKeys?.has(file.key) === true) {
            continue
        }
        const diskInfo = await readFileRawSha256(file.fsPath)
        if (diskInfo.status !== 'ok' || diskInfo.rawSha256 !== expectedHash) {
            return false
        }
    }
    return seenFileKeys.size === tree.expectedFileHashesByKey.size
}

export interface RenamedDirectorySnapshot {
    readonly ok: true
    readonly tree: ExpectedRenamedDirectoryTree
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
    const captured = await captureDirectoryTree(dirFsPath, dirUri)
    if (!captured.ok) {
        return { ok: false }
    }

    const seenDirectoryKeys = new Set<string>()
    for (const directory of captured.tree.directories) {
        if (seenDirectoryKeys.has(directory.key)) {
            return { ok: false }
        }
        seenDirectoryKeys.add(directory.key)
    }

    const expectedFileHashesByKey = new Map<string, string>()
    const fileHashesByUri: Array<{ uri: string, sha256: string }> = []
    for (const file of captured.tree.files) {
        if (expectedFileHashesByKey.has(file.key)) {
            return { ok: false }
        }
        const sha256 = await resolveFileSha256(file.key, file.fsPath)
        if (sha256 == null) {
            return { ok: false }
        }
        expectedFileHashesByKey.set(file.key, sha256)
        fileHashesByUri.push({ uri: file.uri, sha256 })
    }

    return {
        ok: true,
        tree: {
            ...captured.tree,
            kind: 'renamed_dir',
            expectedFileHashesByKey
        },
        fileHashesByUri
    }
}
