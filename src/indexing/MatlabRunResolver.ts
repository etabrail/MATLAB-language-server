// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import path from 'path'
import { ErrorCodes, ResponseError } from 'vscode-languageserver'
import { FileDynamicDispatchAnalysis } from './DynamicDispatchAnalyzer'
import { FileIndexEntry, MatlabCodeInfo } from './FileInfoIndex'
import { buildCommittedSource } from './CommittedSource'
import { createFileExternalTarget, FileExternalTarget } from '../providers/navigation/ExternalTarget'
import {
    isDirectoryPath,
    isRegularFilePath,
    PathResolverLike,
    resolveExpressionFileOnly
} from './ExpressionFileResolver'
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
        readonly externalTarget: FileExternalTarget
    }
    | {
        readonly status: 'unresolved'
        readonly reason: string
    }

export interface MatlabRunResolverDependencies {
    readonly pathResolver: PathResolverLike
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

function exciseFunctionSpans (text: string, codeInfo: Readonly<MatlabCodeInfo>): string {
    const lines = text.split('\n')
    const lineStarts: number[] = []
    let offset = 0
    for (const line of lines) {
        lineStarts.push(offset)
        offset += line.length + 1
    }
    const toOffset = (line: number, character: number): number => {
        if (line < 0) return 0
        if (line >= lineStarts.length) return text.length
        return Math.min(text.length, lineStarts[line] + Math.max(0, character))
    }
    const spans: Array<{ start: number, end: number }> = []
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            const start = toOffset(fn.functionScopeInfo.range.start.line, fn.functionScopeInfo.range.start.character)
            const end = toOffset(fn.functionScopeInfo.range.end.line, fn.functionScopeInfo.range.end.character)
            if (end > start) {
                spans.push({ start, end })
            }
        }
    }
    if (spans.length === 0) {
        return text
    }
    spans.sort((a, b) => a.start - b.start)
    let result = ''
    let cursor = 0
    for (const span of spans) {
        if (span.start > cursor) {
            result += text.slice(cursor, span.start)
        }
        if (span.end > cursor) {
            cursor = span.end
        }
    }
    if (cursor < text.length) {
        result += text.slice(cursor)
    }
    return result
}

function hasExecutableCodeOutsideFunctions (
    text: string,
    codeInfo: Readonly<MatlabCodeInfo>
): boolean {
    const outsideText = exciseFunctionSpans(text, codeInfo)
    const lines = outsideText.split('\n')
    let blockCommentDepth = 0
    for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed === '%{') {
            blockCommentDepth += 1
            continue
        }
        if (blockCommentDepth > 0) {
            if (trimmed === '%}') {
                blockCommentDepth -= 1
            }
            continue
        }
        if (trimmed.length === 0 || trimmed.startsWith('%') || trimmed.startsWith('...')) {
            continue
        }
        return true
    }
    return false
}

export function isScriptEntry (entry: Readonly<FileIndexEntry>): boolean {
    const codeInfo = entry.codeInfo
    if (entry.status !== 'ok' || codeInfo == null) {
        return false
    }
    if (codeInfo.globalScopeInfo.classScope != null) {
        return false
    }
    if (codeInfo.associatedClassInfo != null || codeInfo.classDefFolder != null) {
        return false
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.isPublic || fn.isMethod) {
            return false
        }
    }
    if (codeInfo.globalScopeInfo.functionScopes.size > 0 && typeof entry.normalizedSourceText === 'string') {
        return hasExecutableCodeOutsideFunctions(entry.normalizedSourceText, codeInfo)
    }
    return true
}

async function defaultPathExistsOnDisk (fsPath: string): Promise<boolean> {
    try {
        await fs.access(fsPath)
        return true
    } catch {
        return false
    }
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
        this.isRegularFile = deps.isRegularFilePath ?? isRegularFilePath
        this.pathExists = deps.pathExistsOnDisk ?? defaultPathExistsOnDisk
        this.allowExternal = deps.allowExternal ?? false
        this.requireCommittedSourceEvidence = deps.requireCommittedSourceEvidence ?? true
    }

    private isVerifiedScriptEntry (entry: Readonly<FileIndexEntry>, expectedKey: string): boolean {
        if (!isScriptEntry(entry)) {
            return false
        }
        if (!this.requireCommittedSourceEvidence) {
            return true
        }
        return buildCommittedSource(entry, expectedKey) != null && typeof entry.normalizedSourceText === 'string'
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
        let dirCandidate: string | null = null
        for (const cand of candidates) {
            if (await this.isDir(cand)) {
                if (dirCandidate == null) {
                    dirCandidate = cand
                }
                continue
            }
            const candUri = toCanonicalFileUri(cand)
            if (!isFileUri(candUri)) {
                continue
            }
            const candKey = canonicalFileKey(candUri)
            if (this.isInWorkspace(candUri)) {
                const entry = await this.deps.lookupEntry(candUri, candKey)
                if (entry != null) {
                    if (this.isVerifiedScriptEntry(entry, candKey)) {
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
                        externalTarget: createFileExternalTarget(buildScriptStem(canonicalUri), 'script', canonicalUri)
                    }
                }
            }
        }
        if (dirCandidate != null) {
            return {
                status: 'unresolved',
                reason: `Target of ${call.expression} ("${dirCandidate}") is a directory, not a MATLAB script.`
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
                                if (this.isVerifiedScriptEntry(entry, candKey)) {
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
                    if (entry != null && this.isVerifiedScriptEntry(entry, canonicalKey)) {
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
                    return {
                        status: 'external',
                        externalTarget: createFileExternalTarget(buildScriptStem(canonicalUri), 'script', canonicalUri)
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
