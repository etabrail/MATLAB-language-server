// Copyright 2026 The MathWorks, Inc.

import { Location, Range } from 'vscode-languageserver'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

export type ReferenceRole = 'declaration' | 'identifier' | 'import' | 'metaclass' | 'string_dispatch' | 'run_script'

interface ReferenceOccurrenceBase {
    readonly location: Location
}

export type ConfirmedReferenceOccurrence = ReferenceOccurrenceBase & (
    | { readonly role: 'identifier' | 'import' | 'metaclass' }
    | { readonly role: 'declaration' }
    | { readonly role: 'string_dispatch' | 'run_script', readonly expression: string }
)

export type RecordedReferenceOccurrence = Exclude<ConfirmedReferenceOccurrence, { role: 'declaration' }>

export interface ReferenceOccurrenceProjectionOptions {
    readonly includeDeclaration: boolean
    readonly includeImports?: boolean
}

export function referenceLocationKey (location: Location): string {
    return `${canonicalFileKey(location.uri)}|${location.range.start.line}:${location.range.start.character}-${location.range.end.line}:${location.range.end.character}`
}

function positionKey (uri: string, range: Range): string {
    return `${canonicalFileKey(uri)}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`
}

function compareLocations (a: Location, b: Location): number {
    const keyA = canonicalFileKey(a.uri)
    const keyB = canonicalFileKey(b.uri)
    if (keyA !== keyB) {
        return keyA.localeCompare(keyB)
    }
    const ra = a.range
    const rb = b.range
    if (ra.start.line !== rb.start.line) return ra.start.line - rb.start.line
    if (ra.start.character !== rb.start.character) return ra.start.character - rb.start.character
    if (ra.end.line !== rb.end.line) return ra.end.line - rb.end.line
    return ra.end.character - rb.end.character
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
    private readonly byKey = new Map<string, ConfirmedReferenceOccurrence>()

    record (occurrence: RecordedReferenceOccurrence): void {
        const canonicalLoc = Location.create(toCanonicalFileUri(occurrence.location.uri), occurrence.location.range)
        const key = referenceLocationKey(canonicalLoc)
        const existing = this.byKey.get(key)
        if (existing?.role === 'declaration') {
            return
        }
        if (existing != null && ROLE_SPECIFICITY[existing.role] >= ROLE_SPECIFICITY[occurrence.role]) {
            return
        }
        this.byKey.set(key, { ...occurrence, location: canonicalLoc })
    }

    finalize (targetDeclarations: readonly Location[]): ReferenceOccurrences {
        for (const decl of targetDeclarations) {
            const canonicalLoc = Location.create(toCanonicalFileUri(decl.uri), decl.range)
            this.byKey.set(referenceLocationKey(canonicalLoc), { location: canonicalLoc, role: 'declaration' })
        }
        return new ReferenceOccurrences(Array.from(this.byKey.values()))
    }
}

/** Finalized unique occurrences for one analyzed attempt, discarded on retry. */
export class ReferenceOccurrences {
    private readonly roleByPosition = new Map<string, ReferenceRole>()

    constructor (private readonly items: readonly ConfirmedReferenceOccurrence[]) {
        for (const item of items) {
            this.roleByPosition.set(positionKey(item.location.uri, item.location.range), item.role)
        }
    }

    filter ({ includeDeclaration, includeImports = true }: ReferenceOccurrenceProjectionOptions): readonly ConfirmedReferenceOccurrence[] {
        return this.items.filter(item =>
            (includeDeclaration || item.role !== 'declaration') &&
            (includeImports || item.role !== 'import')
        )
    }

    toLocations (options: ReferenceOccurrenceProjectionOptions): Location[] {
        return this.filter(options).map(item => item.location).sort(compareLocations)
    }

    getRenameBlockers (): ReadonlyArray<Extract<ConfirmedReferenceOccurrence, { role: 'string_dispatch' | 'run_script' }>> {
        return this.items.filter(
            (item): item is Extract<ConfirmedReferenceOccurrence, { role: 'string_dispatch' | 'run_script' }> =>
                item.role === 'string_dispatch' || item.role === 'run_script'
        )
    }

    toBlockingOccurrences (): readonly RecordedReferenceOccurrence[] {
        return this.items
            .filter((item): item is RecordedReferenceOccurrence => item.role !== 'declaration')
            .sort((a, b) => compareLocations(a.location, b.location))
    }

    getRole (uri: string, range: Range): ReferenceRole | undefined {
        return this.roleByPosition.get(positionKey(uri, range))
    }
}
