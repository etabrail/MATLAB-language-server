// Copyright 2026 The MathWorks, Inc.

import { Location, Range } from 'vscode-languageserver'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { isPackagedCodeFile } from '../utils/FileNameUtils'

export type ReferenceRole = 'declaration' | 'identifier' | 'import' | 'metaclass' | 'string_dispatch' | 'run_script'

export interface KeyedReference {
    readonly key: string
    readonly fileKey: string
    readonly location: Location
}

type ReferenceOccurrenceRoles =
    | { readonly role: 'identifier' | 'import' | 'metaclass' }
    | { readonly role: 'declaration' }
    | { readonly role: 'string_dispatch' | 'run_script', readonly expression: string }

export type ConfirmedReferenceOccurrence = KeyedReference & ReferenceOccurrenceRoles
export type RecordedReferenceOccurrence = { readonly location: Location } & Exclude<ReferenceOccurrenceRoles, { role: 'declaration' }>
export type KeyedRecordedReferenceOccurrence = Exclude<ConfirmedReferenceOccurrence, { role: 'declaration' }>
export type RenameEditableOccurrence = Exclude<ConfirmedReferenceOccurrence, { role: 'string_dispatch' | 'run_script' }>
export type RenameReferenceProjection =
    | { readonly kind: 'blocked', readonly blockers: readonly KeyedRecordedReferenceOccurrence[] }
    | { readonly kind: 'editable', readonly occurrences: readonly RenameEditableOccurrence[] }

export interface ReferenceOccurrenceProjectionOptions {
    readonly includeDeclaration: boolean
    readonly includeImports?: boolean
}

function formatReferenceKey (fileKey: string, range: Range): string {
    return `${fileKey}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`
}

export function referenceLocationKey (location: Location): string {
    return formatReferenceKey(canonicalFileKey(location.uri), location.range)
}

interface PreparedReferenceFile {
    readonly canonicalUri: string
    readonly fileKey: string
}

function prepareReferenceFile (uri: string): PreparedReferenceFile {
    const canonicalUri = toCanonicalFileUri(uri)
    return { canonicalUri, fileKey: canonicalFileKey(canonicalUri) }
}

function keyPreparedReference (location: Location, file: PreparedReferenceFile): KeyedReference {
    return {
        key: formatReferenceKey(file.fileKey, location.range),
        fileKey: file.fileKey,
        location: Location.create(file.canonicalUri, location.range)
    }
}

export function keyReference (location: Location): KeyedReference {
    return keyPreparedReference(location, prepareReferenceFile(location.uri))
}

export function compareKeyedReferences (a: KeyedReference, b: KeyedReference): number {
    if (a.fileKey !== b.fileKey) {
        return a.fileKey.localeCompare(b.fileKey)
    }
    const ra = a.location.range
    const rb = b.location.range
    if (ra.start.line !== rb.start.line) return ra.start.line - rb.start.line
    if (ra.start.character !== rb.start.character) return ra.start.character - rb.start.character
    if (ra.end.line !== rb.end.line) return ra.end.line - rb.end.line
    return ra.end.character - rb.end.character
}

function collectDeduplicatedSortedReferences (locations: readonly Location[]): KeyedReference[] {
    const seen = new Map<string, KeyedReference>()
    for (const location of locations) {
        const reference = keyReference(location)
        if (!seen.has(reference.key)) {
            seen.set(reference.key, reference)
        }
    }
    return Array.from(seen.values()).sort(compareKeyedReferences)
}

export function sortedReferenceLocations (
    locations: readonly Location[],
    excludedDeclarations: readonly Location[] = []
): Location[] {
    const deduped = collectDeduplicatedSortedReferences(locations)
    if (excludedDeclarations.length === 0) {
        return deduped.map(reference => reference.location)
    }
    const excluded = new Set(excludedDeclarations.map(referenceLocationKey))
    return deduped.filter(reference => !excluded.has(reference.key)).map(reference => reference.location)
}

const ROLE_SPECIFICITY: Record<RecordedReferenceOccurrence['role'], number> = {
    import: 3,
    metaclass: 3,
    string_dispatch: 3,
    run_script: 3,
    identifier: 1
}

