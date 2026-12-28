// Copyright 2026 The MathWorks, Inc.

import path from 'path'
import { URI } from 'vscode-uri'

const FILE_SCHEME_REGEX = /^file:/i
const URI_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const WINDOWS_DRIVE_PATH_REGEX = /^[a-zA-Z]:[\\/]/
const WINDOWS_UNC_PATH_REGEX = /^\\\\/
const CLASS_FOLDER_SEGMENT_REGEX = /^@([a-zA-Z]\w*)$/

/**
 * Strips at most one leading UTF-8 BOM (U+FEFF) and normalizes CRLF/CR line
 * endings to LF so disk files and LSP TextDocument buffers agree on UTF-16
 * length (maxFileSizeForAnalysis) and AST ranges.
 */
export function normalizeMatlabSourceText (text: string): string {
    const withoutBom = text.length > 0 && text.charCodeAt(0) === 0xFEFF
        ? text.slice(1)
        : text
    return withoutBom.replace(/\r\n?/g, '\n')
}

export function isFileUri (value: string): boolean {
    return FILE_SCHEME_REGEX.test(value)
}

export function hasNonFileUriScheme (value: string): boolean {
    return URI_SCHEME_REGEX.test(value) && !WINDOWS_DRIVE_PATH_REGEX.test(value) && !isFileUri(value)
}

function isAbsoluteFsPath (value: string, platform: NodeJS.Platform): boolean {
    if (platform === 'win32') {
        return WINDOWS_DRIVE_PATH_REGEX.test(value) || WINDOWS_UNC_PATH_REGEX.test(value) || value.startsWith('\\') || value.startsWith('/')
    }
    return value.startsWith('/')
}

function stripTrailingSeparator (normalizedPath: string, platform: NodeJS.Platform): string {
    const pathLib = platform === 'win32' ? path.win32 : path.posix
    const root = pathLib.parse(normalizedPath).root
    let result = normalizedPath
    const sep = pathLib.sep
    while (result.length > root.length && result.endsWith(sep)) {
        result = result.slice(0, -1)
    }
    return result
}

function normalizePosixAuthorityPath (authority: string, rawPath: string): string {
    const normalizedSubPath = stripTrailingSeparator(path.posix.normalize(rawPath), 'linux')
    const ensuredLeadingSlash = normalizedSubPath.startsWith('/') ? normalizedSubPath : `/${normalizedSubPath}`
    return `//${authority}${ensuredLeadingSlash}`
}

