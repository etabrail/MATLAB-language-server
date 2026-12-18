// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    DocumentSymbol, Location, Position, Range, ReferenceParams, SymbolKind, TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import Indexer from '../../../src/indexing/Indexer'
import WorkspaceIndexer from '../../../src/indexing/WorkspaceIndexer'
import { RequestType } from '../../../src/indexing/SymbolSearchService'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import Logger from '../../../src/logging/Logger'
import NotificationService from '../../../src/notifications/NotificationService'
import NavigationSupportProvider from '../../../src/providers/navigation/NavigationSupportProvider'
import PathResolver from '../../../src/providers/navigation/PathResolver'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'
import { assertCompleteNavigation, commitNavigationFixtureSource, sha256Hex } from '../../helpers/navigationAnalysisTestSupport'
import { assertDeepStrictEqualIgnoringOrder } from '../../TestUtils'
import { ErrorCodes, LSPErrorCodes, ResponseError } from 'vscode-languageserver'

type RangeTuple = [startLine: number, startCharacter: number, endLine: number, endCharacter: number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

const URI = 'file:///test.m'
const OPEN_DOC_TEXT = 'function foo\n    x = 1;\nfoo()\nend'
const FUNCTION_RANGE: RangeTuple = [0, 0, 3, 3]
const FUNCTION_NAME_RANGE: RangeTuple = [0, 9, 0, 12]
const FUNCTION_CALL_RANGE: RangeTuple = [2, 0, 2, 3]

function toRange (range: RangeTuple): Range {
    return Range.create(...range)
}

function createRawFunction (
    name: string, nameRange: RangeTuple, functionRange: RangeTuple, nestedScopes: RawFunctionInfo[] = []
): RawFunctionInfo {
    return {
        declarationNameId: { name, range: nameRange },
        range: functionRange,
        isPublic: true,
        isPrototype: false,
        isConstructor: false,
        isStaticMethod: false,
        variableDefinitions: [],
        variableReferences: [],
        functionOrUnboundReferences: [],
        globals: [],
        nestedScopes,
        inputArgs: [],
        outputArgs: [],
        argumentsBlocks: []
    }
}

function createCodeInfo (functionScopes: RawFunctionInfo[] = []): CodeInfo {
    return {
        package: '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes
        }
    }
}

function createClassCodeInfo (): CodeInfo {
    const codeInfo = createCodeInfo()
    const nestedHelper = createRawFunction('nestedHelper', [6, 17, 6, 29], [6, 4, 7, 7])
    const method = createRawFunction('doWork', [5, 13, 5, 19], [5, 0, 8, 3], [nestedHelper])

    codeInfo.hasClassInfo = true
    codeInfo.globalScope.classScope = {
        declarationNameId: { name: 'Widget', range: [0, 9, 0, 15] },
        range: [0, 0, 10, 3],
        isPublic: true,
        baseClasses: [],
        propertiesBlocks: [{ name: 'properties', range: [1, 0, 3, 3] }],
        enumerationsBlocks: [],
        methodsBlocks: [{ name: 'methods', range: [4, 0, 9, 3] }],
        eventsBlocks: [],
        properties: [{ name: 'Value', range: [2, 4, 2, 9], isPublic: true }],
        enumerations: [],
        nestedScopes: [method]
    }
    return codeInfo
}

function createReferenceParams (includeDeclaration?: boolean): ReferenceParams {
    return {
        textDocument: { uri: URI },
        position: Position.create(0, 10),
        context: { includeDeclaration } as ReferenceParams['context']
    }
}

function createBoundReferenceParams (
    uri: string,
    text: string,
    version: number,
    position: Position,
    includeDeclaration: boolean,
    includeImports = true
): unknown {
    return {
        target: {
            kind: 'position',
            source: {
                uri: toCanonicalFileUri(uri),
                lifecycleState: 'open',
                openVersion: version,
                textUtf8Sha256: sha256Hex(text)
            },
            position
        },
        includeDeclaration,
        includeImports
    }
}

