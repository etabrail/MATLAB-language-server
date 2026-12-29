// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    ErrorCodes,
    FileChangeType,
    Location,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import { PackagedCodeMentions } from '../../src/indexing/PackagedCode'
import Indexer, { computeRawByteSha256 } from '../../src/indexing/Indexer'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import RenameSymbolProvider from '../../src/providers/rename/RenameSymbolProvider'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import MVM from '../../src/mvm/impl/MVM'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import { findLocalReferencesAndDefinitions, findLocalReferences, RequestType } from '../../src/indexing/SymbolSearchService'
import type { CrossFileReferencesDependencies, ReferencesWithStatusResult } from '../../src/indexing/ReferenceSearchTypes'
import { findCrossFileReferences, runSingleCrossFileReferencesAttempt } from '../../src/indexing/CrossFileReferenceEngine'
import { inspectTargetLocally } from '../../src/indexing/ReferenceTargetResolver'
import { ReferenceOccurrenceCollector, referenceLocationKey } from '../../src/indexing/ReferenceOccurrences'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import ClientConnection from '../../src/ClientConnection'
import getMockConnection from '../mocks/Connection.mock'

type RangeTuple = [number, number, number, number]
type RawFn = CodeInfo['globalScope']['functionScopes'][number]
type RawRef = CodeInfo['globalScope']['functionOrUnboundReferences'][number]
type RawVar = CodeInfo['globalScope']['variableReferences'][number]
type RawNamed = { name: string, range: RangeTuple }

function r (tuple: RangeTuple): Range {
    return Range.create(...tuple)
}

