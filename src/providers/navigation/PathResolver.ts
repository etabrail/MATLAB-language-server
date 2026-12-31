// Copyright 2022 - 2026 The MathWorks, Inc.

import ReadLeases from '../../lifecycle/ReadLeases'
import { basename, dirname } from 'node:path'
import type { FileEvent } from 'vscode-languageserver'
import WorkingFolderPaths, { ConfirmTarget } from './WorkingFolderPaths'
import MVM from '../../mvm/impl/MVM'
import withLocalReply from '../../mvm/LocalReply'
import type MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import Logger from '../../logging/Logger'
import parse from '../../mvm/MdaParser'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import { canonicalFileKey, normalizeFileSystemPath, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'

export type PathResolutionResult =
    | { status: 'resolved', uri: string, canonicalKey: string, fsPath: string }
    | { status: 'not_found' }
    | { status: 'error', message: string }

/**
 * Epoch-cached, source-faithful MATLAB symbol path resolver backed by
 * matlabls.handlers.navigation.resolveNameToPath.
 *
 * Key invariants (verified in Phase 0 R3):
 * - Executes through PathSynchronizer's serialized CWD/path queue when provided.
 * - Preserves MATLAB path-precedence shadowing (on-path roots override contextFile dir).
 * - Distinguishes genuine resolver errors from clean not_found ('').
 * - Unsaved text changes invalidate active reads but do not change MATLAB's disk paths.
 *   Only verified working-folder resolutions can survive unrelated disk events.
 * - Does NOT resolve MATLAB import statements or @ClassFolder supplementary member names
 *   (e.g. 'AtClass.helper' returns ''); callers must use Scoped Import Recovery and
 *   classdef-owner identity for those cases.
 */
class PathResolver {
    private static readonly maxPathsAcrossEdits = 1024
    private static readonly localGroupSize = 64
    private static readonly referenceGroupSize = 32
    private cacheEpoch = 0
    private readonly workingFolderPaths?: WorkingFolderPaths
    private readonly diskPaths = new Map<string, PathResolutionResult>()
    private readonly revisionCache = new Map<string, PathResolutionResult>()
    private readonly builtinCache = new Map<string, boolean>()

    constructor (
        private readonly mvm: MVM,
        private readonly pathSynchronizer?: PathSynchronizer,
        private readonly session?: Pick<MatlabLifecycleManager, 'isLocalSession'>
    ) {
        if (process.platform === 'win32' && pathSynchronizer != null && session != null) {
            this.workingFolderPaths = new WorkingFolderPaths(pathSynchronizer, session, PathResolver.maxPathsAcrossEdits)
        }
        this.pathSynchronizer?.onPathEpochChanged(() => {
            this.invalidateCache()
        })
    }

    /** Advance the read epoch. Pass the changed URIs only when the disk mutation is known. */
    invalidateCache (cause: 'buffer' | 'path' | ReadonlyArray<string | FileEvent> = 'path'): void {
        ReadLeases.revoke()
        this.cacheEpoch += 1
        this.builtinCache.clear()
        this.revisionCache.clear()
        if (cause === 'buffer') return
        this.diskPaths.clear()
        this.workingFolderPaths?.invalidate(cause === 'path' ? [] : cause)
    }

    private lookup (key: string): PathResolutionResult | undefined {
        return this.diskPaths.get(key) ?? this.revisionCache.get(key)
    }

    private remember (key: string, result: PathResolutionResult, epoch: number): void {
        if (result.status === 'error' || this.cacheEpoch !== epoch) return

        // Keep misses and overflow available for the rest of the current scan.
        if (result.status === 'resolved' && this.diskPaths.size < PathResolver.maxPathsAcrossEdits) {
            this.diskPaths.set(key, result)
        } else {
            this.revisionCache.set(key, result)
        }
    }

    private resolvedFile (path: string): PathResolutionResult {
        const fsPath = normalizeFileSystemPath(path)
        return {
            status: 'resolved',
            uri: toCanonicalFileUri(fsPath),
            canonicalKey: canonicalFileKey(fsPath),
            fsPath
        }
    }

    getCacheEpoch (): number {
        return this.cacheEpoch
    }

    async getMatlabRoot (): Promise<string | null> {
        return (await this.pathSynchronizer?.getMatlabRoot?.()) ?? null
    }

    /**
     * Resolves an identifier in the context of contextFileUri, returning a structured
     * result distinguishing 'resolved', 'not_found', and 'error'.
     */
    resolvePath (
        identifier: string,
        contextFileUri: string,
        scopeKey: string = ''
    ): Promise<PathResolutionResult> {
        return ReadLeases.observe(this.resolvePathImpl(identifier, contextFileUri, scopeKey))
    }

    private async resolvePathImpl (
        identifier: string,
        contextFileUri: string,
        scopeKey: string = ''
    ): Promise<PathResolutionResult> {
        if (!this.mvm.isReady()) {
            return { status: 'error', message: 'MATLAB MVM is not ready.' }
        }

        let pathEpoch = 0
        if (this.pathSynchronizer != null) {
            try {
                pathEpoch = await this.pathSynchronizer.ensurePathReady()
            } catch (err) {
                const message = String(err)
                Logger.error(`Path synchronization failed before resolving "${identifier}": ${message}`)
                return { status: 'error', message }
            }
        }

        const snapshotEpoch = this.cacheEpoch
        const canonicalContextKey = contextFileUri.length > 0 ? canonicalFileKey(contextFileUri) : ''
        const keyPrefix = `${pathEpoch}|${canonicalContextKey}|${scopeKey}|`
        const cacheKey = keyPrefix + identifier

        const cached = this.lookup(cacheKey)
        if (cached != null) {
            return cached
        }

        const contextFile = contextFileUri.length > 0
            ? (tryGetNormalizedFsPath(contextFileUri) ?? '')
            : ''

        const executeResolve = async (): Promise<PathResolutionResult> => {
            try {
                const syncErr = this.pathSynchronizer?.getLastPathSyncError?.()
                if (syncErr != null) {
                    return { status: 'error', message: syncErr.message }
                }
                const request = async (replyId?: string): Promise<{ result: unknown[] } | { error: { msg?: string } }> => {
                    const args: unknown[] = [identifier, contextFile]
                    if (replyId != null) {
                        args.push(replyId)
                        if (this.diskPaths.size + PathResolver.localGroupSize <= PathResolver.maxPathsAcrossEdits) {
                            args.push(PathResolver.localGroupSize)
                        }
                    }
                    return await this.mvm.feval('matlabls.handlers.navigation.resolveNameToPath', 1, args)
                }
                const response = process.platform === 'win32' && this.session?.isLocalSession === true
                    ? await withLocalReply(request, value => ({ result: Array.isArray(value) ? value : [value] }))
                    : await request()
                const postSyncErr = this.pathSynchronizer?.getLastPathSyncError?.()
                if (postSyncErr != null) {
                    return { status: 'error', message: postSyncErr.message }
                }

                if (response == null || 'error' in response) {
                    const message = response?.error?.msg != null
                        ? String(response.error.msg)
                        : 'Unknown error received while resolving path.'
                    Logger.error('Error received while resolving paths:')
                    Logger.error(message)
                    return { status: 'error', message }
                }

                const resolvedFsPath = parse(response.result[0]) as string
                if (typeof resolvedFsPath !== 'string' || resolvedFsPath.length === 0) {
                    return { status: 'not_found' }
                }

                // The local reply can include other exact paths confirmed by MATLAB in the same directory.
                for (const neighbor of response.result.slice(1) as string[]) {
                    this.remember(keyPrefix + basename(neighbor, '.m'), this.resolvedFile(neighbor), snapshotEpoch)
                }
                return this.resolvedFile(resolvedFsPath)
            } catch (err) {
                const message = String(err)
                Logger.error('Error caught while resolving paths:')
                Logger.error(message)
                return { status: 'error', message }
            }
        }

        const result = this.pathSynchronizer != null
            ? await this.pathSynchronizer.runSerializedPathOp(executeResolve)
            : await executeResolve()

        this.remember(cacheKey, result, snapshotEpoch)

        return result
    }

    /**
     * Batch-resolves multiple `(identifier, contextFileUri, scopeKey)` tuples in a single
     * serialized MVM call, preserving exact per-entry caching, epoch invalidation, and
     * error-vs-not_found semantics while avoiding per-identifier Bayeux round-trip latency.
     */
    resolvePathsBatch (
        requests: ReadonlyArray<{
            readonly identifier: string
            readonly contextFileUri: string
            readonly scopeKey?: string
        }>,
        relatedNames?: (width: number) => readonly string[],
        confirms?: ConfirmTarget
    ): Promise<PathResolutionResult[]> {
        return ReadLeases.observe(this.resolvePathsBatchImpl(requests, relatedNames, confirms))
    }

    private async resolvePathsBatchImpl (
        requests: ReadonlyArray<{
            readonly identifier: string
            readonly contextFileUri: string
            readonly scopeKey?: string
        }>,
        relatedNames?: (width: number) => readonly string[],
        confirms?: ConfirmTarget
    ): Promise<PathResolutionResult[]> {
        if (requests.length === 0) {
            return []
        }
        if (!this.mvm.isReady()) {
            return requests.map(() => ({ status: 'error', message: 'MATLAB MVM is not ready.' }))
        }

        let pathEpoch = 0
        if (this.pathSynchronizer != null) {
            try {
                pathEpoch = await this.pathSynchronizer.ensurePathReady()
            } catch (err) {
                const message = String(err)
                Logger.error(`Path synchronization failed before batch path resolution: ${message}`)
                return requests.map(() => ({ status: 'error', message }))
            }
        }

        const snapshotEpoch = this.cacheEpoch
        const results: Array<PathResolutionResult | undefined> = new Array(requests.length)
        const pendingKeyToIndices = new Map<string, number[]>()
        const pendingPayloads: Array<{ readonly cacheKey: string, readonly name: string, readonly contextFile: string }> = []

        for (let i = 0; i < requests.length; i++) {
            const req = requests[i]
            const canonicalContextKey = req.contextFileUri.length > 0 ? canonicalFileKey(req.contextFileUri) : ''
            const prefix = `${pathEpoch}|${canonicalContextKey}|${req.scopeKey ?? ''}|`
            const cacheKey = prefix + req.identifier
            let cached = this.lookup(cacheKey)
            if (cached == null && (req.scopeKey ?? '') === '') {
                cached = this.workingFolderPaths?.lookup(req.identifier, req.contextFileUri, pathEpoch, snapshotEpoch, confirms)
                if (cached != null) this.remember(cacheKey, cached, snapshotEpoch)
            }
            if (cached != null) {
                results[i] = cached
                continue
            }
            const existingIndices = pendingKeyToIndices.get(cacheKey)
            if (existingIndices != null) {
                existingIndices.push(i)
            } else {
                pendingKeyToIndices.set(cacheKey, [i])
                const contextFile = req.contextFileUri.length > 0
                    ? (tryGetNormalizedFsPath(req.contextFileUri) ?? '')
                    : ''
                pendingPayloads.push({ cacheKey, name: req.identifier, contextFile })
                // A single cold reference can share the MATLAB call with other names from its caller.
                if (requests.length === 1 && process.platform === 'win32' && this.session?.isLocalSession === true &&
                    relatedNames != null && this.diskPaths.size + PathResolver.referenceGroupSize <= PathResolver.maxPathsAcrossEdits) {
                    for (const name of relatedNames(PathResolver.referenceGroupSize)) {
                        const key = prefix + name
                        if (name !== req.identifier && this.lookup(key) == null) {
                            pendingPayloads.push({ cacheKey: key, name, contextFile })
                        }
                    }
                }
            }
        }

        if (pendingPayloads.length > 0) {
            const executeBatch = async (): Promise<PathResolutionResult[]> => {
                try {
                    const syncErr = this.pathSynchronizer?.getLastPathSyncError?.()
                    if (syncErr != null) {
                        return pendingPayloads.map(() => ({ status: 'error', message: syncErr.message }))
                    }
                    // The batch handler uses the caller only to find a fallback folder.
                    const first = pendingPayloads[0]
                    const folder = dirname(first.contextFile)
                    const shared = pendingPayloads.length > 1 && first.contextFile !== '' &&
                        pendingPayloads.every(p => p.name === first.name && dirname(p.contextFile) === folder)
                    const wire = (shared ? [first] : pendingPayloads).map(p => ({ name: p.name, contextFile: p.contextFile }))
                    const payload = JSON.stringify(wire)
                    const request = async (replyId?: string): Promise<{ result: unknown[] } | { error: { msg?: string } }> =>
                        await this.mvm.feval('matlabls.handlers.navigation.resolveNamesToPaths', 1,
                            replyId == null ? [payload] : [payload, replyId])
                    const response = process.platform === 'win32' && this.session?.isLocalSession === true
                        ? await withLocalReply(request, value => ({ result: [value] }))
                        : await request()
                    const postSyncErr = this.pathSynchronizer?.getLastPathSyncError?.()
                    if (postSyncErr != null) {
                        return pendingPayloads.map(() => ({ status: 'error', message: postSyncErr.message }))
                    }
                    if (response == null || 'error' in response) {
                        const message = response?.error?.msg != null
                            ? String(response.error.msg)
                            : 'Unknown error received while batch-resolving paths.'
                        Logger.error(`Error received while batch-resolving paths: ${message}`)
                        return pendingPayloads.map(() => ({ status: 'error', message }))
                    }
                    const rawJson = parse(response.result[0]) as unknown
                    if (typeof rawJson !== 'string') {
                        const message = 'Unexpected non-string payload from resolveNamesToPaths.'
                        Logger.error(message)
                        return pendingPayloads.map(() => ({ status: 'error', message }))
                    }
                    const decoded = JSON.parse(rawJson) as { paths?: unknown, errors?: unknown }
                    const rawPaths = Array.isArray(decoded.paths)
                        ? decoded.paths
                        : (typeof decoded.paths === 'string' ? [decoded.paths] : [])
                    const rawErrors = Array.isArray(decoded.errors)
                        ? decoded.errors
                        : (typeof decoded.errors === 'string' ? [decoded.errors] : [])
                    if (rawPaths.length !== wire.length) {
                        const message = `Batch path resolver returned ${rawPaths.length} entries for ${wire.length} requests.`
                        Logger.error(message)
                        return pendingPayloads.map(() => ({ status: 'error', message }))
                    }
                    const resolved = wire.map((_, idx): PathResolutionResult => {
                        const errMsg = rawErrors[idx]
                        if (typeof errMsg === 'string' && errMsg.length > 0) {
                            return { status: 'error', message: errMsg }
                        }
                        const resolvedFsPath = rawPaths[idx]
                        if (typeof resolvedFsPath !== 'string' || resolvedFsPath.length === 0) {
                            return { status: 'not_found' }
                        }
                        return this.resolvedFile(resolvedFsPath)
                    })
                    return shared ? pendingPayloads.map(() => resolved[0]) : resolved
                } catch (err) {
                    const message = String(err)
                    Logger.error(`Error caught while batch-resolving paths: ${message}`)
                    return pendingPayloads.map(() => ({ status: 'error', message }))
                }
            }

            const batchResults = this.pathSynchronizer != null
                ? await this.pathSynchronizer.runSerializedPathOp(executeBatch)
                : await executeBatch()

            for (let j = 0; j < pendingPayloads.length; j++) {
                const { cacheKey } = pendingPayloads[j]
                const res = batchResults[j] ?? { status: 'error', message: 'Missing batch resolution result.' }
                const indices = pendingKeyToIndices.get(cacheKey)
                if (indices != null && this.cacheEpoch === snapshotEpoch && (requests[indices[0]].scopeKey ?? '') === '') {
                    const { name, contextFile } = pendingPayloads[j]
                    this.workingFolderPaths?.remember(name, contextFile, res, pathEpoch)
                }
                // Only requested results own output slots. Retain successful extra paths only.
                if (indices != null || res.status === 'resolved') this.remember(cacheKey, res, snapshotEpoch)
                for (const idx of indices ?? []) {
                    results[idx] = res
                }
            }
        }

        return results.map(r => r ?? { status: 'error', message: 'Missing batch resolution result.' })
    }

    /**
     * Batch-checks which bare identifiers are MATLAB C++ built-ins (`exist(name, 'builtin') == 5`),
     * caching results per cacheEpoch so outgoing-calls analysis does not flag MATLAB built-ins
     * (e.g. `nargin`, `error`, `size`, `zeros`) as unresolved `not_found`.
     */
    async checkBuiltins (names: readonly string[]): Promise<ReadonlySet<string>> {
        const result = new Set<string>()
        const uncached: string[] = []
        for (const raw of names) {
            if (raw.length === 0 || raw.includes('.')) {
                continue
            }
            const cached = this.builtinCache.get(raw)
            if (cached === true) {
                result.add(raw)
            } else if (cached === undefined && !uncached.includes(raw)) {
                uncached.push(raw)
            }
        }
        if (uncached.length === 0 || !this.mvm.isReady()) {
            return result
        }

        const snapshotEpoch = this.cacheEpoch
        const executeCheck = async (): Promise<Set<string> | null> => {
            try {
                const response = await this.mvm.feval(
                    'matlabls.handlers.navigation.checkBuiltinNames',
                    1,
                    [uncached.join(',')]
                )
                if (response == null || 'error' in response) {
                    return null
                }
                const parsed = parse(response.result[0]) as unknown
                if (typeof parsed !== 'string') {
                    return null
                }
                const matched = new Set<string>()
                if (parsed.length > 0) {
                    for (const token of parsed.split(',')) {
                        if (token.length > 0) {
                            matched.add(token)
                        }
                    }
                }
                return matched
            } catch {
                return null
            }
        }

        const matchedSet = this.pathSynchronizer != null
            ? await this.pathSynchronizer.runSerializedPathOp(executeCheck)
            : await executeCheck()

        if (matchedSet != null) {
            for (const nm of uncached) {
                const isBuiltin = matchedSet.has(nm)
                if (this.cacheEpoch === snapshotEpoch) {
                    this.builtinCache.set(nm, isBuiltin)
                }
                if (isBuiltin) {
                    result.add(nm)
                }
            }
        }
        return result
    }
}

export default PathResolver
