// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { normalizeFileSystemPath } from '../utils/CanonicalUriUtils'

const SHADOWING_FILE_EXT_RE = /\.(?:m|p|mlx|slx|mdl|mex[a-z0-9]+)$/i

export function isMissingFsError (err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
}

export function getPackageRootDir (fsPath: string): string {
    let dir = path.dirname(normalizeFileSystemPath(fsPath))
    while (path.basename(dir).startsWith('+') || path.basename(dir).startsWith('@')) {
        const parent = path.dirname(dir)
        if (parent === dir) {
            break
        }
        dir = parent
    }
    return dir
}

export function sameNormalizedPath (a: string, b: string): boolean {
    const na = normalizeFileSystemPath(a)
    const nb = normalizeFileSystemPath(b)
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

export function isCaseOnlyFsRename (oldFsPath: string, newFsPath: string): boolean {
    const normOld = normalizeFileSystemPath(oldFsPath)
    const normNew = normalizeFileSystemPath(newFsPath)
    const oldDir = path.dirname(normOld)
    const newDir = path.dirname(normNew)
    const oldBase = path.basename(normOld)
    const newBase = path.basename(normNew)
    const sameParent = process.platform === 'win32'
        ? oldDir.toLowerCase() === newDir.toLowerCase()
        : oldDir === newDir
    return sameParent && oldBase !== newBase && oldBase.toLowerCase() === newBase.toLowerCase()
}

export function isSamePathOrDescendant (candidatePath: string, rootPath: string): boolean {
    const nc = normalizeFileSystemPath(candidatePath)
    const nr = normalizeFileSystemPath(rootPath)
    const cCmp = process.platform === 'win32' ? nc.toLowerCase() : nc
    const rCmp = process.platform === 'win32' ? nr.toLowerCase() : nr
    if (cCmp === rCmp) {
        return true
    }
    const prefix = rCmp.endsWith(path.sep) ? rCmp : `${rCmp}${path.sep}`
    return cCmp.startsWith(prefix)
}

function matchesFsName (actual: string, expected: string): boolean {
    return process.platform === 'win32' || process.platform === 'darwin'
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected
}

interface ShadowingEntryOptions {
    readonly checkAtClass: boolean
    readonly checkPlusPkg: boolean
    readonly excludeExactBase?: string
}

export async function collectShadowingEntries (
    dirPath: string,
    targetName: string,
    options: ShadowingEntryOptions
): Promise<string[]> {
    let entries: string[]
    try {
        entries = await fs.readdir(dirPath)
    } catch {
        return []
    }
    const matches: string[] = []
    for (const entryName of entries) {
        if (options.excludeExactBase != null && matchesFsName(entryName, options.excludeExactBase)) {
            continue
        }
        if (options.checkAtClass && matchesFsName(entryName, `@${targetName}`)) {
            matches.push(path.join(dirPath, entryName))
            continue
        }
        if (options.checkPlusPkg && matchesFsName(entryName, `+${targetName}`)) {
            matches.push(path.join(dirPath, entryName))
            continue
        }
        const extMatch = SHADOWING_FILE_EXT_RE.exec(entryName)
        if (extMatch != null) {
            const stem = entryName.slice(0, entryName.length - extMatch[0].length)
            if (matchesFsName(stem, targetName)) {
                matches.push(path.join(dirPath, entryName))
            }
        }
    }
    return matches
}

export async function checkDirHasShadowingEntry (
    dirPath: string,
    targetName: string,
    options: ShadowingEntryOptions
): Promise<string | null> {
    const matches = await collectShadowingEntries(dirPath, targetName, options)
    return matches[0] ?? null
}
