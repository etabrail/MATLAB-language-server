// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    ResponseError
} from 'vscode-languageserver'
import { toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'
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
                : await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)

            assert.deepStrictEqual(result.sources, [{ ...target.source, uri }])
            assert.strictEqual(result.query?.uri, uri)
            assert.deepStrictEqual(result.unresolvedCandidates.map(candidate => candidate.uri), [uri])
            const sites = 'fields' in result
                ? [...result.fields.value.producers, ...result.fields.value.readers].map(site => result.siteContexts[site.contextId])
                : [...result.producers.items, ...result.readers.items]
            assert.deepStrictEqual(sites.map(site => site.uri), [uri, uri])
        })
    }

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
            target: h.target(uri, 3, 6), maxDepth: 4
        }, h.documentManager)

        for (const result of [usages, shape]) {
            assert.strictEqual(result.status, 'partial')
            assert.strictEqual(result.unresolvedCandidateCount, 1)
            assert.strictEqual(result.unresolvedCandidates[0].category, 'reader')
            assert.strictEqual('reason' in result, false)
            assert.strictEqual('unsupportedReason' in result, false)
            assert.doesNotMatch(JSON.stringify(result), /link\.m/)
            const isShape = 'fields' in result
            const affects = isShape ? ['produced', 'consumed'] : ['producer', 'reader', 'existence_check']
            const expected = ['failed_files', 'skipped_files', 'workspace_discovery', 'release_unavailable']
                .map(kind => ({ kind, affects }))
            expected.push({ kind: 'unresolved_candidates', affects: [isShape ? 'consumed' : 'reader'] })
            assert.strictEqual(result.coverageCauses.length, expected.length)
            assert.deepStrictEqual(new Set([...result.coverageCauses]), new Set(expected))
        }
        for (const category of [usages.producers, usages.readers, usages.existenceChecks]) {
            assert.strictEqual(category.status, 'partial')
            assert.strictEqual('reasons' in category, false)
        }
        assert.strictEqual(shape.producedStatus, 'partial')
        assert.strictEqual(shape.consumedStatus, 'partial')
    })

    it('includes sources referenced only by sampled candidates in both analyses', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/main.m', 'function out = main()\ns = struct();\ns.value = 3;\nout = s.value;\nend')
        const digests = new Map<string, string>()
        for (let i = 0; i < 41; i++) {
            const src = 'function x = other' + i + '(cfg)\nx = cfg.(\nend'
            const helper = h.addFile('/repo/other' + i + '.m', src, { openInEditor: false })
            digests.set(helper, computeSourceDigest(src))
        }
        const target = h.target(uri, 3, 8)
        const usage = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        const shape = await h.provider.handleStructShapeWithStatusRequest({
            target: h.target(uri, 3, 6), maxDepth: 4
        }, h.documentManager)
        for (const result of [usage, shape]) {
            assert.strictEqual(result.status, 'partial')
            assert.strictEqual(result.unresolvedCandidateCount, 41)
            assert.strictEqual(result.unresolvedCandidates.length, 40)
            assert.deepStrictEqual(result.sources, [
                target.source,
                ...result.unresolvedCandidates.map(c => ({
                    uri: c.uri, lifecycleState: 'closed', rawByteSha256: digests.get(c.uri)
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
        h.setOnResolvePathDetailed(name => {
            if (name === 'first') return makeResolvedPathResult(first)
            if (name === 'last') return makeResolvedPathResult(last)
            return { status: 'not_found' }
        })

        const target = h.target(uri, 2, 8)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.strictEqual(result.unresolvedCandidateCount, 41)
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.uri), [...Array<string>(39).fill(uri), first])
        assert.deepStrictEqual(result.sources.map(s => s.uri), [uri, first])
        assert.strictEqual(result.readers.items.length, 41)
        assert.strictEqual(result.producers.status, 'complete')
        assert.strictEqual(result.readers.status, 'partial')
        assert.strictEqual(result.existenceChecks.status, 'partial')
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
        assert.strictEqual(result.unresolvedCandidateCount, 41)
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.uri), Array<string>(40).fill(uri))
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
                : await h.provider.handleStructShapeWithStatusRequest({ target, maxDepth: 4 }, h.documentManager)

            assert.strictEqual(result.unresolvedCandidateCount, 41)
            assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.uri), Array<string>(40).fill(uri))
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

        assert.strictEqual(result.unresolvedCandidateCount, 2)
        const [first, second] = result.unresolvedCandidates
        assert.deepStrictEqual(first.range, second.range)
        assert.deepStrictEqual(new Set([first.category, second.category]), new Set(['reader', 'existence_check']))
    })

    it('excludes a helper without committed evidence and preserves verified locations', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const src = 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend'
        const helper = h.addFile('/repo/makeConfig.m', src, { openInEditor: false })
        h.setOnResolvePathDetailed(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })
        h.fileInfoIndex.commitCodeInfo(helper, buildFunctionCodeInfo(src), undefined, src)

        const target = h.target(uri, 2, 10)
        const result = await h.provider.handleFieldPathUsagesWithStatusRequest({ target }, h.documentManager)
        assert.strictEqual(result.status, 'partial')
        assert.deepStrictEqual(result.failedFiles, [helper])
        assert.deepStrictEqual(result.sources, [target.source])
        assert.ok(result.readers.items.some(item => item.uri === uri))
        assert.ok(result.producers.items.every(item => item.uri !== helper))
    })

    it('refreshes producers after a watched helper changes during path synchronization', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/consumer.m', 'function out = consumer()\ncfg = makeConfig();\nout = cfg.value;\nend')
        const helper = h.addFile('/repo/makeConfig.m', 'function cfg = makeConfig()\ncfg = struct();\ncfg.value = 10;\nend', { openInEditor: false })
        h.setOnResolvePathDetailed(name => name === 'makeConfig' ? makeResolvedPathResult(helper) : { status: 'not_found' })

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
        assert.strictEqual(result.status, 'complete')
        assert.deepStrictEqual(result.producers.items.map(item => item.expression), ['cfg.value = 20'])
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
        assert.strictEqual(r2.status, 'unsupported')
        assert.deepStrictEqual(r2.sources, [])
        assert.match(r2.unsupportedReason ?? '', /indexWorkspace/)
        assert.strictEqual('reason' in r2, false)
        assert.deepStrictEqual(r2.coverageCauses, [])
        assert.strictEqual(r2.unresolvedCandidateCount, 0)
        for (const category of [r2.producers, r2.readers, r2.existenceChecks]) {
            assert.deepStrictEqual(category, { status: 'unsupported', items: [] })
        }
        sinon.restore()

        const h3 = createFieldAnalysisProviderHarness({ wsState: { state: 'idle' } })
        const u3 = h3.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend')
        const r3 = await h3.provider.handleFieldPathUsagesWithStatusRequest(
            { target: h3.target(u3, 1, 2) },
            h3.documentManager
        )
        assert.strictEqual(r3.status, 'unsupported')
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
            onResolvePathDetailed: undefined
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
        assert.strictEqual(rPart.status, 'partial')
        assert.strictEqual(rPart.producers.status, 'partial')
        assert.strictEqual(rPart.readers.status, 'partial')
        assert.strictEqual(rPart.existenceChecks.status, 'partial')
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
        assert.strictEqual(rDisc.status, 'partial')
        assert.strictEqual(rDisc.producers.status, 'partial')
        assert.strictEqual(rDisc.readers.status, 'partial')
        assert.strictEqual(rDisc.existenceChecks.status, 'partial')
        assert.deepStrictEqual(rDisc.coverageCauses, [
            { kind: 'workspace_discovery', affects: ['producer', 'reader', 'existence_check'] }
        ])
        assert.strictEqual(rDisc.unresolvedCandidateCount, 0)
        assert.doesNotMatch(JSON.stringify(rDisc), /Directory scan permission denied/)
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
        assert.strictEqual(rRetry.status, 'complete')
        assert.deepStrictEqual(rRetry.coverageCauses, [])
        assert.strictEqual(rRetry.unresolvedCandidateCount, 0)
        assert.strictEqual('unsupportedReason' in rRetry, false)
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
        hStable.setOnResolvePathDetailed((name) => name === 'makeConfig'
            ? makeResolvedPathResult(helperUri)
            : { status: 'not_found' }
        )

        const stableRes = await hStable.provider.handleFieldPathUsagesWithStatusRequest(
            { target: hStable.target(consumerUri, 2, 10) },
            hStable.documentManager
        )
        assert.strictEqual(stableRes.status, 'complete')
        assert.deepStrictEqual(stableRes.sources, [
            hStable.target(consumerUri, 2, 10).source,
            { uri: helperUri, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperV1) }
        ])
        assert.strictEqual(hStable.ensureAllOpenStub.callCount, 1)
        assert.strictEqual(hStable.ensureWorkspaceIndexedStub.callCount, 1)
        assert.strictEqual(hStable.ensurePathReadyStub.callCount, 1)
        assert.ok(
            stableRes.producers.items.some(item => item.uri === helperUri && item.range.start.line === 3),
            'Expected producer on line 3 of makeConfig.m'
        )
        assert.ok(
            stableRes.readers.items.some(item => item.uri === consumerUri && item.range.start.line === 2),
            'Expected reader on line 2 of consumer.m'
        )
        sinon.restore()

        const hRetry = createFieldAnalysisProviderHarness()
        const retryConsumerUri = hRetry.addFile('/repo/consumer.m', consumerSrc)
        const retryHelperUri = hRetry.addFile('/repo/makeConfig.m', helperV1, { openInEditor: false })
        let invalidatedOnce = false
        hRetry.setOnResolvePathDetailed((name) => {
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
        assert.strictEqual(retryRes.status, 'complete')
        assert.deepStrictEqual(retryRes.sources, [
            hRetry.target(retryConsumerUri, 2, 10).source,
            { uri: retryHelperUri, lifecycleState: 'closed', rawByteSha256: computeSourceDigest(helperV2) }
        ])
        assert.strictEqual(hRetry.ensureAllOpenStub.callCount, 2)
        assert.strictEqual(hRetry.ensureWorkspaceIndexedStub.callCount, 2)
        assert.strictEqual(hRetry.ensurePathReadyStub.callCount, 2)
        assert.ok(
            retryRes.producers.items.some(item => item.uri === retryHelperUri && item.range.start.line === 4),
            'Expected fresh producer on line 4 of updated makeConfig.m'
        )
        assert.ok(
            !retryRes.producers.items.some(item => item.uri === retryHelperUri && item.range.start.line === 3),
            'Expected stale v1 producer line to be replaced'
        )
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
        const bothEnteredAttempt1 = createDeferred<void>()
        const req1EnteredAttempt2 = createDeferred<void>()

        const pathReadyEntered: number[] = []
        h.setOnEnsurePathReady(async (callNum) => {
            pathReadyEntered.push(callNum)
            if (pathReadyEntered.length === 2) {
                bothEnteredAttempt1.resolve()
            }
            if (callNum === 1) {
                return await req1Attempt1Gate.promise
            }
            if (callNum === 2) {
                return await req2Attempt1Gate.promise
            }
            if (callNum === 3) {
                req1EnteredAttempt2.resolve()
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
        assert.strictEqual(res2.status, 'complete')
        assert.strictEqual(res2.producers.items.length, 1)
        assert.strictEqual(res2.producers.items[0].uri, uriB)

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
})
