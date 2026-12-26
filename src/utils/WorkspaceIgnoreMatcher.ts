// Copyright 2026 The MathWorks, Inc.

import path from 'path'
import { tryGetNormalizedFsPath } from './CanonicalUriUtils'

/**
 * Full union of Serena's generic _ALWAYS_IGNORED_DIRS and MATLAB-specific
 * generated/cache directories. Always pruned during discovery and rejected on
 * watched-file admission regardless of negation rules.
 */
export const SERENA_ALWAYS_IGNORED_DIRS: readonly string[] = [
    '.git',
    '.svn',
    '.hg',
    '.bzr',
    '.venv',
    '.env',
    '.cache',
    '.mypy_cache',
    '.pytest_cache',
    '.ruff_cache',
    '.tox',
    '.nox',
    '.idea',
    '.serena',
    '.vscode',
    'node_modules'
]

export const MATLAB_ALWAYS_IGNORED_DIRS: readonly string[] = [
    'slprj',
    'codegen',
    'sldemo_cache',
    'helperFiles'
]

export const ALWAYS_IGNORED_DIRS: ReadonlySet<string> = new Set([
    ...SERENA_ALWAYS_IGNORED_DIRS,
    ...MATLAB_ALWAYS_IGNORED_DIRS
])

interface CompiledIgnoreRule {
    readonly rawPattern: string
    readonly negated: boolean
    readonly dirOnly: boolean
    readonly rooted: boolean
    readonly regex: RegExp
}

function escapeRegexChar (ch: string): string {
    return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strips unescaped trailing spaces/tabs from a gitignore pattern while preserving
 * backslash-escaped trailing spaces (e.g. "foo\\ ").
 */
function stripUnescapedTrailingWhitespace (line: string): string {
    let end = line.length
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
        // Count preceding consecutive backslashes
        let backslashCount = 0
        let idx = end - 2
        while (idx >= 0 && line[idx] === '\\') {
            backslashCount += 1
            idx -= 1
        }
        if (backslashCount % 2 === 1) {
            // Trailing space is escaped; stop stripping
            break
        }
        end -= 1
    }
    return line.slice(0, end)
}

/**
 * Converts a gitignore/gitwildmatch glob pattern (already stripped of leading '!',
 * leading '/', and trailing '/') into a RegExp matching POSIX-slash relative paths
 * or basenames, preserving backslash escapes (\*, \?, \[, \ , \\).
 */
function globToRegex (pattern: string, caseInsensitive: boolean): RegExp | null {
    let regexStr = '^'
    let i = 0

    while (i < pattern.length) {
        const ch = pattern[i]

        if (ch === '\\' && i + 1 < pattern.length) {
            regexStr += escapeRegexChar(pattern[i + 1])
            i += 2
            continue
        }

        if (ch === '*') {
            const isDoubleStar = pattern[i + 1] === '*'
            const atSegmentStart = i === 0 || pattern[i - 1] === '/'
            const afterDouble = pattern[i + 2]
            const atSegmentEnd = i + 2 === pattern.length || afterDouble === '/'

            if (isDoubleStar && atSegmentStart && atSegmentEnd) {
                if (afterDouble === '/') {
                    // Segment-bounded '**/' matches zero or more directory segments
                    regexStr += '(?:.*/)?'
                    i += 3
                } else {
                    // Standalone '**' or trailing '/**' matches across directory boundaries
                    regexStr += '.*'
                    i += 2
                }
            } else {
                // Ordinary single-segment wildcard (including embedded 'foo**bar')
                regexStr += '[^/]*'
                i += 1
            }
            continue
        }

        if (ch === '?') {
            regexStr += '[^/]'
            i += 1
            continue
        }

        if (ch === '[') {
            let j = i + 1
            let classBody = ''
            if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) {
                classBody += '^'
                j += 1
            }
            if (j < pattern.length && pattern[j] === ']') {
                classBody += '\\]'
                j += 1
            }
            while (j < pattern.length && pattern[j] !== ']') {
                if (pattern[j] === '\\' && j + 1 < pattern.length) {
                    classBody += `\\${pattern[j + 1]}`
                    j += 2
                } else {
                    classBody += pattern[j]
                    j += 1
                }
            }
            if (j < pattern.length && pattern[j] === ']') {
                regexStr += `(?!/)[${classBody}]`
                i = j + 1
                continue
            }
            regexStr += '\\['
            i += 1
            continue
        }

        regexStr += escapeRegexChar(ch)
        i += 1
    }

    regexStr += '$'
    try {
        return new RegExp(regexStr, caseInsensitive ? 'i' : '')
    } catch {
        // Malformed character classes (e.g. reversed range `[z-a]`) must not crash indexing or planning.
        return null
    }
}

