// Copyright 2026 The MathWorks, Inc.

import type { FileIndexEntry, MatlabCodeInfo } from './FileInfoIndex'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

export interface OpenSymbolSourceRecord {
    readonly uri: string
    readonly lifecycleState: 'open'
    readonly openVersion: number
    readonly textUtf8Sha256: string
}

export interface ClosedSymbolSourceRecord {
    readonly uri: string
    readonly lifecycleState: 'closed'
    readonly rawByteSha256: string
}

export type SymbolSourceRecord = OpenSymbolSourceRecord | ClosedSymbolSourceRecord

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** Check file identity even when an entry has no usable parse (for example, a size limit). */
export function matchesIndexedFile (entry: Readonly<FileIndexEntry>, expectedKey: string): boolean {
    return entry.canonicalKey === expectedKey && canonicalFileKey(entry.uri) === expectedKey
}

// The parse owns an immutable URI. The entry's lifecycle and version can still change.
const parsedFiles = new WeakMap<MatlabCodeInfo, { key: string, uri: string }>()

/** Capture the revision that produced this parse. Never substitute live text or disk bytes. */
export function buildCommittedSource (
    entry: Readonly<FileIndexEntry> | undefined,
    expectedKey: string
): SymbolSourceRecord | null {
    if (entry?.status !== 'ok' || entry.codeInfo == null || entry.canonicalKey !== expectedKey) {
        return null
    }
    let file = parsedFiles.get(entry.codeInfo)
    if (file == null) {
        file = { key: canonicalFileKey(entry.codeInfo.uri), uri: toCanonicalFileUri(entry.codeInfo.uri) }
        parsedFiles.set(entry.codeInfo, file)
    }
    if (file.key !== expectedKey || (entry.uri !== entry.codeInfo.uri && !matchesIndexedFile(entry, expectedKey))) {
        return null
    }

    const digest = entry.rawByteSha256
    if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)) {
        return null
    }

    const { uri } = file
    if (entry.lifecycleState === 'open') {
        const version = entry.indexedOpenVersion
        if (typeof version !== 'number' || !Number.isInteger(version) ||
            version < -2147483648 || version > 2147483647 || version !== entry.openVersion) {
            return null
        }
        return Object.freeze({ uri, lifecycleState: 'open', openVersion: version, textUtf8Sha256: digest })
    }
    if (entry.lifecycleState === 'closed') {
        return Object.freeze({ uri, lifecycleState: 'closed', rawByteSha256: digest })
    }
    return null
}

/** Compare revisions of a file whose canonical identity has already been checked. */
export function sameSourceRevision (a: SymbolSourceRecord, b: SymbolSourceRecord): boolean {
    if (a.lifecycleState === 'open') {
        return b.lifecycleState === 'open' && a.openVersion === b.openVersion && a.textUtf8Sha256 === b.textUtf8Sha256
    }
    return b.lifecycleState === 'closed' && a.rawByteSha256 === b.rawByteSha256
}
