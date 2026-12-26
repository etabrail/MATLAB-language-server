// Copyright 2026 The MathWorks, Inc.

import MVM from '../mvm/impl/MVM'
import parse from '../mvm/MdaParser'
import Logger from '../logging/Logger'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import { normalizeFileSystemPath } from '../utils/CanonicalUriUtils'
import { CURRENT_MIN_RELEASE } from '../utils/DeprecationUtils'

export interface RenameEnvironmentInfo {
    readonly namelengthmax: number
    readonly keywords: ReadonlySet<string>
    readonly matlabRelease: string
}

export interface SymbolCollisionProbeRequest {
    readonly candidate: string
    readonly contextDir?: string
}

export interface SymbolCollisionProbeResult {
    readonly candidate: string
    readonly contextDir: string
    readonly entries: readonly string[]
    readonly isBuiltin: boolean
    readonly hasLoadedSimulinkModel: boolean
    readonly existCode: number
    readonly error?: string
}

export interface RenameEnvironmentProvider {
    /** Null means that the active MATLAB release is unknown or not supported. */
    getEnvironmentInfo: () => Promise<RenameEnvironmentInfo | null>
    probeSymbolCollisions: (
        requests: readonly SymbolCollisionProbeRequest[]
    ) => Promise<readonly SymbolCollisionProbeResult[] | null>
    invalidateSessionCache?: () => void
    invalidatePathCache?: () => void
}

function isPlainRecord (val: unknown): val is Record<string, unknown> {
    return val != null && typeof val === 'object' && !Array.isArray(val)
}

/**
 * Unwraps either a plain JSON struct object OR a 1x1 MDA struct array
 * (`MdaParser.parseStructArray` returns `[structObj]` for a scalar struct).
 * Returns `null` for non-objects, empty arrays, multi-element arrays, or nested arrays.
 */
function unwrapStructRecord (raw: unknown): Record<string, unknown> | null {
    if (isPlainRecord(raw)) {
        return raw
    }
    if (Array.isArray(raw) && raw.length === 1 && isPlainRecord(raw[0])) {
        return raw[0]
    }
    return null
}

function parseStrictBoolean (raw: unknown): boolean | null {
    if (typeof raw === 'boolean') {
        return raw
    }
    if (raw === 0 || raw === 1) {
        return raw === 1
    }
    if (isPlainRecord(raw) && raw.mwtype === 'logical' && Array.isArray(raw.mwdata) && raw.mwdata.length === 1) {
        return parseStrictBoolean(raw.mwdata[0])
    }
    return null
}

function parseStrictStringArray (raw: unknown, allowEmptyStrings: boolean): string[] | null {
    if (typeof raw === 'string') {
        if (raw.length === 0) {
            return allowEmptyStrings ? [] : null
        }
        return [raw]
    }
    if (!Array.isArray(raw)) {
        return null
    }
    const out: string[] = []
    for (const item of raw) {
        if (typeof item !== 'string') {
            return null
        }
        if (item.length === 0) {
            if (!allowEmptyStrings) {
                return null
            }
            continue
        }
        out.push(item)
    }
    return out
}

/**
 * Serialized MATLAB MVM rename-environment and collision-probe service.
 *
 * - Queries `namelengthmax`, `iskeyword`, and the MATLAB release once per MVM session
 *   (invalidated on disconnect). The analysis follows the name resolution of the supported
 *   releases, so an older release provides no environment information.
 * - Runs fresh, per-call-deduplicated batched `which(candidate, '-all')`,
 *   `exist(candidate, 'builtin')`, and loaded-Simulink checks through
 *   `PathSynchronizer.runSerializedPathOp(...)` with NO persistent probe cache
 *   so external-folder creations and Simulink load/unload state are never stale.
 */
export default class MatlabRenameEnvironmentService implements RenameEnvironmentProvider {
    /** Undefined until MATLAB answered, null for a release which is not supported. */
    private sessionEnvCache: RenameEnvironmentInfo | null | undefined

    constructor (
        private readonly mvm: MVM,
        private readonly pathSynchronizer?: PathSynchronizer
    ) {}

    invalidateSessionCache (): void {
        this.sessionEnvCache = undefined
    }

    invalidatePathCache (): void {
        // Collision probes are executed fresh per call; no persistent probe cache is retained.
    }

    async getEnvironmentInfo (): Promise<RenameEnvironmentInfo | null> {
        if (this.sessionEnvCache !== undefined) {
            return this.sessionEnvCache
        }
        if (!this.mvm.isReady()) {
            return null
        }
        try {
            const response = await this.mvm.feval(
                'matlabls.handlers.refactoring.getRenameEnvironmentInfo',
                1,
                []
            )
            if (response == null || 'error' in response) {
                Logger.error(`getRenameEnvironmentInfo failed: ${String(response?.error?.msg ?? 'unknown error')}`)
                return null
            }
            const parsed = unwrapStructRecord(parse(response.result[0]))
            if (parsed == null || parsed.status !== 'ok') {
                Logger.error(`getRenameEnvironmentInfo returned non-ok status: ${String(parsed?.errorInfo ?? 'unknown')}`)
                return null
            }
            const maxLen = typeof parsed.namelengthmax === 'number' && Number.isFinite(parsed.namelengthmax) && parsed.namelengthmax > 0
                ? Math.floor(parsed.namelengthmax)
                : 0
            const kwList = parseStrictStringArray(parsed.keywords, false)
            const matlabRelease = typeof parsed.matlabRelease === 'string' ? parsed.matlabRelease : ''
            if (maxLen <= 0 || kwList == null || kwList.length === 0 || matlabRelease === '') {
                return null
            }
            if (matlabRelease < CURRENT_MIN_RELEASE) {
                this.sessionEnvCache = null
                return null
            }
            const info: RenameEnvironmentInfo = {
                namelengthmax: maxLen,
                keywords: new Set(kwList),
                matlabRelease
            }
            this.sessionEnvCache = info
            return info
        } catch (err: unknown) {
            Logger.error(`getRenameEnvironmentInfo threw: ${String(err)}`)
            return null
        }
    }