/**
 * Collects confirmed reference evidence during one scan and classifies each physical range once.
 * Declarations always win; verified physical constructs (imports, metaclass, literal/script dispatch)
 * beat generic identifiers regardless of discovery order.
 */
export class ReferenceOccurrenceCollector {
    private readonly ordered: ConfirmedReferenceOccurrence[] = []
    private readonly lastByFile = new Map<string, ConfirmedReferenceOccurrence>()
    private byKey?: Map<string, ConfirmedReferenceOccurrence>
    private readonly filesByInputUri = new Map<string, PreparedReferenceFile>()

    private prepareFile (uri: string): PreparedReferenceFile {
        const existing = this.filesByInputUri.get(uri)
        if (existing != null) {
            return existing
        }
        const prepared = prepareReferenceFile(uri)
        this.filesByInputUri.set(uri, prepared)
        return prepared
    }

    record (occurrence: RecordedReferenceOccurrence): void {
        const { uri, range } = occurrence.location
        const { canonicalUri, fileKey } = this.prepareFile(uri)
        const key = formatReferenceKey(fileKey, range)
        const location = uri === canonicalUri ? occurrence.location : Location.create(canonicalUri, range)
        const role = occurrence.role
        this.add(role === 'string_dispatch' || role === 'run_script'
            ? { key, fileKey, location, role, expression: occurrence.expression }
            : { key, fileKey, location, role })
    }

    private add (item: ConfirmedReferenceOccurrence): void {
        // Strictly increasing ranges within each canonical file are already unique.
        if (this.byKey == null) {
            const last = this.lastByFile.get(item.fileKey)
            if (last == null || compareKeyedReferences(last, item) < 0) {
                this.ordered.push(item)
                this.lastByFile.set(item.fileKey, item)
                return
            }

            // Another pass can revisit any earlier site. Keep its original discovery order.
            this.byKey = new Map()
            for (const prior of this.ordered) this.byKey.set(prior.key, prior)
            this.ordered.length = 0
            this.lastByFile.clear()
        }

        const existing = this.byKey.get(item.key)
        if (existing == null || item.role === 'declaration' ||
            (existing.role !== 'declaration' && ROLE_SPECIFICITY[item.role] > ROLE_SPECIFICITY[existing.role])) {
            this.byKey.set(item.key, item)
        }
    }

    finalize (targetDeclarations: readonly Location[]): ReferenceOccurrences {
        for (const declaration of targetDeclarations) {
            const reference = keyPreparedReference(declaration, this.prepareFile(declaration.uri))
            this.add({ ...reference, role: 'declaration' })
        }
        return new ReferenceOccurrences(this.byKey == null ? this.ordered.slice() : Array.from(this.byKey.values()))
    }
}

/** Finalized unique occurrences for one analyzed attempt, discarded on retry. */
export class ReferenceOccurrences {
    constructor (private readonly items: readonly ConfirmedReferenceOccurrence[]) {}

    filter ({ includeDeclaration, includeImports = true }: ReferenceOccurrenceProjectionOptions): ConfirmedReferenceOccurrence[] {
        return this.items.filter(item =>
            (includeDeclaration || item.role !== 'declaration') &&
            (includeImports || item.role !== 'import')
        )
    }

    toLocations (options: ReferenceOccurrenceProjectionOptions): Location[] {
        return this.filter(options).sort(compareKeyedReferences).map(item => item.location)
    }

    /** Only identifiers in plain source files can be edited. */
    toRenameProjection (): RenameReferenceProjection {
        const blockers = this.items.filter((item): item is KeyedRecordedReferenceOccurrence =>
            item.role === 'string_dispatch' || item.role === 'run_script' || isPackagedCodeFile(item.location.uri)
        )
        if (blockers.length > 0) {
            return { kind: 'blocked', blockers }
        }
        const occurrences = this.items
            .filter((item): item is RenameEditableOccurrence => item.role !== 'string_dispatch' && item.role !== 'run_script')
            .sort(compareKeyedReferences)
        return { kind: 'editable', occurrences }
    }

    toBlockingOccurrences (): readonly KeyedRecordedReferenceOccurrence[] {
        return this.items
            .filter((item): item is KeyedRecordedReferenceOccurrence => item.role !== 'declaration')
            .sort(compareKeyedReferences)
    }
}
