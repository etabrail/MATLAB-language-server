// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import path from 'path'
import { ErrorCodes, ResponseError } from 'vscode-languageserver'
import { FileDynamicDispatchAnalysis } from './DynamicDispatchAnalyzer'
import { FileIndexEntry } from './FileInfoIndex'
import { buildNavigationSourceRecord } from './MatlabDefinitionResolver'
import { ExternalDefinitionTargetInfo } from '../providers/navigation/DefinitionProvider'
import { PathResolutionResult } from '../providers/navigation/PathResolver'
import * as FileNameUtils from '../utils/FileNameUtils'
import {
    canonicalFileKey,
    isFileUri,
    normalizeFileSystemPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'

export const BARE_SCRIPT_NAME_RE = /^([A-Za-z][A-Za-z0-9_]*)(?:\.m)?$/

const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/
const WINDOWS_UNC_ABS_RE = /^\\\\/

export type RunCall = FileDynamicDispatchAnalysis['runCalls'][number]

export interface RunContext {
    readonly callerUri: string
    readonly synchronizedWorkingDirectory: string | null
    readonly isNestedScript: boolean
    readonly hasCdInScope: boolean
}

export type RunResolution =
    | {
        readonly status: 'local'
        readonly uri: string
        readonly canonicalKey: string
    }
    | {
        readonly status: 'external'
        readonly externalTarget: ExternalDefinitionTargetInfo
    }
    | {
        readonly status: 'unresolved'
        readonly reason: string
    }

export interface RunPathResolverLike {
    resolvePathDetailed: (
        expression: string,
        contextUri: string,
        scopeKey?: string
    ) => Promise<PathResolutionResult>
}

export interface MatlabRunResolverDependencies {
    readonly pathResolver: RunPathResolverLike
    readonly lookupEntry: (
        uri: string,
        canonicalKey: string
    ) => Promise<Readonly<FileIndexEntry> | undefined> | Readonly<FileIndexEntry> | undefined
    readonly isUriInWorkspace?: (uri: string) => boolean
    readonly allowExternal?: boolean
    readonly requireCommittedSourceEvidence?: boolean
    readonly isDirectoryPath?: (fsPath: string) => Promise<boolean>
    readonly isRegularFilePath?: (fsPath: string) => Promise<boolean>
    readonly pathExistsOnDisk?: (fsPath: string) => Promise<boolean>
}

export function isScriptEntry (entry: Readonly<FileIndexEntry>): boolean {
    const codeInfo = entry.codeInfo
    if (entry.status !== 'ok' || codeInfo == null) {
        return false
    }
    if (codeInfo.globalScopeInfo.classScope != null) {
        return false
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.isPublic) {
            return false
        }
    }
    return true
}

export async function isDirectoryPath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isDirectory()
    } catch {
        return false
    }
}

async function defaultIsRegularFilePath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isFile()
    } catch {
        return false
    }
}

async function defaultPathExistsOnDisk (fsPath: string): Promise<boolean> {
    try {
        await fs.access(fsPath)
        return true
    } catch {
        return false
    }
}

export async function resolveExpressionFileOnly (
    expression: string,
    contextUri: string,
    scopeKey: string,
    pathResolver: RunPathResolverLike,
    dirCheck: (fsPath: string) => Promise<boolean> = isDirectoryPath
): Promise<PathResolutionResult | { status: 'directory', fsPath: string }> {
    const res = await pathResolver.resolvePathDetailed(expression, contextUri, scopeKey)
    if (res.status !== 'resolved') {
        return res
    }
    if (await dirCheck(res.fsPath)) {
        return { status: 'directory', fsPath: res.fsPath }
    }
    return res
}

function buildScriptStem (uriOrFsPath: string): string {
    const fsPath = tryGetNormalizedFsPath(uriOrFsPath) ?? FileNameUtils.getFilePathFromUri(uriOrFsPath)
    const base = fsPath.split(/[\\/]/).pop() ?? ''
    return base.replace(/\.m$/i, '')
}

function resolveAgainstAbsoluteDirectory (cwd: string, relativePath: string): string | null {
    const trimmed = cwd.trim()
    if (trimmed.length === 0) {
        return null
    }
    if (WINDOWS_DRIVE_ABS_RE.test(trimmed) || WINDOWS_UNC_ABS_RE.test(trimmed)) {
        return path.win32.resolve(trimmed, relativePath)
    }
    if (trimmed.startsWith('/')) {
        return path.posix.resolve(trimmed, relativePath)
    }
    return null
}

