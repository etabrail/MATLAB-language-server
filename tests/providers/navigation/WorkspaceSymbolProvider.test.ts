// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    LSPErrorCodes,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import { createHierarchicalDocumentSymbols } from '../../../src/indexing/MatlabSymbolTree'
import { SourceIndex } from '../../../src/indexing/MatlabSourceRecovery'
import WorkspaceIndexer from '../../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import PathResolver from '../../../src/providers/navigation/PathResolver'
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

describe('WorkspaceSymbolProvider & MatlabSymbolTree (Wave 11)', () => {
    let fileInfoIndex: FileInfoIndex
    let matlabLifecycleManager: MatlabLifecycleManager
    let documentIndexer: DocumentIndexer
    let workspaceIndexer: WorkspaceIndexer
    let pathSynchronizer: PathSynchronizer
    let pathResolver: PathResolver
    let documentManager: TextDocuments<TextDocument>
    let provider: WorkspaceSymbolProvider
    let eligibleKeys: Set<string>

    const COMPILE_URI = 'file:///repo/matlab/src/+aa/+scenario/compile.m'
    const CODEC_URI = 'file:///repo/matlab/tests/+testutil/typedJsonCodec.m'
    const WIDGET_CLASS_URI = 'file:///repo/matlab/src/+pkg/@Widget/Widget.m'
    const WIDGET_HELPER_URI = 'file:///repo/matlab/src/+pkg/@Widget/helper.m'
    const WIDGET_UNPROTO_URI = 'file:///repo/matlab/src/+pkg/@Widget/unprototyped.m'
    const PKG_PRIVATE_URI = 'file:///repo/matlab/src/+pkg/private/secret.m'
    const CLASS_PRIVATE_URI = 'file:///repo/matlab/src/+pkg/@Widget/private/internalOp.m'

    function populateFixtureWorkspace (): void {
        // 1. +aa/+scenario/compile.m: primary compile (with nested inner) + file-local buildResult
        const compileCode = createCodeInfo(
            { package: 'aa.scenario' },
            [
                createRawFunction('compile', [0, 9, 0, 16], [0, 0, 10, 3], {
                    isPublic: true,
                    nestedScopes: [
                        createRawFunction('inner', [3, 13, 3, 18], [3, 4, 5, 7], { isPublic: false })
                    ]
                }),
                createRawFunction('buildResult', [12, 9, 12, 20], [12, 0, 16, 3], { isPublic: false })
            ]
        )
        fileInfoIndex.parseAndStoreCodeInfo(COMPILE_URI, compileCode)

        // 2. +testutil/typedJsonCodec.m: classdef with encode method + file-local encodeStruct outside classdef
        const codecCode = createCodeInfo(
            {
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
            }
        )
        fileInfoIndex.parseAndStoreCodeInfo(CODEC_URI, codecCode)

        // 3. +pkg/@Widget/Widget.m: classdef with property, event, get.Prop, converter pkg.Type, prototype helper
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
        const widgetCode = createCodeInfo(
            {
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
            }
        )
        fileInfoIndex.parseAndStoreCodeInfo(WIDGET_CLASS_URI, widgetCode, widgetSrc)

        // 4. +pkg/@Widget/helper.m: concrete sibling method + file-local localHelper
        const helperCode = createCodeInfo(
            {
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/matlab/src/+pkg/@Widget'
            },
            [
                createRawFunction('helper', [0, 15, 0, 21], [0, 0, 4, 3], { isPublic: true }),
                createRawFunction('localHelper', [6, 9, 6, 20], [6, 0, 8, 3], { isPublic: false })
            ]
        )
        fileInfoIndex.parseAndStoreCodeInfo(WIDGET_HELPER_URI, helperCode)

        // 5. +pkg/@Widget/unprototyped.m: unprototyped sibling method
        const unprotoCode = createCodeInfo(
            {
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/matlab/src/+pkg/@Widget'
            },
            [
                createRawFunction('unprototyped', [0, 15, 0, 27], [0, 0, 3, 3], { isPublic: true })
            ]
        )
        fileInfoIndex.parseAndStoreCodeInfo(WIDGET_UNPROTO_URI, unprotoCode)

        // 6. +pkg/private/secret.m and +pkg/@Widget/private/internalOp.m
        fileInfoIndex.parseAndStoreCodeInfo(
            PKG_PRIVATE_URI,
            createCodeInfo({ package: 'pkg' }, [
                createRawFunction('secret', [0, 9, 0, 15], [0, 0, 2, 3], { isPublic: false })
            ])
        )
        fileInfoIndex.parseAndStoreCodeInfo(
            CLASS_PRIVATE_URI,
            createCodeInfo({ package: 'pkg' }, [
                createRawFunction('internalOp', [0, 9, 0, 19], [0, 0, 2, 3], { isPublic: false })
            ])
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
        fileInfoIndex = new FileInfoIndex()
        eligibleKeys = new Set()
        populateFixtureWorkspace()

        matlabLifecycleManager = new MatlabLifecycleManager()
        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves(null)

        documentIndexer = {
            ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true)
        } as unknown as DocumentIndexer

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
            getState: sinon.stub().returns(wsState),
            getMutationEpoch: sinon.stub().returns(0),
            getWorkspaceFolderUris: sinon.stub().returns(['file:///repo'])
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
            workspaceIndexer,
            pathSynchronizer,
            pathResolver
        })
    })

    afterEach(() => {
        sinon.restore()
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
        // Must NOT emit synthetic properties/methods/events block pseudo-symbols
        assert.ok(!childNamesAndKinds.some(s => s.startsWith('properties:') || s.startsWith('methods:') || s.startsWith('events:')))
    })

    it('computes accurate qualifiedName for packages, file-local helpers, classdef members, @Class methods, and private/ folders', async () => {
        const res = await provider.handleWorkspaceSymbolsWithStatusRequest({ query: '' }, documentManager)
        assert.strictEqual(res.status, 'complete')
        assert.strictEqual(res.workspaceScope, 'closed_world_indexed_workspace')

        const byKey = new Map(res.symbols.map(s => [`${canonicalFileKey(s.uri)}#${s.namePath}`, s]))

        assert.strictEqual(byKey.get(`${canonicalFileKey(COMPILE_URI)}#compile`)?.qualifiedName, 'aa.scenario.compile')
        assert.strictEqual(byKey.get(`${canonicalFileKey(COMPILE_URI)}#compile/inner`)?.qualifiedName, 'aa.scenario.compile/inner')
        assert.strictEqual(byKey.get(`${canonicalFileKey(COMPILE_URI)}#buildResult`)?.qualifiedName, 'aa.scenario.compile/buildResult')

        // typedJsonCodec: classdef member vs file-local helper outside classdef
        assert.strictEqual(byKey.get(`${canonicalFileKey(CODEC_URI)}#typedJsonCodec`)?.qualifiedName, 'testutil.typedJsonCodec')
        assert.strictEqual(byKey.get(`${canonicalFileKey(CODEC_URI)}#typedJsonCodec/encode`)?.qualifiedName, 'testutil.typedJsonCodec.encode')
        assert.strictEqual(byKey.get(`${canonicalFileKey(CODEC_URI)}#encodeStruct`)?.qualifiedName, 'testutil.typedJsonCodec/encodeStruct')

        // @Widget classdef members, opaque dotted names, prototype linking, external concrete & unprototyped methods
        assert.strictEqual(byKey.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/get.Prop`)?.qualifiedName, 'pkg.Widget.get.Prop')
        assert.strictEqual(byKey.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/pkg.Type`)?.qualifiedName, 'pkg.Widget.pkg.Type')
        assert.strictEqual(byKey.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/Changed`)?.qualifiedName, 'pkg.Widget.Changed')
        const protoHelper = byKey.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/helper`)
        assert.strictEqual(protoHelper?.isPrototype, true)
        assert.strictEqual(protoHelper?.hasConcreteSibling, true)

        const concreteHelper = byKey.get(`${canonicalFileKey(WIDGET_HELPER_URI)}#helper`)
        assert.strictEqual(concreteHelper?.qualifiedName, 'pkg.Widget.helper')
        assert.strictEqual(concreteHelper?.isPrototype, false)
        assert.strictEqual(byKey.get(`${canonicalFileKey(WIDGET_HELPER_URI)}#localHelper`)?.qualifiedName, 'pkg.Widget.helper/localHelper')
        assert.strictEqual(byKey.get(`${canonicalFileKey(WIDGET_UNPROTO_URI)}#unprototyped`)?.qualifiedName, 'pkg.Widget.unprototyped')

        // private/ folders MUST omit qualifiedName and mark isPrivateFolder=true
        const pkgPrivate = byKey.get(`${canonicalFileKey(PKG_PRIVATE_URI)}#secret`)
        assert.strictEqual(pkgPrivate?.qualifiedName, undefined)
        assert.strictEqual(pkgPrivate?.isPrivateFolder, true)
        const classPrivate = byKey.get(`${canonicalFileKey(CLASS_PRIVATE_URI)}#internalOp`)
        assert.strictEqual(classPrivate?.qualifiedName, undefined)
        assert.strictEqual(classPrivate?.isPrivateFolder, true)
    })

    it('conservative filtering never drops valid matches for dotted, slash, mixed, overload, or opaque accessor queries', async () => {
        const queries = [
            { query: 'aa.scenario.compile', expectedUri: COMPILE_URI, expectedName: 'compile' },
            { query: 'aa.scenario.compile/buildResult', expectedUri: COMPILE_URI, expectedName: 'buildResult' },
            { query: 'testutil.typedJsonCodec.encode', expectedUri: CODEC_URI, expectedName: 'encode' },
            { query: 'testutil.typedJsonCodec/encodeStruct', expectedUri: CODEC_URI, expectedName: 'encodeStruct' },
            { query: 'pkg.Widget.get.Prop', expectedUri: WIDGET_CLASS_URI, expectedName: 'get.Prop' },
            { query: 'pkg.Widget.get.', expectedUri: WIDGET_CLASS_URI, expectedName: 'get.Prop' },
            { query: 'pkg.Widget.pkg.Type', expectedUri: WIDGET_CLASS_URI, expectedName: 'pkg.Type' },
            { query: 'Widget/unprototyped', expectedUri: WIDGET_UNPROTO_URI, expectedName: 'unprototyped' },
            { query: 'testutil.typedJsonCodec.code', expectedUri: CODEC_URI, expectedName: 'encode' },
            { query: 'compile[0]', expectedUri: COMPILE_URI, expectedName: 'compile' }
        ]

        for (const tc of queries) {
            const res = await provider.handleWorkspaceSymbolsWithStatusRequest({ query: tc.query }, documentManager)
            assert.strictEqual(res.status, 'complete')
            const found = res.symbols.some(
                s => canonicalFileKey(s.uri) === canonicalFileKey(tc.expectedUri) && s.name === tc.expectedName
            )
            assert.ok(found, `Expected query "${tc.query}" to retain ${tc.expectedName} in ${tc.expectedUri}`)
        }
    })

    it('standard workspace/symbol is strictly passive and never triggers MATLAB launch when disconnected', async () => {
        ;(matlabLifecycleManager.isMatlabConnected as sinon.SinonStub).returns(false)
        const getConnStub = matlabLifecycleManager.getMatlabConnection as sinon.SinonStub

        const stdSymbols = await provider.handleWorkspaceSymbolRequest({ query: 'compile' }, documentManager)
        assert.deepStrictEqual(stdSymbols, [])
        assert.strictEqual(getConnStub.called, false, 'workspace/symbol must never call getMatlabConnection')

        const statusRes = await provider.handleWorkspaceSymbolsWithStatusRequest({ query: 'compile' }, documentManager)
        assert.strictEqual(statusRes.status, 'unsupported')
        assert.strictEqual(getConnStub.called, false)
    })

    it('returns unsupported (custom) and [] (standard) when indexWorkspace is false', async () => {
        ;(ConfigurationManager.getConfiguration as sinon.SinonStub).resolves(createSettings({ indexWorkspace: false }))

        const stdSymbols = await provider.handleWorkspaceSymbolRequest({ query: 'compile' }, documentManager)
        assert.deepStrictEqual(stdSymbols, [])

        const statusRes = await provider.handleWorkspaceSymbolsWithStatusRequest({ query: 'compile' }, documentManager)
        assert.strictEqual(statusRes.status, 'unsupported')
    })

    it('returns partial when a dirty open document fails to parse', async () => {
        const dirtyUri = 'file:///repo/matlab/src/broken.m'
        const dirtyDoc = TextDocument.create(dirtyUri, 'matlab', 2, 'function broken(\n')
        fileInfoIndex.markFileFailed(dirtyUri, 'Syntax error in broken.m', { lifecycleState: 'open', version: 2 })
        eligibleKeys.add(canonicalFileKey(dirtyUri))
        documentManager = {
            all: () => [dirtyDoc],
            get: (uri: string) => (uri === dirtyUri ? dirtyDoc : undefined)
        } as unknown as TextDocuments<TextDocument>

        const res = await provider.handleWorkspaceSymbolsWithStatusRequest({ query: 'compile' }, documentManager)
        assert.strictEqual(res.status, 'partial')
        assert.ok(res.failedFiles.some(f => canonicalFileKey(f) === canonicalFileKey(dirtyUri)))
    })

    it('retries once on mid-query snapshot mutation and throws ContentModified if mutation persists', async () => {
        let mutationEpoch = 0
        ;(workspaceIndexer.getMutationEpoch as sinon.SinonStub).callsFake(() => {
            mutationEpoch += 1
            return mutationEpoch
        })

        await assert.rejects(
            async () => {
                await provider.handleWorkspaceSymbolsWithStatusRequest({ query: 'compile' }, documentManager)
            },
            (err: unknown) => {
                assert.ok(err instanceof ResponseError)
                assert.strictEqual(err.code, LSPErrorCodes.ContentModified)
                return true
            }
        )
        assert.strictEqual((workspaceIndexer.ensureWorkspaceIndexed as sinon.SinonStub).callCount, 2)
    })
})
