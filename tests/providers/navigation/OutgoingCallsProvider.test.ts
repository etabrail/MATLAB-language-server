// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import Indexer from '../../../src/indexing/Indexer'
import WorkspaceIndexer from '../../../src/indexing/WorkspaceIndexer'
import { ExternalClassMetadata, ExternalClassMetadataProvider } from '../../../src/indexing/ClassHierarchyIndex'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../../src/notifications/NotificationService'
import DefinitionProvider from '../../../src/providers/navigation/DefinitionProvider'
import OutgoingCallsProvider from '../../../src/providers/navigation/OutgoingCallsProvider'
import PathResolver, { PathResolutionResult } from '../../../src/providers/navigation/PathResolver'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../../src/utils/CanonicalUriUtils'

function makeHarness (options: {
    matlabAvailable?: boolean
    envInfo?: RenameEnvironmentInfo | null
    workspaceRoots?: string[]
    externalMetadata?: Record<string, ExternalClassMetadata>
    builtins?: readonly string[]
} = {}) {
    const fileInfoIndex = new FileInfoIndex()
    const matlabLifecycleManager = new MatlabLifecycleManager()
    sinon.stub(NotificationService, 'sendNotification')
    sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves(
        options.matlabAvailable === false ? null : ({} as MatlabConnection)
    )

    const openDocs = new Map<string, TextDocument>()
    const documentManager = new TextDocuments(TextDocument)
    sinon.stub(documentManager, 'get').callsFake((uri: string) => openDocs.get(canonicalFileKey(uri)))
    sinon.stub(documentManager, 'all').callsFake(() => Array.from(openDocs.values()))

    const pathMap = new Map<string, PathResolutionResult>()
    const resolvePathDetailedStub = sinon.stub().callsFake(async (expr: string) => {
        const hit = pathMap.get(expr)
        if (hit != null) {
            return hit
        }
        return { status: 'not_found' as const }
    })
    const builtinSet = new Set(options.builtins ?? [])
    const checkBuiltinsStub = sinon.stub().callsFake(async (names: readonly string[]) => {
        return new Set(names.filter(n => builtinSet.has(n)))
    })
    const pathResolver = {
        resolvePathDetailed: resolvePathDetailedStub,
        checkBuiltins: checkBuiltinsStub
    } as unknown as PathResolver

    const documentIndexer = {
        ensureDocumentParsed: sinon.stub().resolves(true),
        ensureAllOpenDocumentsParsed: sinon.stub().resolves(true),
        ensureDocumentIndexIsUpdated: sinon.stub().resolves(true),
        ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true)
    } as unknown as DocumentIndexer

    const indexer = {
        indexFileFromDisk: sinon.stub().resolves(true),
        indexFile: sinon.stub().resolves(true),
        indexFolders: sinon.stub().resolves()
    } as unknown as Indexer

    const workspaceRoots = (options.workspaceRoots ?? ['/repo']).map(p => toCanonicalFileUri(p))
    const workspaceIndexer = {
        awaitPendingMutations: sinon.stub().resolves(),
        getWorkspaceFolderUris: () => workspaceRoots,
        indexClassFolderSiblings: sinon.stub().resolves()
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        getPathEpoch: () => 1,
        ensurePathReady: sinon.stub().resolves(1)
    } as unknown as PathSynchronizer

    const externalMetadataProvider: ExternalClassMetadataProvider = {
        getMetadata: async (className: string) => {
            const meta = options.externalMetadata?.[className]
            if (meta != null) {
                return { status: 'ok', metadata: meta }
            }
            return { status: 'not_found' }
        },
        invalidateCache: () => {}
    }

    const envInfo = options.envInfo === undefined
        ? {
                matlabRelease: 'R2026b',
                isR2019bOrLater: true,
                namelengthmax: 63,
                keywords: new Set<string>(),
                loadedSimulinkModels: new Set<string>()
            }
        : options.envInfo
    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => envInfo,
        invalidateSessionCache: () => {},
        invalidatePathCache: () => {}
    }

    const definitionProvider = new DefinitionProvider({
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

    const provider = new OutgoingCallsProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        definitionProvider
    })

    const addFile = (fsPath: string, text: string, codeInfo: CodeInfo, open = true): string => {
        const uri = toCanonicalFileUri(fsPath)
        const doc = TextDocument.create(uri, 'matlab', 1, text)
        if (open) {
            openDocs.set(canonicalFileKey(uri), doc)
        }
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, text)
        return uri
    }

    const registerPath = (expr: string, fsPath: string): void => {
        const uri = toCanonicalFileUri(fsPath)
        const normFs = tryGetNormalizedFsPath(uri) ?? fsPath
        pathMap.set(expr, { status: 'resolved', uri, fsPath: normFs })
    }

    return {
        provider,
        fileInfoIndex,
        documentManager,
        resolvePathDetailedStub,
        checkBuiltinsStub,
        addFile,
        registerPath
    }
}