function compileIgnorePattern (rawLine: string, caseInsensitive: boolean): CompiledIgnoreRule | null {
    let line = stripUnescapedTrailingWhitespace(rawLine)
    if (line.length === 0) {
        return null
    }
    if (line.startsWith('#')) {
        return null
    }

    let negated = false
    if (line.startsWith('!')) {
        negated = true
        line = line.slice(1)
    }

    if (line.length === 0) {
        return null
    }

    let dirOnly = false
    if (line.endsWith('/')) {
        dirOnly = true
        line = line.replace(/\/+$/, '')
    }

    if (line.length === 0) {
        return null
    }

    let rooted = false
    if (line.startsWith('/')) {
        rooted = true
        line = line.replace(/^\/+/, '')
    } else if (line.includes('/')) {
        rooted = true
    }

    if (line.length === 0) {
        return null
    }

    const regex = globToRegex(line, caseInsensitive)
    if (regex == null) {
        return null
    }
    return {
        rawPattern: rawLine,
        negated,
        dirOnly,
        rooted,
        regex
    }
}

export interface WorkspaceIgnoreMatcherOptions {
    ignoredPaths?: readonly string[]
    ignoredPathsBaseUri?: string
    workspaceFolderUris?: readonly string[]
    platform?: NodeJS.Platform
}

/**
 * Shared ignore matcher used by BOTH Node.js workspace discovery and
 * workspace/didChangeWatchedFiles admission.
 *
 * Enforces:
 * 1. Full union of Serena _ALWAYS_IGNORED_DIRS and MATLAB-specific ignored dirs
 * 2. Ordered repo-root-relative gitwildmatch rules with negations, precedence,
 *    and backslash escapes (applied strictly within ignoredPathsBaseUri when configured;
 *    external additional workspace roots are NOT rebased against repo-rooted rules)
 */
export default class WorkspaceIgnoreMatcher {
    private readonly platform: NodeJS.Platform
    private readonly caseInsensitive: boolean
    private readonly alwaysIgnoredDirs: ReadonlySet<string>
    private readonly rules: CompiledIgnoreRule[]
    private readonly baseFsPath: string | null
    private readonly workspaceFolderFsPaths: string[]

    constructor (options: WorkspaceIgnoreMatcherOptions = {}) {
        this.platform = options.platform ?? process.platform
        this.caseInsensitive = this.platform === 'win32'
        this.alwaysIgnoredDirs = new Set(
            Array.from(ALWAYS_IGNORED_DIRS).map(d => this.caseInsensitive ? d.toLowerCase() : d)
        )
        this.rules = (options.ignoredPaths ?? [])
            .map(p => compileIgnorePattern(p, this.caseInsensitive))
            .filter((r): r is CompiledIgnoreRule => r != null)

        this.baseFsPath = options.ignoredPathsBaseUri != null && options.ignoredPathsBaseUri.length > 0
            ? tryGetNormalizedFsPath(options.ignoredPathsBaseUri, this.platform)
            : null

        this.workspaceFolderFsPaths = (options.workspaceFolderUris ?? [])
            .map(uri => tryGetNormalizedFsPath(uri, this.platform))
            .filter((p): p is string => p != null)
    }

    /**
     * Returns true if a directory name itself is in the always-ignored directory set.
     */
    isAlwaysIgnoredDirName (dirName: string): boolean {
        const key = this.caseInsensitive ? dirName.toLowerCase() : dirName
        return this.alwaysIgnoredDirs.has(key)
    }

