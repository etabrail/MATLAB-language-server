// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { FieldCandidates, FieldPathUnresolvedCandidate } from '../../src/indexing/FieldCandidates'

interface ExpectedEntry {
    readonly candidate: FieldPathUnresolvedCandidate
    readonly origin: 'direct' | 'unlinked'
}

function compareEntries (left: ExpectedEntry, right: ExpectedEntry): number {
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

describe('FieldCandidates', () => {
    it('keeps the first 40 examples in comparator order after evictions and direct replacement', () => {
        const candidates = new FieldCandidates()
        const expected: ExpectedEntry[] = []
        for (let index = 0; index < 100; index++) {
            const candidate: FieldPathUnresolvedCandidate = {
                uri: `file:///repo/${String(99 - index).padStart(3, '0')}.m`,
                range: {
                    start: { line: 99 - index, character: index },
                    end: { line: 99 - index, character: index + 1 }
                },
                expression: `expression${index}`,
                category: index % 2 === 0 ? 'reader' : 'producer',
                kind: 'dynamic_field_access',
                reason: `reason${index}`
            }
            const origin = index % 2 === 0 ? 'direct' : 'unlinked'
            expected.push({ candidate, origin })
            candidates.add(candidate, 'unlinked')
        }
        for (let index = 0; index < expected.length; index += 2) {
            candidates.add(expected[index].candidate, 'direct')
        }

        assert.strictEqual(candidates.size, 100)
        assert.deepStrictEqual(candidates.breakdown(), {
            'direct/reader/dynamic_field_access': 50,
            'unlinked/producer/dynamic_field_access': 50
        })
        assert.deepStrictEqual(candidates.examples(), expected.sort(compareEntries).slice(0, 40).map(entry => entry.candidate))
    })
})
