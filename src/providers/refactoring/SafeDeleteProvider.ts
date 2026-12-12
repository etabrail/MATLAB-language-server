// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import {
    DeleteFile,
    ErrorCodes,
    Location,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocumentEdit,
    TextDocumentIdentifier,
    TextDocuments,
    TextEdit,
    WorkspaceEdit
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    ScopedNamedRange
} from '../../indexing/FileInfoIndex'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from '../navigation/PathResolver'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../lifecycle/ClientCapabilitiesManager'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    ExternalClassMetadataProvider,
    getWorkspaceMethodAttributes
} from '../../indexing/ClassHierarchyIndex'
import {
    CrossFileReferencesDependencies,
    findCrossFileReferencesDetailed,
    findOpenDocumentByUri,
    TargetDescriptor,
    UnresolvedCandidateInfo
} from '../../indexing/CrossFileReferenceEngine'
import {
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshotDependencies
} from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    classifyPropertyAttributes,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { RequestType } from '../../indexing/SymbolSearchService'
import { evaluateMatlabContractGuards } from '../../refactoring/MatlabContractGuards'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import MutationPlanManager, {
    ExpectedClassFolderTree,
    MutationPlanToken
} from '../../refactoring/MutationPlanManager'
import {
    canonicalFileKey,
    isPathWithinFolder,
    joinNormalizedPath,
    normalizeFileSystemPath,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'
import { rangeContains } from '../../utils/RangeUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'

export interface SafeDeleteParams {
    readonly textDocument: TextDocumentIdentifier
    readonly position: Position
}

export type SafeDeleteStatus = 'complete' | 'partial' | 'unsupported'

/**
 * Cross-field response invariants:
 * - `canDelete === true` iff `status === 'complete'`, `workspaceEdit` and `planToken` are present
 *   and valid, and `blockingReferences` is absent/empty.
 * - `canDelete === false` MUST carry a non-complete status (`'unsupported' | 'partial'`), omit
 *   `workspaceEdit` and `planToken`, and provide `reason` (plus `blockingReferences` when
 *   refused due to active references).
 */
export interface SafeDeleteResult {
    readonly canDelete: boolean
    readonly status: SafeDeleteStatus
    readonly reason?: string
    readonly blockingReferences?: Location[]
    readonly failedFiles?: string[]
    readonly skippedFiles?: string[]
    readonly unresolvedCandidates?: UnresolvedCandidateInfo[]
    readonly workspaceEdit?: WorkspaceEdit
    readonly planToken?: MutationPlanToken
    readonly summary?: string
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2
const MAX_CLASS_FOLDER_ENTRIES = 1000

function refuse (
    status: SafeDeleteStatus,
    reason: string,
    extras?: {
        blockingReferences?: Location[]
        failedFiles?: string[]
        skippedFiles?: string[]
        unresolvedCandidates?: UnresolvedCandidateInfo[]
    }
): SafeDeleteResult {
    const result: {
        canDelete: boolean
        status: SafeDeleteStatus
        reason: string
        blockingReferences?: Location[]
        failedFiles?: string[]
        skippedFiles?: string[]
        unresolvedCandidates?: UnresolvedCandidateInfo[]
    } = {
        canDelete: false,
        status,
        reason
    }
    if (extras?.blockingReferences != null && extras.blockingReferences.length > 0) {
        result.blockingReferences = extras.blockingReferences
    }
    if (extras?.failedFiles != null && extras.failedFiles.length > 0) {
        result.failedFiles = extras.failedFiles
    }
    if (extras?.skippedFiles != null && extras.skippedFiles.length > 0) {
        result.skippedFiles = extras.skippedFiles
    }
    if (extras?.unresolvedCandidates != null && extras.unresolvedCandidates.length > 0) {
        result.unresolvedCandidates = extras.unresolvedCandidates
    }
    return result
}

function getSourceIndexForEntry (
    entry: Readonly<FileIndexEntry> | undefined,
    documentManager: TextDocuments<TextDocument>
): SourceIndex | null {
    if (entry == null) {
        return null
    }
    const openDoc = findOpenDocumentByUri(documentManager, entry.uri)
    if (openDoc != null) {
        return new SourceIndex(normalizeMatlabSourceText(openDoc.getText()))
    }
    if (entry.normalizedSourceText != null) {
        return new SourceIndex(entry.normalizedSourceText)
    }
    return null
}

function getLineText (sourceIndex: SourceIndex, line: number): string {
    if (line < 0 || line >= sourceIndex.lineStarts.length) {
        return ''
    }
    const start = sourceIndex.lineStarts[line]
    const end = line + 1 < sourceIndex.lineStarts.length
        ? sourceIndex.lineStarts[line + 1] - 1
        : sourceIndex.text.length
    return sourceIndex.text.slice(start, end)
}

function isTrailingCommentOrWhitespace (segment: string): boolean {
    const trimmed = segment.trimStart()
    return trimmed.length === 0 || trimmed.startsWith('%')
}

function isInPrivateFolder (uri: string): boolean {
    const normalized = uri.replace(/\\/g, '/')
    return /(?:^|\/)private\//i.test(normalized)
}

function getFileBasenameWithoutExt (uri: string): string | null {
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

function getParentFolderName (uri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(uri)
    if (fsPath == null) {
        return null
    }
    return path.basename(path.dirname(fsPath))
}

/**
 * Computes a clean, line-oriented deletion `TextEdit` for a standalone construct
 * spanning `[startPos, endPos]`.
 *
 * Fails closed (`null`) if non-whitespace code shares `startPos.line` before `startPos`
 * or shares `endPos.line` after `endPos` (except optional trailing `%` comments / `;`).
 */
function computeSafeFullLinesDeletionEdit (
    sourceIndex: SourceIndex,
    range: Range,
    allowTrailingSemicolon: boolean = false
): TextEdit | null {
    const totalLines = sourceIndex.lineStarts.length
    if (range.start.line < 0 || range.end.line >= totalLines || range.start.line > range.end.line) {
        return null
    }

    const firstLine = getLineText(sourceIndex, range.start.line)
    const beforeStart = firstLine.slice(0, range.start.character)
    if (beforeStart.trim().length > 0) {
        return null
    }

    const lastLine = getLineText(sourceIndex, range.end.line)
    let afterEnd = lastLine.slice(range.end.character)
    if (allowTrailingSemicolon) {
        const trimmedAfter = afterEnd.trimStart()
        if (trimmedAfter.startsWith(';')) {
            afterEnd = trimmedAfter.slice(1)
        }
    }
    if (!isTrailingCommentOrWhitespace(afterEnd)) {
        return null
    }

    const startLine = range.start.line
    const endLine = range.end.line

    if (endLine + 1 < totalLines) {
        let deleteUntilLine = endLine + 1
        // Collapse one redundant blank line directly following the deleted construct
        // if the preceding line is also blank (or start of file).
        if (
            getLineText(sourceIndex, endLine + 1).trim().length === 0 &&
            (startLine === 0 || getLineText(sourceIndex, startLine - 1).trim().length === 0) &&
            endLine + 2 < totalLines
        ) {
            deleteUntilLine = endLine + 2
        }
        return TextEdit.del(Range.create(Position.create(startLine, 0), Position.create(deleteUntilLine, 0)))
    }

    // Deleting through the final line of the file
    if (startLine > 0) {
        let prevLine = startLine - 1
        // Collapse a single blank separator line immediately preceding a deleted trailing construct
        if (prevLine > 0 && getLineText(sourceIndex, prevLine).trim().length === 0) {
            prevLine -= 1
        }
        const prevLen = getLineText(sourceIndex, prevLine).length
        const endLen = lastLine.length
        return TextEdit.del(Range.create(Position.create(prevLine, prevLen), Position.create(endLine, endLen)))
    }

    return TextEdit.del(Range.create(Position.create(0, 0), Position.create(endLine, lastLine.length)))
}

/**
 * Computes the exact statement range of a single inline property declaration inside a
 * `properties (...) ... end` block, following `...` continuations while rejecting
 * multi-property lines (e.g. `A = 1; B = 2`) and ambiguous spans.
 */
function computeSafePropertyDeclarationRange (
    sourceIndex: SourceIndex,
    classInfo: MatlabClassInfo,
    classdefInfo: MatlabClassdefInfo,
    prop: ScopedNamedRange
): Range | null {
    const startLine = prop.range.start.line
    const totalLines = sourceIndex.lineStarts.length
    if (startLine < 0 || startLine >= totalLines) {
        return null
    }

    // Verify property is inside an enclosing `properties` block (and not on the header/end lines)
    let enclosingBlock: Range | null = null
    for (const blk of classdefInfo.propertiesBlocks) {
        if (isPositionWithinRange(prop.range.start, blk.range)) {
            enclosingBlock = blk.range
            break
        }
    }
    if (
        enclosingBlock == null ||
        startLine <= enclosingBlock.start.line ||
        startLine >= enclosingBlock.end.line
    ) {
        return null
    }

    // Reject if ANY other property in the class lies on the same starting line
    for (const [otherName, otherProp] of classInfo.properties.entries()) {
        if (otherName !== prop.name && otherProp.range.start.line === startLine) {
            return null
        }
    }

    const firstLine = getLineText(sourceIndex, startLine)
    if (firstLine.slice(0, prop.range.start.character).trim().length > 0) {
        return null
    }

    // Scan forward across `...` continuations to find end of this single property declaration.
    // Fail closed if a top-level `;` or `,` is followed by any non-comment code on the same line.
    let line = startLine
    let col = prop.range.end.character
    let parenDepth = 0
    let bracketDepth = 0
    let braceDepth = 0
    let sawTerminator = false

    while (line < enclosingBlock.end.line && line < totalLines) {
        const lineText = getLineText(sourceIndex, line)
        let continued = false
        let i = col
        while (i < lineText.length) {
            const ch = lineText[i]
            if (ch === '%') {
                break
            }
            if (ch === '.' && lineText.slice(i, i + 3) === '...') {
                continued = true
                break
            }
            if (ch === '"') {
                i += 1
                while (i < lineText.length) {
                    if (lineText[i] === '"') {
                        if (lineText[i + 1] === '"') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                continue
            }
            if (ch === '\'') {
                const prev = i > 0 ? lineText[i - 1] : ''
                const isTranspose = /[A-Za-z0-9_)\]}."'']/.test(prev)
                if (!isTranspose) {
                    i += 1
                    while (i < lineText.length) {
                        if (lineText[i] === '\'') {
                            if (lineText[i + 1] === '\'') {
                                i += 2
                                continue
                            }
                            i += 1
                            break
                        }
                        i += 1
                    }
                    continue
                }
            }

            if (ch === '(') {
                parenDepth += 1
            } else if (ch === ')') {
                parenDepth = Math.max(0, parenDepth - 1)
            } else if (ch === '[') {
                bracketDepth += 1
            } else if (ch === ']') {
                bracketDepth = Math.max(0, bracketDepth - 1)
            } else if (ch === '{') {
                braceDepth += 1
            } else if (ch === '}') {
                braceDepth = Math.max(0, braceDepth - 1)
            } else if ((ch === ';' || ch === ',') && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                sawTerminator = true
                const rest = lineText.slice(i + 1)
                if (!isTrailingCommentOrWhitespace(rest)) {
                    // Multi-property or multi-statement line -> fail closed!
                    return null
                }
                break
            }
            i += 1
        }

        if (continued) {
            line += 1
            col = 0
            // Verify no other property starts on this continuation line
            for (const [otherName, otherProp] of classInfo.properties.entries()) {
                if (otherName !== prop.name && otherProp.range.start.line === line) {
                    return null
                }
            }
            continue
        }

        if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
            // Unclosed delimiters without explicit `...` continuation (e.g. multiline array literal)
            line += 1
            col = 0
            continue
        }

        break
    }

    if (line >= enclosingBlock.end.line || parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
        return null
    }

    // If sawTerminator was false, still make sure we reached valid end of `line`
    void sawTerminator
    const endLineText = getLineText(sourceIndex, line)
    return Range.create(
        Position.create(startLine, prop.range.start.character),
        Position.create(line, endLineText.length)
    )
}

function sortAndValidateNonOverlappingEdits (sourceIndex: SourceIndex, edits: TextEdit[]): TextEdit[] | null {
    const withOffsets = edits.map(edit => ({
        edit,
        startOffset: sourceIndex.positionToOffset(edit.range.start),
        endOffset: sourceIndex.positionToOffset(edit.range.end)
    }))
    withOffsets.sort((a, b) => {
        if (b.startOffset !== a.startOffset) {
            return b.startOffset - a.startOffset
        }
        return b.endOffset - a.endOffset
    })
    for (let i = 0; i < withOffsets.length - 1; i++) {
        // Since sorted descending, withOffsets[i] is AFTER withOffsets[i + 1]
        if (withOffsets[i].startOffset < withOffsets[i + 1].endOffset) {
            return null
        }
    }
    return withOffsets.map(w => w.edit)
}

interface ClassFolderInspection {
    readonly ok: boolean
    readonly reason?: string
    readonly emptySubdirUris: readonly string[]
}

/**
 * Verifies that `targetFsPath` is NOT a symbolic link, matches `expectedKind` (`'file'` or `'directory'`),
 * and its resolved `realpath` is strictly contained within at least one active workspace root's `realpath`.
 */
async function validateDeletePathNotSymlinkAndContained (
    targetFsPath: string,
    workspaceRootUris: readonly string[],
    expectedKind: 'file' | 'directory'
): Promise<{ ok: true } | { ok: false, reason: string }> {
    const normalizedTarget = normalizeFileSystemPath(targetFsPath)
    let lstat
    try {
        lstat = await fs.lstat(normalizedTarget)
    } catch (err: unknown) {
        return { ok: false, reason: `Cannot inspect deletion target "${normalizedTarget}": ${String(err)}` }
    }
    if (lstat.isSymbolicLink()) {
        return { ok: false, reason: `Cannot safely delete symbolic link "${normalizedTarget}".` }
    }
    if (expectedKind === 'directory' && !lstat.isDirectory()) {
        return { ok: false, reason: `Expected directory at "${normalizedTarget}", found non-directory.` }
    }
    if (expectedKind === 'file' && !lstat.isFile()) {
        return { ok: false, reason: `Expected regular file at "${normalizedTarget}", found non-file.` }
    }

    let realTarget: string
    try {
        realTarget = normalizeFileSystemPath(await fs.realpath(normalizedTarget))
    } catch (err: unknown) {
        return { ok: false, reason: `Cannot resolve real path for "${normalizedTarget}": ${String(err)}` }
    }
    const realTargetUri = toCanonicalFileUri(realTarget)
    const realTargetKey = canonicalFileKey(realTargetUri)

    if (workspaceRootUris.length === 0) {
        return { ok: false, reason: 'No active workspace roots are available to validate deletion containment.' }
    }

    let contained = false
    for (const rootUri of workspaceRootUris) {
        const rootFsPath = tryGetNormalizedFsPath(rootUri)
        if (rootFsPath == null) {
            continue
        }
        let realRoot: string
        try {
            realRoot = normalizeFileSystemPath(await fs.realpath(rootFsPath))
        } catch {
            continue
        }
        const realRootUri = toCanonicalFileUri(realRoot)
        if (canonicalFileKey(realRootUri) === realTargetKey) {
            return { ok: false, reason: `Refusing to delete workspace root "${normalizedTarget}".` }
        }
        if (isPathWithinFolder(realTargetUri, realRootUri)) {
            contained = true
            break
        }
    }

    if (!contained) {
        return { ok: false, reason: `Deletion target "${normalizedTarget}" resolves outside configured workspace roots.` }
    }

    return { ok: true }
}

/**
 * Recursively enumerates all files and subdirectories inside an `@Class` folder.
 * Rejects symbolic-link or non-directory `@Class` roots, verifies realpath containment inside
 * configured workspace roots, refuses if ANY file other than `Class.m` exists anywhere inside
 * `@Class/` (including `@Class/private/` or non-`.m` files) or if any symlink/unreadable dir
 * is found, and returns empty subdirectories in deepest-first (child-before-parent) order.
 */
async function inspectClassFolderForDeletion (
    classFolderFsPath: string,
    classdefFsPath: string,
    workspaceRootUris: readonly string[]
): Promise<ClassFolderInspection> {
    const normalizedRoot = normalizeFileSystemPath(classFolderFsPath)
    const normalizedClassdef = normalizeFileSystemPath(classdefFsPath)
    const rootCheck = await validateDeletePathNotSymlinkAndContained(normalizedRoot, workspaceRootUris, 'directory')
    if (!rootCheck.ok) {
        return { ok: false, reason: rootCheck.reason, emptySubdirUris: [] }
    }
    const classdefCheck = await validateDeletePathNotSymlinkAndContained(normalizedClassdef, workspaceRootUris, 'file')
    if (!classdefCheck.ok) {
        return { ok: false, reason: classdefCheck.reason, emptySubdirUris: [] }
    }
    const compareKey = (p: string): string => process.platform === 'win32' ? p.toLowerCase() : p
    const classdefKey = compareKey(normalizedClassdef)

    const emptyDirs: Array<{ fsPath: string, depth: number }> = []
    let entryCount = 0

    const walk = async (dirFsPath: string, depth: number): Promise<string | null> => {
        let entries
        try {
            entries = await fs.readdir(dirFsPath, { withFileTypes: true })
        } catch (err) {
            return `Failed to enumerate @Class folder "${dirFsPath}": ${String(err)}`
        }

        for (const entry of entries) {
            entryCount += 1
            if (entryCount > MAX_CLASS_FOLDER_ENTRIES) {
                return `@Class folder "${normalizedRoot}" contains too many entries to verify safely.`
            }
            if (entry.isSymbolicLink()) {
                return `@Class folder "${normalizedRoot}" contains a symbolic link "${entry.name}" and cannot be safely deleted.`
            }
            const childPath = joinNormalizedPath(dirFsPath, entry.name)
            if (entry.isDirectory()) {
                const subErr = await walk(childPath, depth + 1)
                if (subErr != null) {
                    return subErr
                }
                emptyDirs.push({ fsPath: childPath, depth: depth + 1 })
            } else if (entry.isFile()) {
                if (compareKey(normalizeFileSystemPath(childPath)) !== classdefKey) {
                    return `Cannot delete @Class folder "${path.basename(normalizedRoot)}" because it still contains "${path.relative(normalizedRoot, childPath)}".`
                }
            } else {
                return `@Class folder "${normalizedRoot}" contains non-regular entry "${entry.name}" and cannot be safely deleted.`
            }
        }
        return null
    }

    const err = await walk(normalizedRoot, 0)
    if (err != null) {
        return { ok: false, reason: err, emptySubdirUris: [] }
    }

    // Deepest-first order so child directories are always deleted before parent directories
    emptyDirs.sort((a, b) => {
        if (b.depth !== a.depth) {
            return b.depth - a.depth
        }
        return a.fsPath.localeCompare(b.fsPath)
    })

    return {
        ok: true,
        emptySubdirUris: emptyDirs.map(d => toCanonicalFileUri(d.fsPath))
    }
}

function getFunctionScopeUri (fnScope: MatlabFunctionScopeInfo): string {
    let parent = fnScope.parentScope
    while ('parentScope' in parent) {
        parent = parent.parentScope
    }
    return toCanonicalFileUri(parent.codeInfo.uri)
}

function findEnclosingFunctionScopeByDeclLocation (
    codeInfo: MatlabCodeInfo,
    declLoc: Location
): MatlabFunctionScopeInfo | null {
    const targetLine = declLoc.range.start.line
    const targetChar = declLoc.range.start.character

    const searchFn = (fn: MatlabFunctionInfo): MatlabFunctionScopeInfo | null => {
        const s = fn.functionScopeInfo
        if (s == null) {
            return null
        }
        if (
            s.declarationNameId.range.start.line === targetLine &&
            s.declarationNameId.range.start.character === targetChar
        ) {
            return s
        }
        for (const nested of s.functionScopes.values()) {
            const found = searchFn(nested)
            if (found != null) {
                return found
            }
        }
        return null
    }

    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        const found = searchFn(fn)
        if (found != null) {
            return found
        }
    }

    const classScope = codeInfo.globalScopeInfo.classScope
    if (classScope != null) {
        for (const method of classScope.functionScopes.values()) {
            const found = searchFn(method)
            if (found != null) {
                return found
            }
        }
    }

    return null
}

function findPropertyAccessors (
    classInfo: MatlabClassInfo,
    propName: string
): MatlabFunctionInfo[] {
    const accessors: MatlabFunctionInfo[] = []
    for (const prefix of ['get.', 'set.']) {
        const acc = classInfo.functionScopes.get(`${prefix}${propName}`)
        if (acc != null) {
            accessors.push(acc)
        }
    }
    return accessors
}

export interface SafeDeleteProviderDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly indexer: Indexer
    readonly documentIndexer: DocumentIndexer
    readonly pathResolver: PathResolver
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathSynchronizer: PathSynchronizer
    readonly mutationPlanManager: MutationPlanManager
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly renameEnvProvider?: RenameEnvironmentProvider
    readonly workspaceIndexTimeoutMs?: number
}