describe('OutgoingCallsProvider (Wave 10)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('resolves local helpers, package calls, handles, deduplicates fromRanges, excludes nested function bodies, and memoizes PathResolver lookups', async () => {
        const h = makeHarness()

        const helperText = [
            'function p = dbToPower(x)',
            'p = 10 .^ (x ./ 10);',
            'end'
        ].join('\n')
        h.addFile('/repo/+aa/dbToPower.m', helperText, {
            package: 'aa',
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: false,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [{
                    declarationNameId: { name: 'dbToPower', range: [0, 13, 0, 22] },
                    range: [0, 0, 2, 3],
                    isPublic: true,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    inputArgs: ['x'],
                    outputArgs: ['p'],
                    argumentsBlocks: []
                }]
            }
        }, false)
        h.registerPath('aa.dbToPower', '/repo/+aa/dbToPower.m')
        h.registerPath('zeros', '/matlab/toolbox/matlab/elmat/zeros.m')

        const callerText = [
            'function y = mainFn(a)',
            '    p1 = aa.dbToPower(a);',
            '    p2 = aa.dbToPower(a + 1);',
            '    y = localHelper(p1 + p2);',
            '    fn = @localHelper;',
            '    z = nestedHelper(y);',
            '    g = @(t) localHelper(t);',
            '    function r = nestedHelper(v)',
            '        r = zeros(1, v);',
            '    end',
            'end',
            'function out = localHelper(x)',
            '    out = x;',
            'end'
        ].join('\n')

        const callerUri = h.addFile('/repo/mainFn.m', callerText, {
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
                functionScopes: [
                    {
                        declarationNameId: { name: 'mainFn', range: [0, 13, 0, 19] },
                        range: [0, 0, 10, 3],
                        isPublic: true,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [
                            { name: 'p1', range: [1, 4, 1, 6], components: [{ name: 'p1', range: [1, 4, 1, 6] }] },
                            { name: 'p2', range: [2, 4, 2, 6], components: [{ name: 'p2', range: [2, 4, 2, 6] }] },
                            { name: 'fn', range: [4, 4, 4, 6], components: [{ name: 'fn', range: [4, 4, 4, 6] }] },
                            { name: 'g', range: [6, 4, 6, 5], components: [{ name: 'g', range: [6, 4, 6, 5] }] }
                        ],
                        variableReferences: [],
                        functionOrUnboundReferences: [
                            {
                                name: 'aa.dbToPower',
                                range: [1, 9, 1, 21],
                                components: [
                                    { name: 'aa', range: [1, 9, 1, 11] },
                                    { name: 'dbToPower', range: [1, 12, 1, 21] }
                                ]
                            },
                            {
                                name: 'aa.dbToPower',
                                range: [2, 9, 2, 21],
                                components: [
                                    { name: 'aa', range: [2, 9, 2, 11] },
                                    { name: 'dbToPower', range: [2, 12, 2, 21] }
                                ]
                            },
                            {
                                name: 'localHelper',
                                range: [3, 8, 3, 19],
                                components: [{ name: 'localHelper', range: [3, 8, 3, 19] }]
                            },
                            {
                                name: 'localHelper',
                                range: [4, 10, 4, 21],
                                components: [{ name: 'localHelper', range: [4, 10, 4, 21] }]
                            },
                            {
                                name: 'nestedHelper',
                                range: [5, 8, 5, 20],
                                components: [{ name: 'nestedHelper', range: [5, 8, 5, 20] }]
                            },
                            {
                                name: 'localHelper',
                                range: [6, 13, 6, 24],
                                components: [{ name: 'localHelper', range: [6, 13, 6, 24] }]
                            }
                        ],
                        globals: [],
                        nestedScopes: [{
                            declarationNameId: { name: 'nestedHelper', range: [7, 17, 7, 29] },
                            range: [7, 4, 9, 7],
                            isPublic: false,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [{
                                name: 'zeros',
                                range: [8, 12, 8, 17],
                                components: [{ name: 'zeros', range: [8, 12, 8, 17] }]
                            }],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: ['v'],
                            outputArgs: ['r'],
                            argumentsBlocks: []
                        }],
                        inputArgs: ['a'],
                        outputArgs: ['y'],
                        argumentsBlocks: []
                    },
                    {
                        declarationNameId: { name: 'localHelper', range: [11, 15, 11, 26] },
                        range: [11, 0, 13, 3],
                        isPublic: false,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        nestedScopes: [],
                        inputArgs: ['x'],
                        outputArgs: ['out'],
                        argumentsBlocks: []
                    }
                ]
            }
        })

        const result = await h.provider.handleOutgoingCallsWithStatusRequest({
            textDocument: { uri: callerUri },
            position: Position.create(0, 14)
        }, h.documentManager)

        assert.strictEqual(result.status, 'complete')
        assert.strictEqual(result.reason, undefined)
        assert.strictEqual(result.caller?.qualifiedName, 'mainFn')
        assert.strictEqual(result.caller?.kind, 'function')
        assert.strictEqual(result.unresolvedCalls.length, 0)
        // Nested function's `zeros` call must NOT be attributed to outer `mainFn`
        assert.strictEqual(result.externalCallees.length, 0)

        const byName = new Map(result.workspaceCallees.map(c => [c.qualifiedName, c]))
        const dbCall = byName.get('aa.dbToPower')
        assert.ok(dbCall != null, 'Expected aa.dbToPower callee')
        assert.strictEqual(dbCall.kind, 'function')
        assert.strictEqual(dbCall.fromRanges.length, 2, 'Must preserve both call-site fromRanges')
        assert.deepStrictEqual(dbCall.edgeKinds, ['direct_call'])

        const localCall = byName.get('mainFn/localHelper')
        assert.ok(localCall != null, 'Expected localHelper callee')
        assert.strictEqual(localCall.kind, 'local_function')
        assert.strictEqual(localCall.fromRanges.length, 3, 'Includes direct call, @handle, and anonymous-closure call')
        assert.deepStrictEqual(localCall.edgeKinds, ['direct_call', 'function_handle'])

        const nestedCall = byName.get('mainFn/nestedHelper')
        assert.ok(nestedCall != null, 'Expected nestedHelper callee')
        assert.strictEqual(nestedCall.kind, 'nested_function')
        assert.strictEqual(nestedCall.fromRanges.length, 1)

        // Verify PathResolver memoization: `aa.dbToPower` resolved at most once
        const dbLookups = h.resolvePathDetailedStub.getCalls().filter(c => c.args[0] === 'aa.dbToPower')
        assert.strictEqual(dbLookups.length, 1)
    })

    it('extracts arguments block validators and default-value calls, plus distinguishes literal vs dynamic feval/str2func/eval and indirect handle invocations', async () => {
        const h = makeHarness()

        const defaultCfgText = 'function c = defaultCfg()\nc = struct();\nend\n'
        h.addFile('/repo/defaultCfg.m', defaultCfgText, {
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
                functionScopes: [{
                    declarationNameId: { name: 'defaultCfg', range: [0, 13, 0, 23] },
                    range: [0, 0, 2, 3],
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
                    outputArgs: ['c'],
                    argumentsBlocks: []
                }]
            }
        }, false)
        h.registerPath('defaultCfg', '/repo/defaultCfg.m')
        h.registerPath('mustBePositive', '/matlab/toolbox/matlab/validators/mustBePositive.m')

        const callerText = [
            'function out = runTask(x, cfg, dynName)',
            '    arguments',
            '        x (1,1) double {mustBePositive}',
            '        cfg = defaultCfg()',
            '        dynName',
            '    end',
            '    h = str2func(\'localWork\');',
            '    out = feval(\'localWork\', x);',
            '    out = h(out);',
            '    feval(dynName, out);',
            '    eval(\'out = out + 1;\');',
            'end',
            'function y = localWork(v)',
            '    y = v;',
            'end'
        ].join('\n')

        const callerUri = h.addFile('/repo/runTask.m', callerText, {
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
                functionScopes: [
                    {
                        declarationNameId: { name: 'runTask', range: [0, 15, 0, 22] },
                        range: [0, 0, 11, 3],
                        isPublic: true,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [
                            { name: 'h', range: [6, 4, 6, 5], components: [{ name: 'h', range: [6, 4, 6, 5] }] },
                            { name: 'out', range: [7, 4, 7, 7], components: [{ name: 'out', range: [7, 4, 7, 7] }] },
                            { name: 'out', range: [8, 4, 8, 7], components: [{ name: 'out', range: [8, 4, 8, 7] }] }
                        ],
                        variableReferences: [
                            { name: 'h', range: [8, 10, 8, 11], components: [{ name: 'h', range: [8, 10, 8, 11] }] }
                        ],
                        functionOrUnboundReferences: [
                            { name: 'str2func', range: [6, 8, 6, 16], components: [{ name: 'str2func', range: [6, 8, 6, 16] }] },
                            { name: 'feval', range: [7, 10, 7, 15], components: [{ name: 'feval', range: [7, 10, 7, 15] }] },
                            { name: 'feval', range: [9, 4, 9, 9], components: [{ name: 'feval', range: [9, 4, 9, 9] }] },
                            { name: 'eval', range: [10, 4, 10, 8], components: [{ name: 'eval', range: [10, 4, 10, 8] }] }
                        ],
                        globals: [],
                        nestedScopes: [],
                        inputArgs: ['x', 'cfg', 'dynName'],
                        outputArgs: ['out'],
                        argumentsBlocks: [{ range: [1, 4, 5, 7] }]
                    },
                    {
                        declarationNameId: { name: 'localWork', range: [12, 13, 12, 22] },
                        range: [12, 0, 14, 3],
                        isPublic: false,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        nestedScopes: [],
                        inputArgs: ['v'],
                        outputArgs: ['y'],
                        argumentsBlocks: []
                    }
                ]
            }
        })

        const result = await h.provider.handleOutgoingCallsWithStatusRequest({
            textDocument: { uri: callerUri },
            position: Position.create(0, 16)
        }, h.documentManager)

        assert.strictEqual(result.status, 'partial')
        assert.ok(result.reason != null && result.reason.includes('unresolved'))

        // Arguments default call `defaultCfg()` -> workspace callee
        const defaultCfgCallee = result.workspaceCallees.find(c => c.qualifiedName === 'defaultCfg')
        assert.ok(defaultCfgCallee != null, 'Expected defaultCfg() from arguments block')
        assert.deepStrictEqual(defaultCfgCallee.edgeKinds, ['direct_call'])

        // `str2func('localWork')` -> function_handle, `feval('localWork', x)` -> dynamic_literal_call
        const localWorkCallee = result.workspaceCallees.find(c => c.qualifiedName === 'runTask/localWork')
        assert.ok(localWorkCallee != null, 'Expected literal str2func/feval target localWork')
        assert.deepStrictEqual(localWorkCallee.edgeKinds, ['dynamic_literal_call', 'function_handle'])

        // Validator `mustBePositive` -> external callee with arguments_validator edge
        const validatorCallee = result.externalCallees.find(c => c.qualifiedName === 'mustBePositive')
        assert.ok(validatorCallee != null, 'Expected mustBePositive from arguments validator')
        assert.deepStrictEqual(validatorCallee.edgeKinds, ['arguments_validator'])

        // Unresolved kinds: indirect_handle_call (`h(out)`), dynamic_dispatch (`feval(dynName, out)`), eval_taint (`eval(...)`)
        const unresolvedKinds = new Set(result.unresolvedCalls.map(u => u.kind))
        assert.ok(unresolvedKinds.has('indirect_handle_call'), 'Expected indirect_handle_call for h(out)')
        assert.ok(unresolvedKinds.has('dynamic_dispatch'), 'Expected dynamic_dispatch for feval(dynName, out)')
        assert.ok(unresolvedKinds.has('eval_taint'), 'Expected eval_taint for eval(...)')
    })

    it('distinguishes typed instance methods (virtual vs superclass), skips struct/property array indexing, and flags untyped receiver calls', async () => {
        const h = makeHarness()

        const baseText = [
            'classdef BaseSvc',
            '    properties',
            '        data',
            '    end',
            '    methods',
            '        function y = compute(obj, x)',
            '            y = x;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        h.addFile('/repo/BaseSvc.m', baseText, {
            package: '',
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [],
                classScope: {
                    declarationNameId: { name: 'BaseSvc', range: [0, 9, 0, 16] },
                    range: [0, 0, 9, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                    methodsBlocks: [{ name: 'methods', range: [4, 4, 8, 7] }],
                    eventsBlocks: [],
                    enumerationsBlocks: [],
                    properties: [{ name: 'data', range: [2, 8, 2, 12], isPublic: true }],
                    enumerations: [],
                    nestedScopes: [{
                        declarationNameId: { name: 'compute', range: [5, 21, 5, 28] },
                        range: [5, 8, 7, 11],
                        isPublic: true,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        nestedScopes: [],
                        inputArgs: ['obj', 'x'],
                        outputArgs: ['y'],
                        argumentsBlocks: []
                    }]
                }
            }
        }, false)
        h.registerPath('BaseSvc', '/repo/BaseSvc.m')

        const subText = [
            'classdef SubSvc < BaseSvc',
            '    methods',
            '        function y = run(obj, cfg, unknownObj)',
            '            y = obj.compute(1);',
            '            z = obj.compute@BaseSvc(2);',
            '            d = obj.data(1);',
            '            if isfield(cfg, \'arr\')',
            '                v = cfg.arr(1);',
            '            end',
            '            w = unknownObj.mystery(3);',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const subUri = h.addFile('/repo/SubSvc.m', subText, {
            package: '',
            sections: [],
            classReferences: [{ name: 'BaseSvc', range: [0, 18, 0, 25] }],
            conditionalBlocks: [],
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [],
                classScope: {
                    declarationNameId: { name: 'SubSvc', range: [0, 9, 0, 15] },
                    range: [0, 0, 12, 3],
                    isPublic: true,
                    baseClasses: [{ name: 'BaseSvc', range: [0, 18, 0, 25] }],
                    propertiesBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [1, 4, 11, 7] }],
                    eventsBlocks: [],
                    enumerationsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [{
                        declarationNameId: { name: 'run', range: [2, 21, 2, 24] },
                        range: [2, 8, 10, 11],
                        isPublic: true,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [],
                        variableReferences: [
                            {
                                name: 'obj.compute',
                                range: [3, 16, 3, 27],
                                components: [
                                    { name: 'obj', range: [3, 16, 3, 19] },
                                    { name: 'compute', range: [3, 20, 3, 27] }
                                ]
                            },
                            {
                                name: 'obj.compute',
                                range: [4, 16, 4, 27],
                                components: [
                                    { name: 'obj', range: [4, 16, 4, 19] },
                                    { name: 'compute', range: [4, 20, 4, 27] }
                                ]
                            },
                            {
                                name: 'obj.data',
                                range: [5, 16, 5, 24],
                                components: [
                                    { name: 'obj', range: [5, 16, 5, 19] },
                                    { name: 'data', range: [5, 20, 5, 24] }
                                ]
                            },
                            {
                                name: 'cfg.arr',
                                range: [7, 20, 7, 27],
                                components: [
                                    { name: 'cfg', range: [7, 20, 7, 23] },
                                    { name: 'arr', range: [7, 24, 7, 27] }
                                ]
                            },
                            {
                                name: 'unknownObj.mystery',
                                range: [9, 16, 9, 34],
                                components: [
                                    { name: 'unknownObj', range: [9, 16, 9, 26] },
                                    { name: 'mystery', range: [9, 27, 9, 34] }
                                ]
                            }
                        ],
                        functionOrUnboundReferences: [
                            {
                                name: 'isfield',
                                range: [6, 15, 6, 22],
                                components: [{ name: 'isfield', range: [6, 15, 6, 22] }],
                                firstArgIdName: 'cfg'
                            }
                        ],
                        globals: [],
                        nestedScopes: [],
                        inputArgs: ['obj', 'cfg', 'unknownObj'],
                        outputArgs: ['y'],
                        argumentsBlocks: []
                    }]
                }
            }
        })
        h.registerPath('isfield', '/matlab/toolbox/matlab/datatypes/isfield.m')

        const result = await h.provider.handleOutgoingCallsWithStatusRequest({
            textDocument: { uri: subUri },
            position: Position.create(2, 22)
        }, h.documentManager)

        assert.strictEqual(result.status, 'partial')
        assert.strictEqual(result.caller?.qualifiedName, 'SubSvc.run')

        const computeCallee = result.workspaceCallees.find(c => c.qualifiedName === 'BaseSvc.compute')
        assert.ok(computeCallee != null, 'Expected BaseSvc.compute callee')
        assert.strictEqual(computeCallee.isVirtualDispatch, true, 'Instance call obj.compute(1) marks virtual dispatch')
        assert.deepStrictEqual(computeCallee.edgeKinds, ['direct_call', 'superclass_call'])
        assert.strictEqual(computeCallee.fromRanges.length, 2)

        // Neither `obj.data(1)` (property) nor `cfg.arr(1)` (proven struct) should appear as unresolved or callee
        assert.strictEqual(result.unresolvedCalls.length, 1)
        assert.strictEqual(result.unresolvedCalls[0].kind, 'untyped_receiver')
        assert.strictEqual(result.unresolvedCalls[0].expression, 'unknownObj.mystery')
    })

    it('supports plain scripts while excluding script-local helper bodies, and returns unsupported on classdef headers and properties', async () => {
        const h = makeHarness()

        const scriptText = [
            'x = helper(1);',
            'function y = helper(a)',
            '    y = zeros(a);',
            'end'
        ].join('\n')
        const scriptUri = h.addFile('/repo/runDemo.m', scriptText, {
            package: '',
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: false,
            globalScope: {
                variableDefinitions: [{ name: 'x', range: [0, 0, 0, 1], components: [{ name: 'x', range: [0, 0, 0, 1] }] }],
                variableReferences: [],
                functionOrUnboundReferences: [{ name: 'helper', range: [0, 4, 0, 10], components: [{ name: 'helper', range: [0, 4, 0, 10] }] }],
                globals: [],
                functionScopes: [{
                    declarationNameId: { name: 'helper', range: [1, 13, 1, 19] },
                    range: [1, 0, 3, 3],
                    isPublic: false,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [{ name: 'zeros', range: [2, 8, 2, 13], components: [{ name: 'zeros', range: [2, 8, 2, 13] }] }],
                    globals: [],
                    nestedScopes: [],
                    inputArgs: ['a'],
                    outputArgs: ['y'],
                    argumentsBlocks: []
                }]
            }
        })

        const scriptRes = await h.provider.handleOutgoingCallsWithStatusRequest({
            textDocument: { uri: scriptUri },
            position: Position.create(0, 0)
        }, h.documentManager)

        assert.strictEqual(scriptRes.status, 'complete')
        assert.strictEqual(scriptRes.caller?.kind, 'script')
        assert.strictEqual(scriptRes.workspaceCallees.length, 1)
        assert.strictEqual(scriptRes.workspaceCallees[0].name, 'helper')
        assert.strictEqual(scriptRes.externalCallees.length, 0)

        // Unsupported: classdef header
        const clsText = 'classdef MyCls\n    properties\n        p\n    end\nend\n'
        const clsUri = h.addFile('/repo/MyCls.m', clsText, {
            package: '',
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [],
                classScope: {
                    declarationNameId: { name: 'MyCls', range: [0, 9, 0, 14] },
                    range: [0, 0, 4, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    enumerationsBlocks: [],
                    properties: [{ name: 'p', range: [2, 8, 2, 9], isPublic: true }],
                    enumerations: [],
                    nestedScopes: []
                }
            }
        })
        const clsRes = await h.provider.handleOutgoingCallsWithStatusRequest({
            textDocument: { uri: clsUri },
            position: Position.create(0, 10)
        }, h.documentManager)
        assert.strictEqual(clsRes.status, 'unsupported')
        assert.ok(clsRes.reason != null && clsRes.reason.includes('classdef'))
        assert.strictEqual(clsRes.workspaceCallees.length, 0)
    })

    it('batch-promotes confirmed MATLAB builtins to externalCallees while keeping truly missing functions as not_found', async () => {
        const h = makeHarness({ builtins: ['nargin', 'error'] })
        const callerText = [
            'function y = checkInputs(x)',
            '    if nargin < 1',
            '        error(\'bad\');',
            '    end',
            '    y = missingFn(x);',
            'end'
        ].join('\n')
        const callerUri = h.addFile('/repo/checkInputs.m', callerText, {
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
                functionScopes: [{
                    declarationNameId: { name: 'checkInputs', range: [0, 13, 0, 24] },
                    range: [0, 0, 5, 3],
                    isPublic: true,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [
                        { name: 'nargin', range: [1, 7, 1, 13], components: [{ name: 'nargin', range: [1, 7, 1, 13] }] },
                        { name: 'error', range: [2, 8, 2, 13], components: [{ name: 'error', range: [2, 8, 2, 13] }] },
                        { name: 'missingFn', range: [4, 8, 4, 17], components: [{ name: 'missingFn', range: [4, 8, 4, 17] }] }
                    ],
                    globals: [],
                    nestedScopes: [],
                    inputArgs: ['x'],
                    outputArgs: ['y'],
                    argumentsBlocks: []
                }]
            }
        })

        const res = await h.provider.handleOutgoingCallsWithStatusRequest({
            textDocument: { uri: callerUri },
            position: Position.create(0, 14)
        }, h.documentManager)

        assert.strictEqual(res.status, 'partial')
        assert.strictEqual(h.checkBuiltinsStub.calledOnce, true, 'Must batch builtin checks in a single call')
        const extNames = new Set(res.externalCallees.map(e => e.qualifiedName))
        assert.ok(extNames.has('nargin') && extNames.has('error'))
        assert.ok(res.externalCallees.every(e => e.kind === 'builtin'))
        assert.strictEqual(res.unresolvedCalls.length, 1)
        assert.strictEqual(res.unresolvedCalls[0].expression, 'missingFn')
        assert.strictEqual(res.unresolvedCalls[0].kind, 'not_found')
    })

    it('throws ResponseError when MATLAB is unavailable or the document is not open', async () => {
        const hUnavailable = makeHarness({ matlabAvailable: false })
        await assert.rejects(
            async () => await hUnavailable.provider.handleOutgoingCallsWithStatusRequest({
                textDocument: { uri: toCanonicalFileUri('/repo/a.m') },
                position: Position.create(0, 0)
            }, hUnavailable.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed
        )

        sinon.restore()
        const hOpen = makeHarness()
        await assert.rejects(
            async () => await hOpen.provider.handleOutgoingCallsWithStatusRequest({
                textDocument: { uri: toCanonicalFileUri('/repo/missing.m') },
                position: Position.create(0, 0)
            }, hOpen.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
        )
    })
})
