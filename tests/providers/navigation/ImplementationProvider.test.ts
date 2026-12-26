// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { LSPErrorCodes, Position, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import { ExternalClassMetadataProvider, ExternalClassMetadataResult } from '../../../src/indexing/ClassHierarchyIndex'
import type { ImplementationDependencies } from '../../../src/indexing/ImplementationEngine'
import ImplementationProvider, { findImplementations } from '../../../src/providers/navigation/ImplementationProvider'
import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import Indexer from '../../../src/indexing/Indexer'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import type { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import Logger from '../../../src/logging/Logger'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import PathResolver, { PathResolutionResult } from '../../../src/providers/navigation/PathResolver'
import { canonicalFileKey, normalizeFileSystemPath, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../../src/utils/CanonicalUriUtils'

type RangeTuple = [number, number, number, number]

function createSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.Never,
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

function makeClassCodeInfo (
    name: string,
    src: string,
    options: {
        packageName?: string
        classDefFolder?: string
        baseClasses?: Array<{ name: string, range: RangeTuple }>
        methodsBlocks?: RangeTuple[]
        propertiesBlocks?: RangeTuple[]
        properties?: Array<{ name: string, range: RangeTuple, isPublic?: boolean }>
        enumerations?: Array<{ name: string, range: RangeTuple }>
        methods?: Array<{
            name: string
            declRange: RangeTuple
            range: RangeTuple
            isPrototype?: boolean
            isConstructor?: boolean
            isStatic?: boolean
            isPublic?: boolean
        }>
    } = {}
): CodeInfo {
    const lines = src.split('\n')
    const nameIdx = lines[0].indexOf(name)
    const declRange: RangeTuple = [0, nameIdx, 0, nameIdx + name.length]
    const lastLine = lines.length - 1
    return {
        package: options.packageName ?? '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: true,
        classDefFolder: options.classDefFolder,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: [],
            classScope: {
                declarationNameId: { name, range: declRange },
                range: [0, 0, lastLine, lines[lastLine].length],
                isPublic: true,
                baseClasses: options.baseClasses ?? [],
                propertiesBlocks: (options.propertiesBlocks ?? []).map(r => ({ name: 'properties', range: r })),
                enumerationsBlocks: [],
                methodsBlocks: (options.methodsBlocks ?? []).map(r => ({ name: 'methods', range: r })),
                eventsBlocks: [],
                properties: (options.properties ?? []).map(p => ({
                    name: p.name,
                    range: p.range,
                    isPublic: p.isPublic ?? true
                })),
                enumerations: (options.enumerations ?? []).map(e => ({
                    name: e.name,
                    range: e.range,
                    isPublic: true
                })),
                nestedScopes: (options.methods ?? []).map(m => ({
                    declarationNameId: { name: m.name, range: m.declRange },
                    range: m.range,
                    isPublic: m.isPublic ?? true,
                    isPrototype: m.isPrototype ?? false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    isConstructor: m.isConstructor ?? false,
                    isStaticMethod: m.isStatic ?? false,
                    inputArgs: [],
                    outputArgs: [],
                    argumentsBlocks: []
                }))
            }
        }
    }
}

function makeExternalMethodCodeInfo (
    name: string,
    src: string,
    classDefFolder: string,
    declRange: RangeTuple,
    fullRange: RangeTuple
): CodeInfo {
    return {
        package: '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: true,
        classDefFolder,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: [{
                declarationNameId: { name, range: declRange },
                range: fullRange,
                isPublic: true,
                isPrototype: false,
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
            }]
        }
    }
}

function makeFunctionCodeInfo (name: string, src: string): CodeInfo {
    const lines = src.split('\n')
    const idx = lines[0].indexOf(name)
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
            functionScopes: [{
                declarationNameId: { name, range: [0, idx, 0, idx + name.length] },
                range: [0, 0, lines.length - 1, lines[lines.length - 1].length],
                isPublic: true,
                isPrototype: false,
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                nestedScopes: [],
                isConstructor: false,
                isStaticMethod: false,
                inputArgs: [],
                outputArgs: [],
                argumentsBlocks: []
            }]
        }
    }
}

interface HarnessOptions {
    files: Record<string, { codeInfo: CodeInfo, src: string, open?: boolean }>
    pathMap?: Record<string, string>
    wsStateOverrides?: Partial<WorkspaceIndexState>
    externalMetadataProvider?: ExternalClassMetadataProvider
    onAfterPathReady?: () => void
}

function createHarness (opts: HarnessOptions): {
    fileInfoIndex: FileInfoIndex
    deps: ImplementationDependencies
    bumpMutationEpoch: () => void
} {
    const fileInfoIndex = new FileInfoIndex()
    const docsByUri = new Map<string, TextDocument>()
    const eligibleFileKeys = new Set<string>()

    for (const [uri, spec] of Object.entries(opts.files)) {
        const canonical = toCanonicalFileUri(uri)
        fileInfoIndex.parseAndStoreCodeInfo(canonical, spec.codeInfo, spec.src)
        eligibleFileKeys.add(canonicalFileKey(canonical))
        if (spec.open === true) {
            docsByUri.set(canonical, TextDocument.create(canonical, 'matlab', 1, spec.src))
        }
    }

    let mutationEpoch = 1
    let wsEpoch = 1
    const wsState: WorkspaceIndexState = {
        state: 'complete',
        epoch: wsEpoch,
        mutationEpoch,
        eligibleFileKeys,
        failedFiles: [],
        skippedFiles: [],
        ...opts.wsStateOverrides
    }

    const documentManager = {
        get: (u: string) => docsByUri.get(toCanonicalFileUri(u)),
        all: () => Array.from(docsByUri.values())
    } as unknown as TextDocuments<TextDocument>

    const documentIndexer = {
        ensureDocumentIndexIsUpdated: async () => true,
        ensureAllOpenDocumentsIndexed: async () => {}
    } as unknown as DocumentIndexer

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => ({ ...wsState, epoch: wsEpoch, mutationEpoch }),
        getState: () => ({ ...wsState, epoch: wsEpoch, mutationEpoch }),
        getStatus: () => ({ ...wsState, epoch: wsEpoch, mutationEpoch }),
        getEpoch: () => wsEpoch,
        getMutationEpoch: () => mutationEpoch,
        getWorkspaceFolderUris: () => [],
        isUriEligibleForWorkspace: () => true
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        ensurePathReady: async () => {
            if (opts.onAfterPathReady != null) {
                opts.onAfterPathReady()
            }
            return 1
        },
        getPathEpoch: () => 1
    } as unknown as PathSynchronizer

    const pathMap = opts.pathMap ?? {}
    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePath: async (name: string): Promise<PathResolutionResult> => {
            const target = pathMap[name]
            if (target != null) {
                const fsPath = normalizeFileSystemPath(target)
                return { status: 'resolved', uri: toCanonicalFileUri(fsPath), canonicalKey: canonicalFileKey(fsPath), fsPath }
            }
            return { status: 'not_found' }
        }
    } as unknown as PathResolver

    const deps: ImplementationDependencies = {
        fileInfoIndex,
        documentManager,
        documentIndexer,
        workspaceIndexer,
        pathSynchronizer,
        pathResolver,
        indexer: {} as unknown as Indexer,
        inheritNestedImports: true,
        externalMetadataProvider: opts.externalMetadataProvider
    }

    return {
        fileInfoIndex,
        deps,
        bumpMutationEpoch: () => {
            mutationEpoch++
            wsEpoch++
        }
    }
}

