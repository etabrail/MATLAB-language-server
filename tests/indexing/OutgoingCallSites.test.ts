// Copyright 2026 The MathWorks, Inc.

import * as assert from 'assert'
import { Range } from 'vscode-languageserver'
import OutgoingCallSites from '../../src/indexing/OutgoingCallSites'
import type { CallEdge, CallSite } from '../../src/providers/navigation/MatlabNavigationProtocol'

describe('OutgoingCallSites', () => {
    it('preserves three distinct occurrences of one target in sorted order and ignores exact duplicates', () => {
        const collector = new OutgoingCallSites()
        const helperEdgeDirect: CallEdge = {
            target: { kind: 'entity', entityId: 'e_helper' },
            targetKind: 'local_function',
            edgeKind: 'direct_call',
            isVirtualDispatch: false
        }
        const helperEdgeHandle: CallEdge = {
            target: { kind: 'entity', entityId: 'e_helper' },
            targetKind: 'local_function',
            edgeKind: 'function_handle',
            isVirtualDispatch: false
        }

        // Record out of order plus an exact duplicate of line 4
        collector.record({
            range: Range.create(6, 15, 6, 26),
            expression: 'localHelper',
            kind: 'resolved',
            edges: [helperEdgeDirect]
        })
        collector.record({
            range: Range.create(4, 9, 4, 20),
            expression: '@localHelper',
            kind: 'resolved',
            edges: [helperEdgeHandle]
        })
        collector.record({
            range: Range.create(4, 9, 4, 20),
            expression: '@localHelper',
            kind: 'resolved',
            edges: [helperEdgeHandle]
        })
        collector.record({
            range: Range.create(3, 8, 3, 19),
            expression: 'localHelper',
            kind: 'resolved',
            edges: [helperEdgeDirect]
        })

        const sites = collector.finish()
        assert.strictEqual(sites.length, 3)
        const helperSites = sites.filter(
            (s): s is Extract<CallSite, { kind: 'resolved' }> => s.kind === 'resolved'
        )
        assert.deepStrictEqual(helperSites.map(s => [s.range.start.line, s.edges[0].edgeKind]), [
            [3, 'direct_call'], [4, 'function_handle'], [6, 'direct_call']
        ])
        assert.strictEqual(helperSites[1].edges.length, 1)
    })

    it('preserves multiple distinct edges at one occurrence in arrival order and retains a distinct unresolved site', () => {
        const collector = new OutgoingCallSites()
        const rangeMulti = Range.create(2, 4, 2, 12)
        const edgeA: CallEdge = {
            target: { kind: 'entity', entityId: 'e_method_a' },
            targetKind: 'method',
            edgeKind: 'direct_call',
            isVirtualDispatch: true
        }
        const edgeB: CallEdge = {
            target: { kind: 'entity', entityId: 'e_method_b' },
            targetKind: 'method',
            edgeKind: 'direct_call',
            isVirtualDispatch: true
        }
        const edgeAStatic: CallEdge = {
            target: { kind: 'entity', entityId: 'e_method_a' },
            targetKind: 'method',
            edgeKind: 'superclass_call',
            isVirtualDispatch: false
        }

        collector.record({
            range: rangeMulti,
            expression: 'obj.work',
            kind: 'resolved',
            edges: [edgeA, edgeB]
        })
        // Repeat edgeA — must keep first occurrence order [edgeA, edgeB]
        collector.record({
            range: rangeMulti,
            expression: 'obj.work',
            kind: 'resolved',
            edges: [edgeA]
        })
        // Distinct unresolved site on line 5
        collector.record({
            range: Range.create(5, 4, 5, 16),
            expression: 'unknownObj.f',
            kind: 'unresolved',
            issue: 'untyped_receiver',
            reason: 'Receiver type is unknown.',
            candidates: []
        })

        const sites = collector.finish()
        assert.strictEqual(sites.length, 2)
        assert.strictEqual(sites[0].kind, 'resolved')
        if (sites[0].kind === 'resolved') {
            assert.strictEqual(sites[0].edges.length, 2)
            assert.deepStrictEqual(
                sites[0].edges.map(e => e.target.kind === 'entity' ? e.target.entityId : ''),
                ['e_method_a', 'e_method_b']
            )
        }
        assert.strictEqual(sites[1].kind, 'unresolved')
        if (sites[1].kind === 'unresolved') {
            assert.strictEqual(sites[1].issue, 'untyped_receiver')
        }

        // Different edge kind / virtual flag at same occurrence is preserved
        collector.record({
            range: rangeMulti,
            expression: 'obj.work',
            kind: 'resolved',
            edges: [edgeAStatic]
        })
        const updated = collector.finish()
        assert.strictEqual(updated[0].kind, 'resolved')
        if (updated[0].kind === 'resolved') {
            assert.strictEqual(updated[0].edges.length, 3)
        }
    })

    it('never allows a resolved branch to overwrite a failed proof at the same site and preserves candidates', () => {
        const collector = new OutgoingCallSites()
        const range = Range.create(8, 4, 8, 12)
        const provenEdge: CallEdge = {
            target: { kind: 'entity', entityId: 'e_proven' },
            targetKind: 'function',
            edgeKind: 'direct_call',
            isVirtualDispatch: false
        }

        // Resolved branch followed by failed proof at the exact same site
        collector.record({
            range,
            expression: 'ambigFn',
            kind: 'resolved',
            edges: [provenEdge]
        })
        collector.record({
            range,
            expression: 'ambigFn',
            kind: 'unresolved',
            issue: 'ambiguous',
            ambiguityCodes: ['wildcard_import'],
            candidates: [{ kind: 'local', label: 'other', entityId: 'e_other' }]
        })
        // A later resolved observation at the same site still cannot downgrade unresolved to resolved
        collector.record({
            range,
            expression: 'ambigFn',
            kind: 'resolved',
            edges: [provenEdge]
        })

        const sites = collector.finish()
        assert.strictEqual(sites.length, 1)
        assert.strictEqual(sites[0].kind, 'unresolved')
        if (sites[0].kind === 'unresolved') {
            assert.strictEqual(sites[0].issue, 'ambiguous')
            assert.deepStrictEqual(sites[0].ambiguityCodes, ['wildcard_import'])
            const entityIds = sites[0].candidates
                .filter((c): c is Extract<typeof c, { kind: 'local' }> => c.kind === 'local')
                .map(c => c.entityId)
            assert.ok(entityIds.includes('e_other'))
            assert.ok(entityIds.includes('e_proven'))
        }
    })

    it('unions ambiguity causes and upgrades non-ambiguous unresolved observations at the same site', () => {
        const range = Range.create(9, 4, 9, 12)
        const collector = new OutgoingCallSites()
        collector.record({
            range,
            expression: 'multiCause',
            kind: 'unresolved',
            issue: 'not_found',
            reason: 'Not found.',
            candidates: [{ kind: 'label', label: 'first' }]
        })
        collector.record({
            range,
            expression: 'multiCause',
            kind: 'unresolved',
            issue: 'ambiguous',
            ambiguityCodes: ['wildcard_import'],
            candidates: [{ kind: 'label', label: 'second' }]
        })
        collector.record({
            range,
            expression: 'multiCause',
            kind: 'unresolved',
            issue: 'ambiguous',
            ambiguityCodes: ['wildcard_import', 'import_scope'],
            candidates: [{ kind: 'label', label: 'third' }]
        })
        collector.record({
            range,
            expression: 'multiCause',
            kind: 'unresolved',
            issue: 'untyped_receiver',
            reason: 'Receiver type is unknown.',
            candidates: [{ kind: 'label', label: 'fourth' }]
        })

        const sites = collector.finish()
        assert.strictEqual(sites.length, 1)
        assert.strictEqual(sites[0].kind, 'unresolved')
        if (sites[0].kind === 'unresolved') {
            assert.strictEqual(sites[0].issue, 'ambiguous')
            assert.deepStrictEqual(sites[0].ambiguityCodes, ['import_scope', 'wildcard_import'])
            assert.deepStrictEqual(
                sites[0].candidates.map(c => c.label),
                ['first', 'second', 'third', 'fourth']
            )
        }
    })

    describe('V9 identity', () => {
        it('collapses identical external edges and separates different origins, URIs, edge kinds, dispatch flags, and occurrences', () => {
            const collector = new OutgoingCallSites()
            const r1 = Range.create(2, 4, 2, 12)
            const r2 = Range.create(5, 4, 5, 12)

            const fileEdgeA: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'file',
                        qualifiedName: 'foo',
                        kind: 'function',
                        uri: 'file:///C:/toolboxA/foo.m'
                    }
                },
                targetKind: 'function',
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const fileEdgeADupCase: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'file',
                        qualifiedName: 'foo',
                        kind: 'function',
                        uri: 'file:///c%3A/toolboxA/foo.m'
                    }
                },
                targetKind: 'function',
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const fileEdgeB: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'file',
                        qualifiedName: 'foo',
                        kind: 'function',
                        uri: 'file:///C:/toolboxB/foo.m'
                    }
                },
                targetKind: 'function',
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const metaEdge: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'metadata',
                        qualifiedName: 'foo',
                        kind: 'class'
                    }
                },
                targetKind: 'class',
                edgeKind: 'constructor',
                isVirtualDispatch: false
            }
            const builtinEdge: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'builtin',
                        qualifiedName: 'foo',
                        kind: 'builtin'
                    }
                },
                targetKind: 'builtin',
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const fileEdgeHandle: CallEdge = {
                ...fileEdgeA,
                edgeKind: 'function_handle'
            }
            const fileEdgeVirtual: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'file',
                        qualifiedName: 'foo',
                        kind: 'method',
                        uri: 'file:///C:/toolboxA/foo.m'
                    }
                },
                targetKind: 'method',
                edgeKind: 'direct_call',
                isVirtualDispatch: true
            }
            const fileEdgeNonVirtual: CallEdge = {
                ...fileEdgeVirtual,
                isVirtualDispatch: false
            }

            collector.record({ range: r1, expression: 'foo', kind: 'resolved', edges: [fileEdgeA, fileEdgeADupCase, fileEdgeB, metaEdge, builtinEdge, fileEdgeHandle, fileEdgeVirtual, fileEdgeNonVirtual] })
            collector.record({ range: r2, expression: 'foo', kind: 'resolved', edges: [fileEdgeA] })

            const sites = collector.finish()
            assert.strictEqual(sites.length, 2)
            assert.strictEqual(sites[0].kind, 'resolved')
            assert.strictEqual(sites[1].kind, 'resolved')
            if (sites[0].kind === 'resolved') {
                assert.strictEqual(sites[0].edges.length, 7)
            }
        })

        it('keeps metadata and builtin targets distinct even when same name and preserves label candidates on downgrade', () => {
            const collector = new OutgoingCallSites()
            const range = Range.create(3, 4, 3, 12)
            const metaEdge: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'metadata',
                        qualifiedName: 'Dup',
                        kind: 'class'
                    }
                },
                targetKind: 'class',
                edgeKind: 'constructor',
                isVirtualDispatch: false
            }
            const metaEdgeSameNameDifferentOrigin: CallEdge = {
                target: {
                    kind: 'external',
                    externalTarget: {
                        origin: 'file',
                        qualifiedName: 'Dup',
                        kind: 'class',
                        uri: 'file:///C:/ext/Dup.m'
                    }
                },
                targetKind: 'class',
                edgeKind: 'constructor',
                isVirtualDispatch: false
            }

            collector.record({ range, expression: 'Dup', kind: 'resolved', edges: [metaEdge, metaEdgeSameNameDifferentOrigin] })
            collector.record({
                range,
                expression: 'Dup',
                kind: 'unresolved',
                issue: 'ambiguous',
                ambiguityCodes: ['inherited_member'],
                candidates: [
                    { kind: 'label', label: 'pkgB.compute' },
                    { kind: 'label', label: 'pkgB.compute' }
                ]
            })

            const sites = collector.finish()
            assert.strictEqual(sites.length, 1)
            assert.strictEqual(sites[0].kind, 'unresolved')
            if (sites[0].kind === 'unresolved') {
                assert.deepStrictEqual(sites[0].ambiguityCodes, ['inherited_member'])
                assert.strictEqual(sites[0].candidates.length, 3)
                assert.deepStrictEqual(sites[0].candidates[0], { kind: 'label', label: 'pkgB.compute' })
            }
        })
    })
})
