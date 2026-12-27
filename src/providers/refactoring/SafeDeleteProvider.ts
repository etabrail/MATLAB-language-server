// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import {
    DeleteFile,
    Location,
    Position,
    Range,
    TextDocumentEdit,
    TextDocuments,
    TextEdit,
    WorkspaceEdit
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    ScopedNamedRange
} from '../../indexing/FileInfoIndex'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import { ClassHierarchyIndex } from '../../indexing/ClassHierarchyIndex'
import { partialReferenceReason } from '../../indexing/CrossFileReferenceEngine'
import { TargetDescriptor } from '../../indexing/ReferenceTarget'
import { KeyedRecordedReferenceOccurrence } from '../../indexing/ReferenceOccurrences'
import {
    findOpenDocumentByUri,
    findPropertyAccessors,
    getBlockCommentMarkerOnLine,
    getScopeUri,
    skipBlockCommentFromLineStart,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { evaluateMatlabContractGuards } from '../../refactoring/MatlabContractGuards'
import { captureDirectoryTree } from '../../refactoring/MutationDirectoryTree'
import type { DirectoryTree } from '../../refactoring/MutationDirectoryTree'
import type { ExpectedDirectoryTree } from '../../refactoring/MutationResourceInventory'
import { MutationAnalysis, refuse, SafeDeleteDraft, SafeDeleteRefusal } from '../../refactoring/MutationAnalysis'
import MutationPathPolicy from '../../refactoring/MutationPathPolicy'
import MutationLayoutResolver from '../../refactoring/MutationLayoutResolver'
import {
    canonicalFileKey,
    hasPrivateFolderSegment,
    normalizeFileSystemPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'
import { rangeContains } from '../../utils/RangeUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'

function isTrailingCommentOrWhitespace (segment: string): boolean {
    const trimmed = segment.trimStart()
    return trimmed.length === 0 || trimmed.startsWith('%')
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
    const totalLines = sourceIndex.lineCount
    if (range.start.line < 0 || range.end.line >= totalLines || range.start.line > range.end.line) {
        return null
    }

    const firstLine = sourceIndex.lineText(range.start.line)
    const beforeStart = firstLine.slice(0, range.start.character)
    if (beforeStart.trim().length > 0) {
        return null
    }

    const lastLine = sourceIndex.lineText(range.end.line)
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
            sourceIndex.lineText(endLine + 1).trim().length === 0 &&
            (startLine === 0 || sourceIndex.lineText(startLine - 1).trim().length === 0) &&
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
        if (prevLine > 0 && sourceIndex.lineText(prevLine).trim().length === 0) {
            prevLine -= 1
        }
        const prevLen = sourceIndex.lineText(prevLine).length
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
    const totalLines = sourceIndex.lineCount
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

    const firstLine = sourceIndex.lineText(startLine)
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
    let inContinuation = false

    const hasOtherPropertyOnLine = (targetLine: number): boolean => {
        for (const [otherName, otherProp] of classInfo.properties.entries()) {
            if (otherName !== prop.name && otherProp.range.start.line === targetLine) {
                return true
            }
        }
        return false
    }

    while (line < enclosingBlock.end.line && line < totalLines) {
        const lineStartOffset = sourceIndex.lineStartOffset(line)
        if (col === 0) {
            const blockMarker = getBlockCommentMarkerOnLine(sourceIndex.text, lineStartOffset)
            if (blockMarker?.kind === 'open') {
                const afterBlockOffset = skipBlockCommentFromLineStart(sourceIndex.text, lineStartOffset)
                if (afterBlockOffset >= sourceIndex.text.length && !sourceIndex.text.slice(lineStartOffset).includes('%}')) {
                    return null
                }
                const afterPos = sourceIndex.offsetToPosition(afterBlockOffset)
                const nextLine = afterPos.line > line ? afterPos.line : line + 1
                if (nextLine >= enclosingBlock.end.line) {
                    return null
                }
                if (inContinuation && hasOtherPropertyOnLine(nextLine)) {
                    return null
                }
                line = nextLine
                col = 0
                continue
            }
        }
        const lineText = sourceIndex.lineText(line)
        let continued = false
        let sawCodeOnLine = false
        let i = col
        while (i < lineText.length) {
            const ch = lineText[i]
            if (ch === ' ' || ch === '\t') {
                i += 1
                continue
            }
            if (ch === '%') {
                break
            }
            if (ch === '.' && lineText.slice(i, i + 3) === '...') {
                continued = true
                break
            }
            sawCodeOnLine = true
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
            inContinuation = true
            line += 1
            col = 0
            if (hasOtherPropertyOnLine(line)) {
                return null
            }
            continue
        }

        // Blank lines or `%` comment lines immediately following `...` remain part of the continuation
        if (inContinuation && !sawCodeOnLine) {
            line += 1
            col = 0
            if (hasOtherPropertyOnLine(line)) {
                return null
            }
            continue
        }

        if (sawCodeOnLine) {
            inContinuation = false
        }

        if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
            // Unclosed delimiters without explicit `...` continuation (e.g. multiline array literal)
            line += 1
            col = 0
            continue
        }

        break
    }

    if (inContinuation || line >= enclosingBlock.end.line || parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
        return null
    }

    // If sawTerminator was false, still make sure we reached valid end of `line`
    void sawTerminator
    const endLineText = sourceIndex.lineText(line)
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

type ClassFolderInspection =
    | { readonly ok: true, readonly tree: DirectoryTree }
    | {
        readonly ok: false
        readonly reason: string
        readonly reasonCode?: 'symbolic_link' | 'workspace_root_conflict'
    }

/**
 * Validates an `@Class` folder with the shared bounded mutation-tree traversal.
 * Only `Class.m` may exist anywhere below the folder; all descendants must therefore
 * be empty directories and are later deleted deepest-first.
 */
async function inspectClassFolderForDeletion (
    classFolderFsPath: string,
    classdefFsPath: string,
    pathPolicy: MutationPathPolicy
): Promise<ClassFolderInspection> {
    const normalizedRoot = normalizeFileSystemPath(classFolderFsPath)
    const normalizedClassdef = normalizeFileSystemPath(classdefFsPath)
    const rootCheck = await pathPolicy.checkPath(normalizedRoot, 'directory')
    if (!rootCheck.ok) {
        return { ok: false, reason: rootCheck.reason, reasonCode: rootCheck.reasonCode }
    }
    const classdefCheck = await pathPolicy.checkPath(normalizedClassdef, 'file')
    if (!classdefCheck.ok) {
        return { ok: false, reason: classdefCheck.reason, reasonCode: classdefCheck.reasonCode }
    }

    const captured = await captureDirectoryTree(normalizedRoot)
    if (!captured.ok) {
        if (captured.reason === 'too_many_entries') {
            return { ok: false, reason: `@Class folder "${normalizedRoot}" contains too many entries to verify safely.` }
        }
        if (captured.reason === 'symbolic_link') {
            return {
                ok: false,
                reasonCode: 'symbolic_link',
                reason: `@Class folder "${normalizedRoot}" contains a symbolic link "${captured.entryName ?? captured.fsPath}" and cannot be safely deleted.`
            }
        }
        if (captured.reason === 'non_regular') {
            return {
                ok: false,
                reason: `@Class folder "${normalizedRoot}" contains non-regular entry "${captured.entryName ?? captured.fsPath}" and cannot be safely deleted.`
            }
        }
        return {
            ok: false,
            reason: `Failed to enumerate @Class folder "${captured.fsPath}": ${String(captured.error ?? captured.reason)}`
        }
    }

    const classdefKey = canonicalFileKey(normalizedClassdef)
    const unexpectedFile = captured.tree.files.find(file => file.key !== classdefKey)
    if (unexpectedFile != null) {
        return {
            ok: false,
            reason: `Cannot delete @Class folder "${path.basename(normalizedRoot)}" because it still contains "${path.relative(normalizedRoot, unexpectedFile.fsPath)}".`
        }
    }
    if (captured.tree.files.length === 0) {
        return {
            ok: false,
            reason: `Cannot delete @Class folder "${path.basename(normalizedRoot)}" because expected classdef file "${path.basename(normalizedClassdef)}" was not found inside it.`
        }
    }
    if (captured.tree.files.length > 1) {
        return {
            ok: false,
            reason: `Cannot delete @Class folder "${path.basename(normalizedRoot)}" because it contains multiple entries matching "${path.basename(normalizedClassdef)}".`
        }
    }
    const seenDirectoryKeys = new Set<string>()
    for (const directory of captured.tree.directories) {
        if (seenDirectoryKeys.has(directory.key)) {
            return {
                ok: false,
                reason: `Cannot delete @Class folder "${path.basename(normalizedRoot)}" because it contains subdirectories with colliding canonical paths.`
            }
        }
        seenDirectoryKeys.add(directory.key)
    }
    return { ok: true, tree: captured.tree }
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
            if (method.functionScopeInfo != null && !(method.functionScopeInfo.parentScope instanceof MatlabClassdefInfo)) {
                continue
            }
            const found = searchFn(method)
            if (found != null) {
                return found
            }
        }
    }

    return null
}