function makeFn (
    name: string,
    nameRange: RangeTuple,
    range: RangeTuple,
    overrides: Partial<RawFn> = {}
): RawFn {
    return {
        declarationNameId: { name, range: nameRange },
        range,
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

function makeRef (
    line: number,
    startCol: number,
    dottedName: string,
    firstArgIdName?: string
): RawRef {
    const parts = dottedName.split('.')
    const components: RawNamed[] = []
    let col = startCol
    for (const part of parts) {
        components.push({ name: part, range: [line, col, line, col + part.length] })
        col += part.length + 1
    }
    return {
        name: dottedName,
        range: [line, startCol, line, startCol + dottedName.length],
        components,
        firstArgIdName
    }
}

function makeVar (line: number, startCol: number, dottedName: string): RawVar {
    const parts = dottedName.split('.')
    const components: RawNamed[] = []
    let col = startCol
    for (const part of parts) {
        components.push({ name: part, range: [line, col, line, col + part.length] })
        col += part.length + 1
    }
    return {
        name: dottedName,
        range: [line, startCol, line, startCol + dottedName.length],
        components
    }
}

function makeCodeInfo (overrides: Partial<CodeInfo> = {}): CodeInfo {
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

interface Harness {
    fileInfoIndex: FileInfoIndex
    openDocs: Map<string, TextDocument>
    documentManager: TextDocuments<TextDocument>
    documentIndexer: DocumentIndexer
    workspaceIndexer: WorkspaceIndexer
    pathSynchronizer: PathSynchronizer
    pathResolver: PathResolver
    indexer: Indexer
    wsState: WorkspaceIndexState
    pathEpoch: number
    resolveMap: Map<string, PathResolutionResult>
    customResolver?: (expr: string, contextUri: string, scopeKey: string) => Promise<PathResolutionResult> | PathResolutionResult
    deps: CrossFileReferencesDependencies
    addFile: (uri: string, raw: CodeInfo, source: string, options?: { open?: boolean, eligible?: boolean, version?: number }) => string
    query: (uri: string, line: number, character: number, includeDeclaration?: boolean) => Promise<ReferencesWithStatusResult>
}

function createHarness (): Harness {
    const fileInfoIndex = new FileInfoIndex()
    const openDocs = new Map<string, TextDocument>()
    const eligibleFileKeys = new Set<string>()
    const resolveMap = new Map<string, PathResolutionResult>()

    const wsState: WorkspaceIndexState = {
        state: 'complete',
        epoch: 1,
        eligibleFileKeys,
        failedFiles: [],
        skippedFiles: []
    }

    const harness: Harness = {
        fileInfoIndex,
        openDocs,
        documentManager: null as unknown as TextDocuments<TextDocument>,
        documentIndexer: null as unknown as DocumentIndexer,
        workspaceIndexer: null as unknown as WorkspaceIndexer,
        pathSynchronizer: null as unknown as PathSynchronizer,
        pathResolver: null as unknown as PathResolver,
        indexer: null as unknown as Indexer,
        wsState,
        pathEpoch: 1,
        resolveMap,
        deps: null as unknown as CrossFileReferencesDependencies,
        addFile: (uri, raw, source, options = {}) => {
            const canonicalUri = toCanonicalFileUri(uri)
            const key = canonicalFileKey(canonicalUri)
            if (options.open !== false) {
                const ver = options.version ?? 1
                const doc = TextDocument.create(canonicalUri, 'matlab', ver, source)
                openDocs.set(key, doc)
                const tok = fileInfoIndex.markDocumentOpen(canonicalUri, ver)
                fileInfoIndex.commitCodeInfo(canonicalUri, raw, tok, source)
            } else {
                const tok = fileInfoIndex.beginDiskIndex(canonicalUri)
                assert.ok(tok != null)
                fileInfoIndex.commitCodeInfo(canonicalUri, raw, tok, source, computeRawByteSha256(Buffer.from(source)))
            }
            if (options.eligible !== false) {
                eligibleFileKeys.add(key)
            }
            return canonicalUri
        },
        query: async (uri, line, character, includeDeclaration = true) => {
            const result = await findCrossFileReferences(uri, Position.create(line, character), includeDeclaration, harness.deps)
            assert.ok(result != null)
            return result
        }
    }

    harness.documentManager = {
        get: (u: string) => openDocs.get(canonicalFileKey(u)),
        all: () => Array.from(openDocs.values())
    } as unknown as TextDocuments<TextDocument>

    harness.documentIndexer = {
        ensureDocumentIndexIsUpdated: sinon.stub().resolves(true),
        ensureAllOpenDocumentsIndexed: sinon.stub().resolves(true)
    } as unknown as DocumentIndexer

    harness.workspaceIndexer = {
        ensureWorkspaceIndexed: sinon.stub().callsFake(async () => ({
            ...harness.wsState,
            eligibleFileKeys: new Set(harness.wsState.eligibleFileKeys),
            failedFiles: [...harness.wsState.failedFiles],
            skippedFiles: [...harness.wsState.skippedFiles]
        })),
        getState: sinon.stub().callsFake(() => ({
            ...harness.wsState,
            eligibleFileKeys: new Set(harness.wsState.eligibleFileKeys),
            failedFiles: [...harness.wsState.failedFiles],
            skippedFiles: [...harness.wsState.skippedFiles]
        })),
        getStatus: sinon.stub().callsFake(() => harness.wsState),
        getDiagnosticState: sinon.stub().callsFake(() => harness.wsState)
    } as unknown as WorkspaceIndexer

    harness.pathSynchronizer = {
        ensurePathReady: sinon.stub().callsFake(async () => harness.pathEpoch),
        getPathEpoch: sinon.stub().callsFake(() => harness.pathEpoch)
    } as unknown as PathSynchronizer

    harness.pathResolver = {
        resolvePath: sinon.stub().callsFake(async (expr: string, contextUri: string, scopeKey = '') => {
            if (harness.customResolver != null) {
                return await harness.customResolver(expr, contextUri, scopeKey)
            }
            const contextSpecific = resolveMap.get(`${canonicalFileKey(contextUri)}|${expr}`)
            if (contextSpecific != null) {
                return contextSpecific
            }
            const globalHit = resolveMap.get(expr)
            if (globalHit != null) {
                return globalHit
            }
            return { status: 'not_found' as const }
        })
    } as unknown as PathResolver

    harness.indexer = {
        indexFile: sinon.stub().resolves()
    } as unknown as Indexer

    harness.deps = {
        fileInfoIndex,
        documentManager: harness.documentManager,
        documentIndexer: harness.documentIndexer,
        workspaceIndexer: harness.workspaceIndexer,
        pathSynchronizer: harness.pathSynchronizer,
        pathResolver: harness.pathResolver,
        indexer: harness.indexer,
        requestType: RequestType.References
    }

    return harness
}

function resolved (uri: string): PathResolutionResult {
    const canonicalUri = toCanonicalFileUri(uri)
    return {
        status: 'resolved',
        uri: canonicalUri,
        canonicalKey: canonicalFileKey(canonicalUri),
        fsPath: `/nonexistent_mock_path/${canonicalFileKey(canonicalUri)}`
    }
}

function identified<T extends { location: Location }> (occurrence: T): T & { key: string, fileKey: string } {
    return {
        ...occurrence,
        key: referenceLocationKey(occurrence.location),
        fileKey: canonicalFileKey(occurrence.location.uri)
    }
}

describe('CrossFileReferenceEngine & SymbolSearchService (Phase 2)', () => {
    beforeEach(() => {
        ClientConnection._setConnection(getMockConnection())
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
    })

    afterEach(() => {
        sinon.restore()
        ClientConnection._clearConnection()
    })

    for (const isPublic of [true, false]) {
        const scope = isPublic ? 'workspace' : 'local'
        for (const includeDeclaration of [false, true]) {
            const operation = includeDeclaration ? 'rename' : 'safe delete'
            it('plans ' + operation + ' on a prepared closed ' + scope + ' function with its original digest', async () => {
                const h = createHarness()
                const src = 'function main()\nend\n\nfunction helper()\nend\n'
                const raw = makeCodeInfo()
                raw.globalScope.functionScopes.push(
                    makeFn('main', [0, 9, 0, 13], [0, 0, 1, 3]),
                    makeFn('helper', [3, 9, 3, 15], [3, 0, 4, 3], { isPublic: false })
                )
                const uri = h.addFile('file:///repo/main.m', raw, src, { open: false })
                h.resolveMap.set('main', resolved(uri))
                const declaration = Location.create(uri, r(isPublic ? [0, 9, 0, 13] : [3, 9, 3, 15]))
                const attempt = await runSingleCrossFileReferencesAttempt(uri, declaration.range.start, h.deps, {
                    includeContentHashes: true
                })
                assert.ok(attempt.kind === 'analyzed')
                assert.strictEqual(attempt.coverage.status, 'complete')
                assert.deepStrictEqual(attempt.targetDeclarations, [declaration])
                assert.deepStrictEqual(attempt.occurrences.toLocations({ includeDeclaration }), includeDeclaration ? [declaration] : [])
                assert.deepStrictEqual(
                    attempt.occurrences.filter({ includeDeclaration }),
                    includeDeclaration ? [identified({ location: declaration, role: 'declaration' })] : []
                )
                assert.strictEqual(attempt.snapshot.closedFileHashes?.get(canonicalFileKey(uri)), computeRawByteSha256(Buffer.from(src)))
                assert.match(attempt.snapshot.scannedFileSetDigest ?? '', /^[a-f0-9]{64}$/)
            })
        }
    }

    for (const isLocal of [false, true]) {
        const context = isLocal ? 'local variable caller discovery' : 'workspace reference search'
        it('invalidates an outdated workspace barrier during ' + context, async () => {
            const h = createHarness()
            const raw = makeCodeInfo()
            raw.globalScope.functionScopes.push(makeFn('main', [0, 9, 0, 13], [0, 0, 2, 3], {
                variableDefinitions: [makeVar(1, 4, 'x')],
                variableReferences: [makeVar(1, 4, 'x')]
            }))
            const uri = h.addFile('file:///repo/main.m', raw, 'function main()\n    x = 1;\nend\n', { open: false })
            h.resolveMap.set('main', resolved(uri))
            h.wsState.mutationEpoch = 1

            // A watched file changes after discovery but before reference analysis captures its snapshot.
            if (isLocal) {
                h.workspaceIndexer.ensureWorkspaceIndexed = async () => {
                    const discovered = h.workspaceIndexer.getState()
                    h.wsState.mutationEpoch = 2
                    return discovered
                }
            } else {
                h.pathSynchronizer.ensurePathReady = async () => {
                    h.wsState.mutationEpoch = 2
                    return h.pathEpoch
                }
            }

            const position = isLocal ? Position.create(1, 4) : Position.create(0, 9)
            const first = await runSingleCrossFileReferencesAttempt(uri, position, h.deps)
            assert.strictEqual(first.kind, 'invalidated')
            const second = await runSingleCrossFileReferencesAttempt(uri, position, h.deps)
            assert.strictEqual(second.kind, 'analyzed')
        })
    }

    it('invalidates a prepared closed variable when its file changes during caller discovery', async () => {
        const h = createHarness()
        const indexVariable = (name: string): string => {
            const src = 'function main()\n    ' + name + ' = 1;\nend\n'
            const raw = makeCodeInfo()
            raw.globalScope.functionScopes.push(makeFn('main', [0, 9, 0, 13], [0, 0, 2, 3], {
                variableDefinitions: [makeVar(1, 4, name)],
                variableReferences: [makeVar(1, 4, name)]
            }))
            return h.addFile('file:///repo/main.m', raw, src, { open: false })
        }
        const uri = indexVariable('x')
        h.workspaceIndexer.ensureWorkspaceIndexed = async () => {
            indexVariable('y')
            return h.wsState
        }
        const attempt = await runSingleCrossFileReferencesAttempt(uri, Position.create(1, 4), h.deps, {
            includeContentHashes: true
        })
        assert.strictEqual(attempt.kind, 'invalidated')
    })

    it('splits sibling lookups across groups without losing calls at a boundary', async () => {
        const h = createHarness()
        const names = ['gain', 'bias', 'offset', 'scale', 'decay', 'rise', 'slope']
        const targets = names.map(name => {
            const raw = makeCodeInfo()
            raw.globalScope.functionScopes.push(makeFn(name, [0, 9, 0, 9 + name.length], [0, 0, 1, 3]))
            const uri = h.addFile(`file:///repo/${name}.m`, raw, `function ${name}()\nend\n`)
            h.resolveMap.set(name, resolved(uri))
            return uri
        })
        const caller = makeCodeInfo()
        caller.globalScope.functionScopes.push(makeFn('runAll', [0, 9, 0, 15], [0, 0, 8, 3], {
            functionOrUnboundReferences: names.map((name, i) => makeRef(i + 1, 0, name))
        }))
        const uri = h.addFile('file:///repo/runAll.m', caller, 'function runAll()\n' + names.join('()\n') + '()\nend\n')
        const groups: ReadonlyArray<string>[] = []
        h.pathResolver.resolvePathsBatch = async (requests, related) => {
            assert.ok(related != null)
            groups.push(related(5))
            return requests.map(req => resolved(targets[names.indexOf(req.identifier)]))
        }

        for (const i of [3, 4, 6]) {
            const result = await h.query(targets[i], 0, 10, false)
            assert.strictEqual(result.status, 'complete')
            assert.deepStrictEqual(result.locations, [Location.create(uri, r([i + 1, 0, i + 1, names[i].length]))])
        }
        assert.deepStrictEqual(groups, [names.slice(0, 4), names.slice(4), names.slice(4)])
    })

    it('rechecks a directory that becomes the selected function between reference scans', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ref-scan-'))
        try {
            const h = createHarness()
            const file = path.join(dir, 'foo.m')
            await fs.mkdir(file)
            const raw = makeCodeInfo()
            raw.globalScope.functionScopes.push(makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3]))
            const src = 'function foo()\nend\n'
            const target = h.addFile(file, raw, src)
            const caller = makeCodeInfo()
            caller.globalScope.functionScopes.push(makeFn('test', [0, 9, 0, 13], [0, 0, 3, 3], {
                functionOrUnboundReferences: [makeRef(1, 0, 'foo'), makeRef(2, 0, 'foo')]
            }))
            const uri = h.addFile(path.join(dir, 'test.m'), caller, 'function test()\nfoo()\nfoo()\nend\n')
            h.resolveMap.set('foo', { status: 'resolved', uri: target, canonicalKey: canonicalFileKey(target), fsPath: file })

            const before = await h.query(target, 0, 10, false)
            assert.strictEqual(before.status, 'partial')
            await fs.rmdir(file)
            await fs.writeFile(file, src)
            const after = await h.query(target, 0, 10, false)
            assert.strictEqual(after.status, 'complete')
            assert.deepStrictEqual(after.locations, [
                Location.create(uri, r([1, 0, 1, 3])),
                Location.create(uri, r([2, 0, 2, 3]))
            ])
        } finally {
            await fs.rm(dir, { recursive: true, force: true })
        }
    })

    it('finds exact cross-file references for primary functions, +package functions, named handles, and @() callbacks from both declaration and usage sites', async () => {
        const h = createHarness()

        const genSrc = 'function batch = generateJammerBatch(cfg)\n    batch = cfg;\nend\n'
        const genUri = h.addFile(
            'file:///repo/matlab/src/+aa/generateJammerBatch.m',
            makeCodeInfo({
                package: 'aa',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('generateJammerBatch', [0, 17, 0, 36], [0, 0, 2, 3])]
                }
            }),
            genSrc
        )

        const callerSrc = [
            'function testJammer(tc)',
            '    b = aa.generateJammerBatch(cfg);',
            '    h = @aa.generateJammerBatch;',
            '    verifyError(tc, @() aa.generateJammerBatch(bad), "err");',
            '    f = @(z) aa.generateJammerBatch(z);',
            'end'
        ].join('\n')
        const callerUri = h.addFile(
            'file:///repo/matlab/tests/TestJammerGenerator.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('testJammer', [0, 9, 0, 19], [0, 0, 5, 3], {
                        functionOrUnboundReferences: [
                            makeRef(1, 8, 'aa.generateJammerBatch'),
                            makeRef(2, 9, 'aa.generateJammerBatch'),
                            makeRef(3, 24, 'aa.generateJammerBatch'),
                            makeRef(4, 13, 'aa.generateJammerBatch')
                        ]
                    })]
                }
            }),
            callerSrc
        )

        h.resolveMap.set('aa.generateJammerBatch', resolved(genUri))

        const expectedAll = [
            Location.create(genUri, r([0, 17, 0, 36])),
            Location.create(callerUri, r([1, 11, 1, 30])),
            Location.create(callerUri, r([2, 12, 2, 31])),
            Location.create(callerUri, r([3, 27, 3, 46])),
            Location.create(callerUri, r([4, 16, 4, 35]))
        ]

        // 1. Declaration-site query (includeDeclaration=true)
        const fromDecl = await h.query(genUri, 0, 20, true)
        assert.strictEqual(fromDecl.status, 'complete')
        assert.strictEqual(fromDecl.symbolScope, 'workspace')
        assert.deepStrictEqual(fromDecl.locations, expectedAll)

        // 2. Usage-site query inside `@(z)` callback (includeDeclaration=false)
        const fromUsage = await h.query(callerUri, 4, 20, false)
        assert.strictEqual(fromUsage.status, 'complete')
        assert.strictEqual(fromUsage.symbolScope, 'workspace')
        assert.strictEqual(fromUsage.locations.length, 4)
        assert.deepStrictEqual(fromUsage.locations, expectedAll.slice(1))

        // 3. Cursor on `@(z)` lambda param `z` itself -> unsupported (strictly target-specific)
        const fromLambdaParam = await h.query(callerUri, 4, 10, true)
        assert.strictEqual(fromLambdaParam.status, 'unsupported')
        assert.strictEqual(fromLambdaParam.symbolScope, 'file')
        assert.match(fromLambdaParam.reason ?? '', /lambda parameter "z"/i)

        // 4. Cursor on package namespace segment `aa` -> unsupported
        const fromPkgSegment = await h.query(callerUri, 1, 9, true)
        assert.strictEqual(fromPkgSegment.status, 'unsupported')
        assert.match(fromPkgSegment.reason ?? '', /package namespace/i)
    })

    it('handles classdef/constructor normalization and removes BOTH classdef and constructor when includeDeclaration=false', async () => {
        const h = createHarness()

        const calcSrc = [
            'classdef Calculator',
            '    methods',
            '        function obj = Calculator()',
            '        end',
            '    end',
            '    methods (Static)',
            '        function y = power(a, b)',
            '            y = a ^ b;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const calcUri = h.addFile(
            'file:///repo/Calculator.m',
            makeCodeInfo({
                hasClassInfo: true,
                classReferences: [{ name: 'Calculator', range: [0, 9, 0, 19] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Calculator', range: [0, 9, 0, 19] },
                        range: [0, 0, 10, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 4, 7] },
                            { name: 'methods (Static)', range: [5, 4, 9, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('Calculator', [2, 23, 2, 33], [2, 8, 3, 11], { isConstructor: true, outputArgs: ['obj'] }),
                            makeFn('power', [6, 21, 6, 26], [6, 8, 8, 11], { isStaticMethod: true })
                        ]
                    }
                }
            }),
            calcSrc
        )

        const mainSrc = [
            'calc = Calculator();',
            'p = Calculator.power(2, 3);'
        ].join('\n')
        const mainUri = h.addFile(
            'file:///repo/main.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionScopes: [],
                    functionOrUnboundReferences: [
                        makeRef(0, 7, 'Calculator'),
                        makeRef(1, 4, 'Calculator.power')
                    ]
                }
            }),
            mainSrc
        )

        h.resolveMap.set('Calculator', resolved(calcUri))
        h.resolveMap.set('Calculator.power', resolved(calcUri))

        // Query from classdef, from constructor, and from usage site -> identical canonical results!
        const fromClassdef = await h.query(calcUri, 0, 12, true)
        const fromCtor = await h.query(calcUri, 2, 26, true)
        const fromUsage = await h.query(mainUri, 0, 10, true)

        const expectedWithDecl = [
            Location.create(calcUri, r([0, 9, 0, 19])),
            Location.create(calcUri, r([2, 23, 2, 33])),
            Location.create(mainUri, r([0, 7, 0, 17])),
            Location.create(mainUri, r([1, 4, 1, 14]))
        ]
        assert.strictEqual(fromClassdef.status, 'complete')
        assert.deepStrictEqual(fromClassdef.locations, expectedWithDecl)
        assert.deepStrictEqual(fromCtor.locations, expectedWithDecl)
        assert.deepStrictEqual(fromUsage.locations, expectedWithDecl)

        // includeDeclaration=false MUST remove BOTH classdef AND constructor
        const withoutDecl = await h.query(calcUri, 0, 12, false)
        assert.strictEqual(withoutDecl.status, 'complete')
        assert.deepStrictEqual(withoutDecl.locations, [
            Location.create(mainUri, r([0, 7, 0, 17])),
            Location.create(mainUri, r([1, 4, 1, 14]))
        ])
    })

    it('recovers static methods across classReferences, @handles, whitespace dots, multiline continuations, and @ClassFolder prototype+implementation', async () => {
        const h = createHarness()

        const classFolder = '/repo/@LocalClass'
        const classdefSrc = [
            'classdef LocalClass',
            '    methods (Static)',
            '        y = staticMethod(x)',
            '        function selfCall()',
            '            LocalClass.staticMethod(1);',
            '            h = @LocalClass.staticMethod;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const classdefUri = h.addFile(
            'file:///repo/@LocalClass/LocalClass.m',
            makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: classFolder,
                classReferences: [
                    { name: 'LocalClass', range: [0, 9, 0, 19] },
                    // ComputeCodeData drops `.staticMethod` when LocalClass is in classReferences!
                    { name: 'LocalClass', range: [4, 12, 4, 22] },
                    { name: 'LocalClass', range: [5, 17, 5, 27] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'LocalClass', range: [0, 9, 0, 19] },
                        range: [0, 0, 8, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 7, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('staticMethod', [2, 12, 2, 24], [2, 8, 2, 27], { isPrototype: true, isStaticMethod: true }),
                            makeFn('selfCall', [3, 17, 3, 25], [3, 8, 6, 11], { isStaticMethod: true })
                        ]
                    }
                }
            }),
            classdefSrc
        )

        const implSrc = 'function y = staticMethod(x)\n    y = x + 1;\nend\n'
        const implUri = h.addFile(
            'file:///repo/@LocalClass/staticMethod.m',
            makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: classFolder,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('staticMethod', [0, 13, 0, 25], [0, 0, 2, 3], { isStaticMethod: true })
                    ]
                }
            }),
            implSrc
        )

        // Typed caller (`LocalClass` in classReferences) + whitespace dot + multiline `...` dot
        const callerSrc = [
            'function useLocal(p)',
            '    arguments; p (1,1) LocalClass; end',
            '    h = @LocalClass.staticMethod;',
            '    a = LocalClass . staticMethod(2);',
            '    b = LocalClass ...',
            '        .staticMethod(3);',
            'end'
        ].join('\n')
        const callerUri = h.addFile(
            'file:///repo/useLocal.m',
            makeCodeInfo({
                classReferences: [
                    { name: 'LocalClass', range: [1, 23, 1, 33] },
                    // Handle dropped `.staticMethod` because LocalClass is in classReferences
                    { name: 'LocalClass', range: [2, 9, 2, 19] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('useLocal', [0, 9, 0, 17], [0, 0, 6, 3], {
                        functionOrUnboundReferences: [
                            // Whitespace/continuation before `.` drops `.staticMethod` in computeCodeData
                            makeRef(3, 8, 'LocalClass'),
                            makeRef(4, 8, 'LocalClass')
                        ]
                    })]
                }
            }),
            callerSrc
        )

        // Phase 0 R3 behavior: 'LocalClass.staticMethod' returns not_found for @ClassFolder, 'LocalClass' returns @LocalClass/LocalClass.m
        h.resolveMap.set('LocalClass', resolved(classdefUri))

        const expectedAll = [
            Location.create(classdefUri, r([2, 12, 2, 24])), // prototype
            Location.create(classdefUri, r([4, 23, 4, 35])), // in-class self-call recovered from classReferences
            Location.create(classdefUri, r([5, 28, 5, 40])), // in-class @handle recovered from classReferences
            Location.create(implUri, r([0, 13, 0, 25])),     // supplementary @Class implementation
            Location.create(callerUri, r([2, 20, 2, 32])),   // external @handle recovered from classReferences
            Location.create(callerUri, r([3, 21, 3, 33])),   // whitespace before `.`
            Location.create(callerUri, r([5, 9, 5, 21]))     // multiline `...` continuation
        ]

        // Query from prototype, from supplementary implementation, AND from recovered external @handle usage!
        const fromProto = await h.query(classdefUri, 2, 15, true)
        const fromImpl = await h.query(implUri, 0, 16, true)
        const fromHandleUsage = await h.query(callerUri, 2, 24, true)
        const fromWsUsage = await h.query(callerUri, 3, 25, true)

        assert.strictEqual(fromProto.status, 'complete')
        assert.deepStrictEqual(fromProto.locations, expectedAll)
        assert.deepStrictEqual(fromImpl.locations, expectedAll)
        assert.deepStrictEqual(fromHandleUsage.locations, expectedAll)
        assert.deepStrictEqual(fromWsUsage.locations, expectedAll)

        // includeDeclaration=false removes BOTH prototype AND implementation!
        const withoutDecl = await h.query(implUri, 0, 16, false)
        assert.strictEqual(withoutDecl.status, 'complete')
        assert.strictEqual(withoutDecl.locations.length, 5)
        assert.deepStrictEqual(withoutDecl.locations, [
            Location.create(classdefUri, r([4, 23, 4, 35])),
            Location.create(classdefUri, r([5, 28, 5, 40])),
            Location.create(callerUri, r([2, 20, 2, 32])),
            Location.create(callerUri, r([3, 21, 3, 33])),
            Location.create(callerUri, r([5, 9, 5, 21]))
        ])
    })

    it('resolves scoped imports independently across same-directory files, treats clear import as ambiguous, and downgrades conditional imports to partial', async () => {
        const h = createHarness()

        const fnAUri = h.addFile(
            'file:///repo/+pkgA/sharedFn.m',
            makeCodeInfo({
                package: 'pkgA',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('sharedFn', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }),
            'function sharedFn()\nend\n'
        )
        const fnBUri = h.addFile(
            'file:///repo/+pkgB/sharedFn.m',
            makeCodeInfo({
                package: 'pkgB',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('sharedFn', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }),
            'function sharedFn()\nend\n'
        )

        // callerA: clean whole-body exact import (including a call BEFORE the import!)
        const callerASrc = [
            'function callerA()',
            '    sharedFn();',
            '    import pkgA.sharedFn',
            '    sharedFn();',
            'end'
        ].join('\n')
        const callerAUri = h.addFile(
            'file:///repo/dir/callerA.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('callerA', [0, 9, 0, 16], [0, 0, 4, 3], {
                        functionOrUnboundReferences: [
                            makeRef(1, 4, 'sharedFn'),
                            makeRef(2, 4, 'import'),
                            makeRef(3, 4, 'sharedFn')
                        ]
                    })]
                }
            }),
            callerASrc
        )

        // callerB in the SAME directory: wildcard import pkgB.*
        const callerBSrc = [
            'function callerB()',
            '    import pkgB.*',
            '    sharedFn();',
            'end'
        ].join('\n')
        const callerBUri = h.addFile(
            'file:///repo/dir/callerB.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('callerB', [0, 9, 0, 16], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [
                            makeRef(1, 4, 'import'),
                            makeRef(2, 4, 'sharedFn')
                        ]
                    })]
                }
            }),
            callerBSrc
        )

        h.resolveMap.set('pkgA.sharedFn', resolved(fnAUri))
        h.resolveMap.set('pkgB.sharedFn', resolved(fnBUri))

        // pkgA.sharedFn matches BOTH callerA line 1 (BEFORE import) and line 3 (NOT callerB!)
        const resA = await h.query(fnAUri, 0, 12, true)
        assert.strictEqual(resA.status, 'complete')
        assert.deepStrictEqual(resA.locations, [
            Location.create(fnAUri, r([0, 9, 0, 17])),
            Location.create(callerAUri, r([1, 4, 1, 12])),
            Location.create(callerAUri, r([2, 16, 2, 24])),
            Location.create(callerAUri, r([3, 4, 3, 12]))
        ])

        // Usage-site query on imported bare `sharedFn()` in callerB resolves to pkgB.sharedFn!
        const resBFromUsage = await h.query(callerBUri, 2, 6, true)
        assert.strictEqual(resBFromUsage.status, 'complete')
        assert.deepStrictEqual(resBFromUsage.locations, [
            Location.create(fnBUri, r([0, 9, 0, 17])),
            Location.create(callerBUri, r([2, 4, 2, 12]))
        ])

        // Adding a file with conditional import of pkgA.sharedFn MUST downgrade to partial (never complete)
        const condSrc = [
            'function condCaller(flag)',
            '    if flag',
            '        import pkgA.sharedFn',
            '    end',
            '    sharedFn();',
            'end'
        ].join('\n')
        const condUri = h.addFile(
            'file:///repo/dir/condCaller.m',
            makeCodeInfo({
                conditionalBlocks: [
                    { range: [1, 4, 3, 7], startKeywordRange: [1, 4, 1, 6], endKeywordRange: [3, 4, 3, 7], middleKeywordRanges: [] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('condCaller', [0, 9, 0, 19], [0, 0, 5, 3], {
                        functionOrUnboundReferences: [
                            makeRef(2, 8, 'import'),
                            makeRef(4, 4, 'sharedFn')
                        ]
                    })]
                }
            }),
            condSrc
        )

        const resACond = await h.query(fnAUri, 0, 12, true)
        assert.strictEqual(resACond.status, 'partial')
        assert.ok((resACond.unresolvedCandidates ?? []).some(u => canonicalFileKey(u.uri) === canonicalFileKey(condUri)))
    })

    it('resolves the names of all files with a constant number of MATLAB calls', async () => {
        const countMatlabCalls = async (callerCount: number): Promise<number> => {
            const h = createHarness()
            const target = makeCodeInfo()
            target.globalScope.functionScopes.push(makeFn('target', [0, 9, 0, 15], [0, 0, 1, 3]))
            const targetUri = h.addFile('file:///C:/repo/target.m', target, 'function target()\nend\n', { open: false })
            for (let i = 0; i < callerCount; i++) {
                const caller = makeCodeInfo()
                caller.globalScope.functionScopes.push(makeFn(`caller${i}`, [0, 9, 0, 16], [0, 0, 3, 3], {
                    functionOrUnboundReferences: [makeRef(1, 4, 'addpath'), makeRef(1, 12, 'fullfile'), makeRef(2, 4, 'target')]
                }))
                h.addFile(`file:///C:/repo/caller${i}.m`, caller,
                    `function caller${i}()\n    addpath(fullfile('a', 'b'));\n    target();\nend\n`, { open: false })
            }

            const findPath = (name: string): string => name === 'target' ? tryGetNormalizedFsPath(targetUri) ?? '' : ''
            const feval = sinon.stub().callsFake(async (name: string, _nargout: number, args: string[]) => {
                if (name === 'matlabls.handlers.navigation.resolveNameToPath') return { result: [findPath(args[0])] }
                assert.strictEqual(name, 'matlabls.handlers.navigation.resolveNamesToPaths')
                const requests = JSON.parse(args[0]) as Array<{ name: string }>
                return {
                    result: [JSON.stringify({ paths: requests.map(request => findPath(request.name)), errors: requests.map(() => '') })]
                }
            })
            const pathResolver = new PathResolver({ isReady: () => true, feval } as unknown as MVM)
            const attempt = await runSingleCrossFileReferencesAttempt(targetUri, Position.create(0, 9), { ...h.deps, pathResolver }, {
                includeContentHashes: false
            })
            assert.ok(attempt.kind === 'analyzed')
            assert.strictEqual(attempt.occurrences.toLocations({ includeDeclaration: false }).length, callerCount)
            return feval.callCount
        }

        assert.strictEqual(await countMatlabCalls(6), await countMatlabCalls(1))
    })

    it('respects local function shadowing and MATLAB path precedence across same-named targets', async () => {
        const h = createHarness()

        const root1DupUri = h.addFile(
            'file:///repo/root1/dupFn.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dupFn', [0, 9, 0, 14], [0, 0, 1, 3])]
                }
            }),
            'function dupFn()\nend\n'
        )
        const root2DupUri = h.addFile(
            'file:///repo/root2/dupFn.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dupFn', [0, 9, 0, 14], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'dupFn')]
                    })]
                }
            }),
            'function dupFn()\n    dupFn();\nend\n'
        )
        const shadowedCallerUri = h.addFile(
            'file:///repo/shadowedCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('shadowedCaller', [0, 9, 0, 23], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'dupFn')]
                        }),
                        makeFn('dupFn', [3, 9, 3, 14], [3, 0, 4, 3], { isPublic: false })
                    ]
                }
            }),
            'function shadowedCaller()\n    dupFn();\nend\nfunction dupFn()\nend\n'
        )
        const normalCallerUri = h.addFile(
            'file:///repo/root2/caller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'dupFn')]
                    })]
                }
            }),
            'function caller()\n    dupFn();\nend\n'
        )

        // Path precedence: root1/dupFn.m shadows root2/dupFn.m even for root2/caller.m
        h.resolveMap.set('dupFn', resolved(root1DupUri))

        const resRoot1 = await h.query(root1DupUri, 0, 11, true)
        assert.strictEqual(resRoot1.status, 'complete')
        assert.deepStrictEqual(resRoot1.locations, [
            Location.create(root1DupUri, r([0, 9, 0, 14])),
            Location.create(normalCallerUri, r([1, 4, 1, 9]))
        ])

        // root2/dupFn.m gets its own recursive self-call, NOT normalCaller (resolved to root1), NOT shadowedCaller (local helper)
        const resRoot2 = await h.query(root2DupUri, 0, 11, true)
        assert.strictEqual(resRoot2.status, 'complete')
        assert.deepStrictEqual(resRoot2.locations, [
            Location.create(root2DupUri, r([0, 9, 0, 14])),
            Location.create(root2DupUri, r([1, 4, 1, 9]))
        ])

        // Local helper dupFn in shadowedCaller stays strictly file-scoped & complete
        const resLocalHelper = await h.query(shadowedCallerUri, 3, 11, true)
        assert.strictEqual(resLocalHelper.status, 'complete')
        assert.strictEqual(resLocalHelper.symbolScope, 'file')
        assert.deepStrictEqual(resLocalHelper.locations, [
            Location.create(shadowedCallerUri, r([1, 4, 1, 9])),
            Location.create(shadowedCallerUri, r([3, 9, 3, 14]))
        ])
    })

    it('downgrades ALL unresolved candidate categories to partial and throws InternalError on PathResolver error', async () => {
        const h = createHarness()

        const fnUri = h.addFile(
            'file:///repo/+aa/myFunc.m',
            makeCodeInfo({
                package: 'aa',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('myFunc', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }),
            'function myFunc()\nend\n'
        )
        const unqualFnUri = h.addFile(
            'file:///repo/topFunc.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('topFunc', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }),
            'function topFunc()\nend\n'
        )
        const clsUri = h.addFile(
            'file:///repo/MyCls.m',
            makeCodeInfo({
                hasClassInfo: true,
                classReferences: [{ name: 'MyCls', range: [0, 9, 0, 14] }],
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
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 3, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [makeFn('run', [2, 17, 2, 20], [2, 8, 2, 24], { isStaticMethod: true })]
                    }
                }
            }),
            'classdef MyCls\n    methods (Static)\n        function run(); end\n    end\nend\n'
        )

        const callerSrc = [
            'function missCaller()',
            '    import aa.*',
            '    aa.myFunc();',
            '    myFunc();',
            '    topFunc();',
            '    MyCls.run();',
            'end'
        ].join('\n')
        h.addFile(
            'file:///repo/missCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('missCaller', [0, 9, 0, 19], [0, 0, 6, 3], {
                        functionOrUnboundReferences: [
                            makeRef(1, 4, 'import'),
                            makeRef(2, 4, 'aa.myFunc'),
                            makeRef(3, 4, 'myFunc'),
                            makeRef(4, 4, 'topFunc'),
                            makeRef(5, 4, 'MyCls.run')
                        ]
                    })]
                }
            }),
            callerSrc
        )

        // All PathResolver calls return not_found -> every category MUST downgrade to partial!
        const qualifiedAndImportMiss = await h.query(fnUri, 0, 11, true)
        assert.strictEqual(qualifiedAndImportMiss.status, 'partial')
        assert.strictEqual(qualifiedAndImportMiss.unresolvedCandidates?.length, 2)

        const unqualMiss = await h.query(unqualFnUri, 0, 11, true)
        assert.strictEqual(unqualMiss.status, 'partial')
        assert.strictEqual(unqualMiss.unresolvedCandidates?.length, 1)

        const staticMiss = await h.query(clsUri, 2, 18, true)
        assert.strictEqual(staticMiss.status, 'partial')
        assert.strictEqual(staticMiss.unresolvedCandidates?.length, 1)

        // Genuine PathResolver error MUST throw InternalError
        h.customResolver = () => ({ status: 'error', message: 'MATLAB:cd:NonExistentFolder' })
        await assert.rejects(
            async () => { await h.query(unqualFnUri, 0, 11, true) },
            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
        )
    })

    it('checks explicit calls to framework tests and keeps ambiguous receivers partial', async () => {
        for (const call of ['', 'tc.exercise', 'other.exercise', 'tc.(key)']) {
            const h = createHarness()
            const source = [
                'classdef Probe < matlab.unittest.TestCase', 'methods (Test)', 'function exercise(tc)', 'end',
                'function check(tc)', call === '' ? '' : call + '();', 'end', 'end', 'end'
            ].join('\n')
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, 8, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 7, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [
                    makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] }),
                    makeFn('check', [4, 9, 4, 14], [4, 0, 6, 3], {
                        inputArgs: ['tc'],
                        variableDefinitions: [makeVar(4, 15, 'tc')],
                        variableReferences: call === '' ? [] : [makeVar(5, 0, call === 'tc.(key)' ? 'tc' : call)]
                    })
                ]
            }
            const uri = h.addFile('file:///repo/Probe.m', raw, source)
            const result = await h.query(uri, 2, 12, false)
            if (call === '' || call === 'tc.exercise') {
                assert.strictEqual(result.status, 'complete', call)
                assert.deepStrictEqual(result.locations, call === '' ? [] : [Location.create(uri, r([5, 3, 5, 11]))])
            } else assert.strictEqual(result.status, 'partial', call)
        }
    })

    it('downgrades test_method references on dynamic run, path, cd, unindexed runtests, and conflicting evalc', async () => {
        const makeProbe = (h: ReturnType<typeof createHarness>) => {
            const source = [
                'classdef Probe < matlab.unittest.TestCase', 'methods (Test)', 'function exercise(tc)', 'end', 'end', 'end'
            ].join('\n')
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, 5, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 4, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] })]
            }
            return h.addFile('file:///repo/Probe.m', raw, source)
        }

        const hazards: Array<{ label: string, src: string, refName: string }> = [
            { label: 'run(dyn)', src: 'function f(p)\nrun(p);\nend\n', refName: 'run' },
            { label: 'addpath(dyn)', src: 'function f(p)\naddpath(p);\nend\n', refName: 'addpath' },
            { label: 'rmpath', src: "function f()\nrmpath('/some/dir');\nend\n", refName: 'rmpath' },
            { label: 'cd(dyn)', src: 'function f(p)\ncd(p);\nend\n', refName: 'cd' },
            { label: 'unindexed runtests', src: "function f()\nruntests('/outside/ExternalTest.m');\nend\n", refName: 'runtests' }
        ]
        for (const hazard of hazards) {
            const h = createHarness()
            const probeUri = makeProbe(h)
            const otherRaw = makeCodeInfo()
            otherRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                functionOrUnboundReferences: [makeRef(1, 0, hazard.refName)]
            }))
            h.addFile('file:///repo/f.m', otherRaw, hazard.src)
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial', hazard.label)
        }

        // evalc('tc.verifyError(request, ...)') stays complete for a disjoint public function,
        // but stays partial when request calls a function matching target.name even if an unrelated exercise.m exists.
        for (const callee of ['otherFn', 'exercise']) {
            const h = createHarness()
            const probeUri = makeProbe(h)
            const calleeRaw = makeCodeInfo()
            calleeRaw.globalScope.functionScopes.push(makeFn(callee, [0, 9, 0, 9 + callee.length], [0, 0, 1, 3]))
            const calleeUri = h.addFile(`file:///repo/${callee}.m`, calleeRaw, `function ${callee}()\nend\n`)
            h.resolveMap.set(callee, { status: 'resolved', uri: calleeUri, canonicalKey: canonicalFileKey(calleeUri) })

            const dispatchSrc = [
                'classdef DispatchTest < matlab.unittest.TestCase',
                'methods (Test)',
                'function checkErr(tc)',
                `request = @() ${callee}(1);`,
                "evalc(['tc.verifyError(request, ' '''aa:bad'');']);",
                'end',
                'end',
                'end'
            ].join('\n')
            const dispatchRaw = makeCodeInfo({ hasClassInfo: true })
            dispatchRaw.globalScope.classScope = {
                declarationNameId: { name: 'DispatchTest', range: [0, 9, 0, 21] },
                range: [0, 0, 7, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 24, 0, 48] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 6, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [
                    makeFn('checkErr', [2, 9, 2, 17], [2, 0, 5, 3], {
                        inputArgs: ['tc'],
                        variableDefinitions: [makeVar(2, 18, 'tc'), makeVar(3, 0, 'request')],
                        functionOrUnboundReferences: [
                            makeRef(3, 14, callee),
                            makeRef(4, 0, 'evalc')
                        ]
                    })
                ]
            }
            h.addFile('file:///repo/DispatchTest.m', dispatchRaw, dispatchSrc)
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, callee === 'otherFn' ? 'complete' : 'partial', callee)
        }
    })

    it('avoids shadowing false positives, allows tc property writes, and catches chained or class-qualified test calls', async () => {
        // 1. File-local function shadows bare exercise(tc), while dot syntax tc.exercise() still resolves.
        {
            const h = createHarness()
            const source = [
                'classdef Probe < matlab.unittest.TestCase',
                'methods (Test)',
                'function exercise(tc)',
                'end',
                'function check(tc)',
                'tc.TempDir = 1;',
                'exercise(tc);',
                'tc.exercise();',
                'end',
                'end',
                'end',
                'function exercise(x)',
                'end'
            ].join('\n')
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, 10, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 9, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [
                    makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] }),
                    makeFn('check', [4, 9, 4, 14], [4, 0, 8, 3], {
                        inputArgs: ['tc'],
                        variableDefinitions: [makeVar(4, 15, 'tc'), makeVar(5, 0, 'tc.TempDir')],
                        variableReferences: [makeVar(7, 0, 'tc.exercise')],
                        functionOrUnboundReferences: [makeRef(6, 0, 'exercise', 'tc')]
                    })
                ]
            }
            raw.globalScope.functionScopes.push(makeFn('exercise', [11, 9, 11, 17], [11, 0, 12, 3], {
                isPublic: false,
                inputArgs: ['x']
            }))
            const uri = h.addFile('file:///repo/Probe.m', raw, source)
            const res = await h.query(uri, 2, 12, false)
            assert.strictEqual(res.status, 'complete')
            assert.deepStrictEqual(res.locations, [Location.create(uri, r([7, 3, 7, 11]))])
        }

        // 2. Nested function shadows bare exercise(tc); nested write to tc makes tc.exercise() partial; wildcard import makes bare exercise(tc) partial.
        for (const mode of ['nested_shadow', 'nested_mutate', 'wildcard_import'] as const) {
            const h = createHarness()
            const source = mode === 'nested_shadow'
                ? [
                        'classdef Probe < matlab.unittest.TestCase', 'methods (Test)', 'function exercise(tc)', 'end',
                        'function check(tc)', 'exercise(tc);', 'function exercise(x)', 'end', 'end', 'end', 'end'
                    ].join('\n')
                : mode === 'nested_mutate'
                    ? [
                            'classdef Probe < matlab.unittest.TestCase', 'methods (Test)', 'function exercise(tc)', 'end',
                            'function check(tc)', 'tc.exercise();', 'function inner()', 'tc = 1;', 'end', 'end', 'end', 'end'
                        ].join('\n')
                    : [
                            'classdef Probe < matlab.unittest.TestCase', 'methods (Test)', 'function exercise(tc)', 'end',
                            'function check(tc)', 'import pkg.*', 'exercise(tc);', 'end', 'end', 'end'
                        ].join('\n')
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, source.split('\n').length - 1, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, source.split('\n').length - 2, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [
                    makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] }),
                    mode === 'nested_shadow'
                        ? makeFn('check', [4, 9, 4, 14], [4, 0, 8, 3], {
                                inputArgs: ['tc'],
                                variableDefinitions: [makeVar(4, 15, 'tc')],
                                functionOrUnboundReferences: [makeRef(5, 0, 'exercise', 'tc')],
                                nestedScopes: [makeFn('exercise', [6, 9, 6, 17], [6, 0, 7, 3], { isPublic: false, inputArgs: ['x'] })]
                            })
                        : mode === 'nested_mutate'
                            ? makeFn('check', [4, 9, 4, 14], [4, 0, 9, 3], {
                                    inputArgs: ['tc'],
                                    variableDefinitions: [makeVar(4, 15, 'tc')],
                                    variableReferences: [makeVar(5, 0, 'tc.exercise')],
                                    nestedScopes: [makeFn('inner', [6, 9, 6, 14], [6, 0, 8, 3], {
                                        isPublic: false,
                                        variableDefinitions: [makeVar(7, 0, 'tc')]
                                    })]
                                })
                            : makeFn('check', [4, 9, 4, 14], [4, 0, 7, 3], {
                                    inputArgs: ['tc'],
                                    variableDefinitions: [makeVar(4, 15, 'tc')],
                                    functionOrUnboundReferences: [makeRef(5, 0, 'import'), makeRef(6, 0, 'exercise', 'tc')]
                                })
                ]
            }
            const uri = h.addFile('file:///repo/Probe.m', raw, source)
            const res = await h.query(uri, 2, 12, false)
            if (mode === 'nested_shadow') {
                assert.strictEqual(res.status, 'complete')
                assert.deepStrictEqual(res.locations, [])
            } else {
                assert.strictEqual(res.status, 'partial', mode)
            }
        }

        // 3. Whitespace dot, chained calls after ()/{}, and classReferences (Probe.exercise / pkg.Probe.(m)) are caught as partial,
        //    while unrelated struct dynamic field access out.(extra) stays complete.
        const edgeCases: Array<{
            label: string
            expect: 'complete' | 'partial'
            pkg?: string
            otherSrc: string
            otherRaw: CodeInfo
        }> = [
            {
                label: 'whitespace dot other . exercise()',
                expect: 'partial',
                otherSrc: 'function f()\nother . exercise();\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo()
                    ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 0, 'other')]
                    }))
                    return ci
                })()
            },
            {
                label: 'chained call getObj().exercise()',
                expect: 'partial',
                otherSrc: 'function f()\ngetObj().exercise();\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo()
                    ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 0, 'getObj')]
                    }))
                    return ci
                })()
            },
            {
                label: 'indexed receiver objs(1).exercise()',
                expect: 'partial',
                otherSrc: 'function f(objs)\nobjs(1).exercise();\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo()
                    ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                        inputArgs: ['objs'],
                        variableDefinitions: [makeVar(0, 11, 'objs')],
                        variableReferences: [makeVar(1, 0, 'objs')]
                    }))
                    return ci
                })()
            },
            {
                label: 'classReferences Probe.exercise(tc)',
                expect: 'partial',
                otherSrc: 'function f(tc)\nProbe.exercise(tc);\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo({ classReferences: [{ name: 'Probe', range: [1, 0, 1, 5] }] })
                    ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                        inputArgs: ['tc'],
                        variableDefinitions: [makeVar(0, 11, 'tc')]
                    }))
                    return ci
                })()
            },
            {
                label: 'packaged classReferences pkg.Probe.(m)()',
                expect: 'partial',
                pkg: 'pkg',
                otherSrc: 'function f(m)\npkg.Probe.(m)();\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo({ classReferences: [{ name: 'pkg.Probe', range: [1, 0, 1, 9] }] })
                    ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                        inputArgs: ['m'],
                        variableDefinitions: [makeVar(0, 11, 'm')]
                    }))
                    return ci
                })()
            },
            {
                label: 'unrelated struct dynamic access out.(extra)',
                expect: 'complete',
                otherSrc: 'function f(out, extra)\nv = out.(extra);\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo()
                    ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                        inputArgs: ['out', 'extra'],
                        variableDefinitions: [makeVar(0, 11, 'out'), makeVar(0, 16, 'extra')],
                        variableReferences: [makeVar(1, 4, 'out'), makeVar(1, 9, 'extra')]
                    }))
                    return ci
                })()
            },
            {
                label: 'public primary function exercise.m self-call (class method outranks primary fn)',
                expect: 'partial',
                otherSrc: 'function exercise(x)\nexercise(x);\nend\n',
                otherRaw: (() => {
                    const ci = makeCodeInfo()
                    ci.globalScope.functionScopes.push(makeFn('exercise', [0, 9, 0, 17], [0, 0, 2, 3], {
                        isPublic: true,
                        inputArgs: ['x'],
                        variableDefinitions: [makeVar(0, 18, 'x')],
                        functionOrUnboundReferences: [makeRef(1, 0, 'exercise', 'x')]
                    }))
                    return ci
                })()
            }
        ]

        for (const tc of edgeCases) {
            const h = createHarness()
            const source = [
                'classdef Probe < matlab.unittest.TestCase', 'methods (Test)', 'function exercise(tc)', 'end', 'end', 'end'
            ].join('\n')
            const raw = makeCodeInfo({ hasClassInfo: true, package: tc.pkg ?? '' })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, 5, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 4, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] })]
            }
            const probeUri = h.addFile(tc.pkg != null ? `file:///repo/+${tc.pkg}/Probe.m` : 'file:///repo/Probe.m', raw, source)
            h.addFile(tc.otherSrc.startsWith('function exercise') ? 'file:///repo/exercise.m' : 'file:///repo/f.m', tc.otherRaw, tc.otherSrc)
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, tc.expect, tc.label)
        }

        // 4. tc.exercise.(k) must stay partial and must NOT emit tc.exercise as a confirmed occurrence.
        {
            const h = createHarness()
            const source = [
                'classdef Probe < matlab.unittest.TestCase',
                'methods (Test)',
                'function exercise(tc)',
                'end',
                'function check(tc, k)',
                'v = tc.exercise.(k);',
                'end',
                'end',
                'end'
            ].join('\n')
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, 8, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 7, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [
                    makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] }),
                    makeFn('check', [4, 9, 4, 14], [4, 0, 6, 3], {
                        inputArgs: ['tc', 'k'],
                        variableDefinitions: [makeVar(4, 15, 'tc'), makeVar(4, 19, 'k')],
                        variableReferences: [makeVar(5, 4, 'tc.exercise')]
                    })
                ]
            }
            const uri = h.addFile('file:///repo/Probe.m', raw, source)
            const res = await h.query(uri, 2, 12, false)
            assert.strictEqual(res.status, 'partial')
            assert.deepStrictEqual(res.locations, [])
        }
    })

    it('resolves test_method references symmetrically from safe call sites and rejects unsafe call sites', async () => {
        const h = createHarness()
        const source = [
            'classdef Probe < matlab.unittest.TestCase',
            'methods (Test)',
            'function exercise(tc)',
            'end',
            'function check(tc)',
            'tc.exercise();',
            'exercise(tc);',
            'end',
            'function unsafeReassign(tc)',
            'tc = 1;',
            'tc.exercise();',
            'end',
            'function unsafeChained(tc)',
            'tc.exercise().foo;',
            'end',
            'function unsafeNested(tc)',
            'function inner()',
            'tc.exercise();',
            'end',
            'end',
            'end',
            'end'
        ].join('\n')
        const raw = makeCodeInfo({ hasClassInfo: true })
        raw.globalScope.classScope = {
            declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
            range: [0, 0, 21, 3],
            isPublic: true,
            baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
            propertiesBlocks: [],
            methodsBlocks: [{ name: 'methods (Test)', range: [1, 0, 20, 3] }],
            eventsBlocks: [],
            enumerationsBlocks: [],
            properties: [],
            enumerations: [],
            nestedScopes: [
                makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] }),
                makeFn('check', [4, 9, 4, 14], [4, 0, 7, 3], {
                    inputArgs: ['tc'],
                    variableDefinitions: [makeVar(4, 15, 'tc')],
                    variableReferences: [makeVar(5, 0, 'tc.exercise')],
                    functionOrUnboundReferences: [makeRef(6, 0, 'exercise', 'tc')]
                }),
                makeFn('unsafeReassign', [8, 9, 8, 23], [8, 0, 11, 3], {
                    inputArgs: ['tc'],
                    variableDefinitions: [makeVar(8, 24, 'tc'), makeVar(9, 0, 'tc')],
                    variableReferences: [makeVar(10, 0, 'tc.exercise')]
                }),
                makeFn('unsafeChained', [12, 9, 12, 22], [12, 0, 14, 3], {
                    inputArgs: ['tc'],
                    variableDefinitions: [makeVar(12, 23, 'tc')],
                    variableReferences: [makeVar(13, 0, 'tc.exercise')]
                }),
                makeFn('unsafeNested', [15, 9, 15, 21], [15, 0, 19, 3], {
                    inputArgs: ['tc'],
                    variableDefinitions: [makeVar(15, 22, 'tc')],
                    nestedScopes: [
                        makeFn('inner', [16, 9, 16, 14], [16, 0, 18, 3], {
                            isPublic: false,
                            variableReferences: [makeVar(17, 0, 'tc.exercise')]
                        })
                    ]
                })
            ]
        }
        const uri = h.addFile('file:///repo/Probe.m', raw, source)

        // The declaration and both call forms must identify the same two uses.
        const fromDecl = await h.query(uri, 2, 12, false)
        const fromDot = await h.query(uri, 5, 5, false)
        const fromBare = await h.query(uri, 6, 3, false)
        const uses = [
            Location.create(uri, Range.create(5, 3, 5, 11)),
            Location.create(uri, Range.create(6, 0, 6, 8))
        ]
        assert.deepStrictEqual(fromDecl.locations, uses)
        assert.deepStrictEqual(fromDot.locations, uses)
        assert.deepStrictEqual(fromBare.locations, uses)
        assert.strictEqual(fromDot.status, fromDecl.status)
        assert.strictEqual(fromBare.status, fromDecl.status)

        const fromDotWithDecl = await h.query(uri, 5, 5, true)
        assert.deepStrictEqual(fromDotWithDecl.locations, [Location.create(uri, Range.create(2, 9, 2, 17)), ...uses])

        // Unsafe call sites (reassigned receiver, chained access after call, nested function) remain unsupported.
        const fromReassigned = await h.query(uri, 10, 5, false)
        assert.strictEqual(fromReassigned.status, 'unsupported')
        const fromChained = await h.query(uri, 13, 5, false)
        assert.strictEqual(fromChained.status, 'unsupported')
        const fromNested = await h.query(uri, 17, 5, false)
        assert.strictEqual(fromNested.status, 'unsupported')
    })

    it('enforces Pass-E adversarial soundness guards on test_method references and evalc shadowing', async () => {
        const addProbe = (h: ReturnType<typeof createHarness>, uriPath = 'file:///repo/Probe.m', blockAttr = 'methods (Test)', extraNested: RawFn[] = [], extraLines: string[] = []) => {
            const lines = [
                'classdef Probe < matlab.unittest.TestCase',
                blockAttr,
                'function exercise(tc)',
                'end',
                ...extraLines,
                'end',
                'end'
            ]
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                range: [0, 0, lines.length - 1, 3],
                isPublic: true,
                baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                propertiesBlocks: [],
                methodsBlocks: [{ name: blockAttr, range: [1, 0, lines.length - 2, 3] }],
                eventsBlocks: [],
                enumerationsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: [
                    makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], { inputArgs: ['tc'] }),
                    ...extraNested
                ]
            }
            return h.addFile(uriPath, raw, lines.join('\n'))
        }

        // E2: clear import after exact import AND dynamic import(p) must downgrade test_method to partial.
        {
            const h = createHarness()
            const probeUri = addProbe(h)
            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 4, 3], {
                inputArgs: ['tc'],
                variableDefinitions: [makeVar(0, 11, 'tc')],
                functionOrUnboundReferences: [
                    makeRef(1, 0, 'import'),
                    makeRef(2, 0, 'clear'),
                    makeRef(3, 0, 'exercise', 'tc')
                ]
            }))
            h.addFile('file:///repo/f.m', callerRaw, 'function f(tc)\nimport pkg.exercise\nclear import\nexercise(tc);\nend\n')
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial')
        }
        {
            const h = createHarness()
            const probeUri = addProbe(h)
            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                inputArgs: ['p'],
                variableDefinitions: [makeVar(0, 11, 'p')],
                functionOrUnboundReferences: [makeRef(1, 0, 'import')]
            }))
            h.addFile('file:///repo/f.m', callerRaw, 'function f(p)\nimport(p);\nend\n')
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial')
        }

        // E3 / Pass-G: parameterized TestCase methods (tc, mode) resolve tc.exercise() symmetrically as complete,
        //              while varargin.exercise() stays partial / unsupported.
        {
            const h = createHarness()
            const probeUri = addProbe(
                h,
                'file:///repo/Probe.m',
                'methods (Test)',
                [
                    makeFn('testMode', [4, 9, 4, 17], [4, 0, 6, 3], {
                        inputArgs: ['tc', 'mode'],
                        variableDefinitions: [makeVar(4, 18, 'tc'), makeVar(4, 22, 'mode')],
                        variableReferences: [makeVar(5, 0, 'tc.exercise')]
                    })
                ],
                [
                    'function testMode(tc, mode)',
                    'tc.exercise();',
                    'end'
                ]
            )
            const fromDecl = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(fromDecl.status, 'complete')
            assert.deepStrictEqual(fromDecl.locations, [Location.create(probeUri, r([5, 3, 5, 11]))])
            const fromParamCall = await h.query(probeUri, 5, 4, false)
            assert.strictEqual(fromParamCall.status, 'complete')
            assert.deepStrictEqual(fromParamCall.locations, fromDecl.locations)
        }
        {
            const h = createHarness()
            const probeUri = addProbe(
                h,
                'file:///repo/Probe.m',
                'methods (Test)',
                [
                    makeFn('varArg', [4, 9, 4, 15], [4, 0, 6, 3], {
                        inputArgs: ['varargin'],
                        variableDefinitions: [makeVar(4, 16, 'varargin')],
                        variableReferences: [makeVar(5, 0, 'varargin.exercise')]
                    })
                ],
                [
                    'function varArg(varargin)',
                    'varargin.exercise();',
                    'end'
                ]
            )
            const fromDecl = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(fromDecl.status, 'partial')
            assert.deepStrictEqual(fromDecl.locations, [])
            const fromVarargCall = await h.query(probeUri, 5, 11, false)
            assert.strictEqual(fromVarargCall.status, 'unsupported')
        }
        // E3b: Ordinary (non-Test) multi-argument methods cannot guarantee inputArgs[0] is Probe
        //      because MATLAB can dispatch on argument 2+ (`multiArg(x, tc)`).
        {
            const h = createHarness()
            const probeSrc = [
                'classdef Probe < matlab.unittest.TestCase',
                'methods (Test)',
                'function exercise(tc)',
                'end',
                'end',
                'methods',
                'function multiArg(x, tc)',
                'x.exercise();',
                'end',
                'end',
                'end'
            ].join('\n')
            const probeRaw = makeCodeInfo({
                hasClassInfo: true,
                classReferences: [
                    { name: 'Probe', range: [0, 9, 0, 14] },
                    { name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                        range: [0, 0, 10, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 17, 0, 41] }],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods (Test)', range: [1, 0, 4, 3] },
                            { name: 'methods', range: [5, 0, 9, 3] }
                        ],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('exercise', [2, 9, 2, 17], [2, 0, 3, 3], {
                                inputArgs: ['tc'],
                                variableDefinitions: [makeVar(2, 18, 'tc')]
                            }),
                            makeFn('multiArg', [6, 9, 6, 17], [6, 0, 8, 3], {
                                inputArgs: ['x', 'tc'],
                                variableDefinitions: [makeVar(6, 18, 'x'), makeVar(6, 21, 'tc')],
                                variableReferences: [makeVar(7, 0, 'x.exercise')]
                            })
                        ]
                    }
                }
            })
            const probeUri = h.addFile('file:///repo/Probe.m', probeRaw, probeSrc)
            const fromDecl = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(fromDecl.status, 'partial')
            assert.deepStrictEqual(fromDecl.locations, [])
            const fromMultiCall = await h.query(probeUri, 7, 2, false)
            assert.strictEqual(fromMultiCall.status, 'unsupported')
        }

        // E4: runtests(f, 'ProcedureName', 'exercise') in the same file as a resolved run('override.m') stays partial
        //     and must NOT emit a false-positive string_dispatch occurrence, while without run(...) it resolves cleanly.
        {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-method-e4-'))
            const probeFsPath = path.join(dir, 'Probe.m')
            const overrideFsPath = path.join(dir, 'override.m')
            const runnerFsPath = path.join(dir, 'runner.m')
            const probeSrc = [
                'classdef Probe < matlab.unittest.TestCase',
                'methods (Test)',
                'function exercise(tc)',
                'end',
                'end',
                'end'
            ].join('\n')
            const overrideSrc = "f = 'other.m';\n"
            await fs.writeFile(probeFsPath, probeSrc)
            await fs.writeFile(overrideFsPath, overrideSrc)
            try {
                for (const withRun of [false, true]) {
                    const h = createHarness()
                    const probeUri = addProbe(h, toCanonicalFileUri(probeFsPath))
                    const overrideRaw = makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [makeVar(0, 0, 'f')],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: []
                        }
                    })
                    const overrideUri = h.addFile(toCanonicalFileUri(overrideFsPath), overrideRaw, overrideSrc)
                    h.resolveMap.set('override', { status: 'resolved', uri: overrideUri, canonicalKey: canonicalFileKey(overrideUri) })
                    const runnerLines = withRun
                        ? [
                                'function runner()',
                                "base = fileparts(mfilename('fullpath'));",
                                "f = fullfile(base, 'Probe.m');",
                                "run('override.m');",
                                "runtests(f, 'ProcedureName', 'exercise');",
                                'end'
                            ]
                        : [
                                'function runner()',
                                "base = fileparts(mfilename('fullpath'));",
                                "f = fullfile(base, 'Probe.m');",
                                "runtests(f, 'ProcedureName', 'exercise');",
                                'end'
                            ]
                    const runnerRaw = makeCodeInfo()
                    runnerRaw.globalScope.functionScopes.push(makeFn('runner', [0, 9, 0, 15], [0, 0, runnerLines.length - 1, 3], {
                        variableDefinitions: [makeVar(1, 0, 'base'), makeVar(2, 0, 'f')],
                        functionOrUnboundReferences: withRun
                            ? [
                                    makeRef(1, 7, 'fileparts'),
                                    makeRef(1, 17, 'mfilename'),
                                    makeRef(2, 4, 'fullfile'),
                                    makeRef(3, 0, 'run'),
                                    makeRef(4, 0, 'runtests')
                                ]
                            : [
                                    makeRef(1, 7, 'fileparts'),
                                    makeRef(1, 17, 'mfilename'),
                                    makeRef(2, 4, 'fullfile'),
                                    makeRef(3, 0, 'runtests')
                                ]
                    }))
                    h.addFile(toCanonicalFileUri(runnerFsPath), runnerRaw, runnerLines.join('\n'))
                    const res = await h.query(probeUri, 2, 12, false)
                    if (withRun) {
                        assert.strictEqual(res.status, 'partial')
                        assert.deepStrictEqual(res.locations, [])
                    } else {
                        assert.strictEqual(res.status, 'complete')
                        assert.strictEqual(res.locations.length, 1)
                    }
                }
            } finally {
                await fs.unlink(probeFsPath)
                await fs.unlink(overrideFsPath)
                await fs.rmdir(dir)
            }
        }

        // E5: evalc('p.run(1)') with local variable `p` and evalc('runDemo(1)') under `import pkg.*` stay partial.
        {
            const h = createHarness()
            const probeUri = addProbe(h)
            const pkgRunRaw = makeCodeInfo({ package: 'p' })
            pkgRunRaw.globalScope.functionScopes.push(makeFn('run', [0, 9, 0, 12], [0, 0, 1, 3]))
            const pkgRunUri = h.addFile('file:///repo/+p/run.m', pkgRunRaw, 'function run()\nend\n')
            h.resolveMap.set('p.run', { status: 'resolved', uri: pkgRunUri, canonicalKey: canonicalFileKey(pkgRunUri) })

            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                variableDefinitions: [makeVar(1, 0, 'p')],
                functionOrUnboundReferences: [makeRef(2, 0, 'evalc')]
            }))
            h.addFile('file:///repo/f.m', callerRaw, "function f()\np = 1;\nevalc('p.run(1);');\nend\n")
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial')
        }
        {
            // Unrelated wildcard import (e.g. matlab.unittest.fixtures.*) does NOT break evalc('runDemo(1);') when
            // fixtures.runDemo does not exist, whereas a matching wildcard import pkg.runDemo that shadows top-level
            // runDemo with a non-indexed / target file keeps it partial.
            for (const hasShadow of [false, true]) {
                const h = createHarness()
                const probeUri = addProbe(h)
                const runDemoRaw = makeCodeInfo()
                runDemoRaw.globalScope.functionScopes.push(makeFn('runDemo', [0, 9, 0, 16], [0, 0, 1, 3]))
                const runDemoUri = h.addFile('file:///repo/runDemo.m', runDemoRaw, 'function runDemo()\nend\n')
                h.resolveMap.set('runDemo', { status: 'resolved', uri: runDemoUri, canonicalKey: canonicalFileKey(runDemoUri) })
                if (hasShadow) {
                    h.resolveMap.set('pkg.runDemo', { status: 'resolved', uri: probeUri, canonicalKey: canonicalFileKey(probeUri) })
                }

                const callerRaw = makeCodeInfo()
                callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                    functionOrUnboundReferences: [makeRef(1, 0, 'import'), makeRef(2, 0, 'evalc')]
                }))
                h.addFile('file:///repo/f.m', callerRaw, "function f()\nimport pkg.*\nevalc('res = runDemo(1);');\nend\n")
                const res = await h.query(probeUri, 2, 12, false)
                assert.strictEqual(res.status, hasShadow ? 'partial' : 'complete', String(hasShadow))
            }
        }
        // E5b: evalc import & run soundness (Phase 2.0):
        //      (1) multi-wildcard ambiguity stays partial,
        //      (2) post-evalc import does not resolve earlier evalc,
        //      (3) run(...) in scope blocks directCallee dismissal,
        //      (4) mixed-case test_method handler inside evalc stays partial.
        {
            // (1) Two active wildcard imports both matching runDemo -> ambiguous -> partial
            const h = createHarness()
            const probeUri = addProbe(h)
            const pkg1Raw = makeCodeInfo({ package: 'pkg1' })
            pkg1Raw.globalScope.functionScopes.push(makeFn('runDemo', [0, 9, 0, 16], [0, 0, 1, 3]))
            const pkg1Uri = h.addFile('file:///repo/+pkg1/runDemo.m', pkg1Raw, 'function runDemo()\nend\n')
            const pkg2Raw = makeCodeInfo({ package: 'pkg2' })
            pkg2Raw.globalScope.functionScopes.push(makeFn('runDemo', [0, 9, 0, 16], [0, 0, 1, 3]))
            const pkg2Uri = h.addFile('file:///repo/+pkg2/runDemo.m', pkg2Raw, 'function runDemo()\nend\n')
            h.resolveMap.set('pkg1.runDemo', { status: 'resolved', uri: pkg1Uri, canonicalKey: canonicalFileKey(pkg1Uri) })
            h.resolveMap.set('pkg2.runDemo', { status: 'resolved', uri: pkg2Uri, canonicalKey: canonicalFileKey(pkg2Uri) })

            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 4, 3], {
                functionOrUnboundReferences: [makeRef(1, 0, 'import'), makeRef(2, 0, 'import'), makeRef(3, 0, 'evalc')]
            }))
            h.addFile('file:///repo/f.m', callerRaw, "function f()\nimport pkg1.*\nimport pkg2.*\nevalc('res = runDemo(1);');\nend\n")
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial', 'multi-wildcard evalc ambiguity must stay partial')
        }
        {
            // (2) Post-evalc exact import must NOT retroactively resolve earlier evalc
            const h = createHarness()
            const probeUri = addProbe(h)
            const pkgRunRaw = makeCodeInfo({ package: 'pkg' })
            pkgRunRaw.globalScope.functionScopes.push(makeFn('runDemo', [0, 9, 0, 16], [0, 0, 1, 3]))
            const pkgRunUri = h.addFile('file:///repo/+pkg/runDemo.m', pkgRunRaw, 'function runDemo()\nend\n')
            h.resolveMap.set('pkg.runDemo', { status: 'resolved', uri: pkgRunUri, canonicalKey: canonicalFileKey(pkgRunUri) })

            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                functionOrUnboundReferences: [makeRef(1, 0, 'evalc'), makeRef(2, 0, 'import')]
            }))
            h.addFile('file:///repo/f.m', callerRaw, "function f()\nevalc('res = runDemo(1);');\nimport pkg.runDemo\nend\n")
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial', 'post-evalc import must not retroactively resolve evalc')
        }
        {
            // (3) run(...) before evalc blocks directCallee dismissal
            const h = createHarness()
            const probeUri = addProbe(h)
            const runDemoRaw = makeCodeInfo()
            runDemoRaw.globalScope.functionScopes.push(makeFn('runDemo', [0, 9, 0, 16], [0, 0, 1, 3]))
            const runDemoUri = h.addFile('file:///repo/runDemo.m', runDemoRaw, 'function runDemo()\nend\n')
            h.resolveMap.set('runDemo', { status: 'resolved', uri: runDemoUri, canonicalKey: canonicalFileKey(runDemoUri) })
            const scriptRaw = makeCodeInfo({
                globalScope: {
                    variableDefinitions: [makeVar(0, 0, 'runDemo')],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: []
                }
            })
            const scriptUri = h.addFile('file:///repo/inject.m', scriptRaw, 'runDemo = @other;\n')
            h.resolveMap.set('inject', { status: 'resolved', uri: scriptUri, canonicalKey: canonicalFileKey(scriptUri) })

            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                functionOrUnboundReferences: [makeRef(1, 0, 'run'), makeRef(2, 0, 'evalc')]
            }))
            h.addFile('file:///repo/f.m', callerRaw, "function f()\nrun('inject.m');\nevalc('res = runDemo(1);');\nend\n")
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial', 'run(...) in scope must prevent directCallee evalc dismissal')
        }
        {
            // (4) Mixed-case test_method callback in evalc must stay partial
            const h = createHarness()
            const probeUri = addProbe(h)
            const exRaw = makeCodeInfo()
            exRaw.globalScope.functionScopes.push(makeFn('Exercise', [0, 9, 0, 17], [0, 0, 1, 3]))
            const exUri = h.addFile('file:///repo/Exercise.m', exRaw, 'function Exercise()\nend\n')
            h.resolveMap.set('Exercise', { status: 'resolved', uri: exUri, canonicalKey: canonicalFileKey(exUri) })

            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                variableDefinitions: [makeVar(1, 0, 'cb')],
                functionOrUnboundReferences: [makeRef(1, 6, 'Exercise'), makeRef(2, 0, 'evalc')]
            }))
            h.addFile('file:///repo/f.m', callerRaw, "function f()\ncb = @Exercise;\nevalc('cb();');\nend\n")
            const res = await h.query(probeUri, 2, 12, false)
            assert.strictEqual(res.status, 'partial', 'mixed-case test_method callback in evalc must stay partial')
        }
        {
            // (5) Same-package sibling evalc('aa.generateGroupBatch(...)') resolves disjoint for target `aa.scenario.compile`
            //     while mentioning the target leaf (`compile`) in callee or arguments stays partial.
            const h = createHarness()
            const compileRaw = makeCodeInfo({ package: ['aa', 'scenario'] })
            compileRaw.globalScope.functionScopes.push(makeFn('compile', [0, 9, 0, 16], [0, 0, 1, 3]))
            const compileUri = h.addFile('file:///repo/+aa/+scenario/compile.m', compileRaw, 'function compile()\nend\n')

            const batchRaw = makeCodeInfo({ package: ['aa'] })
            batchRaw.globalScope.functionScopes.push(makeFn('generateGroupBatch', [0, 9, 0, 27], [0, 0, 1, 3]))
            const batchUri = h.addFile('file:///repo/+aa/generateGroupBatch.m', batchRaw, 'function generateGroupBatch(cfg, n, j, flag, s)\nend\n')

            h.resolveMap.set('aa.scenario.compile', { status: 'resolved', uri: compileUri, canonicalKey: canonicalFileKey(compileUri) })
            h.resolveMap.set('aa.generateGroupBatch', { status: 'resolved', uri: batchUri, canonicalKey: canonicalFileKey(batchUri) })

            const callerSrc = [
                'function f(cfgJamWarn)',
                "warnText = evalc( ...",
                "    'aa.generateGroupBatch(cfgJamWarn, 8, -3, true, RandStream(''mt19937ar'', ''Seed'', 6104));');",
                'end'
            ].join('\n')
            const callerRaw = makeCodeInfo()
            callerRaw.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                inputArgs: ['cfgJamWarn'],
                variableDefinitions: [makeVar(0, 11, 'cfgJamWarn'), makeVar(1, 0, 'warnText')],
                functionOrUnboundReferences: [makeRef(1, 11, 'evalc')]
            }))
            h.addFile('file:///repo/testCaller.m', callerRaw, callerSrc)

            const completeRes = await h.query(compileUri, 0, 11, false)
            assert.strictEqual(completeRes.status, 'complete', 'same-package sibling evalc call must prove disjoint')

            const taintedCallerSrc = "function g(cfg)\nevalc('aa.generateGroupBatch(compile);');\nend\n"
            const taintedCallerRaw = makeCodeInfo()
            taintedCallerRaw.globalScope.functionScopes.push(makeFn('g', [0, 9, 0, 10], [0, 0, 2, 3], {
                inputArgs: ['cfg'],
                variableDefinitions: [makeVar(0, 11, 'cfg')],
                functionOrUnboundReferences: [makeRef(1, 0, 'evalc')]
            }))
            h.addFile('file:///repo/taintedCaller.m', taintedCallerRaw, taintedCallerSrc)

            const partialRes = await h.query(compileUri, 0, 11, false)
            assert.strictEqual(partialRes.status, 'partial', 'evalc mentioning target leaf name must remain partial')
        }

        // F1–F3: dynamic-then-static chains (s.(k).exercise(), getCfg.(k).exercise(), OtherClass.(k).exercise()),
        //        superclass dispatch (exercise@Probe(tc)) under local/import shadowing, and LHS handle-object
        //        writes (obj.exercise().Prop = 1 in variable.definitions) all downgrade to partial.
        {
            const fCases: Array<{ label: string, src: string, raw: CodeInfo }> = [
                {
                    label: 's.(k).exercise()',
                    src: 'function f(s, k)\ns.(k).exercise();\nend\n',
                    raw: (() => {
                        const ci = makeCodeInfo()
                        ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                            inputArgs: ['s', 'k'],
                            variableDefinitions: [makeVar(0, 11, 's'), makeVar(0, 14, 'k')],
                            variableReferences: [makeVar(1, 0, 's'), makeVar(1, 3, 'k')]
                        }))
                        return ci
                    })()
                },
                {
                    label: 'getCfg.(k).exercise()',
                    src: 'function f(k)\ngetCfg.(k).exercise();\nend\n',
                    raw: (() => {
                        const ci = makeCodeInfo()
                        ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                            inputArgs: ['k'],
                            variableDefinitions: [makeVar(0, 11, 'k')],
                            functionOrUnboundReferences: [makeRef(1, 0, 'getCfg')],
                            variableReferences: [makeVar(1, 8, 'k')]
                        }))
                        return ci
                    })()
                },
                {
                    label: 'OtherClass.(k).exercise()',
                    src: 'function f(k)\nOtherClass.(k).exercise();\nend\n',
                    raw: (() => {
                        const ci = makeCodeInfo({ classReferences: [{ name: 'OtherClass', range: [1, 0, 1, 10] }] })
                        ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                            inputArgs: ['k'],
                            variableDefinitions: [makeVar(0, 11, 'k')],
                            variableReferences: [makeVar(1, 12, 'k')]
                        }))
                        return ci
                    })()
                },
                {
                    label: 'exercise@Probe(tc) under exact import',
                    src: 'function f(tc)\nimport other.exercise\nexercise@Probe(tc);\nend\n',
                    raw: (() => {
                        const ci = makeCodeInfo()
                        ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 3, 3], {
                            inputArgs: ['tc'],
                            variableDefinitions: [makeVar(0, 11, 'tc')],
                            functionOrUnboundReferences: [makeRef(1, 0, 'import'), makeRef(2, 0, 'exercise', 'tc')]
                        }))
                        return ci
                    })()
                },
                {
                    label: 'LHS chained handle write obj.exercise().Prop = 1',
                    src: 'function f(obj)\nobj.exercise().Prop = 1;\nend\n',
                    raw: (() => {
                        const ci = makeCodeInfo()
                        ci.globalScope.functionScopes.push(makeFn('f', [0, 9, 0, 10], [0, 0, 2, 3], {
                            inputArgs: ['obj'],
                            variableDefinitions: [makeVar(0, 11, 'obj'), makeVar(1, 0, 'obj.exercise')]
                        }))
                        return ci
                    })()
                }
            ]
            for (const c of fCases) {
                const h = createHarness()
                const probeUri = addProbe(h)
                h.addFile('file:///repo/caller.m', c.raw, c.src)
                const res = await h.query(probeUri, 2, 12, false)
                assert.strictEqual(res.status, 'partial', c.label)
            }
        }

        // E6: Abstract test methods and TestCase classes inside private/ folders remain unsupported.
        {
            const h = createHarness()
            const abstractUri = addProbe(h, 'file:///repo/AbstractProbe.m', 'methods (Test, Abstract)')
            const abstractRes = await h.query(abstractUri, 2, 12, false)
            assert.strictEqual(abstractRes.status, 'unsupported')

            const privUri = addProbe(h, 'file:///repo/private/Probe.m')
            const privRes = await h.query(privUri, 2, 12, false)
            assert.strictEqual(privRes.status, 'unsupported')
        }
    })

    it('distinguishes unsupported class members from private-folder helpers and private class members', async () => {
        const h = createHarness()

        const clsSrc = [
            'classdef Probe',
            '    properties (Constant)',
            '        CONST_A = 1',
            '    end',
            '    properties (Constant = false, Access = private)',
            '        PrivMut = 2',
            '    end',
            '    properties (Constant = false)',
            '        PubMut = 3',
            '    end',
            '    enumeration',
            '        Red',
            '    end',
            '    methods',
            '        function add(obj, x)',
            '            obj.updateState(x);',
            '            y = obj.PrivMut;',
            '        end',
            '    end',
            '    methods (Access = private)',
            '        function updateState(obj, x)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const clsUri = h.addFile(
            'file:///repo/Probe.m',
            makeCodeInfo({
                hasClassInfo: true,
                classReferences: [{ name: 'Probe', range: [0, 9, 0, 14] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] },
                        range: [0, 0, 23, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [
                            { name: 'properties (Constant)', range: [1, 4, 3, 7] },
                            { name: 'properties (Constant = false, Access = private)', range: [4, 4, 6, 7] },
                            { name: 'properties (Constant = false)', range: [7, 4, 9, 7] }
                        ],
                        enumerationsBlocks: [{ name: 'enumeration', range: [10, 4, 12, 7] }],
                        methodsBlocks: [
                            { name: 'methods', range: [13, 4, 18, 7] },
                            { name: 'methods (Access = private)', range: [19, 4, 22, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [
                            { name: 'CONST_A', range: [2, 8, 2, 15], isPublic: true },
                            { name: 'PrivMut', range: [5, 8, 5, 15], isPublic: false },
                            { name: 'PubMut', range: [8, 8, 8, 14], isPublic: true }
                        ],
                        enumerations: [
                            { name: 'Red', range: [11, 8, 11, 11], isPublic: true }
                        ],
                        nestedScopes: [
                            makeFn('add', [14, 17, 14, 20], [14, 8, 17, 11], {
                                isPublic: true,
                                inputArgs: ['obj', 'x'],
                                variableReferences: [
                                    makeVar(15, 12, 'obj.updateState'),
                                    makeVar(16, 16, 'obj.PrivMut')
                                ]
                            }),
                            makeFn('updateState', [20, 17, 20, 28], [20, 8, 21, 11], {
                                isPublic: false,
                                inputArgs: ['obj', 'x']
                            })
                        ]
                    }
                }
            }),
            clsSrc
        )

        const privUri = h.addFile(
            'file:///repo/parent/private/secretHelper.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('secretHelper', [0, 9, 0, 21], [0, 0, 1, 3])]
                }
            }),
            'function secretHelper()\nend\n'
        )

        const extCallerUri = h.addFile(
            'file:///repo/parent/useAll.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [makeVar(0, 0, 'calc')],
                    variableReferences: [makeVar(0, 0, 'calc'), makeVar(1, 0, 'calc.add')],
                    functionOrUnboundReferences: [makeRef(2, 0, 'secretHelper')],
                    globals: [],
                    functionScopes: []
                }
            }),
            'calc = Probe();\ncalc.add(1);\nsecretHelper();\n'
        )

        h.resolveMap.set('secretHelper', resolved(privUri))

        // Unsupported targets:
        assert.strictEqual((await h.query(clsUri, 2, 10)).status, 'unsupported')        // CONST_A
        assert.strictEqual((await h.query(clsUri, 8, 10)).status, 'unsupported')        // PubMut (Constant = false, public)
        assert.strictEqual((await h.query(clsUri, 11, 9)).status, 'unsupported')        // ColorEnum Red
        assert.strictEqual((await h.query(clsUri, 14, 18)).status, 'unsupported')       // public instance method add
        assert.strictEqual((await h.query(extCallerUri, 1, 6)).status, 'unsupported')   // untyped calc.add
        for (const result of [await h.query(privUri, 0, 12, false), await h.query(extCallerUri, 2, 4, false)]) {
            assert.strictEqual(result.status, 'complete')
            assert.deepStrictEqual(result.locations, [Location.create(extCallerUri, r([2, 0, 2, 12]))])
        }

        // Supported class-private targets -> complete & symbolScope === 'class'
        const privPropRes = await h.query(clsUri, 5, 10)
        assert.strictEqual(privPropRes.status, 'complete')
        assert.strictEqual(privPropRes.symbolScope, 'class')
        assert.strictEqual(privPropRes.locations.length, 2)

        const privMethodRes = await h.query(clsUri, 20, 20)
        assert.strictEqual(privMethodRes.status, 'complete')
        assert.strictEqual(privMethodRes.symbolScope, 'class')
        assert.strictEqual(privMethodRes.locations.length, 2)
    })

    it('flushes all open documents, retries once on mid-query snapshot mutation, throws ContentModified on repeated mutation, and keeps local references file-scoped', async () => {
        const h = createHarness()

        const fnUri = h.addFile(
            'file:///repo/targetFn.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('targetFn', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }),
            'function targetFn()\nend\n'
        )
        const otherOpenUri = h.addFile(
            'file:///repo/otherOpen.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [makeRef(0, 0, 'targetFn')],
                    globals: [],
                    functionScopes: []
                }
            }),
            'targetFn();\n'
        )
        h.resolveMap.set('targetFn', resolved(fnUri))

        // 1. Single mid-query workspaceEpoch bump -> retries once and succeeds cleanly
        let resolveCall = 0
        h.customResolver = () => {
            resolveCall += 1
            if (resolveCall === 1) {
                h.wsState.epoch += 1
            }
            return resolved(fnUri)
        }
        const retryOk = await h.query(fnUri, 0, 11, true)
        assert.strictEqual(retryOk.status, 'complete')
        assert.strictEqual((h.documentIndexer.ensureAllOpenDocumentsIndexed as sinon.SinonStub).callCount, 2)
        assert.strictEqual(retryOk.locations.length, 2)

        // 2. Continuous mid-query mutation across both attempts -> throws ContentModified
        h.customResolver = () => {
            h.pathEpoch += 1
            return resolved(fnUri)
        }
        await assert.rejects(
            async () => { await h.query(fnUri, 0, 11, true) },
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )

        // 3. Target outside eligible workspace files -> unsupported
        h.customResolver = undefined
        h.wsState.eligibleFileKeys.delete(canonicalFileKey(fnUri))
        const outsideRes = await h.query(fnUri, 0, 11, true)
        assert.strictEqual(outsideRes.status, 'unsupported')
        assert.match(outsideRes.reason ?? '', /outside the indexed workspace/i)
        h.wsState.eligibleFileKeys.add(canonicalFileKey(fnUri))

        const local = findLocalReferences(fnUri, Position.create(0, 11), h.fileInfoIndex, h.documentManager, RequestType.References)
        assert.deepStrictEqual(local.map(loc => loc.uri), [fnUri])
        assert.ok(retryOk.locations.some(loc => loc.uri === otherOpenUri))
    })

    it('downgrades chained/dynamic member access and nested-function imports to partial, supports imported & private static methods', async () => {
        const h = createHarness()

        const clsSrc = [
            'classdef AdvCls',
            '    methods (Static)',
            '        function y = pubStatic(x)',
            '            y = AdvCls.privStatic(x);',
            '        end',
            '    end',
            '    methods (Static, Access = private)',
            '        function y = privStatic(x)',
            '            y = x + 1;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const clsUri = h.addFile(
            'file:///repo/+aa/+internal/AdvCls.m',
            makeCodeInfo({
                package: 'aa.internal',
                hasClassInfo: true,
                classReferences: [
                    { name: 'AdvCls', range: [0, 9, 0, 15] },
                    { name: 'AdvCls', range: [3, 16, 3, 22] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'AdvCls', range: [0, 9, 0, 15] },
                        range: [0, 0, 11, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods (Static)', range: [1, 4, 5, 7] },
                            { name: 'methods (Static, Access = private)', range: [6, 4, 10, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('pubStatic', [2, 21, 2, 30], [2, 8, 4, 11], { isStaticMethod: true, isPublic: true }),
                            makeFn('privStatic', [7, 21, 7, 31], [7, 8, 9, 11], { isStaticMethod: true, isPublic: false })
                        ]
                    }
                }
            }),
            clsSrc
        )

        // Caller with exact imported static method, imported class static call, AND chained/dynamic access
        const impCallerSrc = [
            'function impStaticCaller()',
            '    import aa.internal.AdvCls.pubStatic',
            '    pubStatic(1);',
            'end',
            'function impClassCaller()',
            '    import aa.internal.*',
            '    AdvCls.pubStatic(2);',
            'end'
        ].join('\n')
        const impCallerUri = h.addFile(
            'file:///repo/impStaticCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('impStaticCaller', [0, 9, 0, 24], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'pubStatic')
                            ]
                        }),
                        makeFn('impClassCaller', [4, 9, 4, 23], [4, 0, 7, 3], {
                            isPublic: false,
                            functionOrUnboundReferences: [
                                makeRef(5, 4, 'import'),
                                makeRef(6, 4, 'AdvCls.pubStatic')
                            ]
                        })
                    ]
                }
            }),
            impCallerSrc
        )

        h.resolveMap.set('aa.internal.AdvCls', resolved(clsUri))

        // 1. Imported static methods resolve cleanly as complete
        const impRes = await h.query(clsUri, 2, 24, true)
        assert.strictEqual(impRes.status, 'complete')
        assert.deepStrictEqual(impRes.locations, [
            Location.create(clsUri, r([2, 21, 2, 30])),
            Location.create(impCallerUri, r([1, 30, 1, 39])),
            Location.create(impCallerUri, r([2, 4, 2, 13])),
            Location.create(impCallerUri, r([6, 11, 6, 20]))
        ])

        // 2. Add chained indexing (`aa.internal.AdvCls.pubStatic(1).sub`) and dynamic access (`aa.internal.AdvCls.(k)`) -> partial
        const chainSrc = [
            'a = aa.internal.AdvCls.pubStatic(1).sub;',
            'b = aa.internal.AdvCls.(k);'
        ].join('\n')
        const chainUri = h.addFile(
            'file:///repo/chainCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionScopes: [],
                    functionOrUnboundReferences: [
                        makeRef(0, 4, 'aa.internal.AdvCls.pubStatic'),
                        makeRef(1, 4, 'aa.internal.AdvCls')
                    ]
                }
            }),
            chainSrc
        )

        const chainRes = await h.query(clsUri, 2, 24, true)
        assert.strictEqual(chainRes.status, 'partial')
        // Confirmed pubStatic in line 0 is included; dynamic .(k) on line 1 is NOT falsely included
        assert.ok(chainRes.locations.some(loc =>
            canonicalFileKey(loc.uri) === canonicalFileKey(chainUri) &&
            loc.range.start.line === 0 && loc.range.start.character === 23
        ))
        assert.ok(!chainRes.locations.some(loc =>
            canonicalFileKey(loc.uri) === canonicalFileKey(chainUri) &&
            loc.range.start.line === 1
        ))
        assert.strictEqual(chainRes.unresolvedCandidates?.length, 2)

        // 3. Nested function cleanly inherits outer function's whole-body import (including `AdvCls.pubStatic(9)`)
        //    without falsely fabricating unresolved ambiguity on clean parent imports!
        const nestedSrc = [
            'function outerWithImp()',
            '    import aa.internal.AdvCls',
            '    function inner()',
            '        AdvCls.pubStatic(9);',
            '    end',
            'end'
        ].join('\n')
        const nestedUri = h.addFile(
            'file:///repo/nestedImp.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('outerWithImp', [0, 9, 0, 21], [0, 0, 5, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'import')],
                        nestedScopes: [makeFn('inner', [2, 13, 2, 18], [2, 4, 4, 7], {
                            isPublic: false,
                            functionOrUnboundReferences: [makeRef(3, 8, 'AdvCls.pubStatic')]
                        })]
                    })]
                }
            }),
            nestedSrc
        )
        const nestedRes = await h.query(clsUri, 2, 24, true)
        assert.strictEqual(nestedRes.status, 'partial') // still partial due to chainCaller.m above
        assert.ok(nestedRes.locations.some(loc =>
            canonicalFileKey(loc.uri) === canonicalFileKey(nestedUri) &&
            loc.range.start.line === 3 && loc.range.start.character === 15
        ))
        assert.ok(!(nestedRes.unresolvedCandidates ?? []).some(u =>
            canonicalFileKey(u.uri) === canonicalFileKey(nestedUri)
        ))
    })

    it('finds private static self-calls and resolves private-folder helpers by the calling script, function or package', async () => {
        const h = createHarness()

        // Non-packaged class with private static method called via Class.privStatic() (dropped from classReferences!)
        const privClsSrc = [
            'classdef PrivStaticCls',
            '    methods (Static)',
            '        function y = pub(x)',
            '            y = PrivStaticCls.privHelper(x);',
            '        end',
            '    end',
            '    methods (Static, Access = private)',
            '        function y = privHelper(x)',
            '            y = x * 2;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const privClsUri = h.addFile(
            'file:///repo/PrivStaticCls.m',
            makeCodeInfo({
                hasClassInfo: true,
                classReferences: [
                    { name: 'PrivStaticCls', range: [0, 9, 0, 22] },
                    { name: 'PrivStaticCls', range: [3, 16, 3, 29] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PrivStaticCls', range: [0, 9, 0, 22] },
                        range: [0, 0, 11, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods (Static)', range: [1, 4, 5, 7] },
                            { name: 'methods (Static, Access = private)', range: [6, 4, 10, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('pub', [2, 21, 2, 24], [2, 8, 4, 11], { isStaticMethod: true, isPublic: true }),
                            makeFn('privHelper', [7, 21, 7, 31], [7, 8, 9, 11], { isStaticMethod: true, isPublic: false })
                        ]
                    }
                }
            }),
            privClsSrc
        )

        const privStaticFromDecl = await h.query(privClsUri, 7, 24, true)
        assert.strictEqual(privStaticFromDecl.status, 'complete')
        assert.strictEqual(privStaticFromDecl.symbolScope, 'class')
        assert.deepStrictEqual(privStaticFromDecl.locations, [
            Location.create(privClsUri, r([3, 30, 3, 40])),
            Location.create(privClsUri, r([7, 21, 7, 31]))
        ])

        // Also query from recovered usage site `PrivStaticCls.privHelper` on line 3!
        const privStaticFromUsage = await h.query(privClsUri, 3, 33, false)
        assert.strictEqual(privStaticFromUsage.status, 'complete')
        assert.strictEqual(privStaticFromUsage.symbolScope, 'class')
        assert.deepStrictEqual(privStaticFromUsage.locations, [
            Location.create(privClsUri, r([3, 30, 3, 40]))
        ])

        // The private helper has priority over a same-named function on the path.
        const privFnUri = h.addFile(
            'file:///repo/mod/private/privUtil.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('privUtil', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }),
            'function privUtil()\nend\n'
        )
        const scriptCallerUri = h.addFile(
            'file:///repo/mod/scriptCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [makeRef(0, 0, 'privUtil')],
                    globals: [],
                    functionScopes: []
                }
            }),
            'privUtil();\n'
        )
        const fnCallerUri = h.addFile(
            'file:///repo/mod/fnCaller.m',
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('fnCaller', [0, 9, 0, 17], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'privUtil')]
                    })]
                }
            }),
            'function fnCaller()\n    privUtil();\nend\n'
        )
        const pkgPrivUri = h.addFile(
            'file:///repo/+pkg/private/pkgPriv.m',
            makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('pkgPriv', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }),
            'function pkgPriv()\nend\n'
        )
        const pkgCallerUri = h.addFile(
            'file:///repo/+pkg/pkgCaller.m',
            makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('pkgCaller', [0, 9, 0, 18], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'pkgPriv')]
                    })]
                }
            }),
            'function pkgCaller()\n    pkgPriv();\nend\n'
        )
        h.resolveMap.set('privUtil', resolved('file:///outside/privUtil.m'))
        const other = h.addFile('file:///repo/other/private/privUtil.m', makeCodeInfo({
            globalScope: { variableDefinitions: [], variableReferences: [], functionOrUnboundReferences: [], globals: [],
                functionScopes: [makeFn('privUtil', [0, 9, 0, 17], [0, 0, 1, 3])] }
        }), 'function privUtil()\nend\n')
        const otherCaller = h.addFile('file:///repo/other/start.m', makeCodeInfo({
            globalScope: { variableDefinitions: [], variableReferences: [], functionOrUnboundReferences: [makeRef(0, 0, 'privUtil')],
                globals: [], functionScopes: [] }
        }), 'privUtil();\n')
        for (const result of [await h.query(scriptCallerUri, 0, 2, false), await h.query(fnCallerUri, 1, 6, false),
            await h.query(privFnUri, 0, 12, false)]) {
            assert.strictEqual(result.status, 'complete')
            assert.strictEqual(result.symbolScope, 'workspace')
            assert.deepStrictEqual(result.locations, [Location.create(fnCallerUri, r([1, 4, 1, 12])), Location.create(scriptCallerUri, r([0, 0, 0, 8]))])
        }
        assert.deepStrictEqual((await h.query(other, 0, 11, false)).locations, [Location.create(otherCaller, r([0, 0, 0, 8]))])
        for (const result of [await h.query(pkgCallerUri, 1, 6, false), await h.query(pkgPrivUri, 0, 11, false)]) {
            assert.strictEqual(result.status, 'complete')
            assert.deepStrictEqual(result.locations, [Location.create(pkgCallerUri, r([1, 4, 1, 11]))])
        }
    })

    describe('Phase 2 Review Regressions (#1–#13)', () => {
        it('does not falsely match unqualified same-package calls (verified illegal in MATLAB R2026b, #1)', async () => {
            const h = createHarness()

            // +pkg/b.m
            const bUri = h.addFile(
                'file:///repo/+pkg/b.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('b', [0, 13, 0, 14], [0, 0, 2, 3])]
                    }
                }),
                'function y = b()\n    y = 1;\nend\n'
            )

            // +pkg/a.m calls bare `b()` WITHOUT import (illegal in MATLAB; throws UndefinedFunction)
            const aUri = h.addFile(
                'file:///repo/+pkg/a.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('a', [0, 13, 0, 14], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 8, 'b')]
                        })]
                    }
                }),
                'function y = a()\n    y = b();\nend\n'
            )

            // +pkg/c.m calls qualified `pkg.b()`
            const cUri = h.addFile(
                'file:///repo/+pkg/c.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('c', [0, 13, 0, 14], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 8, 'pkg.b')]
                        })]
                    }
                }),
                'function y = c()\n    y = pkg.b();\nend\n'
            )

            // +pkg/d.m imports `pkg.b` and calls `b()`
            const dUri = h.addFile(
                'file:///repo/+pkg/d.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('d', [0, 13, 0, 14], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 8, 'b')
                            ]
                        })]
                    }
                }),
                'function y = d()\n    import pkg.b\n    y = b();\nend\n'
            )

            // Match MATLAB R2026b: `resolveNameToPath('pkg.b', ...)` resolves, `resolveNameToPath('b', ...)` returns ''
            h.resolveMap.set('pkg.b', resolved(bUri))

            const expectedLocations = [
                Location.create(bUri, r([0, 13, 0, 14])),
                Location.create(cUri, r([1, 12, 1, 13])),
                Location.create(dUri, r([1, 15, 1, 16])),
                Location.create(dUri, r([2, 8, 2, 9]))
            ]

            // Declaration site: exact 3 locations (excludes illegal bare `b()` in +pkg/a.m)
            const fromDecl = await h.query(bUri, 0, 13, true)
            assert.strictEqual(fromDecl.status, 'complete')
            assert.deepStrictEqual(fromDecl.locations, expectedLocations)

            // Usage site on qualified `pkg.b()` in +pkg/c.m
            const fromQualified = await h.query(cUri, 1, 12, true)
            assert.strictEqual(fromQualified.status, 'complete')
            assert.deepStrictEqual(fromQualified.locations, expectedLocations)

            // Usage site on imported `b()` in +pkg/d.m
            const fromImported = await h.query(dUri, 2, 8, true)
            assert.strictEqual(fromImported.status, 'complete')
            assert.deepStrictEqual(fromImported.locations, expectedLocations)

            // Usage site on bare `b()` in +pkg/a.m -> unsupported (unresolved on MATLAB path)
            const fromBare = await h.query(aUri, 1, 8, true)
            assert.strictEqual(fromBare.status, 'unsupported')
        })

        it('flushes dirty open @Class siblings for local_class and reports failed/skipped @Class siblings as partial (#2A, #2B)', async () => {
            const h = createHarness()

            const clsFolderUri = toCanonicalFileUri('file:///repo/@AtPriv')
            const clsSrc = [
                'classdef AtPriv',
                '    properties (Access = private)',
                '        PrivProp = 0',
                '    end',
                '    methods (Access = private)',
                '        function privInst(obj)',
                '        end',
                '    end',
                '    methods (Static, Access = private)',
                '        function privStat()',
                '        end',
                '    end',
                'end'
            ].join('\n')

            const clsUri = h.addFile(
                'file:///repo/@AtPriv/AtPriv.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    classReferences: [{ name: 'AtPriv', range: [0, 9, 0, 15] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'AtPriv', range: [0, 9, 0, 15] },
                            range: [0, 0, 12, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [
                                { name: 'properties (Access = private)', range: [1, 4, 3, 7] }
                            ],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods (Access = private)', range: [4, 4, 7, 7] },
                                { name: 'methods (Static, Access = private)', range: [8, 4, 11, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [
                                { name: 'PrivProp', range: [2, 8, 2, 16], isPublic: false }
                            ],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('privInst', [5, 17, 5, 25], [5, 8, 6, 11], { isPublic: false, inputArgs: ['obj'] }),
                                makeFn('privStat', [9, 17, 9, 25], [9, 8, 10, 11], { isStaticMethod: true, isPublic: false })
                            ]
                        }
                    }
                }),
                clsSrc
            )

            // `@AtPriv/other.m` starts at v1 WITHOUT calls, then becomes dirty v2 in documentManager
            const otherV1Src = 'function other(obj)\nend\n'
            const otherUri = h.addFile(
                'file:///repo/@AtPriv/other.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('other', [0, 9, 0, 14], [0, 0, 1, 3], { inputArgs: ['obj'] })
                        ]
                    }
                }),
                otherV1Src,
                { open: true, version: 1 }
            )

            const otherV2Src = [
                'function other(obj)',
                '    obj.privInst();',
                '    x = obj.PrivProp;',
                '    AtPriv.privStat();',
                'end'
            ].join('\n')
            const otherV2Doc = TextDocument.create(otherUri, 'matlab', 2, otherV2Src)
            h.openDocs.set(canonicalFileKey(otherUri), otherV2Doc)
            const v2Token = h.fileInfoIndex.markDocumentChanged(otherUri, 2)

            // Simulate flush committing v2 ONLY when ensureAllOpenDocumentsIndexed runs
            let flushedV2 = false
            ;(h.documentIndexer.ensureAllOpenDocumentsIndexed as sinon.SinonStub).callsFake(async () => {
                if (!flushedV2) {
                    flushedV2 = true
                    h.fileInfoIndex.commitCodeInfo(
                        otherUri,
                        makeCodeInfo({
                            hasClassInfo: true,
                            classDefFolder: clsFolderUri,
                            classReferences: [{ name: 'AtPriv', range: [3, 4, 3, 10] }],
                            globalScope: {
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                functionScopes: [
                                    makeFn('other', [0, 9, 0, 14], [0, 0, 4, 3], {
                                        inputArgs: ['obj'],
                                        variableDefinitions: [makeVar(2, 4, 'x')],
                                        variableReferences: [
                                            makeVar(1, 4, 'obj.privInst'),
                                            makeVar(2, 8, 'obj.PrivProp')
                                        ]
                                    })
                                ]
                            }
                        }),
                        v2Token,
                        otherV2Src
                    )
                }
                return true
            })

            // 1. Private instance method declaration site: flushes dirty @AtPriv/other.m and finds call!
            const instDecl = await h.query(clsUri, 5, 19, true)
            assert.strictEqual(instDecl.status, 'complete')
            assert.strictEqual(instDecl.symbolScope, 'class')
            assert.deepStrictEqual(instDecl.locations, [
                Location.create(clsUri, r([5, 17, 5, 25])),
                Location.create(otherUri, r([1, 8, 1, 16]))
            ])

            // 2. Private property declaration & usage sites both find the flushed v2 reference
            const propDecl = await h.query(clsUri, 2, 10, true)
            assert.strictEqual(propDecl.status, 'complete')
            assert.deepStrictEqual(propDecl.locations, [
                Location.create(clsUri, r([2, 8, 2, 16])),
                Location.create(otherUri, r([2, 12, 2, 20]))
            ])
            const propUsage = await h.query(otherUri, 2, 14, false)
            assert.strictEqual(propUsage.status, 'complete')
            assert.deepStrictEqual(propUsage.locations, [
                Location.create(otherUri, r([2, 12, 2, 20]))
            ])

            // 3. Private static method declaration & usage sites both find the flushed v2 call
            const statDecl = await h.query(clsUri, 9, 19, true)
            assert.strictEqual(statDecl.status, 'complete')
            assert.strictEqual(statDecl.symbolScope, 'class')
            assert.deepStrictEqual(statDecl.locations, [
                Location.create(clsUri, r([9, 17, 9, 25])),
                Location.create(otherUri, r([3, 11, 3, 19]))
            ])
            const statUsage = await h.query(otherUri, 3, 14, false)
            assert.strictEqual(statUsage.status, 'complete')
            assert.deepStrictEqual(statUsage.locations, [
                Location.create(otherUri, r([3, 11, 3, 19]))
            ])

            // 4. Now add a failed sibling `@AtPriv/broken.m` AND skipped sibling `@AtPriv/oversized.m`
            const brokenUri = toCanonicalFileUri('file:///repo/@AtPriv/broken.m')
            const oversizedUri = toCanonicalFileUri('file:///repo/@AtPriv/oversized.m')
            h.fileInfoIndex.markFileFailed(brokenUri, 'Syntax error')
            h.fileInfoIndex.markFileSkipped(oversizedUri, 'Exceeds maxFileSizeForAnalysis')

            // BOTH local_class (instance method & property) AND private_static_method MUST downgrade to partial!
            const instPartial = await h.query(clsUri, 5, 19, true)
            assert.strictEqual(instPartial.status, 'partial')
            assert.deepStrictEqual(instPartial.failedFiles, [brokenUri])
            assert.deepStrictEqual(instPartial.skippedFiles, [oversizedUri])
            assert.strictEqual(instPartial.locations.length, 2)

            const propPartial = await h.query(otherUri, 2, 14, true)
            assert.strictEqual(propPartial.status, 'partial')
            assert.deepStrictEqual(propPartial.failedFiles, [brokenUri])
            assert.deepStrictEqual(propPartial.skippedFiles, [oversizedUri])

            const statDeclPartial = await h.query(clsUri, 9, 19, true)
            assert.strictEqual(statDeclPartial.status, 'partial')
            assert.deepStrictEqual(statDeclPartial.failedFiles, [brokenUri])
            assert.deepStrictEqual(statDeclPartial.skippedFiles, [oversizedUri])
            assert.strictEqual(statDeclPartial.locations.length, 2)

            const statUsagePartial = await h.query(otherUri, 3, 14, true)
            assert.strictEqual(statUsagePartial.status, 'partial')
            assert.deepStrictEqual(statUsagePartial.failedFiles, [brokenUri])
            assert.deepStrictEqual(statUsagePartial.skippedFiles, [oversizedUri])
            assert.strictEqual(statUsagePartial.locations.length, 2)
        })

        it('handles protected, ?Friend access-list, and GetAccess=private/SetAccess=public members accurately (#3)', async () => {
            const h = createHarness()

            const baseSrc = [
                'classdef Base',
                '    properties (Access = protected)',
                '        ProtProp = 1',
                '    end',
                '    properties (GetAccess = private, SetAccess = public)',
                '        WriteOnlyPubProp = 2',
                '    end',
                '    methods (Static, Access = protected)',
                '        function protStatic()',
                '        end',
                '    end',
                '    methods (Static, Access = ?FriendCls)',
                '        function friendStatic()',
                '        end',
                '    end',
                '    methods (Access = protected)',
                '        function protInst(obj)',
                '            obj.ProtProp = obj.WriteOnlyPubProp;',
                '        end',
                '    end',
                'end'
            ].join('\n')

            const baseUri = h.addFile(
                'file:///repo/Base.m',
                makeCodeInfo({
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
                            range: [0, 0, 20, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [
                                { name: 'properties (Access = protected)', range: [1, 4, 3, 7] },
                                { name: 'properties (GetAccess = private, SetAccess = public)', range: [4, 4, 6, 7] }
                            ],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods (Static, Access = protected)', range: [7, 4, 10, 7] },
                                { name: 'methods (Static, Access = ?FriendCls)', range: [11, 4, 14, 7] },
                                { name: 'methods (Access = protected)', range: [15, 4, 19, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [
                                // Reproduces live R2026b `isPublic = 0` for GetAccess = private, SetAccess = public
                                // AND conservative `isPublic = false` for protected properties
                                { name: 'ProtProp', range: [2, 8, 2, 16], isPublic: false },
                                { name: 'WriteOnlyPubProp', range: [5, 8, 5, 24], isPublic: false }
                            ],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('protStatic', [8, 17, 8, 27], [8, 8, 9, 11], { isStaticMethod: true, isPublic: false }),
                                makeFn('friendStatic', [12, 17, 12, 29], [12, 8, 13, 11], { isStaticMethod: true, isPublic: false }),
                                makeFn('protInst', [16, 17, 16, 25], [16, 8, 18, 11], {
                                    isPublic: false,
                                    inputArgs: ['obj'],
                                    variableReferences: [
                                        makeVar(17, 12, 'obj.ProtProp'),
                                        makeVar(17, 27, 'obj.WriteOnlyPubProp')
                                    ]
                                })
                            ]
                        }
                    }
                }),
                baseSrc
            )

            const derivedSrc = [
                'classdef Derived < Base',
                '    methods',
                '        function run(obj)',
                '            Base.protStatic();',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const derivedUri = h.addFile(
                'file:///repo/Derived.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [
                        { name: 'Derived', range: [0, 9, 0, 16] },
                        { name: 'Base', range: [0, 19, 0, 23] }
                    ],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'Derived', range: [0, 9, 0, 16] },
                            range: [0, 0, 6, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'Base', range: [0, 19, 0, 23] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('run', [2, 17, 2, 20], [2, 8, 4, 11], {
                                    inputArgs: ['obj'],
                                    functionOrUnboundReferences: [makeRef(3, 12, 'Base.protStatic')]
                                })
                            ]
                        }
                    }
                }),
                derivedSrc
            )

            const friendSrc = [
                'classdef FriendCls',
                '    methods',
                '        function callFriend(obj)',
                '            Base.friendStatic();',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const friendUri = h.addFile(
                'file:///repo/FriendCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [{ name: 'FriendCls', range: [0, 9, 0, 18] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'FriendCls', range: [0, 9, 0, 18] },
                            range: [0, 0, 6, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('callFriend', [2, 17, 2, 27], [2, 8, 4, 11], {
                                    inputArgs: ['obj'],
                                    functionOrUnboundReferences: [makeRef(3, 12, 'Base.friendStatic')]
                                })
                            ]
                        }
                    }
                }),
                friendSrc
            )

            h.resolveMap.set('Base', resolved(baseUri))
            h.resolveMap.set('Base.protStatic', resolved(baseUri))
            h.resolveMap.set('Base.friendStatic', resolved(baseUri))

            // 1. Protected static method scans workspace and finds subclass caller (decl + usage)
            const protStaticExpected = [
                Location.create(baseUri, r([8, 17, 8, 27])),
                Location.create(derivedUri, r([3, 17, 3, 27]))
            ]
            const protStatFromDecl = await h.query(baseUri, 8, 20, true)
            assert.strictEqual(protStatFromDecl.status, 'complete')
            assert.strictEqual(protStatFromDecl.symbolScope, 'workspace')
            assert.deepStrictEqual(protStatFromDecl.locations, protStaticExpected)

            const protStatFromUsage = await h.query(derivedUri, 3, 20, true)
            assert.strictEqual(protStatFromUsage.status, 'complete')
            assert.strictEqual(protStatFromUsage.symbolScope, 'workspace')
            assert.deepStrictEqual(protStatFromUsage.locations, protStaticExpected)

            // 2. Access-list (?FriendCls) static method scans workspace and finds friend caller (decl + usage)
            const friendStaticExpected = [
                Location.create(baseUri, r([12, 17, 12, 29])),
                Location.create(friendUri, r([3, 17, 3, 29]))
            ]
            const friendFromDecl = await h.query(baseUri, 12, 20, true)
            assert.strictEqual(friendFromDecl.status, 'complete')
            assert.strictEqual(friendFromDecl.symbolScope, 'workspace')
            assert.deepStrictEqual(friendFromDecl.locations, friendStaticExpected)

            const friendFromUsage = await h.query(friendUri, 3, 20, true)
            assert.strictEqual(friendFromUsage.status, 'complete')
            assert.strictEqual(friendFromUsage.symbolScope, 'workspace')
            assert.deepStrictEqual(friendFromUsage.locations, friendStaticExpected)

            // 3. Protected instance method, protected property, AND GetAccess=private/SetAccess=public property -> unsupported!
            assert.strictEqual((await h.query(baseUri, 16, 20, true)).status, 'unsupported')
            assert.strictEqual((await h.query(baseUri, 2, 10, true)).status, 'unsupported')
            assert.strictEqual((await h.query(baseUri, 17, 18, true)).status, 'unsupported')
            assert.strictEqual((await h.query(baseUri, 5, 12, true)).status, 'unsupported')
            assert.strictEqual((await h.query(baseUri, 17, 35, true)).status, 'unsupported')
        })

        it('scans newly opened undiscovered workspace callers via real WorkspaceIndexer.isUriEligibleForWorkspace while respecting ignore rules and workspace bounds (#4)', async () => {
            const h = createHarness()

            // Wire a real WorkspaceIndexer with workspace folder `file:///repo` and `ignoredPaths: ['ignored_dir/**']`
            const realWsConfig: Settings = {
                installPath: '',
                matlabConnectionTiming: ConnectionTiming.Never,
                indexWorkspace: true,
                ignoredPaths: ['ignored_dir/**'],
                ignoredPathsBaseUri: toCanonicalFileUri('file:///repo'),
                telemetry: false,
                maxFileSizeForAnalysis: 0,
                signIn: false,
                prewarmGraphics: false,
                defaultEditor: false
            }
            ;(ConfigurationManager.getConfiguration as sinon.SinonStub).resolves(realWsConfig)
            sinon.stub(ClientCapabilitiesManager, 'hasWorkspaceFolders').returns(true)

            const mockConn = getMockConnection() as any
            mockConn.workspace = {
                getWorkspaceFolders: sinon.stub().resolves([
                    { uri: toCanonicalFileUri('file:///repo'), name: 'repo' }
                ]),
                onDidChangeWorkspaceFolders: sinon.stub()
            }
            ClientConnection._setConnection(mockConn)

            const fooUri = h.addFile(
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
                'function foo()\nend\n',
                { open: true, eligible: false }
            )

            const stubIndexer = {
                indexFolders: sinon.stub().resolves({
                    status: 'complete',
                    indexedFiles: [fooUri],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveredFileKeys: new Set([canonicalFileKey(fooUri)]),
                    discoveryErrors: []
                }),
                indexFile: sinon.stub().resolves()
            } as unknown as Indexer

            const realWorkspaceIndexer = new WorkspaceIndexer(stubIndexer, h.fileInfoIndex)
            realWorkspaceIndexer.setupCallbacks()
            const initialWsState = await realWorkspaceIndexer.ensureWorkspaceIndexed()
            assert.strictEqual(initialWsState.state, 'complete')
            assert.deepStrictEqual(Array.from(initialWsState.eligibleFileKeys), [canonicalFileKey(fooUri)])

            h.deps = {
                ...h.deps,
                workspaceIndexer: realWorkspaceIndexer
            }

            // Open 3 NEW buffers NOT in `initialWsState.eligibleFileKeys`:
            // 1. Inside workspace, NOT ignored -> MUST be scanned!
            const newCallerUri = h.addFile(
                'file:///repo/newCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'foo')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'foo();\n',
                { open: true, eligible: false }
            )
            // 2. Inside workspace, IGNORED -> MUST NOT be scanned!
            h.addFile(
                'file:///repo/ignored_dir/skipCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'foo')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'foo();\n',
                { open: true, eligible: false }
            )
            // 3. Outside workspace -> MUST NOT be scanned!
            h.addFile(
                'file:///outside/extCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'foo')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'foo();\n',
                { open: true, eligible: false }
            )

            h.resolveMap.set('foo', resolved(fooUri))

            const expected = [
                Location.create(fooUri, r([0, 9, 0, 12])),
                Location.create(newCallerUri, r([0, 0, 0, 3]))
            ]

            // Declaration site AND usage site BOTH include newCaller.m and exclude ignored/outside files
            const fromDecl = await h.query(fooUri, 0, 10, true)
            assert.strictEqual(fromDecl.status, 'complete')
            assert.deepStrictEqual(fromDecl.locations, expected)

            const fromUsage = await h.query(newCallerUri, 0, 1, true)
            assert.strictEqual(fromUsage.status, 'complete')
            assert.deepStrictEqual(fromUsage.locations, expected)

            // 4. Open a newly opened eligible file with parse error -> downgrades to partial!
            const brokenNewUri = toCanonicalFileUri('file:///repo/brokenNew.m')
            const brokenDoc = TextDocument.create(brokenNewUri, 'matlab', 1, 'function broken(\n')
            h.openDocs.set(canonicalFileKey(brokenNewUri), brokenDoc)
            const brokenTok = h.fileInfoIndex.markDocumentOpen(brokenNewUri, 1)
            h.fileInfoIndex.markFileFailed(brokenNewUri, 'Syntax error', brokenTok)

            const withBrokenNew = await h.query(fooUri, 0, 10, true)
            assert.strictEqual(withBrokenNew.status, 'partial')
            assert.deepStrictEqual(withBrokenNew.failedFiles, [brokenNewUri])
            assert.deepStrictEqual(withBrokenNew.locations, expected)
        })

        it('handles clear -regexp import and clear import inside functions conservatively as partial (never clearing earlier imports or ambiguity)', async () => {
            const h = createHarness()

            const pkgFnUri = h.addFile(
                'file:///repo/+pkg/fn.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('fn', [0, 9, 0, 11], [0, 0, 1, 3])]
                    }
                }),
                'function fn()\nend\n'
            )

            const topFnUri = h.addFile(
                'file:///repo/topFn.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('topFn', [0, 9, 0, 14], [0, 0, 1, 3])]
                    }
                }),
                'function topFn()\nend\n'
            )

            // `clear -regexp import` must NOT silently wipe imports as complete
            const regexpSrc = [
                'function regexpCaller()',
                '    import pkg.fn',
                '    clear -regexp import',
                '    fn();',
                'end'
            ].join('\n')
            const regexpUri = h.addFile(
                'file:///repo/regexpCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('regexpCaller', [0, 9, 0, 21], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'clear'),
                                makeRef(3, 4, 'fn')
                            ]
                        })]
                    }
                }),
                regexpSrc
            )

            // `clear import` inside a function is invalid/unsupported in MATLAB and MUST NOT erase conditional ambiguity
            const resetSrc = [
                'function resetCaller(flag)',
                '    if flag',
                '        import pkg.topFn',
                '    end',
                '    clear import',
                '    topFn();',
                'end'
            ].join('\n')
            const resetUri = h.addFile(
                'file:///repo/resetCaller.m',
                makeCodeInfo({
                    conditionalBlocks: [{
                        range: [1, 4, 3, 7],
                        startKeywordRange: [1, 4, 1, 6],
                        endKeywordRange: [3, 4, 3, 7],
                        middleKeywordRanges: []
                    }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('resetCaller', [0, 9, 0, 20], [0, 0, 6, 3], {
                            inputArgs: ['flag'],
                            functionOrUnboundReferences: [
                                makeRef(2, 8, 'import'),
                                makeRef(4, 4, 'clear'),
                                makeRef(5, 4, 'topFn')
                            ]
                        })]
                    }
                }),
                resetSrc
            )

            h.resolveMap.set('pkg.fn', resolved(pkgFnUri))
            h.resolveMap.set('topFn', resolved(topFnUri))

            // 1. `clear -regexp import` downgrades pkg.fn search to partial (never silently drops fn() as complete)
            const pkgRes = await h.query(pkgFnUri, 0, 10, true)
            assert.strictEqual(pkgRes.status, 'partial')
            assert.ok((pkgRes.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(regexpUri) &&
                u.range.start.line === 3 && u.range.start.character === 4
            ))

            // 2. `clear import` inside function keeps topFn search `partial` (never erases conditional ambiguity!)
            const topFromDecl = await h.query(topFnUri, 0, 10, true)
            assert.strictEqual(topFromDecl.status, 'partial')
            assert.ok((topFromDecl.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(resetUri) &&
                u.range.start.line === 5 && u.range.start.character === 4
            ))
        })

        it('never falls back from a failed exact import to an unrelated on-path symbol (#6)', async () => {
            const h = createHarness()

            const fooUri = h.addFile(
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

            const badImpSrc = [
                'function badImpCaller()',
                '    import missing.foo',
                '    foo();',
                'end'
            ].join('\n')
            const badImpUri = h.addFile(
                'file:///repo/badImpCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('badImpCaller', [0, 9, 0, 21], [0, 0, 3, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'foo')
                            ]
                        })]
                    }
                }),
                badImpSrc
            )

            // `foo` resolves on path, while `missing.foo` does NOT exist
            h.resolveMap.set('foo', resolved(fooUri))

            // 1. Usage-site query on `foo()` under failed `import missing.foo` -> unsupported (NOT foo.m!)
            const fromUsage = await h.query(badImpUri, 2, 5, true)
            assert.strictEqual(fromUsage.status, 'unsupported')

            // 2. Declaration-site query on unrelated `foo.m` -> complete, excludes shadowed badImpCaller.m!
            const fromDecl = await h.query(fooUri, 0, 10, true)
            assert.strictEqual(fromDecl.status, 'complete')
            assert.deepStrictEqual(fromDecl.locations, [
                Location.create(fooUri, r([0, 9, 0, 12]))
            ])
        })

        it('validates snapshot consistency on declaration-site private_static_method (retry-once & ContentModified, #7)', async () => {
            const h = createHarness()

            const pkgClsSrc = [
                'classdef SecretCls',
                '    methods (Static)',
                '        function run()',
                '            pkg.SecretCls.privHelper();',
                '        end',
                '    end',
                '    methods (Static, Access = private)',
                '        function privHelper()',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const pkgClsUri = h.addFile(
                'file:///repo/+pkg/SecretCls.m',
                makeCodeInfo({
                    package: 'pkg',
                    hasClassInfo: true,
                    classReferences: [{ name: 'SecretCls', range: [0, 9, 0, 18] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'SecretCls', range: [0, 9, 0, 18] },
                            range: [0, 0, 10, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods (Static)', range: [1, 4, 5, 7] },
                                { name: 'methods (Static, Access = private)', range: [6, 4, 9, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('run', [2, 17, 2, 20], [2, 8, 4, 11], {
                                    isStaticMethod: true,
                                    isPublic: true,
                                    functionOrUnboundReferences: [makeRef(3, 12, 'pkg.SecretCls.privHelper')]
                                }),
                                makeFn('privHelper', [7, 17, 7, 27], [7, 8, 8, 11], {
                                    isStaticMethod: true,
                                    isPublic: false
                                })
                            ]
                        }
                    }
                }),
                pkgClsSrc
            )

            // 1. Single mid-query path mutation during declaration-site private_static_method verification -> retries once and succeeds!
            let resolveCalls = 0
            h.customResolver = (expr) => {
                resolveCalls += 1
                if (resolveCalls === 1) {
                    h.pathEpoch += 1
                }
                if (expr === 'pkg.SecretCls') {
                    return resolved(pkgClsUri)
                }
                return { status: 'not_found' }
            }

            const retryRes = await h.query(pkgClsUri, 7, 20, true)
            assert.strictEqual(retryRes.status, 'complete')
            assert.strictEqual(retryRes.symbolScope, 'class')
            assert.strictEqual(resolveCalls, 2)
            assert.deepStrictEqual(retryRes.locations, [
                Location.create(pkgClsUri, r([3, 26, 3, 36])),
                Location.create(pkgClsUri, r([7, 17, 7, 27]))
            ])

            // 2. Repeated mid-query path mutation -> throws LSPErrorCodes.ContentModified!
            h.customResolver = (expr) => {
                h.pathEpoch += 1
                if (expr === 'pkg.SecretCls') {
                    return resolved(pkgClsUri)
                }
                return { status: 'not_found' }
            }

            await assert.rejects(
                async () => await h.query(pkgClsUri, 7, 20, true),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
        })

        it('throws InternalError in @Class fallback when resolved classdef file failed or was skipped (#8)', async () => {
            const h = createHarness()

            const callerUri = h.addFile(
                'file:///repo/callAtBroken.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'AtBroken.helper')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'AtBroken.helper();\n'
            )

            const brokenClassUri = toCanonicalFileUri('file:///repo/@AtBroken/AtBroken.m')
            h.fileInfoIndex.markFileFailed(brokenClassUri, 'Syntax error in @AtBroken')
            // `AtBroken.helper` -> not_found; fallback `AtBroken` -> resolved(brokenClassUri)
            h.resolveMap.set('AtBroken', resolved(brokenClassUri))

            await assert.rejects(
                async () => await h.query(callerUri, 0, 11, true),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )

            // Also verify skippedSizeLimit throws InternalError
            h.fileInfoIndex.markFileSkipped(brokenClassUri, 'Exceeds maxFileSizeForAnalysis')
            await assert.rejects(
                async () => await h.query(callerUri, 0, 11, true),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )
        })

        it('links @Class prototypes and implementations for rename across Windows URI spellings', async () => {
            const h = createHarness()

            const clsFolderUri = toCanonicalFileUri('file:///C:/repo/@RenCls')
            const clsSrc = [
                'classdef RenCls',
                '    methods (Access = private)',
                '        y = myMethod(obj, x)',
                '    end',
                'end'
            ].join('\n')
            const clsUri = h.addFile(
                'file:///C:/repo/@RenCls/RenCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    classReferences: [{ name: 'RenCls', range: [0, 9, 0, 15] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'RenCls', range: [0, 9, 0, 15] },
                            range: [0, 0, 4, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Access = private)', range: [1, 4, 3, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('myMethod', [2, 12, 2, 20], [2, 8, 2, 28], { isPrototype: true, isPublic: false })
                            ]
                        }
                    }
                }),
                clsSrc
            )

            const methodSrc = [
                'function y = myMethod(obj, x)',
                '    y = obj.myMethod(x);',
                'end'
            ].join('\n')
            const methodUri = h.addFile(
                'file:///C:/repo/@RenCls/myMethod.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('myMethod', [0, 13, 0, 21], [0, 0, 2, 3], {
                                isPublic: false,
                                inputArgs: ['obj', 'x'],
                                outputArgs: ['y'],
                                variableReferences: [makeVar(1, 8, 'obj.myMethod')]
                            })
                        ]
                    }
                }),
                methodSrc
            )

            const mockLifecycle = {
                getMatlabConnection: sinon.stub().resolves({} as MatlabConnection)
            } as unknown as MatlabLifecycleManager
            const renameProvider = new RenameSymbolProvider(mockLifecycle, h.documentIndexer, h.fileInfoIndex, {
                indexer: h.indexer,
                workspaceIndexer: h.workspaceIndexer,
                pathSynchronizer: h.pathSynchronizer,
                pathResolver: h.pathResolver,
                packagedCode: { findMentions: async () => new PackagedCodeMentions(new FileInfoIndex(), new Set(), [], []) },
                renameEnvProvider: {
                    getEnvironmentInfo: async () => ({
                        namelengthmax: 63,
                        keywords: new Set<string>(),
                        matlabRelease: 'R2026b'
                    }),
                    probeSymbolCollisions: async () => []
                }
            })

            // Use alternate Windows URI casing (`file:///C:/...` vs canonical `file:///c%3A/...`) to verify #13
            const altClsUri = 'file:///C:/repo/@RenCls/RenCls.m'
            const altMethodUri = 'file:///C:/repo/@RenCls/myMethod.m'

            // Create a documentManager whose `.get()` does exact-key matching only (like real TextDocuments)
            const exactDocs = new Map<string, TextDocument>([
                [clsUri, h.openDocs.get(canonicalFileKey(clsUri))!],
                [methodUri, h.openDocs.get(canonicalFileKey(methodUri))!]
            ])
            const strictDocManager = {
                get: (u: string) => exactDocs.get(u),
                all: () => Array.from(exactDocs.values())
            } as unknown as TextDocuments<TextDocument>

            // 1. prepareRename on prototype using alternate Windows URI casing (#11 + #13)
            const prep = await renameProvider.prepareRename(
                { textDocument: { uri: altClsUri }, position: Position.create(2, 14) },
                strictDocManager
            )
            assert.deepStrictEqual(prep, {
                range: r([2, 12, 2, 20]),
                placeholder: 'myMethod'
            })

            for (const [uri, pos] of [[altClsUri, Position.create(2, 14)], [altMethodUri, Position.create(0, 15)]] as const) {
                const refs = findLocalReferences(toCanonicalFileUri(uri), pos, h.fileInfoIndex, strictDocManager, RequestType.RenameSymbol)
                assert.strictEqual(refs.length, 3)
                assert.deepStrictEqual(refs.filter(loc => loc.uri === clsUri).map(loc => loc.range), [r([2, 12, 2, 20])])
                assert.deepStrictEqual(refs.filter(loc => loc.uri === methodUri).map(loc => loc.range.start.line).sort(), [0, 1])
            }
        })

        it('includes legal @Class/private helpers, excludes unrelated @Class/nested descendants, and flags dynamic private-helper accesses', async () => {
            const h = createHarness()

            const clsFolderUri = toCanonicalFileUri('file:///repo/@AtC')
            const clsSrc = [
                'classdef AtC',
                '    properties (Access = private)',
                '        PrivProp = 10',
                '        UnusedPrivProp = 20',
                '    end',
                '    methods (Static, Access = private)',
                '        function y = privStatic()',
                '            y = 100;',
                '        end',
                '    end',
                '    methods (Access = private)',
                '        function y = privInst(obj)',
                '            y = 200;',
                '        end',
                '    end',
                'end'
            ].join('\n')

            const clsUri = h.addFile(
                'file:///repo/@AtC/AtC.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    classReferences: [{ name: 'AtC', range: [0, 9, 0, 12] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'AtC', range: [0, 9, 0, 12] },
                            range: [0, 0, 15, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [
                                { name: 'properties (Access = private)', range: [1, 4, 4, 7] }
                            ],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods (Static, Access = private)', range: [5, 4, 9, 7] },
                                { name: 'methods (Access = private)', range: [10, 4, 14, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [
                                { name: 'PrivProp', range: [2, 8, 2, 16], isPublic: false },
                                { name: 'UnusedPrivProp', range: [3, 8, 3, 22], isPublic: false }
                            ],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('privStatic', [6, 21, 6, 31], [6, 8, 8, 11], { isStaticMethod: true, isPublic: false }),
                                makeFn('privInst', [11, 21, 11, 29], [11, 8, 13, 11], { isPublic: false, inputArgs: ['obj'] })
                            ]
                        }
                    }
                }),
                clsSrc
            )

            // `@AtC/private/privHelper.m` (live R2026b emits hasClassInfo=false, classDefFolder=undefined!)
            const privHelperSrc = [
                'function out = privHelper(obj)',
                '    a = AtC.privStatic();',
                '    b = obj.privInst();',
                '    c = obj.PrivProp;',
                '    out = a + b + c;',
                'end'
            ].join('\n')
            const privHelperUri = h.addFile(
                'file:///repo/@AtC/private/privHelper.m',
                makeCodeInfo({
                    hasClassInfo: false,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('privHelper', [0, 15, 0, 25], [0, 0, 5, 3], {
                                inputArgs: ['obj'],
                                outputArgs: ['out'],
                                variableDefinitions: [makeVar(1, 4, 'a'), makeVar(2, 4, 'b'), makeVar(3, 4, 'c'), makeVar(4, 4, 'out')],
                                variableReferences: [
                                    makeVar(2, 8, 'obj.privInst'),
                                    makeVar(3, 8, 'obj.PrivProp')
                                ],
                                functionOrUnboundReferences: [makeRef(1, 8, 'AtC.privStatic')]
                            })
                        ]
                    }
                }),
                privHelperSrc
            )

            // Unrelated nested descendants under `@AtC/nested/` MUST NOT be scanned OR taint class status!
            h.addFile(
                'file:///repo/@AtC/nested/unrelated.m',
                makeCodeInfo({
                    hasClassInfo: false,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'AtC.privStatic')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'AtC.privStatic();\n'
            )
            h.fileInfoIndex.markFileFailed(toCanonicalFileUri('file:///repo/@AtC/nested/brokenNested.m'), 'Syntax error')

            h.resolveMap.set('AtC', resolved(clsUri))
            h.resolveMap.set('AtC.privStatic', resolved(clsUri))

            // 1. private_static_method scans `@AtC/private/privHelper.m` (both decl and usage sites!)
            //    and ignores `@AtC/nested/unrelated.m` + `@AtC/nested/brokenNested.m`!
            const expectedPrivStat = [
                Location.create(clsUri, r([6, 21, 6, 31])),
                Location.create(privHelperUri, r([1, 12, 1, 22]))
            ]
            const statFromDecl = await h.query(clsUri, 6, 24, true)
            assert.strictEqual(statFromDecl.status, 'complete')
            assert.strictEqual(statFromDecl.symbolScope, 'class')
            assert.deepStrictEqual(statFromDecl.locations, expectedPrivStat)

            const statFromUsage = await h.query(privHelperUri, 1, 15, true)
            assert.strictEqual(statFromUsage.status, 'complete')
            assert.strictEqual(statFromUsage.symbolScope, 'class')
            assert.deepStrictEqual(statFromUsage.locations, expectedPrivStat)

            // 2. private instance method & private property downgrade to `partial` when `@AtC/private/privHelper.m` accesses them
            const instRes = await h.query(clsUri, 11, 24, true)
            assert.strictEqual(instRes.status, 'partial')
            assert.strictEqual(instRes.symbolScope, 'class')
            assert.strictEqual(instRes.unresolvedCandidates?.length, 1)
            assert.strictEqual(canonicalFileKey(instRes.unresolvedCandidates![0].uri), canonicalFileKey(privHelperUri))
            assert.deepStrictEqual(instRes.unresolvedCandidates![0].range, r([2, 12, 2, 20]))

            const propRes = await h.query(clsUri, 2, 10, true)
            assert.strictEqual(propRes.status, 'partial')
            assert.strictEqual(propRes.symbolScope, 'class')
            assert.strictEqual(propRes.unresolvedCandidates?.length, 1)
            assert.strictEqual(canonicalFileKey(propRes.unresolvedCandidates![0].uri), canonicalFileKey(privHelperUri))
            assert.deepStrictEqual(propRes.unresolvedCandidates![0].range, r([3, 12, 3, 20]))

            // 3. UnusedPrivProp (not referenced in privHelper.m, unaffected by @AtC/nested/brokenNested.m) stays complete
            const unusedPropRes = await h.query(clsUri, 3, 12, true)
            assert.strictEqual(unusedPropRes.status, 'complete')
            assert.deepStrictEqual(unusedPropRes.locations, [Location.create(clsUri, r([3, 8, 3, 22]))])

            // 4. Failed/skipped file directly inside `@AtC/private/` downgrades BOTH private_static_method and local_class
            const brokenHelperUri = toCanonicalFileUri('file:///repo/@AtC/private/brokenHelper.m')
            const hugeHelperUri = toCanonicalFileUri('file:///repo/@AtC/private/hugeHelper.m')
            h.fileInfoIndex.markFileFailed(brokenHelperUri, 'Syntax error')
            h.fileInfoIndex.markFileSkipped(hugeHelperUri, 'Too large')

            const statWithBrokenPriv = await h.query(clsUri, 6, 24, true)
            assert.strictEqual(statWithBrokenPriv.status, 'partial')
            assert.deepStrictEqual(statWithBrokenPriv.failedFiles, [brokenHelperUri])
            assert.deepStrictEqual(statWithBrokenPriv.skippedFiles, [hugeHelperUri])

            const unusedWithBrokenPriv = await h.query(clsUri, 3, 12, true)
            assert.strictEqual(unusedWithBrokenPriv.status, 'partial')
            assert.deepStrictEqual(unusedWithBrokenPriv.failedFiles, [brokenHelperUri])
            assert.deepStrictEqual(unusedWithBrokenPriv.skippedFiles, [hugeHelperUri])
        })

        it('propagates class-folder discovery errors to partial and fatal sibling indexing errors to InternalError', async () => {
            const h = createHarness()

            sinon.stub(ClientCapabilitiesManager, 'hasWorkspaceFolders').returns(true)
            const mockConn = getMockConnection() as any
            mockConn.workspace = {
                getWorkspaceFolders: sinon.stub().resolves([
                    { uri: toCanonicalFileUri('file:///repo'), name: 'repo' }
                ]),
                onDidChangeWorkspaceFolders: sinon.stub()
            }
            ClientConnection._setConnection(mockConn)

            const clsFolderUri = toCanonicalFileUri('file:///repo/@ErrCls')
            const clsSrc = [
                'classdef ErrCls',
                '    properties (Access = private)',
                '        P = 1',
                '    end',
                '    methods (Static, Access = private)',
                '        function s()',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const clsUri = h.addFile(
                'file:///repo/@ErrCls/ErrCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    classReferences: [{ name: 'ErrCls', range: [0, 9, 0, 15] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'ErrCls', range: [0, 9, 0, 15] },
                            range: [0, 0, 8, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [{ name: 'properties (Access = private)', range: [1, 4, 3, 7] }],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static, Access = private)', range: [4, 4, 7, 7] }],
                            eventsBlocks: [],
                            properties: [{ name: 'P', range: [2, 8, 2, 9], isPublic: false }],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('s', [5, 17, 5, 18], [5, 8, 6, 11], { isStaticMethod: true, isPublic: false })
                            ]
                        }
                    }
                }),
                clsSrc
            )

            // 1. Discovery error (EACCES reading @ErrCls/sub) -> MUST downgrade BOTH local_class and private_static_method to partial!
            const indexFoldersStub = sinon.stub().resolves({
                status: 'partial',
                indexedFiles: [clsUri],
                failedFiles: [],
                skippedFiles: [],
                discoveredFileKeys: new Set([canonicalFileKey(clsUri)]),
                discoveryErrors: ['Failed to read directory /repo/@ErrCls/sub: EACCES']
            })
            const realWs = new WorkspaceIndexer({ indexFolders: indexFoldersStub } as unknown as Indexer, h.fileInfoIndex)
            realWs.setupCallbacks()
            await realWs.indexClassFolderSiblings(clsFolderUri)
            h.deps = { ...h.deps, workspaceIndexer: realWs }

            const propDiscoveryPartial = await h.query(clsUri, 2, 8, true)
            assert.strictEqual(propDiscoveryPartial.status, 'partial')
            assert.ok(propDiscoveryPartial.reason?.includes('EACCES'))

            const statDiscoveryPartial = await h.query(clsUri, 5, 17, true)
            assert.strictEqual(statDiscoveryPartial.status, 'partial')
            assert.ok(statDiscoveryPartial.reason?.includes('EACCES'))

            // 2. Fatal sibling indexing failure -> MUST throw InternalError for BOTH local_class and private_static_method!
            indexFoldersStub.resolves({
                status: 'failed',
                indexedFiles: [],
                failedFiles: [],
                skippedFiles: [],
                discoveredFileKeys: new Set(),
                discoveryErrors: [],
                fatalError: 'MATLAB MVM is not ready.'
            })
            await realWs.indexClassFolderSiblings(clsFolderUri)

            await assert.rejects(
                async () => await h.query(clsUri, 2, 8, true),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )
            await assert.rejects(
                async () => await h.query(clsUri, 5, 17, true),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError
            )
        })

        it('handles quoted command clear, empty access lists {}, and bare transpose chaining end-to-end', async () => {
            const h = createHarness()

            // A. Quoted command-form clear (`clear 'import'` vs `clear -regexp 'import'`)
            const pkgFnUri = h.addFile(
                'file:///repo/+pkg/fn.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('fn', [0, 9, 0, 11], [0, 0, 1, 3])]
                    }
                }),
                'function fn()\nend\n'
            )
            const topFnUri = h.addFile(
                'file:///repo/fn.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('fn', [0, 9, 0, 11], [0, 0, 1, 3])]
                    }
                }),
                'function fn()\nend\n'
            )
            const quotedResetSrc = [
                'function quotedReset()',
                '    import pkg.fn',
                '    clear \'import\'',
                '    fn();',
                'end'
            ].join('\n')
            const quotedResetUri = h.addFile(
                'file:///repo/quotedReset.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('quotedReset', [0, 9, 0, 20], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'clear'),
                                makeRef(3, 4, 'fn')
                            ]
                        })]
                    }
                }),
                quotedResetSrc
            )

            h.resolveMap.set('pkg.fn', resolved(pkgFnUri))
            h.resolveMap.set('fn', resolved(topFnUri))

            // `clear 'import'` inside a function is ambiguous -> downgrades BOTH pkg.fn and top-level fn.m to partial!
            const pkgRes1 = await h.query(pkgFnUri, 0, 10, true)
            assert.strictEqual(pkgRes1.status, 'partial')
            assert.ok((pkgRes1.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(quotedResetUri)
            ))

            const topFromDecl = await h.query(topFnUri, 0, 10, true)
            assert.strictEqual(topFromDecl.status, 'partial')
            assert.ok((topFromDecl.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(quotedResetUri)
            ))

            // Add `clear -regexp 'import'` caller -> downgrades pkg.fn search to partial!
            const quotedRegexpSrc = [
                'function quotedRegexp()',
                '    import pkg.fn',
                '    clear -regexp \'import\'',
                '    fn();',
                'end'
            ].join('\n')
            const quotedRegexpUri = h.addFile(
                'file:///repo/quotedRegexp.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('quotedRegexp', [0, 9, 0, 21], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'clear'),
                                makeRef(3, 4, 'fn')
                            ]
                        })]
                    }
                }),
                quotedRegexpSrc
            )
            const pkgRes2 = await h.query(pkgFnUri, 0, 10, true)
            assert.strictEqual(pkgRes2.status, 'partial')
            assert.ok((pkgRes2.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(quotedRegexpUri) &&
                u.range.start.line === 3 && u.range.start.character === 4
            ))

            // B. Empty access lists `{}` (reproducing live R2026b `isPublic = true` on all 5 members!)
            const empSrc = [
                'classdef EmptyAcc',
                '    properties (Access = {})',
                '        EmpProp = 1',
                '    end',
                '    properties (GetAccess = {}, SetAccess = {})',
                '        EmpGetSetProp = 2',
                '    end',
                '    properties (GetAccess = {}, SetAccess = public)',
                '        EmpGetPubSetProp = 3',
                '    end',
                '    methods (Static, Access = {})',
                '        function empStatic()',
                '        end',
                '    end',
                '    methods (Access = {})',
                '        function empInst(obj)',
                '            EmptyAcc.empStatic();',
                '            obj.EmpProp = obj.EmpGetSetProp;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const empUri = h.addFile(
                'file:///repo/EmptyAcc.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [
                        { name: 'EmptyAcc', range: [0, 9, 0, 17] },
                        { name: 'EmptyAcc', range: [16, 12, 16, 20] }
                    ],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'EmptyAcc', range: [0, 9, 0, 17] },
                            range: [0, 0, 20, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [
                                { name: 'properties (Access = {})', range: [1, 4, 3, 7] },
                                { name: 'properties (GetAccess = {}, SetAccess = {})', range: [4, 4, 6, 7] },
                                { name: 'properties (GetAccess = {}, SetAccess = public)', range: [7, 4, 9, 7] }
                            ],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods (Static, Access = {})', range: [10, 4, 13, 7] },
                                { name: 'methods (Access = {})', range: [14, 4, 19, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [
                                // Reproduces live R2026b computeCodeData.p emitting isPublic: true for Access = {}!
                                { name: 'EmpProp', range: [2, 8, 2, 15], isPublic: true },
                                { name: 'EmpGetSetProp', range: [5, 8, 5, 21], isPublic: true },
                                { name: 'EmpGetPubSetProp', range: [8, 8, 8, 24], isPublic: true }
                            ],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('empStatic', [11, 17, 11, 26], [11, 8, 12, 11], { isStaticMethod: true, isPublic: true }),
                                makeFn('empInst', [15, 17, 15, 24], [15, 8, 18, 11], {
                                    isPublic: true,
                                    inputArgs: ['obj'],
                                    variableReferences: [
                                        makeVar(17, 12, 'obj.EmpProp'),
                                        makeVar(17, 26, 'obj.EmpGetSetProp')
                                    ]
                                })
                            ]
                        }
                    }
                }),
                empSrc
            )

            const empStatRes = await h.query(empUri, 11, 20, true)
            assert.strictEqual(empStatRes.status, 'complete')
            assert.strictEqual(empStatRes.symbolScope, 'class')
            assert.deepStrictEqual(empStatRes.locations, [
                Location.create(empUri, r([11, 17, 11, 26])),
                Location.create(empUri, r([16, 21, 16, 30]))
            ])

            const empPropRes = await h.query(empUri, 2, 10, true)
            assert.strictEqual(empPropRes.status, 'complete')
            assert.strictEqual(empPropRes.symbolScope, 'class')
            assert.deepStrictEqual(empPropRes.locations, [
                Location.create(empUri, r([2, 8, 2, 15])),
                Location.create(empUri, r([17, 16, 17, 23]))
            ])

            const empBothPropRes = await h.query(empUri, 5, 10, true)
            assert.strictEqual(empBothPropRes.status, 'complete')
            assert.strictEqual(empBothPropRes.symbolScope, 'class')
            assert.strictEqual(empBothPropRes.locations.length, 2)

            const empInstRes = await h.query(empUri, 15, 20, true)
            assert.strictEqual(empInstRes.status, 'complete')
            assert.strictEqual(empInstRes.symbolScope, 'class')

            // GetAccess = {}, SetAccess = public -> MUST be unsupported!
            assert.strictEqual((await h.query(empUri, 8, 12, true)).status, 'unsupported')

            // C. Bare transpose chaining `TrCls.m'.sub` and `TrCls.m.'.sub` -> partial!
            //    Use a fresh harness so `clear 'import'` files from Section A (which now emit
            //    blanket `clear import` ambiguity under Wave 5 Pass 3) are tested independently.
            const hTr = createHarness()
            const trClsSrc = [
                'classdef TrCls',
                '    methods (Static)',
                '        function s = m()',
                '            s = struct();',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const trClsUri = hTr.addFile(
                'file:///repo/TrCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [{ name: 'TrCls', range: [0, 9, 0, 14] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'TrCls', range: [0, 9, 0, 14] },
                            range: [0, 0, 6, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 5, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('m', [2, 21, 2, 22], [2, 8, 4, 11], { isStaticMethod: true, isPublic: true })
                            ]
                        }
                    }
                }),
                trClsSrc
            )
            const trCallerSrc = [
                'a = TrCls.m\'.sub;',
                'b = TrCls.m.\'.sub;'
            ].join('\n')
            hTr.addFile(
                'file:///repo/trCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [
                            makeRef(0, 4, 'TrCls.m'),
                            makeRef(1, 4, 'TrCls.m')
                        ],
                        globals: [],
                        functionScopes: []
                    }
                }),
                trCallerSrc
            )
            hTr.resolveMap.set('TrCls', resolved(trClsUri))
            hTr.resolveMap.set('TrCls.m', resolved(trClsUri))

            const trRes = await hTr.query(trClsUri, 2, 21, true)
            assert.strictEqual(trRes.status, 'partial')
            assert.strictEqual(trRes.unresolvedCandidates?.length, 2)
        })

        it('awaits in-flight class indexing, detects closed @Class/private snapshot changes, clears deleted folder errors, and handles clear "import" & command-syntax args', async () => {
            const h = createHarness()

            sinon.stub(ClientCapabilitiesManager, 'hasWorkspaceFolders').returns(true)
            const mockConn = getMockConnection() as any
            mockConn.workspace = {
                getWorkspaceFolders: sinon.stub().resolves([
                    { uri: toCanonicalFileUri('file:///repo'), name: 'repo' }
                ]),
                onDidChangeWorkspaceFolders: sinon.stub()
            }
            ClientConnection._setConnection(mockConn)

            // 1. In-flight @Class sibling indexing MUST be awaited by declaration-site class queries
            const clsFolderUri = toCanonicalFileUri('file:///repo/@RaceCls')
            const clsSrc = [
                'classdef RaceCls',
                '    properties (Access = private)',
                '        PrivProp = 1',
                '    end',
                '    methods (Static, Access = private)',
                '        function privStat()',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const clsUri = h.addFile(
                'file:///repo/@RaceCls/RaceCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: clsFolderUri,
                    classReferences: [{ name: 'RaceCls', range: [0, 9, 0, 16] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'RaceCls', range: [0, 9, 0, 16] },
                            range: [0, 0, 8, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [{ name: 'properties (Access = private)', range: [1, 4, 3, 7] }],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static, Access = private)', range: [4, 4, 7, 7] }],
                            eventsBlocks: [],
                            properties: [{ name: 'PrivProp', range: [2, 8, 2, 16], isPublic: false }],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('privStat', [5, 17, 5, 25], [5, 8, 6, 11], { isStaticMethod: true, isPublic: false })
                            ]
                        }
                    }
                }),
                clsSrc
            )

            const helperUri = toCanonicalFileUri('file:///repo/@RaceCls/private/helper.m')
            const helperSrc = [
                'function helper(obj)',
                '    RaceCls.privStat();',
                '    x = obj.PrivProp;',
                'end'
            ].join('\n')

            let finishSiblingIndex!: () => void
            const siblingGate = new Promise<void>(resolve => {
                finishSiblingIndex = resolve
            })

            const indexFoldersStub = sinon.stub().callsFake(async () => {
                await siblingGate
                // Commit closed `@RaceCls/private/helper.m` right before sibling indexing completes
                const tok = h.fileInfoIndex.beginDiskIndex(helperUri)
                assert.ok(tok != null)
                h.fileInfoIndex.commitCodeInfo(
                    helperUri,
                    makeCodeInfo({
                        hasClassInfo: false,
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [
                                makeFn('helper', [0, 9, 0, 15], [0, 0, 3, 3], {
                                    inputArgs: ['obj'],
                                    variableDefinitions: [makeVar(2, 4, 'x')],
                                    variableReferences: [makeVar(2, 8, 'obj.PrivProp')],
                                    functionOrUnboundReferences: [makeRef(1, 4, 'RaceCls.privStat')]
                                })
                            ]
                        }
                    }),
                    tok,
                    helperSrc
                )
                return {
                    status: 'complete',
                    indexedFiles: [clsUri, helperUri],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveredFileKeys: new Set([canonicalFileKey(clsUri), canonicalFileKey(helperUri)]),
                    discoveryErrors: []
                }
            })

            const realWs = new WorkspaceIndexer({ indexFolders: indexFoldersStub } as unknown as Indexer, h.fileInfoIndex)
            realWs.setupCallbacks()
            h.deps = { ...h.deps, workspaceIndexer: realWs }
            h.resolveMap.set('RaceCls', resolved(clsUri))

            // Start sibling indexing (still in flight!), then immediately launch BOTH queries
            const siblingPromise = realWs.indexClassFolderSiblings(clsFolderUri)
            assert.strictEqual(realWs.getClassFolderErrorState(clsFolderUri).status, 'indexing')

            const statQueryPromise = h.query(clsUri, 5, 20, true)
            const propQueryPromise = h.query(clsUri, 2, 10, true)

            // Let sibling indexing finish and commit closed helper.m
            finishSiblingIndex()
            await siblingPromise

            const [statRes, propRes] = await Promise.all([statQueryPromise, propQueryPromise])
            // Queries MUST have awaited sibling indexing and observed the closed helper!
            assert.strictEqual(statRes.status, 'complete')
            assert.deepStrictEqual(statRes.locations, [
                Location.create(helperUri, r([1, 12, 1, 20])),
                Location.create(clsUri, r([5, 17, 5, 25]))
            ])
            assert.strictEqual(propRes.status, 'partial')
            assert.strictEqual(propRes.unresolvedCandidates?.length, 1)
            assert.strictEqual(canonicalFileKey(propRes.unresolvedCandidates![0].uri), canonicalFileKey(helperUri))

            // 2. Closed `@Class/private` file inserted mid-query WITHOUT advancing workspaceEpoch or openFileGenerations
            const lateHelperUri = toCanonicalFileUri('file:///repo/@RaceCls/private/lateHelper.m')
            const lateHelperSrc = 'function lateHelper()\n    RaceCls.privStat();\nend\n'
            let insertedLate = false
            h.customResolver = (expr) => {
                if (!insertedLate) {
                    insertedLate = true
                    const tok = h.fileInfoIndex.beginDiskIndex(lateHelperUri)
                    assert.ok(tok != null)
                    h.fileInfoIndex.commitCodeInfo(
                        lateHelperUri,
                        makeCodeInfo({
                            hasClassInfo: false,
                            globalScope: {
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                functionScopes: [
                                    makeFn('lateHelper', [0, 9, 0, 19], [0, 0, 2, 3], {
                                        functionOrUnboundReferences: [makeRef(1, 4, 'RaceCls.privStat')]
                                    })
                                ]
                            }
                        }),
                        tok,
                        lateHelperSrc
                    )
                }
                return expr === 'RaceCls' ? resolved(clsUri) : { status: 'not_found' }
            }

            const retryOnClosedInsert = await h.query(clsUri, 5, 20, true)
            assert.strictEqual(retryOnClosedInsert.status, 'complete')
            assert.deepStrictEqual(retryOnClosedInsert.locations, [
                Location.create(helperUri, r([1, 12, 1, 20])),
                Location.create(lateHelperUri, r([1, 12, 1, 20])),
                Location.create(clsUri, r([5, 17, 5, 25]))
            ])
            h.customResolver = undefined

            // 3. Deleted class folder clears stale per-folder error state
            const delFolderUri = toCanonicalFileUri('file:///repo/@DelCls')
            indexFoldersStub.callsFake(async () => ({
                status: 'failed',
                indexedFiles: [],
                failedFiles: [],
                skippedFiles: [],
                discoveredFileKeys: new Set(),
                discoveryErrors: [],
                fatalError: 'Disk read error in @DelCls'
            }))
            await realWs.indexClassFolderSiblings(delFolderUri)
            assert.strictEqual(realWs.getClassFolderErrorState(delFolderUri).status, 'failed')
            await realWs.handleDidChangeWatchedFiles({
                changes: [{ uri: delFolderUri, type: FileChangeType.Deleted }]
            })
            assert.notStrictEqual(realWs.getClassFolderErrorState(delFolderUri).error, 'Disk read error in @DelCls')

            // 4. Command `clear "import"` retains pkg.fn (verified R2026b), while functional `clear("import")` resets it,
            //    and command-syntax `CmdCls.m '.sub'` stays complete!
            const h2 = createHarness()
            const pkgFnUri = h2.addFile(
                'file:///repo/+pkg/fn.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('fn', [0, 9, 0, 11], [0, 0, 1, 3])]
                    }
                }),
                'function fn()\nend\n'
            )
            const topFnUri = h2.addFile(
                'file:///repo/fn.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('fn', [0, 9, 0, 11], [0, 0, 1, 3])]
                    }
                }),
                'function fn()\nend\n'
            )
            const doubleQuotedCmdUri = h2.addFile(
                'file:///repo/doubleQuotedCmd.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('doubleQuotedCmd', [0, 9, 0, 24], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'clear'),
                                makeRef(3, 4, 'fn')
                            ]
                        })]
                    }
                }),
                'function doubleQuotedCmd()\n    import pkg.fn\n    clear "import"\n    fn();\nend\n'
            )
            const doubleQuotedFnUri = h2.addFile(
                'file:///repo/doubleQuotedFn.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('doubleQuotedFn', [0, 9, 0, 23], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                makeRef(1, 4, 'import'),
                                makeRef(2, 4, 'clear'),
                                makeRef(3, 4, 'fn')
                            ]
                        })]
                    }
                }),
                'function doubleQuotedFn()\n    import pkg.fn\n    clear("import")\n    fn();\nend\n'
            )
            const h3 = createHarness()
            const cmdClsUri = h3.addFile(
                'file:///repo/CmdCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classReferences: [{ name: 'CmdCls', range: [0, 9, 0, 15] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'CmdCls', range: [0, 9, 0, 15] },
                            range: [0, 0, 5, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [makeFn('m', [2, 17, 2, 18], [2, 8, 3, 11], { isStaticMethod: true, isPublic: true })]
                        }
                    }
                }),
                'classdef CmdCls\n    methods (Static)\n        function m(arg)\n        end\n    end\nend\n'
            )
            const cmdCallUri = h3.addFile(
                'file:///repo/cmdCall.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'CmdCls.m')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'CmdCls.m \'.sub\';\n'
            )

            h2.resolveMap.set('pkg.fn', resolved(pkgFnUri))
            h2.resolveMap.set('fn', resolved(topFnUri))
            h3.resolveMap.set('CmdCls', resolved(cmdClsUri))
            h3.resolveMap.set('CmdCls.m', resolved(cmdClsUri))

            // `clear "import"` retains pkg.fn cleanly in doubleQuotedCmd.m, while functional `clear("import")` in
            // doubleQuotedFn.m marks that scope ambiguous -> pkg.fn matches doubleQuotedCmd.m + downgrades on doubleQuotedFn.m!
            const pkgFnRes = await h2.query(pkgFnUri, 0, 10, true)
            assert.strictEqual(pkgFnRes.status, 'partial')
            assert.ok(pkgFnRes.locations.some(loc =>
                canonicalFileKey(loc.uri) === canonicalFileKey(doubleQuotedCmdUri) &&
                loc.range.start.line === 3 && loc.range.start.character === 4
            ))
            assert.ok((pkgFnRes.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(doubleQuotedFnUri)
            ))

            // Functional `clear("import")` inside function is ambiguous -> top-level fn.m downgrades to partial
            const topFnRes = await h2.query(topFnUri, 0, 10, true)
            assert.strictEqual(topFnRes.status, 'partial')
            assert.ok((topFnRes.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(doubleQuotedFnUri)
            ))

            // Command-syntax `CmdCls.m '.sub'` stays `complete` (not mistaken for transpose!)
            const cmdClsRes = await h3.query(cmdClsUri, 2, 17, true)
            assert.strictEqual(cmdClsRes.status, 'complete')
            assert.deepStrictEqual(cmdClsRes.locations, [
                Location.create(cmdCallUri, r([0, 7, 0, 8])),
                Location.create(cmdClsUri, r([2, 17, 2, 18]))
            ])
        })
    })

    describe('Wave 3.1 Hardening Gate (Whole-Body Imports, Target Taxonomy, Persistent/Global/Script)', () => {
        it('resolves whole-script and whole-function calls preceding exact, wildcard, and literal functional import(...) while preserving script/caller/local isolation', async () => {
            const h = createHarness()

            const fnUri = h.addFile(
                'file:///repo/+pkg/alpha.m',
                makeCodeInfo({
                    package: 'pkg',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('alpha', [0, 9, 0, 14], [0, 0, 1, 3])]
                    }
                }),
                'function alpha()\nend\n'
            )

            // Script with call BEFORE wildcard import AND a trailing local function that MUST NOT inherit script imports!
            const scriptSrc = [
                'alpha(); % line 0: BEFORE import -> resolves under whole-script scope',
                'import(\'pkg.*\');',
                'function localHelper()',
                '    alpha(); % line 3: isolated from script import!',
                'end'
            ].join('\n')
            const scriptUri = h.addFile(
                'file:///repo/runScript.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [
                            makeRef(0, 0, 'alpha'),
                            makeRef(1, 0, 'import')
                        ],
                        globals: [],
                        functionScopes: [makeFn('localHelper', [2, 9, 2, 20], [2, 0, 4, 3], {
                            isPublic: false,
                            functionOrUnboundReferences: [makeRef(3, 4, 'alpha')]
                        })]
                    }
                }),
                scriptSrc
            )

            // Sibling script without import MUST NOT inherit imports from runScript.m
            const otherScriptUri = h.addFile(
                'file:///repo/otherScript.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'alpha')],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'alpha();\n'
            )

            // Function with literal functional import("pkg.alpha") AFTER nested function calling alpha()
            const fnCallerSrc = [
                'function outer()',
                '    function inner()',
                '        alpha();',
                '    end',
                '    import("pkg.alpha");',
                'end'
            ].join('\n')
            const fnCallerUri = h.addFile(
                'file:///repo/fnCaller.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('outer', [0, 9, 0, 14], [0, 0, 5, 3], {
                            functionOrUnboundReferences: [makeRef(4, 4, 'import')],
                            nestedScopes: [makeFn('inner', [1, 13, 1, 18], [1, 4, 3, 7], {
                                isPublic: false,
                                functionOrUnboundReferences: [makeRef(2, 8, 'alpha')]
                            })]
                        })]
                    }
                }),
                fnCallerSrc
            )

            h.resolveMap.set('pkg.alpha', resolved(fnUri))
            h.resolveMap.set('alpha', { status: 'not_found' })

            const res = await h.query(fnUri, 0, 10, true)
            assert.strictEqual(res.status, 'complete')
            assert.deepStrictEqual(res.locations, [
                Location.create(fnUri, r([0, 9, 0, 14])),
                Location.create(fnCallerUri, r([2, 8, 2, 13])),
                Location.create(fnCallerUri, r([4, 16, 4, 21])),
                Location.create(scriptUri, r([0, 0, 0, 5]))
            ])
            // Confirm localHelper inside runScript.m and sibling otherScript.m were NOT falsely matched
            assert.ok(!res.locations.some(loc =>
                canonicalFileKey(loc.uri) === canonicalFileKey(scriptUri) && loc.range.start.line === 3
            ))
            assert.ok(!res.locations.some(loc =>
                canonicalFileKey(loc.uri) === canonicalFileKey(otherScriptUri)
            ))

            // Adding a script with `clear import` downgrades to partial
            const clearScriptUri = h.addFile(
                'file:///repo/clearScript.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [
                            makeRef(0, 0, 'import'),
                            makeRef(1, 0, 'clear'),
                            makeRef(2, 0, 'alpha')
                        ],
                        globals: [],
                        functionScopes: []
                    }
                }),
                'import pkg.alpha\nclear import\nalpha();\n'
            )
            const resWithClearScript = await h.query(fnUri, 0, 10, true)
            assert.strictEqual(resWithClearScript.status, 'partial')
            assert.ok((resWithClearScript.unresolvedCandidates ?? []).some(u =>
                canonicalFileKey(u.uri) === canonicalFileKey(clearScriptUri)
            ))
        })

        it('distinguishes selectedDeclarationKind across classdef/constructor/prototype/external_method/inline_method and splits local_file vs unsupported global_var/script_var', async () => {
            const h = createHarness()

            // 1. @TaxCls classdef with constructor, inline method, prototype, and external method
            const classdefSrc = [
                'classdef TaxCls',
                '    methods',
                '        function obj = TaxCls()',
                '        end',
                '        function inlinePriv(obj)',
                '        end',
                '    end',
                '    methods (Static)',
                '        extStatic()',
                '    end',
                'end'
            ].join('\n')
            const classdefUri = h.addFile(
                'file:///repo/@TaxCls/TaxCls.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: 'file:///repo/@TaxCls',
                    classReferences: [{ name: 'TaxCls', range: [0, 9, 0, 15] }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'TaxCls', range: [0, 9, 0, 15] },
                            range: [0, 0, 10, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods', range: [1, 4, 6, 7] },
                                { name: 'methods (Static)', range: [7, 4, 9, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('TaxCls', [2, 23, 2, 29], [2, 8, 3, 11], { isConstructor: true, outputArgs: ['obj'] }),
                                makeFn('inlinePriv', [4, 17, 4, 27], [4, 8, 5, 11], { inputArgs: ['obj'] }),
                                makeFn('extStatic', [8, 8, 8, 17], [8, 8, 8, 19], { isPrototype: true, isStaticMethod: true })
                            ]
                        }
                    }
                }),
                classdefSrc
            )
            const extMethodUri = h.addFile(
                'file:///repo/@TaxCls/extStatic.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: 'file:///repo/@TaxCls',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('extStatic', [0, 9, 0, 18], [0, 0, 1, 3], { isStaticMethod: true })
                        ]
                    }
                }),
                'function extStatic()\nend\n'
            )

            const clsTarget = inspectTargetLocally(classdefUri, Position.create(0, 10), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(clsTarget.kind === 'class')
            assert.strictEqual(clsTarget.selectedDeclarationKind, 'classdef')

            const ctorTarget = inspectTargetLocally(classdefUri, Position.create(2, 24), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(ctorTarget.kind === 'class')
            assert.strictEqual(ctorTarget.selectedDeclarationKind, 'constructor')

            const inlineTarget = inspectTargetLocally(classdefUri, Position.create(4, 20), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(inlineTarget.kind === 'unsupported')
            assert.strictEqual(inlineTarget.selectedDeclarationKind, 'inline_method')

            const protoTarget = inspectTargetLocally(classdefUri, Position.create(8, 10), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(protoTarget.kind === 'static_method')
            assert.strictEqual(protoTarget.selectedDeclarationKind, 'prototype')

            const extTarget = inspectTargetLocally(extMethodUri, Position.create(0, 11), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(extTarget.kind === 'static_method')
            assert.strictEqual(extTarget.selectedDeclarationKind, 'external_method')

            // 2. Variable taxonomy: function_local_var, nested_shared_var, persistent_var, global_var (unsupported), script_var (unsupported)
            const varsFnSrc = [
                'function varsDemo()',
                '    global gVar',
                '    persistent pVar',
                '    localOnly = 1;',
                '    sharedVar = 2;',
                '    gVar = localOnly + pVar;',
                '    function inner()',
                '        sharedVar = sharedVar + pVar;',
                '    end',
                'end',
                'function helperFn()',
                'end'
            ].join('\n')
            const varsFnUri = h.addFile(
                'file:///repo/varsDemo.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('varsDemo', [0, 9, 0, 17], [0, 0, 9, 3], {
                                globals: ['gVar'],
                                variableDefinitions: [
                                    makeRef(1, 11, 'gVar'),
                                    makeRef(2, 15, 'pVar'),
                                    makeRef(3, 4, 'localOnly'),
                                    makeRef(4, 4, 'sharedVar'),
                                    makeRef(5, 4, 'gVar')
                                ],
                                variableReferences: [
                                    makeRef(1, 11, 'gVar'),
                                    makeRef(2, 15, 'pVar'),
                                    makeRef(3, 4, 'localOnly'),
                                    makeRef(4, 4, 'sharedVar'),
                                    makeRef(5, 4, 'gVar'),
                                    makeRef(5, 11, 'localOnly'),
                                    makeRef(5, 23, 'pVar')
                                ],
                                nestedScopes: [
                                    makeFn('inner', [6, 13, 6, 18], [6, 4, 8, 7], {
                                        isPublic: false,
                                        variableDefinitions: [makeRef(7, 8, 'sharedVar')],
                                        variableReferences: [
                                            makeRef(7, 8, 'sharedVar'),
                                            makeRef(7, 20, 'sharedVar'),
                                            makeRef(7, 32, 'pVar')
                                        ]
                                    })
                                ]
                            }),
                            makeFn('helperFn', [10, 9, 10, 17], [10, 0, 11, 3], { isPublic: false })
                        ]
                    }
                }),
                varsFnSrc
            )

            const scriptVarsSrc = 'global sgVar\nsVar = 1;\nsgVar = sVar;\n'
            const scriptVarsUri = h.addFile(
                'file:///repo/scriptVars.m',
                makeCodeInfo({
                    globalScope: {
                        globals: ['sgVar'],
                        variableDefinitions: [
                            makeRef(0, 7, 'sgVar'),
                            makeRef(1, 0, 'sVar'),
                            makeRef(2, 0, 'sgVar')
                        ],
                        variableReferences: [
                            makeRef(0, 7, 'sgVar'),
                            makeRef(1, 0, 'sVar'),
                            makeRef(2, 0, 'sgVar'),
                            makeRef(2, 8, 'sVar')
                        ],
                        functionOrUnboundReferences: [],
                        functionScopes: []
                    }
                }),
                scriptVarsSrc
            )

            // Function-local variable -> complete + function_local_var
            const localOnlyTarget = inspectTargetLocally(varsFnUri, Position.create(3, 6), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(localOnlyTarget.kind === 'local_file')
            assert.strictEqual(localOnlyTarget.localSubtype, 'function_local_var')
            assert.strictEqual(localOnlyTarget.selectedDeclarationKind, 'function_local_var')

            // Nested-shared variable -> complete + nested_shared_var
            const sharedTarget = inspectTargetLocally(varsFnUri, Position.create(4, 6), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(sharedTarget.kind === 'local_file')
            assert.strictEqual(sharedTarget.localSubtype, 'nested_shared_var')

            // Persistent variable (both outer and nested ref) -> complete + persistent_var
            const pTargetOuter = inspectTargetLocally(varsFnUri, Position.create(2, 16), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(pTargetOuter.kind === 'local_file')
            assert.strictEqual(pTargetOuter.localSubtype, 'persistent_var')
            const pTargetInner = inspectTargetLocally(varsFnUri, Position.create(7, 33), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(pTargetInner.kind === 'local_file')
            assert.strictEqual(pTargetInner.localSubtype, 'persistent_var')
            const pQueryRes = await h.query(varsFnUri, 2, 16, true)
            assert.strictEqual(pQueryRes.status, 'complete')
            assert.strictEqual(pQueryRes.symbolScope, 'file')
            assert.ok(pQueryRes.locations.length >= 3)

            // Local & nested function declarations
            const helperTarget = inspectTargetLocally(varsFnUri, Position.create(10, 11), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(helperTarget.kind === 'local_file')
            assert.strictEqual(helperTarget.localSubtype, 'local_function')
            assert.strictEqual(helperTarget.selectedDeclarationKind, 'local_function')

            const nestedFnTarget = inspectTargetLocally(varsFnUri, Position.create(6, 15), h.fileInfoIndex, h.documentManager, RequestType.References)
            assert.ok(nestedFnTarget.kind === 'local_file')
            assert.strictEqual(nestedFnTarget.localSubtype, 'nested_function')
            assert.strictEqual(nestedFnTarget.selectedDeclarationKind, 'nested_function')

            // Global variable inside function -> unsupported!
            const gFnRes = await h.query(varsFnUri, 1, 12, true)
            assert.strictEqual(gFnRes.status, 'unsupported')
            assert.strictEqual(gFnRes.symbolScope, 'workspace')
            assert.match(gFnRes.reason ?? '', /global/i)

            // Global variable in script -> unsupported!
            const gScriptRes = await h.query(scriptVarsUri, 0, 8, true)
            assert.strictEqual(gScriptRes.status, 'unsupported')
            assert.strictEqual(gScriptRes.symbolScope, 'workspace')
            assert.match(gScriptRes.reason ?? '', /global/i)

            // Top-level script variable -> unsupported!
            const sVarRes = await h.query(scriptVarsUri, 1, 1, true)
            assert.strictEqual(sVarRes.status, 'unsupported')
            assert.strictEqual(sVarRes.symbolScope, 'workspace')
            assert.match(sVarRes.reason ?? '', /script variable/i)
        })

        it('enforces MathWorks explicit-import vs local/nested precedence and three-level nested import winners end-to-end', async () => {
            const h = createHarness()

            const pkgAFooUri = h.addFile(
                'file:///repo/+pkgA/foo.m',
                makeCodeInfo({
                    package: 'pkgA',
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
            const pkgBFooUri = h.addFile(
                'file:///repo/+pkgB/foo.m',
                makeCodeInfo({
                    package: 'pkgB',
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

            // File 1: explicit import beats local helper `foo()`; wildcard import loses to local helper `foo()`
            const localCompSrc = [
                'function explicitWins()',
                '    import pkgA.foo',
                '    foo();',
                'end',
                'function wildcardLoses()',
                '    import pkgA.*',
                '    foo();',
                'end',
                'function foo()',
                'end'
            ].join('\n')
            const localCompUri = h.addFile(
                'file:///repo/localComp.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('explicitWins', [0, 9, 0, 21], [0, 0, 3, 3], {
                                functionOrUnboundReferences: [
                                    makeRef(1, 4, 'import'),
                                    makeRef(2, 4, 'foo')
                                ]
                            }),
                            makeFn('wildcardLoses', [4, 9, 4, 22], [4, 0, 7, 3], {
                                isPublic: false,
                                functionOrUnboundReferences: [
                                    makeRef(5, 4, 'import'),
                                    makeRef(6, 4, 'foo')
                                ]
                            }),
                            makeFn('foo', [8, 9, 8, 12], [8, 0, 9, 3], { isPublic: false })
                        ]
                    }
                }),
                localCompSrc
            )

            // File 2: inner explicit import beats outer sibling nested `foo()`, while direct nested `foo()` beats outer inherited import
            const nestedPrecSrc = [
                'function nestedPrec()',
                '    import pkgA.foo',
                '    foo();',
                '    function checkInner()',
                '        foo();',
                '        function foo()',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const nestedPrecUri = h.addFile(
                'file:///repo/nestedPrec.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('nestedPrec', [0, 9, 0, 19], [0, 0, 8, 3], {
                                functionOrUnboundReferences: [
                                    makeRef(1, 4, 'import'),
                                    makeRef(2, 4, 'foo')
                                ],
                                nestedScopes: [
                                    makeFn('checkInner', [3, 13, 3, 23], [3, 4, 7, 7], {
                                        isPublic: false,
                                        functionOrUnboundReferences: [makeRef(4, 8, 'foo')],
                                        nestedScopes: [
                                            makeFn('foo', [5, 17, 5, 20], [5, 8, 6, 11], { isPublic: false })
                                        ]
                                    })
                                ]
                            })
                        ]
                    }
                }),
                nestedPrecSrc
            )

            // File 3: inner explicit import beats outer sibling nested function `foo()`
            const innerVsSiblingSrc = [
                'function outerSib()',
                '    foo();',
                '    function inner()',
                '        import pkgB.foo',
                '        foo();',
                '    end',
                '    function foo()',
                '    end',
                'end'
            ].join('\n')
            const innerVsSiblingUri = h.addFile(
                'file:///repo/outerSib.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('outerSib', [0, 9, 0, 17], [0, 0, 8, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4, 'foo')],
                                nestedScopes: [
                                    makeFn('inner', [2, 13, 2, 18], [2, 4, 5, 7], {
                                        isPublic: false,
                                        functionOrUnboundReferences: [
                                            makeRef(3, 8, 'import'),
                                            makeRef(4, 8, 'foo')
                                        ]
                                    }),
                                    makeFn('foo', [6, 13, 6, 16], [6, 4, 7, 7], { isPublic: false })
                                ]
                            })
                        ]
                    }
                }),
                innerVsSiblingSrc
            )

            // File 4: three-level nested override (`pkgA.foo` -> `pkgB.foo` -> `inner` calls `foo()`)
            const threeLevelSrc = [
                'function threeLvl()',
                '    import pkgA.foo',
                '    foo();',
                '    function middle()',
                '        import pkgB.foo',
                '        foo();',
                '        function inner()',
                '            foo();',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const threeLevelUri = h.addFile(
                'file:///repo/threeLvl.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('threeLvl', [0, 9, 0, 17], [0, 0, 10, 3], {
                                functionOrUnboundReferences: [
                                    makeRef(1, 4, 'import'),
                                    makeRef(2, 4, 'foo')
                                ],
                                nestedScopes: [
                                    makeFn('middle', [3, 13, 3, 19], [3, 4, 9, 7], {
                                        isPublic: false,
                                        functionOrUnboundReferences: [
                                            makeRef(4, 8, 'import'),
                                            makeRef(5, 8, 'foo')
                                        ],
                                        nestedScopes: [
                                            makeFn('inner', [6, 17, 6, 22], [6, 8, 8, 11], {
                                                isPublic: false,
                                                functionOrUnboundReferences: [makeRef(7, 12, 'foo')]
                                            })
                                        ]
                                    })
                                ]
                            })
                        ]
                    }
                }),
                threeLevelSrc
            )

            h.resolveMap.set('pkgA.foo', resolved(pkgAFooUri))
            h.resolveMap.set('pkgB.foo', resolved(pkgBFooUri))

            // 1. Querying `+pkgA/foo.m` finds explicitWins:2, nestedPrec:2, threeLvl:2 — NOT wildcardLoses:6, checkInner:4, middle:5, or inner:7!
            const pkgARes = await h.query(pkgAFooUri, 0, 10, false)
            assert.strictEqual(pkgARes.status, 'complete')
            assert.deepStrictEqual(pkgARes.locations, [
                Location.create(localCompUri, r([1, 16, 1, 19])),
                Location.create(localCompUri, r([2, 4, 2, 7])),
                Location.create(nestedPrecUri, r([1, 16, 1, 19])),
                Location.create(nestedPrecUri, r([2, 4, 2, 7])),
                Location.create(threeLevelUri, r([1, 16, 1, 19])),
                Location.create(threeLevelUri, r([2, 4, 2, 7]))
            ])

            // 2. Querying at usage site `explicitWins` line 2 resolves to `+pkgA/foo.m` (NOT local helper `foo()`!)
            const usageExplicit = await h.query(localCompUri, 2, 5, true)
            assert.strictEqual(usageExplicit.status, 'complete')
            assert.strictEqual(usageExplicit.symbolScope, 'workspace')
            assert.ok(usageExplicit.locations.some(loc => loc.uri === pkgAFooUri))

            // 3. Querying at usage site `wildcardLoses` line 6 resolves to local helper `foo()` (NOT `+pkgA/foo.m`!)
            const usageWildcard = await h.query(localCompUri, 6, 5, true)
            assert.strictEqual(usageWildcard.status, 'complete')
            assert.strictEqual(usageWildcard.symbolScope, 'file')
            assert.deepStrictEqual(usageWildcard.locations, [
                Location.create(localCompUri, r([6, 4, 6, 7])),
                Location.create(localCompUri, r([8, 9, 8, 12]))
            ])

            // 4. Querying local helper `foo()` declaration at line 8 includes ONLY `wildcardLoses:6` + declaration (NOT `explicitWins:2`!)
            const localHelperRes = await h.query(localCompUri, 8, 10, true)
            assert.strictEqual(localHelperRes.status, 'complete')
            assert.strictEqual(localHelperRes.symbolScope, 'file')
            assert.deepStrictEqual(localHelperRes.locations, [
                Location.create(localCompUri, r([6, 4, 6, 7])),
                Location.create(localCompUri, r([8, 9, 8, 12]))
            ])

            // 5. Querying `+pkgB/foo.m` finds innerVsSibling:4, threeLvl middle:5, and threeLvl inner:7 cleanly (`complete`)!
            const pkgBRes = await h.query(pkgBFooUri, 0, 10, false)
            assert.strictEqual(pkgBRes.status, 'complete')
            assert.deepStrictEqual(pkgBRes.locations, [
                Location.create(innerVsSiblingUri, r([3, 20, 3, 23])),
                Location.create(innerVsSiblingUri, r([4, 8, 4, 11])),
                Location.create(threeLevelUri, r([4, 20, 4, 23])),
                Location.create(threeLevelUri, r([5, 8, 5, 11])),
                Location.create(threeLevelUri, r([7, 12, 7, 15]))
            ])

            // 6. Querying at usage site in three-level `inner()` (line 7) resolves directly to `+pkgB/foo.m`
            const usageThreeInner = await h.query(threeLevelUri, 7, 13, true)
            assert.strictEqual(usageThreeInner.status, 'complete')
            assert.strictEqual(usageThreeInner.symbolScope, 'workspace')
            assert.ok(usageThreeInner.locations.some(loc => loc.uri === pkgBFooUri))

            // 7. Querying at usage site `checkInner` line 4 resolves to nested `foo()` (line 5), NOT inherited `pkgA.foo`
            const usageCheckInner = await h.query(nestedPrecUri, 4, 9, true)
            assert.strictEqual(usageCheckInner.status, 'complete')
            assert.strictEqual(usageCheckInner.symbolScope, 'file')
            assert.deepStrictEqual(usageCheckInner.locations, [
                Location.create(nestedPrecUri, r([4, 8, 4, 11])),
                Location.create(nestedPrecUri, r([5, 17, 5, 20]))
            ])
        })

        it('isolates nested persistent shadowing from enclosing variables in references and definitions', async () => {
            const h = createHarness()
            const src = [
                'function outer()',
                '    x = 1;',
                '    disp(x);',
                '    function inner()',
                '        persistent x',
                '        x = 2;',
                '        disp(x);',
                '    end',
                'end'
            ].join('\n')
            const fileUri = h.addFile(
                'file:///repo/persistShadow.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('outer', [0, 9, 0, 14], [0, 0, 8, 3], {
                                variableDefinitions: [makeVar(1, 4, 'x')],
                                variableReferences: [
                                    makeVar(1, 4, 'x'),
                                    makeVar(2, 9, 'x')
                                ],
                                nestedScopes: [
                                    makeFn('inner', [3, 13, 3, 18], [3, 4, 7, 7], {
                                        isPublic: false,
                                        variableDefinitions: [makeVar(5, 8, 'x')],
                                        variableReferences: [
                                            makeVar(4, 19, 'x'),
                                            makeVar(5, 8, 'x'),
                                            makeVar(6, 13, 'x')
                                        ]
                                    })
                                ]
                            })
                        ]
                    }
                }),
                src
            )

            // 1. Outer `x` is disjoint from inner `persistent x`
            const outerRes = await h.query(fileUri, 1, 4, true)
            assert.strictEqual(outerRes.status, 'complete')
            assert.strictEqual(outerRes.symbolScope, 'file')
            assert.deepStrictEqual(outerRes.locations, [
                Location.create(fileUri, r([1, 4, 1, 5])),
                Location.create(fileUri, r([2, 9, 2, 10]))
            ])

            // 2. Inner `persistent x` includes persistent declaration + inner refs ONLY (never outer `x`!)
            const innerRes = await h.query(fileUri, 5, 8, true)
            assert.strictEqual(innerRes.status, 'complete')
            assert.strictEqual(innerRes.symbolScope, 'file')
            assert.deepStrictEqual(innerRes.locations, [
                Location.create(fileUri, r([4, 19, 4, 20])),
                Location.create(fileUri, r([5, 8, 5, 9])),
                Location.create(fileUri, r([6, 13, 6, 14]))
            ])

            // 3. Local definitions of inner `persistent x` include the `persistent x` declaration range
            const innerLocal = findLocalReferencesAndDefinitions(
                fileUri, Position.create(5, 8), h.fileInfoIndex, h.documentManager, RequestType.Definition
            )
            assert.ok(innerLocal.definitions.some(d => d.range.start.line === 4 && d.range.start.character === 19))
            assert.ok(innerLocal.definitions.every(d => d.range.start.line >= 4))

            // Rename must select the same locations as reference search.
            const local = (u: string, line: number, column: number): Location[] =>
                findLocalReferences(u, Position.create(line, column), h.fileInfoIndex, h.documentManager, RequestType.RenameSymbol)
            assert.deepStrictEqual(local(fileUri, 1, 4), outerRes.locations)
            assert.deepStrictEqual(local(fileUri, 4, 19), innerRes.locations)

            // Outer global and nested persistent variables belong to different scopes.
            const globalPersistSrc = [
                'function outer()',
                '    global x',
                '    x = 1;',
                '    function inner()',
                '        persistent x',
                '        x = 2;',
                '    end',
                'end'
            ].join('\n')
            const globalPersistUri = h.addFile(
                'file:///repo/globalPersistShadow.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('outer', [0, 9, 0, 14], [0, 0, 7, 3], {
                                globals: ['x'],
                                variableDefinitions: [makeVar(1, 11, 'x'), makeVar(2, 4, 'x')],
                                variableReferences: [makeVar(1, 11, 'x'), makeVar(2, 4, 'x')],
                                nestedScopes: [
                                    makeFn('inner', [3, 13, 3, 18], [3, 4, 6, 7], {
                                        isPublic: false,
                                        variableDefinitions: [makeVar(4, 19, 'x'), makeVar(5, 8, 'x')],
                                        variableReferences: [makeVar(4, 19, 'x'), makeVar(5, 8, 'x')]
                                    })
                                ]
                            })
                        ]
                    }
                }),
                globalPersistSrc
            )

            const outerGlobalLocal = findLocalReferencesAndDefinitions(
                globalPersistUri, Position.create(2, 4), h.fileInfoIndex, h.documentManager, RequestType.References
            )
            assert.strictEqual(outerGlobalLocal.references.length, 2)
            assert.ok(outerGlobalLocal.references.every(loc => loc.range.start.line <= 2))
            assert.strictEqual(outerGlobalLocal.definitions.length, 2)
            assert.ok(outerGlobalLocal.definitions.every(loc => loc.range.start.line <= 2))

            const innerPersistLocal = findLocalReferencesAndDefinitions(
                globalPersistUri, Position.create(5, 8), h.fileInfoIndex, h.documentManager, RequestType.References
            )
            assert.strictEqual(innerPersistLocal.references.length, 2)
            assert.ok(innerPersistLocal.references.every(loc => loc.range.start.line >= 4))

            assert.deepStrictEqual(local(globalPersistUri, 2, 4), outerGlobalLocal.references)
            assert.deepStrictEqual(local(globalPersistUri, 5, 8), innerPersistLocal.references)
        })

        it('fails closed across dynamic/conditional ambiguous imports for file-local, outer-nested, script-local, and same-scope nested functions', async () => {
            const h = createHarness()
            const pkgAFooUri = h.addFile(
                'file:///repo/+pkgA/foo.m',
                makeCodeInfo({
                    package: 'pkgA',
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

            // Case 1: nested `inner` has dynamic `import(pkg)` competing with file-local `function foo()`
            const fileLocalAmbSrc = [
                'function outer()',
                '    function inner()',
                '        pkg = "pkgA.foo";',
                '        import(pkg);',
                '        foo();',
                '    end',
                'end',
                'function foo()',
                'end'
            ].join('\n')
            const fileLocalAmbUri = h.addFile(
                'file:///repo/fileLocalAmb.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('outer', [0, 9, 0, 14], [0, 0, 6, 3], {
                                nestedScopes: [
                                    makeFn('inner', [1, 13, 1, 18], [1, 4, 5, 7], {
                                        isPublic: false,
                                        variableDefinitions: [makeVar(2, 8, 'pkg')],
                                        variableReferences: [makeVar(2, 8, 'pkg'), makeVar(3, 15, 'pkg')],
                                        functionOrUnboundReferences: [
                                            makeRef(3, 8, 'import'),
                                            makeRef(4, 8, 'foo')
                                        ]
                                    })
                                ]
                            }),
                            makeFn('foo', [7, 9, 7, 12], [7, 0, 8, 3], { isPublic: false })
                        ]
                    }
                }),
                fileLocalAmbSrc
            )

            // Case 2: nested `inner` has dynamic `import(pkg)` competing with outer sibling nested `function foo()`
            const outerNestedAmbSrc = [
                'function outerN()',
                '    function inner()',
                '        import(pkg);',
                '        foo();',
                '    end',
                '    function foo()',
                '    end',
                'end'
            ].join('\n')
            const outerNestedAmbUri = h.addFile(
                'file:///repo/outerNestedAmb.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('outerN', [0, 9, 0, 15], [0, 0, 7, 3], {
                                nestedScopes: [
                                    makeFn('inner', [1, 13, 1, 18], [1, 4, 4, 7], {
                                        isPublic: false,
                                        functionOrUnboundReferences: [
                                            makeRef(2, 8, 'import'),
                                            makeRef(3, 8, 'foo')
                                        ]
                                    }),
                                    makeFn('foo', [5, 13, 5, 16], [5, 4, 6, 7], { isPublic: false })
                                ]
                            })
                        ]
                    }
                }),
                outerNestedAmbSrc
            )

            // Case 3: top-level script has conditional `import pkgA.foo` competing with script-local `function foo()`
            const scriptLocalAmbSrc = [
                'if flag',
                '    import pkgA.foo',
                'end',
                'foo();',
                'function foo()',
                'end'
            ].join('\n')
            const scriptLocalAmbUri = h.addFile(
                'file:///repo/scriptLocalAmb.m',
                makeCodeInfo({
                    conditionalBlocks: [{
                        range: [0, 0, 2, 3],
                        startKeywordRange: [0, 0, 0, 2],
                        endKeywordRange: [2, 0, 2, 3],
                        middleKeywordRanges: []
                    }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [makeVar(0, 3, 'flag')],
                        functionOrUnboundReferences: [
                            makeRef(1, 4, 'import'),
                            makeRef(3, 0, 'foo')
                        ],
                        globals: [],
                        functionScopes: [
                            makeFn('foo', [4, 9, 4, 12], [4, 0, 5, 3], { isPublic: false })
                        ]
                    }
                }),
                scriptLocalAmbSrc
            )

            // Case 4: same-scope dynamic `import(pkg)` + direct nested `function foo()`
            const sameScopeAmbSrc = [
                'function sameAmb()',
                '    import(pkg);',
                '    foo();',
                '    function foo()',
                '    end',
                'end'
            ].join('\n')
            const sameScopeAmbUri = h.addFile(
                'file:///repo/sameScopeAmb.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('sameAmb', [0, 9, 0, 16], [0, 0, 5, 3], {
                                functionOrUnboundReferences: [
                                    makeRef(1, 4, 'import'),
                                    makeRef(2, 4, 'foo')
                                ],
                                nestedScopes: [
                                    makeFn('foo', [3, 13, 3, 16], [3, 4, 4, 7], { isPublic: false })
                                ]
                            })
                        ]
                    }
                }),
                sameScopeAmbSrc
            )

            h.resolveMap.set('pkgA.foo', resolved(pkgAFooUri))

            // Usage sites inside ALL 4 ambiguous scopes MUST NOT resolve as complete local_file
            for (const [uri, line, col] of [
                [fileLocalAmbUri, 4, 9],
                [outerNestedAmbUri, 3, 9],
                [scriptLocalAmbUri, 3, 1],
                [sameScopeAmbUri, 2, 5]
            ] as const) {
                const usageRes = await h.query(uri, line, col, true)
                assert.strictEqual(usageRes.status, 'unsupported', `Expected unsupported at ${uri}:${line}`)
                assert.match(usageRes.reason ?? '', /ambiguous import/i)
            }

            // Declaration sites of local/nested `function foo()` MUST degrade to `partial` (not false-complete)
            for (const [uri, declLine, declCol, ambCallLine] of [
                [fileLocalAmbUri, 7, 10, 4],
                [outerNestedAmbUri, 5, 14, 3],
                [scriptLocalAmbUri, 4, 10, 3],
                [sameScopeAmbUri, 3, 14, 2]
            ] as const) {
                const declRes = await h.query(uri, declLine, declCol, true)
                assert.strictEqual(declRes.status, 'partial', `Expected partial at declaration ${uri}:${declLine}`)
                assert.ok(declRes.unresolvedCandidates?.some(c => c.range.start.line === ambCallLine))
                assert.ok(!declRes.locations.some(loc => loc.range.start.line === ambCallLine))
            }

            // Workspace query at `+pkgA/foo.m` MUST report `partial` with ALL 4 ambiguous call sites as unresolved candidates
            const wsRes = await h.query(pkgAFooUri, 0, 10, false)
            assert.strictEqual(wsRes.status, 'partial')
            assert.ok(wsRes.unresolvedCandidates?.some(c => c.uri === fileLocalAmbUri && c.range.start.line === 4))
            assert.ok(wsRes.unresolvedCandidates?.some(c => c.uri === outerNestedAmbUri && c.range.start.line === 3))
            assert.ok(wsRes.unresolvedCandidates?.some(c => c.uri === scriptLocalAmbUri && c.range.start.line === 3))
            assert.ok(wsRes.unresolvedCandidates?.some(c => c.uri === sameScopeAmbUri && c.range.start.line === 2))

            const local = (line: number, column: number): Location[] =>
                findLocalReferences(fileLocalAmbUri, Position.create(line, column), h.fileInfoIndex, h.documentManager, RequestType.RenameSymbol)
            assert.deepStrictEqual(local(7, 10).map(loc => loc.range.start.line), [7])
            assert.deepStrictEqual(local(4, 9), [])
        })
    })

    it('classifies a confirmed script match as run_script and preserves rename blocker expressions in discovery order', () => {
        const collector = new ReferenceOccurrenceCollector()
        const scriptDecl = Location.create('file:///ws/run_demo.m', r([0, 0, 3, 3]))
        const firstScript = Location.create('file:///ws/caller_a.m', r([1, 4, 1, 20]))
        const secondScript = Location.create('file:///ws/caller_b.m', r([2, 4, 2, 21]))
        const literalLoc = Location.create('file:///ws/caller_a.m', r([4, 4, 4, 20]))

        // Generic identifiers discovered before or after the script match must not mask it.
        collector.record({ location: firstScript, role: 'identifier' })
        collector.record({ location: firstScript, role: 'run_script', expression: "run('run_demo.m')" })
        collector.record({ location: secondScript, role: 'run_script', expression: "run('other_demo.m')" })
        collector.record({ location: firstScript, role: 'identifier' })
        collector.record({ location: literalLoc, role: 'string_dispatch', expression: "feval('helper')" })

        const occurrences = collector.finalize([scriptDecl])
        assert.deepStrictEqual(occurrences.filter({ includeDeclaration: true }).map(item => item.role), [
            'run_script', 'run_script', 'string_dispatch', 'declaration'
        ])
        assert.deepStrictEqual(occurrences.toRenameProjection(), {
            kind: 'blocked',
            blockers: [
                identified({ location: firstScript, role: 'run_script', expression: "run('run_demo.m')" }),
                identified({ location: secondScript, role: 'run_script', expression: "run('other_demo.m')" }),
                identified({ location: literalLoc, role: 'string_dispatch', expression: "feval('helper')" })
            ]
        })
        assert.deepStrictEqual(occurrences.toBlockingOccurrences(), [
            identified({ location: firstScript, role: 'run_script', expression: "run('run_demo.m')" }),
            identified({ location: literalLoc, role: 'string_dispatch', expression: "feval('helper')" }),
            identified({ location: secondScript, role: 'run_script', expression: "run('other_demo.m')" })
        ])
    })

    it('preserves discovery order when later passes revisit interleaved files and declarations', () => {
        const collector = new ReferenceOccurrenceCollector()
        const caller = 'file:///ws/caller.m'
        const first = Location.create(caller, r([1, 4, 1, 10]))
        const other = Location.create('file:///ws/other.m', first.range)
        const second = Location.create(caller, r([1, 14, 1, 20]))
        const earlier = Location.create(caller, r([0, 1, 0, 7]))

        for (const location of [first, other, second, earlier]) {
            collector.record({ location, role: 'identifier' })
        }
        collector.record({ location: first, role: 'string_dispatch', expression: "feval('callee')" })
        collector.record({ location: first, role: 'identifier' })
        collector.record({ location: second, role: 'import' })

        const matches = collector.finalize([second]).filter({ includeDeclaration: true })
        assert.deepStrictEqual(matches, [
            identified({ location: first, role: 'string_dispatch', expression: "feval('callee')" }),
            identified({ location: other, role: 'identifier' }),
            identified({ location: second, role: 'declaration' }),
            identified({ location: earlier, role: 'identifier' })
        ])
    })

    it('deduplicates URI aliases onto one stable keyed occurrence for every projection', () => {
        const collector = new ReferenceOccurrenceCollector()
        const encoded = Location.create('file:///ws/caller%20a.m', r([1, 4, 1, 20]))
        const unescaped = Location.create('file:///ws/caller a.m', r([1, 4, 1, 20]))
        collector.record({ location: encoded, role: 'identifier' })
        collector.record({ location: unescaped, role: 'import' })

        const occurrences = collector.finalize([])
        const items = occurrences.filter({ includeDeclaration: true })
        assert.strictEqual(items.length, 1)
        const [item] = items
        assert.strictEqual(item.role, 'import')
        assert.strictEqual(item.fileKey, canonicalFileKey(encoded.uri))
        assert.strictEqual(item.key, referenceLocationKey(encoded))
        assert.strictEqual(item.location.uri, toCanonicalFileUri(encoded.uri))
        assert.deepStrictEqual(occurrences.toLocations({ includeDeclaration: true }), [item.location])
        assert.strictEqual(occurrences.toBlockingOccurrences()[0], item)

        const rename = occurrences.toRenameProjection()
        assert.ok(rename.kind === 'editable')
        assert.strictEqual(rename.occurrences[0], item)

        const repeated = new ReferenceOccurrenceCollector()
        const repeatedRanges = [r([1, 4, 1, 20]), r([2, 4, 2, 20]), r([3, 4, 3, 20])]
        for (const range of repeatedRanges) {
            repeated.record({ location: Location.create(encoded.uri, range), role: 'identifier' })
            repeated.record({ location: Location.create(encoded.uri, range), role: 'identifier' })
        }
        const caseAliasUri = process.platform === 'win32' ? 'file:///ws/CALLER%20a.m' : unescaped.uri
        repeated.record({
            location: Location.create(caseAliasUri, repeatedRanges[1]),
            role: 'import'
        })

        const repeatedItems = repeated.finalize([]).filter({ includeDeclaration: true })
        assert.strictEqual(repeatedItems.length, repeatedRanges.length)
        assert.deepStrictEqual(repeatedItems.map(entry => entry.location.range), repeatedRanges)
        const specific = repeatedItems[1]
        assert.strictEqual(specific.role, 'import')
        assert.strictEqual(specific.location.uri, toCanonicalFileUri(caseAliasUri))
        assert.strictEqual(specific.fileKey, canonicalFileKey(encoded.uri))
    })
})
