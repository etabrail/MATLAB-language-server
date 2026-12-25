// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import ClientConnection from '../../../src/ClientConnection'
import ClientCapabilitiesManager from '../../../src/lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, { ConnectionTiming } from '../../../src/lifecycle/ConfigurationManager'
import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import Indexer from '../../../src/indexing/Indexer'
import WorkspaceIndexer from '../../../src/indexing/WorkspaceIndexer'
import { ExternalClassMetadataProvider } from '../../../src/indexing/ClassHierarchyIndex'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../../src/notifications/NotificationService'
import DefinitionProvider from '../../../src/providers/navigation/DefinitionProvider'
import { createFileExternalTarget } from '../../../src/providers/navigation/ExternalTarget'
import { NavigationReadTracker } from '../../../src/indexing/MatlabNavigationSession'
import { buildDefinitionFromOutcome } from '../../../src/indexing/MatlabDefinitionResolver'
import PathResolver, { PathResolutionResult } from '../../../src/providers/navigation/PathResolver'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'

type RangeTuple = [startLine: number, startCharacter: number, endLine: number, endCharacter: number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

function createRawFunction (
    name: string,
    nameRange: RangeTuple,
    functionRange: RangeTuple,
    overrides: Partial<RawFunctionInfo> = {}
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
        nestedScopes: [],
        inputArgs: [],
        outputArgs: [],
        argumentsBlocks: [],
        ...overrides
    }
}

function createCodeInfo (overrides: Partial<CodeInfo> = {}): CodeInfo {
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
            functionScopes: []
        },
        ...overrides
    }
}

function makeTestHarness (options: {
    workspaceRoots?: string[]
    pathMap?: Record<string, string>
    builtins?: readonly string[]
    externalMetadata?: Record<string, any>
    envInfo?: RenameEnvironmentInfo | null
} = {}) {
    const fileInfoIndex = new FileInfoIndex()
    const matlabLifecycleManager = new MatlabLifecycleManager()
    sinon.stub(NotificationService, 'sendNotification')
    sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
    sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)

    const openDocs = new Map<string, TextDocument>()
    const documentManager = new TextDocuments(TextDocument)
    sinon.stub(documentManager, 'get').callsFake((uri: string) => {
        return openDocs.get(canonicalFileKey(uri))
    })
    sinon.stub(documentManager, 'all').callsFake(() => Array.from(openDocs.values()))

    const ensureWorkspaceIndexedStub = sinon.stub().rejects(new Error('ensureWorkspaceIndexed MUST NOT be called by DefinitionProvider'))
    const workspaceIndexer = {
        getWorkspaceFolderUris: () => options.workspaceRoots ?? [],
        awaitPendingMutations: sinon.stub().resolves(),
        indexClassFolderSiblings: sinon.stub().resolves(),
        ensureWorkspaceIndexed: ensureWorkspaceIndexedStub
    } as unknown as WorkspaceIndexer

    const documentIndexer = {
        ensureDocumentIndexIsUpdated: sinon.stub().resolves(true),
        ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true)
    } as unknown as DocumentIndexer

    const indexer = {
        indexFileFromDisk: sinon.stub().resolves({ status: 'ok' }),
        indexFile: sinon.stub().resolves(),
        indexFolders: sinon.stub().resolves({ status: 'complete', indexedFiles: [], failedFiles: [], skippedFiles: [], discoveredFileKeys: new Set(), discoveryErrors: [] })
    } as unknown as Indexer

    const pathSynchronizer = {
        ensurePathReady: sinon.stub().resolves(1),
        getPathEpoch: sinon.stub().returns(1)
    } as unknown as PathSynchronizer

    const pathMap = options.pathMap ?? {}
    const builtinSet = new Set(options.builtins ?? [])
    const checkBuiltinsStub = sinon.stub().callsFake(async (names: readonly string[]): Promise<ReadonlySet<string>> => {
        const matched = new Set<string>()
        for (const name of names) {
            if (builtinSet.has(name)) {
                matched.add(name)
            }
        }
        return matched
    })
    const pathResolver = {
        getCacheEpoch: () => 1,
        checkBuiltins: checkBuiltinsStub,
        resolvePath: sinon.stub().callsFake(async (expr: string): Promise<PathResolutionResult> => {
            const target = pathMap[expr]
            if (target == null) {
                return { status: 'not_found' }
            }
            const uri = toCanonicalFileUri(target)
            return {
                status: 'resolved',
                uri,
                canonicalKey: canonicalFileKey(uri),
                fsPath: target
            }
        })
    } as unknown as PathResolver

    const externalMetadataProvider: ExternalClassMetadataProvider = {
        getMetadata: async (className: string) => {
            const found = options.externalMetadata?.[className]
            if (found != null) {
                if (typeof found === 'object' && 'status' in found) {
                    return found
                }
                return { status: 'ok', metadata: found }
            }
            return { status: 'not_found', className }
        }
    }

    const envInfo = options.envInfo !== undefined
        ? options.envInfo
        : {
            namelengthmax: 63,
            keywords: new Set(['if', 'end', 'function']),
            matlabRelease: 'R2026b',
            isR2019bOrLater: true,
            isR2026aOrLater: true
        }
    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => envInfo,
        probeSymbolCollisions: async () => []
    }

    const provider = new DefinitionProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalMetadataProvider,
        renameEnvProvider
    })

    const registerFile = (fsPath: string, sourceText: string, codeInfo: CodeInfo, open: boolean = true): string => {
        const uri = toCanonicalFileUri(fsPath)
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, sourceText)
        if (open) {
            openDocs.set(canonicalFileKey(uri), TextDocument.create(uri, 'matlab', 1, sourceText))
        }
        return uri
    }

    return {
        fileInfoIndex,
        matlabLifecycleManager,
        documentManager,
        documentIndexer,
        workspaceIndexer,
        ensureWorkspaceIndexedStub,
        indexer,
        pathResolver,
        checkBuiltinsStub,
        provider,
        registerFile
    }
}

