// Copyright 2026 The MathWorks, Inc.

import * as assert from 'assert'
import { Range } from 'vscode-languageserver'
import OutgoingCallSites from '../../src/indexing/OutgoingCallSites'
import type { CallSite, OutgoingIssue, ProvenCallEdge } from '../../src/providers/navigation/MatlabNavigationProtocol'
import { expandCallees, resolveEdgeCallee } from '../helpers/navigationAnalysisTestSupport'

describe('OutgoingCallSites', () => {
    it('preserves three distinct occurrences of one target in sorted order and ignores exact duplicates', () => {
        const collector = new OutgoingCallSites()
        const helperEdgeDirect: ProvenCallEdge = {
            kind: 'entity',
            entityId: 'e_helper',
            targetKind: 'local_function',
            edgeKind: 'direct_call',
            isVirtualDispatch: false
        }
        const helperEdgeHandle: ProvenCallEdge = {
            kind: 'entity',
            entityId: 'e_helper',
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

        const { callees, issues, sites } = collector.finish()
        assert.deepStrictEqual(callees, [{ kind: 'entity', entityId: 'e_helper', targetKind: 'local_function' }])
        assert.deepStrictEqual(issues, [])
        assert.strictEqual(sites.length, 3)
        const helperSites = sites.filter(
            (s): s is Extract<CallSite, { edges: unknown }> => 'edges' in s
        )
        assert.deepStrictEqual(helperSites.map(s => [s.range.start.line, s.edges[0].calleeId, s.edges[0].edgeKind]), [
            [3, 0, 'direct_call'], [4, 0, 'function_handle'], [6, 0, 'direct_call']
        ])
        assert.strictEqual(helperSites[1].edges.length, 1)
        assert.deepStrictEqual(resolveEdgeCallee({ callees }, helperSites[0].edges[0]), callees[0])
    })

    it('preserves multiple distinct edges at one occurrence in arrival order and retains a distinct unresolved site', () => {
        const collector = new OutgoingCallSites()
        const rangeMulti = Range.create(2, 4, 2, 12)
        const edgeA: ProvenCallEdge = {
            kind: 'entity',
            entityId: 'e_method_a',
            targetKind: 'method',
            edgeKind: 'direct_call',
            isVirtualDispatch: true
        }
        const edgeB: ProvenCallEdge = {
            kind: 'entity',
            entityId: 'e_method_b',
            targetKind: 'method',
            edgeKind: 'direct_call',
            isVirtualDispatch: true
        }
        const edgeAStatic: ProvenCallEdge = {
            kind: 'entity',
            entityId: 'e_method_a',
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

        const { callees, issues, sites } = collector.finish()
        assert.deepStrictEqual(expandCallees({ callees }), [
            { calleeId: 0, kind: 'entity', entityId: 'e_method_a', targetKind: 'method' },
            { calleeId: 1, kind: 'entity', entityId: 'e_method_b', targetKind: 'method' }
        ])
        assert.strictEqual(sites.length, 2)
        assert.ok('edges' in sites[0])
        if ('edges' in sites[0]) {
            assert.deepStrictEqual(sites[0].edges, [
                { calleeId: 0, edgeKind: 'direct_call', isVirtualDispatch: true },
                { calleeId: 1, edgeKind: 'direct_call', isVirtualDispatch: true }
            ])
        }
        assert.ok('issueId' in sites[1])
        if ('issueId' in sites[1]) {
            assert.strictEqual(issues[sites[1].issueId].issue, 'untyped_receiver')
        }

        // Different edge kind / virtual flag at same occurrence is preserved without adding a new callee row
        collector.record({
            range: rangeMulti,
            expression: 'obj.work',
            kind: 'resolved',
            edges: [edgeAStatic]
        })
        const updated = collector.finish()
        assert.deepStrictEqual(updated.callees, callees)
        assert.ok('edges' in updated.sites[0])
        if ('edges' in updated.sites[0]) {
            assert.deepStrictEqual(updated.sites[0].edges, [
                { calleeId: 0, edgeKind: 'direct_call', isVirtualDispatch: true },
                { calleeId: 1, edgeKind: 'direct_call', isVirtualDispatch: true },
                { calleeId: 0, edgeKind: 'superclass_call', isVirtualDispatch: false }
            ])
        }
    })

    it('never allows a resolved branch to overwrite a failed proof at the same site and preserves candidates', () => {
        const collector = new OutgoingCallSites()
        const range = Range.create(8, 4, 8, 12)
        const provenEdge: ProvenCallEdge = {
            kind: 'entity',
            entityId: 'e_proven',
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

        const { callees, issues, sites } = collector.finish()
        assert.deepStrictEqual(callees, [])
        assert.strictEqual(sites.length, 1)
        assert.ok('issueId' in sites[0])
        if ('issueId' in sites[0]) {
            const issue = issues[sites[0].issueId]
            assert.ok(issue.issue === 'ambiguous')
            assert.deepStrictEqual(issue.ambiguityCodes, ['wildcard_import'])
            const entityIds = issue.candidates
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

        const { callees, issues, sites } = collector.finish()
        assert.deepStrictEqual(callees, [])
        assert.strictEqual(sites.length, 1)
        assert.ok('issueId' in sites[0])
        if ('issueId' in sites[0]) {
            const issue = issues[sites[0].issueId]
            assert.ok(issue.issue === 'ambiguous')
            assert.deepStrictEqual(issue.ambiguityCodes, ['import_scope', 'wildcard_import'])
            assert.deepStrictEqual(
                issue.candidates.map(c => c.label),
                ['first', 'second', 'third', 'fourth']
            )
        }
    })

    it('assigns first-use callee IDs across sorted sites while ignoring unresolved sites, provenEdges, and candidates', () => {
        const collector = new OutgoingCallSites()
        const entityEdge = (entityId: string): ProvenCallEdge => ({
            kind: 'entity',
            entityId,
            targetKind: 'function',
            edgeKind: 'direct_call',
            isVirtualDispatch: false
        })
        const externalTarget = { origin: 'builtin' as const, qualifiedName: 'nargin', kind: 'builtin' as const }
        const builtinEdge: ProvenCallEdge = {
            kind: 'external',
            externalTarget,
            edgeKind: 'direct_call',
            isVirtualDispatch: false
        }

        // Record out of order: line 5 unresolved (with provenEdges + candidates), line 2 resolved, line 8 resolved
        collector.record({
            range: Range.create(8, 0, 8, 8),
            expression: 'nargin',
            kind: 'resolved',
            edges: [builtinEdge]
        })
        collector.record({
            range: Range.create(5, 0, 5, 10),
            expression: 'unverified',
            kind: 'unresolved',
            issue: 'unverified_target',
            reason: 'Target binary is unverified.',
            candidates: [{ kind: 'label', label: 'candidateOnly' }],
            provenEdges: [entityEdge('e_unverified')]
        })
        collector.record({
            range: Range.create(2, 0, 2, 8),
            expression: 'alpha',
            kind: 'resolved',
            edges: [entityEdge('e_alpha')]
        })
        collector.record({
            range: Range.create(9, 0, 9, 8),
            expression: 'alphaAgain',
            kind: 'resolved',
            edges: [entityEdge('e_alpha')]
        })

        const { callees, issues, sites } = collector.finish()
        assert.deepStrictEqual(callees, [
            { kind: 'entity', entityId: 'e_alpha', targetKind: 'function' },
            { kind: 'external', externalTarget }
        ])
        assert.deepStrictEqual(sites.map(s => 'edges' in s ? [s.range.start.line, s.edges[0].calleeId] : [s.range.start.line, 'unresolved']), [
            [2, 0],
            [5, 'unresolved'],
            [8, 1],
            [9, 0]
        ])
        const unresolved = sites[1]
        assert.ok('issueId' in unresolved)
        if ('issueId' in unresolved) {
            assert.deepStrictEqual(issues[unresolved.issueId].candidates, [
                { kind: 'label', label: 'candidateOnly' },
                { kind: 'local', label: 'e_unverified', entityId: 'e_unverified' }
            ])
        }
    })

    it('shares identical issue rows in sorted first-use order and keeps distinct evidence separate', () => {
        const collector = new OutgoingCallSites()
        const candidates = [
            { kind: 'local' as const, label: 'pkgA.helper', entityId: 'e_a' },
            { kind: 'local' as const, label: 'pkgB.helper', entityId: 'e_b' }
        ]
        const shared: OutgoingIssue = {
            issue: 'ambiguous',
            ambiguityCodes: ['wildcard_import'],
            candidates
        }
        const cases: Array<{ line: number, expression: string, issue: OutgoingIssue }> = [
            { line: 19, expression: 'exact', issue: { issue: 'ambiguous', ambiguityCodes: ['import_scope'], candidates: [] } },
            { line: 17, expression: 'other', issue: { issue: 'not_found', reason: 'Other reason.', candidates: [] } },
            { line: 15, expression: 'missing', issue: { issue: 'not_found', reason: 'Missing reason.', candidates: [] } },
            {
                line: 13,
                expression: 'reordered',
                issue: { issue: 'ambiguous', ambiguityCodes: ['wildcard_import'], candidates: [...candidates].reverse() }
            },
            {
                line: 11,
                expression: 'relabeled',
                issue: {
                    issue: 'ambiguous',
                    ambiguityCodes: ['wildcard_import'],
                    candidates: [{ ...candidates[0], label: 'different.label' }, candidates[1]]
                }
            },
            { line: 9, expression: 'helperAgain', issue: shared },
            { line: 7, expression: 'helperLater', issue: shared },
            { line: 3, expression: 'helper', issue: shared }
        ]
        for (const { line, expression, issue } of cases) {
            collector.record({
                range: Range.create(line, 4, line, 10),
                expression,
                kind: 'unresolved',
                ...issue
            })
        }
        collector.record({
            range: Range.create(5, 4, 5, 9),
            expression: 'plain',
            kind: 'resolved',
            edges: [{
                kind: 'entity',
                entityId: 'e_plain',
                targetKind: 'function',
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }]
        })

        const { callees, issues, sites } = collector.finish()
        assert.deepStrictEqual(callees, [{ kind: 'entity', entityId: 'e_plain', targetKind: 'function' }])
        assert.deepStrictEqual(sites.map(site => 'issueId' in site ? [site.range.start.line, site.issueId] : [site.range.start.line, 'resolved']), [
            [3, 0], [5, 'resolved'], [7, 0], [9, 0], [11, 1], [13, 2], [15, 3], [17, 4], [19, 5]
        ])
        assert.strictEqual(issues.length, 6)
        assert.deepStrictEqual(issues[0], shared)
        assert.deepStrictEqual(issues[1].candidates.map(candidate => candidate.label), ['different.label', 'pkgB.helper'])
        assert.deepStrictEqual(issues[2].candidates.map(candidate => candidate.label), ['pkgB.helper', 'pkgA.helper'])
        assert.deepStrictEqual(issues.slice(3, 5).map(issue => issue.issue === 'not_found' ? issue.reason : ''), [
            'Missing reason.', 'Other reason.'
        ])
        assert.deepStrictEqual(issues[5], { issue: 'ambiguous', ambiguityCodes: ['import_scope'], candidates: [] })
        assert.ok(sites.every(site => !('kind' in site)))
    })

    describe('V9 identity', () => {
        it('collapses identical external edges and separates different origins, URIs, edge kinds, dispatch flags, and occurrences', () => {
            const collector = new OutgoingCallSites()
            const r1 = Range.create(2, 4, 2, 12)
            const r2 = Range.create(5, 4, 5, 12)

            const fileEdgeA: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'file',
                    qualifiedName: 'foo',
                    kind: 'function',
                    uri: 'file:///C:/toolboxA/foo.m'
                },
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const fileEdgeADupCase: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'file',
                    qualifiedName: 'foo',
                    kind: 'function',
                    uri: process.platform === 'win32'
                        ? 'file:///c%3A/toolboxA/foo.m'
                        : 'file:///C%3A/toolboxA/foo.m'
                },
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const fileEdgeB: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'file',
                    qualifiedName: 'foo',
                    kind: 'function',
                    uri: 'file:///C:/toolboxB/foo.m'
                },
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const metaEdge: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'metadata',
                    qualifiedName: 'foo',
                    kind: 'class'
                },
                edgeKind: 'constructor',
                isVirtualDispatch: false
            }
            const builtinEdge: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'builtin',
                    qualifiedName: 'foo',
                    kind: 'builtin'
                },
                edgeKind: 'direct_call',
                isVirtualDispatch: false
            }
            const fileEdgeHandle: ProvenCallEdge = {
                ...fileEdgeA,
                edgeKind: 'function_handle'
            }
            const fileEdgeVirtual: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'file',
                    qualifiedName: 'foo',
                    kind: 'method',
                    uri: 'file:///C:/toolboxA/foo.m'
                },
                edgeKind: 'direct_call',
                isVirtualDispatch: true
            }
            const fileEdgeNonVirtual: ProvenCallEdge = {
                ...fileEdgeVirtual,
                isVirtualDispatch: false
            }

            collector.record({ range: r1, expression: 'foo', kind: 'resolved', edges: [fileEdgeA, fileEdgeADupCase, fileEdgeB, metaEdge, builtinEdge, fileEdgeHandle, fileEdgeVirtual, fileEdgeNonVirtual] })
            collector.record({ range: r2, expression: 'foo', kind: 'resolved', edges: [fileEdgeA] })

            const { callees, sites } = collector.finish()
            assert.deepStrictEqual(expandCallees({ callees }), [
                { calleeId: 0, kind: 'external', externalTarget: { origin: 'file', qualifiedName: 'foo', kind: 'function', uri: 'file:///C:/toolboxA/foo.m' } },
                { calleeId: 1, kind: 'external', externalTarget: { origin: 'file', qualifiedName: 'foo', kind: 'function', uri: 'file:///C:/toolboxB/foo.m' } },
                { calleeId: 2, kind: 'external', externalTarget: { origin: 'metadata', qualifiedName: 'foo', kind: 'class' } },
                { calleeId: 3, kind: 'external', externalTarget: { origin: 'builtin', qualifiedName: 'foo', kind: 'builtin' } },
                { calleeId: 4, kind: 'external', externalTarget: { origin: 'file', qualifiedName: 'foo', kind: 'method', uri: 'file:///C:/toolboxA/foo.m' } }
            ])
            assert.strictEqual(sites.length, 2)
            assert.ok('edges' in sites[0])
            assert.ok('edges' in sites[1])
            if ('edges' in sites[0]) {
                assert.deepStrictEqual(sites[0].edges, [
                    { calleeId: 0, edgeKind: 'direct_call', isVirtualDispatch: false },
                    { calleeId: 1, edgeKind: 'direct_call', isVirtualDispatch: false },
                    { calleeId: 2, edgeKind: 'constructor', isVirtualDispatch: false },
                    { calleeId: 3, edgeKind: 'direct_call', isVirtualDispatch: false },
                    { calleeId: 0, edgeKind: 'function_handle', isVirtualDispatch: false },
                    { calleeId: 4, edgeKind: 'direct_call', isVirtualDispatch: true },
                    { calleeId: 4, edgeKind: 'direct_call', isVirtualDispatch: false }
                ])
            }
            if ('edges' in sites[1]) {
                assert.deepStrictEqual(sites[1].edges, [
                    { calleeId: 0, edgeKind: 'direct_call', isVirtualDispatch: false }
                ])
            }
        })

        it('keeps metadata and builtin targets distinct even when same name and preserves label candidates on downgrade', () => {
            const collector = new OutgoingCallSites()
            const range = Range.create(3, 4, 3, 12)
            const metaEdge: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'metadata',
                    qualifiedName: 'Dup',
                    kind: 'class'
                },
                edgeKind: 'constructor',
                isVirtualDispatch: false
            }
            const metaEdgeSameNameDifferentOrigin: ProvenCallEdge = {
                kind: 'external',
                externalTarget: {
                    origin: 'file',
                    qualifiedName: 'Dup',
                    kind: 'class',
                    uri: 'file:///C:/ext/Dup.m'
                },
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

            const { callees, issues, sites } = collector.finish()
            assert.deepStrictEqual(callees, [])
            assert.strictEqual(sites.length, 1)
            assert.ok('issueId' in sites[0])
            if ('issueId' in sites[0]) {
                const issue = issues[sites[0].issueId]
                assert.ok(issue.issue === 'ambiguous')
                assert.deepStrictEqual(issue.ambiguityCodes, ['inherited_member'])
                assert.strictEqual(issue.candidates.length, 3)
                assert.deepStrictEqual(issue.candidates[0], { kind: 'label', label: 'pkgB.compute' })
            }
        })
    })
})
