// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { EventEmitter } from 'events'
import * as http from 'http'
import { AddressInfo } from 'net'
import sinon from 'sinon'
import { DiagnosticSeverity, Position, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ClientConnection from '../../src/ClientConnection'
import { BreakpointInfo, DebugServices } from '../../src/debug/DebugServices'
import MatlabDebugAdaptor from '../../src/debug/MatlabDebugAdaptor'
import {
    buildClassHierarchyIndex,
    ExternalClassMetadata,
    ExternalClassMetadataProvider,
    ExternalClassMetadataResult
} from '../../src/indexing/ClassHierarchyIndex'
import { analyzeForLoopIteration } from '../../src/indexing/FieldLoopExecution'
import {
    FieldPathEngineDependencies,
    FieldPathUsageAnalysis,
    findFieldPathUsages
} from '../../src/indexing/FieldPathEngine'
import { FieldStmt } from '../../src/indexing/FieldPathExtractor'
import { CellLayout, readCellSlots } from '../../src/indexing/FieldVersionGraph'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import { collectOwnedScopes, isTransposeQuote, SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import { isTestNamedScript } from '../../src/indexing/MatlabTestSemantics'
import { ClassNameResolutionDeps, resolveStaticReceiverClass } from '../../src/indexing/StaticReceiverTypeResolver'
import { WorkspaceAnalysisSnapshot } from '../../src/indexing/WorkspaceAnalysisSnapshot'
import Licensing from '../../src/licensing'
import { setMatlabVersion } from '../../src/licensing/config'
import { MHLMLicenseType } from '../../src/licensing/types'
import ConfigurationManager, { ConnectionTiming } from '../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { IMVM } from '../../src/mvm/impl/MVM'
import LintingSupportProvider from '../../src/providers/linting/LintingSupportProvider'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { evaluateMatlabContractGuards } from '../../src/refactoring/MatlabContractGuards'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import { buildFunctionCodeInfo, computeSourceDigest } from '../helpers/fieldAnalysisTestSupport'
import getMockMvm from '../mocks/Mvm.mock'

type RangeTuple = [number, number, number, number]

function findPos (source: string, needle: string, occurrence = 0): Position {
    let idx = -1
    let from = 0
    for (let k = 0; k <= occurrence; k++) {
        idx = source.indexOf(needle, from)
        assert.ok(idx >= 0, `Could not find occurrence #${k} of "${needle}" in:\n${source}`)
        from = idx + 1
    }
    const before = source.slice(0, idx)
    const lines = before.split('\n')
    return Position.create(lines.length - 1, lines[lines.length - 1].length)
}

function buildFunctionCodeInfoWithArgs (source: string, pkg = ''): CodeInfo {
    const ci = buildFunctionCodeInfo(source, pkg)
    const lines = source.split('\n')
    for (const fn of ci.globalScope.functionScopes) {
        const fnStart = fn.range[0]
        const fnEnd = fn.range[2]
        const blocks: Array<{ range: RangeTuple }> = []
        for (let li = fnStart + 1; li <= fnEnd; li++) {
            const m = /^(\s*)arguments\b/.exec(lines[li])
            if (m != null) {
                const startCol = m[1].length
                for (let endLi = li + 1; endLi <= fnEnd; endLi++) {
                    const endM = /^(\s*)end\b/.exec(lines[endLi])
                    if (endM != null) {
                        blocks.push({ range: [li, startCol, endLi, endM[1].length + 3] })
                        li = endLi
                        break
                    }
                }
            }
        }
        fn.argumentsBlocks = blocks
    }
    return ci
}

function makeFieldEngineWorkspace (files: ReadonlyArray<{ uri: string, source: string }>): {
    readonly uris: string[]
    readonly query: (uri: string, pos: Position) => Promise<FieldPathUsageAnalysis>
} {
    const fileInfoIndex = new FileInfoIndex()
    const eligibleKeys = new Set<string>()
    const resolveMap = new Map<string, string>()
    const uris: string[] = []

    for (const file of files) {
        const canonicalUri = toCanonicalFileUri(file.uri)
        const ci = buildFunctionCodeInfoWithArgs(file.source)
        fileInfoIndex.parseAndStoreCodeInfo(canonicalUri, ci, file.source, computeSourceDigest(file.source))
        eligibleKeys.add(canonicalFileKey(canonicalUri))
        const match = /([^/\\]+)\.m$/i.exec(file.uri)
        if (match != null) {
            resolveMap.set(match[1], canonicalUri)
        }
        uris.push(canonicalUri)
    }

    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
            const hit = resolveMap.get(expr)
            if (hit != null) {
                return {
                    status: 'resolved',
                    uri: hit,
                    canonicalKey: canonicalFileKey(hit),
                    fsPath: tryGetNormalizedFsPath(hit) ?? hit
                }
            }
            return { status: 'not_found' }
        }
    } as unknown as PathResolver

    const deps: FieldPathEngineDependencies = {
        fileInfoIndex,
        pathResolver,
        pathEpoch: 1,
        isUriInWorkspace: (u: string) => eligibleKeys.has(canonicalFileKey(u)),
        inheritNestedImports: true
    }

    const query = async (uri: string, pos: Position): Promise<FieldPathUsageAnalysis> => {
        const res = await findFieldPathUsages({
            targetUri: uri,
            position: pos,
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps
        })
        assert.notStrictEqual(res.status, 'unsupported', 'Expected field-path usage analysis, got unsupported')
        return res as FieldPathUsageAnalysis
    }

    return { uris, query }
}