function isAbsoluteScriptPath (rawPath: string): boolean {
    return WINDOWS_DRIVE_ABS_RE.test(rawPath) || WINDOWS_UNC_ABS_RE.test(rawPath) || rawPath.startsWith('/')
}

export default class MatlabRunResolver {
    private readonly isDir: (fsPath: string) => Promise<boolean>
    private readonly isRegularFile: (fsPath: string) => Promise<boolean>
    private readonly pathExists: (fsPath: string) => Promise<boolean>
    private readonly allowExternal: boolean
    private readonly requireCommittedSourceEvidence: boolean

    constructor (private readonly deps: MatlabRunResolverDependencies) {
        this.isDir = deps.isDirectoryPath ?? isDirectoryPath
        this.isRegularFile = deps.isRegularFilePath ?? defaultIsRegularFilePath
        this.pathExists = deps.pathExistsOnDisk ?? defaultPathExistsOnDisk
        this.allowExternal = deps.allowExternal ?? false
        this.requireCommittedSourceEvidence = deps.requireCommittedSourceEvidence ?? true
    }

    private isVerifiedScriptEntry (entry: Readonly<FileIndexEntry>): boolean {
        if (!isScriptEntry(entry)) {
            return false
        }
        if (!this.requireCommittedSourceEvidence) {
            return true
        }
        return buildNavigationSourceRecord(entry) != null && typeof entry.normalizedSourceText === 'string'
    }

    private isInWorkspace (uri: string): boolean {
        return this.deps.isUriInWorkspace != null ? this.deps.isUriInWorkspace(uri) : true
    }

    private async resolveAbsoluteCandidate (
        absPath: string,
        call: RunCall
    ): Promise<RunResolution> {
        if (!isAbsoluteScriptPath(absPath)) {
            return {
                status: 'unresolved',
                reason: `Path in ${call.expression} ("${absPath}") is not an absolute path and cannot be resolved.`
            }
        }
        const candidates = absPath.toLowerCase().endsWith('.m')
            ? [absPath]
            : [absPath, `${absPath}.m`]
        for (const cand of candidates) {
            if (await this.isDir(cand)) {
                return {
                    status: 'unresolved',
                    reason: `Target of ${call.expression} ("${cand}") is a directory, not a MATLAB script.`
                }
            }
            const candUri = toCanonicalFileUri(cand)
            if (!isFileUri(candUri)) {
                continue
            }
            const candKey = canonicalFileKey(candUri)
            if (this.isInWorkspace(candUri)) {
                const entry = await this.deps.lookupEntry(candUri, candKey)
                if (entry != null) {
                    if (this.isVerifiedScriptEntry(entry)) {
                        return {
                            status: 'local',
                            uri: toCanonicalFileUri(entry.uri),
                            canonicalKey: candKey
                        }
                    }
                    return {
                        status: 'unresolved',
                        reason: `Target of ${call.expression} ("${cand}") is not an indexed MATLAB script.`
                    }
                }
            } else if (this.allowExternal) {
                if (FileNameUtils.isMFile(cand) && await this.isRegularFile(cand)) {
                    const normalizedFsPath = normalizeFileSystemPath(cand)
                    const canonicalUri = toCanonicalFileUri(normalizedFsPath)
                    return {
                        status: 'external',
                        externalTarget: {
                            qualifiedName: buildScriptStem(canonicalUri),
                            uri: canonicalUri,
                            fsPath: normalizedFsPath,
                            kind: 'script'
                        }
                    }
                }
            }
        }
        return {
            status: 'unresolved',
            reason: `Target of ${call.expression} ("${absPath}") is outside the indexed workspace or does not exist.`
        }
    }

