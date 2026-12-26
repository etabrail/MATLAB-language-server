// Copyright 2025 - 2026 The MathWorks, Inc.

import path from 'path'
import { URI } from 'vscode-uri'
import { tryGetNormalizedFsPath } from './CanonicalUriUtils'

/**
 * Checks if the given URI or filesystem path corresponds to a MATLAB M-file.
 * Case-insensitive (.m / .M) on Windows and case-sensitive (.m) on POSIX.
 *
 * @param uriOrFsPath The URI or filesystem path of the file to check
 * @param platform Optional platform override (defaults to process.platform)
 * @returns True if the file is a MATLAB M-file, false otherwise.
 */
export function isMFile (uriOrFsPath: string, platform: NodeJS.Platform = process.platform): boolean {
    const pathLib = platform === 'win32' ? path.win32 : path.posix
    const resolvedPath = tryGetNormalizedFsPath(uriOrFsPath, platform) ?? URI.parse(uriOrFsPath).fsPath
    const ext = pathLib.extname(resolvedPath)
    return platform === 'win32' ? ext.toLowerCase() === '.m' : ext === '.m'
}

/**
 * Checks if the given URI or filesystem path is an App Designer app (.mlapp) or a live script (.mlx),
 * whose code is stored inside a zip package.
 */
export function isPackagedCodeFile (uriOrFsPath: string): boolean {
    return /\.(?:mlapp|mlx)$/i.test(uriOrFsPath)
}

/**
 * Gets the file path from the given URI, optionally coercing the extension to '.m'.
 *
 * @param uri The URI of the file
 * @param shouldCoerceToMExt If true, the function will ensure the returned file path has a
 * '.m' extension. If the file is a Jupyter Notebook ('.ipynb'), it will return 'untitled.m'
 * to ensure a valid MATLAB file name (to avoid invalid characters).
 * @returns The file path, optionally with the file extension replaced with '.m'.
 */
export function getFilePathFromUri (uri: string, shouldCoerceToMExt: boolean = false): string {
    const filePath = URI.parse(uri).fsPath

    const parsedPath = path.parse(filePath)
    const isAlreadyM = process.platform === 'win32'
        ? parsedPath.ext.toLowerCase() === '.m'
        : parsedPath.ext === '.m'

    if (!shouldCoerceToMExt || isAlreadyM) {
        return filePath
    }

    if (parsedPath.ext === '') {
        // The file path has no extension
        return `${filePath}.m`
    }

    if (parsedPath.ext === '.ipynb') {
        // Use a default name for Jupyter Notebook files, to avoid code analysis
        // errors due to potential invalid characters in the file name.
        return 'untitled.m'
    }

    // For all other file types, replace the existing extension with '.m'
    return path.join(parsedPath.dir, `${parsedPath.name}.m`)
}

/** Returns the basename without its extension when `uri` identifies an M-file. */
export function getFileBasenameWithoutExt (uri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(uri)
    if (fsPath == null) {
        return null
    }
    const base = path.basename(fsPath)
    const ext = path.extname(base)
    if (ext.toLowerCase() !== '.m') {
        return null
    }
    return base.slice(0, base.length - ext.length)
}

/** Returns the parent folder basename when `uri` identifies a filesystem path. */
export function getParentFolderName (uri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(uri)
    if (fsPath == null) {
        return null
    }
    return path.basename(path.dirname(fsPath))
}
