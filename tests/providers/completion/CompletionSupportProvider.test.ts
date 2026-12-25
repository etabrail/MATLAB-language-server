// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'

import {
    CompletionItemKind,
    CompletionParams,
    InsertTextFormat,
    Position,
    SignatureHelpParams,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import ConfigurationManager, { Argument } from '../../../src/lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import CompletionSupportProvider from '../../../src/providers/completion/CompletionSupportProvider'
import getMockMvm from '../../mocks/Mvm.mock'

describe('CompletionSupportProvider', () => {
    let provider: CompletionSupportProvider
    let documentManager: TextDocuments<TextDocument>
    let getDocStub: sinon.SinonStub
    let mockMvm: ReturnType<typeof getMockMvm>
    let doc: TextDocument

    const setup = (content: string = 'foo(a, b)') => {
        const matlabLifecycleManager = new MatlabLifecycleManager()
        mockMvm = getMockMvm()
        mockMvm.isReady.returns(true)
        provider = new CompletionSupportProvider(matlabLifecycleManager, mockMvm)
        documentManager = new TextDocuments(TextDocument)
        doc = TextDocument.create('file:///test.m', 'matlab', 1, content)
        getDocStub = sinon.stub(documentManager, 'get').returns(doc)
    }

    beforeEach(() => setup())
    afterEach(() => sinon.restore())

    describe('#handleCompletionRequest', () => {
        const params: CompletionParams = {
            textDocument: { uri: 'file:///test.m' },
            position: Position.create(0, 3)
        }

        it('returns an empty completion list when document is missing or MVM is not ready', async () => {
            getDocStub.returns(undefined)
            const missingDocList = await provider.handleCompletionRequest(params, documentManager)
            assert.deepStrictEqual(missingDocList.items, [])

            getDocStub.returns(doc)
            mockMvm.isReady.returns(false)
            const notReadyList = await provider.handleCompletionRequest(params, documentManager)
            assert.deepStrictEqual(notReadyList.items, [])
        })

        it('normalizes scalar and array signatures, arguments, and choices identically', async () => {
            mockMvm.feval.resolves({
                result: [{
                    widgetData: {
                        truncated: true,
                        choices: {
                            completion: 'pkg.myFunc',
                            matchType: 'function',
                            purpose: 'Top-level function'
                        }
                    },
                    signatures: [
                        {
                            functionName: 'noArgs'
                        },
                        {
                            functionName: 'foo',
                            inputArguments: {
                                name: 'mode',
                                widgetType: 'list',
                                widgetData: {
                                    choices: [
                                        {
                                            completion: '/tmp/data.mat',
                                            displayString: 'data.mat',
                                            matchType: 'filename',
                                            purpose: 'MAT file'
                                        },
                                        {
                                            completion: 'MATLAB:badArg',
                                            displayString: "'MATLAB:badArg'",
                                            matchType: 'messageId',
                                            purpose: 'Diagnostic ID'
                                        },
                                        {
                                            completion: 'for ${1:i} = 1:${2:n}\nend',
                                            displayString: 'for loop',
                                            matchType: 'codeSnippet',
                                            purpose: 'Loop snippet'
                                        }
                                    ]
                                }
                            }
                        },
                        {
                            functionName: 'bar',
                            inputArguments: [
                                {
                                    name: 'emptyChoices',
                                    widgetType: 'list',
                                    widgetData: { choices: [] }
                                },
                                {
                                    name: 'flag',
                                    widgetType: 'list',
                                    widgetData: {
                                        choices: {
                                            completion: 'fast',
                                            matchType: 'literal',
                                            purpose: 'Scalar argument choice'
                                        }
                                    }
                                }
                            ]
                        }
                    ]
                }]
            })

            const list = await provider.handleCompletionRequest(params, documentManager)

            assert.strictEqual(list.isIncomplete, true)
            assert.deepStrictEqual(
                list.items.map(item => ({
                    label: item.label,
                    kind: item.kind,
                    detail: item.detail,
                    insertText: item.insertText,
                    insertTextFormat: item.insertTextFormat
                })),
                [
                    {
                        label: 'myFunc',
                        kind: CompletionItemKind.Function,
                        detail: 'Top-level function',
                        insertText: undefined,
                        insertTextFormat: undefined
                    },
                    {
                        label: 'data.mat',
                        kind: CompletionItemKind.File,
                        detail: 'MAT file',
                        insertText: undefined,
                        insertTextFormat: undefined
                    },
                    {
                        label: 'MATLAB:badArg',
                        kind: CompletionItemKind.Text,
                        detail: 'Diagnostic ID',
                        insertText: undefined,
                        insertTextFormat: undefined
                    },
                    {
                        label: 'for loop',
                        kind: CompletionItemKind.Snippet,
                        detail: 'Loop snippet',
                        insertText: 'for ${1:i} = 1:${2:n}\nend',
                        insertTextFormat: InsertTextFormat.Snippet
                    },
                    {
                        label: 'fast',
                        kind: CompletionItemKind.Text,
                        detail: 'Scalar argument choice',
                        insertText: undefined,
                        insertTextFormat: undefined
                    }
                ]
            )
        })

        it('filters both array and scalar snippet choices listed in SnippetIgnoreList', async () => {
            sinon.stub(ConfigurationManager, 'getArgument')
                .withArgs(Argument.SnippetIgnoreList)
                .returns('ignoredSnippet;otherIgnored')

            mockMvm.feval.resolves({
                result: [{
                    widgetData: {
                        choices: [
                            {
                                completion: 'skip()',
                                displayString: 'ignoredSnippet',
                                matchType: 'codeSnippet',
                                purpose: 'Filtered'
                            },
                            {
                                completion: 'keep()',
                                displayString: 'keptSnippet',
                                matchType: 'codeSnippet',
                                purpose: 'Kept'
                            }
                        ]
                    },
                    signatures: {
                        functionName: 'scalarSig',
                        inputArguments: {
                            name: 'opt',
                            widgetType: 'list',
                            widgetData: {
                                choices: {
                                    completion: 'skip2()',
                                    displayString: 'otherIgnored',
                                    matchType: 'codeSnippet',
                                    purpose: 'Filtered scalar'
                                }
                            }
                        }
                    }
                }]
            })

            const list = await provider.handleCompletionRequest(params, documentManager)
            assert.deepStrictEqual(list.items.map(item => item.label), ['keptSnippet'])
        })

        it('preserves dots in literal, pathItem, and messageId choices and tolerates missing completion text', async () => {
            mockMvm.feval.resolves({
                result: [{
                    widgetData: {
                        choices: [
                            {
                                completion: 'v1.2.3',
                                matchType: 'literal',
                                purpose: 'Version literal'
                            },
                            {
                                completion: 'dir/file.mat',
                                matchType: 'pathItem',
                                purpose: 'Path item'
                            },
                            {
                                completion: "'MATLAB:pkg.badArg'",
                                displayString: "'MATLAB:pkg.badArg'",
                                matchType: 'messageId',
                                purpose: 'Dotted message ID'
                            },
                            {
                                displayString: 'fallback.m',
                                matchType: 'filename',
                                purpose: 'Missing completion string'
                            }
                        ]
                    }
                }]
            })

            const list = await provider.handleCompletionRequest(params, documentManager)
            assert.deepStrictEqual(
                list.items.map(item => item.label),
                ['v1.2.3', 'dir/file.mat', 'MATLAB:pkg.badArg', 'fallback.m']
            )
        })
    })

    describe('#handleSignatureHelpRequest', () => {
        const params: SignatureHelpParams = {
            textDocument: { uri: 'file:///test.m' },
            position: Position.create(0, 5)
        }

        it('returns null when document is missing or no signatures are returned', async () => {
            getDocStub.returns(undefined)
            assert.strictEqual(await provider.handleSignatureHelpRequest(params, documentManager), null)

            getDocStub.returns(doc)
            mockMvm.feval.resolves({ result: [{}] })
            assert.strictEqual(await provider.handleSignatureHelpRequest(params, documentManager), null)
        })

        it('formats a scalar signature payload identically to an array payload', async () => {
            mockMvm.feval.resolves({
                result: [{
                    signatures: {
                        functionName: 'scalarFn',
                        inputArguments: {
                            name: 'x',
                            widgetType: 'text',
                            purpose: 'Only input'
                        }
                    }
                }]
            })

            const help = await provider.handleSignatureHelpRequest(params, documentManager)
            assert.ok(help != null)
            assert.deepStrictEqual(help.signatures.map(sig => sig.label), ['scalarFn(x)'])
            assert.strictEqual(help.signatures[0].parameters?.[0].documentation, 'Only input')
        })

        it('formats array signatures, inputs, outputs, and empty arrays identically', async () => {
            mockMvm.feval.resolves({
                result: [{
                    signatures: [
                        {
                            functionName: 'skippedSig'
                        },
                        {
                            functionName: 'singleArg',
                            inputArguments: {
                                name: 'x',
                                widgetType: 'text',
                                purpose: 'Input vector',
                                valueSummary: 'double'
                            },
                            outputArguments: {
                                name: 'y',
                                widgetType: 'text'
                            }
                        },
                        {
                            functionName: 'multiArg',
                            inputArguments: [
                                { name: 'a', widgetType: 'text', purpose: 'First' },
                                { name: 'b', widgetType: 'text', status: 'presenting', valueSummary: 'scalar' }
                            ],
                            outputArguments: [
                                { name: 'r1', widgetType: 'text' },
                                { name: 'r2', widgetType: 'text' }
                            ]
                        },
                        {
                            functionName: 'zeroArg',
                            inputArguments: [],
                            outputArguments: []
                        }
                    ]
                }]
            })

            const help = await provider.handleSignatureHelpRequest(params, documentManager)
            assert.ok(help != null)
            assert.strictEqual(help.activeSignature, 1)
            assert.strictEqual(help.activeParameter, 1)
            assert.strictEqual(help.signatures[1].activeParameter, 1)
            assert.deepStrictEqual(
                help.signatures.map(sig => sig.label),
                [
                    'y = singleArg(x)',
                    '[r1, r2] = multiArg(a, b)',
                    '[] = zeroArg()'
                ]
            )
            assert.strictEqual(help.signatures[0].parameters?.[0].documentation, 'Input vector\ndouble')
            assert.strictEqual(help.signatures[1].parameters?.[0].documentation, 'First')
            assert.strictEqual(help.signatures[1].parameters?.[1].documentation, 'scalar')
        })
    })
})
