// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import {
    canonicalFileKey,
    isPathWithinFolder,
    normalizeFileSystemPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'

export type MutationPathCheckResult =
    | { readonly ok: true }
    | {
        readonly ok: false
        readonly reason: string
        readonly reasonCode?: 'symbolic_link' | 'workspace_root_conflict'
    }

/** Validate mutation targets against one layout attempt's workspace roots. */
export default class MutationPathPolicy {
    private resolvedRoots: Promise<readonly string[]> | undefined

    constructor (
        private readonly workspaceFolderUris: readonly string[],
        private readonly operation: 'rename' | 'delete'
    ) {}

    async checkPath (targetFsPath: string, expectedKind: 'file' | 'directory'): Promise<MutationPathCheckResult> {
        if (this.workspaceFolderUris.length === 0) {
            return { ok: false, reason: `No active workspace roots are available to validate ${this.operation} containment.` }
        }

        const normalizedTarget = normalizeFileSystemPath(targetFsPath)
        let lstat
        try {
            lstat = await fs.lstat(normalizedTarget)
        } catch (err: unknown) {
            return { ok: false, reason: `Cannot inspect ${this.operation} target "${normalizedTarget}": ${String(err)}` }
        }
        if (lstat.isSymbolicLink()) {
            return { ok: false, reasonCode: 'symbolic_link', reason: `Cannot safely ${this.operation} symbolic link "${normalizedTarget}".` }
        }
        if (expectedKind === 'directory' && !lstat.isDirectory()) {
            return { ok: false, reason: `Expected directory at "${normalizedTarget}", found non-directory.` }
        }
        if (expectedKind === 'file' && !lstat.isFile()) {
            return { ok: false, reason: `Expected regular file at "${normalizedTarget}", found non-file.` }
        }

        let realTarget: string
        try {
            realTarget = normalizeFileSystemPath(await fs.realpath(normalizedTarget))
        } catch (err: unknown) {
            return { ok: false, reason: `Cannot resolve real path for "${normalizedTarget}": ${String(err)}` }
        }
        const realTargetUri = toCanonicalFileUri(realTarget)
        const roots = await this.getResolvedRoots()

        if (expectedKind === 'directory') {
            if (roots.some(rootUri => isPathWithinFolder(rootUri, realTargetUri))) {
                return {
                    ok: false,
                    reasonCode: 'workspace_root_conflict',
                    reason: `Refusing to ${this.operation} "${normalizedTarget}" because it is or contains a configured workspace root.`
                }
            }
        } else if (roots.some(rootUri => canonicalFileKey(rootUri) === canonicalFileKey(realTargetUri))) {
            return {
                ok: false,
                reasonCode: 'workspace_root_conflict',
                reason: `Refusing to ${this.operation} workspace root "${normalizedTarget}".`
            }
        }

        if (!roots.some(rootUri => isPathWithinFolder(realTargetUri, rootUri))) {
            const label = this.operation === 'rename' ? 'Rename' : 'Deletion'
            return { ok: false, reason: `${label} target "${normalizedTarget}" resolves outside configured workspace roots.` }
        }

        return { ok: true }
    }

    private async getResolvedRoots (): Promise<readonly string[]> {
        this.resolvedRoots ??= this.resolveRoots()
        return await this.resolvedRoots
    }

    private async resolveRoots (): Promise<readonly string[]> {
        const resolved: string[] = []
        for (const folderUri of this.workspaceFolderUris) {
            const rootFsPath = tryGetNormalizedFsPath(folderUri)
            if (rootFsPath == null) {
                continue
            }
            try {
                resolved.push(toCanonicalFileUri(normalizeFileSystemPath(await fs.realpath(rootFsPath))))
            } catch {
                continue
            }
        }
        return resolved
    }
}