    /**
     * Checks whether a file path or URI is ignored by either always-ignored directory
     * rules or ordered repo-root-relative ignoredPaths rules.
     */
    isFileIgnored (fileUriOrPath: string): boolean {
        const fsPath = tryGetNormalizedFsPath(fileUriOrPath, this.platform)
        if (fsPath == null) {
            return false
        }

        if (this.hasAlwaysIgnoredAncestorSegment(fsPath, false)) {
            return true
        }

        const relPosix = this.getCustomRuleRelativePath(fsPath)
        if (relPosix == null || this.rules.length === 0) {
            return false
        }

        return this.evaluateRules(relPosix, false).ignored
    }

    /**
     * Checks whether directory traversal should descend into dirUriOrPath.
     * Always prunes always-ignored directories; prunes rule-ignored directories only
     * when no later negation rule could re-include a descendant.
     */
    shouldDescendDirectory (dirUriOrPath: string): boolean {
        const fsPath = tryGetNormalizedFsPath(dirUriOrPath, this.platform)
        if (fsPath == null) {
            return true
        }

        if (this.hasAlwaysIgnoredAncestorSegment(fsPath, true)) {
            return false
        }

        const relPosix = this.getCustomRuleRelativePath(fsPath)
        if (relPosix == null || relPosix.length === 0 || this.rules.length === 0) {
            return true
        }

        const evaluation = this.evaluateRules(relPosix, true)
        if (!evaluation.ignored) {
            return true
        }

        // Only prune the directory if no subsequent negation rule after the active ignore
        // rule could re-include a child.
        for (let i = evaluation.effectiveIgnoreRuleIndex + 1; i < this.rules.length; i++) {
            if (this.rules[i].negated) {
                return true
            }
        }

        return false
    }

    private hasAlwaysIgnoredAncestorSegment (fsPath: string, includeLeaf: boolean): boolean {
        const pathLib = this.platform === 'win32' ? path.win32 : path.posix
        const rel = this.getWorkspaceRelativePosixPath(fsPath)

        // Check segments relative to base/workspace root when available, else full path segments.
        // A configured workspace root itself (`rel === ''`) is never pruned by ancestor segments above it.
        if (rel === '') {
            return false
        }
        let segments: string[]
        if (rel != null) {
            segments = rel.split('/')
        } else {
            const root = pathLib.parse(fsPath).root
            const withoutRoot = fsPath.slice(root.length)
            segments = withoutRoot.split(pathLib.sep).filter(s => s.length > 0)
        }

        const end = includeLeaf ? segments.length : Math.max(0, segments.length - 1)
        for (let i = 0; i < end; i++) {
            if (this.isAlwaysIgnoredDirName(segments[i])) {
                return true
            }
        }
        return false
    }

    /**
     * Returns the relative POSIX path for evaluating custom repo-relative ignoredPaths rules.
     * When ignoredPathsBaseUri is configured, files outside that base return null so
     * repo-rooted patterns are never erroneously rebased onto external additional roots.
     */
    private getCustomRuleRelativePath (fsPath: string): string | null {
        const pathLib = this.platform === 'win32' ? path.win32 : path.posix

        if (this.baseFsPath != null) {
            return this.computeRelativeWithinRoot(fsPath, this.baseFsPath, pathLib)
        }

        return this.getMostSpecificWorkspaceFolderRelativePath(fsPath, pathLib)
    }

    /**
     * Returns a workspace-relative POSIX path (base root or any workspace folder)
     * for evaluating always-ignored directory pruning on both repo and external roots.
     */
    private getWorkspaceRelativePosixPath (fsPath: string): string | null {
        const pathLib = this.platform === 'win32' ? path.win32 : path.posix

        if (this.baseFsPath != null) {
            const rel = this.computeRelativeWithinRoot(fsPath, this.baseFsPath, pathLib)
            if (rel != null) {
                return rel
            }
        }

        return this.getMostSpecificWorkspaceFolderRelativePath(fsPath, pathLib)
    }

    private getMostSpecificWorkspaceFolderRelativePath (
        fsPath: string,
        pathLib: typeof path.win32 | typeof path.posix
    ): string | null {
        let bestRel: string | null = null
        for (const folderPath of this.workspaceFolderFsPaths) {
            const rel = this.computeRelativeWithinRoot(fsPath, folderPath, pathLib)
            if (rel != null && (bestRel == null || rel.length < bestRel.length)) {
                bestRel = rel
            }
        }
        return bestRel
    }

