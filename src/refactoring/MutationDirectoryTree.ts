// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import {
    canonicalFileKey,
    joinNormalizedPath,
    normalizeFileSystemPath,
    toCanonicalFileUri
} from '../utils/CanonicalUriUtils'

const MAX_DIRECTORY_TREE_ENTRIES = 1000

export interface DirectoryTreeEntry {
    readonly fsPath: string
    readonly uri: string
    readonly key: string
}

export interface DirectoryTreeDirectory extends DirectoryTreeEntry {
    readonly depth: number
}

/** One bounded, symlink-free filesystem tree, excluding the root from `directories`. */
export interface DirectoryTree {
    readonly rootFsPath: string
    readonly rootUri: string
    readonly files: readonly DirectoryTreeEntry[]
    readonly directories: readonly DirectoryTreeDirectory[]
}

export type DirectoryTreeFailureReason =
    | 'missing'
    | 'not_directory'
    | 'symbolic_link'
    | 'non_regular'
    | 'too_many_entries'
    | 'io'

export interface DirectoryTreeFailure {
    readonly ok: false
    readonly reason: DirectoryTreeFailureReason
    readonly fsPath: string
    readonly entryName?: string
    readonly operation?: 'inspect' | 'enumerate'
    readonly error?: unknown
}

export type CaptureDirectoryTreeResult =
    | { readonly ok: true, readonly tree: DirectoryTree }
    | DirectoryTreeFailure

/**
 * Captures a directory tree with the traversal rules shared by mutation planning and
 * freshness verification. Every entry is counted once; symbolic links and non-regular
 * entries fail closed. I/O failures retain their cause for the caller's error policy.
 */
export async function captureDirectoryTree (
    dirFsPath: string,
    dirUri?: string,
    maxEntries: number = MAX_DIRECTORY_TREE_ENTRIES
): Promise<CaptureDirectoryTreeResult> {
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
        throw new RangeError(`maxEntries must be a non-negative integer, received ${String(maxEntries)}.`)
    }

    const normalizedRoot = normalizeFileSystemPath(dirFsPath)
    try {
        const rootLstat = await fs.lstat(normalizedRoot)
        if (rootLstat.isSymbolicLink()) {
            return { ok: false, reason: 'symbolic_link', fsPath: normalizedRoot }
        }
        if (!rootLstat.isDirectory()) {
            return { ok: false, reason: 'not_directory', fsPath: normalizedRoot }
        }
    } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code
        return {
            ok: false,
            reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'io',
            fsPath: normalizedRoot,
            operation: 'inspect',
            error: err
        }
    }

    const files: DirectoryTreeEntry[] = []
    const directories: DirectoryTreeDirectory[] = []
    let entryCount = 0

    const walk = async (curDir: string, depth: number): Promise<DirectoryTreeFailure | null> => {
        let entries
        try {
            entries = await fs.readdir(curDir, { withFileTypes: true })
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException)?.code
            return {
                ok: false,
                reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'io',
                fsPath: curDir,
                operation: 'enumerate',
                error: err
            }
        }

        for (const entry of entries) {
            entryCount += 1
            const childPath = joinNormalizedPath(curDir, entry.name)
            if (entryCount > maxEntries) {
                return { ok: false, reason: 'too_many_entries', fsPath: childPath }
            }
            if (entry.isSymbolicLink()) {
                return { ok: false, reason: 'symbolic_link', fsPath: childPath, entryName: entry.name }
            }

            const childUri = toCanonicalFileUri(childPath)
            if (entry.isDirectory()) {
                directories.push({
                    fsPath: childPath,
                    uri: childUri,
                    key: canonicalFileKey(childUri),
                    depth: depth + 1
                })
                const failure = await walk(childPath, depth + 1)
                if (failure != null) {
                    return failure
                }
            } else if (entry.isFile()) {
                files.push({ fsPath: childPath, uri: childUri, key: canonicalFileKey(childUri) })
            } else {
                return { ok: false, reason: 'non_regular', fsPath: childPath, entryName: entry.name }
            }
        }
        return null
    }

    const failure = await walk(normalizedRoot, 0)
    if (failure != null) {
        return failure
    }
    return {
        ok: true,
        tree: {
            rootFsPath: normalizedRoot,
            rootUri: toCanonicalFileUri(dirUri ?? normalizedRoot),
            files,
            directories
        }
    }
}
