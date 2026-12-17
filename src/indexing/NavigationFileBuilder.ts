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

/** Builds revision-grouped navigation files with response-wide physical entity IDs. */
export class NavigationFileBuilder {
    private readonly sourcesByKey = new Map<string, NavigationSourceRecord>()
    private readonly entitiesByKey = new Map<string, NavigationEntity[]>()
    private readonly idByKey = new Map<string, string>()
    private readonly missingSourceUris = new Set<string>()
    private nextId = 0

    /** Pin one committed revision per canonical file without emitting an empty group. */
    pinSource (uri: string, entry: Readonly<FileIndexEntry> | undefined): NavigationSourceRecord | null {
        return this.pinSourceWithKey(uri, canonicalFileKey(uri), entry)
    }

    private pinSourceWithKey (uri: string, key: string, entry: Readonly<FileIndexEntry> | undefined): NavigationSourceRecord | null {
        const record = entry != null ? buildCommittedSource(entry, key) : null
        const previous = this.sourcesByKey.get(key)
        if (record == null || (previous != null && !sameSourceRevision(previous, record))) {
            this.missingSourceUris.add(toCanonicalFileUri(uri))
            return null
        }
        if (previous != null) {
            return previous
        }
        this.sourcesByKey.set(key, record)
        return record
    }

    getPinnedSources (): NavigationSourceRecord[] {
        return Array.from(this.sourcesByKey.values()).sort((a, b) => compareStrings(a.uri, b.uri))
    }

    addEntity (spec: NavigationEntitySpec, entry: Readonly<FileIndexEntry> | undefined): string | null {
        const fileKey = canonicalFileKey(spec.uri)
        const source = this.pinSourceWithKey(spec.uri, fileKey, entry)
        if (source == null) {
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
        let entities = this.entitiesByKey.get(fileKey)
        if (entities == null) {
            entities = []
            this.entitiesByKey.set(fileKey, entities)
        }
        entities.push(entity)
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
        for (const revision of this.getPinnedSources()) {
            const entities = this.entitiesByKey.get(canonicalFileKey(revision.uri)) ?? []
            if (entities.length === 0) {
                continue
            }
            files.push({ revision, entities: [...entities] })
        }
        return files
    }

    buildReferenceFiles (sitesByKey: ReadonlyMap<string, readonly ReferenceSite[]> = new Map()): ReferenceFile[] {
        const files: ReferenceFile[] = []
        for (const revision of this.getPinnedSources()) {
            const key = canonicalFileKey(revision.uri)
            const entities = this.entitiesByKey.get(key) ?? []
            const sites = sitesByKey.get(key) ?? []
            if (entities.length === 0 && sites.length === 0) {
                continue
            }
            files.push({ revision, entities: [...entities], sites: [...sites] })
        }
        return files
    }
}
