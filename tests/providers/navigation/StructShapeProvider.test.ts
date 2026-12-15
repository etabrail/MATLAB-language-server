// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    ResponseError
} from 'vscode-languageserver'
import {
    buildFunctionCodeInfo,
    computeSourceDigest,
    createFieldAnalysisProviderHarness,
    makeResolvedPathResult
} from '../../helpers/fieldAnalysisTestSupport'

describe('FieldPathProvider structShapeWithStatus (Wave 9b)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('does not substitute live helper text for missing committed analysis text', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const src = 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend'
        const helper = h.addFile('/repo/makeConfig.m', src)
        h.setOnResolvePathDetailed(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const token = h.fileInfoIndex.markDocumentOpen(helper, 1)
        h.fileInfoIndex.commitCodeInfo(helper, buildFunctionCodeInfo(src), token, undefined, computeSourceDigest(src))

        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)
        assert.strictEqual(result.status, 'partial')
        assert.deepStrictEqual(result.failedFiles, [helper])
        assert.deepStrictEqual(result.sources, [target.source])
        assert.strictEqual(result.fields.value?.producerCount ?? 0, 0)
    })

    it('reports only committed sources of the query and visible nested shape sites', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.inner.value;\nend', { openVersion: 0 })
        const src = 'function cfg = makeConfig()\ncfg = struct();\ncfg.inner.value = 10;\nend'
        const helper = h.addFile('/repo/makeConfig.m', src, { openInEditor: false })
        h.addFile('/repo/other.m', 'function other()\nend')
        h.setOnResolvePathDetailed(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)
        const value = result.fields.inner.children.value
        assert.deepStrictEqual(value.producers.map(site => result.siteContexts[site.contextId].uri), [helper])
        assert.deepStrictEqual(value.readers.map(site => result.siteContexts[site.contextId].uri), [uri])
        assert.deepStrictEqual(result.sources, [
            target.source,
            { uri: helper, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(src) }
        ])
    })

    it('rejects repeated watched helper changes during path synchronization', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const helper = h.addFile('/repo/makeConfig.m', 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend', { openInEditor: false })
        h.setOnResolvePathDetailed(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })

        // A watcher invalidates the old parse before its asynchronous disk read can finish.
        h.setOnEnsurePathReady(attempt => {
            h.fileInfoIndex.invalidateForDiskMutation(helper)
            h.setWorkspaceState({ mutationEpoch: attempt + 1 })
        })
        h.setOnEnsureWorkspaceIndexed((attempt, state) => {
            if (attempt === 2) h.commitClosedFile(helper, 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 20;\nend')
            return state
        })

        await assert.rejects(
            h.provider.handleStructShapeWithStatusRequest({ target: h.target(uri, 1, 0), maxDepth: 4 }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensureWorkspaceIndexedStub.callCount, 2)
    })

    it('returns typed StructShapeWithStatusResult unsupported when indexWorkspace is false or wsState is idle', async () => {
        const hDisabled = createFieldAnalysisProviderHarness({ indexWorkspace: false })
        const uri = hDisabled.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        const r1 = await hDisabled.provider.handleStructShapeWithStatusRequest({
            target: hDisabled.target(uri, 0, 9),
            maxDepth: 2
        }, hDisabled.documentManager)
        assert.strictEqual(r1.status, 'unsupported')
        assert.strictEqual(r1.producedStatus, 'unsupported')
        assert.strictEqual(r1.consumedStatus, 'unsupported')
        assert.strictEqual(r1.maxDepth, 2)
        assert.strictEqual(r1.fieldCount, 0)
        assert.strictEqual(r1.truncatedByFieldLimit, false)
        assert.strictEqual(r1.unresolvedCandidateCount, 0)
        assert.deepStrictEqual(r1.coverageCauses, [])
        assert.match(r1.unsupportedReason ?? '', /indexWorkspace/)
        assert.strictEqual('reason' in r1, false)
        assert.deepStrictEqual(r1.fields, {})
        assert.deepStrictEqual(r1.siteContexts, [])
        assert.deepStrictEqual(r1.sources, [])

        sinon.restore()
        const hIdle = createFieldAnalysisProviderHarness({ wsState: { state: 'idle' } })
        const uri2 = hIdle.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        const r2 = await hIdle.provider.handleStructShapeWithStatusRequest({
            target: hIdle.target(uri2, 0, 9),
            maxDepth: 8
        }, hIdle.documentManager)
        assert.strictEqual(r2.status, 'unsupported')
        assert.strictEqual(r2.maxDepth, 8)
        assert.deepStrictEqual(r2.siteContexts, [])
    })

    for (const count of [39, 40, 41, 80]) {
        it(`counts all ${count} unresolved candidates and includes sources only for reported sites`, async () => {
            const h = createFieldAnalysisProviderHarness()
            const src = [
                'function cfg = build(key)',
                'cfg = struct(\'value\', 1);',
                ...Array<string>(count - 1).fill('x = cfg.(key);'),
                'x = last(cfg, key);',
                'end'
            ].join('\n')
            const uri = h.addFile('/repo/build.m', src)
            const helper = h.addFile('/repo/last.m', 'function x = last(cfg, helperKey)\nx = cfg.(helperKey);\nend', { openInEditor: false })
            h.setOnResolvePathDetailed(name => name === 'last' ? makeResolvedPathResult(helper) : { status: 'not_found' })

            const target = h.target(uri, 1, 0)
            const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)
            assert.strictEqual(result.status, 'partial')
            assert.strictEqual(result.unresolvedCandidateCount, count)
            assert.strictEqual(result.truncatedByFieldLimit, false)
            assert.strictEqual(result.unresolvedCandidates.length, Math.min(count, 40))
            assert.deepStrictEqual(result.sources.map(s => s.uri), count > 40 ? [uri] : [uri, helper])
            assert.strictEqual(result.unresolvedCandidates.some(c => c.uri === helper), count <= 40)
            assert.strictEqual(result.producedStatus, 'complete')
            assert.strictEqual(result.consumedStatus, 'partial')
            assert.deepStrictEqual(result.coverageCauses, [
                { kind: 'unresolved_candidates', affects: ['consumed'] }
            ])
            assert.strictEqual('reason' in result, false)
            assert.strictEqual('unsupportedReason' in result, false)
            assert.match(result.unresolvedCandidates[0].reason, /Dynamic field read/)
            assert.strictEqual(JSON.stringify(result).includes('cfg.(helperKey)'), count <= 40)
        })
    }

    for (const count of [500, 501]) {
        it(`reports the field limit only if the server omits a field from ${count} fields`, async () => {
            const h = createFieldAnalysisProviderHarness()
            const args = Array.from({ length: count }, (_, i) => `'field${i}', ${i}`).join(', ')
            const uri = h.addFile('/repo/build.m', `function cfg = build()\ncfg = struct(${args});\nend`)
            const target = h.target(uri, 0, 9)
            const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)
            assert.strictEqual(result.status, count > 500 ? 'partial' : 'complete')
            assert.strictEqual(result.truncatedByFieldLimit, count > 500)
            assert.strictEqual(result.truncatedByDepth, false)
            assert.strictEqual(result.fieldCount, 500)
            assert.strictEqual(Object.keys(result.fields).length, 500)
            assert.strictEqual(result.unresolvedCandidateCount, 0)
            assert.deepStrictEqual(result.coverageCauses, count > 500
                ? [{ kind: 'field_limit', affects: ['produced', 'consumed'] }]
                : [])

            const expression = `struct(${args})`
            assert.deepStrictEqual(result.siteContexts, [
                { uri, expression, enclosingScope: 'build', syntaxKind: 'struct_literal', conditional: false }
            ])
            const line = `cfg = ${expression};`
            for (const [name, field] of Object.entries(result.fields)) {
                const start = line.indexOf(`'${name}'`) + 1
                assert.deepStrictEqual(field.producers, [{
                    contextId: 0,
                    range: { start: { line: 1, character: start }, end: { line: 1, character: start + name.length } }
                }])
            }
        })
    }

    it('shares identical reads but distinguishes a conditional read of the same expression', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function cfg = build(flag)',
            'cfg = struct();',
            'cfg.z = 1;',
            'cfg.a = 2;',
            'x = cfg.a;',
            'y = cfg.a;',
            'if flag',
            '    w = cfg.a;',
            'end',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src)
        const target = h.target(uri, 0, 9)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)
        assert.strictEqual(result.status, 'complete')
        assert.deepStrictEqual(result.fields.a.producers.map(site => site.contextId), [0])
        assert.deepStrictEqual(result.fields.a.readers.map(site => [site.contextId, site.range.start.line]), [[1, 4], [1, 5], [2, 7]])
        assert.deepStrictEqual(result.fields.z.producers.map(site => site.contextId), [3])
        assert.deepStrictEqual(result.siteContexts.map(context => context.syntaxKind), ['dotted_write', 'dotted_read', 'dotted_read', 'dotted_write'])
        assert.strictEqual(result.siteContexts[1].conditional, false)
        assert.deepStrictEqual(result.siteContexts[2], { ...result.siteContexts[1], conditional: true })
    })

    it('respects the requested shape depth and indicates truncation', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function cfg = build()',
            'cfg = struct();',
            'cfg.a = struct(\'b\', struct(\'c\', 1));',
            'x = cfg.a.b.c;',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src)

        const resFull = await h.provider.handleStructShapeWithStatusRequest({
            target: h.target(uri, 0, 9),
            maxDepth: 4
        }, h.documentManager)
        assert.strictEqual(resFull.status, 'complete')
        assert.strictEqual(resFull.maxDepth, 4)
        assert.strictEqual(resFull.truncatedByDepth, false)
        assert.strictEqual(resFull.fieldCount, 3)

        const resShallow = await h.provider.handleStructShapeWithStatusRequest({
            target: h.target(uri, 0, 9),
            maxDepth: 1
        }, h.documentManager)
        assert.strictEqual(resShallow.status, 'complete')
        assert.strictEqual(resShallow.maxDepth, 1)
        assert.strictEqual(resShallow.truncatedByDepth, true)
        assert.strictEqual(resShallow.truncatedByFieldLimit, false)
        assert.strictEqual(resShallow.fieldCount, 1)
        assert.deepStrictEqual(resShallow.coverageCauses, [])
        assert.strictEqual(resShallow.unresolvedCandidateCount, 0)
        assert.strictEqual('unsupportedReason' in resShallow, false)
    })

    it('throws ContentModified when workspace snapshot keeps mutating across attempts', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        h.setOnGetPathEpoch(() => h.bumpPathEpoch())
        await assert.rejects(
            async () => await h.provider.handleStructShapeWithStatusRequest({
                target: h.target(uri, 0, 9),
                maxDepth: 4
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensureAllOpenStub.callCount, 2)
    })

    it('rejects missing and invalid shape depths before connecting to MATLAB', async () => {
        const h = createFieldAnalysisProviderHarness({ matlabAvailable: false })
        const uri = h.addFile('/repo/f.m', 'function s = f()\ns = struct();\nend')
        const target = h.target(uri, 0, 9)
        for (const maxDepth of [undefined, null, true, '4', 1.5, 0, 9]) {
            await assert.rejects(
                h.provider.handleStructShapeWithStatusRequest(
                    maxDepth === undefined ? { target } : { target, maxDepth },
                    h.documentManager
                ),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
            )
        }
    })

    it('rejects a change of document session even with the same version and text', async () => {
        const h = createFieldAnalysisProviderHarness()
        const source = 'function s = f()\ns = struct();\nend'
        const uri = h.addFile('/repo/f.m', source)
        h.setOnEnsurePathReady(() => {
            h.fileInfoIndex.markDocumentClosed(uri)
            h.addFile('/repo/f.m', source)
        })

        await assert.rejects(
            h.provider.handleStructShapeWithStatusRequest({ target: h.target(uri, 0, 9), maxDepth: 4 }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensurePathReadyStub.callCount, 1)
    })

    it('rejects a changed target during path synchronization without retrying', async () => {
        const h = createFieldAnalysisProviderHarness()
        const original = 'function cfg = f()\ncfg = struct();\ncfg.oldKey = 1;\nout = cfg.oldKey;\nend'
        const uri = h.addFile('/repo/f.m', original)
        h.setOnEnsurePathReady(attempt => {
            if (attempt === 1) {
                h.updateOpenDocument(uri, original.replace(/oldKey/g, 'newKey'), 2)
            }
        })

        await assert.rejects(
            h.provider.handleStructShapeWithStatusRequest({
                target: h.target(uri, 0, 9),
                maxDepth: 4
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensurePathReadyStub.callCount, 1)
    })

    it('M12: returns unsupported when target file is excluded by workspace eligibility rules and reflects updated eligibility on retry', async () => {
        const h = createFieldAnalysisProviderHarness({
            isUriEligibleForWorkspace: () => false
        })
        const uri = h.addFile(
            '/repo/node_modules/excluded.m',
            'function s = excluded()\ns = struct(\'a\', 1);\nend',
            { includeInEligible: false }
        )
        const res = await h.provider.handleStructShapeWithStatusRequest({
            target: h.target(uri, 0, 9),
            maxDepth: 4
        }, h.documentManager)
        assert.strictEqual(res.status, 'unsupported')
        assert.ok((res.unsupportedReason ?? '').includes('excluded'))
        sinon.restore()

        // Second attempt reflects updated eligible file keys when workspace changes between attempts
        const hElig = createFieldAnalysisProviderHarness()
        const targetUri = hElig.addFile(
            '/repo/consumer.m',
            'function s = consumer()\ns = struct(\'a\', 1);\npeer(s);\nend'
        )
        const peerUri = hElig.addFile(
            '/repo/peer.m',
            'function peer(s)\nv = s.peerField;\nend',
            { includeInEligible: false, openInEditor: false }
        )
        hElig.setOnResolvePathDetailed((name) => name === 'peer'
            ? makeResolvedPathResult(peerUri)
            : { status: 'not_found' }
        )
        hElig.setOnEnsurePathReady((attempt) => {
            if (attempt === 1) {
                hElig.setEligible(peerUri, true)
                hElig.setPathEpoch(2)
                return 1
            }
            return 2
        })
        const res2 = await hElig.provider.handleStructShapeWithStatusRequest({
            target: hElig.target(targetUri, 0, 9),
            maxDepth: 4
        }, hElig.documentManager)
        assert.strictEqual(res2.status, 'complete')
        assert.strictEqual(hElig.ensureAllOpenStub.callCount, 2)
        assert.ok(res2.fields.a != null)
        assert.ok(res2.fields.peerField != null, 'Expected retry to include newly eligible peer file')
    })
})