describe('DefinitionProvider (Wave 7)', () => {
    let tempDir: string

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-wave7-def-'))
    })

    afterEach(async () => {
        sinon.restore()
        await fs.rm(tempDir, { recursive: true, force: true })
    })

    it('resolves static method calls to the exact method range rather than line 0 classdef', async () => {
        const validatePath = path.join(tempDir, 'src', '+aa', '+internal', 'validate.m')
        const callerPath = path.join(tempDir, 'src', '+aa', 'caller.m')
        await fs.mkdir(path.dirname(validatePath), { recursive: true })
        await fs.writeFile(validatePath, 'classdef validate\nend\n')
        await fs.writeFile(callerPath, 'function caller()\nend\n')

        const validateSrc = [
            'classdef validate',
            '    methods (Static)',
            '        function finiteRealScalar(v)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const callerSrc = [
            'function caller(x)',
            '    aa.internal.validate.finiteRealScalar(x);',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(tempDir)],
            pathMap: {
                'aa.internal.validate.finiteRealScalar': validatePath,
                'aa.internal.validate': validatePath
            }
        })

        const validateUri = h.registerFile(validatePath, validateSrc, createCodeInfo({
            package: 'aa.internal',
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'validate', range: [0, 9, 0, 17] },
                    range: [0, 0, 5, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('finiteRealScalar', [2, 17, 2, 33], [2, 8, 3, 11], {
                            isStaticMethod: true,
                            inputArgs: ['v']
                        })
                    ]
                },
                functionScopes: []
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            package: 'aa',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                        inputArgs: ['x'],
                        functionOrUnboundReferences: [{
                            name: 'aa.internal.validate.finiteRealScalar',
                            range: [1, 4, 1, 41],
                            components: [
                                { name: 'aa', range: [1, 4, 1, 6] },
                                { name: 'internal', range: [1, 7, 1, 15] },
                                { name: 'validate', range: [1, 16, 1, 24] },
                                { name: 'finiteRealScalar', range: [1, 25, 1, 41] }
                            ]
                        }]
                    })
                ]
            }
        }))

        // Cursor on `finiteRealScalar` -> lands on method line 2 col 17 (NOT line 0!)
        const methodRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 28) },
            h.documentManager
        )
        assert.strictEqual(methodRes.status, 'resolved')
        assert.strictEqual(methodRes.locations.length, 1)
        assert.strictEqual(canonicalFileKey(methodRes.locations[0].uri), canonicalFileKey(validateUri))
        assert.strictEqual(methodRes.locations[0].range.start.line, 2)
        assert.strictEqual(methodRes.locations[0].range.start.character, 17)
        assert.strictEqual(h.ensureWorkspaceIndexedStub.called, false)

        // Cursor on `validate` -> lands on classdef line 0 col 9
        const classRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 18) },
            h.documentManager
        )
        assert.strictEqual(classRes.status, 'resolved')
        assert.strictEqual(classRes.locations[0].range.start.line, 0)
        assert.strictEqual(classRes.locations[0].range.start.character, 9)

        // Cursor on package segment `aa` -> unsupported package namespace segment
        const pkgRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 4) },
            h.documentManager
        )
        assert.strictEqual(pkgRes.status, 'unsupported')
        assert.match(pkgRes.reason ?? '', /Package namespace segment/)
    })

    it('resolves @Class supplementary methods, prefers concrete @Class/method.m over prototype, and resolves class usages to classdef', async () => {
        const classDir = path.join(tempDir, '@AtWidget')
        const classdefPath = path.join(classDir, 'AtWidget.m')
        const helperPath = path.join(classDir, 'helper.m')
        const callerPath = path.join(tempDir, 'useWidget.m')
        await fs.mkdir(classDir, { recursive: true })
        await fs.writeFile(classdefPath, 'classdef AtWidget\nend\n')
        await fs.writeFile(helperPath, 'function y = helper()\nend\n')
        await fs.writeFile(callerPath, 'function useWidget()\nend\n')

        const classdefSrc = [
            'classdef AtWidget',
            '    methods',
            '        function obj = AtWidget()',
            '        end',
            '    end',
            '    methods (Static)',
            '        y = helper()',
            '    end',
            'end'
        ].join('\n')
        const helperSrc = [
            'function y = helper()',
            '    y = 42;',
            'end'
        ].join('\n')
        const callerSrc = [
            'function useWidget()',
            '    w = AtWidget();',
            '    y = AtWidget.helper();',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(tempDir)],
            pathMap: {
                AtWidget: classdefPath
                // Notice: PathResolver returns not_found for 'AtWidget.helper', matching real MATLAB!
            }
        })

        const classdefUri = h.registerFile(classdefPath, classdefSrc, createCodeInfo({
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'AtWidget', range: [0, 9, 0, 17] },
                    range: [0, 0, 8, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [
                        { name: 'methods', range: [1, 4, 4, 7] },
                        { name: 'methods (Static)', range: [5, 4, 7, 7] }
                    ],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('AtWidget', [2, 23, 2, 31], [2, 8, 3, 11], {
                            isConstructor: true,
                            outputArgs: ['obj']
                        }),
                        createRawFunction('helper', [6, 12, 6, 18], [6, 8, 6, 20], {
                            isPrototype: true,
                            isStaticMethod: true
                        })
                    ]
                },
                functionScopes: []
            }
        }))

        const helperUri = h.registerFile(helperPath, helperSrc, createCodeInfo({
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('helper', [0, 13, 0, 19], [0, 0, 2, 3], {
                        isStaticMethod: true,
                        outputArgs: ['y']
                    })
                ]
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('useWidget', [0, 9, 0, 18], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [
                            {
                                name: 'AtWidget',
                                range: [1, 8, 1, 16],
                                components: [{ name: 'AtWidget', range: [1, 8, 1, 16] }]
                            },
                            {
                                name: 'AtWidget.helper',
                                range: [2, 8, 2, 23],
                                components: [
                                    { name: 'AtWidget', range: [2, 8, 2, 16] },
                                    { name: 'helper', range: [2, 17, 2, 23] }
                                ]
                            }
                        ]
                    })
                ]
            }
        }))

        // 1. `AtWidget.helper()` -> resolves to concrete `@AtWidget/helper.m`, NOT prototype!
        const helperCallRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(2, 18) },
            h.documentManager
        )
        assert.strictEqual(helperCallRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(helperCallRes.locations[0].uri), canonicalFileKey(helperUri))
        assert.strictEqual(helperCallRes.locations[0].range.start.line, 0)
        assert.strictEqual(helperCallRes.locations[0].range.start.character, 13)

        // 2. Cursor on prototype `helper` inside `AtWidget.m` -> jumps to concrete `@AtWidget/helper.m`!
        const protoRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: classdefUri }, position: Position.create(6, 14) },
            h.documentManager
        )
        assert.strictEqual(protoRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(protoRes.locations[0].uri), canonicalFileKey(helperUri))

        // 3. Constructor call `w = AtWidget()` -> resolves to `classdef AtWidget` (per Q5)
        const ctorCallRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 10) },
            h.documentManager
        )
        assert.strictEqual(ctorCallRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(ctorCallRes.locations[0].uri), canonicalFileKey(classdefUri))
        assert.strictEqual(ctorCallRes.locations[0].range.start.line, 0)

        // 4. Cursor directly on constructor declaration `function obj = AtWidget()` -> stays on constructor
        const ctorDeclRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: classdefUri }, position: Position.create(2, 25) },
            h.documentManager
        )
        assert.strictEqual(ctorDeclRes.status, 'resolved')
        assert.strictEqual(ctorDeclRes.locations[0].range.start.line, 2)
        assert.strictEqual(ctorDeclRes.locations[0].range.start.character, 23)
    })

    it('resolves exact & wildcard imports, cursor on import lines, and detects wildcard ambiguity', async () => {
        const fnAPath = path.join(tempDir, '+pkgA', 'compute.m')
        const fnBPath = path.join(tempDir, '+pkgB', 'compute.m')
        const callerPath = path.join(tempDir, 'runImports.m')
        await fs.mkdir(path.dirname(fnAPath), { recursive: true })
        await fs.mkdir(path.dirname(fnBPath), { recursive: true })
        await fs.writeFile(fnAPath, 'function compute()\nend\n')
        await fs.writeFile(fnBPath, 'function compute()\nend\n')
        await fs.writeFile(callerPath, 'function runImports()\nend\n')

        const fnSrc = 'function compute()\nend\n'
        const callerSrc = [
            'function runImports()',
            '    import pkgA.compute',
            '    compute();',
            'end',
            'function ambiguousCase()',
            '    import pkgA.*',
            '    import pkgB.*',
            '    compute();',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(tempDir)],
            pathMap: {
                'pkgA.compute': fnAPath,
                'pkgB.compute': fnBPath
            }
        })

        const fnAUri = h.registerFile(fnAPath, fnSrc, createCodeInfo({
            package: 'pkgA',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('compute', [0, 9, 0, 16], [0, 0, 1, 3])]
            }
        }), false)

        h.registerFile(fnBPath, fnSrc, createCodeInfo({
            package: 'pkgB',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('compute', [0, 9, 0, 16], [0, 0, 1, 3])]
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('runImports', [0, 9, 0, 19], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [
                            { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                            { name: 'compute', range: [2, 4, 2, 11], components: [{ name: 'compute', range: [2, 4, 2, 11] }] }
                        ]
                    }),
                    createRawFunction('ambiguousCase', [4, 9, 4, 22], [4, 0, 8, 3], {
                        isPublic: false,
                        functionOrUnboundReferences: [
                            { name: 'import', range: [5, 4, 5, 10], components: [{ name: 'import', range: [5, 4, 5, 10] }] },
                            { name: 'import', range: [6, 4, 6, 10], components: [{ name: 'import', range: [6, 4, 6, 10] }] },
                            { name: 'compute', range: [7, 4, 7, 11], components: [{ name: 'compute', range: [7, 4, 7, 11] }] }
                        ]
                    })
                ]
            }
        }))

        // 1. Bare call `compute()` under `import pkgA.compute` -> resolves to `+pkgA/compute.m`
        const importedCallRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(2, 6) },
            h.documentManager
        )
        assert.strictEqual(importedCallRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(importedCallRes.locations[0].uri), canonicalFileKey(fnAUri))

        // 2. Cursor directly on `compute` in `import pkgA.compute` -> resolves to `+pkgA/compute.m`
        const importLineRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 18) },
            h.documentManager
        )
        assert.strictEqual(importLineRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(importLineRes.locations[0].uri), canonicalFileKey(fnAUri))

        // 3. Conflicting `import pkgA.*; import pkgB.*; compute()` -> ambiguous!
        const ambRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(7, 6) },
            h.documentManager
        )
        assert.strictEqual(ambRes.status, 'ambiguous')
        assert.strictEqual(ambRes.locations.length, 0)
        assert.deepStrictEqual(ambRes.ambiguityCodes, ['wildcard_import'])
        assert.deepStrictEqual(ambRes.candidates?.map(({ kind, label }) => ({ kind, label })), [
            { kind: 'local', label: 'pkgA.compute' },
            { kind: 'local', label: 'pkgB.compute' }
        ])
    })

    it('resolves typed receivers (arguments block, typed property, single-assignment constructor), inherited members, obj.method@Super(), and fails closed on untyped/reassigned receivers', async () => {
        const basePath = path.join(tempDir, 'Base.m')
        const subPath = path.join(tempDir, 'Sub.m')
        const holderPath = path.join(tempDir, 'Holder.m')
        const usePath = path.join(tempDir, 'useTyped.m')
        await fs.writeFile(basePath, 'classdef Base\nend\n')
        await fs.writeFile(subPath, 'classdef Sub < Base\nend\n')
        await fs.writeFile(holderPath, 'classdef Holder\nend\n')
        await fs.writeFile(usePath, 'function useTyped()\nend\n')

        const baseSrc = [
            'classdef Base',
            '    events',
            '        Changed',
            '    end',
            '    methods',
            '        function step(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const subSrc = [
            'classdef Sub < Base',
            '    methods',
            '        function step(obj)',
            '            obj.step@Base();',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const holderSrc = [
            'classdef Holder',
            '    properties',
            '        child (1,1) Sub',
            '    end',
            'end'
        ].join('\n')
        const useSrc = [
            'function useTyped(h, u)',
            '    arguments',
            '        h (1,1) Holder',
            '        u',
            '    end',
            '    h.child.step();',
            '    s = Sub();',
            '    s.Changed;',
            '    r = Sub();',
            '    r = Base();',
            '    r.step();',
            '    u.step();',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(tempDir)],
            pathMap: {
                Base: basePath,
                Sub: subPath,
                Holder: holderPath
            }
        })

        const baseUri = h.registerFile(basePath, baseSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Base', range: [0, 9, 0, 13] },
                    range: [0, 0, 8, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [4, 4, 7, 7] }],
                    eventsBlocks: [{ name: 'events', range: [1, 4, 3, 7] }],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('step', [5, 17, 5, 21], [5, 8, 6, 11], { inputArgs: ['obj'] })
                    ]
                },
                functionScopes: []
            }
        }), false)

        const subUri = h.registerFile(subPath, subSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Sub', range: [0, 9, 0, 12] },
                    range: [0, 0, 6, 3],
                    isPublic: true,
                    baseClasses: [{ name: 'Base', range: [0, 15, 0, 19] }],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('step', [2, 17, 2, 21], [2, 8, 4, 11], { inputArgs: ['obj'] })
                    ]
                },
                functionScopes: []
            }
        }))

        h.registerFile(holderPath, holderSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Holder', range: [0, 9, 0, 15] },
                    range: [0, 0, 4, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    properties: [{ name: 'child', range: [2, 8, 2, 13], isPublic: true }],
                    enumerations: [],
                    nestedScopes: []
                },
                functionScopes: []
            }
        }), false)

        const useUri = h.registerFile(usePath, useSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('useTyped', [0, 9, 0, 17], [0, 0, 12, 3], {
                        inputArgs: ['h', 'u'],
                        argumentsBlocks: [{ range: [1, 4, 4, 7] }],
                        variableDefinitions: [
                            { name: 'h', range: [0, 18, 0, 19], components: [{ name: 'h', range: [0, 18, 0, 19] }] },
                            { name: 'u', range: [0, 21, 0, 22], components: [{ name: 'u', range: [0, 21, 0, 22] }] },
                            { name: 's', range: [6, 4, 6, 5], components: [{ name: 's', range: [6, 4, 6, 5] }] },
                            { name: 'r', range: [8, 4, 8, 5], components: [{ name: 'r', range: [8, 4, 8, 5] }] },
                            { name: 'r', range: [9, 4, 9, 5], components: [{ name: 'r', range: [9, 4, 9, 5] }] }
                        ],
                        variableReferences: [
                            {
                                name: 'h.child.step',
                                range: [5, 4, 5, 16],
                                components: [
                                    { name: 'h', range: [5, 4, 5, 5] },
                                    { name: 'child', range: [5, 6, 5, 11] },
                                    { name: 'step', range: [5, 12, 5, 16] }
                                ]
                            },
                            {
                                name: 's.Changed',
                                range: [7, 4, 7, 13],
                                components: [
                                    { name: 's', range: [7, 4, 7, 5] },
                                    { name: 'Changed', range: [7, 6, 7, 13] }
                                ]
                            },
                            {
                                name: 'r.step',
                                range: [10, 4, 10, 10],
                                components: [
                                    { name: 'r', range: [10, 4, 10, 5] },
                                    { name: 'step', range: [10, 6, 10, 10] }
                                ]
                            },
                            {
                                name: 'u.step',
                                range: [11, 4, 11, 10],
                                components: [
                                    { name: 'u', range: [11, 4, 11, 5] },
                                    { name: 'step', range: [11, 6, 11, 10] }
                                ]
                            }
                        ]
                    })
                ]
            }
        }))

        // 1. Chained arguments type + typed property: `h.child.step()` -> `Sub/step`
        const chainedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: useUri }, position: Position.create(5, 13) },
            h.documentManager
        )
        assert.strictEqual(chainedRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(chainedRes.locations[0].uri), canonicalFileKey(subUri))
        assert.strictEqual(chainedRes.locations[0].range.start.line, 2)

        // 2. Single-assignment constructor + inherited event: `s = Sub(); s.Changed` -> `Base/Changed`
        const inheritedEventRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: useUri }, position: Position.create(7, 8) },
            h.documentManager
        )
        assert.strictEqual(inheritedEventRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(inheritedEventRes.locations[0].uri), canonicalFileKey(baseUri))
        assert.strictEqual(inheritedEventRes.locations[0].range.start.line, 2)

        // 3. Reassigned local variable `r`: fails closed as `unsupported`
        const reassignedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: useUri }, position: Position.create(10, 7) },
            h.documentManager
        )
        assert.strictEqual(reassignedRes.status, 'unsupported')

        // 4. Untyped parameter `u`: fails closed as `unsupported`
        const untypedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: useUri }, position: Position.create(11, 7) },
            h.documentManager
        )
        assert.strictEqual(untypedRes.status, 'unsupported')

        // 5. Explicit superclass call `obj.step@Base()` inside `Sub.m`:
        //    cursor on `step` -> `Base/step`; cursor on `Base` -> `classdef Base`
        const superMethodRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: subUri }, position: Position.create(3, 17) },
            h.documentManager
        )
        assert.strictEqual(superMethodRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(superMethodRes.locations[0].uri), canonicalFileKey(baseUri))
        assert.strictEqual(superMethodRes.locations[0].range.start.line, 5)

        const superClassRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: subUri }, position: Position.create(3, 22) },
            h.documentManager
        )
        assert.strictEqual(superClassRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(superClassRes.locations[0].uri), canonicalFileKey(baseUri))
        assert.strictEqual(superClassRes.locations[0].range.start.line, 0)
    })

    it('resolves folder-local private/ helpers, meta-class ?Cls references, and external MATLAB superclass methods', async () => {
        const wsDir = path.join(tempDir, 'ws')
        const extDir = path.join(tempDir, 'ext_toolbox')
        const callerPath = path.join(wsDir, '+aa', 'caller.m')
        const privPath = path.join(wsDir, '+aa', 'private', 'secretHelper.m')
        const testPath = path.join(wsDir, 'TestSample.m')
        const friendPath = path.join(wsDir, 'FriendClass.m')
        const extVerifiablePath = path.join(extDir, 'Verifiable.m')

        await fs.mkdir(path.dirname(privPath), { recursive: true })
        await fs.mkdir(extDir, { recursive: true })
        await fs.writeFile(callerPath, 'function caller()\n    secretHelper();\nend\n')
        await fs.writeFile(privPath, 'function secretHelper()\nend\n')
        await fs.writeFile(testPath, 'classdef TestSample < matlab.unittest.TestCase\nend\n')
        await fs.writeFile(friendPath, 'classdef FriendClass\nend\n')
        await fs.writeFile(extVerifiablePath, 'classdef Verifiable\nend\n')

        const callerSrc = 'function caller()\n    secretHelper();\n    m = ?FriendClass;\nend\n'
        const privSrc = 'function secretHelper()\nend\n'
        const friendSrc = 'classdef FriendClass\nend\n'
        const testSrc = [
            'classdef TestSample < matlab.unittest.TestCase',
            '    methods (Test)',
            '        function checkIt(testCase)',
            '            testCase.verifyEqual(1, 1);',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(wsDir)],
            pathMap: {
                FriendClass: friendPath,
                'matlab.unittest.qualifications.Verifiable': extVerifiablePath
            },
            externalMetadata: {
                'matlab.unittest.TestCase': {
                    name: 'matlab.unittest.TestCase',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['matlab.unittest.qualifications.Verifiable'],
                    transitiveSuperclasses: ['matlab.unittest.qualifications.Verifiable'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [{
                        name: 'verifyEqual',
                        definingClass: 'matlab.unittest.qualifications.Verifiable',
                        isAbstract: false,
                        isSealed: false,
                        isStatic: false,
                        access: 'public'
                    }],
                    properties: []
                }
            }
        })

        const privUri = h.registerFile(privPath, privSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('secretHelper', [0, 9, 0, 21], [0, 0, 1, 3])]
            }
        }), false)

        const friendUri = h.registerFile(friendPath, friendSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'FriendClass', range: [0, 9, 0, 20] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: []
                },
                functionScopes: []
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            package: 'aa',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('caller', [0, 9, 0, 15], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [{
                            name: 'secretHelper',
                            range: [1, 4, 1, 16],
                            components: [{ name: 'secretHelper', range: [1, 4, 1, 16] }]
                        }]
                    })
                ]
            }
        }))

        const testUri = h.registerFile(testPath, testSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'TestSample', range: [0, 9, 0, 19] },
                    range: [0, 0, 6, 3],
                    isPublic: true,
                    baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 22, 0, 46] }],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods (Test)', range: [1, 4, 5, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('checkIt', [2, 17, 2, 24], [2, 8, 4, 11], {
                            inputArgs: ['testCase'],
                            variableReferences: [{
                                name: 'testCase.verifyEqual',
                                range: [3, 12, 3, 32],
                                components: [
                                    { name: 'testCase', range: [3, 12, 3, 20] },
                                    { name: 'verifyEqual', range: [3, 21, 3, 32] }
                                ]
                            }]
                        })
                    ]
                },
                functionScopes: []
            }
        }))

        // 1. `+aa/private/secretHelper.m` resolves via Step 6 private/ lookup
        const privRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 8) },
            h.documentManager
        )
        assert.strictEqual(privRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(privRes.locations[0].uri), canonicalFileKey(privUri))

        // 2. Meta-class `?FriendClass` resolves to `FriendClass.m`
        const metaRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(2, 12) },
            h.documentManager
        )
        assert.strictEqual(metaRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(metaRes.locations[0].uri), canonicalFileKey(friendUri))

        // 3. `testCase.verifyEqual` -> external MATLAB superclass method
        const extMethodRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: testUri }, position: Position.create(3, 25) },
            h.documentManager
        )
        assert.strictEqual(extMethodRes.status, 'external')
        assert.strictEqual(extMethodRes.externalTarget?.qualifiedName, 'matlab.unittest.qualifications.Verifiable.verifyEqual')
        assert.strictEqual(extMethodRes.externalTarget?.kind, 'method')

        // 4. `classdef TestSample < matlab.unittest.TestCase` -> external MATLAB superclass
        const extBaseRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: testUri }, position: Position.create(0, 40) },
            h.documentManager
        )
        assert.strictEqual(extBaseRes.status, 'external')
        assert.strictEqual(extBaseRes.externalTarget?.qualifiedName, 'matlab.unittest.TestCase')
        assert.strictEqual(extBaseRes.externalTarget?.kind, 'class')
    })

    it('throws ResponseError on MVM unavailable for matlab/definitionWithStatus while keeping graceful [] for standard textDocument/definition', async () => {
        const filePath = path.join(tempDir, 'foo.m')
        const h = makeTestHarness({ workspaceRoots: [toCanonicalFileUri(tempDir)] })
        const uri = h.registerFile(filePath, 'function foo()\nend\n', createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
            }
        }))

        ;(h.matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves(null)

        const stdRes = await h.provider.handleDefinitionRequest(
            { textDocument: { uri }, position: Position.create(0, 10) },
            h.documentManager
        )
        assert.deepStrictEqual(stdRes, [])

        await assert.rejects(
            async () => {
                await h.provider.resolveDefinitionStatusForDocument(
                    { textDocument: { uri }, position: Position.create(0, 10) },
                    h.documentManager
                )
            },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed
        )

        ;(h.matlabLifecycleManager.getMatlabConnection as sinon.SinonStub).resolves({} as MatlabConnection)
        await assert.rejects(
            async () => {
                await h.provider.resolveDefinitionStatusForDocument(
                    { textDocument: { uri: toCanonicalFileUri(path.join(tempDir, 'unopened.m')) }, position: Position.create(0, 0) },
                    h.documentManager
                )
            },
            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
        )
    })

    it('resolves Constant properties, enum members, named function handles, plain scripts, function-syntax method calls, and fails closed on eval-tainted scopes', async () => {
        const enumPath = path.join(tempDir, '+cfg', 'Color.m')
        const constPath = path.join(tempDir, '+cfg', 'Limits.m')
        const scriptPath = path.join(tempDir, 'startup.m')
        const callerPath = path.join(tempDir, 'useMisc.m')
        await fs.mkdir(path.dirname(enumPath), { recursive: true })
        await fs.writeFile(enumPath, 'classdef Color\nend\n')
        await fs.writeFile(constPath, 'classdef Limits\nend\n')
        await fs.writeFile(scriptPath, 'x = 1;\n')
        await fs.writeFile(callerPath, 'function useMisc()\nend\n')

        const enumSrc = [
            'classdef Color',
            '    enumeration',
            '        Red, Green',
            '    end',
            'end'
        ].join('\n')
        const constSrc = [
            'classdef Limits',
            '    properties (Constant)',
            '        MaxCount = 10',
            '    end',
            '    methods',
            '        function check(obj)',
            '        end',
            '    end',
            '    methods (Static)',
            '        function ok()',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const scriptSrc = 'x = 1;\n'
        const callerSrc = [
            'function useMisc()',
            '    c = cfg.Color.Red;',
            '    n = cfg.Limits.MaxCount;',
            '    f = @cfg.Limits.ok;',
            '    lim = cfg.Limits();',
            '    check(lim);',
            '    startup;',
            'end',
            'function tainted()',
            '    lim = cfg.Limits();',
            '    eval("lim = 1;");',
            '    lim.check();',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(tempDir)],
            pathMap: {
                'cfg.Color': enumPath,
                'cfg.Limits': constPath,
                startup: scriptPath
            }
        })

        const enumUri = h.registerFile(enumPath, enumSrc, createCodeInfo({
            package: 'cfg',
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Color', range: [0, 9, 0, 14] },
                    range: [0, 0, 4, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [{ name: 'enumeration', range: [1, 4, 3, 7] }],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [
                        { name: 'Red', range: [2, 8, 2, 11], isPublic: true },
                        { name: 'Green', range: [2, 13, 2, 18], isPublic: true }
                    ],
                    nestedScopes: []
                },
                functionScopes: []
            }
        }), false)

        const constUri = h.registerFile(constPath, constSrc, createCodeInfo({
            package: 'cfg',
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Limits', range: [0, 9, 0, 15] },
                    range: [0, 0, 12, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties (Constant)', range: [1, 4, 3, 7] }],
                    enumerationsBlocks: [],
                    methodsBlocks: [
                        { name: 'methods', range: [4, 4, 7, 7] },
                        { name: 'methods (Static)', range: [8, 4, 11, 7] }
                    ],
                    eventsBlocks: [],
                    properties: [{ name: 'MaxCount', range: [2, 8, 2, 16], isPublic: true }],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('check', [5, 17, 5, 22], [5, 8, 6, 11], { inputArgs: ['obj'] }),
                        createRawFunction('ok', [9, 17, 9, 19], [9, 8, 10, 11], { isStaticMethod: true })
                    ]
                },
                functionScopes: []
            }
        }), false)

        const scriptUri = h.registerFile(scriptPath, scriptSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [{ name: 'x', range: [0, 0, 0, 1], components: [{ name: 'x', range: [0, 0, 0, 1] }] }],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: []
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('useMisc', [0, 9, 0, 16], [0, 0, 7, 3], {
                        variableDefinitions: [
                            { name: 'lim', range: [4, 4, 4, 7], components: [{ name: 'lim', range: [4, 4, 4, 7] }] }
                        ],
                        functionOrUnboundReferences: [
                            {
                                name: 'cfg.Color.Red',
                                range: [1, 8, 1, 21],
                                components: [
                                    { name: 'cfg', range: [1, 8, 1, 11] },
                                    { name: 'Color', range: [1, 12, 1, 17] },
                                    { name: 'Red', range: [1, 18, 1, 21] }
                                ]
                            },
                            {
                                name: 'cfg.Limits.MaxCount',
                                range: [2, 8, 2, 27],
                                components: [
                                    { name: 'cfg', range: [2, 8, 2, 11] },
                                    { name: 'Limits', range: [2, 12, 2, 18] },
                                    { name: 'MaxCount', range: [2, 19, 2, 27] }
                                ]
                            },
                            {
                                name: 'cfg.Limits',
                                range: [3, 9, 3, 19],
                                components: [
                                    { name: 'cfg', range: [3, 9, 3, 12] },
                                    { name: 'Limits', range: [3, 13, 3, 19] }
                                ]
                            },
                            {
                                name: 'check',
                                range: [5, 4, 5, 9],
                                components: [{ name: 'check', range: [5, 4, 5, 9] }],
                                firstArgIdName: 'lim'
                            },
                            {
                                name: 'startup',
                                range: [6, 4, 6, 11],
                                components: [{ name: 'startup', range: [6, 4, 6, 11] }]
                            }
                        ]
                    }),
                    createRawFunction('tainted', [8, 9, 8, 16], [8, 0, 12, 3], {
                        isPublic: false,
                        variableDefinitions: [
                            { name: 'lim', range: [9, 4, 9, 7], components: [{ name: 'lim', range: [9, 4, 9, 7] }] }
                        ],
                        variableReferences: [
                            {
                                name: 'lim.check',
                                range: [11, 4, 11, 13],
                                components: [
                                    { name: 'lim', range: [11, 4, 11, 7] },
                                    { name: 'check', range: [11, 8, 11, 13] }
                                ]
                            }
                        ],
                        functionOrUnboundReferences: [
                            { name: 'eval', range: [10, 4, 10, 8], components: [{ name: 'eval', range: [10, 4, 10, 8] }] }
                        ]
                    })
                ]
            }
        }))

        // 1. Enum member `cfg.Color.Red`
        const enumRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(1, 19) },
            h.documentManager
        )
        assert.strictEqual(enumRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(enumRes.locations[0].uri), canonicalFileKey(enumUri))
        assert.strictEqual(enumRes.locations[0].range.start.line, 2)

        // 2. Constant property `cfg.Limits.MaxCount`
        const constRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(2, 22) },
            h.documentManager
        )
        assert.strictEqual(constRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(constRes.locations[0].uri), canonicalFileKey(constUri))
        assert.strictEqual(constRes.locations[0].range.start.line, 2)

        // 3. Named function handle `@cfg.Limits.ok` (trailing `.ok` recovered by recoverDottedChainAt!)
        const handleRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(3, 21) },
            h.documentManager
        )
        assert.strictEqual(handleRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(handleRes.locations[0].uri), canonicalFileKey(constUri))
        assert.strictEqual(handleRes.locations[0].range.start.line, 9)

        // 4. Function-syntax method call `check(lim)` with single-assignment constructor receiver
        const fnSyntaxRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(5, 6) },
            h.documentManager
        )
        assert.strictEqual(fnSyntaxRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(fnSyntaxRes.locations[0].uri), canonicalFileKey(constUri))
        assert.strictEqual(fnSyntaxRes.locations[0].range.start.line, 5)

        // 5. Symbol-less plain script `startup`
        const scriptRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(6, 7) },
            h.documentManager
        )
        assert.strictEqual(scriptRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(scriptRes.locations[0].uri), canonicalFileKey(scriptUri))
        assert.strictEqual(scriptRes.locations[0].range.start.line, 0)

        // 6. `eval`-tainted scope fails closed (`unsupported`) on `lim.check()`
        const taintedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(11, 10) },
            h.documentManager
        )
        assert.strictEqual(taintedRes.status, 'unsupported')
    })

    it('enforces per-frame lexical precedence (direct nested beats outer exact import), wildcard-only probes, and release-unknown fail-closed', async () => {
        const pkgAFooPath = path.join(tempDir, '+pkgA', 'foo.m')
        const pathFooPath = path.join(tempDir, 'foo.m')
        const privFooPath = path.join(tempDir, 'sub', 'private', 'foo.m')
        const nestedFilePath = path.join(tempDir, 'nestedPrec.m')
        const wcPrePath = path.join(tempDir, 'wcPre.m')
        const wcPrivPath = path.join(tempDir, 'sub', 'wcPriv.m')

        await fs.mkdir(path.dirname(pkgAFooPath), { recursive: true })
        await fs.mkdir(path.dirname(privFooPath), { recursive: true })
        await fs.writeFile(pkgAFooPath, 'function foo()\nend\n')
        await fs.writeFile(pathFooPath, 'function foo()\nend\n')
        await fs.writeFile(privFooPath, 'function foo()\nend\n')

        const nestedSrc = [
            'function outer()',
            '    import pkgA.foo',
            '    function checkInner()',
            '        foo();',
            '        function foo()',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const wcPreSrc = [
            'function wcPre()',
            '    import emptyPkg.*',
            '    foo();',
            'end',
            'function foo()',
            'end'
        ].join('\n')

        const wcPrivSrc = [
            'function wcPriv()',
            '    import emptyPkg.*',
            '    foo();',
            'end'
        ].join('\n')

        const makePrecedenceHarness = (envInfo: RenameEnvironmentInfo | null) => {
            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(tempDir)],
                pathMap: {
                    'pkgA.foo': pkgAFooPath,
                    foo: pathFooPath
                },
                envInfo
            })
            h.registerFile(pkgAFooPath, 'function foo()\nend\n', createCodeInfo({
                package: 'pkgA',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }), false)
            h.registerFile(pathFooPath, 'function foo()\nend\n', createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }), false)
            h.registerFile(privFooPath, 'function foo()\nend\n', createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }), false)
            const nestedUri = h.registerFile(nestedFilePath, nestedSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('outer', [0, 9, 0, 14], [0, 0, 7, 3], {
                            functionOrUnboundReferences: [{
                                name: 'import',
                                range: [1, 4, 1, 10],
                                components: [{ name: 'import', range: [1, 4, 1, 10] }]
                            }],
                            nestedScopes: [
                                createRawFunction('checkInner', [2, 13, 2, 23], [2, 4, 6, 7], {
                                    functionOrUnboundReferences: [{
                                        name: 'foo',
                                        range: [3, 8, 3, 11],
                                        components: [{ name: 'foo', range: [3, 8, 3, 11] }]
                                    }],
                                    nestedScopes: [
                                        createRawFunction('foo', [4, 17, 4, 20], [4, 8, 5, 11])
                                    ]
                                })
                            ]
                        })
                    ]
                }
            }))
            const wcPreUri = h.registerFile(wcPrePath, wcPreSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('wcPre', [0, 9, 0, 14], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [
                                {
                                    name: 'import',
                                    range: [1, 4, 1, 10],
                                    components: [{ name: 'import', range: [1, 4, 1, 10] }]
                                },
                                {
                                    name: 'foo',
                                    range: [2, 4, 2, 7],
                                    components: [{ name: 'foo', range: [2, 4, 2, 7] }]
                                }
                            ]
                        }),
                        createRawFunction('foo', [4, 9, 4, 12], [4, 0, 5, 3], { isPublic: false })
                    ]
                }
            }))
            const wcPrivUri = h.registerFile(wcPrivPath, wcPrivSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('wcPriv', [0, 9, 0, 15], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [
                                {
                                    name: 'import',
                                    range: [1, 4, 1, 10],
                                    components: [{ name: 'import', range: [1, 4, 1, 10] }]
                                },
                                {
                                    name: 'foo',
                                    range: [2, 4, 2, 7],
                                    components: [{ name: 'foo', range: [2, 4, 2, 7] }]
                                }
                            ]
                        })
                    ]
                }
            }))
            return { h, nestedUri, wcPreUri, wcPrivUri }
        }

        // 1. Finding #2: On R2019b+, direct nested `foo` beats outer inherited `import pkgA.foo`
        const r2019b = makePrecedenceHarness({
            namelengthmax: 63,
            release: 'R2026b',
            isR2019bOrLater: true,
            isCaseInsensitiveFs: true,
            loadedSimulinkModels: new Set()
        })
        const nestedRes = await r2019b.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2019b.nestedUri }, position: Position.create(3, 9) },
            r2019b.h.documentManager
        )
        assert.strictEqual(nestedRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(nestedRes.locations[0].uri), canonicalFileKey(r2019b.nestedUri))
        assert.strictEqual(nestedRes.locations[0].range.start.line, 4)

        // 2. Finding #3 (R2019b+): wildcard miss does NOT resolve path `foo.m` before `sub/private/foo.m`
        const privRes = await r2019b.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2019b.wcPrivUri }, position: Position.create(2, 5) },
            r2019b.h.documentManager
        )
        assert.strictEqual(privRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(privRes.locations[0].uri), canonicalFileKey(toCanonicalFileUri(privFooPath)))

        // 3. Finding #3 (pre-R2019b): wildcard miss does NOT resolve path `foo.m` before local `foo`
        sinon.restore()
        const pre2019b = makePrecedenceHarness({
            namelengthmax: 63,
            release: 'R2019a',
            isR2019bOrLater: false,
            isCaseInsensitiveFs: true,
            loadedSimulinkModels: new Set()
        })
        const preLocalRes = await pre2019b.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: pre2019b.wcPreUri }, position: Position.create(2, 5) },
            pre2019b.h.documentManager
        )
        assert.strictEqual(preLocalRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(preLocalRes.locations[0].uri), canonicalFileKey(pre2019b.wcPreUri))
        assert.strictEqual(preLocalRes.locations[0].range.start.line, 4)

        // 4. Finding #11: Missing release info (`null`) fails closed ONLY when R2019a vs R2019b+ diverges
        sinon.restore()
        const divergeSrc = [
            'function diverge()',
            '    import pkgA.*',
            '    foo();',
            'end',
            'function foo()',
            'end'
        ].join('\n')
        const divergePath = path.join(tempDir, 'diverge.m')
        const unknownH = makePrecedenceHarness(null)
        const divergeUri = unknownH.h.registerFile(divergePath, divergeSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('diverge', [0, 9, 0, 16], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [
                            {
                                name: 'import',
                                range: [1, 4, 1, 10],
                                components: [{ name: 'import', range: [1, 4, 1, 10] }]
                            },
                            {
                                name: 'foo',
                                range: [2, 4, 2, 7],
                                components: [{ name: 'foo', range: [2, 4, 2, 7] }]
                            }
                        ]
                    }),
                    createRawFunction('foo', [4, 9, 4, 12], [4, 0, 5, 3], { isPublic: false })
                ]
            }
        }))
        const divergeRes = await unknownH.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: divergeUri }, position: Position.create(2, 5) },
            unknownH.h.documentManager
        )
        assert.strictEqual(divergeRes.status, 'unsupported')
        assert.ok(divergeRes.reason?.includes('R2019a'))

        // Unaffected call (`nestedRes` where both releases resolve to direct nested `foo`) STILL resolves!
        const unaffectedRes = await unknownH.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: unknownH.nestedUri }, position: Position.create(3, 9) },
            unknownH.h.documentManager
        )
        assert.strictEqual(unaffectedRes.status, 'resolved')
        assert.strictEqual(unaffectedRes.locations[0].range.start.line, 4)
    })

    it('fails closed on reassigned/tainted self-receiver, filters static/private methods in Step 7, and detects inherited member and property conflicts', async () => {
        const classAPath = path.join(tempDir, 'ClassA.m')
        const classBPath = path.join(tempDir, 'ClassB.m')
        const pathStaticPath = path.join(tempDir, 'statFn.m')
        const pathPrivPath = path.join(tempDir, 'privFn.m')
        const callerPath = path.join(tempDir, 'step7Caller.m')
        const base1Path = path.join(tempDir, 'PropBase1.m')
        const base2Path = path.join(tempDir, 'PropBase2.m')
        const derivedPath = path.join(tempDir, 'PropDerived.m')

        const classASrc = [
            'classdef ClassA',
            '    methods',
            '        function bar(obj)',
            '        end',
            '        function runReassigned(obj)',
            '            obj = ClassB();',
            '            obj.bar();',
            '        end',
            '        function runTainted(obj)',
            '            eval("obj = ClassB();");',
            '            obj.bar();',
            '        end',
            '    end',
            '    methods (Static)',
            '        function statFn(x)',
            '        end',
            '    end',
            '    methods (Access = private)',
            '        function privFn(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const callerSrc = [
            'function step7Caller()',
            '    a = ClassA();',
            '    statFn(a);',
            '    privFn(a);',
            'end'
        ].join('\n')

        const base1Src = [
            'classdef PropBase1',
            '    properties',
            '        child ClassA',
            '    end',
            '    methods',
            '        function shared(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const base2Src = [
            'classdef PropBase2',
            '    properties',
            '        child ClassB',
            '    end',
            '    methods',
            '        function shared(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const derivedSrc = [
            'classdef PropDerived < PropBase1 & PropBase2',
            '    methods',
            '        function go(obj)',
            '            obj.child.bar();',
            '            obj.shared();',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(tempDir)],
            pathMap: {
                ClassA: classAPath,
                ClassB: classBPath,
                statFn: pathStaticPath,
                privFn: pathPrivPath,
                PropBase1: base1Path,
                PropBase2: base2Path,
                PropDerived: derivedPath
            }
        })

        const classAUri = h.registerFile(classAPath, classASrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'ClassA', range: [0, 9, 0, 15] },
                    range: [0, 0, 21, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [
                        { name: 'methods', range: [1, 4, 12, 7] },
                        { name: 'methods (Static)', range: [13, 4, 16, 7] },
                        { name: 'methods (Access = private)', range: [17, 4, 20, 7] }
                    ],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('bar', [2, 17, 2, 20], [2, 8, 3, 11], { inputArgs: ['obj'] }),
                        createRawFunction('runReassigned', [4, 17, 4, 30], [4, 8, 7, 11], {
                            inputArgs: ['obj'],
                            variableDefinitions: [{
                                name: 'obj',
                                range: [5, 12, 5, 15],
                                components: [{ name: 'obj', range: [5, 12, 5, 15] }]
                            }],
                            variableReferences: [{
                                name: 'obj.bar',
                                range: [6, 12, 6, 19],
                                components: [
                                    { name: 'obj', range: [6, 12, 6, 15] },
                                    { name: 'bar', range: [6, 16, 6, 19] }
                                ]
                            }]
                        }),
                        createRawFunction('runTainted', [8, 17, 8, 27], [8, 8, 11, 11], {
                            inputArgs: ['obj'],
                            functionOrUnboundReferences: [{
                                name: 'eval',
                                range: [9, 12, 9, 16],
                                components: [{ name: 'eval', range: [9, 12, 9, 16] }]
                            }],
                            variableReferences: [{
                                name: 'obj.bar',
                                range: [10, 12, 10, 19],
                                components: [
                                    { name: 'obj', range: [10, 12, 10, 15] },
                                    { name: 'bar', range: [10, 16, 10, 19] }
                                ]
                            }]
                        }),
                        createRawFunction('statFn', [14, 17, 14, 23], [14, 8, 15, 11], {
                            isStaticMethod: true,
                            inputArgs: ['x']
                        }),
                        createRawFunction('privFn', [18, 17, 18, 23], [18, 8, 19, 11], {
                            isPublic: false,
                            inputArgs: ['obj']
                        })
                    ]
                },
                functionScopes: []
            }
        }))

        h.registerFile(classBPath, 'classdef ClassB\nend\n', createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'ClassB', range: [0, 9, 0, 15] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: []
                },
                functionScopes: []
            }
        }), false)

        const pathStaticUri = h.registerFile(pathStaticPath, 'function statFn(x)\nend\n', createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('statFn', [0, 9, 0, 15], [0, 0, 1, 3])]
            }
        }), false)

        const pathPrivUri = h.registerFile(pathPrivPath, 'function privFn(x)\nend\n', createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('privFn', [0, 9, 0, 15], [0, 0, 1, 3])]
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('step7Caller', [0, 9, 0, 20], [0, 0, 4, 3], {
                        variableDefinitions: [{
                            name: 'a',
                            range: [1, 4, 1, 5],
                            components: [{ name: 'a', range: [1, 4, 1, 5] }]
                        }],
                        functionOrUnboundReferences: [
                            {
                                name: 'statFn',
                                range: [2, 4, 2, 10],
                                components: [{ name: 'statFn', range: [2, 4, 2, 10] }],
                                firstArgIdName: 'a'
                            },
                            {
                                name: 'privFn',
                                range: [3, 4, 3, 10],
                                components: [{ name: 'privFn', range: [3, 4, 3, 10] }],
                                firstArgIdName: 'a'
                            }
                        ]
                    })
                ]
            }
        }))

        h.registerFile(base1Path, base1Src, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'PropBase1', range: [0, 9, 0, 18] },
                    range: [0, 0, 8, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [4, 4, 6, 7] }],
                    eventsBlocks: [],
                    properties: [{ name: 'child', range: [2, 8, 2, 13], isPublic: true }],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('shared', [5, 17, 5, 23], [5, 8, 6, 11], { inputArgs: ['obj'] })
                    ]
                },
                functionScopes: []
            }
        }), false)

        h.registerFile(base2Path, base2Src, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'PropBase2', range: [0, 9, 0, 18] },
                    range: [0, 0, 8, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [4, 4, 6, 7] }],
                    eventsBlocks: [],
                    properties: [{ name: 'child', range: [2, 8, 2, 13], isPublic: true }],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('shared', [5, 17, 5, 23], [5, 8, 6, 11], { inputArgs: ['obj'] })
                    ]
                },
                functionScopes: []
            }
        }), false)

        const derivedUri = h.registerFile(derivedPath, derivedSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'PropDerived', range: [0, 9, 0, 20] },
                    range: [0, 0, 7, 3],
                    isPublic: true,
                    baseClasses: [
                        { name: 'PropBase1', range: [0, 23, 0, 32] },
                        { name: 'PropBase2', range: [0, 35, 0, 44] }
                    ],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('go', [2, 17, 2, 19], [2, 8, 5, 11], {
                            inputArgs: ['obj'],
                            variableReferences: [
                                {
                                    name: 'obj.child.bar',
                                    range: [3, 12, 3, 25],
                                    components: [
                                        { name: 'obj', range: [3, 12, 3, 15] },
                                        { name: 'child', range: [3, 16, 3, 21] },
                                        { name: 'bar', range: [3, 22, 3, 25] }
                                    ]
                                },
                                {
                                    name: 'obj.shared',
                                    range: [4, 12, 4, 21],
                                    components: [
                                        { name: 'obj', range: [4, 12, 4, 15] },
                                        { name: 'shared', range: [4, 16, 4, 21] }
                                    ]
                                }
                            ]
                        })
                    ]
                },
                functionScopes: []
            }
        }))

        // 1. Finding #4: reassigned self-receiver fails closed (`unsupported`)
        const reassignRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: classAUri }, position: Position.create(6, 17) },
            h.documentManager
        )
        assert.strictEqual(reassignRes.status, 'unsupported')

        // 2. Finding #4: `eval`-tainted self-receiver fails closed (`unsupported`)
        const taintRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: classAUri }, position: Position.create(10, 17) },
            h.documentManager
        )
        assert.strictEqual(taintRes.status, 'unsupported')

        // 3. Finding #5: `statFn(a)` excludes Static method and resolves to path `statFn.m`
        const statRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(2, 6) },
            h.documentManager
        )
        assert.strictEqual(statRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(statRes.locations[0].uri), canonicalFileKey(pathStaticUri))

        // 4. Finding #5: `privFn(a)` excludes private method and resolves to path `privFn.m`
        const privRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(3, 6) },
            h.documentManager
        )
        assert.strictEqual(privRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(privRes.locations[0].uri), canonicalFileKey(pathPrivUri))

        // 5. Finding #12: conflicting inherited typed properties `obj.child.bar()` returns `ambiguous`
        const conflictPropRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: derivedUri }, position: Position.create(3, 23) },
            h.documentManager
        )
        assert.strictEqual(conflictPropRes.status, 'ambiguous')
        assert.deepStrictEqual(conflictPropRes.ambiguityCodes, ['inherited_property_type'])
        assert.ok((conflictPropRes.candidates?.length ?? 0) >= 2)

        const conflictMemberRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: derivedUri }, position: Position.create(4, 18) },
            h.documentManager
        )
        assert.strictEqual(conflictMemberRes.status, 'ambiguous')
        assert.deepStrictEqual(conflictMemberRes.ambiguityCodes, ['inherited_member'])
        assert.deepStrictEqual(conflictMemberRes.candidates.map(c => c.label), ['PropBase1.shared', 'PropBase2.shared'])
    })

    it('recovers exact external .m ranges, scopes import ambiguity per alias, handles empty workspace roots, and omits unresolved external definingClass URI', async () => {
        const userDir = path.join(tempDir, 'user_dir')
        const extDir = path.join(tempDir, 'matlab_ext')
        const callerPath = path.join(userDir, 'caller.m')
        const pkgFooPath = path.join(userDir, '+pkg', 'foo.m')
        const extFnPath = path.join(extDir, 'toolboxFn.m')
        const extSubPath = path.join(extDir, 'ExtSub.m')
        const testSubPath = path.join(userDir, 'MyExtChild.m')

        await fs.mkdir(path.dirname(pkgFooPath), { recursive: true })
        await fs.mkdir(extDir, { recursive: true })
        await fs.writeFile(extFnPath, '% Header comment line 0\n% More help line 1\nfunction toolboxFn()\nend\n')
        await fs.writeFile(extSubPath, 'classdef ExtSub\nend\n')

        const callerSrc = [
            'function caller()',
            '    import pkgA.x',
            '    import pkgB.x',
            '    pkg.foo();',
            '    x();',
            '    toolboxFn();',
            'end'
        ].join('\n')

        const testSubSrc = [
            'classdef MyExtChild < ExtSub',
            '    methods',
            '        function run(obj)',
            '            obj.inheritedUnresolved();',
            '        end',
            '    end',
            'end'
        ].join('\n')

        // Empty workspaceRoots (`[]`) tests Finding #14!
        const h = makeTestHarness({
            workspaceRoots: [],
            pathMap: {
                'pkg.foo': pkgFooPath,
                toolboxFn: extFnPath,
                ExtSub: extSubPath
            },
            externalMetadata: {
                ExtSub: {
                    name: 'ExtSub',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['HiddenBuiltinBase'],
                    transitiveSuperclasses: ['HiddenBuiltinBase'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [{
                        name: 'inheritedUnresolved',
                        definingClass: 'HiddenBuiltinBase',
                        isAbstract: false,
                        isSealed: false,
                        isStatic: false,
                        access: 'public'
                    }],
                    properties: []
                }
            }
        })

        const pkgFooUri = h.registerFile(pkgFooPath, 'function foo()\nend\n', createCodeInfo({
            package: 'pkg',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
            }
        }), false)

        // Pre-index external .m file with leading comments (function at line 2!)
        const extFnUri = h.registerFile(extFnPath, '% Header comment line 0\n% More help line 1\nfunction toolboxFn()\nend\n', createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('toolboxFn', [2, 9, 2, 18], [2, 0, 3, 3])]
            }
        }), false)

        const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('caller', [0, 9, 0, 15], [0, 0, 6, 3], {
                        functionOrUnboundReferences: [
                            {
                                name: 'import',
                                range: [1, 4, 1, 10],
                                components: [{ name: 'import', range: [1, 4, 1, 10] }]
                            },
                            {
                                name: 'import',
                                range: [2, 4, 2, 10],
                                components: [{ name: 'import', range: [2, 4, 2, 10] }]
                            },
                            {
                                name: 'pkg.foo',
                                range: [3, 4, 3, 11],
                                components: [
                                    { name: 'pkg', range: [3, 4, 3, 7] },
                                    { name: 'foo', range: [3, 8, 3, 11] }
                                ]
                            },
                            {
                                name: 'x',
                                range: [4, 4, 4, 5],
                                components: [{ name: 'x', range: [4, 4, 4, 5] }]
                            },
                            {
                                name: 'toolboxFn',
                                range: [5, 4, 5, 13],
                                components: [{ name: 'toolboxFn', range: [5, 4, 5, 13] }]
                            }
                        ]
                    })
                ]
            }
        }))

        const testSubUri = h.registerFile(testSubPath, testSubSrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'MyExtChild', range: [0, 9, 0, 19] },
                    range: [0, 0, 6, 3],
                    isPublic: true,
                    baseClasses: [{ name: 'ExtSub', range: [0, 22, 0, 28] }],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('run', [2, 17, 2, 20], [2, 8, 4, 11], {
                            inputArgs: ['obj'],
                            variableReferences: [{
                                name: 'obj.inheritedUnresolved',
                                range: [3, 12, 3, 35],
                                components: [
                                    { name: 'obj', range: [3, 12, 3, 15] },
                                    { name: 'inheritedUnresolved', range: [3, 16, 3, 35] }
                                ]
                            }]
                        })
                    ]
                },
                functionScopes: []
            }
        }))

        // 1. Finding #13: conflicting exact imports for `x` do NOT block unrelated `pkg.foo()`
        const unrelatedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(3, 9) },
            h.documentManager
        )
        assert.strictEqual(unrelatedRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(unrelatedRes.locations[0].uri), canonicalFileKey(pkgFooUri))

        // ...while `x()` itself IS blocked as ambiguous
        const ambigXRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(4, 4) },
            h.documentManager
        )
        assert.strictEqual(ambigXRes.status, 'ambiguous')
        assert.deepStrictEqual(ambigXRes.ambiguityCodes, ['import_scope'])
        assert.deepStrictEqual(ambigXRes.candidates, [])

        // 2. Findings #8 & #14: empty workspaceRoots still classifies external toolboxFn.m as `external`
        //    AND standard textDocument/definition returns exact line 2 (NOT line 0)!
        const extStatusRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: callerUri }, position: Position.create(5, 7) },
            h.documentManager
        )
        assert.strictEqual(extStatusRes.status, 'external')
        assert.strictEqual(extStatusRes.externalTarget?.qualifiedName, 'toolboxFn')
        assert.strictEqual(extStatusRes.locations[0].range.start.line, 2)

        const extStdLocs = await h.provider.handleDefinitionRequest(
            { textDocument: { uri: callerUri }, position: Position.create(5, 7) },
            h.documentManager
        )
        assert.strictEqual(extStdLocs.length, 1)
        assert.strictEqual(canonicalFileKey(extStdLocs[0].uri), canonicalFileKey(extFnUri))
        assert.strictEqual(extStdLocs[0].range.start.line, 2)

        // 3. Finding #15: unresolved external definingClass `HiddenBuiltinBase` does NOT substitute `ExtSub.m` URI!
        const extInheritedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: testSubUri }, position: Position.create(3, 20) },
            h.documentManager
        )
        assert.strictEqual(extInheritedRes.status, 'external')
        assert.strictEqual(extInheritedRes.externalTarget?.qualifiedName, 'HiddenBuiltinBase.inheritedUnresolved')
        assert.strictEqual(extInheritedRes.externalTarget?.uri, undefined)
        assert.strictEqual(extInheritedRes.externalTarget?.fsPath, undefined)
        assert.deepStrictEqual(extInheritedRes.locations, [])
    })

    it('indexes @Class siblings via targeted non-joining task even while a full WorkspaceIndexer scan is active', async () => {
        const classDir = path.join(tempDir, '@BusyWidget')
        const classdefPath = path.join(classDir, 'BusyWidget.m')
        const methodPath = path.join(classDir, 'work.m')
        const diskHelperPath = path.join(classDir, 'diskHelper.m')
        const callerPath = path.join(tempDir, 'useBusy.m')
        await fs.mkdir(classDir, { recursive: true })
        await fs.writeFile(classdefPath, 'classdef BusyWidget\n    methods\n        work(obj)\n        diskHelper(obj)\n    end\nend\n')
        // Disk version of work.m has function on line 0; dirty open buffer moves it to line 3!
        await fs.writeFile(methodPath, 'function work(obj)\nend\n')
        await fs.writeFile(diskHelperPath, '% disk comment 0\n% disk comment 1\nfunction diskHelper(obj)\nend\n')
        await fs.writeFile(callerPath, 'function useBusy()\n    w = BusyWidget();\n    w.work();\nend\n')

        const classdefSrc = 'classdef BusyWidget\n    methods\n        work(obj)\n        diskHelper(obj)\n    end\nend\n'
        const dirtyMethodSrc = '% open edit 0\n% open edit 1\n% open edit 2\nfunction work(obj)\nend\n'
        const diskMethodSrc = 'function work(obj)\nend\n'
        const diskHelperSrc = '% disk comment 0\n% disk comment 1\nfunction diskHelper(obj)\nend\n'
        const classdefUri = toCanonicalFileUri(classdefPath)
        const methodUri = toCanonicalFileUri(methodPath)
        const diskHelperUri = toCanonicalFileUri(diskHelperPath)

        const classdefCode = createCodeInfo({
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'BusyWidget', range: [0, 9, 0, 19] },
                    range: [0, 0, 5, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [1, 4, 4, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('work', [2, 8, 2, 12], [2, 8, 2, 17], {
                            isPrototype: true,
                            inputArgs: ['obj']
                        }),
                        createRawFunction('diskHelper', [3, 8, 3, 18], [3, 8, 3, 23], {
                            isPrototype: true,
                            inputArgs: ['obj']
                        })
                    ]
                },
                functionScopes: []
            }
        })
        const dirtyMethodCode = createCodeInfo({
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('work', [3, 9, 3, 13], [3, 0, 4, 3], {
                        inputArgs: ['obj']
                    })
                ]
            }
        })
        const diskMethodCode = createCodeInfo({
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('work', [0, 9, 0, 13], [0, 0, 1, 3], {
                        inputArgs: ['obj']
                    })
                ]
            }
        })
        const diskHelperCode = createCodeInfo({
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('diskHelper', [2, 9, 2, 19], [2, 0, 3, 3], {
                        inputArgs: ['obj']
                    })
                ]
            }
        })

        let resolveRootScanEntered!: () => void
        const rootScanEntered = new Promise<void>(resolve => { resolveRootScanEntered = resolve })
        let unblockRootScan!: () => void
        const rootScanGate = new Promise<void>(resolve => { unblockRootScan = resolve })

        const fileInfoIndex = new FileInfoIndex()
        const realIndexer = {
            indexDocument: sinon.stub().callsFake(async (doc: TextDocument, token: any) => {
                if (canonicalFileKey(doc.uri) === canonicalFileKey(classdefUri)) {
                    fileInfoIndex.commitCodeInfo(doc.uri, classdefCode, token, doc.getText())
                } else if (canonicalFileKey(doc.uri) === canonicalFileKey(methodUri)) {
                    fileInfoIndex.commitCodeInfo(doc.uri, dirtyMethodCode, token, doc.getText())
                }
            }),
            indexFileFromDisk: sinon.stub().resolves({ status: 'ok' }),
            indexFolders: sinon.stub().callsFake(async (folders: string[]) => {
                // Targeted standalone @BusyWidget sibling scan completes immediately while preserving open buffers!
                if (folders.length === 1 && canonicalFileKey(folders[0]) === canonicalFileKey(toCanonicalFileUri(classDir))) {
                    const methodToken = fileInfoIndex.beginDiskIndex(methodUri)
                    if (methodToken != null) {
                        fileInfoIndex.commitCodeInfo(methodUri, diskMethodCode, methodToken, diskMethodSrc)
                    }
                    const helperToken = fileInfoIndex.beginDiskIndex(diskHelperUri)
                    if (helperToken != null) {
                        fileInfoIndex.commitCodeInfo(diskHelperUri, diskHelperCode, helperToken, diskHelperSrc)
                    }
                    return {
                        status: 'complete',
                        indexedFiles: [classdefUri, methodUri, diskHelperUri],
                        failedFiles: [],
                        skippedFiles: [],
                        discoveredFileKeys: new Set([
                            canonicalFileKey(classdefUri),
                            canonicalFileKey(methodUri),
                            canonicalFileKey(diskHelperUri)
                        ]),
                        discoveryErrors: []
                    }
                }
                // Full workspace root scan enters and blocks until test cleanup releases `rootScanGate`
                resolveRootScanEntered()
                await rootScanGate
                return {
                    status: 'complete',
                    indexedFiles: [],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveredFileKeys: new Set<string>(),
                    discoveryErrors: []
                }
            })
        } as unknown as Indexer

        const realWorkspaceIndexer = new WorkspaceIndexer(realIndexer, fileInfoIndex)
        const realDocumentIndexer = new DocumentIndexer(realIndexer, fileInfoIndex)
        realDocumentIndexer.setClassSiblingCoordinator((folder, options) => realWorkspaceIndexer.indexClassFolderSiblings(folder, options))

        const wsRootUri = toCanonicalFileUri(tempDir)
        const mockSettings = {
            installPath: '',
            matlabConnectionTiming: ConnectionTiming.Never,
            indexWorkspace: true,
            ignoredPaths: [],
            ignoredPathsBaseUri: undefined,
            telemetry: false,
            maxFileSizeForAnalysis: 0,
            signIn: false,
            prewarmGraphics: false,
            defaultEditor: false
        }
        const mockConnection: any = {
            console: {
                connection: {},
                error: sinon.stub(),
                warn: sinon.stub(),
                info: sinon.stub(),
                log: sinon.stub()
            },
            sendNotification: sinon.stub(),
            onDidChangeConfiguration: sinon.stub(),
            workspace: {
                getWorkspaceFolders: sinon.stub().resolves([{ uri: wsRootUri, name: 'busy' }]),
                onDidChangeWorkspaceFolders: sinon.stub(),
                getConfiguration: sinon.stub().resolves({ ...mockSettings })
            },
            client: {
                register: sinon.stub().resolves()
            }
        }
        ClientConnection._setConnection(mockConnection)
        ClientCapabilitiesManager.initialize({
            workspace: {
                workspaceFolders: true,
                configuration: true
            }
        })
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves(mockSettings)
        realWorkspaceIndexer.setupCallbacks()

        let pendingScan: Promise<void> | undefined
        try {
            // Start a real full-workspace scan and PROVE it actually entered `indexing` state in root `indexFolders`
            pendingScan = realWorkspaceIndexer.indexWorkspace()
            await rootScanEntered
            assert.strictEqual(realWorkspaceIndexer.getState().state, 'indexing')

            // Open dirty @BusyWidget/BusyWidget.m and @BusyWidget/work.m while active workspace scan is blocked!
            // Note: DocumentIndexer's background fullTask joins the active scan via `classSiblingCoordinator`,
            // while DefinitionProvider uses `ensureDocumentParsed` + non-joining `indexClassFolderSiblings`.
            const classdefDoc = TextDocument.create(classdefUri, 'matlab', 2, classdefSrc)
            const methodDoc = TextDocument.create(methodUri, 'matlab', 2, dirtyMethodSrc)
            realDocumentIndexer.handleDocumentOpened(classdefDoc)
            realDocumentIndexer.handleDocumentOpened(methodDoc)

            const openDocs = new Map<string, TextDocument>([
                [canonicalFileKey(classdefUri), classdefDoc],
                [canonicalFileKey(methodUri), methodDoc]
            ])
            const documentManager = new TextDocuments(TextDocument)
            sinon.stub(documentManager, 'get').callsFake((uri: string) => openDocs.get(canonicalFileKey(uri)))
            sinon.stub(documentManager, 'all').callsFake(() => Array.from(openDocs.values()))

            const matlabLifecycleManager = new MatlabLifecycleManager()
            sinon.stub(NotificationService, 'sendNotification')
            sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
            sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)

            const pathSynchronizer = {
                ensurePathReady: sinon.stub().resolves(1),
                getPathEpoch: sinon.stub().returns(1)
            } as unknown as PathSynchronizer
            const pathResolver = {
                getCacheEpoch: () => 1,
                resolvePath: sinon.stub().resolves({ status: 'not_found' })
            } as unknown as PathResolver

            const defProvider = new DefinitionProvider({
                matlabLifecycleManager,
                fileInfoIndex,
                indexer: realIndexer,
                documentIndexer: realDocumentIndexer,
                pathResolver,
                workspaceIndexer: realWorkspaceIndexer,
                pathSynchronizer
            })

            // 1. Prototype `work(obj)` MUST resolve to the dirty open buffer (line 3, NOT disk line 0)
            //    WITHOUT blocking on `pendingScan`!
            const workRes = await defProvider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: classdefUri }, position: Position.create(2, 10) },
                documentManager
            )
            assert.strictEqual(workRes.status, 'resolved')
            assert.strictEqual(canonicalFileKey(workRes.locations[0].uri), canonicalFileKey(methodUri))
            assert.strictEqual(workRes.locations[0].range.start.line, 3)

            // 2. Prototype `diskHelper(obj)` MUST resolve to the closed sibling on disk (line 2) via
            //    the targeted non-joining sibling scan while the full workspace scan is STILL `indexing`!
            const helperRes = await defProvider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: classdefUri }, position: Position.create(3, 12) },
                documentManager
            )
            assert.strictEqual(helperRes.status, 'resolved')
            assert.strictEqual(canonicalFileKey(helperRes.locations[0].uri), canonicalFileKey(diskHelperUri))
            assert.strictEqual(helperRes.locations[0].range.start.line, 2)
            assert.strictEqual(realWorkspaceIndexer.getState().state, 'indexing')
        } finally {
            unblockRootScan()
            if (pendingScan != null) {
                await pendingScan
            }
            ClientConnection._clearConnection()
        }
    })

    it('handles Round 2 edge cases: evalc taint, compact one-line body reassignment, guarded struct() fallback, nested alias conflicts, direct external inherited members, import/meta external ranges, omitted envProvider, and root-level files', async () => {
        const wsDir = path.join(tempDir, 'r2_ws')
        const extDir = path.join(tempDir, 'r2_ext')
        const classAPath = path.join(wsDir, 'R2ClassA.m')
        const classBPath = path.join(wsDir, 'R2ClassB.m')
        const pkgFooPath = path.join(wsDir, '+pkg', 'foo.m')
        const pkgCXPath = path.join(wsDir, '+pkgC', 'x.m')
        const nestedAmbPath = path.join(wsDir, 'nestedAmb.m')
        const structPath = path.join(wsDir, 'structTests.m')
        const extSubPath = path.join(extDir, 'R2ExtSub.m')
        const extBasePath = path.join(extDir, 'R2ExtBase.m')
        const extImportClsPath = path.join(extDir, 'R2ExtCls.m')
        const extCallerPath = path.join(wsDir, 'extCaller.m')

        await fs.mkdir(path.dirname(pkgFooPath), { recursive: true })
        await fs.mkdir(path.dirname(pkgCXPath), { recursive: true })
        await fs.mkdir(extDir, { recursive: true })
        await fs.writeFile(extSubPath, 'classdef R2ExtSub < R2ExtBase\nend\n')
        await fs.writeFile(
            extBasePath,
            '% Help line 0\n% Help line 1\nclassdef R2ExtBase\n    methods (Static)\n        function inheritedResolved()\n        end\n    end\nend\n'
        )
        await fs.writeFile(
            extImportClsPath,
            '% Leading comment 0\n% Leading comment 1\n% Leading comment 2\nclassdef R2ExtCls\nend\n'
        )

        const classASrc = [
            'classdef R2ClassA',
            '    methods',
            '        function bar(obj)',
            '        end',
            '        function runEvalc(obj)',
            '            evalc("obj = R2ClassB();");',
            '            obj.bar();',
            '        end',
            '        function runCompact(obj), obj = R2ClassB(); obj.bar(); end',
            '    end',
            'end'
        ].join('\n')

        const structSrc = [
            'function structTests()',
            '    obj = R2ClassA();',
            '    obj = R2ClassB();',
            '    obj.field = 1;',
            '    y1 = obj.field;',
            '    s = struct();',
            '    s.field = 10;',
            '    s.a.b = 20;',
            '    y2 = s.field;',
            '    y3 = s.a.b;',
            '    disp(y1); disp(y2); disp(y3);',
            'end'
        ].join('\n')

        const nestedAmbSrc = [
            'function outer()',
            '    import pkgA.x',
            '    import pkgB.x',
            '    function inner()',
            '        pkg.foo();',
            '        x();',
            '    end',
            '    function innerOverride()',
            '        import pkgC.x',
            '        x();',
            '    end',
            'end'
        ].join('\n')

        const extCallerSrc = [
            'function extCaller()',
            '    import R2ExtCls.*',
            '    m1 = ?R2ExtCls;',
            '    m2 = meta.class.fromName("R2ExtCls");',
            '    R2ExtSub.inheritedUnresolved();',
            '    R2ExtSub.inheritedResolved();',
            '    disp(m1); disp(m2);',
            'end'
        ].join('\n')

        const h = makeTestHarness({
            workspaceRoots: [toCanonicalFileUri(wsDir)],
            pathMap: {
                R2ClassA: classAPath,
                R2ClassB: classBPath,
                'pkg.foo': pkgFooPath,
                'pkgC.x': pkgCXPath,
                R2ExtSub: extSubPath,
                'R2ExtSub.inheritedUnresolved': extSubPath,
                'R2ExtSub.inheritedResolved': extSubPath,
                R2ExtBase: extBasePath,
                R2ExtCls: extImportClsPath
            },
            externalMetadata: {
                R2ExtSub: {
                    name: 'R2ExtSub',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['R2ExtBase', 'HiddenBuiltinBase'],
                    transitiveSuperclasses: ['R2ExtBase', 'HiddenBuiltinBase'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [
                        {
                            name: 'inheritedUnresolved',
                            definingClass: 'HiddenBuiltinBase',
                            isAbstract: false,
                            isSealed: false,
                            isStatic: true,
                            access: 'public'
                        },
                        {
                            name: 'inheritedResolved',
                            definingClass: 'R2ExtBase',
                            isAbstract: false,
                            isSealed: false,
                            isStatic: true,
                            access: 'public'
                        }
                    ],
                    properties: []
                },
                R2ExtBase: {
                    name: 'R2ExtBase',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: [],
                    transitiveSuperclasses: [],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [{
                        name: 'inheritedResolved',
                        definingClass: 'R2ExtBase',
                        isAbstract: false,
                        isSealed: false,
                        isStatic: true,
                        access: 'public'
                    }],
                    properties: []
                },
                R2ExtCls: {
                    name: 'R2ExtCls',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: [],
                    transitiveSuperclasses: [],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            }
        })

        // Leave R2ExtBase.m and R2ExtCls.m UNINDEXED initially so on-demand disk indexing is genuinely exercised!
        const extBaseUri = toCanonicalFileUri(extBasePath)
        const extClsUri = toCanonicalFileUri(extImportClsPath)
        ;(h.indexer.indexFileFromDisk as sinon.SinonStub).callsFake(async (uri: string) => {
            if (canonicalFileKey(uri) === canonicalFileKey(extBaseUri)) {
                const txt = await fs.readFile(extBasePath, 'utf8')
                h.fileInfoIndex.parseAndStoreCodeInfo(extBaseUri, createCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        classScope: {
                            declarationNameId: { name: 'R2ExtBase', range: [2, 9, 2, 18] },
                            range: [2, 0, 7, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static)', range: [3, 4, 6, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                createRawFunction('inheritedResolved', [4, 17, 4, 34], [4, 8, 5, 11], { isStaticMethod: true })
                            ]
                        },
                        functionScopes: []
                    }
                }), txt)
            } else if (canonicalFileKey(uri) === canonicalFileKey(extClsUri)) {
                const txt = await fs.readFile(extImportClsPath, 'utf8')
                h.fileInfoIndex.parseAndStoreCodeInfo(extClsUri, createCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        classScope: {
                            declarationNameId: { name: 'R2ExtCls', range: [3, 9, 3, 17] },
                            range: [3, 0, 4, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        },
                        functionScopes: []
                    }
                }), txt)
            }
            return { status: 'ok' }
        })

        const classAUri = h.registerFile(classAPath, classASrc, createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'R2ClassA', range: [0, 9, 0, 17] },
                    range: [0, 0, 10, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [1, 4, 9, 7] }],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [
                        createRawFunction('bar', [2, 17, 2, 20], [2, 8, 3, 11], { inputArgs: ['obj'] }),
                        createRawFunction('runEvalc', [4, 17, 4, 25], [4, 8, 7, 11], {
                            inputArgs: ['obj'],
                            functionOrUnboundReferences: [{
                                name: 'evalc',
                                range: [5, 12, 5, 17],
                                components: [{ name: 'evalc', range: [5, 12, 5, 17] }]
                            }],
                            variableReferences: [{
                                name: 'obj.bar',
                                range: [6, 12, 6, 19],
                                components: [
                                    { name: 'obj', range: [6, 12, 6, 15] },
                                    { name: 'bar', range: [6, 16, 6, 19] }
                                ]
                            }]
                        }),
                        createRawFunction('runCompact', [8, 17, 8, 27], [8, 8, 8, 66], {
                            inputArgs: ['obj'],
                            variableDefinitions: [{
                                name: 'obj',
                                range: [8, 34, 8, 37],
                                components: [{ name: 'obj', range: [8, 34, 8, 37] }]
                            }],
                            variableReferences: [{
                                name: 'obj.bar',
                                range: [8, 52, 8, 59],
                                components: [
                                    { name: 'obj', range: [8, 52, 8, 55] },
                                    { name: 'bar', range: [8, 56, 8, 59] }
                                ]
                            }]
                        })
                    ]
                },
                functionScopes: []
            }
        }))

        h.registerFile(classBPath, 'classdef R2ClassB\nend\n', createCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'R2ClassB', range: [0, 9, 0, 17] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: []
                },
                functionScopes: []
            }
        }), false)

        const pkgFooUri = h.registerFile(pkgFooPath, 'function foo()\nend\n', createCodeInfo({
            package: 'pkg',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
            }
        }), false)

        const pkgCXUri = h.registerFile(pkgCXPath, 'function x()\nend\n', createCodeInfo({
            package: 'pkgC',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [createRawFunction('x', [0, 9, 0, 10], [0, 0, 1, 3])]
            }
        }), false)

        const structUri = h.registerFile(structPath, structSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('structTests', [0, 9, 0, 20], [0, 0, 11, 3], {
                        variableDefinitions: [
                            { name: 'obj', range: [1, 4, 1, 7], components: [{ name: 'obj', range: [1, 4, 1, 7] }] },
                            { name: 'obj', range: [2, 4, 2, 7], components: [{ name: 'obj', range: [2, 4, 2, 7] }] },
                            {
                                name: 'obj.field',
                                range: [3, 4, 3, 13],
                                components: [
                                    { name: 'obj', range: [3, 4, 3, 7] },
                                    { name: 'field', range: [3, 8, 3, 13] }
                                ]
                            },
                            { name: 's', range: [5, 4, 5, 5], components: [{ name: 's', range: [5, 4, 5, 5] }] },
                            {
                                name: 's.field',
                                range: [6, 4, 6, 11],
                                components: [
                                    { name: 's', range: [6, 4, 6, 5] },
                                    { name: 'field', range: [6, 6, 6, 11] }
                                ]
                            },
                            {
                                name: 's.a.b',
                                range: [7, 4, 7, 9],
                                components: [
                                    { name: 's', range: [7, 4, 7, 5] },
                                    { name: 'a', range: [7, 6, 7, 7] },
                                    { name: 'b', range: [7, 8, 7, 9] }
                                ]
                            }
                        ],
                        variableReferences: [
                            {
                                name: 'obj.field',
                                range: [4, 9, 4, 18],
                                components: [
                                    { name: 'obj', range: [4, 9, 4, 12] },
                                    { name: 'field', range: [4, 13, 4, 18] }
                                ]
                            },
                            {
                                name: 's.field',
                                range: [8, 9, 8, 16],
                                components: [
                                    { name: 's', range: [8, 9, 8, 10] },
                                    { name: 'field', range: [8, 11, 8, 16] }
                                ]
                            },
                            {
                                name: 's.a.b',
                                range: [9, 9, 9, 14],
                                components: [
                                    { name: 's', range: [9, 9, 9, 10] },
                                    { name: 'a', range: [9, 11, 9, 12] },
                                    { name: 'b', range: [9, 13, 9, 14] }
                                ]
                            }
                        ]
                    })
                ]
            }
        }))

        const nestedAmbUri = h.registerFile(nestedAmbPath, nestedAmbSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('outer', [0, 9, 0, 14], [0, 0, 11, 3], {
                        functionOrUnboundReferences: [
                            { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                            { name: 'import', range: [2, 4, 2, 10], components: [{ name: 'import', range: [2, 4, 2, 10] }] }
                        ],
                        nestedScopes: [
                            createRawFunction('inner', [3, 13, 3, 18], [3, 4, 6, 7], {
                                functionOrUnboundReferences: [
                                    {
                                        name: 'pkg.foo',
                                        range: [4, 8, 4, 15],
                                        components: [
                                            { name: 'pkg', range: [4, 8, 4, 11] },
                                            { name: 'foo', range: [4, 12, 4, 15] }
                                        ]
                                    },
                                    {
                                        name: 'x',
                                        range: [5, 8, 5, 9],
                                        components: [{ name: 'x', range: [5, 8, 5, 9] }]
                                    }
                                ]
                            }),
                            createRawFunction('innerOverride', [7, 13, 7, 26], [7, 4, 10, 7], {
                                functionOrUnboundReferences: [
                                    { name: 'import', range: [8, 8, 8, 14], components: [{ name: 'import', range: [8, 8, 8, 14] }] },
                                    { name: 'x', range: [9, 8, 9, 9], components: [{ name: 'x', range: [9, 8, 9, 9] }] }
                                ]
                            })
                        ]
                    })
                ]
            }
        }))

        const extCallerUri = h.registerFile(extCallerPath, extCallerSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('extCaller', [0, 9, 0, 18], [0, 0, 7, 3], {
                        functionOrUnboundReferences: [
                            { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                            {
                                name: 'meta.class.fromName',
                                range: [3, 9, 3, 28],
                                components: [
                                    { name: 'meta', range: [3, 9, 3, 13] },
                                    { name: 'class', range: [3, 14, 3, 19] },
                                    { name: 'fromName', range: [3, 20, 3, 28] }
                                ]
                            },
                            {
                                name: 'R2ExtSub.inheritedUnresolved',
                                range: [4, 4, 4, 32],
                                components: [
                                    { name: 'R2ExtSub', range: [4, 4, 4, 12] },
                                    { name: 'inheritedUnresolved', range: [4, 13, 4, 32] }
                                ]
                            },
                            {
                                name: 'R2ExtSub.inheritedResolved',
                                range: [5, 4, 5, 30],
                                components: [
                                    { name: 'R2ExtSub', range: [5, 4, 5, 12] },
                                    { name: 'inheritedResolved', range: [5, 13, 5, 30] }
                                ]
                            }
                        ]
                    })
                ]
            }
        }))

        // R2 #2: evalc taint AND compact one-line body reassignment both fail closed (unsupported)
        const evalcRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: classAUri }, position: Position.create(6, 17) },
            h.documentManager
        )
        assert.strictEqual(evalcRes.status, 'unsupported')

        const compactRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: classAUri }, position: Position.create(8, 57) },
            h.documentManager
        )
        assert.strictEqual(compactRes.status, 'unsupported')

        // R2 #7: reassigned `obj.field` fails closed, while explicit `s = struct()` resolves both direct & nested writes
        const reassignedFieldRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: structUri }, position: Position.create(4, 15) },
            h.documentManager
        )
        assert.strictEqual(reassignedFieldRes.status, 'unsupported')

        const structDirectRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: structUri }, position: Position.create(8, 13) },
            h.documentManager
        )
        assert.strictEqual(structDirectRes.status, 'resolved')
        assert.strictEqual(structDirectRes.locations[0].range.start.line, 6)

        const structNestedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: structUri }, position: Position.create(9, 13) },
            h.documentManager
        )
        assert.strictEqual(structNestedRes.status, 'resolved')
        assert.strictEqual(structNestedRes.locations[0].range.start.line, 7)

        // R2 #4: nested scope preserves alias-specific conflict (unrelated pkg.foo resolves, x is ambiguous, inner exact import overrides x)
        const nestedUnrelatedRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: nestedAmbUri }, position: Position.create(4, 13) },
            h.documentManager
        )
        assert.strictEqual(nestedUnrelatedRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(nestedUnrelatedRes.locations[0].uri), canonicalFileKey(pkgFooUri))

        const nestedConflictXRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: nestedAmbUri }, position: Position.create(5, 8) },
            h.documentManager
        )
        assert.strictEqual(nestedConflictXRes.status, 'ambiguous')

        const nestedOverrideXRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: nestedAmbUri }, position: Position.create(9, 8) },
            h.documentManager
        )
        assert.strictEqual(nestedOverrideXRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(nestedOverrideXRes.locations[0].uri), canonicalFileKey(pkgCXUri))

        // R2 #3: direct qualified external inherited member — unresolved omits URI, resolved points to R2ExtBase.m line 4!
        const directExtUnres = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: extCallerUri }, position: Position.create(4, 20) },
            h.documentManager
        )
        assert.strictEqual(directExtUnres.status, 'external')
        assert.strictEqual(directExtUnres.externalTarget?.qualifiedName, 'HiddenBuiltinBase.inheritedUnresolved')
        assert.strictEqual(directExtUnres.externalTarget?.uri, undefined)
        assert.strictEqual(directExtUnres.externalTarget?.fsPath, undefined)
        assert.deepStrictEqual(directExtUnres.locations, [])

        const directExtRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: extCallerUri }, position: Position.create(5, 20) },
            h.documentManager
        )
        assert.strictEqual(directExtRes.status, 'external')
        assert.strictEqual(directExtRes.externalTarget?.qualifiedName, 'R2ExtBase.inheritedResolved')
        assert.strictEqual(canonicalFileKey(directExtRes.externalTarget?.uri ?? ''), canonicalFileKey(extBaseUri))
        assert.strictEqual(directExtRes.locations[0].range.start.line, 4)

        // R2 #8: external .m class via wildcard import line, `?R2ExtCls`, and `meta.class.fromName("R2ExtCls")` recovers line 3 on demand!
        const impExtRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: extCallerUri }, position: Position.create(1, 14) },
            h.documentManager
        )
        assert.strictEqual(impExtRes.status, 'external')
        assert.strictEqual(impExtRes.locations[0].range.start.line, 3)

        const metaOpExtRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: extCallerUri }, position: Position.create(2, 13) },
            h.documentManager
        )
        assert.strictEqual(metaOpExtRes.status, 'external')
        assert.strictEqual(metaOpExtRes.locations[0].range.start.line, 3)

        const fromNameExtRes = await h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: extCallerUri }, position: Position.create(3, 32) },
            h.documentManager
        )
        assert.strictEqual(fromNameExtRes.status, 'external')
        assert.strictEqual(fromNameExtRes.locations[0].range.start.line, 3)

        // R2 #9: Omitting optional `renameEnvProvider` defaults to `unknown` release (fails closed when divergent, resolves when unaffected)
        const noEnvProvider = new DefinitionProvider({
            matlabLifecycleManager: (h.provider as any).deps.matlabLifecycleManager,
            fileInfoIndex: h.fileInfoIndex,
            indexer: h.indexer,
            documentIndexer: h.documentIndexer,
            pathResolver: h.pathResolver,
            workspaceIndexer: h.workspaceIndexer,
            pathSynchronizer: h.pathSynchronizer
            // renameEnvProvider intentionally omitted!
        })
        const divergePath = path.join(wsDir, 'noEnvDiverge.m')
        const divergeSrc = 'function noEnvDiverge()\n    import pkg.*\n    foo();\nend\nfunction foo()\nend\n'
        const divergeUri = h.registerFile(divergePath, divergeSrc, createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('noEnvDiverge', [0, 9, 0, 21], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [
                            { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                            { name: 'foo', range: [2, 4, 2, 7], components: [{ name: 'foo', range: [2, 4, 2, 7] }] }
                        ]
                    }),
                    createRawFunction('foo', [4, 9, 4, 12], [4, 0, 5, 3], { isPublic: false })
                ]
            }
        }))
        const omittedDivergeRes = await noEnvProvider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: divergeUri }, position: Position.create(2, 5) },
            h.documentManager
        )
        assert.strictEqual(omittedDivergeRes.status, 'unsupported')

        // Unaffected call (`pkg.foo` inside `nestedAmb.m`) still resolves with omitted renameEnvProvider!
        const omittedUnaffectedRes = await noEnvProvider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: nestedAmbUri }, position: Position.create(4, 13) },
            h.documentManager
        )
        assert.strictEqual(omittedUnaffectedRes.status, 'resolved')

        // R2 #10: Folderless root-level file (e.g. `C:\caller.m` or `/caller.m`) does NOT treat entire drive/root as local
        sinon.restore()
        const rootFilePath = process.platform === 'win32' ? 'C:\\rootCaller.m' : '/rootCaller.m'
        const rootExternalPath = path.join(extDir, 'rootExtFn.m')
        await fs.writeFile(rootExternalPath, 'function rootExtFn()\nend\n')
        const hRoot = makeTestHarness({
            workspaceRoots: [],
            pathMap: { rootExtFn: rootExternalPath }
        })
        const rootCallerUri = hRoot.registerFile(rootFilePath, 'function rootCaller()\n    rootExtFn();\nend\n', createCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    createRawFunction('rootCaller', [0, 9, 0, 19], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [{
                            name: 'rootExtFn',
                            range: [1, 4, 1, 13],
                            components: [{ name: 'rootExtFn', range: [1, 4, 1, 13] }]
                        }]
                    })
                ]
            }
        }))
        const rootExtRes = await hRoot.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: rootCallerUri }, position: Position.create(1, 6) },
            hRoot.documentManager
        )
        assert.strictEqual(rootExtRes.status, 'external')
    })

    it('handles Round 3 edge cases: unknown-release dual comparison across Steps 4/6/7 and same-scope exact-import/nested collisions, plus arguments-block default guards', async () => {
        const wsDir = path.join(tempDir, 'r3_ws')
        const pkgClsPath = path.join(wsDir, '+pkg', 'Foo.m')
        const rootClsPath = path.join(wsDir, 'Foo.m')
        const pkgFnPath = path.join(wsDir, '+pkg', 'clashFn.m')
        const classBPath = path.join(wsDir, 'R3ClassB.m')
        const nestedStepsPath = path.join(wsDir, 'nestedReleaseSteps.m')
        const sameScopeClashPath = path.join(wsDir, 'sameScopeClash.m')
        const argDefaultsPath = path.join(wsDir, 'argDefaults.m')

        const pkgClsSrc = [
            'classdef Foo',
            '    methods',
            '        function bar(obj)',
            '        end',
            '    end',
            '    methods (Static)',
            '        function stat()',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const rootClsSrc = [
            'classdef Foo',
            '    methods',
            '        function bar(obj)',
            '        end',
            '    end',
            '    methods (Static)',
            '        function stat()',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const nestedStepsSrc = [
            'function nestedReleaseSteps()',
            '    import pkg.Foo',
            '    function inner()',
            '        m = ?Foo;',
            '        obj = Foo();',
            '        obj.bar();',
            '        Foo.stat();',
            '        disp(m);',
            '    end',
            'end'
        ].join('\n')

        const sameScopeClashSrc = [
            'function sameScopeClash()',
            '    import pkg.clashFn',
            '    clashFn();',
            '    function clashFn()',
            '    end',
            'end'
        ].join('\n')

        const argDefaultsSrc = [
            'function argDefaults(sObj, sCompact, sStruct, sUnknown)',
            '    arguments',
            '        sObj = R3ClassB()',
            '        sStruct = struct()',
            '        sUnknown (1,1) NonExistentType',
            '    end',
            '    arguments; sCompact = R3ClassB(); end',
            '    sObj.field = 1;',
            '    x1 = sObj.field;',
            '    sCompact.field = 2;',
            '    x2 = sCompact.field;',
            '    sStruct.field = 3;',
            '    x3 = sStruct.field;',
            '    sUnknown.field = 4;',
            '    x4 = sUnknown.field;',
            '    disp([x1, x2, x3, x4]);',
            'end'
        ].join('\n')

        const buildHarnessForEnv = (envInfo: RenameEnvironmentInfo | null) => {
            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                envInfo,
                pathMap: {
                    'pkg.Foo': pkgClsPath,
                    Foo: rootClsPath,
                    'pkg.clashFn': pkgFnPath,
                    R3ClassB: classBPath
                }
            })

            const pkgClsUri = h.registerFile(pkgClsPath, pkgClsSrc, createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'Foo', range: [0, 9, 0, 12] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 4, 7] },
                            { name: 'methods (Static)', range: [5, 4, 8, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('bar', [2, 17, 2, 20], [2, 8, 3, 11], { inputArgs: ['obj'] }),
                            createRawFunction('stat', [6, 17, 6, 21], [6, 8, 7, 11], { isStaticMethod: true })
                        ]
                    },
                    functionScopes: []
                }
            }), false)

            const rootClsUri = h.registerFile(rootClsPath, rootClsSrc, createCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'Foo', range: [0, 9, 0, 12] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 4, 7] },
                            { name: 'methods (Static)', range: [5, 4, 8, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('bar', [2, 17, 2, 20], [2, 8, 3, 11], { inputArgs: ['obj'] }),
                            createRawFunction('stat', [6, 17, 6, 21], [6, 8, 7, 11], { isStaticMethod: true })
                        ]
                    },
                    functionScopes: []
                }
            }), false)

            const pkgFnUri = h.registerFile(pkgFnPath, 'function clashFn()\nend\n', createCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('clashFn', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }), false)

            h.registerFile(classBPath, 'classdef R3ClassB\nend\n', createCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'R3ClassB', range: [0, 9, 0, 17] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    },
                    functionScopes: []
                }
            }), false)

            const nestedStepsUri = h.registerFile(nestedStepsPath, nestedStepsSrc, createCodeInfo({
                classReferences: [{ name: 'Foo', range: [6, 8, 6, 11] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('nestedReleaseSteps', [0, 9, 0, 27], [0, 0, 9, 3], {
                            functionOrUnboundReferences: [{
                                name: 'import',
                                range: [1, 4, 1, 10],
                                components: [{ name: 'import', range: [1, 4, 1, 10] }]
                            }],
                            nestedScopes: [
                                createRawFunction('inner', [2, 13, 2, 18], [2, 4, 8, 7], {
                                    variableDefinitions: [
                                        { name: 'm', range: [3, 8, 3, 9], components: [{ name: 'm', range: [3, 8, 3, 9] }] },
                                        { name: 'obj', range: [4, 8, 4, 11], components: [{ name: 'obj', range: [4, 8, 4, 11] }] }
                                    ],
                                    variableReferences: [{
                                        name: 'obj.bar',
                                        range: [5, 8, 5, 15],
                                        components: [
                                            { name: 'obj', range: [5, 8, 5, 11] },
                                            { name: 'bar', range: [5, 12, 5, 15] }
                                        ]
                                    }]
                                })
                            ]
                        })
                    ]
                }
            }))

            const sameScopeClashUri = h.registerFile(sameScopeClashPath, sameScopeClashSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('sameScopeClash', [0, 9, 0, 23], [0, 0, 5, 3], {
                            functionOrUnboundReferences: [
                                { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                                { name: 'clashFn', range: [2, 4, 2, 11], components: [{ name: 'clashFn', range: [2, 4, 2, 11] }] }
                            ],
                            nestedScopes: [
                                createRawFunction('clashFn', [3, 13, 3, 20], [3, 4, 4, 7])
                            ]
                        })
                    ]
                }
            }))

            const argDefaultsUri = h.registerFile(argDefaultsPath, argDefaultsSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('argDefaults', [0, 9, 0, 20], [0, 0, 16, 3], {
                            inputArgs: ['sObj', 'sCompact', 'sStruct', 'sUnknown'],
                            argumentsBlocks: [
                                { range: [1, 4, 5, 7] },
                                { range: [6, 4, 6, 41] }
                            ],
                            variableDefinitions: [
                                { name: 'sObj', range: [2, 8, 2, 12], components: [{ name: 'sObj', range: [2, 8, 2, 12] }] },
                                { name: 'sStruct', range: [3, 8, 3, 15], components: [{ name: 'sStruct', range: [3, 8, 3, 15] }] },
                                { name: 'sUnknown', range: [4, 8, 4, 16], components: [{ name: 'sUnknown', range: [4, 8, 4, 16] }] },
                                { name: 'sCompact', range: [6, 15, 6, 23], components: [{ name: 'sCompact', range: [6, 15, 6, 23] }] },
                                {
                                    name: 'sObj.field',
                                    range: [7, 4, 7, 14],
                                    components: [
                                        { name: 'sObj', range: [7, 4, 7, 8] },
                                        { name: 'field', range: [7, 9, 7, 14] }
                                    ]
                                },
                                {
                                    name: 'sCompact.field',
                                    range: [9, 4, 9, 18],
                                    components: [
                                        { name: 'sCompact', range: [9, 4, 9, 12] },
                                        { name: 'field', range: [9, 13, 9, 18] }
                                    ]
                                },
                                {
                                    name: 'sStruct.field',
                                    range: [11, 4, 11, 17],
                                    components: [
                                        { name: 'sStruct', range: [11, 4, 11, 11] },
                                        { name: 'field', range: [11, 12, 11, 17] }
                                    ]
                                },
                                {
                                    name: 'sUnknown.field',
                                    range: [13, 4, 13, 18],
                                    components: [
                                        { name: 'sUnknown', range: [13, 4, 13, 12] },
                                        { name: 'field', range: [13, 13, 13, 18] }
                                    ]
                                }
                            ],
                            variableReferences: [
                                {
                                    name: 'sObj.field',
                                    range: [8, 9, 8, 19],
                                    components: [
                                        { name: 'sObj', range: [8, 9, 8, 13] },
                                        { name: 'field', range: [8, 14, 8, 19] }
                                    ]
                                },
                                {
                                    name: 'sCompact.field',
                                    range: [10, 9, 10, 23],
                                    components: [
                                        { name: 'sCompact', range: [10, 9, 10, 17] },
                                        { name: 'field', range: [10, 18, 10, 23] }
                                    ]
                                },
                                {
                                    name: 'sStruct.field',
                                    range: [12, 9, 12, 22],
                                    components: [
                                        { name: 'sStruct', range: [12, 9, 12, 16] },
                                        { name: 'field', range: [12, 17, 12, 22] }
                                    ]
                                },
                                {
                                    name: 'sUnknown.field',
                                    range: [14, 9, 14, 23],
                                    components: [
                                        { name: 'sUnknown', range: [14, 9, 14, 17] },
                                        { name: 'field', range: [14, 18, 14, 23] }
                                    ]
                                }
                            ]
                        })
                    ]
                }
            }))

            return { h, pkgClsUri, rootClsUri, pkgFnUri, nestedStepsUri, sameScopeClashUri, argDefaultsUri }
        }

        // 1. Unknown release (`null`): R3 #2 Steps 6 (obj.bar), 7 (Foo.stat) AND R3 #5 (same-scope clashFn)
        //    fail closed as `unsupported` because R2019a vs R2019b+ diverge; `?Foo` ignores imports and resolves root `Foo`.
        const unknownEnv = buildHarnessForEnv(null)
        const unknownMetaRes = await unknownEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: unknownEnv.nestedStepsUri }, position: Position.create(3, 14) },
            unknownEnv.h.documentManager
        )
        assert.strictEqual(unknownMetaRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(unknownMetaRes.locations[0].uri), canonicalFileKey(unknownEnv.rootClsUri))

        const unknownVarRes = await unknownEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: unknownEnv.nestedStepsUri }, position: Position.create(5, 13) },
            unknownEnv.h.documentManager
        )
        assert.strictEqual(unknownVarRes.status, 'unsupported')

        const unknownClassRefRes = await unknownEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: unknownEnv.nestedStepsUri }, position: Position.create(6, 13) },
            unknownEnv.h.documentManager
        )
        assert.strictEqual(unknownClassRefRes.status, 'unsupported')

        const unknownClashRes = await unknownEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: unknownEnv.sameScopeClashUri }, position: Position.create(2, 6) },
            unknownEnv.h.documentManager
        )
        assert.strictEqual(unknownClashRes.status, 'unsupported')

        // 2. Known R2026b: Steps 6/7 resolve to `+pkg/Foo.m`; `?Foo` ignores imports and resolves root `Foo.m`; same-scope clashFn reports `ambiguous`!
        sinon.restore()
        const r2026bEnv = buildHarnessForEnv({
            namelengthmax: 63,
            release: 'R2026b',
            isR2019bOrLater: true,
            isCaseInsensitiveFs: true,
            loadedSimulinkModels: new Set()
        })
        const r26MetaRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.nestedStepsUri }, position: Position.create(3, 14) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(r26MetaRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(r26MetaRes.locations[0].uri), canonicalFileKey(r2026bEnv.rootClsUri))

        const r26VarRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.nestedStepsUri }, position: Position.create(5, 13) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(r26VarRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(r26VarRes.locations[0].uri), canonicalFileKey(r2026bEnv.pkgClsUri))
        assert.strictEqual(r26VarRes.locations[0].range.start.line, 2)

        const r26ClassRefRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.nestedStepsUri }, position: Position.create(6, 13) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(r26ClassRefRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(r26ClassRefRes.locations[0].uri), canonicalFileKey(r2026bEnv.pkgClsUri))
        assert.strictEqual(r26ClassRefRes.locations[0].range.start.line, 6)

        const r26ClashRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.sameScopeClashUri }, position: Position.create(2, 6) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(r26ClashRes.status, 'ambiguous')

        // 3. R3 #3: `arguments` block defaults & unresolved non-struct types
        const argObjRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.argDefaultsUri }, position: Position.create(8, 16) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(argObjRes.status, 'unsupported')

        const argCompactRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.argDefaultsUri }, position: Position.create(10, 20) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(argCompactRes.status, 'unsupported')

        const argStructRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.argDefaultsUri }, position: Position.create(12, 19) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(argStructRes.status, 'resolved')
        assert.strictEqual(argStructRes.locations[0].range.start.line, 11)

        const argUnknownRes = await r2026bEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2026bEnv.argDefaultsUri }, position: Position.create(14, 20) },
            r2026bEnv.h.documentManager
        )
        assert.strictEqual(argUnknownRes.status, 'unsupported')

        // 4. Known R2019a: same-scope exact import shadows nested `clashFn` -> resolves to `+pkg/clashFn.m`
        sinon.restore()
        const r2019aEnv = buildHarnessForEnv({
            namelengthmax: 63,
            release: 'R2019a',
            isR2019bOrLater: false,
            isCaseInsensitiveFs: true,
            loadedSimulinkModels: new Set()
        })
        const r19ClashRes = await r2019aEnv.h.provider.resolveDefinitionStatusForDocument(
            { textDocument: { uri: r2019aEnv.sameScopeClashUri }, position: Position.create(2, 6) },
            r2019aEnv.h.documentManager
        )
        assert.strictEqual(r19ClashRes.status, 'resolved')
        assert.strictEqual(canonicalFileKey(r19ClashRes.locations[0].uri), canonicalFileKey(r2019aEnv.pkgFnUri))
    })

    describe('V9 resolution', () => {
        it('returns metadata-backed external target for an inherited method with no defining file', async () => {
            const wsDir = path.join(tempDir, 'v9_inherited_ws')
            const extDir = path.join(tempDir, 'v9_inherited_ext')
            await fs.mkdir(wsDir, { recursive: true })
            await fs.mkdir(extDir, { recursive: true })
            const extSubPath = path.join(extDir, 'ExtChild.m')
            await fs.writeFile(extSubPath, 'classdef ExtChild < HiddenBase\nend\n')

            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                pathMap: {
                    ExtChild: extSubPath
                },
                externalMetadata: {
                    ExtChild: {
                        name: 'ExtChild',
                        isAbstract: false,
                        isSealed: false,
                        restrictsSubclassing: false,
                        directSuperclasses: ['HiddenBase'],
                        transitiveSuperclasses: ['HiddenBase'],
                        abstractMethods: [],
                        abstractProperties: [],
                        methods: [{
                            name: 'inheritedOp',
                            definingClass: 'HiddenBase',
                            isAbstract: false,
                            isSealed: false,
                            isStatic: false,
                            access: 'public'
                        }],
                        properties: []
                    }
                }
            })

            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = 'function caller()\n    ExtChild.inheritedOp();\nend\n'
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [{
                                name: 'ExtChild.inheritedOp',
                                range: [1, 4, 1, 24],
                                components: [
                                    { name: 'ExtChild', range: [1, 4, 1, 12] },
                                    { name: 'inheritedOp', range: [1, 13, 1, 24] }
                                ]
                            }]
                        })
                    ]
                }
            }))

            const res = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 16) },
                h.documentManager
            )
            assert.strictEqual(res.status, 'external')
            assert.deepStrictEqual(JSON.parse(JSON.stringify(res.externalTarget)), {
                origin: 'metadata',
                qualifiedName: 'HiddenBase.inheritedOp',
                kind: 'method'
            })
            assert.deepStrictEqual(res.locations, [])
        })

        it('keeps a skipped workspace class local instead of fabricating an external metadata target', async () => {
            const wsDir = path.join(tempDir, 'v9_skipped_ws')
            await fs.mkdir(wsDir, { recursive: true })
            const skippedPath = path.join(wsDir, 'HugeBase.m')
            const skippedUri = toCanonicalFileUri(skippedPath)

            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                pathMap: {
                    HugeBase: skippedPath
                },
                externalMetadata: {
                    HugeBase: {
                        name: 'HugeBase',
                        isAbstract: false,
                        isSealed: false,
                        restrictsSubclassing: false,
                        directSuperclasses: [],
                        transitiveSuperclasses: [],
                        abstractMethods: [],
                        abstractProperties: [],
                        methods: [],
                        properties: []
                    }
                }
            })
            h.fileInfoIndex.markFileSkipped(skippedUri, 'exceeds maxFileSizeForAnalysis')

            const subPath = path.join(wsDir, 'SubOfHuge.m')
            const subSrc = 'classdef SubOfHuge < HugeBase\nend\n'
            const subUri = h.registerFile(subPath, subSrc, createCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubOfHuge', range: [0, 9, 0, 18] },
                        range: [0, 0, 1, 3],
                        baseClasses: [{ name: 'HugeBase', range: [0, 21, 0, 29] }],
                        properties: [],
                        methods: [],
                        enumerations: [],
                        eventsBlocks: [],
                        propertiesBlocks: [],
                        methodsBlocks: []
                    }
                }
            }))

            const baseRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: subUri }, position: Position.create(0, 23) },
                h.documentManager
            )
            assert.strictEqual(baseRes.status, 'not_found')
            assert.strictEqual(baseRes.externalTarget, undefined)
        })

        it('returns not_found instead of fabricating an external target on metadata error', async () => {
            const wsDir = path.join(tempDir, 'v9_meta_err_ws')
            await fs.mkdir(wsDir, { recursive: true })

            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                pathMap: {},
                externalMetadata: {
                    BrokenMeta: {
                        status: 'error',
                        className: 'BrokenMeta',
                        message: 'MATLAB metadata lookup failed.'
                    }
                }
            })

            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = 'function caller()\n    x = BrokenMeta();\nend\n'
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [{
                                name: 'BrokenMeta',
                                range: [1, 8, 1, 18],
                                components: [{ name: 'BrokenMeta', range: [1, 8, 1, 18] }]
                            }]
                        })
                    ]
                }
            }))

            const res = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 10) },
                h.documentManager
            )
            assert.strictEqual(res.status, 'not_found')
            assert.strictEqual(res.externalTarget, undefined)
        })

        it('keeps workspace definingClass local instead of fabricating metadata for inherited external member', async () => {
            const wsDir = path.join(tempDir, 'v9_inherited_ws_def')
            const extDir = path.join(tempDir, 'v9_inherited_ext_sub')
            await fs.mkdir(wsDir, { recursive: true })
            await fs.mkdir(extDir, { recursive: true })
            const wsBaseMex = path.join(wsDir, 'WsBase.mexw64')
            const extSubPath = path.join(extDir, 'ExtSubOfWs.m')
            await fs.writeFile(wsBaseMex, '')
            await fs.writeFile(extSubPath, 'classdef ExtSubOfWs < WsBase\nend\n')

            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                pathMap: {
                    ExtSubOfWs: extSubPath,
                    WsBase: wsBaseMex
                },
                externalMetadata: {
                    ExtSubOfWs: {
                        name: 'ExtSubOfWs',
                        isAbstract: false,
                        isSealed: false,
                        restrictsSubclassing: false,
                        directSuperclasses: ['WsBase'],
                        transitiveSuperclasses: ['WsBase'],
                        abstractMethods: [],
                        abstractProperties: [],
                        methods: [{
                            name: 'inheritedOp',
                            definingClass: 'WsBase',
                            isAbstract: false,
                            isSealed: false,
                            isStatic: false,
                            access: 'public'
                        }],
                        properties: []
                    }
                }
            })

            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = 'function caller()\n    ExtSubOfWs.inheritedOp();\nend\n'
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [{
                                name: 'ExtSubOfWs.inheritedOp',
                                range: [1, 4, 1, 26],
                                components: [
                                    { name: 'ExtSubOfWs', range: [1, 4, 1, 14] },
                                    { name: 'inheritedOp', range: [1, 15, 1, 26] }
                                ]
                            }]
                        })
                    ]
                }
            }))

            const res = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 18) },
                h.documentManager
            )
            assert.strictEqual(res.status, 'unsupported')
            assert.strictEqual(res.unsupportedCause, 'unverified_target')
            assert.strictEqual(res.externalTarget, undefined)
        })
    })

    describe('V9 identity', () => {
        it('serializes label, metadata external, and verified workspace candidates accurately', () => {
            const wsRoot = toCanonicalFileUri(path.join(tempDir, 'v9_cand_ws'))
            const localUri = toCanonicalFileUri(path.join(tempDir, 'v9_cand_ws', 'localFn.m'))
            const missingLocalUri = toCanonicalFileUri(path.join(tempDir, 'v9_cand_ws', 'unindexedFn.m'))
            const fileInfoIndex = new FileInfoIndex()
            const localSrc = 'function localFn()\nend\n'
            fileInfoIndex.parseAndStoreCodeInfo(localUri, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('localFn', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }), localSrc, 'a'.repeat(64))

            const isInWs = (uri: string): boolean => uri === localUri || uri === missingLocalUri || uri.startsWith(wsRoot)

            const tracker = new NavigationReadTracker(
                fileInfoIndex, undefined, sinon.createStubInstance(PathResolver), sinon.createStubInstance(MatlabLifecycleManager),
                0, 0, null
            )

            // 1. Bare label + metadata candidate -> exact label record (no files) + full metadata target
            const bareAndMeta = buildDefinitionFromOutcome(
                {
                    locations: [],
                    status: 'ambiguous',
                    ambiguityCodes: ['wildcard_import'],
                    candidates: [
                        { kind: 'label', label: 'pkgB.compute' },
                        {
                            kind: 'external',
                            label: 'MetaOnly',
                            externalTarget: { origin: 'metadata', qualifiedName: 'MetaOnly', kind: 'class' }
                        }
                    ]
                },
                tracker,
                isInWs
            )
            assert.ok('result' in bareAndMeta)
            assert.strictEqual(bareAndMeta.result.status, 'ambiguous')
            if (bareAndMeta.result.status === 'ambiguous') {
                assert.deepStrictEqual(bareAndMeta.result.files, [])
                assert.deepStrictEqual(JSON.parse(JSON.stringify(bareAndMeta.result.candidates)), [
                    { kind: 'label', label: 'pkgB.compute' },
                    {
                        kind: 'external',
                        label: 'MetaOnly',
                        externalTarget: { origin: 'metadata', qualifiedName: 'MetaOnly', kind: 'class' }
                    }
                ])
            }

            // 2. Real workspace candidate requires matching local entity
            const withLocal = buildDefinitionFromOutcome(
                {
                    locations: [],
                    status: 'ambiguous',
                    ambiguityCodes: ['import_scope'],
                    candidates: [
                        { kind: 'local', label: 'localFn', uri: localUri, range: Range.create(0, 9, 0, 16) },
                        { kind: 'label', label: 'pkgB.compute' }
                    ]
                },
                tracker,
                isInWs
            )
            assert.ok('result' in withLocal)
            assert.strictEqual(withLocal.result.status, 'ambiguous')
            if (withLocal.result.status === 'ambiguous') {
                assert.strictEqual(withLocal.result.files.length, 1)
                const [localFile] = withLocal.result.files
                assert.strictEqual(localFile.revision.uri, localUri)
                assert.strictEqual(localFile.entities.length, 1)
                assert.ok(!('uri' in localFile.entities[0]))
                assert.strictEqual(withLocal.result.candidates[0].kind, 'local')
                if (withLocal.result.candidates[0].kind === 'local') {
                    assert.strictEqual(withLocal.result.candidates[0].entityId, localFile.entities[0].id)
                }
                assert.deepStrictEqual(withLocal.result.candidates[1], { kind: 'label', label: 'pkgB.compute' })
            }

            const missingLocal = buildDefinitionFromOutcome(
                {
                    locations: [],
                    status: 'ambiguous',
                    ambiguityCodes: ['import_scope'],
                    candidates: [
                        { kind: 'local', label: 'unindexedFn', uri: missingLocalUri, range: Range.create(0, 9, 0, 20) }
                    ]
                },
                tracker,
                isInWs
            )
            assert.ok('missingSourceUris' in missingLocal)
            assert.deepStrictEqual(missingLocal.missingSourceUris, [missingLocalUri])

            const withoutCandidates = buildDefinitionFromOutcome(
                {
                    locations: [],
                    status: 'ambiguous',
                    ambiguityCodes: ['import_scope'],
                    candidates: []
                },
                tracker,
                isInWs
            )
            assert.deepStrictEqual(withoutCandidates, {
                result: {
                    status: 'ambiguous',
                    ambiguityCodes: ['import_scope'],
                    candidates: [],
                    files: []
                }
            })
        })

        it('preserves qualified wildcard candidate labels when a workspace binary conflicts with a local function', async () => {
            const wsDir = path.join(tempDir, 'v9_wc_label_ws')
            const pkgADir = path.join(wsDir, '+pkgA')
            const pkgBDir = path.join(wsDir, '+pkgB')
            await fs.mkdir(pkgADir, { recursive: true })
            await fs.mkdir(pkgBDir, { recursive: true })
            const pkgAFnPath = path.join(pkgADir, 'compute.m')
            const pkgBMexPath = path.join(pkgBDir, 'compute.mexw64')
            await fs.writeFile(pkgBMexPath, '')

            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                pathMap: {
                    'pkgA.compute': pkgAFnPath,
                    'pkgB.compute': pkgBMexPath
                }
            })
            h.registerFile(pkgAFnPath, 'function y = compute(x)\n    y = x;\nend\n', createCodeInfo({
                package: 'pkgA',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('compute', [0, 13, 0, 20], [0, 0, 2, 3])]
                }
            }))

            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = 'function caller()\n    import pkgA.*\n    import pkgB.*\n    compute(1);\nend\n'
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 9, 0, 15], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                                { name: 'import', range: [2, 4, 2, 10], components: [{ name: 'import', range: [2, 4, 2, 10] }] },
                                { name: 'compute', range: [3, 4, 3, 11], components: [{ name: 'compute', range: [3, 4, 3, 11] }] }
                            ]
                        })
                    ]
                }
            }))

            const res = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(3, 6) },
                h.documentManager
            )
            assert.strictEqual(res.status, 'ambiguous')
            assert.ok(res.candidates != null && res.candidates.length === 2)
            assert.deepStrictEqual(res.ambiguityCodes, ['wildcard_import'])
            assert.strictEqual(res.candidates[0].kind, 'local')
            assert.strictEqual(res.candidates[0].label, 'pkgA.compute')
            assert.deepStrictEqual(res.candidates[1], { kind: 'label', label: 'pkgB.compute' })
        })

        it('rejects malformed, empty-path authority, and query/fragment URIs in createFileExternalTarget', () => {
            for (const badUri of [
                'file://remote-host',
                'file:relative.m',
                'file:///C:/toolbox/foo.m?x=1',
                'file:///C:/toolbox/foo.m#L1',
                'untitled:Untitled-1'
            ]) {
                assert.throws(
                    () => createFileExternalTarget('RemoteSym', 'function', badUri),
                    /canonical file:\/\/ URI/
                )
            }
        })
    })

    describe('built-in fallback resolution', () => {
        it('resolves bare built-in calls and function handles to external builtin targets while keeping LSP definition locations empty', async () => {
            const wsDir = path.join(tempDir, 'builtin_basic_ws')
            await fs.mkdir(wsDir, { recursive: true })
            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                builtins: ['sin']
            })
            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = 'function y = caller(x)\n    y = sin(x);\n    f = @sin;\nend\n'
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 13, 0, 19], [0, 0, 3, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [
                                { name: 'x', range: [0, 20, 0, 21], components: [{ name: 'x', range: [0, 20, 0, 21] }] },
                                { name: 'y', range: [1, 4, 1, 5], components: [{ name: 'y', range: [1, 4, 1, 5] }] },
                                { name: 'f', range: [2, 4, 2, 5], components: [{ name: 'f', range: [2, 4, 2, 5] }] }
                            ],
                            functionOrUnboundReferences: [
                                { name: 'sin', range: [1, 8, 1, 11], components: [{ name: 'sin', range: [1, 8, 1, 11] }] },
                                { name: 'sin', range: [2, 9, 2, 12], components: [{ name: 'sin', range: [2, 9, 2, 12] }] }
                            ]
                        })
                    ]
                }
            }))

            const callRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 9) },
                h.documentManager
            )
            assert.strictEqual(callRes.status, 'external')
            assert.deepStrictEqual(callRes.locations, [])
            assert.deepStrictEqual(JSON.parse(JSON.stringify(callRes.externalTarget)), {
                origin: 'builtin',
                qualifiedName: 'sin',
                kind: 'builtin'
            })

            const handleRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(2, 10) },
                h.documentManager
            )
            assert.strictEqual(handleRes.status, 'external')
            assert.deepStrictEqual(handleRes.locations, [])
            assert.deepStrictEqual(JSON.parse(JSON.stringify(handleRes.externalTarget)), {
                origin: 'builtin',
                qualifiedName: 'sin',
                kind: 'builtin'
            })

            const lspLocs = await h.provider.handleDefinitionRequest(
                { textDocument: { uri: callerUri }, position: Position.create(1, 9) },
                h.documentManager
            )
            assert.deepStrictEqual(lspLocs, [])
            assert.strictEqual(h.checkBuiltinsStub.callCount, 3)
        })

        it('preserves workspace, binary, local, and private shadowing precedence without invoking checkBuiltins', async () => {
            const wsDir = path.join(tempDir, 'builtin_shadow_ws')
            const privDir = path.join(wsDir, 'private')
            await fs.mkdir(privDir, { recursive: true })
            const wsSinPath = path.join(wsDir, 'sin.m')
            const wsMexPath = path.join(wsDir, 'cos.mexw64')
            const privTanPath = path.join(privDir, 'tan.m')
            await fs.writeFile(wsMexPath, '')

            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                pathMap: {
                    sin: wsSinPath,
                    cos: wsMexPath,
                    [path.join(privDir, 'tan')]: privTanPath
                },
                builtins: ['sin', 'cos', 'tan', 'exp']
            })
            const wsSinUri = h.registerFile(wsSinPath, 'function y = sin(x)\n    y = x;\nend\n', createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('sin', [0, 13, 0, 16], [0, 0, 2, 3])]
                }
            }), false)
            const privTanUri = h.registerFile(privTanPath, 'function y = tan(x)\n    y = x;\nend\n', createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [createRawFunction('tan', [0, 13, 0, 16], [0, 0, 2, 3])]
                }
            }), false)
            await fs.writeFile(privTanPath, 'function y = tan(x)\n    y = x;\nend\n', 'utf8')

            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = [
                'function y = caller(x)',
                '    y = sin(x) + cos(x) + tan(x) + exp(x);',
                'end',
                'function y = exp(x)',
                '    y = x;',
                'end'
            ].join('\n')
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 13, 0, 19], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [
                                { name: 'sin', range: [1, 8, 1, 11], components: [{ name: 'sin', range: [1, 8, 1, 11] }] },
                                { name: 'cos', range: [1, 17, 1, 20], components: [{ name: 'cos', range: [1, 17, 1, 20] }] },
                                { name: 'tan', range: [1, 26, 1, 29], components: [{ name: 'tan', range: [1, 26, 1, 29] }] },
                                { name: 'exp', range: [1, 35, 1, 38], components: [{ name: 'exp', range: [1, 35, 1, 38] }] }
                            ]
                        }),
                        createRawFunction('exp', [3, 13, 3, 16], [3, 0, 5, 3], { isPublic: false })
                    ]
                }
            }))

            const wsRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 9) },
                h.documentManager
            )
            assert.strictEqual(wsRes.status, 'resolved')
            assert.strictEqual(canonicalFileKey(wsRes.locations[0].uri), canonicalFileKey(wsSinUri))

            const mexRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 18) },
                h.documentManager
            )
            assert.strictEqual(mexRes.status, 'unsupported')
            assert.strictEqual(mexRes.unsupportedCause, 'unverified_target')

            const privRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 27) },
                h.documentManager
            )
            assert.strictEqual(privRes.status, 'resolved')
            assert.strictEqual(canonicalFileKey(privRes.locations[0].uri), canonicalFileKey(privTanUri))

            const localRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 36) },
                h.documentManager
            )
            assert.strictEqual(localRes.status, 'resolved')
            assert.strictEqual(canonicalFileKey(localRes.locations[0].uri), canonicalFileKey(callerUri))
            assert.strictEqual(localRes.locations[0].range.start.line, 3)

            assert.strictEqual(h.checkBuiltinsStub.callCount, 0)
        })

        it('does not apply built-in fallback to dotted prefixes, qualified names, or sessions with skipBuiltinFallback', async () => {
            const wsDir = path.join(tempDir, 'builtin_guards_ws')
            await fs.mkdir(wsDir, { recursive: true })
            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                builtins: ['sin']
            })
            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = [
                'function caller(x)',
                '    sin.foo(x);',
                '    pkg.sin(x);',
                '    sin(x);',
                'end'
            ].join('\n')
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 9, 0, 15], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                {
                                    name: 'sin.foo',
                                    range: [1, 4, 1, 11],
                                    components: [
                                        { name: 'sin', range: [1, 4, 1, 7] },
                                        { name: 'foo', range: [1, 8, 1, 11] }
                                    ]
                                },
                                {
                                    name: 'pkg.sin',
                                    range: [2, 4, 2, 11],
                                    components: [
                                        { name: 'pkg', range: [2, 4, 2, 7] },
                                        { name: 'sin', range: [2, 8, 2, 11] }
                                    ]
                                },
                                {
                                    name: 'sin',
                                    range: [3, 4, 3, 7],
                                    components: [{ name: 'sin', range: [3, 4, 3, 7] }]
                                }
                            ]
                        })
                    ]
                }
            }))

            // Cursor on `sin` in `sin.foo` (intermediate prefix) -> must NOT match bare built-in `sin`
            const prefixRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(1, 5) },
                h.documentManager
            )
            assert.strictEqual(prefixRes.status, 'not_found')

            // Cursor on `sin` in `pkg.sin` (qualified name) -> must NOT match bare built-in `sin`
            const qualRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(2, 9) },
                h.documentManager
            )
            assert.strictEqual(qualRes.status, 'not_found')

            // Session with skipBuiltinFallback=true -> skips built-in check on bare `sin(x)`
            const doc = h.documentManager.get(callerUri) ?? null
            const session = await h.provider.prepareTargetSession(callerUri, doc, h.documentManager, {
                skipBuiltinFallback: true
            })
            const skippedRes = await session.resolveAtPosition(Position.create(3, 5))
            assert.strictEqual(skippedRes.status, 'not_found')

            assert.strictEqual(h.checkBuiltinsStub.callCount, 0)
        })

        it('does not apply built-in function fallback to classReferences type annotations or dotted prefixes while still resolving bare call/handle syntax', async () => {
            const wsDir = path.join(tempDir, 'builtin_classref_guard_ws')
            await fs.mkdir(wsDir, { recursive: true })
            const h = makeTestHarness({
                workspaceRoots: [toCanonicalFileUri(wsDir)],
                builtins: ['sin', 'double'],
                externalMetadata: {
                    double: {
                        name: 'double',
                        isAbstract: false,
                        isSealed: false,
                        restrictsSubclassing: false,
                        directSuperclasses: [],
                        transitiveSuperclasses: [],
                        abstractMethods: [],
                        abstractProperties: [],
                        methods: [],
                        properties: []
                    }
                }
            })
            const callerPath = path.join(wsDir, 'caller.m')
            const callerSrc = [
                'function caller(x, obj)',
                '    arguments',
                '        x (1,1) double',
                '        obj (1,1) sin',
                '    end',
                '    s = sin.foo(x);',
                '    y = sin(x);',
                '    f = @sin;',
                'end'
            ].join('\n')
            const callerUri = h.registerFile(callerPath, callerSrc, createCodeInfo({
                classReferences: [
                    { name: 'double', range: [2, 16, 2, 22] },
                    { name: 'sin', range: [3, 18, 3, 21] },
                    { name: 'sin', range: [5, 8, 5, 11] },
                    { name: 'sin', range: [6, 8, 6, 11] },
                    { name: 'sin', range: [7, 9, 7, 12] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        createRawFunction('caller', [0, 9, 0, 15], [0, 0, 8, 3], {
                            inputArgs: ['x', 'obj']
                        })
                    ]
                }
            }))

            // Real built-in class metadata (`double`) in classReferences still resolves as metadata class
            const doubleTypeRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(2, 18) },
                h.documentManager
            )
            assert.strictEqual(doubleTypeRes.status, 'external')
            assert.deepStrictEqual(JSON.parse(JSON.stringify(doubleTypeRes.externalTarget)), {
                origin: 'metadata',
                qualifiedName: 'double',
                kind: 'class'
            })

            // Built-in function (`sin`) in arguments type annotation MUST NOT resolve as a built-in
            const sinTypeRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(3, 19) },
                h.documentManager
            )
            assert.strictEqual(sinTypeRes.status, 'not_found')

            // Dotted classRef prefix (`sin` in `sin.foo(x)`) MUST NOT resolve as bare built-in `sin`
            const sinPrefixRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(5, 9) },
                h.documentManager
            )
            assert.strictEqual(sinPrefixRes.status, 'not_found')
            assert.strictEqual(h.checkBuiltinsStub.callCount, 0)

            // Bare call `sin(x)` and handle `@sin` recorded in classReferences still resolve as built-in `sin`
            const sinCallRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(6, 9) },
                h.documentManager
            )
            assert.strictEqual(sinCallRes.status, 'external')
            assert.deepStrictEqual(JSON.parse(JSON.stringify(sinCallRes.externalTarget)), {
                origin: 'builtin',
                qualifiedName: 'sin',
                kind: 'builtin'
            })

            const sinHandleRes = await h.provider.resolveDefinitionStatusForDocument(
                { textDocument: { uri: callerUri }, position: Position.create(7, 10) },
                h.documentManager
            )
            assert.strictEqual(sinHandleRes.status, 'external')
            assert.deepStrictEqual(JSON.parse(JSON.stringify(sinHandleRes.externalTarget)), {
                origin: 'builtin',
                qualifiedName: 'sin',
                kind: 'builtin'
            })
            assert.strictEqual(h.checkBuiltinsStub.callCount, 2)
        })
    })
})
