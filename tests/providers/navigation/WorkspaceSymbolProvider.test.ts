// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    CancellationTokenSource,
    ErrorCodes,
    LSPErrorCodes,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { URI } from 'vscode-uri'

import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import Indexer from '../../../src/indexing/Indexer'
import MatlabSymbolCatalog, {
    type AnalyzedSymbolQueryResult,
    type CatalogSymbolRecord,
    type SymbolQueryFile,
    type SymbolQueryResult
} from '../../../src/indexing/MatlabSymbolCatalog'
import { createHierarchicalDocumentSymbols } from '../../../src/indexing/MatlabSymbolTree'
import { SourceIndex } from '../../../src/indexing/MatlabSourceRecovery'
import WorkspaceIndexer, { WorkspaceIndexTimeoutError } from '../../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import MVM from '../../../src/mvm/impl/MVM'
import PathResolver from '../../../src/providers/navigation/PathResolver'
import { raceWithCancellation } from '../../../src/indexing/FieldCancellation'
import WorkspaceSymbolProvider from '../../../src/providers/navigation/WorkspaceSymbolProvider'
import { canonicalFileKey } from '../../../src/utils/CanonicalUriUtils'

type RangeTuple = [startLine: number, startCharacter: number, endLine: number, endCharacter: number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

function createSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: true,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false,
        ...overrides
    }
}

function createRawFunction (
    name: string,
    nameRange: RangeTuple,
    functionRange: RangeTuple,
    options: {
        isPublic?: boolean
        isPrototype?: boolean
        nestedScopes?: RawFunctionInfo[]
    } = {}
): RawFunctionInfo {
    return {
        declarationNameId: { name, range: nameRange },
        range: functionRange,
        isPublic: options.isPublic ?? true,
        isPrototype: options.isPrototype ?? false,
        isConstructor: false,
        isStaticMethod: false,
        variableDefinitions: [],
        variableReferences: [],
        functionOrUnboundReferences: [],
        globals: [],
        nestedScopes: options.nestedScopes ?? [],
        inputArgs: [],
        outputArgs: [],
        argumentsBlocks: []
    }
}

function createCodeInfo (
    overrides: Partial<CodeInfo> = {},
    functionScopes: RawFunctionInfo[] = []
): CodeInfo {
    return {
        package: '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        ...overrides,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes,
            ...(overrides.globalScope ?? {})
        }
    }
}

function allSymbols (result: { readonly files: readonly SymbolQueryFile[] }): CatalogSymbolRecord[] {
    const symbols: CatalogSymbolRecord[] = []
    for (const file of result.files) {
        symbols.push(...file.symbols)
    }
    return symbols
}

function symbolFileKeys (result: { readonly files: readonly SymbolQueryFile[] }): Map<string, string> {
    const keys = new Map<string, string>()
    for (const file of result.files) {
        const key = canonicalFileKey(file.revision.uri)
        for (const sym of file.symbols) {
            keys.set(sym.id, key)
        }
    }
    return keys
}

function assertCleanAnalysis (result: SymbolQueryResult): asserts result is AnalyzedSymbolQueryResult {
    assert.ok(result.outcome === 'analyzed')
    assert.deepStrictEqual(result.limitations, [])
    assert.deepStrictEqual(result.failedFiles, [])
    assert.deepStrictEqual(result.skippedFiles, [])
    const groupUris = result.files.map(file => file.revision.uri)
    assert.deepStrictEqual(groupUris, [...groupUris].sort(), 'Expected file groups sorted by revision.uri')
    for (const file of result.files) {
        assert.ok(file.symbols.length > 0, `Expected nonempty symbol group for ${file.revision.uri}`)
        for (const sym of file.symbols) {
            assert.ok(!('uri' in sym), `Wire symbol ${sym.id} must not carry a uri field`)
        }
    }
}