interface SafeDeleteProviderDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly workspaceIndexer: WorkspaceIndexer
}

/** Classify blocking sites and construct a deletion only when every required check succeeds. */
export default class SafeDeleteProvider {
    constructor (private readonly deps: SafeDeleteProviderDependencies) {}

    async planSafeDelete (analysis: MutationAnalysis): Promise<SafeDeleteDraft | SafeDeleteRefusal> {
        const { canonicalUri, documentManager, hierarchy, attempt } = analysis
        const { target, occurrences, coverage } = attempt
        // Declarations never block deletion; exclude only self-references inside accessors removed with the selected property.
        let blockingSites: KeyedRecordedReferenceOccurrence[] = [...occurrences.toBlockingOccurrences()]
        let coDeletedPropertyAccessors: MatlabFunctionInfo[] = []
        if (target.kind === 'local_class' && target.memberKind === 'property') {
            const classEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
            const classInfo = classEntry?.status === 'ok' ? classEntry.codeInfo?.globalScopeInfo.classScope : undefined
            if (classEntry != null && classInfo != null) {
                coDeletedPropertyAccessors = findPropertyAccessors(classInfo, target.memberName).map(accessor => accessor.fnInfo)
                if (coDeletedPropertyAccessors.length > 0 && blockingSites.length > 0) {
                    const classDefKey = canonicalFileKey(classEntry.uri)
                    blockingSites = blockingSites.filter(site => {
                        if (site.fileKey !== classDefKey) {
                            return true
                        }
                        return !coDeletedPropertyAccessors.some(acc =>
                            acc.functionScopeInfo != null &&
                            canonicalFileKey(toCanonicalFileUri(getScopeUri(acc.functionScopeInfo))) === classDefKey &&
                            rangeContains(acc.functionScopeInfo.range, site.location.range)
                        )
                    })
                }
            }
        }

        if (target.kind === 'local_file' && target.localSubtype !== 'local_function' && target.localSubtype !== 'nested_function') {
            return {
                ...refuse('unsupported', 'variable_delete', `Deleting ${target.localSubtype} variables is not supported by safe_delete_symbol.`, coverage),
                blockingSites
            }
        }

        if (target.kind === 'test_method') {
            const guard = evaluateMatlabContractGuards({
                operation: 'delete',
                target,
                targetUri: canonicalUri,
                fileInfoIndex: this.deps.fileInfoIndex,
                documentManager,
                hierarchy
            })
            if (guard.blocked) {
                return {
                    ...refuse(guard.status, guard.reasonCode, guard.reason, coverage),
                    blockingSites
                }
            }
        }

        if (coverage.status === 'partial') {
            return { ...refuse('partial', 'references_incomplete', partialReferenceReason(coverage), coverage), blockingSites }
        }

        const guard = evaluateMatlabContractGuards({
            operation: 'delete',
            target,
            targetUri: canonicalUri,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager,
            hierarchy
        })
        if (guard.blocked) {
            return {
                ...refuse(guard.status, guard.reasonCode, guard.reason),
                blockingSites
            }
        }
        if (blockingSites.length > 0) {
            return {
                ...refuse('rejected', 'blocking_references', `Cannot safely delete symbol because ${blockingSites.length} active reference(s) remain.`),
                blockingSites
            }
        }

        const editOutcome = await this.buildDeleteWorkspaceEdit(
            target,
            canonicalUri,
            documentManager,
            hierarchy
        )
        if (!editOutcome.ok) {
            return { ...refuse(editOutcome.status, editOutcome.reasonCode ?? 'unsupported_layout', editOutcome.reason), blockingSites: [] }
        }
        return {
            outcome: 'draft',
            operation: 'safe_delete',
            workspaceEdit: editOutcome.workspaceEdit,
            expectedDirectoryTrees: editOutcome.expectedDirectoryTrees,
            summary: editOutcome.summary
        }
    }