    async probeSymbolCollisions (
        requests: readonly SymbolCollisionProbeRequest[]
    ): Promise<readonly SymbolCollisionProbeResult[] | null> {
        if (requests.length === 0) {
            return []
        }
        if (!this.mvm.isReady()) {
            return null
        }

        if (this.pathSynchronizer != null) {
            try {
                await this.pathSynchronizer.ensurePathReady()
            } catch (err: unknown) {
                Logger.error(`Path synchronization failed before collision probe: ${String(err)}`)
                return null
            }
        }

        const normalizedReqs = requests.map(req => {
            const candidate = req.candidate.trim()
            const contextDir = req.contextDir != null && req.contextDir.trim().length > 0
                ? normalizeFileSystemPath(req.contextDir.trim())
                : ''
            const dirKey = process.platform === 'win32' ? contextDir.toLowerCase() : contextDir
            const dedupKey = `${dirKey}|${candidate}`
            return { candidate, contextDir, dedupKey }
        })

        // Deduplicate within this single batched call only (never across separate calls!)
        const uniqueIndices: number[] = []
        const seenKeys = new Set<string>()
        for (let i = 0; i < normalizedReqs.length; i++) {
            const req = normalizedReqs[i]
            if (!seenKeys.has(req.dedupKey)) {
                seenKeys.add(req.dedupKey)
                uniqueIndices.push(i)
            }
        }

        const batchCandidates = uniqueIndices.map(idx => normalizedReqs[idx].candidate)
        const batchDirs = uniqueIndices.map(idx => normalizedReqs[idx].contextDir)

        const mdaCandidates = {
            mwtype: 'string',
            mwsize: [1, batchCandidates.length],
            mwdata: batchCandidates
        }
        const mdaDirs = {
            mwtype: 'string',
            mwsize: [1, batchDirs.length],
            mwdata: batchDirs
        }

        const executeProbe = async (): Promise<readonly SymbolCollisionProbeResult[] | null> => {
            try {
                const response = await this.mvm.feval(
                    'matlabls.handlers.refactoring.checkSymbolCollisions',
                    1,
                    [mdaCandidates, mdaDirs]
                )
                if (response == null || 'error' in response) {
                    Logger.error(`checkSymbolCollisions failed: ${String(response?.error?.msg ?? 'unknown error')}`)
                    return null
                }
                const parsed = unwrapStructRecord(parse(response.result[0]))
                if (parsed == null || parsed.status !== 'ok') {
                    Logger.error(`checkSymbolCollisions returned non-ok status: ${String(parsed?.errorInfo ?? 'unknown')}`)
                    return null
                }
                const rawProbes = parsed.probes
                let probeArray: unknown[]
                if (Array.isArray(rawProbes)) {
                    // Handle 1x1 cell-of-struct vs array-of-struct cleanly
                    probeArray = rawProbes
                } else if (isPlainRecord(rawProbes)) {
                    probeArray = [rawProbes]
                } else {
                    probeArray = []
                }
                if (probeArray.length !== uniqueIndices.length) {
                    Logger.error(`checkSymbolCollisions length mismatch: expected ${uniqueIndices.length}, got ${probeArray.length}`)
                    return null
                }
                const parsedResults: SymbolCollisionProbeResult[] = []
                for (let j = 0; j < probeArray.length; j++) {
                    const item = unwrapStructRecord(probeArray[j])
                    if (item == null) {
                        return null
                    }
                    const entries = parseStrictStringArray(item.entries, true)
                    const isBuiltin = parseStrictBoolean(item.isBuiltin)
                    const hasLoadedSimulinkModel = parseStrictBoolean(item.hasLoadedSimulinkModel)
                    if (entries == null || isBuiltin == null || hasLoadedSimulinkModel == null) {
                        return null
                    }
                    const errStr = typeof item.errorInfo === 'string' && item.errorInfo.length > 0
                        ? item.errorInfo
                        : undefined
                    parsedResults.push({
                        candidate: typeof item.candidate === 'string' ? item.candidate : batchCandidates[j],
                        contextDir: typeof item.contextDir === 'string' ? item.contextDir : batchDirs[j],
                        entries,
                        isBuiltin,
                        hasLoadedSimulinkModel,
                        existCode: typeof item.existCode === 'number' && Number.isFinite(item.existCode) ? item.existCode : 0,
                        error: errStr
                    })
                }
                return parsedResults
            } catch (err: unknown) {
                Logger.error(`checkSymbolCollisions threw: ${String(err)}`)
                return null
            }
        }

        const probed = this.pathSynchronizer != null
            ? await this.pathSynchronizer.runSerializedPathOp(executeProbe)
            : await executeProbe()

        if (probed == null) {
            return null
        }

        const probedByKey = new Map<string, SymbolCollisionProbeResult>()
        for (let j = 0; j < uniqueIndices.length; j++) {
            probedByKey.set(normalizedReqs[uniqueIndices[j]].dedupKey, probed[j])
        }

        const finalized: SymbolCollisionProbeResult[] = []
        for (const req of normalizedReqs) {
            const hit = probedByKey.get(req.dedupKey)
            if (hit == null) {
                return null
            }
            finalized.push(hit)
        }
        return finalized
    }
}
