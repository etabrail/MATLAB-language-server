// Copyright 2026 The MathWorks, Inc.

import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { AnalyzedReferenceAttempt } from '../indexing/CrossFileReferenceEngine'
import type { UnresolvedCandidateInfo } from '../indexing/ReferenceSearchTypes'
import FileInfoIndex from '../indexing/FileInfoIndex'
import { findStringLiterals, SourceIndex } from '../indexing/MatlabSourceRecovery'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'

export interface ReviewScope {
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly workspaceKeys: ReadonlySet<string>
}

/**
 * Collects the places to check after a rename. Returns null if the reference scan is incomplete and the rename
 * is not safe, which means that a file is missing or that the source gives any indication that an unresolved
 * candidate involves the symbol. Only a function or class can be renamed after an incomplete scan.
 *
 * A candidate is unrelated if its file never mentions the symbol's name and if the workspace has no second
 * definition which a changed search path could select. A dynamic call can also receive the name from another
 * file, so text which could stand for the symbol counts as a use, and any other text with its name is a place
 * to check. Text with the name of a class is a place to check after a complete scan too, because functions such
 * as `isa` take the name as text.
 */
export function collectSitesToReview (
    { target, coverage }: Pick<AnalyzedReferenceAttempt, 'target' | 'coverage'>,
    { fileInfoIndex, documentManager, workspaceKeys }: ReviewScope
): readonly UnresolvedCandidateInfo[] | null {
    const { status, failedFiles = [], skippedFiles = [], unresolvedCandidates = [], discoveryError } = coverage
    const isComplete = status === 'complete'
    if (isComplete && target.kind !== 'class') return []
    if ((target.kind !== 'public_function' && target.kind !== 'class') || failedFiles.length > 0 || skippedFiles.length > 0 || discoveryError != null) {
        return null
    }

    const name = new RegExp(`\\b${target.name}\\b`)

    // look for the name in the files of the candidates
    for (const key of new Set(unresolvedCandidates.map(candidate => canonicalFileKey(candidate.uri)))) {
        const source = SourceIndex.forOpenDocumentEntry(fileInfoIndex.getEntryByCanonicalKey(key), documentManager)
        if (source == null || name.test(source.text)) return null
    }

    // look for a second definition
    for (const key of workspaceKeys) {
        const codeInfo = fileInfoIndex.getEntryByCanonicalKey(key)?.codeInfo
        if (!isComplete && key !== target.canonicalDefKey && codeInfo?.package === target.packageName &&
            FileNameUtils.getFileBasenameWithoutExt(codeInfo.uri) === target.name) {
            return null
        }
    }

    const isClass = target.kind === 'class'
    if (!isClass && !unresolvedCandidates.some(candidate => candidate.causeCode === 'dynamic_dispatch')) {
        return unresolvedCandidates
    }

    // look for text which could stand for the symbol; the name of a class can also precede a static method or a test
    const qualifiedName = target.qualifiedName.replace(/\./g, '\\.')
    const continuation = isClass ? '\\(|[./](?!m\\b)' : '\\('
    const use = new RegExp(`^\\s*[@?]?\\s*${qualifiedName}\\s*$|(?<![\\w.])${qualifiedName}\\s*(?:${continuation})`)
    const mentions: UnresolvedCandidateInfo[] = []
    for (const key of workspaceKeys) {
        const entry = fileInfoIndex.getEntryByCanonicalKey(key)
        const source = SourceIndex.forOpenDocumentEntry(entry, documentManager)
        if (entry == null || source == null) return null
        if (!name.test(source.text)) continue
        for (const { startOffset, endOffset } of findStringLiterals(source.text)) {
            const literal = source.text.slice(startOffset, endOffset)
            if (!name.test(literal)) continue
            if (!isComplete && use.test(literal.slice(1, -1))) return null
            mentions.push({
                uri: entry.uri,
                range: source.rangeFromOffsets(startOffset, endOffset),
                expression: literal,
                causeCode: 'unverified_reference',
                reason: `The text contains "${target.name}".`
            })
        }
    }
    return [...unresolvedCandidates, ...mentions]
}