describe('WorkspaceSymbolProvider & matlab/querySymbols', () => {
    let fileInfoIndex: FileInfoIndex
    let matlabLifecycleManager: MatlabLifecycleManager
    let documentIndexer: DocumentIndexer
    let indexer: Indexer
    let workspaceIndexer: WorkspaceIndexer
    let pathSynchronizer: PathSynchronizer
    let pathResolver: PathResolver
    let documentManager: TextDocuments<TextDocument>
    let provider: WorkspaceSymbolProvider
    let eligibleKeys: Set<string>
    let tempDirs: string[]

    const COMPILE_URI = 'file:///repo/matlab/src/+aa/+scenario/compile.m'
    const CODEC_URI = 'file:///repo/matlab/tests/+testutil/typedJsonCodec.m'
    const WIDGET_CLASS_URI = 'file:///repo/matlab/src/+pkg/@Widget/Widget.m'
    const WIDGET_HELPER_URI = 'file:///repo/matlab/src/+pkg/@Widget/helper.m'
    const WIDGET_UNPROTO_URI = 'file:///repo/matlab/src/+pkg/@Widget/unprototyped.m'
    const PKG_PRIVATE_URI = 'file:///repo/matlab/src/+pkg/private/secret.m'
    const CLASS_PRIVATE_URI = 'file:///repo/matlab/src/+pkg/@Widget/private/internalOp.m'

    function storeClosedFixture (uri: string, codeInfo: CodeInfo, sourceText: string): void {
        const digest = crypto.createHash('sha256').update(Buffer.from(sourceText, 'utf8')).digest('hex')
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, sourceText, digest)
    }

    function populateFixtureWorkspace (): void {
        storeClosedFixture(
            COMPILE_URI,
            createCodeInfo({ package: 'aa.scenario' }, [
                createRawFunction('compile', [0, 9, 0, 16], [0, 0, 10, 3], {
                    isPublic: true,
                    nestedScopes: [
                        createRawFunction('inner', [3, 13, 3, 18], [3, 4, 5, 7], { isPublic: false })
                    ]
                }),
                createRawFunction('buildResult', [12, 9, 12, 20], [12, 0, 16, 3], { isPublic: false })
            ]),
            'function compile()\n    function inner()\n    end\nend\nfunction buildResult()\nend\n'
        )

        storeClosedFixture(
            CODEC_URI,
            createCodeInfo({
                package: 'testutil',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'typedJsonCodec', range: [0, 9, 0, 23] },
                        range: [0, 0, 40, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [2, 4, 38, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('encode', [4, 17, 4, 23], [4, 8, 20, 11], { isPublic: true })
                        ]
                    },
                    functionScopes: [
                        createRawFunction('encodeStruct', [45, 9, 45, 21], [45, 0, 55, 3], { isPublic: false })
                    ]
                }
            }),
            'classdef typedJsonCodec\n    methods\n        function encode()\n        end\n    end\nend\nfunction encodeStruct()\nend\n'
        )

        const widgetSrc = [
            'classdef Widget',
            '    properties',
            '        Prop',
            '    end',
            '    events',
            '        Changed',
            '    end',
            '    methods',
            '        function v = get.Prop(obj)',
            '            v = obj.Prop;',
            '        end',
            '        function out = pkg.Type(obj)',
            '            out = obj;',
            '        end',
            '        out = helper(obj)',
            '    end',
            'end'
        ].join('\n')
        storeClosedFixture(
            WIDGET_CLASS_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/matlab/src/+pkg/@Widget',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'Widget', range: [0, 9, 0, 15] },
                        range: [0, 0, 16, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [7, 4, 15, 7] }],
                        eventsBlocks: [{ name: 'events', range: [4, 4, 6, 7] }],
                        properties: [{ name: 'Prop', range: [2, 8, 2, 12], isPublic: true }],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('get.Prop', [8, 21, 8, 29], [8, 8, 10, 11], { isPublic: true }),
                            createRawFunction('pkg.Type', [11, 23, 11, 31], [11, 8, 13, 11], { isPublic: true }),
                            createRawFunction('helper', [14, 14, 14, 20], [14, 8, 14, 25], {
                                isPublic: true,
                                isPrototype: true
                            })
                        ]
                    },
                    functionScopes: []
                }
            }),
            widgetSrc
        )

        storeClosedFixture(
            WIDGET_HELPER_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/matlab/src/+pkg/@Widget'
            }, [
                createRawFunction('helper', [0, 15, 0, 21], [0, 0, 4, 3], { isPublic: true }),
                createRawFunction('localHelper', [6, 9, 6, 20], [6, 0, 8, 3], { isPublic: false })
            ]),
            'function out = helper(obj)\n    out = obj;\nend\nfunction localHelper()\nend\n'
        )

        storeClosedFixture(
            WIDGET_UNPROTO_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/matlab/src/+pkg/@Widget'
            }, [
                createRawFunction('unprototyped', [0, 15, 0, 27], [0, 0, 3, 3], { isPublic: true })
            ]),
            'function out = unprototyped(obj)\n    out = obj;\nend\n'
        )

        storeClosedFixture(
            PKG_PRIVATE_URI,
            createCodeInfo({ package: 'pkg' }, [
                createRawFunction('secret', [0, 9, 0, 15], [0, 0, 2, 3], { isPublic: false })
            ]),
            'function secret()\nend\n'
        )
        storeClosedFixture(
            CLASS_PRIVATE_URI,
            createCodeInfo({ package: 'pkg' }, [
                createRawFunction('internalOp', [0, 9, 0, 19], [0, 0, 2, 3], { isPublic: false })
            ]),
            'function internalOp()\nend\n'
        )

        eligibleKeys = new Set([
            canonicalFileKey(COMPILE_URI),
            canonicalFileKey(CODEC_URI),
            canonicalFileKey(WIDGET_CLASS_URI),
            canonicalFileKey(WIDGET_HELPER_URI),
            canonicalFileKey(WIDGET_UNPROTO_URI),
            canonicalFileKey(PKG_PRIVATE_URI),
            canonicalFileKey(CLASS_PRIVATE_URI)
        ])
    }

    beforeEach(() => {
        tempDirs = []
        fileInfoIndex = new FileInfoIndex()
        eligibleKeys = new Set()
        populateFixtureWorkspace()

        matlabLifecycleManager = new MatlabLifecycleManager()
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves(null)

        documentIndexer = {
            ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true),
            ensureDocumentParsed: sinon.stub().resolves(true),
            awaitCloseReindexForUris: sinon.stub().resolves()
        } as unknown as DocumentIndexer

        indexer = {
            ensureClosedFileIndexedFromDisk: sinon.stub().resolves({ status: 'ok' })
        } as unknown as Indexer

        const wsState = {
            state: 'complete' as const,
            epoch: 1,
            mutationEpoch: 0,
            eligibleFileKeys: eligibleKeys,
            failedFiles: [] as string[],
            skippedFiles: [] as string[]
        }
        workspaceIndexer = {
            ensureWorkspaceIndexed: sinon.stub().resolves(wsState),
            awaitPendingMutations: sinon.stub().resolves(),
            getState: sinon.stub().returns(wsState),
            getStatus: sinon.stub().returns(wsState),
            getMutationEpoch: sinon.stub().returns(0),
            getWorkspaceFolderUris: sinon.stub().returns(['file:///repo']),
            getClassFolderErrorState: sinon.stub().returns({ status: 'ok' }),
            isUriEligibleForWorkspace: sinon.stub().returns(false)
        } as unknown as WorkspaceIndexer

        pathSynchronizer = {
            getPathEpoch: sinon.stub().returns(1)
        } as unknown as PathSynchronizer

        pathResolver = {
            getCacheEpoch: sinon.stub().returns(1)
        } as unknown as PathResolver

        documentManager = {
            all: () => [],
            get: () => undefined
        } as unknown as TextDocuments<TextDocument>

        sinon.stub(ConfigurationManager, 'getConfiguration').resolves(createSettings())

        provider = new WorkspaceSymbolProvider({
            matlabLifecycleManager,
            fileInfoIndex,
            documentIndexer,
            indexer,
            workspaceIndexer,
            pathSynchronizer,
            pathResolver
        })
    })

    afterEach(async () => {
        sinon.restore()
        await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })))
    })

    it('shared hierarchical walker excludes block pseudo-symbols and emits Event, get.Prop, converter, and prototypes', () => {
        const entry = fileInfoIndex.getEntry(WIDGET_CLASS_URI)
        assert.ok(entry?.codeInfo != null && entry.normalizedSourceText != null)

        const symbols = createHierarchicalDocumentSymbols(entry.codeInfo, new SourceIndex(entry.normalizedSourceText))
        assert.strictEqual(symbols.length, 1)
        assert.strictEqual(symbols[0].name, 'Widget')
        assert.strictEqual(symbols[0].kind, SymbolKind.Class)

        const childNamesAndKinds = (symbols[0].children ?? []).map(c => `${c.name}:${c.kind}`)
        assert.ok(childNamesAndKinds.includes(`Prop:${SymbolKind.Property}`))
        assert.ok(childNamesAndKinds.includes(`Changed:${SymbolKind.Event}`))
        assert.ok(childNamesAndKinds.includes(`get.Prop:${SymbolKind.Method}`))
        assert.ok(childNamesAndKinds.includes(`pkg.Type:${SymbolKind.Method}`))
        assert.ok(childNamesAndKinds.includes(`helper:${SymbolKind.Method}`))
        assert.ok(!childNamesAndKinds.some(s => s.startsWith('properties:') || s.startsWith('methods:') || s.startsWith('events:')))
    })

    it('handles workspace, directory, physical file, and logical @Class file queries with source revisions', async () => {
        // 1. Directory-scoped query restricts results to +aa/+scenario
        const dirRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'directory', uri: 'file:///repo/matlab/src/+aa' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, documentManager)
        assertCleanAnalysis(dirRes)
        assert.strictEqual(dirRes.scopeKind, 'directory')
        const dirFileKeys = symbolFileKeys(dirRes)
        assert.ok(allSymbols(dirRes).every(s => dirFileKeys.get(s.id) === canonicalFileKey(COMPILE_URI)))
        assert.strictEqual(dirRes.files.length, 1)
        assert.strictEqual(canonicalFileKey(dirRes.files[0].revision.uri), canonicalFileKey(COMPILE_URI))

        // 2. Explicit physical file query on @Widget/Widget.m preserves the prototype inside Widget.m
        const physFileRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'namePath', segments: [{ name: 'Widget' }, { name: 'helper' }], matchMode: 'exact' },
            view: 'physical',
            depth: 0
        }, documentManager)
        assertCleanAnalysis(physFileRes)
        assert.strictEqual(physFileRes.matchedRootIds.length, 1)
        const protoSym = allSymbols(physFileRes).find(s => s.id === physFileRes.matchedRootIds[0])!
        assert.strictEqual(symbolFileKeys(physFileRes).get(protoSym.id), canonicalFileKey(WIDGET_CLASS_URI))
        assert.strictEqual(protoSym.namePath, 'Widget/helper')
        assert.strictEqual(protoSym.range.start.line, 14)

        // 3. Logical overview of @Widget/Widget.m (depth=1) projects external methods while preserving physical URIs/namePaths
        const logicalOverview = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'all', topLevelOnly: true },
            view: 'logical',
            depth: 1
        }, documentManager)
        assertCleanAnalysis(logicalOverview)
        assert.strictEqual(logicalOverview.matchedRootIds.length, 1)
        const byId = new Map(allSymbols(logicalOverview).map(s => [s.id, s]))
        const fileKeyById = symbolFileKeys(logicalOverview)
        const widgetRoot = byId.get(logicalOverview.matchedRootIds[0])!
        assert.strictEqual(widgetRoot.name, 'Widget')
        const members = (widgetRoot.childIds ?? []).map(id => byId.get(id)!)
        const helperImpl = members.find(m => m.name === 'helper')!
        assert.strictEqual(fileKeyById.get(helperImpl.id), canonicalFileKey(WIDGET_HELPER_URI))
        assert.notStrictEqual(fileKeyById.get(helperImpl.id), fileKeyById.get(widgetRoot.id))
        assert.strictEqual(helperImpl.namePath, 'helper')
        assert.strictEqual(helperImpl.range.start.line, 0)
        const unprotoImpl = members.find(m => m.name === 'unprototyped')!
        assert.strictEqual(fileKeyById.get(unprotoImpl.id), canonicalFileKey(WIDGET_UNPROTO_URI))
        assert.strictEqual(unprotoImpl.namePath, 'unprototyped')

        // files cover Widget.m, helper.m, and unprototyped.m
        const sourceKeys = new Set(logicalOverview.files.map(f => canonicalFileKey(f.revision.uri)))
        assert.ok(sourceKeys.has(canonicalFileKey(WIDGET_CLASS_URI)))
        assert.ok(sourceKeys.has(canonicalFileKey(WIDGET_HELPER_URI)))
        assert.ok(sourceKeys.has(canonicalFileKey(WIDGET_UNPROTO_URI)))
    })

    it('supports single-file physical and non-@Class queries when indexWorkspace is false, but reports unsupported for workspace/directory and logical @Class expansion', async () => {
        ;(ConfigurationManager.getConfiguration as sinon.SinonStub).resolves(createSettings({ indexWorkspace: false }))

        // Standard workspace/symbol returns []
        const stdSymbols = await provider.handleWorkspaceSymbolRequest({ query: 'compile' }, documentManager)
        assert.deepStrictEqual(stdSymbols, [])

        // Workspace and directory queries return unsupported
        const wsRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, documentManager)
        assert.deepStrictEqual(wsRes, {
            outcome: 'unsupported', scopeKind: 'workspace', view: 'logical', code: 'indexing_disabled'
        })

        const dirRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'directory', uri: 'file:///repo/matlab/src' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, documentManager)
        assert.deepStrictEqual(dirRes, {
            outcome: 'unsupported', scopeKind: 'directory', view: 'logical', code: 'indexing_disabled'
        })

        // Single-file physical query succeeds even with indexWorkspace=false
        const filePhysRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'all', topLevelOnly: true },
            view: 'physical',
            depth: 1
        }, documentManager)
        assertCleanAnalysis(filePhysRes)
        assert.strictEqual(filePhysRes.matchedRootIds.length, 1)

        // Single-file logical overview on a non-@Class file succeeds with indexWorkspace=false
        const nonAtClassLogical = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: CODEC_URI },
            selector: { kind: 'all', topLevelOnly: true },
            view: 'logical',
            depth: 1
        }, documentManager)
        assertCleanAnalysis(nonAtClassLogical)
        assert.strictEqual(nonAtClassLogical.matchedRootIds.length, 2)

        // Single-file logical depth=0 on @Class classdef stays targeted and succeeds with indexWorkspace=false
        const atClassLogicalDepthZero = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'all', topLevelOnly: true },
            view: 'logical',
            depth: 0
        }, documentManager)
        assertCleanAnalysis(atClassLogicalDepthZero)
        assert.strictEqual(atClassLogicalDepthZero.matchedRootIds.length, 1)

        // Single-file logical overview with depth>0 on @Class classdef returns unsupported when indexWorkspace=false
        const atClassLogical = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'all', topLevelOnly: true },
            view: 'logical',
            depth: 1
        }, documentManager)
        assert.deepStrictEqual(atClassLogical, {
            outcome: 'unsupported', scopeKind: 'file', view: 'logical', code: 'indexing_disabled'
        })
    })

    it('refreshes both workspace views after a same-size membership change and a new parse', async () => {
        const query = {
            scope: { kind: 'workspace' }, view: 'logical', depth: 0,
            selector: { kind: 'namePath', segments: [{ name: 'compile' }], matchMode: 'exact' }
        }
        eligibleKeys.delete(canonicalFileKey(CODEC_URI))
        const initial = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(initial)
        assert.deepStrictEqual(allSymbols(initial).map(s => s.qualifiedName), ['aa.scenario.compile'])

        eligibleKeys.delete(canonicalFileKey(COMPILE_URI))
        eligibleKeys.add(canonicalFileKey(CODEC_URI))
        const standard = await provider.handleWorkspaceSymbolRequest({ query: 'typedJsonCodec' }, documentManager)
        assert.ok(standard.some(s => s.name === 'testutil.typedJsonCodec'))
        const filtered = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(filtered)
        assert.deepStrictEqual(filtered.matchedRootIds, [])

        eligibleKeys.add(canonicalFileKey(COMPILE_URI))
        const restored = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(restored)
        assert.deepStrictEqual(allSymbols(restored).map(s => s.qualifiedName), ['aa.scenario.compile'])
        storeClosedFixture(COMPILE_URI, createCodeInfo({}, [
            createRawFunction('compile', [1, 9, 1, 16], [1, 0, 2, 3])
        ]), '% updated\nfunction compile()\nend\n')
        const edited = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(edited)
        assert.strictEqual(allSymbols(edited)[0].selectionRange.start.line, 1)
    })

    it('keeps nested declarations linked when an earlier file leaves the catalog', async () => {
        const query = {
            scope: { kind: 'workspace' }, view: 'physical', depth: 1,
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'exact' }
        }
        const earlier = 'file:///repo/matlab/src/+a/first.m'
        storeClosedFixture(earlier, createCodeInfo({}, [
            createRawFunction('first', [0, 9, 0, 14], [0, 0, 1, 3])
        ]), 'function first()\nend\n')
        eligibleKeys.add(canonicalFileKey(earlier))

        for (const present of [true, false]) {
            if (!present) eligibleKeys.delete(canonicalFileKey(earlier))
            const result = await provider.handleQuerySymbolsRequest(query, documentManager)
            assertCleanAnalysis(result)
            const symbols = allSymbols(result)
            assert.deepStrictEqual(symbols.map(s => s.name), ['compile', 'inner'])
            assert.deepStrictEqual(result.matchedRootIds, [symbols[0].id])
            assert.deepStrictEqual(symbols[0].childIds, [symbols[1].id])
        }
    })

    it('keeps nested IDs and ranges current across repeated edits and declaration count changes', async () => {
        const query = {
            scope: { kind: 'workspace' }, view: 'logical', depth: 1,
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'exact' }
        }
        const earlier = 'file:///repo/matlab/src/+a/first.m'
        storeClosedFixture(earlier, createCodeInfo({}, [
            createRawFunction('first', [0, 9, 0, 14], [0, 0, 1, 3])
        ]), 'function first()\nend\n')
        eligibleKeys.add(canonicalFileKey(earlier))

        const initial = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(initial)
        const rootId = initial.matchedRootIds[0]
        const oldChild = allSymbols(initial)[1]
        for (const name of ['local', 'again']) {
            storeClosedFixture(COMPILE_URI, createCodeInfo({}, [
                createRawFunction('compile', [0, 9, 0, 16], [0, 0, 4, 3], {
                    nestedScopes: [createRawFunction(name, [2, 13, 2, 18], [2, 4, 3, 7], { isPublic: false })]
                }),
                createRawFunction('buildResult', [5, 9, 5, 20], [5, 0, 6, 3], { isPublic: false })
            ]), `function compile()\n\n    function ${name}()\n    end\nend\nfunction buildResult()\nend\n`)
            const edited = await provider.handleQuerySymbolsRequest(query, documentManager)
            assertCleanAnalysis(edited)
            const [root, child] = allSymbols(edited)
            assert.deepStrictEqual(edited.matchedRootIds, [rootId])
            assert.deepStrictEqual(root.childIds, [child.id])
            assert.strictEqual(child.id, oldChild.id)
            assert.strictEqual(child.name, name)
            assert.strictEqual(child.selectionRange.start.line, 2)
            const standard = await provider.handleWorkspaceSymbolRequest({ query: name }, documentManager)
            assert.ok(standard.some(symbol => symbol.name === `aa.scenario.compile/${name}`))
        }

        storeClosedFixture(earlier, createCodeInfo({}, [
            createRawFunction('first', [0, 9, 0, 14], [0, 0, 1, 3]),
            createRawFunction('extra', [2, 9, 2, 14], [2, 0, 3, 3], { isPublic: false })
        ]), 'function first()\nend\nfunction extra()\nend\n')
        const shifted = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(shifted)
        const [root, child] = allSymbols(shifted)
        assert.notStrictEqual(root.id, rootId)
        assert.deepStrictEqual(root.childIds, [child.id])
        assert.strictEqual(child.name, 'again')
        assert.strictEqual(oldChild.name, 'inner')
    })

    it('preserves prior snapshots and class links when another file shrinks and grows', () => {
        const files = { fileInfoIndex, eligibleKeys, failedFiles: [], skippedFiles: [] }
        const original = MatlabSymbolCatalog.build(files)
        const logical = { scopeKind: 'workspace', view: 'logical', selector: { kind: 'all', topLevelOnly: true }, depth: 2 } as const
        const physical = { ...logical, view: 'physical', selector: { kind: 'all' } } as const
        const widget = { ...logical, scopeKind: 'file', rootFileKey: canonicalFileKey(WIDGET_CLASS_URI) } as const
        const before = original.query(logical)

        let catalog = original
        for (const nested of [false, true, false]) {
            const children = nested ? [createRawFunction('child', [1, 9, 1, 14], [1, 0, 2, 3], { isPublic: false })] : []
            storeClosedFixture(COMPILE_URI, createCodeInfo({ package: 'aa.scenario' }, [
                createRawFunction('compile', [0, 9, 0, 16], [0, 0, nested ? 3 : 1, 3], { nestedScopes: children })
            ]), nested ? 'function compile()\nfunction child()\nend\nend\n' : 'function compile()\nend\n')
            const updated = catalog.withUpdatedFile(fileInfoIndex, canonicalFileKey(COMPILE_URI))
            assert.ok(updated)
            const rebuilt = MatlabSymbolCatalog.build(files)
            for (const query of [physical, logical, widget]) {
                assert.deepStrictEqual(updated.query(query), rebuilt.query(query))
            }
            const records = allSymbols(updated.query(physical))
            assert.deepStrictEqual(records.map(rec => rec.id), records.map((_, i) => `s${i}`))
            assert.deepStrictEqual(original.query(logical), before)
            catalog = updated
        }
    })

    it('includes both edits when two files change between catalog requests', async () => {
        const query = { scope: { kind: 'workspace' }, view: 'logical', depth: 0, selector: { kind: 'all' } }
        const initial = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(initial)
        for (const [uri, name] of [[PKG_PRIVATE_URI, 'secret'], [CLASS_PRIVATE_URI, 'internalOp']]) {
            storeClosedFixture(uri, createCodeInfo({}, [
                createRawFunction(name, [1, 9, 1, 9 + name.length], [1, 0, 2, 3], { isPublic: false })
            ]), `% edited\nfunction ${name}()\nend\n`)
        }
        const edited = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(edited)
        for (const name of ['secret', 'internalOp']) {
            assert.strictEqual(allSymbols(edited).find(s => s.name === name)?.selectionRange.start.line, 1)
        }
    })

    it('applies current failure and size diagnostics to the same eligible files', async () => {
        const query = {
            scope: { kind: 'workspace' }, view: 'logical', depth: 0,
            selector: { kind: 'namePath', segments: [{ name: 'compile' }], matchMode: 'exact' }
        }
        const state = workspaceIndexer.getState()
        const initial = await provider.handleQuerySymbolsRequest(query, documentManager)
        assertCleanAnalysis(initial)
        assert.strictEqual(initial.matchedRootIds.length, 1)

        state.failedFiles = [COMPILE_URI]
        const failed = await provider.handleQuerySymbolsRequest(query, documentManager)
        assert.ok(failed.outcome === 'analyzed')
        assert.deepStrictEqual(failed.failedFiles.map(uri => canonicalFileKey(uri)), [canonicalFileKey(COMPILE_URI)])
        assert.deepStrictEqual(failed.files, [])

        state.failedFiles = []
        state.skippedFiles = [COMPILE_URI]
        const skipped = await provider.handleQuerySymbolsRequest(query, documentManager)
        assert.ok(skipped.outcome === 'analyzed')
        assert.deepStrictEqual(skipped.skippedFiles.map(uri => canonicalFileKey(uri)), [canonicalFileKey(COMPILE_URI)])
        assert.deepStrictEqual(skipped.files, [])

        state.skippedFiles = []
        assert.deepStrictEqual(await provider.handleQuerySymbolsRequest(query, documentManager), initial)
    })

    it('standard workspace/symbol is strictly passive and never triggers MATLAB launch when disconnected', async () => {
        ;(matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(false)
        const getConnStub = matlabLifecycleManager.getMatlabConnection as sinon.SinonStub

        const stdSymbols = await provider.handleWorkspaceSymbolRequest({ query: 'compile' }, documentManager)
        assert.deepStrictEqual(stdSymbols, [])
        assert.strictEqual(getConnStub.called, false, 'workspace/symbol must never call getMatlabConnection')

        const statusRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' },
            selector: { kind: 'namePath', segments: [{ name: 'compile' }], matchMode: 'substring' },
            view: 'logical',
            depth: 0
        }, documentManager)
        assert.deepStrictEqual(statusRes, {
            outcome: 'unsupported', scopeKind: 'workspace', view: 'logical', code: 'matlab_unavailable'
        })
        assert.strictEqual(getConnStub.called, false)
    })

    it('reports failed files and retains healthy symbols when a dirty open document fails to parse', async () => {
        const dirtyUri = 'file:///repo/matlab/src/broken.m'
        const dirtyDoc = TextDocument.create(dirtyUri, 'matlab', 2, 'function broken(\n')
        const dirtyTok = fileInfoIndex.markDocumentOpen(dirtyUri, 2)
        assert.strictEqual(fileInfoIndex.markFileFailed(dirtyUri, 'Syntax error in broken.m', dirtyTok), true)
        eligibleKeys.add(canonicalFileKey(dirtyUri))
        documentManager = {
            all: () => [dirtyDoc],
            get: (uri: string) => (uri === dirtyUri ? dirtyDoc : undefined)
        } as unknown as TextDocuments<TextDocument>

        const res = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' },
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'exact' },
            view: 'logical',
            depth: 0
        }, documentManager)
        assert.ok(res.outcome === 'analyzed')
        assert.deepStrictEqual(res.limitations, [])
        assert.ok(res.failedFiles.some(f => canonicalFileKey(f) === canonicalFileKey(dirtyUri)))
        assert.strictEqual(res.matchedRootIds.length, 1)
        assert.strictEqual(allSymbols(res)[0].qualifiedName, 'aa.scenario.compile')

        // The single-file query identifies the same failed document
        const dirtyFileRes = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: dirtyUri },
            selector: { kind: 'all' },
            view: 'physical',
            depth: 0
        }, documentManager)
        assert.ok(dirtyFileRes.outcome === 'analyzed')
        assert.deepStrictEqual(dirtyFileRes.limitations, [])
        assert.deepStrictEqual(dirtyFileRes.files, [])
        assert.ok(dirtyFileRes.failedFiles.some(f => canonicalFileKey(f) === canonicalFileKey(dirtyUri)))

        // The logical overview preserves Widget and unprototyped when helper.m fails
        assert.strictEqual(fileInfoIndex.markFileFailed(WIDGET_HELPER_URI, 'Syntax error in helper.m'), true)
        const widgetOverview = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'all', topLevelOnly: true },
            view: 'logical',
            depth: 1
        }, documentManager)
        assert.ok(widgetOverview.outcome === 'analyzed')
        assert.deepStrictEqual(widgetOverview.limitations, [])
        assert.ok(widgetOverview.failedFiles.some(f => canonicalFileKey(f) === canonicalFileKey(WIDGET_HELPER_URI)))
        assert.strictEqual(widgetOverview.matchedRootIds.length, 1)
        assert.ok(allSymbols(widgetOverview).some(s => s.name === 'unprototyped'))
    })

    it('reports workspace discovery independently of file diagnostics, even without matches', async () => {
        const query = {
            scope: { kind: 'workspace' }, view: 'logical', depth: 0,
            selector: { kind: 'namePath', segments: [{ name: 'noMatch' }], matchMode: 'exact' }
        }
        const empty = {
            outcome: 'analyzed', scopeKind: 'workspace', view: 'logical',
            matchedRootIds: [], files: [], failedFiles: [], skippedFiles: [], limitations: []
        }
        assert.deepStrictEqual(await provider.handleQuerySymbolsRequest(query, documentManager), empty)

        const state = workspaceIndexer.getState()
        state.state = 'partial'
        state.error = 'Skipped symbolic link /repo/private/link during MATLAB workspace discovery'
        const limited = { ...empty, limitations: ['workspace_discovery'] }
        assert.deepStrictEqual(await provider.handleQuerySymbolsRequest(query, documentManager), limited)

        const failed = 'file:///repo/matlab/broken.m'
        const skipped = 'file:///repo/matlab/large.m'
        state.failedFiles = [failed]
        state.skippedFiles = [skipped]
        state.eligibleFileKeys.add(canonicalFileKey(failed))
        state.eligibleFileKeys.add(canonicalFileKey(skipped))
        fileInfoIndex.markFileFailed(failed, 'Parse failed')
        fileInfoIndex.markFileSkipped(skipped, 'Size limit')
        assert.deepStrictEqual(await provider.handleQuerySymbolsRequest(query, documentManager), {
            ...limited, failedFiles: [failed], skippedFiles: [skipped]
        })
    })

    it('counts an edited file once when the previous open version exceeded the size limit', async () => {
        const uri = 'file:///repo/matlab/large.m'
        const token = fileInfoIndex.markDocumentOpen(uri, 1)
        fileInfoIndex.markFileSkipped(uri, 'Size limit', token)
        const state = workspaceIndexer.getState()
        state.eligibleFileKeys.add(canonicalFileKey(uri))
        state.state = 'partial'
        state.skippedFiles = [uri]

        // The edit arrives after the initial document flush, while workspace indexing is pending.
        let document = TextDocument.create(uri, 'matlab', 1, '%'.repeat(10_000))
        documentManager.all = () => [document]
        ;(workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub).callsFake(async () => {
            document = TextDocument.update(document, [{ text: 'x = 2;\n' }], 2)
            fileInfoIndex.markDocumentChanged(uri, 2)
            return state
        })

        const result = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' }, selector: { kind: 'all' }, view: 'physical', depth: 0
        }, documentManager)
        assert.ok(result.outcome === 'analyzed')
        assert.deepStrictEqual(result.failedFiles, [uri])
        assert.deepStrictEqual(result.skippedFiles, [])
    })

    it('reports discovery once when the workspace and class folder are both incomplete', async () => {
        const state = workspaceIndexer.getState()
        state.state = 'partial'
        state.error = 'Workspace discovery interrupted'
        ;(workspaceIndexer.getClassFolderErrorState as sinon.SinonStub).returns({
            status: 'partial', error: 'Skipped symbolic link in @Widget'
        })
        const result = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: WIDGET_CLASS_URI },
            selector: { kind: 'all', topLevelOnly: true }, view: 'logical', depth: 1
        }, documentManager)
        assert.ok(result.outcome === 'analyzed')
        assert.deepStrictEqual(result.limitations, ['workspace_discovery'])
        assert.strictEqual(result.matchedRootIds.length, 1)
    })

    it('distinguishes indexing timeouts from indexing failures without returning error text', async () => {
        for (const [error, limitation] of [
            [new WorkspaceIndexTimeoutError('Workspace indexing timed out after 1ms'), 'indexing_timeout'],
            [new Error('Could not index /repo/private'), 'indexing_failed']
        ] as const) {
            ;(workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub).rejects(error)
            const result = await provider.handleQuerySymbolsRequest({
                scope: { kind: 'workspace' }, selector: { kind: 'all' }, view: 'physical', depth: 0
            }, documentManager)
            assert.deepStrictEqual(result, {
                outcome: 'analyzed', scopeKind: 'workspace', view: 'physical', limitations: [limitation],
                matchedRootIds: [], files: [], failedFiles: [], skippedFiles: []
            })
        }
    })

    it('keeps distinct in-scope diagnostics when workspace indexing fails', async () => {
        const state = workspaceIndexer.getState()
        const failed = 'file:///repo/sub/failed.m'
        const skipped = 'file:///repo/sub/skipped.m'
        state.state = 'failed'
        state.error = 'Could not index /repo/sub'
        state.failedFiles = [failed, 'file:///repo/sub/%66ailed.m', 'file:///repo/outer.m']
        state.skippedFiles = [skipped, 'file:///repo/other.m']
        const result = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'directory', uri: 'file:///repo/sub' },
            selector: { kind: 'all' }, view: 'physical', depth: 0
        }, documentManager)
        assert.deepStrictEqual(result, {
            outcome: 'analyzed', scopeKind: 'directory', view: 'physical', limitations: ['indexing_failed'],
            matchedRootIds: [], files: [], failedFiles: [failed], skippedFiles: [skipped]
        })
    })

    it('distinguishes an unindexed class from one outside the workspace', async () => {
        const result = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: 'file:///repo/matlab/src/@Missing/Missing.m' },
            selector: { kind: 'all', topLevelOnly: true }, view: 'logical', depth: 1
        }, documentManager)
        assert.deepStrictEqual(result, {
            outcome: 'unsupported', scopeKind: 'file', view: 'logical', code: 'not_indexed'
        })
    })

    it('retries once on mid-query snapshot mutation and throws ContentModified if mutation persists', async () => {
        let mutationEpoch = 0
        ;(workspaceIndexer.getMutationEpoch as sinon.SinonStub).callsFake(() => {
            mutationEpoch += 1
            return mutationEpoch
        })

        await assert.rejects(
            async () => {
                await provider.handleQuerySymbolsRequest({
                    scope: { kind: 'workspace' },
                    selector: { kind: 'all' },
                    view: 'logical',
                    depth: 0
                }, documentManager)
            },
            (err: unknown) => {
                assert.ok(err instanceof ResponseError)
                assert.strictEqual(err.code, LSPErrorCodes.ContentModified)
                return true
            }
        )
        assert.strictEqual((workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub).callCount, 2)
    })

    it('rejects a misspelled overloadIndx instead of silently broadening the query', async () => {
        const params = {
            scope: { kind: 'workspace' },
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'exact', overloadIndx: 1 },
            view: 'logical',
            depth: 0
        } as const
        await assert.rejects(provider.handleQuerySymbolsRequest(params, documentManager), { code: ErrorCodes.InvalidParams })
    })

    it('rejects unexpected keys at every query level and empty optional localSegments', async () => {
        const query = { scope: { kind: 'workspace' }, selector: { kind: 'all' }, view: 'logical', depth: 0 }
        const path = { kind: 'namePath', segments: [{ name: 'compile' }], matchMode: 'exact' }
        const qualified = { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'suffix' }
        const badSegment = { name: 'compile', overloadIndx: 0 }
        for (const params of [
            { ...query, includeKind: [] },
            { ...query, scope: { kind: 'workspace', uri: COMPILE_URI } },
            { ...query, scope: { kind: 'file', uri: COMPILE_URI, extra: false } },
            { ...query, scope: { kind: 'directory', uri: 'file:///repo', extra: false } },
            { ...query, selector: { kind: 'all', matchMode: 'exact' } },
            { ...query, selector: { ...path, overloadIndex: 0 } },
            { ...query, selector: { ...path, segments: [badSegment] } },
            { ...query, selector: { ...qualified, localSegments: [] } },
            { ...query, selector: { ...qualified, localSegments: [badSegment] } }
        ]) {
            await assert.rejects(provider.handleQuerySymbolsRequest(params, documentManager),
                { code: ErrorCodes.InvalidParams }, JSON.stringify(params))
        }
    })

    it('rejects ambiguous file and directory URIs before query normalization', async () => {
        for (const kind of ['file', 'directory']) {
            for (const uri of [
                COMPILE_URI + '?v=1', COMPILE_URI + '#fragment', 'file:relative.m', 'file:///repo/../main.m',
                'file:///repo/%2e%2e/main.m', 'file:///repo/ma%in.m', 'file:///repo%5Cmain.m',
                'file:///repo/ma\tin.m', 'file:///repo/ma%00in.m', 'file:///repo/ma%0Ain.m'
            ]) {
                const params = { scope: { kind, uri }, selector: { kind: 'all' }, view: 'physical', depth: 0 }
                await assert.rejects(provider.handleQuerySymbolsRequest(params, documentManager),
                    { code: ErrorCodes.InvalidParams }, JSON.stringify(params.scope))
            }
        }
    })

    it('keeps broad modes available for symbol searches', async () => {
        for (const matchMode of ['substring', 'anchoredSubstring'] as const) {
            const result = await provider.handleQuerySymbolsRequest({
                scope: { kind: 'workspace' },
                selector: { kind: 'namePath', segments: [{ name: 'compile' }], matchMode },
                view: 'logical',
                depth: 0
            }, documentManager)
            assertCleanAnalysis(result)
            assert.ok(allSymbols(result).some(symbol => symbol.name === 'compile'))
        }
    })

    it('returns unsupported for directory outside workspace folders and throws InvalidParams for malformed queries', async () => {
        const outsideDir = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'directory', uri: 'file:///other_repo/src' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, documentManager)
        assert.deepStrictEqual(outsideDir, {
            outcome: 'unsupported', scopeKind: 'directory', view: 'logical', code: 'outside_workspace'
        })

        // Malformed queries throw InvalidParams
        const badPayloads: unknown[] = [
            null,
            { scope: { kind: 'workspace' }, selector: { kind: 'all' }, view: 'invalid', depth: 0 },
            { scope: { kind: 'workspace' }, selector: { kind: 'all' }, view: 'logical', depth: -1 },
            { scope: { kind: 'directory', uri: 'not-a-file-uri' }, selector: { kind: 'all' }, view: 'logical', depth: 0 },
            { scope: { kind: 'workspace' }, selector: { kind: 'namePath', segments: [], matchMode: 'exact' }, view: 'logical', depth: 0 },
            { scope: { kind: 'workspace' }, selector: { kind: 'qualifiedName', qualifiedPath: '', matchMode: 'exact' }, view: 'logical', depth: 0 },
            { scope: { kind: 'workspace' }, selector: { kind: 'all' }, view: 'logical', depth: 0, includeKinds: [99999] }
        ]
        for (const payload of badPayloads) {
            await assert.rejects(
                async () => await provider.handleQuerySymbolsRequest(payload as any, documentManager),
                (err: unknown) => {
                    assert.ok(err instanceof ResponseError, `Expected ResponseError for ${JSON.stringify(payload)}`)
                    assert.strictEqual(err.code, ErrorCodes.InvalidParams)
                    return true
                }
            )
        }
    })

    it('Indexer.ensureClosedFileIndexedFromDisk advances FileIndexEntry generation on out-of-band disk change', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-disk-refresh-'))
        tempDirs.push(dir)
        const filePath = path.join(dir, 'sample.m')
        const fileUri = URI.file(filePath).toString()

        const v1 = 'function sample()\n    x = 1;\nend\n'
        const v2 = 'function sample()\n    x = 2;\nend\n'
        await fs.writeFile(filePath, v1, 'utf8')

        const localIndex = new FileInfoIndex()
        const stubLifecycle = new MatlabLifecycleManager()
        const stubMvm = { isReady: () => true } as unknown as MVM
        const realIndexer = new Indexer(stubLifecycle, stubMvm, localIndex)
        const indexFromDiskStub = sinon.stub(realIndexer, 'indexFileFromDisk').callsFake(async (uri: string, token) => {
            const raw = await fs.readFile(URI.parse(uri).fsPath)
            const text = raw.toString('utf8')
            const crypto = await import('crypto')
            const sha = crypto.createHash('sha256').update(raw).digest('hex')
            const codeInfo = createCodeInfo({}, [createRawFunction('sample', [0, 9, 0, 15], [0, 0, 2, 3])])
            if (token != null) {
                localIndex.commitCodeInfo(uri, codeInfo, token, text, sha)
            } else {
                localIndex.parseAndStoreCodeInfo(uri, codeInfo, text, sha)
            }
            return { status: 'ok' }
        })

        // First call indexes from disk
        const res1 = await realIndexer.ensureClosedFileIndexedFromDisk(fileUri)
        assert.strictEqual(res1.status, 'ok')
        assert.strictEqual(indexFromDiskStub.callCount, 1)
        const entry1 = localIndex.getEntry(fileUri)
        assert.ok(entry1 != null)
        const gen1 = entry1.generation
        const sha1 = entry1.rawByteSha256

        // Second call with unchanged bytes is a cache hit (does not re-index)
        const res2 = await realIndexer.ensureClosedFileIndexedFromDisk(fileUri)
        assert.strictEqual(res2.status, 'ok')
        assert.strictEqual(indexFromDiskStub.callCount, 1)
        assert.strictEqual(localIndex.getEntry(fileUri)?.generation, gen1)

        // Modify file on disk out-of-band -> SHA mismatch -> invalidates and re-indexes with bumped generation
        await fs.writeFile(filePath, v2, 'utf8')
        const res3 = await realIndexer.ensureClosedFileIndexedFromDisk(fileUri)
        assert.strictEqual(res3.status, 'ok')
        assert.strictEqual(indexFromDiskStub.callCount, 2)
        const entry3 = localIndex.getEntry(fileUri)
        assert.ok(entry3 != null)
        assert.ok(entry3.generation > gen1, `Expected generation ${entry3.generation} > ${gen1}`)
        assert.notStrictEqual(entry3.rawByteSha256, sha1)
    })

    it('reports closed sources missing digest evidence and keeps healthy symbols', async () => {
        const localIndex = new FileInfoIndex()
        const healthyUri = 'file:///repo/matlab/src/healthy.m'
        const missingDigestUri = 'file:///repo/matlab/src/hashless.m'
        const healthyText = 'function healthy()\n    x = 1;\nend\n'
        const healthySha = crypto.createHash('sha256').update(Buffer.from(healthyText, 'utf8')).digest('hex')

        localIndex.parseAndStoreCodeInfo(
            healthyUri,
            createCodeInfo({}, [createRawFunction('healthy', [0, 9, 0, 16], [0, 0, 2, 3])]),
            healthyText,
            healthySha
        )
        localIndex.parseAndStoreCodeInfo(
            missingDigestUri,
            createCodeInfo({}, [createRawFunction('hashless', [0, 9, 0, 17], [0, 0, 2, 3])]),
            'function hashless()\n    y = 2;\nend\n'
        )

        const localEligible = new Set<string>([canonicalFileKey(healthyUri), canonicalFileKey(missingDigestUri)])
        const localWsState = {
            state: 'complete' as const,
            epoch: 1,
            mutationEpoch: 0,
            eligibleFileKeys: localEligible,
            failedFiles: [] as string[],
            skippedFiles: [] as string[]
        }
        const localWsIndexer = {
            ...workspaceIndexer,
            ensureWorkspaceIndexed: sinon.stub().resolves(localWsState),
            getState: sinon.stub().returns(localWsState)
        } as unknown as WorkspaceIndexer

        const localProvider = new WorkspaceSymbolProvider({
            matlabLifecycleManager,
            fileInfoIndex: localIndex,
            documentIndexer,
            indexer,
            workspaceIndexer: localWsIndexer,
            pathSynchronizer,
            pathResolver
        })

        const res = await localProvider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, documentManager)

        assert.ok(res.outcome === 'analyzed')
        assert.deepStrictEqual(res.limitations, [])
        assert.deepStrictEqual(allSymbols(res).map(s => s.name), ['healthy'])
        assert.strictEqual(res.files.length, 1)
        assert.strictEqual(canonicalFileKey(res.files[0].revision.uri), canonicalFileKey(healthyUri))
        assert.ok(res.failedFiles.some(u => canonicalFileKey(u) === canonicalFileKey(missingDigestUri)))
        assert.ok(!res.files.some(f => canonicalFileKey(f.revision.uri) === canonicalFileKey(missingDigestUri)))
    })

    it('excludes open sources invalidated by document change when indexing barrier does not commit latest version', async () => {
        const localIndex = new FileInfoIndex()
        const healthyUri = 'file:///repo/matlab/src/healthy.m'
        const openUri = 'file:///repo/matlab/src/staleOpen.m'
        const healthyText = 'function healthy()\n    x = 1;\nend\n'
        const healthySha = crypto.createHash('sha256').update(Buffer.from(healthyText, 'utf8')).digest('hex')
        const openV1Text = 'function staleOpen()\n    v = 1;\nend\n'
        const openV1Sha = crypto.createHash('sha256').update(Buffer.from(openV1Text, 'utf8')).digest('hex')
        const openV2Text = 'function staleOpen()\n    v = 2;\nend\n'

        localIndex.parseAndStoreCodeInfo(
            healthyUri,
            createCodeInfo({}, [createRawFunction('healthy', [0, 9, 0, 16], [0, 0, 2, 3])]),
            healthyText,
            healthySha
        )
        const tokV1 = localIndex.markDocumentOpen(openUri, 1)
        assert.ok(
            localIndex.commitCodeInfo(
                openUri,
                createCodeInfo({}, [createRawFunction('staleOpen', [0, 9, 0, 18], [0, 0, 2, 3])]),
                tokV1,
                openV1Text,
                openV1Sha
            ) != null
        )

        // Real document-change invalidation advances openVersion to 2 while leaving v1 CodeInfo behind.
        const openDocV2 = TextDocument.create(openUri, 'matlab', 2, openV2Text)
        const localDocMgr = {
            all: () => [openDocV2],
            get: (u: string) => (canonicalFileKey(u) === canonicalFileKey(openUri) ? openDocV2 : undefined)
        } as unknown as TextDocuments<TextDocument>
        const controlledDocIndexer = {
            ensureAllOpenDocumentsIndexed: sinon.stub().callsFake(async () => {
                // Controlled indexing barrier observes document change to v2 without committing v2 AST
                localIndex.markDocumentChanged(openUri, 2)
                return false
            }),
            ensureDocumentParsed: sinon.stub().resolves(true),
            awaitCloseReindexForUris: sinon.stub().resolves()
        } as unknown as DocumentIndexer

        const localEligible = new Set<string>([canonicalFileKey(healthyUri), canonicalFileKey(openUri)])
        const localWsState = {
            state: 'complete' as const,
            epoch: 1,
            mutationEpoch: 0,
            eligibleFileKeys: localEligible,
            failedFiles: [] as string[],
            skippedFiles: [] as string[]
        }
        const localWsIndexer = {
            ...workspaceIndexer,
            ensureWorkspaceIndexed: sinon.stub().resolves(localWsState),
            getState: sinon.stub().returns(localWsState)
        } as unknown as WorkspaceIndexer

        const localProvider = new WorkspaceSymbolProvider({
            matlabLifecycleManager,
            fileInfoIndex: localIndex,
            documentIndexer: controlledDocIndexer,
            indexer,
            workspaceIndexer: localWsIndexer,
            pathSynchronizer,
            pathResolver
        })

        const res = await localProvider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, localDocMgr)

        assert.ok(res.outcome === 'analyzed')
        assert.deepStrictEqual(res.limitations, [])
        assert.deepStrictEqual(allSymbols(res).map(s => s.name), ['healthy'])
        assert.strictEqual(res.files.length, 1)
        assert.strictEqual(canonicalFileKey(res.files[0].revision.uri), canonicalFileKey(healthyUri))
        assert.ok(res.failedFiles.some(u => canonicalFileKey(u) === canonicalFileKey(openUri)))
        assert.ok(!res.files.some(f => canonicalFileKey(f.revision.uri) === canonicalFileKey(openUri)))
    })

    it('retries closed-file physical query once after transient stale preparation and returns current symbol and digest', async () => {
        const targetUri = 'file:///repo/matlab/src/transientClosed.m'
        const initialText = 'function oldFn()\n    x = 1;\nend\n'
        const currentText = 'function freshFn()\n    x = 2;\nend\n'
        const currentDigest = crypto.createHash('sha256').update(Buffer.from(currentText, 'utf8')).digest('hex')

        storeClosedFixture(
            targetUri,
            createCodeInfo({}, [createRawFunction('oldFn', [0, 9, 0, 14], [0, 0, 2, 3])]),
            initialText
        )

        const ensureClosedStub = indexer.ensureClosedFileIndexedFromDisk as sinon.SinonStub
        ensureClosedStub.onFirstCall().resolves({ status: 'stale' })
        ensureClosedStub.onSecondCall().callsFake(async () => {
            storeClosedFixture(
                targetUri,
                createCodeInfo({}, [createRawFunction('freshFn', [0, 9, 0, 16], [0, 0, 2, 3])]),
                currentText
            )
            return { status: 'ok' }
        })

        const res = await provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: targetUri },
            selector: { kind: 'all' },
            view: 'physical',
            depth: 0
        }, documentManager)

        assert.strictEqual(ensureClosedStub.callCount, 2)
        assertCleanAnalysis(res)
        assert.deepStrictEqual(allSymbols(res).map(s => s.name), ['freshFn'])
        assert.deepStrictEqual(res.files.map(f => f.revision), [{ uri: targetUri, lifecycleState: 'closed', rawByteSha256: currentDigest }])
    })

    it('throws ContentModified after two indexing attempts under persistent stale closed-file preparation', async () => {
        const targetUri = 'file:///repo/matlab/src/persistentStale.m'
        storeClosedFixture(
            targetUri,
            createCodeInfo({}, [createRawFunction('staleFn', [0, 9, 0, 16], [0, 0, 2, 3])]),
            'function staleFn()\n    x = 1;\nend\n'
        )

        const ensureClosedStub = indexer.ensureClosedFileIndexedFromDisk as sinon.SinonStub
        ensureClosedStub.resolves({ status: 'stale' })

        await assert.rejects(
            async () => {
                await provider.handleQuerySymbolsRequest({
                    scope: { kind: 'file', uri: targetUri },
                    selector: { kind: 'all' },
                    view: 'physical',
                    depth: 0
                }, documentManager)
            },
            (err: unknown) => {
                assert.ok(err instanceof ResponseError)
                assert.strictEqual(err.code, LSPErrorCodes.ContentModified)
                return true
            }
        )

        assert.strictEqual(ensureClosedStub.callCount, 2)
    })

    it('isolates attempt budgets across concurrent physical closed-file queries for different URIs', async () => {
        const uriA = 'file:///repo/matlab/src/concurrentA.m'
        const uriB = 'file:///repo/matlab/src/concurrentB.m'
        const currentTextA = 'function alphaCurrent()\n    a = 10;\nend\n'
        const currentTextB = 'function betaCurrent()\n    b = 20;\nend\n'
        const digestA = crypto.createHash('sha256').update(Buffer.from(currentTextA, 'utf8')).digest('hex')
        const digestB = crypto.createHash('sha256').update(Buffer.from(currentTextB, 'utf8')).digest('hex')

        storeClosedFixture(
            uriA,
            createCodeInfo({}, [createRawFunction('alphaOld', [0, 9, 0, 17], [0, 0, 2, 3])]),
            'function alphaOld()\n    a = 1;\nend\n'
        )
        storeClosedFixture(
            uriB,
            createCodeInfo({}, [createRawFunction('betaOld', [0, 9, 0, 16], [0, 0, 2, 3])]),
            'function betaOld()\n    b = 2;\nend\n'
        )

        let releaseFirstA!: () => void
        let releaseFirstB!: () => void
        const firstGateA = new Promise<void>(resolve => { releaseFirstA = resolve })
        const firstGateB = new Promise<void>(resolve => { releaseFirstB = resolve })

        let resolveStartedA!: () => void
        let resolveStartedB!: () => void
        const startedA = new Promise<void>(resolve => { resolveStartedA = resolve })
        const startedB = new Promise<void>(resolve => { resolveStartedB = resolve })

        const callsByUri = new Map<string, number>()
        const ensureClosedStub = indexer.ensureClosedFileIndexedFromDisk as sinon.SinonStub
        ensureClosedStub.callsFake(async (uri: string) => {
            const count = (callsByUri.get(uri) ?? 0) + 1
            callsByUri.set(uri, count)
            if (uri === uriA) {
                if (count === 1) {
                    resolveStartedA()
                    await firstGateA
                    return { status: 'stale' }
                }
                storeClosedFixture(
                    uriA,
                    createCodeInfo({}, [createRawFunction('alphaCurrent', [0, 9, 0, 21], [0, 0, 2, 3])]),
                    currentTextA
                )
                return { status: 'ok' }
            }
            if (uri === uriB) {
                if (count === 1) {
                    resolveStartedB()
                    await firstGateB
                    return { status: 'stale' }
                }
                storeClosedFixture(
                    uriB,
                    createCodeInfo({}, [createRawFunction('betaCurrent', [0, 9, 0, 20], [0, 0, 2, 3])]),
                    currentTextB
                )
                return { status: 'ok' }
            }
            throw new Error(`Unexpected URI: ${uri}`)
        })

        const queryA = provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: uriA },
            selector: { kind: 'all' },
            view: 'physical',
            depth: 0
        }, documentManager)
        const queryB = provider.handleQuerySymbolsRequest({
            scope: { kind: 'file', uri: uriB },
            selector: { kind: 'all' },
            view: 'physical',
            depth: 0
        }, documentManager)

        await Promise.all([startedA, startedB])
        releaseFirstB()
        releaseFirstA()

        const [resA, resB] = await Promise.all([queryA, queryB])

        assert.strictEqual(callsByUri.get(uriA), 2)
        assert.strictEqual(callsByUri.get(uriB), 2)
        assertCleanAnalysis(resA)
        assert.deepStrictEqual(allSymbols(resA).map(s => s.name), ['alphaCurrent'])
        assert.deepStrictEqual(resA.files.map(f => f.revision), [{ uri: uriA, lifecycleState: 'closed', rawByteSha256: digestA }])
        assertCleanAnalysis(resB)
        assert.deepStrictEqual(allSymbols(resB).map(s => s.name), ['betaCurrent'])
        assert.deepStrictEqual(resB.files.map(f => f.revision), [{ uri: uriB, lifecycleState: 'closed', rawByteSha256: digestB }])
    })

    it('rejects non-.m file-scoped queries (.mlx and .mlapp) as not_indexed without disk indexing or polluting FileInfoIndex', async () => {
        const ensureClosedStub = indexer.ensureClosedFileIndexedFromDisk as sinon.SinonStub
        const ensureWsStub = workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub
        ensureClosedStub.resetHistory()
        ensureWsStub.resetHistory()

        for (const nonMUri of [
            'file:///repo/matlab/src/notebook.mlx',
            'file:///repo/matlab/src/appDesigner.mlapp'
        ]) {
            for (const view of ['physical', 'logical'] as const) {
                const res = await provider.handleQuerySymbolsRequest({
                    scope: { kind: 'file', uri: nonMUri },
                    selector: { kind: 'all' },
                    view,
                    depth: 1
                }, documentManager)
                assert.deepStrictEqual(res, {
                    outcome: 'unsupported',
                    scopeKind: 'file',
                    view,
                    code: 'not_indexed'
                })
                assert.strictEqual(fileInfoIndex.getEntry(nonMUri), undefined)
            }
        }

        assert.strictEqual(ensureClosedStub.callCount, 0)
        assert.strictEqual(ensureWsStub.callCount, 0)
    })

    it('cancels cooperatively with RequestCancelled before or during file and workspace queries', async () => {
        const ensureClosedStub = indexer.ensureClosedFileIndexedFromDisk as sinon.SinonStub
        const ensureWsStub = workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub
        ensureClosedStub.resetHistory()
        ensureWsStub.resetHistory()

        const preCancelled = { isCancellationRequested: true, onCancellationRequested: () => ({ dispose: () => {} }) }
        await assert.rejects(
            async () => {
                await provider.handleQuerySymbolsRequest({
                    scope: { kind: 'workspace' },
                    selector: { kind: 'all' },
                    view: 'logical',
                    depth: 0
                }, documentManager, { cancellationToken: preCancelled })
            },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        assert.strictEqual(ensureClosedStub.callCount, 0)
        assert.strictEqual(ensureWsStub.callCount, 0)

        // Mid-flight cancellation during closed-file indexing aborts before retrying or querying
        let fileCancelled = false
        const fileToken = {
            get isCancellationRequested () { return fileCancelled },
            onCancellationRequested: () => ({ dispose: () => {} })
        }
        ensureClosedStub.callsFake(async () => {
            fileCancelled = true
            return { status: 'stale' }
        })
        await assert.rejects(
            async () => {
                await provider.handleQuerySymbolsRequest({
                    scope: { kind: 'file', uri: COMPILE_URI },
                    selector: { kind: 'all' },
                    view: 'physical',
                    depth: 0
                }, documentManager, { cancellationToken: fileToken })
            },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        assert.strictEqual(ensureClosedStub.callCount, 1)

        // Mid-flight cancellation during workspace indexing aborts before catalog execution
        let wsCancelled = false
        const wsToken = {
            get isCancellationRequested () { return wsCancelled },
            onCancellationRequested: () => ({ dispose: () => {} })
        }
        ensureWsStub.callsFake(async () => {
            wsCancelled = true
            throw new WorkspaceIndexTimeoutError('timed out during cancel')
        })
        await assert.rejects(
            async () => {
                await provider.handleQuerySymbolsRequest({
                    scope: { kind: 'workspace' },
                    selector: { kind: 'all' },
                    view: 'logical',
                    depth: 0
                }, documentManager, { cancellationToken: wsToken })
            },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        assert.strictEqual(ensureWsStub.callCount, 1)

        // Active cancellation while blocked on a slow/unsettled workspace indexing wait aborts immediately
        const cts = new CancellationTokenSource()
        let rejectSlowIndex!: (err: Error) => void
        let markIndexStarted!: () => void
        const indexStarted = new Promise<void>(resolve => { markIndexStarted = resolve })
        const slowIndexPromise = new Promise<never>((_resolve, reject) => { rejectSlowIndex = reject })
        ensureWsStub.callsFake(() => {
            markIndexStarted()
            return slowIndexPromise
        })
        const pendingQuery = provider.handleQuerySymbolsRequest({
            scope: { kind: 'workspace' },
            selector: { kind: 'all' },
            view: 'logical',
            depth: 0
        }, documentManager, { cancellationToken: cts.token })
        await indexStarted
        assert.strictEqual(ensureWsStub.callCount, 2)
        cts.cancel()
        await assert.rejects(
            async () => { await pendingQuery },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        // Late rejection on the abandoned background indexing promise must not surface as unhandled
        rejectSlowIndex(new WorkspaceIndexTimeoutError('late timeout after cancel'))
        await new Promise<void>(resolve => setImmediate(resolve))
        cts.dispose()

        // Synchronous cancellation inside onCancellationRequested must not leak an unhandled rejection on cancelPromise
        let flipped = false
        const syncFlipToken = {
            get isCancellationRequested () { return flipped },
            onCancellationRequested (listener: () => void) {
                flipped = true
                listener()
                return { dispose: () => {} }
            }
        }
        await assert.rejects(
            async () => { await raceWithCancellation(new Promise(() => {}), syncFlipToken) },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
        )
        await new Promise<void>(resolve => setImmediate(resolve))
    })
})
