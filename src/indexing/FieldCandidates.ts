// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'

export type UsageDimension = 'producer' | 'reader' | 'existence_check'

export type FieldPathUnresolvedKind =
    | 'dynamic_field_access'
    | 'fieldnames_introspection'
    | 'dynamic_rmfield'
    | 'dynamic_setfield_getfield'
    | 'non_scalar_indexing'
    | 'unresolved_call_edge'
    | 'unknown_origin_access'
    | 'eval_or_assignin_taint'
    | 'nested_shared_mutation'
    | 'recursive_cycle'
    | 'fixed_point_not_converged'
    | 'mutated_persistent_storage'
    | 'loop_carried_taint'
    | 'try_catch_ambiguous'
    | 'unsupported_syntax'
    | 'unbound_param'

export interface FieldPathUnresolvedCandidate {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly category: UsageDimension | 'all'
    readonly kind: FieldPathUnresolvedKind
    readonly reason: string
}

interface Entry {
    readonly candidate: FieldPathUnresolvedCandidate
    readonly origin: 'direct' | 'unlinked'
}

/** Keep all distinct findings for coverage. Only the response examples are bounded. */
export class FieldCandidates {
    private static readonly MAX_EXAMPLES = 40
    private readonly entries = new Map<string, Entry>()

    get size (): number {
        return this.entries.size
    }

    get categories (): ReadonlySet<UsageDimension | 'all'> {
        const categories = new Set<UsageDimension | 'all'>()
        for (const { candidate } of this.entries.values()) categories.add(candidate.category)
        return categories
    }

    add (candidate: FieldPathUnresolvedCandidate, origin: Entry['origin'] = 'direct'): void {
        const { uri, kind, category, range: { start }, reason } = candidate
        const key = JSON.stringify([uri, kind, category, start.line, start.character, reason])
        this.insert(key, { candidate, origin })
    }

    private insert (key: string, entry: Entry): void {
        const existing = this.entries.get(key)
        if (existing == null || (existing.origin === 'unlinked' && entry.origin === 'direct')) {
            this.entries.set(key, entry)
        }
    }

    addAll (candidates: FieldCandidates | readonly FieldPathUnresolvedCandidate[]): void {
        if (candidates instanceof FieldCandidates) {
            for (const [key, entry] of candidates.entries) this.insert(key, entry)
        } else {
            for (const candidate of candidates) this.add(candidate)
        }
    }

    clone (): FieldCandidates {
        const copy = new FieldCandidates()
        copy.addAll(this)
        return copy
    }

    clear (): void {
        this.entries.clear()
    }

    examples (): FieldPathUnresolvedCandidate[] {
        return Array.from(this.entries.values())
            .sort(FieldCandidates.compare)
            .slice(0, FieldCandidates.MAX_EXAMPLES)
            .map(entry => entry.candidate)
    }

    private static compare (left: Entry, right: Entry): number {
        if (left.origin !== right.origin) return left.origin === 'direct' ? -1 : 1
        const a = left.candidate
        const b = right.candidate
        if (a.uri !== b.uri) return a.uri < b.uri ? -1 : 1
        if (a.range.start.line !== b.range.start.line) return a.range.start.line - b.range.start.line
        if (a.range.start.character !== b.range.start.character) return a.range.start.character - b.range.start.character
        if (a.category !== b.category) return a.category < b.category ? -1 : 1
        if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1
        if (a.expression !== b.expression) return a.expression < b.expression ? -1 : 1
        if (a.reason !== b.reason) return a.reason < b.reason ? -1 : 1
        return 0
    }
}