    async resolve (
        call: RunCall,
        context: RunContext
    ): Promise<RunResolution> {
        if (call.resolvedPath == null) {
            return {
                status: 'unresolved',
                reason: call.unresolvedReason ?? `Dynamic ${call.expression} cannot be statically resolved.`
            }
        }

        const rawPath = call.resolvedPath.trim()
        if (rawPath.length === 0) {
            return {
                status: 'unresolved',
                reason: `Empty path in ${call.expression}.`
            }
        }

        if (call.isAbsolutePath) {
            return await this.resolveAbsoluteCandidate(rawPath, call)
        }

        // Any relative `run(...)` (including bare names like `run('setup')`) resolves against
        // the current working directory first in MATLAB, so runtime `cd` invalidates static resolution.
        if (context.hasCdInScope) {
            return {
                status: 'unresolved',
                reason: `Relative path in ${call.expression} ("${rawPath}") cannot be statically resolved because the enclosing scope mutates the working directory via cd.`
            }
        }

        const bareMatch = BARE_SCRIPT_NAME_RE.exec(rawPath)
        if (bareMatch != null) {
            if (context.isNestedScript) {
                if (context.synchronizedWorkingDirectory != null && context.synchronizedWorkingDirectory.length > 0) {
                    const nestedAbs = resolveAgainstAbsoluteDirectory(context.synchronizedWorkingDirectory, rawPath)
                    if (nestedAbs != null) {
                        const nestedCandidates = nestedAbs.toLowerCase().endsWith('.m')
                            ? [nestedAbs]
                            : [nestedAbs, `${nestedAbs}.m`]
                        for (const cand of nestedCandidates) {
                            if (await this.isDir(cand)) {
                                continue
                            }
                            const candUri = toCanonicalFileUri(cand)
                            if (!isFileUri(candUri)) {
                                continue
                            }
                            const candKey = canonicalFileKey(candUri)
                            const entry = await this.deps.lookupEntry(candUri, candKey)
                            if (entry != null) {
                                if (this.isVerifiedScriptEntry(entry)) {
                                    return {
                                        status: 'local',
                                        uri: toCanonicalFileUri(entry.uri),
                                        canonicalKey: candKey
                                    }
                                }
                                return {
                                    status: 'unresolved',
                                    reason: `Nested ${call.expression} resolves in script folder to "${cand}", which is not an indexed MATLAB script.`
                                }
                            }
                            if (await this.pathExists(cand)) {
                                return {
                                    status: 'unresolved',
                                    reason: `Nested ${call.expression} resolves in script folder to unindexed file "${cand}".`
                                }
                            }
                        }
                    }
                }
                return {
                    status: 'unresolved',
                    reason: `Nested ${call.expression} ("${rawPath}") did not match a script in the executing script folder and cannot safely fall back to global-CWD path resolution.`
                }
            }

            const res = await resolveExpressionFileOnly(
                bareMatch[1],
                context.callerUri,
                call.scopeKey,
                this.deps.pathResolver,
                this.isDir
            )
            if (res.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `PathResolver failed while resolving run target "${rawPath}": ${res.message}`
                )
            }
            if (res.status === 'directory') {
                return {
                    status: 'unresolved',
                    reason: `Target of ${call.expression} ("${res.fsPath}") is a directory, not a MATLAB script.`
                }
            }
            if (res.status === 'resolved' && isFileUri(res.uri)) {
                const canonicalUri = toCanonicalFileUri(res.uri)
                const canonicalKey = canonicalFileKey(canonicalUri)
                if (this.isInWorkspace(canonicalUri)) {
                    const entry = await this.deps.lookupEntry(canonicalUri, canonicalKey)
                    if (entry != null && this.isVerifiedScriptEntry(entry)) {
                        return {
                            status: 'local',
                            uri: toCanonicalFileUri(entry.uri),
                            canonicalKey
                        }
                    }
                    return {
                        status: 'unresolved',
                        reason: `Relative path in ${call.expression} ("${rawPath}") could not be statically resolved to an indexed MATLAB script.`
                    }
                }
                if (this.allowExternal && FileNameUtils.isMFile(res.fsPath)) {
                    const normalizedFsPath = normalizeFileSystemPath(res.fsPath)
                    return {
                        status: 'external',
                        externalTarget: {
                            qualifiedName: buildScriptStem(canonicalUri),
                            uri: canonicalUri,
                            fsPath: normalizedFsPath,
                            kind: 'script'
                        }
                    }
                }
            }
            return {
                status: 'unresolved',
                reason: `Relative path in ${call.expression} ("${rawPath}") could not be statically resolved to an indexed MATLAB script.`
            }
        }

        // Deterministic relative path with subdirectories (e.g. `run(fullfile('sub', 'setup.m'))`):
        // Resolve strictly against synchronized MATLAB CWD (never Node's process.cwd()).
        if (context.synchronizedWorkingDirectory != null && context.synchronizedWorkingDirectory.length > 0) {
            const resolvedAbs = resolveAgainstAbsoluteDirectory(context.synchronizedWorkingDirectory, rawPath)
            if (resolvedAbs != null) {
                return await this.resolveAbsoluteCandidate(resolvedAbs, call)
            }
        }

        return {
            status: 'unresolved',
            reason: `Relative path in ${call.expression} ("${rawPath}") requires synchronized MATLAB CWD without runtime cd to resolve statically.`
        }
    }
}