describe('NavigationSupportProvider', () => {
    let fileInfoIndex: FileInfoIndex
    let matlabLifecycleManager: MatlabLifecycleManager
    let documentIndexer: DocumentIndexer
    let workspaceIndexer: WorkspaceIndexer
    let pathSynchronizer: PathSynchronizer
    let pathResolver: PathResolver
    let documentManager: TextDocuments<TextDocument>
    let provider: NavigationSupportProvider

    beforeEach(() => {
        fileInfoIndex = new FileInfoIndex()
        matlabLifecycleManager = new MatlabLifecycleManager()
        documentIndexer = {
            ensureDocumentIndexIsUpdated: sinon.stub().resolves(true),
            ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true)
        } as unknown as DocumentIndexer
        workspaceIndexer = {
            ensureWorkspaceIndexed: sinon.stub().resolves({
                state: 'complete',
                epoch: 1,
                eligibleFileKeys: new Set([canonicalFileKey(URI)]),
                failedFiles: [],
                skippedFiles: []
            }),
            getState: sinon.stub().returns({
                state: 'complete',
                epoch: 1,
                eligibleFileKeys: new Set([canonicalFileKey(URI)]),
                failedFiles: [],
                skippedFiles: []
            }),
            getStatus: sinon.stub().returns({
                state: 'complete',
                epoch: 1,
                mutationEpoch: 0
            }),
            getDiagnosticState: sinon.stub().returns({
                state: 'complete',
                epoch: 1,
                mutationEpoch: 0,
                failedFiles: [],
                skippedFiles: []
            })
        } as unknown as WorkspaceIndexer
        pathSynchronizer = {
            ensurePathReady: sinon.stub().resolves(1),
            getPathEpoch: sinon.stub().returns(1)
        } as unknown as PathSynchronizer
        pathResolver = {
            getCacheEpoch: sinon.stub().returns(1),
            resolvePathDetailed: sinon.stub().resolves({
                status: 'resolved',
                uri: URI,
                canonicalKey: canonicalFileKey(URI),
                fsPath: '/test.m'
            })
        } as unknown as PathResolver
        documentManager = new TextDocuments(TextDocument)
        const openDoc = TextDocument.create(URI, 'matlab', 1, OPEN_DOC_TEXT)

        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)
        sinon.stub(documentManager, 'get').returns(openDoc)
        sinon.stub(documentManager, 'all').returns([openDoc])
        sinon.stub(NotificationService, 'sendNotification')
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            installPath: '',
            matlabConnectionTiming: ConnectionTiming.Never,
            indexWorkspace: true,
            ignoredPaths: [],
            telemetry: false,
            maxFileSizeForAnalysis: 0,
            signIn: false,
            prewarmGraphics: false,
            defaultEditor: false
        } as Settings)

        provider = new NavigationSupportProvider(
            matlabLifecycleManager,
            fileInfoIndex,
            {} as Indexer,
            documentIndexer,
            pathResolver,
            workspaceIndexer,
            pathSynchronizer
        )
    })

    afterEach(() => {
        sinon.restore()
    })

    describe('#handleDocumentSymbol', () => {
        it('returns [] and removes listeners when MATLAB never connects within the wait bound', async () => {
            const clock = sinon.useFakeTimers()
            ;(matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(false)
            ;(matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves(null)

            const pending = provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('connected'), 1)
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('disconnected'), 1)

            await clock.tickAsync(30_000)

            assert.deepStrictEqual(await pending, [])
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('connected'), 0)
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('disconnected'), 0)
            assert.strictEqual(matlabLifecycleManager.getMatlabConnection.callCount, 0)
        })

        it('returns [] promptly when MATLAB startup fails with a disconnect', async () => {
            ;(matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(false)
            ;(matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves(null)

            const pending = provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)
            matlabLifecycleManager.eventEmitter.emit('disconnected')

            assert.deepStrictEqual(await pending, [])
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('connected'), 0)
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('disconnected'), 0)
        })

        it('resolves symbols once an in-progress MATLAB startup connects', async () => {
            ;(matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(false)
            fileInfoIndex.parseAndStoreCodeInfo(URI, createCodeInfo([
                createRawFunction('foo', FUNCTION_NAME_RANGE, FUNCTION_RANGE)
            ]))

            const pending = provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)
            ;(matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(true)
            matlabLifecycleManager.eventEmitter.emit('connected')

            const symbols = await pending
            assert.strictEqual(symbols.length, 1)
            assert.strictEqual(symbols[0].name, 'foo')
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('connected'), 0)
            assert.strictEqual(matlabLifecycleManager.eventEmitter.listenerCount('disconnected'), 0)
        })

        it('uses declaration names for function selection ranges and nests local functions', async () => {
            const nestedFunction = createRawFunction('local', [1, 17, 1, 22], [1, 4, 2, 7])
            fileInfoIndex.parseAndStoreCodeInfo(URI, createCodeInfo([
                createRawFunction('foo', FUNCTION_NAME_RANGE, FUNCTION_RANGE, [nestedFunction])
            ]))

            const symbols = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)

            assert.strictEqual(symbols.length, 1)
            const symbol = symbols[0]
            assert.ok(DocumentSymbol.is(symbol))
            assert.strictEqual(symbol.name, 'foo')
            assert.strictEqual(symbol.kind, SymbolKind.Function)
            assert.deepStrictEqual(symbol.range, toRange(FUNCTION_RANGE))
            assert.deepStrictEqual(symbol.selectionRange, toRange(FUNCTION_NAME_RANGE))
            assert.strictEqual(symbol.children?.length, 1)

            const child = symbol.children?.[0]
            assert.ok(child != null && DocumentSymbol.is(child))
            assert.strictEqual(child.name, 'local')
            assert.deepStrictEqual(child.range, toRange([1, 4, 2, 7]))
            assert.deepStrictEqual(child.selectionRange, toRange([1, 17, 1, 22]))
        })

        it('nests classdef members and methods with declaration selection ranges without block pseudo-symbols (Wave 8a)', async () => {
            const classCodeInfo = createClassCodeInfo()
            classCodeInfo.globalScope.classScope!.enumerationsBlocks = [{ name: 'enumeration', range: [3, 4, 3, 25] }]
            classCodeInfo.globalScope.classScope!.enumerations = [{ name: 'Active', range: [3, 8, 3, 14], isPublic: true }]
            classCodeInfo.sections = [{ name: 'Section 1', range: [0, 0, 10, 3], isExplicit: true }]
            fileInfoIndex.parseAndStoreCodeInfo(URI, classCodeInfo)

            const sendNotificationStub = NotificationService.sendNotification as sinon.SinonStub
            sendNotificationStub.resetHistory()
            const symbols = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)

            assert.strictEqual(symbols.length, 2)
            const classSymbol = symbols[0]
            assert.ok(DocumentSymbol.is(classSymbol))
            assert.strictEqual(classSymbol.name, 'Widget')
            assert.strictEqual(classSymbol.kind, SymbolKind.Class)
            assert.deepStrictEqual(classSymbol.range, toRange([0, 0, 10, 3]))
            assert.deepStrictEqual(classSymbol.selectionRange, toRange([0, 9, 0, 15]))
            assert.deepStrictEqual(classSymbol.children?.map(child => child.name), ['Active', 'Value', 'doWork'])

            const method = classSymbol.children?.find(child => child.name === 'doWork')
            assert.ok(method != null)
            assert.strictEqual(method.kind, SymbolKind.Method)
            assert.deepStrictEqual(method.range, toRange([5, 0, 8, 3]))
            assert.deepStrictEqual(method.selectionRange, toRange([5, 13, 5, 19]))
            assert.deepStrictEqual(method.children?.map(child => child.name), ['nestedHelper'])

            // Raw classdefInfo block metadata remains intact for non-symbol consumers
            const storedClassdef = fileInfoIndex.getCodeInfo(URI)?.globalScopeInfo.classScope?.classdefInfo
            assert.strictEqual(storedClassdef?.methodsBlocks.length, 1)
            assert.strictEqual(storedClassdef?.propertiesBlocks.length, 1)
            assert.strictEqual(storedClassdef?.enumerationsBlocks.length, 1)
            assert.ok(sendNotificationStub.calledOnce)
        })

        it('preserves flat SymbolInformation results without hierarchical support', async () => {
            fileInfoIndex.parseAndStoreCodeInfo(URI, createClassCodeInfo())

            const symbols = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol)

            assert.ok(symbols.every(symbol => 'location' in symbol))
            assert.deepStrictEqual(
                symbols.map(symbol => symbol.name),
                ['Widget', 'Value', 'methods', 'properties', 'doWork', 'nestedHelper']
            )
            const classSymbol = symbols[0]
            assert.ok('location' in classSymbol)
            assert.deepStrictEqual(classSymbol.location.range, toRange([0, 0, 10, 3]))
            assert.ok(!('selectionRange' in classSymbol))
        })

        it('emits Abstract and @Class method prototypes in hierarchical and flat document symbols (Wave 4)', async () => {
            const protoClassInfo = createClassCodeInfo()
            protoClassInfo.globalScope.classScope!.nestedScopes.push({
                declarationNameId: { name: 'abstractStep', range: [3, 8, 3, 20] },
                range: [3, 8, 3, 25],
                isPublic: true,
                isPrototype: true,
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                nestedScopes: [],
                isConstructor: false,
                isStaticMethod: false,
                inputArgs: ['obj'],
                outputArgs: [],
                argumentsBlocks: []
            })
            fileInfoIndex.parseAndStoreCodeInfo(URI, protoClassInfo)

            const hierarchical = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)
            const classSym = hierarchical[0]
            assert.ok(DocumentSymbol.is(classSym))
            const protoSym = classSym.children?.find(c => c.name === 'abstractStep')
            assert.ok(protoSym != null, 'Expected prototype method to appear in hierarchical documentSymbol')
            assert.strictEqual(protoSym.kind, SymbolKind.Method)
            assert.deepStrictEqual(protoSym.selectionRange, toRange([3, 8, 3, 20]))

            const flat = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, false)
            assert.ok(flat.some(s => s.name === 'abstractStep' && s.kind === SymbolKind.Method))
        })

        it('emits SymbolKind.Event for classdef events declarations in hierarchical and flat document symbols (Wave 7)', async () => {
            const eventSrc = [
                'classdef Notifier < handle',
                '    events',
                '        DataReady',
                '        StateChanged',
                '    end',
                'end'
            ].join('\n')
            const eventCodeInfo = createCodeInfo()
            eventCodeInfo.hasClassInfo = true
            eventCodeInfo.globalScope.classScope = {
                declarationNameId: { name: 'Notifier', range: [0, 9, 0, 17] },
                range: [0, 0, 5, 3],
                isPublic: true,
                baseClasses: [{ name: 'handle', range: [0, 20, 0, 26] }],
                propertiesBlocks: [],
                enumerationsBlocks: [],
                methodsBlocks: [],
                eventsBlocks: [{ name: 'events', range: [1, 4, 4, 7] }],
                properties: [],
                enumerations: [],
                nestedScopes: []
            }
            fileInfoIndex.parseAndStoreCodeInfo(URI, eventCodeInfo, eventSrc)

            const hierarchical = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, true)
            const classSym = hierarchical[0]
            assert.ok(DocumentSymbol.is(classSym))
            const eventSyms = classSym.children?.filter(c => c.kind === SymbolKind.Event) ?? []
            assert.deepStrictEqual(eventSyms.map(e => e.name), ['DataReady', 'StateChanged'])
            assert.deepStrictEqual(eventSyms[0].selectionRange, toRange([2, 8, 2, 17]))

            const flat = await provider.handleDocumentSymbol(URI, documentManager, RequestType.DocumentSymbol, false)
            const flatEvents = flat.filter(s => s.kind === SymbolKind.Event)
            assert.deepStrictEqual(flatEvents.map(e => e.name), ['DataReady', 'StateChanged'])
        })
    })

    describe('#handleDefOrRefRequest references', () => {
        beforeEach(() => {
            const codeInfo = createCodeInfo([createRawFunction('foo', FUNCTION_NAME_RANGE, FUNCTION_RANGE)])
            codeInfo.globalScope.functionOrUnboundReferences.push({
                name: 'foo',
                range: FUNCTION_CALL_RANGE,
                components: [{ name: 'foo', range: FUNCTION_CALL_RANGE }]
            })
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: URI,
                rawSource: OPEN_DOC_TEXT,
                codeInfo,
                lifecycleState: 'open',
                openVersion: 1
            })
        })

        async function findReferences (includeDeclaration?: boolean): Promise<Location[]> {
            return await provider.handleDefOrRefRequest(
                createReferenceParams(includeDeclaration), documentManager, RequestType.References
            )
        }

        it('returns no editor references when the position is in whitespace', async () => {
            const params = { ...createReferenceParams(true), position: Position.create(1, 1) }
            assert.deepStrictEqual(await provider.handleReferencesRequest(params, documentManager), [])
        })

        it('includes the declaration by default', async () => {
            const references = await findReferences()

            assertDeepStrictEqualIgnoringOrder(references, [
                Location.create(URI, toRange(FUNCTION_CALL_RANGE)),
                Location.create(URI, toRange(FUNCTION_NAME_RANGE))
            ])
        })

        it('includes the declaration when includeDeclaration is true', async () => {
            const references = await findReferences(true)

            assertDeepStrictEqualIgnoringOrder(references, [
                Location.create(URI, toRange(FUNCTION_CALL_RANGE)),
                Location.create(URI, toRange(FUNCTION_NAME_RANGE))
            ])
        })

        it('omits the declaration when includeDeclaration is false', async () => {
            const references = await findReferences(false)

            assert.deepStrictEqual(references, [Location.create(URI, toRange(FUNCTION_CALL_RANGE))])
        })

        it('returns analyzed references with no limitations and preserves empty [] for definition when MATLAB is unavailable', async () => {
            const withStatus = await provider.handleReferencesWithStatusRequest(
                createBoundReferenceParams(URI, OPEN_DOC_TEXT, 1, Position.create(0, 10), true),
                documentManager
            )
            assertCompleteNavigation(withStatus)
            assert.strictEqual(withStatus.symbolScope, 'workspace')
            assert.deepStrictEqual(withStatus.files.map(file => file.sites.length), [2])

            // When MATLAB is unavailable: definitions return [], references throw ResponseError
            ;(matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves(null)
            const defs = await provider.handleDefinitionRequest(
                { textDocument: { uri: URI }, position: Position.create(0, 10) },
                documentManager
            )
            assert.deepStrictEqual(defs, [])

            await assert.rejects(
                async () => {
                    await provider.handleReferencesWithStatusRequest(
                        createBoundReferenceParams(URI, OPEN_DOC_TEXT, 1, Position.create(0, 10), true),
                        documentManager
                    )
                },
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed
            )
        })

        it('logs a warning on standard textDocument/references when result status is partial or unsupported', async () => {
            const warnStub = sinon.stub(Logger, 'warn')
            ;(workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub).resolves({
                state: 'partial',
                epoch: 1,
                eligibleFileKeys: new Set([canonicalFileKey(URI)]),
                failedFiles: ['file:///broken.m'],
                skippedFiles: []
            })

            const locs = await provider.handleReferencesRequest(createReferenceParams(true), documentManager)
            assert.strictEqual(locs.length, 2)
            assert.strictEqual(warnStub.calledOnce, true)
            assert.match(String(warnStub.firstCall.args[0]), /partial/)
        })

        it('throws ServerCancelled when MATLAB.indexWorkspace is disabled for workspace targets', async () => {
            ;(ConfigurationManager.getConfiguration as sinon.SinonStub).resolves({
                installPath: '',
                matlabConnectionTiming: ConnectionTiming.Never,
                indexWorkspace: false,
                ignoredPaths: [],
                telemetry: false,
                maxFileSizeForAnalysis: 0,
                signIn: false,
                prewarmGraphics: false,
                defaultEditor: false
            } as Settings)

            await assert.rejects(
                async () => {
                    await provider.handleReferencesWithStatusRequest(
                        createBoundReferenceParams(URI, OPEN_DOC_TEXT, 1, Position.create(0, 10), true),
                        documentManager
                    )
                },
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ServerCancelled
            )
        })

        it('throws InternalError when target document fails to index', async () => {
            fileInfoIndex.markFileFailed(URI, 'Syntax error in target file')
            ;(documentIndexer.ensureDocumentIndexIsUpdated as sinon.SinonStub).resolves(true)

            await assert.rejects(
                async () => {
                    await provider.handleReferencesWithStatusRequest(
                        createBoundReferenceParams(URI, OPEN_DOC_TEXT, 1, Position.create(0, 10), true),
                        documentManager
                    )
                },
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )
        })

        it('threads release-aware inheritNestedImports from renameEnvProvider and reports unavailable release information', async () => {
            const pkgFUri = 'file:///+pkg/f.m'
            const callerUri = 'file:///caller.m'
            const pkgFSrc = 'function y = f()\n    y = 1;\nend\n'
            const callerSrc = [
                'function y = caller()',
                '    import pkg.*',
                '    y = f();',
                'end',
                'function y = f()',
                '    y = 2;',
                'end'
            ].join('\n')

            const pkgFDoc = TextDocument.create(pkgFUri, 'matlab', 1, pkgFSrc)
            const callerDoc = TextDocument.create(callerUri, 'matlab', 1, callerSrc)

            commitNavigationFixtureSource(fileInfoIndex, {
                uri: pkgFUri,
                rawSource: pkgFSrc,
                codeInfo: {
                    package: 'pkg',
                    hasClassInfo: false,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [createRawFunction('f', [0, 13, 0, 14], [0, 0, 2, 3])]
                    }
                } as unknown as CodeInfo,
                lifecycleState: 'open',
                openVersion: 1
            })

            const callerFn = createRawFunction('caller', [0, 13, 0, 19], [0, 0, 3, 3])
            callerFn.functionOrUnboundReferences = [
                { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                { name: 'f', range: [2, 8, 2, 9], components: [{ name: 'f', range: [2, 8, 2, 9] }] }
            ]
            const localF = createRawFunction('f', [4, 13, 4, 14], [4, 0, 6, 3])
            localF.isPublic = false
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: callerUri,
                rawSource: callerSrc,
                codeInfo: {
                    hasClassInfo: false,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [callerFn, localF]
                    }
                } as unknown as CodeInfo,
                lifecycleState: 'open',
                openVersion: 1
            })

            ;(documentManager.get as sinon.SinonStub).callsFake((u: string) => {
                if (canonicalFileKey(u) === canonicalFileKey(pkgFUri)) return pkgFDoc
                if (canonicalFileKey(u) === canonicalFileKey(callerUri)) return callerDoc
                return undefined
            })
            ;(documentManager.all as sinon.SinonStub).returns([pkgFDoc, callerDoc])
            ;(workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub).resolves({
                state: 'complete',
                epoch: 1,
                eligibleFileKeys: new Set([canonicalFileKey(pkgFUri), canonicalFileKey(callerUri)]),
                failedFiles: [],
                skippedFiles: []
            })
            ;(workspaceIndexer.getState as sinon.SinonStub).returns({
                state: 'complete',
                epoch: 1,
                eligibleFileKeys: new Set([canonicalFileKey(pkgFUri), canonicalFileKey(callerUri)]),
                failedFiles: [],
                skippedFiles: []
            })
            pathResolver = {
                getCacheEpoch: () => 1,
                resolvePathDetailed: async (name: string) => {
                    if (name === 'pkg.f') {
                        return { status: 'resolved' as const, uri: pkgFUri, canonicalKey: canonicalFileKey(pkgFUri), fsPath: '/+pkg/f.m' }
                    }
                    return { status: 'not_found' as const }
                }
            } as unknown as PathResolver

            let currentEnv: RenameEnvironmentInfo | null = {
                namelengthmax: 63,
                keywords: new Set(['if', 'end', 'function']),
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const renameEnvProvider: RenameEnvironmentProvider = {
                getEnvironmentInfo: async () => currentEnv,
                probeSymbolCollisions: async () => []
            }

            const releaseAwareProvider = new NavigationSupportProvider(
                matlabLifecycleManager,
                fileInfoIndex,
                {} as Indexer,
                documentIndexer,
                pathResolver,
                workspaceIndexer,
                pathSynchronizer,
                undefined,
                renameEnvProvider
            )

            // On R2019a, `import pkg.*` beats file-local `f`, so `caller.m:2` IS returned
            const r19aRefs = await releaseAwareProvider.handleReferencesWithStatusRequest(
                createBoundReferenceParams(pkgFUri, pkgFSrc, 1, Position.create(0, 13), false, false),
                documentManager
            )
            assertCompleteNavigation(r19aRefs)
            assert.deepStrictEqual(r19aRefs.files.filter(file => file.sites.length > 0).map(file => [
                canonicalFileKey(file.revision.uri), file.sites.map(site => site.span.start.line)
            ]), [[canonicalFileKey(callerUri), [2]]])

            currentEnv = null
            const missingEnvRefs = await releaseAwareProvider.handleReferencesWithStatusRequest(
                createBoundReferenceParams(pkgFUri, pkgFSrc, 1, Position.create(0, 13), true, true),
                documentManager
            )
            assert.ok(missingEnvRefs.outcome === 'analyzed')
            assert.deepStrictEqual(missingEnvRefs.limitations, ['release_unavailable'])
        })

        it('parses matlab/resolveOutgoingCalls before acquiring MATLAB and forwards onAttempt', async () => {
            const getConnStub = matlabLifecycleManager.getMatlabConnection as sinon.SinonStub
            getConnStub.resetHistory()
            getConnStub.resolves(null)

            await assert.rejects(
                async () => await provider.handleResolveOutgoingCallsRequest(
                    { textDocument: { uri: URI }, position: { line: 0, character: 0 } },
                    documentManager
                ),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
            )
            assert.strictEqual(getConnStub.called, false, 'Must validate params before acquiring MATLAB')

            getConnStub.resolves({} as MatlabConnection)
            const scriptUri = toCanonicalFileUri('/script_only.m')
            const scriptText = 'x = 1;\n'
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: scriptUri,
                rawSource: scriptText,
                codeInfo: createCodeInfo(),
                lifecycleState: 'open',
                openVersion: 1
            })
            const scriptDoc = TextDocument.create(scriptUri, 'matlab', 1, scriptText)
            ;(documentManager.get as sinon.SinonStub).returns(scriptDoc)
            ;(documentManager.all as sinon.SinonStub).returns([scriptDoc])

            let attempts = 0
            const res = await provider.handleResolveOutgoingCallsRequest(
                {
                    target: {
                        kind: 'script',
                        source: {
                            uri: scriptUri,
                            lifecycleState: 'open',
                            openVersion: 1,
                            textUtf8Sha256: sha256Hex(scriptText)
                        }
                    }
                },
                documentManager,
                { onAttempt: () => { attempts += 1 } }
            )
            assert.strictEqual(attempts, 1)
            assert.ok(res.outcome === 'analyzed')
            assert.strictEqual(res.callerKind, 'script')
            assert.deepStrictEqual(res.callees, [])
            assert.deepStrictEqual(res.issues, [])
            assert.deepStrictEqual(res.sites, [])
        })
    })
})
