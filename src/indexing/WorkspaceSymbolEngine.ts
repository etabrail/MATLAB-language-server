// Copyright 2026 The MathWorks, Inc.

import { SymbolKind } from 'vscode-languageserver'
import FileInfoIndex from './FileInfoIndex'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    collectWorkspaceSymbolEntriesForFile,
    MatlabWorkspaceSymbolEntry,
    parseMatlabPathContext
} from './MatlabSymbolTree'
import { dirnameNormalizedPath, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

export type WorkspaceSymbolCompletenessStatus = 'complete' | 'partial' | 'unsupported'

export interface WorkspaceSymbolsWithStatusResult {
    readonly status: WorkspaceSymbolCompletenessStatus
    readonly reason?: string
    readonly workspaceScope: 'closed_world_indexed_workspace'
    readonly symbols: readonly MatlabWorkspaceSymbolEntry[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface CollectWorkspaceSymbolsInput {
    readonly query: string
    readonly eligibleKeys: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly discoveryError?: string
    readonly fileInfoIndex: FileInfoIndex
    readonly caseInsensitive?: boolean
}

export function makeUnsupportedWorkspaceSymbolsResult (reason: string): WorkspaceSymbolsWithStatusResult {
    return {
        status: 'unsupported',
        reason,
        workspaceScope: 'closed_world_indexed_workspace',
        symbols: [],
        failedFiles: [],
        skippedFiles: []
    }
}

function normalizeDirKey (dirPath: string): string {
    return process.platform === 'win32' ? dirPath.toLowerCase() : dirPath
}

function stripOverloadSuffix (part: string): string {
    return part.replace(/\[\d+\]$/, '')
}

function matchesDotTokenConservatively (
    entry: MatlabWorkspaceSymbolEntry,
    part: string
): boolean {
    if (part.length === 0) {
        return true
    }
    if (
        entry.name.includes(part) ||
        entry.namePath.includes(part) ||
        (entry.qualifiedName?.includes(part) ?? false)
    ) {
        return true
    }
    const lastDot = part.lastIndexOf('.')
    if (lastDot < 0) {
        return false
    }
    const prefixWithDot = part.slice(0, lastDot + 1)
    const tail = part.slice(lastDot + 1)
    if (!(entry.qualifiedName?.includes(prefixWithDot) ?? false)) {
        return false
    }
    return tail.length === 0 || entry.name.includes(tail)
}

/**
 * Conservative superset filter for `matlab/workspaceSymbolsWithStatus`.
 *
 * Python's `NamePathMatcher` + `MatlabQualifiedPatternMatcher` remain the sole final
 * matching authority; this filter must NEVER drop a valid match for `query`.
 */
export function matchesConservativeWorkspaceQuery (
    entry: MatlabWorkspaceSymbolEntry,
    query: string,
    caseInsensitive = false
): boolean {
    if (query.trim().length === 0) {
        return true
    }

    if (caseInsensitive) {
        const needle = query.trim().toLowerCase()
        if (
            entry.name.toLowerCase().includes(needle) ||
            entry.namePath.toLowerCase().includes(needle) ||
            (entry.qualifiedName?.toLowerCase().includes(needle) ?? false)
        ) {
            return true
        }
        const trimmed = query.replace(/^\/+|\/+$/g, '')
        const parts = trimmed.split('/').map(stripOverloadSuffix).filter(p => p.length > 0)
        if (parts.length === 0) {
            return true
        }
        const lastToken = parts[parts.length - 1].split('.').filter(p => p.length > 0).pop()?.toLowerCase() ?? ''
        if (lastToken.length === 0) {
            return true
        }
        return (
            entry.name.toLowerCase().includes(lastToken) ||
            entry.namePath.toLowerCase().includes(lastToken) ||
            (entry.qualifiedName?.toLowerCase().includes(lastToken) ?? false)
        )
    }

    const trimmed = query.replace(/^\/+|\/+$/g, '')
    if (trimmed.length === 0) {
        return true
    }
    const slashParts = trimmed.split('/').map(stripOverloadSuffix)
    if (slashParts.length === 0) {
        return true
    }

    const lastPart = slashParts[slashParts.length - 1]
    if (!matchesDotTokenConservatively(entry, lastPart)) {
        return false
    }

    // Any preceding slash segments (e.g. `aa.internal.validate` in `aa.internal.validate/finiteRealScalar`,
    // `aa.scenario.compile` in `aa.scenario.compile/buildResult`, or `Widget` in `Widget/helper`)
    // must match exact (non-substring) segments in `qualifiedName` or `namePath`.
    for (let i = 0; i < slashParts.length - 1; i++) {
        const seg = slashParts[i]
        if (seg.length === 0) {
            continue
        }
        const inQualified = entry.qualifiedName?.includes(seg) ?? false
        const inNamePath = entry.namePath.includes(seg)
        if (!inQualified && !inNamePath) {
            return false
        }
    }

    return true
}

function compareEntries (a: MatlabWorkspaceSymbolEntry, b: MatlabWorkspaceSymbolEntry): number {
    if (a.uri !== b.uri) {
        return a.uri < b.uri ? -1 : 1
    }
    if (a.range.start.line !== b.range.start.line) {
        return a.range.start.line - b.range.start.line
    }
    if (a.range.start.character !== b.range.start.character) {
        return a.range.start.character - b.range.start.character
    }
    if (a.namePath !== b.namePath) {
        return a.namePath < b.namePath ? -1 : 1
    }
    return 0
}

/**
 * Collects workspace symbols across all `eligibleKeys` from `FileInfoIndex`, reconciling
 * prototype-to-concrete `@Class` sibling links and computing tri-state completeness.
 */
export function collectWorkspaceSymbols (
    input: CollectWorkspaceSymbolsInput
): WorkspaceSymbolsWithStatusResult {
    const failedSet = new Set<string>(input.failedFiles)
    const skippedSet = new Set<string>(input.skippedFiles)
    const allEntries: MatlabWorkspaceSymbolEntry[] = []
    const concreteAtClassKeys = new Set<string>()

    const sortedKeys = Array.from(input.eligibleKeys).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const key of sortedKeys) {
        const entry = input.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null) {
            failedSet.add(key)
            continue
        }
        if (entry.status === 'skippedSizeLimit') {
            skippedSet.add(entry.uri)
            continue
        }
        if (entry.status !== 'ok' || entry.codeInfo == null) {
            failedSet.add(entry.uri)
            continue
        }

        const classdef = entry.codeInfo.globalScopeInfo.classScope?.classdefInfo
        const needsSourceIndex =
            classdef != null &&
            classdef.eventsBlocks.length > 0 &&
            entry.normalizedSourceText != null &&
            entry.normalizedSourceText.length > 0
        const sourceIndex = needsSourceIndex && entry.normalizedSourceText != null
            ? new SourceIndex(entry.normalizedSourceText)
            : null

        const fileEntries = collectWorkspaceSymbolEntriesForFile(entry.codeInfo, sourceIndex)
        const ctx = parseMatlabPathContext(entry.codeInfo.uri)
        const fsPath = tryGetNormalizedFsPath(entry.codeInfo.uri)
        const dirKey = fsPath != null ? normalizeDirKey(dirnameNormalizedPath(fsPath)) : null

        for (const symEntry of fileEntries) {
            if (
                dirKey != null &&
                !ctx.isPrivate &&
                ctx.classFolder != null &&
                !ctx.isClassdefFile &&
                !symEntry.namePath.includes('/') &&
                symEntry.name === ctx.fileStem &&
                (symEntry.kind === SymbolKind.Method || symEntry.kind === SymbolKind.Function || symEntry.kind === SymbolKind.Constructor)
            ) {
                concreteAtClassKeys.add(`${dirKey}\0${symEntry.name}`)
            }
            allEntries.push(symEntry)
        }
    }

    const filtered: MatlabWorkspaceSymbolEntry[] = []
    for (const symEntry of allEntries) {
        let reconciled = symEntry
        if (symEntry.isPrototype && !symEntry.hasConcreteSibling) {
            const fsPath = tryGetNormalizedFsPath(symEntry.uri)
            const dirKey = fsPath != null ? normalizeDirKey(dirnameNormalizedPath(fsPath)) : null
            if (dirKey != null && concreteAtClassKeys.has(`${dirKey}\0${symEntry.name}`)) {
                reconciled = { ...symEntry, hasConcreteSibling: true }
            }
        }
        if (matchesConservativeWorkspaceQuery(reconciled, input.query, input.caseInsensitive === true)) {
            filtered.push(reconciled)
        }
    }

    filtered.sort(compareEntries)

    const failedFiles = Array.from(failedSet).sort()
    const skippedFiles = Array.from(skippedSet).sort()
    const isPartial =
        input.discoveryError != null ||
        failedFiles.length > 0 ||
        skippedFiles.length > 0

    let reason: string | undefined
    if (isPartial) {
        const parts: string[] = []
        if (input.discoveryError != null) {
            parts.push(input.discoveryError)
        }
        if (failedFiles.length > 0) {
            parts.push(`${failedFiles.length} file(s) failed to index`)
        }
        if (skippedFiles.length > 0) {
            parts.push(`${skippedFiles.length} file(s) skipped`)
        }
        reason = parts.join('; ')
    }

    return {
        status: isPartial ? 'partial' : 'complete',
        ...(reason != null ? { reason } : {}),
        workspaceScope: 'closed_world_indexed_workspace',
        symbols: filtered,
        failedFiles,
        skippedFiles
    }
}