function makeClassCodeInfo (
    name: string,
    src: string,
    options: {
        baseClasses?: Array<{ name: string, range: RangeTuple }>
        propertiesBlocks?: RangeTuple[]
        methodsBlocks?: RangeTuple[]
        properties?: Array<{ name: string, range: RangeTuple, isPublic?: boolean }>
        methods?: Array<{ name: string, declRange: RangeTuple, range: RangeTuple, isConstructor?: boolean, isPublic?: boolean }>
        classDefFolder?: string
    } = {}
): CodeInfo {
    const lines = src.split('\n')
    const nameIdx = lines[0].indexOf(name)
    const lastLine = lines.length - 1
    return {
        package: '',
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
                declarationNameId: { name, range: [0, nameIdx, 0, nameIdx + name.length] },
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
                enumerations: [],
                nestedScopes: (options.methods ?? []).map(m => ({
                    declarationNameId: { name: m.name, range: m.declRange },
                    range: m.range,
                    isPublic: m.isPublic ?? true,
                    isPrototype: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    isConstructor: m.isConstructor ?? false,
                    isStaticMethod: false,
                    inputArgs: [],
                    outputArgs: [],
                    argumentsBlocks: []
                }))
            }
        }
    }
}

describe('Round 3 soundness, contract guard, indexing, and lifecycle regressions', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('treats zero-step integer ranges (a:0:b) as exact 0 iterations without NaN or -Infinity', () => {
        const range = Range.create(0, 0, 0, 5)
        for (const [start, end] of [[1, 1], [5, 1], [1, 5]] as const) {
            const stmt: Extract<FieldStmt, { kind: 'loop' }> = {
                kind: 'loop',
                loopKind: 'for',
                loopVar: 'i',
                iterOrCondExpr: {
                    kind: 'composite',
                    subExprs: [],
                    isProvenNonCellScalar: true,
                    integerRange: { start, step: 0, end },
                    range,
                    rawText: `${start}:0:${end}`
                },
                body: [],
                range
            }
            const facts = analyzeForLoopIteration(stmt)
            assert.deepStrictEqual(facts.count, { kind: 'exact', value: 0 })
        }
    })

    it('returns null from readCellSlots when matched slots mix empty primitive and non-empty struct slots', () => {
        const range = Range.create(0, 0, 0, 1)
        const idxVar = [{ kind: 'var' as const, name: 'i', range }]
        const counters = new Set(['i'])

        const heterogeneous: CellLayout = {
            rows: 1,
            columns: 2,
            slots: [new Set(['v1']), new Set()]
        }
        assert.strictEqual(readCellSlots(heterogeneous, idxVar, counters), null)

        const homogeneous: CellLayout = {
            rows: 1,
            columns: 2,
            slots: [new Set(['v1']), new Set(['v2'])]
        }
        const matched = readCellSlots(homogeneous, idxVar, counters)
        assert.ok(matched != null)
        assert.deepStrictEqual([...matched].sort(), ['v1', 'v2'])
    })

    it('keeps struct literals with direct CSL operands open-keyed and refuses false completeness', async () => {
        const src = [
            'function y = runCsl(c)',
            "    s = struct('a', c{:});",
            '    y = s.a;',
            'end'
        ].join('\n')
        const { uris, query } = makeFieldEngineWorkspace([{ uri: 'file:///repo/runCsl.m', source: src }])
        const analysis = await query(uris[0], findPos(src, 'a;', 0))
        assert.notStrictEqual(analysis.status, 'complete')
    })

    it('does not treat shadowed local variable named isfield as builtin existence_check', async () => {
        const src = [
            'function out = shadowed(s)',
            '    isfield = @(x, k) true;',
            '    s.a = 1;',
            "    if isfield(s, 'a')",
            '        out = s.a;',
            '    else',
            '        out = 0;',
            '    end',
            'end'
        ].join('\n')
        const { uris, query } = makeFieldEngineWorkspace([{ uri: 'file:///repo/shadowed.m', source: src }])
        const analysis = await query(uris[0], findPos(src, 'a = 1', 0))
        assert.strictEqual(
            analysis.existenceChecks.length,
            0,
            'Shadowed local variable `isfield` must not be recorded as builtin existence_check'
        )
    })

    it('preserves catch block reachability when a struct field is used as an if/switch control expression', async () => {
        const src = [
            'function y = controlThrow()',
            "    s.flag = struct('v', 1);",
            '    s.recovered = 42;',
            '    y = 0;',
            '    try',
            '        if s.flag',
            '            y = 1;',
            '        end',
            '    catch',
            '        y = s.recovered;',
            '    end',
            'end'
        ].join('\n')
        const { uris, query } = makeFieldEngineWorkspace([{ uri: 'file:///repo/controlThrow.m', source: src }])
        const analysis = await query(uris[0], findPos(src, 'recovered = 42', 0))
        assert.ok(
            analysis.readers.some(o => o.range.start.line === 9),
            'Catch block after `if s.flag` where `s.flag` is a struct must remain reachable'
        )
    })

    it('taints nested-shared cell append writes so mutations escaping via captured cells are not marked complete', async () => {
        const src = [
            'function out = sharedCellAppend()',
            '    c = {};',
            '    s.a = 1;',
            '    c{end+1} = s;',
            '    out = readShared();',
            '    function v = readShared()',
            '        v = c{1}.a;',
            '    end',
            'end'
        ].join('\n')
        const { uris, query } = makeFieldEngineWorkspace([{ uri: 'file:///repo/sharedCellAppend.m', source: src }])
        const analysis = await query(uris[0], findPos(src, 'a = 1', 0))
        assert.notStrictEqual(analysis.status, 'complete')
    })

    it('does not lock arguments-typed parameter receiver resolution after body reassignment', async () => {
        const classASrc = 'classdef ClassA\n    methods\n        function run(obj)\n        end\n    end\nend\n'
        const classBSrc = 'classdef ClassB\n    methods\n        function run(obj)\n        end\n    end\nend\n'
        const fnSrc = [
            'function demo(x)',
            '    arguments',
            '        x (1,1) ClassA',
            '    end',
            '    x = ClassB();',
            '    x.run();',
            'end'
        ].join('\n')

        const fileInfoIndex = new FileInfoIndex()
        const uriA = toCanonicalFileUri('file:///repo/ClassA.m')
        const uriB = toCanonicalFileUri('file:///repo/ClassB.m')
        const uriFn = toCanonicalFileUri('file:///repo/demo.m')
        fileInfoIndex.parseAndStoreCodeInfo(uriA, makeClassCodeInfo('ClassA', classASrc), classASrc)
        fileInfoIndex.parseAndStoreCodeInfo(uriB, makeClassCodeInfo('ClassB', classBSrc), classBSrc)
        fileInfoIndex.parseAndStoreCodeInfo(uriFn, buildFunctionCodeInfoWithArgs(fnSrc), fnSrc)

        const resolveMap = new Map<string, string>([['ClassA', uriA], ['ClassB', uriB]])
        const pathResolver = {
            getCacheEpoch: () => 1,
            resolvePath: async (expr: string): Promise<PathResolutionResult> => {
                const hit = resolveMap.get(expr)
                return hit != null
                    ? { status: 'resolved', uri: hit, canonicalKey: canonicalFileKey(hit), fsPath: tryGetNormalizedFsPath(hit) ?? hit }
                    : { status: 'not_found' }
            }
        } as unknown as PathResolver

        const deps: ClassNameResolutionDeps = {
            fileInfoIndex,
            pathResolver,
            pathEpoch: 1,
            isUriInWorkspace: () => true,
            resolvePrivateFile: async () => null
        }

        const entry = fileInfoIndex.getEntry(uriFn)!
        const sourceIndex = SourceIndex.forEntry(entry)!
        const ownedScopes = collectOwnedScopes(entry.codeInfo!, sourceIndex)
        const fnCtx = ownedScopes.find(s => s.scope === entry.codeInfo!.globalScopeInfo.functionScopes.get('demo')!.functionScopeInfo)!

        const resolved = await resolveStaticReceiverClass('x', fnCtx, entry.codeInfo!, uriFn, sourceIndex, ownedScopes, deps)
        assert.notStrictEqual(
            resolved.kind === 'workspace_class' ? resolved.uri : null,
            uriA,
            'Reassigned arguments-typed parameter `x` must not resolve uniquely to its declared ClassA'
        )
    })

    it('does not classify method@SuperClass as a function handle and handles keyword-adjacent single quotes', () => {
        const superCallSrc = 'method@SuperClass(obj)'
        const idx = SourceIndex.forNormalizedText({}, superCallSrc)
        const superStart = superCallSrc.indexOf('SuperClass')
        const superRange = Range.create(0, superStart, 0, superStart + 'SuperClass'.length)
        assert.strictEqual(idx.findPrecedingAtSignOffset(superRange), null)

        const handleSrc = 'f = @SuperClass;'
        const handleIdx = SourceIndex.forNormalizedText({}, handleSrc)
        const handleStart = handleSrc.indexOf('SuperClass')
        const handleRange = Range.create(0, handleStart, 0, handleStart + 'SuperClass'.length)
        assert.strictEqual(handleIdx.findPrecedingAtSignOffset(handleRange), handleSrc.indexOf('@'))

        assert.strictEqual(isTransposeQuote("case'foo'", 4), false)
        assert.strictEqual(isTransposeQuote("if'a'", 2), false)
        assert.strictEqual(isTransposeQuote("elseif'b'", 6), false)
        assert.strictEqual(isTransposeQuote("x'", 1), true)
        assert.strictEqual(isTransposeQuote("mycase'", 6), true)
    })

    it('matches case-insensitive test* / *test / *tests script filenames per MATLAB runtests rules', () => {
        assert.strictEqual(isTestNamedScript('testApproxEqual.m'), true)
        assert.strictEqual(isTestNamedScript('mytest.m'), true)
        assert.strictEqual(isTestNamedScript('myTests.m'), true)
        assert.strictEqual(isTestNamedScript('TEST_runner.m'), true)
        assert.strictEqual(isTestNamedScript('helper.m'), false)
    })

    it('does not resurrect stale @Class member AST when member generation changed after classdef invalidation', () => {
        const index = new FileInfoIndex()
        const classFolderUri = toCanonicalFileUri('file:///repo/@Foo')
        const classdefUri = toCanonicalFileUri('file:///repo/@Foo/Foo.m')
        const methodUri = toCanonicalFileUri('file:///repo/@Foo/helper.m')
        const classSrc = 'classdef Foo\n    methods\n        helper(obj)\n    end\nend\n'
        const methodSrc = 'function helper(obj)\nend\n'

        const classInfo = makeClassCodeInfo('Foo', classSrc, { classDefFolder: classFolderUri })
        const methodInfo = buildFunctionCodeInfo(methodSrc)
        methodInfo.hasClassInfo = true
        methodInfo.classDefFolder = classFolderUri

        const classTok1 = index.markDocumentOpen(classdefUri, 1)
        const methodTok1 = index.markDocumentOpen(methodUri, 1)
        assert.ok(index.commitCodeInfo(classdefUri, classInfo, classTok1, classSrc) != null)
        assert.ok(index.commitCodeInfo(methodUri, methodInfo, methodTok1, methodSrc) != null)
        assert.strictEqual(index.getEntry(methodUri)?.status, 'ok')

        // Mark classdef invalid -> sibling method becomes error with INVALID_CLASSDEF_REASON.
        const classTok2 = index.markDocumentChanged(classdefUri, 2)
        assert.strictEqual(index.markFileFailed(classdefUri, 'syntax error', classTok2), true)
        assert.strictEqual(index.getEntry(methodUri)?.status, 'error')

        // Edit method (bumping its generation) without committing its new AST yet.
        index.markDocumentChanged(methodUri, 2)

        // Fix and re-commit classdef -> edited method must NOT be resurrected as 'ok' with stale v1 AST!
        const classTok3 = index.markDocumentChanged(classdefUri, 3)
        assert.ok(index.commitCodeInfo(classdefUri, classInfo, classTok3, classSrc) != null)
        const methodEntry = index.getEntry(methodUri)
        assert.notStrictEqual(methodEntry?.status, 'ok')
    })

    it('blocks class, method, and property renames colliding with external superclass events or enumerations', async () => {
        const subSrc = [
            'classdef Sub < ExtBase',
            '    properties',
            '        val',
            '    end',
            '    methods',
            '        function work(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const subUri = toCanonicalFileUri('file:///repo/Sub.m')
        const subInfo = makeClassCodeInfo('Sub', subSrc, {
            baseClasses: [{ name: 'ExtBase', range: [0, 15, 0, 22] }],
            propertiesBlocks: [[1, 4, 3, 7]],
            methodsBlocks: [[4, 4, 7, 7]],
            properties: [{ name: 'val', range: [2, 8, 2, 11] }],
            methods: [{ name: 'work', declRange: [5, 17, 5, 21], range: [5, 8, 6, 11] }]
        })
        const fileInfoIndex = new FileInfoIndex()
        fileInfoIndex.parseAndStoreCodeInfo(subUri, subInfo, subSrc)

        const extMeta: ExternalClassMetadata = {
            name: 'ExtBase',
            isAbstract: false,
            isSealed: false,
            restrictsSubclassing: false,
            directSuperclasses: [],
            transitiveSuperclasses: [],
            abstractMethods: [],
            abstractProperties: [],
            methods: [],
            properties: [],
            events: ['ObjectBeingDestroyed'],
            enumerations: ['Red']
        }
        const metaProvider: ExternalClassMetadataProvider = {
            getMetadata: async (name: string): Promise<ExternalClassMetadataResult> =>
                name === 'ExtBase' ? { status: 'ok', metadata: extMeta } : { status: 'not_found', className: name }
        }
        const pathResolver = {
            getCacheEpoch: () => 1,
            resolvePath: async (): Promise<PathResolutionResult> => ({ status: 'not_found' })
        } as unknown as PathResolver
        const documentManager = {
            get: () => undefined,
            all: () => []
        } as unknown as TextDocuments<TextDocument>
        const snapshot: WorkspaceAnalysisSnapshot = {
            workspaceEpoch: 1,
            mutationEpoch: 1,
            indexContentRevision: fileInfoIndex.getContentRevision(),
            pathEpoch: 1,
            resolverCacheEpoch: 1,
            openFiles: new Map()
        }
        const hierarchy = await buildClassHierarchyIndex(
            {
                fileInfoIndex,
                documentManager,
                pathResolver,
                externalMetadataProvider: metaProvider
            },
            snapshot,
            new Set([canonicalFileKey(subUri)])
        )
        const classKey = canonicalFileKey(subUri)

        for (const targetName of ['ObjectBeingDestroyed', 'Red']) {
            const clsRes = evaluateMatlabContractGuards({
                operation: 'rename',
                target: {
                    kind: 'class',
                    qualifiedName: 'Sub',
                    className: 'Sub',
                    packageName: '',
                    defUri: subUri,
                    canonicalDefKey: classKey,
                    selectedDeclarationKind: 'classdef'
                } as never,
                targetUri: subUri,
                newName: targetName,
                fileInfoIndex,
                documentManager,
                hierarchy
            })
            assert.strictEqual(clsRes.blocked, true)
            assert.strictEqual(clsRes.reasonCode, 'superclass_member_collision')

            const methodRes = evaluateMatlabContractGuards({
                operation: 'rename',
                target: {
                    kind: 'local_class',
                    memberKind: 'method',
                    memberName: 'work',
                    canonicalClassDefKey: classKey,
                    classDefUri: subUri,
                    qualifiedClassName: 'Sub'
                } as never,
                targetUri: subUri,
                newName: targetName,
                fileInfoIndex,
                documentManager,
                hierarchy
            })
            assert.strictEqual(methodRes.blocked, true)
            assert.strictEqual(methodRes.reasonCode, 'superclass_member_collision')

            const propRes = evaluateMatlabContractGuards({
                operation: 'rename',
                target: {
                    kind: 'local_class',
                    memberKind: 'property',
                    memberName: 'val',
                    canonicalClassDefKey: classKey,
                    classDefUri: subUri,
                    qualifiedClassName: 'Sub'
                } as never,
                targetUri: subUri,
                newName: targetName,
                fileInfoIndex,
                documentManager,
                hierarchy
            })
            assert.strictEqual(propRes.blocked, true)
            assert.strictEqual(propRes.reasonCode, 'superclass_member_collision')
        }
    })

    it('clears tracked MATLAB breakpoints on BreakpointsCleared and avoids unhandled rejection in _getCanonicalPath', async () => {
        const mvm = new EventEmitter() as unknown as IMVM & EventEmitter & { feval: sinon.SinonStub }
        mvm.feval = sinon.stub().rejects(new Error('disconnected'))
        const debugServices = new EventEmitter() as unknown as DebugServices & EventEmitter
        const adaptor = new MatlabDebugAdaptor(mvm, debugServices) as unknown as {
            _matlabBreakpoints: BreakpointInfo[]
            _canonicalizedPathCache: Map<string, Promise<string>>
            _getCanonicalPath: (p: string) => Promise<string>
        }

        debugServices.emit(DebugServices.Events.BreakpointAdded, new BreakpointInfo('/tmp/a.m', 3, '', 0))
        assert.strictEqual(adaptor._matlabBreakpoints.length, 1)

        debugServices.emit(DebugServices.Events.BreakpointsCleared)
        assert.strictEqual(adaptor._matlabBreakpoints.length, 0)

        await assert.rejects(() => adaptor._getCanonicalPath('/tmp/a.m'))
        assert.strictEqual(adaptor._canonicalizedPathCache.size, 0)
    })

    it('strips UTF-8 BOM before calling getSuppressionEdits and shifts line-0 edit columns by +1', async () => {
        const mlm = new MatlabLifecycleManager()
        sinon.stub(mlm, 'getMatlabConnection').resolves({} as MatlabConnection)
        sinon.stub(mlm, 'isMatlabConnected').returns(true)
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            installPath: '',
            matlabConnectionTiming: ConnectionTiming.OnStart,
            indexWorkspace: false,
            ignoredPaths: [],
            telemetry: false,
            maxFileSizeForAnalysis: 0,
            signIn: false,
            prewarmGraphics: false,
            defaultEditor: false
        })

        const mockMvm = getMockMvm()
        mockMvm.isReady.returns(true)
        const rawEdits = [
            { range: Range.create(0, 5, 0, 5), newText: ' %#ok<NASGU>' },
            { range: Range.create(1, 2, 1, 2), newText: ' %#ok<NASGU>' }
        ]
        mockMvm.feval.resolves({ result: [rawEdits] })

        const applyEditStub = sinon.stub().resolves({ applied: true })
        sinon.stub(ClientConnection, 'getConnection').returns({
            sendDiagnostics: sinon.stub(),
            workspace: { applyEdit: applyEditStub }
        } as never)

        const provider = new LintingSupportProvider(mlm, mockMvm)
        const uri = 'file:///C:/workspace/bom_sample.m'
        const diagRange = Range.create(0, 1, 0, 2)
        const doc = TextDocument.create(uri, 'matlab', 1, '\uFEFFx = 1\ny = 2\n')

        // Seed fresh diagnostic snapshot matching the open document version & change generation.
        const snapshots = (provider as unknown as {
            _latestDiagnosticSnapshots: Map<string, {
                version: number
                changeGeneration: number
                diagnostics: Array<{ code: string, severity: DiagnosticSeverity, range: Range }>
            }>
        })._latestDiagnosticSnapshots
        snapshots.set(uri, {
            version: 1,
            changeGeneration: 0,
            diagnostics: [{ code: 'NASGU', severity: DiagnosticSeverity.Warning, range: diagRange }]
        })

        await provider.suppressDiagnostic(doc, diagRange, 'NASGU', false, 1, 0)

        assert.strictEqual(mockMvm.feval.calledOnce, true)
        const sentCode = mockMvm.feval.firstCall.args[2][0] as string
        assert.strictEqual(sentCode.startsWith('\uFEFF'), false)
        assert.strictEqual(sentCode, 'x = 1\ny = 2\n')

        assert.strictEqual(applyEditStub.calledOnce, true)
        const wsEdit = applyEditStub.firstCall.args[0]
        const appliedEdits = wsEdit.changes[uri]
        assert.deepStrictEqual(appliedEdits[0].range, Range.create(0, 6, 0, 6))
        assert.deepStrictEqual(appliedEdits[1].range, Range.create(1, 2, 1, 2))
    })

    it('clears stale MHLM entitlement_id when missing from refreshed multi-entitlement list', async () => {
        const server = http.createServer((req, res) => {
            if (req.url?.includes('/tokens/access') === true) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ accessTokenString: 'tok' }))
                return
            }
            res.writeHead(200, { 'content-type': 'application/xml' })
            res.end([
                '<describe_entitlements_response>',
                '  <entitlements>',
                '    <entitlement><id>ent-new-1</id><label>A</label><license_number>1</license_number></entitlement>',
                '  </entitlements>',
                '  <entitlements>',
                '    <entitlement><id>ent-new-2</id><label>B</label><license_number>2</license_number></entitlement>',
                '  </entitlements>',
                '</describe_entitlements_response>'
            ].join(''))
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
        const port = (server.address() as AddressInfo).port
        const prevMwa = Licensing.mwaApiEndpoint
        const prevMhlm = Licensing.mhlmApiEndpoint
        const licensing = new Licensing()
        const prevData = licensing.data
        const prevError = licensing.error

        try {
            setMatlabVersion('R2026b')
            Licensing.mwaApiEndpoint = `http://127.0.0.1:${port}`
            Licensing.mhlmApiEndpoint = `http://127.0.0.1:${port}/entitlements`
            licensing.data = {
                type: MHLMLicenseType,
                identity_token: 'id-tok',
                source_id: 'src',
                expiry: new Date(Date.now() + 86400000).toISOString(),
                first_name: 'A',
                last_name: 'B',
                display_name: 'A B',
                user_id: 'u1',
                profile_id: 'p1',
                email_addr: 'a@example.com',
                entitlements: [{ id: 'ent-old', label: 'Old', license_number: '0' }],
                entitlement_id: 'ent-old'
            }
            const ok = await licensing.updateEntitlements()
            assert.strictEqual(ok, true)
            assert.strictEqual(licensing.hasSelectedMHLMEntitlement(), false)
            assert.strictEqual((licensing.data as { entitlement_id: string | null }).entitlement_id, null)
        } finally {
            setMatlabVersion(null)
            Licensing.mwaApiEndpoint = prevMwa
            Licensing.mhlmApiEndpoint = prevMhlm
            licensing.data = prevData
            licensing.error = prevError
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })
})