    private async buildDeleteWorkspaceEdit (
        target: TargetDescriptor,
        canonicalTargetUri: string,
        documentManager: TextDocuments<TextDocument>,
        hierarchy?: ClassHierarchyIndex
    ): Promise<
        | {
            readonly ok: true
            readonly workspaceEdit: WorkspaceEdit
            readonly summary: string
            readonly expectedDirectoryTrees?: readonly ExpectedDirectoryTree[]
        }
        | {
            readonly ok: false
            readonly status: 'partial' | 'unsupported'
            readonly reason: string
            readonly reasonCode?: 'symbolic_link' | 'local_helpers' | 'workspace_root_conflict'
        }
        > {
        const pathPolicy = new MutationPathPolicy(this.deps.workspaceIndexer.getWorkspaceFolderUris(), 'delete')
        const layoutResolver = new MutationLayoutResolver(this.deps.fileInfoIndex, documentManager, hierarchy)

        // ---- Case 1: Sole primary function (`public_function`) ----
        if (target.kind === 'public_function') {
            const defUri = toCanonicalFileUri(target.defUri)
            if (hasPrivateFolderSegment(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Deleting private/ folder functions is not supported.' }
            }
            const layout = layoutResolver.resolveStandaloneFunction(target)
            if (!layout.ok) {
                return layout
            }
            const { codeInfo, defFsPath } = layout
            if (codeInfo.globalScopeInfo.functionScopes.size > 1) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reasonCode: 'local_helpers',
                    reason: `Cannot delete primary function "${target.qualifiedName}" because the file also defines ${codeInfo.globalScopeInfo.functionScopes.size - 1} local helper function(s).`
                }
            }
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const pathCheck = await pathPolicy.checkPath(defFsPath, 'file')
            if (!pathCheck.ok) {
                return { ok: false, status: 'unsupported', reason: pathCheck.reason, reasonCode: pathCheck.reasonCode }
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
            if (hasPrivateFolderSegment(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Deleting classes inside private/ folders is not supported.' }
            }
            const layout = layoutResolver.resolveClass(target, 'safe_delete')
            if (!layout.ok) {
                return layout
            }
            const { codeInfo, defFsPath, parentFolder, isClassFolder } = layout
            if (codeInfo.globalScopeInfo.functionScopes.size > 0) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reasonCode: 'local_helpers',
                    reason: `Cannot delete class "${target.qualifiedName}" because the file also contains ${codeInfo.globalScopeInfo.functionScopes.size} trailing local function(s) outside classdef.`
                }
            }

            if (!isClassFolder) {
                if (defFsPath == null) {
                    return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
                }
                const pathCheck = await pathPolicy.checkPath(defFsPath, 'file')
                if (!pathCheck.ok) {
                    return { ok: false, status: 'unsupported', reason: pathCheck.reason, reasonCode: pathCheck.reasonCode }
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
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const classFolderFsPath = path.dirname(defFsPath)
            const folderInspection = await inspectClassFolderForDeletion(classFolderFsPath, defFsPath, pathPolicy)
            if (!folderInspection.ok) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reasonCode: folderInspection.reasonCode,
                    reason: folderInspection.reason
                }
            }

            const classTree: ExpectedDirectoryTree = {
                ...folderInspection.tree,
                kind: 'class_folder',
                allowedFileKey: canonicalFileKey(defFsPath)
            }
            const emptySubdirUris = [...classTree.directories]
                .sort((a, b) => {
                    if (b.depth !== a.depth) {
                        return b.depth - a.depth
                    }
                    return a.fsPath.localeCompare(b.fsPath)
                })
                .map(directory => directory.uri)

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
                ...emptySubdirUris.map((subdirUri): DeleteFile => ({
                    kind: 'delete',
                    uri: subdirUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                })),
                {
                    kind: 'delete',
                    uri: classTree.rootUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                }
            ]
            return {
                ok: true,
                workspaceEdit: { documentChanges },
                summary: `Delete unreferenced class folder @${target.name}`,
                expectedDirectoryTrees: [classTree]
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
            const sourceIndex = SourceIndex.forOpenDocumentEntry(entry, documentManager)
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
            const layout = layoutResolver.resolveProperty(target, 'safe_delete')
            if (!layout.ok) {
                return layout
            }
            const { classDefUri, classInfo, classdefInfo, sourceIndex, prop } = layout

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

            const edits: TextEdit[] = [propEdit]
            for (const { fnInfo: accessor } of layout.accessors) {
                const accName = accessor.functionScopeInfo?.declarationNameId.name ??
                    accessor.prototypeDeclaration?.declarationNameId.name ??
                    '<accessor>'
                if (
                    accessor.functionScopeInfo == null ||
                    canonicalFileKey(toCanonicalFileUri(getScopeUri(accessor.functionScopeInfo))) !== canonicalFileKey(classDefUri)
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
            const accSuffix = layout.accessors.length > 0
                ? ` and ${layout.accessors.length} accessor(s)`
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
            const layout = layoutResolver.resolveMethod(target)
            if (!layout.ok) {
                return layout
            }
            const { classEntry, classDefUri, className, methodScope } = layout
            if (hasPrivateFolderSegment(classDefUri)) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: 'Deleting methods of classes inside private/ folders is not supported.'
                }
            }
            if (layout.kind === 'inline') {
                // Inline class method
                const sourceIndex = SourceIndex.forOpenDocumentEntry(classEntry, documentManager)
                if (sourceIndex == null) {
                    return { ok: false, status: 'partial', reason: `Inline method "${target.memberName}" source is unavailable.` }
                }
                const edit = computeSafeFullLinesDeletionEdit(sourceIndex, methodScope.range)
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

            const { methodUri, prototypeDeclaration } = layout
            const methodFsPath = tryGetNormalizedFsPath(methodUri)
            if (methodFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${methodUri}` }
            }
            const methodPathCheck = await pathPolicy.checkPath(methodFsPath, 'file')
            if (!methodPathCheck.ok) {
                return { ok: false, status: 'unsupported', reason: methodPathCheck.reason, reasonCode: methodPathCheck.reasonCode }
            }

            const methodFileBase = FileNameUtils.getFileBasenameWithoutExt(methodUri)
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
                    reasonCode: 'local_helpers',
                    reason: `Cannot delete external method file "${path.basename(tryGetNormalizedFsPath(methodUri) ?? methodUri)}" because it also defines ${methodCodeInfo.globalScopeInfo.functionScopes.size - 1} local helper function(s).`
                }
            }

            const documentChanges: Array<TextDocumentEdit | DeleteFile> = []

            // Remove prototype declaration in `@Class/Class.m`
            const classSourceIndex = SourceIndex.forOpenDocumentEntry(classEntry, documentManager)
            if (classSourceIndex == null) {
                return { ok: false, status: 'partial', reason: `Classdef source is unavailable for prototype removal: ${classDefUri}` }
            }
            const protoEdit = computeSafeFullLinesDeletionEdit(
                classSourceIndex,
                prototypeDeclaration.range,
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
