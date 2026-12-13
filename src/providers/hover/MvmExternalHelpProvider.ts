// Copyright 2026 The MathWorks, Inc.

import FileInfoIndex from '../../indexing/FileInfoIndex'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import Logger from '../../logging/Logger'
import parse from '../../mvm/MdaParser'
import { ExternalDefinitionTargetInfo } from '../navigation/DefinitionProvider'
import PathResolver from '../navigation/PathResolver'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import { truncateHoverMarkdown } from './MatlabHoverFormatter'

export const DEFAULT_EXTERNAL_HELP_TIMEOUT_MS = 1500

export interface MvmHelpClient {
    isReady: () => boolean
    feval: (functionName: string, nargout: number, args: unknown[]) => Promise<unknown>
}

export interface ExternalSymbolHelpInfo {
    readonly name: string
    readonly helpText: string
    readonly resolvedPath: string
    readonly whichDescription: string
    readonly truncated: boolean
}

export interface ExternalHelpProvider {
    invalidateCache: () => void
    getExternalHoverMarkdown: (
        target: ExternalDefinitionTargetInfo,
        callerContextUri: string
    ) => Promise<string>
}

/**
 * Builds a context- and path-aware cache key for an external MATLAB target so
 * caller-context-sensitive resolutions (e.g., shadowed names or private folders)
 * can never collide on bare `qualifiedName` alone.
 */
export function buildExternalHelpCacheKey (
    target: ExternalDefinitionTargetInfo,
    callerContextUri: string
): string {
    let identityPart: string
    if (target.fsPath != null && target.fsPath.length > 0) {
        identityPart = `path:${canonicalFileKey(target.fsPath)}`
    } else if (target.uri != null && target.uri.length > 0) {
        identityPart = `uri:${canonicalFileKey(target.uri)}`
    } else {
        const callerFs = tryGetNormalizedFsPath(callerContextUri)
        const callerDir = callerFs != null ? dirnameNormalizedPath(callerFs) : callerContextUri
        identityPart = `ctx:${canonicalFileKey(callerDir)}`
    }
    return `${identityPart}|kind:${target.kind ?? 'unknown'}|name:${target.qualifiedName}`
}

export function formatExternalHoverMarkdown (
    target: ExternalDefinitionTargetInfo,
    helpInfo: ExternalSymbolHelpInfo | null
): string {
    const kindLabel = target.kind != null && target.kind !== 'unknown'
        ? `external ${target.kind}`
        : 'external MATLAB symbol'
    const displayPath = (helpInfo?.resolvedPath != null && helpInfo.resolvedPath.length > 0)
        ? helpInfo.resolvedPath
        : (target.fsPath ?? '')

    const headerLines = [`% ${kindLabel} — ${target.qualifiedName}`]
    if (displayPath.length > 0) {
        headerLines.push(`% Path: ${displayPath}`)
    } else if (helpInfo?.whichDescription != null && helpInfo.whichDescription.length > 0) {
        headerLines.push(`% ${helpInfo.whichDescription}`)
    }

    let md = '```matlab\n' + headerLines.join('\n') + '\n```'
    if (helpInfo != null && helpInfo.helpText.trim().length > 0) {
        md += '\n\n' + helpInfo.helpText.trim()
        if (helpInfo.truncated) {
            md += '\n\n*(MATLAB help truncated)*'
        }
    }
    return truncateHoverMarkdown(md)
}

function parseRawExternalHelp (raw: unknown): ExternalSymbolHelpInfo | null {
    const unwrapped = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw
    if (unwrapped == null || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) {
        return null
    }
    const record = unwrapped as Record<string, unknown>
    const status = typeof record.status === 'string' ? record.status : 'error'
    if (status !== 'ok') {
        return null
    }
    if (
        typeof record.name !== 'string' ||
        record.name.trim().length === 0 ||
        typeof record.helpText !== 'string' ||
        typeof record.resolvedPath !== 'string' ||
        typeof record.whichDescription !== 'string' ||
        (typeof record.truncated !== 'boolean' && record.truncated !== 0 && record.truncated !== 1)
    ) {
        return null
    }
    return {
        name: record.name,
        helpText: record.helpText,
        resolvedPath: record.resolvedPath,
        whichDescription: record.whichDescription,
        truncated: record.truncated === true || record.truncated === 1
    }
}

/**
 * Response-bounded, generation-fenced external MATLAB help provider serialized through
 * `PathSynchronizer.runSerializedPathOp`.
 *
 * Note: The soft response wait cap (`responseTimeoutMs`) bounds caller latency without
 * unsafe mid-`feval` MATLAB interruption; an in-flight MVM query finishes cleanly on the
 * serialized path queue and populates the cache only if generation and epochs remain current.
 */
export class MvmExternalHelpProvider implements ExternalHelpProvider {
    private invalidationGeneration = 0
    private cachedPathEpoch = -1
    private cachedResolverEpoch = -1
    private readonly cache = new Map<string, ExternalSymbolHelpInfo>()
    private readonly inFlight = new Map<string, Promise<ExternalSymbolHelpInfo | null>>()

    constructor (
        private readonly mvm: MvmHelpClient,
        private readonly pathSynchronizer?: PathSynchronizer,
        private readonly pathResolver?: PathResolver,
        private readonly responseTimeoutMs: number = DEFAULT_EXTERNAL_HELP_TIMEOUT_MS,
        // Reserved optional reference for symmetry with workspace services
        private readonly _fileInfoIndex?: FileInfoIndex
    ) {
        void this._fileInfoIndex
    }

    invalidateCache (): void {
        this.invalidationGeneration += 1
        this.cache.clear()
        this.inFlight.clear()
        this.cachedPathEpoch = -1
        this.cachedResolverEpoch = -1
    }

