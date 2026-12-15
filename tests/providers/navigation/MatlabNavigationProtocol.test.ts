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
    parseOutgoingParams
} from '../../../src/providers/navigation/MatlabNavigationProtocol'
import NavigationSupportProvider from '../../../src/providers/navigation/NavigationSupportProvider'
import PathResolver from '../../../src/providers/navigation/PathResolver'
import { toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'

describe('MatlabNavigationProtocol (v10)', () => {
    afterEach(() => {
        sinon.restore()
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
                    uri,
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
                    uri,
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
                uri,
                selector: { kind: 'namePath', segments: [{ name: 'Base' }, { name: 'run' }], matchMode: 'exact' }
            }
        })
        assert.strictEqual(validNamed.target.kind, 'name')
    })

    it('parses valid v8 matlab/resolveOutgoingCalls targets and rejects malformed or legacy payloads', () => {
        const uri = toCanonicalFileUri('/repo/caller.m')
        const sha = 'a'.repeat(64)

        const validNamed = parseOutgoingParams({
            target: {
                kind: 'name',
                uri,
                selector: { kind: 'namePath', segments: [{ name: 'mainFn' }], matchMode: 'exact' }
            }
        })
        assert.strictEqual(validNamed.target.kind, 'name')
        assert.strictEqual(validNamed.target.uri, uri)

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