function uriToNormalizedFsPathForPlatform (parsed: URI, platform: NodeJS.Platform): string {
    const pathLib = platform === 'win32' ? path.win32 : path.posix

    if (parsed.authority.length > 0 && parsed.path.length > 0) {
        if (platform === 'win32') {
            const rawUnc = `\\\\${parsed.authority}${parsed.path.replace(/\//g, '\\')}`
            return stripTrailingSeparator(path.win32.normalize(rawUnc), 'win32')
        }
        // Preserve POSIX URI authority explicitly so file://server/share/a.m never collapses into /server/share/a.m
        return normalizePosixAuthorityPath(parsed.authority, parsed.path)
    }

    if (platform === 'win32') {
        const rawWin = /^\/[a-zA-Z]:(?:\/|$)/.test(parsed.path)
            ? parsed.path.slice(1).replace(/\//g, '\\')
            : parsed.path.replace(/\//g, '\\')
        return stripTrailingSeparator(path.win32.normalize(rawWin), 'win32')
    }

    return stripTrailingSeparator(pathLib.normalize(parsed.path), platform)
}

interface FileUriParts {
    readonly path: string
    canonicalUri?: string
}

// Cache only lexical conversions for the host platform. Filesystem state belongs to the request.
const fileUris = new Map<string, FileUriParts>()
const MAX_FILE_URIS = 4096

function fileUriParts (value: string, platform: NodeJS.Platform): FileUriParts | null {
    if (platform === process.platform) {
        const cached = fileUris.get(value)
        if (cached != null) return cached
    }

    const parsed = URI.parse(value)
    if (parsed.authority.length > 0 && parsed.path.length === 0) return null
    const parts = { path: uriToNormalizedFsPathForPlatform(parsed, platform) }
    if (platform === process.platform) {
        if (fileUris.size >= MAX_FILE_URIS) fileUris.clear()
        fileUris.set(value, parts)
    }
    return parts
}

/**
 * Extracts a normalized filesystem path for file: URIs or absolute filesystem paths.
 * Returns null for non-file URI schemes (e.g. untitled:) and bare non-absolute strings.
 * Preserves authority prefixes (//authority/path) on POSIX instead of collapsing them.
 */
export function tryGetNormalizedFsPath (
    uriOrFsPath: string,
    platform: NodeJS.Platform = process.platform
): string | null {
    if (uriOrFsPath.length === 0 || hasNonFileUriScheme(uriOrFsPath)) {
        return null
    }

    const pathLib = platform === 'win32' ? path.win32 : path.posix

    if (isFileUri(uriOrFsPath)) {
        return fileUriParts(uriOrFsPath, platform)?.path ?? null
    }

    if (platform !== 'win32' && uriOrFsPath.startsWith('//') && !uriOrFsPath.startsWith('///')) {
        const rest = uriOrFsPath.slice(2)
        const slashIdx = rest.indexOf('/')
        if (slashIdx > 0) {
            return normalizePosixAuthorityPath(rest.slice(0, slashIdx), rest.slice(slashIdx))
        }
    }

    if (isAbsoluteFsPath(uriOrFsPath, platform)) {
        return stripTrailingSeparator(pathLib.normalize(uriOrFsPath), platform)
    }

    return null
}

/**
 * Produces a stable canonical key for file: URIs, filesystem paths, non-file URIs,
 * and bare test identifiers.
 *
 * - Normalizes drive-letter casing and percent-encoding on Windows (win32)
 * - Preserves UNC paths on Windows, URI authorities on POSIX, and case sensitivity on POSIX
 * - Passes non-file/untitled URIs through a scheme-prefixed key without crashing URI.parse
 */
export function canonicalFileKey (
    uriOrFsPath: string,
    platform: NodeJS.Platform = process.platform
): string {
    if (hasNonFileUriScheme(uriOrFsPath)) {
        return `uri:${uriOrFsPath}`
    }

    const normalizedFsPath = tryGetNormalizedFsPath(uriOrFsPath, platform)
    if (normalizedFsPath != null) {
        const cased = platform === 'win32' ? normalizedFsPath.toLowerCase() : normalizedFsPath
        return `file:${cased}`
    }

    return isFileUri(uriOrFsPath) ? `uri:${uriOrFsPath}` : `raw:${uriOrFsPath}`
}

export interface PreparedCanonicalFolderKey {
    readonly folderKey: string
    readonly descendantPrefix: string | null
    readonly rejectsPosixAuthority: boolean
}

export type CanonicalFolderContainment = 'outside' | 'exact' | 'descendant'

/** Prepares one canonical folder key for repeated exact and strict-descendant comparisons. */
export function prepareCanonicalFolderKey (
    folderUriOrPath: string,
    platform: NodeJS.Platform = process.platform
): PreparedCanonicalFolderKey {
    const folderKey = canonicalFileKey(folderUriOrPath, platform)
    if (!folderKey.startsWith('file:')) {
        return { folderKey, descendantPrefix: null, rejectsPosixAuthority: false }
    }
    const sep = platform === 'win32' ? '\\' : '/'
    return {
        folderKey,
        descendantPrefix: folderKey.endsWith(sep) ? folderKey : `${folderKey}${sep}`,
        rejectsPosixAuthority: platform !== 'win32' && !folderKey.startsWith('file://')
    }
}

/** Classifies a canonical file key without reparsing either URI or normalizing indexed entries again. */
export function classifyCanonicalFileKey (
    fileKey: string,
    folder: PreparedCanonicalFolderKey
): CanonicalFolderContainment {
    if (folder.descendantPrefix == null || !fileKey.startsWith('file:')) {
        return 'outside'
    }
    if (fileKey === folder.folderKey) {
        return 'exact'
    }
    if (folder.rejectsPosixAuthority && fileKey.startsWith('file://')) {
        return 'outside'
    }
    return fileKey.startsWith(folder.descendantPrefix) ? 'descendant' : 'outside'
}

function formatPosixFileUri (authority: string, rawPath: string): string {
    const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
    const formatted = URI.from({ scheme: 'file', authority, path: normalizedPath }).toString()
    // vscode-uri's _asFormatted unconditionally lowercases leading /[A-Z]:/ drive-like path
    // segments on all platforms, which breaks POSIX case sensitivity (e.g. /C:/foo -> /c%3A/foo).
    if (
        normalizedPath.length >= 3 &&
        normalizedPath[0] === '/' &&
        normalizedPath[2] === ':' &&
        normalizedPath[1] >= 'A' &&
        normalizedPath[1] <= 'Z'
    ) {
        const prefix = URI.from({ scheme: 'file', authority, path: '/' }).toString()
        const lowerDrive = `${normalizedPath[1].toLowerCase()}%3A`
        if (formatted.startsWith(`${prefix}${lowerDrive}`)) {
            return `${prefix}${normalizedPath[1]}%3A${formatted.slice(prefix.length + lowerDrive.length)}`
        }
    }
    return formatted
}

function fsPathToCanonicalFileUri (normalizedFsPath: string, platform: NodeJS.Platform): string {
    if (platform === 'win32') {
        if (WINDOWS_UNC_PATH_REGEX.test(normalizedFsPath)) {
            const withoutPrefix = normalizedFsPath.slice(2).replace(/\\/g, '/')
            const slashIdx = withoutPrefix.indexOf('/')
            if (slashIdx > 0) {
                return URI.from({
                    scheme: 'file',
                    authority: withoutPrefix.slice(0, slashIdx),
                    path: withoutPrefix.slice(slashIdx)
                }).toString()
            }
        }
        let posixPath = normalizedFsPath.replace(/\\/g, '/')
        if (WINDOWS_DRIVE_PATH_REGEX.test(normalizedFsPath)) {
            posixPath = `/${posixPath[0].toLowerCase()}${posixPath.slice(1)}`
        } else if (!posixPath.startsWith('/')) {
            posixPath = `/${posixPath}`
        }
        return URI.from({ scheme: 'file', path: posixPath }).toString()
    }

    if (normalizedFsPath.startsWith('//') && !normalizedFsPath.startsWith('///')) {
        const rest = normalizedFsPath.slice(2)
        const slashIdx = rest.indexOf('/')
        if (slashIdx > 0) {
            return formatPosixFileUri(rest.slice(0, slashIdx), rest.slice(slashIdx))
        }
    }

    return formatPosixFileUri('', normalizedFsPath)
}

/**
 * Converts a filesystem path or file: URI into the single canonical URI representation
 * stored on MatlabCodeInfo.uri and returned in LSP Location objects.
 *
 * Preserves authority on both Windows UNC and POSIX authority-bearing file: URIs.
 * Non-file URIs (e.g. untitled:) and bare test filenames are returned unchanged.
 */
export function toCanonicalFileUri (
    uriOrFsPath: string,
    platform: NodeJS.Platform = process.platform
): string {
    if (uriOrFsPath.length === 0 || hasNonFileUriScheme(uriOrFsPath)) {
        return uriOrFsPath
    }

    if (isFileUri(uriOrFsPath)) {
        const parts = fileUriParts(uriOrFsPath, platform)
        if (parts == null) return uriOrFsPath
        parts.canonicalUri ??= fsPathToCanonicalFileUri(parts.path, platform)
        return parts.canonicalUri
    }

    if (platform !== 'win32' && uriOrFsPath.startsWith('//') && !uriOrFsPath.startsWith('///')) {
        const rest = uriOrFsPath.slice(2)
        const slashIdx = rest.indexOf('/')
        if (slashIdx > 0) {
            const authority = rest.slice(0, slashIdx)
            const normalizedPath = stripTrailingSeparator(path.posix.normalize(rest.slice(slashIdx)), 'linux')
            return formatPosixFileUri(authority, normalizedPath)
        }
    }

    if (isAbsoluteFsPath(uriOrFsPath, platform)) {
        const pathLib = platform === 'win32' ? path.win32 : path.posix
        const normalized = stripTrailingSeparator(pathLib.normalize(uriOrFsPath), platform)
        return fsPathToCanonicalFileUri(normalized, platform)
    }

    return uriOrFsPath
}

/**
 * Checks whether fileUriOrPath resides within folderUriOrPath using strict
 * path-component boundaries (never a naive string prefix check).
 */
export function isPathWithinFolder (
    fileUriOrPath: string,
    folderUriOrPath: string,
    platform: NodeJS.Platform = process.platform
): boolean {
    const fileFsPath = tryGetNormalizedFsPath(fileUriOrPath, platform)
    const folderFsPath = tryGetNormalizedFsPath(folderUriOrPath, platform)
    if (fileFsPath == null || folderFsPath == null) {
        return false
    }

    const sep = platform === 'win32' ? '\\' : '/'
    const normalizedFile = platform === 'win32' ? fileFsPath.toLowerCase() : fileFsPath
    const normalizedFolder = platform === 'win32' ? folderFsPath.toLowerCase() : folderFsPath

    if (normalizedFile === normalizedFolder) {
        return true
    }

    // Prevent POSIX authority paths (//server/...) from ever matching local root '/'
    if (platform !== 'win32') {
        const fileHasAuthority = normalizedFile.startsWith('//')
        const folderHasAuthority = normalizedFolder.startsWith('//')
        if (fileHasAuthority !== folderHasAuthority) {
            return false
        }
    }

    const folderPrefix = normalizedFolder.endsWith(sep) ? normalizedFolder : `${normalizedFolder}${sep}`
    return normalizedFile.startsWith(folderPrefix)
}

/**
 * Normalizes a filesystem path while preserving POSIX authority prefixes (//server/share/...).
 */
export function normalizeFileSystemPath (
    fsPath: string,
    platform: NodeJS.Platform = process.platform
): string {
    const pathLib = platform === 'win32' ? path.win32 : path.posix
    return tryGetNormalizedFsPath(fsPath, platform) ?? stripTrailingSeparator(pathLib.normalize(fsPath), platform)
}

/**
 * Joins a child path segment onto a normalized directory path without collapsing
 * POSIX authority prefixes (//server/share).
 */
export function joinNormalizedPath (
    dirFsPath: string,
    childSegment: string,
    platform: NodeJS.Platform = process.platform
): string {
    if (platform !== 'win32' && dirFsPath.startsWith('//') && !dirFsPath.startsWith('///')) {
        const rest = dirFsPath.slice(2)
        const slashIdx = rest.indexOf('/')
        if (slashIdx > 0) {
            const authority = rest.slice(0, slashIdx)
            const subPath = rest.slice(slashIdx)
            return normalizePosixAuthorityPath(authority, path.posix.join(subPath, childSegment))
        }
    }
    const pathLib = platform === 'win32' ? path.win32 : path.posix
    return stripTrailingSeparator(pathLib.join(dirFsPath, childSegment), platform)
}

/**
 * Computes parent directory of a normalized path without collapsing POSIX authority prefixes.
 */
export function dirnameNormalizedPath (
    fsPath: string,
    platform: NodeJS.Platform = process.platform
): string {
    if (platform !== 'win32' && fsPath.startsWith('//') && !fsPath.startsWith('///')) {
        const rest = fsPath.slice(2)
        const slashIdx = rest.indexOf('/')
        if (slashIdx > 0) {
            const authority = rest.slice(0, slashIdx)
            const subPath = rest.slice(slashIdx)
            return normalizePosixAuthorityPath(authority, path.posix.dirname(subPath))
        }
    }
    const pathLib = platform === 'win32' ? path.win32 : path.posix
    return stripTrailingSeparator(pathLib.dirname(fsPath), platform)
}

/**
 * Derives the canonical classdef URI for a file inside an @ClassName folder
 * using filesystem path components (never fragile %40 URI regex matching).
 */
export function getAssociatedClassdefUriFromClassFolder (
    uriOrFsPath: string,
    classDefFolder?: string,
    platform: NodeJS.Platform = process.platform
): string | null {
    const pathLib = platform === 'win32' ? path.win32 : path.posix

    if (classDefFolder != null && classDefFolder.length > 0) {
        const folderPath = normalizeFileSystemPath(classDefFolder, platform)
        const baseName = pathLib.basename(folderPath)
        const match = CLASS_FOLDER_SEGMENT_REGEX.exec(baseName)
        if (match != null) {
            const classdefPath = joinNormalizedPath(folderPath, `${match[1]}.m`, platform)
            return toCanonicalFileUri(classdefPath, platform)
        }
    }

    const normalizedFsPath = tryGetNormalizedFsPath(uriOrFsPath, platform)
    if (normalizedFsPath != null) {
        let currentDir = dirnameNormalizedPath(normalizedFsPath, platform)
        while (true) {
            const segment = pathLib.basename(currentDir)
            const match = CLASS_FOLDER_SEGMENT_REGEX.exec(segment)
            if (match != null) {
                const classdefPath = joinNormalizedPath(currentDir, `${match[1]}.m`, platform)
                return toCanonicalFileUri(classdefPath, platform)
            }
            const parentDir = dirnameNormalizedPath(currentDir, platform)
            if (parentDir === currentDir) {
                break
            }
            currentDir = parentDir
        }
        return null
    }

    // Fallback for bare non-URI test paths such as "@MyClass/helper.m"
    const decoded = uriOrFsPath.replace(/%40/gi, '@')
    const segments = decoded.split(/[\\/]/)
    for (let i = segments.length - 2; i >= 0; i--) {
        const match = CLASS_FOLDER_SEGMENT_REGEX.exec(segments[i])
        if (match != null) {
            return [...segments.slice(0, i + 1), `${match[1]}.m`].join('/')
        }
    }

    return null
}

/**
 * Returns true if the given file path or URI resides directly in a MATLAB private/ folder.
 */
export function isInPrivateFolder (
    uriOrFsPath: string,
    platform: NodeJS.Platform = process.platform
): boolean {
    const pathLib = platform === 'win32' ? path.win32 : path.posix
    const normalizedFsPath = tryGetNormalizedFsPath(uriOrFsPath, platform)
    if (normalizedFsPath != null) {
        const parentName = pathLib.basename(pathLib.dirname(normalizedFsPath))
        return platform === 'win32' ? parentName.toLowerCase() === 'private' : parentName === 'private'
    }
    const segments = uriOrFsPath.split(/[\\/]/)
    if (segments.length < 2) {
        return false
    }
    const parentName = segments[segments.length - 2]
    return platform === 'win32' ? parentName.toLowerCase() === 'private' : parentName === 'private'
}

/**
 * Returns true when `uri` resides in a MATLAB `private/` folder (either directly inside
 * `private/` or inside `@Class`/`+pkg` namespace directories directly nested under `private/`).
 *
 * Avoids false positives on non-MATLAB ancestor segments such as macOS `/private/var/...`,
 * `/private/tmp/...`, or user directories named `private` above a workspace root.
 */
export function hasPrivateFolderSegment (
    uri: string,
    platform: NodeJS.Platform = process.platform
): boolean {
    const isPrivateName = (segment: string): boolean => (
        platform === 'win32' || platform === 'darwin'
            ? segment.toLowerCase() === 'private'
            : segment === 'private'
    )
    const isMatlabContainerSegment = (segment: string): boolean => (
        (segment.startsWith('@') || segment.startsWith('+')) && segment.length > 1
    )

    const pathLib = platform === 'win32' ? path.win32 : path.posix
    const normalizedFsPath = tryGetNormalizedFsPath(uri, platform)
    if (normalizedFsPath != null) {
        let currentDir = dirnameNormalizedPath(normalizedFsPath, platform)
        while (true) {
            const segment = pathLib.basename(currentDir)
            if (isPrivateName(segment)) {
                return true
            }
            if (!isMatlabContainerSegment(segment)) {
                return false
            }
            const parentDir = dirnameNormalizedPath(currentDir, platform)
            if (parentDir === currentDir) {
                return false
            }
            currentDir = parentDir
        }
    }

    const segments = uri.replace(/\\/g, '/').split('/').filter(s => s.length > 0)
    for (let i = segments.length - 2; i >= 0; i--) {
        const segment = segments[i]
        if (isPrivateName(segment)) {
            return true
        }
        if (!isMatlabContainerSegment(segment)) {
            return false
        }
    }
    return false
}
