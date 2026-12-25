// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    CancellationToken,
    CancellationTokenSource,
    ErrorCodes,
    LSPErrorCodes,
    ResponseError
} from 'vscode-languageserver'
import { FieldCandidates } from '../../../src/indexing/FieldCandidates'
import { canonicalFileKey, toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'
import {
    buildFunctionCodeInfo,
    computeSourceDigest,
    createDeferred,
    createFieldAnalysisProviderHarness,
    makeResolvedPathResult
} from '../../helpers/fieldAnalysisTestSupport'

describe('FieldPathProvider (Wave 9a)', () => {
    afterEach(() => {
        sinon.restore()
    })

    for (const operation of ['usages', 'shape']) {
        it('uses the indexed URI for all ' + operation + ' locations when the request uses an alias', async () => {
            const h = createFieldAnalysisProviderHarness()
            const uri = h.addFile('/repo/main.m', 'function out = main(k)\ns = struct();\ns.value = 3;\nout = s.value;\nv = s.(k);\nend')
            const alias = process.platform === 'win32' ? toCanonicalFileUri('/REPO/MAIN.m') : uri.replace('/main.m', '/%6Dain.m')
            const target = h.target(alias, 3, operation === 'usages' ? 8 : 6)
            const result = operation === 'usages'
                ? await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
                : await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)

            assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
            assert.deepStrictEqual(result.sources, [{ ...target.source, uri }])
            assert.strictEqual(result.query.sourceId, 0)
            assert.deepStrictEqual(result.query.segments, operation === 'usages' ? ['value'] : [])
            assert.deepStrictEqual(result.unresolvedCandidates.map(candidate => candidate.sourceId), [0])
            const { producers, readers } = 'fields' in result ? result.fields.value : result
            assert.deepStrictEqual([...producers, ...readers].map(site => result.siteContexts[site.contextId].sourceId), [0, 0])
        })
    }

    it('selects the indexed file when another file has matching cursor coordinates', async () => {
        const h = createFieldAnalysisProviderHarness()
        h.addFile('/repo/decoy.m', [
            'function out = decoy()',
            'tmp = struct();',
            'out = tmp.other;',
            'end'
        ].join('\n'))
        const consumerSrc = [
            'function out = consumer()',
            'cfg = makeConfig();',
            'out = cfg.value;',
            'end'
        ].join('\n')
        const helperSrc = [
            'function cfg = makeConfig()',
            'cfg = struct();',
            'cfg.value = 10;',
            'end'
        ].join('\n')
        const consumerUri = h.addFile('/repo/consumer.m', consumerSrc)
        const helperUri = h.addFile('/repo/makeConfig.m', helperSrc, { openInEditor: false })
        const requestUri = process.platform === 'win32'
            ? toCanonicalFileUri('/REPO/CONSUMER.m')
            : consumerUri.replace('/consumer.m', '/%63onsumer.m')
        const resolvedHelperUri = process.platform === 'win32'
            ? toCanonicalFileUri('/REPO/MAKECONFIG.m')
            : helperUri.replace('/makeConfig.m', '/%6DakeConfig.m')
        h.setOnResolvePath(name => name === 'makeConfig'
            ? makeResolvedPathResult(resolvedHelperUri)
            : { status: 'not_found' }
        )

        const expectedSources = [
            h.target(consumerUri, 2, 10).source,
            { uri: helperUri, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperSrc) }
        ]
        const producerRange = { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } }
        const readerRange = { start: { line: 2, character: 10 }, end: { line: 2, character: 15 } }
        const usages = await h.provider.handleFieldPathUsagesWithStatusRequest({
            target: h.target(requestUri, 2, 10)
        }, h.documentManager)
        assert.ok(usages.outcome === 'analyzed')
        assert.deepStrictEqual(usages.sources, expectedSources)
        assert.strictEqual(usages.query.sourceId, 0)
        assert.strictEqual(usages.query.rootVariable, 'cfg')
        assert.deepStrictEqual(usages.query.segments, ['value'])
        assert.deepStrictEqual(usages.query.range, readerRange)
        assert.deepStrictEqual(usages.producers.map(site => [
            usages.siteContexts[site.contextId].sourceId,
            site.range
        ]), [[1, producerRange]])
        assert.deepStrictEqual(usages.readers.map(site => [
            usages.siteContexts[site.contextId].sourceId,
            site.range
        ]), [[0, readerRange]])
        assert.deepStrictEqual(usages.existenceChecks, [])

        for (const siteMode of ['sampled', 'counts'] as const) {
            const shape = await h.provider.handleStructShapeWithStatusRequest({
                target: h.target(requestUri, 2, 6), maxDepth: 4, siteMode
            }, h.documentManager)
            assert.ok(shape.outcome === 'analyzed')
            assert.deepStrictEqual(shape.sources, expectedSources)
            assert.strictEqual(shape.query.sourceId, 0)
            assert.strictEqual(shape.query.rootVariable, 'cfg')
            assert.deepStrictEqual(shape.query.segments, [])
            assert.deepStrictEqual(Object.keys(shape.fields), ['value'])
            if (siteMode === 'sampled') {
                assert.ok('siteContexts' in shape)
                assert.deepStrictEqual(shape.fields.value.producers?.map(site => [
                    shape.siteContexts[site.contextId].sourceId,
                    site.range
                ]), [[1, producerRange]])
                assert.deepStrictEqual(shape.fields.value.readers?.map(site => [
                    shape.siteContexts[site.contextId].sourceId,
                    site.range
                ]), [[0, readerRange]])
                assert.strictEqual(shape.fields.value.existenceChecks, undefined)
            } else {
                assert.deepStrictEqual(shape.fields.value.omittedBySource, [
                    { sourceId: 0, readers: 1 },
                    { sourceId: 1, producers: 1 }
                ])
            }
        }
    })

    for (const call of [
        'isfield(cfg.radio.channel, \'gain\')',
        'rmfield(cfg.radio.channel, \'gain\')',
        'getfield(cfg.radio, \'channel\', \'gain\')',
        'setfield(cfg.radio, \'channel\', \'gain\', 2)',
        'probe(cfg.radio, \'gain\')',
        'probeList(cfg.radio.channel, ["gain", "level"])'
    ]) {
        it('reports the full path of the selected key in ' + call, async () => {
            const h = createFieldAnalysisProviderHarness()
            const line = 'out = ' + call + ';'
            const uri = h.addFile('/repo/build.m', [
                'function out = build()',
                'cfg = struct();',
                'cfg.radio.channel.gain = 1;',
                line,
                'end',
                'function ok = probe(s, key)',
                'ok = isfield(s.channel, key);',
                'end',
                'function ok = probeList(s, keys)',
                'for key = keys',
                '    ok = isfield(s, key);',
                'end',
                'end'
            ].join('\n'))
            const character = line.indexOf('gain')
            const target = h.target(uri, 3, character)
            const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
            assert.ok(result.outcome === 'analyzed')
            assert.strictEqual(result.query.rootVariable, 'cfg')
            assert.deepStrictEqual(result.query.segments, ['radio', 'channel', 'gain'])
            assert.deepStrictEqual(result.query.range, { start: { line: 3, character }, end: { line: 3, character: character + 4 } })
            assert.deepStrictEqual(result.producers.map(site => result.siteContexts[site.contextId].expression),
                [call.startsWith('setfield') ? call : 'cfg.radio.channel.gain = 1'])
        })
    }

    it('rejects a loop key that selects distinct fields under the same root', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/build.m', [
            'function cfg = build()',
            'cfg.left.gain = 1;',
            'cfg.right.gain = 2;',
            'for key = ["gain"]',
            '    a = isfield(cfg.left, key);',
            '    b = isfield(cfg.right, key);',
            'end',
            'end'
        ].join('\n'))
        const target = h.target(uri, 3, 13)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.strictEqual(result.outcome, 'unsupported')
    })

    it('treats an empty isfield probe the same inside a helper and at the call site', async () => {
        const h = createFieldAnalysisProviderHarness()
        const lines = [
            'function ok = build(cfg)',
            'a = isfield(cfg, "");',
            'b = probe(cfg, "");',
            'ok = a || b;',
            'end',
            'function ok = probe(s, key)',
            'ok = isfield(s, key);',
            'end'
        ]
        const uri = h.addFile('/repo/build.m', lines.join('\n'))
        for (const line of [1, 2]) {
            const target = h.target(uri, line, lines[line].indexOf('""') + 1)
            const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
            assert.strictEqual(result.outcome, 'unsupported')
        }
    })

    it('keeps independent workspace causes separate from a dynamic read in both analyses', async () => {
        const h = createFieldAnalysisProviderHarness({
            envInfo: null,
            wsState: {
                state: 'partial',
                error: 'Skipped symbolic link /repo/link.m during MATLAB workspace discovery',
                failedFiles: [toCanonicalFileUri('/repo/broken.m')],
                skippedFiles: [toCanonicalFileUri('/repo/large.m')]
            }
        })
        const uri = h.addFile('/repo/main.m', 'function out = main(k)\ns = struct();\ns.value = 3;\nout = s.value;\nv = s.(k);\nend')
        const usages = await h.provider.handleFieldPathUsagesWithStatusRequest({
            target: h.target(uri, 3, 8)
        }, h.documentManager)
        const shape = await h.provider.handleStructShapeWithStatusRequest({
            target: h.target(uri, 3, 6), maxDepth: 4, siteMode: 'sampled'
        }, h.documentManager)

        for (const result of [usages, shape]) {
            assert.ok(result.outcome === 'analyzed')
            assert.strictEqual(result.unresolvedCandidateCount, 1)
            assert.strictEqual(result.unresolvedCandidates[0].category, 'reader')
            assert.doesNotMatch(JSON.stringify(result), /link\.m/)
            const isShape = 'fields' in result
            const affects = isShape ? ['produced', 'consumed'] : ['producer', 'reader', 'existence_check']
            const expected = ['failed_files', 'skipped_files', 'workspace_discovery', 'release_unavailable']
                .map(kind => ({ kind, affects }))
            expected.push({ kind: 'unresolved_candidates', affects: [isShape ? 'consumed' : 'reader'] })
            assert.strictEqual(result.coverageCauses.length, expected.length)
            assert.deepStrictEqual(new Set([...result.coverageCauses]), new Set(expected))
        }
    })

    it('includes sources referenced only by sampled candidates in both analyses', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/main.m', 'function out = main()\ns = struct();\ns.value = 3;\nout = s.value;\nend')
        const digests = new Map<string, string>()
        for (let i = 0; i < 41; i++) {
            const src = `function x = other${i}(cfg)\nx = cfg.(\nend`
            const helper = h.addFile(`/repo/other${i}.m`, src, { openInEditor: false })
            digests.set(helper, computeSourceDigest(src))
        }
        const target = h.target(uri, 3, 8)
        const usage = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        const shape = await h.provider.handleStructShapeWithStatusRequest({
            target: h.target(uri, 3, 6), maxDepth: 4, siteMode: 'sampled'
        }, h.documentManager)
        for (const result of [usage, shape]) {
            assert.ok(result.outcome === 'analyzed')
            assert.ok(result.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))
            assert.strictEqual(result.unresolvedCandidateCount, 41)
            assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.sourceId), Array.from({ length: 40 }, (_, i) => i + 1))
            assert.deepStrictEqual(result.sources, [
                target.source,
                ...Array.from(digests.keys()).sort().slice(0, 40).map(uri => ({
                    uri, lifecycleState: 'closed', rawByteSha256: digests.get(uri)
                }))
            ])
        }
    })

    it('retains coverage for the only existence check when it falls outside the usage sample', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/build.m', [
            'function cfg = build(key)',
            'cfg = struct(\'value\', 1);',
            ...Array<string>(41).fill('y = cfg.value;'),
            'x = last(cfg, key);',
            'x = first(cfg, key);',
            'x = first(cfg, key);',
            ...Array<string>(39).fill('x = cfg.(key);'),
            'end'
        ].join('\n'))
        const first = h.addFile('/repo/first.m', 'function x = first(cfg, key)\nx = cfg.(key);\nend')
        const last = h.addFile('/repo/last.m', 'function x = last(cfg, key)\nx = isfield(cfg, key);\nend')
        h.setOnResolvePath(name => {
            if (name === 'first') return makeResolvedPathResult(first)
            if (name === 'last') return makeResolvedPathResult(last)
            return { status: 'not_found' }
        })

        const target = h.target(uri, 2, 8)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.ok(result.outcome === 'analyzed')
        assert.strictEqual(result.unresolvedCandidateCount, 41)
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.sourceId), [...Array<number>(39).fill(0), 1])
        assert.deepStrictEqual(result.sources.map(s => s.uri), [uri, first])
        assert.deepStrictEqual(result.query, {
            sourceId: 0,
            range: { start: { line: 2, character: 8 }, end: { line: 2, character: 13 } },
            rootVariable: 'cfg',
            segments: ['value'],
            enclosingScope: 'build',
            origins: ['build#struct@2']
        })
        assert.deepStrictEqual(result.siteContexts, [
            { sourceId: 0, expression: 'struct(\'value\', 1)', enclosingScope: 'build', syntaxKind: 'struct_literal', conditional: false },
            { sourceId: 0, expression: 'cfg.value', enclosingScope: 'build', syntaxKind: 'dotted_read', conditional: false }
        ])
        assert.deepStrictEqual(result.producers, [{
            contextId: 0,
            range: { start: { line: 1, character: 14 }, end: { line: 1, character: 19 } },
            matchRole: 'exact',
            originLabel: 'build#struct'
        }])
        assert.deepStrictEqual(result.readers, Array.from({ length: 41 }, (_, i) => ({
            contextId: 1,
            range: { start: { line: i + 2, character: 8 }, end: { line: i + 2, character: 13 } },
            matchRole: 'exact'
        })))
        assert.deepStrictEqual(result.coverageCauses, [
            { kind: 'unresolved_candidates', affects: ['reader', 'existence_check'] }
        ])
    })

    it('samples direct reads before unlinked workspace reads even when their URIs sort last', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/main.m', [
            'function cfg = main(key)',
            'cfg = struct(\'value\', 1);',
            'y = cfg.value;',
            ...Array<string>(40).fill('x = cfg.(key);'),
            'end'
        ].join('\n'))
        h.addFile('/repo/another.m', 'function y = another(cfg, key)\ny = cfg.(key);\nend')

        const target = h.target(uri, 2, 8)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.ok(result.outcome === 'analyzed')
        assert.strictEqual(result.unresolvedCandidateCount, 41)
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.sourceId), Array<number>(40).fill(0))
        assert.deepStrictEqual(result.sources, [target.source])
    })

    for (const operation of ['usages', 'shape']) {
        it('prioritizes direct reads over workspace diagnostics for ' + operation, async () => {
            const h = createFieldAnalysisProviderHarness()
            const uri = h.addFile('/repo/main.m', [
                'function cfg = main(key)',
                'cfg = struct(\'value\', 1);',
                'y = cfg.value;',
                ...Array<string>(40).fill('x = cfg.(key);'),
                'end'
            ].join('\n'))
            h.addFile('/repo/another.m', 'function y = another()\nspmd\ny = 1;\nend\nend')

            const target = operation === 'usages' ? h.target(uri, 2, 8) : h.target(uri, 1, 0)
            const result = operation === 'usages'
                ? await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
                : await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)

            assert.ok(result.outcome === 'analyzed')
            assert.strictEqual(result.unresolvedCandidateCount, 41)
            assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.sourceId), Array<number>(40).fill(0))
            assert.deepStrictEqual(result.sources, [target.source])
            assert.deepStrictEqual(result.coverageCauses, [{
                kind: 'unresolved_candidates',
                affects: operation === 'usages' ? ['producer', 'reader', 'existence_check'] : ['produced', 'consumed']
            }])
        })
    }

    it('counts distinct usage categories at the same dynamic write', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/build.m', 'function cfg = build(key)\ncfg = struct(\'value\', 1);\ny = cfg.value;\ncfg.(key) = 3;\nend')
        const target = h.target(uri, 2, 8)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)

        assert.ok(result.outcome === 'analyzed')
        assert.strictEqual(result.unresolvedCandidateCount, 2)
        const [first, second] = result.unresolvedCandidates
        assert.deepStrictEqual(first.range, second.range)
        assert.deepStrictEqual(new Set([first.category, second.category]), new Set(['reader', 'existence_check']))
        assert.strictEqual('reason' in first, false)
        assert.strictEqual('reason' in second, false)
    })

    it('deduplicates FieldCandidates structurally independent of prose reason and preserves direct precedence', () => {
        const cands = new FieldCandidates()
        const range = { start: { line: 2, character: 4 }, end: { line: 2, character: 12 } }
        cands.add({
            uri: 'file:///repo/build.m',
            range,
            expression: 'cfg.(k)',
            category: 'reader',
            kind: 'dynamic_field_access',
            reason: 'Unlinked prose one.'
        }, 'unlinked')
        cands.add({
            uri: 'file:///repo/build.m',
            range,
            expression: 'cfg.(k)',
            category: 'reader',
            kind: 'dynamic_field_access',
            reason: 'Direct prose two.'
        }, 'direct')
        assert.strictEqual(cands.size, 1)
        assert.deepStrictEqual(cands.breakdown(), { 'direct/reader/dynamic_field_access': 1 })
    })

    it('excludes a helper without committed evidence and preserves verified locations', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const src = 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend'
        const helper = h.addFile('/repo/makeConfig.m', src, { openInEditor: false })
        h.setOnResolvePath(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        h.fileInfoIndex.commitCodeInfo(helper, buildFunctionCodeInfo(src), undefined, src)

        const target = h.target(uri, 2, 10)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.ok(result.outcome === 'analyzed')
        assert.ok(result.coverageCauses.some(cause => cause.kind === 'failed_files'))
        assert.deepStrictEqual(result.failedFiles, [helper])
        assert.deepStrictEqual(result.sources, [target.source])
        assert.deepStrictEqual(result.readers.map(site => result.siteContexts[site.contextId].sourceId), [0])
        assert.deepStrictEqual(result.producers, [])
    })

    it('refreshes producers after a watched helper changes during path synchronization', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const helper = h.addFile('/repo/makeConfig.m', 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend', { openInEditor: false })
        h.setOnResolvePath(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })

        // A watcher invalidates the old parse before its asynchronous disk read can finish.
        h.setOnEnsurePathReady(attempt => {
            if (attempt !== 1) return
            h.fileInfoIndex.invalidateForDiskMutation(helper)
            h.setWorkspaceState({ mutationEpoch: attempt + 1 })
        })
        h.setOnEnsureWorkspaceIndexed((attempt, state) => {
            if (attempt === 2) h.commitClosedFile(helper, 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 20;\nend')
            return state
        })

        const result = await h.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h.target(uri, 2, 10) }, h.documentManager
        )
        assert.ok(result.outcome === 'analyzed')
        assert.deepStrictEqual(result.coverageCauses, [])
        assert.deepStrictEqual(result.producers.map(site => result.siteContexts[site.contextId].expression), ['cfg.value = 20'])
        assert.strictEqual(h.ensureWorkspaceIndexedStub.callCount, 2)
    })

    it('throws RequestFailed when MATLAB is unavailable and returns unsupported when indexWorkspace=false or wsState=idle', async () => {
        const h1 = createFieldAnalysisProviderHarness({ matlabAvailable: false })
        const u1 = h1.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')
        await assert.rejects(
            async () => await h1.provider.handleFieldPathUsagesWithStatusRequest(
                { target: h1.target(u1, 1, 2) },
                h1.documentManager
            ),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed
        )
        sinon.restore()

        const h2 = createFieldAnalysisProviderHarness({ indexWorkspace: false })
        const u2 = h2.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')
        const r2 = await h2.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h2.target(u2, 1, 2) },
            h2.documentManager
        )
        assert.ok(r2.outcome === 'unsupported')
        assert.match(r2.reason, /indexWorkspace/)
        assert.deepStrictEqual(r2, { outcome: 'unsupported', reason: r2.reason, failedFiles: [], skippedFiles: [] })
        sinon.restore()

        const h3 = createFieldAnalysisProviderHarness({ wsState: { state: 'idle' } })
        const u3 = h3.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')
        const r3 = await h3.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h3.target(u3, 1, 2) },
            h3.documentManager
        )
        assert.ok(r3.outcome === 'unsupported')
    })

    it('propagates workspace cancellation without retrying field analysis', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')
        const cancelled = new ResponseError(LSPErrorCodes.RequestCancelled, 'Indexing cancelled')
        h.ensureWorkspaceIndexedStub.rejects(cancelled)
        await assert.rejects(h.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h.target(uri, 1, 2) }, h.documentManager
        ), (error: unknown) => error === cancelled)
        assert.strictEqual(h.ensureWorkspaceIndexedStub.callCount, 1)
    })

    it('flushes all open docs, throws on failed workspace indexing or repeated snapshot mutation, and downgrades all categories on failedFiles/missingReleaseEnv', async () => {
        const hFail = createFieldAnalysisProviderHarness({ wsState: { state: 'failed', error: 'disk error' } })
        const uFail = hFail.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')
        await assert.rejects(
            async () => await hFail.provider.handleFieldPathUsagesWithStatusRequest(
                { target: hFail.target(uFail, 1, 2) },
                hFail.documentManager
            ),
            /disk error/
        )
        sinon.restore()

        const hMut = createFieldAnalysisProviderHarness({
            onResolvePath: undefined
        })
        const uMut = hMut.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend')
        hMut.setOnGetPathEpoch(() => hMut.bumpPathEpoch())
        await assert.rejects(
            async () => await hMut.provider.handleFieldPathUsagesWithStatusRequest(
                { target: hMut.target(uMut, 3, 6) },
                hMut.documentManager
            ),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(hMut.ensureAllOpenStub.callCount, 2)
        sinon.restore()

        const hPartial = createFieldAnalysisProviderHarness({
            envInfo: null,
            wsState: { failedFiles: [toCanonicalFileUri('/repo/broken.m')] }
        })
        const uPart = hPartial.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend')
        const rPart = await hPartial.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hPartial.target(uPart, 3, 6) },
            hPartial.documentManager
        )
        assert.ok(rPart.outcome === 'analyzed')
        const affects = ['producer', 'reader', 'existence_check']
        assert.deepStrictEqual(new Set(rPart.coverageCauses), new Set([
            { kind: 'failed_files', affects },
            { kind: 'release_unavailable', affects }
        ]))
        assert.strictEqual(rPart.failedFiles.length, 1)
    })

    it('downgrades all categories on partial workspace discovery with empty failed/skipped arrays and refreshes workspace roots on retry (#4, #19)', async () => {
        // #4: wsState.state === 'partial' with empty failedFiles/skippedFiles must downgrade ALL categories
        const hDisc = createFieldAnalysisProviderHarness({
            wsState: {
                state: 'partial',
                error: 'Directory scan permission denied',
                failedFiles: [],
                skippedFiles: []
            }
        })
        const uDisc = hDisc.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend')
        const rDisc = await hDisc.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hDisc.target(uDisc, 3, 6) },
            hDisc.documentManager
        )
        assert.ok(rDisc.outcome === 'analyzed')
        assert.deepStrictEqual(rDisc.coverageCauses, [
            { kind: 'workspace_discovery', affects: ['producer', 'reader', 'existence_check'] }
        ])
        assert.strictEqual(rDisc.unresolvedCandidateCount, 0)
        assert.doesNotMatch(JSON.stringify(rDisc), /Directory scan permission denied/)
        sinon.restore()

        const hFallback = createFieldAnalysisProviderHarness({ wsState: { state: 'partial', failedFiles: [], skippedFiles: [] } })
        const uFallback = hFallback.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend')
        const rFallback = await hFallback.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hFallback.target(uFallback, 3, 6) }, hFallback.documentManager
        )
        assert.ok(rFallback.outcome === 'analyzed')
        assert.deepStrictEqual(rFallback.coverageCauses, [
            { kind: 'workspace_discovery', affects: ['producer', 'reader', 'existence_check'] }
        ])
        sinon.restore()

        // #19: Rebuilds workspace roots inside each retry attempt when workspace folders change between attempts
        const hRetry = createFieldAnalysisProviderHarness()
        const uRetry = hRetry.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend')
        hRetry.setOnGetWorkspaceFolderUris((callCount) => callCount === 1
            ? [toCanonicalFileUri('/repo')]
            : [toCanonicalFileUri('/repo'), toCanonicalFileUri('/extra')]
        )
        hRetry.setOnEnsurePathReady((attempt) => (attempt === 1 ? 1 : 2))
        // Attempt 1 captures pathEpoch=1 and verification observes 2 -> retry; attempt 2 captures 2 and observes 2 -> succeeds.
        hRetry.setOnGetPathEpoch(() => 2)

        const rRetry = await hRetry.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hRetry.target(uRetry, 3, 6) },
            hRetry.documentManager
        )
        assert.ok(rRetry.outcome === 'analyzed')
        assert.deepStrictEqual(rRetry.coverageCauses, [])
        assert.strictEqual(rRetry.unresolvedCandidateCount, 0)
        assert.strictEqual(hRetry.getWorkspaceFolderCallCount(), 2, 'getWorkspaceFolderUris must be called on each retry attempt')
        assert.ok(hRetry.getPathEpochCallCount() >= 2)
    })

    it('completes stable input in one preparation pass and retries once with fresh cross-file source evidence', async () => {
        const consumerSrc = [
            'function out = consumer()',
            'cfg = makeConfig();',
            'out = cfg.value;',
            'end'
        ].join('\n')
        const helperV1 = [
            'function cfg = makeConfig()',
            'cfg = struct();',
            'cfg.oldField = 1;',
            'cfg.value = 10;',
            'end'
        ].join('\n')
        const helperV2 = [
            'function cfg = makeConfig()',
            'cfg = struct();',
            'cfg.newField = 2;',
            'cfg.extra = 3;',
            'cfg.value = 20;',
            'end'
        ].join('\n')

        const hStable = createFieldAnalysisProviderHarness()
        const consumerUri = hStable.addFile('/repo/consumer.m', consumerSrc)
        hStable.addFile('/repo/unrelated.m', 'function unrelated()\nend')
        const helperUri = hStable.addFile('/repo/makeConfig.m', helperV1, { openInEditor: false })
        hStable.setOnResolvePath((name) => name === 'makeConfig'
            ? makeResolvedPathResult(helperUri)
            : { status: 'not_found' }
        )

        const stableRes = await hStable.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hStable.target(consumerUri, 2, 10) },
            hStable.documentManager
        )
        assert.ok(stableRes.outcome === 'analyzed')
        assert.deepStrictEqual(stableRes.coverageCauses, [])
        assert.deepStrictEqual(stableRes.sources, [
            hStable.target(consumerUri, 2, 10).source,
            { uri: helperUri, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperV1) }
        ])
        assert.strictEqual(hStable.ensureAllOpenStub.callCount, 1)
        assert.strictEqual(hStable.ensureWorkspaceIndexedStub.callCount, 1)
        assert.strictEqual(hStable.ensurePathReadyStub.callCount, 1)
        assert.deepStrictEqual(stableRes.siteContexts.map(context => context.sourceId), [1, 0])
        assert.deepStrictEqual(stableRes.producers.map(site => [site.contextId, site.range.start.line]), [[0, 3]])
        assert.deepStrictEqual(stableRes.readers.map(site => [site.contextId, site.range.start.line]), [[1, 2]])
        sinon.restore()

        const hRetry = createFieldAnalysisProviderHarness()
        const retryConsumerUri = hRetry.addFile('/repo/consumer.m', consumerSrc)
        const retryHelperUri = hRetry.addFile('/repo/makeConfig.m', helperV1, { openInEditor: false })
        let invalidatedOnce = false
        hRetry.setOnResolvePath((name) => {
            if (name === 'makeConfig') {
                if (!invalidatedOnce) {
                    invalidatedOnce = true
                    hRetry.commitClosedFile(retryHelperUri, helperV2)
                }
                return makeResolvedPathResult(retryHelperUri)
            }
            return { status: 'not_found' }
        })

        const retryRes = await hRetry.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hRetry.target(retryConsumerUri, 2, 10) },
            hRetry.documentManager
        )
        assert.ok(retryRes.outcome === 'analyzed')
        assert.deepStrictEqual(retryRes.coverageCauses, [])
        assert.deepStrictEqual(retryRes.sources, [
            hRetry.target(retryConsumerUri, 2, 10).source,
            { uri: retryHelperUri, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperV2) }
        ])
        assert.strictEqual(hRetry.ensureAllOpenStub.callCount, 2)
        assert.strictEqual(hRetry.ensureWorkspaceIndexedStub.callCount, 2)
        assert.strictEqual(hRetry.ensurePathReadyStub.callCount, 2)
        assert.deepStrictEqual(retryRes.siteContexts.map(context => context.sourceId), [1, 0])
        assert.deepStrictEqual(retryRes.producers.map(site => [site.contextId, site.range.start.line]), [[0, 4]])
        assert.deepStrictEqual(retryRes.readers.map(site => [site.contextId, site.range.start.line]), [[1, 2]])
    })

    it('rejects an unbound field request before connecting to MATLAB', async () => {
        const h = createFieldAnalysisProviderHarness({ matlabAvailable: false })
        await assert.rejects(
            h.provider.handleFieldPathUsagesWithStatusRequest({
                textDocument: { uri: toCanonicalFileUri('/repo/a.m') },
                position: { line: 1, character: 2 }
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
        )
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
            h.provider.handleFieldPathUsagesWithStatusRequest({
                target: h.target(uri, 3, 11)
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensurePathReadyStub.callCount, 1)
    })

    it('keeps attempt budgets independent for interleaved requests using deferred readiness boundaries', async () => {
        const h = createFieldAnalysisProviderHarness()
        const srcA = 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend'
        const srcB = 'function b()\nt = struct();\nt.y = 2;\nw = t.y;\nend'
        const uriA = h.addFile('/repo/a.m', srcA)
        const uriB = h.addFile('/repo/b.m', srcB)

        const req1Attempt1Gate = createDeferred<number>()
        const req2Attempt1Gate = createDeferred<number>()
        const req1Attempt2Gate = createDeferred<number>()
        const bothEnteredAttempt1 = createDeferred<undefined>()
        const req1EnteredAttempt2 = createDeferred<undefined>()

        const pathReadyEntered: number[] = []
        h.setOnEnsurePathReady(async (callNum) => {
            pathReadyEntered.push(callNum)
            if (pathReadyEntered.length === 2) {
                bothEnteredAttempt1.resolve(undefined)
            }
            if (callNum === 1) {
                return await req1Attempt1Gate.promise
            }
            if (callNum === 2) {
                return await req2Attempt1Gate.promise
            }
            if (callNum === 3) {
                req1EnteredAttempt2.resolve(undefined)
                return await req1Attempt2Gate.promise
            }
            throw new Error(`Unexpected extra ensurePathReady call: ${callNum}`)
        })

        const p1 = h.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h.target(uriA, 3, 6) },
            h.documentManager
        )
        const p2 = h.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h.target(uriB, 3, 6) },
            h.documentManager
        )

        await bothEnteredAttempt1.promise
        assert.deepStrictEqual(pathReadyEntered, [1, 2])

        // Request 1 finishes attempt 1 with stale pathEpoch 1 while live pathEpoch is 2 -> forces retry.
        // Request 2 finishes attempt 1 with current pathEpoch 2 -> completes on its first attempt!
        h.setPathEpoch(2)
        req1Attempt1Gate.resolve(1)
        req2Attempt1Gate.resolve(2)

        const res2 = await p2
        assert.ok(res2.outcome === 'analyzed')
        assert.deepStrictEqual(res2.coverageCauses, [])
        assert.strictEqual(res2.producers.length, 1)
        assert.deepStrictEqual(res2.sources.map(source => source.uri), [uriB])
        assert.strictEqual(res2.siteContexts[res2.producers[0].contextId].sourceId, 0)

        // Wait for request 1 to enter attempt 2, then bump pathEpoch to 3 so attempt 2 exhausts its budget.
        await req1EnteredAttempt2.promise
        h.setPathEpoch(3)
        req1Attempt2Gate.resolve(2)

        await assert.rejects(
            async () => await p1,
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        // Request 1 used 2 attempts + Request 2 used 1 attempt = 3 total preparation passes.
        assert.strictEqual(h.ensureAllOpenStub.callCount, 3)
        assert.strictEqual(h.ensurePathReadyStub.callCount, 3)
    })

    it('reuses a frozen snapshot-keyed workspace field solve across usage, shape, and dotted-prefix queries with byte-identical results and invalidates on pathEpoch/disconnect', async () => {
        const srcA = [
            'function out = buildNested()',
            '    cfg.nested.alpha = 1;',
            '    cfg.nested.beta = 2;',
            '    out = cfg.nested.alpha;',
            'end'
        ].join('\n')
        const srcB = [
            'function y = readOther()',
            '    s.x = 10;',
            '    y = s.x;',
            'end'
        ].join('\n')
        const h = createFieldAnalysisProviderHarness()
        const uriA = h.addFile('/repo/buildNested.m', srcA)
        const uriB = h.addFile('/repo/readOther.m', srcB)

        const { buildWorkspaceFieldSolveCache, describeStructShape, findFieldPathUsages } = await import('../../../src/indexing/FieldPathEngine')
        const eligibleKeys = new Set([canonicalFileKey(uriA), canonicalFileKey(uriB)])
        const deps = {
            fileInfoIndex: h.fileInfoIndex,
            pathResolver: h.pathResolver,
            pathEpoch: 1,
            isUriInWorkspace: () => true,
            inheritNestedImports: true
        }
        const cached = await buildWorkspaceFieldSolveCache({
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps
        })
        assert.strictEqual(cached.graph.isFrozen(), true)
        const frozenNodeCount = cached.graph.nodes.size

        // Dotted-prefix shape query (`cfg.nested`) on frozen cached graph MUST match uncached solve byte-for-byte
        // and MUST NOT mutate `cached.graph`!
        const dottedCached = await describeStructShape({
            targetUri: uriA,
            position: { line: 1, character: 9 },
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            maxDepth: 4,
            siteMode: 'sampled',
            cachedSolve: cached,
            deps
        })
        const dottedUncached = await describeStructShape({
            targetUri: uriA,
            position: { line: 1, character: 9 },
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            maxDepth: 4,
            siteMode: 'sampled',
            deps
        })
        assert.deepStrictEqual(dottedCached, dottedUncached)
        assert.strictEqual(cached.graph.nodes.size, frozenNodeCount)

        // Cross-file usage query (`s.x` in file B) on the SAME cached solve matches uncached solve verbatim
        const usageCached = await findFieldPathUsages({
            targetUri: uriB,
            position: { line: 2, character: 10 },
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            cachedSolve: cached,
            deps
        })
        const usageUncached = await findFieldPathUsages({
            targetUri: uriB,
            position: { line: 2, character: 10 },
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps
        })
        assert.deepStrictEqual(usageCached, usageUncached)
        assert.strictEqual(cached.graph.nodes.size, frozenNodeCount)

        // Provider-level reuse & invalidation across pathEpoch change and explicit invalidateCache()
        const pUsage = await h.provider.handleFieldPathUsagesWithStatusRequest({ target: h.target(uriB, 2, 10) }, h.documentManager)
        const pShape = await h.provider.handleStructShapeWithStatusRequest(
            { target: h.target(uriA, 1, 9), maxDepth: 4, siteMode: 'sampled' },
            h.documentManager
        )
        assert.strictEqual(pUsage.outcome, 'analyzed')
        assert.strictEqual(pShape.outcome, 'analyzed')
        h.provider.invalidateCache()
        h.setPathEpoch(2)
        const pShapeAfter = await h.provider.handleStructShapeWithStatusRequest(
            { target: h.target(uriA, 1, 9), maxDepth: 4, siteMode: 'sampled' },
            h.documentManager
        )
        assert.deepStrictEqual(pShapeAfter, pShape)
    })

    it('deduplicates repeated helper specialization cursors in the cached workspace solve with byte-identical results', async () => {
        const helperSrc = [
            'function y = readVal(s)',
            '    y = s.val;',
            'end'
        ].join('\n')
        const callerLines = ['function out = callMany()', '    out = 0;']
        for (let i = 0; i < 20; i++) {
            callerLines.push(`    s${i} = struct('val', ${i});`)
            callerLines.push(`    out = out + readVal(s${i});`)
        }
        callerLines.push('end')
        const h = createFieldAnalysisProviderHarness()
        const helperUri = h.addFile('/repo/readVal.m', helperSrc)
        const callerUri = h.addFile('/repo/callMany.m', callerLines.join('\n'))
        h.setOnResolvePath(name => (name === 'readVal' ? makeResolvedPathResult(helperUri) : { status: 'not_found' }))

        const { buildWorkspaceFieldSolveCache, findFieldPathUsages } = await import('../../../src/indexing/FieldPathEngine')
        const eligibleKeys = new Set([canonicalFileKey(helperUri), canonicalFileKey(callerUri)])
        const deps = {
            fileInfoIndex: h.fileInfoIndex,
            pathResolver: {
                resolvePath: async (name: string) => (name === 'readVal' ? makeResolvedPathResult(helperUri) : { status: 'not_found' as const })
            } as unknown as Parameters<typeof buildWorkspaceFieldSolveCache>[0]['deps']['pathResolver'],
            pathEpoch: 1,
            isUriInWorkspace: () => true,
            inheritNestedImports: true
        }
        const cached = await buildWorkspaceFieldSolveCache({
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps
        })
        assert.strictEqual(cached.cursorMapTruncated, false)
        const helperBucket = cached.cursorsByFileKey.get(canonicalFileKey(helperUri))
        assert.ok(helperBucket != null)
        // `s.val` on line 1 is deduplicated into one merged usage cursor regardless of 20 call sites
        const valCursors = helperBucket.usage.filter(c => c.range.start.line === 1 && c.path.join('.') === 'val')
        assert.strictEqual(valCursors.length, 1)

        const cachedUsage = await findFieldPathUsages({
            targetUri: helperUri,
            position: { line: 1, character: 10 },
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            cachedSolve: cached,
            deps
        })
        const uncachedUsage = await findFieldPathUsages({
            targetUri: helperUri,
            position: { line: 1, character: 10 },
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps
        })
        assert.deepStrictEqual(cachedUsage, uncachedUsage)
    })

    it('isolates cache keys by workspaceRootPaths, evicts resolver-error solves, invalidates in-flight generations, and drops truncated solves for both builder and concurrent waiters (M20/M23/L10)', async () => {
        const FieldPathEngine = await import('../../../src/indexing/FieldPathEngine')
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')

        // M23: computeSnapshotSolveKey differs when workspaceRootPaths changes
        const fakeSnap = {
            workspaceEpoch: 1,
            mutationEpoch: 1,
            indexContentRevision: 1,
            pathEpoch: 1,
            resolverCacheEpoch: 1,
            openFiles: new Map([[canonicalFileKey(uri), { version: 1, generation: 1 }]])
        }
        const computeKey = (h.provider as unknown as {
            computeSnapshotSolveKey: (...args: unknown[]) => string
        }).computeSnapshotSolveKey.bind(h.provider)
        const key1 = computeKey(fakeSnap, new Set([canonicalFileKey(uri)]), [], [], ['/repo'], true, false, false)
        const key2 = computeKey(fakeSnap, new Set([canonicalFileKey(uri)]), [], [], ['/other-repo'], true, false, false)
        assert.notStrictEqual(key1, key2)

        // M20: real solver encountering a PathResolver error returns hadResolverErrors=true -> provider returns undefined and does not cache
        const cfgUri = h.addFile('/repo/makeCfg.m', 'function s = makeCfg()\ns.x = 1;\nend')
        const errUri = h.addFile('/repo/callerErr.m', 'function y = callerErr()\ns = makeCfg();\ny = s.x;\nend')
        let resolveAttempts = 0
        const errGetOrBuild = (
            h.provider as unknown as {
                getOrBuildWorkspaceSolve: (key: string, opts: Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]) => Promise<unknown>
            }
        ).getOrBuildWorkspaceSolve.bind(h.provider)
        const errSolveOpts: Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0] = {
            eligibleKeys: new Set([canonicalFileKey(errUri), canonicalFileKey(cfgUri)]),
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps: {
                fileInfoIndex: h.fileInfoIndex,
                pathResolver: {
                    resolvePath: async () => {
                        resolveAttempts += 1
                        return { status: 'error' as const, message: 'transient MVM failure' }
                    }
                } as unknown as Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]['deps']['pathResolver'],
                pathEpoch: 1,
                isUriInWorkspace: () => true,
                inheritNestedImports: true
            }
        }
        assert.strictEqual(await errGetOrBuild('err-key', errSolveOpts), undefined)
        const attemptsAfterFirst = resolveAttempts
        assert.ok(attemptsAfterFirst >= 1)
        assert.strictEqual(await errGetOrBuild('err-key', errSolveOpts), undefined)
        assert.ok(resolveAttempts > attemptsAfterFirst, 'Expected hadResolverErrors solve to be evicted, not cached')

        // L10: concurrent waiter joining an in-flight solve that finishes with cursorMapTruncated=true MUST receive undefined
        const provPriv = h.provider as unknown as {
            latestSolve: {
                key: string
                promise: Promise<Awaited<ReturnType<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>>>
                cts?: CancellationTokenSource
                activeWaiters: number
                settled: boolean
                cancelled: boolean
                invalidated: boolean
            } | null
            getOrBuildWorkspaceSolve: (key: string, opts: unknown, token?: CancellationToken) => Promise<unknown>
        }
        let releaseTrunc!: () => void
        const gateTrunc = new Promise<void>(resolve => { releaseTrunc = resolve })
        provPriv.latestSolve = {
            key: 'trunc-key',
            promise: gateTrunc.then(() => ({
                graph: {} as never,
                cursorsByFileKey: new Map(),
                cursorMapTruncated: true,
                hadResolverErrors: false,
                scopeByKey: new Map(),
                unresolvedCandidates: [],
                failedFiles: [],
                skippedFiles: []
            }) as unknown as Awaited<ReturnType<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>>),
            activeWaiters: 0,
            settled: false,
            cancelled: false,
            invalidated: false
        }
        const pWaiter = provPriv.getOrBuildWorkspaceSolve('trunc-key', {})
        releaseTrunc()
        assert.strictEqual(await pWaiter, undefined, 'Concurrent waiter must receive undefined when cursorMapTruncated=true')

        // M23: invalidateCache() during an in-flight solve causes waiters to receive undefined (generation mismatch)
        let releaseInv!: () => void
        const gateInv = new Promise<void>(resolve => { releaseInv = resolve })
        provPriv.latestSolve = {
            key: 'inv-key',
            promise: gateInv.then(() => ({
                graph: {} as never,
                cursorsByFileKey: new Map(),
                cursorMapTruncated: false,
                hadResolverErrors: false,
                scopeByKey: new Map(),
                unresolvedCandidates: [],
                failedFiles: [],
                skippedFiles: []
            }) as unknown as Awaited<ReturnType<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>>),
            activeWaiters: 0,
            settled: false,
            cancelled: false,
            invalidated: false
        }
        const pInFlight = provPriv.getOrBuildWorkspaceSolve('inv-key', {})
        h.provider.invalidateCache()
        releaseInv()
        assert.strictEqual(await pInFlight, undefined, 'Invalidated in-flight solve must not be returned')
    })

    it('ref-counts concurrent latestSolve cancellation, handles pre-cancelled tokens, isolates invalidateCache, and races ensureWorkspaceIndexed', async () => {
        const FieldPathEngine = await import('../../../src/indexing/FieldPathEngine')
        const h = createFieldAnalysisProviderHarness()
        const helperUri = h.addFile('/repo/makeCfg.m', 'function s = makeCfg()\ns.x = 1;\nend')
        const callerUri = h.addFile('/repo/caller.m', 'function y = caller()\ns = makeCfg();\ny = s.x;\nend')
        const eligibleKeys = new Set([canonicalFileKey(callerUri), canonicalFileKey(helperUri)])

        // 1. Pre-cancelled CancellationToken.Cancelled (Event.None) rejects immediately without invoking solver
        let resolverCalls = 0
        const solveOpts = (onResolve?: (token?: CancellationToken) => Promise<void>) => ({
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps: {
                fileInfoIndex: h.fileInfoIndex,
                pathResolver: {
                    resolvePath: async (name: string) => {
                        resolverCalls += 1
                        if (onResolve != null) await onResolve()
                        if (name === 'makeCfg') return makeResolvedPathResult(helperUri)
                        return { status: 'not_found' as const }
                    }
                } as unknown as Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]['deps']['pathResolver'],
                pathEpoch: 1,
                isUriInWorkspace: () => true,
                inheritNestedImports: true
            }
        })
        const provPriv = h.provider as unknown as {
            latestSolve: {
                key: string
                cts?: CancellationTokenSource
                activeWaiters: number
                settled: boolean
                cancelled: boolean
                invalidated: boolean
            } | null
            getOrBuildWorkspaceSolve: (
                key: string,
                opts: Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0],
                token?: CancellationToken
            ) => Promise<unknown>
        }

        await assert.rejects(
            () => provPriv.getOrBuildWorkspaceSolve('pre-cancel-key', solveOpts(), CancellationToken.Cancelled),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        assert.strictEqual(resolverCalls, 0, 'Pre-cancelled token must not start workspace solve')
        assert.strictEqual(provPriv.latestSolve, null)

        // 2. Concurrent waiters: cancelling waiter 1 must NOT cancel underlying solve while waiter 2 is active
        const gate = createDeferred<void>()
        const entered = createDeferred<void>()
        const optsShared = solveOpts(async () => {
            entered.resolve()
            await gate.promise
        })
        const cts1 = new CancellationTokenSource()
        const cts2 = new CancellationTokenSource()
        const p1 = provPriv.getOrBuildWorkspaceSolve('shared-key', optsShared, cts1.token)
        await entered.promise
        const p2 = provPriv.getOrBuildWorkspaceSolve('shared-key', optsShared, cts2.token)
        const sharedEntry = provPriv.latestSolve
        assert.ok(sharedEntry != null && sharedEntry.activeWaiters === 2)

        cts1.cancel()
        await assert.rejects(
            () => p1,
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        assert.strictEqual(sharedEntry.cts?.token.isCancellationRequested, false, 'Underlying solve must keep running for active waiter 2')
        assert.strictEqual(sharedEntry.activeWaiters, 1)

        gate.resolve()
        const solved2 = await p2
        assert.ok(solved2 != null && typeof solved2 === 'object' && 'graph' in solved2)
        assert.strictEqual(sharedEntry.settled, true)
        cts1.dispose()
        cts2.dispose()

        // 3. Last waiter cancelling cancels underlying solve cts and evicts latestSolve cleanly
        const gateAll = createDeferred<void>()
        const enteredAll = createDeferred<void>()
        const ctsOnly = new CancellationTokenSource()
        const pOnly = provPriv.getOrBuildWorkspaceSolve('cancel-all-key', solveOpts(async () => {
            enteredAll.resolve()
            await gateAll.promise
        }), ctsOnly.token)
        await enteredAll.promise
        const allEntry = provPriv.latestSolve
        assert.ok(allEntry != null)
        ctsOnly.cancel()
        await assert.rejects(
            () => pOnly,
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        assert.strictEqual(allEntry.cts?.token.isCancellationRequested, true, 'Underlying solve must be cancelled once last waiter cancels')
        assert.strictEqual(provPriv.latestSolve, null)
        gateAll.resolve()
        await new Promise(resolve => setImmediate(resolve))
        ctsOnly.dispose()

        // 4. invalidateCache() cancels in-flight cts WITHOUT reporting RequestCancelled to an uncancelled waiter
        const gateInv = createDeferred<void>()
        const enteredInv = createDeferred<void>()
        const ctsUncancelled = new CancellationTokenSource()
        const pInv = provPriv.getOrBuildWorkspaceSolve('invalidate-key', solveOpts(async () => {
            enteredInv.resolve()
            await gateInv.promise
        }), ctsUncancelled.token)
        await enteredInv.promise
        const invEntry = provPriv.latestSolve
        assert.ok(invEntry != null)
        h.provider.invalidateCache()
        assert.strictEqual(invEntry.invalidated, true)
        assert.strictEqual(invEntry.cts?.token.isCancellationRequested, true)
        gateInv.resolve()
        assert.strictEqual(await pInv, undefined, 'Invalidated solve must return undefined instead of RequestCancelled for uncancelled waiter')
        ctsUncancelled.dispose()

        // 5. ensureWorkspaceIndexed wait races with caller cancellation without hanging
        sinon.restore()
        const indexGate = createDeferred<boolean>()
        const hIdx = createFieldAnalysisProviderHarness({
            ensureWorkspaceIndexed: async () => await indexGate.promise
        })
        const idxUri = hIdx.addFile('/repo/a.m', 'function y = a()\ns.x = 1;\ny = s.x;\nend')
        const ctsIdx = new CancellationTokenSource()
        const reqIdx = hIdx.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hIdx.target(idxUri, 2, 6) },
            hIdx.documentManager,
            { cancellationToken: ctsIdx.token }
        )
        ctsIdx.cancel()
        await assert.rejects(
            () => reqIdx,
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        indexGate.resolve(true)
        ctsIdx.dispose()
    })

    it('returns protocol-valid unsupported analysis and caches refusal when workspace graph node budget is exceeded', async () => {
        const FieldPathEngine = await import('../../../src/indexing/FieldPathEngine')
        const h = createFieldAnalysisProviderHarness()
        const lines = ['function out = budget()', '    s = struct();']
        for (let i = 0; i < 60; i++) {
            lines.push(`    s.f${i} = ${i};`)
        }
        lines.push('    out = s.f0;', 'end')
        const uri = h.addFile('/repo/budget.m', lines.join('\n'))
        const eligibleKeys = new Set([canonicalFileKey(uri)])

        const provPriv = h.provider as unknown as {
            budgetExceededCache: { readonly key: string, readonly reason: string } | null
            getOrBuildWorkspaceSolve: (
                key: string,
                opts: Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]
            ) => Promise<{ readonly budgetExceededReason?: string } | undefined>
        }

        // Trigger the real GraphNodeBudgetExceededError via maxWorkspaceGraphNodes
        const first = await provPriv.getOrBuildWorkspaceSolve('budget-key', {
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            maxWorkspaceGraphNodes: 20,
            deps: {
                fileInfoIndex: h.fileInfoIndex,
                pathResolver: {
                    resolvePath: async () => ({ status: 'not_found' as const })
                } as unknown as Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]['deps']['pathResolver'],
                pathEpoch: 1,
                isUriInWorkspace: () => true,
                inheritNestedImports: true
            }
        })
        assert.ok(first?.budgetExceededReason != null && first.budgetExceededReason.includes('graph node budget'))
        assert.strictEqual(provPriv.budgetExceededCache?.key, 'budget-key')

        // Verify cached refusal hits immediately and both public request handlers return protocol-valid unsupported analysis
        const second = await provPriv.getOrBuildWorkspaceSolve('budget-key', {} as never)
        assert.strictEqual(second?.budgetExceededReason, first.budgetExceededReason)

        // Run a normal shape query once to discover the exact snapshot key, then seed budgetExceededCache for that key
        const warm = await h.provider.handleStructShapeWithStatusRequest(
            { target: h.target(uri, 62, 10), maxDepth: 4, siteMode: 'sampled' },
            h.documentManager
        )
        assert.strictEqual(warm.outcome, 'analyzed')
        const latestKey = (h.provider as unknown as { latestSolve: { key: string } | null }).latestSolve?.key
        assert.ok(latestKey != null)
        provPriv.budgetExceededCache = { key: latestKey, reason: first.budgetExceededReason }

        const shapeRes = await h.provider.handleStructShapeWithStatusRequest(
            { target: h.target(uri, 62, 10), maxDepth: 4, siteMode: 'sampled' },
            h.documentManager
        )
        assert.strictEqual(shapeRes.outcome, 'unsupported')
        assert.ok(shapeRes.reason.includes('graph node budget'))

        const usageRes = await h.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h.target(uri, 62, 12) },
            h.documentManager
        )
        assert.strictEqual(usageRes.outcome, 'unsupported')
        assert.ok(usageRes.reason.includes('graph node budget'))
    })

    it('keeps mid-yield workspace solve atomic when FileInfoIndex changes concurrently', async () => {
        const FieldPathEngine = await import('../../../src/indexing/FieldPathEngine')
        const h = createFieldAnalysisProviderHarness()
        const helperUri = h.addFile('/repo/helper.m', 'function s = helper()\ns = struct(\'x\', 1);\nend')
        const mainUri = h.addFile('/repo/main.m', 'function y = main()\ns = helper();\ny = s.x;\nend')
        const eligibleKeys = new Set([canonicalFileKey(mainUri), canonicalFileKey(helperUri)])

        let mutated = false
        const solve = await FieldPathEngine.buildWorkspaceFieldSolveCache({
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            deps: {
                fileInfoIndex: h.fileInfoIndex,
                pathResolver: {
                    resolvePath: async (name: string) => {
                        if (!mutated) {
                            mutated = true
                            // Mutate FileInfoIndex mid-solve while awaiting path resolution
                            const mutatedSrc = 'function s = helper()\ns = struct(\'y\', 2);\nend'
                            h.fileInfoIndex.parseAndStoreCodeInfo(
                                helperUri,
                                buildFunctionCodeInfo(mutatedSrc),
                                mutatedSrc,
                                computeSourceDigest(mutatedSrc)
                            )
                        }
                        if (name === 'helper') return makeResolvedPathResult(helperUri)
                        return { status: 'not_found' as const }
                    }
                } as unknown as Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]['deps']['pathResolver'],
                pathEpoch: 1,
                isUriInWorkspace: () => true,
                inheritNestedImports: true
            }
        })
        const shape = await FieldPathEngine.describeStructShape({
            targetUri: mainUri,
            position: { line: 2, character: 4 },
            maxDepth: 4,
            siteMode: 'sampled',
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            cachedSolve: solve,
            deps: {
                fileInfoIndex: h.fileInfoIndex,
                pathResolver: {
                    resolvePath: async (name: string) => name === 'helper' ? makeResolvedPathResult(helperUri) : { status: 'not_found' as const }
                } as unknown as Parameters<typeof FieldPathEngine.buildWorkspaceFieldSolveCache>[0]['deps']['pathResolver'],
                pathEpoch: 1,
                isUriInWorkspace: () => true,
                inheritNestedImports: true
            }
        })
        assert.strictEqual(shape.outcome, 'analyzed')
        assert.ok('x' in shape.fields && !('y' in shape.fields), 'Solve must reflect the pre-yield snapshot, not mid-solve mutations')
    })
})
