// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { ErrorCodes, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import FileInfoIndex from '../../../src/indexing/FileInfoIndex'
import Indexer from '../../../src/indexing/Indexer'
import WorkspaceIndexer from '../../../src/indexing/WorkspaceIndexer'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../../src/notifications/NotificationService'
import ImplementationProvider from '../../../src/providers/navigation/ImplementationProvider'
import {
    parseImplementationsV7Params,
    parseOutgoingParams,
    parseReferencesParams,
    parseFieldPathUsagesParams,
    parseStructShapeParams,
    parseSymbolQueryParams
} from '../../../src/providers/navigation/MatlabNavigationProtocol'
import NavigationSupportProvider from '../../../src/providers/navigation/NavigationSupportProvider'
import PathResolver from '../../../src/providers/navigation/PathResolver'
import { toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'

describe('MatlabNavigationProtocol', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('requires source evidence for every named lookup', () => {
        const uri = toCanonicalFileUri('/repo/main.m')
        const selector = { kind: 'namePath', segments: [{ name: 'main' }], matchMode: 'exact' }
        const source = { uri, lifecycleState: 'open', openVersion: 0, textUtf8Sha256: 'a'.repeat(64) }
        const references = (params: object) => parseReferencesParams({
            ...params, includeDeclaration: true, includeImports: false
        })
        for (const parse of [references, parseImplementationsV7Params, parseOutgoingParams]) {
            const target = { kind: 'name', source, selector }
            assert.throws(() => parse({ target: { kind: 'name', uri, selector } }), { code: ErrorCodes.InvalidParams })
            assert.throws(() => parse({ target: { ...target, uri } }), { code: ErrorCodes.InvalidParams })
            assert.deepStrictEqual(parse({ target }).target, target)
        }
    })

    it('restricts named actions to precise selectors with explicit overloads', () => {
        const source = { uri: toCanonicalFileUri('/repo/main.m'), lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }
        const selector = {
            kind: 'qualifiedName', qualifiedPath: 'pkg.F', matchMode: 'suffix',
            overloadIndex: 0, localSegments: [{ name: 'nested', overloadIndex: 1 }]
        }
        const target = { kind: 'name', source, selector }
        const references = (params: object) => parseReferencesParams({
            ...params, includeDeclaration: true, includeImports: false
        })
        for (const parse of [references, parseImplementationsV7Params, parseOutgoingParams]) {
            assert.deepStrictEqual(parse({ target }).target, target)
            for (const invalid of [
                { kind: 'all' }, { ...selector, matchMode: 'substring' }, { ...selector, matchMode: 'anchoredSubstring' },
                { ...selector, overloadIndx: 1 }, { ...selector, localSegments: [] },
                { ...selector, localSegments: [{ name: 'nested', overloadIndx: 1 }] }
            ]) {
                assert.throws(() => parse({ target: { ...target, selector: invalid } }), { code: ErrorCodes.InvalidParams })
            }
        }
    })

    for (const uri of [
        'file:////repo/main.m', 'file://server//share/main.m', 'file:///%2Frepo/main.m',
        'file://%2fserver/share/main.m', 'file:///repo%2Fmain.m', 'file:///repo/\uD800.m'
    ]) {
        it(`rejects invalid file URI ${JSON.stringify(uri)} in searches and named actions`, () => {
            const selector = { kind: 'namePath', segments: [{ name: 'main' }], matchMode: 'exact' }
            for (const kind of ['file', 'directory']) {
                const query = { scope: { kind, uri }, selector, view: 'physical', depth: 0 }
                assert.throws(() => parseSymbolQueryParams(query), { code: ErrorCodes.InvalidParams })
            }
            const source = { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }
            const target = { kind: 'name', source, selector }
            assert.throws(() => parseImplementationsV7Params({ target }), { code: ErrorCodes.InvalidParams })
        })
    }

    it('preserves escaped file names and network shares in searches and named actions', () => {
        const selector = { kind: 'namePath', segments: [{ name: 'main' }], matchMode: 'exact' }
        for (const uri of ['file:///c%3A/pkg%20%23%252F/%6Dain.m', 'file://server/share/%E2%82%AC/main.m']) {
            const scope = { kind: 'file', uri }
            const query = parseSymbolQueryParams({ scope, selector, view: 'physical', depth: 0 })
            assert.deepStrictEqual(query.scope, { kind: 'file', uri: toCanonicalFileUri(uri) })
            const source = { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }
            const target = { kind: 'name', source, selector }
            assert.strictEqual(parseImplementationsV7Params({ target }).target.source.uri, toCanonicalFileUri(uri))
        }
    })

    it('validates field targets, depth and site mode before analysis', () => {
        const uri = toCanonicalFileUri('/repo/main.m')
        const source = { uri, lifecycleState: 'closed', rawByteSha256: 'b'.repeat(64) }
        const position = { line: 0, character: 5 }
        const target = { kind: 'position', source, position }
        assert.deepStrictEqual(parseFieldPathUsagesParams({ target }), { target })
        for (const siteMode of ['sampled', 'counts']) {
            const request = { target, maxDepth: 8, siteMode }
            assert.deepStrictEqual(parseStructShapeParams(request), request)
            assert.throws(() => parseFieldPathUsagesParams({ target, siteMode }), { code: ErrorCodes.InvalidParams })
        }
        for (const params of [
            { target, maxDepth: 4 },
            { target, maxDepth: 4, siteMode: 'counts', includeSites: false },
            ...[null, false, 0, 'all', 'sample', 'Counts'].map(siteMode => ({ target, maxDepth: 4, siteMode }))
        ]) {
            assert.throws(() => parseStructShapeParams(params), { code: ErrorCodes.InvalidParams })
        }
        for (const badUri of ['file:///repo/ma\tin.m', 'file:///repo/ma\nin.m', 'file:///repo%5Cmain.m', 'file:///repo/ma%0Ain.m']) {
            const input = { target: { ...target, source: { ...source, uri: badUri } } }
            assert.throws(() => parseFieldPathUsagesParams(input), { code: ErrorCodes.InvalidParams })
            assert.throws(() => parseStructShapeParams({ ...input, maxDepth: 4, siteMode: 'counts' }), { code: ErrorCodes.InvalidParams })
        }
        for (const maxDepth of [undefined, null, 0, 9, 1.5, true, '4']) {
            assert.throws(() => parseStructShapeParams({ target, maxDepth, siteMode: 'sampled' }), { code: ErrorCodes.InvalidParams })
        }
        for (const input of [{ textDocument: { uri }, position }, { target: { ...target, uri } }, { target: { kind: 'script', source } }]) {
            assert.throws(() => parseFieldPathUsagesParams(input), { code: ErrorCodes.InvalidParams })
            assert.throws(() => parseStructShapeParams({ ...input, maxDepth: 4, siteMode: 'counts' }), { code: ErrorCodes.InvalidParams })
        }
    })

    it('rejects the former unbound textDocument/position request shape on matlab/definitionWithStatus', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const matlabLifecycleManager = new MatlabLifecycleManager()
        sinon.stub(NotificationService, 'sendNotification')
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)

        const uri = toCanonicalFileUri('/repo/caller.m')
        const doc = TextDocument.create(uri, 'matlab', 1, 'function y = caller()\n    y = 1;\nend\n')
        const documentManager = new TextDocuments(TextDocument)
        sinon.stub(documentManager, 'get').returns(doc)
        sinon.stub(documentManager, 'all').returns([doc])

        const provider = new NavigationSupportProvider(
            matlabLifecycleManager,
            fileInfoIndex,
            {} as Indexer,
            { ensureDocumentIndexIsUpdated: sinon.stub().resolves(true), ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true) } as unknown as DocumentIndexer,
            { getCacheEpoch: () => 1, resolvePathDetailed: sinon.stub().resolves({ status: 'not_found' }) } as unknown as PathResolver
        )

        const legacyUnboundParams = {
            textDocument: { uri },
            position: { line: 1, character: 4 }
        }

        await assert.rejects(
            async () => await provider.handleDefinitionWithStatusRequest(legacyUnboundParams as any, documentManager),
            (err: unknown) => {
                assert.ok(err instanceof ResponseError, `Expected ResponseError, got ${String(err)}`)
                assert.strictEqual(err.code, ErrorCodes.InvalidParams)
                assert.match(err.message, /target/i)
                return true
            }
        )
    })

    it('rejects the former unbound textDocument/position/context request shape on matlab/referencesWithStatus', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const matlabLifecycleManager = new MatlabLifecycleManager()
        sinon.stub(NotificationService, 'sendNotification')
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)

        const uri = toCanonicalFileUri('/repo/callee.m')
        const doc = TextDocument.create(uri, 'matlab', 1, 'function y = callee(x)\n    y = x + 1;\nend\n')
        const documentManager = new TextDocuments(TextDocument)
        sinon.stub(documentManager, 'get').returns(doc)
        sinon.stub(documentManager, 'all').returns([doc])

        const provider = new NavigationSupportProvider(
            matlabLifecycleManager,
            fileInfoIndex,
            {} as Indexer,
            { ensureDocumentIndexIsUpdated: sinon.stub().resolves(true), ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true) } as unknown as DocumentIndexer,
            { getCacheEpoch: () => 1, resolvePathDetailed: sinon.stub().resolves({ status: 'not_found' }) } as unknown as PathResolver
        )

        const legacyUnboundParams = {
            textDocument: { uri },
            position: { line: 0, character: 13 },
            context: { includeDeclaration: false }
        }

        await assert.rejects(
            async () => await provider.handleReferencesWithStatusRequest(legacyUnboundParams as any, documentManager),
            (err: unknown) => {
                assert.ok(err instanceof ResponseError, `Expected ResponseError, got ${String(err)}`)
                assert.strictEqual(err.code, ErrorCodes.InvalidParams)
                assert.match(err.message, /target/i)
                return true
            }
        )
    })

    it('rejects bare textDocument/position and malformed payloads on matlab/resolveImplementations', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const matlabLifecycleManager = new MatlabLifecycleManager()
        sinon.stub(NotificationService, 'sendNotification')
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)

        const uri = toCanonicalFileUri('/repo/Base.m')
        const doc = TextDocument.create(uri, 'matlab', 1, 'classdef Base\nend\n')
        const documentManager = new TextDocuments(TextDocument)
        sinon.stub(documentManager, 'get').returns(doc)
        sinon.stub(documentManager, 'all').returns([doc])

        const provider = new ImplementationProvider(
            matlabLifecycleManager,
            fileInfoIndex,
            {} as Indexer,
            { ensureDocumentIndexIsUpdated: sinon.stub().resolves(true), ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true) } as unknown as DocumentIndexer,
            { getCacheEpoch: () => 1, resolvePathDetailed: sinon.stub().resolves({ status: 'not_found' }) } as unknown as PathResolver,
            {} as WorkspaceIndexer,
            { getPathEpoch: () => 1, ensurePathReady: sinon.stub().resolves(1) } as unknown as PathSynchronizer
        )

        const invalidPayloads: unknown[] = [
            null,
            [],
            {},
            { textDocument: { uri }, position: { line: 0, character: 9 } },
            { target: null },
            {
                target: {
                    kind: 'name',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                    selector: { kind: 'namePath', segments: [{ name: 'Base' }], matchMode: 'exact' }
                },
                extra: true
            },
            {
                target: {
                    kind: 'position',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: 'bad' },
                    position: { line: 0, character: 9 }
                }
            },
            {
                target: {
                    kind: 'position',
                    source: { uri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: 'a'.repeat(64), extra: 1 },
                    position: { line: 0, character: 9 }
                }
            },
            {
                target: {
                    kind: 'name',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                    selector: { kind: 'namePath', segments: [], matchMode: 'exact' }
                }
            }
        ]

        for (const payload of invalidPayloads) {
            await assert.rejects(
                async () => await provider.handleResolveImplementationsRequest(payload, documentManager),
                (err: unknown) => {
                    assert.ok(err instanceof ResponseError, `Expected ResponseError for ${JSON.stringify(payload)}`)
                    assert.strictEqual(err.code, ErrorCodes.InvalidParams)
                    return true
                }
            )
        }

        const validClosed = parseImplementationsV7Params({
            target: {
                kind: 'position',
                source: { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                position: { line: 0, character: 9 }
            }
        })
        assert.strictEqual(validClosed.target.kind, 'position')

        const validNamed = parseImplementationsV7Params({
            target: {
                kind: 'name',
                source: { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                selector: { kind: 'namePath', segments: [{ name: 'Base' }, { name: 'run' }], matchMode: 'exact' }
            }
        })
        assert.strictEqual(validNamed.target.kind, 'name')
    })

    it('parses valid matlab/resolveOutgoingCalls targets and rejects malformed or legacy payloads', () => {
        const uri = toCanonicalFileUri('/repo/caller.m')
        const sha = 'a'.repeat(64)

        const validNamed = parseOutgoingParams({
            target: {
                kind: 'name',
                source: { uri, lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) },
                selector: { kind: 'namePath', segments: [{ name: 'mainFn' }], matchMode: 'exact' }
            }
        })
        assert.strictEqual(validNamed.target.kind, 'name')
        assert.strictEqual(validNamed.target.source.uri, uri)

        const validScriptClosed = parseOutgoingParams({
            target: {
                kind: 'script',
                source: { uri, lifecycleState: 'closed', rawByteSha256: sha }
            }
        })
        assert.strictEqual(validScriptClosed.target.kind, 'script')
        assert.strictEqual(validScriptClosed.target.source.lifecycleState, 'closed')

        const validScriptOpenZero = parseOutgoingParams({
            target: {
                kind: 'script',
                source: { uri, lifecycleState: 'open', openVersion: 0, textUtf8Sha256: sha }
            }
        })
        assert.strictEqual(validScriptOpenZero.target.kind, 'script')
        assert.strictEqual(validScriptOpenZero.target.source.lifecycleState, 'open')
        if (validScriptOpenZero.target.source.lifecycleState === 'open') {
            assert.strictEqual(validScriptOpenZero.target.source.openVersion, 0)
        }

        const invalidPayloads: unknown[] = [
            null,
            [],
            {},
            { target: null },
            // Closed record with an extra open field
            {
                target: {
                    kind: 'script',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: sha, openVersion: 1 }
                }
            },
            // Fractional openVersion
            {
                target: {
                    kind: 'script',
                    source: { uri, lifecycleState: 'open', openVersion: 1.5, textUtf8Sha256: sha }
                }
            },
            // Malformed SHA-256
            {
                target: {
                    kind: 'script',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: 'A'.repeat(64) }
                }
            },
            {
                target: {
                    kind: 'script',
                    source: { uri, lifecycleState: 'open', openVersion: 0, textUtf8Sha256: 'not-a-sha' }
                }
            },
            // Position target (forbidden for outgoing calls)
            {
                target: {
                    kind: 'position',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: sha },
                    position: { line: 0, character: 0 }
                }
            },
            // Legacy v7 request shape
            {
                textDocument: { uri },
                position: { line: 0, character: 0 }
            },
            // Extra key on params
            {
                target: {
                    kind: 'script',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: sha }
                },
                extra: true
            },
            // Extra key on script target
            {
                target: {
                    kind: 'script',
                    source: { uri, lifecycleState: 'closed', rawByteSha256: sha },
                    position: { line: 0, character: 0 }
                }
            }
        ]

        for (const payload of invalidPayloads) {
            assert.throws(
                () => parseOutgoingParams(payload),
                (err: unknown) => {
                    assert.ok(err instanceof ResponseError, `Expected ResponseError for ${JSON.stringify(payload)}`)
                    assert.strictEqual(err.code, ErrorCodes.InvalidParams)
                    return true
                }
            )
        }
    })
})