    private computeRelativeWithinRoot (
        targetFsPath: string,
        rootFsPath: string,
        pathLib: typeof path.win32 | typeof path.posix
    ): string | null {
        const cmpTarget = this.caseInsensitive ? targetFsPath.toLowerCase() : targetFsPath
        const cmpRoot = this.caseInsensitive ? rootFsPath.toLowerCase() : rootFsPath

        if (cmpTarget === cmpRoot) {
            return ''
        }

        const rootPrefix = cmpRoot.endsWith(pathLib.sep) ? cmpRoot : `${cmpRoot}${pathLib.sep}`
        if (!cmpTarget.startsWith(rootPrefix)) {
            return null
        }

        const relNative = targetFsPath.slice(rootPrefix.length)
        return relNative.split(pathLib.sep).join('/')
    }

    private evaluateRules (relPosixPath: string, isDir: boolean): { ignored: boolean, effectiveIgnoreRuleIndex: number } {
        const segments = relPosixPath.split('/').filter(s => s.length > 0)
        if (segments.length === 0) {
            return { ignored: false, effectiveIgnoreRuleIndex: -1 }
        }

        const ancestorPaths: string[] = []
        for (let i = 0; i < segments.length - 1; i++) {
            ancestorPaths.push(segments.slice(0, i + 1).join('/'))
        }
        const leafName = segments[segments.length - 1]

        // Track active exclusions independently per ancestor depth so a deeper negation
        // (e.g. ['a/', 'a/b/', '!a/b/']) never clears an independent parent exclusion ('a/').
        const ancestorIgnored = new Array<boolean>(ancestorPaths.length).fill(false)
        const ancestorMatchIdx = new Array<number>(ancestorPaths.length).fill(-1)
        let targetIgnored: boolean | null = null
        let targetMatchIdx = -1

        for (let i = 0; i < this.rules.length; i++) {
            const rule = this.rules[i]

            if (this.ruleMatchesTarget(rule, relPosixPath, leafName, isDir)) {
                targetIgnored = !rule.negated
                targetMatchIdx = i
            }

            for (let a = 0; a < ancestorPaths.length; a++) {
                const ancPath = ancestorPaths[a]
                const ancLeaf = segments[a]
                if (this.ruleMatchesTarget(rule, ancPath, ancLeaf, true)) {
                    ancestorIgnored[a] = !rule.negated
                    ancestorMatchIdx[a] = i
                }
            }
        }

        let maxActiveAncestorIgnoreIdx = -1
        for (let a = 0; a < ancestorIgnored.length; a++) {
            if (ancestorIgnored[a] && ancestorMatchIdx[a] > maxActiveAncestorIgnoreIdx) {
                maxActiveAncestorIgnoreIdx = ancestorMatchIdx[a]
            }
        }

        const hasActiveAncestorIgnore = maxActiveAncestorIgnoreIdx >= 0
        let ignored: boolean
        if (targetIgnored != null && targetMatchIdx > maxActiveAncestorIgnoreIdx) {
            // A direct rule on the target after any active ancestor exclusion determines state;
            // however, for directories, a negation on the child dir cannot re-include it if a parent dir stays excluded.
            if (isDir && !targetIgnored && hasActiveAncestorIgnore) {
                ignored = true
            } else {
                ignored = targetIgnored
            }
        } else if (hasActiveAncestorIgnore) {
            ignored = true
        } else {
            ignored = targetIgnored === true
        }

        const effectiveIgnoreRuleIndex = ignored
            ? Math.max(maxActiveAncestorIgnoreIdx, targetIgnored === true ? targetMatchIdx : -1)
            : -1

        return { ignored, effectiveIgnoreRuleIndex }
    }

    private ruleMatchesTarget (
        rule: CompiledIgnoreRule,
        relPosixPath: string,
        leafName: string,
        isDir: boolean
    ): boolean {
        if (rule.dirOnly && !isDir) {
            return false
        }

        if (rule.rooted) {
            return rule.regex.test(relPosixPath)
        }

        return rule.regex.test(leafName)
    }
}
