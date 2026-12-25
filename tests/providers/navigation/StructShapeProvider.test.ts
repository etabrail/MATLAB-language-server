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
        h.setOnResolvePath(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const token = h.fileInfoIndex.markDocumentOpen(helper, 1)
        h.fileInfoIndex.commitCodeInfo(helper, buildFunctionCodeInfo(src), token, undefined, computeSourceDigest(src))

        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        assert.ok(result.coverageCauses.some(cause => cause.kind === 'failed_files'))
        assert.deepStrictEqual(result.failedFiles, [helper])
        assert.deepStrictEqual(result.sources, [target.source])
        assert.strictEqual(result.fields.value?.producers?.length ?? 0, 0)
    })

    it('reports only committed sources of the query and visible nested shape sites', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.inner.value;\nend', { openVersion: 0 })
        const src = 'function cfg = makeConfig()\ncfg = struct();\ncfg.inner.value = 10;\nend'
        const helper = h.addFile('/repo/makeConfig.m', src, { openInEditor: false })
        h.addFile('/repo/other.m', 'function other()\nend')
        h.setOnResolvePath(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        const value = result.fields.inner.children?.value
        assert.ok(value != null)
        assert.deepStrictEqual(value.producers?.map(site => result.siteContexts[site.contextId].sourceId), [1])
        assert.deepStrictEqual(value.readers?.map(site => result.siteContexts[site.contextId].sourceId), [0])
        assert.deepStrictEqual(result.sources, [
            target.source,
            { uri: helper, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(src) }
        ])

        const counts = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'counts' }, h.documentManager)
        assert.ok(counts.outcome === 'analyzed')
        assert.deepStrictEqual(counts.sources, result.sources)
        const countsValue = counts.fields.inner.children?.value
        assert.ok(countsValue != null)
        assert.deepStrictEqual(countsValue.omittedBySource, [
            { sourceId: 0, readers: 1 },
            { sourceId: 1, producers: 1 }
        ])
    })

    it('rejects repeated watched helper changes during path synchronization', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const helper = h.addFile('/repo/makeConfig.m', 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend', { openInEditor: false })
        h.setOnResolvePath(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })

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
            h.provider.handleStructShapeWithStatusRequest({ target: h.target(uri, 1, 0), maxDepth: 4, siteMode: 'sampled' }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensureWorkspaceIndexedStub.callCount, 2)
    })

    it('retries counted results when a counts-only helper changes during resolution', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const helper = h.addFile('/repo/makeConfig.m', 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend', { openInEditor: false })
        const helperV2 = 'function cfg = makeConfig()\ncfg = struct();\ncfg.extra = 2;\ncfg.value = 20;\nend'
        let changed = false
        h.setOnResolvePath(name => {
            if (name === 'makeConfig') {
                if (!changed) {
                    changed = true
                    h.commitClosedFile(helper, helperV2)
                }
                return makeResolvedPathResult(helper)
            }
            return { status: 'not_found' }
        })

        const result = await h.provider.handleStructShapeWithStatusRequest(
            { target: h.target(uri, 1, 0), maxDepth: 4, siteMode: 'counts' },
            h.documentManager
        )
        assert.ok(result.outcome === 'analyzed')
        assert.strictEqual(h.ensureWorkspaceIndexedStub.callCount, 2)
        assert.deepStrictEqual(result.sources, [
            h.target(uri, 1, 0).source,
            { uri: helper, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperV2) }
        ])
        assert.ok(!('siteContexts' in result))
        assert.deepStrictEqual(result.fields.value.omittedBySource, [
            { sourceId: 0, readers: 1 },
            { sourceId: 1, producers: 1 }
        ])
    })

    it('returns typed StructShapeWithStatusResult unsupported when indexWorkspace is false or wsState is idle', async () => {
        const hDisabled = createFieldAnalysisProviderHarness({ indexWorkspace: false })
        const uri = hDisabled.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        const r1 = await hDisabled.provider.handleStructShapeWithStatusRequest({
            target: hDisabled.target(uri, 0, 9),
            maxDepth: 2,
            siteMode: 'sampled'
        }, hDisabled.documentManager)
        assert.ok(r1.outcome === 'unsupported')
        assert.match(r1.reason, /indexWorkspace/)
        assert.deepStrictEqual(r1, { outcome: 'unsupported', reason: r1.reason, failedFiles: [], skippedFiles: [] })

        sinon.restore()
        const hIdle = createFieldAnalysisProviderHarness({ wsState: { state: 'idle' } })
        const uri2 = hIdle.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        const r2 = await hIdle.provider.handleStructShapeWithStatusRequest({
            target: hIdle.target(uri2, 0, 9),
            maxDepth: 8,
            siteMode: 'sampled'
        }, hIdle.documentManager)
        assert.ok(r2.outcome === 'unsupported')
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
            h.setOnResolvePath(name => name === 'last' ? makeResolvedPathResult(helper) : { status: 'not_found' })

            const target = h.target(uri, 1, 0)
            const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
            assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
            assert.strictEqual(result.unresolvedCandidateCount, count)
            assert.strictEqual(result.unresolvedCandidates.length, Math.min(count, 40))
            assert.deepStrictEqual(result.sources.map(s => s.uri), count > 40 ? [uri] : [uri, helper])
            assert.strictEqual(result.unresolvedCandidates.some(c => result.sources[c.sourceId].uri === helper), count <= 40)
            assert.deepStrictEqual(result.coverageCauses, [
                { kind: 'unresolved_candidates', affects: ['consumed'] }
            ])
            assert.strictEqual(result.unresolvedCandidates[0].kind, 'dynamic_field_access')
            assert.strictEqual('reason' in result.unresolvedCandidates[0], false)
            assert.strictEqual(JSON.stringify(result).includes('cfg.(helperKey)'), count <= 40)
        })
    }

    for (const count of [1024, 1025]) {
        it(`reports the field limit only if the server omits a field from ${count} fields`, async () => {
            const h = createFieldAnalysisProviderHarness()
            const args = Array.from({ length: count }, (_, i) => `'field${i}', ${i}`).join(', ')
            const uri = h.addFile('/repo/build.m', `function cfg = build()\ncfg = struct(${args});\nend`)
            const target = h.target(uri, 0, 9)
            const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
            assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
            assert.strictEqual(result.truncatedByDepth, false)
            assert.strictEqual(Object.keys(result.fields).length, 1024)
            assert.strictEqual(result.unresolvedCandidateCount, 0)
            assert.deepStrictEqual(result.coverageCauses, count > 1024
                ? [{ kind: 'field_limit', affects: ['produced', 'consumed'] }]
                : [])

            const expression = `struct(${args})`
            assert.deepStrictEqual(result.siteContexts, [
                { sourceId: 0, expression, enclosingScope: 'build', syntaxKind: 'struct_literal', conditional: false }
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

    it('counts shared producers once across successive conditional writes', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function cfg = build(a, b)',
            "cfg = struct('stable', struct('value', 1), 'mode', 2);",
            'if a',
            '    cfg.mode = 3;',
            'end',
            'if b',
            '    cfg.extra = 4;',
            'end',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src)
        const target = h.target(uri, 0, 9)

        for (const siteMode of ['counts', 'sampled'] as const) {
            const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode }, h.documentManager)
            assert.ok(result.outcome === 'analyzed')
            const { stable, mode, extra } = result.fields
            const stableValue = stable.children?.value
            assert.ok(stableValue != null)
            const fields = [stable, stableValue, mode, extra]
            assert.deepStrictEqual(fields.map(field => field.produced), ['always', 'always', 'always', 'conditional'])
            if (siteMode === 'counts') {
                assert.deepStrictEqual(fields.map(field => field.omittedBySource?.[0].producers), [1, 1, 2, 1])
            } else {
                assert.ok('siteContexts' in result)
                assert.deepStrictEqual(fields.map(field => field.producers?.map(site => site.range.start.line)), [[1], [1], [1, 3], [6]])
            }
        }
    })

    it('retains revisions for reads and checks beyond the example limits', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function out = consumer(key)',
            "cfg = struct('value', 10);",
            'x = cfg.value;',
            'y = cfg.value;',
            'z = cfg.value;',
            "a = isfield(cfg, 'value');",
            "b = isfield(cfg, 'value');",
            "c = isfield(cfg, 'value');",
            'out = makeConfig(cfg, key);',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/consumer.m', src)
        const body = "function out = makeConfig(cfg, key)\nout = cfg.value;\nfound = isfield(cfg, 'value');\nend"
        const helper = h.addFile('/repo/makeConfig.m', body, { openInEditor: false })
        h.setOnResolvePath(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        assert.deepStrictEqual(result.sources, [
            target.source,
            { uri: helper, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(body) }
        ])
        assert.deepStrictEqual(result.fields.value.omittedBySource, [
            { sourceId: 0, existenceChecks: 1 },
            { sourceId: 1, readers: 1, existenceChecks: 1 }
        ])
        assert.strictEqual(result.fields.value.readers?.length, 3)
        assert.strictEqual(result.fields.value.existenceChecks?.length, 2)
        assert.ok(result.siteContexts.every(context => context.sourceId === 0))

        const counts = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'counts' }, h.documentManager)
        assert.ok(counts.outcome === 'analyzed')
        assert.deepStrictEqual(new Set(Object.keys(counts)), new Set([
            'outcome', 'workspaceScope', 'query', 'sources', 'coverageCauses', 'unresolvedCandidateCount',
            'unresolvedCandidates', 'failedFiles', 'skippedFiles', 'maxDepth', 'truncatedByDepth', 'fields'
        ]))
        assert.deepStrictEqual(counts.sources, result.sources)
        assert.deepStrictEqual(counts.fields.value, {
            produced: 'always',
            consumed: 'required',
            hasExistenceCheck: true,
            omittedBySource: [
                { sourceId: 0, producers: 1, readers: 3, existenceChecks: 3 },
                { sourceId: 1, readers: 1, existenceChecks: 1 }
            ]
        })
    })

    it('ranks unconditional reads ahead of earlier conditional reads and counts both', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/build.m', [
            'function cfg = build(flag)',
            "cfg = struct('value', 1);",
            'if flag',
            '    a = cfg.value;',
            'end',
            'b = cfg.value;',
            'c = cfg.value;',
            'd = cfg.value;',
            'e = aRead(cfg);',
            'end'
        ].join('\n'))
        const helperSource = 'function out = aRead(cfg)\nout = cfg.value;\nend'
        const helper = h.addFile('/repo/aRead.m', helperSource, { openInEditor: false })
        h.setOnResolvePath(name => name === 'aRead' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const target = h.target(uri, 1, 0)
        const sampled = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(sampled.outcome === 'analyzed' && 'siteContexts' in sampled)
        assert.deepStrictEqual(
            sampled.fields.value.readers?.map(site => [sampled.sources[sampled.siteContexts[site.contextId].sourceId].uri, site.range.start.line]),
            [[helper, 1], [uri, 5], [uri, 6]]
        )
        assert.deepStrictEqual(sampled.fields.value.omittedBySource, [
            { sourceId: 0, readers: 2 }
        ])

        const counts = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'counts' }, h.documentManager)
        assert.ok(counts.outcome === 'analyzed')
        assert.deepStrictEqual(counts.fields.value.omittedBySource, [
            { sourceId: 1, readers: 1 },
            { sourceId: 0, producers: 1, readers: 4 }
        ])
    })

    it('partitions reads and existence checks from the same file across both limits', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function out = consumer()',
            "cfg = struct('value', 10);",
            'x = cfg.value;',
            'y = cfg.value;',
            'z = cfg.value;',
            'w = cfg.value;',
            "a = isfield(cfg, 'value');",
            "b = isfield(cfg, 'value');",
            "c = isfield(cfg, 'value');",
            'out = cfg.value;',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/consumer.m', src)
        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        const { value } = result.fields
        assert.deepStrictEqual(value.producers?.map(site => site.range.start.line), [1])
        assert.deepStrictEqual(value.readers?.map(site => site.range.start.line), [2, 3, 4])
        assert.deepStrictEqual(value.existenceChecks?.map(site => site.range.start.line), [6, 7])
        assert.deepStrictEqual(value.omittedBySource, [
            { sourceId: 0, readers: 2, existenceChecks: 1 }
        ])
    })

    it('binds sampled, unresolved and omitted reads to their respective source revisions', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function out = consumer(key)',
            "cfg = struct('a', 1, 'z', 2);",
            'x = cfg.a;',
            'y = cfg.a;',
            'z = cfg.a;',
            'v = lateRead(cfg);',
            'w = moreFields(cfg);',
            'out = unknownField(cfg, key);',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/consumer.m', src)
        const closed = { openInEditor: false }
        const counted = h.addFile('/repo/lateRead.m', 'function out = lateRead(cfg)\nout = cfg.a;\nend', closed)
        const sampled = h.addFile('/repo/moreFields.m', 'function out = moreFields(cfg)\nout = cfg.z;\nend', closed)
        const candidate = h.addFile('/repo/unknownField.m', 'function out = unknownField(cfg, key)\nout = cfg.(key);\nend', closed)
        const helpers = new Map([['lateRead', counted], ['moreFields', sampled], ['unknownField', candidate]])
        h.setOnResolvePath(name => {
            const helper = helpers.get(name)
            return helper == null ? { status: 'not_found' } : makeResolvedPathResult(helper)
        })

        const target = h.target(uri, 1, 0)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        assert.deepStrictEqual(result.sources[0], target.source)
        assert.strictEqual(result.sources.length, 4)
        const sourceUri = (sourceId: number): string => result.sources[sourceId].uri
        const siteUri = (site: { contextId: number }): string => sourceUri(result.siteContexts[site.contextId].sourceId)
        const { a, z } = result.fields
        assert.deepStrictEqual(a.readers?.map(siteUri), [uri, uri, uri])
        assert.deepStrictEqual(z.readers?.map(siteUri), [sampled])
        assert.deepStrictEqual(result.unresolvedCandidates.map(item => sourceUri(item.sourceId)), [candidate])
        assert.deepStrictEqual(a.omittedBySource?.map(row => [sourceUri(row.sourceId), row.readers]), [[counted, 1]])
    })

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
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        assert.deepStrictEqual(result.coverageCauses, [])
        assert.deepStrictEqual(result.fields.a.producers?.map(site => site.contextId), [0])
        assert.deepStrictEqual(result.fields.a.readers?.map(site => [site.contextId, site.range.start.line]), [[1, 4], [1, 5], [2, 7]])
        assert.deepStrictEqual(result.fields.z.producers?.map(site => site.contextId), [3])
        assert.deepStrictEqual(result.siteContexts.map(context => context.syntaxKind), ['dotted_write', 'dotted_read', 'dotted_read', 'dotted_write'])
        assert.strictEqual(result.siteContexts[1].conditional, false)
        assert.deepStrictEqual(result.siteContexts[2], { ...result.siteContexts[1], conditional: true })
    })

    it('preserves selected segments across both methods and keeps nested field keys relative to them', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function cfg = build()',
            'cfg = struct();',
            'cfg.radio = struct(\'channel\', struct(\'gain\', 1));',
            'v = cfg.radio.channel.gain;',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src)
        const target = h.target(uri, 3, 8)
        const result = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4, siteMode: 'sampled' }, h.documentManager)
        assert.ok(result.outcome === 'analyzed' && 'siteContexts' in result)
        assert.deepStrictEqual(new Set(Object.keys(result)), new Set([
            'outcome', 'workspaceScope', 'query', 'sources', 'coverageCauses', 'unresolvedCandidateCount',
            'unresolvedCandidates', 'failedFiles', 'skippedFiles', 'maxDepth', 'truncatedByDepth', 'fields', 'siteContexts'
        ]))
        assert.deepStrictEqual(new Set(Object.keys(result.query)), new Set([
            'sourceId', 'range', 'rootVariable', 'segments', 'enclosingScope', 'origins'
        ]))
        assert.strictEqual(result.query.rootVariable, 'cfg')
        assert.deepStrictEqual(result.query.segments, ['radio'])
        assert.deepStrictEqual(Object.keys(result.fields), ['channel'])
        const channel = result.fields.channel
        const gain = channel.children?.gain
        assert.ok(gain != null)
        assert.deepStrictEqual(new Set(Object.keys(channel)), new Set(['produced', 'producers', 'children']))
        assert.deepStrictEqual(new Set(Object.keys(gain)), new Set(['produced', 'consumed', 'producers', 'readers']))

        const usages = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.ok(usages.outcome === 'analyzed')
        assert.deepStrictEqual(usages.query.segments, result.query.segments)
        assert.deepStrictEqual(usages.query.range, result.query.range)
        assert.deepStrictEqual(usages.producers.map(site => site.matchRole), ['exact'])
        assert.deepStrictEqual(usages.readers.map(site => site.matchRole), ['descendant_access'])
        assert.deepStrictEqual(usages.readers.map(site => usages.siteContexts[site.contextId].expression), ['cfg.radio.channel.gain'])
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
            maxDepth: 4,
            siteMode: 'sampled'
        }, h.documentManager)
        assert.ok(resFull.outcome === 'analyzed')
        assert.deepStrictEqual(resFull.coverageCauses, [])
        assert.strictEqual(resFull.maxDepth, 4)
        assert.strictEqual(resFull.truncatedByDepth, false)
        assert.deepStrictEqual(Object.keys(resFull.fields), ['a'])
        const b = resFull.fields.a.children?.b
        assert.ok(b != null)
        assert.deepStrictEqual(Object.keys(b.children ?? {}), ['c'])
        const c = b.children?.c
        assert.ok(c != null)
        assert.strictEqual(c.children, undefined)

        // The nested read establishes demand at the depth limit without a direct read of a.
        for (const siteMode of ['sampled', 'counts'] as const) {
            const shallow = await h.provider.handleStructShapeWithStatusRequest({
                target: h.target(uri, 0, 9),
                maxDepth: 1,
                siteMode
            }, h.documentManager)
            assert.ok(shallow.outcome === 'analyzed')
            assert.strictEqual(shallow.maxDepth, 1)
            assert.strictEqual(shallow.truncatedByDepth, true)
            assert.deepStrictEqual(Object.keys(shallow.fields), ['a'])
            assert.strictEqual(shallow.fields.a.truncatedByDepth, true)
            assert.strictEqual(shallow.fields.a.consumed, 'required')
            assert.strictEqual(shallow.fields.a.children, undefined)
            assert.deepStrictEqual(shallow.coverageCauses, [])
            assert.strictEqual(shallow.unresolvedCandidateCount, 0)
            if (siteMode === 'counts') {
                assert.deepStrictEqual(shallow.fields.a.omittedBySource, [
                    { sourceId: 0, producers: 1 }
                ])
            } else {
                assert.ok('siteContexts' in shallow)
                assert.strictEqual(shallow.fields.a.producers?.length, 1)
                assert.strictEqual(shallow.fields.a.readers, undefined)
            }
        }
    })

    it('throws ContentModified when workspace snapshot keeps mutating across attempts', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        h.setOnGetPathEpoch(() => h.bumpPathEpoch())
        await assert.rejects(
            async () => await h.provider.handleStructShapeWithStatusRequest({
                target: h.target(uri, 0, 9),
                maxDepth: 4,
                siteMode: 'sampled'
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensureAllOpenStub.callCount, 2)
    })

    it('rejects missing or invalid site modes and depths before connecting to MATLAB', async () => {
        const h = createFieldAnalysisProviderHarness({ matlabAvailable: false })
        const uri = h.addFile('/repo/f.m', 'function s = f()\ns = struct();\nend')
        const target = h.target(uri, 0, 9)
        for (const request of [
            { target, maxDepth: 4 },
            { target, maxDepth: 4, siteMode: 'invalid' },
            { target, siteMode: 'sampled' },
            ...[null, true, '4', 1.5, 0, 9].map(maxDepth => ({ target, maxDepth, siteMode: 'sampled' }))
        ]) {
            await assert.rejects(
                h.provider.handleStructShapeWithStatusRequest(request, h.documentManager),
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
            h.provider.handleStructShapeWithStatusRequest({ target: h.target(uri, 0, 9), maxDepth: 4, siteMode: 'sampled' }, h.documentManager),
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
                maxDepth: 4,
                siteMode: 'sampled'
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
            maxDepth: 4,
            siteMode: 'sampled'
        }, h.documentManager)
        assert.ok(res.outcome === 'unsupported')
        assert.match(res.reason, /excluded/)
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
        hElig.setOnResolvePath((name) => name === 'peer'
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
            maxDepth: 4,
            siteMode: 'sampled'
        }, hElig.documentManager)
        assert.ok(res2.outcome === 'analyzed')
        assert.deepStrictEqual(res2.coverageCauses, [])
        assert.strictEqual(hElig.ensureAllOpenStub.callCount, 2)
        assert.ok(res2.fields.a != null)
        assert.ok(res2.fields.peerField != null, 'Expected retry to include newly eligible peer file')
    })

    const buildProjectionFixture = (includeZ: boolean): string => {
        const leafArgs = Array.from({ length: 31 }, (_, i) => `'f${i}', ${i}`).join(', ')
        const groupArgs = [
            ...Array.from({ length: 32 }, (_, i) => `'g${i}', t`),
            ...(includeZ ? ["'z', 1"] : [])
        ].join(', ')
        return [
            'function y = consumer()',
            `t = struct(${leafArgs});`,
            `s = struct(${groupArgs});`,
            'y = encode(s);',
            'end',
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ].join('\n')
    }

    const countEncodedFields = (fields: Readonly<Record<string, { readonly children?: Readonly<Record<string, unknown>> }>>): number =>
        Object.values(fields).reduce(
            (sum, node) => sum + 1 + (node.children == null ? 0 : countEncodedFields(node.children as Readonly<Record<string, { readonly children?: Readonly<Record<string, unknown>> }>>)),
            0
        )

    for (const includeZ of [true, false]) {
        for (const maxDepth of [1, 2]) {
            for (const siteMode of ['counts', 'sampled'] as const) {
                it(`projects only returned nodes for ${includeZ ? 'with-z' : 'exact'} fixture at depth ${maxDepth} (${siteMode})`, async () => {
                    const h = createFieldAnalysisProviderHarness()
                    const uri = h.addFile('/repo/consumer.m', buildProjectionFixture(includeZ))
                    const target = h.target(uri, 2, 0)
                    const result = await h.provider.handleStructShapeWithStatusRequest(
                        { target, maxDepth, siteMode },
                        h.documentManager
                    )
                    assert.ok(result.outcome === 'analyzed')
                    assert.strictEqual(result.maxDepth, maxDepth)
                    assert.strictEqual(result.truncatedByDepth, maxDepth === 1)
                    assert.strictEqual(result.unresolvedCandidateCount, includeZ ? 2 : 0)

                    const expectedGroups = Array.from({ length: 32 }, (_, i) => `g${i}`).sort()
                    if (includeZ && maxDepth === 1) {
                        assert.strictEqual(countEncodedFields(result.fields), 33)
                        assert.deepStrictEqual(Object.keys(result.fields), [...expectedGroups, 'z'])
                        assert.deepStrictEqual(result.coverageCauses, [
                            { kind: 'unresolved_candidates', affects: ['consumed'] }
                        ])
                        for (const group of expectedGroups) {
                            const node = result.fields[group]
                            assert.strictEqual(node.truncatedByDepth, true)
                            assert.strictEqual(node.children, undefined)
                            assert.strictEqual(node.produced, 'always')
                            assert.strictEqual(node.consumed, 'optional')
                            assert.strictEqual(node.hasExistenceCheck, true)
                            assert.strictEqual(node.status, undefined)
                        }
                        const leafZ = result.fields.z
                        assert.strictEqual(leafZ.truncatedByDepth, undefined)
                        assert.strictEqual(leafZ.children, undefined)
                        assert.strictEqual(leafZ.produced, 'always')
                        assert.strictEqual(leafZ.consumed, 'optional')
                        assert.strictEqual(leafZ.hasExistenceCheck, true)
                        assert.strictEqual(leafZ.status, undefined)
                        if (siteMode === 'counts') {
                            assert.deepStrictEqual(leafZ.omittedBySource, [
                                { sourceId: 0, producers: 1, readers: 1, existenceChecks: 1 }
                            ])
                        } else {
                            assert.ok('siteContexts' in result)
                            assert.strictEqual(leafZ.producers?.length, 1)
                            assert.strictEqual(leafZ.readers?.length, 1)
                            assert.strictEqual(leafZ.existenceChecks?.length, 1)
                            assert.strictEqual(leafZ.omittedBySource, undefined)
                        }
                    } else if (includeZ && maxDepth === 2) {
                        assert.strictEqual(countEncodedFields(result.fields), 1024)
                        assert.deepStrictEqual(Object.keys(result.fields), expectedGroups)
                        assert.strictEqual(result.fields.z, undefined)
                        assert.deepStrictEqual(result.coverageCauses, [
                            { kind: 'unresolved_candidates', affects: ['consumed'] },
                            { kind: 'field_limit', affects: ['produced', 'consumed'] }
                        ])
                    } else if (!includeZ && maxDepth === 1) {
                        assert.strictEqual(countEncodedFields(result.fields), 32)
                        assert.deepStrictEqual(Object.keys(result.fields), expectedGroups)
                        assert.deepStrictEqual(result.coverageCauses, [])
                        for (const group of expectedGroups) {
                            assert.strictEqual(result.fields[group].truncatedByDepth, true)
                            assert.strictEqual(result.fields[group].children, undefined)
                            assert.strictEqual(result.fields[group].status, undefined)
                        }
                    } else {
                        assert.strictEqual(countEncodedFields(result.fields), 1024)
                        assert.deepStrictEqual(Object.keys(result.fields), expectedGroups)
                        assert.deepStrictEqual(result.coverageCauses, [])
                        for (const group of expectedGroups) {
                            assert.strictEqual(result.fields[group].truncatedByDepth, undefined)
                            assert.strictEqual(Object.keys(result.fields[group].children ?? {}).length, 31)
                        }
                    }
                })
            }
        }
    }

    it('preserves partial status from hidden producer and consumer descendants at depth 1', async () => {
        const visitor = [
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ]

        const producerPartialSrc = [
            'function y = consumer(p)',
            "s = struct('child', struct('u', p), 'z', 1);",
            'v = s.child.u.gain;',
            'y = encode(s);',
            'end',
            ...visitor
        ].join('\n')

        const consumerPartialSrc = [
            'function y = consumer(k)',
            "s = struct('child', struct('u', struct('gain', 1)), 'z', 1);",
            'v = s.child.u.(k);',
            'y = encode(s);',
            'end',
            ...visitor
        ].join('\n')

        for (const siteMode of ['counts', 'sampled'] as const) {
            const hProd = createFieldAnalysisProviderHarness()
            const prodUri = hProd.addFile('/repo/prodPartial.m', producerPartialSrc)
            const prodRes = await hProd.provider.handleStructShapeWithStatusRequest(
                { target: hProd.target(prodUri, 1, 0), maxDepth: 1, siteMode },
                hProd.documentManager
            )
            assert.ok(prodRes.outcome === 'analyzed')
            assert.strictEqual(prodRes.truncatedByDepth, true)
            assert.deepStrictEqual(Object.keys(prodRes.fields), ['child', 'z'])
            assert.strictEqual(prodRes.fields.child.status, 'partial')
            assert.strictEqual(prodRes.fields.child.truncatedByDepth, true)
            assert.strictEqual(prodRes.fields.child.children, undefined)
            assert.strictEqual(prodRes.fields.z.status, undefined)
            assert.strictEqual(prodRes.fields.z.truncatedByDepth, undefined)
            assert.ok(prodRes.coverageCauses.some(cause => cause.kind === 'unresolved_candidates' && cause.affects.includes('produced')))
            assert.strictEqual(prodRes.coverageCauses.some(cause => cause.kind === 'field_limit'), false)
            sinon.restore()

            const hCons = createFieldAnalysisProviderHarness()
            const consUri = hCons.addFile('/repo/consPartial.m', consumerPartialSrc)
            const consRes = await hCons.provider.handleStructShapeWithStatusRequest(
                { target: hCons.target(consUri, 1, 0), maxDepth: 1, siteMode },
                hCons.documentManager
            )
            assert.ok(consRes.outcome === 'analyzed')
            assert.strictEqual(consRes.truncatedByDepth, true)
            assert.deepStrictEqual(Object.keys(consRes.fields), ['child', 'z'])
            assert.strictEqual(consRes.fields.child.status, 'partial')
            assert.strictEqual(consRes.fields.child.truncatedByDepth, true)
            assert.strictEqual(consRes.fields.child.children, undefined)
            assert.strictEqual(consRes.fields.z.status, undefined)
            assert.strictEqual(consRes.fields.z.truncatedByDepth, undefined)
            assert.deepStrictEqual(consRes.coverageCauses, [
                { kind: 'unresolved_candidates', affects: ['consumed'] }
            ])
            sinon.restore()
        }
    })

    it('omits source entries for helper sites that appear only under hidden descendants', async () => {
        const h = createFieldAnalysisProviderHarness()
        const consumerSrc = [
            'function y = consumer()',
            "s = struct('child', makeLeaf(), 'z', 1);",
            'y = encode(s);',
            'end',
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ].join('\n')
        const helperSrc = "function leaf = makeLeaf()\nleaf = struct('deep', 1);\nend"
        const uri = h.addFile('/repo/consumer.m', consumerSrc)
        const helper = h.addFile('/repo/makeLeaf.m', helperSrc, { openInEditor: false })
        h.setOnResolvePath(name => name === 'makeLeaf' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        const target = h.target(uri, 1, 0)

        for (const siteMode of ['counts', 'sampled'] as const) {
            const shallow = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 1, siteMode }, h.documentManager)
            assert.ok(shallow.outcome === 'analyzed')
            assert.deepStrictEqual(shallow.sources, [target.source])
            assert.strictEqual(shallow.fields.child.truncatedByDepth, true)
            assert.strictEqual(shallow.fields.child.children, undefined)

            const deep = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 2, siteMode }, h.documentManager)
            assert.ok(deep.outcome === 'analyzed')
            assert.deepStrictEqual(deep.sources, [
                target.source,
                { uri: helper, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperSrc) }
            ])
            assert.ok(deep.fields.child.children?.deep != null)
        }
    })

    it('handles prototype-named struct fields safely during depth projection', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function s = build()',
            "s = struct('constructor', struct('toString', 1), 'z', 2);",
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src)
        const target = h.target(uri, 1, 0)

        const shallow = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 1, siteMode: 'sampled' }, h.documentManager)
        assert.ok(shallow.outcome === 'analyzed')
        assert.deepStrictEqual(Object.keys(shallow.fields), ['constructor', 'z'])
        assert.strictEqual(Object.prototype.hasOwnProperty.call(shallow.fields, 'constructor'), true)
        assert.strictEqual(shallow.fields.constructor.truncatedByDepth, true)
        assert.strictEqual(shallow.fields.constructor.children, undefined)

        const deep = await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 2, siteMode: 'sampled' }, h.documentManager)
        assert.ok(deep.outcome === 'analyzed')
        assert.deepStrictEqual(Object.keys(deep.fields.constructor.children ?? {}), ['toString'])
    })

    it('retains unresolved coverage and partial status when a subtree recursive visitor fails to close', async () => {
        const leafArgs = Array.from({ length: 31 }, (_, i) => `'f${i}', ${i}`).join(', ')
        const groupArgs = [
            ...Array.from({ length: 32 }, (_, i) => `'g${i}', t`),
            "'z', 1"
        ].join(', ')
        const visitor = [
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ]

        // Direct subtree visitor: encode(s.box) hits the per-receiver enumeration cap.
        const directSubtreeSrc = [
            'function y = consumer()',
            `t = struct(${leafArgs});`,
            `inner = struct(${groupArgs});`,
            "s = struct('box', inner, 'other', 1);",
            'y = encode(s.box);',
            'end',
            ...visitor
        ].join('\n')

        // Nested subtree visitor: encode(s.child.sub) is hidden under maxDepth = 1.
        const nestedSubtreeSrc = [
            'function y = consumer()',
            `t = struct(${leafArgs});`,
            `inner = struct(${groupArgs});`,
            "s = struct('child', struct('sub', inner), 'other', 1);",
            'y = encode(s.child.sub);',
            'end',
            ...visitor
        ].join('\n')

        for (const siteMode of ['counts', 'sampled'] as const) {
            const hDirect = createFieldAnalysisProviderHarness()
            const directUri = hDirect.addFile('/repo/directSubtree.m', directSubtreeSrc)
            const directRes = await hDirect.provider.handleStructShapeWithStatusRequest(
                { target: hDirect.target(directUri, 3, 0), maxDepth: 1, siteMode },
                hDirect.documentManager
            )
            assert.ok(directRes.outcome === 'analyzed')
            assert.strictEqual(directRes.truncatedByDepth, true)
            assert.strictEqual(directRes.unresolvedCandidateCount, 2)
            assert.deepStrictEqual(directRes.coverageCauses, [
                { kind: 'unresolved_candidates', affects: ['consumed'] }
            ])
            assert.strictEqual(directRes.fields.box.status, 'partial')
            assert.strictEqual(directRes.fields.box.truncatedByDepth, true)
            assert.strictEqual(directRes.fields.other.status, undefined)
            assert.strictEqual(directRes.fields.other.truncatedByDepth, undefined)
            sinon.restore()

            const hNested = createFieldAnalysisProviderHarness()
            const nestedUri = hNested.addFile('/repo/nestedSubtree.m', nestedSubtreeSrc)
            const nestedRes = await hNested.provider.handleStructShapeWithStatusRequest(
                { target: hNested.target(nestedUri, 3, 0), maxDepth: 1, siteMode },
                hNested.documentManager
            )
            assert.ok(nestedRes.outcome === 'analyzed')
            assert.strictEqual(nestedRes.truncatedByDepth, true)
            assert.strictEqual(nestedRes.unresolvedCandidateCount, 2)
            assert.deepStrictEqual(nestedRes.coverageCauses, [
                { kind: 'unresolved_candidates', affects: ['consumed'] }
            ])
            assert.strictEqual(nestedRes.fields.child.status, 'partial')
            assert.strictEqual(nestedRes.fields.child.truncatedByDepth, true)
            assert.strictEqual(nestedRes.fields.other.status, undefined)
            assert.strictEqual(nestedRes.fields.other.truncatedByDepth, undefined)
            sinon.restore()
        }

        // Guarded optional visit on a definitely absent field through a helper remains complete,
        // whereas an unguarded visit on a missing field reports partial consumption.
        const guardedAbsentSrc = [
            'function y = consumer()',
            "s = struct('other', 1);",
            'y = runVisitor(s);',
            'end',
            'function y = runVisitor(v)',
            "y = '';",
            "if isfield(v, 'box')",
            '    y = encode(v.box);',
            'end',
            'end',
            ...visitor
        ].join('\n')
        const hGuarded = createFieldAnalysisProviderHarness()
        const guardedUri = hGuarded.addFile('/repo/guardedAbsent.m', guardedAbsentSrc)
        const guardedRes = await hGuarded.provider.handleStructShapeWithStatusRequest(
            { target: hGuarded.target(guardedUri, 1, 0), maxDepth: 1, siteMode: 'counts' },
            hGuarded.documentManager
        )
        assert.ok(guardedRes.outcome === 'analyzed')
        assert.deepStrictEqual(guardedRes.coverageCauses, [])
        assert.strictEqual(guardedRes.unresolvedCandidateCount, 0)
        assert.strictEqual(guardedRes.fields.box.status, undefined)
        assert.strictEqual(guardedRes.fields.box.hasExistenceCheck, true)
        assert.strictEqual(guardedRes.fields.box.consumed, 'optional')
        sinon.restore()

        const unguardedAbsentSrc = [
            'function y = consumer()',
            "s = struct('other', 1);",
            'y = runVisitor(s);',
            'end',
            'function y = runVisitor(v)',
            'y = encode(v.box);',
            'end',
            ...visitor
        ].join('\n')
        const hUnguarded = createFieldAnalysisProviderHarness()
        const unguardedUri = hUnguarded.addFile('/repo/unguardedAbsent.m', unguardedAbsentSrc)
        const unguardedRes = await hUnguarded.provider.handleStructShapeWithStatusRequest(
            { target: hUnguarded.target(unguardedUri, 1, 0), maxDepth: 1, siteMode: 'counts' },
            hUnguarded.documentManager
        )
        assert.ok(unguardedRes.outcome === 'analyzed')
        assert.strictEqual(unguardedRes.unresolvedCandidateCount, 2)
        assert.deepStrictEqual(unguardedRes.coverageCauses, [
            { kind: 'unresolved_candidates', affects: ['consumed'] }
        ])
        assert.strictEqual(unguardedRes.fields.box.status, 'partial')
        assert.strictEqual(unguardedRes.fields.other.status, undefined)
    })

    it('propagates partial status to parents when field_limit omits nested children', async () => {
        // Case A: g0..g30 have 31 children each (31*32 = 992), g31 has 32 children (33 nodes -> total 1025).
        // At maxDepth 2, g31's 32nd child (f9 in sorted order) is omitted so g31 becomes partial while g0..g30 stay complete.
        const leaf31 = Array.from({ length: 31 }, (_, i) => `'f${i}', ${i}`).join(', ')
        const leaf32 = Array.from({ length: 32 }, (_, i) => `'f${i}', ${i}`).join(', ')
        const groupsA = [
            ...Array.from({ length: 31 }, (_, i) => `'g${String(i).padStart(2, '0')}', t31`),
            "'g31', t32"
        ].join(', ')
        const srcA = [
            'function s = build()',
            `t31 = struct(${leaf31});`,
            `t32 = struct(${leaf32});`,
            `s = struct(${groupsA});`,
            'end'
        ].join('\n')

        const hA = createFieldAnalysisProviderHarness()
        const uriA = hA.addFile('/repo/nestedOverflow.m', srcA)
        const resA = await hA.provider.handleStructShapeWithStatusRequest(
            { target: hA.target(uriA, 3, 0), maxDepth: 2, siteMode: 'counts' },
            hA.documentManager
        )
        assert.ok(resA.outcome === 'analyzed')
        assert.strictEqual(countEncodedFields(resA.fields), 1024)
        assert.strictEqual(resA.truncatedByDepth, false)
        assert.deepStrictEqual(resA.coverageCauses, [
            { kind: 'field_limit', affects: ['produced', 'consumed'] }
        ])
        for (let i = 0; i < 31; i++) {
            const key = `g${String(i).padStart(2, '0')}`
            assert.strictEqual(resA.fields[key].status, undefined)
            assert.strictEqual(Object.keys(resA.fields[key].children ?? {}).length, 31)
        }
        assert.strictEqual(resA.fields.g31.status, 'partial')
        assert.strictEqual(resA.fields.g31.truncatedByDepth, undefined)
        assert.strictEqual(Object.keys(resA.fields.g31.children ?? {}).length, 31)
        sinon.restore()

        // Case B: g0..g30 have 31 children (992), g31 has 30 children (31 -> 1023), z is node #1024 with hidden child 'sub'.
        const leaf30 = Array.from({ length: 30 }, (_, i) => `'f${i}', ${i}`).join(', ')
        const groupsB = [
            ...Array.from({ length: 31 }, (_, i) => `'g${String(i).padStart(2, '0')}', t31`),
            "'g31', t30",
            "'z', struct('sub', 1)"
        ].join(', ')
        const srcB = [
            'function s = build()',
            `t31 = struct(${leaf31});`,
            `t30 = struct(${leaf30});`,
            `s = struct(${groupsB});`,
            'end'
        ].join('\n')

        const hB = createFieldAnalysisProviderHarness()
        const uriB = hB.addFile('/repo/parentAtLimit.m', srcB)
        const resB = await hB.provider.handleStructShapeWithStatusRequest(
            { target: hB.target(uriB, 3, 0), maxDepth: 2, siteMode: 'counts' },
            hB.documentManager
        )
        assert.ok(resB.outcome === 'analyzed')
        assert.strictEqual(countEncodedFields(resB.fields), 1024)
        assert.strictEqual(resB.truncatedByDepth, false)
        assert.deepStrictEqual(resB.coverageCauses, [
            { kind: 'field_limit', affects: ['produced', 'consumed'] }
        ])
        assert.strictEqual(resB.fields.g31.status, undefined)
        assert.strictEqual(resB.fields.z.status, 'partial')
        assert.strictEqual(resB.fields.z.children, undefined)
        assert.strictEqual(resB.fields.z.truncatedByDepth, undefined)
    })

    it('propagates partial status across multiple hidden depth levels at depth 1', async () => {
        const visitor = [
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ]

        const deepProdSrc = [
            'function y = consumer(p)',
            "s = struct('child', struct('mid', struct('u', p)), 'z', 1);",
            'v = s.child.mid.u.gain;',
            'y = encode(s);',
            'end',
            ...visitor
        ].join('\n')

        const deepConsSrc = [
            'function y = consumer(k)',
            "s = struct('child', struct('mid', struct('u', struct('gain', 1))), 'z', 1);",
            'v = s.child.mid.u.(k);',
            'y = encode(s);',
            'end',
            ...visitor
        ].join('\n')

        const hProd = createFieldAnalysisProviderHarness()
        const prodUri = hProd.addFile('/repo/deepProd.m', deepProdSrc)
        const prodRes = await hProd.provider.handleStructShapeWithStatusRequest(
            { target: hProd.target(prodUri, 1, 0), maxDepth: 1, siteMode: 'counts' },
            hProd.documentManager
        )
        assert.ok(prodRes.outcome === 'analyzed')
        assert.strictEqual(prodRes.fields.child.status, 'partial')
        assert.strictEqual(prodRes.fields.child.truncatedByDepth, true)
        assert.strictEqual(prodRes.fields.z.status, undefined)
        sinon.restore()

        const hCons = createFieldAnalysisProviderHarness()
        const consUri = hCons.addFile('/repo/deepCons.m', deepConsSrc)
        const consRes = await hCons.provider.handleStructShapeWithStatusRequest(
            { target: hCons.target(consUri, 1, 0), maxDepth: 1, siteMode: 'counts' },
            hCons.documentManager
        )
        assert.ok(consRes.outcome === 'analyzed')
        assert.strictEqual(consRes.fields.child.status, 'partial')
        assert.strictEqual(consRes.fields.child.truncatedByDepth, true)
        assert.strictEqual(consRes.fields.z.status, undefined)
        assert.deepStrictEqual(consRes.coverageCauses, [
            { kind: 'unresolved_candidates', affects: ['consumed'] }
        ])
    })
})