/**
 * Plans provably sound MATLAB symbol deletions (`matlab/safeDelete`), enforcing:
 * - Reference completeness (Passes 1-5 + inherited/receiver static method checks),
 * - Shared `MatlabContractGuards` (unit tests, accessors, constructors, special methods, OOP contracts),
 * - Layout & orphan-integrity rules (sole primary fn, single-file classdef, `@Class` folder
 *   with empty-subdir child-before-parent deletion, external `@Class/method.m` prototype cleanup,
 *   strictly-private property + atomic `get.`/`set.` accessor removal), and
 * - Server-side immutable `MutationPlanToken` registration for close-and-settle freshness sealing.
 */
export default class SafeDeleteProvider {
    constructor (private readonly deps: SafeDeleteProviderDependencies) {}

    async handleSafeDeleteRequest (
        params: SafeDeleteParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SafeDeleteResult> {
        if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
            return refuse('unsupported', 'MATLAB connection is required for safe delete.')
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return refuse('unsupported', 'MATLAB.indexWorkspace must be enabled for safe delete.')
        }

        if (
            !ClientCapabilitiesManager.hasWorkspaceEditDocumentChanges() ||
            !ClientCapabilitiesManager.hasWorkspaceEditResourceOperation('delete')
        ) {
            return refuse(
                'unsupported',
                'Client does not advertise workspace.workspaceEdit.documentChanges and resourceOperations: ["delete"].'
            )
        }

        const openDoc = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (openDoc == null) {
            throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${params.textDocument.uri}`)
        }
        const canonicalUri = toCanonicalFileUri(openDoc.uri)

        const renameEnvInfo = await this.deps.renameEnvProvider?.getEnvironmentInfo()
        if (renameEnvInfo == null) {
            return refuse(
                'partial',
                'Could not determine MATLAB release information from MVM; cannot verify release-aware import precedence for safe delete.'
            )
        }

        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
        const snapshotDeps: WorkspaceAnalysisSnapshotDependencies = {
            workspaceIndexer: this.deps.workspaceIndexer,
            pathSynchronizer: this.deps.pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager
        }

        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            // 1. Flush open docs & ensure workspace indexing settled completely
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

            let wsState: WorkspaceIndexState
            try {
                wsState = await this.deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                return refuse('partial', `Workspace indexing failed: ${msg}`)
            }

            if (wsState.state === 'idle') {
                return refuse('unsupported', 'Workspace indexing is idle; safe delete requires an indexed workspace.')
            }
            if (wsState.state === 'failed') {
                return refuse('partial', wsState.error ?? 'Workspace indexing failed.')
            }
            if (wsState.state !== 'complete') {
                return refuse(
                    'partial',
                    wsState.error ?? 'Workspace indexing is partial (some files failed or were skipped).',
                    {
                        failedFiles: wsState.failedFiles,
                        skippedFiles: wsState.skippedFiles
                    }
                )
            }

            // 2. Run full cross-file reference soundness engine (includeDeclaration = false, includeContentHashes = true)
            const refDeps: CrossFileReferencesDependencies = {
                fileInfoIndex: this.deps.fileInfoIndex,
                documentManager,
                documentIndexer: this.deps.documentIndexer,
                workspaceIndexer: this.deps.workspaceIndexer,
                pathSynchronizer: this.deps.pathSynchronizer,
                pathResolver: this.deps.pathResolver,
                indexer: this.deps.indexer,
                requestType: RequestType.References,
                externalMetadataProvider: this.deps.externalMetadataProvider,
                workspaceIndexTimeoutMs: timeoutMs,
                inheritNestedImports: renameEnvInfo.isR2019bOrLater
            }

            const detailed = await findCrossFileReferencesDetailed(
                canonicalUri,
                params.position,
                false,
                refDeps,
                { includeContentHashes: true }
            )

            const { target, result: refResult, snapshot } = detailed

            if (target.kind === 'none') {
                return refuse('unsupported', 'No deletable MATLAB symbol found at the specified position.')
            }

            if (target.kind === 'unsupported') {
                return refuse('unsupported', target.reason)
            }

            // Refuse local/persistent variables explicitly (supported for rename in Wave 6, not safe_delete_symbol)
            if (
                target.kind === 'local_file' &&
                target.localSubtype !== 'local_function' &&
                target.localSubtype !== 'nested_function'
            ) {
                return refuse(
                    'unsupported',
                    `Deleting ${target.localSubtype} variables is not supported by safe_delete_symbol.`
                )
            }

            if (refResult.status !== 'complete') {
                return refuse(
                    refResult.status,
                    refResult.reason ?? `Reference analysis returned status "${refResult.status}".`,
                    {
                        failedFiles: refResult.failedFiles,
                        skippedFiles: refResult.skippedFiles,
                        unresolvedCandidates: refResult.unresolvedCandidates
                    }
                )
            }

            if (snapshot == null) {
                return refuse('partial', 'Analysis snapshot was not captured for safe delete planning.')
            }

            // 3. Build ClassHierarchyIndex for class-related targets if not already built on this snapshot
            let hierarchy: ClassHierarchyIndex | undefined = detailed.hierarchy
            const isClassRelated =
                target.kind === 'class' ||
                target.kind === 'static_method' ||
                target.kind === 'private_static_method' ||
                target.kind === 'local_class'

            if (isClassRelated && hierarchy == null) {
                const candidateKeys = new Set<string>(detailed.effectiveEligibleKeys ?? wsState.eligibleFileKeys)
                for (const doc of documentManager.all()) {
                    if (FileNameUtils.isMFile(doc.uri)) {
                        candidateKeys.add(canonicalFileKey(doc.uri))
                    }
                }
                hierarchy = await buildClassHierarchyIndex(
                    {
                        fileInfoIndex: this.deps.fileInfoIndex,
                        documentManager,
                        pathResolver: this.deps.pathResolver,
                        externalMetadataProvider: this.deps.externalMetadataProvider
                    },
                    snapshot,
                    candidateKeys
                )
                if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                    continue
                }
            }

            // 4. Evaluate shared MatlabContractGuards (constructors, tests, accessors, special methods, OOP contracts)
            const guard = evaluateMatlabContractGuards({
                operation: 'delete',
                target,
                targetUri: canonicalUri,
                fileInfoIndex: this.deps.fileInfoIndex,
                documentManager,
                hierarchy
            })
            if (guard.blocked) {
                return refuse(
                    guard.status ?? 'unsupported',
                    guard.reason ?? 'Symbol is protected by a MATLAB implicit contract.'
                )
            }

            // 5. Check blocking references (handling co-deleted `get.<Prop>` / `set.<Prop>` self-references
            //    for strictly-private inline properties!)
            let blockingRefs: Location[] = refResult.locations
            let coDeletedPropertyAccessors: MatlabFunctionInfo[] = []
            if (target.kind === 'local_class' && target.memberKind === 'property') {
                const classEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
                const classInfo = classEntry?.status === 'ok' ? classEntry.codeInfo?.globalScopeInfo.classScope : undefined
                if (classEntry != null && classInfo != null) {
                    coDeletedPropertyAccessors = findPropertyAccessors(classInfo, target.memberName)
                    if (coDeletedPropertyAccessors.length > 0 && blockingRefs.length > 0) {
                        const classDefKey = canonicalFileKey(classEntry.uri)
                        blockingRefs = blockingRefs.filter(loc => {
                            if (canonicalFileKey(loc.uri) !== classDefKey) {
                                return true
                            }
                            return !coDeletedPropertyAccessors.some(acc =>
                                acc.functionScopeInfo != null &&
                                canonicalFileKey(getFunctionScopeUri(acc.functionScopeInfo)) === classDefKey &&
                                rangeContains(acc.functionScopeInfo.range, loc.range)
                            )
                        })
                    }
                }
            }

            if (blockingRefs.length > 0) {
                return refuse(
                    'unsupported',
                    `Cannot safely delete symbol because ${blockingRefs.length} active reference(s) remain.`,
                    { blockingReferences: blockingRefs }
                )
            }

            // 6. Build layout-verified, orphan-checked WorkspaceEdit (`documentChanges`)
            const editOutcome = await this.buildDeleteWorkspaceEdit(
                target,
                canonicalUri,
                documentManager,
                coDeletedPropertyAccessors,
                hierarchy
            )
            if (!editOutcome.ok) {
                return refuse(editOutcome.status, editOutcome.reason)
            }

            // 7. Re-validate snapshot before registering server-side mutation plan
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }

            const planToken = await this.deps.mutationPlanManager.createPlan({
                operation: 'safe_delete',
                targetKey: `${canonicalUri}:${params.position.line}:${params.position.character}`,
                operationParams: JSON.stringify({ targetKind: target.kind }),
                workspaceEdit: editOutcome.workspaceEdit,
                snapshot,
                eligibleWorkspaceKeys: wsState.eligibleFileKeys,
                openedForPlanningUris: [canonicalUri],
                expectedClassFolderTrees: editOutcome.expectedClassFolderTrees
            })
            if (planToken == null) {
                return refuse(
                    'partial',
                    'Could not bind raw-byte content hashes for all scanned/touched files in the safe-delete plan.'
                )
            }

            // Final check: snapshot did not drift during createPlan disk reads
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }

            return {
                canDelete: true,
                status: 'complete',
                workspaceEdit: editOutcome.workspaceEdit,
                planToken,
                summary: editOutcome.summary
            }
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Workspace or document state changed repeatedly during safe delete planning.'
        )
    }

    private async buildDeleteWorkspaceEdit (
        target: TargetDescriptor,
        canonicalTargetUri: string,
        documentManager: TextDocuments<TextDocument>,
        coDeletedPropertyAccessors: readonly MatlabFunctionInfo[],
        hierarchy?: ClassHierarchyIndex
    ): Promise<
        | {
            readonly ok: true
            readonly workspaceEdit: WorkspaceEdit
            readonly summary: string
            readonly expectedClassFolderTrees?: readonly ExpectedClassFolderTree[]
        }
        | { readonly ok: false, readonly status: SafeDeleteStatus, readonly reason: string }
        > {
        const workspaceRootUris = this.deps.workspaceIndexer.getWorkspaceFolderUris().map(u => toCanonicalFileUri(u))

        // ---- Case 1: Sole primary function (`public_function`) ----
        if (target.kind === 'public_function') {
            const defUri = toCanonicalFileUri(target.defUri)
            if (isInPrivateFolder(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Deleting private/ folder functions is not supported.' }
            }
            const entry = this.deps.fileInfoIndex.getEntry(defUri)
            const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
            if (entry == null || codeInfo == null) {
                return { ok: false, status: 'partial', reason: `Primary function file is not indexed: ${defUri}` }
            }
            if (codeInfo.globalScopeInfo.classScope != null || codeInfo.associatedClassInfo != null) {
                return { ok: false, status: 'unsupported', reason: 'Target file is a class or @Class member, not a standalone primary function.' }
            }
            const parentFolder = getParentFolderName(defUri)
            if (parentFolder?.startsWith('@') === true) {
                return { ok: false, status: 'unsupported', reason: 'Target file resides inside an @Class folder.' }
            }
            const fileBase = getFileBasenameWithoutExt(defUri)
            if (fileBase == null || fileBase !== target.name) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Function name "${target.name}" does not match physical file basename "${fileBase ?? '<unknown>'}".`
                }
            }
            if (codeInfo.globalScopeInfo.functionScopes.size > 1) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Cannot delete primary function "${target.qualifiedName}" because the file also defines ${codeInfo.globalScopeInfo.functionScopes.size - 1} local helper function(s).`
                }
            }
            const defFsPath = tryGetNormalizedFsPath(defUri)
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const pathCheck = await validateDeletePathNotSymlinkAndContained(defFsPath, workspaceRootUris, 'file')
            if (!pathCheck.ok) {
                return { ok: false, status: 'unsupported', reason: pathCheck.reason }
            }
            const deleteOp: DeleteFile = {
                kind: 'delete',
                uri: defUri,
                options: { recursive: false, ignoreIfNotExists: false }
            }
            return {
                ok: true,
                workspaceEdit: { documentChanges: [deleteOp] },
                summary: `Delete unreferenced function file ${path.basename(defFsPath)}`
            }
        }

        // ---- Case 2: Whole class (`class`, single-file classdef OR `@Class/Class.m`) ----
        if (target.kind === 'class') {
            const defUri = toCanonicalFileUri(target.defUri)
            if (isInPrivateFolder(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Deleting classes inside private/ folders is not supported.' }
            }
            const entry = this.deps.fileInfoIndex.getEntry(defUri)
            const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
            const classInfo = codeInfo?.globalScopeInfo.classScope
            const classdefInfo = classInfo?.classdefInfo
            if (entry == null || codeInfo == null || classInfo == null) {
                return { ok: false, status: 'partial', reason: `Class definition file is not indexed: ${defUri}` }
            }
            if (classdefInfo == null) {
                return { ok: false, status: 'unsupported', reason: 'Legacy non-classdef @Class folders are not supported for safe delete.' }
            }
            const fileBase = getFileBasenameWithoutExt(defUri)
            if (fileBase == null || fileBase !== target.name) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Class name "${target.name}" does not match physical file basename "${fileBase ?? '<unknown>'}".`
                }
            }
            if (codeInfo.globalScopeInfo.functionScopes.size > 0) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Cannot delete class "${target.qualifiedName}" because the file also contains ${codeInfo.globalScopeInfo.functionScopes.size} trailing local function(s) outside classdef.`
                }
            }

            const parentFolder = getParentFolderName(defUri)
            const isClassFolder = codeInfo.classDefFolder != null || parentFolder?.startsWith('@') === true
            if (!isClassFolder) {
                const defFsPath = tryGetNormalizedFsPath(defUri)
                if (defFsPath == null) {
                    return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
                }
                const pathCheck = await validateDeletePathNotSymlinkAndContained(defFsPath, workspaceRootUris, 'file')
                if (!pathCheck.ok) {
                    return { ok: false, status: 'unsupported', reason: pathCheck.reason }
                }
                const deleteOp: DeleteFile = {
                    kind: 'delete',
                    uri: defUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                }
                return {
                    ok: true,
                    workspaceEdit: { documentChanges: [deleteOp] },
                    summary: `Delete unreferenced class file ${path.basename(defFsPath)}`
                }
            }

            // `@Class/Class.m`: validate `@Class` folder name matches class name & inspect contents recursively
            if (parentFolder !== `@${target.name}`) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Class name "${target.name}" does not match enclosing @Class folder "${parentFolder ?? '<unknown>'}".`
                }
            }
            const defFsPath = tryGetNormalizedFsPath(defUri)
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const classFolderFsPath = path.dirname(defFsPath)
            const folderInspection = await inspectClassFolderForDeletion(classFolderFsPath, defFsPath, workspaceRootUris)
            if (!folderInspection.ok) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: folderInspection.reason ?? `Cannot safely delete @Class folder "@${target.name}".`
                }
            }

            const classFolderUri = toCanonicalFileUri(classFolderFsPath)
            // Emit DeleteFile ops in strict child-before-parent order:
            // 1. `@Class/Class.m`
            // 2. Empty subdirectories deepest-first (e.g., empty `@Class/private/`)
            // 3. `@Class/` folder itself
            const documentChanges: DeleteFile[] = [
                {
                    kind: 'delete',
                    uri: defUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                },
                ...folderInspection.emptySubdirUris.map((subdirUri): DeleteFile => ({
                    kind: 'delete',
                    uri: subdirUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                })),
                {
                    kind: 'delete',
                    uri: classFolderUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                }
            ]
            return {
                ok: true,
                workspaceEdit: { documentChanges },
                summary: `Delete unreferenced class folder @${target.name}`,
                expectedClassFolderTrees: [{
                    rootFsPath: normalizeFileSystemPath(classFolderFsPath),
                    rootUri: classFolderUri,
                    allowedFileFsPath: normalizeFileSystemPath(defFsPath),
                    expectedEmptySubdirUris: folderInspection.emptySubdirUris
                }]
            }
        }

        // ---- Case 3: Local or nested function (`local_file`) ----
        if (target.kind === 'local_file') {
            if (target.localSubtype !== 'local_function' && target.localSubtype !== 'nested_function') {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Deleting ${target.localSubtype} symbols is not supported.`
                }
            }
            const entry = this.deps.fileInfoIndex.getEntry(canonicalTargetUri)
            const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
            const sourceIndex = getSourceIndexForEntry(entry, documentManager)
            if (entry == null || codeInfo == null || sourceIndex == null) {
                return { ok: false, status: 'partial', reason: `Target file source is unavailable: ${canonicalTargetUri}` }
            }
            const declLoc = target.localDeclarations[0]
            if (declLoc == null) {
                return { ok: false, status: 'unsupported', reason: 'Could not determine declaration location for local function.' }
            }
            const fnScope = findEnclosingFunctionScopeByDeclLocation(codeInfo, declLoc)
            if (fnScope == null) {
                return { ok: false, status: 'unsupported', reason: 'Could not locate AST scope for local/nested function.' }
            }
            const edit = computeSafeFullLinesDeletionEdit(sourceIndex, fnScope.range)
            if (edit == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Function "${target.symbolName ?? fnScope.declarationNameId.name}" shares a line with other code and cannot be safely deleted.`
                }
            }
            const openDoc = findOpenDocumentByUri(documentManager, canonicalTargetUri)
            const docEdit: TextDocumentEdit = {
                textDocument: {
                    uri: canonicalTargetUri,
                    version: openDoc?.version ?? null
                },
                edits: [edit]
            }
            return {
                ok: true,
                workspaceEdit: { documentChanges: [docEdit] },
                summary: `Delete unreferenced ${target.localSubtype === 'nested_function' ? 'nested' : 'local'} function ${fnScope.declarationNameId.name}`
            }
        }

        // ---- Case 4: Strictly-private inline property (`local_class` property) ----
        if (target.kind === 'local_class' && target.memberKind === 'property') {
            const classEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
            const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
            const classInfo = classCodeInfo?.globalScopeInfo.classScope
            const classdefInfo = classInfo?.classdefInfo
            const sourceIndex = getSourceIndexForEntry(classEntry, documentManager)
            if (classEntry == null || classCodeInfo == null || classInfo == null || classdefInfo == null || sourceIndex == null) {
                return { ok: false, status: 'partial', reason: 'Owning classdef source is unavailable.' }
            }

            const prop = classInfo.properties.get(target.memberName)
            if (prop == null) {
                return { ok: false, status: 'unsupported', reason: `Property "${target.memberName}" was not found on classdef.` }
            }
            const propAttrs = classifyPropertyAttributes(sourceIndex, classdefInfo, prop)
            if (propAttrs.isStrictlyPrivateAccess !== true || propAttrs.isConstant !== false || propAttrs.isAbstract !== false) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: 'Only strictly private, non-Constant, non-Abstract inline properties can be safely deleted.'
                }
            }

            const propRange = computeSafePropertyDeclarationRange(sourceIndex, classInfo, classdefInfo, prop)
            if (propRange == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Property "${target.memberName}" is declared on a multi-property or ambiguous line and cannot be safely deleted.`
                }
            }
            const propEdit = computeSafeFullLinesDeletionEdit(sourceIndex, propRange, true)
            if (propEdit == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Property "${target.memberName}" shares a line with other code and cannot be safely deleted.`
                }
            }

            const classDefUri = toCanonicalFileUri(classEntry.uri)
            const edits: TextEdit[] = [propEdit]
            for (const accessor of coDeletedPropertyAccessors) {
                const accName = accessor.functionScopeInfo?.declarationNameId.name ??
                    accessor.prototypeDeclaration?.declarationNameId.name ??
                    '<accessor>'
                if (
                    accessor.functionScopeInfo == null ||
                    canonicalFileKey(getFunctionScopeUri(accessor.functionScopeInfo)) !== canonicalFileKey(classDefUri)
                ) {
                    return {
                        ok: false,
                        status: 'unsupported',
                        reason: `Accessor "${accName}" for property "${target.memberName}" does not have an exact inline declaration range.`
                    }
                }
                const accEdit = computeSafeFullLinesDeletionEdit(sourceIndex, accessor.functionScopeInfo.range)
                if (accEdit == null) {
                    return {
                        ok: false,
                        status: 'unsupported',
                        reason: `Accessor "${accName}" shares a line with other code and cannot be safely deleted atomically.`
                    }
                }
                edits.push(accEdit)
            }

            const orderedEdits = sortAndValidateNonOverlappingEdits(sourceIndex, edits)
            if (orderedEdits == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Overlapping edit ranges detected when removing property "${target.memberName}" and its accessors.`
                }
            }

            const openDoc = findOpenDocumentByUri(documentManager, classDefUri)
            const docEdit: TextDocumentEdit = {
                textDocument: {
                    uri: classDefUri,
                    version: openDoc?.version ?? null
                },
                edits: orderedEdits
            }
            const accSuffix = coDeletedPropertyAccessors.length > 0
                ? ` and ${coDeletedPropertyAccessors.length} accessor(s)`
                : ''
            return {
                ok: true,
                workspaceEdit: { documentChanges: [docEdit] },
                summary: `Delete unreferenced private property ${target.memberName}${accSuffix}`
            }
        }

        // ---- Case 5: Supported class method (`static_method`, `private_static_method`, or strictly-private `local_class` method) ----
        if (
            target.kind === 'static_method' ||
            target.kind === 'private_static_method' ||
            (target.kind === 'local_class' && target.memberKind === 'method')
        ) {
            const classEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
            const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
            const classInfo = classCodeInfo?.globalScopeInfo.classScope
            const classdefInfo = classInfo?.classdefInfo
            if (classEntry == null || classCodeInfo == null || classInfo == null || classdefInfo == null) {
                return { ok: false, status: 'partial', reason: 'Owning classdef file is not indexed.' }
            }

            const classDefUri = toCanonicalFileUri(classEntry.uri)
            const className = classdefInfo.declarationNameId.name
            const methodInfo = classInfo.functionScopes.get(target.memberName)
            if (methodInfo == null || methodInfo.functionScopeInfo == null) {
                return { ok: false, status: 'unsupported', reason: `Method "${target.memberName}" implementation was not found on class "${className}".` }
            }

            const methodUri = getFunctionScopeUri(methodInfo.functionScopeInfo)
            if (methodUri.length === 0) {
                return { ok: false, status: 'partial', reason: `Could not resolve defining file URI for method "${target.memberName}".` }
            }
            const isExternalMethodFile = canonicalFileKey(methodUri) !== canonicalFileKey(classDefUri)

            if (!isExternalMethodFile) {
                // Inline class method
                const sourceIndex = getSourceIndexForEntry(classEntry, documentManager)
                if (sourceIndex == null) {
                    return { ok: false, status: 'partial', reason: `Inline method "${target.memberName}" source is unavailable.` }
                }
                const edit = computeSafeFullLinesDeletionEdit(sourceIndex, methodInfo.functionScopeInfo.range)
                if (edit == null) {
                    return {
                        ok: false,
                        status: 'unsupported',
                        reason: `Method "${target.memberName}" shares a line with other code and cannot be safely deleted.`
                    }
                }
                const openDoc = findOpenDocumentByUri(documentManager, classDefUri)
                const docEdit: TextDocumentEdit = {
                    textDocument: {
                        uri: classDefUri,
                        version: openDoc?.version ?? null
                    },
                    edits: [edit]
                }
                return {
                    ok: true,
                    workspaceEdit: { documentChanges: [docEdit] },
                    summary: `Delete unreferenced method ${className}.${target.memberName}`
                }
            }

            // External `@Class/method.m`:
            // External `@Class/method.m` without a prototype in `Class.m` is ALWAYS
            // default-public non-static in MATLAB — it can NEVER be Static or strictly-private!
            if (methodInfo.prototypeDeclaration == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External @Class method "${target.memberName}" has no prototype declaration in ${className}.m (default-public instance method).`
                }
            }

            // Require authoritative Static === true for static external methods (or strictly-private Access === true for local_class)
            const classNode = hierarchy?.getWorkspaceClass(target.canonicalClassDefKey)
            if (classNode == null) {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `Could not verify authoritative method attributes for external method "${className}.${target.memberName}".`
                }
            }
            const methodAttrs = getWorkspaceMethodAttributes(classNode, methodInfo)
            if (methodAttrs.isStatic === 'unknown' || methodAttrs.isStrictlyPrivateAccess === 'unknown') {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `External @Class method "${className}.${target.memberName}" has undetermined Static/Access attributes.`
                }
            }
            if (
                (target.kind === 'static_method' || target.kind === 'private_static_method') &&
                !methodAttrs.isStatic
            ) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External @Class method "${className}.${target.memberName}" is not authoritatively Static.`
                }
            }
            if (target.kind === 'local_class' && !methodAttrs.isStrictlyPrivateAccess) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External @Class method "${className}.${target.memberName}" is not strictly private.`
                }
            }

            const methodFsPath = tryGetNormalizedFsPath(methodUri)
            if (methodFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${methodUri}` }
            }
            const methodPathCheck = await validateDeletePathNotSymlinkAndContained(methodFsPath, workspaceRootUris, 'file')
            if (!methodPathCheck.ok) {
                return { ok: false, status: 'unsupported', reason: methodPathCheck.reason }
            }

            const methodFileBase = getFileBasenameWithoutExt(methodUri)
            if (methodFileBase == null || methodFileBase !== target.memberName) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External method name "${target.memberName}" does not match file basename "${methodFileBase ?? '<unknown>'}".`
                }
            }

            const methodEntry = this.deps.fileInfoIndex.getEntry(methodUri)
            const methodCodeInfo = methodEntry?.status === 'ok' ? methodEntry.codeInfo : undefined
            if (methodEntry == null || methodCodeInfo == null) {
                return { ok: false, status: 'partial', reason: `External method file is not indexed: ${methodUri}` }
            }
            if (methodCodeInfo.globalScopeInfo.functionScopes.size > 1) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Cannot delete external method file "${path.basename(tryGetNormalizedFsPath(methodUri) ?? methodUri)}" because it also defines ${methodCodeInfo.globalScopeInfo.functionScopes.size - 1} local helper function(s).`
                }
            }

            const documentChanges: Array<TextDocumentEdit | DeleteFile> = []

            // Remove prototype declaration in `@Class/Class.m`
            const classSourceIndex = getSourceIndexForEntry(classEntry, documentManager)
            if (classSourceIndex == null) {
                return { ok: false, status: 'partial', reason: `Classdef source is unavailable for prototype removal: ${classDefUri}` }
            }
            const protoEdit = computeSafeFullLinesDeletionEdit(
                classSourceIndex,
                methodInfo.prototypeDeclaration.range,
                true
            )
            if (protoEdit == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Prototype declaration for "${target.memberName}" in ${className}.m shares a line with other code and cannot be safely removed.`
                }
            }
            const openClassDoc = findOpenDocumentByUri(documentManager, classDefUri)
            documentChanges.push({
                textDocument: {
                    uri: classDefUri,
                    version: openClassDoc?.version ?? null
                },
                edits: [protoEdit]
            })

            documentChanges.push({
                kind: 'delete',
                uri: methodUri,
                options: { recursive: false, ignoreIfNotExists: false }
            })

            return {
                ok: true,
                workspaceEdit: { documentChanges },
                summary: `Delete unreferenced external method ${className}.${target.memberName} and its prototype`
            }
        }

        return {
            ok: false,
            status: 'unsupported',
            reason: `Target kind "${target.kind}" is not supported for safe delete.`
        }
    }
}