describe('ImplementationProvider (Wave 4)', () => {
    beforeEach(() => {
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves(createSettings())
    })

    afterEach(() => {
        sinon.restore()
    })

    it('returns a subclass reached through both parents once in canonical file order', async () => {
        const baseUri = 'file:///C:/repo/Base.m'
        const leftUri = 'file:///C:/repo/Left.m'
        const rightUri = 'file:///C:/repo/Right.m'
        const leafUri = 'file:///C:/repo/Leaf.m'
        const base = 'classdef Base\nend'
        const left = 'classdef Left < Base\nend'
        const right = 'classdef Right < Base\nend'
        const leaf = 'classdef Leaf < Left & Right\nend'
        const { deps } = createHarness({
            files: {
                [baseUri]: { src: base, open: true, codeInfo: makeClassCodeInfo('Base', base) },
                [rightUri]: {
                    src: right,
                    codeInfo: makeClassCodeInfo('Right', right, { baseClasses: [{ name: 'Base', range: [0, 17, 0, 21] }] })
                },
                [leftUri]: {
                    src: left,
                    codeInfo: makeClassCodeInfo('Left', left, { baseClasses: [{ name: 'Base', range: [0, 16, 0, 20] }] })
                },
                [leafUri]: {
                    src: leaf,
                    codeInfo: makeClassCodeInfo('Leaf', leaf, {
                        baseClasses: [{ name: 'Left', range: [0, 16, 0, 20] }, { name: 'Right', range: [0, 23, 0, 28] }]
                    })
                }
            },
            pathMap: { Base: baseUri, Left: leftUri, Right: rightUri }
        })

        const result = await findImplementations(baseUri, Position.create(0, 9), deps)
        assert.strictEqual(result.status, 'complete')
        assert.deepStrictEqual(result.locations.map(l => l.uri), [leafUri, leftUri, rightUri].map(uri => toCanonicalFileUri(uri)))
    })

    it('keeps verified implementations and warns about both skipped files and unavailable release information', async () => {
        const baseUri = 'file:///C:/repo/Base.m'
        const childUri = 'file:///C:/repo/Child.m'
        const largeUri = 'file:///C:/repo/Large.m'
        const base = 'classdef Base\nend'
        const child = 'classdef Child < Base\nend'
        const { deps } = createHarness({
            files: {
                [baseUri]: { src: base, open: true, codeInfo: makeClassCodeInfo('Base', base) },
                [childUri]: {
                    src: child,
                    codeInfo: makeClassCodeInfo('Child', child, { baseClasses: [{ name: 'Base', range: [0, 17, 0, 21] }] })
                }
            },
            pathMap: { Base: baseUri },
            wsStateOverrides: {
                state: 'partial',
                eligibleFileKeys: new Set([baseUri, childUri, largeUri].map(uri => canonicalFileKey(uri))),
                skippedFiles: [largeUri]
            }
        })
        ;(ConfigurationManager.getConfiguration as sinon.SinonStub).resolves(createSettings({ maxFileSizeForAnalysis: 200 }))
        deps.fileInfoIndex.markFileSkipped(largeUri, 'File exceeds maxFileSizeForAnalysis.')
        const lifecycle = new MatlabLifecycleManager()
        sinon.stub(lifecycle, 'getMatlabConnection').resolves({} as MatlabConnection)
        const warn = sinon.stub(Logger, 'warn')
        const provider = new ImplementationProvider(
            lifecycle,
            deps.fileInfoIndex,
            deps.indexer,
            deps.documentIndexer,
            deps.pathResolver,
            deps.workspaceIndexer,
            deps.pathSynchronizer,
            deps.externalMetadataProvider,
            { getEnvironmentInfo: async () => null, probeSymbolCollisions: async () => [] }
        )

        const locations = await provider.handleImplementationRequest(
            { textDocument: { uri: baseUri }, position: Position.create(0, 9) },
            deps.documentManager
        )
        assert.deepStrictEqual(locations.map(l => l.uri), [toCanonicalFileUri(childUri)])
        sinon.assert.calledOnce(warn)
        const warning = warn.firstCall.args[0]
        assert.match(warning, /partial/i)
        assert.match(warning, /1 .*skipped/i)
        assert.match(warning, /release/i)
    })

    it('finds Abstract method implementations, excludes intermediate Abstract re-declarations, and respects Access = {?Friend}', async () => {
        const baseUri = 'file:///C:/repo/Base.m'
        const midUri = 'file:///C:/repo/Mid.m'
        const friendUri = 'file:///C:/repo/FriendSub.m'
        const grandFriendUri = 'file:///C:/repo/GrandFriend.m'
        const outsiderUri = 'file:///C:/repo/OutsiderSub.m'

        const baseSrc = [
            'classdef (Abstract) Base',
            '    methods (Abstract)',
            '        run(obj)',
            '    end',
            '    methods (Access = {?FriendSub})',
            '        function secretHook(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const midSrc = [
            'classdef (Abstract) Mid < Base',
            '    methods (Abstract)',
            '        run(obj)',
            '    end',
            'end'
        ].join('\n')
        const friendSrc = [
            'classdef FriendSub < Mid',
            '    methods',
            '        function run(obj)',
            '        end',
            '        function secretHook(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const grandFriendSrc = [
            'classdef GrandFriend < FriendSub',
            '    methods',
            '        function secretHook(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const outsiderSrc = [
            'classdef OutsiderSub < Base',
            '    methods',
            '        function run(obj)',
            '        end',
            '        function secretHook(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const { deps } = createHarness({
            files: {
                [baseUri]: {
                    open: true,
                    src: baseSrc,
                    codeInfo: makeClassCodeInfo('Base', baseSrc, {
                        methodsBlocks: [[1, 4, 3, 7], [4, 4, 7, 7]],
                        methods: [
                            { name: 'run', declRange: [2, 8, 2, 11], range: [2, 8, 2, 16], isPrototype: true },
                            { name: 'secretHook', declRange: [5, 17, 5, 27], range: [5, 8, 6, 11] }
                        ]
                    })
                },
                [midUri]: {
                    src: midSrc,
                    codeInfo: makeClassCodeInfo('Mid', midSrc, {
                        baseClasses: [{ name: 'Base', range: [0, 26, 0, 30] }],
                        methodsBlocks: [[1, 4, 3, 7]],
                        methods: [{ name: 'run', declRange: [2, 8, 2, 11], range: [2, 8, 2, 16], isPrototype: true }]
                    })
                },
                [friendUri]: {
                    src: friendSrc,
                    codeInfo: makeClassCodeInfo('FriendSub', friendSrc, {
                        baseClasses: [{ name: 'Mid', range: [0, 21, 0, 24] }],
                        methodsBlocks: [[1, 4, 6, 7]],
                        methods: [
                            { name: 'run', declRange: [2, 17, 2, 20], range: [2, 8, 3, 11] },
                            { name: 'secretHook', declRange: [4, 17, 4, 27], range: [4, 8, 5, 11] }
                        ]
                    })
                },
                [grandFriendUri]: {
                    src: grandFriendSrc,
                    codeInfo: makeClassCodeInfo('GrandFriend', grandFriendSrc, {
                        baseClasses: [{ name: 'FriendSub', range: [0, 23, 0, 32] }],
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'secretHook', declRange: [2, 17, 2, 27], range: [2, 8, 3, 11] }]
                    })
                },
                [outsiderUri]: {
                    src: outsiderSrc,
                    codeInfo: makeClassCodeInfo('OutsiderSub', outsiderSrc, {
                        baseClasses: [{ name: 'Base', range: [0, 23, 0, 27] }],
                        methodsBlocks: [[1, 4, 6, 7]],
                        methods: [
                            { name: 'run', declRange: [2, 17, 2, 20], range: [2, 8, 3, 11] },
                            { name: 'secretHook', declRange: [4, 17, 4, 27], range: [4, 8, 5, 11] }
                        ]
                    })
                }
            },
            pathMap: { Base: baseUri, Mid: midUri, FriendSub: friendUri }
        })

        // 1. Abstract method `run`: concrete overrides in FriendSub & OutsiderSub; Mid's Abstract re-declaration excluded
        const runRes = await findImplementations(baseUri, Position.create(2, 9), deps)
        assert.strictEqual(runRes.status, 'complete')
        assert.deepStrictEqual(
            runRes.locations.map(l => l.uri),
            [toCanonicalFileUri(friendUri), toCanonicalFileUri(outsiderUri)].sort()
        )

        // 2. Access = {?FriendSub} method `secretHook`: FriendSub & GrandFriend allowed; OutsiderSub excluded!
        const secretRes = await findImplementations(baseUri, Position.create(5, 20), deps)
        assert.strictEqual(secretRes.status, 'complete')
        assert.deepStrictEqual(
            secretRes.locations.map(l => l.uri),
            [toCanonicalFileUri(friendUri), toCanonicalFileUri(grandFriendUri)].sort()
        )
    })

    it('resolves @Class prototype to external @Class/method.m plus legal subclass overrides', async () => {
        const classdefUri = 'file:///C:/repo/@MyBase/MyBase.m'
        const extMethodUri = 'file:///C:/repo/@MyBase/compute.m'
        const subUri = 'file:///C:/repo/MySub.m'
        const classDefFolder = tryGetNormalizedFsPath('file:///C:/repo/@MyBase')!

        const classdefSrc = [
            'classdef MyBase',
            '    methods',
            '        y = compute(obj, x)',
            '    end',
            'end'
        ].join('\n')
        const extMethodSrc = 'function y = compute(obj, x)\n    y = x;\nend'
        const subSrc = [
            'classdef MySub < MyBase',
            '    methods',
            '        function y = compute(obj, x)',
            '            y = 2 * x;',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const { deps } = createHarness({
            files: {
                [classdefUri]: {
                    open: true,
                    src: classdefSrc,
                    codeInfo: makeClassCodeInfo('MyBase', classdefSrc, {
                        classDefFolder,
                        methodsBlocks: [[1, 4, 3, 7]],
                        methods: [{ name: 'compute', declRange: [2, 12, 2, 19], range: [2, 8, 2, 27], isPrototype: true }]
                    })
                },
                [extMethodUri]: {
                    src: extMethodSrc,
                    codeInfo: makeExternalMethodCodeInfo('compute', extMethodSrc, classDefFolder, [0, 13, 0, 20], [0, 0, 2, 3])
                },
                [subUri]: {
                    src: subSrc,
                    codeInfo: makeClassCodeInfo('MySub', subSrc, {
                        baseClasses: [{ name: 'MyBase', range: [0, 17, 0, 23] }],
                        methodsBlocks: [[1, 4, 5, 7]],
                        methods: [{ name: 'compute', declRange: [2, 21, 2, 28], range: [2, 8, 4, 11] }]
                    })
                }
            },
            pathMap: { MyBase: classdefUri }
        })

        const res = await findImplementations(classdefUri, Position.create(2, 14), deps)
        assert.strictEqual(res.status, 'complete')
        assert.deepStrictEqual(
            res.locations.map(l => l.uri),
            [toCanonicalFileUri(extMethodUri), toCanonicalFileUri(subUri)].sort()
        )
    })

    it('supports Abstract properties while returning unsupported for concrete properties, constructors return complete []', async () => {
        const baseUri = 'file:///C:/repo/PropBase.m'
        const subUri = 'file:///C:/repo/PropSub.m'
        const baseSrc = [
            'classdef (Abstract) PropBase',
            '    properties (Abstract)',
            '        Name',
            '    end',
            '    properties',
            '        ConcreteVal = 1',
            '    end',
            '    methods',
            '        function obj = PropBase()',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const subSrc = [
            'classdef PropSub < PropBase',
            '    properties',
            '        Name = "sub"',
            '    end',
            'end'
        ].join('\n')

        const { deps } = createHarness({
            files: {
                [baseUri]: {
                    open: true,
                    src: baseSrc,
                    codeInfo: makeClassCodeInfo('PropBase', baseSrc, {
                        propertiesBlocks: [[1, 4, 3, 7], [4, 4, 6, 7]],
                        methodsBlocks: [[7, 4, 10, 7]],
                        properties: [
                            { name: 'Name', range: [2, 8, 2, 12] },
                            { name: 'ConcreteVal', range: [5, 8, 5, 19] }
                        ],
                        methods: [{ name: 'PropBase', declRange: [8, 23, 8, 31], range: [8, 8, 9, 11], isConstructor: true }]
                    })
                },
                [subUri]: {
                    src: subSrc,
                    codeInfo: makeClassCodeInfo('PropSub', subSrc, {
                        baseClasses: [{ name: 'PropBase', range: [0, 19, 0, 27] }],
                        propertiesBlocks: [[1, 4, 3, 7]],
                        properties: [{ name: 'Name', range: [2, 8, 2, 12] }]
                    })
                }
            },
            pathMap: { PropBase: baseUri }
        })

        // Abstract property `Name` -> PropSub.Name
        const absProp = await findImplementations(baseUri, Position.create(2, 9), deps)
        assert.strictEqual(absProp.status, 'complete')
        assert.deepStrictEqual(absProp.locations.map(l => l.uri), [toCanonicalFileUri(subUri)])

        // Concrete property `ConcreteVal` -> unsupported
        const concProp = await findImplementations(baseUri, Position.create(5, 10), deps)
        assert.strictEqual(concProp.status, 'unsupported')
        assert.deepStrictEqual(concProp.locations, [])

        // Constructor `PropBase` -> complete []
        const ctor = await findImplementations(baseUri, Position.create(8, 25), deps)
        assert.strictEqual(ctor.status, 'complete')
        assert.deepStrictEqual(ctor.locations, [])
    })

    it('returns complete [] for Sealed class and Sealed/private method, and unsupported for standalone fn, private/ class, and indexWorkspace=false', async () => {
        const sealedUri = 'file:///C:/repo/SealedCls.m'
        const privClsUri = 'file:///C:/repo/private/HiddenCls.m'
        const fnUri = 'file:///C:/repo/helperFn.m'

        const sealedSrc = [
            'classdef (Sealed) SealedCls',
            '    methods (Access = private)',
            '        function p(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const privSrc = 'classdef HiddenCls\nend'
        const fnSrc = 'function helperFn()\nend'

        const { deps } = createHarness({
            files: {
                [sealedUri]: {
                    open: true,
                    src: sealedSrc,
                    codeInfo: makeClassCodeInfo('SealedCls', sealedSrc, {
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'p', declRange: [2, 17, 2, 18], range: [2, 8, 3, 11], isPublic: false }]
                    })
                },
                [privClsUri]: {
                    open: true,
                    src: privSrc,
                    codeInfo: makeClassCodeInfo('HiddenCls', privSrc)
                },
                [fnUri]: {
                    open: true,
                    src: fnSrc,
                    codeInfo: makeFunctionCodeInfo('helperFn', fnSrc)
                }
            },
            wsStateOverrides: {
                // Even with an unrelated failed file, a Sealed class or private method is provably complete []
                failedFiles: ['file:///C:/repo/unrelatedBroken.m']
            }
        })

        const sealedClsRes = await findImplementations(sealedUri, Position.create(0, 20), deps)
        assert.strictEqual(sealedClsRes.status, 'complete')
        assert.deepStrictEqual(sealedClsRes.locations, [])

        const privMethodRes = await findImplementations(sealedUri, Position.create(2, 17), deps)
        assert.strictEqual(privMethodRes.status, 'complete')
        assert.deepStrictEqual(privMethodRes.locations, [])

        const privClsRes = await findImplementations(privClsUri, Position.create(0, 10), deps)
        assert.strictEqual(privClsRes.status, 'unsupported')

        const fnRes = await findImplementations(fnUri, Position.create(0, 10), deps)
        assert.strictEqual(fnRes.status, 'unsupported')

        sinon.restore()
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves(createSettings({ indexWorkspace: false }))
        const disabledRes = await findImplementations(sealedUri, Position.create(0, 20), deps)
        assert.strictEqual(disabledRes.status, 'unsupported')
        assert.ok(disabledRes.reason?.includes('indexWorkspace'))
    })

    it('resolves cursor on external superclass in classdef header and retries snapshot mutation cleanly', async () => {
        const subUri = 'file:///C:/repo/tCheck.m'
        const subSrc = 'classdef tCheck < CustomTestBase\nend'

        const extProvider: ExternalClassMetadataProvider = {
            getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                if (className === 'CustomTestBase') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'CustomTestBase',
                            isAbstract: true,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: ['matlab.unittest.TestCase'],
                            transitiveSuperclasses: ['matlab.unittest.TestCase', 'handle'],
                            abstractMethods: [],
                            abstractProperties: [],
                            methods: [],
                            properties: []
                        }
                    }
                }
                if (className === 'matlab.unittest.TestCase') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'matlab.unittest.TestCase',
                            isAbstract: true,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: ['handle'],
                            transitiveSuperclasses: ['handle'],
                            abstractMethods: [],
                            abstractProperties: [],
                            methods: [],
                            properties: []
                        }
                    }
                }
                if (className === 'handle') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'handle',
                            isAbstract: true,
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
                }
                return { status: 'not_found', className }
            }
        }

        // First attempt mutates snapshot once inside getMetadata (after snapshot capture) -> retries and succeeds on attempt 2
        let attempts = 0
        let singleMutationInjected = false
        const harness = createHarness({
            files: {
                [subUri]: {
                    open: true,
                    src: subSrc,
                    codeInfo: makeClassCodeInfo('tCheck', subSrc, {
                        baseClasses: [{ name: 'CustomTestBase', range: [0, 18, 0, 32] }]
                    })
                }
            },
            externalMetadataProvider: {
                getMetadata: async (className: string, epoch: number): Promise<ExternalClassMetadataResult> => {
                    if (!singleMutationInjected) {
                        singleMutationInjected = true
                        harness.bumpMutationEpoch()
                    }
                    return await extProvider.getMetadata(className, epoch)
                }
            },
            onAfterPathReady: () => {
                attempts += 1
            }
        })

        // Query on `CustomTestBase` inside `classdef tCheck < CustomTestBase`
        const extRes = await findImplementations(subUri, Position.create(0, 20), harness.deps)
        assert.strictEqual(attempts, 2, 'Snapshot mutation during attempt 1 must trigger deterministic retry on attempt 2')
        assert.strictEqual(extRes.status, 'complete')
        assert.deepStrictEqual(extRes.locations.map(l => l.uri), [toCanonicalFileUri(subUri)])

        // Repeated mutation on every attempt throws LSPErrorCodes.ContentModified after 2 attempts
        let failingAttempts = 0
        const mutatingHarness = createHarness({
            files: {
                [subUri]: {
                    open: true,
                    src: subSrc,
                    codeInfo: makeClassCodeInfo('tCheck', subSrc, {
                        baseClasses: [{ name: 'CustomTestBase', range: [0, 18, 0, 32] }]
                    })
                }
            },
            externalMetadataProvider: {
                getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                    mutatingHarness.bumpMutationEpoch()
                    return await extProvider.getMetadata(className, 1)
                }
            },
            onAfterPathReady: () => {
                failingAttempts += 1
            }
        })
        await assert.rejects(
            async () => await findImplementations(subUri, Position.create(0, 20), mutatingHarness.deps),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(failingAttempts, 2, 'Repeated snapshot mutation must fail after exactly 2 attempts')
    })

    it('handles missing @Class impls, intermediate Sealed/Access overrides, external class members, sealed self-cycles, metadata errors, private/@Class, and scoped unresolved bases (Review #2, #3, #6, #7, #9, #10, #15)', async () => {
        const baseUri = 'file:///C:/repo/Base.m'
        const midSealedUri = 'file:///C:/repo/MidSealed.m'
        const leafIllegalUri = 'file:///C:/repo/LeafIllegal.m'
        const protoOnlyUri = 'file:///C:/repo/@MissingProto/MissingProto.m'
        const sealedSelfUri = 'file:///C:/repo/SealedSelf.m'
        const privFolderUri = 'file:///C:/repo/private/@Hidden/Hidden.m'
        const unrelatedMissingUri = 'file:///C:/repo/Unrelated.m'
        const extErrSubUri = 'file:///C:/repo/ExtErrSub.m'
        const extBaseUri = 'file:///C:/external_lib/CustomExtBase.m'
        const extChildUri = 'file:///C:/repo/ExtChild.m'

        const baseSrc = [
            'classdef Base',
            '    methods',
            '        function foo(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const midSealedSrc = [
            'classdef MidSealed < Base',
            '    methods (Sealed)',
            '        function foo(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const leafIllegalSrc = [
            'classdef LeafIllegal < MidSealed',
            '    methods',
            '        function foo(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const protoOnlySrc = [
            'classdef MissingProto',
            '    methods',
            '        y = orphanMethod(obj)',
            '    end',
            'end'
        ].join('\n')
        const sealedSelfSrc = 'classdef (Sealed) SealedSelf < SealedSelf\nend'
        const privFolderSrc = 'classdef Hidden\nend'
        const unrelatedMissingSrc = 'classdef Unrelated < NoSuchToolbox\nend'
        const extErrSubSrc = 'classdef ExtErrSub < FlakyExt\nend'
        const extBaseSrc = [
            'classdef (Abstract) CustomExtBase',
            '    properties (Abstract)',
            '        ConfigName',
            '    end',
            '    methods (Abstract)',
            '        runCheck(obj)',
            '    end',
            'end'
        ].join('\n')
        const extChildSrc = [
            'classdef ExtChild < CustomExtBase',
            '    properties',
            '        ConfigName = "ok"',
            '    end',
            '    methods',
            '        function runCheck(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')

        const extProvider: ExternalClassMetadataProvider = {
            getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                if (className === 'CustomExtBase') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'CustomExtBase',
                            isAbstract: true,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: [],
                            transitiveSuperclasses: [],
                            abstractMethods: ['runCheck'],
                            abstractProperties: ['ConfigName'],
                            methods: [{
                                name: 'runCheck',
                                definingClass: 'CustomExtBase',
                                isAbstract: true,
                                isSealed: false,
                                isStatic: false,
                                access: 'public'
                            }],
                            properties: [{
                                name: 'ConfigName',
                                definingClass: 'CustomExtBase',
                                isAbstract: true,
                                isConstant: false,
                                getAccess: 'public',
                                setAccess: 'public'
                            }]
                        }
                    }
                }
                if (className === 'FlakyExt') {
                    return { status: 'error', className, message: 'MVM busy' }
                }
                return { status: 'not_found', className }
            }
        }

        // First harness WITHOUT FlakyExt so we verify #15 (unrelated not_found does NOT poison Base),
        // #2 (missing @Class impl -> partial), #3 (intermediate Sealed blocks LeafIllegal),
        // #6 (external class member resolution), #7 (sealed self-cycle -> partial), #10 (private/@Class -> unsupported)
        const h1 = createHarness({
            files: {
                [baseUri]: {
                    open: true,
                    src: baseSrc,
                    codeInfo: makeClassCodeInfo('Base', baseSrc, {
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'foo', declRange: [2, 17, 2, 20], range: [2, 8, 3, 11] }]
                    })
                },
                [midSealedUri]: {
                    src: midSealedSrc,
                    codeInfo: makeClassCodeInfo('MidSealed', midSealedSrc, {
                        baseClasses: [{ name: 'Base', range: [0, 21, 0, 25] }],
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'foo', declRange: [2, 17, 2, 20], range: [2, 8, 3, 11] }]
                    })
                },
                [leafIllegalUri]: {
                    src: leafIllegalSrc,
                    codeInfo: makeClassCodeInfo('LeafIllegal', leafIllegalSrc, {
                        baseClasses: [{ name: 'MidSealed', range: [0, 23, 0, 32] }],
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'foo', declRange: [2, 17, 2, 20], range: [2, 8, 3, 11] }]
                    })
                },
                [protoOnlyUri]: {
                    open: true,
                    src: protoOnlySrc,
                    codeInfo: makeClassCodeInfo('MissingProto', protoOnlySrc, {
                        classDefFolder: tryGetNormalizedFsPath('file:///C:/repo/@MissingProto')!,
                        methodsBlocks: [[1, 4, 3, 7]],
                        methods: [{ name: 'orphanMethod', declRange: [2, 12, 2, 24], range: [2, 8, 2, 29], isPrototype: true }]
                    })
                },
                [sealedSelfUri]: {
                    open: true,
                    src: sealedSelfSrc,
                    codeInfo: makeClassCodeInfo('SealedSelf', sealedSelfSrc, {
                        baseClasses: [{ name: 'SealedSelf', range: [0, 31, 0, 41] }]
                    })
                },
                [privFolderUri]: {
                    open: true,
                    src: privFolderSrc,
                    codeInfo: makeClassCodeInfo('Hidden', privFolderSrc, { classDefFolder: tryGetNormalizedFsPath('file:///C:/repo/private/@Hidden')! })
                },
                [unrelatedMissingUri]: {
                    src: unrelatedMissingSrc,
                    codeInfo: makeClassCodeInfo('Unrelated', unrelatedMissingSrc, {
                        baseClasses: [{ name: 'NoSuchToolbox', range: [0, 21, 0, 34] }]
                    })
                },
                [extChildUri]: {
                    src: extChildSrc,
                    codeInfo: makeClassCodeInfo('ExtChild', extChildSrc, {
                        baseClasses: [{ name: 'CustomExtBase', range: [0, 20, 0, 33] }],
                        propertiesBlocks: [[1, 4, 3, 7]],
                        methodsBlocks: [[4, 4, 7, 7]],
                        properties: [{ name: 'ConfigName', range: [2, 8, 2, 18] }],
                        methods: [{ name: 'runCheck', declRange: [5, 17, 5, 25], range: [5, 8, 6, 11] }]
                    })
                }
            },
            pathMap: { Base: baseUri, MidSealed: midSealedUri, SealedSelf: sealedSelfUri },
            externalMetadataProvider: extProvider
        })

        // Also register external open file CustomExtBase.m OUTSIDE workspace eligibleFileKeys (#6)
        const canonicalExtBase = toCanonicalFileUri(extBaseUri)
        h1.fileInfoIndex.parseAndStoreCodeInfo(
            canonicalExtBase,
            makeClassCodeInfo('CustomExtBase', extBaseSrc, {
                propertiesBlocks: [[1, 4, 3, 7]],
                methodsBlocks: [[4, 4, 6, 7]],
                properties: [{ name: 'ConfigName', range: [2, 8, 2, 18] }],
                methods: [{ name: 'runCheck', declRange: [5, 8, 5, 16], range: [5, 8, 5, 21], isPrototype: true }]
            }),
            extBaseSrc
        )
        const origGet = h1.deps.documentManager.get
        const origAll = h1.deps.documentManager.all
        const extBaseDoc = TextDocument.create(canonicalExtBase, 'matlab', 1, extBaseSrc)
        ;(h1.deps.documentManager as unknown as { get: (u: string) => TextDocument | undefined }).get = (u: string) =>
            toCanonicalFileUri(u) === canonicalExtBase ? extBaseDoc : origGet(u)
        ;(h1.deps.documentManager as unknown as { all: () => TextDocument[] }).all = () => [...origAll(), extBaseDoc]
        ;(h1.deps.workspaceIndexer as unknown as { isUriEligibleForWorkspace: (u: string) => boolean }).isUriEligibleForWorkspace =
            (u: string) => toCanonicalFileUri(u) !== canonicalExtBase

        // #3 + #15: Base.foo returns MidSealed.foo ONLY (LeafIllegal blocked by intermediate Sealed!),
        // and status stays 'complete' despite unrelated Unrelated < NoSuchToolbox!
        const fooRes = await findImplementations(baseUri, Position.create(2, 18), h1.deps)
        assert.strictEqual(fooRes.status, 'complete', fooRes.reason)
        assert.deepStrictEqual(fooRes.locations.map(l => l.uri), [toCanonicalFileUri(midSealedUri)])

        // #2: Non-abstract @Class prototype without indexed implementation file degrades to 'partial'
        const protoRes = await findImplementations(protoOnlyUri, Position.create(2, 14), h1.deps)
        assert.strictEqual(protoRes.status, 'partial')
        assert.ok(protoRes.reason?.includes('Missing indexed concrete implementation file'))

        // #7: Sealed self-cycle returns 'partial' with cycles
        const sealedSelfRes = await findImplementations(sealedSelfUri, Position.create(0, 20), h1.deps)
        assert.strictEqual(sealedSelfRes.status, 'partial')
        assert.strictEqual(sealedSelfRes.cycles.length, 1)

        // #10: private/@Hidden/Hidden.m returns 'unsupported'
        const privRes = await findImplementations(privFolderUri, Position.create(0, 10), h1.deps)
        assert.strictEqual(privRes.status, 'unsupported')

        // #6: External on-path class member queries (Abstract method `runCheck` and Abstract property `ConfigName`)
        const extMethodRes = await findImplementations(extBaseUri, Position.create(5, 10), h1.deps)
        assert.strictEqual(extMethodRes.status, 'complete', extMethodRes.reason)
        assert.deepStrictEqual(extMethodRes.locations.map(l => l.uri), [toCanonicalFileUri(extChildUri)])

        const extPropRes = await findImplementations(extBaseUri, Position.create(2, 10), h1.deps)
        assert.strictEqual(extPropRes.status, 'complete', extPropRes.reason)
        assert.deepStrictEqual(extPropRes.locations.map(l => l.uri), [toCanonicalFileUri(extChildUri)])

        // #9: Transient external metadata error on superclass ref returns 'partial' with unresolvedSuperclasses
        const h2 = createHarness({
            files: {
                [extErrSubUri]: {
                    open: true,
                    src: extErrSubSrc,
                    codeInfo: makeClassCodeInfo('ExtErrSub', extErrSubSrc, {
                        baseClasses: [{ name: 'FlakyExt', range: [0, 21, 0, 29] }]
                    })
                }
            },
            externalMetadataProvider: extProvider
        })
        const flakyRes = await findImplementations(extErrSubUri, Position.create(0, 23), h2.deps)
        assert.strictEqual(flakyRes.status, 'partial')
        assert.strictEqual(flakyRes.unresolvedSuperclasses.length, 1)
        assert.strictEqual(flakyRes.unresolvedSuperclasses[0].superclassName, 'FlakyExt')
    })

    it('enforces external @Class prototypes, intermediate abstract Access lists, Access={?DefiningClass}, Static compatibility, and sealed-method cycle reporting (Review R2 #2, #3, #4, #5, #6)', async () => {
        const baseUri = 'file:///C:/repo/R2Base.m'
        const midAbsUri = 'file:///C:/repo/R2MidAbs.m'
        const outsiderUri = 'file:///C:/repo/R2Outsider.m'
        const friendUri = 'file:///C:/repo/R2Friend.m'
        const selfAccSubUri = 'file:///C:/repo/R2SelfAccSub.m'
        const sealedSelfUri = 'file:///C:/repo/R2SealedSelf.m'
        const extProtoUri = 'file:///C:/external_lib/@ExtProto/ExtProto.m'
        const extProtoImplUri = 'file:///C:/external_lib/@ExtProto/compute.m'

        const baseSrc = [
            'classdef (Abstract) R2Base',
            '    methods (Abstract)',
            '        absOp(obj)',
            '    end',
            '    methods (Access = {?R2Base})',
            '        function selfAccOp(obj)',
            '        end',
            '    end',
            '    methods (Static)',
            '        function statOp()',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const midAbsSrc = [
            'classdef (Abstract) R2MidAbs < R2Base',
            '    methods (Abstract, Access = {?R2Friend})',
            '        absOp(obj)',
            '    end',
            'end'
        ].join('\n')
        const outsiderSrc = [
            'classdef R2Outsider < R2MidAbs',
            '    methods',
            '        function absOp(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const friendSrc = [
            'classdef R2Friend < R2MidAbs',
            '    methods',
            '        function absOp(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const selfAccSubSrc = [
            'classdef R2SelfAccSub < R2Base',
            '    methods (Access = {?R2Base})',
            '        function selfAccOp(obj)',
            '        end',
            '    end',
            '    methods',
            '        function statOp(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const sealedSelfSrc = [
            'classdef (Sealed) R2SealedSelf < R2SealedSelf',
            '    methods (Sealed)',
            '        function locked(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const extProtoSrc = [
            'classdef ExtProto',
            '    methods (Sealed)',
            '        y = compute(obj, x)',
            '        z = missingImpl(obj)',
            '    end',
            'end'
        ].join('\n')
        const extProtoImplSrc = 'function y = compute(obj, x)\n    y = x;\nend'

        const extProvider: ExternalClassMetadataProvider = {
            getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                if (className === 'ExtProto') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'ExtProto',
                            isAbstract: false,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: [],
                            transitiveSuperclasses: [],
                            abstractMethods: [],
                            abstractProperties: [],
                            methods: [
                                { name: 'compute', definingClass: 'ExtProto', isAbstract: false, isSealed: true, isStatic: false, access: 'public' },
                                { name: 'missingImpl', definingClass: 'ExtProto', isAbstract: false, isSealed: true, isStatic: false, access: 'public' }
                            ],
                            properties: []
                        }
                    }
                }
                return { status: 'not_found', className }
            }
        }

        const h = createHarness({
            files: {
                [baseUri]: {
                    open: true,
                    src: baseSrc,
                    codeInfo: makeClassCodeInfo('R2Base', baseSrc, {
                        methodsBlocks: [[1, 4, 3, 7], [4, 4, 7, 7], [8, 4, 11, 7]],
                        methods: [
                            { name: 'absOp', declRange: [2, 8, 2, 13], range: [2, 8, 2, 18], isPrototype: true },
                            { name: 'selfAccOp', declRange: [5, 17, 5, 26], range: [5, 8, 6, 11] },
                            { name: 'statOp', declRange: [9, 17, 9, 23], range: [9, 8, 10, 11], isStatic: true }
                        ]
                    })
                },
                [midAbsUri]: {
                    src: midAbsSrc,
                    codeInfo: makeClassCodeInfo('R2MidAbs', midAbsSrc, {
                        baseClasses: [{ name: 'R2Base', range: [0, 31, 0, 37] }],
                        methodsBlocks: [[1, 4, 3, 7]],
                        methods: [{ name: 'absOp', declRange: [2, 8, 2, 13], range: [2, 8, 2, 18], isPrototype: true }]
                    })
                },
                [outsiderUri]: {
                    src: outsiderSrc,
                    codeInfo: makeClassCodeInfo('R2Outsider', outsiderSrc, {
                        baseClasses: [{ name: 'R2MidAbs', range: [0, 22, 0, 30] }],
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'absOp', declRange: [2, 17, 2, 22], range: [2, 8, 3, 11] }]
                    })
                },
                [friendUri]: {
                    src: friendSrc,
                    codeInfo: makeClassCodeInfo('R2Friend', friendSrc, {
                        baseClasses: [{ name: 'R2MidAbs', range: [0, 20, 0, 28] }],
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'absOp', declRange: [2, 17, 2, 22], range: [2, 8, 3, 11] }]
                    })
                },
                [selfAccSubUri]: {
                    src: selfAccSubSrc,
                    codeInfo: makeClassCodeInfo('R2SelfAccSub', selfAccSubSrc, {
                        baseClasses: [{ name: 'R2Base', range: [0, 24, 0, 30] }],
                        methodsBlocks: [[1, 4, 4, 7], [5, 4, 8, 7]],
                        methods: [
                            { name: 'selfAccOp', declRange: [2, 17, 2, 26], range: [2, 8, 3, 11] },
                            { name: 'statOp', declRange: [6, 17, 6, 23], range: [6, 8, 7, 11], isStatic: false }
                        ]
                    })
                },
                [sealedSelfUri]: {
                    open: true,
                    src: sealedSelfSrc,
                    codeInfo: makeClassCodeInfo('R2SealedSelf', sealedSelfSrc, {
                        baseClasses: [{ name: 'R2SealedSelf', range: [0, 33, 0, 45] }],
                        methodsBlocks: [[1, 4, 4, 7]],
                        methods: [{ name: 'locked', declRange: [2, 17, 2, 23], range: [2, 8, 3, 11] }]
                    })
                }
            },
            pathMap: { R2Base: baseUri, R2MidAbs: midAbsUri, R2SealedSelf: sealedSelfUri },
            externalMetadataProvider: extProvider
        })

        // Register external @ExtProto/ExtProto.m + @ExtProto/compute.m OUTSIDE workspace eligibleFileKeys
        const canExtProto = toCanonicalFileUri(extProtoUri)
        const canExtProtoImpl = toCanonicalFileUri(extProtoImplUri)
        const extProtoFolder = tryGetNormalizedFsPath('file:///C:/external_lib/@ExtProto')!
        h.fileInfoIndex.parseAndStoreCodeInfo(
            canExtProto,
            makeClassCodeInfo('ExtProto', extProtoSrc, {
                classDefFolder: extProtoFolder,
                methodsBlocks: [[1, 4, 4, 7]],
                methods: [
                    { name: 'compute', declRange: [2, 12, 2, 19], range: [2, 8, 2, 27], isPrototype: true },
                    { name: 'missingImpl', declRange: [3, 12, 3, 23], range: [3, 8, 3, 28], isPrototype: true }
                ]
            }),
            extProtoSrc
        )
        h.fileInfoIndex.parseAndStoreCodeInfo(
            canExtProtoImpl,
            makeExternalMethodCodeInfo('compute', extProtoImplSrc, extProtoFolder, [0, 13, 0, 20], [0, 0, 2, 3]),
            extProtoImplSrc
        )
        const origGet = h.deps.documentManager.get
        const origAll = h.deps.documentManager.all
        const extProtoDoc = TextDocument.create(canExtProto, 'matlab', 1, extProtoSrc)
        ;(h.deps.documentManager as unknown as { get: (u: string) => TextDocument | undefined }).get = (u: string) =>
            toCanonicalFileUri(u) === canExtProto ? extProtoDoc : origGet(u)
        ;(h.deps.documentManager as unknown as { all: () => TextDocument[] }).all = () => [...origAll(), extProtoDoc]
        ;(h.deps.workspaceIndexer as unknown as { isUriEligibleForWorkspace: (u: string) => boolean }).isUriEligibleForWorkspace =
            (u: string) => toCanonicalFileUri(u) !== canExtProto && toCanonicalFileUri(u) !== canExtProtoImpl

        // R2 #3: Intermediate abstract Access = {?R2Friend} includes R2Friend and excludes R2Outsider!
        const absRes = await findImplementations(baseUri, Position.create(2, 10), h.deps)
        assert.strictEqual(absRes.status, 'complete')
        assert.deepStrictEqual(absRes.locations.map(l => l.uri), [toCanonicalFileUri(friendUri)])

        // R2 #4: Access = {?R2Base} allows subclass R2SelfAccSub!
        const selfAccRes = await findImplementations(baseUri, Position.create(5, 20), h.deps)
        assert.strictEqual(selfAccRes.status, 'complete')
        assert.deepStrictEqual(selfAccRes.locations.map(l => l.uri), [toCanonicalFileUri(selfAccSubUri)])

        // R2 #5: Static base method `statOp` excludes non-static subclass method `statOp(obj)`!
        const statRes = await findImplementations(baseUri, Position.create(9, 19), h.deps)
        assert.strictEqual(statRes.status, 'complete')
        assert.deepStrictEqual(statRes.locations, [])

        // R2 #6: Sealed method inside Sealed self-cycle STILL reports cycle (`partial`)!
        const lockedRes = await findImplementations(sealedSelfUri, Position.create(2, 19), h.deps)
        assert.strictEqual(lockedRes.status, 'partial')
        assert.strictEqual(lockedRes.cycles.length, 1)

        // R2 #2: External @ExtProto prototype returns @ExtProto/compute.m when present, partial when missing!
        const extComputeRes = await findImplementations(extProtoUri, Position.create(2, 14), h.deps)
        assert.strictEqual(extComputeRes.status, 'complete', extComputeRes.reason)
        assert.deepStrictEqual(extComputeRes.locations.map(l => l.uri), [canExtProtoImpl])

        const extMissingRes = await findImplementations(extProtoUri, Position.create(3, 14), h.deps)
        assert.strictEqual(extMissingRes.status, 'partial')
        assert.ok(extMissingRes.reason?.includes('Missing indexed concrete implementation file'))
    })
})