    async getExternalHoverMarkdown (
        target: ExternalDefinitionTargetInfo,
        callerContextUri: string
    ): Promise<string> {
        const helpInfo = await this.lookupExternalHelpBounded(target, callerContextUri)
        return formatExternalHoverMarkdown(target, helpInfo)
    }

    async lookupExternalHelpBounded (
        target: ExternalDefinitionTargetInfo,
        callerContextUri: string
    ): Promise<ExternalSymbolHelpInfo | null> {
        if (!this.mvm.isReady()) {
            return null
        }

        const capturedGeneration = this.invalidationGeneration

        const executeCoreLookup = async (): Promise<ExternalSymbolHelpInfo | null> => {
            let pathEpoch = this.pathSynchronizer?.getPathEpoch() ?? 0
            if (this.pathSynchronizer != null && typeof this.pathSynchronizer.ensurePathReady === 'function') {
                try {
                    pathEpoch = await this.pathSynchronizer.ensurePathReady()
                } catch (err) {
                    Logger.warn(`External hover help skipped because MATLAB path sync failed: ${String(err)}`)
                    return null
                }
            }

            if (!this.mvm.isReady() || this.invalidationGeneration !== capturedGeneration) {
                return null
            }

            const resolverEpoch = this.pathResolver?.getCacheEpoch() ?? 0
            if (this.cachedPathEpoch !== pathEpoch || this.cachedResolverEpoch !== resolverEpoch) {
                this.cache.clear()
                this.inFlight.clear()
                this.cachedPathEpoch = pathEpoch
                this.cachedResolverEpoch = resolverEpoch
            }

            const cacheKey = buildExternalHelpCacheKey(target, callerContextUri)
            const cached = this.cache.get(cacheKey)
            if (cached != null) {
                return cached
            }

            const inFlightKey = `${capturedGeneration}|${pathEpoch}|${resolverEpoch}|${cacheKey}`
            let sharedPromise = this.inFlight.get(inFlightKey)
            if (sharedPromise == null) {
                const isStillFresh = (): boolean => {
                    if (!this.mvm.isReady()) {
                        return false
                    }
                    if (this.invalidationGeneration !== capturedGeneration) {
                        return false
                    }
                    const livePathEpoch = this.pathSynchronizer?.getPathEpoch() ?? pathEpoch
                    const liveResolverEpoch = this.pathResolver?.getCacheEpoch() ?? resolverEpoch
                    return (
                        livePathEpoch === pathEpoch &&
                        liveResolverEpoch === resolverEpoch &&
                        this.cachedPathEpoch === pathEpoch &&
                        this.cachedResolverEpoch === resolverEpoch
                    )
                }

                const runQuery = async (): Promise<ExternalSymbolHelpInfo | null> => {
                    // Pre-feval fence: abort without issuing feval if invalidated while queued
                    if (!isStillFresh()) {
                        return null
                    }
                    try {
                        const response = await this.mvm.feval(
                            'matlabls.handlers.navigation.getExternalSymbolHelp',
                            1,
                            [
                                target.qualifiedName,
                                target.fsPath ?? '',
                                target.kind ?? 'unknown'
                            ]
                        )
                        if (response == null || typeof response !== 'object') {
                            Logger.warn(`MVM error retrieving external help for "${target.qualifiedName}".`)
                            return null
                        }
                        const responseObj = response as { error?: { msg?: unknown }, result?: unknown[] }
                        if ('error' in responseObj && responseObj.error != null) {
                            const msg = typeof responseObj.error.msg === 'string'
                                ? responseObj.error.msg
                                : `MVM error retrieving external help for "${target.qualifiedName}".`
                            Logger.warn(msg)
                            return null
                        }
                        const parsed = parse(responseObj.result?.[0])
                        const info = parseRawExternalHelp(parsed)
                        if (info == null) {
                            return null
                        }
                        // Post-feval fence: neither cache nor return stale completions
                        if (!isStillFresh()) {
                            return null
                        }
                        this.cache.set(cacheKey, info)
                        return info
                    } catch (err) {
                        Logger.warn(`Error retrieving external help for "${target.qualifiedName}": ${String(err)}`)
                        return null
                    }
                }

                const createdPromise: Promise<ExternalSymbolHelpInfo | null> = (
                    this.pathSynchronizer != null
                        ? this.pathSynchronizer.runSerializedPathOp(runQuery)
                        : runQuery()
                ).finally(() => {
                    if (this.inFlight.get(inFlightKey) === createdPromise) {
                        this.inFlight.delete(inFlightKey)
                    }
                })

                sharedPromise = createdPromise
                this.inFlight.set(inFlightKey, createdPromise)
            }

            const resolved = await sharedPromise
            return this.invalidationGeneration === capturedGeneration ? resolved : null
        }

        const lookupPromise = executeCoreLookup()

        if (this.responseTimeoutMs <= 0) {
            return await lookupPromise
        }

        let timeoutHandle: ReturnType<typeof setTimeout> | undefined
        const timeoutSentinel = Symbol('hover_external_help_timeout')
        try {
            const raced = await Promise.race([
                lookupPromise,
                new Promise<typeof timeoutSentinel>(resolve => {
                    timeoutHandle = setTimeout(() => {
                        resolve(timeoutSentinel)
                    }, this.responseTimeoutMs)
                })
            ])
            if (raced === timeoutSentinel) {
                Logger.warn(
                    `External hover help for "${target.qualifiedName}" exceeded ${this.responseTimeoutMs}ms response cap; returning minimal metadata.`
                )
                return null
            }
            if (this.invalidationGeneration !== capturedGeneration) {
                return null
            }
            return raced
        } finally {
            if (timeoutHandle != null) {
                clearTimeout(timeoutHandle)
            }
        }
    }
}
