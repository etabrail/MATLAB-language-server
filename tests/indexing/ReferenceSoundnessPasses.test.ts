// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import { Location, Position, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import type {
    CrossFileReferencesDependencies,
    ReferencesWithStatusResult,
    UnresolvedCandidateInfo
} from '../../src/indexing/ReferenceSearchTypes'
import { findCrossFileReferences } from '../../src/indexing/CrossFileReferenceEngine'
import { RequestType } from '../../src/indexing/SymbolSearchService'
import { analyzeFileDynamicDispatch, verifyAddpathMutation } from '../../src/indexing/DynamicDispatchAnalyzer'
import { EMPTY_SCOPE_IMPORT_TABLE, parseScopeImports, SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import ConfigurationManager from '../../src/lifecycle/ConfigurationManager'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'
import ClientConnection from '../../src/ClientConnection'
import getMockConnection from '../mocks/Connection.mock'

type RawRange = [number, number, number, number]

function r (arr: RawRange): Range {
    return Range.create(arr[0], arr[1], arr[2], arr[3])
}

function makeRef (line: number, startChar: number, expr: string): any {
    const parts = expr.split('.')
    const components: any[] = []
    let cur = startChar
    for (const part of parts) {
        components.push({
            name: part,
            range: [line, cur, line, cur + part.length]
        })
        cur += part.length + 1
    }
    return {
        name: expr,
        range: [line, startChar, line, startChar + expr.length],
        components
    }
}

function makeFn (
    name: string,
    declRange: RawRange,
    bodyRange: RawRange,
    opts: {
        isPublic?: boolean
        isConstructor?: boolean
        isStaticMethod?: boolean
        isPrototype?: boolean
        inputArgs?: string[]
        outputArgs?: string[]
        variableDefinitions?: any[]
        variableReferences?: any[]
        functionOrUnboundReferences?: any[]
        argumentsBlocks?: Array<{ range: RawRange }>
        globals?: string[]
        nestedScopes?: any[]
    } = {}
): any {
    return {
        declarationNameId: { name, range: declRange },
        range: bodyRange,
        isPublic: opts.isPublic ?? true,
        isConstructor: opts.isConstructor ?? false,
        isStaticMethod: opts.isStaticMethod ?? false,
        isPrototype: opts.isPrototype ?? false,
        inputArgs: opts.inputArgs ?? [],
        outputArgs: opts.outputArgs ?? [],
        variableDefinitions: opts.variableDefinitions ?? [],
        variableReferences: opts.variableReferences ?? [],
        functionOrUnboundReferences: opts.functionOrUnboundReferences ?? [],
        argumentsBlocks: opts.argumentsBlocks ?? [],
        globals: opts.globals ?? [],
        nestedScopes: opts.nestedScopes ?? []
    }
}

function makeCodeInfo (partial: Partial<CodeInfo>): CodeInfo {
    return {
        package: partial.package ?? '',
        sections: partial.sections ?? [],
        classReferences: partial.classReferences ?? [],
        conditionalBlocks: partial.conditionalBlocks ?? [],
        hasClassInfo: partial.hasClassInfo ?? false,
        classDefFolder: partial.classDefFolder,
        globalScope: partial.globalScope ?? {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: []
        }
    }
}

function createHarness (activePathDirs?: string[], matlabCwd?: string | null) {
    const fileInfoIndex = new FileInfoIndex()
    const openDocs = new Map<string, TextDocument>()
    const resolveMap = new Map<string, PathResolutionResult>()
    const eligibleFileKeys = new Set<string>()
    let wsEpoch = 1
    let pathEpoch = 1
    let mutationEpoch = 1

    const documentManager = {
        get: (uri: string) => openDocs.get(canonicalFileKey(uri)),
        all: () => Array.from(openDocs.values())
    } as unknown as TextDocuments<TextDocument>

    const wsState = {
        state: 'complete' as 'complete' | 'partial' | 'failed' | 'idle',
        epoch: wsEpoch,
        mutationEpoch,
        eligibleFileKeys,
        failedFiles: [] as string[],
        skippedFiles: [] as string[],
        error: undefined as string | undefined
    }

    const workspaceIndexer = {
        getState: () => ({
            ...wsState,
            epoch: wsEpoch,
            mutationEpoch,
            eligibleFileKeys: new Set(eligibleFileKeys)
        }),
        getStatus: () => ({
            ...wsState,
            epoch: wsEpoch,
            mutationEpoch
        }),
        getDiagnosticState: () => ({
            ...wsState,
            epoch: wsEpoch,
            mutationEpoch
        }),
        getMutationEpoch: () => mutationEpoch,
        ensureWorkspaceIndexed: async () => ({
            ...wsState,
            epoch: wsEpoch,
            mutationEpoch,
            eligibleFileKeys: new Set(eligibleFileKeys)
        }),
        isUriEligibleForWorkspace: () => true
    }

    const pathSynchronizer = {
        ensurePathReady: async () => pathEpoch,
        getPathEpoch: () => pathEpoch,
        getOrderedActivePaths: async () => activePathDirs ?? null,
        getSynchronizedWorkingDirectory: async () => matlabCwd ?? null
    }

    const pathResolver = {
        getCacheEpoch: () => 0,
        resolvePath: async (identifier: string): Promise<PathResolutionResult> => {
            return resolveMap.get(identifier) ?? { status: 'not_found' }
        }
    }

    const documentIndexer = {
        ensureDocumentIndexIsUpdated: async () => true,
        ensureAllOpenDocumentsIndexed: async () => true
    }

    const indexer = {
        indexFile: async () => {}
    }

    const addFile = (uriOrPath: string, codeInfo: CodeInfo, sourceText: string, open = true): string => {
        const canonicalUri = toCanonicalFileUri(uriOrPath)
        const key = canonicalFileKey(canonicalUri)
        if (open) {
            openDocs.set(key, TextDocument.create(canonicalUri, 'matlab', 1, sourceText))
            const tok = fileInfoIndex.markDocumentOpen(canonicalUri, 1)
            fileInfoIndex.commitCodeInfo(canonicalUri, codeInfo, tok, sourceText)
        } else {
            const tok = fileInfoIndex.beginDiskIndex(canonicalUri)
            if (tok != null) {
                fileInfoIndex.commitCodeInfo(canonicalUri, codeInfo, tok, sourceText)
            }
        }
        eligibleFileKeys.add(key)
        wsEpoch += 1
        mutationEpoch += 1
        return canonicalUri
    }

    const resolved = (uri: string): PathResolutionResult => ({
        status: 'resolved',
        uri: toCanonicalFileUri(uri),
        canonicalKey: canonicalFileKey(uri),
        fsPath: uri
    })

    const deps: CrossFileReferencesDependencies = {
        fileInfoIndex,
        documentManager,
        documentIndexer: documentIndexer as any,
        workspaceIndexer: workspaceIndexer as any,
        pathSynchronizer: pathSynchronizer as any,
        pathResolver: pathResolver as any,
        indexer: indexer as any,
        requestType: RequestType.References,
        activePathDirs
    }

    const query = async (uri: string, line: number, character: number, includeDeclaration = false): Promise<ReferencesWithStatusResult> => {
        const result = await findCrossFileReferences(uri, Position.create(line, character), includeDeclaration, deps)
        assert.ok(result != null)
        return result
    }

    return { addFile, resolved, resolveMap, query, deps, fileInfoIndex, wsState }
}

describe('Wave 5 Reference Soundness Passes 3-5 & Static Inheritance/Receivers', () => {
    beforeEach(() => {
        ClientConnection._setConnection(getMockConnection())
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            installPath: '',
            matlabConnectionTiming: 'onStart',
            indexWorkspace: true,
            telemetry: false,
            signIn: false,
            maxFileSizeForAnalysis: 0,
            ignoredPaths: [],
            ignoredPathsBaseUri: ''
        } as any)
    })

    afterEach(() => {
        sinon.restore()
        ClientConnection._clearConnection()
    })

    it('Pass 3: emits import-only references for functions, classes, and static methods, and downgrades non-literal import(...) to partial', async () => {
        const h = createHarness()

        const fnUri = h.addFile(
            'file:///repo/+pkg/helper.m',
            makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('helper', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }),
            'function helper()\nend\n'
        )

        const clsUri = h.addFile(
            'file:///repo/+pkg/Widget.m',
            makeCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Widget', range: [0, 9, 0, 15] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('make', [2, 17, 2, 21], [2, 8, 3, 11], { isStaticMethod: true })]
                    }
                }
            }),
            'classdef Widget\n    methods (Static)\n        function make()\n        end\n    end\nend\n'
        )

        // File containing ONLY import statements (zero bare calls!) + nested function (must NOT duplicate physical import!)
        const impOnlySrc = [
            'function impOnly()',
            '    import pkg.helper',
            '    import(\'pkg.Widget.*\');',
            '    import("pkg.Widget.make");',
            '    function inner()',
            '        x = 1;',
            '    end',
            'end'
        ].join('\n')
        const impOnlyUri = h.addFile(
            'file:///repo/impOnly.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('impOnly', [0, 9, 0, 16], [0, 0, 7, 3], {
                        functionOrUnboundReferences: [
                            makeRef(1, 4, 'import'),
                            makeRef(2, 4, 'import'),
                            makeRef(3, 4, 'import')
                        ],
                        nestedScopes: [makeFn('inner', [4, 13, 4, 18], [4, 4, 6, 7], { isPublic: false })]
                    })]
                }
            }),
            impOnlySrc
        )

        h.resolveMap.set('pkg.helper', h.resolved(fnUri))
        h.resolveMap.set('pkg.Widget', h.resolved(clsUri))

        const fnRes = await h.query(fnUri, 0, 10, false)
        assert.strictEqual(fnRes.status, 'complete')
        assert.deepStrictEqual(fnRes.locations, [
            Location.create(impOnlyUri, r([1, 15, 1, 21]))
        ])

        const clsRes = await h.query(clsUri, 0, 10, false)
        assert.strictEqual(clsRes.status, 'complete')
        assert.deepStrictEqual(clsRes.locations, [
            Location.create(impOnlyUri, r([2, 16, 2, 22])),
            Location.create(impOnlyUri, r([3, 16, 3, 22]))
        ])

        const statRes = await h.query(clsUri, 2, 18, false)
        assert.strictEqual(statRes.status, 'complete')
        assert.deepStrictEqual(statRes.locations, [
            Location.create(impOnlyUri, r([3, 23, 3, 27]))
        ])

        // Adding a non-literal `import(dynPkg)` downgrades workspace targets to `partial` even with zero calls
        h.addFile(
            'file:///repo/dynImp.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dynImp', [0, 9, 0, 15], [0, 0, 2, 3], {
                        inputArgs: ['dynPkg'],
                        functionOrUnboundReferences: [makeRef(1, 4, 'import')]
                    })]
                }
            }),
            'function dynImp(dynPkg)\n    import(dynPkg);\nend\n'
        )
        const fnPartial = await h.query(fnUri, 0, 10, false)
        assert.strictEqual(fnPartial.status, 'partial')
    })

    it('Pass 4: finds meta-class attributes, standalone ?pkg.Cls, and fromName literals, and downgrades dynamic fromName(var) to partial', async () => {
        const h = createHarness()

        const friendUri = h.addFile(
            'file:///repo/+pkg/Friend.m',
            makeCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Friend', range: [0, 9, 0, 15] },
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
                    }
                }
            }),
            'classdef Friend\nend\n'
        )

        const ownerSrc = [
            'classdef (AllowedSubclasses = ?pkg.Friend, InferiorClasses = {?pkg.Friend}) Owner',
            '    properties (GetAccess = ?pkg.Friend, SetAccess = {?pkg.Friend})',
            '        X',
            '    end',
            '    methods (Access = {?pkg.Friend})',
            '        function m()',
            '            a = ?pkg.Friend;',
            '            b = meta.class.fromName(\'pkg.Friend\');',
            '            c = matlab.metadata.Class.fromName("pkg.Friend");',
            '        end',
            '    end',
            '    events (ListenAccess = ?pkg.Friend, NotifyAccess = {?pkg.Friend})',
            '        Ev',
            '    end',
            'end'
        ].join('\n')
        const ownerUri = h.addFile(
            'file:///repo/Owner.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Owner', range: [0, 76, 0, 81] },
                        range: [0, 0, 14, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [4, 4, 10, 7] }],
                        eventsBlocks: [{ name: 'events', range: [11, 4, 13, 7] }],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('m', [5, 17, 5, 18], [5, 8, 9, 11], {
                            functionOrUnboundReferences: [
                                makeRef(7, 16, 'meta.class.fromName'),
                                makeRef(8, 16, 'matlab.metadata.Class.fromName')
                            ]
                        })]
                    }
                }
            }),
            ownerSrc
        )

        h.resolveMap.set('pkg.Friend', h.resolved(friendUri))

        const res = await h.query(friendUri, 0, 10, false)
        assert.strictEqual(res.status, 'complete')
        // 7 attribute refs + 1 standalone ?pkg.Friend + 2 fromName literal refs = 10 locations
        assert.strictEqual(res.locations.length, 10)
        for (const loc of res.locations) {
            assert.strictEqual(loc.uri, ownerUri)
            const lineText = ownerSrc.split('\n')[loc.range.start.line]
            assert.strictEqual(lineText.slice(loc.range.start.character, loc.range.end.character), 'Friend')
        }

        // Keep the source spelling of unresolved command arguments, even when their values are blank.
        const dynamicSource = [
            'function dynMeta(clsName)',
            '    mc = meta.class.fromName(clsName);',
            '    meta.class.fromName \'\';',
            '    matlab.metadata.Class.fromName \'   \';',
            'end'
        ].join('\n')
        h.addFile(
            'file:///repo/dynMeta.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dynMeta', [0, 9, 0, 16], [0, 0, 4, 3], {
                        inputArgs: ['clsName'],
                        functionOrUnboundReferences: [
                            makeRef(1, 9, 'meta.class.fromName'),
                            makeRef(2, 4, 'meta.class.fromName'),
                            makeRef(3, 4, 'matlab.metadata.Class.fromName')
                        ]
                    })]
                }
            }),
            dynamicSource
        )
        const resPartial = await h.query(friendUri, 0, 10, false)
        assert.strictEqual(resPartial.status, 'partial')
        const unresolved = resPartial.unresolvedCandidates ?? []
        assert.ok(unresolved.some(u => u.expression === 'meta.class.fromName(clsName)'))
        assert.ok(unresolved.some(u => u.expression === '\'\''))
        assert.ok(unresolved.some(u => u.expression === '\'   \''))
    })

    it('Pass 5: handles eval*/assignin caller propagation, feval/str2func/runtests literals vs dynamic calls', async () => {
        const h = createHarness()

        const fnUri = h.addFile(
            'file:///repo/+pkg/work.m',
            makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('work', [0, 9, 0, 13], [0, 0, 2, 3], {
                        variableDefinitions: [makeRef(1, 4, 'localVal')],
                        variableReferences: [makeRef(1, 4, 'localVal')]
                    })]
                }
            }),
            'function work()\n    localVal = 1;\nend\n'
        )

        const callerSrc = [
            'function callIt()',
            '    work();',
            '    import pkg.work',
            '    feval(\'work\');',
            '    f = str2func("pkg.work");',
            '    runtests(\'pkg.work\');',
            '    feval(@(x) x + 1, 2);',
            'end'
        ].join('\n')
        const callerUri = h.addFile(
            'file:///repo/callIt.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('callIt', [0, 9, 0, 15], [0, 0, 7, 3], {
                        functionOrUnboundReferences: [
                            makeRef(1, 4, 'work'),
                            makeRef(2, 4, 'import'),
                            makeRef(3, 4, 'feval'),
                            makeRef(4, 8, 'str2func'),
                            makeRef(5, 4, 'runtests'),
                            makeRef(6, 4, 'feval')
                        ]
                    })]
                }
            }),
            callerSrc
        )

        h.resolveMap.set('pkg.work', h.resolved(fnUri))

        // Ordinary and literal dynamic calls plus import emit 5 exact locations cleanly (`complete`)
        const litRes = await h.query(fnUri, 0, 10, false)
        assert.strictEqual(litRes.status, 'complete')
        assert.deepStrictEqual(litRes.locations, [
            Location.create(callerUri, r([1, 4, 1, 8])),
            Location.create(callerUri, r([2, 15, 2, 19])),
            Location.create(callerUri, r([3, 11, 3, 15])),
            Location.create(callerUri, r([4, 22, 4, 26])),
            Location.create(callerUri, r([5, 18, 5, 22]))
        ])

        // Local variable `localVal` is `complete` before any `assignin('caller', ...)` exists
        const localClean = await h.query(fnUri, 1, 6, true)
        assert.strictEqual(localClean.status, 'complete')

        // Adding literal `eval('disp(1)')` downgrades workspace targets to `partial` (ALL eval forms fail closed!)
        h.addFile(
            'file:///repo/hasEval.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('hasEval', [0, 9, 0, 16], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'eval')]
                    })]
                }
            }),
            'function hasEval()\n    eval(\'disp(1)\');\nend\n'
        )
        const evalPartial = await h.query(fnUri, 0, 10, false)
        assert.strictEqual(evalPartial.status, 'partial')

        // `eval` in another file does NOT downgrade `localVal` in `work.m`, but `assignin('caller', ...)` DOES!
        const localStillClean = await h.query(fnUri, 1, 6, true)
        assert.strictEqual(localStillClean.status, 'complete')

        h.addFile(
            'file:///repo/mutatesCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('mutatesCaller', [0, 9, 0, 22], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'assignin')]
                    })]
                }
            }),
            'function mutatesCaller()\n    assignin(\'caller\', \'localVal\', 99);\nend\n'
        )
        const localDowngraded = await h.query(fnUri, 1, 6, true)
        assert.strictEqual(localDowngraded.status, 'partial')
    })

    it('Pass 5: resolves jam-da-style run(fullfile(matlabDir, startup.m)) with before/after path-order proof, detects addpath collision, rmpath, and injected-var shadowing', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-pass5-'))
        try {
            const matlabDir = path.join(tmpRoot, 'matlab')
            const srcDir = path.join(matlabDir, 'src')
            const pkgDir = path.join(srcDir, '+aa')
            const configDir = path.join(matlabDir, 'config')
            const testsDir = path.join(matlabDir, 'tests')
            const fixturesDir = path.join(testsDir, 'fixtures')
            await fs.mkdir(pkgDir, { recursive: true })
            await fs.mkdir(configDir, { recursive: true })
            await fs.mkdir(fixturesDir, { recursive: true })

            const startupPath = path.join(matlabDir, 'startup.m')
            const capturePath = path.join(fixturesDir, 'captureGoldenBaseline.m')
            const targetFnPath = path.join(pkgDir, 'unusedFn.m')
            const configFnPath = path.join(configDir, 'defaultCfg.m')
            const testFnPath = path.join(testsDir, 'TestDemo.m')

            await fs.writeFile(startupPath, 'thisFile = mfilename(\'fullpath\');\nmatlabRoot = fileparts(thisFile);\nsrcDir = fullfile(matlabRoot, \'src\');\nconfigDir = fullfile(matlabRoot, \'config\');\naddpath(srcDir, configDir);\n')
            await fs.writeFile(capturePath, 'function captureGoldenBaseline()\nthisDir = fileparts(mfilename(\'fullpath\'));\ntestsDir = fileparts(thisDir);\nmatlabDir = fileparts(testsDir);\nrun(fullfile(matlabDir, \'startup.m\'));\nif isempty(strfind(path, testsDir))\n    addpath(testsDir);\nend\nend\n')
            await fs.writeFile(targetFnPath, 'function unusedFn()\nend\n')
            await fs.writeFile(configFnPath, 'function defaultCfg()\nend\n')
            await fs.writeFile(testFnPath, 'classdef TestDemo\nend\n')

            // Ordered active MATLAB path matching jam-da: [tmpRoot, srcDir, configDir, testsDir]
            const h = createHarness([tmpRoot, srcDir, configDir, testsDir])

            const startupSrc = await fs.readFile(startupPath, 'utf8')
            h.addFile(
                startupPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [
                            makeRef(0, 0, 'thisFile'),
                            makeRef(1, 0, 'matlabRoot'),
                            makeRef(2, 0, 'srcDir'),
                            makeRef(3, 0, 'configDir')
                        ],
                        variableReferences: [
                            makeRef(0, 0, 'thisFile'),
                            makeRef(1, 0, 'matlabRoot'),
                            makeRef(1, 23, 'thisFile'),
                            makeRef(2, 0, 'srcDir'),
                            makeRef(2, 18, 'matlabRoot'),
                            makeRef(3, 0, 'configDir'),
                            makeRef(3, 21, 'matlabRoot'),
                            makeRef(4, 8, 'srcDir'),
                            makeRef(4, 16, 'configDir')
                        ],
                        functionOrUnboundReferences: [
                            makeRef(0, 11, 'mfilename'),
                            makeRef(1, 13, 'fileparts'),
                            makeRef(2, 9, 'fullfile'),
                            makeRef(3, 12, 'fullfile'),
                            makeRef(4, 0, 'addpath')
                        ],
                        globals: [],
                        functionScopes: []
                    }
                }),
                startupSrc
            )

            const captureSrc = await fs.readFile(capturePath, 'utf8')
            const captureUri = h.addFile(
                capturePath,
                makeCodeInfo({
                    conditionalBlocks: [{
                        range: [5, 0, 7, 3],
                        startKeywordRange: [5, 0, 5, 2],
                        endKeywordRange: [7, 0, 7, 3],
                        middleKeywordRanges: []
                    }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('captureGoldenBaseline', [0, 9, 0, 30], [0, 0, 8, 3], {
                            variableDefinitions: [
                                makeRef(1, 0, 'thisDir'),
                                makeRef(2, 0, 'testsDir'),
                                makeRef(3, 0, 'matlabDir')
                            ],
                            variableReferences: [
                                makeRef(1, 0, 'thisDir'),
                                makeRef(2, 0, 'testsDir'),
                                makeRef(2, 21, 'thisDir'),
                                makeRef(3, 0, 'matlabDir'),
                                makeRef(3, 22, 'testsDir'),
                                makeRef(4, 13, 'matlabDir'),
                                makeRef(5, 25, 'testsDir'),
                                makeRef(6, 12, 'testsDir')
                            ],
                            functionOrUnboundReferences: [
                                makeRef(1, 10, 'fileparts'),
                                makeRef(1, 20, 'mfilename'),
                                makeRef(2, 11, 'fileparts'),
                                makeRef(3, 12, 'fileparts'),
                                makeRef(4, 0, 'run'),
                                makeRef(4, 4, 'fullfile'),
                                makeRef(5, 3, 'isempty'),
                                makeRef(5, 11, 'strfind'),
                                makeRef(5, 19, 'path'),
                                makeRef(6, 4, 'addpath')
                            ]
                        })]
                    }
                }),
                captureSrc
            )

            const targetUri = h.addFile(
                targetFnPath,
                makeCodeInfo({
                    package: 'aa',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('unusedFn', [0, 9, 0, 17], [0, 0, 1, 3])]
                    }
                }),
                'function unusedFn()\nend\n'
            )
            h.resolveMap.set('aa.unusedFn', h.resolved(targetUri))

            // 1. Disjoint folders + disjoint injected vars -> aa.unusedFn stays `complete`!
            const cleanRes = await h.query(targetUri, 0, 10, false)
            assert.strictEqual(cleanRes.status, 'complete')
            assert.deepStrictEqual(cleanRes.locations, [])

            // 2. Local variable `matlabDir` inside captureGoldenBaseline.m (which calls run(...)) -> `partial`!
            const localInCapture = await h.query(captureUri, 3, 2, true)
            assert.strictEqual(localInCapture.status, 'partial')

            // 3. Introduce a colliding `defaultCfg.m` in `testsDir`: now `addpath(testsDir)` jumps
            //    `testsDir` ABOVE `configDir` where both define `defaultCfg.m` -> MUST downgrade to `partial`!
            const collidingPath = path.join(testsDir, 'defaultCfg.m')
            await fs.writeFile(collidingPath, 'function defaultCfg()\nend\n')
            const collisionRes = await h.query(targetUri, 0, 10, false)
            assert.strictEqual(collisionRes.status, 'partial')
            assert.ok((collisionRes.unresolvedCandidates ?? []).some(u => u.reason.toLowerCase().includes('defaultcfg')))
            await fs.unlink(collidingPath)

            // 4. Resolved run('setup.m') injecting `foo = [10 20]` suppresses false-positive foo(1) AND downgrades foo.m to `partial`
            const fooPath = path.join(srcDir, 'foo.m')
            const setupPath = path.join(srcDir, 'setup.m')
            const useSetupPath = path.join(srcDir, 'useSetup.m')
            await fs.writeFile(fooPath, 'function y = foo(x)\ny = x;\nend\n')
            await fs.writeFile(setupPath, 'foo = [10 20];\n')
            await fs.writeFile(useSetupPath, 'function useSetup()\n    run(\'setup.m\');\n    y = foo(1);\nend\n')

            const fooUri = h.addFile(
                fooPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('foo', [0, 13, 0, 16], [0, 0, 2, 3])]
                    }
                }),
                'function y = foo(x)\ny = x;\nend\n'
            )
            const setupUri = h.addFile(
                setupPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'foo')],
                        variableReferences: [makeRef(0, 0, 'foo')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'foo = [10 20];\n'
            )
            h.addFile(
                useSetupPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('useSetup', [0, 9, 0, 17], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'run'),
                                makeRef(2, 8, 'foo')
                            ]
                        })]
                    }
                }),
                'function useSetup()\n    run(\'setup.m\');\n    y = foo(1);\nend\n'
            )
            h.resolveMap.set('foo', h.resolved(fooUri))
            h.resolveMap.set('setup', h.resolved(setupUri))

            const fooRes = await h.query(fooUri, 0, 14, false)
            assert.strictEqual(fooRes.status, 'partial')
            // `foo(1)` after `run('setup.m')` MUST NOT be falsely attributed as a confirmed reference to `foo.m`
            assert.deepStrictEqual(fooRes.locations, [])

            // 5. rmpath unconditionally downgrades workspace target to `partial`
            const rmPathFile = path.join(srcDir, 'dropPath.m')
            await fs.writeFile(rmPathFile, 'function dropPath()\n    rmpath(\'x\');\nend\n')
            h.addFile(
                rmPathFile,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('dropPath', [0, 9, 0, 17], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'rmpath')]
                        })]
                    }
                }),
                'function dropPath()\n    rmpath(\'x\');\nend\n'
            )
            const rmRes = await h.query(targetUri, 0, 10, false)
            assert.strictEqual(rmRes.status, 'partial')
        } finally {
            await fs.rm(tmpRoot, { recursive: true, force: true })
        }
    })

    it('Static-method inheritance & receiver checks: matches Sub.baseStatic(), excludes shadowing subclasses, flags untyped obj.baseStatic(), skips incompatible typed receivers', async () => {
        const h = createHarness()

        const baseUri = h.addFile(
            'file:///repo/Base.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Base', range: [0, 9, 0, 13] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true })]
                    }
                }
            }),
            'classdef Base\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n'
        )

        const subUri = h.addFile(
            'file:///repo/Sub.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Sub', range: [0, 9, 0, 12] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'Base', range: [0, 15, 0, 19] }],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }),
            'classdef Sub < Base\nend\n'
        )

        const shadowSubUri = h.addFile(
            'file:///repo/ShadowSub.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ShadowSub', range: [0, 9, 0, 18] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'Base', range: [0, 21, 0, 25] }],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true })]
                    }
                }
            }),
            'classdef ShadowSub < Base\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n'
        )

        const otherUri = h.addFile(
            'file:///repo/Other.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Other', range: [0, 9, 0, 14] },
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
                    }
                }
            }),
            'classdef Other\nend\n'
        )

        const callInheritedSrc = [
            'function callInherited(x)',
            '    arguments',
            '        x (1,1) Other',
            '    end',
            '    Sub.baseStatic();',
            '    ShadowSub.baseStatic();',
            '    x.baseStatic();',
            'end'
        ].join('\n')
        const callInheritedUri = h.addFile(
            'file:///repo/callInherited.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('callInherited', [0, 9, 0, 22], [0, 0, 7, 3], {
                        inputArgs: ['x'],
                        argumentsBlocks: [{ range: [1, 4, 3, 7] }],
                        variableDefinitions: [makeRef(0, 23, 'x'), makeRef(2, 8, 'x')],
                        variableReferences: [makeRef(0, 23, 'x'), makeRef(2, 8, 'x'), makeRef(6, 4, 'x.baseStatic')],
                        functionOrUnboundReferences: [
                            makeRef(4, 4, 'Sub.baseStatic'),
                            makeRef(5, 4, 'ShadowSub.baseStatic')
                        ]
                    })]
                }
            }),
            callInheritedSrc
        )

        h.resolveMap.set('Base', h.resolved(baseUri))
        h.resolveMap.set('Sub', h.resolved(subUri))
        h.resolveMap.set('ShadowSub', h.resolved(shadowSubUri))
        h.resolveMap.set('Other', h.resolved(otherUri))

        // Matches Sub.baseStatic(), excludes ShadowSub.baseStatic(), and skips typed incompatible x (Other)!
        const cleanRes = await h.query(baseUri, 2, 19, false)
        assert.strictEqual(cleanRes.status, 'complete')
        assert.deepStrictEqual(cleanRes.locations, [
            Location.create(callInheritedUri, r([4, 8, 4, 18]))
        ])

        // Adding untyped variable receiver `obj.baseStatic()` downgrades Base.baseStatic to `partial`
        const untypedUri = h.addFile(
            'file:///repo/untypedRecv.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('untypedRecv', [0, 9, 0, 20], [0, 0, 2, 3], {
                        inputArgs: ['obj'],
                        variableDefinitions: [makeRef(0, 21, 'obj')],
                        variableReferences: [makeRef(0, 21, 'obj'), makeRef(1, 4, 'obj.baseStatic')]
                    })]
                }
            }),
            'function untypedRecv(obj)\n    obj.baseStatic();\nend\n'
        )
        const partialRes = await h.query(baseUri, 2, 19, false)
        assert.strictEqual(partialRes.status, 'partial')
        assert.ok((partialRes.unresolvedCandidates ?? []).some(u =>
            canonicalFileKey(u.uri) === canonicalFileKey(untypedUri) &&
            u.reason.includes('Untyped receiver access')
        ))
    })

    it('Round-1 Regressions (#1, #2, #4, #5, #7, #10, #11, #12, #16, #17, #22)', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-r1-'))
        try {
            // --- #1: Composed literal feval/str2func targeting dynamic builtins ---
            const h1 = createHarness()
            const fooUri = h1.addFile(
                'file:///repo/foo.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 2, 3], {
                            variableDefinitions: [makeRef(1, 4, 'loc')],
                            variableReferences: [makeRef(1, 4, 'loc')]
                        })]
                    }
                }),
                'function foo()\n    loc = 1;\nend\n'
            )
            h1.resolveMap.set('foo', h1.resolved(fooUri))
            h1.addFile(
                'file:///repo/indirectEval.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('indirectEval', [0, 9, 0, 21], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'feval')]
                        })]
                    }
                }),
                'function indirectEval()\n    feval(\'eval\', \'foo()\');\nend\n'
            )
            assert.strictEqual((await h1.query(fooUri, 0, 10, false)).status, 'partial')

            // feval('assignin', 'caller', 'loc', 2) MUST also propagate to cross-workspace local vars!
            const h1b = createHarness()
            const fooUri2 = h1b.addFile(
                'file:///repo/foo2.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('foo2', [0, 9, 0, 13], [0, 0, 2, 3], {
                            variableDefinitions: [makeRef(1, 4, 'loc')],
                            variableReferences: [makeRef(1, 4, 'loc')]
                        })]
                    }
                }),
                'function foo2()\n    loc = 1;\nend\n'
            )
            h1b.addFile(
                'file:///repo/indirectAssignin.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('indirectAssignin', [0, 9, 0, 25], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'feval')]
                        })]
                    }
                }),
                'function indirectAssignin()\n    feval(\'assignin\', \'caller\', \'loc\', 2);\nend\n'
            )
            assert.strictEqual((await h1b.query(fooUri2, 1, 5, true)).status, 'partial')

            // --- #2 & #5: Dynamic/indexed/chained static-method receivers + run() tainting typed receivers ---
            const baseCodeInfo = makeCodeInfo({
                hasClassInfo: true,
                classReferences: [{ name: 'Base', range: [0, 9, 0, 13] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Base', range: [0, 9, 0, 13] },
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
                            makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true, isPublic: true })
                        ]
                    }
                }
            })
            const baseSrc = 'classdef Base\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n'

            const h2 = createHarness()
            const baseUri = h2.addFile('file:///repo/Base.m', baseCodeInfo, baseSrc)
            h2.resolveMap.set('Base', h2.resolved(baseUri))
            // Unrelated indexed access `vSig(1).Version` stays `complete`
            h2.addFile(
                'file:///repo/unrelatedIdx.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('unrelatedIdx', [0, 9, 0, 21], [0, 0, 2, 3], {
                            inputArgs: ['vSig'],
                            variableDefinitions: [makeRef(0, 22, 'vSig')],
                            variableReferences: [makeRef(0, 22, 'vSig'), makeRef(1, 8, 'vSig')]
                        })]
                    }
                }),
                'function unrelatedIdx(vSig)\n    v = vSig(1).Version;\nend\n'
            )
            assert.strictEqual((await h2.query(baseUri, 2, 19, false)).status, 'complete')

            // Indexed matching access `objs(1).baseStatic()` -> `partial`!
            const h2idx = createHarness()
            const bIdx = h2idx.addFile('file:///repo/Base.m', baseCodeInfo, baseSrc)
            h2idx.resolveMap.set('Base', h2idx.resolved(bIdx))
            h2idx.addFile(
                'file:///repo/idxCall.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('idxCall', [0, 9, 0, 16], [0, 0, 2, 3], {
                            inputArgs: ['objs'],
                            variableDefinitions: [makeRef(0, 17, 'objs')],
                            variableReferences: [makeRef(0, 17, 'objs'), makeRef(1, 4, 'objs')]
                        })]
                    }
                }),
                'function idxCall(objs)\n    objs(1).baseStatic();\nend\n'
            )
            assert.strictEqual((await h2idx.query(bIdx, 2, 19, false)).status, 'partial')

            // Dynamic member access `obj.(m)()` -> `partial`!
            const h2dyn = createHarness()
            const bDyn = h2dyn.addFile('file:///repo/Base.m', baseCodeInfo, baseSrc)
            h2dyn.resolveMap.set('Base', h2dyn.resolved(bDyn))
            h2dyn.addFile(
                'file:///repo/dynCall.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('dynCall', [0, 9, 0, 16], [0, 0, 2, 3], {
                            inputArgs: ['obj', 'm'],
                            variableDefinitions: [makeRef(0, 17, 'obj'), makeRef(0, 22, 'm')],
                            variableReferences: [makeRef(0, 17, 'obj'), makeRef(1, 4, 'obj'), makeRef(1, 9, 'm')]
                        })]
                    }
                }),
                'function dynCall(obj, m)\n    obj.(m)();\nend\n'
            )
            assert.strictEqual((await h2dyn.query(bDyn, 2, 19, false)).status, 'partial')

            // #5: `run('setup5.m')` injecting `x = 1` invalidates `arguments; x Other; end` -> `partial`!
            const h5 = createHarness()
            const b5 = h5.addFile('file:///repo/Base.m', baseCodeInfo, baseSrc)
            h5.addFile(
                'file:///repo/Other.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [{ name: 'Other', range: [0, 9, 0, 14] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'Other', range: [0, 9, 0, 14] },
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
                        }
                    }
                }),
                'classdef Other\nend\n'
            )
            const setup5Uri = h5.addFile(
                'file:///repo/setup5.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'x')],
                        variableReferences: [makeRef(0, 0, 'x')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'x = 1;\n'
            )
            h5.resolveMap.set('Base', h5.resolved(b5))
            h5.resolveMap.set('setup5', h5.resolved(setup5Uri))
            h5.addFile(
                'file:///repo/taintedTyped.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('taintedTyped', [0, 9, 0, 21], [0, 0, 6, 3], {
                            inputArgs: ['x'],
                            argumentsBlocks: [{ range: [1, 4, 3, 7] }],
                            variableDefinitions: [makeRef(0, 22, 'x')],
                            variableReferences: [makeRef(0, 22, 'x'), makeRef(5, 4, 'x.baseStatic')],
                            functionOrUnboundReferences: [makeRef(4, 4, 'run')]
                        })]
                    }
                }),
                'function taintedTyped(x)\n    arguments\n        x Other\n    end\n    run(\'setup5.m\');\n    x.baseStatic();\nend\n'
            )
            assert.strictEqual((await h5.query(b5, 2, 19, false)).status, 'partial')

            // --- #7: Pass 4 `fromName` represented via `codeInfo.classReferences` ---
            const h7 = createHarness()
            const targetClsUri = h7.addFile(
                'file:///repo/+pkg/TargetCls.m',
                makeCodeInfo({
                    package: 'pkg',
                    hasClassInfo: true,
                    classReferences: [{ name: 'TargetCls', range: [0, 9, 0, 18] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'TargetCls', range: [0, 9, 0, 18] },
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
                        }
                    }
                }),
                'classdef TargetCls\nend\n'
            )
            const clsRefCallerUri = h7.addFile(
                'file:///repo/fromNameViaClassRef.m',
                makeCodeInfo({
                    classReferences: [
                        { name: 'matlab.metadata.Class', range: [1, 8, 1, 29] }
                    ],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('fromNameViaClassRef', [0, 9, 0, 28], [0, 0, 2, 3])]
                    }
                }),
                'function fromNameViaClassRef()\n    m = matlab.metadata.Class.fromName(\'pkg.TargetCls\');\nend\n'
            )
            h7.resolveMap.set('pkg.TargetCls', h7.resolved(targetClsUri))
            const h7Lit = await h7.query(targetClsUri, 0, 11, false)
            assert.strictEqual(h7Lit.status, 'complete')
            assert.strictEqual(h7Lit.locations.length, 1)
            assert.strictEqual(canonicalFileKey(h7Lit.locations[0].uri), canonicalFileKey(clsRefCallerUri))

            h7.addFile(
                'file:///repo/dynFromNameViaClassRef.m',
                makeCodeInfo({
                    classReferences: [
                        { name: 'matlab.metadata.Class', range: [1, 8, 1, 29] }
                    ],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('dynFromNameViaClassRef', [0, 9, 0, 31], [0, 0, 2, 3], {
                            inputArgs: ['nm']
                        })]
                    }
                }),
                'function dynFromNameViaClassRef(nm)\n    m = matlab.metadata.Class.fromName(nm);\nend\n'
            )
            assert.strictEqual((await h7.query(targetClsUri, 0, 11, false)).status, 'partial')

            // --- #4 & #22: Relative addpath fails closed; >32 disjoint path inversions succeed; relative run(fullfile('sub','setup.m')) resolves via matlabCwd ---
            const h4 = createHarness([tmpRoot])
            const relTargetUri = h4.addFile(
                path.join(tmpRoot, 'relTarget.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('relTarget', [0, 9, 0, 18], [0, 0, 1, 3])]
                    }
                }),
                'function relTarget()\nend\n'
            )
            h4.resolveMap.set('relTarget', h4.resolved(relTargetUri))
            h4.addFile(
                path.join(tmpRoot, 'relAddpath.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('relAddpath', [0, 9, 0, 19], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'addpath')]
                        })]
                    }
                }),
                'function relAddpath()\n    addpath(\'lib\');\nend\n'
            )
            assert.strictEqual((await h4.query(relTargetUri, 0, 11, false)).status, 'partial')

            // #22a: verifyAddpathMutation across 40 disjoint folders (> old 32 cap) succeeds!
            const manyDirs: string[] = []
            for (let idx = 0; idx < 42; idx++) {
                const d = path.join(tmpRoot, `tb_${idx}`)
                await fs.mkdir(d, { recursive: true })
                await fs.writeFile(path.join(d, `fn_${idx}.m`), `function fn_${idx}()\nend\n`)
                manyDirs.push(d)
            }
            const manyVerify = await verifyAddpathMutation([manyDirs[41]], 'begin', manyDirs)
            assert.strictEqual(manyVerify.safe, true)

            // #22b: deterministic `run(fullfile('sub', 'setup.m'))` resolves via synchronized matlabCwd!
            const subDir = path.join(tmpRoot, 'sub')
            await fs.mkdir(subDir, { recursive: true })
            const subSetupPath = path.join(subDir, 'setup.m')
            await fs.writeFile(subSetupPath, 'subVar = 1;\n')
            const h22 = createHarness([tmpRoot, subDir], tmpRoot)
            const t22Uri = h22.addFile(
                path.join(tmpRoot, 'cleanFn.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('cleanFn', [0, 9, 0, 16], [0, 0, 1, 3])]
                    }
                }),
                'function cleanFn()\nend\n'
            )
            h22.resolveMap.set('cleanFn', h22.resolved(t22Uri))
            h22.addFile(
                subSetupPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'subVar')],
                        variableReferences: [makeRef(0, 0, 'subVar')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'subVar = 1;\n'
            )
            h22.addFile(
                path.join(tmpRoot, 'runSub.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('runSub', [0, 9, 0, 15], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'run'), makeRef(1, 8, 'fullfile')]
                        })]
                    }
                }),
                'function runSub()\n    run(fullfile(\'sub\', \'setup.m\'));\nend\n'
            )
            assert.strictEqual((await h22.query(t22Uri, 0, 11, false)).status, 'complete')

            // --- #10: Real captureGoldenBaseline.m pattern: `scenario = aa.scenario.compile(...)` AFTER `run(startup.m)` stays `complete`! ---
            const jamMatlab = path.join(tmpRoot, 'jam', 'matlab')
            const jamSrc = path.join(jamMatlab, 'src')
            const jamScenDir = path.join(jamSrc, '+aa', '+scenario')
            const jamFixtures = path.join(jamMatlab, 'tests', 'fixtures')
            await fs.mkdir(jamScenDir, { recursive: true })
            await fs.mkdir(jamFixtures, { recursive: true })
            const jamStartupPath = path.join(jamMatlab, 'startup.m')
            const jamCapturePath = path.join(jamFixtures, 'captureGoldenBaseline.m')
            const jamCompilePath = path.join(jamScenDir, 'compile.m')
            const jamStartupSrc = 'thisFile = mfilename(\'fullpath\');\nmatlabRoot = fileparts(thisFile);\nsrcDir = fullfile(matlabRoot, \'src\');\naddpath(srcDir);\n'
            const jamCaptureSrc = [
                'function captureGoldenBaseline()',
                '    thisDir = fileparts(mfilename(\'fullpath\'));',
                '    testsDir = fileparts(thisDir);',
                '    matlabDir = fileparts(testsDir);',
                '    run(fullfile(matlabDir, \'startup.m\'));',
                '    scenario = aa.scenario.compile();',
                'end'
            ].join('\n') + '\n'
            await fs.writeFile(jamStartupPath, jamStartupSrc)
            await fs.writeFile(jamCapturePath, jamCaptureSrc)
            await fs.writeFile(jamCompilePath, 'function out = compile()\n    out = 1;\nend\n')

            const h10 = createHarness([jamSrc, jamMatlab])
            h10.addFile(
                jamStartupPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'thisFile'), makeRef(1, 0, 'matlabRoot'), makeRef(2, 0, 'srcDir')],
                        variableReferences: [
                            makeRef(0, 0, 'thisFile'), makeRef(1, 0, 'matlabRoot'), makeRef(1, 23, 'thisFile'),
                            makeRef(2, 0, 'srcDir'), makeRef(2, 18, 'matlabRoot'), makeRef(3, 8, 'srcDir')
                        ],
                        functionOrUnboundReferences: [
                            makeRef(0, 11, 'mfilename'), makeRef(1, 13, 'fileparts'),
                            makeRef(2, 9, 'fullfile'), makeRef(3, 0, 'addpath')
                        ],
                        globals: [],
                        functionScopes: []
                    }
                }),
                jamStartupSrc
            )
            const jamCaptureUri = h10.addFile(
                jamCapturePath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('captureGoldenBaseline', [0, 9, 0, 30], [0, 0, 6, 3], {
                            variableDefinitions: [
                                makeRef(1, 4, 'thisDir'), makeRef(2, 4, 'testsDir'),
                                makeRef(3, 4, 'matlabDir'), makeRef(5, 4, 'scenario')
                            ],
                            variableReferences: [
                                makeRef(1, 4, 'thisDir'), makeRef(2, 4, 'testsDir'), makeRef(2, 25, 'thisDir'),
                                makeRef(3, 4, 'matlabDir'), makeRef(3, 26, 'testsDir'),
                                makeRef(4, 17, 'matlabDir'), makeRef(5, 4, 'scenario')
                            ],
                            functionOrUnboundReferences: [
                                makeRef(1, 14, 'fileparts'), makeRef(1, 24, 'mfilename'),
                                makeRef(2, 15, 'fileparts'), makeRef(3, 16, 'fileparts'),
                                makeRef(4, 4, 'run'), makeRef(4, 8, 'fullfile'),
                                makeRef(5, 15, 'aa.scenario.compile')
                            ]
                        })]
                    }
                }),
                jamCaptureSrc
            )
            const jamCompileUri = h10.addFile(
                jamCompilePath,
                makeCodeInfo({
                    package: 'aa.scenario',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('compile', [0, 15, 0, 22], [0, 0, 2, 3])]
                    }
                }),
                'function out = compile()\n    out = 1;\nend\n'
            )
            h10.resolveMap.set('aa.scenario.compile', h10.resolved(jamCompileUri))
            const h10Res = await h10.query(jamCompileUri, 0, 17, false)
            assert.strictEqual(h10Res.status, 'complete')
            assert.strictEqual(h10Res.locations.length, 1)
            assert.strictEqual(canonicalFileKey(h10Res.locations[0].uri), canonicalFileKey(jamCaptureUri))

            // --- #11: Shadowing of `fullfile` by file-local function aborts pure path eval -> `partial` ---
            const h11 = createHarness([tmpRoot])
            const t11Uri = h11.addFile(
                path.join(tmpRoot, 't11.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('t11', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function t11()\nend\n'
            )
            h11.resolveMap.set('t11', h11.resolved(t11Uri))
            h11.addFile(
                path.join(tmpRoot, 'shadowFullfile.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('shadowFullfile', [0, 9, 0, 23], [0, 0, 2, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4, 'run'), makeRef(1, 8, 'fullfile')]
                            }),
                            makeFn('fullfile', [4, 13, 4, 21], [4, 0, 6, 3], { isPublic: false })
                        ]
                    }
                }),
                'function shadowFullfile()\n    run(fullfile(\'a\', \'b.m\'));\nend\n\nfunction p = fullfile(varargin)\n    p = \'/outside.m\';\nend\n'
            )
            assert.strictEqual((await h11.query(t11Uri, 0, 10, false)).status, 'partial')

            // --- #12: Ordered run taint inside transitively executed script (`p = 'a.m'; run('mutate.m'); run(p);`) ---
            const h12 = createHarness([tmpRoot], tmpRoot)
            const t12Uri = h12.addFile(
                path.join(tmpRoot, 't12.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('t12', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function t12()\nend\n'
            )
            h12.resolveMap.set('t12', h12.resolved(t12Uri))
            const a12Uri = h12.addFile(
                path.join(tmpRoot, 'a12.m'),
                makeCodeInfo({ globalScope: { variableDefinitions: [], variableReferences: [], functionOrUnboundReferences: [], globals: [], functionScopes: [] } }),
                'x12 = 1;\n'
            )
            const mutate12Uri = h12.addFile(
                path.join(tmpRoot, 'mutate12.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'p')],
                        variableReferences: [makeRef(0, 0, 'p')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'p = \'b12.m\';\n'
            )
            const outer12Uri = h12.addFile(
                path.join(tmpRoot, 'outer12.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'p')],
                        variableReferences: [makeRef(0, 0, 'p'), makeRef(2, 4, 'p')],
                        functionOrUnboundReferences: [makeRef(1, 0, 'run'), makeRef(2, 0, 'run')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'p = \'a12.m\';\nrun(\'mutate12.m\');\nrun(p);\n'
            )
            h12.addFile(
                path.join(tmpRoot, 'driver12.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('driver12', [0, 9, 0, 17], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                        })]
                    }
                }),
                'function driver12()\n    run(\'outer12.m\');\nend\n'
            )
            h12.resolveMap.set('a12', h12.resolved(a12Uri))
            h12.resolveMap.set('mutate12', h12.resolved(mutate12Uri))
            h12.resolveMap.set('outer12', h12.resolved(outer12Uri))
            assert.strictEqual((await h12.query(t12Uri, 0, 10, false)).status, 'partial')

            // --- #16: Local caller propagation degrades when workspace is `partial` ---
            const h16 = createHarness()
            h16.wsState.state = 'partial'
            h16.wsState.failedFiles.push('file:///repo/broken.m')
            const loc16Uri = h16.addFile(
                'file:///repo/loc16.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('loc16', [0, 9, 0, 14], [0, 0, 2, 3], {
                            variableDefinitions: [makeRef(1, 4, 'v')],
                            variableReferences: [makeRef(1, 4, 'v')]
                        })]
                    }
                }),
                'function loc16()\n    v = 42;\nend\n'
            )
            const h16Res = await h16.query(loc16Uri, 1, 4, true)
            assert.strictEqual(h16Res.status, 'partial')
            assert.ok((h16Res.failedFiles ?? []).includes('file:///repo/broken.m'))

            // --- #17: Standalone `clear import` downgrades unrelated workspace target ---
            const h17 = createHarness()
            const t17Uri = h17.addFile(
                'file:///repo/t17.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('t17', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function t17()\nend\n'
            )
            h17.resolveMap.set('t17', h17.resolved(t17Uri))
            h17.addFile(
                'file:///repo/standaloneClearImport.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('standaloneClearImport', [0, 9, 0, 30], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'clear')]
                        })]
                    }
                }),
                'function standaloneClearImport()\n    clear import\nend\n'
            )
            assert.strictEqual((await h17.query(t17Uri, 0, 10, false)).status, 'partial')
        } finally {
            await fs.rm(tmpRoot, { recursive: true, force: true })
        }
    })

    it('Round-2 Regressions (C1 builtin, C2 cd, H4 transpose/depth-cap, H5 nested run taint, H6 on-path builtin shadow, H7 local ensureWorkspaceIndexed, M1 streaming addpath cap)', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-r2-reg-'))
        try {
            // --- C1: Direct `builtin('eval', ...)`, `builtin('assignin', 'caller', ...)`, `builtin('run', ...)` ---
            const hC1 = createHarness()
            const tC1 = hC1.addFile(
                'file:///repo/tC1.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tC1', [0, 9, 0, 12], [0, 0, 2, 3], {
                            variableDefinitions: [makeRef(1, 4, 'loc')],
                            variableReferences: [makeRef(1, 4, 'loc')]
                        })]
                    }
                }),
                'function tC1()\n    loc = 1;\nend\n'
            )
            hC1.resolveMap.set('tC1', hC1.resolved(tC1))
            hC1.addFile(
                'file:///repo/builtinEval.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('builtinEval', [0, 9, 0, 20], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'builtin')]
                        })]
                    }
                }),
                'function builtinEval()\n    builtin(\'eval\', \'tC1()\');\nend\n'
            )
            assert.strictEqual((await hC1.query(tC1, 0, 10, false)).status, 'partial')

            const hC1Assign = createHarness()
            const tC1Assign = hC1Assign.addFile(
                'file:///repo/tC1Assign.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tC1Assign', [0, 9, 0, 18], [0, 0, 2, 3], {
                            variableDefinitions: [makeRef(1, 4, 'loc')],
                            variableReferences: [makeRef(1, 4, 'loc')]
                        })]
                    }
                }),
                'function tC1Assign()\n    loc = 1;\nend\n'
            )
            hC1Assign.addFile(
                'file:///repo/builtinAssignin.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('builtinAssignin', [0, 9, 0, 24], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'builtin')]
                        })]
                    }
                }),
                'function builtinAssignin()\n    builtin(\'assignin\', \'caller\', \'loc\', 99);\nend\n'
            )
            assert.strictEqual((await hC1Assign.query(tC1Assign, 1, 5, true)).status, 'partial')

            // --- C2: `cd(rootB)` invalidates BOTH ordinary resolution AND bare `run('setup')` ---
            const hC2 = createHarness()
            const tC2 = hC2.addFile(
                'file:///repo/tC2.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tC2', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function tC2()\nend\n'
            )
            hC2.resolveMap.set('tC2', hC2.resolved(tC2))
            const setupC2 = hC2.addFile(
                'file:///repo/setupC2.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'x')],
                        variableReferences: [makeRef(0, 0, 'x')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'x = 1;\n'
            )
            hC2.resolveMap.set('setupC2', hC2.resolved(setupC2))
            hC2.addFile(
                'file:///repo/cdCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('cdCaller', [0, 9, 0, 17], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'cd'), makeRef(2, 4, 'run')]
                        })]
                    }
                }),
                'function cdCaller()\n    cd(\'otherDir\');\n    run(\'setupC2\');\nend\n'
            )
            const c2Res = await hC2.query(tC2, 0, 10, false)
            assert.strictEqual(c2Res.status, 'partial')
            assert.ok((c2Res.unresolvedCandidates ?? []).some(u => u.expression.includes('cd')))
            assert.ok((c2Res.unresolvedCandidates ?? []).some(u => u.expression.includes('run(\'setupC2\')')))

            // --- H4: Transpose chains `objs(1)'.baseStatic()` & `objs(1).'.baseStatic()` + >32 suffix depth cap ---
            const baseR2Code = makeCodeInfo({
                hasClassInfo: true,
                classReferences: [{ name: 'BaseR2', range: [0, 9, 0, 15] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'BaseR2', range: [0, 9, 0, 15] },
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
                            makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true, isPublic: true })
                        ]
                    }
                }
            })
            const baseR2Src = 'classdef BaseR2\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n'

            for (const expr of ['objs(1)\'.baseStatic();', 'objs(1).\'.baseStatic();', `objs${'.a'.repeat(35)}.baseStatic();`]) {
                const hH4 = createHarness()
                const bH4 = hH4.addFile('file:///repo/BaseR2.m', baseR2Code, baseR2Src)
                hH4.resolveMap.set('BaseR2', hH4.resolved(bH4))
                hH4.addFile(
                    'file:///repo/chainCaller.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('chainCaller', [0, 9, 0, 20], [0, 0, 2, 3], {
                                inputArgs: ['objs'],
                                variableDefinitions: [makeRef(0, 21, 'objs')],
                                variableReferences: [makeRef(0, 21, 'objs'), makeRef(1, 4, 'objs')]
                            })]
                        }
                    }),
                    `function chainCaller(objs)\n    ${expr}\nend\n`
                )
                assert.strictEqual((await hH4.query(bH4, 2, 19, false)).status, 'partial', `Expected partial for ${expr}`)
            }

            // --- H5: Nested function `run('overwrite.m')` taints shared parent `arguments`-typed variable ---
            const hH5 = createHarness()
            const bH5 = hH5.addFile('file:///repo/BaseR2.m', baseR2Code, baseR2Src)
            hH5.resolveMap.set('BaseR2', hH5.resolved(bH5))
            const otherH5 = hH5.addFile(
                'file:///repo/OtherH5.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [{ name: 'OtherH5', range: [0, 9, 0, 16] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'OtherH5', range: [0, 9, 0, 16] },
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
                        }
                    }
                }),
                'classdef OtherH5\nend\n'
            )
            hH5.resolveMap.set('OtherH5', hH5.resolved(otherH5))
            const mutH5 = hH5.addFile(
                'file:///repo/mutObjH5.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'obj')],
                        variableReferences: [makeRef(0, 0, 'obj')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'obj = 1;\n'
            )
            hH5.resolveMap.set('mutObjH5', hH5.resolved(mutH5))
            hH5.addFile(
                'file:///repo/outerH5.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('outerH5', [0, 9, 0, 16], [0, 0, 10, 3], {
                            inputArgs: ['obj'],
                            variableDefinitions: [makeRef(0, 17, 'obj')],
                            variableReferences: [makeRef(0, 17, 'obj'), makeRef(5, 4, 'obj')],
                            functionOrUnboundReferences: [makeRef(4, 4, 'nested')],
                            nestedScopes: [makeFn('nested', [6, 13, 6, 19], [6, 4, 8, 7], {
                                functionOrUnboundReferences: [makeRef(7, 8, 'run')]
                            })]
                        })]
                    }
                }),
                'function outerH5(obj)\n' +
                '    arguments\n' +
                '        obj (1,1) OtherH5\n' +
                '    end\n' +
                '    nested();\n' +
                '    obj.baseStatic();\n' +
                '    function nested()\n' +
                '        run(\'mutObjH5\');\n' +
                '    end\n' +
                'end\n'
            )
            assert.strictEqual((await hH5.query(bH5, 2, 19, false)).status, 'partial')

            // --- H6: On-path shadowing `fullfile.m` aborts pure path evaluation ---
            const hH6 = createHarness()
            const tH6Path = path.join(tmpRoot, 'tH6.m')
            const shadowFullfilePath = path.join(tmpRoot, 'fullfile.m')
            const callerH6Path = path.join(tmpRoot, 'callerH6.m')
            await fs.writeFile(tH6Path, 'function tH6()\nend\n', 'utf8')
            await fs.writeFile(shadowFullfilePath, 'function p = fullfile(varargin)\n    p = \'\';\nend\n', 'utf8')
            await fs.writeFile(callerH6Path, 'function callerH6()\n    addpath(fullfile(fileparts(mfilename(\'fullpath\')), \'sub\'));\nend\n', 'utf8')
            const tH6Uri = hH6.addFile(
                tH6Path,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tH6', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function tH6()\nend\n'
            )
            hH6.addFile(
                callerH6Path,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('callerH6', [0, 9, 0, 17], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'addpath')]
                        })]
                    }
                }),
                'function callerH6()\n    addpath(fullfile(fileparts(mfilename(\'fullpath\')), \'sub\'));\nend\n'
            )
            hH6.resolveMap.set('tH6', hH6.resolved(tH6Uri))
            hH6.resolveMap.set('fullfile', hH6.resolved(toCanonicalFileUri(shadowFullfilePath)))
            assert.strictEqual((await hH6.query(tH6Uri, 0, 10, false)).status, 'partial')

            // --- H7: Local caller analysis MUST await ensureWorkspaceIndexed (never bypass pending mutations) ---
            const hH7 = createHarness()
            const locH7Uri = hH7.addFile(
                'file:///repo/locH7.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('locH7', [0, 9, 0, 14], [0, 0, 2, 3], {
                            variableDefinitions: [makeRef(1, 4, 'x')],
                            variableReferences: [makeRef(1, 4, 'x')]
                        })]
                    }
                }),
                'function locH7()\n    x = 1;\nend\n'
            )
            let ensureCalled = 0
            const origEnsure = (hH7.deps.workspaceIndexer as any).ensureWorkspaceIndexed
            ;(hH7.deps.workspaceIndexer as any).ensureWorkspaceIndexed = async () => {
                ensureCalled += 1
                // Simulate pending mutation adding an assignin caller before ensure finishes!
                hH7.addFile(
                    'file:///repo/lateAssigninH7.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('lateAssigninH7', [0, 9, 0, 23], [0, 0, 2, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4, 'assignin')]
                            })]
                        }
                    }),
                    'function lateAssigninH7()\n    assignin(\'caller\', \'x\', 2);\nend\n'
                )
                return await origEnsure()
            }
            const h7Res = await hH7.query(locH7Uri, 1, 4, true)
            assert.strictEqual(ensureCalled, 1)
            assert.strictEqual(h7Res.status, 'partial')

            // --- M1: verifyAddpathMutation streaming empty-dir fast path & bounded cap on 600+ path entries ---
            const emptyMoved = path.join(tmpRoot, 'emptyMoved')
            const nonEmptyMoved = path.join(tmpRoot, 'nonEmptyMoved')
            await fs.mkdir(emptyMoved, { recursive: true })
            await fs.mkdir(nonEmptyMoved, { recursive: true })
            await fs.writeFile(path.join(nonEmptyMoved, 'symM1.m'), 'function symM1\nend\n', 'utf8')
            const manyDirs: string[] = []
            const emptyInv = {
                nonPackageSymbols: new Set<string>(),
                packageNames: new Set<string>(),
                qualifiedPackageMembers: new Set<string>()
            }
            const preSeededCache = new Map<string, typeof emptyInv | null>()
            for (let idx = 0; idx < 520; idx++) {
                const d = path.join(tmpRoot, `dummy_${idx}`)
                manyDirs.push(d)
                preSeededCache.set(process.platform === 'win32' ? d.toLowerCase() : d, emptyInv)
            }
            // Empty moved folder short-circuits BEFORE scanning any of the 520 jumped folders!
            const emptyFast = await verifyAddpathMutation([emptyMoved], 'begin', [...manyDirs, emptyMoved])
            assert.strictEqual(emptyFast.safe, true)
            // Non-empty moved folder hits the 512-unique-folder cap cleanly without quadratic allocation!
            const capHit = await verifyAddpathMutation([nonEmptyMoved], 'begin', [...manyDirs, nonEmptyMoved], preSeededCache)
            assert.strictEqual(capHit.safe, false)
            assert.ok(capHit.reason?.includes('too many unique MATLAB path folders'))
        } finally {
            await fs.rm(tmpRoot, { recursive: true, force: true })
        }
    })

    it('Round-3 Regressions (#1 @builtin/@run/@feval/@addpath/@cd aliases, #2 nested bare run CWD, #5 exact shipped builtin paths, #6 ordinary builtin non-ref, #7 sub-quadratic addpath)', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-r3-reg-'))
        try {
            // --- #1: Escaped named-handle aliases (`b = @builtin; b('eval','foo()')`, `@run`, `@feval`, `@addpath`, `@cd`) ---
            for (const [aliasName, bodyLine] of [
                ['builtin', 'b = @builtin; b(\'eval\', \'tR3()\');'],
                ['run', 'r = @run; r(\'other.m\');'],
                ['feval', 'f = @feval; f(\'tR3\');'],
                ['addpath', 'a = @addpath; a(\'/tmp\');'],
                ['cd', 'c = @cd; c(\'/tmp\');']
            ]) {
                const h1 = createHarness()
                const t1 = h1.addFile(
                    'file:///repo/tR3.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('tR3', [0, 9, 0, 12], [0, 0, 1, 3])]
                        }
                    }),
                    'function tR3()\nend\n'
                )
                h1.resolveMap.set('tR3', h1.resolved(t1))
                const atIdx = bodyLine.indexOf('@') + 1
                h1.addFile(
                    `file:///repo/alias_${aliasName}.m`,
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn(`alias_${aliasName}`, [0, 9, 0, 15 + aliasName.length], [0, 0, 2, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4 + atIdx, aliasName)]
                            })]
                        }
                    }),
                    `function alias_${aliasName}()\n    ${bodyLine}\nend\n`
                )
                assert.strictEqual((await h1.query(t1, 0, 10, false)).status, 'partial', `Expected partial for @${aliasName}`)
            }

            // --- #2: Nested bare `run('setup.m')` resolves executing script's folder BEFORE global PathResolver ---
            const scriptsDir = path.join(tmpRoot, 'scripts')
            const cwdDir = path.join(tmpRoot, 'cwd')
            await fs.mkdir(scriptsDir, { recursive: true })
            await fs.mkdir(cwdDir, { recursive: true })
            const h2 = createHarness()
            const baseR3Code = makeCodeInfo({
                hasClassInfo: true,
                classReferences: [{ name: 'BaseR3', range: [0, 9, 0, 15] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'BaseR3', range: [0, 9, 0, 15] },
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
                            makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true, isPublic: true })
                        ]
                    }
                }
            })
            const bR3 = h2.addFile(path.join(cwdDir, 'BaseR3.m'), baseR3Code, 'classdef BaseR3\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n')
            const otherR3 = h2.addFile(
                path.join(cwdDir, 'OtherR3.m'),
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [{ name: 'OtherR3', range: [0, 9, 0, 16] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'OtherR3', range: [0, 9, 0, 16] },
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
                        }
                    }
                }),
                'classdef OtherR3\nend\n'
            )
            // /scripts/setup.m mutates `x`, whereas /cwd/setup.m mutates only `y`!
            const scriptsSetup = h2.addFile(
                path.join(scriptsDir, 'setup.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'x')],
                        variableReferences: [makeRef(0, 0, 'x')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'x = BaseR3();\n'
            )
            const cwdSetup = h2.addFile(
                path.join(cwdDir, 'setup.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'y')],
                        variableReferences: [makeRef(0, 0, 'y')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'y = 1;\n'
            )
            const outerScriptPath = path.join(scriptsDir, 'outer.m')
            const outerScriptUri = h2.addFile(
                outerScriptPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'run')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'run(\'setup.m\');\n'
            )
            h2.addFile(
                path.join(cwdDir, 'driverR3.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('driverR3', [0, 9, 0, 17], [0, 0, 6, 3], {
                            inputArgs: ['x'],
                            variableDefinitions: [makeRef(0, 18, 'x')],
                            variableReferences: [makeRef(0, 18, 'x'), makeRef(5, 4, 'x')],
                            functionOrUnboundReferences: [makeRef(4, 4, 'run')]
                        })]
                    }
                }),
                `function driverR3(x)\n    arguments\n        x (1,1) OtherR3\n    end\n    run('${outerScriptPath.replace(/\\/g, '/')}');\n    x.baseStatic();\nend\n`
            )
            h2.resolveMap.set('BaseR3', h2.resolved(bR3))
            h2.resolveMap.set('OtherR3', h2.resolved(otherR3))
            // PathResolver maps bare `setup` to /cwd/setup.m (global CWD), NOT /scripts/setup.m!
            h2.resolveMap.set('setup', h2.resolved(cwdSetup))
            assert.ok(scriptsSetup !== cwdSetup)
            assert.strictEqual((await h2.query(bR3, 2, 19, false)).status, 'partial')

            // --- #5: On-path custom file under `<matlabroot>/toolbox/matlab/custom/fullfile.m` MUST NOT be whitelisted ---
            const fakeMatlabRoot = path.join(tmpRoot, 'matlabroot')
            const subDir5 = path.join(tmpRoot, 'sub5')
            await fs.mkdir(subDir5, { recursive: true })
            const makeShadowHarness = (resolvedFullfilePath: string): ReturnType<typeof createHarness> => {
                const hh = createHarness([subDir5])
                ;(hh.deps.pathSynchronizer as any).getMatlabRoot = async () => fakeMatlabRoot
                const tUri = hh.addFile(
                    path.join(tmpRoot, 't5.m'),
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('t5', [0, 9, 0, 11], [0, 0, 1, 3])]
                        }
                    }),
                    'function t5()\nend\n'
                )
                hh.addFile(
                    path.join(tmpRoot, 'c5.m'),
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('c5', [0, 9, 0, 11], [0, 0, 2, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4, 'addpath')]
                            })]
                        }
                    }),
                    'function c5()\n    addpath(fullfile(fileparts(mfilename(\'fullpath\')), \'sub5\'));\nend\n'
                )
                hh.resolveMap.set('t5', hh.resolved(tUri))
                hh.resolveMap.set('fullfile', hh.resolved(toCanonicalFileUri(resolvedFullfilePath)))
                return hh
            }
            const rogueToolboxFullfile = path.join(fakeMatlabRoot, 'toolbox', 'matlab', 'custom', 'fullfile.m')
            const hRogue = makeShadowHarness(rogueToolboxFullfile)
            assert.strictEqual((await hRogue.query(toCanonicalFileUri(path.join(tmpRoot, 't5.m')), 0, 10, false)).status, 'partial')

            const shippedFullfile = path.join(fakeMatlabRoot, 'toolbox', 'matlab', 'io', 'filesystem', 'fullfile.m')
            const hShipped = makeShadowHarness(shippedFullfile)
            assert.strictEqual((await hShipped.query(toCanonicalFileUri(path.join(tmpRoot, 't5.m')), 0, 10, false)).status, 'complete')

            // --- #6: Ordinary `builtin('foo')` does NOT emit a false workspace reference to user-defined `foo.m` ---
            const h6 = createHarness()
            const fooUri = h6.addFile(
                'file:///repo/foo.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function foo()\nend\n'
            )
            h6.resolveMap.set('foo', h6.resolved(fooUri))
            h6.addFile(
                'file:///repo/builtinCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('builtinCaller', [0, 9, 0, 22], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'builtin')]
                        })]
                    }
                }),
                'function builtinCaller()\n    builtin(\'foo\');\nend\n'
            )
            const h6Res = await h6.query(fooUri, 0, 10, false)
            assert.strictEqual(h6Res.status, 'complete')
            assert.strictEqual(h6Res.locations.length, 0)

            // --- #7: Sub-quadratic `verifyAddpathMutation` on `[B, A1, ..., A600]` with `addpath(A1..A600, '-begin')` ---
            const bDir = path.join(tmpRoot, 'folderB')
            const emptyInv = {
                nonPackageSymbols: new Set<string>(),
                packageNames: new Set<string>(),
                qualifiedPackageMembers: new Set<string>()
            }
            const cache7 = new Map<string, typeof emptyInv | null>()
            const normKey = (p: string): string => process.platform === 'win32' ? p.toLowerCase() : p
            cache7.set(normKey(bDir), emptyInv)
            const aDirs: string[] = []
            for (let k = 0; k < 600; k++) {
                const d = path.join(tmpRoot, `folderA_${k}`)
                aDirs.push(d)
                cache7.set(normKey(d), emptyInv)
            }
            // Hits unique-folder scan cap cleanly in O(N) without O(N^2) pair inspections!
            const subQuadRes = await verifyAddpathMutation(aDirs, 'begin', [bDir, ...aDirs], cache7)
            assert.strictEqual(subQuadRes.safe, false)
            assert.ok(subQuadRes.reason?.includes('too many unique MATLAB path folders'))

            // --- Round-4 #2: Whitespace after `@` (`r = @ run;`, `b = @ builtin;`, `f = @ feval;`, `a = @ addpath;`, `c = @ cd;`) ---
            for (const [aliasName, bodyLine] of [
                ['builtin', 'b = @ builtin; b(\'eval\', \'tWs()\');'],
                ['run', 'r = @ run; r(\'other.m\');'],
                ['feval', 'f = @ feval; f(\'tWs\');'],
                ['addpath', 'a = @ addpath; a(\'/tmp\');'],
                ['cd', 'c = @ cd; c(\'/tmp\');']
            ]) {
                const hWs = createHarness()
                const tWs = hWs.addFile(
                    'file:///repo/tWs.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('tWs', [0, 9, 0, 12], [0, 0, 1, 3])]
                        }
                    }),
                    'function tWs()\nend\n'
                )
                hWs.resolveMap.set('tWs', hWs.resolved(tWs))
                const nameCol = bodyLine.indexOf(aliasName)
                hWs.addFile(
                    `file:///repo/ws_alias_${aliasName}.m`,
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn(`ws_alias_${aliasName}`, [0, 9, 0, 18 + aliasName.length], [0, 0, 2, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4 + nameCol, aliasName)]
                            })]
                        }
                    }),
                    `function ws_alias_${aliasName}()\n    ${bodyLine}\nend\n`
                )
                assert.strictEqual((await hWs.query(tWs, 0, 10, false)).status, 'partial', `Expected partial for @ ${aliasName}`)
            }

            // --- Round-4 #3: Nested bare `run('globalOnly')` fails closed after script-folder miss instead of falling back to global CWD ---
            const hMiss = createHarness()
            const subScriptsDir = path.join(tmpRoot, 'sub_scripts_r4')
            const globalDir = path.join(tmpRoot, 'global_cwd_r4')
            await fs.mkdir(subScriptsDir, { recursive: true })
            await fs.mkdir(globalDir, { recursive: true })
            const tMiss = hMiss.addFile(
                path.join(globalDir, 'tMiss.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tMiss', [0, 9, 0, 14], [0, 0, 1, 3])]
                    }
                }),
                'function tMiss()\nend\n'
            )
            const globalOnlySetup = hMiss.addFile(
                path.join(globalDir, 'globalOnly.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'z')],
                        variableReferences: [makeRef(0, 0, 'z')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'z = 1;\n'
            )
            const outerMissPath = path.join(subScriptsDir, 'outerMiss.m')
            hMiss.addFile(
                outerMissPath,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'run')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'run(\'globalOnly\');\n'
            )
            hMiss.addFile(
                path.join(globalDir, 'driverMiss.m'),
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('driverMiss', [0, 9, 0, 19], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                        })]
                    }
                }),
                `function driverMiss()\n    run('${outerMissPath.replace(/\\/g, '/')}');\nend\n`
            )
            hMiss.resolveMap.set('tMiss', hMiss.resolved(tMiss))
            hMiss.resolveMap.set('globalOnly', hMiss.resolved(globalOnlySetup))
            assert.strictEqual((await hMiss.query(tMiss, 0, 10, false)).status, 'partial')

            // --- Round-5 #1: Continuation-separated sensitive handles (`@ ... % comment\r\n run` & `feval(@ ... % comment\r\n run, ...)`) ---
            for (const eol of ['\n', '\r\n']) {
                const hContAlias = createHarness()
                const tContAlias = hContAlias.addFile(
                    'file:///repo/tContAlias.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('tContAlias', [0, 9, 0, 19], [0, 0, 1, 3])]
                        }
                    }),
                    `function tContAlias()${eol}end${eol}`
                )
                hContAlias.resolveMap.set('tContAlias', hContAlias.resolved(tContAlias))
                hContAlias.addFile(
                    'file:///repo/continuedAlias.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('continuedAlias', [0, 9, 0, 23], [0, 0, 4, 3], {
                                variableDefinitions: [makeRef(1, 4, 'r')],
                                variableReferences: [makeRef(1, 4, 'r'), makeRef(3, 4, 'r')],
                                functionOrUnboundReferences: [makeRef(2, 8, 'run')]
                            })]
                        }
                    }),
                    `function continuedAlias()${eol}    r = @ ... % built-in runner${eol}        run;${eol}    r('other.m');${eol}end${eol}`
                )
                assert.strictEqual(
                    (await hContAlias.query(tContAlias, 0, 10, false)).status,
                    'partial',
                    `Expected partial for continuation-separated alias handle (eol=${JSON.stringify(eol)})`
                )

                const hContFeval = createHarness()
                const tContFeval = hContFeval.addFile(
                    'file:///repo/tContFeval.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('tContFeval', [0, 9, 0, 19], [0, 0, 1, 3])]
                        }
                    }),
                    `function tContFeval()${eol}end${eol}`
                )
                hContFeval.resolveMap.set('tContFeval', hContFeval.resolved(tContFeval))
                // Direct feval parsing WITHOUT standalone `run` AST ref MUST still detect `feval(@ ... run, ...)`!
                const contFevalCodeInfoOnlyFeval = makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('continuedFeval', [0, 9, 0, 23], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'feval')]
                        })]
                    }
                })
                const contFevalSrc = `function continuedFeval()${eol}    feval(@ ... % comment${eol}        run, 'other.m');${eol}end${eol}`
                hContFeval.addFile('file:///repo/continuedFeval.m', contFevalCodeInfoOnlyFeval, contFevalSrc)
                const contFevalRes = await hContFeval.query(tContFeval, 0, 10, false)
                assert.strictEqual(
                    contFevalRes.status,
                    'partial',
                    `Expected partial for continuation-separated feval handle without standalone ref (eol=${JSON.stringify(eol)})`
                )

                // Round-6 #2: With BOTH `feval` and standalone `run` AST refs present, direct `feval(@run, ...)` MUST lower ONCE (no duplicate runCalls or diagnostics)!
                const hContFevalBoth = createHarness()
                hContFevalBoth.addFile(
                    'file:///repo/continuedFevalBoth.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('continuedFeval', [0, 9, 0, 23], [0, 0, 3, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4, 'feval'), makeRef(2, 8, 'run')]
                            })]
                        }
                    }),
                    contFevalSrc
                )
                const bothEntry = hContFevalBoth.fileInfoIndex.getEntryByCanonicalKey(canonicalFileKey('file:///repo/continuedFevalBoth.m'))
                assert.ok(bothEntry?.codeInfo != null)
                const bothFnScope = Array.from(bothEntry.codeInfo.globalScopeInfo.functionScopes.values())[0].functionScopeInfo
                assert.ok(bothFnScope != null)
                const dedupAnalysis = analyzeFileDynamicDispatch(
                    bothEntry.codeInfo,
                    new SourceIndex(contFevalSrc),
                    '/repo/continuedFevalBoth.m',
                    [{
                        scope: bothFnScope,
                        scopeKey: 'fn:continuedFeval',
                        importTable: EMPTY_SCOPE_IMPORT_TABLE,
                        parentFunctionScopes: []
                    }]
                )
                assert.strictEqual(
                    dedupAnalysis.runCalls.length,
                    1,
                    `Expected single deduplicated runCall for feval(@ ... run, ...), got ${dedupAnalysis.runCalls.length}`
                )
                assert.strictEqual(
                    dedupAnalysis.stringDispatchCalls.length,
                    1,
                    `Expected single deduplicated stringDispatchCall for feval(@ ... run, ...), got ${dedupAnalysis.stringDispatchCalls.length}`
                )
            }

            // --- Round-6 #1: Locally shadowed `feval(@run/@eval/@cd/@addpath, ...)` MUST stay `complete` (no false partial) ---
            for (const shadowedName of ['run', 'eval', 'cd', 'addpath']) {
                const hShad = createHarness()
                const tShad = hShad.addFile(
                    'file:///repo/tShad.m',
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('tShad', [0, 9, 0, 14], [0, 0, 1, 3])]
                        }
                    }),
                    'function tShad()\nend\n'
                )
                hShad.resolveMap.set('tShad', hShad.resolved(tShad))
                hShad.addFile(
                    `file:///repo/shad_${shadowedName}.m`,
                    makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [
                                makeFn(`shad_${shadowedName}`, [0, 9, 0, 14 + shadowedName.length], [0, 0, 2, 3], {
                                    functionOrUnboundReferences: [makeRef(1, 4, 'feval'), makeRef(1, 11, shadowedName)]
                                }),
                                makeFn(shadowedName, [4, 9, 4, 9 + shadowedName.length], [4, 0, 5, 3])
                            ]
                        }
                    }),
                    `function shad_${shadowedName}()\n    feval(@${shadowedName}, 'other.m');\nend\n\nfunction ${shadowedName}(varargin)\nend\n`
                )
                assert.strictEqual(
                    (await hShad.query(tShad, 0, 10, false)).status,
                    'complete',
                    `Expected complete when feval(@${shadowedName}, ...) is locally shadowed`
                )
            }

            // --- Round-6 #3: Raw CRLF block comment containing a comma inside `feval(@ ...\r\n%{\r\n, comment\r\n%}\r\nfoo)` stays complete ---
            const hCrlfBlock = createHarness()
            const tCrlfBlock = hCrlfBlock.addFile(
                'file:///repo/tCrlfBlock.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tCrlfBlock', [0, 9, 0, 19], [0, 0, 1, 3])]
                    }
                }),
                'function tCrlfBlock()\r\nend\r\n'
            )
            hCrlfBlock.resolveMap.set('tCrlfBlock', hCrlfBlock.resolved(tCrlfBlock))
            const crlfBlockSrc = 'function crlfBlockCaller()\r\n    feval(@ ...\r\n%{\r\n, comment\r\n%}\r\nfoo);\r\nend\r\n'
            hCrlfBlock.addFile(
                'file:///repo/crlfBlockCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('crlfBlockCaller', [0, 9, 0, 24], [0, 0, 6, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'feval'), makeRef(5, 0, 'foo')]
                        })]
                    }
                }),
                crlfBlockSrc
            )
            assert.strictEqual((await hCrlfBlock.query(tCrlfBlock, 0, 10, false)).status, 'complete')

            // --- Round-7: Exact `import pkg.run` suppresses sensitive-builtin lowering in BOTH direct `feval(@run, ...)` and standalone `r = @run` ---
            const hImp = createHarness()
            const tImp = hImp.addFile(
                'file:///repo/tImp.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('tImp', [0, 9, 0, 13], [0, 0, 1, 3])]
                    }
                }),
                'function tImp()\nend\n'
            )
            const pkgRunUri = hImp.addFile(
                'file:///repo/+pkg/run.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('run', [0, 9, 0, 12], [0, 0, 1, 3])]
                    }
                }),
                'function run(varargin)\nend\n'
            )
            hImp.resolveMap.set('tImp', hImp.resolved(tImp))
            hImp.resolveMap.set('pkg.run', hImp.resolved(pkgRunUri))
            const impDirectSrc = 'function impDirect()\n    import pkg.run\n    feval(@run, \'other.m\');\nend\n'
            const impDirectUri = hImp.addFile(
                'file:///repo/impDirect.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('impDirect', [0, 9, 0, 18], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 4, 'feval'), makeRef(2, 11, 'run')]
                        })]
                    }
                }),
                impDirectSrc
            )
            const impAliasSrc = 'function impAlias()\n    import pkg.run\n    r = @run;\n    r(\'other.m\');\nend\n'
            const impAliasUri = hImp.addFile(
                'file:///repo/impAlias.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('impAlias', [0, 9, 0, 17], [0, 0, 4, 3], {
                            variableDefinitions: [makeRef(2, 4, 'r')],
                            variableReferences: [makeRef(2, 4, 'r'), makeRef(3, 4, 'r')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 9, 'run')]
                        })]
                    }
                }),
                impAliasSrc
            )
            for (const [uri, src] of [[impDirectUri, impDirectSrc], [impAliasUri, impAliasSrc]] as const) {
                const entry = hImp.fileInfoIndex.getEntryByCanonicalKey(canonicalFileKey(uri))
                assert.ok(entry?.codeInfo != null)
                const fnScope = Array.from(entry.codeInfo.globalScopeInfo.functionScopes.values())[0].functionScopeInfo
                assert.ok(fnScope != null)
                const sIdx = new SourceIndex(src)
                const impTable = parseScopeImports(sIdx, fnScope, [], undefined, uri)
                assert.strictEqual(impTable.getScopeImports().exactByAlias.get('run'), 'pkg.run')
                const analysis = analyzeFileDynamicDispatch(entry.codeInfo, sIdx, '/repo/imp.m', [{
                    scope: fnScope,
                    scopeKey: 'fn:imp',
                    importTable: impTable,
                    parentFunctionScopes: []
                }])
                assert.strictEqual(analysis.runCalls.length, 0)
                assert.strictEqual(analysis.stringDispatchCalls.length, 0)
            }
            assert.strictEqual((await hImp.query(tImp, 0, 10, false)).status, 'complete')
        } finally {
            await fs.rm(tmpRoot, { recursive: true, force: true })
        }
    })

    it('v41: emits precise causeCode values on navigation candidates and returns only final-attempt evidence after a retry', async () => {
        const assertNavigationCandidate = (
            candidate: UnresolvedCandidateInfo,
            expected: { uri: string, range: Range, expression: string, causeCode: string }
        ): void => {
            assert.deepStrictEqual(Object.keys(candidate).sort(), ['causeCode', 'expression', 'range', 'uri', 'reason'].sort())
            assert.strictEqual(typeof candidate.reason, 'string')
            assert.ok(candidate.reason.length > 0)
            assert.strictEqual(candidate.uri, expected.uri)
            assert.deepStrictEqual(candidate.range, expected.range)
            assert.strictEqual(candidate.expression, expected.expression)
            assert.strictEqual(candidate.causeCode, expected.causeCode)
        }

        // 1. Direct script resolution failure -> script_target_unresolved
        const hDirect = createHarness()
        const tDirect = hDirect.addFile(
            'file:///repo/tDirect.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('tDirect', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }),
            'function tDirect()\nend\n'
        )
        hDirect.resolveMap.set('tDirect', hDirect.resolved(tDirect))
        const directCaller = hDirect.addFile(
            'file:///repo/directCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('directCaller', [0, 9, 0, 21], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                    })]
                }
            }),
            "function directCaller()\n    run('missingDirect.m');\nend\n"
        )
        const directRes = await hDirect.query(tDirect, 0, 11, false)
        assert.strictEqual(directRes.status, 'partial')
        assert.strictEqual(directRes.unresolvedCandidates?.length, 1)
        assertNavigationCandidate(directRes.unresolvedCandidates![0], {
            uri: directCaller,
            range: r([1, 4, 1, 4 + "run('missingDirect.m')".length]),
            expression: "run('missingDirect.m')",
            causeCode: 'script_target_unresolved'
        })

        // 2. Nested run failure: outer literal run('outerNested.m') resolves, but its transitive script fails
        //    -> script_effects_unverified on the resolved outer call range/expression.
        const hNested = createHarness()
        const tNested = hNested.addFile(
            'file:///repo/tNested.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('tNested', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }),
            'function tNested()\nend\n'
        )
        hNested.resolveMap.set('tNested', hNested.resolved(tNested))
        const outerNested = hNested.addFile(
            'file:///repo/outerNested.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [makeRef(0, 0, 'run')],
                    globals: [],
                    functionScopes: []
                }
            }),
            "run('missingNested.m');\n"
        )
        hNested.resolveMap.set('outerNested', hNested.resolved(outerNested))
        const nestedDriver = hNested.addFile(
            'file:///repo/nestedDriver.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('nestedDriver', [0, 9, 0, 22], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                    })]
                }
            }),
            "function nestedDriver()\n    run('outerNested.m');\nend\n"
        )
        const nestedRes = await hNested.query(tNested, 0, 10, false)
        assert.strictEqual(nestedRes.status, 'partial')
        const outerCandidate = nestedRes.unresolvedCandidates?.find(c => c.uri === nestedDriver)
        assert.ok(outerCandidate != null)
        assertNavigationCandidate(outerCandidate, {
            uri: nestedDriver,
            range: r([1, 4, 1, 4 + "run('outerNested.m')".length]),
            expression: "run('outerNested.m')",
            causeCode: 'script_effects_unverified'
        })
        const innerCandidate = nestedRes.unresolvedCandidates?.find(c => c.uri === outerNested)
        assert.ok(innerCandidate != null)
        assert.strictEqual(innerCandidate.causeCode, 'script_target_unresolved')

        // 3. `clear <name>` inside a resolved script -> script_effects_unverified on the outer run call
        const hClear = createHarness()
        const tClear = hClear.addFile(
            'file:///repo/tClear.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('tClear', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }),
            'function tClear()\nend\n'
        )
        hClear.resolveMap.set('tClear', hClear.resolved(tClear))
        const clearScript = hClear.addFile(
            'file:///repo/clearVars.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [makeRef(0, 0, 'clear')],
                    globals: [],
                    functionScopes: []
                }
            }),
            'clear targetVal;\n'
        )
        hClear.resolveMap.set('clearVars', hClear.resolved(clearScript))
        const clearDriver = hClear.addFile(
            'file:///repo/clearDriver.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('clearDriver', [0, 9, 0, 20], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                    })]
                }
            }),
            "function clearDriver()\n    run('clearVars.m');\nend\n"
        )
        const clearRes = await hClear.query(tClear, 0, 10, false)
        assert.strictEqual(clearRes.status, 'partial')
        const clearCandidate = clearRes.unresolvedCandidates?.find(c => c.uri === clearDriver)
        assert.ok(clearCandidate != null)
        assertNavigationCandidate(clearCandidate, {
            uri: clearDriver,
            range: r([1, 4, 1, 4 + "run('clearVars.m')".length]),
            expression: "run('clearVars.m')",
            causeCode: 'script_effects_unverified'
        })

        // 4. Mutated run(p) argument after an earlier run(...) -> script_argument_uncertain
        const hTaint = createHarness()
        const tTaint = hTaint.addFile(
            'file:///repo/tTaint.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('tTaint', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }),
            'function tTaint()\nend\n'
        )
        hTaint.resolveMap.set('tTaint', hTaint.resolved(tTaint))
        const mutateScript = hTaint.addFile(
            'file:///repo/mutateP.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [makeRef(0, 0, 'p')],
                    variableReferences: [makeRef(0, 0, 'p')],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: []
                }
            }),
            "p = 'other.m';\n"
        )
        hTaint.resolveMap.set('mutateP', hTaint.resolved(mutateScript))
        const taintDriver = hTaint.addFile(
            'file:///repo/taintDriver.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('taintDriver', [0, 9, 0, 21], [0, 0, 5, 3], {
                        variableDefinitions: [makeRef(1, 4, 'p')],
                        variableReferences: [makeRef(1, 4, 'p'), makeRef(3, 8, 'p')],
                        functionOrUnboundReferences: [makeRef(2, 4, 'run'), makeRef(3, 4, 'run')]
                    })]
                }
            }),
            "function taintDriver()\n    p = 'mutateP.m';\n    run('mutateP.m');\n    run(p);\nend\n"
        )
        const taintRes = await hTaint.query(tTaint, 0, 10, false)
        assert.strictEqual(taintRes.status, 'partial')
        assert.strictEqual(taintRes.unresolvedCandidates?.length, 1)
        assertNavigationCandidate(taintRes.unresolvedCandidates![0], {
            uri: taintDriver,
            range: r([3, 4, 3, 10]),
            expression: 'run(p)',
            causeCode: 'script_argument_uncertain'
        })

        // 5. Private class member scope with run(...) -> script_scope_uncertain
        const hPriv = createHarness()
        const privClsFolder = 'file:///repo/@PrivRun'
        const privClsUri = hPriv.addFile(
            `${privClsFolder}/PrivRun.m`,
            makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: privClsFolder,
                classReferences: [{ name: 'PrivRun', range: [0, 9, 0, 16] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PrivRun', range: [0, 9, 0, 16] },
                        range: [0, 0, 7, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Access = private)', range: [1, 4, 6, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('secretFn', [2, 17, 2, 25], [2, 8, 5, 11], {
                                isPublic: false,
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(4, 12, 'y')],
                                variableReferences: [makeRef(4, 12, 'y')],
                                functionOrUnboundReferences: [makeRef(3, 12, 'run')]
                            })
                        ]
                    }
                }
            }),
            [
                'classdef PrivRun',
                '    methods (Access = private)',
                '        function y = secretFn(obj)',
                "            run('helperScript.m');",
                '            y = 1;',
                '        end',
                '    end',
                'end'
            ].join('\n')
        )
        const helperScript = hPriv.addFile(
            'file:///repo/helperScript.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: []
                }
            }),
            'x = 1;\n'
        )
        hPriv.resolveMap.set('PrivRun', hPriv.resolved(privClsUri))
        hPriv.resolveMap.set('helperScript', hPriv.resolved(helperScript))
        const privRes = await hPriv.query(privClsUri, 2, 20, true)
        assert.strictEqual(privRes.status, 'partial')
        assert.strictEqual(privRes.symbolScope, 'class')
        const privCandidate = privRes.unresolvedCandidates?.find(c => c.expression === "run('helperScript.m')")
        assert.ok(privCandidate != null)
        assertNavigationCandidate(privCandidate, {
            uri: privClsUri,
            range: r([3, 12, 3, 12 + "run('helperScript.m')".length]),
            expression: "run('helperScript.m')",
            causeCode: 'script_scope_uncertain'
        })

        // 5a. Local variable in a function invoking run(...) -> script_scope_uncertain
        const hLocalVar = createHarness()
        const localVarHelper = hLocalVar.addFile(
            'file:///repo/localVarScript.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: []
                }
            }),
            'x = 1;\n'
        )
        hLocalVar.resolveMap.set('localVarScript', hLocalVar.resolved(localVarHelper))
        const localVarUri = hLocalVar.addFile(
            'file:///repo/localVarHost.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('localVarHost', [0, 9, 0, 21], [0, 0, 4, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'run')],
                        variableDefinitions: [makeRef(2, 4, 'localVal')],
                        variableReferences: [makeRef(3, 9, 'localVal')]
                    })]
                }
            }),
            "function localVarHost()\n    run('localVarScript.m');\n    localVal = 1;\n    disp(localVal);\nend\n"
        )
        const localVarRes = await hLocalVar.query(localVarUri, 2, 5, true)
        assert.strictEqual(localVarRes.status, 'partial')
        assert.strictEqual(localVarRes.symbolScope, 'file')
        assert.ok(localVarRes.unresolvedCandidates?.length)
        for (const candidate of localVarRes.unresolvedCandidates!) {
            assertNavigationCandidate(candidate, {
                uri: localVarUri,
                range: r([1, 4, 1, 4 + "run('localVarScript.m')".length]),
                expression: "run('localVarScript.m')",
                causeCode: 'script_scope_uncertain'
            })
        }

        // 5b. File-local helper in a file invoking run(...) -> script_scope_uncertain
        const hLocalHelper = createHarness()
        const localHelperScript = hLocalHelper.addFile(
            'file:///repo/localHelperScript.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: []
                }
            }),
            'x = 1;\n'
        )
        hLocalHelper.resolveMap.set('localHelperScript', hLocalHelper.resolved(localHelperScript))
        const localHelperUri = hLocalHelper.addFile(
            'file:///repo/localHelperHost.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('localHelperHost', [0, 9, 0, 24], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                        }),
                        makeFn('localHelper', [3, 9, 3, 20], [3, 0, 5, 3], { isPublic: false })
                    ]
                }
            }),
            "function localHelperHost()\n    run('localHelperScript.m');\nend\nfunction localHelper()\n    disp('hi');\nend\n"
        )
        const localHelperRes = await hLocalHelper.query(localHelperUri, 3, 11, false)
        assert.strictEqual(localHelperRes.status, 'partial')
        assert.strictEqual(localHelperRes.symbolScope, 'file')
        assert.ok(localHelperRes.unresolvedCandidates?.length)
        for (const candidate of localHelperRes.unresolvedCandidates!) {
            assertNavigationCandidate(candidate, {
                uri: localHelperUri,
                range: r([1, 4, 1, 4 + "run('localHelperScript.m')".length]),
                expression: "run('localHelperScript.m')",
                causeCode: 'script_scope_uncertain'
            })
        }

        // 6. Retry after a mid-scan mutation returns ONLY the final attempt's candidate evidence
        const hRetry = createHarness()
        const tRetry = hRetry.addFile(
            'file:///repo/tRetry.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('tRetry', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }),
            'function tRetry()\nend\n'
        )
        hRetry.resolveMap.set('tRetry', hRetry.resolved(tRetry))
        const retryCaller = hRetry.addFile(
            'file:///repo/retryCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('retryCaller', [0, 9, 0, 20], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                    })]
                }
            }),
            "function retryCaller()\n    run('staleMissing.m');\nend\n"
        )
        const originalResolve = hRetry.deps.pathResolver.resolvePath.bind(hRetry.deps.pathResolver)
        let mutatedDuringScan = false
        sinon.stub(hRetry.deps.pathResolver, 'resolvePath').callsFake(
            async (identifier: string, callerUri: string, scopeKey: string): Promise<PathResolutionResult> => {
                if (identifier === 'staleMissing' && !mutatedDuringScan) {
                    mutatedDuringScan = true
                    hRetry.addFile(
                        'file:///repo/retryCaller.m',
                        makeCodeInfo({
                            globalScope: {
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                functionScopes: [makeFn('retryCaller', [0, 9, 0, 20], [0, 0, 2, 3], {
                                    functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                                })]
                            }
                        }),
                        "function retryCaller()\n    run('freshMissing.m');\nend\n"
                    )
                }
                return await originalResolve(identifier, callerUri, scopeKey)
            }
        )
        const retryRes = await hRetry.query(tRetry, 0, 10, false)
        assert.strictEqual(mutatedDuringScan, true, 'Expected attempt 1 to be invalidated by a mid-scan mutation')
        assert.strictEqual(retryRes.status, 'partial')
        assert.ok(!(retryRes.unresolvedCandidates ?? []).some(c => c.expression.includes('staleMissing')))
        assert.deepStrictEqual(retryRes.unresolvedCandidates?.map(c => c.expression), ["run('freshMissing.m')"])
        assertNavigationCandidate(retryRes.unresolvedCandidates![0], {
            uri: retryCaller,
            range: r([1, 4, 1, 4 + "run('freshMissing.m')".length]),
            expression: "run('freshMissing.m')",
            causeCode: 'script_target_unresolved'
        })
    })

    it('Phase 3.1 regressions: static-method load/self receiver bypasses (C11), (~, x) local shadowing bypass (C12), and load/persistent/caller-eval evalc dismissal (C13)', async () => {
        // C11: load-tainted typed variable AND (~, x) typed property must NOT skip static-method receiver checks
        const h11 = createHarness()
        const baseUri = h11.addFile(
            'file:///repo/Base.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Base', range: [0, 9, 0, 13] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true })]
                    }
                }
            }),
            'classdef Base\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n'
        )
        const otherUri = h11.addFile(
            'file:///repo/Other.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Other', range: [0, 9, 0, 14] },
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
                    }
                }
            }),
            'classdef Other\nend\n'
        )
        const loadCallerSrc = [
            'function loadCaller(x)',
            '    arguments',
            '        x (1,1) Other',
            '    end',
            "    load('snap.mat');",
            '    x.baseStatic();',
            'end'
        ].join('\n')
        const loadCallerUri = h11.addFile(
            'file:///repo/loadCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('loadCaller', [0, 9, 0, 19], [0, 0, 6, 3], {
                        inputArgs: ['x'],
                        argumentsBlocks: [{ range: [1, 4, 3, 7] }],
                        variableDefinitions: [makeRef(0, 20, 'x'), makeRef(2, 8, 'x')],
                        variableReferences: [makeRef(0, 20, 'x'), makeRef(2, 8, 'x'), makeRef(5, 4, 'x.baseStatic')],
                        functionOrUnboundReferences: [makeRef(4, 4, 'load')]
                    })]
                }
            }),
            loadCallerSrc
        )
        h11.resolveMap.set('Base', h11.resolved(baseUri))
        h11.resolveMap.set('Other', h11.resolved(otherUri))

        const c11LoadRes = await h11.query(baseUri, 2, 19, false)
        assert.strictEqual(c11LoadRes.status, 'partial')
        assert.ok((c11LoadRes.unresolvedCandidates ?? []).some(u => canonicalFileKey(u.uri) === canonicalFileKey(loadCallerUri)))

        // C12: `function run(~, x); targetFn(x); end` on Host with method `targetFn` must NOT falsely shadow top-level `targetFn.m`
        const h12 = createHarness()
        const targetFnUri = h12.addFile(
            'file:///repo/targetFn.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('targetFn', [0, 9, 0, 17], [0, 0, 1, 3], { inputArgs: ['v'] })]
                }
            }),
            'function targetFn(v)\nend\n'
        )
        const hostSrc = [
            'classdef Host',
            '    methods',
            '        function targetFn(obj)',
            '        end',
            '        function run(~, x)',
            '            targetFn(x);',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const hostUri = h12.addFile(
            'file:///repo/Host.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Host', range: [0, 9, 0, 13] },
                        range: [0, 0, 8, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 7, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('targetFn', [2, 17, 2, 25], [2, 8, 3, 11], { inputArgs: ['obj'], isMethod: true }),
                            makeFn('run', [4, 17, 4, 20], [4, 8, 6, 11], {
                                inputArgs: ['x'],
                                isMethod: true,
                                variableDefinitions: [makeRef(4, 24, 'x')],
                                variableReferences: [makeRef(4, 24, 'x'), makeRef(5, 21, 'x')],
                                functionOrUnboundReferences: [{ ...makeRef(5, 12, 'targetFn'), firstArgIdName: 'x' }]
                            })
                        ]
                    }
                }
            }),
            hostSrc
        )
        h12.resolveMap.set('targetFn', h12.resolved(targetFnUri))
        h12.resolveMap.set('Host', h12.resolved(hostUri))

        const c12Res = await h12.query(targetFnUri, 0, 10, false)
        assert.ok(
            c12Res.locations.some(loc => canonicalFileKey(loc.uri) === canonicalFileKey(hostUri) && loc.range.start.line === 5),
            'Expected targetFn(x) inside (~, x) method to resolve to top-level targetFn.m (not falsely shadowed)'
        )

        // C13: evalc directCallee dismissal refused when enclosing function has load(...) or persistent matching callee
        const h13 = createHarness()
        const tgtUri = h13.addFile(
            'file:///repo/myTarget.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('myTarget', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }),
            'function myTarget()\nend\n'
        )
        const otherFnUri = h13.addFile(
            'file:///repo/otherFn.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('otherFn', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }),
            'function otherFn()\nend\n'
        )
        const loadEvalcSrc = [
            'function withLoad()',
            "    load('vars.mat');",
            "    evalc('otherFn();');",
            'end'
        ].join('\n')
        const loadEvalcUri = h13.addFile(
            'file:///repo/withLoad.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('withLoad', [0, 9, 0, 17], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'load'), makeRef(2, 4, 'evalc')]
                    })]
                }
            }),
            loadEvalcSrc
        )
        h13.resolveMap.set('myTarget', h13.resolved(tgtUri))
        h13.resolveMap.set('otherFn', h13.resolved(otherFnUri))

        const c13Res = await h13.query(tgtUri, 0, 10, false)
        assert.strictEqual(c13Res.status, 'partial')
        assert.ok(
            (c13Res.unresolvedCandidates ?? []).some(u => canonicalFileKey(u.uri) === canonicalFileKey(loadEvalcUri)),
            'Expected evalc inside load-tainted scope NOT to be dismissed'
        )

        // C5: caller's `import other.Foo` must NOT re-expand callee's already-resolved top-level `Foo < Base`
        const h5 = createHarness()
        const b5Uri = h5.addFile(
            'file:///repo/Base.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Base', range: [0, 9, 0, 13] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('baseStatic', [2, 17, 2, 27], [2, 8, 3, 11], { isStaticMethod: true })]
                    }
                }
            }),
            'classdef Base\n    methods (Static)\n        function baseStatic()\n        end\n    end\nend\n'
        )
        const topFooUri = h5.addFile(
            'file:///repo/Foo.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Foo', range: [0, 9, 0, 12] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'Base', range: [0, 15, 0, 19] }],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }),
            'classdef Foo < Base\nend\n'
        )
        const otherFooUri = h5.addFile(
            'file:///repo/+other/Foo.m',
            makeCodeInfo({
                package: 'other',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Foo', range: [0, 9, 0, 12] },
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
                    }
                }
            }),
            'classdef Foo\nend\n'
        )
        const makeFooSrc = [
            'function out = makeTopFoo()',
            '    arguments (Output)',
            '        out (1,1) Foo',
            '    end',
            '    out = Foo();',
            'end'
        ].join('\n')
        const makeFooUri = h5.addFile(
            'file:///repo/makeTopFoo.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('makeTopFoo', [0, 15, 0, 25], [0, 0, 5, 3], {
                        outputArgs: ['out'],
                        argumentsBlocks: [{ range: [1, 4, 3, 7] }]
                    })]
                }
            }),
            makeFooSrc
        )
        const c5CallerSrc = [
            'function c5Caller()',
            '    import other.Foo',
            '    x = makeTopFoo();',
            '    x.baseStatic();',
            'end'
        ].join('\n')
        const c5CallerUri = h5.addFile(
            'file:///repo/c5Caller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('c5Caller', [0, 9, 0, 17], [0, 0, 4, 3], {
                        variableDefinitions: [makeRef(2, 4, 'x')],
                        variableReferences: [makeRef(2, 4, 'x'), makeRef(3, 4, 'x.baseStatic')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'makeTopFoo')]
                    })]
                }
            }),
            c5CallerSrc
        )
        h5.resolveMap.set('Base', h5.resolved(b5Uri))
        h5.resolveMap.set('Foo', h5.resolved(topFooUri))
        h5.resolveMap.set('other.Foo', h5.resolved(otherFooUri))
        h5.resolveMap.set('makeTopFoo', h5.resolved(makeFooUri))

        const c5Res = await h5.query(b5Uri, 2, 19, false)
        assert.strictEqual(c5Res.status, 'partial')
        assert.ok(
            (c5Res.unresolvedCandidates ?? []).some(u => canonicalFileKey(u.uri) === canonicalFileKey(c5CallerUri)),
            'Expected caller import other.Foo NOT to mask top-level Foo < Base return type'
        )

        // C6: chained evalc AND script run() injecting `otherFn` before evalc('otherFn();') must stay partial
        const h6 = createHarness()
        const t6Uri = h6.addFile(
            'file:///repo/t6.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('t6', [0, 9, 0, 11], [0, 0, 1, 3])]
                }
            }),
            'function t6()\nend\n'
        )
        const other6Uri = h6.addFile(
            'file:///repo/other6.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('other6', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }),
            'function other6()\nend\n'
        )
        const chainedSrc = [
            'function chainedEval()',
            "    evalc('other6 = @t6;');",
            "    evalc('other6();');",
            'end'
        ].join('\n')
        const chainedUri = h6.addFile(
            'file:///repo/chainedEval.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('chainedEval', [0, 9, 0, 20], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'evalc'), makeRef(2, 4, 'evalc')]
                    })]
                }
            }),
            chainedSrc
        )
        h6.resolveMap.set('t6', h6.resolved(t6Uri))
        h6.resolveMap.set('other6', h6.resolved(other6Uri))

        const c6Res = await h6.query(t6Uri, 0, 10, false)
        assert.strictEqual(c6Res.status, 'partial')
        assert.strictEqual(
            (c6Res.unresolvedCandidates ?? []).filter(u => canonicalFileKey(u.uri) === canonicalFileKey(chainedUri)).length,
            2,
            'Expected BOTH chained evalc calls to remain unresolved'
        )

        // H12: TestCase `function testMode(~, tc); tc.testTarget(); end` must NOT accept `tc` as guaranteed receiver
        const h12Test = createHarness()
        const tcSrc = [
            'classdef DemoTest < matlab.unittest.TestCase',
            '    methods (Test)',
            '        function testTarget(tc)',
            '        end',
            '        function testMode(~, tc)',
            '            tc.testTarget();',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const tcUri = h12Test.addFile(
            'file:///repo/DemoTest.m',
            makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'DemoTest', range: [0, 9, 0, 17] },
                        range: [0, 0, 8, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 20, 0, 44] }],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Test)', range: [1, 4, 7, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('testTarget', [2, 17, 2, 27], [2, 8, 3, 11], { inputArgs: ['tc'], isMethod: true }),
                            makeFn('testMode', [4, 17, 4, 25], [4, 8, 6, 11], {
                                inputArgs: ['tc'],
                                isMethod: true,
                                variableDefinitions: [makeRef(4, 29, 'tc')],
                                variableReferences: [makeRef(4, 29, 'tc'), makeRef(5, 12, 'tc.testTarget')]
                            })
                        ]
                    }
                }
            }),
            tcSrc
        )
        h12Test.resolveMap.set('DemoTest', h12Test.resolved(tcUri))
        const h12Res = await h12Test.query(tcUri, 2, 20, false)
        assert.strictEqual(h12Res.status, 'partial')
        assert.ok(
            (h12Res.unresolvedCandidates ?? []).some(u => canonicalFileKey(u.uri) === canonicalFileKey(tcUri) && u.range.start.line === 5),
            'Expected tc.testTarget() in (~, tc) test method to stay unresolved'
        )
    })
})
