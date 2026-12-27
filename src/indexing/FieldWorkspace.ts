// Copyright 2026 The MathWorks, Inc.

import type { Position, CancellationToken } from 'vscode-languageserver'
import Logger from '../logging/Logger'
import { buildCommittedSource, matchesIndexedFile, SymbolSourceRecord } from './CommittedSource'
import { FieldCandidates } from './FieldCandidates'
import type { FileFieldPathIR, ScopeFieldIR } from './FieldIR'
import { getCachedOrExtractFileFieldPathIR } from './FieldPathExtractor'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import type { RecordedAccess, UnlinkedAccessRecord, VersionGraph, RecordedFieldCursor } from './FieldVersionGraph'
import type { CooperativeCancellation } from './FieldCancellation'
import type { WorkspaceCoverage } from './FieldCoverage'
import type { StructShapeSiteMode } from './FieldAnalysis'
import FileInfoIndex, { MatlabCodeInfo } from './FileInfoIndex'
import type { ExternalClassMetadataProvider } from './ClassHierarchyIndex'
import type PathResolver from '../providers/navigation/PathResolver'
import type { FieldCursorIndex } from './FieldCursors'

export interface FieldPathEngineDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly pathResolver: PathResolver
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly pathEpoch: number
    readonly isUriInWorkspace: (uri: string) => boolean
}

export interface WorkspaceFieldSolveOptions extends WorkspaceCoverage {
    readonly eligibleKeys: ReadonlySet<string>
    readonly deps: FieldPathEngineDependencies
    readonly cancellationToken?: CancellationToken
    readonly eagerInstantiateNodeLimit?: number
    readonly maxWorkspaceGraphNodes?: number
}

export type FieldFileCoverage = Pick<WorkspaceCoverage, 'failedFiles' | 'skippedFiles'>

export interface FieldGraphData {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
}

interface WorkspaceFieldSolve extends FieldGraphData, FieldFileCoverage {
    readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>
    readonly cursorMapTruncated: boolean
    readonly hadResolverErrors: boolean
    readonly budgetExceededReason?: string
}

export interface CachedWorkspaceFieldSolve extends WorkspaceFieldSolve {
    readonly cursorsByFileKey: FieldCursorIndex
}

export interface WorkspaceFieldGraph extends WorkspaceFieldSolve {
    readonly matchingCursors: RecordedFieldCursor[]
}

export interface FindFieldPathUsagesOptions extends WorkspaceFieldSolveOptions {
    readonly targetUri: string
    readonly position: Position
    readonly cachedSolve?: CachedWorkspaceFieldSolve
}

export interface DescribeStructShapeOptions extends FindFieldPathUsagesOptions {
    readonly maxDepth: number
    readonly siteMode: StructShapeSiteMode
}

interface CapturedFileEntry {
    readonly key: string
    readonly source: SymbolSourceRecord
    readonly sourceText: string
    readonly codeInfo: MatlabCodeInfo
    readonly entryFsPath: string
}

/** Read every index entry before the first yield. Later document changes must not affect this solve. */
function captureWorkspace (options: WorkspaceFieldSolveOptions): {
    entries: CapturedFileEntry[]
    workspaceResolvableNamesLower: Set<string>
    coverage: FieldFileCoverage
} {
    const { eligibleKeys, deps } = options
    const workspaceResolvableNamesLower = new Set<string>()
    const failed = new Map(options.failedFiles.map(uri => [canonicalFileKey(uri), uri]))
    const skipped = new Map(options.skippedFiles.map(uri => [canonicalFileKey(uri), uri]))
    const entries: CapturedFileEntry[] = []

    for (const key of eligibleKeys) {
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null || !matchesIndexedFile(entry, key)) {
            if (!skipped.has(key) && !failed.has(key)) {
                failed.set(key, key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : key)
            }
            continue
        }
        const entryFsPath = tryGetNormalizedFsPath(entry.uri) ?? entry.uri
        const baseMatch = /([^/\\]+)\.m$/i.exec(entryFsPath)
        if (baseMatch != null) {
            workspaceResolvableNamesLower.add(baseMatch[1].toLowerCase())
        }
        if (entry.status === 'skippedSizeLimit') {
            skipped.set(key, entry.uri)
            failed.delete(key)
            continue
        }
        // Capture proof with the graph input, before asynchronous call resolution can change the index.
        const source = buildCommittedSource(entry, key)
        const sourceText = entry.normalizedSourceText
        if (source == null || sourceText == null || entry.codeInfo == null) {
            if (!skipped.has(key)) failed.set(key, entry.uri)
            continue
        }
        entries.push({ key, source, sourceText, codeInfo: entry.codeInfo, entryFsPath })
    }

    const coverage = {
        failedFiles: Array.from(failed.values()).sort(),
        skippedFiles: Array.from(skipped.values()).sort()
    }
    return { entries, workspaceResolvableNamesLower, coverage }
}

export async function prepareFieldWorkspace (options: WorkspaceFieldSolveOptions, cancel: CooperativeCancellation): Promise<{
    fileIRs: Map<string, FileFieldPathIR>
    allScopesByKey: Map<string, ScopeFieldIR>
    sourcesByUri: Map<string, SymbolSourceRecord>
    workspaceCandidates: FieldCandidates
    workspaceResolvableNamesLower: Set<string>
    coverage: FieldFileCoverage
}> {
    const { entries, workspaceResolvableNamesLower, coverage } = captureWorkspace(options)
    const fileIRs = new Map<string, FileFieldPathIR>()
    const allScopesByKey = new Map<string, ScopeFieldIR>()
    const workspaceCandidates = new FieldCandidates()
    const sourcesByUri = new Map<string, SymbolSourceRecord>()

    const tIrStart = Date.now()
    for (const item of entries) {
        await cancel.checkpointNow()
        const ir = getCachedOrExtractFileFieldPathIR(item.codeInfo, item.sourceText, item.entryFsPath)
        sourcesByUri.set(ir.uri, item.source)
        fileIRs.set(item.key, ir)
        for (const sc of ir.scopes) {
            allScopesByKey.set(sc.scopeKey, sc)
            if (sc.isPrimaryFunction || (sc.isClassMethod && sc.isStaticMethod)) {
                workspaceResolvableNamesLower.add(sc.shortName.toLowerCase())
            }
        }
        for (const issue of ir.syntaxIssues) {
            workspaceCandidates.add({
                uri: issue.uri,
                range: issue.range,
                expression: issue.expression,
                category: 'all',
                kind: 'unsupported_syntax',
                reason: issue.reason
            }, 'unlinked')
        }
    }
    const irMs = Date.now() - tIrStart
    Logger.log(`Field solve IR extracted ${JSON.stringify({ files: fileIRs.size, scopes: allScopesByKey.size, irMs })}`)

    return { fileIRs, allScopesByKey, sourcesByUri, workspaceCandidates, workspaceResolvableNamesLower, coverage }
}
