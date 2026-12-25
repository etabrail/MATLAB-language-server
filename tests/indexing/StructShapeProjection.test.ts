// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import {
    ConsumedShapeField,
    ProducedShapeField,
    StructShapeProjection
} from '../../src/indexing/StructShapeProjection'

const EMPTY_OCCURRENCES = {
    values: () => []
}

function makeProduced (overrides: Partial<ProducedShapeField> = {}): ProducedShapeField {
    return {
        presence: 'always',
        sites: [],
        children: new Map(),
        truncatedByDepth: false,
        analysisLimited: false,
        unresolved: { size: 0 },
        ...overrides
    }
}

function makeConsumed (overrides: Partial<ConsumedShapeField> = {}): ConsumedShapeField {
    return {
        consumed: 'optional',
        hasExistenceCheck: false,
        truncatedByDepth: false,
        readers: EMPTY_OCCURRENCES,
        existenceChecks: EMPTY_OCCURRENCES,
        children: new Map(),
        hasUnresolved: false,
        ...overrides
    }
}

describe('StructShapeProjection', () => {
    it('rejects non-positive or non-integer maxDepth values', () => {
        for (const badDepth of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
            assert.throws(
                () => StructShapeProjection.project(new Map(), new Map(), badDepth, 'counts'),
                RangeError
            )
        }
    })

    it('propagates pre-existing node truncatedByDepth to the projection summary', () => {
        const produced = new Map<string, ProducedShapeField>([
            ['leaf', makeProduced({ truncatedByDepth: true })]
        ])
        const projected = StructShapeProjection.project(produced, new Map(), 2, 'counts')
        assert.strictEqual(projected.truncatedByDepth, true)
        assert.strictEqual(projected.fieldLimitReached, false)
        assert.strictEqual(projected.fields.leaf.truncatedByDepth, true)
        assert.strictEqual(projected.fields.leaf.status, 'complete')
    })

    it('handles cyclic hidden child maps without overflowing or caching stale clean states', () => {
        // Clean cycle: root -> a -> b -> a
        const aChildren = new Map<string, ProducedShapeField>()
        const bChildren = new Map<string, ProducedShapeField>()
        aChildren.set('b', makeProduced({ children: bChildren }))
        bChildren.set('a', makeProduced({ children: aChildren }))
        const cleanRoot = new Map<string, ProducedShapeField>([
            ['root', makeProduced({ children: aChildren })]
        ])
        const cleanProjected = StructShapeProjection.project(cleanRoot, new Map(), 1, 'counts')
        assert.strictEqual(cleanProjected.fields.root.status, 'complete')
        assert.strictEqual(cleanProjected.fields.root.truncatedByDepth, true)

        // Cycle with a partial branch after the back-edge:
        // cycA -> { b: cycB, bad } and cycB -> { a: cycA }.
        // Verify both evaluation orders so visiting cycB through a back-edge
        // never caches a stale false memo for either root.
        const cycA = new Map<string, ConsumedShapeField>()
        const cycB = new Map<string, ConsumedShapeField>()
        cycA.set('b', makeConsumed({ children: cycB }))
        cycA.set('bad', makeConsumed({ hasUnresolved: true }))
        cycB.set('a', makeConsumed({ children: cycA }))

        const aFirst = new Map<string, ConsumedShapeField>([
            ['rootA', makeConsumed({ children: cycA })],
            ['rootB', makeConsumed({ children: cycB })]
        ])
        const projectedAFirst = StructShapeProjection.project(new Map(), aFirst, 1, 'counts')
        assert.strictEqual(projectedAFirst.fields.rootA.status, 'partial')
        assert.strictEqual(projectedAFirst.fields.rootB.status, 'partial')

        const bFirst = new Map<string, ConsumedShapeField>([
            ['firstB', makeConsumed({ children: cycB })],
            ['secondA', makeConsumed({ children: cycA })]
        ])
        const projectedBFirst = StructShapeProjection.project(new Map(), bFirst, 1, 'counts')
        assert.strictEqual(projectedBFirst.fields.firstB.status, 'partial')
        assert.strictEqual(projectedBFirst.fields.secondA.status, 'partial')
    })

    it('summarizes a 10-way depth-12 shared DAG at depth 1 in bounded time via memoization', () => {
        const buildDag = (deepPartial: boolean): ReadonlyMap<string, ProducedShapeField> => {
            let level = new Map<string, ProducedShapeField>([
                ['leaf', makeProduced({ unresolved: { size: deepPartial ? 1 : 0 } })]
            ])
            for (let depth = 0; depth < 12; depth++) {
                const next = new Map<string, ProducedShapeField>()
                for (let branch = 0; branch < 10; branch++) {
                    next.set(`k${branch}`, makeProduced({ children: level }))
                }
                level = next
            }
            return level
        }

        for (const deepPartial of [false, true]) {
            const dag = buildDag(deepPartial)
            const t0 = Date.now()
            const projected = StructShapeProjection.project(dag, new Map(), 1, 'counts')
            assert.ok(Date.now() - t0 < 500, 'Shared DAG depth-1 summary exceeded time bound')
            assert.strictEqual(Object.keys(projected.fields).length, 10)
            assert.strictEqual(projected.truncatedByDepth, true)
            assert.strictEqual(projected.fieldLimitReached, false)
            for (let branch = 0; branch < 10; branch++) {
                const node = projected.fields[`k${branch}`]
                assert.strictEqual(node.truncatedByDepth, true)
                assert.strictEqual(node.status, deepPartial ? 'partial' : 'complete')
                assert.deepStrictEqual(node.children, {})
            }
        }
    })

    it('summarizes a cyclic 10-way depth-12 shared DAG at depth 1 in bounded time', () => {
        const leafChildren = new Map<string, ProducedShapeField>()
        let level: Map<string, ProducedShapeField> = leafChildren
        for (let depth = 0; depth < 12; depth++) {
            const next = new Map<string, ProducedShapeField>()
            for (let branch = 0; branch < 10; branch++) {
                next.set(`k${branch}`, makeProduced({ children: level }))
            }
            level = next
        }
        // Introduce a back-edge from the bottom of the shared diamond DAG back to the top
        leafChildren.set('back', makeProduced({ children: level }))

        const t0 = Date.now()
        const projected = StructShapeProjection.project(level, new Map(), 1, 'counts')
        assert.ok(Date.now() - t0 < 500, 'Cyclic shared DAG depth-1 summary exceeded time bound')
        assert.strictEqual(Object.keys(projected.fields).length, 10)
        for (let branch = 0; branch < 10; branch++) {
            assert.strictEqual(projected.fields[`k${branch}`].status, 'complete')
        }
    })
})
