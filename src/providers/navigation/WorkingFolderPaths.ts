// Copyright 2026 The MathWorks, Inc.

import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import type PathSynchronizer from '../../lifecycle/PathSynchronizer'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'
import type { PathResolutionResult } from './PathResolver'

interface WorkingFolderHit {
    folder: string
    pathEpoch: number
    checkedEpoch: number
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

    invalidate (uris: readonly string[]): void {
        if (uris.length === 0) this.hits.clear()
        for (const uri of uris) {
            if (this.hits.size === 0) return
            const file = tryGetNormalizedFsPath(uri)
            if (file == null || !/^[a-zA-Z]\w*\.m$/i.test(basename(file)) ||
                !this.synchronizer.isSynchronizedWorkingFolder(dirname(file))) {
                this.hits.clear()
                return
            }
            this.hits.delete(basename(file).slice(0, -2).toLowerCase())
        }
    }

    remember (name: string, caller: string, result: PathResolutionResult, pathEpoch: number): void {
        if (result.status !== 'resolved' || !this.session.isLocalSession ||
            !/^[a-zA-Z]\w*$/.test(name) || this.hits.size >= this.limit) return
        const folder = dirname(caller)
        if (!/^[a-z]:\\/i.test(folder) || /[\\/]([@+][^\\/]+|private)([\\/]|$)/i.test(folder) ||
            !this.synchronizer.isSynchronizedWorkingFolder(folder) ||
            basename(result.fsPath) !== name + '.m' || canonicalFileKey(dirname(result.fsPath)) !== canonicalFileKey(folder)) return
        this.hits.set(name.toLowerCase(), { folder, pathEpoch, checkedEpoch: -1, result })
    }

    lookup (name: string, uri: string, pathEpoch: number, readEpoch: number): PathResolutionResult | undefined {
        const key = name.toLowerCase()
        const entry = this.hits.get(key)
        if (entry == null || entry.pathEpoch !== pathEpoch || !this.session.isLocalSession ||
            basename(entry.result.fsPath) !== name + '.m') return
        const caller = tryGetNormalizedFsPath(uri)
        if (caller == null || dirname(caller) !== entry.folder) return

        // Check for non-source competitors once per name and revision before extending a hit.
        if (entry.checkedEpoch !== readEpoch) {
            const stem = join(entry.folder, name)
            if (!existsSync(entry.result.fsPath) || WorkingFolderPaths.competingExtensions.some(ext => existsSync(stem + ext)) ||
                existsSync(join(entry.folder, '@' + name))) {
                this.hits.delete(key)
                return
            }
            entry.checkedEpoch = readEpoch
        }
        return entry.result
    }
}
