// Copyright 2026 The MathWorks, Inc.

import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FileChangeType, FileEvent } from 'vscode-languageserver'
import type MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import type PathSynchronizer from '../../lifecycle/PathSynchronizer'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'
import type { PathResolutionResult } from './PathResolver'

export type ConfirmTarget = (name: string, canonicalKey: string) => boolean

interface WorkingFolderHit {
    folder: string
    pathEpoch: number
    checkedEpoch: number
    sourceChanged: boolean
    result: Extract<PathResolutionResult, { status: 'resolved' }>
}

/**
 * Batch resolution uses the caller's directory only for a fallback search. A MATLAB-confirmed
 * simple name in the working directory can therefore serve other callers in that directory.
 * A secondary search path entry could acquire a higher-priority shadow in another folder.
 */
export default class WorkingFolderPaths {
    private static readonly competingExtensions = ['.p', '.mexw64', '.mlx', '.slx', '.mdl', '.sfx', '.mlapp']
    private readonly hits = new Map<string, WorkingFolderHit>()

    constructor (
        private readonly synchronizer: PathSynchronizer,
        private readonly session: Pick<MatlabLifecycleManager, 'isLocalSession'>,
        private readonly limit: number
    ) {}

    invalidate (changes: ReadonlyArray<string | FileEvent>): void {
        if (changes.length === 0) this.hits.clear()
        for (const change of changes) {
            if (this.hits.size === 0) return
            const uri = typeof change === 'string' ? change : change.uri
            const file = tryGetNormalizedFsPath(uri)
            if (file == null || !/^[a-zA-Z]\w*\.m$/i.test(basename(file)) ||
                !this.synchronizer.isSynchronizedWorkingFolder(dirname(file))) {
                this.hits.clear()
                return
            }
            const key = basename(file).slice(0, -2).toLowerCase()
            const hit = this.hits.get(key)
            if (typeof change !== 'string' && change.type === FileChangeType.Changed &&
                hit != null && hit.result.canonicalKey === canonicalFileKey(file) && basename(file) === basename(hit.result.fsPath)) {
                hit.sourceChanged = true
            } else {
                this.hits.delete(key)
            }
        }
    }

    remember (name: string, caller: string, result: PathResolutionResult, pathEpoch: number): void {
        if (result.status !== 'resolved' || !this.session.isLocalSession ||
            !/^[a-zA-Z]\w*$/.test(name) || (this.hits.size >= this.limit && !this.hits.has(name.toLowerCase()))) return
        const folder = dirname(caller)
        if (!/^[a-z]:\\/i.test(folder) || /[\\/]([@+][^\\/]+|private)([\\/]|$)/i.test(folder) ||
            !this.synchronizer.isSynchronizedWorkingFolder(folder) ||
            basename(result.fsPath) !== name + '.m' || canonicalFileKey(dirname(result.fsPath)) !== canonicalFileKey(folder)) return
        this.hits.set(name.toLowerCase(), { folder, pathEpoch, checkedEpoch: -1, sourceChanged: false, result })
    }

    /**
     * Checks the spelling of the file name only, because the folder can have several valid names,
     * such as a short name (`RUNNER~1`) or a junction. The caller checks the folder.
     */
    private static exactFile (file: string): boolean {
        try {
            return lstatSync(file).isFile() && basename(realpathSync.native(file)) === basename(file)
        } catch {
            return false
        }
    }

    private static shadowed (folder: string, name: string): boolean {
        const stem = join(folder, name)
        const privateDir = join(folder, 'private')
        return this.competingExtensions.some(ext => existsSync(stem + ext)) ||
            existsSync(join(folder, '@' + name)) || existsSync(join(folder, '+' + name)) ||
            (existsSync(privateDir) && ['.m', ...this.competingExtensions].some(ext => existsSync(join(privateDir, name + ext))))
    }

    lookup (name: string, uri: string, pathEpoch: number, readEpoch: number, confirms?: ConfirmTarget): PathResolutionResult | undefined {
        const key = name.toLowerCase()
        const entry = this.hits.get(key)
        if (entry == null || entry.pathEpoch !== pathEpoch || !this.session.isLocalSession ||
            basename(entry.result.fsPath) !== name + '.m') return
        const caller = tryGetNormalizedFsPath(uri)
        if (caller == null || dirname(caller) !== entry.folder) return

        // Check for non-source competitors once per name and revision before extending a hit.
        if (entry.checkedEpoch !== readEpoch) {
            const valid = entry.sourceChanged
                ? this.synchronizer.isSynchronizedWorkingFolder(entry.folder) &&
                    confirms?.(name, entry.result.canonicalKey) === true && WorkingFolderPaths.exactFile(entry.result.fsPath)
                : existsSync(entry.result.fsPath)
            if (!valid || WorkingFolderPaths.shadowed(entry.folder, name)) {
                this.hits.delete(key)
                return
            }
            entry.sourceChanged = false
            entry.checkedEpoch = readEpoch
        }
        return entry.result
    }
}
