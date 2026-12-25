// Copyright 2024 - 2025 The MathWorks, Inc.
import assert from 'assert'
import sinon from 'sinon'

import getMockConnection from '../../mocks/Connection.mock'
import getMockMvm from '../../mocks/Mvm.mock'

import FormatSupportProvider from '../../../src/providers/formatting/FormatSupportProvider'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import ClientConnection from '../../../src/ClientConnection'

import { TextDocument } from 'vscode-languageserver-textdocument'
import { _Connection, DocumentFormattingParams, DocumentRangeFormattingParams, Range, TextDocuments, TextEdit } from 'vscode-languageserver'

describe('FormatSupportProvider', () => {
    let formatSupportProvider: FormatSupportProvider
    let matlabLifecycleManager: MatlabLifecycleManager
    let documentManager: TextDocuments<TextDocument>
    let mockMvm: any
    let mockTextDocument: TextDocument

    const setup = (documentContents: string) => {
        matlabLifecycleManager = new MatlabLifecycleManager()
        mockMvm = getMockMvm()
        formatSupportProvider = new FormatSupportProvider(matlabLifecycleManager, mockMvm)
        documentManager = new TextDocuments(TextDocument)
        mockTextDocument = TextDocument.create('file:///test.m', 'matlab', 1, documentContents)
        
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').returns({} as any)
        sinon.stub(documentManager, 'get').returns(mockTextDocument)
    }

    const teardown = () => {
        sinon.restore()
    }

    before(() => {
        ClientConnection._setConnection(getMockConnection())
    })

    after(() => {
        ClientConnection._clearConnection()
    })

    describe('#handleDocumentFormatRequest', () => {
        beforeEach(() => setup('function y = test(x)\ny = x + 1;\nend'))
        afterEach(() => teardown())

        // Because the actual formatting logic occurs in MATLAB, the actual value of these
        // params are not tested in this file. So, define static params for each test.
        const mockParams = {
            textDocument: { uri: 'file:///test.m' },
            options: { insertSpaces: true, tabSize: 4 }
        } as DocumentFormattingParams

        it('should return null if no document to format', async () => {
            // return undefined text document
            (documentManager.get as sinon.SinonStub).returns(undefined)

            const res = await formatSupportProvider.handleDocumentFormatRequest(mockParams, documentManager)

            assert.equal(res, null, 'Result should be null when there is no document')
        })

        it('should return empty array of edits if no formatted code received', async () => {
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns(null)

            const res = await formatSupportProvider.handleDocumentFormatRequest(mockParams, documentManager)

            assert.deepEqual(res, [], 'Result should be an empty array of edits when no formatted code is received')
        })

        it('should return a single replacement edit for formatted code', async () => {
            const formattedCode = 'if true\n    x = 1;\nend'
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns(formattedCode)

            const res = await formatSupportProvider.handleDocumentFormatRequest(mockParams, documentManager)

            assert.ok(res instanceof Array, 'Result should be an array')
            assert.ok(res.length === 1, 'Result should contain a single item')
            
            const textEdit = res[0]
            assert.ok(TextEdit.is(textEdit), 'Result should contain a TextEdit')
            assert.deepEqual(textEdit.range, Range.create(0, 0, 2, 3), 'TextEdit should replace the entire document')
            assert.equal(textEdit.newText, formattedCode, 'TextEdit should contain the formatted code')
        })

        it('should discard stale formatting edits if the document changes while formatting is in flight', async () => {
            let resolveFormatted!: (value: string) => void
            const pendingFormat = new Promise<string>(resolve => {
                resolveFormatted = resolve
            })
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns(pendingFormat)

            const requestPromise = formatSupportProvider.handleDocumentFormatRequest(mockParams, documentManager)
            await new Promise(resolve => setImmediate(resolve))

            // Simulate the document advancing to a newer version while MATLAB is formatting
            const updatedDoc = TextDocument.create('file:///test.m', 'matlab', 2, 'function y = test(x)\ny = x + 2;\nend');
            (documentManager.get as sinon.SinonStub).returns(updatedDoc)

            resolveFormatted('function y = test(x)\n    y = x + 1;\nend')
            const res = await requestPromise

            assert.deepStrictEqual(res, [])
        })
    })

    describe('#handleDocumentRangeFormatRequest', () => {
        beforeEach(() => setup('if true\nif true\nx = 1;\ny = 2;\nend\nend'))
        afterEach(() => teardown())
        
        // Because the actual formatting logic occurs in MATLAB, the actual value of these
        // params are not tested in this file. So, define static params for each test.
        const mockParams = {
            textDocument: { uri: 'file:///test.m' },
            options: { insertSpaces: true, tabSize: 4 },
            range: Range.create(2, 3, 4, 5)
        } as DocumentRangeFormattingParams

        it('should return null if no document to format', async () => {
            // return undefined text document
            (documentManager.get as sinon.SinonStub).returns(undefined)

            const res = await formatSupportProvider.handleDocumentRangeFormatRequest(mockParams, documentManager)

            assert.equal(res, null, 'Result should be null when there is no document')
        })

        it('should return empty array of edits if no formatted code received', async () => {
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns(null)

            const res = await formatSupportProvider.handleDocumentRangeFormatRequest(mockParams, documentManager)

            assert.deepEqual(res, [], 'Result should be an empty array of edits when no formatted code is received')
        })

        it('should return a single replacement editor for the formatted lines', async () => {
            const formattedCode = 'if true\nif true\n    x = 1;\n    y = 2;\nend\nend'
            const formattedLines = '    x = 1;\n    y = 2;\nend'
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns(formattedCode)

            const res = await formatSupportProvider.handleDocumentRangeFormatRequest(mockParams, documentManager)

            assert.ok(res instanceof Array, 'Result should be an array')
            assert.ok(res.length === 1, 'Result should contain a single item')
            
            const textEdit = res[0]
            assert.ok(TextEdit.is(textEdit), 'Result should contain a TextEdit')
            assert.deepEqual(textEdit.range, Range.create(2, 0, 4, 3), 'TextEdit should replace the formatted lines')
            assert.equal(textEdit.newText, formattedLines, 'TextEdit should contain the formatted lines')
        })

        it('should not format the last line if selection ends at first position on line', async () => {
            const mockParams = {
                textDocument: { uri: 'file:///test.m' },
                options: { insertSpaces: true, tabSize: 4 },
                range: Range.create(2, 3, 4, 0)
            } as DocumentRangeFormattingParams

            const formattedCode = 'if true\nif true\n    x = 1;\n    y = 2;\nend\nend'
            const formattedLines = '    x = 1;\n    y = 2;'
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns(formattedCode)

            const res = await formatSupportProvider.handleDocumentRangeFormatRequest(mockParams, documentManager)

            assert.ok(res instanceof Array, 'Result should be an array')
            assert.ok(res.length === 1, 'Result should contain a single item')
            
            const textEdit = res[0]
            assert.ok(TextEdit.is(textEdit), 'Result should contain a TextEdit')
            assert.deepEqual(textEdit.range, Range.create(2, 0, 3, 6), 'TextEdit should not include line 4')
            assert.equal(textEdit.newText, formattedLines, 'TextEdit should contain the formatted lines')
        })

        it('should preserve CRLF line endings without stripping trailing CR on range-formatted CRLF documents', async () => {
            teardown()
            setup('if true\r\nx = 1;\r\ny = 2;\r\nend')
            const crlfRangeParams = {
                textDocument: { uri: 'file:///test.m' },
                options: { insertSpaces: true, tabSize: 4 },
                range: Range.create(1, 0, 3, 0)
            } as DocumentRangeFormattingParams

            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns('if true\n    x = 1;\n    y = 2;\nend')
            const res = await formatSupportProvider.handleDocumentRangeFormatRequest(crlfRangeParams, documentManager)
            assert.ok(Array.isArray(res) && res.length === 1)
            // Line 2 is `y = 2;\r` -> endChar must be 6 (before `\r`), NOT 7, so `\r\n` after line 2 stays intact!
            assert.deepEqual(res[0].range, Range.create(1, 0, 2, 6))
            assert.equal(res[0].newText, '    x = 1;\r\n    y = 2;')
        })

        it('should strip UTF-8 BOM before formatCode.m and restore cleanly without double-BOM (C2)', async () => {
            teardown()
            setup('\uFEFFif true\nx = 1;\nend')
            const stub = sinon.stub(formatSupportProvider as any, 'getFormattedText').returns('if true\n    x = 1;\nend')

            const fullRes = await formatSupportProvider.handleDocumentFormatRequest(
                { textDocument: { uri: 'file:///test.m' }, options: { insertSpaces: true, tabSize: 4 } },
                documentManager
            )
            assert.ok(Array.isArray(fullRes) && fullRes.length === 1)
            // formatCode.m must receive text WITHOUT leading U+FEFF
            assert.strictEqual(stub.firstCall.args[0], 'if true\nx = 1;\nend')
            // Replacement preserves single leading BOM
            assert.strictEqual(fullRes[0].newText, '\uFEFFif true\n    x = 1;\nend')

            // Range formatting on line 1..1 must NOT prepend BOM
            const rangeRes = await formatSupportProvider.handleDocumentRangeFormatRequest(
                { textDocument: { uri: 'file:///test.m' }, options: { insertSpaces: true, tabSize: 4 }, range: Range.create(1, 0, 2, 0) },
                documentManager
            )
            assert.ok(Array.isArray(rangeRes) && rangeRes.length === 1)
            assert.strictEqual(rangeRes[0].newText, '    x = 1;')
        })

        it('should preserve dominant CRLF on mixed documents and avoid inverting zero-width ranges (M16/L8)', async () => {
            teardown()
            // 3 CRLF lines + 1 stray LF line -> dominant CRLF must win
            setup('if true\r\nx = 1;\r\ny = 2;\nz = 3;\r\nend')
            sinon.stub(formatSupportProvider as any, 'getFormattedText').returns('if true\n    x = 1;\n    y = 2;\n    z = 3;\nend')

            const fullRes = await formatSupportProvider.handleDocumentFormatRequest(
                { textDocument: { uri: 'file:///test.m' }, options: { insertSpaces: true, tabSize: 4 } },
                documentManager
            )
            assert.ok(Array.isArray(fullRes) && fullRes.length === 1)
            assert.strictEqual(fullRes[0].newText.includes('\r\n'), true)

            // Zero-width range (2, 0)..(2, 0) must format line 2 (NOT inverted 2..1!)
            const zeroWidth = await formatSupportProvider.handleDocumentRangeFormatRequest(
                { textDocument: { uri: 'file:///test.m' }, options: { insertSpaces: true, tabSize: 4 }, range: Range.create(2, 0, 2, 0) },
                documentManager
            )
            assert.ok(Array.isArray(zeroWidth) && zeroWidth.length === 1)
            assert.strictEqual(zeroWidth[0].range.start.line, 2)
            assert.strictEqual(zeroWidth[0].range.end.line, 2)

            // L9: out-of-bounds range clamps cleanly and inverted range returns []
            const clamped = await formatSupportProvider.handleDocumentRangeFormatRequest(
                { textDocument: { uri: 'file:///test.m' }, options: { insertSpaces: true, tabSize: 4 }, range: Range.create(0, 0, 999, 0) },
                documentManager
            )
            assert.ok(Array.isArray(clamped) && clamped.length === 1)
            assert.strictEqual(clamped[0].range.end.line, 4)

            const inverted = await formatSupportProvider.handleDocumentRangeFormatRequest(
                { textDocument: { uri: 'file:///test.m' }, options: { insertSpaces: true, tabSize: 4 }, range: Range.create(4, 0, 2, 0) },
                documentManager
            )
            assert.deepStrictEqual(inverted, [])
        })
    })
})
