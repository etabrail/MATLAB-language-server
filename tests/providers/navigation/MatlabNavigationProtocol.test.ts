// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { ErrorCodes, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import FileInfoIndex from '../../../src/indexing/FileInfoIndex'
import Indexer from '../../../src/indexing/Indexer'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import NotificationService from '../../../src/notifications/NotificationService'
import NavigationSupportProvider from '../../../src/providers/navigation/NavigationSupportProvider'
import PathResolver from '../../../src/providers/navigation/PathResolver'
import { toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'

describe('MatlabNavigationProtocol (v6)', () => {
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
})
