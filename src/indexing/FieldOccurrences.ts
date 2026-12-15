// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'

export type FieldOccurrenceSyntaxKind =
    | 'dotted_write'
    | 'struct_literal'
    | 'setfield_literal'
    | 'dotted_read'
    | 'getfield_literal'
    | 'isfield_literal'
    | 'helper_read'
    | 'helper_existence_check'
    | 'helper_write'

export type FieldMatchRole =
    | 'exact'
    | 'ancestor_write'
    | 'descendant_write'
    | 'ancestor_access'
    | 'descendant_access'

export interface FieldOccurrence {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly enclosingScope: string
    readonly syntaxKind: FieldOccurrenceSyntaxKind
    readonly conditional: boolean
    readonly viaHelper?: string
}

export interface FieldPathOccurrence extends FieldOccurrence {
    readonly matchRole: FieldMatchRole
    readonly originLabel?: string
}

/** Keep the first occurrence of each identity within one field and role. */
export class FieldOccurrences {
    private entries?: Map<string, FieldPathOccurrence>

    constructor (private readonly analysis: 'usage' | 'shape') {}

    add (occurrence: FieldPathOccurrence): void {
        const { uri, syntaxKind, range: { start } } = occurrence
        const discriminator = this.analysis === 'usage' ? occurrence.matchRole : occurrence.conditional
        const key = JSON.stringify([uri, syntaxKind, start.line, start.character, discriminator])
        this.entries ??= new Map()
        if (!this.entries.has(key)) this.entries.set(key, occurrence)
    }

    addAll (occurrences: readonly FieldPathOccurrence[]): void {
        for (const occurrence of occurrences) this.add(occurrence)
    }

    values (): Iterable<FieldPathOccurrence> {
        return this.entries?.values() ?? []
    }
}
