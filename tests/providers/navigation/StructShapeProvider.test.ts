// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    LSPErrorCodes,
    Position,
    ResponseError
} from 'vscode-languageserver'
import {
    createFieldAnalysisProviderHarness,
    makeResolvedPathResult
} from '../../helpers/fieldAnalysisTestSupport'

describe('FieldPathProvider structShapeWithStatus (Wave 9b)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('returns typed StructShapeWithStatusResult unsupported when indexWorkspace is false or wsState is idle', async () => {
        const hDisabled = createFieldAnalysisProviderHarness({ indexWorkspace: false })
        const uri = hDisabled.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        const r1 = await hDisabled.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9),
            maxDepth: 2
        }, hDisabled.documentManager)
        assert.strictEqual(r1.status, 'unsupported')
        assert.strictEqual(r1.producedStatus, 'unsupported')
        assert.strictEqual(r1.consumedStatus, 'unsupported')
        assert.strictEqual(r1.maxDepth, 2)
        assert.strictEqual(r1.fieldCount, 0)
        assert.deepStrictEqual(r1.fields, {})

        sinon.restore()
        const hIdle = createFieldAnalysisProviderHarness({ wsState: { state: 'idle' } })
        const uri2 = hIdle.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        const r2 = await hIdle.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri: uri2 },
            position: Position.create(0, 9),
            maxDepth: 99
        }, hIdle.documentManager)
        assert.strictEqual(r2.status, 'unsupported')
        assert.strictEqual(r2.maxDepth, 8)
    })

    it('sanitizes maxDepth bounds [1, 8] with default 4 and returns complete struct shape', async () => {
        const h = createFieldAnalysisProviderHarness()
        const src = [
            'function cfg = build()',
            'cfg = struct();',
            'cfg.a = struct(\'b\', struct(\'c\', 1));',
            'x = cfg.a.b.c;',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src)

        // Non-integer maxDepth falls back to default 4
        const resDefault = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9),
            maxDepth: 1.5
        }, h.documentManager)
        assert.strictEqual(resDefault.status, 'complete')
        assert.strictEqual(resDefault.maxDepth, 4)
        assert.strictEqual(resDefault.truncatedByDepth, false)
        assert.strictEqual(resDefault.fieldCount, 3)

        // Clamped low maxDepth=0 -> 1
        const resClamped = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9),
            maxDepth: 0
        }, h.documentManager)
        assert.strictEqual(resClamped.status, 'complete')
        assert.strictEqual(resClamped.maxDepth, 1)
        assert.strictEqual(resClamped.truncatedByDepth, true)
        assert.strictEqual(resClamped.fieldCount, 1)
    })

    it('throws ContentModified when workspace snapshot keeps mutating across attempts', async () => {
        const h = createFieldAnalysisProviderHarness()
        const uri = h.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend')
        h.setOnGetPathEpoch(() => h.bumpPathEpoch())
        await assert.rejects(
            async () => await h.provider.handleStructShapeWithStatusRequest({
                textDocument: { uri },
                position: Position.create(0, 9)
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.ensureAllOpenStub.callCount, 2)
    })

    it('M11: retries and returns fresh v2 shape when an open doc mutates during pre-snapshot readiness, and throws ContentModified if stale on both attempts', async () => {
        const v1Src = 'function s = f()\ns = struct(\'oldField\', 1);\nend'
        const v2Src = 'function s = f()\ns = struct(\'newField\', 2);\nend'

        const h = createFieldAnalysisProviderHarness()
        const targetUri = h.addFile('/repo/f.m', v1Src, { openVersion: 1 })
        h.setOnEnsurePathReady((attempt) => {
            // Mutate open doc to v2 during attempt 1 readiness BEFORE snapshot capture
            if (attempt === 1) {
                h.updateOpenDocument(targetUri, v2Src, 2, { commitIndex: false })
            }
        })
        h.setOnEnsureAllOpenDocumentsIndexed((attempt) => {
            // Attempt 2 flushes and commits v2 index
            if (attempt === 2) {
                h.commitOpenDocument(targetUri, v2Src, 2)
            }
        })

        const res = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri: targetUri },
            position: Position.create(0, 9)
        }, h.documentManager)
        assert.strictEqual(res.status, 'complete')
        assert.strictEqual(h.ensureAllOpenStub.callCount, 2)
        assert.ok(res.fields.newField != null, 'Expected retry to analyze fresh v2 buffer')
        assert.strictEqual(res.fields.oldField, undefined)

        // Persistent stale open doc across both attempts throws ContentModified (never returns stale v1)
        sinon.restore()
        const hStale = createFieldAnalysisProviderHarness()
        const staleUri = hStale.addFile('/repo/f.m', v1Src, { openVersion: 1 })
        hStale.setOnEnsurePathReady(() => {
            hStale.updateOpenDocument(staleUri, v2Src, 2, { commitIndex: false })
        })
        await assert.rejects(
            async () => await hStale.provider.handleStructShapeWithStatusRequest({
                textDocument: { uri: staleUri },
                position: Position.create(0, 9)
            }, hStale.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(hStale.ensureAllOpenStub.callCount, 2)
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
            textDocument: { uri },
            position: Position.create(0, 9)
        }, h.documentManager)
        assert.strictEqual(res.status, 'unsupported')
        assert.ok((res.reason ?? '').includes('excluded'))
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
            textDocument: { uri: targetUri },
            position: Position.create(0, 9)
        }, hElig.documentManager)
        assert.strictEqual(res2.status, 'complete')
        assert.strictEqual(hElig.ensureAllOpenStub.callCount, 2)
        assert.ok(res2.fields.a != null)
        assert.ok(res2.fields.peerField != null, 'Expected retry to include newly eligible peer file')
    })
})
