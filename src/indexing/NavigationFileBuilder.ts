// Copyright 2026 The MathWorks, Inc.

import { buildCommittedSource, sameSourceRevision } from './CommittedSource'
import { FileIndexEntry } from './FileInfoIndex'
import {
    NavigationEntity,
    NavigationEntitySpec,
    NavigationFile,
    NavigationSourceRecord,
    ReferenceFile,
    ReferenceSite
} from '../providers/navigation/MatlabNavigationProtocol'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

function compareStrings (a: string, b: string): number {
    if (a < b) return -1
    if (a > b) return 1
    return 0
}

export interface PinnedNavigationSource {
    readonly fileKey: string
    readonly revision: NavigationSourceRecord
}

interface PinnedNavigationFile extends PinnedNavigationSource {
    readonly entities: NavigationEntity[]
}

/** Builds revision-grouped navigation files with response-wide physical entity IDs. */
export class NavigationFileBuilder {
    private readonly filesByKey = new Map<string, PinnedNavigationFile>()
    private readonly idByKey = new Map<string, string>()
    private readonly missingSourceUris = new Set<string>()
    private nextId = 0

    /** Pin one committed revision per canonical file without emitting an empty group. */
    pinSource (uri: string, entry: Readonly<FileIndexEntry> | undefined): NavigationSourceRecord | null {
        return this.pinFileWithKey(uri, canonicalFileKey(uri), entry)?.revision ?? null
    }

    private pinFileWithKey (uri: string, key: string, entry: Readonly<FileIndexEntry> | undefined): PinnedNavigationFile | null {
        const record = entry != null ? buildCommittedSource(entry, key) : null
        const previous = this.filesByKey.get(key)
        if (record == null || (previous != null && !sameSourceRevision(previous.revision, record))) {
            this.missingSourceUris.add(toCanonicalFileUri(uri))
            return null
        }
        if (previous != null) {
            return previous
        }
        const pinned: PinnedNavigationFile = { fileKey: key, revision: record, entities: [] }
        this.filesByKey.set(key, pinned)
        return pinned
    }

    private sortedFiles (): PinnedNavigationFile[] {
        return Array.from(this.filesByKey.values()).sort((a, b) => compareStrings(a.revision.uri, b.revision.uri))
    }

    getPinnedFiles (): PinnedNavigationSource[] {
        return this.sortedFiles()
    }

    addEntity (spec: NavigationEntitySpec, entry: Readonly<FileIndexEntry> | undefined): string | null {
        const fileKey = canonicalFileKey(spec.uri)
        const file = this.pinFileWithKey(spec.uri, fileKey, entry)
        if (file == null) {
            return null
        }
        const key = `${spec.entityKind}|${fileKey}|${spec.range.start.line}:${spec.range.start.character}-${spec.range.end.line}:${spec.range.end.character}|${spec.selectionRange.start.line}:${spec.selectionRange.start.character}-${spec.selectionRange.end.line}:${spec.selectionRange.end.character}|${spec.namePath}|${spec.symbolKind}`
        const existingId = this.idByKey.get(key)
        if (existingId != null) {
            return existingId
        }

        const id = `e${this.nextId++}`
        const { uri: _uri, ...fields } = spec
        const entity = { id, ...fields } as NavigationEntity
        file.entities.push(entity)
        this.idByKey.set(key, id)
        return id
    }

    hasMissingSources (): boolean {
        return this.missingSourceUris.size > 0
    }

    getMissingSourceUris (): readonly string[] {
        return Array.from(this.missingSourceUris).sort(compareStrings)
    }

    buildFiles (): NavigationFile[] {
        const files: NavigationFile[] = []
        for (const file of this.sortedFiles()) {
            if (file.entities.length === 0) {
                continue
            }
            files.push({ revision: file.revision, entities: [...file.entities] })
        }
        return files
    }

    buildReferenceFiles (sitesByKey: ReadonlyMap<string, readonly ReferenceSite[]> = new Map()): ReferenceFile[] {
        const files: ReferenceFile[] = []
        for (const file of this.sortedFiles()) {
            const sites = sitesByKey.get(file.fileKey) ?? []
            if (file.entities.length === 0 && sites.length === 0) {
                continue
            }
            files.push({ revision: file.revision, entities: [...file.entities], sites: [...sites] })
        }
        return files
    }
}
