// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { createHash } from 'crypto'
import { Position } from 'vscode-languageserver'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import { ExternalClassMetadataProvider } from '../../src/indexing/ClassHierarchyIndex'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import {
    buildWorkspaceFieldSolveCache,
    describeStructShape,
    FieldPathEngineDependencies,
    FieldPathUsageAnalysis,
    findFieldPathUsages,
    StructShapeAnalysis
} from '../../src/indexing/FieldPathEngine'
import { VersionGraph } from '../../src/indexing/FieldVersionGraph'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'
import { buildFunctionCodeInfo } from '../helpers/fieldAnalysisTestSupport'
import { loadMatlabFixture } from '../helpers/matlabAnalysisFixtures'

type RangeTuple = [number, number, number, number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

interface ReachabilityCaseResult {
    usage: FieldPathUsageAnalysis
    additionalUsage?: FieldPathUsageAnalysis
    sampled: StructShapeAnalysis
    counts: StructShapeAnalysis
}

const sharedFieldCases = new Map(
    loadMatlabFixture('matlab-field-analysis').cases.map(fixture => [fixture.id, fixture] as const)
)

function sharedFieldCase (id: string) {
    const fixture = sharedFieldCases.get(id)
    assert.ok(fixture != null, `Missing shared MATLAB field fixture ${id}`)
    return fixture
}

function sharedEngineCase (id: string) {
    const fixture = sharedFieldCase(id)
    return {
        consumer: fixture.source,
        helper: fixture.helper?.source,
        helperName: fixture.helper?.name,
        usageAt: fixture.usagePosition,
        shapeAt: fixture.shapePosition
    }
}

function makeRawFunction (
    name: string,
    nameRange: RangeTuple,
    fnRange: RangeTuple,
    overrides: Partial<RawFunctionInfo> = {}
): RawFunctionInfo {
    return {
        declarationNameId: { name, range: nameRange },
        range: fnRange,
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

/**
 * Helper to find the Position of a substring in source text (targeting a specific occurrence).
 */
function findPos (source: string, needle: string, occurrence = 0): Position {
    let idx = -1
    let from = 0
    for (let k = 0; k <= occurrence; k++) {
        idx = source.indexOf(needle, from)
        assert.ok(idx >= 0, `Could not find "${needle}" (occurrence ${occurrence}) in source`)
        from = idx + 1
    }
    const before = source.slice(0, idx)
    const lines = before.split('\n')
    return Position.create(lines.length - 1, lines[lines.length - 1].length)
}

function makeWorkspace (options: {
    pathMap?: Record<string, string>
    matlabRoot?: string
    externalMetadata?: Record<string, { name: string, isSealed?: boolean, transitiveSuperclasses?: string[] }>
    eagerInstantiateNodeLimit?: number
    maxWorkspaceGraphNodes?: number
} = {}) {
    const fileInfoIndex = new FileInfoIndex()
    const eligibleKeys = new Set<string>()
    const pathMap = options.pathMap ?? {}
    const workspaceUris = new Set<string>()

    const addFile = (fsPath: string, source: string, pkg = '', customCodeInfo?: CodeInfo): string => {
        const uri = toCanonicalFileUri(fsPath)
        const ci = customCodeInfo ?? buildFunctionCodeInfo(source, pkg)
        const digest = createHash('sha256').update(source, 'utf8').digest('hex')
        fileInfoIndex.parseAndStoreCodeInfo(uri, ci, source, digest)
        const key = canonicalFileKey(uri)
        eligibleKeys.add(key)
        workspaceUris.add(key)
        return uri
    }

    const pathResolver = {
        getCacheEpoch: () => 1,
        getMatlabRoot: async (): Promise<string | null> => options.matlabRoot ?? null,
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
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
        }
    } as unknown as PathResolver

    const externalMetadataProvider: ExternalClassMetadataProvider = {
        getMetadata: async (className: string) => {
            const meta = options.externalMetadata?.[className]
            if (meta != null) {
                return {
                    status: 'ok',
                    metadata: {
                        name: meta.name,
                        isAbstract: false,
                        isSealed: meta.isSealed ?? false,
                        restrictsSubclassing: false,
                        directSuperclasses: [],
                        transitiveSuperclasses: meta.transitiveSuperclasses ?? [],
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

    const deps: FieldPathEngineDependencies = {
        fileInfoIndex,
        pathResolver,
        externalMetadataProvider,
        pathEpoch: 1,
        isUriInWorkspace: (uri: string) => workspaceUris.has(canonicalFileKey(uri))
    }

    const tryQuery = async (uri: string, pos: Position) => await findFieldPathUsages({
        targetUri: uri,
        position: pos,
        eligibleKeys,
        failedFiles: [],
        skippedFiles: [],
        workspaceDiscoveryIncomplete: false,
        missingReleaseEnv: false,
        eagerInstantiateNodeLimit: options.eagerInstantiateNodeLimit,
        maxWorkspaceGraphNodes: options.maxWorkspaceGraphNodes,
        deps
    })

    const tryQueryShape = async (uri: string, pos: Position, maxDepth = 4, siteMode: 'sampled' | 'counts' = 'sampled') => await describeStructShape({
        targetUri: uri,
        position: pos,
        maxDepth,
        siteMode,
        eligibleKeys,
        failedFiles: [],
        skippedFiles: [],
        workspaceDiscoveryIncomplete: false,
        missingReleaseEnv: false,
        eagerInstantiateNodeLimit: options.eagerInstantiateNodeLimit,
        maxWorkspaceGraphNodes: options.maxWorkspaceGraphNodes,
        deps
    })

    const buildCache = async () => await buildWorkspaceFieldSolveCache({
        eligibleKeys,
        failedFiles: [],
        skippedFiles: [],
        workspaceDiscoveryIncomplete: false,
        missingReleaseEnv: false,
        eagerInstantiateNodeLimit: options.eagerInstantiateNodeLimit,
        maxWorkspaceGraphNodes: options.maxWorkspaceGraphNodes,
        deps
    })

    const query = async (uri: string, pos: Position) => {
        const result = await tryQuery(uri, pos)
        assert.ok(result.outcome === 'analyzed')
        return result
    }

    const queryShape = async (uri: string, pos: Position, maxDepth = 4, siteMode: 'sampled' | 'counts' = 'sampled') => {
        const result = await tryQueryShape(uri, pos, maxDepth, siteMode)
        assert.ok(result.outcome === 'analyzed')
        return result
    }

    return { addFile, query, queryShape, tryQuery, tryQueryShape, buildCache, deps, eligibleKeys }
}

describe('FieldPathEngine (Wave 9a Soundness & jam-da Fixtures)', () => {
    it('reports every affected category when a producer makes field presence uncertain', async () => {
        const ws = makeWorkspace()
        const source = 'function out = main()\ncfg = struct();\ncfg.value = 3;\ncfg = maybe(cfg);\nout = cfg.value;\nend'
        const uri = ws.addFile('/repo/main.m', source)
        const result = await ws.query(uri, findPos(source, 'value', 1))

        assert.strictEqual(result.unresolvedCandidateCount, 1)
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.category), ['producer'])
        assert.deepStrictEqual(result.coverageCauses, [
            { kind: 'unresolved_candidates', affects: ['producer', 'reader', 'existence_check'] }
        ])
    })

    it('resolves literal and dynamic reads after a long sequence of unrelated writes', async () => {
        const ws = makeWorkspace()
        const source = 'function out = main()\ns = struct(\'value\', 1);\nout = s.value;\nend'
        const uri = ws.addFile('/repo/main.m', source)
        const writes = Array.from({ length: 5000 }, (_, i) => `cfg.option${i} = ${i};`)
        ws.addFile('/repo/other.m', [
            'function out = other(x, key)',
            'cfg = struct(\'value\', 2, \'other\', x);',
            ...writes,
            'a = cfg.value;',
            'b = cfg.(key);',
            'out = [a b];',
            'end'
        ].join('\n'))

        const result = await ws.query(uri, findPos(source, 'value', 1))
        assert.deepStrictEqual(result.readers.map(r => r.expression), ['s.value'])
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.expression), ['cfg.(key)'])
        assert.deepStrictEqual(result.coverageCauses, [{ kind: 'unresolved_candidates', affects: ['reader'] }])
    })

    it('preserves dynamic constructor values and their reader cursors', async () => {
        const cases = [
            { thirdLine: "t = struct('out',s.x);", readerCharacter: 19 },
            { thirdLine: 't = struct(key,s.x);', readerCharacter: 17 },
            { thirdLine: 't = struct(s.name,s.x);', readerCharacter: 20 },
            { thirdLine: 't = struct(key,{s.x});', readerCharacter: 18 },
            { thirdLine: "t = struct(key,s.x,'other',s.z);", readerCharacter: 17 }
        ]
        for (const fixture of cases) {
            const ws = makeWorkspace()
            const source = [
                'function t = consumer(key)',
                "s = struct('x',1,'name','new','z',2);",
                fixture.thirdLine,
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', source)
            const result = await ws.query(uri, Position.create(1, 12))
            assert.deepStrictEqual(result.readers.map(reader => [reader.range.start.line, reader.range.start.character]), [[2, fixture.readerCharacter]])

            const reverse = await ws.query(uri, Position.create(2, fixture.readerCharacter))
            assert.deepStrictEqual(reverse.producers.map(producer => [producer.range.start.line, producer.range.start.character]), [[1, 12]])

            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.fields.x.consumed, 'required')
            assert.strictEqual(shape.fields.x.readers.length, 1)
        }
    })

    it('preserves struct conversion form through attempt-local call selection', async () => {
        const ws = makeWorkspace()
        const source = [
            'function v = consumer(entries)',
            's = struct(entries);',
            'v = s.x;',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/consumer.m', source)
        const result = await ws.tryQuery(uri, Position.create(2, 6))
        assert.ok(result.outcome === 'analyzed', JSON.stringify(result))
        assert.ok(result.unresolvedCandidates.some(candidate => candidate.reason.includes('struct(expr) conversion')))
    })

    it('keeps a skipped workspace override distinct from the built-in on the same cached syntax', async () => {
        const pathMap: Record<string, string> = { setfield: '/repo/private/setfield.m' }
        const ws = makeWorkspace({ pathMap })
        const consumer = [
            'function v = consumer()',
            "s = struct('x',1);",
            "s = setfield(s,'y',2);",
            'v = s.y;',
            'end'
        ].join('\n')
        const helper = [
            'function s = setfield(s,key,val)',
            's.x = val;',
            'end'
        ].join('\n')
        const consumerUri = ws.addFile('/repo/consumer.m', consumer)
        const helperUri = ws.addFile('/repo/private/setfield.m', helper)

        const indexed = await ws.query(consumerUri, findPos(consumer, 'y', 1))
        assert.ok(indexed.producers.every(producer => producer.expression !== 's.x = val;'))

        ws.deps.fileInfoIndex.markFileSkipped(helperUri, 'size limit')
        const skipped = await ws.query(consumerUri, findPos(consumer, 'y', 1))
        assert.strictEqual(skipped.producers.length, 0)
        assert.ok(skipped.unresolvedCandidates.some(candidate => candidate.kind === 'unresolved_call_edge'))
        assert.ok(skipped.skippedFiles.includes(helperUri))

        delete pathMap.setfield
        const builtin = await ws.query(consumerUri, findPos(consumer, 'y', 1))
        assert.ok(builtin.producers.some(producer => producer.range.start.line === 2 && producer.syntaxKind === 'setfield_literal'))
    })

    it('recomputes constructor cell proofs from the selected zeros target', async () => {
        const pathMap: Record<string, string> = { zeros: '/repo/private/zeros.m' }
        const ws = makeWorkspace({ pathMap })
        const source = [
            'function v = consumer()',
            "s = struct('x',zeros(1,2));",
            'v = [s.x];',
            'end'
        ].join('\n')
        const helper = [
            'function v = zeros(a,b)',
            'v = {a,b};',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/consumer.m', source)
        ws.addFile('/repo/private/zeros.m', helper)

        const overridden = await ws.query(uri, findPos(source, 'x', 1))
        assert.ok(overridden.unresolvedCandidates.some(candidate => candidate.kind === 'non_scalar_indexing'))
        const overriddenShape = await ws.queryShape(uri, Position.create(1, 0))
        assert.ok(overriddenShape.unresolvedCandidates.some(candidate => candidate.kind === 'non_scalar_indexing'))
        assert.ok(overriddenShape.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))

        delete pathMap.zeros
        const builtin = await ws.query(uri, findPos(source, 'x', 1))
        assert.ok(!builtin.unresolvedCandidates.some(candidate => candidate.kind === 'non_scalar_indexing'))
        const builtinShape = await ws.queryShape(uri, Position.create(1, 0))
        assert.ok(!builtinShape.unresolvedCandidates.some(candidate => candidate.kind === 'non_scalar_indexing'))
    })

    it('stops eager operands at a mandatory throw but keeps deferred and short-circuit controls reachable', async () => {
        for (const assignment of [
            "t = setfield(s,'y',mustFail());",
            "t = struct('y',mustFail());"
        ]) {
            const ws = makeWorkspace({ pathMap: { mustFail: '/repo/mustFail.m' } })
            const consumer = [
                'function v = consumer(cond)',
                "s = struct('y',1);",
                'if cond',
                assignment,
                's.y = 3;',
                'end',
                'v = s.y;',
                'end'
            ].join('\n')
            const helper = "function v = mustFail()\nerror('halt');\nend"
            const uri = ws.addFile('/repo/consumer.m', consumer)
            ws.addFile('/repo/mustFail.m', helper)
            const result = await ws.query(uri, findPos(consumer, 'y', 3))
            assert.ok(!result.producers.some(producer => producer.range.start.line === 4))
            assert.ok(result.producers.some(producer => producer.range.start.line === 1))
        }

        for (const assignment of ['t = @()mustFail();', 't = false && mustFail();', 't = true || mustFail();']) {
            const ws = makeWorkspace({ pathMap: { mustFail: '/repo/mustFail.m' } })
            const consumer = [
                'function v = consumer()',
                "s = struct('y',1);",
                assignment,
                's.y = 3;',
                'v = s.y;',
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', consumer)
            ws.addFile('/repo/mustFail.m', "function v = mustFail()\nerror('halt');\nend")
            const result = await ws.query(uri, findPos(consumer, 'y', 2))
            assert.ok(result.producers.some(producer => producer.range.start.line === 3), assignment)
        }
    })

    it('evaluates mandatory logical operands eagerly before a catch', async () => {
        for (const condition of ['true & mustFail()', 'false | mustFail()', 'true && mustFail()', 'false || mustFail()']) {
            const ws = makeWorkspace({ pathMap: { mustFail: '/repo/mustFail.m' } })
            const source = [
                'function v = consumer()',
                "s = struct('y',1);",
                'try',
                `if ${condition}`,
                's.y = 3;',
                'end',
                'catch',
                'v = s.y;',
                'end',
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', source)
            ws.addFile('/repo/mustFail.m', "function v = mustFail()\nerror('halt');\nend")
            const result = await ws.query(uri, Position.create(7, 6))
            assert.ok(!result.producers.some(producer => producer.range.start.line === 4), condition)
            assert.ok(result.producers.some(producer => producer.range.start.line === 1), condition)
        }
    })

    it('propagates mandatory control-expression throws through helper summaries', async () => {
        for (const control of ['if mustFail()', 'while mustFail()', 'switch mustFail()']) {
            const ws = makeWorkspace({ pathMap: { mustFail: '/repo/mustFail.m' } })
            const helperBody = control.startsWith('switch')
                ? [control, 'case 1', "disp('never');", 'end']
                : [control, "disp('never');", 'end']
            const source = [
                'function v = consumer()',
                "s = struct('y',1);",
                'try',
                'stopInControl();',
                's.y = 3;',
                'catch',
                'v = s.y;',
                'end',
                'end',
                'function stopInControl()',
                ...helperBody,
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', source)
            ws.addFile('/repo/mustFail.m', "function v = mustFail()\nerror('halt');\nend")
            const result = await ws.query(uri, Position.create(6, 6))
            assert.ok(!result.producers.some(producer => producer.range.start.line === 4), control)
            assert.ok(result.producers.some(producer => producer.range.start.line === 1), control)
        }
    })

    it('invalidates persistent initialization after a nested throwing operand', async () => {
        const ws = makeWorkspace({ pathMap: { mustFail: '/repo/mustFail.m' } })
        const source = [
            'function v = consumer()',
            'persistent s',
            'if isempty(s)',
            "s = struct('y',1);",
            "t = setfield(s,'y',mustFail());",
            's.y = 3;',
            'end',
            'v = s.y;',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/consumer.m', source)
        ws.addFile('/repo/mustFail.m', "function v = mustFail()\nerror('halt');\nend")
        const result = await ws.tryQuery(uri, Position.create(7, 6))
        assert.ok(result.outcome === 'analyzed', JSON.stringify(result))
        assert.ok(result.unresolvedCandidates.some(candidate => candidate.kind === 'mutated_persistent_storage'))
        assert.ok(!result.producers.some(producer => producer.range.start.line === 5))
    })

    it('preserves pre-throw reads and catch state without evaluating later operands', async () => {
        const ws = makeWorkspace({
            pathMap: { combine: '/repo/combine.m', mustFail: '/repo/mustFail.m' }
        })
        const source = [
            'function v = consumer()',
            "s = struct('x',1,'z',2);",
            'try',
            '[a,b] = combine(s.x,mustFail(),s.z);',
            'catch',
            'v = s.x;',
            'end',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/consumer.m', source)
        ws.addFile('/repo/combine.m', 'function v = combine(varargin)\nv = 1;\nend')
        ws.addFile('/repo/mustFail.m', "function v = mustFail()\nerror('halt');\nend")

        const x = await ws.query(uri, Position.create(1, 12))
        assert.deepStrictEqual(x.readers.map(reader => [reader.range.start.line, reader.range.start.character]), [[3, 18], [5, 6]])
        const z = await ws.query(uri, Position.create(1, 18))
        assert.strictEqual(z.readers.length, 0)

        const dynamicWs = makeWorkspace({ pathMap: { mustFail: '/repo/mustFail.m' } })
        const dynamicSource = [
            'function v = consumer()',
            "s = struct('x',1);",
            'try',
            's.(mustFail()) = 3;',
            'catch',
            'v = s.x;',
            'end',
            'end'
        ].join('\n')
        const dynamicUri = dynamicWs.addFile('/repo/consumer.m', dynamicSource)
        dynamicWs.addFile('/repo/mustFail.m', "function v = mustFail()\nerror('halt');\nend")
        const dynamic = await dynamicWs.query(dynamicUri, Position.create(1, 12))
        assert.deepStrictEqual(dynamic.readers.map(reader => [reader.range.start.line, reader.range.start.character]), [[5, 6]])
    })

    it('does not apply built-in caller workspace effects to returning workspace overrides', async () => {
        for (const calleeName of ['assignin', 'evalin']) {
            const pathMap: Record<string, string> = { [calleeName]: `/repo/private/${calleeName}.m` }
            const ws = makeWorkspace({ pathMap })
            const call = calleeName === 'assignin'
                ? "assignin('caller','cfg',struct('x',99));"
                : "evalin('caller','cfg.x');"
            const consumer = [
                'function v = consumer()',
                "cfg = struct('x',1);",
                'step();',
                'v = cfg.x;',
                'end',
                'function step()',
                call,
                'end'
            ].join('\n')
            const helper = calleeName === 'assignin'
                ? "function varargout = assignin(varargin)\ndisp('ok');\nend"
                : 'function v = evalin(varargin)\nv = 1;\nend'
            const uri = ws.addFile('/repo/consumer.m', consumer)
            ws.addFile(`/repo/private/${calleeName}.m`, helper)

            const overridden = await ws.query(uri, findPos(consumer, 'x', 1))
            assert.ok(!overridden.unresolvedCandidates.some(candidate => candidate.kind === 'eval_or_assignin_taint'))

            delete pathMap[calleeName]
            const builtin = await ws.query(uri, findPos(consumer, 'x', 1))
            assert.ok(builtin.unresolvedCandidates.some(candidate => candidate.kind === 'eval_or_assignin_taint'))
        }
    })

    it('keeps overlapping unlinked field reads when querying a nested path', async () => {
        const ws = makeWorkspace()
        const source = [
            'function out = main()',
            'cfg = struct();',
            'cfg.radio.value = 1;',
            'out = cfg.radio.value;',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/main.m', source)
        ws.addFile('/repo/other.m', [
            'function out = other(x, key)',
            'a = x.misc;',
            'b = x.(key);',
            'c = x.value;',
            'out = x.radio;',
            'end'
        ].join('\n'))

        const result = await ws.query(uri, findPos(source, 'value', 1))
        assert.deepStrictEqual(result.readers.map(r => r.expression), ['cfg.radio.value'])
        assert.deepStrictEqual(result.unresolvedCandidates.map(c => c.expression), ['x.(key)', 'x.value', 'x.radio'])
        assert.deepStrictEqual(result.coverageCauses, [{ kind: 'unresolved_candidates', affects: ['reader'] }])
    })

    it('distinguishes possible consumers and producers on either side of an unresolved call', async () => {
        const ws = makeWorkspace()
        const source = [
            'function out = main()',
            'cfg = struct(\'value\', 1);',
            'cfg = externalIdentity(cfg);',
            'out = cfg;',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/main.m', source)
        const other = ws.addFile('/repo/other.m', [
            'function y = other(x)',
            'fixed = struct(\'value\', 3);',
            'a = fixed.value;',
            't = struct(\'sub\', x);',
            'b = t.sub.value;',
            'c = isfield(x, \'value\');',
            'x.value = 2;',
            'y = x;',
            'end'
        ].join('\n'))

        const input = await ws.queryShape(uri, findPos(source, 'cfg', 0))
        assert.deepStrictEqual(input.coverageCauses, [{ kind: 'unresolved_candidates', affects: ['consumed'] }])
        assert.deepStrictEqual(input.unresolvedCandidates.filter(c => c.uri === other).map(c => [c.category, c.expression]), [
            ['reader', 't.sub.value'],
            ['existence_check', 'isfield(x, \'value\')']
        ])

        const output = await ws.queryShape(uri, findPos(source, 'cfg', 3))
        assert.deepStrictEqual(output.coverageCauses, [{ kind: 'unresolved_candidates', affects: ['produced'] }])
        assert.deepStrictEqual(output.unresolvedCandidates.filter(c => c.uri === other).map(c => [c.category, c.expression]), [
            ['producer', 'x.value = 2']
        ])
    })

    it('attributes a misdirected lookup to the requested file in both field queries', async () => {
        const ws = makeWorkspace()
        const text = 'function cfg = config()\ncfg = struct();\ncfg.value = 1;\nend'
        const uri = ws.addFile('/repo/config.m', text)
        const otherKey = canonicalFileKey(ws.addFile('/repo/other.m', 'function other()\nend'))
        const entry = ws.deps.fileInfoIndex.getEntryByCanonicalKey(canonicalFileKey(uri))!
        for (const status of ['ok', 'skippedSizeLimit'] as const) {
            ws.deps.fileInfoIndex.getEntryByCanonicalKey = key => key === otherKey ? { ...entry, status } : entry
            const usages = await ws.query(uri, findPos(text, 'value'))
            const shape = await ws.queryShape(uri, findPos(text, 'cfg'))
            for (const result of [usages, shape]) {
                assert.deepStrictEqual(result.failedFiles.map(path => canonicalFileKey(path)), [otherKey])
                assert.deepStrictEqual(result.skippedFiles, [])
                assert.ok(result.coverageCauses.some(cause => cause.kind === 'failed_files'))
            }
        }
    })

    it('resolves clean cross-file CFO producer/reader/existenceChecks as complete while isolating disjoint meta.channel', async () => {
        const cfgSrc = [
            'function cfg = iqScenarioConfig()',
            'cfg = struct();',
            'cfg.channel = struct();',
            'cfg.channel.cfoMaxCyclesPerSample = 0.025;',
            'end'
        ].join('\n')
        const genSrc = [
            'function [y, meta] = generateGroupBatch(cfg)',
            'if ~isfield(cfg.channel, \'cfoMaxCyclesPerSample\')',
            '    fail(\'missing cfo\');',
            'end',
            'cfoMax = cfg.channel.cfoMaxCyclesPerSample;',
            'meta = struct();',
            'meta.channel = struct(\'cfoMaxCyclesPerSample\', 99);',
            'y = cfoMax + meta.channel.cfoMaxCyclesPerSample;',
            'end',
            'function fail(msg)',
            'error(\'aa:Err\', msg);',
            'end'
        ].join('\n')
        const callerSrc = [
            'function runIt()',
            'cfg = iqScenarioConfig();',
            '[~, ~] = aa.generateGroupBatch(cfg);',
            'end'
        ].join('\n')

        const ws = makeWorkspace({
            pathMap: {
                iqScenarioConfig: '/repo/config/iqScenarioConfig.m',
                'aa.generateGroupBatch': '/repo/src/+aa/generateGroupBatch.m'
            }
        })
        const cfgUri = ws.addFile('/repo/config/iqScenarioConfig.m', cfgSrc)
        const genUri = ws.addFile('/repo/src/+aa/generateGroupBatch.m', genSrc, 'aa')
        ws.addFile('/repo/runIt.m', callerSrc)

        const res = await ws.query(genUri, findPos(genSrc, 'cfoMaxCyclesPerSample', 1))
        assert.deepStrictEqual(res.coverageCauses, [])
        assert.strictEqual(res.unresolvedCandidateCount, 0)

        // Single producer from iqScenarioConfig.m (disjoint meta.channel is NOT included!)
        assert.strictEqual(res.producers.length, 1)
        assert.strictEqual(res.producers[0].uri, cfgUri)
        assert.strictEqual(res.producers[0].range.start.line, 3)

        // Single reader at line 4 (disjoint meta.channel read at line 7 is NOT included!)
        assert.strictEqual(res.readers.length, 1)
        assert.strictEqual(res.readers[0].uri, genUri)
        assert.strictEqual(res.readers[0].range.start.line, 4)

        // Single existence check at line 1
        assert.strictEqual(res.existenceChecks.length, 1)
        assert.strictEqual(res.existenceChecks[0].range.start.line, 1)
    })

    it('isolates value-copy mutations (cfgNoGuard = cfg) and linear intermediate versions (x = s; s.b = 2; y = s)', async () => {
        const src = [
            'function testCopies()',
            'cfg = struct();',
            'cfg.waveform.guardSymbols = 16;',
            'v1 = cfg.waveform.guardSymbols;',
            'cfgNoGuard = cfg;',
            'cfgNoGuard.waveform.guardSymbols = 0;',
            'v2 = cfgNoGuard.waveform.guardSymbols;',
            'end'
        ].join('\n')
        const linearSrc = [
            'function testLinear()',
            's = struct();',
            's.a = 1;',
            'x = s;',
            'r1 = x.a;',
            's.b = 2;',
            'y = s;',
            'r2 = y.a;',
            'end'
        ].join('\n')

        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/testCopies.m', src)
        const linUri = ws.addFile('/repo/testLinear.m', linearSrc)

        // Querying v1 = cfg.waveform.guardSymbols must NOT include cfgNoGuard write (line 5) as producer
        // and must NOT include v2 = cfgNoGuard.waveform.guardSymbols (line 6) as reader!
        const rCfg = await ws.query(uri, findPos(src, 'guardSymbols', 1))
        assert.deepStrictEqual(rCfg.coverageCauses, [])
        assert.deepStrictEqual(rCfg.producers.map(p => p.range.start.line), [2])
        assert.deepStrictEqual(rCfg.readers.map(r => r.range.start.line), [3])

        // Querying v2 = cfgNoGuard.waveform.guardSymbols sees ONLY line 5 as producer and line 6 as reader
        const rNoGuard = await ws.query(uri, findPos(src, 'guardSymbols', 3))
        assert.deepStrictEqual(rNoGuard.coverageCauses, [])
        assert.deepStrictEqual(rNoGuard.producers.map(p => p.range.start.line), [5])
        assert.deepStrictEqual(rNoGuard.readers.map(r => r.range.start.line), [6])

        // Linear intermediate version counterexample: querying `s` after `s.b = 2` (at `y = s` / `y.a`)
        // must NOT pull earlier `x = s` reads into `y`'s version-preserving slice!
        // Note: querying `y.a` is a leaf query (s.b is disjoint from `a`), whereas querying intermediate `s.b` vs `s` stops at overlapping `s.b = 2`.
        const rY = await ws.query(linUri, findPos(linearSrc, 'b', 0))
        assert.deepStrictEqual(rY.coverageCauses, [])
        assert.deepStrictEqual(rY.producers.map(p => p.range.start.line), [5])
        assert.strictEqual(rY.readers.some(r => r.range.start.line === 4), false)
    })

    it('enforces prefix overwrite kill (TestGroupGenerator.m:122-130) and subvalue prefix drop (follower = cfg.jammer.follower)', async () => {
        const genSrc = [
            'function out = generateGroupBatch(cfg)',
            'out = 0;',
            'if isfield(cfg.jammer, \'follower\')',
            '    follower = cfg.jammer.follower;',
            '    if isfield(follower, \'onsetDelaySymbols\')',
            '        out = follower.onsetDelaySymbols;',
            '    end',
            'end',
            'end'
        ].join('\n')
        const testSrc = [
            'function testFollower()',
            'cfg = struct();',
            'cfg.jammer = struct(\'type\', "nb");',
            'cfg.jammer.follower = struct(\'onsetDelaySymbols\', [10 30]);',
            'a = generateGroupBatch(cfg);',
            'cfg.jammer = struct(\'type\', "full");',
            'b = generateGroupBatch(cfg);',
            'end'
        ].join('\n')
        const ws = makeWorkspace({
            pathMap: { generateGroupBatch: '/repo/generateGroupBatch.m' }
        })
        const genUri = ws.addFile('/repo/generateGroupBatch.m', genSrc)
        const testUri = ws.addFile('/repo/testFollower.m', testSrc)

        // Querying follower.onsetDelaySymbols traces back across prefix drop to testFollower line 3!
        const res = await ws.query(genUri, findPos(genSrc, 'onsetDelaySymbols', 1))
        assert.deepStrictEqual(res.coverageCauses, [])
        assert.strictEqual(res.producers.length, 1)
        assert.strictEqual(res.producers[0].uri, testUri)
        assert.strictEqual(res.producers[0].range.start.line, 3)

        // Querying cfg.jammer.follower directly AFTER the overwrite at line 5:
        const test2Src = [
            'function testOverwriteKill()',
            'cfg = struct();',
            'cfg.jammer.follower = struct(\'onsetDelaySymbols\', 10);',
            'cfg.jammer = struct(\'type\', "full");',
            'v = cfg.jammer.follower;',
            'end'
        ].join('\n')
        const ws2 = makeWorkspace()
        const u2 = ws2.addFile('/repo/testOverwriteKill.m', test2Src)
        const resKill = await ws2.query(u2, findPos(test2Src, 'follower', 1))
        // Overwriting cfg.jammer at line 3 KILLED line 2!
        assert.strictEqual(resKill.producers.some(p => p.range.start.line === 2), false)
    })

    it('isolates validateModel return replacement via shared persistent init group without leaking input writes', async () => {
        const modelSrc = [
            'function model = iqScenarioModel()',
            'model = struct();',
            'model.name = "aa.iq.scenario-model";',
            'model.version = "2.0.0";',
            'end'
        ].join('\n')
        const valSrc = [
            'function model = validateModel(model)',
            'persistent expected expectedNames',
            'if isempty(expected)',
            '    expected = iqScenarioModel();',
            '    expectedNames = fieldnames(expected);',
            'end',
            'if isstring(model.name)',
            '    model = expected;',
            '    return',
            'end',
            'model = expected;',
            'end'
        ].join('\n')
        const callerSrc = [
            'function useValidated()',
            'inputModel = struct();',
            'inputModel.name = "untrusted";',
            'validated = validateModel(inputModel);',
            'n = validated.name;',
            'end'
        ].join('\n')
        const ws = makeWorkspace({
            pathMap: {
                iqScenarioModel: '/repo/iqScenarioModel.m',
                validateModel: '/repo/validateModel.m'
            }
        })
        const modelUri = ws.addFile('/repo/iqScenarioModel.m', modelSrc)
        ws.addFile('/repo/validateModel.m', valSrc)
        const callerUri = ws.addFile('/repo/useValidated.m', callerSrc)

        const res = await ws.query(callerUri, findPos(callerSrc, 'name', 1))
        // Producer of validated.name MUST be iqScenarioModel.m line 2 ONLY — NOT inputModel.name!
        assert.strictEqual(res.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.strictEqual(res.producers.length, 1)
        assert.strictEqual(res.producers[0].uri, modelUri)
        assert.strictEqual(res.producers[0].range.start.line, 2)
        // existenceChecks is partial because validateModel calls fieldnames(expected)
        assert.strictEqual(res.coverageCauses.some(cause => cause.affects.includes('existence_check')), true)
    })

    it('distinguishes match roles for usages and conditional reads for shapes at one helper call', async () => {
        const ws = makeWorkspace()
        const src = [
            'function cfg = demo(flag)',
            'cfg = struct(\'value\', struct(\'part\', 1));',
            'y = readKey(cfg, \'value\', flag);',
            'end',
            'function y = readKey(s, key, flag)',
            'y = s.(key);',
            'if flag',
            '    y = s.(key);',
            'end',
            'z = s.value.part;',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/demo.m', src)

        const usage = await ws.query(uri, findPos(src, 'value', 1))
        const reads = usage.readers.filter(site => site.syntaxKind === 'helper_read')
        assert.deepStrictEqual(reads.map(site => [site.matchRole, site.conditional]), [
            ['exact', false],
            ['descendant_access', false]
        ])

        const shape = await ws.queryShape(uri, findPos(src, 'cfg', 0))
        const sites = shape.fields.value.readers
        assert.deepStrictEqual(sites.map(site => site.conditional), [false, true])
        assert.deepStrictEqual(sites.map(site => site.range), reads.map(site => site.range))
    })

    it('specializes 1-level literal-key helpers (getField & copyConfiguredKnobs -> copyKnobs)', async () => {
        const jammerSrc = [
            'function y = generateJammerBatch(jammerCfg)',
            'ov = getField(jammerCfg, \'overlapFraction\', 0.5);',
            'y = ov;',
            'end',
            'function value = getField(source, fieldName, defaultValue)',
            'if isfield(source, fieldName)',
            '    value = source.(fieldName);',
            'else',
            '    value = defaultValue;',
            'end',
            'end'
        ].join('\n')
        const normSrc = [
            'function jammer = normalizeSpec(cfg)',
            'jammer = struct(\'type\', "nb");',
            'jammer = copyConfiguredKnobs(jammer, cfg.jammer, \'tone\');',
            'end',
            'function dst = copyConfiguredKnobs(dst, cfgJammer, fieldName)',
            'if isfield(cfgJammer, fieldName)',
            '    src = cfgJammer.(fieldName);',
            '    dst = copyKnobs(dst, src);',
            'end',
            'end',
            'function dst = copyKnobs(dst, src)',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    dst.(fn{fi}) = src.(fn{fi});',
            'end',
            'end'
        ].join('\n')
        const mainSrc = [
            'function main()',
            'cfg = struct();',
            'cfg.jammer.tone = struct(\'overlapFraction\', 0.25);',
            'j = normalizeSpec(cfg);',
            'y = generateJammerBatch(cfg.jammer.tone);',
            'end'
        ].join('\n')

        const ws = makeWorkspace({
            pathMap: {
                generateJammerBatch: '/repo/generateJammerBatch.m',
                normalizeSpec: '/repo/normalizeSpec.m'
            }
        })
        const jUri = ws.addFile('/repo/generateJammerBatch.m', jammerSrc)
        const nUri = ws.addFile('/repo/normalizeSpec.m', normSrc)
        const mUri = ws.addFile('/repo/main.m', mainSrc)

        const helper = await ws.queryShape(jUri, findPos(jammerSrc, 'source'))
        assert.deepStrictEqual(helper.coverageCauses.find(c => c.kind === 'analysis_incomplete'), {
            kind: 'analysis_incomplete', affects: ['consumed']
        })

        // Querying 'overlapFraction' at getField call site resolves producer in main.m + helper_read + helper_existence_check!
        const resGet = await ws.query(jUri, findPos(jammerSrc, 'overlapFraction', 0))
        assert.strictEqual(resGet.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.strictEqual(resGet.producers.length, 1)
        assert.strictEqual(resGet.producers[0].uri, mUri)
        assert.ok(resGet.readers.some(r => r.syntaxKind === 'helper_read' && r.viaHelper === 'generateJammerBatch/getField'))
        assert.ok(resGet.existenceChecks.some(e => e.syntaxKind === 'helper_existence_check' && e.viaHelper === 'generateJammerBatch/getField'))

        // Querying cfg.jammer.tone at copyConfiguredKnobs resolves cleanly across canonical copyKnobs struct_merge!
        const resKnobs = await ws.query(nUri, findPos(normSrc, 'tone', 0))
        assert.ok(resKnobs.readers.some(r => r.syntaxKind === 'helper_read' && r.viaHelper === 'normalizeSpec/copyConfiguredKnobs'))
        assert.ok(resKnobs.existenceChecks.some(e => e.syntaxKind === 'helper_existence_check' && e.viaHelper === 'normalizeSpec/copyConfiguredKnobs'))
        assert.strictEqual(resKnobs.coverageCauses.some(cause => cause.affects.includes('reader')), false)
        assert.strictEqual(resKnobs.coverageCauses.some(cause => cause.affects.includes('existence_check')), false)

        // Non-canonical copyKnobs (e.g., `2:numel(fn)` or escaped `fn`) must STILL fail closed to partial!
        const nonCanonNormSrc = normSrc.replace('1:numel(fn)', '2:numel(fn)')
        const wsNonCanon = makeWorkspace({
            pathMap: {
                generateJammerBatch: '/repo/generateJammerBatch.m',
                normalizeSpec: '/repo/normalizeSpec.m'
            }
        })
        wsNonCanon.addFile('/repo/generateJammerBatch.m', jammerSrc)
        const nUriBad = wsNonCanon.addFile('/repo/normalizeSpec.m', nonCanonNormSrc)
        wsNonCanon.addFile('/repo/main.m', mainSrc)
        const resKnobsBad = await wsNonCanon.query(nUriBad, findPos(nonCanonNormSrc, 'tone', 0))
        assert.strictEqual(resKnobsBad.coverageCauses.some(cause => cause.affects.includes('reader')), true)
        assert.strictEqual(resKnobsBad.coverageCauses.some(cause => cause.affects.includes('existence_check')), true)
    })

    it('resolves constant field writes on a copy and separates independent jsondecode from dependent externalIdentity', async () => {
        const src = [
            'function testDisjointAndDynamic()',
            'schema = jsondecode(fileread(\'schema.json\'));',
            'sName = schema.name;',
            'model = struct();',
            'model.name = "v2";',
            'r = model.name;',
            'mut = model;',
            'fn = \'name\';',
            'mut.(fn) = "changed";',
            'end'
        ].join('\n')
        const depSrc = [
            'function testDependentExternal()',
            'cfg = struct();',
            'cfg.alpha = 1;',
            'cfg2 = externalIdentity(cfg);',
            'v = cfg2.alpha;',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const u1 = ws.addFile('/repo/testDisjointAndDynamic.m', src)
        const u2 = ws.addFile('/repo/testDependentExternal.m', depSrc)

        const r1 = await ws.query(u1, findPos(src, 'name', 2))
        assert.strictEqual(r1.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.strictEqual(r1.producers.length, 1)
        assert.deepStrictEqual(r1.coverageCauses, [])
        const dynamic = src.replace('testDisjointAndDynamic()', 'testDisjointAndDynamic(fn)').replace("fn = 'name';", '')
        const unknown = makeWorkspace()
        const uri = unknown.addFile('/repo/testDisjointAndDynamic.m', dynamic)
        const partial = await unknown.query(uri, findPos(dynamic, 'name', 2))
        assert.ok(partial.coverageCauses.some(cause => cause.affects.includes('reader')))
        assert.strictEqual(r1.unresolvedCandidates.some(c => c.expression.includes('schema.name')), false)

        // Dependent external API `externalIdentity(cfg)` must NOT be treated as disjoint!
        const r2 = await ws.query(u2, findPos(depSrc, 'alpha', 1))
        assert.strictEqual(r2.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(r2.unresolvedCandidates.some(c => c.kind === 'unresolved_call_edge'))
    })

    it('keeps numeric validation separate from an unresolved call that can inspect fields', async () => {
        for (const callee of ['fix', 'isvector', 'externalValidator']) {
            const src = [
                'function result = validateInput(cfg)',
                'value = cfg.limit;',
                'result = ' + callee + '(value);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/validateInput.m', src)
            const result = await ws.queryShape(uri, findPos(src, 'cfg', 0))
            assert.strictEqual(result.unresolvedCandidates.some(c => c.kind === 'unresolved_call_edge'), callee === 'externalValidator')
        }
    })

    it('binds a converted local field key and drops it after a conditional overwrite', async () => {
        for (const branch of ['', 'if change, key = userKey; end']) {
            const src = [
                'function y = lookup(change, userKey)',
                "s = struct('rate', 4);",
                "name = 'rate';",
                'key = char(name);',
                branch,
                'y = s.(key);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/lookup.m', src)
            const r = await ws.query(uri, findPos(src, 'rate'))
            assert.strictEqual(r.coverageCauses.some(c => c.affects.includes('reader')), branch !== '')
            if (!branch) assert.deepStrictEqual(r.readers.map(reader => reader.expression), ['s.(key)'])
        }
    })

    it('keeps a constant varargin field key only when the supplying calls bound its name', async () => {
        for (const extra of ['', 'y = readKey(s, name);', 'y = readKey(s, args{:});']) {
            const src = [
                'function y = lookup(name, args)',
                "s = struct('rate', 4);",
                "y = readKey(s, 'rate');",
                extra,
                'end',
                'function v = readKey(p, varargin)',
                'key = char(varargin{1});',
                'v = p.(key);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/lookup.m', src)
            const r = await ws.query(uri, findPos(src, 'rate'))
            assert.strictEqual(r.coverageCauses.some(c => c.affects.includes('reader')), extra !== '', extra)
            if (!extra) assert.deepStrictEqual(r.readers.map(reader => reader.expression), ['p.(key)'])
        }
    })

    it('traces a consumer through a selected varargin input and varargout result', async () => {
        const src = [
            'function z = lookup()',
            "x = struct('rate', 1);",
            "y = struct('rate', 2);",
            "[~, a] = choose('right', x, y);",
            "[~, b] = choose('left', x, y);",
            'z = a.rate + b.rate;',
            'end',
            'function varargout = choose(action, varargin)',
            'switch action',
            "case 'right'",
            '    varargout = {varargin{1}, varargin{2}};',
            'otherwise',
            '    varargout = {varargin{2}, varargin{1}};',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/lookup.m', src)
        for (const [i, expected] of [2, 1].entries()) {
            const r = await ws.query(uri, findPos(src, 'rate', i + 2))
            assert.deepStrictEqual(r.producers.map(site => site.range.start.line), [expected])
        }
    })

    it('keeps required and optional membership checks on the argument at each validation call', async () => {
        const text = [
            'function s = example(extra)',
            "s = struct('rate', 1, 'tone', 2);",
            "check(s, {'rate'}, {'tone'}, 'record');",
            "other = struct('gain', 1);",
            "check(other, {'gain'}, {}, 'other');",
            'end',
            'function check(value, must, may, label)',
            'names = fieldnames(value);',
            'demand(all(ismember(must, names)) && ...',
            '    all(ismember(names, [must, may])), label);',
            'end',
            'function demand(ok, label)',
            'if ~ok',
            "    error('test:fields', label);",
            'end',
            'end'
        ].join('\n')
        for (const sample of [
            text,
            text.replace("{'tone'},", 'extra,'),
            text.replace("other, {'gain'}, {}", "other, {'gain'}, extra"),
            text.replace('all(ismember(must, names))', 'any(ismember(must, names))'),
            text.replace("check(other, {'gain'}, {}, 'other');", "f = @check; f(other, {'gain'}, extra, 'other');"),
            text.replace('&&', '||'),
            text.replace('if ~ok', 'if ok'),
            text.replace('names, [must, may]', 'must, [names, may]'),
            text.replace("error('test:fields', label);", 'return;'),
            text.replace('names = fieldnames(value);', 'names = fieldnames(value);\ndisp(names);')
        ]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/example.m', sample)
            const result = await ws.queryShape(uri, Position.create(1, 0))
            if (sample === text) {
                assert.deepStrictEqual(result.unresolvedCandidates, [])
                assert.deepStrictEqual(Object.keys(result.fields).sort(), ['rate', 'tone'])
                for (const name of ['rate', 'tone']) {
                    assert.deepStrictEqual(result.fields[name].existenceChecks.map(c => c.range.start.line), [2])
                }
                const other = await ws.queryShape(uri, Position.create(3, 0))
                assert.deepStrictEqual(Object.keys(other.fields), ['gain'])
                assert.deepStrictEqual(other.fields.gain.existenceChecks.map(c => c.range.start.line), [4])
            } else {
                assert.ok(result.unresolvedCandidates.some(c => c.kind === 'fieldnames_introspection'), sample)
            }
        }
    })

    it('reports each finite fieldnames key at the reader without adding unrelated fields', async () => {
        const source = [
            'function y = describe()',
            "s = struct('rate', 4, 'speed', 5);",
            'names = fieldnames(s);',
            'for i = 1:numel(names)',
            '    y = s.(names{i});',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/describe.m', source)
        const shape = await ws.queryShape(uri, Position.create(1, 0))
        for (const key of ['rate', 'speed']) {
            assert.deepStrictEqual(shape.fields[key].readers.map(s => s.expression), ['s.(names{i})'])
            assert.deepStrictEqual(shape.fields[key].existenceChecks.map(s => s.expression), ['fieldnames(s)'])
        }
        assert.deepStrictEqual(shape.unresolvedCandidates, [])
    })

    it('binds a fieldnames loop to its own keys, including through a recursive name alias', async () => {
        const source = [
            'function y = serialize()',
            "s = struct('child', struct('rate', 2));",
            'y = encode(s);',
            'end',
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/serialize.m', source)
        const r = await ws.queryShape(uri, Position.create(1, 0))
        assert.deepStrictEqual(r.fields.child.readers.map(s => s.expression), ['value.(key)'])
        assert.deepStrictEqual(r.fields.child.children?.rate.readers.map(s => s.expression), ['value.(key)'])
        const other = makeWorkspace()
        const changed = source.replace('keys = fieldnames(value)', 'keys = fieldnames(otherValue())')
        const uri2 = other.addFile('/repo/serialize.m', changed)
        const res = await other.queryShape(uri2, Position.create(1, 0))
        assert.strictEqual(res.fields.child.readers.length, 0)
        assert.ok(res.unresolvedCandidates.some(c => c.kind === 'dynamic_field_access'))
    })

    it('retains conditional recursive reads when one possible value has no known origin', async () => {
        const src = [
            'function s = serialize(flag)',
            'if flag',
            "    obj = struct('gain', 1);",
            'else',
            '    obj = fromOutside();',
            'end',
            's = struct();',
            's.item = obj;',
            'encode(s);',
            'end',
            'function encode(v)',
            'if isstruct(v)',
            '    names = fieldnames(v);',
            '    for k = 1:numel(names)',
            '        encode(v.(names{k}));',
            '    end',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/serialize.m', src)
        const shape = await ws.queryShape(uri, Position.create(7, 0))
        const gain = shape.fields.item.children?.gain
        assert.deepStrictEqual(gain?.readers.map(s => [s.expression, s.conditional]), [['v.(names{k})', true]])
        assert.strictEqual(gain?.existenceChecks.length, 1)
        assert.notStrictEqual(gain?.produced, 'always')
        assert.ok(shape.coverageCauses.length > 0)
    })

    it('keeps projected constructor values separate across calls and across two outputs', async () => {
        const src = [
            'function [s, other] = build()',
            'a.rate = 2;',
            'b.rate = {1,2};',
            '[s, ignored] = pack(a);',
            '[other, alsoIgnored] = pack(b);',
            'end',
            'function [result, raw] = pack(input)',
            "result = struct('rate', input.rate);",
            'raw = input;',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/build.m', src)
        const plain = await ws.queryShape(uri, findPos(src, 's, other'))
        const cells = await ws.queryShape(uri, findPos(src, 'other'))
        assert.strictEqual(plain.fields.rate.produced, 'always')
        assert.deepStrictEqual(plain.coverageCauses, [])
        assert.ok(cells.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing'))
    })

    it('recognizes guarded choices from an immutable list without resolving unknown selectors', async () => {
        const src = [
            'function s = run()',
            "s = struct('red', 1, 'blue', 2);",
            "names = {'red', 'blue'};",
            'unknown = setdiff(fieldnames(s), names);',
            'if ~isempty(unknown)',
            "    error('unexpected');",
            'end',
            'for k = 1:numel(names)',
            '    key = names{k};',
            '    if isfield(s, key)',
            '        disp(s.(key));',
            '    end',
            'end',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace("error('unexpected')", "disp('unexpected')"), src.replace('names{k}', 'externalKey()')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/run.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            if (sample === src) {
                assert.ok(shape.fields.blue.readers.some(o => o.expression === 's.(key)' && o.conditional))
                assert.ok(shape.fields.red.existenceChecks.some(o => o.expression === 'fieldnames(s)'))
            }
            assert.strictEqual(shape.unresolvedCandidates.some(c =>
                c.kind === 'dynamic_field_access' || c.kind === 'fieldnames_introspection'), sample !== src)
        }
    })

    it('drops numeric input origins only on the normal exit of a throwing class guard', async () => {
        const src = [
            'function s = check()',
            "s = struct('seeds', dataSource());",
            'use(s.seeds);',
            'end',
            'function use(v)',
            "if ~isa(v,'double') || isempty(v)",
            "    error('bad');",
            'end',
            'y = v(:);',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace("error('bad')", "disp('bad')"), src.replace('||', '&&')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/check.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.expression === 'v(:)'), sample !== src)
        }
    })

    it('does not project a checked missing key into another caller of the consumer', async () => {
        const src = [
            'function s = sample()',
            "s = struct('alpha',1);",
            'inspect(s);',
            'end',
            'function inspect(s)',
            "if isfield(s,'gain')",
            '    x = s.gain;',
            '    y = x(:);',
            'end',
            'end'
        ].join('\n')
        const numeric = src.replace("'alpha'", "'gain'")
        const nested = numeric.replace("'gain',1", "'gain',struct('x',1)")
        for (const sample of [src, numeric, nested]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.fields.gain.readers.length, 1)
            assert.strictEqual(shape.fields.gain.hasExistenceCheck, true)
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.expression === 'x(:)'), sample === nested)
        }
    })

    it('transfers literal choices through an indexed list and a local key argument', async () => {
        const src = [
            'function s = demo()', "s = struct('rate',1,'phase',2,'unused',3);",
            "keys = {'rate','phase'};", 'for k = 1:numel(keys)', 'check(s, keys{k});', 'end', 'end',
            'function check(x, name)', 'if isfield(x, name)', '    y = x.(name);', 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace("'phase'}", 'other()}')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'dynamic_field_access'), sample !== src)
            if (sample === src) {
                assert.strictEqual(shape.fields.rate.readers.length, 1)
                assert.strictEqual(shape.fields.phase.hasExistenceCheck, true)
                assert.strictEqual(shape.fields.unused.readers.length, 0)
            }
        }
    })

    it('preserves fields through a row alias and keeps column iteration open', async () => {
        const src = [
            'function out = demo()', "s = struct('a',1,'b',2);", 'out = struct();',
            'keys = ["a","b"];', 'for key = keys', '    out.(key) = s.(key);', 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('"a","b"', '"a";"b"')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const shape = await ws.queryShape(uri, findPos(sample, 'out', 0))
            if (sample === src) assert.deepStrictEqual(Object.keys(shape.fields).sort(), ['a', 'b'])
            else assert.ok(shape.coverageCauses.length > 0)
        }
    })

    it('keeps the destination value in a filtered fieldnames merge', async () => {
        const src = [
            'function out = demo()', "out = struct('a',struct('original',1));",
            "s = struct('a',struct('ignored',2),'b',struct('copied',3));",
            'names = fieldnames(s);', 'extra = names(~isfield(out, names));',
            'for k = 1:numel(extra)', 'out.(extra{k}) = s.(extra{k});', 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('~isfield(out', '~isfield(s')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const shape = await ws.queryShape(uri, findPos(sample, 'out', 0))
            if (sample === src) {
                assert.deepStrictEqual(Object.keys(shape.fields.a.children), ['original'])
                assert.deepStrictEqual(Object.keys(shape.fields.b.children), ['copied'])
            } else assert.ok(shape.coverageCauses.length > 0)
        }
    })

    it('keeps both the merge and the returned names of the copied fields', async () => {
        const src = [
            'function [out, extra] = demo()', "out = struct('a',struct('original',1));",
            "s = struct('a',struct('ignored',2),'b',struct('copied',3));",
            'names = fieldnames(s);', 'extra = names(~isfield(out, names));',
            'for k = 1:numel(extra)', 'out.(extra{k}) = s.(extra{k});', 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('~isfield(out', '~isfield(s')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const shape = await ws.queryShape(uri, findPos(sample, 'out', 0))
            if (sample === src) {
                assert.deepStrictEqual(shape.coverageCauses, [])
                assert.deepStrictEqual(Object.keys(shape.fields.a.children), ['original'])
                assert.deepStrictEqual(Object.keys(shape.fields.b.children), ['copied'])
            } else assert.ok(shape.coverageCauses.length > 0)
        }
    })

    it('recomputes helper-returned missing field names per call site without cross-caller leakage', async () => {
        const helperSrc = [
            'function [out, extra] = mergeHelper(out, s)',
            'names = fieldnames(s);',
            'extra = names(~isfield(out, names));',
            'for k = 1:numel(extra)',
            '    out.(extra{k}) = s.(extra{k});',
            'end',
            'end'
        ].join('\n')
        const callerSrc = [
            'function [r0, r1, r2, rAlias, rCond, e2] = callers(flag, dyn)',
            "a0 = struct('a', 1);",
            "b0 = struct('a', 2);",
            '[r0, e0] = mergeHelper(a0, b0);',
            'for k = 1:numel(e0)',
            '    v0 = r0.(e0{k});',
            'end',
            "a1 = struct('a', 1);",
            "b1 = struct('a', 2, 'b', 3);",
            '[r1, e1] = mergeHelper(a1, b1);',
            'for k = 1:numel(e1)',
            '    v1 = r1.(e1{k});',
            'end',
            "a2 = struct('a', 1);",
            "b2 = struct('a', 2, 'b', 3, 'c', 4);",
            '[r2, e2] = mergeHelper(a2, b2);',
            'for k = 1:numel(e2)',
            '    v2 = r2.(e2{k});',
            'end',
            '[rAlias, eAlias] = mergeHelper(a2, b2);',
            'for k = 1:numel(eAlias)',
            '    key = eAlias{k};',
            '    vA = rAlias.(key);',
            'end',
            'if flag',
            "    aCond = struct('a', 1);",
            'else',
            "    aCond = struct('a', 1, 'b', 9);",
            'end',
            '[rCond, eCond] = mergeHelper(aCond, b1);',
            'for k = 1:numel(eCond)',
            '    vC = rCond.(eCond{k});',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace({ pathMap: { mergeHelper: '/repo/mergeHelper.m' } })
        ws.addFile('/repo/mergeHelper.m', helperSrc)
        const callerUri = ws.addFile('/repo/callers.m', callerSrc)

        const shape0 = await ws.queryShape(callerUri, findPos(callerSrc, 'r0', 0))
        assert.deepStrictEqual(shape0.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shape0.fields).sort(), ['a'])
        assert.strictEqual(shape0.fields.a.readers.length, 0)

        const shape1 = await ws.queryShape(callerUri, findPos(callerSrc, 'r1', 0))
        assert.deepStrictEqual(shape1.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shape1.fields).sort(), ['a', 'b'])
        assert.strictEqual(shape1.fields.a.readers.length, 0)
        assert.strictEqual(shape1.fields.b.readers.length, 1)

        const shape2 = await ws.queryShape(callerUri, findPos(callerSrc, 'r2', 0))
        assert.deepStrictEqual(shape2.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shape2.fields).sort(), ['a', 'b', 'c'])
        assert.strictEqual(shape2.fields.a.readers.length, 0)
        assert.strictEqual(shape2.fields.b.readers.length, 1)
        assert.strictEqual(shape2.fields.c.readers.length, 1)

        const shapeAlias = await ws.queryShape(callerUri, findPos(callerSrc, 'rAlias', 0))
        assert.deepStrictEqual(shapeAlias.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shapeAlias.fields).sort(), ['a', 'b', 'c'])
        assert.strictEqual(shapeAlias.fields.b.readers.length, 1)
        assert.strictEqual(shapeAlias.fields.c.readers.length, 1)

        // Returned key list itself must not inherit struct fields from out or s.
        const shapeExtra = await ws.tryQueryShape(callerUri, findPos(callerSrc, 'e2', 1))
        if (shapeExtra.outcome === 'analyzed') {
            assert.deepStrictEqual(Object.keys(shapeExtra.fields), [])
        }

        // Conditional destination presence must stay conservative (partial).
        const shapeCond = await ws.queryShape(callerUri, findPos(callerSrc, 'rCond', 0))
        assert.ok(shapeCond.coverageCauses.length > 0)
    })

    it('recomputes missing field names across nested helper forwarding', async () => {
        const helperSrc = [
            'function [out, extra] = mergeHelper(out, s)',
            'names = fieldnames(s);',
            'extra = names(~isfield(out, names));',
            'for k = 1:numel(extra)',
            '    out.(extra{k}) = s.(extra{k});',
            'end',
            'end'
        ].join('\n')
        const middleSrc = [
            'function [res, added] = middleMerge(a, b)',
            '[res, added] = mergeHelper(a, b);',
            'end'
        ].join('\n')
        const outerSrc = [
            'function res = outerMerge()',
            "a = struct('a', 1);",
            "b = struct('a', 2, 'b', 3);",
            '[res, added] = middleMerge(a, b);',
            'for k = 1:numel(added)',
            '    v = res.(added{k});',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace({
            pathMap: {
                mergeHelper: '/repo/mergeHelper.m',
                middleMerge: '/repo/middleMerge.m'
            }
        })
        ws.addFile('/repo/mergeHelper.m', helperSrc)
        ws.addFile('/repo/middleMerge.m', middleSrc)
        const outerUri = ws.addFile('/repo/outerMerge.m', outerSrc)
        const shape = await ws.queryShape(outerUri, findPos(outerSrc, 'res', 0))
        assert.deepStrictEqual(shape.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shape.fields).sort(), ['a', 'b'])
        assert.strictEqual(shape.fields.a.readers.length, 0)
        assert.strictEqual(shape.fields.b.readers.length, 1)
    })

    it('excludes setdiff keys in a local validator only for its sole call', async () => {
        const src = [
            'function cfg = demo()', "cfg = struct('rate',1,'other',2);", "allowed = {'rate'};",
            'extra = setdiff(fieldnames(cfg), allowed);', 'for k = 1:numel(extra)',
            '    reject(cfg, extra{k});', 'end', 'end', 'function reject(x, key)',
            'if ~isempty(x.(key))', "    error('bad')", 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('allowed =', 'reject(cfg, inputKey());\nallowed =')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const rate = await ws.query(uri, findPos(sample, 'rate', 0))
            assert.strictEqual(rate.unresolvedCandidates.some(c => c.expression === 'x.(key)'), sample !== src)
            const other = await ws.query(uri, findPos(sample, 'other', 0))
            assert.ok(other.unresolvedCandidates.some(c => c.expression === 'x.(key)'))
        }
    })

    it('uses the selected validator arm for the constructor without discarding the source', async () => {
        const src = [
            'function out = demo(r)', 'validate(r, "record");', "out = struct('cfg',r.cfg);", 'z = out.cfg.data;', 'end',
            'function validate(x, type)', 'switch string(type)', 'case "record"', '    requireStruct(x.cfg);',
            'case "other"', '    requireStruct(x.other);', 'end', 'end',
            'function requireStruct(v)', 'require(isstruct(v) && isscalar(v))', 'end',
            'function require(ok)', 'if ~ok', "    error('bad');", 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('r, "record"', 'r, "other"'), src.replace("error('bad')", "disp('bad')")]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const shape = await ws.queryShape(uri, findPos(sample, 'out', 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing' && c.expression.includes('struct(')), sample !== src)
            assert.ok(shape.fields.cfg.readers.length > 0 || shape.fields.cfg.children.data != null)
        }
    })

    it('isolates the value returned by each single-field fallback', async () => {
        const src = [
            'function s = demo()', "s = struct('a',struct('p',1),'b',struct('q',2));",
            "left = pick(s,struct('a',[]));", "right = pick(s,struct('b',[]));",
            'y = left.p + right.q;', 'end', 'function v = pick(s, fallback)',
            'key = fieldnames(fallback);', 'key = key{1};',
            'if isfield(s,key)', 'v = s.(key);', 'else', 'v = fallback.(key);', 'end', 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/demo.m', src)
        const shape = await ws.queryShape(uri, Position.create(1, 0))
        assert.deepStrictEqual(Object.keys(shape.fields.a.children), ['p'])
        assert.deepStrictEqual(Object.keys(shape.fields.b.children), ['q'])
        assert.strictEqual(shape.fields.a.children.p.readers.length, 1)
        assert.strictEqual(shape.fields.b.children.q.readers.length, 1)
    })

    it('keeps optional cell keys separate and rejects an open selector', async () => {
        const src = [
            'function s = demo(k)', "s = struct('child',struct('gain',1),'other',struct('bias',2));",
            "a = pick(s,{'child',0});", "b = pick(s,{'other',0});", 'v = a.gain + b.bias;', 'end',
            'function v = pick(x, option)', 'key = option{1};',
            'if isfield(x,key)', 'v = x.(key);', 'else', 'v = option{2};', 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace("{'child',0}", '{k,0}')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            if (sample === src) {
                assert.deepStrictEqual(Object.keys(shape.fields.child.children), ['gain'])
                assert.deepStrictEqual(Object.keys(shape.fields.other.children), ['bias'])
            } else assert.ok(shape.unresolvedCandidates.some(c => c.kind === 'dynamic_field_access'))
        }
    })

    it('keeps indexed member writes local to the named cell field', async () => {
        const src = [
            'function out = demo(k, v)', "out = struct('sibling',1);",
            'out.items = cell(1,3);', 'out.items{k} = v;', 'n = out.sibling;', 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/demo.m', src)
        const usage = await ws.query(uri, findPos(src, 'sibling', 0))
        assert.strictEqual(usage.readers.length, 1)
        assert.strictEqual(usage.unresolvedCandidateCount, 0)
        const shape = await ws.queryShape(uri, findPos(src, 'out', 0))
        assert.ok(shape.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing'))
    })

    it('binds named validator lists to a nested argument until a reaching write changes a list', async () => {
        const src = [
            'function s = example(extra)', "s = struct('a',struct('gain',1),'b',struct('tone',2));",
            "must = {'gain'};", "may = {'loss'};", "check(s.a, must, may);", "check(s.b, {'tone'}, {});", 'end',
            'function check(value, required, optional)', 'names = fieldnames(value);',
            'demand(all(ismember(required,names)) && all(ismember(names,[required, optional])));', 'end',
            'function demand(ok)', 'if ~ok', "error('missing');", 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('check(s.a', 'may{1} = extra;\ncheck(s.a'),
            src.replace('check(s.a', 'if isempty(extra), must = extra; end\ncheck(s.a')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/example.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'fieldnames_introspection'), sample !== src)
            if (sample === src) {
                assert.deepStrictEqual(shape.coverageCauses, [])
                assert.deepStrictEqual(Object.keys(shape.fields.a.children).sort(), ['gain', 'loss'])
                assert.deepStrictEqual(Object.keys(shape.fields.b.children), ['tone'])
                assert.deepStrictEqual(shape.fields.a.children.gain.existenceChecks.map(site => site.range.start.line), [4])
                assert.deepStrictEqual(shape.fields.b.children.tone.existenceChecks.map(site => site.range.start.line), [5])
            }
        }
    })

    it('distinguishes full cell member updates from partial traversal', async () => {
        const src = [
            'function out = demo(specs)', 'for k = 1:numel(specs)', '    specs{k}.index = k;', 'end',
            "out = struct('spec',specs{1});", 'end'
        ].join('\n')
        for (const sample of [src, src.replace('1:numel', '2:numel'), src.replace('specs{k}.index', 'specs{k}')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const result = await ws.queryShape(uri, findPos(sample, 'out', 0))
            assert.strictEqual(result.unresolvedCandidates.some(c => c.expression.includes("struct('spec'")), sample !== src)
        }
    })

    it('preserves vertical cell blocks returned by distinct helpers', async () => {
        const src = [
            'function out = demo()', 'items = [first(); second()];', 'out = items{2};', 'end',
            'function c = first()', "c = {struct('a',1)};", 'end',
            'function c = second()', "c = {struct('b',2);struct('c',3)};", 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/demo.m', src)
        const result = await ws.queryShape(uri, findPos(src, 'out', 0))
        assert.deepStrictEqual(Object.keys(result.fields), ['b'])
    })

    it('accepts an omitted optional list only when the default is empty and the rejection throws', async () => {
        const src = [
            'function s = demo()', "s = struct('a',1);", "check(s, {'a'});", 'end',
            'function check(value, required, optional)', 'if nargin < 3', 'optional = {};', 'end',
            'names = fieldnames(value);', 'require(all(ismember(required,names)) && all(ismember(names,[required, optional])));', 'end',
            'function require(ok, msg)', 'if ~ok', 'if nargin < 2', "msg = 'bad';", 'end', 'error(msg);', 'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('optional = {};', "optional = {'a'};"), src.replace('error(msg)', 'disp(msg)')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const result = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(result.unresolvedCandidates.some(c => c.kind === 'fieldnames_introspection'), sample !== src)
        }
    })

    it('keeps a checked alias on the validated path and leaves sibling paths open', async () => {
        const src = [
            'function out = demo(r)', 'check(r);', "out = struct('cfg',r.plan.cfg);", 'end',
            'function check(r)', 'p = r.plan;', 'require(isstruct(p.cfg));', 'end',
            'function require(ok)', "if ~ok, error('bad'); end", 'end'
        ].join('\n')
        for (const sample of [src, src.replace('p.cfg', 'p.other')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const result = await ws.queryShape(uri, Position.create(2, 0))
            assert.strictEqual(result.unresolvedCandidates.some(c => c.expression.includes("struct('cfg'")), sample !== src)
        }
    })

    it('does not link a new channel object to a same-named structure member', async () => {
        const src = [
            'function out = demo()', 'out.channel.offset = 1;', 'end',
            'function runChannel(arg)', 'ctx.channel = comm.RicianChannel(arg);', 'release(ctx.channel);', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('comm.RicianChannel', 'external')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/demo.m', sample)
            const result = await ws.query(uri, findPos(sample, 'offset', 0))
            assert.strictEqual(result.unresolvedCandidates.some(c => c.expression === 'ctx.channel'), sample !== src)
        }
    })

    it('excludes only the keys removed by setdiff before checking extra fields', async () => {
        const src = [
            'function cfg = make()',
            "cfg = struct('rate',1,'other',2);",
            "allowed = {'rate'};",
            'extra = setdiff(fieldnames(cfg), allowed);',
            'if ~isempty(extra)',
            '    for k = 1:numel(extra)',
            '        if ~isempty(cfg.(extra{k})), error("unknown"); end',
            '    end',
            'end', 'end'
        ].join('\n')
        for (const sample of [src, src.replace('end\n    end', "end\n        extra = fieldnames(cfg);\n    end")]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/make.m', sample)
            const rate = await ws.query(uri, findPos(sample, 'rate', 0))
            if (sample === src) assert.ok(rate.existenceChecks.some(e => e.expression === 'fieldnames(cfg)'))
            assert.strictEqual(rate.unresolvedCandidates.some(c => c.expression === 'cfg.(extra{k})'), sample !== src)
            const other = await ws.query(uri, findPos(sample, 'other', 0))
            assert.ok(other.unresolvedCandidates.some(c => c.expression === 'cfg.(extra{k})'))
        }
    })

    it('keeps field reads when arithmetic on scientific literals produces primitive values', async () => {
        const src = [
            'function result = measure()',
            "cfg = struct('gain', 2);",
            "result = struct('seconds', cfg.gain * 135e-9);",
            'v = result.seconds(:);', 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/measure.m', src)
        const gain = await ws.query(uri, findPos(src, 'gain', 0))
        assert.deepStrictEqual(gain.readers.map(o => o.expression), ['cfg.gain'])
        const result = await ws.queryShape(uri, Position.create(0, 10))
        assert.strictEqual(result.fields.seconds.produced, 'always')
        assert.deepStrictEqual(result.unresolvedCandidates, [])
    })

    describe('cell record selection', () => {
        const select = [
            "names = cellfun(@(r) char(r.id), rows, 'UniformOutput', false);",
            "picked = rows{strcmp(names, 'red')};",
            'out = picked.value;'
        ]
        const red = "struct('id', 'red', 'value', 1)"
        const blue = "struct('id', 'blue', 'value', 2)"
        const direct = ['function out = readRows()', 'rows = {' + blue + ', ' + red + '};', ...select, 'end'].join('\n')

        it('matches a unique literal key and records the callback reads for every row', async () => {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/readRows.m', direct)
            for (const slot of [0, 1]) {
                const value = await ws.query(uri, findPos(direct, 'value', slot))
                assert.deepStrictEqual(value.coverageCauses, [])
                assert.strictEqual(value.readers.some(r => r.expression === 'picked.value'), slot === 1)
                const key = await ws.query(uri, findPos(direct, 'id', slot))
                assert.ok(key.readers.some(r => r.expression === 'r.id'))
            }
        })

        it('preserves payload origins through ordered appends and a record constructor', async () => {
            const src = [
                'function out = readRows()', "payload = struct('gain', 2);", 'rows = registry(payload);',
                ...select, 'out = out.gain;', 'end',
                'function list = registry(p)', 'list = {};', "list{end+1} = record('blue', 5);",
                'list{end + 1} = record("red", p);', 'end',
                'function entry = record(label, payload)', "entry = struct('id', label, 'value', payload);", 'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/readRows.m', src)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.deepStrictEqual(shape.coverageCauses, [])
            assert.ok(shape.fields.gain.readers.some(r => r.expression === 'out.gain'))
        })

        it('keeps other return branches reachable unless the record discriminator is proven', async () => {
            for (const kind of ['"filter"', '"wave"', 'unknownKind']) {
                const src = [
                    'function y = readRows(unknownKind)',
                    "f = struct('value',1);", "w = struct('value',2);",
                    "entry = struct('kind'," + kind + ');',
                    'selected = dispatch(entry,f,w);', 'y = selected.value;', 'end',
                    'function out = dispatch(entry,f,w)', 'switch entry.kind',
                    'case "filter"', '    out = f;', 'case "wave"', '    out = w;',
                    'otherwise', "    error('Unknown entry');", 'end', 'end'
                ].join('\n')
                const ws = makeWorkspace()
                const uri = ws.addFile('/repo/readRows.m', src)
                for (const slot of [0, 1]) {
                    const result = await ws.query(uri, findPos(src, 'value', slot))
                    assert.strictEqual(result.readers.some(r => r.expression === 'selected.value'),
                        kind === 'unknownKind' || kind === (slot === 0 ? '"filter"' : '"wave"'))
                }
            }
        })

        it('does not infer builtin equality through a workspace replacement', async () => {
            const ws = makeWorkspace({ pathMap: { strcmp: '/repo/strcmp.m' } })
            ws.addFile('/repo/strcmp.m', 'function result = strcmp(a,b)\nresult = false;\nend')
            const uri = ws.addFile('/repo/readRows.m', direct)
            const value = await ws.query(uri, findPos(direct, 'value', 0))
            assert.ok(value.unresolvedCandidates.some(c => c.expression.includes('rows{strcmp')))
        })

        it('retains uncertainty for mismatched arrays, unknown keys and nonunique selections', async () => {
            for (const src of [
                direct.replace("'blue'", "'red'"),
                direct.replace("names, 'red'", "names, 'missing'"),
                direct.replace("'blue'", 'inputName()'),
                direct.replace('picked =', 'rows{end+1} = ' + red + ';\npicked ='),
                direct.replace('picked =', 'names = otherNames();\npicked ='),
                direct.replace('char(r.id)', 'other(r.id)')
            ]) {
                const ws = makeWorkspace()
                const uri = ws.addFile('/repo/readRows.m', src)
                const result = await ws.query(uri, findPos(src, 'value', 0))
                assert.ok(result.unresolvedCandidates.some(c => c.expression.includes('rows{strcmp')), src)
            }
        })
    })

    it('keeps a local handle invocation separate from a handle that escapes to its caller', async () => {
        for (const mode of ['mapped', 'direct', 'returned', 'global', 'nested', 'script']) {
            const ws = makeWorkspace({ pathMap: { pick: '/repo/pick.m', batch: '/repo/batch.m' } })
            const program = [
                'function result = sample()',
                "cfg = struct('rate', 1);",
                "settings = struct('fast', 2);",
                "result = batch({1}, settings, 'fast');",
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/sample.m', program)
            ws.addFile('/repo/pick.m', 'function v = pick(x, settings, key)\nv = x + settings.(key);\nend')
            const batch = [
                mode === 'returned' ? 'function [out, f] = batch(xs, settings, key)' : 'function out = batch(xs, settings, key)',
                ...(mode === 'global' ? ['global f'] : []),
                'f = @pick;',
                mode === 'direct' ? 'out = f(xs{1}, settings, key);' : 'out = cellfun(@(x) f(x, settings, key), xs);',
                ...(mode === 'nested' ? ['function g = capture()', 'g = f;', 'end'] : []),
                'end'
            ].join('\n')
            const ci = buildFunctionCodeInfo(batch)
            const fn = ci.globalScope.functionScopes[0]
            if (mode === 'global') fn.globals.push('f')
            if (mode === 'nested') {
                fn.nestedScopes.push(...ci.globalScope.functionScopes.splice(1))
                fn.range = [0, 0, 6, 3]
            }
            ws.addFile('/repo/batch.m', batch, '', ci)
            if (mode === 'script') {
                ws.addFile('/repo/keep.m', "f = @pick;\nout = f(1, struct('fast', 2), 'fast');")
            }
            const result = await ws.query(uri, findPos(program, 'rate'))
            const exposed = result.unresolvedCandidates.some(c => c.expression === 'settings.(key)')
            assert.strictEqual(exposed, mode !== 'mapped' && mode !== 'direct', mode)
        }
    })

    it('propagates the result of a direct TestCase warning-free callback only on the framework method', async () => {
        for (const [base, receiver] of [
            ['matlab.unittest.TestCase', 'testCase'], ['matlab.unittest.TestCase', 'tc'],
            ['OtherCase', 'testCase'], ['OtherCase', 'tc']
        ]) {
            const program = [
                'classdef Probe < ' + base, 'methods (Test)', 'function replay(' + receiver + ')',
                'result = ' + receiver + '.verifyWarningFree(@() generate());', 'x = result.gain;',
                'actual = generate();', receiver + '.verifyEqual(actual, expected());', 'end', 'end', 'end'
            ].join('\n')
            const ws = makeWorkspace({ pathMap: { generate: '/repo/generate.m' } })
            const ci = buildFunctionCodeInfo(program)
            const methods = ci.globalScope.functionScopes.splice(0, 1)
            methods[0].range = [2, 0, 7, 3]
            ci.hasClassInfo = true
            ci.globalScope.classScope = {
                declarationNameId: { name: 'Probe', range: [0, 9, 0, 14] }, range: [0, 0, 9, 3], isPublic: true,
                baseClasses: [{ name: base, range: [0, 17, 0, 17 + base.length] }],
                properties: [], enumerations: [], propertiesBlocks: [], enumerationsBlocks: [],
                methodsBlocks: [], eventsBlocks: [], nestedScopes: methods
            }
            ws.addFile('/repo/Probe.m', program, '', ci)
            const producer = "function y = generate()\ny = struct('gain',1);\nend"
            const uri = ws.addFile('/repo/generate.m', producer)
            const value = await ws.query(uri, findPos(producer, 'gain', 0))
            assert.strictEqual(value.readers.some(r => r.expression === 'result.gain'), base === 'matlab.unittest.TestCase')
            assert.strictEqual(value.unresolvedCandidates.some(c => c.expression.includes('verifyEqual')), base === 'OtherCase')
        }
    })

    it('binds the callback to its source column only for a scalar row loop', async () => {
        const src = [
            'function first = bench()',
            "first = struct('rate',1);",
            "other = struct('rate',2);",
            'rows = {other,first};',
            'runRows(rows, @(row) use(row{2}));',
            'end',
            'function runRows(specs,invoke)',
            'n = size(specs,1);',
            'for k = 1:n',
            '    r = specs(k,:);',
            '    invoke(r);',
            'end',
            'end',
            'function use(item)',
            'v = item.rate;',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('row{2}', 'row{1}'), src.replace('1:n', '{1:n}')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/bench.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.fields.rate.readers.some(o => o.expression === 'item.rate'), sample === src)
            const uses = await ws.query(uri, findPos(sample, 'rate', 0))
            assert.strictEqual(uses.unresolvedCandidates.some(c => c.expression === 'specs(k,:)'), sample.includes('{1:n}'))
        }
        const escaped = src.replace('invoke(r);', 'invoke(r); sendElsewhere(r);')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/bench.m', escaped)
        const uses = await ws.query(uri, findPos(escaped, 'rate', 0))
        assert.ok(uses.unresolvedCandidates.some(c => c.expression === 'specs(k,:)'))
    })

    it('tracks the inputs of a captured package call and preserves unknown workspace effects', async () => {
        const src = [
            'function s = sample()',
            "s = struct('rate', 1);",
            "text = evalc('p.check(s, -3, true, RandStream(''mt19937ar'', ''Seed'', 4));');",
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('p.check', 'p.missing'), src.replace('p.check', 's = p.check')]) {
            const ws = makeWorkspace({ pathMap: { 'p.check': '/repo/+p/check.m' } })
            ws.addFile('/repo/+p/check.m', 'function check(cfg,a,b,r)\ny = cfg.rate;\nend', 'p')
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            if (sample === src) assert.ok(shape.fields.rate.readers.some(o => o.expression === 'cfg.rate'))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'eval_or_assignin_taint'), sample !== src)
        }
    })

    it('follows a request passed to a package function by literal evalc fragments', async () => {
        const src = [
            'function s = sample()',
            "s = struct('rate', 1);",
            'text = evalc( ...',
            "   ['p.check(struct(''cfg'', s, ''db'', -3, ' ...",
            "    '''on'', true, ''rng'', RandStream(''mt19937ar'', ''Seed'', 4)));']);",
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('p.check', 'p.missing'), src.replace(', s,', ', next(s),'),
            src.replace("''db''", 'field'), src.replace(')));', '))); touch(s);')]) {
            const ws = makeWorkspace({ pathMap: { 'p.check': '/repo/+p/check.m' } })
            ws.addFile('/repo/+p/check.m', 'function check(request)\ny = request.cfg.rate;\nend', 'p')
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            if (sample === src) assert.ok(shape.fields.rate.readers.some(o => o.expression === 'request.cfg.rate'))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'eval_or_assignin_taint'), sample !== src)
        }
    })

    it('preserves the identity of a sibling across indexed member assignments', async () => {
        const src = [
            'function y = sample(flag)',
            "s = struct('rate', 7);",
            'batch.wf = s;',
            'batch.mask = false(5, 1);',
            'if flag', 'batch.mask(2:3) = true;', 'end',
            'batch.gate = zeros(5, 1);',
            'batch.gate(1) = min(2, 1);',
            'y = batch.wf.rate;',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('batch.mask(2:3) = true;', 'batch.wf(2:3) = s;')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            if (sample === src) assert.ok(shape.fields.rate.readers.some(o => o.expression === 'batch.wf.rate'))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing'), sample !== src)
        }
    })

    it('follows unconditional validator delegation before indexing a numeric input', async () => {
        const src = [
            'function y = sample(flag)',
            "s = struct('ratio', dataSource());",
            'z = s.ratio;',
            'checkRange(z);',
            'y = use(z);',
            'end',
            'function y = use(x)',
            'y = double(x(1));',
            'end',
            'function checkRange(a)',
            'checkValue(a);',
            'end',
            'function checkValue(b)',
            'if ~isnumeric(b) || ~isreal(b)',
            "    error('Numeric input required');",
            'end',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('checkRange(z);', 'if flag, checkRange(z); end'),
            src.replace('checkValue(a);', 'checkValue(1);')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.expression === 'x(1)'), sample !== src)
        }
    })

    it('retains the validated input when a validator reads bounds before checking its type', async () => {
        const src = [
            'function y = sample()',
            "s = struct('value', dataSource());",
            'z = s.value;',
            'check(z, [1, 10]);',
            'y = z(1);',
            'end',
            'function check(x, bounds)',
            'if nargin < 2; bounds = [-Inf, Inf]; end',
            'lo = bounds(1);',
            'hi = bounds(2);',
            'if ~isnumeric(x) || x < lo || x > hi',
            "    error('Numeric input required');",
            'end',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('lo = bounds(1);', 'x = bounds(1);'),
            src.replace('lo = bounds(1);', 'lo = readBound(bounds);')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.expression === 'z(1)'), sample !== src)
        }
    })

    it('proves numeric array operands through helpers only on every successful return', async () => {
        const src = [
            'function s = sample(x, flag)',
            '[p, q] = powerRows(x, flag);',
            'apply(x, flag);',
            'r = x.gain^2;',
            "s = struct('energy', p, 'power', q, 'delay', x.delay, 'gain', x.gain, 'ref', r);",
            'end',
            'function [a, b] = powerRows(x, flag)',
            'a = zeros(3,1);',
            'if flag',
            '    a(1) = mean(x.samples);',
            '    b = sum(a) / numel(a);',
            '    return',
            'end',
            'b = mean(a);',
            'end',
            'function apply(z, flag)',
            'if flag',
            '    d = double(z.delay);',
            '    return',
            'end',
            'd = single(z.delay);',
            'end'
        ].join('\n')
        for (const sample of [src, src.replace('b = mean(a);', 'b = {1, 2};'),
            src.replace('d = double(z.delay);', 'd = 1;'), src.replace('r = x.gain^2;', 'r = x.gain^2;\nx = other();')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', sample)
            const shape = await ws.queryShape(uri, findPos(sample, 's = struct', 0))
            assert.strictEqual(shape.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing'), sample !== src)
        }
    })

    it('binds recursive parity reads only after a field-set mismatch returns', async () => {
        const source = [
            'function s = example(ref)',
            "s = struct('inner', struct('gain', 1));",
            'compare([], s, ref);',
            'end',
            'function compare(testCase, actual, expected)',
            'if isstruct(expected)',
            '    af = fieldnames(actual);',
            '    ef = fieldnames(expected);',
            '    if ~isequal(sort(af),sort(ef))',
            '        return',
            '    end',
            '    for i = 1:numel(ef)',
            '        k = ef{i};',
            '        compare(testCase, actual.(k), expected.(k));',
            '    end',
            'elseif isstring(expected)',
            '    present = ~ismissing(expected);',
            '    testCase.verifyEqual(actual(present), expected(present));',
            'end',
            'end'
        ].join('\n')
        for (const src of [source, source.replace('return', 'disp(1);'), source.replace('for i =', 'af = other();\n    for i ='),
            source.replace('for i =', 'actual = other();\n    for i =')]) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/example.m', src)
            const tree = await ws.queryShape(uri, Position.create(1, 0))
            const gain = tree.fields.inner.children.gain
            if (src === source) {
                assert.deepStrictEqual(gain.readers.map(s => [s.expression, s.conditional]), [['actual.(k)', true]])
                assert.deepStrictEqual(gain.existenceChecks.map(s => s.expression), ['fieldnames(actual)'])
                assert.deepStrictEqual(tree.unresolvedCandidates, [])
                const shallow = await ws.queryShape(uri, Position.create(1, 0), 1)
                assert.ok(shallow.truncatedByDepth)
                assert.ok(shallow.fields.inner.truncatedByDepth)
                assert.deepStrictEqual(shallow.fields.inner.children, {})
                assert.deepStrictEqual(shallow.unresolvedCandidates, [])
            } else {
                assert.strictEqual(gain.readers.length, 0)
            }
        }
    })

    const typedStore = [
        'function varargout = store(action, varargin)',
        'persistent dict',
        'if isempty(dict), dict = struct(); end',
        'switch action',
        "case 'put'",
        '    ns = char(varargin{1});',
        '    key = varargin{2};',
        '    data = varargin{3};',
        '    if ~isfield(dict, ns), dict.(ns) = fresh(); end',
        '    bucket = dict.(ns);',
        '    at = locate(bucket.names, key);',
        '    if at > 0',
        '        bucket.items{at} = data;',
        '    else',
        '        bucket.names{end+1} = key;',
        '        bucket.items{end+1} = data;',
        '    end',
        '    dict.(ns) = bucket;',
        "case 'get'",
        '    ns = char(varargin{1});',
        '    key = varargin{2};',
        '    bucket = dict.(ns);',
        '    at = locate(bucket.names, key);',
        '    if at > 0',
        '        data = bucket.items{at};',
        '        varargout = {true, data};',
        '    else',
        '        varargout = {false, []};',
        '    end',
        'end',
        'end',
        'function b = fresh()',
        "b = struct('names', {{}}, 'items', {{}});",
        'end',
        'function ix = locate(keys, query)',
        'ix = 0;',
        'for i = numel(keys):-1:1',
        '    if same(keys{i}, query)',
        '        ix = i;',
        '        return',
        '    end',
        'end',
        'end',
        'function ok = same(left, right)',
        'count = numel(left);',
        'if count ~= numel(right)',
        '    ok = false;',
        '    return',
        'end',
        'for j = 1:count',
        '    a = left{j};',
        '    b = right{j};',
        '    if ~strcmp(class(a),class(b)) || ~isequal(size(a),size(b)) || ...',
        '            isreal(a) ~= isreal(b) || ~isequaln(a,b)',
        '        ok = false;',
        '        return',
        '    end',
        'end',
        'ok = true;',
        'end'
    ].join('\n')

    it('narrows a guarded memoized result only for the matching publication and paired cells', async () => {
        const src = [
            'function s = sample(k)',
            's = struct();',
            's.waveform = build(k);',
            'end',
            'function result = build(k)',
            'key = {k};',
            "[hit, cached] = store('get', 'wave', key);",
            'if hit',
            '    result = cached;',
            '    return',
            'end',
            "result = struct('rate', 1);",
            "store('put', 'wave', key, result);",
            'end',
            typedStore
        ].join('\n')
        const check = async (program: string, complete: boolean): Promise<void> => {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', program)
            const shape = await ws.queryShape(uri, Position.create(2, 0))
            const wf = shape.fields.waveform
            assert.strictEqual(wf.status, complete ? 'complete' : 'partial')
            if (complete) {
                assert.strictEqual(wf.children.rate.produced, 'always')
                assert.deepStrictEqual(wf.children.rate.producers.map(p => p.range.start.line), [11])
                const guarded = await ws.queryShape(uri, findPos(program, 'cached', 1))
                assert.strictEqual(guarded.fields.rate.produced, 'always')
                assert.deepStrictEqual(guarded.fields.rate.producers.map(p => p.range.start.line), [11])
                const raw = await ws.queryShape(uri, findPos(program, 'cached', 0))
                assert.ok(raw.coverageCauses.some(c => c.affects.includes('produced')))
            }
        }
        await check(src, true)
        const recursive = src.replace(/    a = left\{j\};[\s\S]*?    end\nend\nok = true;/, [
            '    if ~equivalent(left{j}, right{j})',
            '        ok = false; return',
            '    end',
            'end',
            'ok = true;'
        ].join('\n')) + [
            '', 'function tf = equivalent(x,y)',
            'if ~strcmp(class(x),class(y)) || ~isequal(size(x),size(y)) || isreal(x) ~= isreal(y) || issparse(x) ~= issparse(y)',
            '    tf = false; return',
            'end',
            'if iscell(x)',
            '    for k = 1:numel(x)',
            '        if ~equivalent(x{k}, y{k}), tf = false; return; end',
            '    end',
            '    tf = true;',
            'elseif isstruct(x)',
            '    a = fieldnames(x); b = fieldnames(y);',
            '    if ~isequal(a,b), tf = false; return; end',
            '    for i = 1:numel(x)',
            '        for k = 1:numel(a)',
            '            f = a{k};',
            '            if ~equivalent(x(i).(f), y(i).(f)), tf = false; return; end',
            '        end',
            '    end',
            '    tf = true;',
            'else',
            '    tf = isequaln(x,y);',
            'end', 'end'
        ].join('\n')
        await check(recursive, true)
        await check(recursive.replace('y(i).(f)', 'y(1).(f)'), false)
        await check(recursive.replace('issparse(x) ~= issparse(y)', 'false'), false)
        const promoted = src.replace('bucket.items{at} = data;', 'bucket.items{at} = data;\n        bucket = move(bucket, at);') + [
            '', 'function b = move(b,i)', 'if i > 1', 'order = [2, 1];',
            'b.names = b.names(order);', 'b.items = b.items(order);', 'end', 'end'
        ].join('\n')
        await check(promoted, true)
        await check(promoted.replace('b.items(order)', 'b.items(i)'), false)
        const evict = src.replace('    dict.(ns) = bucket;', [
            '    if numel(bucket.names) > 3', '        bucket.names(1) = [];',
            '        bucket.items(1) = [];', '    end', '    dict.(ns) = bucket;'
        ].join('\n'))
        await check(evict, true)
        await check(evict.replace('bucket.items(1) = [];', ''), false)
        await check(src.replace('{false, []}', '{true, []}'), false)
        await check(src.replace('if hit', 'if ~hit'), false)
        await check(src.replace("store('put'", "key = {k+1};\nstore('put'"), false)
        await check(src.replace("store('put'", "store('put', 'wave', key, other());\nstore('put'"), false)
        await check(src.replace('bucket.items{end+1} = data;', 'bucket.items{end+1} = other();'), false)
    })

    it('joins a private singleton store only across the same instance, payload slot and namespace', async () => {
        const caller = [
            'function s = example(k)',
            's = struct();',
            's.wave = build(k);',
            'end',
            'function result = build(k)',
            'key = {k};',
            "[hit, cached] = Bank.get('wave', key);",
            'if hit',
            '    result = cached;',
            '    return',
            'end',
            "result = struct('rate', 1);",
            "Bank.put('wave', key, result);",
            'end'
        ].join('\n')
        const storage = [
            'classdef Bank < handle', 'properties (Access = private)', 'items struct = struct()', 'end',
            'methods (Static)',
            'function [hit, value] = get(name, key)',
            'obj = Bank.instance();', 'ns = char(name);',
            'if ~isfield(obj.items, ns)', '    obj.items.(ns) = fresh();', 'end',
            'bucket = obj.items.(ns);', 'pos = locate(bucket.names, key);',
            'if pos > 0', '    value = bucket.items{pos};', '    hit = true;', '    return', 'end',
            'obj.items.(ns) = bucket;', 'hit = false;', 'value = [];', 'end',
            'function put(name, key, data)',
            'obj = Bank.instance();', 'ns = char(name);',
            'if ~isfield(obj.items, ns)', '    obj.items.(ns) = fresh();', 'end',
            'bucket = obj.items.(ns);', 'pos = locate(bucket.names, key);',
            'if pos > 0', '    bucket.items{pos} = data;', 'else',
            '    bucket.names{end+1} = key;', '    bucket.items{end+1} = data;', 'end',
            'obj.items.(ns) = bucket;', 'end', 'end',
            'methods (Static, Access = private)',
            'function obj = instance()', 'persistent saved',
            'if isempty(saved)', '    saved = Bank();', 'end', 'obj = saved;', 'end',
            'end', 'end', typedStore.slice(typedStore.indexOf('function b = fresh()'))
        ].join('\n')
        const check = async (src: string, program: string, expected: boolean): Promise<void> => {
            const bank = '/repo/Bank.m'
            const ws = makeWorkspace({ pathMap: {
                'Bank.instance': bank, 'Bank.put': bank, 'Bank.get': bank, 'Bank.lookup': bank, 'Bank.saveStore': bank, 'Bank.restore': bank, Bank: bank
            } })
            const ci = buildFunctionCodeInfo(src)
            const count = src.includes('function restore(') ? 5 : 3
            const methods = ci.globalScope.functionScopes.splice(0, count)
            const end = methods[count - 1].range[2]
            for (const method of methods) {
                method.isStaticMethod = true
                method.isPublic = method !== methods[count - 1]
                const last = method.range[2] - (method === methods[count - 2] || !method.isPublic ? 2 : 0)
                method.range = [method.range[0], 0, last, 3]
            }
            ci.hasClassInfo = true
            ci.globalScope.classScope = {
                declarationNameId: { name: 'Bank', range: [0, 9, 0, 13] }, range: [0, 0, end, 3], isPublic: true,
                baseClasses: [{ name: 'handle', range: [0, 16, 0, 22] }],
                properties: [{ name: 'items', range: [2, 0, 2, 5], isPublic: false }], enumerations: [],
                propertiesBlocks: [], enumerationsBlocks: [], methodsBlocks: [], eventsBlocks: [], nestedScopes: methods
            }
            ws.addFile(bank, src, '', ci)
            const uri = ws.addFile('/repo/example.m', program)
            if (program.includes('Bank.lookup(')) {
                for (const pos of [findPos(program, 'result', 1), findPos(program, 'result', 0)]) {
                    const query = await ws.queryShape(uri, pos)
                    if (expected) {
                        assert.deepStrictEqual(query.coverageCauses, [])
                        assert.strictEqual(query.fields.rate.produced, 'always')
                        assert.deepStrictEqual(query.fields.rate.producers.map(p => p.range.start.line), [10])
                    } else assert.ok(query.coverageCauses.some(c => c.affects.includes('produced')))
                }
                return
            }
            const shape = await ws.queryShape(uri, Position.create(2, 0))
            assert.strictEqual(shape.fields.wave.status, expected ? 'complete' : 'partial')
            if (expected) {
                const guarded = await ws.queryShape(uri, findPos(program, 'cached', 1))
                assert.strictEqual(guarded.fields.rate.produced, 'always')
                assert.deepStrictEqual(guarded.fields.rate.producers.map(p => p.range.start.line), [11])
                const raw = await ws.queryShape(uri, findPos(program, 'cached', 0))
                assert.deepStrictEqual(raw.fields.rate.producers.map(p => p.range.start.line), [11])
                assert.ok(raw.coverageCauses.some(c => c.affects.includes('produced')))
                assert.strictEqual(shape.fields.wave.children.rate.produced, 'always')
            }
        }
        await check(storage, caller, true)
        const snapshots = storage.replace('function put(', [
            'function saved = saveStore()', 'obj = Bank.instance();', 'saved = obj.items;', 'end',
            'function restore(saved)', 'obj = Bank.instance();', 'obj.items = saved;', 'end',
            'function put('
        ].join('\n'))
        const replay = caller + '\n' + [
            'function work()', 'old = Bank.saveStore();', 'cleanup = onCleanup(@() Bank.restore(old));', 'end'
        ].join('\n')
        await check(snapshots, replay, true)
        await check(snapshots, replay.replace('old = Bank.saveStore();', 'old = externalData();'), false)
        await check(snapshots, replay.replace('cleanup =', 'old.extra = other();\ncleanup ='), false)
        await check(snapshots, replay + '\nfunction importData(x)\nBank.restore(x);\nend', false)
        await check(storage.replace('persistent saved', ''), caller, false)
        await check(storage.replace('items struct = struct()', 'items struct = preload()'), caller, false)
        await check(storage.replace('{pos};', '{1};'), caller, false)
        await check(storage.replace('bucket.items{end+1} = data', 'bucket.items{end+1} = key'), caller, false)
        await check(storage, caller.replace("put('wave'", "put('other'"), false)
        await check(storage, caller.replace("Bank.put('wave'", "Bank.put('wave', key, other());\nBank.put('wave'"), false)

        const requested = snapshots.slice(0, snapshots.indexOf('function put(')).replace(' = get(', ' = lookup(') + [
            'function put(req)', 'obj = Bank.instance();', 'ns = char(req.namespace);',
            'if ~isfield(obj.items, ns)', '    obj.items.(ns) = fresh();', 'end',
            'bucket = obj.items.(ns);',
            "bucket = update(struct('bucket',bucket,'keyTuple',{req.keyTuple},'value',{req.value}));",
            'obj.items.(ns) = bucket;', 'end',
            snapshots.slice(snapshots.indexOf('end\nmethods (Static, Access = private)')),
            'function b = update(r)', 'b = r.bucket;', 'i = locate(b.names, r.keyTuple);',
            'if i > 0', '    b.items{i} = r.value;', 'else',
            '    b.names{end+1} = r.keyTuple;', '    b.items{end+1} = r.value;', 'end',
            'b.items(1) = [];', 'b.names(1) = [];', 'end'
        ].join('\n')
        const program = [
            'function result = example(k)', 'key = {k};', "[hit, result] = Bank.lookup('audio', key);",
            'if hit', '    return', 'end', 'result = make(k);',
            "Bank.put(struct('namespace','audio','keyTuple',{key},'value',result));", 'end',
            'function data = make(k)', "data = struct('rate', 2);", 'end',
            'function work()', 'state = capture();', 'try', '    example(2);', 'catch',
            '    finish(state);', 'end', 'finish(state);', 'end',
            'function state = capture()', 'state = struct();', 'state.saved = Bank.saveStore();', 'end',
            'function finish(state)', 'Bank.restore(state.saved);', 'end'
        ].join('\n')
        await check(requested, program, true)
        await check(requested.replace('b.items{i} = r.value', 'b.items{i} = r.keyTuple'), program, false)
        await check(requested.replace('value = [];', 'value = other();'), program, false)
        await check(requested, program.replace('    finish(state);', '    state.saved = other();\n    finish(state);'), false)
        await check(requested, program.replace('if hit', 'if ~hit'), false)
        await check(requested, program.replace("Bank.put(struct", "Bank.put(struct('namespace','audio','value',k));\nBank.put(struct"), false)
        await check(requested, program.replace("'keyTuple',{key}", "'keyTuple',{k}"), false)
    })

    it('binds nested selector members across all workspace callers', async () => {
        const source = [
            'function out = build()', "spec = struct('pick', 'audio');",
            "request = struct('spec', spec);", 'out = select(request);', 'end'
        ].join('\n')
        const helper = [
            'function out = select(request)', "opts = struct('audio', struct('rate', 8));",
            'out = opts.(request.spec.pick);', 'end'
        ].join('\n')
        for (const program of [source, source.replace("'audio'", 'unknown()')]) {
            const ws = makeWorkspace({ pathMap: { select: '/repo/select.m' } })
            const uri = ws.addFile('/repo/build.m', program)
            ws.addFile('/repo/select.m', helper)
            const shape = await ws.queryShape(uri, Position.create(0, 9))
            assert.strictEqual(shape.coverageCauses.length === 0, program === source)
            if (program === source) assert.deepStrictEqual(Object.keys(shape.fields), ['rate'])
        }
    })

    it('follows append and eviction through a persistent cell and rejects foreign replacements', async () => {
        const src = [
            'function out = retain(idx)', 'persistent slots', 'if isempty(slots)', '    slots = {};', 'end',
            'if idx > 0', '    out = slots{idx};', '    return', 'end', "out = struct('count', 7);",
            'if numel(slots) == 3', '    slots(1) = [];', 'end', 'slots{end+1} = out;', 'end'
        ].join('\n')
        for (const program of [src, src.replace('slots(1) = []', 'slots(1) = external()')]) {
            const ws = makeWorkspace()
            const shape = await ws.queryShape(ws.addFile('/repo/retain.m', program), Position.create(0, 9))
            if (program === src) {
                assert.deepStrictEqual(shape.coverageCauses, [])
                assert.deepStrictEqual(shape.fields.count.producers.map(p => p.range.start.line), [9])
            } else assert.ok(shape.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))
        }
    })

    it('binds a forwarded field list only to the record that supplied it', async () => {
        const src = [
            'function s = build()', "s = struct('inner', struct('rate', 3));", 'count(s);', 'end',
            'function n = count(x)', 'if isstruct(x)', '    n = measure(x, fieldnames(x));',
            'else', '    n = 1;', 'end', 'end',
            'function n = measure(x, keys)', 'n = 0;', 'for j = 1:numel(keys)',
            '    n = n + count(x.(keys{j}));', 'end', 'end'
        ].join('\n')
        for (const program of [src, src.replace('fieldnames(x)', 'fieldnames(other())')]) {
            const ws = makeWorkspace()
            const shape = await ws.queryShape(ws.addFile('/repo/build.m', program), Position.create(0, 9))
            if (program === src) {
                assert.deepStrictEqual(shape.coverageCauses, [])
                assert.deepStrictEqual(shape.fields.inner.children?.rate.readers.map(s => s.range.start.line), [14])
            } else assert.ok(shape.unresolvedCandidates.some(c => c.kind === 'dynamic_field_access'))
        }
    })

    it('carries independent record updates through preallocated cells without losing readers', async () => {
        const src = [
            'function out = collect(n)', "cfg = struct('band', struct('gain', 0));", 'rows = cell(n, 1);',
            'for k = 1:n', '    cfg.band.gain = k;', "    request = struct('cfg', cfg);",
            '    rows{k} = request;', 'end', 'out = rows{1}.cfg;', 'used = out.band.gain;', 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const shape = await ws.queryShape(ws.addFile('/repo/collect.m', src), Position.create(0, 9))
        assert.deepStrictEqual(shape.coverageCauses, [])
        const gain = shape.fields.band.children?.gain
        assert.deepStrictEqual(gain?.readers.map(s => s.range.start.line), [9])
        assert.ok(gain?.producers.some(s => s.range.start.line === 4))
    })

    it('retains both template and loop sites for replicated record fields', async () => {
        const src = [
            'function report = collect(n)', "rows = repmat(struct('rank', 0, 'enabled', false), n, 1);",
            'for k = 1:n', '    rows(k).rank = k;', '    rows(k).enabled = true;', 'end',
            "report = struct('rows', rows);", 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const shape = await ws.queryShape(ws.addFile('/repo/collect.m', src), Position.create(0, 9))
        assert.deepStrictEqual(shape.coverageCauses, [])
        assert.deepStrictEqual(shape.fields.rows.children?.rank.producers.map(p => p.range.start.line).sort(), [1, 3])
        assert.deepStrictEqual(shape.fields.rows.children?.enabled.producers.map(p => p.range.start.line).sort(), [1, 4])
    })

    it('tracks batch elements across a cell loop and excludes the cell arm for nested records', async () => {
        const src = [
            'function info = example(n)', 'info = struct();', 'info.seed = 7;',
            'rec = struct(\'meta\', info, \'stream\', RandStream(\'mt19937ar\'));',
            'items = cell(n, 1);', 'for k = 1:n', '    items{k} = rec;', 'end',
            'batch = struct();', 'batch.items = items;', 'for k = 1:n',
            '    value = batch.items{k}.meta.seed;', 'end', 'consume(rec);', 'end',
            'function consume(x)', 'if iscell(x)', '    opaque(x);', 'else', '    v = x.meta.seed;', 'end', 'end'
        ].join('\n')
        const query = async (program: string): Promise<StructShapeAnalysis> => {
            const ws = makeWorkspace({})
            return await ws.queryShape(ws.addFile('/repo/example.m', program), findPos(program, 'info', 0))
        }
        const closed = await query(src)
        assert.deepStrictEqual(closed.coverageCauses, [])
        assert.deepStrictEqual(closed.fields.seed.readers.map(r => r.range.start.line).sort(), [11, 19])
        const open = await query(src.replace('if iscell(x)', 'if isempty(x)'))
        assert.ok(open.coverageCauses.some(c => c.affects.includes('consumed')))
        const cells = await query(src.replace('consume(rec);', 'consume(items);'))
        assert.ok(cells.coverageCauses.some(c => c.affects.includes('consumed')))
    })

    it('bounds a request selector only with all incoming named fields', async () => {
        const src = [
            'function s = example()', "s = struct('rate', 1);", "m = struct('value', s, 'x', 1, 'y', 2);",
            "r = struct('metadata', m, 'key', 'x');", 'pick(r);', "r.key = 'y';", 'pick(r);',
            "for name = {'x','y'}", "    pick(struct('metadata', m, 'key', name{1}));", 'end', 'end',
            'function pick(r)', 'if isfield(r.metadata, r.key)', '    a = r.metadata.(r.key);', 'end', 'end'
        ].join('\n')
        for (const program of [src, src.replace("r.key = 'y'", 'r.key = external()'), src.replace('if isfield', 'r.key = other();\nif isfield')]) {
            const ws = makeWorkspace({})
            const shape = await ws.queryShape(ws.addFile('/repo/example.m', program), Position.create(0, 9))
            assert.strictEqual(shape.coverageCauses.length === 0, program === src)
        }
    })

    it('narrows a structured numeric predicate only on normal return from a throwing validator', async () => {
        const src = [
            'function output = example(x)', "check(struct('input', x));", 'output = struct();',
            'output.samples = x;', 'opaque(output.samples);', 'end',
            'function check(req)', "r = struct('n', req.input);", 'if ~valid(r)', "    error('invalid');", 'end', 'end',
            'function ok = valid(a)', 'ok = isnumeric(a.n) && isscalar(a.n);', 'end'
        ].join('\n')
        for (const program of [src, src.replace("error('invalid')", 'return'), src.replace('req.input', 'req.other'),
            src.replace('&&', '||'), src.replace('r = struct', 'req.input = 0;\nr = struct')]) {
            const ws = makeWorkspace({})
            const shape = await ws.queryShape(ws.addFile('/repo/example.m', program), Position.create(0, 9))
            assert.strictEqual(shape.fields.samples.status === 'complete', program === src)
        }
    })

    it('keeps a throwing numeric guard after an earlier conditional return', async () => {
        const src = [
            'function output = example(x, skip)', "output = struct('count', 1);", 'if skip', '    return', 'end',
            'if ~isnumeric(x)', "    error('invalid');", 'end', "output = struct('count', x);", 'end'
        ].join('\n')
        for (const program of [src, src.replace("error('invalid')", 'disp(x)')]) {
            const ws = makeWorkspace({})
            const shape = await ws.queryShape(ws.addFile('/repo/example.m', program), Position.create(0, 9))
            assert.strictEqual(shape.coverageCauses.length === 0, program === src)
        }
    })

    it('partitions persistent lookups by the exact tuple and keeps possible matches for unknown components', async () => {
        const src = [
            'function y = sample(k)',
            'number = 1;',
            'saved = {number, 5};',
            'number = 2;',
            "[~, row] = store('get', 'test', saved);",
            "store('put', 'test', {uint8(1), 5}, struct('rate', 1));",
            "store('put', 'test', {1, 5}, struct('rate', 2));",
            "store('put', 'test', {1}, struct('rate', 3));",
            "store('put', 'test', {k, 5}, struct('rate', 4));",
            "store('put', 'test', {number, 5}, struct('rate', 5));",
            "store('put', 'test', {1, 5.01}, struct('rate', 6));",
            "store('put', 'test', {[1, 2], 5}, struct('rate', 7));",
            "store('put', 'test', {[1; 2], 5}, struct('rate', 8));",
            "store('put', 'test', {1i, 5}, struct('rate', 9));",
            'y = row.rate;',
            'end',
            typedStore
        ].join('\n')
        const check = async (sample: string, expected: number[]): Promise<void> => {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/sample.m', sample)
            const usage = await ws.query(uri, findPos(sample, 'rate', 9))
            assert.deepStrictEqual(usage.producers.map(p => p.range.start.line).sort((a, b) => a - b), expected)
            assert.ok(usage.coverageCauses.some(c => c.affects.includes('producer')))
        }
        await check(src, [6, 8])
        await check(src.replace('saved);', '{uint8(1), 5});'), [5, 8])
        await check(src.replace('saved);', '{[1; 2], 5});'), [8, 12])
        await check(src.replace('saved);', '{complex(0, 1), 5});'), [8, 13])
        await check(src.replace('saved);', '{1; 5});'), [6, 8])
        await check(src.replace('saved);', '{1, 5.01});'), [10])
        await check(src.replace('{number, 5};', '{1, NaN};').replace('1, 5.01', '1, NaN'), [10])
        await check(src.replace('number = 2;', 'saved{1} = k;'), [5, 6, 7, 8, 9, 10, 11, 12, 13])
        await check(src.replace('saved);', '{k, 5});'), [5, 6, 8, 9, 11, 12, 13])
        await check(src.replace('~strcmp(class(a),class(b)) || ', ''), [5, 6, 7, 8, 9, 10, 11, 12, 13])
    })

    it('links a persistent cell lookup to possible payloads in the same namespace only', async () => {
        const src = [
            'function y = useStore()',
            "a = struct('rate', 1);",
            "b = struct('rate', 2);",
            "store('put', 'alpha', a);",
            "store('put', 'beta', b);",
            "[~, row] = store('get', 'alpha');",
            'y = row.rate;',
            'end',
            'function varargout = store(action, varargin)',
            'persistent dict',
            'if isempty(dict), dict = struct(); end',
            'switch action',
            "case 'put'",
            '    name = char(varargin{1});',
            '    payload = varargin{2};',
            '    if ~isfield(dict, name), dict.(name) = struct(); end',
            '    bucket = dict.(name);',
            '    bucket.items{1} = payload;',
            '    dict.(name) = bucket;',
            "case 'get'",
            '    name = char(varargin{1});',
            '    bucket = dict.(name);',
            '    data = bucket.items{1};',
            '    varargout = {true, data};',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/useStore.m', src)
        const r = await ws.query(uri, findPos(src, 'rate', 2))
        assert.deepStrictEqual(r.producers.map(site => site.range.start.line), [1])
        assert.ok(r.coverageCauses.some(c => c.affects.includes('producer')))
        const shape = await ws.queryShape(uri, Position.create(1, 0))
        assert.deepStrictEqual(shape.fields.rate.readers.map(s => s.expression), ['row.rate'])
        const replaced = src.replace('bucket.items{1} = payload;', "payload = struct('rate', 3);\n    bucket.items{1} = payload;")
        const other = makeWorkspace()
        const otherUri = other.addFile('/repo/useStore.m', replaced)
        const disconnected = await other.queryShape(otherUri, Position.create(1, 0))
        assert.strictEqual(disconnected.fields.rate.readers.length, 0)
    })

    it('separates array receiver origins from unknown fields and dimension inputs', async () => {
        for (const source of ["struct('rate', externalValue())", 'externalValue()']) {
            const src = [
                'function [s, y] = arrays(n)',
                "s = struct('rate', 4);",
                'externalSink(s);',
                'seed = ' + source + ';',
                'rows = repmat(seed, n, 1);',
                'rows(1) = seed;',
                'view = reshape(rows, 1, n);',
                'y = consume(view(1));',
                'end',
                'function y = consume(row)',
                'y = row.rate;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/arrays.m', src)
            const result = await ws.queryShape(uri, Position.create(1, 0))
            assert.strictEqual(result.unresolvedCandidates.some(c => c.expression === 'row.rate'), source === 'externalValue()', source)
            assert.strictEqual(result.fields.rate.readers.length, 0)
        }
    })

    it('resolves linear and row-column cell selectors in MATLAB order', async () => {
        for (const selector of ['2', '2, 1']) {
            const src = [
                'function y = selectEntry()',
                'a.k = 1; b.k = 2; c.k = 3; d.k = 4;',
                'values = {a, b; c, d};',
                'item = values{' + selector + '};',
                'y = item.k;', 'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/selectEntry.m', src)
            const r = await ws.query(uri, findPos(src, 'k', 4))
            assert.deepStrictEqual(r.coverageCauses, [])
            assert.deepStrictEqual(r.producers.map(p => p.expression), ['c.k = 3'])
        }
    })

    it('follows a fresh copy across sibling field writes inside an open loop', async () => {
        const src = [
            'function testCopy(types)', 'base.channel.cfo = 1;',
            'for k = types', '    cfg = base;', '    cfg.jammer = k;',
            '    y = cfg.channel.cfo;', 'end', 'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/testCopy.m', src)
        const r = await ws.query(uri, findPos(src, 'cfo', 1))
        assert.deepStrictEqual(r.producers.map(p => p.expression), ['base.channel.cfo = 1'])
        assert.ok(!r.unresolvedCandidates.some(c => c.kind === 'loop_carried_taint'))
    })

    it('preserves the numeric origin of an initial value and a validated loop counter', async () => {
        const source = [
            'function result = search(L)',
            'validateLength(L);',
            'offset = 5; best = offset;',
            'for i = offset + (-L:L)',
            '    if i > 2, best = i; end',
            'end',
            'result = struct();',
            'result.delay = best;',
            'end',
            'function validateLength(x, minValue)',
            'if nargin < 2, minValue = 1; end',
            'if ~isnumeric(x) || x < minValue',
            "    if minValue > 0, error('invalid value'); else, error('invalid minimum'); end",
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/search.m', source)
        const r = await ws.queryShape(uri, Position.create(0, 9))
        assert.strictEqual(r.fields.delay.produced, 'always')
        assert.deepStrictEqual(r.unresolvedCandidates, [])
    })

    it('separates branch-local resets from feedback through an earlier iteration', async () => {
        for (const carry of [false, true]) {
            const src = [
                'function output = runCases(n, active)',
                "s = struct('rate', 0);",
                'for k = 1:n',
                '    if active(k)',
                '        inspect(k);',
                carry ? "        s = struct('rate', s);" : "        s = struct('rate', k);",
                '        output = s.rate;',
                '    end',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/runCases.m', src)
            const r = await ws.query(uri, findPos(src, 'rate', 2))
            assert.strictEqual(r.unresolvedCandidates.some(c => c.kind === 'loop_carried_taint' && c.expression === 's'), carry)
        }
    })

    it('handles badCfgs aggregate escape, rmfield kill + pre-kill cursor, orderfields, conditional writes, and per-call-site isolation', async () => {
        const src = [
            'function testBadCfgs()',
            'baseCfg = struct();',
            'baseCfg.channel.cfo = 0.025;',
            'badCfgs = {};',
            'c = baseCfg; c.channel.cfo = -0.01; badCfgs{end + 1} = c;',
            'consume(badCfgs{1});',
            'end',
            'function consume(cfg)',
            'v = cfg.channel.cfo;',
            'end'
        ].join('\n')
        const rmAndOrderSrc = [
            'function testRmAndOrder(flag)',
            'base = struct(\'cfoPolicy\', "sep", \'version\', "2");',
            'if flag',
            '    base.version = "3";',
            'end',
            'ord = orderfields(base);',
            'v = ord.version;',
            'stripped = rmfield(base, \'cfoPolicy\');',
            'gone = stripped.cfoPolicy;',
            'end'
        ].join('\n')
        const isoSrc = [
            'function y = idStruct(x)',
            'y = x;',
            'end',
            'function testIsolation()',
            's1 = struct(\'k\', 1);',
            's2 = struct(\'k\', 2);',
            'r1 = idStruct(s1);',
            'r2 = idStruct(s2);',
            'a = r1.k;',
            'b = r2.k;',
            'end'
        ].join('\n')

        const ws1 = makeWorkspace()
        const u1 = ws1.addFile('/repo/testBadCfgs.m', src)
        const rBad = await ws1.query(u1, findPos(src, 'cfo', 2))
        assert.deepStrictEqual(rBad.coverageCauses, [])
        assert.deepStrictEqual(rBad.producers.map(p => p.expression), ['c.channel.cfo = -0.01'])
        assert.deepStrictEqual(rBad.readers.map(p => p.expression), ['cfg.channel.cfo'])

        const uncertain = src.replace('badCfgs{1}', 'badCfgs{idx}').replace('testBadCfgs()', 'testBadCfgs(idx)')
        const wsUnknown = makeWorkspace()
        const uUnknown = wsUnknown.addFile('/repo/testBadCfgs.m', uncertain)
        const unresolved = await wsUnknown.query(uUnknown, findPos(uncertain, 'cfo', 2))
        assert.ok(unresolved.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing'))

        const ws2 = makeWorkspace()
        const u2 = ws2.addFile('/repo/testRmAndOrder.m', rmAndOrderSrc)
        // orderfields preserves provenance cleanly (complete!) with both unconditional & conditional producers
        const rOrd = await ws2.query(u2, findPos(rmAndOrderSrc, 'version', 2))
        assert.deepStrictEqual(rOrd.coverageCauses, [])
        assert.strictEqual(rOrd.producers.length, 2)
        assert.strictEqual(rOrd.producers.filter(p => p.conditional).length, 1)
        // rmfield kills cfoPolicy for `gone = stripped.cfoPolicy`
        const rGone = await ws2.query(u2, findPos(rmAndOrderSrc, 'cfoPolicy', 2))
        assert.strictEqual(rGone.producers.length, 0)
        // Cursor directly on rmfield key `'cfoPolicy'` selects pre-kill `(base, ['cfoPolicy'])` and finds the producer!
        const rPreKill = await ws2.query(u2, findPos(rmAndOrderSrc, 'cfoPolicy', 1))
        assert.strictEqual(rPreKill.producers.length, 1)

        // Per-call-site relational summary isolation: r1.k sees ONLY s1 (line 4), NOT s2 (line 5)!
        const ws3 = makeWorkspace()
        const u3 = ws3.addFile('/repo/testIsolation.m', isoSrc)
        const rIso = await ws3.query(u3, findPos(isoSrc, 'k', 2))
        assert.strictEqual(rIso.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.deepStrictEqual(rIso.producers.map(p => p.range.start.line), [4])
    })

    it('rejects known object properties (RandStream / classdef) as unsupported and handles caller eval, mutated persistent, and recursive cycles', async () => {
        const objSrc = [
            'function testObj()',
            'sCompile = RandStream(\'mt19937ar\', \'Seed\', 1);',
            'st = sCompile.State;',
            'end'
        ].join('\n')
        const evalSrc = [
            'function caller()',
            'cfg = struct(\'x\', 1);',
            'evilCallee();',
            'v = cfg.x;',
            'end',
            'function evilCallee()',
            'assignin(\'caller\', \'cfg\', struct(\'x\', 99));',
            'end'
        ].join('\n')
        const recSrc = [
            'function y = rec(x)',
            'y = rec(x);',
            'v = y.a;',
            'end'
        ].join('\n')
        const cacheSrc = [
            'function v = cacheStore(k)',
            'persistent store',
            'if isempty(store)',
            '    store = struct();',
            'end',
            'store.alpha = 1;',
            'v = store.alpha;',
            'end'
        ].join('\n')

        const wsObj = makeWorkspace({
            externalMetadata: { RandStream: { name: 'RandStream' } }
        })
        const uObj = wsObj.addFile('/repo/testObj.m', objSrc)
        const rObj = await wsObj.tryQuery(uObj, findPos(objSrc, 'State', 0))
        assert.ok(rObj.outcome === 'unsupported')
        assert.ok(rObj.reason.includes('RandStream'))

        const wsEval = makeWorkspace()
        const uEval = wsEval.addFile('/repo/evalCaller.m', evalSrc)
        const rEval = await wsEval.query(uEval, findPos(evalSrc, 'x', 1))
        assert.ok(rEval.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))
        assert.ok(rEval.unresolvedCandidates.some(c => c.kind === 'eval_or_assignin_taint'))

        // Recursive cycle terminates cleanly via memoization and reports partial
        const wsRec = makeWorkspace()
        const uRec = wsRec.addFile('/repo/rec.m', recSrc)
        const rRec = await wsRec.query(uRec, findPos(recSrc, 'a', 0))
        assert.ok(rRec.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))

        // Mutated persistent store reports mutated_persistent_storage
        const wsCache = makeWorkspace()
        const uCache = wsCache.addFile('/repo/cacheStore.m', cacheSrc)
        const rCache = await wsCache.query(uCache, findPos(cacheSrc, 'alpha', 1))
        assert.ok(rCache.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))
        assert.ok(rCache.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))
    })

    it('enforces loop fixed-point taint, nested break/continue isolation, and try/catch throw-point versions (#1, #2, #3)', async () => {
        // #1: Loop-carried growing nesting attaches loop_carried_taint (never false-complete)
        const loopSrc = [
            'function v = growLoop(n)',
            's = struct(\'b\', 1);',
            'for i = 1:n',
            '    s.a = s;',
            'end',
            'v = s.a.a.a.b;',
            'end'
        ].join('\n')
        const wsLoop = makeWorkspace()
        const uLoop = wsLoop.addFile('/repo/growLoop.m', loopSrc)
        const rLoop = await wsLoop.query(uLoop, findPos(loopSrc, 'b', 1))
        assert.strictEqual(rLoop.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(rLoop.unresolvedCandidates.some(c => c.kind === 'loop_carried_taint'))

        // #2: Nested break in both branches stops post-break overwrite `s.a = 2`, retaining real producer `s.a = 1`
        const breakSrc = [
            'function v = breakTest(flag)',
            's = struct(\'a\', 0);',
            'while true',
            '    s.a = 1;',
            '    if flag',
            '        break;',
            '    else',
            '        break;',
            '    end',
            '    s.a = 2;',
            'end',
            'v = s.a;',
            'end'
        ].join('\n')
        const wsBreak = makeWorkspace()
        const uBreak = wsBreak.addFile('/repo/breakTest.m', breakSrc)
        const rBreak = await wsBreak.query(uBreak, findPos(breakSrc, 'a', 3))
        assert.strictEqual(rBreak.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        const breakProdLines = rBreak.producers.map(p => p.range.start.line)
        assert.ok(breakProdLines.includes(3), `Expected line 3 (s.a = 1) in producers: ${JSON.stringify(breakProdLines)}`)
        assert.ok(!breakProdLines.includes(9), `Dead post-break write at line 9 must NOT be a producer: ${JSON.stringify(breakProdLines)}`)

        // #3: Conditional throw point inside try retains `s.a = 1` entering catch
        const trySrc = [
            'function v = tryTest(cond)',
            's = struct(\'a\', 0);',
            'try',
            '    s.a = 1;',
            '    if cond',
            '        error(\'boom\');',
            '    end',
            '    s.a = 2;',
            'catch',
            '    v = s.a;',
            'end',
            'end'
        ].join('\n')
        const wsTry = makeWorkspace()
        const uTry = wsTry.addFile('/repo/tryTest.m', trySrc)
        const tryReadPos = findPos(trySrc, 'v = s.a;', 0)
        const rTry = await wsTry.query(uTry, Position.create(tryReadPos.line, tryReadPos.character + 6))
        const tryProdLines = rTry.producers.map(p => p.range.start.line)
        assert.ok(tryProdLines.includes(3), `Expected conditional throw-point producer at line 3: ${JSON.stringify(tryProdLines)}`)
    })

    it('links mixed helpers, propagates base-workspace assignin, evaluates getfield/setfield keys, and flags unknown-origin/fresh-nested/script/operator cases (#5-#13, #16, #18)', async () => {
        // #5a: Mixed helper `h(s, k)` links caller `cfg` into symbolic `s.a` query
        const mixedSrc = [
            'function v = callMixed()',
            'cfg = struct(\'a\', 1, \'b\', 2);',
            'v = h(cfg, \'b\');',
            'end',
            'function out = h(s, k)',
            'out = s.a;',
            'tmp = s.(k);',
            'end'
        ].join('\n')
        const wsMixed = makeWorkspace()
        const uMixed = wsMixed.addFile('/repo/mixedHelper.m', mixedSrc)
        const rMixed = await wsMixed.query(uMixed, findPos(mixedSrc, 'a', 1))
        assert.strictEqual(rMixed.producers.length, 1)
        assert.strictEqual(rMixed.producers[0].range.start.line, 1)

        // #6: `assignin('base', ...)` inside callee invoked from script downgrades post-call script reads
        const baseScriptSrc = [
            's = struct(\'a\', 1);',
            'mutateBase();',
            'v = s.a;'
        ].join('\n')
        const baseMutSrc = [
            'function mutateBase()',
            'assignin(\'base\', \'s\', struct(\'a\', 2));',
            'end'
        ].join('\n')
        const wsBase = makeWorkspace({ pathMap: { mutateBase: '/repo/mutateBase.m' } })
        const uBase = wsBase.addFile('/repo/baseScript.m', baseScriptSrc)
        wsBase.addFile('/repo/mutateBase.m', baseMutSrc)
        const baseReadPos = findPos(baseScriptSrc, 'v = s.a;', 0)
        const rBase = await wsBase.query(uBase, Position.create(baseReadPos.line, baseReadPos.character + 6))
        assert.strictEqual(rBase.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(rBase.unresolvedCandidates.some(c => c.kind === 'eval_or_assignin_taint'))

        // #7a: Dynamic `getfield(s, k.a)` evaluates `k.a` so `k.a` is reported as a reader!
        const gfSrc = [
            'function v = readDynKey(s)',
            'k = struct(\'a\', \'x\');',
            'v = getfield(s, k.a);',
            'end'
        ].join('\n')
        const wsGf = makeWorkspace()
        const uGf = wsGf.addFile('/repo/gfKey.m', gfSrc)
        const gfKeyPos = findPos(gfSrc, '\'a\'', 0)
        const rGf = await wsGf.query(uGf, Position.create(gfKeyPos.line, gfKeyPos.character + 1))
        assert.ok(rGf.readers.some(r => r.range.start.line === 2), `Expected k.a reader at line 2: ${JSON.stringify(rGf.readers)}`)

        // #8 & #9: Unknown-origin setfield/rmfield/indexed-write and fresh-root holding unknown nested param downgrade to partial
        const unlinkedSrc = [
            'function main()',
            't = struct();',
            't.a = struct(\'b\', 1);',
            'x = t.a.b;',
            'end',
            'function u(input)',
            'fresh = struct();',
            'fresh.a = input;',
            'v = fresh.a.b;',
            'end'
        ].join('\n')
        const wsNested = makeWorkspace()
        const uNested = wsNested.addFile('/repo/freshNested.m', unlinkedSrc)
        const rNested = await wsNested.query(uNested, findPos(unlinkedSrc, 'b', 1))
        assert.strictEqual(
            rNested.coverageCauses.some(cause => cause.affects.includes('reader')),
            true,
            'Fresh root holding unknown nested param must NOT be proven disjoint'
        )

        const sfUnknownSrc = [
            'function main()',
            't = struct(\'a\', 1);',
            'x = t.a;',
            'end',
            'function u(s)',
            's = setfield(s, \'a\', 2);',
            'end'
        ].join('\n')
        const wsSfU = makeWorkspace()
        const uSfU = wsSfU.addFile('/repo/sfUnknown.m', sfUnknownSrc)
        const rSfU = await wsSfU.query(uSfU, findPos(sfUnknownSrc, 'a', 1))
        assert.strictEqual(
            rSfU.coverageCauses.some(cause => cause.affects.includes('producer')),
            true,
            'Unlinked setfield write must downgrade producers to partial'
        )

        // #10: Ancestor reader `t = s.a` and ancestor check `isfield(s, 'a')` emitted with matchRole='ancestor_access'
        const ancSrc = [
            'function testAnc()',
            's = struct();',
            's.a = struct(\'b\', 1);',
            'ok = isfield(s, \'a\');',
            't = s.a;',
            'v = s.a.b;',
            'end'
        ].join('\n')
        const wsAnc = makeWorkspace()
        const uAnc = wsAnc.addFile('/repo/testAnc.m', ancSrc)
        const rAnc = await wsAnc.query(uAnc, findPos(ancSrc, 'b', 1))
        assert.deepStrictEqual(rAnc.coverageCauses, [])
        assert.ok(rAnc.readers.some(r => r.range.start.line === 4 && r.matchRole === 'ancestor_access'))
        assert.ok(rAnc.existenceChecks.some(e => e.range.start.line === 3 && e.matchRole === 'ancestor_access'))

        // #11a: Argument-dependent persistent init is flagged as partial (mutated_persistent_storage)
        const persArgSrc = [
            'function r = firstVal(a)',
            'persistent p',
            'if isempty(p)',
            '    p = a;',
            'end',
            'r = p;',
            'end',
            'function caller()',
            'a = struct(\'x\', 1);',
            'b = struct(\'x\', 2);',
            'r1 = firstVal(a);',
            'r2 = firstVal(b);',
            'v = r2.x;',
            'end'
        ].join('\n')
        const wsPersArg = makeWorkspace()
        const uPersArg = wsPersArg.addFile('/repo/persArg.m', persArgSrc)
        const rPersArg = await wsPersArg.query(uPersArg, findPos(persArgSrc, 'x', 2))
        assert.strictEqual(rPersArg.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(rPersArg.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))

        // #12: Script dotted write is NOT treated as fresh local struct
        const scrWriteSrc = [
            'cfg.foo = 1;',
            'x = cfg.bar;'
        ].join('\n')
        const wsScr = makeWorkspace()
        const uScr = wsScr.addFile('/repo/scrWrite.m', scrWriteSrc)
        const rScr = await wsScr.query(uScr, findPos(scrWriteSrc, 'bar', 0))
        assert.strictEqual(rScr.coverageCauses.some(cause => cause.affects.includes('producer')), true)

        // #16: Bare zero-arg function calls (`out = makeCfg;` and `abort;`)
        const bareSrc = [
            'function v = useBare(flag)',
            'c = makeCfg;',
            'if flag',
            '    abort;',
            '    c.x = 99;',
            'end',
            'v = c.x;',
            'end',
            'function c = makeCfg()',
            'c = struct(\'x\', 1);',
            'end',
            'function abort()',
            'error(\'stop\');',
            'end'
        ].join('\n')
        const wsBare = makeWorkspace()
        const uBare = wsBare.addFile('/repo/bareCalls.m', bareSrc)
        const rBare = await wsBare.query(uBare, findPos(bareSrc, 'x', 1))
        assert.strictEqual(rBare.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.deepStrictEqual(rBare.producers.map(p => p.range.start.line), [9])

        // #18: Non-retroactive eval keeps pre-eval producers complete while post-eval producers are partial
        const nonRetroSrc = [
            'function [v1, v2] = evalOrder()',
            's = struct(\'a\', 1);',
            'v1 = s.a;',
            'eval(\'s.a = 2;\');',
            'v2 = s.a;',
            'end'
        ].join('\n')
        const wsEvalOrd = makeWorkspace()
        const uEvalOrd = wsEvalOrd.addFile('/repo/evalOrder.m', nonRetroSrc)
        const rBefore = await wsEvalOrd.query(uEvalOrd, findPos(nonRetroSrc, 'a', 1))
        assert.strictEqual(rBefore.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.strictEqual(rBefore.coverageCauses.some(cause => cause.affects.includes('reader')), true)
        const afterPos = findPos(nonRetroSrc, 'v2 = s.a;', 0)
        const rAfter = await wsEvalOrd.query(uEvalOrd, Position.create(afterPos.line, afterPos.character + 7))
        assert.strictEqual(rAfter.coverageCauses.some(cause => cause.affects.includes('producer')), true)

        // #13 & #24: Real classdef with operator overload `plus(a, b)` vs normal instance method `readMax(obj)`
        const clsOpSrc = [
            'classdef Box',
            '    properties',
            '        foo = 1',
            '    end',
            '    methods',
            '        function y = plus(a, b)',
            '            y = a.foo + b.foo;',
            '        end',
            '        function z = readMax(obj)',
            '            z = obj.bar;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const callerOpSrc = [
            'function [v1, v2] = checkOp()',
            's = struct(\'foo\', 10, \'bar\', 20);',
            'v1 = s.foo;',
            'v2 = s.bar;',
            'end'
        ].join('\n')
        const boxCodeInfo = makeCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [],
                classScope: {
                    declarationNameId: { name: 'Box', range: [0, 9, 0, 12] },
                    range: [0, 0, 12, 3],
                    isPublic: true,
                    baseClasses: [],
                    properties: [
                        { name: 'foo', range: [2, 8, 2, 11] }
                    ],
                    enumerations: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    nestedScopes: [
                        makeRawFunction('plus', [5, 21, 5, 25], [5, 8, 7, 11], { inputArgs: ['a', 'b'], outputArgs: ['y'] }),
                        makeRawFunction('readMax', [8, 21, 8, 28], [8, 8, 10, 11], { inputArgs: ['obj'], outputArgs: ['z'] })
                    ]
                }
            }
        } as unknown as Partial<CodeInfo>)
        const wsOp = makeWorkspace()
        const uBox = wsOp.addFile('/repo/Box.m', clsOpSrc, '', boxCodeInfo)
        const uOp = wsOp.addFile('/repo/checkOp.m', callerOpSrc)
        // Operator overload `plus(a, b)` reading `a.foo` must NOT be suppressed as disjoint -> partial readers
        const rOpFoo = await wsOp.query(uOp, findPos(callerOpSrc, 'foo', 1))
        assert.strictEqual(
            rOpFoo.coverageCauses.some(cause => cause.affects.includes('reader')),
            true,
            'Operator overload plus(a, b) reading a.foo must NOT be suppressed as disjoint'
        )
        // Normal instance method `readMax(obj)` reading `obj.bar` IS proven non-struct -> `s.bar` stays complete!
        const rOpBar = await wsOp.query(uOp, findPos(callerOpSrc, 'bar', 1))
        assert.strictEqual(rOpBar.coverageCauses.some(cause => cause.affects.includes('reader')), false)
        // Direct query on `obj.bar` inside classdef method returns unsupported
        const rDirectObj = await wsOp.tryQuery(uBox, findPos(clsOpSrc, 'bar', 0))
        assert.ok(rDirectObj.outcome === 'unsupported')
    })

    it('covers re-review regressions: specialized arg-dependent persistent, direct global assignin, dotted/multi-target helper keys, dynamic-first LHS tail, two-state catch ambiguity, literal-only getfield helper, 3-hop alwaysThrows, and xor overload', async () => {
        // R1: Specialized argument-dependent persistent init stays partial (`mutated_persistent_storage`)
        const specPersSrc = [
            'function v = caller()',
            'a = struct(\'x\', 1);',
            'b = struct(\'x\', 2);',
            'r1 = firstKeyed(a, \'other\');',
            'r2 = firstKeyed(b, \'other\');',
            'v = r2.x;',
            'end',
            'function r = firstKeyed(a, k)',
            'persistent p',
            'if isempty(p)',
            '    p = a;',
            'end',
            'q = struct(\'other\', 0);',
            'unused = q.(k);',
            'r = p;',
            'end'
        ].join('\n')
        const wsSpecPers = makeWorkspace()
        const uSpecPers = wsSpecPers.addFile('/repo/specPers.m', specPersSrc)
        const spPos = findPos(specPersSrc, 'v = r2.x;', 0)
        const rSpecPers = await wsSpecPers.query(uSpecPers, Position.create(spPos.line, spPos.character + 7))
        assert.strictEqual(rSpecPers.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(rSpecPers.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))

        // R2: Direct same-function `global cfg; cfg = ...; assignin('base', ...); v = cfg.a;`
        const dirGlobSrc = [
            'function v = f()',
            'global cfg',
            'cfg = struct(\'a\', 1);',
            'assignin(\'base\', \'cfg\', struct(\'a\', 2));',
            'v = cfg.a;',
            'end'
        ].join('\n')
        const wsDirGlob = makeWorkspace()
        const uDirGlob = wsDirGlob.addFile('/repo/dirGlob.m', dirGlobSrc)
        const dgPos = findPos(dirGlobSrc, 'v = cfg.a;', 0)
        const rDirGlob = await wsDirGlob.query(uDirGlob, Position.create(dgPos.line, dgPos.character + 8))
        assert.strictEqual(rDirGlob.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(rDirGlob.unresolvedCandidates.some(c => c.kind === 'eval_or_assignin_taint'))

        // R3: Dotted-base helper key `h(a, b, 'x')` with `b.inner.(k)` selects `b.inner.x` (NOT `a.x`!),
        //     and multi-target helper key fails closed as `unsupported`
        const dottedHelperSrc = [
            'function caller()',
            'a = struct(\'x\', 1);',
            'b = struct();',
            'b.inner = struct(\'x\', 2);',
            'h(a, b, \'x\');',
            'end',
            'function v = h(a, b, k)',
            'v = b.inner.(k);',
            'end'
        ].join('\n')
        const wsDotH = makeWorkspace()
        const uDotH = wsDotH.addFile('/repo/dottedHelper.m', dottedHelperSrc)
        const dhPos = findPos(dottedHelperSrc, 'h(a, b, \'x\')', 0)
        const rDotH = await wsDotH.query(uDotH, Position.create(dhPos.line, dhPos.character + 9))
        assert.strictEqual(rDotH.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.deepStrictEqual(rDotH.producers.map(p => p.range.start.line), [3])

        const multiHelperSrc = [
            'function caller()',
            'a = struct(\'x\', 1);',
            'b = struct(\'x\', 2);',
            'h(a, b, \'x\');',
            'end',
            'function v = h(a, b, k)',
            'v = a.(k) + b.(k);',
            'end'
        ].join('\n')
        const wsMultiH = makeWorkspace()
        const uMultiH = wsMultiH.addFile('/repo/multiHelper.m', multiHelperSrc)
        const mhPos = findPos(multiHelperSrc, 'h(a, b, \'x\')', 0)
        const rMultiH = await wsMultiH.tryQuery(uMultiH, Position.create(mhPos.line, mhPos.character + 9))
        assert.ok(rMultiH.outcome === 'unsupported')

        // R4: Dynamic-first LHS tail `s.(k).a(keys.b) = 0; v = keys.b;` reports LHS read of `keys.b`
        const dynLhsSrc = [
            'function v = f(s, k)',
            'keys = struct(\'b\', 1);',
            's.(k).a(keys.b) = 0;',
            'v = keys.b;',
            'end'
        ].join('\n')
        const wsDynLhs = makeWorkspace()
        const uDynLhs = wsDynLhs.addFile('/repo/dynLhs.m', dynLhsSrc)
        const dlPos = findPos(dynLhsSrc, 'v = keys.b;', 0)
        const rDynLhs = await wsDynLhs.query(uDynLhs, Position.create(dlPos.line, dlPos.character + 9))
        assert.ok(rDynLhs.readers.some(r => r.range.start.line === 2), `Expected keys.b reader at line 2: ${JSON.stringify(rDynLhs.readers)}`)

        // R8: 3-hop transitive alwaysThrows (`main -> a -> b -> c -> error`) terminates unreachable write
        const hopSrc = [
            'function v = main(cond)',
            's = struct(\'x\', 1);',
            'if cond',
            '    a();',
            '    s.x = 99;',
            'end',
            'v = s.x;',
            'end',
            'function a()',
            'b();',
            'end',
            'function b()',
            'c();',
            'end',
            'function c()',
            'error(\'boom\');',
            'end'
        ].join('\n')
        const wsHop = makeWorkspace()
        const uHop = wsHop.addFile('/repo/hopThrow.m', hopSrc)
        const hopPos = findPos(hopSrc, 'v = s.x;', 0)
        const rHop = await wsHop.query(uHop, Position.create(hopPos.line, hopPos.character + 6))
        assert.strictEqual(rHop.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.deepStrictEqual(rHop.producers.map(p => p.range.start.line), [1])

        // R9: Two-state catch ambiguity (`s = struct('a', 0); try; s.a = 1; error('boom'); catch; v = s.a; end`) emits try_catch_ambiguous
        const twoTrySrc = [
            'function v = twoTry()',
            's = struct(\'a\', 0);',
            'try',
            '    s.a = 1;',
            '    error(\'boom\');',
            'catch',
            '    v = s.a;',
            'end',
            'end'
        ].join('\n')
        const wsTwoTry = makeWorkspace()
        const uTwoTry = wsTwoTry.addFile('/repo/twoTry.m', twoTrySrc)
        const ttPos = findPos(twoTrySrc, 'v = s.a;', 0)
        const rTwoTry = await wsTwoTry.query(uTwoTry, Position.create(ttPos.line, ttPos.character + 6))
        assert.strictEqual(rTwoTry.coverageCauses.some(cause => cause.affects.includes('producer')), true)
        assert.ok(rTwoTry.unresolvedCandidates.some(c => c.kind === 'try_catch_ambiguous'))

        // R10: Literal-only `getfield(s, k)` helper stays `complete`
        const gfHelpSrc = [
            'function v = main()',
            's = struct(\'a\', 1);',
            'v = h(s, \'a\');',
            'end',
            'function v = h(s, k)',
            'v = getfield(s, k);',
            'end'
        ].join('\n')
        const wsGfH = makeWorkspace()
        const uGfH = wsGfH.addFile('/repo/gfHelper.m', gfHelpSrc)
        const gfhPos = findPos(gfHelpSrc, '\'a\'', 0)
        const rGfH = await wsGfH.query(uGfH, Position.create(gfhPos.line, gfhPos.character + 1))
        assert.deepStrictEqual(rGfH.coverageCauses, [])
        assert.ok(rGfH.readers.some(r => r.syntaxKind === 'helper_read'))

        // R11: `xor(a, b)` classdef operator overload does NOT suppress `a.foo` as a class instance
        const xorClsSrc = [
            'classdef XorBox',
            '    methods',
            '        function y = xor(a, b)',
            '            y = a.foo;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const xorCallerSrc = [
            'function v = checkXor()',
            's = struct(\'foo\', 1);',
            'v = s.foo;',
            'end'
        ].join('\n')
        const xorCodeInfo = makeCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [],
                classScope: {
                    declarationNameId: { name: 'XorBox', range: [0, 9, 0, 15] },
                    range: [0, 0, 6, 3],
                    isPublic: true,
                    baseClasses: [],
                    properties: [],
                    enumerations: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    nestedScopes: [
                        makeRawFunction('xor', [2, 21, 2, 24], [2, 8, 4, 11], { inputArgs: ['a', 'b'], outputArgs: ['y'] })
                    ]
                }
            }
        } as unknown as Partial<CodeInfo>)
        const wsXor = makeWorkspace()
        wsXor.addFile('/repo/XorBox.m', xorClsSrc, '', xorCodeInfo)
        const uXor = wsXor.addFile('/repo/checkXor.m', xorCallerSrc)
        const rXor = await wsXor.query(uXor, findPos(xorCallerSrc, 'foo', 1))
        assert.strictEqual(rXor.coverageCauses.some(cause => cause.affects.includes('reader')), true)

        // Round 3 #1: Mixed supported var target + unsupported indexed target poisons helper key -> unsupported
        const mixedTargetSrc = [
            'function caller()',
            'a = struct(\'x\', 1);',
            'b = struct(\'x\', 2);',
            'h(a, b, \'x\');',
            'end',
            'function v = h(a, b, k)',
            'v = a.(k) + b(1).(k);',
            'end'
        ].join('\n')
        const wsMixT = makeWorkspace()
        const uMixT = wsMixT.addFile('/repo/mixedTarget.m', mixedTargetSrc)
        const mixTPos = findPos(mixedTargetSrc, '\'x\'', 2)
        const rMixT = await wsMixT.tryQuery(uMixT, Position.create(mixTPos.line, mixTPos.character + 1))
        assert.ok(rMixT.outcome === 'unsupported')

        // Round 3 #2: Conditional normal return before `error` in recursive helper does NOT drop later reader `v = s.y`
        const condRetEngSrc = [
            'function v = main()',
            's = struct(\'x\', 1, \'y\', 2);',
            'a(0);',
            's.x = 99;',
            'v = s.y;',
            'end',
            'function a(n)',
            'if n == 0',
            '    return;',
            'end',
            'a(n - 1);',
            'error(\'boom\');',
            'end'
        ].join('\n')
        const wsCondRet = makeWorkspace()
        const uCondRet = wsCondRet.addFile('/repo/condRetEng.m', condRetEngSrc)
        const yLitPos = findPos(condRetEngSrc, '\'y\'', 0)
        const rCondRet = await wsCondRet.query(uCondRet, Position.create(yLitPos.line, yLitPos.character + 1))
        assert.deepStrictEqual(rCondRet.coverageCauses, [])
        assert.strictEqual(rCondRet.readers.length, 1)
        assert.ok(rCondRet.readers[0].expression.includes('s.y'))

        // Round 3 #3: Always-throwing assignment RHS (`x = abort()`) terminates execution before unreachable `s.a = 2`
        const assignThrowSrc = [
            'function v = main()',
            's = struct(\'a\', 1);',
            'x = abort();',
            's.a = 2;',
            'v = s.a;',
            'end',
            'function out = abort()',
            'error(\'fatal\');',
            'end'
        ].join('\n')
        const wsAssignThrow = makeWorkspace()
        const uAssignThrow = wsAssignThrow.addFile('/repo/assignThrow.m', assignThrowSrc)
        const aLitPos = findPos(assignThrowSrc, '\'a\'', 0)
        const rAssignThrow = await wsAssignThrow.query(uAssignThrow, Position.create(aLitPos.line, aLitPos.character + 1))
        assert.deepStrictEqual(rAssignThrow.coverageCauses, [])
        assert.strictEqual(rAssignThrow.producers.length, 1)
        assert.strictEqual(rAssignThrow.readers.length, 0)

        // Round 3 #5: Multi-assignment target call pre-resolution (`[s.('x').a(indexOf(keys)), u] = deal(1, 2)`)
        const multiCallTargetSrc = [
            'function main()',
            'keys = struct(\'b\', 1);',
            's = struct(\'x\', struct(\'a\', [10, 20]));',
            '[s.(\'x\').a(indexOf(keys)), u] = deal(1, 2);',
            'end',
            'function idx = indexOf(k)',
            'idx = k.b;',
            'end'
        ].join('\n')
        const wsMultiCall = makeWorkspace()
        const uMultiCall = wsMultiCall.addFile('/repo/multiCallTarget.m', multiCallTargetSrc)
        const rMultiCall = await wsMultiCall.query(uMultiCall, findPos(multiCallTargetSrc, 'b', 1))
        assert.deepStrictEqual(rMultiCall.coverageCauses, [])
        assert.strictEqual(rMultiCall.readers.length, 1)
        assert.ok(rMultiCall.readers[0].expression.includes('k.b'))
    })
})

describe('FieldPathEngine (Wave 9b Struct Shape & Precision Upgrades)', () => {
    it('preserves absent branch state in joinEnvs and projectVersions without loop false-taint', async () => {
        const src = [
            'function cfg = build(flag)',
            'cfg = struct();',
            'cfg.alwaysField = 1;',
            'if flag',
            '    sub = struct(\'x\', 1);',
            '    cfg.optSub = sub;',
            'end',
            'for k = 1:3',
            '    if flag',
            '        loopVar = struct(\'a\', 1);',
            '    end',
            'end',
            'afterLoop = loopVar;',
            'if isfield(cfg, \'optSub\')',
            '    v = cfg.optSub.x;',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/build.m', src)
        const res = await ws.queryShape(uri, findPos(src, 'cfg', 0))
        assert.deepStrictEqual(res.coverageCauses, [])
        assert.strictEqual(res.fields.alwaysField.produced, 'always')
        assert.strictEqual(res.fields.optSub.produced, 'conditional')
        assert.strictEqual(res.fields.optSub.children.x.produced, 'conditional')
        assert.strictEqual(res.fields.optSub.children.x.consumed, 'optional')
        assert.strictEqual(res.fields.optSub.hasExistenceCheck, true)

        // Post-loop joined version `afterLoop = loopVar` carries absent branch from pre-loop -> conditional, not always!
        const resLoop = await ws.queryShape(uri, findPos(src, 'afterLoop', 0))
        assert.deepStrictEqual(resLoop.coverageCauses, [])
        assert.strictEqual(resLoop.fields.a.produced, 'conditional')
    })

    it('tracks per-call-edge conditionality across function boundaries (outer optional vs inner required)', async () => {
        const mainSrc = [
            'function cfg = entry(L)',
            'cfg = struct();',
            'cfg.waveform = struct(\'nSymbols\', 200, \'rrcBeta\', 0.25, \'rrcSpan\', 20);',
            'n = cfg.waveform.nSymbols;',
            'if L ~= 1',
            '    y = rrcChannel(cfg);',
            'end',
            'end'
        ].join('\n')
        const rrcSrc = [
            'function y = rrcChannel(cfg)',
            'y = cfg.waveform.rrcBeta + cfg.waveform.rrcSpan;',
            'end'
        ].join('\n')
        const ws = makeWorkspace({ pathMap: { rrcChannel: '/repo/rrcChannel.m' } })
        const mainUri = ws.addFile('/repo/entry.m', mainSrc)
        const rrcUri = ws.addFile('/repo/rrcChannel.m', rrcSrc)

        const outerRes = await ws.queryShape(mainUri, findPos(mainSrc, 'cfg', 0))
        assert.deepStrictEqual(outerRes.coverageCauses, [])
        assert.strictEqual(outerRes.fields.waveform.children.nSymbols.consumed, 'required')
        assert.strictEqual(outerRes.fields.waveform.children.rrcBeta.consumed, 'optional')
        assert.strictEqual(outerRes.fields.waveform.children.rrcSpan.consumed, 'optional')

        const innerRes = await ws.queryShape(rrcUri, findPos(rrcSrc, 'cfg', 0))
        assert.deepStrictEqual(innerRes.coverageCauses, [])
        assert.strictEqual(innerRes.fields.waveform.children.rrcBeta.consumed, 'required')
        assert.strictEqual(innerRes.fields.waveform.children.rrcSpan.consumed, 'required')
    })

    it('rebases consumerRelPrefix and killedMask across project nodes and converges branch_join masks in both orders', async () => {
        const src = [
            'function cfg = demo(c)',
            'cfg = struct();',
            'cfg.sub = struct(\'a\', 1, \'b\', 2, \'k\', 3);',
            'cfg.sub.k = 99;',
            's = cfg.sub;',
            'x = s.a;',
            'y = s.k;',
            'if c',
            '    cfg.sub.b = 20;',
            'end',
            'z = cfg.sub.b;',
            'if c',
            '    cfg.sub.a = 10;',
            'else',
            '    cfg.sub.a = 11;',
            'end',
            'w = cfg.sub.a;',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/demo.m', src)
        // Query `cfg` right after `cfg.sub = struct(...)` (line 2) before `cfg.sub.k = 99`
        const res = await ws.queryShape(uri, findPos(src, 'cfg', 2))
        assert.deepStrictEqual(res.coverageCauses, [])
        // `s = cfg.sub; x = s.a` reads `cfg.sub.a` via project node -> rebased under `sub.a`!
        assert.strictEqual(res.fields.sub.children.a.consumed, 'required')
        // `cfg.sub.k = 99` overwrote `k` before `s = cfg.sub; y = s.k` -> masked out for line-2 version!
        assert.strictEqual(res.fields.sub.children.k.consumed, 'never')
        // `cfg.sub.b = 20` is only in one branch -> fallthrough reaches `z = cfg.sub.b`!
        assert.strictEqual(res.fields.sub.children.b.consumed, 'required')
    })

    it('detects single-key multi-operand || enforcesPresence and De Morgan ~(&&) while rejecting && and multi-key isfield, and preserves ~ / @() precedence', async () => {
        const src = [
            'function consume(spec, flag)',
            'if ~isstruct(spec) || ~isfield(spec, \'reqA\') || ~isfield(spec, \'reqB\')',
            '    error(\'missing\');',
            'end',
            'if ~(isfield(spec, \'reqC\') && isfield(spec, \'reqD\'))',
            '    error(\'missingCD\');',
            'end',
            'if ~isfield(spec, {\'multi1\', \'multi2\'})',
            '    error(\'multi\');',
            'end',
            'if ~isfield(spec, \'andOnly\') && flag',
            '    error(\'andOnly\');',
            'end',
            'if isfield(spec, \'optGuard\') && spec.optGuard > 0',
            '    v = spec.optGuard;',
            'end',
            'if ~flag == 0',
            '    w = spec.eqBranch;',
            'end',
            'if ~helperPred(spec) || helperPred(spec)',
            '    z = 1;',
            'end',
            'fn = @(x) x || isfield(spec, \'lambdaField\');',
            'end',
            'function ok = helperPred(s)',
            'ok = isfield(s, \'fromPred\');',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/consume.m', src)
        const res = await ws.queryShape(uri, findPos(src, 'spec', 0))
        // `spec` is unbound param + lambda capture -> partial, but consumed flags are exact
        assert.strictEqual(res.fields.reqA.consumed, 'required')
        assert.strictEqual(res.fields.reqA.hasExistenceCheck, true)
        assert.strictEqual(res.fields.reqB.consumed, 'required')
        assert.strictEqual(res.fields.reqC.consumed, 'required')
        assert.strictEqual(res.fields.reqD.consumed, 'required')
        assert.strictEqual(res.fields.multi1.consumed, 'never')
        assert.strictEqual(res.fields.multi2.consumed, 'never')
        assert.strictEqual(res.fields.andOnly.consumed, 'never')
        assert.strictEqual(res.fields.optGuard.consumed, 'optional')
        assert.strictEqual(res.fields.eqBranch.consumed, 'optional')
        // Pre-resolution of `helperPred` inside `~helperPred(spec) || ...`!
        assert.strictEqual(res.fields.fromPred.hasExistenceCheck, true)
        assert.strictEqual(res.fields.lambdaField.hasExistenceCheck, true)
    })

    it('unrolls non-empty row string-array for loops, specializes keyListParamIndices, rejects column/parfor, and tracks post-return conditionality', async () => {
        const src = [
            'function out = runAll(spec, flag)',
            'for fn = ["alpha", "beta"]',
            '    name = char(fn);',
            '    if ~isfield(spec, name)',
            '        error(\'missing\');',
            '    end',
            'end',
            'x = pickAxis(spec, ["snrDb", "snr"]);',
            'if ~isfield(spec, \'earlyOpt\')',
            '    out = struct();',
            '    out.v = x;',
            '    return',
            'end',
            'y = spec.earlyOpt;',
            'out = struct();',
            'out.v = y;',
            'end',
            'function val = pickAxis(s, candidates)',
            'val = [];',
            'for cand = candidates',
            '    f = char(cand);',
            '    if isfield(s, f)',
            '        val = s.(f);',
            '        break',
            '    end',
            'end',
            'end'
        ].join('\n')
        const callerSrc = [
            'function main()',
            'sp = struct(\'alpha\', 1, \'beta\', 2, \'snrDb\', 10, \'earlyOpt\', 5);',
            'r = runAll(sp, true);',
            'end'
        ].join('\n')
        const ws = makeWorkspace({ pathMap: { runAll: '/repo/runAll.m' } })
        const rUri = ws.addFile('/repo/runAll.m', src)
        ws.addFile('/repo/main.m', callerSrc)

        const res = await ws.queryShape(rUri, findPos(src, 'spec', 0))
        assert.deepStrictEqual(res.coverageCauses, [])
        assert.strictEqual(res.fields.alpha.consumed, 'required')
        assert.strictEqual(res.fields.beta.consumed, 'required')
        assert.strictEqual(res.fields.snrDb.consumed, 'optional')
        assert.strictEqual(res.fields.snrDb.hasExistenceCheck, true)
        assert.strictEqual(res.fields.snr.consumed, 'optional')
        assert.strictEqual(res.fields.snr.hasExistenceCheck, true)
        // After conditional early return, `spec.earlyOpt` is optional!
        assert.strictEqual(res.fields.earlyOpt.consumed, 'optional')

        // Semicolon column `["a"; "b"]`, newline column `["a"\n"b"]`, and `parfor` MUST NOT unroll -> remain partial!
        const colSrc = [
            'function f(s)',
            'for k = ["a"; "b"]',
            '    v = s.(k);',
            'end',
            'end'
        ].join('\n')
        const wsCol = makeWorkspace()
        const colUri = wsCol.addFile('/repo/col.m', colSrc)
        const colRes = await wsCol.queryShape(colUri, findPos(colSrc, 's', 0))
        assert.strictEqual(colRes.coverageCauses.some(cause => cause.affects.includes('consumed')), true)
        assert.ok(colRes.unresolvedCandidates.some(u => u.kind === 'dynamic_field_access'))

        const nlColSrc = [
            'function f(s)',
            'for k = ["a"',
            '         "b"]',
            '    if ~isfield(s, k)',
            '        error(\'missing\');',
            '    end',
            'end',
            'end'
        ].join('\n')
        const wsNl = makeWorkspace()
        const nlUri = wsNl.addFile('/repo/nlCol.m', nlColSrc)
        const nlRes = await wsNl.queryShape(nlUri, findPos(nlColSrc, 's', 0))
        assert.strictEqual(nlRes.coverageCauses.some(cause => cause.affects.includes('consumed')), true)
        assert.strictEqual(nlRes.fields.a, undefined)
        assert.strictEqual(nlRes.fields.b, undefined)

        const parforSrc = [
            'function f(s)',
            'parfor k = ["a", "b"]',
            '    v = s.(k);',
            'end',
            'end'
        ].join('\n')
        const wsPar = makeWorkspace()
        const parUri = wsPar.addFile('/repo/par.m', parforSrc)
        const parRes = await wsPar.queryShape(parUri, findPos(parforSrc, 's', 0))
        assert.strictEqual(parRes.coverageCauses.some(cause => cause.affects.includes('consumed')), true)
        assert.ok(parRes.unresolvedCandidates.some(u => u.kind === 'dynamic_field_access'))
    })

    it('enforces shallow 1-level struct_merge semantics, merge-local consumption, and strict matcher rejections', async () => {
        const src = [
            'function out = testShallow()',
            'dst = struct(\'shared\', struct(\'fromDst\', 1));',
            'src = struct(\'shared\', struct(\'fromSrc\', 2), \'onlySrc\', 3);',
            'out = fillMissing(dst, src);',
            'end',
            'function dst = fillMissing(dst, src)',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    if ~isfield(dst, fn{fi})',
            '        dst.(fn{fi}) = src.(fn{fi});',
            '    end',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/testShallow.m', src)
        const outRes = await ws.queryShape(uri, findPos(src, 'out', 0))
        assert.deepStrictEqual(outRes.coverageCauses, [])
        // Shallow 1-level: `dst.shared` wins whole-value; `src.shared.fromSrc` MUST NOT leak into `out.shared`!
        assert.strictEqual(outRes.fields.shared.produced, 'always')
        assert.ok(outRes.fields.shared.children.fromDst != null)
        assert.strictEqual(outRes.fields.shared.children.fromSrc, undefined)
        assert.strictEqual(outRes.fields.onlySrc.produced, 'always')

        // Merge-local consumption on `src`: `onlySrc` is read optionally (guarded by `fieldnames(src)`), `shared` is NOT read from src (always in dst)!
        const srcRes = await ws.queryShape(uri, findPos(src, 'src', 0))
        assert.deepStrictEqual(srcRes.coverageCauses, [])
        assert.strictEqual(srcRes.fields.onlySrc.consumed, 'optional')
        assert.strictEqual(srcRes.fields.onlySrc.readers.length, 1)
        assert.strictEqual(srcRes.fields.shared.consumed, 'never')

        // Wildcard import disables struct_merge -> fails closed to partial!
        const wcSrc = [
            'function out = testWc()',
            'import pkg.*',
            'dst = struct(\'a\', 1);',
            'src = struct(\'b\', 2);',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    dst.(fn{fi}) = src.(fn{fi});',
            'end',
            'out = dst;',
            'end'
        ].join('\n')
        const wsWc = makeWorkspace()
        const wcUri = wsWc.addFile('/repo/testWc.m', wcSrc)
        const wcRes = await wsWc.queryShape(wcUri, findPos(wcSrc, 'out', 0))
        assert.strictEqual(wcRes.coverageCauses.some(cause => cause.affects.includes('produced')), true)
    })

    it('handles maxDepth rollup, empty struct(), projected scalar-leaf unsupported, cycle partial, and scoped anti-silent-exclusion', async () => {
        const src = [
            'function [cfg, emptyS] = shapes()',
            'cfg = struct();',
            'cfg.a = struct(\'b\', struct(\'c\', 1));',
            'v = cfg.a.b.c;',
            'ok = isfield(cfg.a.b, \'c\');',
            'emptyS = struct();',
            'end',
            'function unrelated(other)',
            'z = other.unrelatedField;',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/shapes.m', src)

        // maxDepth = 1 rolls up `cfg.a.b.c` onto `cfg.a` with truncatedByDepth=true, consumed='required', hasExistenceCheck=true
        const d1 = await ws.queryShape(uri, findPos(src, 'cfg', 0), 1)
        assert.deepStrictEqual(d1.coverageCauses, [])
        assert.strictEqual(d1.truncatedByDepth, true)
        assert.strictEqual(d1.fields.a.truncatedByDepth, true)
        assert.strictEqual(d1.fields.a.consumed, 'required')
        assert.strictEqual(d1.fields.a.hasExistenceCheck, true)
        assert.deepStrictEqual(Object.keys(d1.fields), ['a'])
        assert.deepStrictEqual(d1.fields.a.children, {})
        // Unrelated `other.unrelatedField` does NOT contaminate isolated `cfg`!
        assert.strictEqual(d1.unresolvedCandidates.length, 0)

        // Empty struct() -> complete with fields: {}
        const emptyRes = await ws.queryShape(uri, findPos(src, 'emptyS', 0))
        assert.deepStrictEqual(emptyRes.coverageCauses, [])
        assert.deepStrictEqual(emptyRes.fields, {})

        // Projected scalar leaf `cfg.a.b.c` -> unsupported!
        const leafStart = findPos(src, 'cfg.a.b.c', 0)
        const leafRes = await ws.tryQueryShape(uri, Position.create(leafStart.line, leafStart.character + 'cfg.a.b.'.length))
        assert.ok(leafRes.outcome === 'unsupported')

        // Recursive function cycle -> partial with recursive_cycle (no stack overflow!)
        const cycSrc = [
            'function s = rec(n)',
            's = struct(\'leaf\', 1);',
            'if n > 0',
            '    s.next = rec(n - 1);',
            'end',
            'end'
        ].join('\n')
        const wsCyc = makeWorkspace()
        const cycUri = wsCyc.addFile('/repo/rec.m', cycSrc)
        const cycRes = await wsCyc.queryShape(cycUri, findPos(cycSrc, 's', 0))
        assert.strictEqual(cycRes.coverageCauses.some(cause => cause.affects.includes('produced')), true)
        assert.ok(cycRes.unresolvedCandidates.some(u => u.kind === 'recursive_cycle'))
    })

    it('reconstructs jam-da-shaped cross-file contract cleanly (iqScenarioConfig -> normalizeSpec -> generateJammerBatch)', async () => {
        const cfgSrc = [
            'function cfg = iqScenarioConfig(profile)',
            'cfg = struct();',
            'cfg.waveform = struct(\'nSymbols\', 200, \'rrcBeta\', 0.25);',
            'cfg.analysis = struct(\'blocksPerGroup\', 64, \'jammedBlockFraction\', 0.5);',
            'cfg.jammer = struct();',
            'cfg.jammer.tone = struct(\'toneFreq\', 0.11);',
            'if profile == "targeted"',
            '    cfg.jammer.tone.toneFreqJitterCyclesPerSample = 0.0625;',
            '    cfg.jammer.broadband = struct(\'bandShiftMax\', 0.0625);',
            'end',
            'end'
        ].join('\n')
        const normSrc = [
            'function out = normalizeSpec(cfg, spec)',
            'if ~isfield(cfg, \'analysis\') || ~isfield(cfg, \'jammer\')',
            '    error(\'invalid\');',
            'end',
            'out = struct();',
            'out.snrDb = resolveAxis(spec, ["snrDb", "snr"]);',
            'out.isJammed = spec.isJammed;',
            'jammer = struct(\'type\', "tone");',
            'jammer = copyConfiguredKnobs(jammer, cfg.jammer, \'tone\');',
            'out.jammer = jammer;',
            'out.groupIndex = resolveGroupIndex(spec);',
            'end',
            'function v = resolveAxis(spec, candidates)',
            'v = 0;',
            'for cand = candidates',
            '    f = char(cand);',
            '    if isfield(spec, f)',
            '        v = spec.(f);',
            '        break',
            '    end',
            'end',
            'end',
            'function dst = copyConfiguredKnobs(dst, cfgJammer, fieldName)',
            'if isfield(cfgJammer, fieldName)',
            '    src = cfgJammer.(fieldName);',
            '    dst = copyKnobs(dst, src);',
            'end',
            'end',
            'function dst = copyKnobs(dst, src)',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    if ~isfield(dst, fn{fi})',
            '        dst.(fn{fi}) = src.(fn{fi});',
            '    end',
            'end',
            'end',
            'function g = resolveGroupIndex(spec)',
            'if ~isfield(spec, \'groupIndex\')',
            '    g = NaN;',
            '    return',
            'end',
            'g = spec.groupIndex;',
            'end'
        ].join('\n')
        const jammerSrc = [
            'function y = generateJammerBatch(jammerCfg)',
            'if isfield(jammerCfg, \'toneFreqJitterCyclesPerSample\')',
            '    y = jammerCfg.toneFreqJitterCyclesPerSample;',
            'else',
            '    y = jammerCfg.toneFreq;',
            'end',
            'end'
        ].join('\n')
        const driverSrc = [
            'function scenario = driver(profile)',
            'cfg = iqScenarioConfig(profile);',
            'spec = struct(\'snrDb\', 5, \'isJammed\', true);',
            'norm = normalizeSpec(cfg, spec);',
            'y = generateJammerBatch(norm.jammer);',
            'scenario = struct();',
            'scenario.y = y;',
            'scenario.jammer = norm.jammer;',
            'end'
        ].join('\n')

        const ws = makeWorkspace({
            pathMap: {
                iqScenarioConfig: '/repo/iqScenarioConfig.m',
                normalizeSpec: '/repo/normalizeSpec.m',
                generateJammerBatch: '/repo/generateJammerBatch.m'
            }
        })
        const cfgUri = ws.addFile('/repo/iqScenarioConfig.m', cfgSrc)
        const normUri = ws.addFile('/repo/normalizeSpec.m', normSrc)
        const jammerUri = ws.addFile('/repo/generateJammerBatch.m', jammerSrc)
        ws.addFile('/repo/driver.m', driverSrc)

        // 1. Shape of `cfg` in iqScenarioConfig.m -> complete!
        const cfgShape = await ws.queryShape(cfgUri, findPos(cfgSrc, 'cfg', 0))
        assert.deepStrictEqual(cfgShape.coverageCauses, [])
        assert.strictEqual(cfgShape.fields.waveform.produced, 'always')
        assert.strictEqual(cfgShape.fields.jammer.children.tone.produced, 'always')
        assert.strictEqual(cfgShape.fields.jammer.children.tone.children.toneFreqJitterCyclesPerSample.produced, 'conditional')
        assert.strictEqual(cfgShape.fields.jammer.children.broadband.produced, 'conditional')
        assert.strictEqual(cfgShape.fields.analysis.consumed, 'required')
        assert.strictEqual(cfgShape.fields.jammer.consumed, 'required')

        // 2. Shape of `spec` in normalizeSpec.m -> complete!
        const specShape = await ws.queryShape(normUri, findPos(normSrc, 'spec', 0))
        assert.deepStrictEqual(specShape.coverageCauses, [])
        assert.strictEqual(specShape.fields.isJammed.consumed, 'required')
        assert.strictEqual(specShape.fields.snrDb.consumed, 'optional')
        assert.strictEqual(specShape.fields.snr.consumed, 'optional')
        assert.strictEqual(specShape.fields.groupIndex.consumed, 'optional')

        // 3. Wave 9a `findFieldPathUsages` on `toneFreqJitterCyclesPerSample` reaches generateJammerBatch cleanly!
        const fieldRes = await ws.query(cfgUri, findPos(cfgSrc, 'toneFreqJitterCyclesPerSample', 0))
        assert.deepStrictEqual(fieldRes.coverageCauses, [])
        assert.ok(fieldRes.readers.some(r => r.uri === jammerUri))
    })

    it('keeps primitive comparisons and integer limits separate from field sources', async () => {
        const ws = makeWorkspace()
        const src = [
            'function s = build()', "s.value = intmax('uint64');",
            'if isinteger(s.value)', '    same = isequaln(s, s);', 'end', 'end'
        ].join('\n')
        const uri = ws.addFile('/repo/build.m', src)
        const shape = await ws.queryShape(uri, Position.create(1, 0))
        assert.deepStrictEqual(shape.coverageCauses, [])
        assert.strictEqual(shape.fields.value.readers.length, 1)
        const other = src.replace('isequaln', 'opaqueTest')
        const unbound = makeWorkspace()
        const otherUri = unbound.addFile('/repo/build.m', other)
        assert.ok((await unbound.queryShape(otherUri, Position.create(1, 0))).coverageCauses.length > 0)
    })

    it('does not trace a generic dynamic read through an already specialized literal key list', async () => {
        const helper = [
            'function check(src, keys)', 'for k = keys', '    name = char(k);', '    disp(src.(name));', 'end', 'end'
        ].join('\n')
        const caller = [
            'function out = build(k)', "s = struct('slot', opaqueInput());", 'check(s, ["slot"]);',
            'out.channel.rate = 2;', 'disp(out.channel.rate);', 'end'
        ].join('\n')
        for (const literal of [true, false]) {
            const ws = makeWorkspace({ pathMap: { check: '/repo/check.m' } })
            ws.addFile('/repo/check.m', helper)
            const program = literal ? caller : caller.replace('["slot"]', 'k')
            const uri = ws.addFile('/repo/build.m', program)
            const result = await ws.query(uri, findPos(program, 'rate', 0))
            assert.strictEqual(result.coverageCauses.length === 0, literal)
        }
    })

    it('primary key-list helper specialization does not leak unspecialized dynamic taint back to specialized callers', async () => {
        const helperSrc = [
            'function dst = copySelected(dst, src, keys)',
            '    for k = keys',
            '        key = char(k);',
            '        if isfield(src, key)',
            '            dst.(key) = src.(key);',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const mainSrc = [
            'function out = main()',
            '    s = struct(\'freq\', 0.1, \'jitter\', 0.02);',
            '    d = struct();',
            '    d = copySelected(d, s, ["freq", "jitter"]);',
            '    out = d.freq;',
            'end'
        ].join('\n')
        const ws = makeWorkspace({
            pathMap: { copySelected: '/repo/copySelected.m' }
        })
        const helperUri = ws.addFile('/repo/copySelected.m', helperSrc)
        const mainUri = ws.addFile('/repo/main.m', mainSrc)

        // Specialized caller stays complete with zero dynamic leak
        const sShape = await ws.queryShape(mainUri, findPos(mainSrc, 's', 0))
        assert.deepStrictEqual(sShape.coverageCauses, [])
        assert.strictEqual(sShape.fields.freq.consumed, 'optional')
        assert.strictEqual(sShape.fields.freq.hasExistenceCheck, true)
        assert.strictEqual(sShape.fields.jitter.consumed, 'optional')

        // Querying directly inside the primary helper itself still fails closed to partial
        const helperShape = await ws.queryShape(helperUri, findPos(helperSrc, 'src', 0))
        assert.strictEqual(helperShape.coverageCauses.some(cause => cause.affects.includes('consumed')), true)
    })

    for (const [mode, levels] of [['branches', 8], ['chain', 6]] as const) {
        it(`keeps both produced fields through a deep graph of ${mode}`, async () => {
            const lines = [
                'function result = transform()',
                "state = struct('signal', 1, 'label', 2);",
                `result = stage${levels}(state);`,
                'end',
                'function out = stage0(state)',
                'out = state;',
                'out.signal = state.label;',
                'out.label = state.signal;',
                'end'
            ]
            for (let n = 1; n <= levels; n++) {
                const call = `stage${n - 1}`
                lines.push(`function out = stage${n}(state)`)
                if (mode === 'branches') {
                    for (const flag of [1, 2]) {
                        lines.push(`if state.signal == ${flag}`, `    out = ${call}(state);`, '    return', 'end')
                    }
                    lines.push(`out = ${call}(state);`)
                } else {
                    lines.push(`out = ${call}(state);`, `out = ${call}(out);`, `out = ${call}(out);`)
                }
                lines.push('end')
            }
            const ws = makeWorkspace()
            const src = lines.join('\n')
            const uri = ws.addFile('/repo/transform.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'result'), 8)
            assert.deepStrictEqual(shape.coverageCauses, [])
            assert.deepStrictEqual(Object.keys(shape.fields).sort(), ['label', 'signal'])
            for (const [field, line] of [['signal', 6], ['label', 7]] as const) {
                assert.strictEqual(shape.fields[field].status, 'complete')
                assert.strictEqual(shape.fields[field].produced, 'always')
                assert.deepStrictEqual(shape.fields[field].producers.map(p => p.range.start.line), [line])
            }
        })
    }

    it('traverses a 6000-node VersionGraph chain in getPathPresence and collectKnownTopLevelKeys without overflowing the JS stack', () => {
        const graph = new VersionGraph(10000)
        const zeroRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
        let cur = graph.addNode({
            kind: 'struct_literal',
            id: graph.allocId('lit'),
            uri: 'file:///repo/deep.m',
            range: zeroRange,
            shape: 'scalar',
            fields: new Map([['signal', new Set<string>()], ['label', new Set<string>()]]),
            fieldWrites: new Map(),
            label: 'struct'
        })
        for (let i = 0; i < 6000; i++) {
            cur = graph.addNode({
                kind: 'copy',
                id: graph.allocId('copy'),
                from: new Set([cur]),
                uri: 'file:///repo/deep.m',
                range: zeroRange
            })
        }
        const tip = new Set([cur])
        assert.strictEqual(graph.getPathPresence(tip, ['signal']), 'always')
        assert.strictEqual(graph.getPathPresence(tip, ['missing']), 'never')
        const keysRes = graph.collectKnownTopLevelKeys(tip)
        assert.strictEqual(keysRes.isComplete, true)
        assert.deepStrictEqual(Array.from(keysRes.keys).sort(), ['label', 'signal'])
    })

    it('isolates readers of two calls with the same input and respects a later assignment', async () => {
        const src = [
            'function result = transform()',
            "state = struct('left', 1);",
            'first = wrap(state);',
            'second = wrap(state);',
            "state = struct('right', 2);",
            'last = wrap(state);',
            'a = first.left;',
            'b = second.left;',
            'c = last.right;',
            'result = a + b + c;',
            'end',
            'function out = wrap(state)',
            'out = state;',
            'out.valid = true;',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/transform.m', src)
        for (const [variable, key] of [['first', 'left'], ['second', 'left'], ['last', 'right']]) {
            const shape = await ws.queryShape(uri, findPos(src, variable))
            assert.deepStrictEqual(shape.coverageCauses, [])
            assert.deepStrictEqual(Object.keys(shape.fields).sort(), [key, 'valid'])
            assert.deepStrictEqual(shape.fields[key].readers.map(r => r.expression), [`${variable}.${key}`])
        }
    })

    it('H1 & H2: bounds shared exponential DAG materialization and handles growing-prefix aggregate/persistent cycles without stack overflow', async () => {
        // H1: 10-way branching depth-8 shared DAG (10^8 logical paths!) + branch join
        const dagLines = ['function out = buildDag(flag)', 'q0 = struct();']
        for (let d = 1; d <= 8; d++) {
            const p = `q${d - 1}`
            dagLines.push(
                `q${d} = struct('a',{${p}},'b',{${p}},'c',{${p}},'d',{${p}},'e',{${p}},'f',{${p}},'g',{${p}},'h',{${p}},'i',{${p}},'j',{${p}});`
            )
        }
        dagLines.push('if flag', '    out = q8;', 'else', '    out = q7;', 'end', 'end')
        const dagSrc = dagLines.join('\n')
        const wsDag = makeWorkspace()
        const dagUri = wsDag.addFile('/repo/buildDag.m', dagSrc)
        const t0 = Date.now()
        const dagRes = await wsDag.queryShape(dagUri, findPos(dagSrc, 'out', 0), 8)
        assert.ok(Date.now() - t0 < 5000, 'Bounded DAG materialization took unexpectedly long')
        function countFields (fields: StructShapeAnalysis['fields']): number {
            return Object.values(fields).reduce((count, field) => count + 1 + countFields(field.children), 0)
        }
        assert.strictEqual(countFields(dagRes.fields), 1024)
        assert.strictEqual(dagRes.unresolvedCandidateCount, 0)
        assert.deepStrictEqual(new Set(dagRes.coverageCauses), new Set([
            { kind: 'analysis_limit', affects: ['produced'] },
            { kind: 'field_limit', affects: ['produced', 'consumed'] }
        ]))

        // H2a: growing-prefix aggregate cycle via wrap(x) -> c={x}; y=c{1}
        const aggCycSrc = [
            'function z = entry()',
            'a = wrap(struct(\'child\', struct(\'foo\', 1)));',
            'b = wrap(a.child);',
            'z = b.foo;',
            'end',
            'function y = wrap(x)',
            'c = {x};',
            'y = c{1};',
            'end'
        ].join('\n')
        const wsAgg = makeWorkspace()
        const aggUri = wsAgg.addFile('/repo/aggCyc.m', aggCycSrc)
        const aggRes = await wsAgg.queryShape(aggUri, findPos(aggCycSrc, 'b', 0))
        assert.deepStrictEqual(aggRes.coverageCauses, [])
        assert.strictEqual(aggRes.fields.foo.produced, 'always')
        assert.strictEqual(aggRes.fields.foo.consumed, 'required')

        // H2b: mutated persistent arg-dependent growing-prefix merge cycle does not stack-overflow
        const persCycSrc = [
            'function out = entry()',
            'a = cacheWrap(struct(\'child\', struct(\'leaf\', 1)));',
            'b = cacheWrap(a.child);',
            'dst = struct(\'k\', 1);',
            'fn = fieldnames(b);',
            'for fi = 1:numel(fn)',
            '    dst.(fn{fi}) = b.(fn{fi});',
            'end',
            'out = dst;',
            'end',
            'function y = cacheWrap(x)',
            'persistent p',
            'if isempty(p)',
            '    p = x;',
            'end',
            'y = p;',
            'end'
        ].join('\n')
        const wsPers = makeWorkspace()
        const persUri = wsPers.addFile('/repo/persCyc.m', persCycSrc)
        const persRes = await wsPers.queryShape(persUri, findPos(persCycSrc, 'out', 0))
        assert.strictEqual(persRes.coverageCauses.some(cause => cause.affects.includes('produced')), true)
        assert.strictEqual(persRes.fields.k.produced, 'always')
    })

    it('H3: caps nested static string-array loop unrolling with an aggregate budget and falls back with loop_carried_taint', async () => {
        const keys32 = Array.from({ length: 32 }, (_, i) => `"k${i}"`).join(', ')
        const src = [
            'function s = nestedUnroll()',
            's = struct(\'seed\', 1);',
            `for k1 = [${keys32}]`,
            `    for k2 = [${keys32}]`,
            `        for k3 = [${keys32}]`,
            `            for k4 = [${keys32}]`,
            `                for k5 = [${keys32}]`,
            '                    s.(k5) = 1;',
            '                end',
            '            end',
            '        end',
            '    end',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/nestedUnroll.m', src)
        const t0 = Date.now()
        const res = await ws.queryShape(uri, findPos(src, 's', 0))
        assert.ok(Date.now() - t0 < 5000, 'Nested unrolling budget exceeded expected runtime')
        assert.ok(res.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))
        assert.ok(res.unresolvedCandidates.some(u => u.kind === 'loop_carried_taint'))
    })

    it('keeps remaining exact iterations conditional after a partially unrolled conditional break', async () => {
        const prefix = Array.from({ length: 255 }, (_, index) => `for p${index} = ["p"]\nend`).join('\n')
        const source = [
            'function v = consumer(flag)',
            's = struct(\'x\',1);',
            prefix,
            'for k = ["a","b"]',
            'v = s.x;',
            's = struct(\'x\',2);',
            'if flag',
            'break',
            'end',
            'end',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/conditionalBudget.m', source)
        const readerPosition = findPos(source, 'x;')
        const producerPosition = findPos(source, "x',2")
        const usage = await ws.query(uri, producerPosition)
        assert.deepStrictEqual(usage.readers.map(reader => [reader.range.start, reader.conditional]), [[readerPosition, true]])
        assert.ok(usage.unresolvedCandidates.some(candidate => candidate.kind === 'loop_carried_taint'))

        const rootPosition = findPos(source, "s = struct('x',2")
        for (const mode of ['sampled', 'counts'] as const) {
            const shape = await ws.queryShape(uri, rootPosition, 4, mode)
            assert.strictEqual(shape.fields.x.consumed, 'optional')
        }
    })

    it('H5 & H6: preserves nested branch_join identity/taints and correlates killedMask with unconditionalReach in both adjacency orders', async () => {
        // H5a: nested-join identity (`tmp = s` at first join still reaches `y = s.a` after second `if`)
        const joinIdSrc = [
            'function y = joinId(c1, c2)',
            's = struct(\'a\', 1);',
            'if c1',
            '    s.a = 2;',
            'end',
            'tmp = s;',
            'if c2',
            '    s = struct(\'a\', 3);',
            'end',
            'y = s.a;',
            'end'
        ].join('\n')
        const wsJ = makeWorkspace()
        const jUri = wsJ.addFile('/repo/joinId.m', joinIdSrc)
        const jRes = await wsJ.queryShape(jUri, findPos(joinIdSrc, 's', 2))
        assert.deepStrictEqual(jRes.coverageCauses, [])
        assert.notStrictEqual(jRes.fields.a.consumed, 'never')

        // H5b: try_catch_ambiguous attached to catchEntry join survives subsequent `if` join
        const taintJoinSrc = [
            'function out = tryJoin(flag)',
            's = struct(\'a\', 1);',
            'try',
            '    s.a = 2;',
            '    s.b = 3;',
            'catch',
            '    if flag',
            '        s = struct(\'c\', 4);',
            '    end',
            '    out = s;',
            '    return',
            'end',
            'out = s;',
            'end'
        ].join('\n')
        const wsT = makeWorkspace()
        const tUri = wsT.addFile('/repo/tryJoin.m', taintJoinSrc)
        const tRes = await wsT.queryShape(tUri, findPos(taintJoinSrc, 'out', 0))
        assert.strictEqual(tRes.coverageCauses.some(cause => cause.affects.includes('produced')), true)
        assert.ok(tRes.unresolvedCandidates.some(u => u.kind === 'try_catch_ambiguous'))

        // H6: correlated killedMask + uncondMask in BOTH call orders
        const h6OrderA = [
            'function demo(flag)',
            's = struct(\'x\', 1);',
            't = s;',
            't.x = 2;',
            'readIt(t);',
            'if flag',
            '    readIt(s);',
            'end',
            'end',
            'function v = readIt(p)',
            'v = p.x;',
            'end'
        ].join('\n')
        const h6OrderB = [
            'function demo(flag)',
            's = struct(\'x\', 1);',
            'if flag',
            '    readIt(s);',
            'end',
            't = s;',
            't.x = 2;',
            'readIt(t);',
            'end',
            'function v = readIt(p)',
            'v = p.x;',
            'end'
        ].join('\n')
        for (const [label, code] of [['A', h6OrderA], ['B', h6OrderB]] as const) {
            const ws = makeWorkspace()
            const uri = ws.addFile(`/repo/h6_${label}.m`, code)
            const res = await ws.queryShape(uri, findPos(code, 's', 0))
            assert.deepStrictEqual(res.coverageCauses, [])
            assert.strictEqual(res.fields.x.consumed, 'optional', `H6 order ${label} falsely invented required read`)
        }
    })

    it('H7, H8A/B/C, H9: preserves order-independent symbolic merge projections, formal/output bridges, and cloned producer taints', async () => {
        // H7: caller order independence for symbolic merge projection
        const pickHelper = [
            'function out = pick(d)',
            'defs = struct(\'x\', 0);',
            'fn = fieldnames(defs);',
            'for fi = 1:numel(fn)',
            '    if ~isfield(d, fn{fi})',
            '        d.(fn{fi}) = defs.(fn{fi});',
            '    end',
            'end',
            'out = d.x;',
            'end'
        ].join('\n')
        const callerAB = [
            'function z = entry()',
            'a = pick(struct());',
            'b = pick(struct(\'x\', struct(\'leaf\', 1)));',
            'z = b.leaf;',
            'end'
        ].join('\n')
        const callerBA = [
            'function z = entry()',
            'b = pick(struct(\'x\', struct(\'leaf\', 1)));',
            'a = pick(struct());',
            'z = b.leaf;',
            'end'
        ].join('\n')
        for (const [label, cSrc] of [['AB', callerAB], ['BA', callerBA]] as const) {
            const ws = makeWorkspace({ pathMap: { pick: '/repo/pick.m' } })
            ws.addFile('/repo/pick.m', pickHelper)
            const cUri = ws.addFile(`/repo/entry_${label}.m`, cSrc)
            const res = await ws.queryShape(cUri, findPos(cSrc, 'b', 0))
            assert.deepStrictEqual(res.coverageCauses, [])
            assert.strictEqual(res.fields.leaf.produced, 'always')
            assert.strictEqual(res.fields.leaf.consumed, 'required')
        }

        // H8A: mixed specialized + ordinary calls on primary helper preserve formal producer completeness while isolating specialized caller
        const pickPrimSrc = [
            'function [v, f] = pickPrim(s, k)',
            'f = s.fixed;',
            'v = s.(k);',
            'end'
        ].join('\n')
        const mixCallerSrc = [
            'function out = mixEntry(dynK)',
            's1 = struct(\'fixed\', 1, \'specOnly\', 2);',
            's2 = struct(\'fixed\', 3, \'dynOnly\', 4);',
            '[v1, f1] = pickPrim(s1, \'specOnly\');',
            '[v2, f2] = pickPrim(s2, dynK);',
            'out = v1 + f1 + v2 + f2;',
            'end'
        ].join('\n')
        const ws8A = makeWorkspace({ pathMap: { pickPrim: '/repo/pickPrim.m' } })
        const pUri = ws8A.addFile('/repo/pickPrim.m', pickPrimSrc)
        const mUri = ws8A.addFile('/repo/mixEntry.m', mixCallerSrc)
        const formalRes = await ws8A.queryShape(pUri, findPos(pickPrimSrc, 's', 0))
        assert.strictEqual(formalRes.coverageCauses.some(cause => cause.affects.includes('produced')), false)
        assert.strictEqual(formalRes.fields.fixed.produced, 'always')
        assert.strictEqual(formalRes.fields.specOnly.produced, 'conditional')
        assert.strictEqual(formalRes.fields.dynOnly.produced, 'conditional')
        const specCallerRes = await ws8A.queryShape(mUri, findPos(mixCallerSrc, 's1', 0))
        assert.deepStrictEqual(specCallerRes.coverageCauses, [])
        assert.strictEqual(specCallerRes.fields.fixed.consumed, 'required')
        assert.strictEqual(specCallerRes.fields.specOnly.consumed, 'required')
        // Static Wave 9a query on `s.fixed` inside primary helper sees BOTH callers
        const fixedFieldRes = await ws8A.query(pUri, findPos(pickPrimSrc, 'fixed', 0))
        assert.strictEqual(fixedFieldRes.coverageCauses.some(cause => cause.affects.includes('producer')), false)
        assert.strictEqual(fixedFieldRes.producers.length, 2)

        // H8B: parameter-dependent output query inside `wrap` sees caller consumption while keeping distinct callers isolated
        const wrapSrc = [
            'function out = wrap(s)',
            'out = struct();',
            'out.cfg = s;',
            'end'
        ].join('\n')
        const wrapSingleCaller = [
            'function y = main()',
            's = struct(\'a\', 1);',
            'q = wrap(s);',
            'y = q.cfg.a;',
            'end'
        ].join('\n')
        const ws8B1 = makeWorkspace({ pathMap: { wrap: '/repo/wrap.m' } })
        const wUri1 = ws8B1.addFile('/repo/wrap.m', wrapSrc)
        ws8B1.addFile('/repo/main.m', wrapSingleCaller)
        const outRes1 = await ws8B1.queryShape(wUri1, findPos(wrapSrc, 'out', 0))
        assert.deepStrictEqual(outRes1.coverageCauses, [])
        assert.strictEqual(outRes1.fields.cfg.children.a.consumed, 'required')

        const wrapTwoCallers = [
            'function y = main()',
            's1 = struct(\'a\', 1);',
            's2 = struct(\'a\', 2);',
            'q1 = wrap(s1);',
            'q2 = wrap(s2);',
            'y = q2.cfg.a;',
            'end'
        ].join('\n')
        const ws8B2 = makeWorkspace({ pathMap: { wrap: '/repo/wrap.m' } })
        const wUri2 = ws8B2.addFile('/repo/wrap.m', wrapSrc)
        const cUri2 = ws8B2.addFile('/repo/main.m', wrapTwoCallers)
        const s1Res = await ws8B2.queryShape(cUri2, findPos(wrapTwoCallers, 's1', 0))
        assert.deepStrictEqual(s1Res.coverageCauses, [])
        assert.strictEqual(s1Res.fields.a.consumed, 'never', 'Caller 1 must stay isolated from Caller 2')
        const outRes2 = await ws8B2.queryShape(wUri2, findPos(wrapSrc, 'out', 0))
        assert.strictEqual(outRes2.fields.cfg.children.a.consumed, 'optional')

        // H8C: formal `src` inside `fillMissing` observes merge-local optional read even when instantiated
        const fillSrc = [
            'function out = testShallow()',
            'dst = struct(\'shared\', 1);',
            'src = struct(\'shared\', 2, \'onlySrc\', 3);',
            'out = fillMissing(dst, src);',
            'end',
            'function dst = fillMissing(dst, src)',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    if ~isfield(dst, fn{fi})',
            '        dst.(fn{fi}) = src.(fn{fi});',
            '    end',
            'end',
            'end'
        ].join('\n')
        const ws8C = makeWorkspace()
        const f8CUri = ws8C.addFile('/repo/fillFormal.m', fillSrc)
        const formalSrcPos = findPos(fillSrc, 'src)', 0)
        const formalSrcRes = await ws8C.queryShape(f8CUri, formalSrcPos)
        assert.deepStrictEqual(formalSrcRes.coverageCauses, [])
        assert.strictEqual(formalSrcRes.fields.onlySrc.consumed, 'optional')
        assert.strictEqual(formalSrcRes.fields.onlySrc.readers.length, 1)

        // H9: cloned struct literal preserves producer dynamic-key taint at caller
        const dynLitSrc = [
            'function out = wrapDyn(s)',
            'key = \'extra\';',
            'out = struct(\'payload\', {s}, key, 1);',
            'end',
            'function r = main()',
            'r = wrapDyn(struct(\'x\', 1));',
            'end'
        ].join('\n')
        const ws9 = makeWorkspace()
        const w9Uri = ws9.addFile('/repo/wrapDyn.m', dynLitSrc)
        const r9Res = await ws9.queryShape(w9Uri, findPos(dynLitSrc, 'r = wrapDyn', 0))
        assert.strictEqual(r9Res.coverageCauses.some(cause => cause.affects.includes('produced')), true)
        assert.ok(r9Res.unresolvedCandidates.some(u => u.kind === 'dynamic_field_access'))
    })

    it('H10, H11, H12: handles conditional break/continue, disjoint dynamic writes, and shallow merge fallback/ownership/shadowing', async () => {
        // H10a: conditional continue & break inside unrolled loop keep subsequent read optional
        const h10Src = [
            'function out = loopExits(s, flag)',
            'for k = ["a", "b"]',
            '    if ~isfield(s, k)',
            '        continue',
            '    end',
            '    v = s.(k);',
            'end',
            'for k2 = ["c", "d"]',
            '    if flag',
            '        break',
            '    end',
            '    w = s.(k2);',
            'end',
            'out = struct();',
            'for i = 1:3',
            '    out = struct(\'fromCont\', 1);',
            '    continue',
            'end',
            'end'
        ].join('\n')
        const ws10 = makeWorkspace()
        const u10 = ws10.addFile('/repo/loopExits.m', h10Src)
        const s10Pos = findPos(h10Src, '(s, flag)', 0)
        const s10Res = await ws10.queryShape(u10, Position.create(s10Pos.line, s10Pos.character + 1))
        assert.strictEqual(s10Res.fields.a.consumed, 'optional')
        assert.strictEqual(s10Res.fields.b.consumed, 'optional')
        assert.strictEqual(s10Res.fields.c.consumed, 'optional')
        assert.strictEqual(s10Res.fields.d.consumed, 'optional')
        const out10Res = await ws10.queryShape(u10, findPos(h10Src, 'out', 0))
        assert.deepStrictEqual(out10Res.coverageCauses, [])
        assert.strictEqual(out10Res.fields.fromCont.produced, 'always')

        // H11: disjoint dynamic write `s.other.(k) = 2` does not drop `y = s.good.x` or contaminate `s.good`
        const h11Src = [
            'function y = disjointDyn(k)',
            's = struct(\'other\', struct());',
            's.good = struct(\'x\', 1);',
            's.other.(k) = 2;',
            'y = s.good.x;',
            'end'
        ].join('\n')
        const ws11 = makeWorkspace()
        const u11 = ws11.addFile('/repo/disjointDyn.m', h11Src)
        const goodShape = await ws11.queryShape(u11, findPos(h11Src, 'good', 0))
        assert.deepStrictEqual(goodShape.coverageCauses, [])
        assert.strictEqual(goodShape.fields.x.produced, 'always')
        assert.strictEqual(goodShape.fields.x.consumed, 'required')
        assert.strictEqual(goodShape.unresolvedCandidates.length, 0)
        const goodField = await ws11.query(u11, findPos(h11Src, 'x', 0))
        assert.deepStrictEqual(goodField.coverageCauses, [])
        assert.strictEqual(goodField.readers.length, 1)

        // H12a: unknown primary in overwrite merge preserves guaranteed fallback field `mustStay`
        const h12aSrc = [
            'function dst = overwriteUnknown(src)',
            'dst = struct(\'mustStay\', 1);',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    dst.(fn{fi}) = src.(fn{fi});',
            'end',
            'end'
        ].join('\n')
        const ws12a = makeWorkspace()
        const u12a = ws12a.addFile('/repo/overwriteUnknown.m', h12aSrc)
        const res12a = await ws12a.queryShape(u12a, findPos(h12aSrc, 'dst', 0))
        assert.strictEqual(res12a.coverageCauses.some(cause => cause.affects.includes('produced')), true)
        assert.ok(res12a.fields.mustStay != null, 'mustStay was dropped under unknown primary merge')
        assert.strictEqual(res12a.fields.mustStay.produced, 'always')
        assert.strictEqual(res12a.fields.mustStay.status, 'partial')

        // H12b & H12c: overwrite key ownership (`src` does not inherit `dst.own`) + root conditional shadowing
        const h12bcSrc = [
            'function [y, z] = mergeOwnership(flag)',
            'src = struct(\'new\', 2);',
            'dst = struct(\'own\', 1);',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    dst.(fn{fi}) = src.(fn{fi});',
            'end',
            'y = dst.own;',
            'z = dst.new;',
            'src2 = struct(\'k\', 1);',
            'dst2 = struct();',
            'if flag',
            '    dst2.k = 9;',
            'end',
            'fn2 = fieldnames(src2);',
            'for fi2 = 1:numel(fn2)',
            '    if ~isfield(dst2, fn2{fi2})',
            '        dst2.(fn2{fi2}) = src2.(fn2{fi2});',
            '    end',
            'end',
            'w = dst2.k;',
            'end'
        ].join('\n')
        const ws12bc = makeWorkspace()
        const u12bc = ws12bc.addFile('/repo/mergeOwnership.m', h12bcSrc)
        const srcShape = await ws12bc.queryShape(u12bc, findPos(h12bcSrc, 'src', 0))
        assert.deepStrictEqual(srcShape.coverageCauses, [])
        assert.strictEqual(srcShape.fields.own, undefined, 'dst.own must not leak onto src')
        assert.strictEqual(srcShape.fields.new.consumed, 'required')
        const src2Shape = await ws12bc.queryShape(u12bc, findPos(h12bcSrc, 'src2', 0))
        assert.deepStrictEqual(src2Shape.coverageCauses, [])
        assert.strictEqual(src2Shape.fields.k.consumed, 'optional', 'Conditionally shadowed key must be optional, not required')
    })

    it('M1, M2, M4, M5, M6, M7, M8, M12: validates invalid field probes, aliased memo contexts, builtin shadowing, direct/repeated cursors, dynamic rmfield/overwrite cleanup, single &/| and throwing loops, unknown merge anti-exclusion, and excluded targets', async () => {
        // M1: keep constructor and toString when the source also probes empty and __proto__ names
        const m1Src = [
            'function s = probes()',
            's = struct(\'a\', 1, \'constructor\', 2, \'toString\', 3);',
            't1 = isfield(s, "");',
            't2 = isfield(s, \'__proto__\');',
            'end'
        ].join('\n')
        const wsM1 = makeWorkspace()
        const uM1 = wsM1.addFile('/repo/probes.m', m1Src)
        const rM1 = await wsM1.queryShape(uM1, findPos(m1Src, 's', 0))
        assert.deepStrictEqual(rM1.coverageCauses, [])
        const serializedM1 = JSON.parse(JSON.stringify(rM1))
        assert.deepStrictEqual(Object.keys(serializedM1.fields), ['a', 'constructor', 'toString'])
        assert.strictEqual(serializedM1.fields.constructor.produced, 'always')
        assert.strictEqual(serializedM1.fields.toString.produced, 'always')

        // M2: aliased out.a = t; out.b = t expands distinct descendant consumption contexts in BOTH orders
        const makeM2 = (swap: boolean) => [
            'function out = aliasCtx(p)',
            't = struct();',
            't.u = p;',
            't.v = struct(\'x\', 1);',
            'out = struct();',
            swap ? 'out.b = t;' : 'out.a = t;',
            swap ? 'out.a = t;' : 'out.b = t;',
            'x = out.a.v.x;',
            'y = out.b.u.y;',
            'end'
        ].join('\n')
        for (const swap of [false, true]) {
            const code = makeM2(swap)
            const ws = makeWorkspace()
            const uri = ws.addFile(`/repo/m2_${swap ? 'ba' : 'ab'}.m`, code)
            const res = await ws.queryShape(uri, findPos(code, 'out', 0))
            assert.strictEqual(
                res.coverageCauses.some(cause => cause.affects.includes('produced')),
                true,
                `M2 swap=${swap} missed unbound p`
            )
            assert.strictEqual(res.fields.b.children.u.status, 'partial')
            assert.ok(res.unresolvedCandidates.some(u => u.kind === 'unbound_param'))
        }

        // M4: workspace private/length.m shadowing prevents canonical struct_merge collapse
        const m4Src = [
            'function dst = mergeShadow()',
            'dst = struct(\'a\', 1);',
            'src = struct(\'b\', 2);',
            'fn = fieldnames(src);',
            'for fi = 1:length(fn)',
            '    dst.(fn{fi}) = src.(fn{fi});',
            'end',
            'end'
        ].join('\n')
        const shadowLenSrc = 'function n = length(x)\nn = 0;\nend\n'
        const wsM4 = makeWorkspace({ pathMap: { length: '/repo/private/length.m' } })
        wsM4.addFile('/repo/private/length.m', shadowLenSrc)
        const uM4 = wsM4.addFile('/repo/mergeShadow.m', m4Src)
        const rM4 = await wsM4.queryShape(uM4, findPos(m4Src, 'dst', 0))
        assert.strictEqual(
            rM4.coverageCauses.some(cause => cause.affects.includes('produced')),
            true,
            'Shadowed length must prevent canonical merge collapse'
        )

        // M5: direct loop literal cursor (`generateGroupBatch` pattern), repeated lexical cursor union, and reassigned formal rejection
        const m5Src = [
            'function demo(cfg)',
            'for fieldName = ["waveform", "analysis"]',
            '    name = char(fieldName);',
            '    if ~isfield(cfg, name)',
            '        error(\'missing\');',
            '    end',
            'end',
            's = struct();',
            's.left = struct(\'a\', 1);',
            's.right = struct(\'b\', 1);',
            'for k = ["left", "right"]',
            '    item = s.(k);',
            'end',
            'end'
        ].join('\n')
        const wsM5 = makeWorkspace()
        const uM5 = wsM5.addFile('/repo/m5.m', m5Src)
        const directLitRes = await wsM5.query(uM5, findPos(m5Src, 'waveform', 0))
        assert.deepStrictEqual(directLitRes.query.segments, ['waveform'])
        assert.ok(directLitRes.existenceChecks.length >= 1)
        const itemShape = await wsM5.queryShape(uM5, findPos(m5Src, 'item', 0))
        assert.deepStrictEqual(itemShape.coverageCauses, [])
        assert.strictEqual(itemShape.fields.a.produced, 'conditional')
        assert.strictEqual(itemShape.fields.b.produced, 'conditional')

        const m5ReassignSrc = [
            'function main()',
            's = struct(\'x\', 1);',
            'v = badHelper(s, \'x\');',
            'end',
            'function v = badHelper(s, k)',
            's = struct(\'x\', 99);',
            'v = s.(k);',
            'end'
        ].join('\n')
        const wsM5r = makeWorkspace()
        const uM5r = wsM5r.addFile('/repo/m5r.m', m5ReassignSrc)
        const badKeyCursor = await wsM5r.tryQuery(uM5r, findPos(m5ReassignSrc, '\'x\'', 1))
        assert.ok(badKeyCursor.outcome === 'unsupported')

        // M6: dynamic rmfield downgrades always->conditional; exact overwrite clears stale truncatedByDepth and subtree uncertainty
        const m6RmSrc = [
            'function s = dynRm(k)',
            's = struct(\'a\', 1, \'b\', 2);',
            's = rmfield(s, k);',
            'end'
        ].join('\n')
        const wsM6a = makeWorkspace()
        const uM6a = wsM6a.addFile('/repo/dynRm.m', m6RmSrc)
        const rM6a = await wsM6a.queryShape(uM6a, findPos(m6RmSrc, 's', 0))
        assert.strictEqual(rM6a.coverageCauses.some(cause => cause.affects.includes('produced')), true)
        assert.strictEqual(rM6a.fields.a.produced, 'conditional')
        assert.strictEqual(rM6a.fields.a.status, 'partial')
        assert.strictEqual(rM6a.fields.b.produced, 'conditional')

        const m6OwSrc = [
            'function s = overwriteClean(u)',
            's = struct(\'a\', struct(\'b\', 1));',
            's.c = u;',
            's.a = 2;',
            's.c = 3;',
            'end'
        ].join('\n')
        const wsM6b = makeWorkspace()
        const uM6b = wsM6b.addFile('/repo/overwriteClean.m', m6OwSrc)
        const rM6b = await wsM6b.queryShape(uM6b, findPos(m6OwSrc, 's', 0), 1)
        assert.deepStrictEqual(rM6b.coverageCauses, [])
        assert.strictEqual(rM6b.truncatedByDepth, false)

        // M7: short-circuit single & / | operands in `if` + nonempty throwing literal-loop helper summary
        const m7Src = [
            'function checkGuard(s)',
            'if isfield(s, \'optAnd\') & s.optAnd > 0',
            '    v = s.optAnd;',
            'end',
            'if ~isfield(s, \'reqOr1\') | ~isfield(s, \'reqOr2\')',
            '    alwaysFailLoop();',
            'end',
            'end',
            'function alwaysFailLoop()',
            'for k = ["a", "b"]',
            '    error(\'boom\');',
            'end',
            'end'
        ].join('\n')
        const wsM7 = makeWorkspace()
        const uM7 = wsM7.addFile('/repo/m7.m', m7Src)
        const rM7 = await wsM7.queryShape(uM7, findPos(m7Src, 's', 0))
        assert.strictEqual(rM7.fields.optAnd.consumed, 'optional')
        assert.strictEqual(rM7.fields.reqOr1.consumed, 'required')
        assert.strictEqual(rM7.fields.reqOr2.consumed, 'required')

        // M8: unknown canonical merge in separate scope emits Wave 9a anti-exclusion unresolved candidate
        const m8Src = [
            'function y = main(x)',
            'y = x.targetField;',
            'end',
            'function dst = unknownMerge(dst, src)',
            'fn = fieldnames(src);',
            'for fi = 1:numel(fn)',
            '    dst.(fn{fi}) = src.(fn{fi});',
            'end',
            'end'
        ].join('\n')
        const wsM8 = makeWorkspace()
        const uM8 = wsM8.addFile('/repo/m8.m', m8Src)
        const rM8 = await wsM8.query(uM8, findPos(m8Src, 'targetField', 0))
        assert.ok(rM8.coverageCauses.some(cause => cause.kind === 'unresolved_candidates'))
        assert.ok(rM8.unresolvedCandidates.some(u => u.kind === 'fieldnames_introspection'))

        // M12: excluded target file (absent from eligibleKeys) returns unsupported
        const wsM12 = makeWorkspace()
        const uM12 = wsM12.addFile('/repo/node_modules/excluded.m', 'function s = excluded()\ns = struct(\'a\', 1);\nend\n')
        wsM12.eligibleKeys.delete(canonicalFileKey(uM12))
        const rM12Shape = await wsM12.tryQueryShape(uM12, findPos('function s = excluded()\ns = struct(\'a\', 1);\nend\n', 's', 0))
        assert.ok(rM12Shape.outcome === 'unsupported')
        assert.ok(rM12Shape.reason.includes('excluded'))
    })

    it('uses resolved error overrides to retain reachable writes in both file layouts', async () => {
        const localConsumer = [
            'function v = consumer(cond)',
            's = struct(\'x\',1);',
            'if cond',
            '    stopHere();',
            '    s.x = 99;',
            'end',
            'v = s.x;',
            'end',
            'function stopHere()',
            'error(\'message\');',
            'end'
        ].join('\n')
        const externalConsumer = localConsumer.split('\n').slice(0, 8).join('\n')
        const stopHereSource = 'function stopHere()\nerror(\'message\');\nend'
        const errorSource = 'function error(msg)\ndisp(msg);\nend'

        const check = async (
            ws: {
                query: (uri: string, pos: Position) => Promise<FieldPathUsageAnalysis>
                queryShape: (
                    uri: string,
                    pos: Position,
                    maxDepth?: number,
                    siteMode?: 'sampled' | 'counts'
                ) => Promise<StructShapeAnalysis>
            },
            uri: string,
            hasOverride: boolean
        ): Promise<void> => {
            const expectedProducers = hasOverride ? [1, 4] : [1]
            const usage = await ws.query(uri, Position.create(6, 6))
            assert.deepStrictEqual(usage.producers.map(p => p.range.start.line), expectedProducers)
            assert.deepStrictEqual(usage.readers.map(r => r.range.start.line), [6])
            assert.strictEqual(usage.coverageCauses.length, 0)

            for (const siteMode of ['sampled', 'counts'] as const) {
                const shape = await ws.queryShape(uri, Position.create(6, 4), 4, siteMode)
                const field = shape.fields.x
                assert.strictEqual(shape.coverageCauses.length, 0)
                if (siteMode === 'sampled') {
                    assert.deepStrictEqual(field.producers.map(p => p.range.start.line), expectedProducers)
                    assert.deepStrictEqual(field.readers.map(r => r.range.start.line), [6])
                } else {
                    assert.strictEqual(field.producers.length, 0)
                    assert.strictEqual(field.readers.length, 0)
                    assert.strictEqual(
                        field.omittedBySource?.reduce((total, row) => total + row.producers, 0),
                        expectedProducers.length
                    )
                    assert.strictEqual(field.omittedBySource?.reduce((total, row) => total + row.readers, 0), 1)
                }
            }
        }

        for (const hasOverride of [false, true]) {
            const ws = makeWorkspace(hasOverride ? { pathMap: { error: '/repo/error.m' } } : {})
            const uri = ws.addFile('/repo/consumer.m', localConsumer)
            if (hasOverride) {
                ws.addFile('/repo/error.m', errorSource)
            }
            await check(ws, uri, hasOverride)
        }

        for (const errorFirst of [false, true]) {
            const ws = makeWorkspace({
                pathMap: { stopHere: '/repo/stopHere.m', error: '/repo/error.m' }
            })
            const uri = ws.addFile('/repo/consumer.m', externalConsumer)
            const dependencies: Array<[string, string]> = errorFirst
                ? [['/repo/error.m', errorSource], ['/repo/stopHere.m', stopHereSource]]
                : [['/repo/stopHere.m', stopHereSource], ['/repo/error.m', errorSource]]
            for (const [path, source] of dependencies) {
                ws.addFile(path, source)
            }
            await check(ws, uri, true)
        }
    })

    it('resolves local throw helpers through persistent initialization and conditional returns', async () => {
        const persistentSrc = [
            'function out = validateLike(cfg)',
            'persistent expected',
            'if isempty(expected)',
            '    expected = struct(\'x\', 1);',
            'end',
            'if ~isstruct(cfg)',
            '    fail(\'bad\');',
            'end',
            'out = expected.x;',
            'end',
            'function fail(msg)',
            'error(\'id\', msg);',
            'end'
        ].join('\n')
        const wsPersistent = makeWorkspace()
        const persistentUri = wsPersistent.addFile('/repo/validateLike.m', persistentSrc)
        const persistentShape = await wsPersistent.queryShape(persistentUri, Position.create(8, 10))
        assert.deepStrictEqual(persistentShape.fields.x.producers.map(p => p.range.start.line), [3])
        assert.deepStrictEqual(persistentShape.fields.x.readers.map(r => r.range.start.line), [8])
        assert.deepStrictEqual(persistentShape.coverageCauses, [])

        const conditionalSrc = [
            'function v = consumer(n)',
            's = struct(\'x\', 1);',
            'if n >= 0',
            '    maybeReturn(n);',
            '    s.x = 99;',
            'end',
            'v = s.x;',
            'end',
            'function maybeReturn(n)',
            'if n == 0',
            '    return;',
            'end',
            'error(\'boom\');',
            'end'
        ].join('\n')
        const wsConditional = makeWorkspace()
        const conditionalUri = wsConditional.addFile('/repo/conditionalReturn.m', conditionalSrc)
        const conditional = await wsConditional.query(conditionalUri, Position.create(6, 6))
        assert.deepStrictEqual(conditional.producers.map(p => p.range.start.line), [1, 4])
        assert.deepStrictEqual(conditional.readers.map(r => r.range.start.line), [6])
        assert.deepStrictEqual(conditional.coverageCauses, [])
    })

    it('does not prove throws from recursion alone and revisits callers when a cycle gains proof', async () => {
        for (const includeProof of [false, true]) {
            const source = [
                'function v = consumer(cond)',
                's = struct(\'x\', 1);',
                'if cond',
                '    a();',
                '    s.x = 99;',
                'end',
                'v = s.x;',
                'end',
                'function a()',
                'b();',
                ...(includeProof ? ['error(\'boom\');'] : []),
                'end',
                'function b()',
                'a();',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/cycle.m', source)
            const result = await ws.query(uri, Position.create(6, 6))
            assert.deepStrictEqual(
                result.producers.map(p => p.range.start.line),
                includeProof ? [1] : [1, 4],
                includeProof ? 'A proven throwing callee must suppress the unreachable write' : 'An unproven recursive cycle must retain the reachable write'
            )
            assert.deepStrictEqual(result.readers.map(r => r.range.start.line), [6])
        }
    })

    it('classifies persistent initialization from resolved guard calls', async () => {
        const source = [
            'function v = consumer()',
            'persistent s',
            'if isempty(s)',
            '    error(\'hi\');',
            '    s = struct(\'x\',1);',
            'end',
            'v = s.x;',
            'end'
        ].join('\n')

        for (const helperThrows of [false, true]) {
            const ws = makeWorkspace({ pathMap: { error: '/repo/error.m' } })
            const uri = ws.addFile('/repo/consumer.m', source)
            ws.addFile('/repo/error.m', helperThrows
                ? 'function error(msg)\nrethrow(msg);\nend'
                : 'function error(msg)\ndisp(msg);\nend')
            const result = await ws.query(uri, Position.create(6, 6))
            if (!helperThrows) {
                assert.deepStrictEqual(result.producers.map(p => [p.range.start.line, p.range.start.character]), [[4, 16]])
                assert.deepStrictEqual(result.readers.map(p => [p.range.start.line, p.range.start.character]), [[6, 6]])
                assert.deepStrictEqual(result.coverageCauses, [])
                const shape = await ws.queryShape(uri, Position.create(6, 4))
                assert.strictEqual(shape.fields.x.produced, 'always')
                assert.deepStrictEqual(shape.coverageCauses, [])
            } else {
                assert.ok(result.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))
            }
        }

        const wsShadowed = makeWorkspace({ pathMap: { error: '/repo/error.m', isempty: '/repo/isempty.m' } })
        const shadowedUri = wsShadowed.addFile('/repo/consumer.m', source)
        wsShadowed.addFile('/repo/error.m', 'function error(msg)\ndisp(msg);\nend')
        wsShadowed.addFile('/repo/isempty.m', 'function tf = isempty(value)\ntf = true;\nend')
        const shadowed = await wsShadowed.query(shadowedUri, Position.create(6, 6))
        assert.ok(shadowed.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))

        const interruptedSource = [
            'function v = interrupted()',
            'persistent a b',
            'if isempty(a)',
            '    a = struct(\'x\', 1);',
            '    error(\'boom\');',
            '    b = struct(\'x\', 2);',
            'end',
            'v = a.x;',
            'end'
        ].join('\n')
        const wsInterrupted = makeWorkspace()
        const interruptedUri = wsInterrupted.addFile('/repo/interrupted.m', interruptedSource)
        const interrupted = await wsInterrupted.query(interruptedUri, Position.create(7, 6))
        assert.ok(interrupted.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))
    })

    it('binds setfield before specialization and rebinds the same parse when the path changes', async () => {
        const pathMap: Record<string, string> = { setfield: '/repo/private/setfield.m' }
        const ws = makeWorkspace({ pathMap })
        const source = [
            'function v = consumer()',
            's = struct(\'x\',1);',
            's = setfield(s,\'y\',2);',
            'v = s.x;',
            'end'
        ].join('\n')
        const helperSource = [
            'function s = setfield(s,key,val)',
            's.x = val;',
            'end'
        ].join('\n')
        const uri = ws.addFile('/repo/consumer.m', source)
        const helperUri = ws.addFile('/repo/private/setfield.m', helperSource)

        const overridden = await ws.query(uri, Position.create(3, 6))
        assert.deepStrictEqual(overridden.producers.map(p => [p.uri, p.range.start.line, p.range.start.character]), [
            [helperUri, 1, 2]
        ])
        assert.deepStrictEqual(overridden.coverageCauses, [])
        const overriddenShape = await ws.queryShape(uri, Position.create(3, 4))
        assert.deepStrictEqual(Object.keys(overriddenShape.fields), ['x'])
        assert.strictEqual(overriddenShape.fields.x.produced, 'always')
        assert.deepStrictEqual(overriddenShape.coverageCauses, [])

        delete pathMap.setfield
        const builtin = await ws.query(uri, Position.create(3, 6))
        assert.deepStrictEqual(builtin.producers.map(p => [p.uri, p.range.start.line, p.range.start.character]), [
            [uri, 1, 12]
        ])
        const builtinShape = await ws.queryShape(uri, Position.create(3, 4))
        assert.deepStrictEqual(Object.keys(builtinShape.fields).sort(), ['x', 'y'])
        assert.strictEqual(builtinShape.fields.x.produced, 'always')
        assert.strictEqual(builtinShape.fields.y.produced, 'always')
        assert.deepStrictEqual(builtinShape.coverageCauses, [])

        pathMap.setfield = '/repo/private/setfield.m'
        const rebound = await ws.query(uri, Position.create(3, 6))
        assert.deepStrictEqual(rebound.producers.map(p => p.uri), [helperUri])
    })

    it('uses ordinary helper semantics for every specialized field operation', async () => {
        const cases = [
            {
                name: 'struct',
                initial: null,
                call: 's = struct(\'y\',2);',
                helper: 'function s = struct(varargin)\ns.x = 1;\nend',
                fields: ['x']
            },
            {
                name: 'setfield',
                initial: 's = struct(\'x\',0);',
                call: 's = setfield(s,\'y\',2);',
                helper: 'function s = setfield(s,key,val)\ns.x = val;\nend',
                fields: ['x']
            },
            {
                name: 'orderfields',
                initial: 's = struct(\'x\',0,\'y\',2);',
                call: 's = orderfields(s);',
                helper: 'function s = orderfields(s,varargin)\ns.x = 1;\nend',
                fields: ['x', 'y']
            },
            {
                name: 'rmfield',
                initial: 's = struct(\'x\',0,\'y\',2);',
                call: 's = rmfield(s,\'y\');',
                helper: 'function s = rmfield(s,key)\ns.x = 1;\nend',
                fields: ['x', 'y']
            }
        ]

        for (const testCase of cases) {
            const pathMap = { [testCase.name]: `/repo/private/${testCase.name}.m` }
            const ws = makeWorkspace({ pathMap })
            const lines = [
                'function v = consumer()',
                ...(testCase.initial != null ? [testCase.initial] : []),
                testCase.call,
                'v = s.x;',
                'end'
            ]
            const source = lines.join('\n')
            const uri = ws.addFile(`/repo/${testCase.name}Consumer.m`, source)
            const helperUri = ws.addFile(`/repo/private/${testCase.name}.m`, testCase.helper)
            const readLine = lines.length - 2
            const result = await ws.query(uri, Position.create(readLine, 6))
            assert.deepStrictEqual(result.producers.map(p => p.uri), [helperUri], testCase.name)
            assert.deepStrictEqual(result.coverageCauses, [], testCase.name)
            const shape = await ws.queryShape(uri, Position.create(readLine, 4))
            assert.deepStrictEqual(Object.keys(shape.fields).sort(), testCase.fields, testCase.name)
            assert.strictEqual(shape.fields.x.produced, 'always', testCase.name)
        }

        for (const name of ['getfield', 'isfield', 'fieldnames']) {
            const pathMap = { [name]: `/repo/private/${name}.m` }
            const ws = makeWorkspace({ pathMap })
            const source = [
                'function v = consumer()',
                's = struct(\'x\',1,\'y\',2);',
                `v = ${name}(s${name === 'fieldnames' ? '' : ',\'y\''});`,
                'end'
            ].join('\n')
            const helperSource = [
                `function v = ${name}(s${name === 'fieldnames' ? '' : ',varargin'})`,
                'v = s.x;',
                'end'
            ].join('\n')
            const uri = ws.addFile(`/repo/${name}Consumer.m`, source)
            const helperUri = ws.addFile(`/repo/private/${name}.m`, helperSource)
            const result = await ws.query(uri, Position.create(1, 12))
            assert.ok(result.readers.some(reader => reader.uri === helperUri && reader.range.start.line === 1), name)
            assert.ok(!result.readers.some(reader => reader.uri === uri && reader.range.start.line === 2), name)
        }
    })

    it('selects output, dotted, usage, empty, and repeated loop cursors by request position', async () => {
        const source = [
            'function cfg = build()',
            'cfg = struct();',
            'for key = ["alpha", "beta"]',
            '    cfg.(key) = 1;',
            '    value = cfg.alpha;',
            'end',
            'cfg.radio.gain = 2;',
            'end'
        ].join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/build.m', source)

        const outputShape = await ws.queryShape(uri, findPos(source, 'cfg', 0))
        assert.deepStrictEqual(Object.keys(outputShape.fields).sort(), ['alpha', 'beta', 'radio'])

        const dottedShape = await ws.queryShape(uri, findPos(source, 'radio', 0))
        assert.deepStrictEqual(dottedShape.query.segments, ['radio'])
        assert.ok(dottedShape.fields.gain)

        const usage = await ws.query(uri, findPos(source, 'alpha', 1))
        assert.deepStrictEqual(usage.query.segments, ['alpha'])
        assert.ok(usage.readers.some(site => site.range.start.line === 4))

        const outside = await ws.tryQuery(uri, Position.create(0, 0))
        assert.ok(outside.outcome === 'unsupported')

        const loopShape = await ws.queryShape(uri, findPos(source, 'cfg', 3))
        assert.deepStrictEqual(loopShape.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(loopShape.fields).sort(), ['alpha', 'beta'])
    })
})

interface ReaderControlFlowFixture {
    readonly name: string
    readonly main: string
    readonly helper: string
    readonly readers: 0 | 1
    readonly consumed: 'required' | 'optional' | 'never'
}

const throwingHelper = 'function r = fail()\nerror(\'x\');\nend'
const helperCaller = 'function out = main(flag)\ns = struct(\'x\',1);\nfail();\nout = s.x;\nend'
const logicalCaller = (expression: string): string => `function out = main(flag)\ns = struct('x',1);\nb = ${expression};\nout = b;\nend`

const readerControlFlowFixtures: readonly ReaderControlFlowFixture[] = [
    {
        name: 'keeps the live arm before a throwing elseif',
        main: 'function out = main(flag)\ns = struct(\'x\',1);\nif flag\na = 1;\nelseif fail()\na = 0;\nend\nout = s.x;\nend',
        helper: throwingHelper,
        readers: 1,
        consumed: 'required'
    },
    {
        name: 'keeps the equivalent nested-if control',
        main: 'function out = main(flag)\ns = struct(\'x\',1);\nif flag\na = 1;\nelse\nif fail()\na = 0;\nend\nend\nout = s.x;\nend',
        helper: throwingHelper,
        readers: 1,
        consumed: 'required'
    },
    {
        name: 'keeps a matched switch arm before a throwing case',
        main: 'function out = main(flag)\ns = struct(\'x\',1);\nswitch flag\ncase 1\na = 1;\ncase fail()\na = 0;\nend\nout = s.x;\nend',
        helper: throwingHelper,
        readers: 1,
        consumed: 'required'
    },
    {
        name: 'stops after a throwing first if condition',
        main: 'function out = main(flag)\ns = struct(\'x\',1);\nif fail()\na = 0;\nend\nout = s.x;\nend',
        helper: throwingHelper,
        readers: 0,
        consumed: 'never'
    },
    { name: 'stops an AND chain at a conditional throw', main: logicalCaller('flag && fail() && s.x'), helper: throwingHelper, readers: 0, consumed: 'never' },
    { name: 'stops an OR chain at a conditional throw', main: logicalCaller('flag || fail() || s.x'), helper: throwingHelper, readers: 0, consumed: 'never' },
    { name: 'stops an AND chain at a conditionally reached false literal', main: logicalCaller('flag && false && s.x'), helper: throwingHelper, readers: 0, consumed: 'never' },
    { name: 'stops an OR chain at a conditionally reached true literal', main: logicalCaller('flag || true || s.x'), helper: throwingHelper, readers: 0, consumed: 'never' },
    { name: 'keeps the parenthesized AND control', main: logicalCaller('flag && (fail() && s.x)'), helper: throwingHelper, readers: 0, consumed: 'never' },
    { name: 'keeps a live outer OR reader', main: logicalCaller('flag && fail() || s.x'), helper: throwingHelper, readers: 1, consumed: 'optional' },
    { name: 'keeps a reader before a possible throw', main: logicalCaller('flag && s.x && fail()'), helper: throwingHelper, readers: 1, consumed: 'optional' },
    {
        name: 'includes a dynamic assignment key in helper throws',
        main: helperCaller,
        helper: 'function fail()\na = struct();\na.(stop()) = 4;\nend\nfunction k = stop()\nerror(\'x\');\nend',
        readers: 0,
        consumed: 'never'
    },
    {
        name: 'includes an assignment index in helper throws',
        main: helperCaller,
        helper: 'function fail()\na = zeros(1,1);\na(stop()) = 4;\nend\nfunction k = stop()\nerror(\'x\');\nend',
        readers: 0,
        consumed: 'never'
    },
    {
        name: 'keeps the throwing assignment-value control',
        main: helperCaller,
        helper: 'function fail()\na = struct();\nk = stop();\nend\nfunction k = stop()\nerror(\'x\');\nend',
        readers: 0,
        consumed: 'never'
    },
    {
        name: 'keeps the inline throwing-key control',
        main: 'function out = main(flag)\ns = struct(\'x\',1);\na = struct();\na.(fail()) = 4;\nout = s.x;\nend',
        helper: throwingHelper,
        readers: 0,
        consumed: 'never'
    },
    {
        name: 'keeps a subsequent reader after a returning helper',
        main: helperCaller,
        helper: 'function fail()\na = struct();\na.z = 4;\nend\nfunction k = stop()\nerror(\'x\');\nend',
        readers: 1,
        consumed: 'required'
    },
    {
        name: 'includes the first switch case expression in helper throws',
        main: helperCaller,
        helper: 'function fail()\na = struct();\nswitch 1\ncase stop()\nz=0;\nend\nend\nfunction k = stop()\nerror(\'x\');\nend',
        readers: 0,
        consumed: 'never'
    },
    {
        name: 'closes every helper path when all branch alternatives throw',
        main: 'function out = main(flag)\ns = struct(\'x\',1);\nfail(flag);\nout = s.x;\nend',
        helper: 'function fail(flag)\na = struct();\nif flag\nerror(\'no\');\nelseif stop()\nz=0;\nend\nend\nfunction k = stop()\nerror(\'x\');\nend',
        readers: 0,
        consumed: 'never'
    }
]

describe('FieldPathEngine ordered control flow', () => {
    for (const fixture of readerControlFlowFixtures) {
        it(fixture.name, async () => {
            const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
            const uri = ws.addFile('/repo/main.m', fixture.main)
            ws.addFile('/repo/fail.m', fixture.helper)

            const usage = await ws.query(uri, Position.create(1, 12))
            assert.strictEqual(usage.readers.length, fixture.readers)
            assert.strictEqual(usage.coverageCauses.length, 0)
            const readOccurrence = fixture.main.split('s.x').length - 2
            const readRoot = findPos(fixture.main, 's.x', readOccurrence)
            const readPosition = Position.create(readRoot.line, readRoot.character + 2)
            const reverse = await ws.tryQuery(uri, readPosition)
            assert.strictEqual(reverse.outcome, fixture.readers === 1 ? 'analyzed' : 'unsupported')
            if (fixture.readers === 1) {
                assert.deepStrictEqual(usage.readers.map(reader => reader.range.start), [readPosition])
            }

            for (const mode of ['sampled', 'counts'] as const) {
                const shape = await ws.queryShape(uri, Position.create(1, 0), 4, mode)
                const field = shape.fields.x
                const readerCount = field.readers.length + (field.omittedBySource?.reduce((total, row) => total + row.readers, 0) ?? 0)
                assert.strictEqual(field.consumed, fixture.consumed)
                assert.strictEqual(readerCount, fixture.readers)
                assert.strictEqual(field.readers.length, mode === 'sampled' ? fixture.readers : 0)
            }
        })
    }

    it('keeps only the separate read after an interrupted logical chain', async () => {
        const source = logicalCaller('flag && fail() && s.x').replace('out = b;', 'out = s.x;')
        const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
        const uri = ws.addFile('/repo/main.m', source)
        ws.addFile('/repo/fail.m', throwingHelper)

        const usage = await ws.query(uri, Position.create(1, 12))
        assert.deepStrictEqual(usage.readers.map(reader => reader.range.start), [Position.create(3, 8)])
    })

    it('retains an earlier helper return when a later branch test throws', async () => {
        const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
        const uri = ws.addFile('/repo/main.m', helperCaller.replace('fail();', 'fail(flag);'))
        ws.addFile('/repo/fail.m', 'function fail(flag)\nif flag\nreturn;\nelseif stop()\nz=0;\nend\nend\nfunction k = stop()\nerror(\'x\');\nend')

        const usage = await ws.query(uri, Position.create(1, 12))
        assert.deepStrictEqual(usage.readers.map(reader => reader.range.start), [Position.create(3, 8)])
    })

    it('retains catch reads and writes from before a branch-test throw', async () => {
        const source = [
            'function out = main(flag)',
            's = struct(\'x\',1);',
            'try',
            'if flag',
            'a = 1;',
            'elseif fail()',
            'a = 0;',
            'end',
            'catch',
            'out = s.x;',
            'end',
            'out = s.x;',
            'end'
        ].join('\n')
        const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
        const uri = ws.addFile('/repo/main.m', source)
        ws.addFile('/repo/fail.m', throwingHelper)

        const usage = await ws.query(uri, Position.create(1, 12))
        assert.deepStrictEqual(usage.readers.map(reader => reader.range.start), [Position.create(9, 8), Position.create(11, 8)])
    })

    it('evaluates a dynamic target key before trailing index expressions', async () => {
        const source = [
            'function out = main()',
            's = struct(\'alpha\', struct(\'a\', [1, 2]), \'x\', 1);',
            's.(fail()).a(s.x) = 0;',
            'out = 1;',
            'end'
        ].join('\n')
        const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
        const uri = ws.addFile('/repo/main.m', source)
        ws.addFile('/repo/fail.m', throwingHelper)

        const key = findPos(source, "'x'")
        const usage = await ws.query(uri, Position.create(key.line, key.character + 1))
        assert.strictEqual(usage.readers.length, 0)
    })

    it('includes multiple assignment targets but excludes deferred anonymous bodies', async () => {
        const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
        const uri = ws.addFile('/repo/main.m', helperCaller)
        ws.addFile('/repo/fail.m', 'function fail()\na = struct();\n[a.(stop()), b] = deal(1, 2);\nend\nfunction k = stop()\nerror(\'x\');\nend')
        const interrupted = await ws.query(uri, Position.create(1, 12))
        assert.strictEqual(interrupted.readers.length, 0)

        const returningWs = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
        const returningUri = returningWs.addFile('/repo/main.m', helperCaller)
        returningWs.addFile('/repo/fail.m', 'function fail()\nf = @() stop();\na = struct();\na.z = 4;\nend\nfunction k = stop()\nerror(\'x\');\nend')
        const returning = await returningWs.query(returningUri, Position.create(1, 12))
        assert.deepStrictEqual(returning.readers.map(reader => reader.range.start), [Position.create(3, 8)])
    })

    const guardFixtures = [
        { name: 'dynamic key', target: 'a.(fail()) = 1;', setup: 'a = struct();', partial: true },
        { name: 'array index', target: 'a(fail()) = 1;', setup: 'a = zeros(1,1);', partial: true },
        { name: 'multiple targets', target: '[a.(fail()), u] = deal(1, 2);', setup: 'a = struct();', partial: true },
        { name: 'right-hand side', target: 'tmp = fail();', setup: 'a = struct();', partial: true },
        { name: 'completed initialization', target: 'a.ok = 1;', setup: 'a = struct();', partial: false }
    ] as const

    for (const fixture of guardFixtures) {
        it(`classifies persistent initialization interrupted by ${fixture.name}`, async () => {
            const source = [
                'function out = main()',
                'persistent s',
                'if isempty(s)',
                's = struct(\'x\',1);',
                fixture.setup,
                fixture.target,
                's.x = 3;',
                'end',
                'out = s.x;',
                'end'
            ].join('\n')
            const ws = makeWorkspace({ pathMap: { fail: '/repo/fail.m' } })
            const uri = ws.addFile('/repo/main.m', source)
            ws.addFile('/repo/fail.m', throwingHelper)

            const usage = await ws.query(uri, Position.create(8, 8))
            assert.strictEqual(usage.producers.length, fixture.partial ? 0 : 1)
            assert.strictEqual(
                usage.unresolvedCandidates.some(candidate => candidate.kind === 'mutated_persistent_storage'),
                fixture.partial
            )
            if (!fixture.partial) {
                assert.deepStrictEqual(usage.producers.map(producer => producer.range.start), [Position.create(6, 2)])
            }

            for (const mode of ['sampled', 'counts'] as const) {
                const shape = await ws.queryShape(uri, Position.create(8, 6), 4, mode)
                const field = shape.fields.x
                const producerCount = field.producers.length + (field.omittedBySource?.reduce((total, row) => total + row.producers, 0) ?? 0)
                assert.strictEqual(field.produced, fixture.partial ? 'never' : 'always')
                assert.strictEqual(producerCount, fixture.partial ? 0 : 1)
                assert.strictEqual(field.producers.length, !fixture.partial && mode === 'sampled' ? 1 : 0)
            }
        })
    }
})

describe('FieldPathEngine logical reachability and loop evidence', () => {
    const stopHelper = 'function b = fail()\nerror(\'stop\');\nend'
    const nestedHelper = 'function fail()\nv = (false || false) || stop();\nend\nfunction stop()\nerror(\'stop\');\nend'
    const loopHelper = 'function fail()\nfor k = ["a","b"]\nerror(\'stop\');\nend\ndisp(k);\nend'

    const siteTuples = (sites: ReadonlyArray<{ readonly range: { readonly start: Position }, readonly conditional: boolean }>): Array<[number, number, number]> =>
        sites.map(site => [site.range.start.line, site.range.start.character, site.conditional ? 1 : 0])

    const shapeSiteCount = (
        field: StructShapeAnalysis['fields'][string],
        kind: 'producers' | 'readers' | 'existenceChecks'
    ): number => field[kind].length + (field.omittedBySource?.reduce((sum, row) => sum + row[kind], 0) ?? 0)

    const runReachabilityCase = async (spec: {
        readonly consumer: string
        readonly helper?: string
        readonly helperName?: string
        readonly usageAt: readonly [number, number]
        readonly shapeAt: readonly [number, number]
        readonly additionalUsageAt?: readonly [number, number]
        readonly reverseFileOrder?: boolean
    }): Promise<ReachabilityCaseResult> => {
        const helperName = spec.helperName ?? 'fail'
        const helperPath = `/repo/private/${helperName}.m`
        const ws = makeWorkspace({ pathMap: { [helperName]: helperPath } })
        const helperSource = spec.helper ?? stopHelper
        let consumerUri: string
        if (spec.reverseFileOrder === true) {
            ws.addFile(helperPath, helperSource)
            consumerUri = ws.addFile('/repo/consumer.m', spec.consumer)
        } else {
            consumerUri = ws.addFile('/repo/consumer.m', spec.consumer)
            ws.addFile(helperPath, helperSource)
        }
        const usage = await ws.query(consumerUri, Position.create(spec.usageAt[0], spec.usageAt[1]))
        const additionalUsage = spec.additionalUsageAt != null
            ? await ws.query(consumerUri, Position.create(spec.additionalUsageAt[0], spec.additionalUsageAt[1]))
            : undefined
        const sampled = await ws.queryShape(consumerUri, Position.create(spec.shapeAt[0], spec.shapeAt[1]), 4, 'sampled')
        const counts = await ws.queryShape(consumerUri, Position.create(spec.shapeAt[0], spec.shapeAt[1]), 4, 'counts')
        return { usage, additionalUsage, sampled, counts }
    }

    it('binds true/false names across formals, locals, lambdas, local functions, private overrides, unavailable overrides, and workspace rebinding', async () => {
        // 1. Formal parameters named `false` and `true` behave like ordinary flags
        for (const [param, expr, expectedCol] of [
            ['false', 'false && s.x', 15],
            ['true', 'true || s.x', 14]
        ] as const) {
            const consumer = [
                `function v = consumer(${param})`,
                's = struct(\'x\',1);',
                `v = ${expr};`,
                'end'
            ].join('\n')
            const { usage, sampled, counts } = await runReachabilityCase({
                consumer,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(usage.coverageCauses, [])
            assert.deepStrictEqual(siteTuples(usage.readers), [[2, expectedCol, 1]])
            assert.strictEqual(sampled.fields.x.consumed, 'optional')
            assert.strictEqual(counts.fields.x.consumed, 'optional')
            assert.strictEqual(shapeSiteCount(counts.fields.x, 'readers'), 1)
            assert.strictEqual(counts.fields.x.readers.length, 0)
        }

        // 2. Local variable shadowing `false`
        const localSrc = [
            'function v = consumer(flag)',
            's = struct(\'x\',1);',
            'false = flag;',
            'v = false && s.x;',
            'end'
        ].join('\n')
        const localRes = await runReachabilityCase({ consumer: localSrc, usageAt: [1, 12], shapeAt: [1, 0] })
        assert.deepStrictEqual(siteTuples(localRes.usage.readers), [[3, 15, 1]])
        assert.strictEqual(localRes.sampled.fields.x.consumed, 'optional')

        // 3. Lambda parameter shadowing `false`
        const lambdaSrc = [
            'function h = consumer()',
            's = struct(\'x\',1);',
            'h = @(false) false && s.x;',
            'end'
        ].join('\n')
        const lambdaWs = makeWorkspace()
        const lambdaUri = lambdaWs.addFile('/repo/consumer.m', lambdaSrc)
        const lambdaUsage = await lambdaWs.query(lambdaUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(lambdaUsage.readers), [[2, 24, 1]])

        // 4. Local function overriding `false`
        const localFnSrc = [
            'function v = consumer()',
            's = struct(\'x\',1);',
            'v = false && s.x;',
            'end',
            'function b = false()',
            'b = 1;',
            'end'
        ].join('\n')
        const localFnWs = makeWorkspace()
        const localFnUri = localFnWs.addFile('/repo/consumer.m', localFnSrc)
        const localFnUsage = await localFnWs.query(localFnUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(localFnUsage.readers), [[2, 15, 1]])

        // 5. Private override + unavailable override + rebinding on the SAME cached parse
        const pathMap: Record<string, string> = {}
        const ws = makeWorkspace({ pathMap })
        const rebindSrc = [
            'function v = consumer()',
            's = struct(\'x\',1);',
            'v = false && s.x;',
            'v = s.x;',
            'end'
        ].join('\n')
        const consumerUri = ws.addFile('/repo/consumer.m', rebindSrc)

        // 5a. Unshadowed built-in `false`: skips line 2 s.x, reaches line 3 s.x unconditionally
        const unshadowed = await ws.query(consumerUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(unshadowed.readers), [[3, 6, 0]])

        // 5b. Private helper returning normal value: line 2 s.x becomes conditional, line 3 still unconditional
        ws.addFile('/repo/private/false.m', 'function b = false()\nb = 1;\nend')
        pathMap.false = '/repo/private/false.m'
        const normalOverride = await ws.query(consumerUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(normalOverride.readers), [[2, 15, 1], [3, 6, 0]])

        // 5c. Private helper that always throws: skips BOTH line 2 s.x and line 3 s.x
        ws.addFile('/repo/private/false.m', 'function b = false()\nerror(\'stop\');\nend')
        const throwingOverride = await ws.query(consumerUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(throwingOverride.readers), [])

        // 5d. Unavailable override (script without primary function): preserves uncertainty
        ws.addFile('/repo/private/false.m', 'x = 1;\n', '', makeCodeInfo())
        const unavailableOverride = await ws.query(consumerUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(unavailableOverride.readers), [[2, 15, 1], [3, 6, 0]])

        // 5e. Removing override restores built-in constant `false` on the same parsed consumer
        delete pathMap.false
        const restored = await ws.query(consumerUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(restored.readers), [[3, 6, 0]])
    })

    it('unifies logical expression evaluation, branch reachability, and throw propagation across paired cases', async () => {
        const logicalCases: ReadonlyArray<{
            readonly id: string
            readonly consumer: string
            readonly helper?: string
            readonly readers: ReadonlyArray<readonly [number, number, number]>
            readonly checks?: ReadonlyArray<readonly [number, number, number]>
            readonly consumed: 'required' | 'optional' | 'never'
        }> = [
            {
                id: 'throwAnd',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif false & fail()\nz=1;\nend\nv = s.x;\nend',
                readers: [[5, 6, 0]],
                consumed: 'required'
            },
            {
                id: 'throwOr',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif true | fail()\nz=1;\nend\nv = s.x;\nend',
                readers: [[5, 6, 0]],
                consumed: 'required'
            },
            {
                id: 'ifAnd',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif false & s.x\nz=1;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'ifOr',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif true | s.x\nz=1;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'eager',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = false & s.x;\nend',
                readers: [[2, 14, 0]],
                consumed: 'required'
            },
            {
                id: 'eagerOr',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = true | s.x;\nend',
                readers: [[2, 13, 0]],
                consumed: 'required'
            },
            {
                id: 'guardAnd',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif isfield(s,\'x\') & s.x\nz=1;\nend\nv = 1;\nend',
                readers: [[2, 22, 1]],
                checks: [[2, 14, 0]],
                consumed: 'optional'
            },
            {
                id: 'nest',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (flag && false) && s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'nestedOr',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (flag || true) || s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'failAnd',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (flag && fail()) && s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'failOr',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (flag || fail()) || s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'mixed',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (flag && fail()) || s.x;\nend',
                readers: [[2, 26, 1]],
                consumed: 'optional'
            },
            {
                id: 'mixed2',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (flag || fail()) && s.x;\nend',
                readers: [[2, 26, 1]],
                consumed: 'optional'
            },
            {
                id: 'not',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = ~true && s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'not2',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = ~(false) && s.x;\nend',
                readers: [[2, 18, 0]],
                consumed: 'required'
            },
            {
                id: 'forced',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (false || false) || s.x;\nend',
                readers: [[2, 26, 0]],
                consumed: 'required'
            },
            {
                id: 'throwNested',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nv = (false || false) || fail() || s.x;\nv = s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'callNested',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nfail();\nv = s.x;\nend',
                helper: nestedHelper,
                readers: [],
                consumed: 'never'
            },
            {
                id: 'ifguard',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif flag & s.x\nz = 1;\nend\nv = 1;\nend',
                readers: [[2, 12, 1]],
                consumed: 'optional'
            },
            {
                id: 'whileguard',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile false & s.x\nbreak;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'whileOr',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile true | s.x\nbreak;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'elseIf',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif flag\nz=1;\nelseif false & s.x\nz=2;\nend\nv=1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'guardFail',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif flag & fail()\nz=1;\nend\nv = s.x;\nend',
                readers: [[5, 6, 0]],
                consumed: 'required'
            },
            {
                id: 'ifFalse',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif false\nz=s.x;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'whileFalse',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile false\nz=s.x;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'ifAlwaysStop',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif true\nfail();\nend\nv = s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'skip-body',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif false & fail()\nz = s.x;\nend\nv = 1;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'skipBodyTrue',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif true | fail()\nz=s.x;\nend\nv = 1;\nend',
                readers: [[3, 4, 0]],
                consumed: 'required'
            },
            {
                id: 'ret-branch',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif true\nv = 1;\nreturn;\nend\nv = s.x;\nend',
                readers: [],
                consumed: 'never'
            },
            {
                id: 'pos-branch',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif true\nz=s.x;\nend\nv = 1;\nend',
                readers: [[3, 4, 0]],
                consumed: 'required'
            }
        ]

        for (const c of logicalCases) {
            const { usage, sampled, counts } = await runReachabilityCase({
                consumer: c.consumer,
                helper: c.helper,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(usage.coverageCauses, [], c.id)
            assert.deepStrictEqual(siteTuples(usage.readers), c.readers, c.id)
            assert.deepStrictEqual(siteTuples(usage.existenceChecks), c.checks ?? [], c.id)
            assert.strictEqual(sampled.fields.x.consumed, c.consumed, c.id)
            assert.strictEqual(counts.fields.x.consumed, c.consumed, c.id)
            assert.strictEqual(shapeSiteCount(sampled.fields.x, 'readers'), c.readers.length, c.id)
            assert.strictEqual(shapeSiteCount(counts.fields.x, 'readers'), c.readers.length, c.id)
            assert.strictEqual(counts.fields.x.readers.length, 0, c.id)
        }

        // Prefix effects retained even when a later operand fixes the logical result
        const prefixRes = await runReachabilityCase({
            consumer: 'function v = consumer()\ns = struct(\'x\',1);\nif (s.x || true)\nz = 1;\nelse\nz = s.x;\nend\nv = 1;\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(prefixRes.usage.readers), [[2, 6, 0]])
        assert.strictEqual(prefixRes.sampled.fields.x.consumed, 'required')

        // `switch` case matching stays distinct from logical truth (`case false` still reachable)
        const switchRes = await runReachabilityCase({
            consumer: 'function v = consumer(x)\ns = struct(\'x\',1);\nswitch x\ncase false\nv = s.x;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(switchRes.usage.readers), [[4, 6, 1]])
        assert.strictEqual(switchRes.sampled.fields.x.consumed, 'optional')

        // Direct, helper, and persistent-guard parity for `if true | fail()` and `false && assert(flag)`
        const helperSkipTrue = await runReachabilityCase({
            consumer: 'function v = consumer()\ns = struct(\'x\',1);\nfail();\nv = s.x;\nend',
            helper: 'function fail()\nif true | stop()\nstop();\nend\nend\nfunction stop()\nerror(\'stop\');\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(helperSkipTrue.usage.readers), [])

        const persSafeWs = makeWorkspace({ pathMap: { fail: '/repo/private/fail.m' } })
        persSafeWs.addFile('/repo/private/fail.m', stopHelper)
        const persSafeUri = persSafeWs.addFile('/repo/persSafe.m', [
            'function v = persSafe()',
            'persistent s',
            'if isempty(s)',
            '    t1 = false && fail();',
            '    t2 = false && assert(1);',
            '    if false & fail()',
            '        fail();',
            '    end',
            '    s = struct(\'x\',1);',
            'end',
            'v = s.x;',
            'end'
        ].join('\n'))
        const persSafe = await persSafeWs.query(persSafeUri, Position.create(10, 6))
        assert.deepStrictEqual(persSafe.coverageCauses, [])
        assert.deepStrictEqual(siteTuples(persSafe.producers), [[8, 16, 0]])

        const persAssertWs = makeWorkspace()
        const persAssertUri = persAssertWs.addFile('/repo/persAssert.m', [
            'function v = persAssert()',
            'persistent s',
            'if isempty(s)',
            '    assert(1);',
            '    s = struct(\'x\',1);',
            'end',
            'v = s.x;',
            'end'
        ].join('\n'))
        const persAssert = await persAssertWs.query(persAssertUri, Position.create(6, 6))
        assert.ok(persAssert.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))

        const persUnsafeWs = makeWorkspace({ pathMap: { fail: '/repo/private/fail.m' } })
        persUnsafeWs.addFile('/repo/private/fail.m', stopHelper)
        const persUnsafeUri = persUnsafeWs.addFile('/repo/persUnsafe.m', [
            'function v = persUnsafe()',
            'persistent s',
            'if isempty(s)',
            '    if true | fail()',
            '        fail();',
            '    end',
            '    s = struct(\'x\',1);',
            'end',
            'v = s.x;',
            'end'
        ].join('\n'))
        const persUnsafe = await persUnsafeWs.query(persUnsafeUri, Position.create(8, 6))
        assert.ok(persUnsafe.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))
    })

    it('re-evaluates while conditions across normal and continue paths without double-counting sites', async () => {
        const whileCases: ReadonlyArray<{
            readonly id: string
            readonly consumer: string
            readonly usageAt: readonly [number, number]
            readonly shapeAt: readonly [number, number]
            readonly usageProducers: ReadonlyArray<readonly [number, number, number]>
            readonly usageReaders: ReadonlyArray<readonly [number, number, number]>
            readonly shapeProducerCount: number
            readonly shapeReaderCount: number
            readonly consumed: 'required' | 'optional' | 'never'
        }> = [
            {
                id: 'back-head',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nend\nv=1;\nend',
                usageAt: [2, 8],
                shapeAt: [1, 0],
                usageProducers: [[1, 12, 0], [3, 12, 1]],
                usageReaders: [[2, 8, 0]],
                shapeProducerCount: 1,
                shapeReaderCount: 1,
                consumed: 'required'
            },
            {
                id: 'back-new',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nend\nv=1;\nend',
                usageAt: [3, 12],
                shapeAt: [3, 0],
                usageProducers: [[3, 12, 1]],
                usageReaders: [[2, 8, 1]],
                shapeProducerCount: 1,
                shapeReaderCount: 1,
                consumed: 'optional'
            },
            {
                id: 'mixed-head',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nend\nv = 1;\nend',
                usageAt: [2, 8],
                shapeAt: [2, 6],
                usageProducers: [[1, 12, 0], [3, 12, 1]],
                usageReaders: [[2, 8, 0]],
                shapeProducerCount: 2,
                shapeReaderCount: 1,
                consumed: 'required'
            },
            {
                id: 'cont-head',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\ncontinue;\nend\nv=1;\nend',
                usageAt: [2, 8],
                shapeAt: [1, 0],
                usageProducers: [[1, 12, 0], [3, 12, 1]],
                usageReaders: [[2, 8, 0]],
                shapeProducerCount: 1,
                shapeReaderCount: 1,
                consumed: 'required'
            },
            {
                id: 'cont-new',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\ncontinue;\nend\nv=1;\nend',
                usageAt: [3, 12],
                shapeAt: [3, 0],
                usageProducers: [[3, 12, 1]],
                usageReaders: [[2, 8, 1]],
                shapeProducerCount: 1,
                shapeReaderCount: 1,
                consumed: 'optional'
            },
            {
                id: 'break-new',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nbreak;\nend\nv=1;\nend',
                usageAt: [3, 12],
                shapeAt: [3, 0],
                usageProducers: [[3, 12, 1]],
                usageReaders: [],
                shapeProducerCount: 1,
                shapeReaderCount: 0,
                consumed: 'never'
            },
            {
                id: 'ret-new',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nv = 1;\nreturn;\nend\nv=1;\nend',
                usageAt: [3, 12],
                shapeAt: [3, 0],
                usageProducers: [[3, 12, 1]],
                usageReaders: [],
                shapeProducerCount: 1,
                shapeReaderCount: 0,
                consumed: 'never'
            },
            {
                id: 'unchanged',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x && flag\nflag = false;\nend\nv=1;\nend',
                usageAt: [1, 12],
                shapeAt: [1, 0],
                usageProducers: [[1, 12, 0]],
                usageReaders: [[2, 8, 0]],
                shapeProducerCount: 1,
                shapeReaderCount: 1,
                consumed: 'required'
            },
            {
                id: 'after',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nend\nv=s.x;\nend',
                usageAt: [5, 4],
                shapeAt: [5, 2],
                usageProducers: [[1, 12, 0], [3, 12, 1]],
                usageReaders: [[2, 8, 0], [5, 4, 0]],
                shapeProducerCount: 2,
                shapeReaderCount: 1,
                consumed: 'required'
            },
            {
                id: 'guardLoop',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nwhile s.x\ns = struct(\'x\',0);\nif flag\ncontinue;\nend\ns = struct(\'x\',0);\nend\nv=1;\nend',
                usageAt: [2, 8],
                shapeAt: [2, 6],
                usageProducers: [[1, 12, 0], [3, 12, 1], [7, 12, 1]],
                usageReaders: [[2, 8, 0]],
                shapeProducerCount: 3,
                shapeReaderCount: 1,
                consumed: 'required'
            }
        ]

        for (const c of whileCases) {
            const { usage, sampled, counts } = await runReachabilityCase({
                consumer: c.consumer,
                usageAt: c.usageAt,
                shapeAt: c.shapeAt
            })
            assert.deepStrictEqual(usage.coverageCauses, [], c.id)
            assert.deepStrictEqual(siteTuples(usage.producers), c.usageProducers, c.id)
            assert.deepStrictEqual(siteTuples(usage.readers), c.usageReaders, c.id)
            assert.strictEqual(sampled.fields.x.consumed, c.consumed, c.id)
            assert.strictEqual(counts.fields.x.consumed, c.consumed, c.id)
            assert.strictEqual(shapeSiteCount(sampled.fields.x, 'producers'), c.shapeProducerCount, c.id)
            assert.strictEqual(shapeSiteCount(counts.fields.x, 'producers'), c.shapeProducerCount, c.id)
            assert.strictEqual(shapeSiteCount(sampled.fields.x, 'readers'), c.shapeReaderCount, c.id)
            assert.strictEqual(shapeSiteCount(counts.fields.x, 'readers'), c.shapeReaderCount, c.id)
        }

        // Direct field update `s.x = 0` inside `while s.x` restores the header reader while preserving loop_carried_taint
        const directUpdateSrc = [
            'function v = consumer()',
            's = struct(\'x\',1);',
            'while s.x',
            's.x = 0;',
            'end',
            'v = 1;',
            'end'
        ].join('\n')
        const directRes = await runReachabilityCase({ consumer: directUpdateSrc, usageAt: [3, 2], shapeAt: [2, 6] })
        assert.deepStrictEqual(siteTuples(directRes.usage.readers), [[2, 8, 1]])
        assert.ok(directRes.sampled.unresolvedCandidates.some(c => c.kind === 'loop_carried_taint'))

        // `isfield`, helper read without double-counting, nested loops, and throwing helper in `while` condition
        const isfieldWhileSrc = [
            'function v = consumer()',
            's = struct(\'x\',1);',
            'while isfield(s,\'x\') && s.x',
            's = struct(\'x\',0);',
            'end',
            'v = 1;',
            'end'
        ].join('\n')
        const isfieldWhile = await runReachabilityCase({ consumer: isfieldWhileSrc, usageAt: [3, 12], shapeAt: [2, 14] })
        assert.deepStrictEqual(siteTuples(isfieldWhile.usage.existenceChecks), [[2, 17, 1]])
        assert.deepStrictEqual(siteTuples(isfieldWhile.usage.readers), [[2, 26, 1]])
        assert.strictEqual(shapeSiteCount(isfieldWhile.sampled.fields.x, 'existenceChecks'), 1)
        assert.strictEqual(shapeSiteCount(isfieldWhile.sampled.fields.x, 'readers'), 1)

        const helperWhileWs = makeWorkspace({ pathMap: { checkX: '/repo/checkX.m' } })
        const helperWhileUri = helperWhileWs.addFile('/repo/consumer.m', [
            'function v = consumer()',
            's = struct(\'x\',1);',
            'while checkX(s)',
            's = struct(\'x\',0);',
            'end',
            'v = 1;',
            'end'
        ].join('\n'))
        helperWhileWs.addFile('/repo/checkX.m', 'function tf = checkX(a)\ntf = a.x;\nend')
        const helperWhileShape = await helperWhileWs.queryShape(helperWhileUri, Position.create(2, 13))
        assert.strictEqual(shapeSiteCount(helperWhileShape.fields.x, 'readers'), 1)
        assert.strictEqual(helperWhileShape.fields.x.consumed, 'required')

        const nestedWhileRes = await runReachabilityCase({
            consumer: [
                'function v = consumer(flag)',
                's = struct(\'x\',1);',
                'while s.x',
                'while flag',
                's = struct(\'x\',0);',
                'end',
                'end',
                'v = 1;',
                'end'
            ].join('\n'),
            usageAt: [4, 12],
            shapeAt: [4, 0]
        })
        assert.deepStrictEqual(siteTuples(nestedWhileRes.usage.readers), [[2, 8, 1]])
        assert.strictEqual(nestedWhileRes.sampled.fields.x.consumed, 'optional')

        const throwWhileRes = await runReachabilityCase({
            consumer: 'function v = consumer()\ns = struct(\'x\',1);\nwhile fail()\nend\nv = s.x;\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(throwWhileRes.usage.readers), [])
        assert.strictEqual(throwWhileRes.sampled.fields.x.consumed, 'never')
    })

    it('preserves first iteration of guaranteed-nonempty for-loops independently of unrolling and file order', async () => {
        const forCases: ReadonlyArray<{
            readonly id: string
            readonly consumer: string
            readonly helper?: string
            readonly usageAt: readonly [number, number]
            readonly shapeAt: readonly [number, number]
            readonly producers: ReadonlyArray<readonly [number, number, number]>
            readonly readers: ReadonlyArray<readonly [number, number, number]>
            readonly consumed: 'required' | 'optional' | 'never'
        }> = [
            {
                id: 'forUsed',
                ...sharedEngineCase('forUsed'),
                producers: [[1, 12, 0]],
                readers: [],
                consumed: 'never'
            },
            {
                id: 'forHelp',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nfail();\nv = s.x;\nend',
                helper: loopHelper,
                usageAt: [1, 12],
                shapeAt: [1, 0],
                producers: [[1, 12, 0]],
                readers: [],
                consumed: 'never'
            },
            {
                id: 'retFirst',
                ...sharedEngineCase('retFirst'),
                producers: [[1, 12, 0]],
                readers: [],
                consumed: 'never'
            },
            {
                id: 'forReadUsed',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nfor k = ["a","b"]\nv = s.x;\nend\ndisp(k);\nend',
                usageAt: [1, 12],
                shapeAt: [1, 0],
                producers: [[1, 12, 0]],
                readers: [[3, 6, 0]],
                consumed: 'required'
            },
            {
                id: 'forWriteUsed',
                ...sharedEngineCase('forWriteUsed'),
                producers: [[3, 12, 0]],
                readers: [[5, 4, 0]],
                consumed: 'required'
            },
            {
                id: 'forBreak',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nfor k = ["a","b"]\nbreak;\nend\nv=s.x;\ndisp(k);\nend',
                usageAt: [1, 12],
                shapeAt: [1, 0],
                producers: [[1, 12, 0]],
                readers: [[5, 4, 0]],
                consumed: 'required'
            },
            {
                id: 'forBreakThrow',
                consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nfor k = ["a","b"]\nif flag\nbreak;\nend\nfail();\nend\nv=s.x;\ndisp(k);\nend',
                usageAt: [1, 12],
                shapeAt: [1, 0],
                producers: [[1, 12, 0]],
                readers: [[8, 4, 0]],
                consumed: 'required'
            },
            {
                id: 'forBodyMutatesKey',
                consumer: 'function v = consumer()\ns = struct(\'x\',1);\nfor k = ["a","b"]\nk = "z";\ns = struct(\'x\',0);\nend\nv = s.x;\nend',
                usageAt: [6, 6],
                shapeAt: [6, 4],
                producers: [[4, 12, 0]],
                readers: [[6, 6, 0]],
                consumed: 'required'
            }
        ]

        for (const c of forCases) {
            for (const reverseFileOrder of [false, true]) {
                const { usage, sampled, counts } = await runReachabilityCase({
                    consumer: c.consumer,
                    helper: c.helper,
                    usageAt: c.usageAt,
                    shapeAt: c.shapeAt,
                    reverseFileOrder
                })
                const label = `${c.id} (reverse=${String(reverseFileOrder)})`
                assert.deepStrictEqual(usage.coverageCauses, [], label)
                assert.deepStrictEqual(siteTuples(usage.producers), c.producers, label)
                assert.deepStrictEqual(siteTuples(usage.readers), c.readers, label)
                assert.strictEqual(sampled.fields.x.consumed, c.consumed, label)
                assert.strictEqual(counts.fields.x.consumed, c.consumed, label)
                assert.strictEqual(shapeSiteCount(sampled.fields.x, 'producers'), c.producers.length, label)
                assert.strictEqual(shapeSiteCount(counts.fields.x, 'producers'), c.producers.length, label)
                assert.strictEqual(shapeSiteCount(sampled.fields.x, 'readers'), c.readers.length, label)
                assert.strictEqual(shapeSiteCount(counts.fields.x, 'readers'), c.readers.length, label)
            }
        }

        // `parfor` and unknown iterables stay conservative (zero-trip remains possible)
        for (const [label, header] of [
            ['parfor', 'parfor k = ["a","b"]'],
            ['unknown iterable', 'for k = items'],
            ['variable range', 'for k = 1:items']
        ] as const) {
            const res = await runReachabilityCase({
                consumer: `function v = consumer(items)\ns = struct('x',1);\n${header}\ns = struct('x',0);\nend\nv = s.x;\nend`,
                usageAt: [5, 6],
                shapeAt: [5, 4]
            })
            assert.deepStrictEqual(siteTuples(res.usage.producers), [[1, 12, 0], [3, 12, 1]], label)
            assert.strictEqual(shapeSiteCount(res.sampled.fields.x, 'producers'), 2, label)
        }
    })

    const reviewedFieldCases: ReadonlyArray<{
        readonly id: string
        readonly producers: ReadonlyArray<readonly [number, number, number]>
        readonly readers: ReadonlyArray<readonly [number, number, number]>
        readonly checks?: ReadonlyArray<readonly [number, number, number]>
        readonly consumed: 'required' | 'optional' | 'never'
        readonly status?: 'complete' | 'partial'
        readonly unresolved?: number
        readonly shapeStatus?: 'complete' | 'partial'
        readonly shapeUnresolved?: number
        readonly shapeProducers?: ReadonlyArray<readonly [number, number, number]>
        readonly shapeReaders?: ReadonlyArray<readonly [number, number, number]>
        readonly shapeChecks?: ReadonlyArray<readonly [number, number, number]>
        readonly unresolvedCategory?: 'existence_check'
        readonly unresolvedKind?: 'try_catch_ambiguous'
        readonly additionalUsage?: {
            readonly at: readonly [number, number]
            readonly producers: ReadonlyArray<readonly [number, number, number]>
            readonly readers: ReadonlyArray<readonly [number, number, number]>
            readonly checks: ReadonlyArray<readonly [number, number, number]>
            readonly status: 'complete' | 'partial'
            readonly unresolved: number
        }
        readonly readerFile?: 'helper'
        readonly y?: {
            readonly consumed: 'required' | 'optional' | 'never'
            readonly readers: ReadonlyArray<readonly [number, number, number]>
        }
    }> = [
        { id: 'rewrite-one', producers: [[5, 12, 0]], readers: [], consumed: 'never' },
        { id: 'reverse-one', producers: [[1, 12, 0]], readers: [[4, 6, 0]], consumed: 'required' },
        { id: 'rewrite-two', producers: [[5, 12, 0]], readers: [[4, 6, 0]], consumed: 'required' },
        { id: 'exit-cond', producers: [[5, 12, 0]], readers: [[4, 6, 1]], consumed: 'optional' },
        { id: 'read-empty', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'read-scalar', producers: [[1, 12, 0]], readers: [[4, 6, 0]], consumed: 'required' },
        { id: 'call-numThree', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'write-one', producers: [[4, 2, 0]], readers: [[6, 6, 0]], consumed: 'required' },
        { id: 'if-skip', producers: [[1, 12, 0]], readers: [[6, 6, 0]], consumed: 'required' },
        { id: 'if-unary', producers: [[4, 2, 0]], readers: [[6, 6, 0]], consumed: 'required' },
        { id: 'while-0', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'formal-Inf', producers: [[1, 12, 0]], readers: [[2, 6, 0]], consumed: 'required', readerFile: 'helper' },
        { id: 'alias-NaN', producers: [[1, 12, 0]], readers: [[5, 6, 0]], consumed: 'required' },
        {
            id: 'keys-display',
            producers: [[1, 12, 0]],
            readers: [[3, 10, 0]],
            consumed: 'required',
            y: { consumed: 'required', readers: [[3, 14, 0]] }
        },
        {
            id: 'keys-conditional',
            producers: [[1, 12, 0]],
            readers: [[3, 10, 0]],
            consumed: 'required',
            y: { consumed: 'optional', readers: [[3, 14, 1]] }
        },
        { id: 'cols-emoji', producers: [[1, 12, 0]], readers: [], consumed: 'never', status: 'partial', unresolved: 2 },
        { id: 'try-direct', producers: [[1, 12, 0]], readers: [[6, 6, 0]], consumed: 'required' },
        { id: 'try-reverse', producers: [[1, 12, 0]], readers: [[6, 6, 0]], consumed: 'required' },
        { id: 'try-helper', producers: [[1, 12, 0]], readers: [[6, 6, 0]], consumed: 'required' },
        { id: 'try-empty-return', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'try-catch-inner', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'try-write',
            producers: [[1, 12, 0]],
            readers: [[7, 6, 0]],
            consumed: 'required',
            status: 'partial',
            unresolved: 2,
            shapeUnresolved: 1
        },
        { id: 'switch-after', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'switch-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'switch-final',
            producers: [[7, 2, 0]],
            readers: [[11, 6, 0]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: []
        },
        {
            id: 'switch-rhs',
            producers: [[1, 12, 0]],
            readers: [[5, 6, 1], [7, 6, 1]],
            consumed: 'optional'
        },
        { id: 'for-column', producers: [[1, 12, 0]], readers: [[4, 6, 0]], consumed: 'required' },
        {
            id: 'for-row',
            producers: [[1, 12, 0], [5, 12, 0]],
            readers: [[4, 6, 0]],
            consumed: 'required',
            shapeProducers: [[1, 12, 0]]
        },
        { id: 'for-dynamic', producers: [[1, 12, 0]], readers: [[3, 9, 0]], consumed: 'required' },
        { id: 'for-empty-root', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'for-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'state-if-after',
            producers: [[1, 12, 0]],
            readers: [],
            consumed: 'never',
            status: 'partial',
            unresolved: 1,
            shapeStatus: 'complete',
            shapeUnresolved: 0,
            unresolvedCategory: 'existence_check',
            additionalUsage: {
                at: [7, 15],
                producers: [],
                readers: [],
                checks: [[7, 15, 0]],
                status: 'partial',
                unresolved: 1
            }
        },
        {
            id: 'state-loop-empty',
            producers: [[1, 12, 0]],
            readers: [],
            consumed: 'never',
            status: 'partial',
            unresolved: 1,
            shapeStatus: 'complete',
            shapeUnresolved: 0,
            unresolvedCategory: 'existence_check',
            additionalUsage: {
                at: [6, 15],
                producers: [],
                readers: [],
                checks: [[6, 15, 0]],
                status: 'partial',
                unresolved: 1
            }
        },
        {
            id: 'state-loop-rebind',
            producers: [[5, 12, 0]],
            readers: [[7, 6, 0]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [],
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'state-loop-break',
            producers: [[1, 12, 0]],
            readers: [[7, 6, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[7, 6, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'state-loop-continue',
            producers: [[1, 12, 0]],
            readers: [[7, 6, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[7, 6, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'state-loop-helper',
            producers: [[1, 12, 0]],
            readers: [[4, 6, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[4, 6, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        { id: 'state-assert-true', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'state-assert-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'state-switch-hit',
            producers: [[5, 2, 0]],
            readers: [[9, 6, 0]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: []
        },
        { id: 'state-switch-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'state-for-col',
            producers: [[1, 12, 0]],
            readers: [[4, 6, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[4, 6, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        { id: 'state-for-empty', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'flow-prebound',
            producers: [[1, 12, 0]],
            readers: [[8, 9, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[8, 9, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'flow-scalar-double',
            producers: [[1, 12, 0]],
            readers: [[5, 9, 0], [7, 13, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[5, 9, 0], [7, 13, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'flow-self',
            producers: [[1, 12, 0]],
            readers: [[5, 6, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[5, 6, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'flow-scalar-break',
            producers: [[1, 12, 0]],
            readers: [[7, 9, 0]],
            consumed: 'required',
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [[7, 9, 0]], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'flow-rebind',
            producers: [[2, 12, 0]],
            readers: [[7, 9, 0]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [],
            additionalUsage: {
                at: [1, 12], producers: [[1, 12, 0]], readers: [], checks: [], status: 'complete', unresolved: 0
            }
        },
        {
            id: 'flow-unknown-input',
            producers: [],
            readers: [[8, 9, 0]],
            consumed: 'never',
            status: 'partial',
            unresolved: 1,
            shapeStatus: 'complete',
            shapeUnresolved: 0,
            shapeProducers: [[2, 12, 0]],
            shapeReaders: [],
            additionalUsage: {
                at: [2, 12], producers: [[2, 12, 0]], readers: [], checks: [], status: 'partial', unresolved: 1
            }
        },
        { id: 'flow-inline-in-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'flow-loop-in-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'flow-maybe-local', producers: [[1, 12, 0]], readers: [[10, 6, 1]], consumed: 'optional' },
        { id: 'flow-clear-local', producers: [[1, 12, 0]], readers: [[9, 6, 1]], consumed: 'optional' },
        { id: 'flow-maybe-src', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        {
            id: 'flow-direct',
            producers: [[2, 12, 0]],
            readers: [[8, 6, 1]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: []
        },
        {
            id: 'flow-after-call',
            producers: [[1, 12, 0]],
            readers: [[8, 6, 1]],
            consumed: 'optional',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [[8, 6, 1]]
        },
        {
            id: 'flow-both',
            producers: [[1, 12, 0], [2, 12, 0]],
            readers: [[9, 6, 1]],
            consumed: 'optional',
            status: 'partial',
            unresolved: 3,
            shapeUnresolved: 1,
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [[9, 6, 1]],
            unresolvedKind: 'try_catch_ambiguous'
        },
        {
            id: 'flow-loop-throw',
            producers: [[2, 12, 0]],
            readers: [[10, 6, 1]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: []
        },
        {
            id: 'flow-nested',
            producers: [[2, 12, 0]],
            readers: [[12, 6, 1]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: []
        },
        { id: 'visit-join-same', producers: [[1, 12, 0]], readers: [[10, 9, 0]], consumed: 'required' },
        {
            id: 'visit-join-choice',
            producers: [[1, 12, 0], [2, 12, 0]],
            readers: [[10, 9, 0]],
            consumed: 'required',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [[10, 9, 0]]
        },
        {
            id: 'visit-join-after',
            producers: [[1, 12, 0], [2, 12, 0]],
            readers: [[12, 9, 0]],
            consumed: 'required',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [[12, 9, 0]]
        },
        { id: 'visit-join-check', producers: [[1, 12, 0]], readers: [], checks: [[10, 18, 0]], consumed: 'never' },
        { id: 'visit-write-sibling', producers: [[1, 12, 0]], readers: [[7, 9, 0]], consumed: 'required' },
        {
            id: 'visit-write-replace',
            producers: [[5, 2, 0]],
            readers: [[7, 9, 0]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: []
        },
        { id: 'visit-throw-local', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'visit-throw-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'visit-write-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'visit-second-local', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'visit-second-helper', producers: [[1, 12, 0]], readers: [], consumed: 'never' },
        { id: 'visit-maybe-read', producers: [[1, 12, 0]], readers: [[10, 9, 1]], consumed: 'optional' },
        { id: 'visit-maybe-check', producers: [[1, 12, 0]], readers: [], checks: [[10, 18, 1]], consumed: 'never' },
        { id: 'visit-after-check', producers: [[1, 12, 0]], readers: [], checks: [[13, 18, 0]], consumed: 'never' },
        {
            id: 'visit-after-rebind',
            producers: [[2, 12, 0]],
            readers: [],
            checks: [[13, 18, 0]],
            consumed: 'never',
            shapeProducers: [[1, 12, 0]],
            shapeReaders: [],
            shapeChecks: []
        },
        {
            id: 'visit-read-check',
            producers: [[1, 12, 0]],
            readers: [[11, 9, 1]],
            checks: [[13, 18, 0]],
            consumed: 'optional'
        }
    ]

    for (const c of reviewedFieldCases) {
        it(`preserves reviewed iteration, literal, binding, and location evidence for ${c.id}`, async () => {
            const fixture = sharedFieldCase(c.id)
            const execute = async (source = fixture.source, helperSource = fixture.helper?.source) => await runReachabilityCase({
                consumer: source,
                helper: helperSource,
                helperName: fixture.helper?.name,
                usageAt: fixture.usagePosition,
                shapeAt: fixture.shapePosition,
                additionalUsageAt: c.additionalUsage?.at
            })
            const check = (
                result: ReachabilityCaseResult,
                expectedReaders: ReadonlyArray<readonly [number, number, number]> = c.readers,
                expectedProducers: ReadonlyArray<readonly [number, number, number]> = c.producers
            ): void => {
                const { usage, sampled, counts } = result
                const status = c.status ?? 'complete'
                const shapeStatus = c.shapeStatus ?? c.status ?? 'complete'
                const shapeUnresolved = c.shapeUnresolved ?? c.unresolved ?? 0
                const checks = c.checks ?? []
                const shapeProducers = c.shapeProducers ?? c.producers
                const shapeReaders = c.shapeReaders ?? expectedReaders
                const shapeChecks = c.shapeChecks ?? checks
                assert.strictEqual(usage.unresolvedCandidateCount, c.unresolved ?? 0)
                assert.strictEqual(sampled.unresolvedCandidateCount, shapeUnresolved)
                assert.strictEqual(counts.unresolvedCandidateCount, shapeUnresolved)
                assert.deepStrictEqual(siteTuples(usage.producers), expectedProducers)
                assert.deepStrictEqual(siteTuples(usage.readers), expectedReaders)
                assert.deepStrictEqual(siteTuples(usage.existenceChecks), checks)
                if (c.unresolvedCategory != null) {
                    assert.ok(usage.unresolvedCandidates.some(candidate => candidate.category === c.unresolvedCategory))
                }
                if (c.unresolvedKind != null) {
                    assert.ok(usage.unresolvedCandidates.some(candidate => candidate.kind === c.unresolvedKind))
                }
                if (c.readerFile === 'helper') {
                    assert.deepStrictEqual(usage.readers.map(reader => reader.uri), [toCanonicalFileUri('/repo/private/helper.m')])
                }
                if (c.additionalUsage != null) {
                    const additional = result.additionalUsage
                    assert.ok(additional != null)
                    assert.strictEqual(additional.unresolvedCandidateCount, c.additionalUsage.unresolved)
                    assert.deepStrictEqual(siteTuples(additional.producers), c.additionalUsage.producers)
                    assert.deepStrictEqual(siteTuples(additional.readers), c.additionalUsage.readers)
                    assert.deepStrictEqual(siteTuples(additional.existenceChecks), c.additionalUsage.checks)
                    if (c.additionalUsage.status === 'complete') {
                        assert.deepStrictEqual(additional.coverageCauses, [])
                    } else {
                        assert.ok(additional.coverageCauses.length > 0)
                    }
                }
                for (const shape of [sampled, counts]) {
                    const x = shape.fields.x
                    assert.strictEqual(x.produced, 'always')
                    assert.strictEqual(x.consumed, c.consumed)
                    assert.strictEqual(shapeSiteCount(x, 'producers'), shapeProducers.length)
                    assert.strictEqual(shapeSiteCount(x, 'readers'), shapeReaders.length)
                    assert.strictEqual(shapeSiteCount(x, 'existenceChecks'), shapeChecks.length)
                    if (shape.siteMode === 'sampled') {
                        assert.deepStrictEqual(siteTuples(x.producers), shapeProducers)
                        assert.deepStrictEqual(siteTuples(x.readers), shapeReaders)
                        assert.deepStrictEqual(siteTuples(x.existenceChecks), shapeChecks)
                    }
                    if (c.y != null) {
                        const y = shape.fields.y
                        assert.strictEqual(y.consumed, c.y.consumed)
                        assert.strictEqual(shapeSiteCount(y, 'readers'), c.y.readers.length)
                        if (shape.siteMode === 'sampled') {
                            assert.deepStrictEqual(y.readers.map(site => [site.range.start.line, site.range.start.character, site.conditional ? 1 : 0]), c.y.readers)
                        }
                    }
                }
                if (status === 'complete') {
                    assert.deepStrictEqual(usage.coverageCauses, [])
                } else {
                    assert.ok(usage.coverageCauses.length > 0)
                }
                for (const shape of [sampled, counts]) {
                    if (shapeStatus === 'complete') {
                        assert.deepStrictEqual(shape.coverageCauses, [])
                    } else {
                        assert.ok(shape.coverageCauses.length > 0)
                    }
                }
            }

            check(await execute())
            if (fixture.helper != null) {
                check(await runReachabilityCase({
                    consumer: fixture.source,
                    helper: fixture.helper.source,
                    helperName: fixture.helper.name,
                    usageAt: fixture.usagePosition,
                    shapeAt: fixture.shapePosition,
                    additionalUsageAt: c.additionalUsage?.at,
                    reverseFileOrder: true
                }))
            }
            if (c.id === 'rewrite-one' || c.id === 'reverse-one' || c.id === 'rewrite-two') {
                check(await execute(fixture.source.replace('\ndisp(k);', '')))
            } else if (c.id === 'read-empty') {
                check(await execute(fixture.source.replace('1:0', '[]')))
            } else if (c.id === 'if-unary') {
                check(await execute(fixture.source.replace('~0', '~(0)')))
            } else if (c.id === 'formal-Inf') {
                check(await execute(fixture.source, fixture.helper?.source.replace(/Inf/g, 'NaN')))
            } else if (c.id === 'alias-NaN') {
                check(await execute(fixture.source.replace('NaN = s', 'Inf = s').replace('t = NaN', 't = Inf')))
            } else if (c.id === 'try-direct') {
                check(await execute(fixture.source.replace('\nend\nv = s.x', '\ncatch\nend\nv = s.x')), [[7, 6, 0]])
            } else if (c.id === 'try-helper') {
                const protectedHelper = "function check()\ntry\nerror('stop');\ncatch\nend\nend"
                const rethrowingHelper = "function check()\ntry\nerror('stop');\ncatch\nrethrow(lasterror);\nend\nend"
                check(await execute(fixture.source, protectedHelper))
                check(await execute(fixture.source, rethrowingHelper))
            } else if (c.id === 'switch-final') {
                check(await execute(fixture.source.replace('switch 2', 'switch 0').replace('case 2', 'case 0')))
                check(await execute(fixture.source.replace('switch 2', 'switch "b"').replace('case 1', 'case "a"').replace('case 2', 'case "b"')))
                check(await execute(fixture.source.replace('switch 2', "switch 'b'").replace('case 1', "case 'a'").replace('case 2', "case 'b'")))
            } else if (c.id === 'for-column') {
                for (const header of ['1:2:1', 'false', '1.5', '["a";"b"]']) {
                    check(await execute(fixture.source.replace('[1;2]', header)))
                }
            } else if (c.id === 'for-row') {
                check(await execute(fixture.source.replace('[1 2]', '2:-1:1')))
                check(await execute(fixture.source.replace('[1 2]', "['a' 'b']")))
            } else if (c.id === 'state-loop-break') {
                check(await execute(fixture.source.replace('break;', 'v = 0;')))
            } else if (c.id === 'state-for-col') {
                check(await execute(fixture.source.replace('{1;2}', "{'ab'}")))
                check(
                    await execute(fixture.source.replace('{1;2}', '{1,2}')),
                    c.readers,
                    [[1, 12, 0], [5, 12, 0]]
                )
                const throwingElement = await runReachabilityCase({
                    consumer: fixture.source.replace('{1;2}', "{error('stop'),1}"),
                    usageAt: [1, 12],
                    shapeAt: fixture.shapePosition
                })
                assert.deepStrictEqual(siteTuples(throwingElement.usage.producers), [[1, 12, 0]])
                assert.deepStrictEqual(siteTuples(throwingElement.usage.readers), [])
            } else if (c.id === 'for-helper') {
                check(await execute(fixture.source, fixture.helper?.source.replace('[1;2]', '{1;2}')))
            } else if (c.id === 'for-dynamic') {
                check(await execute(fixture.source.replace('for k = "x"', "for k = 'x'")))
                check(await execute(fixture.source.replace('for k = "x"', "for k = ['x','x']")), [[3, 10, 0], [3, 14, 0]])
            }
        })
    }

    it('matches literal cell switch alternatives once after eager condition evaluation', async () => {
        const hitFixture = sharedFieldCase('state-switch-hit')
        const miss = await runReachabilityCase({
            consumer: hitFixture.source.replace('case {1,2}', 'case {1,3}'),
            usageAt: hitFixture.usagePosition,
            shapeAt: hitFixture.shapePosition
        })
        assert.deepStrictEqual(siteTuples(miss.usage.producers), [[7, 2, 0]])
        assert.deepStrictEqual(siteTuples(miss.usage.readers), [[9, 6, 0]])

        const unknownBeforeHit = await runReachabilityCase({
            consumer: hitFixture.source.replace('function v = consumer()', 'function v = consumer(flag)').replace('case {1,2}', 'case {flag,2}'),
            usageAt: hitFixture.usagePosition,
            shapeAt: hitFixture.shapePosition
        })
        assert.deepStrictEqual(siteTuples(unknownBeforeHit.usage.producers), [[5, 2, 0]])

        const throwingElement = await runReachabilityCase({
            consumer: hitFixture.source.replace('case {1,2}', "case {error('stop'),2}"),
            usageAt: [1, 12],
            shapeAt: hitFixture.shapePosition
        })
        assert.deepStrictEqual(siteTuples(throwingElement.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(throwingElement.usage.readers), [])

        const persistent = await runReachabilityCase({
            consumer: [
                'function v = consumer()',
                "s = struct('x',7);",
                'v = 0;',
                'check();',
                'v = s.x;',
                'end',
                'function check()',
                'persistent p',
                'if isempty(p)',
                'switch 2',
                'case {1,2}',
                'p = 1;',
                'otherwise',
                "error('stop');",
                'end',
                'end',
                'end'
            ].join('\n'),
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(persistent.usage.readers), [[4, 6, 0]])
        assert.strictEqual(persistent.sampled.fields.x.consumed, 'required')
    })

    it('classifies bound assertions without pruning overrides, unknown conditions, or message reads', async () => {
        const assertFalse = await runReachabilityCase({
            consumer: "function v = consumer()\ns = struct('x',7);\nv = 0;\ntry\nassert(false);\nv = s.x;\ncatch\nend\nend",
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(assertFalse.usage.readers), [])
        assert.strictEqual(assertFalse.sampled.fields.x.consumed, 'never')

        const assertUnknown = await runReachabilityCase({
            consumer: "function v = consumer(flag)\ns = struct('x',7);\nv = 0;\ntry\nassert(flag);\ncatch\nv = s.x;\nend\nend",
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(assertUnknown.usage.readers), [[6, 6, 1]])
        assert.strictEqual(assertUnknown.sampled.fields.x.consumed, 'optional')

        const assertOverride = await runReachabilityCase({
            consumer: "function v = consumer()\ns = struct('x',7);\nv = 0;\nassert(false);\nv = s.x;\nend",
            helper: 'function assert(flag)\nend',
            helperName: 'assert',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(assertOverride.usage.readers), [[4, 6, 0]])
        assert.strictEqual(assertOverride.sampled.fields.x.consumed, 'required')

        const assertRead = await runReachabilityCase({
            consumer: "function v = consumer()\ns = struct('x',7);\nv = 0;\ntry\nassert(false,'x=%d',s.x);\ncatch\nend\nend",
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(assertRead.usage.readers), [[4, 22, 1]])
        assert.strictEqual(assertRead.sampled.fields.x.consumed, 'optional')

        const persistentOverride = await runReachabilityCase({
            consumer: [
                'function v = consumer()',
                "s = struct('x',7);",
                'v = 0;',
                'check();',
                'v = s.x;',
                'end',
                'function check()',
                'persistent p',
                'if isempty(p)',
                'assert(false);',
                'p = 1;',
                'end',
                'end',
                'function assert(flag)',
                'end'
            ].join('\n'),
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(persistentOverride.usage.readers), [[4, 6, 0]])
        assert.strictEqual(persistentOverride.sampled.fields.x.consumed, 'required')
    })

    it('enters handlers for possibly throwing composite and unary operations', async () => {
        for (const operation of ['[s 1]', '~s', '[1;2 3]']) {
            const consumer = [
                'function v = consumer(flag)',
                's = struct(\'x\',1);',
                'v = 0;',
                'try',
                `v = ${operation};`,
                'catch',
                'v = s.x;',
                'end',
                'end'
            ].join('\n')
            const res = await runReachabilityCase({ consumer, usageAt: [1, 12], shapeAt: [1, 0] })
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[6, 6, 1]], operation)
            assert.strictEqual(res.sampled.fields.x.consumed, 'optional', operation)
            assert.strictEqual(res.counts.fields.x.consumed, 'optional', operation)
        }
    })

    it('does not enter a handler for bare loop transfers', async () => {
        for (const transfer of ['break', 'continue']) {
            const consumer = [
                'function v = consumer(flag)',
                's = struct(\'x\',1);',
                'v = 0;',
                'for k = 1:2',
                'try',
                transfer,
                'catch',
                'v = s.x;',
                'end',
                'end',
                'end'
            ].join('\n')
            const res = await runReachabilityCase({ consumer, usageAt: [1, 12], shapeAt: [1, 0] })
            assert.deepStrictEqual(siteTuples(res.usage.readers), [])
            assert.strictEqual(res.sampled.fields.x.consumed, 'never')
            assert.strictEqual(res.counts.fields.x.consumed, 'never')
        }
    })

    it('uses exact zero, scalar and range counts for helper exits and writes while retaining unknown ranges', async () => {
        const writeFixture = sharedFieldCase('write-one')
        for (const [header, expectedProducer] of [
            ['1:0', [1, 12, 0]],
            ['1:2', [4, 2, 0]]
        ] as const) {
            const res = await runReachabilityCase({
                consumer: writeFixture.source.replace('1:1', header),
                usageAt: writeFixture.usagePosition,
                shapeAt: writeFixture.shapePosition
            })
            assert.deepStrictEqual(siteTuples(res.usage.producers), [expectedProducer])
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[6, 6, 0]])
        }

        const throwFixture = sharedFieldCase('call-numThree')
        const emptyThrow = await runReachabilityCase({
            consumer: throwFixture.source,
            helper: throwFixture.helper?.source.replace('1:3', '1:0'),
            helperName: throwFixture.helper?.name,
            usageAt: throwFixture.usagePosition,
            shapeAt: throwFixture.shapePosition
        })
        assert.deepStrictEqual(siteTuples(emptyThrow.usage.readers), [[4, 6, 0]])
        assert.strictEqual(emptyThrow.sampled.fields.x.consumed, 'required')
    })

    it('folds supported integer conditions and skips unreachable logical operands', async () => {
        const fixture = sharedFieldCase('if-unary')
        for (const [condition, expectedProducer] of [
            ['0', [1, 12, 0]],
            ['1', [4, 2, 0]],
            ['2', [4, 2, 0]]
        ] as const) {
            const res = await runReachabilityCase({
                consumer: fixture.source.replace('~0', condition),
                usageAt: fixture.usagePosition,
                shapeAt: fixture.shapePosition
            })
            assert.deepStrictEqual(siteTuples(res.usage.producers), [expectedProducer])
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[6, 6, 0]])
        }

        const shortCircuit = sharedFieldCase('if-skip')
        const orRes = await runReachabilityCase({
            consumer: shortCircuit.source.replace('0 && s.x', '1 || s.x'),
            usageAt: shortCircuit.usagePosition,
            shapeAt: shortCircuit.shapePosition
        })
        assert.deepStrictEqual(siteTuples(orRes.usage.producers), [[4, 2, 0]])
        assert.deepStrictEqual(siteTuples(orRes.usage.readers), [[6, 6, 0]])

        const whileFixture = sharedFieldCase('while-0')
        const whileOne = await runReachabilityCase({
            consumer: whileFixture.source.replace('while 0', 'while 1'),
            usageAt: whileFixture.usagePosition,
            shapeAt: whileFixture.shapePosition
        })
        assert.deepStrictEqual(siteTuples(whileOne.usage.readers), [[4, 6, 0]])
        assert.strictEqual(whileOne.sampled.fields.x.consumed, 'required')
    })

    it('retains integer ranges as non-cell constructor values', async () => {
        const source = 'function v = consumer()\ns = struct(\'x\',1:3);\nv = s.x;\nend'
        const res = await runReachabilityCase({ consumer: source, usageAt: [1, 12], shapeAt: [1, 0] })
        assert.deepStrictEqual(res.usage.coverageCauses, [])
        assert.deepStrictEqual(siteTuples(res.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(res.usage.readers), [[2, 6, 0]])
        assert.strictEqual(res.sampled.fields.x.consumed, 'required')
    })

    it('retains unshadowed Inf and NaN as non-cell constructor values', async () => {
        for (const name of ['Inf', 'NaN'] as const) {
            const source = `function v = consumer()\ns = struct('x',${name});\nv = s.x;\nend`
            const res = await runReachabilityCase({ consumer: source, usageAt: [1, 12], shapeAt: [1, 0] })
            assert.deepStrictEqual(res.usage.coverageCauses, [])
            assert.deepStrictEqual(siteTuples(res.usage.producers), [[1, 12, 0]])
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[2, 6, 0]])
            assert.strictEqual(res.sampled.fields.x.consumed, 'required')
        }
    })

    const dynamicKeyCases: ReadonlyArray<{
        readonly id: string
        readonly source: string
        readonly readers: ReadonlyArray<readonly [number, number, number]>
        readonly xConsumed: 'required' | 'never'
        readonly yConsumed: 'required' | 'never'
        readonly yReaders: ReadonlyArray<readonly [number, number, number]>
        readonly unresolved?: number
    }> = [
        {
            id: 'keys-plain',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nv = s.(k);\nend\nend',
            readers: [[3, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'required',
            yReaders: [[3, 14, 0]]
        },
        {
            id: 'keys-repeat',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nv = s.(k);\nend\nfor k = ["x","y"]\nv = s.(k);\nend\nend',
            readers: [[3, 10, 0], [6, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'required',
            yReaders: [[3, 14, 0], [6, 14, 0]]
        },
        {
            id: 'keys-after',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nv = s.(k);\nend\nv = s.(k);\nend',
            readers: [[3, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'required',
            yReaders: [[3, 14, 0]],
            unresolved: 1
        },
        {
            id: 'keys-overwrite',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nk = "x";\nv = s.(k);\nend\ndisp(k);\nend',
            readers: [[5, 7, 0]],
            xConsumed: 'required',
            yConsumed: 'never',
            yReaders: []
        },
        {
            id: 'keys-alias',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nq = char(k);\nv = s.(q);\nend\ndisp(k);\nend',
            readers: [[3, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'required',
            yReaders: [[3, 14, 0]]
        },
        {
            id: 'keys-break',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nv = s.(k);\nbreak\nend\ndisp(k);\nend',
            readers: [[3, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'never',
            yReaders: []
        },
        {
            id: 'keys-continue',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nv = s.(k);\ncontinue\nend\ndisp(k);\nend',
            readers: [[3, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'required',
            yReaders: [[3, 14, 0]]
        },
        {
            id: 'keys-reset',
            source: 'function v = consumer(flag)\ns = struct(\'x\',1,\'y\',2);\nv = 0;\nfor k = ["x","y"]\nv = s.(k);\nend\nk = 2;\nend',
            readers: [[3, 10, 0]],
            xConsumed: 'required',
            yConsumed: 'required',
            yReaders: [[3, 14, 0]]
        }
    ]

    for (const c of dynamicKeyCases) {
        it(`scopes known dynamic keys to the loop body for ${c.id}`, async () => {
            const res = await runReachabilityCase({ consumer: c.source, usageAt: [1, 12], shapeAt: [1, 0] })
            assert.strictEqual(res.usage.unresolvedCandidateCount, c.unresolved ?? 0)
            assert.deepStrictEqual(siteTuples(res.usage.readers), c.readers)
            for (const shape of [res.sampled, res.counts]) {
                assert.strictEqual(shape.fields.x.consumed, c.xConsumed)
                assert.strictEqual(shapeSiteCount(shape.fields.x, 'readers'), c.readers.length)
                assert.strictEqual(shape.fields.y.consumed, c.yConsumed)
                assert.strictEqual(shapeSiteCount(shape.fields.y, 'readers'), c.yReaders.length)
                if (shape.siteMode === 'sampled') {
                    assert.deepStrictEqual(shape.fields.y.readers.map(site => [site.range.start.line, site.range.start.character, site.conditional ? 1 : 0]), c.yReaders)
                }
            }
        })
    }

    it('handles statement-written logical locals, lambda param shadowing of throwing helpers, helper-write loop dedupe, throwing-arm else, and non-falling-through helper blocks', async () => {
        // 1. Statement-written `false` (for-loop var, catch var, multi-assign, multi-statement line) must NOT fold to literal false
        for (const [label, consumer] of [
            [
                'for loop var',
                'function v = consumer()\ns = struct(\'x\',1);\nfor false = 1:2\nv = false && s.x;\nend\nend'
            ],
            [
                'catch var',
                'function v = consumer()\ns = struct(\'x\',1);\ntry\nfoo();\ncatch false\nv = false && s.x;\nend\nend'
            ],
            [
                'multi-assign',
                'function v = consumer()\ns = struct(\'x\',1);\n[false, a] = deal(1, 2);\nv = false && s.x;\nend'
            ],
            [
                'multi-statement line',
                'function v = consumer(flag)\ns = struct(\'x\',1); false = flag;\nv = false && s.x;\nend'
            ]
        ] as const) {
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/consumer.m', consumer)
            const usage = await ws.query(uri, Position.create(1, 12))
            assert.strictEqual(usage.readers.length, 1, label)
            assert.strictEqual(usage.readers[0].conditional, true, label)
        }

        // 2. Lambda parameter named `fail` or `false` must not invoke a throwing workspace helper in the same scope
        const lambdaShadowWs = makeWorkspace({ pathMap: { false: '/repo/private/false.m' } })
        lambdaShadowWs.addFile('/repo/private/false.m', 'function b = false()\nerror(\'stop\');\nend')
        const lambdaShadowUri = lambdaShadowWs.addFile('/repo/consumer.m', [
            'function h = consumer(flag)',
            's = struct(\'x\',1);',
            'if flag',
            '    false;',
            'end',
            'h = @(false) false && s.x;',
            'end'
        ].join('\n'))
        const lambdaShadowUsage = await lambdaShadowWs.query(lambdaShadowUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(lambdaShadowUsage.readers), [[5, 24, 1]])

        // 3. Keyed helper write inside a guaranteed-nonempty non-unrolled for-loop counts as 1 mandatory producer (not 2)
        const helperWriteWs = makeWorkspace()
        const helperWriteSrc = [
            'function v = consumer()',
            's = struct(\'x\',1);',
            'for k = ["a","b"]',
            '    s = setKey(s, \'x\', 0);',
            'end',
            'v = s.x;',
            'disp(k);',
            'end',
            'function s = setKey(s, key, val)',
            's.(key) = val;',
            'end'
        ].join('\n')
        const helperWriteUri = helperWriteWs.addFile('/repo/consumer.m', helperWriteSrc)
        const helperWriteShape = await helperWriteWs.queryShape(helperWriteUri, Position.create(5, 4))
        assert.strictEqual(shapeSiteCount(helperWriteShape.fields.x, 'producers'), 1)
        assert.strictEqual(helperWriteShape.fields.x.producers[0].conditional, false)

        // 4. `else` after a strictly-throwing `if` arm runs unconditionally on all normal paths; `return` arm keeps `else` optional
        const throwElse = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif flag\nfail();\nelse\nv = s.x;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(throwElse.usage.readers), [[5, 6, 0]])
        assert.strictEqual(throwElse.sampled.fields.x.consumed, 'required')

        const returnElse = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',1);\nif flag\nv = 1;\nreturn;\nelse\nv = s.x;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(returnElse.usage.readers), [[6, 6, 1]])
        assert.strictEqual(returnElse.sampled.fields.x.consumed, 'optional')

        // 5. Helper with `try; if true; return; end; error(...); catch; error(...); end` returns normally and does not always throw
        const returningTryHelper = [
            'function fail()',
            'try',
            '    if true',
            '        return;',
            '    end',
            '    error(\'unreachable\');',
            'catch',
            '    error(\'catch_stop\');',
            'end',
            'end'
        ].join('\n')
        const returningTryRes = await runReachabilityCase({
            consumer: 'function v = consumer()\ns = struct(\'x\',1);\nfail();\nv = s.x;\nend',
            helper: returningTryHelper,
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(returningTryRes.usage.readers), [[3, 6, 0]])
        assert.strictEqual(returningTryRes.sampled.fields.x.consumed, 'required')
    })

    it('binds scalar struct for-loop values once and discards prior bindings on zero-visit exits', async () => {
        // prebound: loop visits s once, replacing prior item = t
        const prebound = await runReachabilityCase({
            consumer: [
                'function v = consumer(flag)',
                's = struct(\'x\',7);',
                't = struct(\'x\',8);',
                'v = 0;',
                'item = t;',
                'for item = s',
                'v = 2;',
                'end',
                'v = item.x;',
                'end'
            ].join('\n'),
            usageAt: [8, 9],
            additionalUsageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(prebound.usage.coverageCauses, [])
        assert.deepStrictEqual(siteTuples(prebound.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(prebound.usage.readers), [[8, 9, 0]])
        assert.deepStrictEqual(siteTuples(prebound.additionalUsage!.readers), [[8, 9, 0]])
        assert.strictEqual(prebound.sampled.fields.x.consumed, 'required')
        assert.strictEqual(prebound.counts.fields.x.consumed, 'required')
        assert.strictEqual(shapeSiteCount(prebound.counts.fields.x, 'readers'), 1)

        // unknown-input: prior item = t cannot supply reads or existence checks
        for (const [tail, isCheck] of [
            ['v = item.x;', false],
            ['v = isfield(item,\'x\');', true]
        ] as const) {
            const unknownRes = await runReachabilityCase({
                consumer: [
                    'function v = consumer(flag)',
                    's = struct(\'x\',7);',
                    't = struct(\'x\',8);',
                    'v = 0;',
                    'item = t;',
                    'for item = flag',
                    'v = 2;',
                    'end',
                    tail,
                    'end'
                ].join('\n'),
                usageAt: [8, isCheck ? 18 : 9],
                shapeAt: [2, 0]
            })
            assert.strictEqual(unknownRes.usage.unresolvedCandidateCount, 1)
            assert.deepStrictEqual(siteTuples(unknownRes.usage.producers), [])
            assert.strictEqual(unknownRes.sampled.fields.x.consumed, 'never')
            assert.strictEqual(unknownRes.counts.fields.x.consumed, 'never')
            assert.strictEqual(shapeSiteCount(unknownRes.counts.fields.x, 'readers'), 0)
            assert.strictEqual(shapeSiteCount(unknownRes.counts.fields.x, 'existenceChecks'), 0)
        }

        // maybe-empty: branch mixing struct and [] leaves empty numeric on skipped exit and scalar struct on visited exit
        const maybeEmpty = await runReachabilityCase({
            consumer: [
                'function v = consumer(flag)',
                's = struct(\'x\',7);',
                't = struct(\'x\',8);',
                'v = 0;',
                'item = t;',
                'if flag',
                'a = s;',
                'else',
                'a = [];',
                'end',
                'for item = a',
                'v = 2;',
                'end',
                'v = isfield(item,\'x\');',
                'end'
            ].join('\n'),
            usageAt: [13, 18],
            shapeAt: [1, 0]
        })
        assert.strictEqual(maybeEmpty.usage.unresolvedCandidateCount, 0)
        assert.deepStrictEqual(siteTuples(maybeEmpty.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(maybeEmpty.usage.existenceChecks), [[13, 18, 0]])
        for (const shape of [maybeEmpty.sampled, maybeEmpty.counts]) {
            assert.strictEqual(shape.unresolvedCandidateCount, 0)
            assert.strictEqual(shape.fields.x.consumed, 'never')
            assert.strictEqual(shapeSiteCount(shape.fields.x, 'readers'), 0)
            assert.strictEqual(shapeSiteCount(shape.fields.x, 'existenceChecks'), 1)
        }
        const preboundT = await runReachabilityCase({
            consumer: [
                'function v = consumer(flag)',
                's = struct(\'x\',7);',
                't = struct(\'x\',8);',
                'v = 0;',
                'item = t;',
                'if flag',
                'a = s;',
                'else',
                'a = [];',
                'end',
                'for item = a',
                'v = 2;',
                'end',
                'v = isfield(item,\'x\');',
                'end'
            ].join('\n'),
            usageAt: [13, 18],
            shapeAt: [2, 0]
        })
        assert.strictEqual(shapeSiteCount(preboundT.counts.fields.x, 'existenceChecks'), 0)

        // C1 edge cases: copy propagation of [], nested join of s|[]|t, invalidation by clear and numeric overwrite
        const copyEmpty = await runReachabilityCase({
            consumer: [
                'function v = consumer(flag)',
                's = struct(\'x\',7);',
                'e = [];',
                'if flag',
                'a = s;',
                'else',
                'a = e;',
                'end',
                'b = a;',
                'for item = b',
                'v = item.x;',
                'end',
                'end'
            ].join('\n'),
            usageAt: [10, 9],
            shapeAt: [1, 0]
        })
        assert.strictEqual(copyEmpty.usage.unresolvedCandidateCount, 0)
        assert.deepStrictEqual(siteTuples(copyEmpty.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(copyEmpty.usage.readers), [[10, 9, 1]])
        assert.strictEqual(copyEmpty.counts.fields.x.consumed, 'optional')

        const nestedEmptyJoin = await runReachabilityCase({
            consumer: [
                'function v = consumer(f1, f2)',
                's = struct(\'x\',7);',
                't = struct(\'x\',8);',
                'if f1',
                'a = s;',
                'else',
                'a = [];',
                'end',
                'if f2',
                'b = a;',
                'else',
                'b = t;',
                'end',
                'for item = b',
                'v = item.x;',
                'end',
                'end'
            ].join('\n'),
            usageAt: [14, 9],
            shapeAt: [1, 0]
        })
        assert.strictEqual(nestedEmptyJoin.usage.unresolvedCandidateCount, 0)
        assert.deepStrictEqual(siteTuples(nestedEmptyJoin.usage.producers), [[1, 12, 0], [2, 12, 0]])
        assert.deepStrictEqual(siteTuples(nestedEmptyJoin.usage.readers), [[14, 9, 1]])
        assert.strictEqual(nestedEmptyJoin.counts.fields.x.consumed, 'optional')

        for (const altAssign of ['a = 2;', 'clear a;']) {
            const invalidated = await runReachabilityCase({
                consumer: [
                    'function v = consumer(f1, f2)',
                    's = struct(\'x\',7);',
                    'if f1',
                    'a = s;',
                    'else',
                    'a = [];',
                    'end',
                    'if f2',
                    altAssign,
                    'end',
                    'for item = a',
                    'v = item.x;',
                    'end',
                    'end'
                ].join('\n'),
                usageAt: [11, 9],
                shapeAt: [1, 0]
            })
            assert.strictEqual(invalidated.usage.unresolvedCandidateCount, 1, altAssign)
            assert.deepStrictEqual(siteTuples(invalidated.usage.producers), [], altAssign)
        }

        // D1: unmodeled composite loop elements propagate partial consumption only when a read/check reaches the source path
        for (const header of ['[s t]', '[s]']) {
            const res = await runReachabilityCase({
                consumer: `function v = consumer(flag)\ns = struct('x',7);\nt = struct('x',8);\nv = 0;\nfor item = ${header}\nv = item.x;\nend\nend`,
                usageAt: [5, 9],
                shapeAt: [1, 0]
            })
            assert.strictEqual(res.sampled.unresolvedCandidateCount, 1, header)
            assert.strictEqual(res.counts.unresolvedCandidateCount, 1, header)
            assert.ok(res.counts.coverageCauses.some(cause => cause.kind === 'unresolved_candidates' && cause.affects.length === 1 && cause.affects[0] === 'consumed'), header)
            assert.strictEqual(res.counts.fields.x.status, 'partial', header)
        }
        const compositeViaVar = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\narr = [s t];\nfor item = arr\nv = item.x;\nend\nend',
            usageAt: [5, 9],
            shapeAt: [1, 0]
        })
        assert.strictEqual(compositeViaVar.counts.unresolvedCandidateCount, 1)
        assert.strictEqual(compositeViaVar.counts.fields.x.status, 'partial')

        for (const [label, body, shapeAt] of [
            ['empty-body', '', [1, 0] as const],
            ['overwritten-item', 'item = t;\nv = item.x;\n', [1, 0] as const],
            ['unrelated-struct', 'v = u.x;\n', [1, 0] as const],
            ['unrelated-field', 'v = item.y;\n', [1, 0] as const]
        ]) {
            const clean = await runReachabilityCase({
                consumer: `function v = consumer(flag)\ns = struct('x',7);\nt = struct('x',8);\nu = struct('x',9);\nfor item = [s t]\n${body}end\nend`,
                usageAt: [1, 12],
                shapeAt
            })
            assert.strictEqual(clean.counts.fields.x.status, 'complete', label)
            if (label !== 'unrelated-field') {
                assert.strictEqual(clean.counts.unresolvedCandidateCount, 0, label)
            }
        }
        const overwrittenBeforeLoop = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\na = s;\na.x = 3;\nfor item = [a t]\nv = item.x;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.strictEqual(overwrittenBeforeLoop.counts.unresolvedCandidateCount, 0)
        assert.strictEqual(overwrittenBeforeLoop.counts.fields.x.status, 'complete')
        const unrelatedParamLoop = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nfor item = flag\nv = item.x;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.strictEqual(unrelatedParamLoop.counts.unresolvedCandidateCount, 0)
        assert.strictEqual(unrelatedParamLoop.counts.fields.x.status, 'complete')

        // Audit regressions: nested-mutated empty local, write wrapping absent branch, fieldnames/indexed/orderfields/wrapped unmodeled loop elements
        const nestedSrc = [
            'function v = consumer()',
            's = struct(\'x\',7);',
            'a = [];',
            'mutate();',
            'for item = a',
            'v = item.x;',
            'end',
            'function mutate()',
            'a = s;',
            'end',
            'end'
        ].join('\n')
        const nestedCodeInfo = makeCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    makeRawFunction('consumer', [0, 13, 0, 21], [0, 0, 10, 3], {
                        outputArgs: ['v'],
                        variableDefinitions: [
                            { name: 's', range: [1, 0, 1, 1], components: [{ name: 's', range: [1, 0, 1, 1] }] },
                            { name: 'a', range: [2, 0, 2, 1], components: [{ name: 'a', range: [2, 0, 2, 1] }] },
                            { name: 'item', range: [4, 4, 4, 8], components: [{ name: 'item', range: [4, 4, 4, 8] }] },
                            { name: 'v', range: [5, 0, 5, 1], components: [{ name: 'v', range: [5, 0, 5, 1] }] }
                        ],
                        nestedScopes: [
                            makeRawFunction('mutate', [7, 9, 7, 15], [7, 0, 9, 3], {
                                variableDefinitions: [
                                    { name: 'a', range: [8, 0, 8, 1], components: [{ name: 'a', range: [8, 0, 8, 1] }] }
                                ]
                            })
                        ]
                    })
                ]
            }
        })
        const wsNested = makeWorkspace()
        const uNested = wsNested.addFile('/repo/nestedConsumer.m', nestedSrc, '', nestedCodeInfo)
        const nestedUsage = await wsNested.query(uNested, Position.create(5, 9))
        assert.strictEqual(nestedUsage.unresolvedCandidateCount, 1)

        const writeOverAbsentJoin = await runReachabilityCase({
            consumer: [
                'function v = consumer(f1, f2)',
                's = struct(\'x\',7);',
                'if f1',
                'a = s;',
                'else',
                'a = 2;',
                'end',
                'if f2',
                'a.y = 2;',
                'else',
                'a = [];',
                'end',
                'for item = a',
                'v = item.x;',
                'end',
                'end'
            ].join('\n'),
            usageAt: [13, 9],
            shapeAt: [1, 0]
        })
        assert.strictEqual(writeOverAbsentJoin.usage.unresolvedCandidateCount, 1)
        assert.deepStrictEqual(siteTuples(writeOverAbsentJoin.usage.producers), [])

        for (const [label, body, expectedFieldStatus] of [
            ['fieldnames', 'fn = fieldnames(item);\n', 'complete'],
            ['indexed', 'v = item(1).x;\n', 'partial'],
            ['orderfields', 'o = orderfields(item);\nv = o.x;\n', 'partial']
        ] as const) {
            const res = await runReachabilityCase({
                consumer: `function v = consumer(flag)\ns = struct('x',7);\nt = struct('x',8);\nv = 0;\nfor item = [s t]\n${body}end\nend`,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.strictEqual(res.counts.unresolvedCandidateCount, 1, label)
            assert.strictEqual(res.counts.fields.x.status, expectedFieldStatus, label)
            assert.ok(res.counts.coverageCauses.some(cause => cause.kind === 'unresolved_candidates' && cause.affects.length === 1 && cause.affects[0] === 'consumed'), label)
        }

        // Dotted unmodeled loop element bases preserve prefix scoping and downgrade `sub`/`sub.x`
        for (const [label, body, expectedSubXStatus] of [
            ['dotted-isfield', 'v = isfield(item.sub,\'x\');\n', 'partial'],
            ['dotted-getfield', 'v = getfield(item.sub,\'x\');\n', 'partial'],
            ['dotted-fieldnames', 'fn = fieldnames(item.sub);\n', 'complete'],
            ['dotted-dynamic', 'v = item.sub.(k);\n', 'complete'],
            ['dotted-indexed', 'v = item.sub(1).x;\n', 'partial'],
            ['dotted-orderfields', 'v = orderfields(item.sub).x;\n', 'partial']
        ] as const) {
            const res = await runReachabilityCase({
                consumer: `function v = consumer(k)\ns = struct('sub',struct('x',7),'other',1);\nt = struct('sub',struct('x',8),'other',2);\nv = 0;\nfor item = [s t]\n${body}end\nend`,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.ok(res.counts.unresolvedCandidateCount >= 1, label)
            assert.strictEqual(res.counts.fields.sub.status, 'partial', label)
            assert.strictEqual(res.counts.fields.sub.children.x.status, expectedSubXStatus, label)
            assert.strictEqual(res.counts.fields.other.status, 'complete', label)
            assert.ok(res.counts.coverageCauses.some(cause => cause.kind === 'unresolved_candidates' && cause.affects.length === 1 && cause.affects[0] === 'consumed'), label)
        }

        const wrappedComposite = await runReachabilityCase({
            consumer: [
                'function v = consumer()',
                's = struct(\'x\',7);',
                't = struct(\'x\',8);',
                'arr = wrap([s t]);',
                'for item = arr',
                'v = item.x;',
                'end',
                'end',
                'function out = wrap(x)',
                'out = x;',
                'end'
            ].join('\n'),
            usageAt: [5, 9],
            shapeAt: [1, 0]
        })
        assert.strictEqual(wrappedComposite.counts.unresolvedCandidateCount, 1)
        assert.strictEqual(wrappedComposite.counts.fields.x.status, 'partial')

        // scalar-double, self, scalar-break, scalar-continue, scalar-copy, rebind, scalar-receiver, scalar-multi, literal-after
        const scalarDouble = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nfor item = s\nv = item.x;\nend\nv = v + item.x;\nend',
            usageAt: [7, 13],
            additionalUsageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(scalarDouble.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(scalarDouble.usage.readers), [[5, 9, 0], [7, 13, 0]])
        assert.deepStrictEqual(siteTuples(scalarDouble.additionalUsage!.readers), [[5, 9, 0], [7, 13, 0]])
        assert.strictEqual(shapeSiteCount(scalarDouble.counts.fields.x, 'readers'), 2)

        const selfLoop = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nfor s = s\nv = s.x;\nend\nend',
            usageAt: [5, 6],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(selfLoop.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(selfLoop.usage.readers), [[5, 6, 0]])
        assert.strictEqual(selfLoop.sampled.fields.x.consumed, 'required')

        for (const jump of ['break', 'continue'] as const) {
            const jumpRes = await runReachabilityCase({
                consumer: `function v = consumer(flag)\ns = struct('x',7);\nt = struct('x',8);\nv = 0;\nfor item = s\n${jump}\nend\nv = item.x;\nend`,
                usageAt: [7, 9],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(jumpRes.usage.coverageCauses, [])
            assert.deepStrictEqual(siteTuples(jumpRes.usage.producers), [[1, 12, 0]])
            assert.deepStrictEqual(siteTuples(jumpRes.usage.readers), [[7, 9, 0]])
        }

        const copyRes = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\na = s;\nfor item = a\nv = item.x;\nend\nend',
            usageAt: [6, 9],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(copyRes.usage.producers), [[1, 12, 0]])
        assert.deepStrictEqual(siteTuples(copyRes.usage.readers), [[6, 9, 0]])

        const rebindRes = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nfor item = s\nitem = t;\nend\nv = item.x;\nend',
            usageAt: [7, 9],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(rebindRes.usage.producers), [[2, 12, 0]])
        assert.strictEqual(rebindRes.sampled.fields.x.consumed, 'never')

        const receiverRes = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nfor item = s\nitem.x = 9;\nend\nv = s.x;\nend',
            usageAt: [7, 6],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(receiverRes.usage.producers), [[1, 12, 0]])

        const multiRes = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nfor item = struct(\'x\',{1,2})\nv = item.x;\nend\nend',
            usageAt: [5, 9],
            shapeAt: [1, 0]
        })
        assert.strictEqual(multiRes.usage.unresolvedCandidateCount, 1)
        assert.deepStrictEqual(siteTuples(multiRes.usage.producers), [])

        const literalAfter = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nfor item = struct(\'x\',9)\nv = 2;\nend\nv = item.x;\nend',
            usageAt: [7, 9],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(literalAfter.usage.coverageCauses, [])
        assert.deepStrictEqual(siteTuples(literalAfter.usage.producers), [[4, 19, 0]])

        // Throwing header and header field read execute once.
        const throwingHeader = await runReachabilityCase({
            consumer: 'function v = consumer()\ns = struct(\'x\',7);\nfor item = struct(\'x\',fail())\nv = 1;\nend\nv = s.x;\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(throwingHeader.usage.readers), [])
        assert.strictEqual(throwingHeader.sampled.fields.x.consumed, 'never')

        const headerRead = await runReachabilityCase({
            consumer: 'function v = consumer()\ns = struct(\'x\',7);\nfor item = struct(\'x\',s.x)\nv = 1;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(headerRead.usage.readers), [[2, 24, 0]])
        assert.strictEqual(shapeSiteCount(headerRead.counts.fields.x, 'readers'), 1)

        // Scalar struct loop after the 256-step scope unroll budget is exhausted still binds item once.
        const budgetWs = makeWorkspace()
        const budgetLines = ['function v = consumer()', 's = struct(\'x\',7);']
        for (let i = 0; i < 2; i++) {
            budgetLines.push('for k = 1:200', 'v = 1;', 'end')
        }
        budgetLines.push('for item = s', 'v = item.x;', 'end', 'end')
        const budgetUri = budgetWs.addFile('/repo/consumer.m', budgetLines.join('\n'))
        const budgetUsage = await budgetWs.query(budgetUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(budgetUsage.readers), [[9, 9, 0]])
    })

    it('proves always-throwing scalar struct for-loop helpers independently of file order', async () => {
        const consumer = 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ncheck();\nv = s.x;\nend'
        const alwaysThrowHelpers = [
            'function check()\nfor item = struct(\'x\',9)\nerror(\'stop\');\nend\nend',
            'function check()\na = struct(\'x\',9);\nfor item = a\nerror(\'stop\');\nend\nend',
            'function check()\na = struct(\'x\',9);\nb = a;\nfor item = b\nerror(\'stop\');\nend\nend'
        ]
        for (const helper of alwaysThrowHelpers) {
            for (const reverseFileOrder of [false, true]) {
                const res = await runReachabilityCase({
                    consumer,
                    helper,
                    helperName: 'check',
                    usageAt: [1, 12],
                    shapeAt: [1, 0],
                    reverseFileOrder
                })
                assert.deepStrictEqual(res.usage.coverageCauses, [])
                assert.deepStrictEqual(siteTuples(res.usage.readers), [])
                assert.strictEqual(res.sampled.fields.x.consumed, 'never')
                assert.strictEqual(res.counts.fields.x.consumed, 'never')
                assert.strictEqual(shapeSiteCount(res.counts.fields.x, 'readers'), 0)

                const directWs = makeWorkspace({ pathMap: { check: '/repo/private/check.m' } })
                const directConsumerUri = directWs.addFile('/repo/consumer.m', consumer)
                directWs.addFile('/repo/private/check.m', helper)
                const directRead = await directWs.tryQuery(directConsumerUri, Position.create(5, 6))
                assert.strictEqual(directRead.outcome, 'unsupported')
            }
        }

        // Controls that must keep the caller read reachable: empty reassignment, early return, conditional break, shadowed struct
        const returningHelpers = [
            'function check()\na = struct(\'x\',9);\na = [];\nfor item = a\nerror(\'stop\');\nend\nend',
            'function check(flag)\na = struct(\'x\',9);\nfor item = a\nif flag\nreturn;\nend\nerror(\'stop\');\nend\nend',
            'function check(flag)\na = struct(\'x\',9);\nfor item = a\nif flag\nbreak;\nend\nerror(\'stop\');\nend\nend'
        ]
        for (const helper of returningHelpers) {
            const res = await runReachabilityCase({
                consumer,
                helper,
                helperName: 'check',
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[5, 6, 0]])
            assert.strictEqual(res.sampled.fields.x.consumed, 'required')
        }

        // Shadowed struct constructor returning normally must follow the override body, not the builtin proof.
        const shadowWs = makeWorkspace({
            pathMap: {
                check: '/repo/private/check.m',
                struct: '/repo/private/struct.m'
            }
        })
        const shadowConsumer = 'function v = consumer()\ns.x = 7;\ncheck();\nv = s.x;\nend'
        const shadowConsumerUri = shadowWs.addFile('/repo/consumer.m', shadowConsumer)
        shadowWs.addFile('/repo/private/check.m', 'function check()\na = struct(\'x\',9);\nfor item = a\nerror(\'stop\');\nend\nend')
        shadowWs.addFile('/repo/private/struct.m', 'function out = struct(k, v)\nout = [];\nend')
        const shadowUsage = await shadowWs.query(shadowConsumerUri, Position.create(1, 2))
        assert.deepStrictEqual(siteTuples(shadowUsage.readers), [[3, 6, 0]])
    })

    it('tracks definite assignment separately from struct versions for handler reachability', async () => {
        const expectedHandlerRead = [
            {
                name: 'maybe-local',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nif flag\na = 1;\nend\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [10, 6] as const
            },
            {
                name: 'clear-local',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\na = 5;\nclear a\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [9, 6] as const
            },
            {
                name: 'maybe-local2',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nif flag\na = t;\nend\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [10, 6] as const
            },
            {
                name: 'false-local',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nif false\na = 1;\nend\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [10, 6] as const
            }
        ]
        for (const c of expectedHandlerRead) {
            const res = await runReachabilityCase({
                consumer: c.source,
                usageAt: [1, 12],
                additionalUsageAt: c.readAt,
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(res.usage.coverageCauses, [], c.name)
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[c.readAt[0], c.readAt[1], 1]], c.name)
            assert.deepStrictEqual(siteTuples(res.additionalUsage!.producers), [[1, 12, 0]], c.name)
            assert.strictEqual(res.sampled.fields.x.consumed, 'optional', c.name)
            assert.strictEqual(res.counts.fields.x.consumed, 'optional', c.name)
        }

        const unreachableHandlers = [
            {
                name: 'maybe-src',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nif flag\na = 1;\nelse\na = t;\nend\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [12, 6] as const
            },
            {
                name: 'local',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\na = 1;\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [8, 6] as const
            },
            {
                name: 'maybe-two',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nif flag\na = 1;\nelse\na = 2;\nend\ntry\nv = a;\ncatch\nv = s.x;\nend\nend',
                readAt: [12, 6] as const
            },
            {
                name: 'argument',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nv = flag;\ncatch\nv = s.x;\nend\nend',
                readAt: [7, 6] as const
            }
        ]
        for (const c of unreachableHandlers) {
            const res = await runReachabilityCase({
                consumer: c.source,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(res.usage.coverageCauses, [], c.name)
            assert.deepStrictEqual(siteTuples(res.usage.readers), [], c.name)
            assert.strictEqual(res.sampled.fields.x.consumed, 'never', c.name)
            assert.strictEqual(res.counts.fields.x.consumed, 'never', c.name)
            const directWs = makeWorkspace()
            const directUri = directWs.addFile('/repo/consumer.m', c.source)
            assert.strictEqual((await directWs.tryQuery(directUri, Position.create(c.readAt[0], c.readAt[1]))).outcome, 'unsupported', c.name)
        }

        // Possible unassigned local read must not be promoted to a mandatory throw in direct or helper form.
        const tryMustLocal = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\nif false\na = 1;\nend\ntry\nv = a;\nv = s.x;\ncatch\nv = 2;\nend\nend',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(tryMustLocal.usage.readers), [[9, 6, 1]])
        assert.strictEqual(tryMustLocal.sampled.fields.x.consumed, 'optional')

        const tryHelperLocal = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ncheck();\nv = s.x;\nend',
            helper: 'function check()\nif false\na = 1;\nend\ntry\nv = a;\ncatch\nerror(\'stop\');\nend\nend',
            helperName: 'check',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(tryHelperLocal.usage.readers), [[5, 6, 0]])
        assert.strictEqual(tryHelperLocal.sampled.fields.x.consumed, 'required')
    })

    it('joins only recorded exceptional states when entering catch handlers', async () => {
        const singleProducerCases = [
            {
                name: 'direct',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ns = t;\nerror(\'stop\');\ncatch\nv = s.x;\nend\nend',
                readAt: [8, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'after-call',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nassert(flag);\ns = t;\ncatch\nv = s.x;\nend\nend',
                readAt: [8, 6] as const,
                producer: [1, 12, 0] as const,
                origConsumed: 'optional' as const
            },
            {
                name: 'if-throw',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nif true\ns = t;\nerror(\'stop\');\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [10, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'loop-throw',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nfor k = 1:2\ns = t;\nerror(\'stop\');\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [10, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'nested',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ntry\ns = t;\nerror(\'stop\');\ncatch\nerror(\'outer\');\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [12, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'catch-reuse',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ns = t;\nerror(\'stop\');\ncatch s\nv = t.x;\nend\nend',
                readAt: [8, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'early-break',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nfor k = 1:2\nif flag\ns = t;\nbreak\nend\nerror(\'stop\');\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [13, 6] as const,
                producer: [1, 12, 0] as const,
                origConsumed: 'optional' as const
            },
            {
                name: 'assert-false',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ns = t;\nassert(false);\ncatch\nv = s.x;\nend\nend',
                readAt: [8, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'catch-real',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ns = t;\nif flag\nerror(\'boom\');\nend\ns = struct(\'x\',9);\ncatch\nv = s.x;\nend\nend',
                readAt: [11, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'alias-throw',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ns = t;\nif flag\nerror(\'stop\');\nend\ns = t;\ncatch\nv = s.x;\nend\nend',
                readAt: [11, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'not-flag',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\na = 1;\nif flag\ns = t;\nerror(\'stop\');\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [11, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'elseif-cond-throw',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nif flag\ns = t;\nelseif assert(flag)\nv = 1;\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [11, 6] as const,
                producer: [1, 12, 0] as const,
                origConsumed: 'optional' as const
            },
            {
                name: 'inner-catch-rethrow-after-assign',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ntry\nerror(\'inner\');\ncatch\ns = t;\nerror(\'outer\');\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [12, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            },
            {
                name: 'while-retest-throw',
                source: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nk = true;\nwhile k\ns = t;\nk = false;\nassert(false);\nend\ncatch\nv = s.x;\nend\nend',
                readAt: [12, 6] as const,
                producer: [2, 12, 0] as const,
                origConsumed: 'never' as const
            }
        ]
        for (const c of singleProducerCases) {
            const res = await runReachabilityCase({
                consumer: c.source,
                usageAt: c.readAt,
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(res.usage.coverageCauses, [], c.name)
            assert.strictEqual(res.usage.unresolvedCandidateCount, 0, c.name)
            assert.deepStrictEqual(siteTuples(res.usage.producers), [c.producer], c.name)
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[c.readAt[0], c.readAt[1], 1]], c.name)
            assert.deepStrictEqual(res.sampled.coverageCauses, [], c.name)
            assert.strictEqual(res.sampled.fields.x.consumed, c.origConsumed, c.name)
            assert.strictEqual(res.counts.fields.x.consumed, c.origConsumed, c.name)
        }

        // Helper throw after assignment sees only the post-assignment state.
        const helperCase = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\ns = t;\ncheck();\ncatch\nv = s.x;\nend\nend',
            helper: 'function check()\nerror(\'stop\');\nend',
            helperName: 'check',
            usageAt: [8, 6],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(helperCase.usage.coverageCauses, [])
        assert.deepStrictEqual(siteTuples(helperCase.usage.producers), [[2, 12, 0]])
        assert.strictEqual(helperCase.sampled.fields.x.consumed, 'never')

        // Two distinct feasible throw points preserve ambiguity and both producers.
        const both = await runReachabilityCase({
            consumer: 'function v = consumer(flag)\ns = struct(\'x\',7);\nt = struct(\'x\',8);\nv = 0;\ntry\nassert(flag);\ns = t;\nerror(\'stop\');\ncatch\nv = s.x;\nend\nend',
            usageAt: [9, 6],
            shapeAt: [1, 0]
        })
        assert.strictEqual(both.usage.unresolvedCandidateCount, 3)
        assert.strictEqual(both.sampled.unresolvedCandidateCount, 1)
        assert.deepStrictEqual(siteTuples(both.usage.producers), [[1, 12, 0], [2, 12, 0]])
        assert.ok(both.usage.unresolvedCandidates.some(candidate => candidate.kind === 'try_catch_ambiguous'))
        assert.strictEqual(both.sampled.fields.x.consumed, 'optional')

        // A failing while-header retest after a body reassignment captures the reassigned state.
        const retestWs = makeWorkspace()
        const retestSrc = [
            'function v = consumer(flag)',
            's = struct(\'x\',7);',
            't = struct(\'x\',8);',
            'v = 0;',
            'try',
            'while assert(flag)',
            's = t;',
            'end',
            'catch',
            'v = s.x;',
            'end',
            'end'
        ].join('\n')
        const retestUri = retestWs.addFile('/repo/consumer.m', retestSrc)
        const retestUsage = await retestWs.query(retestUri, Position.create(9, 6))
        assert.deepStrictEqual(siteTuples(retestUsage.producers), [[1, 12, 0], [2, 12, 0]])
        assert.ok(retestUsage.unresolvedCandidates.some(candidate => candidate.kind === 'try_catch_ambiguous'))
    })

    it('covers post-review edge cases for loop assignment, summary invalidation, condition unary negation, script evalin, and invalid helper keys', async () => {
        // Non-scalar and unknown-count serial for loops keep the loop variable definitely assigned inside and after the loop.
        for (const [label, header] of [['range', '1:2'], ['unknown', 'flag']] as const) {
            const loopVarAssigned = await runReachabilityCase({
                consumer: `function v = consumer(flag)\ns = struct('x',7);\nfor k = ${header}\ntry\nv = k;\ncatch\nv = s.x;\nend\nend\ntry\nv = k;\ncatch\nv = s.x;\nend\nend`,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(siteTuples(loopVarAssigned.usage.readers), [], label)
            assert.strictEqual(loopVarAssigned.sampled.fields.x.consumed, 'never', label)
        }

        // A clear on the loop variable inside the loop body keeps the variable possibly unassigned in throw summaries.
        const consumer = 'function v = consumer(flag)\ns = struct(\'x\',7);\ncheck();\nv = s.x;\nend'
        const clearedLoopHelper = await runReachabilityCase({
            consumer,
            helper: 'function check()\nfor k = 1:2\nclear k\nend\ntry\nv = k;\nerror(\'stop\');\ncatch\nreturn;\nend\nend',
            helperName: 'check',
            usageAt: [1, 12],
            shapeAt: [1, 0]
        })
        assert.deepStrictEqual(siteTuples(clearedLoopHelper.usage.readers), [[3, 6, 0]])
        assert.strictEqual(clearedLoopHelper.sampled.fields.x.consumed, 'required')

        // evalc, run, and invalid field names in struct(...) prevent proving a single scalar struct iteration in throw summaries.
        for (const [label, helper] of [
            ['evalc', 'function check()\na = struct(\'x\',9);\nevalc(\'a = []\');\nfor item = a\nerror(\'stop\');\nend\nend'],
            ['run', 'function check()\na = struct(\'x\',9);\nrun(\'other.m\');\nfor item = a\nerror(\'stop\');\nend\nend'],
            ['invalid-key', 'function check()\na = struct(\'1bad\',9);\nfor item = a\nerror(\'stop\');\nend\nend']
        ] as const) {
            const res = await runReachabilityCase({
                consumer,
                helper,
                helperName: 'check',
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[3, 6, 0]], label)
            assert.strictEqual(res.sampled.fields.x.consumed, 'required', label)
        }

        // Non-literal unary negation in branch/loop/short-circuit conditions records a possible throw into catch.
        for (const [label, guard, readLine] of [
            ['if-unary', 'if ~s\ns = t;\nend', 9],
            ['and-unary', 'if flag && ~s\ns = t;\nend', 9],
            ['while-unary', 'while ~s\ns = t;\nbreak\nend', 10]
        ] as const) {
            const res = await runReachabilityCase({
                consumer: `function v = consumer(flag)\ns = struct('x',7);\nt = struct('x',8);\nv = 0;\ntry\n${guard}\ncatch\nv = s.x;\nend\nend`,
                usageAt: [1, 12],
                shapeAt: [1, 0]
            })
            assert.deepStrictEqual(siteTuples(res.usage.readers), [[readLine, 6, 1]], label)
            assert.strictEqual(res.sampled.fields.x.consumed, 'optional', label)
        }

        // Script evalin('base', ...) clears definite assignment for script variables.
        const scriptWs = makeWorkspace()
        const scriptSrc = [
            's = struct(\'x\',7);',
            'a = 1;',
            'evalin(\'base\',\'clear a\');',
            'try',
            'v = a;',
            'catch',
            'v = s.x;',
            'end'
        ].join('\n')
        const scriptUri = scriptWs.addFile('/repo/run_script.m', scriptSrc)
        const scriptRead = await scriptWs.tryQuery(scriptUri, Position.create(6, 6))
        assert.strictEqual(scriptRead.outcome, 'analyzed')
        assert.deepStrictEqual(siteTuples(scriptRead.readers), [[6, 6, 1]])

        // Dynamic field write with an invalid substituted key records a possible throw before returning.
        const badKeyWs = makeWorkspace()
        const badKeySrc = [
            'function v = consumer()',
            's = struct(\'x\',7);',
            'try',
            's = writeKey(s, \'1bad\', 9);',
            'catch',
            'v = s.x;',
            'end',
            'end',
            'function s = writeKey(s, k, val)',
            's.(k) = val;',
            'end'
        ].join('\n')
        const badKeyUri = badKeyWs.addFile('/repo/consumer.m', badKeySrc)
        const badKeyUsage = await badKeyWs.query(badKeyUri, Position.create(1, 12))
        assert.deepStrictEqual(siteTuples(badKeyUsage.readers), [[5, 6, 1]])
    })

    it('preserves short-circuit guaranteed throws and caller-mutating helpers in throw summaries and catch states', async () => {
        // FieldCallAnalysis.expressionMayThrow must treat guaranteed throws inside reachable short-circuit arms as throwing.
        for (const [label, shortCircuitExpr, shouldThrow] of [
            ['and-error', "flag && error('stop')", false],
            ['or-error', "flag || error('stop')", false],
            ['and-helper', 'flag && failAlways()', false],
            ['false-and-error-control', "false && error('stop')", true]
        ] as const) {
            const ws = makeWorkspace()
            const src = [
                'function v = consumer(flag)',
                "s = struct('x',7);",
                'check(flag);',
                'v = s.x;',
                'end',
                'function check(flag)',
                'try',
                `v = ${shortCircuitExpr};`,
                'catch',
                'return',
                'end',
                "error('stop');",
                'end',
                'function failAlways()',
                "error('stop');",
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', src)
            const usage = await ws.query(uri, Position.create(1, 12))
            assert.deepStrictEqual(
                siteTuples(usage.readers),
                shouldThrow ? [] : [[3, 6, 0]],
                label
            )
        }

        // evalLogicalExpr must record the active environment when catching mandatoryThrow in a short-circuit expression.
        {
            const ws = makeWorkspace()
            const src = [
                'function v = consumer(flag)',
                "s = struct('x',7);",
                "t = struct('x',8);",
                'v = 0;',
                'try',
                's = t;',
                "v = flag && error('stop');",
                'catch',
                'v = s.x;',
                'end',
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', src)
            const tUsage = await ws.query(uri, Position.create(2, 12))
            const sUsage = await ws.query(uri, Position.create(1, 12))
            assert.deepStrictEqual(tUsage.coverageCauses, [])
            assert.deepStrictEqual(siteTuples(tUsage.readers), [[8, 6, 1]])
            assert.deepStrictEqual(siteTuples(sUsage.readers), [])
        }
        {
            const ws = makeWorkspace()
            const src = [
                'function v = consumer(flag)',
                "s = struct('x',7);",
                "t = struct('x',8);",
                'v = 0;',
                'try',
                "v = flag && error('stop');",
                's = t;',
                "error('stop');",
                'catch',
                'v = s.x;',
                'end',
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', src)
            const sUsage = await ws.query(uri, Position.create(1, 12))
            assert.ok(sUsage.coverageCauses.some(cause => cause.kind === 'unresolved_candidates' && cause.affects.includes('reader')))
            assert.deepStrictEqual(siteTuples(sUsage.readers), [[9, 6, 1]])
            assert.ok(sUsage.unresolvedCandidates.some(candidate => candidate.kind === 'try_catch_ambiguous'))
        }
        {
            const ws = makeWorkspace()
            const src = [
                'function v = consumer()',
                "s = struct('x',7);",
                "t = struct('x',8);",
                'v = 0;',
                'try',
                "v = false && error('stop');",
                's = t;',
                "error('stop');",
                'catch',
                'v = s.x;',
                'end',
                'end'
            ].join('\n')
            const uri = ws.addFile('/repo/consumer.m', src)
            const sUsage = await ws.query(uri, Position.create(1, 12))
            const tUsage = await ws.query(uri, Position.create(2, 12))
            assert.deepStrictEqual(siteTuples(sUsage.readers), [])
            assert.deepStrictEqual(tUsage.coverageCauses, [])
            assert.deepStrictEqual(siteTuples(tUsage.readers), [[9, 6, 1]])
        }

        // Helpers calling evalin('caller', ...) or assignin('caller', ...) clear tracked scalar locals in summaries.
        for (const [label, callLine, mutatorBody, separateFile, shouldThrow] of [
            ['evalin-call', 'mutateCaller();', "evalin('caller','a = [];');", false, false],
            ['assignin-call', 'mutateCaller();', "assignin('caller','a',[]);", false, false],
            ['evalin-bare', 'mutateCaller;', "evalin('caller','a = [];');", false, false],
            ['evalin-cross-file', 'mutateCaller();', "evalin('caller','a = [];');", true, false],
            ['evalin-base-control', 'mutateCaller();', "evalin('base','a = [];');", false, true]
        ] as const) {
            const ws = makeWorkspace(separateFile
                ? { pathMap: { mutateCaller: '/repo/mutateCaller.m', check: '/repo/check.m' } }
                : undefined)
            const consumerSrc = [
                'function v = consumer()',
                "s = struct('x',7);",
                'check();',
                'v = s.x;',
                'end'
            ].join('\n')
            const checkSrc = [
                'function check()',
                "a = struct('x',9);",
                callLine,
                'for item = a',
                "error('stop');",
                'end',
                'end'
            ].join('\n')
            const mutatorSrc = [
                'function mutateCaller()',
                mutatorBody,
                'end'
            ].join('\n')
            const uri = separateFile
                ? (() => {
                    ws.addFile('/repo/mutateCaller.m', mutatorSrc)
                    ws.addFile('/repo/check.m', checkSrc)
                    return ws.addFile('/repo/consumer.m', consumerSrc)
                })()
                : ws.addFile('/repo/consumer.m', [consumerSrc, checkSrc, mutatorSrc].join('\n'))
            const read = await ws.tryQuery(uri, Position.create(3, 6))
            if (shouldThrow) {
                assert.strictEqual(read.outcome, 'unsupported', label)
            } else {
                assert.strictEqual(read.outcome, 'analyzed', label)
                assert.deepStrictEqual(siteTuples(read.readers), [[3, 6, 0]], label)
                assert.ok(read.unresolvedCandidates.some(candidate => candidate.kind === 'eval_or_assignin_taint'), label)
            }
        }
    })

    it('detects parameter dependency through missingNamesSource for persistent init-once guards', async () => {
        const ws = makeWorkspace({ pathMap: { mergeHelper: '/repo/mergeHelper.m', cacheMissing: '/repo/cacheMissing.m' } })
        ws.addFile('/repo/mergeHelper.m', [
            'function [dst, extra] = mergeHelper(dst, src)',
            '    f = fieldnames(src);',
            '    extra = f(~isfield(dst, f));',
            '    for k = 1:numel(extra)',
            '        dst.(extra{k}) = src.(extra{k});',
            '    end',
            'end'
        ].join('\n'))
        const cacheSrc = [
            'function out = cacheMissing(dst, src)',
            '    persistent cached',
            '    if isempty(cached)',
            '        [~, cached] = mergeHelper(dst, src);',
            '    end',
            '    out = cached;',
            'end'
        ].join('\n')
        const cacheUri = ws.addFile('/repo/cacheMissing.m', cacheSrc)
        ws.addFile('/repo/caller.m', [
            'function caller()',
            "    a = struct('x', 1);",
            "    b = struct('x', 2, 'y', 3);",
            '    cacheMissing(a, b);',
            'end'
        ].join('\n'))
        const shape = await ws.tryQueryShape(cacheUri, Position.create(5, 11))
        assert.strictEqual(shape.outcome, 'analyzed')
        assert.ok(
            shape.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'),
            'persistent initialized from param-dependent missing_names must be classified as mutated_persistent_storage'
        )
    })

    it('converges loops with deep untouched variables and bounds graph growth under nested loops and high fan-out', async () => {
        // 1. Deep untouched loop-invariant variable (> 6 writes deep) must not poison loop convergence
        const loopSrc = [
            'function out = deepInvariant(n)',
            '    deep = struct();',
            '    deep.f1 = 1; deep.f2 = 2; deep.f3 = 3; deep.f4 = 4;',
            '    deep.f5 = 5; deep.f6 = 6; deep.f7 = 7; deep.f8 = 8;',
            '    acc = struct(\'x\', 1);',
            '    tmp = 0;',
            '    for k = 1:n',
            '        tmp = acc.x;',
            '    end',
            '    out = struct(\'deep\', deep, \'acc\', acc, \'tmp\', tmp);',
            'end'
        ].join('\n')
        const wsLoop = makeWorkspace()
        const uLoop = wsLoop.addFile('/repo/deepInvariant.m', loopSrc)
        const shapeLoop = await wsLoop.queryShape(uLoop, findPos(loopSrc, 'out', 0), 4)
        assert.deepStrictEqual(shapeLoop.coverageCauses, [])
        assert.strictEqual(shapeLoop.fields.acc.children.x.produced, 'always')

        // 2. High fan-out (80 distinct callers) + nested loop wrappers calling a large (>140-node) parameter-dependent callee
        const heavyLines = [
            'function out = heavyProfile(cfg, tag)',
            '    out = cfg;',
            '    out.tag = tag;'
        ]
        for (let i = 0; i < 140; i++) {
            heavyLines.push(`    out.k${i} = cfg.seed;`)
        }
        heavyLines.push('end')
        const heavySrc = heavyLines.join('\n')

        const compileSrc = [
            'function compiled = compileOne(req)',
            '    p1 = heavyProfile(req, 1);',
            '    p2 = heavyProfile(req, 2);',
            '    compiled = struct(\'first\', p1, \'second\', p2, \'id\', req.id);',
            'end'
        ].join('\n')

        const batchSrc = [
            'function items = compileBatch(reqs)',
            '    items = cell(1, numel(reqs));',
            '    for k = 1:numel(reqs)',
            '        items{k} = compileOne(reqs{k});',
            '    end',
            'end'
        ].join('\n')

        const fanoutLines = ['function y = runAll()']
        for (let i = 0; i < 80; i++) {
            fanoutLines.push(`    r${i} = struct('seed', ${i}, 'id', ${i});`)
            fanoutLines.push(`    c${i} = compileOne(r${i});`)
        }
        fanoutLines.push('    batch = compileBatch({r0, r1});')
        fanoutLines.push('    y = c0.first.k0 + c79.second.tag + batch{1}.id;')
        fanoutLines.push('end')
        const fanoutSrc = fanoutLines.join('\n')

        const wsStress = makeWorkspace({
            pathMap: {
                heavyProfile: '/repo/heavyProfile.m',
                compileOne: '/repo/compileOne.m',
                compileBatch: '/repo/compileBatch.m'
            }
        })
        wsStress.addFile('/repo/heavyProfile.m', heavySrc)
        const uCompile = wsStress.addFile('/repo/compileOne.m', compileSrc)
        wsStress.addFile('/repo/compileBatch.m', batchSrc)
        const uFanout = wsStress.addFile('/repo/runAll.m', fanoutSrc)

        const cache = await wsStress.buildCache()
        assert.ok(
            cache.graph.nodes.size < 25_000,
            `Expected bounded VersionGraph (<25k nodes) under high fan-out + nested loops, got ${cache.graph.nodes.size}`
        )
        assert.ok(
            [...cache.graph.nodes.values()].some(n => n.kind === 'call_return' && n.lazyBinding != null),
            'Expected heavyProfile/compileOne to bind via lazy CallBindingFrame'
        )

        const c0Shape = await wsStress.queryShape(uFanout, findPos(fanoutSrc, 'c0', 0), 4)
        assert.deepStrictEqual(c0Shape.coverageCauses, [])
        assert.strictEqual(c0Shape.fields.first.children.k0.produced, 'always')
        assert.strictEqual(c0Shape.fields.first.children.k0.consumed, 'required')
        assert.strictEqual(c0Shape.fields.second.children.tag.consumed, 'never')

        const c79Usage = await wsStress.query(uFanout, findPos(fanoutSrc, 'tag', 0))
        assert.deepStrictEqual(c79Usage.coverageCauses, [])
        assert.strictEqual(c79Usage.producers.length, 1)
        assert.strictEqual(c79Usage.readers.length, 1)

        const compiledShape = await wsStress.queryShape(uCompile, findPos(compileSrc, 'compiled', 0), 3)
        assert.strictEqual(compiledShape.fields.id.produced, 'always')
        assert.strictEqual(compiledShape.fields.first.children.k0.produced, 'always')
    })

    it('matches eager instantiation semantics exactly when forced to 100% lazy mode (eagerInstantiateNodeLimit = 0)', async () => {
        const normalizeUsage = (res: FieldPathUsageAnalysis) => ({
            coverageCauses: res.coverageCauses,
            producers: res.producers.map(p => [p.uri, p.range.start.line, p.matchRole, p.conditional, p.viaHelper ?? '']),
            readers: res.readers.map(r => [r.uri, r.range.start.line, r.matchRole, r.conditional, r.viaHelper ?? '']),
            existenceChecks: res.existenceChecks.map(e => [e.uri, e.range.start.line, e.matchRole, e.conditional, e.viaHelper ?? '']),
            unresolved: res.unresolvedCandidates.map(u => [u.uri, u.range.start.line, u.category, u.kind]).sort()
        })
        const normalizeShapeFields = (fields: StructShapeAnalysis['fields']): unknown =>
            Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, {
                produced: v.produced,
                consumed: v.consumed,
                hasExistenceCheck: v.hasExistenceCheck,
                status: v.status,
                producers: v.producers.map(p => [p.uri, p.range.start.line, p.conditional, p.viaHelper ?? '']),
                readers: v.readers.map(r => [r.uri, r.range.start.line, r.conditional, r.viaHelper ?? '']),
                existenceChecks: v.existenceChecks.map(e => [e.uri, e.range.start.line, e.conditional, e.viaHelper ?? '']),
                children: normalizeShapeFields(v.children)
            }]))
        const normalizeShape = (res: StructShapeAnalysis) => ({
            coverageCauses: res.coverageCauses,
            fields: normalizeShapeFields(res.fields),
            unresolved: res.unresolvedCandidates.map(u => [u.uri, u.range.start.line, u.category, u.kind]).sort()
        })

        const assertParity = async (
            label: string,
            files: Record<string, string>,
            pathMap: Record<string, string>,
            checks: ReadonlyArray<{
                readonly kind: 'usage' | 'shape'
                readonly file: string
                readonly needle: string
                readonly occurrence?: number
                readonly maxDepth?: number
            }>
        ): Promise<void> => {
            const wsEager = makeWorkspace({ pathMap, eagerInstantiateNodeLimit: 1000 })
            const wsLazy = makeWorkspace({ pathMap, eagerInstantiateNodeLimit: 0 })
            const urisEager = new Map<string, string>()
            const urisLazy = new Map<string, string>()
            for (const [f, src] of Object.entries(files)) {
                urisEager.set(f, wsEager.addFile(f, src))
                urisLazy.set(f, wsLazy.addFile(f, src))
            }
            for (const c of checks) {
                const pos = findPos(files[c.file], c.needle, c.occurrence ?? 0)
                if (c.kind === 'usage') {
                    const e = await wsEager.query(urisEager.get(c.file)!, pos)
                    const l = await wsLazy.query(urisLazy.get(c.file)!, pos)
                    assert.deepStrictEqual(normalizeUsage(l), normalizeUsage(e), `Lazy/eager usage mismatch in ${label} (${c.needle})`)
                } else {
                    const e = await wsEager.queryShape(urisEager.get(c.file)!, pos, c.maxDepth ?? 4)
                    const l = await wsLazy.queryShape(urisLazy.get(c.file)!, pos, c.maxDepth ?? 4)
                    assert.deepStrictEqual(normalizeShape(l), normalizeShape(e), `Lazy/eager shape mismatch in ${label} (${c.needle})`)
                }
            }
        }

        // Case 1: Caller isolation + 3-hop nested lazy chain (top1/top2 -> mid -> leaf) + backVpAnchors + inside-callee fan-out
        await assertParity(
            '3-hop-nested-isolation-and-fanout',
            {
                '/repo/leaf.m': [
                    'function out = leaf(x)',
                    '    out = x;',
                    '    out.tag = 1;',
                    '    v = x.shared;',
                    '    out.copy = v;',
                    'end'
                ].join('\n'),
                '/repo/mid.m': [
                    'function y = mid(m)',
                    '    y = leaf(m);',
                    'end'
                ].join('\n'),
                '/repo/top.m': [
                    'function [r1, r2] = top()',
                    "    a = struct('shared', 10, 'onlyA', 1);",
                    "    b = struct('shared', 20, 'onlyB', 2);",
                    '    r1 = mid(a);',
                    '    r2 = mid(b);',
                    '    u1 = r1.onlyA + r1.tag;',
                    '    u2 = r2.onlyB;',
                    'end'
                ].join('\n')
            },
            { leaf: '/repo/leaf.m', mid: '/repo/mid.m' },
            [
                { kind: 'shape', file: '/repo/top.m', needle: 'a', occurrence: 0 },
                { kind: 'shape', file: '/repo/top.m', needle: 'b', occurrence: 0 },
                { kind: 'shape', file: '/repo/top.m', needle: 'r1', occurrence: 1 },
                { kind: 'usage', file: '/repo/top.m', needle: 'tag', occurrence: 0 },
                { kind: 'usage', file: '/repo/top.m', needle: 'onlyA', occurrence: 1 },
                { kind: 'shape', file: '/repo/leaf.m', needle: 'out', occurrence: 0 },
                { kind: 'usage', file: '/repo/leaf.m', needle: 'tag', occurrence: 0 }
            ]
        )

        // Case 2: Direct & nested lazy struct merges (fill_missing + overwrite + formal-only callee query + unknown source)
        await assertParity(
            'nested-lazy-merges',
            {
                '/repo/fillDefaults.m': [
                    'function dst = fillDefaults(dst, defaults)',
                    '    fn = fieldnames(defaults);',
                    '    for k = 1:numel(fn)',
                    '        if ~isfield(dst, fn{k})',
                    '            dst.(fn{k}) = defaults.(fn{k});',
                    '        end',
                    '    end',
                    'end'
                ].join('\n'),
                '/repo/wrapFill.m': [
                    'function out = wrapFill(cfg, defs)',
                    '    out = fillDefaults(cfg, defs);',
                    'end'
                ].join('\n'),
                '/repo/mainMerge.m': [
                    'function [o1, o2] = mainMerge(opaqueDefs)',
                    "    c1 = struct('a', 1);",
                    "    d1 = struct('a', 9, 'b', 2);",
                    '    o1 = wrapFill(c1, d1);',
                    '    v1 = o1.b;',
                    "    c2 = struct('c', 3);",
                    '    o2 = wrapFill(c2, opaqueDefs);',
                    '    v2 = o2.c;',
                    'end'
                ].join('\n')
            },
            { fillDefaults: '/repo/fillDefaults.m', wrapFill: '/repo/wrapFill.m' },
            [
                { kind: 'shape', file: '/repo/mainMerge.m', needle: 'c1', occurrence: 0 },
                { kind: 'shape', file: '/repo/mainMerge.m', needle: 'd1', occurrence: 0 },
                { kind: 'shape', file: '/repo/mainMerge.m', needle: 'o1', occurrence: 1 },
                { kind: 'usage', file: '/repo/mainMerge.m', needle: 'b', occurrence: 1 },
                { kind: 'shape', file: '/repo/mainMerge.m', needle: 'o2', occurrence: 1 },
                { kind: 'shape', file: '/repo/fillDefaults.m', needle: 'dst', occurrence: 0 }
            ]
        )

        // Case 3: paramDefaultBranches (omitted vs supplied), checkAtCall scalar vs cell, varargout + cellSlot
        await assertParity(
            'defaults-checkAtCall-varargout-cellSlot',
            {
                '/repo/helperOpts.m': [
                    'function varargout = helperOpts(val, opts)',
                    '    if nargin < 2',
                    "        opts = struct('mode', 1);",
                    '    end',
                    "    s = struct('v', val, 'm', opts.mode);",
                    '    c = {s, opts};',
                    '    varargout = {c{1}, c{2}};',
                    'end'
                ].join('\n'),
                '/repo/callerOpts.m': [
                    'function [s1, o1, s2, o2] = callerOpts(dynCell)',
                    '    [s1, o1] = helperOpts(42);',
                    "    custom = struct('mode', 2, 'extra', 7);",
                    '    [s2, o2] = helperOpts(dynCell, custom);',
                    '    x = s1.m + s2.m + o2.extra;',
                    'end'
                ].join('\n')
            },
            { helperOpts: '/repo/helperOpts.m' },
            [
                { kind: 'shape', file: '/repo/callerOpts.m', needle: 's1', occurrence: 1 },
                { kind: 'shape', file: '/repo/callerOpts.m', needle: 'o1', occurrence: 1 },
                { kind: 'shape', file: '/repo/callerOpts.m', needle: 's2', occurrence: 1 },
                { kind: 'shape', file: '/repo/callerOpts.m', needle: 'custom', occurrence: 0 },
                { kind: 'usage', file: '/repo/callerOpts.m', needle: 'extra', occurrence: 1 }
            ]
        )

        // Case 4: PersistentCellFlow + switch specialization + unlinked dynamic anti-exclusion
        await assertParity(
            'persistent-switch-and-unlinked-exclusion',
            {
                '/repo/store.m': [
                    'function varargout = store(action, varargin)',
                    '    persistent dict',
                    '    if isempty(dict), dict = struct(); end',
                    '    switch action',
                    "    case 'put'",
                    '        name = char(varargin{1});',
                    '        payload = varargin{2};',
                    '        if ~isfield(dict, name), dict.(name) = struct(); end',
                    '        bucket = dict.(name);',
                    '        bucket.items{1} = payload;',
                    '        dict.(name) = bucket;',
                    "    case 'get'",
                    '        name = char(varargin{1});',
                    '        bucket = dict.(name);',
                    '        data = bucket.items{1};',
                    '        varargout = {true, data};',
                    '    end',
                    'end'
                ].join('\n'),
                '/repo/useAll.m': [
                    'function y = useAll(k)',
                    "    a = struct('rate', 1);",
                    "    store('put', 'alpha', a);",
                    "    [~, row] = store('get', 'alpha');",
                    "    other = struct('unrelated', 5);",
                    '    z = other.(k);',
                    '    y = row.rate + z;',
                    'end'
                ].join('\n')
            },
            { store: '/repo/store.m' },
            [
                { kind: 'shape', file: '/repo/useAll.m', needle: 'a', occurrence: 0 },
                { kind: 'usage', file: '/repo/useAll.m', needle: 'rate', occurrence: 1 }
            ]
        )

        // Case 5: lazy preallocated-cell returns (sweep -> compile) with overwritten field exclusion & recursive visitor closure
        await assertParity(
            'lazy-preallocated-cell-sweep-and-visitor',
            {
                '/repo/makeCfg.m': [
                    'function cfg = makeCfg()',
                    '    cfg.channel.cfo = 0.125;',
                    '    cfg.gain = 1;',
                    'end'
                ].join('\n'),
                '/repo/compileOne.m': [
                    'function scenario = compileOne(req)',
                    "    replay = struct('cfg', req.cfg, 'seed', req.seed);",
                    "    scenario = struct('metadata', struct('replay', replay));",
                    'end'
                ].join('\n'),
                '/repo/sweepCells.m': [
                    'function result = sweepCells(offsets)',
                    '    cfg = makeCfg();',
                    '    result = cell(size(offsets));',
                    '    for k = 1:numel(offsets)',
                    '        cfg.channel.cfo = offsets(k);',
                    "        req = struct('cfg', cfg, 'seed', k);",
                    '        result{k} = compileOne(req);',
                    '    end',
                    'end'
                ].join('\n'),
                '/repo/encodeVisitor.m': [
                    'function json = encodeVisitor(value)',
                    '    json = jsonencode(visit(value));',
                    'end',
                    'function out = visit(value)',
                    '    if isstruct(value)',
                    '        names = fieldnames(value);',
                    '        out = struct();',
                    '        for k = 1:numel(names)',
                    '            out.(names{k}) = visit(value.(names{k}));',
                    '        end',
                    '    elseif iscell(value)',
                    '        out = cell(size(value));',
                    '        for k = 1:numel(value)',
                    '            out{k} = visit(value{k});',
                    '        end',
                    '    else',
                    '        out = value;',
                    '    end',
                    'end'
                ].join('\n'),
                '/repo/testSweepFlow.m': [
                    'function testSweepFlow()',
                    '    scenarios = sweepCells([0.25 0.5]);',
                    '    a = scenarios{1};',
                    '    b = scenarios{2};',
                    '    x = a.metadata.replay.cfg.channel.cfo + b.metadata.replay.cfg.channel.cfo;',
                    '    cases = sweepCells([0.1 0.2]);',
                    "    recipe = struct('entries', {{cases{1}.metadata.replay, cases{2}.metadata.replay}});",
                    '    encoded = encodeVisitor(recipe);',
                    '    disp(x);',
                    '    disp(encoded);',
                    'end'
                ].join('\n')
            },
            {
                makeCfg: '/repo/makeCfg.m',
                compileOne: '/repo/compileOne.m',
                sweepCells: '/repo/sweepCells.m',
                encodeVisitor: '/repo/encodeVisitor.m'
            },
            [
                { kind: 'usage', file: '/repo/makeCfg.m', needle: 'cfo', occurrence: 0 },
                { kind: 'shape', file: '/repo/encodeVisitor.m', needle: 'value', occurrence: 0 }
            ]
        )
    })

    it('preserves lazy frame isolation and complete coverage for preallocated and literal cell returns', async () => {
        const ws = makeWorkspace({
            eagerInstantiateNodeLimit: 0,
            pathMap: {
                makeCfg: '/repo/makeCfg.m',
                compileOne: '/repo/compileOne.m',
                sweepCells: '/repo/sweepCells.m',
                encodeVisitor: '/repo/encodeVisitor.m',
                wrapPrealloc: '/repo/wrapPrealloc.m',
                wrapLiteral: '/repo/wrapLiteral.m'
            }
        })
        const makeCfgSrc = [
            'function cfg = makeCfg()',
            '    cfg.channel.cfo = 0.125;',
            '    cfg.gain = 1;',
            'end'
        ].join('\n')
        const compileOneSrc = [
            'function scenario = compileOne(req)',
            "    replay = struct('cfg', req.cfg, 'seed', req.seed);",
            "    scenario = struct('metadata', struct('replay', replay));",
            'end'
        ].join('\n')
        const sweepSrc = [
            'function result = sweepCells(offsets)',
            '    cfg = makeCfg();',
            '    result = cell(size(offsets));',
            '    for k = 1:numel(offsets)',
            '        cfg.channel.cfo = offsets(k);',
            "        req = struct('cfg', cfg, 'seed', k);",
            '        result{k} = compileOne(req);',
            '    end',
            'end'
        ].join('\n')
        const encodeSrc = [
            'function json = encodeVisitor(value)',
            '    json = jsonencode(visit(value));',
            'end',
            'function out = visit(value)',
            '    if isstruct(value)',
            '        names = fieldnames(value);',
            '        out = struct();',
            '        for k = 1:numel(names)',
            '            out.(names{k}) = visit(value.(names{k}));',
            '        end',
            '    elseif iscell(value)',
            '        out = cell(size(value));',
            '        for k = 1:numel(value)',
            '            out{k} = visit(value{k});',
            '        end',
            '    else',
            '        out = value;',
            '    end',
            'end'
        ].join('\n')
        const wrapPreallocSrc = [
            'function out = wrapPrealloc(cfg)',
            '    out = cell(1, 2);',
            '    for k = 1:2',
            "        out{k} = struct('inner', cfg);",
            '    end',
            'end'
        ].join('\n')
        const wrapLiteralSrc = [
            'function out = wrapLiteral(cfg)',
            "    out = {struct('tag', cfg), struct('other', 1)};",
            'end'
        ].join('\n')
        const callerSrc = [
            'function caller()',
            '    scenarios = sweepCells([0.25 0.5]);',
            '    a = scenarios{1};',
            '    b = scenarios{2};',
            '    x = a.metadata.replay.cfg.channel.cfo + b.metadata.replay.cfg.channel.cfo;',
            '    cases = sweepCells([0.1 0.2]);',
            "    recipe = struct('entries', {{cases{1}.metadata.replay, cases{2}.metadata.replay}});",
            '    encoded = encodeVisitor(recipe);',
            "    cfgA = struct('onlyA', 1);",
            "    cfgB = struct('onlyB', 2);",
            '    preA = wrapPrealloc(cfgA);',
            '    preB = wrapPrealloc(cfgB);',
            '    elemA = preA{1};',
            '    elemB = preB{1};',
            "    wrappedA = struct('item', elemA);",
            '    litA = wrapLiteral(cfgA);',
            '    litB = wrapLiteral(cfgB);',
            '    slotA = litA{1};',
            '    slotB = litB{1};',
            '    disp(x); disp(encoded); disp(wrappedA); disp(elemB); disp(slotA); disp(slotB);',
            'end'
        ].join('\n')

        const makeCfgUri = ws.addFile('/repo/makeCfg.m', makeCfgSrc)
        ws.addFile('/repo/compileOne.m', compileOneSrc)
        ws.addFile('/repo/sweepCells.m', sweepSrc)
        const encodeUri = ws.addFile('/repo/encodeVisitor.m', encodeSrc)
        ws.addFile('/repo/wrapPrealloc.m', wrapPreallocSrc)
        ws.addFile('/repo/wrapLiteral.m', wrapLiteralSrc)
        const callerUri = ws.addFile('/repo/caller.m', callerSrc)

        const usage = await ws.query(makeCfgUri, findPos(makeCfgSrc, 'cfo', 0))
        assert.deepStrictEqual(usage.coverageCauses, [])
        assert.deepStrictEqual(usage.unresolvedCandidates, [])

        const encShape = await ws.queryShape(encodeUri, findPos(encodeSrc, 'value', 0), 8)
        assert.deepStrictEqual(encShape.coverageCauses, [])
        assert.deepStrictEqual(encShape.unresolvedCandidates, [])
        assert.strictEqual(encShape.fields.entries.status, 'complete')

        const shapeElemA = await ws.queryShape(callerUri, findPos(callerSrc, 'elemA', 0), 8)
        assert.deepStrictEqual(shapeElemA.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shapeElemA.fields.inner.children), ['onlyA'])

        const shapeElemB = await ws.queryShape(callerUri, findPos(callerSrc, 'elemB', 0), 8)
        assert.deepStrictEqual(shapeElemB.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shapeElemB.fields.inner.children), ['onlyB'])

        const shapeWrappedA = await ws.queryShape(callerUri, findPos(callerSrc, 'wrappedA', 0), 8)
        assert.deepStrictEqual(shapeWrappedA.coverageCauses, [])
        assert.deepStrictEqual(shapeWrappedA.unresolvedCandidates, [])
        assert.deepStrictEqual(Object.keys(shapeWrappedA.fields.item.children.inner.children), ['onlyA'])

        const shapeSlotA = await ws.queryShape(callerUri, findPos(callerSrc, 'slotA', 0), 8)
        assert.deepStrictEqual(shapeSlotA.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shapeSlotA.fields.tag.children), ['onlyA'])

        const shapeSlotB = await ws.queryShape(callerUri, findPos(callerSrc, 'slotB', 0), 8)
        assert.deepStrictEqual(shapeSlotB.coverageCauses, [])
        assert.deepStrictEqual(Object.keys(shapeSlotB.fields.tag.children), ['onlyB'])
    })

    it('aborts cleanly to protocol-valid unsupported analysis when maxWorkspaceGraphNodes is exceeded', async () => {
        const lines = ['function out = huge()', '    s = struct();']
        for (let i = 0; i < 80; i++) {
            lines.push(`    s.f${i} = ${i};`)
        }
        lines.push('    out = s.f0;', 'end')
        const src = lines.join('\n')

        const ws = makeWorkspace({ maxWorkspaceGraphNodes: 50 })
        const uri = ws.addFile('/repo/huge.m', src)

        const shapeRes = await ws.tryQueryShape(uri, findPos(src, 's', 1))
        assert.strictEqual(shapeRes.outcome, 'unsupported')
        assert.ok(shapeRes.reason.includes('graph node budget'))

        const usageRes = await ws.tryQuery(uri, findPos(src, 'f0', 1))
        assert.strictEqual(usageRes.outcome, 'unsupported')
        assert.ok(usageRes.reason.includes('graph node budget'))
    })

    it('keeps same-position field queries in different files independent across a cached solve', async () => {
        const ws = makeWorkspace()
        const left = 'function y = left()\ns.a = 1;\ny = s.a;\nend'
        const right = 'function y = right()\ns.b = 2;\ny = s.b;\nend'
        const leftUri = ws.addFile('/repo/left.m', left)
        const rightUri = ws.addFile('/repo/right.m', right)
        const cachedSolve = await ws.buildCache()
        const options = {
            eligibleKeys: ws.eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps: ws.deps,
            cachedSolve
        }

        for (const targetUri of [leftUri, rightUri, leftUri]) {
            const field = Position.create(2, 6)
            const root = Position.create(2, 4)
            const usage = await findFieldPathUsages({ ...options, targetUri, position: field })
            const shape = await describeStructShape({ ...options, targetUri, position: root, maxDepth: 4, siteMode: 'sampled' })
            assert.deepStrictEqual(usage, await ws.query(targetUri, field))
            assert.deepStrictEqual(shape, await ws.queryShape(targetUri, root))
        }
    })

    it('reuses one cached workspace graph across alternating depths and site modes with fresh shape projections', async () => {
        const leafArgs = Array.from({ length: 31 }, (_, i) => `'f${i}', ${i}`).join(', ')
        const groupArgs = [
            ...Array.from({ length: 32 }, (_, i) => `'g${i}', t`),
            "'z', 1"
        ].join(', ')
        const src = [
            'function y = consumer()',
            `t = struct(${leafArgs});`,
            `s = struct(${groupArgs});`,
            'y = encode(s);',
            'end',
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        ].join('\n')

        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/consumer.m', src)
        const pos = Position.create(2, 0)
        const cachedSolve = await ws.buildCache()

        const queryCached = async (maxDepth: number, siteMode: 'sampled' | 'counts'): Promise<StructShapeAnalysis> => {
            const res = await describeStructShape({
                targetUri: uri,
                position: pos,
                maxDepth,
                siteMode,
                eligibleKeys: ws.eligibleKeys,
                failedFiles: [],
                skippedFiles: [],
                workspaceDiscoveryIncomplete: false,
                missingReleaseEnv: false,
                cachedSolve,
                deps: ws.deps
            })
            assert.ok(res.outcome === 'analyzed')
            return res
        }

        const sequence: ReadonlyArray<readonly [number, 'sampled' | 'counts']> = [
            [1, 'counts'],
            [2, 'sampled'],
            [1, 'sampled'],
            [2, 'counts'],
            [1, 'counts']
        ]
        for (const [maxDepth, siteMode] of sequence) {
            const cached = await queryCached(maxDepth, siteMode)
            const uncached = await ws.queryShape(uri, pos, maxDepth, siteMode)
            assert.deepStrictEqual(cached, uncached)
            if (maxDepth === 1) {
                assert.strictEqual(Object.keys(cached.fields).length, 33)
                assert.ok('z' in cached.fields)
                assert.strictEqual(cached.truncatedByDepth, true)
                assert.deepStrictEqual(cached.coverageCauses, [
                    { kind: 'unresolved_candidates', affects: ['consumed'] }
                ])
            } else {
                assert.strictEqual(Object.keys(cached.fields).length, 32)
                assert.ok(!('z' in cached.fields))
                assert.strictEqual(cached.truncatedByDepth, false)
                assert.deepStrictEqual(cached.coverageCauses, [
                    { kind: 'unresolved_candidates', affects: ['consumed'] },
                    { kind: 'field_limit', affects: ['produced', 'consumed'] }
                ])
            }
        }
    })

    it('projects a 10-way depth-8 shared DAG with a recursive visitor at depth 1 in bounded time without field_limit', async () => {
        const lines = ['function y = dagVisitor()', 'q0 = struct();']
        for (let d = 1; d <= 8; d++) {
            const p = `q${d - 1}`
            lines.push(
                `q${d} = struct('a',{${p}},'b',{${p}},'c',{${p}},'d',{${p}},'e',{${p}},'f',{${p}},'g',{${p}},'h',{${p}},'i',{${p}},'j',{${p}});`
            )
        }
        lines.push(
            'y = encode(q8);',
            'end',
            'function text = encode(value)',
            "text = '';",
            'if isstruct(value)',
            '    keys = fieldnames(value);',
            '    for i = 1:numel(keys)',
            '        key = keys{i};',
            '        text = encode(value.(key));',
            '    end',
            'end',
            'end'
        )
        const src = lines.join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/dagVisitor.m', src)
        const t0 = Date.now()
        const shallow = await ws.queryShape(uri, findPos(src, 'q8', 0), 1, 'counts')
        assert.ok(Date.now() - t0 < 5000, 'Depth-1 shared DAG projection with visitor took unexpectedly long')
        assert.deepStrictEqual(Object.keys(shallow.fields), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'])
        assert.strictEqual(shallow.truncatedByDepth, true)
        assert.strictEqual(shallow.coverageCauses.some(cause => cause.kind === 'field_limit'), false)
        for (const key of Object.keys(shallow.fields)) {
            assert.strictEqual(shallow.fields[key].truncatedByDepth, true)
            assert.deepStrictEqual(shallow.fields[key].children, {})
        }
    })

    it('handles deeply nested unclosed if blocks without overflowing the JS call stack', async () => {
        const lines = ['function y = deepNested(flag)', "s = struct('a', 1);"]
        for (let i = 0; i < 120; i++) {
            lines.push('if flag')
        }
        lines.push('y = s.a;', 'end')
        const src = lines.join('\n')
        const ws = makeWorkspace()
        const uri = ws.addFile('/repo/deepNested.m', src)
        const result = await ws.tryQueryShape(uri, findPos(src, 's', 0))
        assert.ok(result.outcome === 'analyzed' || result.outcome === 'unsupported')
    })

    it('tracks unmodeled call arguments, nested captures, global/persistent escapes, handle-class aliases, and feval selector domains without false complete status', async () => {
        // 1. Positional struct arg in unmodeled indexed_access call (`obj.process(s)`)
        {
            const src = [
                'function y = caller(obj)',
                "s = struct('a', 1);",
                'y = obj.process(s);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/caller.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's = struct', 0))
            assert.ok(shape.coverageCauses.some(c => c.affects.includes('consumed')), 'unmodeled indexed_access call must not report complete consumption')
            assert.ok(shape.unresolvedCandidates.length > 0, 'unmodeled indexed_access call must record an unresolved candidate')
        }

        // 2. Nested function read capture and inline mutation before overwrite
        {
            const src = [
                'function out = outer()',
                "s = struct('a', 1);",
                'mutate();',
                'out = s;',
                's = 0;',
                '    function mutate()',
                '        s.b = 2;',
                '    end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/outer.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = s', 0))
            assert.ok(shape.coverageCauses.length > 0 || 'b' in shape.fields, 'nested mutation before overwrite must not be dropped as complete without b')
        }

        // 3. Whole-variable escape into global and persistent storage
        {
            const src = [
                'function storeBoth()',
                'global G',
                'persistent P',
                "s1 = struct('a', 1);",
                "s2 = struct('b', 2);",
                'G = s1;',
                'P = s2;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/storeBoth.m', src)
            const shape1 = await ws.queryShape(uri, findPos(src, 's1', 0))
            const shape2 = await ws.queryShape(uri, findPos(src, 's2', 0))
            assert.ok(shape1.coverageCauses.length > 0, 'global escape must not report complete')
            assert.ok(shape2.coverageCauses.length > 0, 'persistent escape must not report complete')
        }

        // 4. Handle class (< handle) aliasing and pass-by-reference mutation
        {
            const boxSrc = [
                'classdef Box < handle',
                '    properties',
                '        cfg',
                '    end',
                '    methods',
                '        function obj = Box()',
                "            obj.cfg = struct('a', 1);",
                '        end',
                '    end',
                'end'
            ].join('\n')
            const mainSrc = [
                'function out = main()',
                'b = Box();',
                'b2 = b;',
                'mutate(b2);',
                'cfg = b.cfg;',
                'out = cfg.a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace({ pathMap: { Box: '/repo/Box.m' } })
            const boxCi = buildFunctionCodeInfo(boxSrc)
            const ctorMethod = boxCi.globalScope.functionScopes.splice(0, 1)
            ctorMethod[0].isConstructor = true
            boxCi.hasClassInfo = true
            boxCi.globalScope.classScope = {
                declarationNameId: { name: 'Box', range: [0, 9, 0, 12] },
                range: [0, 0, 9, 3],
                isPublic: true,
                baseClasses: [{ name: 'handle', range: [0, 15, 0, 21] }],
                properties: [{ name: 'cfg', range: [2, 8, 2, 11], isPublic: true }],
                enumerations: [],
                propertiesBlocks: [],
                enumerationsBlocks: [],
                methodsBlocks: [],
                eventsBlocks: [],
                nestedScopes: ctorMethod
            }
            ws.addFile('/repo/Box.m', boxSrc, '', boxCi)
            const mainUri = ws.addFile('/repo/main.m', mainSrc)
            const shape = await ws.queryShape(mainUri, findPos(mainSrc, 'cfg = b.cfg', 0))
            assert.ok(shape.coverageCauses.length > 0, 'handle class alias mutation must mark struct property shape partial')
        }

        // 5. feval call contributes to callee selector domain so field 'b' is not dropped
        {
            const src = [
                'function out = driver()',
                "s = struct('a', 1, 'b', 2);",
                "x = getVal(s, 'a');",
                "y = feval('getVal', s, 'b');",
                'out = x + y;',
                'end',
                'function v = getVal(st, key)',
                'v = st.(key);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/driver.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's = struct', 0))
            assert.ok(
                shape.fields.b.consumed !== 'never' || shape.coverageCauses.some(c => c.affects.includes('consumed')),
                'feval call must feed selector domain or mark consumed partial instead of dropping field b'
            )
        }
    })

    it('tracks cell-literal for-loops, non-converged return exits, loop-carried copies, self-embedding structs, and inline block keywords', async () => {
        // 1. Rectangular cell-literal for-loop preserves struct slots across columns
        {
            const src = [
                'function out = cellLoop()',
                "s1 = struct('a', 1);",
                "s2 = struct('a', 2);",
                'out = 0;',
                'for k = {s1, s2}',
                '    item = k{1};',
                '    out = out + item.a;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/cellLoop.m', src)
            const shape1 = await ws.queryShape(uri, findPos(src, 's1', 0))
            const shape2 = await ws.queryShape(uri, findPos(src, 's2', 0))
            assert.strictEqual(shape1.fields.a.consumed, 'required')
            assert.strictEqual(shape2.fields.a.consumed, 'required')
        }

        // 2. Non-converged loop exiting via return and loop-carried copy
        {
            const src = [
                'function out = earlyLoop(n, cond)',
                "s = struct('a', 1);",
                'out = s;',
                'for i = 1:n',
                '    x = s;',
                "    s = struct('next', s);",
                '    if cond',
                '        out = x;',
                '        return',
                '    end',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/earlyLoop.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = x', 0))
            assert.ok(shape.coverageCauses.length > 0, 'non-converged return-exiting loop must report partial coverage')
        }

        // 3. Self-embedding struct (`s.self = s`) walks both rhs and prev
        {
            const src = [
                'function out = selfRef()',
                "s = struct('a', 1);",
                's.self = s;',
                'out = s.self.a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/selfRef.m', src)
            const usage = await ws.query(uri, findPos(src, 'a', 0))
            assert.ok(usage.readers.length > 0 || usage.coverageCauses.length > 0, 'self-embedding read s.self.a must be tracked')
        }

        // 4. Inline statements after else / try / catch are not discarded
        {
            const src = [
                'function out = inlineBranches(flag)',
                's = struct();',
                'if flag',
                '    s.a = 1;',
                'else s.b = 2;',
                'end',
                'try s.c = 3;',
                'catch s.d = 4;',
                'end',
                'out = s;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/inlineBranches.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out', 1))
            assert.deepStrictEqual(Object.keys(shape.fields).sort(), ['a', 'b', 'c', 'd'])
        }
    })

    it('preserves non-scalar cell uncertainty across composite concatenation, cell-preserving builtins, complex/short-circuit/try-catch narrowing, and repmat empties', async () => {
        // 1. Cell concatenation, cell-preserving sort, cell expansion, and transposed cell in struct()
        {
            const src = [
                'function out = nonScalarCases(c)',
                "s1 = struct('a', [{1}, {2}]);",
                "s2 = struct('a', sort({'b', 'a'}));",
                "s3 = struct('a', {c{:}});",
                "s4 = struct('a', (c).');",
                'out = {s1, s2, s3, s4};',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/nonScalarCases.m', src)
            for (const name of ['s1', 's2', 's3', 's4']) {
                const shape = await ws.queryShape(uri, findPos(src, name, 0))
                assert.ok(
                    shape.coverageCauses.length > 0 || shape.fields.a?.produced !== 'always',
                    `${name} must not falsely prove a scalar struct with empty coverageCauses`
                )
            }
        }

        // 2. Short-circuit `cond && (x + 1)`, try/catch throwing op, and `complex(x)` do not drop struct versions
        {
            const src = [
                'function out = preserveStruct(flag)',
                "x = struct('a', 1);",
                'if flag && (x + 1 > 0)',
                '    y = 1;',
                'end',
                'try',
                '    z = x + 1;',
                'catch',
                '    out = x.a;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/preserveStruct.m', src)
            const usage = await ws.query(uri, findPos(src, 'a', 1))
            assert.ok(usage.producers.length > 0, 'x.a producer must survive short-circuit and try-block arithmetic')
        }

        // 3. repmat empty struct array in for-loop must not guarantee unconditional presence
        {
            const src = [
                'function out = emptyRepmat()',
                "s = repmat(struct('a', 1), 1, 0);",
                'out = struct();',
                'for x = s',
                '    out.v = x.a;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/emptyRepmat.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out', 1))
            assert.notStrictEqual(shape.fields.v?.produced, 'always')
        }
    })

    it('handles depth-cap dynamic writes, repeating arguments, non-call CSL unpacks, mixed caller presence, persistent init-once locals, and multiline/mixed char literals', async () => {
        // 1. Dynamic write nested past maxDepth = 1 marks shape partial
        {
            const src = [
                'function out = cappedDynamic(p)',
                'sub = struct();',
                'sub.(p) = 1;',
                "s = struct('sub', sub);",
                'out = s;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/cappedDynamic.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's = struct', 0), 1)
            assert.ok(shape.coverageCauses.length > 0, 'dynamic write past maxDepth must report coverageCauses')
        }

        // 2. arguments (Repeating) without name-value parameters binds positional callers
        {
            const src = [
                'function out = runRepeating()',
                "s1 = struct('a', 1);",
                "s2 = struct('b', 2);",
                'out = collectAll(s1, s2);',
                'end',
                'function y = collectAll(x)',
                'arguments (Repeating)',
                '    x',
                'end',
                'y = x{2}.b;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/runRepeating.m', src)
            const shape2 = await ws.queryShape(uri, findPos(src, 's2', 0))
            assert.ok(
                shape2.fields.b.consumed !== 'never' || shape2.coverageCauses.some(c => c.affects.includes('consumed')),
                'second repeating argument must be bound and tracked rather than dropped as complete/never-consumed'
            )
        }

        // 3. Non-call multi-assign CSL unpack `[a, b] = c{:}` preserves struct fields
        {
            const src = [
                'function out = unpackCell()',
                "s1 = struct('a', 1);",
                "s2 = struct('b', 2);",
                'c = {s1, s2};',
                '[x, y] = c{:};',
                'out = x.a + y.b;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/unpackCell.m', src)
            const shape1 = await ws.queryShape(uri, findPos(src, 's1', 0))
            const shape2 = await ws.queryShape(uri, findPos(src, 's2', 0))
            const shapeY = await ws.queryShape(uri, findPos(src, 'y.b', 0))
            assert.ok(shape1.coverageCauses.some(c => c.affects.includes('consumed')))
            assert.ok(shape2.coverageCauses.some(c => c.affects.includes('consumed')))
            assert.ok(shapeY.coverageCauses.length > 0, 'second target y of [x, y] = c{:} must preserve struct provenance')
        }

        // 4. Formal parameter with mixed struct + primitive callers reports conditional presence
        {
            const src = [
                'function out = mixedCallers()',
                "a = readOpt(struct('a', 1));",
                'b = readOpt(42);',
                'out = a + b;',
                'end',
                'function y = readOpt(cfg)',
                'if isstruct(cfg)',
                '    y = cfg.a;',
                'else',
                '    y = 0;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/mixedCallers.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'cfg', 0))
            assert.strictEqual(shape.fields.a.produced, 'conditional')
        }

        // 5. Persistent init-once guard preserves non-persistent local writes
        {
            const src = [
                'function out = initOnceLocal()',
                'persistent cache',
                'x = struct();',
                'if isempty(cache)',
                "    cache = struct('a', 1);",
                "    x = struct('c', 3);",
                'end',
                'out = x;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/initOnceLocal.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out', 1))
            assert.ok('c' in shape.fields, 'non-persistent write inside persistent init-once block must be preserved')
        }

        // 6. Multiline char literal does not concatenate across rows; mixed string/char array does not split char elements
        {
            const src = [
                'function out = charAndString()',
                "s = struct('ab', 1);",
                'for k = ["a", \'bc\']',
                '    s.(k) = 1;',
                'end',
                "ok = isfield(s, ['a'",
                "'b']);",
                'out = s;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/charAndString.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = s', 0))
            assert.ok(shape.coverageCauses.length > 0, 'mixed string/char loop and multiline char isfield must degrade conservatively')
            assert.ok(!('b' in shape.fields) && !('c' in shape.fields), 'mixed ["a", \'bc\'] must not split \'bc\' into single-char fields')
            const abUsage = await ws.query(uri, findPos(src, 'ab', 0))
            assert.strictEqual(abUsage.existenceChecks.length, 0, "multiline ['a'\\n'b'] must not concatenate into literal 'ab'")
        }
    })

    it('preserves soundness across struct-array concat, unmodeled branches, direct eval/load, sibling readers, whitespace calls, cell unwrap, CSL args, non-converged loops, and try/if throws', async () => {
        // C1: `[s1, s2]` struct-array concatenation must not drop downstream `arr(1).a` consumption
        {
            const src = [
                'function x = demo()',
                "s1 = struct('a', 1);",
                "s2 = struct('a', 2);",
                'arr = [s1, s2];',
                'x = arr(1).a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/concatDemo.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's1', 0))
            assert.ok(shape.coverageCauses.some(c => c.affects.includes('consumed')), 'concat [s1, s2] read via arr(1).a must not report complete/never-consumed')
            const usage = await ws.query(uri, findPos(src, "a', 1", 0))
            assert.ok(usage.coverageCauses.length > 0, 'findFieldPathUsages on s1.a must not silently exclude arr(1).a')
        }

        // C2: `branch_join.unmodeledAlternative` must not report complete or drop unmodeled loop branch fields
        {
            const src = [
                'function out = demo(cond)',
                "arr = repmat(struct('b', 2), 1, 2);",
                'if cond',
                "    out = struct('a', 1);",
                'else',
                '    for x = arr',
                '        out = x;',
                '    end',
                'end',
                'v = out.b;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/branchUnmodeled.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out.b', 0))
            assert.ok(shape.coverageCauses.length > 0, 'branch_join with unmodeledAlternative must stay partial in describeStructShape')
            const usage = await ws.query(uri, findPos(src, 'b;', 0))
            assert.ok(usage.coverageCauses.length > 0, 'branch_join with unmodeledAlternative must stay partial in findFieldPathUsages')
        }

        // C3: Direct `eval` invalidates numeric facts, switch/key-param specialization, struct guards, and `load` clears empty primitives
        {
            const evalNumericSrc = [
                'function s = demo()',
                'x = 1;',
                "eval('x = {1, 2};');",
                "s = struct('a', x);",
                'end'
            ].join('\n')
            const ws1 = makeWorkspace()
            const uri1 = ws1.addFile('/repo/evalNum.m', evalNumericSrc)
            const shape1 = await ws1.queryShape(uri1, findPos(evalNumericSrc, 's =', 0))
            assert.ok(shape1.coverageCauses.length > 0, 'eval mutating numeric var before struct() must not prove scalar/complete')

            const evalSwitchSrc = [
                'function s = main()',
                "s = makeByMode('a');",
                'end',
                'function s = makeByMode(mode)',
                "eval('mode = ''b'';');",
                'switch mode',
                "    case 'a', s = struct('fromA', 1);",
                "    case 'b', s = struct('fromB', 2);",
                'end',
                'end'
            ].join('\n')
            const ws2 = makeWorkspace()
            const uri2 = ws2.addFile('/repo/evalSwitch.m', evalSwitchSrc)
            const shape2 = await ws2.queryShape(uri2, findPos(evalSwitchSrc, 's =', 0))
            assert.ok('fromB' in shape2.fields || shape2.coverageCauses.length > 0, 'eval mutating switch param must prevent unsound switch specialization')

            const evalKeySrc = [
                'function main()',
                "readKey('a');",
                'end',
                'function x = readKey(k)',
                "eval('k = ''b'';');",
                "s = struct('a', 1, 'b', 2);",
                'x = s.(k);',
                'end'
            ].join('\n')
            const ws3 = makeWorkspace()
            const uri3 = ws3.addFile('/repo/evalKey.m', evalKeySrc)
            const shape3 = await ws3.queryShape(uri3, findPos(evalKeySrc, 's =', 0))
            assert.ok(shape3.coverageCauses.length > 0, 'eval mutating key param must disable static key specialization')

            const loadPrimSrc = [
                'function s = demo(cond)',
                'if cond',
                '    x = 1;',
                'end',
                "load('data.mat');",
                "s = struct('a', x);",
                'end'
            ].join('\n')
            const ws4 = makeWorkspace()
            const uri4 = ws4.addFile('/repo/loadPrim.m', loadPrimSrc)
            const shape4 = await ws4.queryShape(uri4, findPos(loadPrimSrc, 's =', 0))
            assert.ok(shape4.coverageCauses.length > 0, 'bare load after conditional primitive must not keep x as proven non-cell')
        }

        // C4: Sibling readers discovered from descendant writes and unbound params
        {
            const descSrc = [
                'function [x, y] = demoDesc()',
                's.a.b = 1;',
                't = s;',
                's.c = 2;',
                'x = s.a;',
                'y = t.a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/descSibling.m', descSrc)
            const usage = await ws.query(uri, findPos(descSrc, 'a;', 0))
            assert.ok(usage.readers.some(r => r.range.start.line === 5), 'must find sibling reader y = t.a after descendant write s.a.b = 1')

            const paramSrc = [
                'function [x, y] = demoParam(s)',
                't = s;',
                's.c = 2;',
                'x = s.a;',
                'y = t.a;',
                'end'
            ].join('\n')
            const uriP = ws.addFile('/repo/paramSibling.m', paramSrc)
            const usageP = await ws.query(uriP, findPos(paramSrc, 'a;', 0))
            assert.ok(usageP.readers.some(r => r.range.start.line === 4), 'must find sibling reader y = t.a from unbound param s')
        }

        // C5: Whitespace before `(` in calls, `isfield`, and `eval`
        {
            const src = [
                'function y = demo()',
                "s = struct('a', 1);",
                'helper (s);',
                "y = isfield (s, 'a');",
                'end',
                'function helper(p)',
                'v = p.a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/wsCall.m', src)
            const usage = await ws.query(uri, findPos(src, "a', 1", 0))
            assert.ok(usage.readers.some(r => r.range.start.line === 6), 'helper (s) with space before "(" must bind reader p.a')
            assert.ok(usage.existenceChecks.some(c => c.range.start.line === 3), 'isfield (s, \'a\') with space before "(" must record existence check')
        }

        // C6: Cell unwrap inside `if iscell(x)` preserves cell boundary in `findFieldPathUsages`
        {
            const src = [
                'function out = main()',
                "s = struct('a', 1);",
                'c = {s};',
                'out = unwrapCell(c);',
                'end',
                'function y = unwrapCell(x)',
                'if iscell(x)',
                '    y = x{1}.a;',
                'else',
                '    y = 0;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/cellUnwrap.m', src)
            const usage = await ws.query(uri, findPos(src, "a', 1", 0))
            assert.ok(
                usage.readers.some(r => r.range.start.line === 7) || usage.coverageCauses.length > 0,
                'findFieldPathUsages must find x{1}.a inside if iscell(x) guard'
            )
        }

        // C7: Struct-array CSL `arr.f` shifts subsequent varargin/parameter slots
        {
            const src = [
                'function x = main()',
                "arr = repmat(struct('f', 'a'), 1, 2);",
                "s = struct('a', 1, 'b', 2);",
                "x = readVar(s, arr.f, 'b');",
                'end',
                'function x = readVar(s, varargin)',
                'k = varargin{2};',
                'x = s.(k);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/cslShift.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's =', 0))
            assert.ok(shape.coverageCauses.length > 0, 'arr.f CSL before varargin slot must not prove k == \'b\' and report s.a never-consumed/complete')
        }

        // C8: Non-converged loop body taints intermediate versions read inside loop
        {
            const src = [
                'function demo()',
                "a = struct('secret', 1, 'v', 1);",
                "b = struct('v', 2);",
                "c = struct('v', 3);",
                "d = struct('v', 4);",
                "e = struct('v', 5);",
                'while true',
                '    x = e.v;',
                '    if shouldStop()',
                "        e = struct('end', 0);",
                '        break',
                '    end',
                '    e = d; d = c; c = b; b = a;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/nonConvLoop.m', src)
            const shapeE = await ws.queryShape(uri, findPos(src, 'e.v', 0))
            assert.ok(shapeE.coverageCauses.length > 0, 'in-loop e.v must carry loop_carried_taint when loop does not converge')
            const usageA = await ws.query(uri, findPos(src, "v', 1", 0))
            assert.ok(usageA.coverageCauses.length > 0, 'a.v entering non-converged shift chain must not report complete with 0 readers')
        }

        // C9: `try; if s; ... catch; s.b = 2; end` records implicit struct-condition throw
        {
            const src = [
                'function s = demo()',
                "s = struct('a', 1);",
                'try',
                '    if s',
                '        y = 1;',
                '    end',
                'catch',
                '    s.b = 2;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/tryIfStruct.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's =', 0))
            assert.ok('b' in shape.fields, 'catch block reached by throwing `if s` must be executed so field b is present')
        }
    })

    it('preserves soundness across handle-class fields, global dotted/merge escapes, nested callbacks, empty-array cell conversion, fileparts, indirect eval, continuations, jsonencode visitors, catch end, and open-world params', async () => {
        // H1: Handle class stored in a struct field (`w.box = Box(); h2 = w.box; h2.cfg.a = 2;`)
        {
            const boxSrc = [
                'classdef Box < handle',
                '    properties',
                '        cfg',
                '    end',
                '    methods',
                '        function obj = Box()',
                "            obj.cfg = struct('a', 1);",
                '        end',
                '    end',
                'end'
            ].join('\n')
            const demoSrc = [
                'function x = demo()',
                'w.box = Box();',
                'h2 = w.box;',
                'h2.cfg.a = 2;',
                'x = w.box.cfg.a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace({ pathMap: { Box: '/repo/Box.m' } })
            ws.addFile('/repo/Box.m', boxSrc)
            const demoUri = ws.addFile('/repo/handleField.m', demoSrc)
            const usage = await ws.query(demoUri, findPos(demoSrc, 'a;', 0))
            assert.ok(usage.coverageCauses.length > 0, 'aliasing handle from struct field w.box must mark w.box.cfg.a partial')
        }

        // H2: `global G; G.sub = localStruct;` and `struct_merge` into `global G`
        {
            const src = [
                'function publish()',
                'global G;',
                "localStruct = struct('secret', 1);",
                'G.sub = localStruct;',
                'end',
                'function x = consume()',
                'global G;',
                'x = G.sub.secret;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/globalDotted.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'localStruct', 0))
            assert.ok(shape.coverageCauses.some(c => c.affects.includes('consumed')), 'G.sub = localStruct must escape localStruct via global storage')
        }

        // H3: Nested-function shared var mutated via top-level helper and specialized key helper
        {
            const src = [
                'function y = outer(s)',
                'runHelper(@mutate);',
                'x = s.a;',
                "s = struct('z', 0);",
                'y = x;',
                '    function mutate()',
                '        s.extra = 99;',
                '    end',
                'end',
                'function runHelper(fn)',
                'fn();',
                'end',
                'function main()',
                "outer(struct('a', 1));",
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/nestedCb.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 's.a', 0))
            assert.ok(shape.coverageCauses.length > 0, 'top-level callback helper invoking nested mutator must taint shared var s')
        }

        // H4: Empty-array cell conversion, `fileparts` on cellstr, and `{arr.a}` on non-scalar parameter
        {
            const emptyCellSrc = [
                'function s = demo()',
                'a = [];',
                'a(1:2) = {1, 2};',
                "s = struct('x', a);",
                'end'
            ].join('\n')
            const ws1 = makeWorkspace()
            const uri1 = ws1.addFile('/repo/emptyCell.m', emptyCellSrc)
            const shape1 = await ws1.queryShape(uri1, findPos(emptyCellSrc, 's =', 0))
            assert.ok(shape1.coverageCauses.length > 0, 'a = []; a(1:2) = {1, 2}; converts a to cell so struct(\'x\', a) must not prove scalar/complete')

            const filepartsSrc = [
                'function s = demo()',
                "s = struct('dir', fileparts({'a/x.m', 'b/y.m'}));",
                'end'
            ].join('\n')
            const ws2 = makeWorkspace()
            const uri2 = ws2.addFile('/repo/filepartsCell.m', filepartsSrc)
            const shape2 = await ws2.queryShape(uri2, findPos(filepartsSrc, 's =', 0))
            assert.ok(shape2.coverageCauses.length > 0, 'fileparts on cellstr returns cell so struct() must not prove scalar/complete')

            const wrapCslSrc = [
                'function out = main()',
                "arr = repmat(struct('a', 1), 1, 2);",
                'out = wrap(arr);',
                'end',
                'function s = wrap(arr)',
                "s = struct('x', {arr.a});",
                'end'
            ].join('\n')
            const ws3 = makeWorkspace()
            const uri3 = ws3.addFile('/repo/wrapCsl.m', wrapCslSrc)
            const shape3 = await ws3.queryShape(uri3, findPos(wrapCslSrc, 'out =', 0))
            assert.ok(shape3.coverageCauses.length > 0, '{arr.a} in wrap(arr) called with 1x2 struct array must not prove scalar/complete')
        }

        // H5 + H6: `canProjectAsNonScalar` honors nodeTaints; indirect `feval('eval', ...)` taints workspace
        {
            const h5Src = [
                'function res = outer()',
                "s = struct('a', 1);",
                'runHelper(@mutate);',
                'sub = s.a;',
                "res = struct('v', sub);",
                '    function mutate()',
                '        s.a = {1, 2};',
                '    end',
                'end',
                'function runHelper(fn)',
                'fn();',
                'end'
            ].join('\n')
            const ws1 = makeWorkspace()
            const uri1 = ws1.addFile('/repo/h5Taint.m', h5Src)
            const shape1 = await ws1.queryShape(uri1, findPos(h5Src, 'res =', 0))
            assert.ok(shape1.coverageCauses.length > 0, 'projecting tainted s.a must not prune to proven primitive')

            const h6Src = [
                'function x = demo()',
                "s = struct('a', 1);",
                "feval('eval', 's.a = 2; s.b = 99;');",
                'x = s.a;',
                'end'
            ].join('\n')
            const ws2 = makeWorkspace()
            const uri2 = ws2.addFile('/repo/h6Feval.m', h6Src)
            const shape2 = await ws2.queryShape(uri2, findPos(h6Src, 's.a;', 0))
            assert.ok(shape2.coverageCauses.length > 0, "feval('eval', ...) must apply dynamic workspace mutation taint")
        }

        // H7 + M1: Comment after `...`, block comment `%{ ... %}` inside expression, and `catch end`
        {
            const contSrc = [
                'function y = demo(s)',
                'y = s ...',
                '% comment after continuation',
                '.a;',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uriC = ws.addFile('/repo/contComment.m', contSrc)
            const shapeC = await ws.queryShape(uriC, findPos(contSrc, 's ...', 0))
            assert.ok('a' in shapeC.fields && shapeC.fields.a.readers.length === 1, 'comment line after ... must keep statement intact so s.a is read')

            const blockSrc = [
                'function y = demo(s)',
                'y = (s.a + ...',
                '%{',
                's.fake_in_comment',
                '%}',
                '1);',
                'end'
            ].join('\n')
            const uriB = ws.addFile('/repo/blockComment.m', blockSrc)
            const shapeB = await ws.queryShape(uriB, findPos(blockSrc, 's.a', 0))
            assert.ok('a' in shapeB.fields && !('fake_in_comment' in shapeB.fields), 'block comment inside expression must not be parsed as live field read')

            const catchEndSrc = [
                'function s = demo()',
                "s = struct('a', 1);",
                'try',
                '    y = 1;',
                'catch end',
                'x = s.a;',
                'end'
            ].join('\n')
            const uriCE = ws.addFile('/repo/catchEnd.m', catchEndSrc)
            const usageCE = await ws.query(uriCE, findPos(catchEndSrc, "a', 1", 0))
            assert.ok(usageCE.readers.some(r => r.range.start.line === 5), '`catch end` must not treat `end` as catchVar and swallow x = s.a')
        }

        // H8 + M2 + M4: `jsonencode(transform(s))`, suffix dynamic overlap, and escaped-handle open-world param
        {
            const h8Src = [
                'function txt = demo()',
                "s = struct('a', 1, 'b', struct('c', 2));",
                'txt = jsonencode(transform(s));',
                'end',
                'function out = transform(x)',
                "out = struct('extra', 99);",
                'if isstruct(x)',
                '    fn = fieldnames(x);',
                '    for i = 1:numel(fn)',
                '        k = fn{i};',
                '        if isstruct(x.(k))',
                '            transform(x.(k));',
                '        end',
                '    end',
                'end',
                'end'
            ].join('\n')
            const ws1 = makeWorkspace()
            const uri1 = ws1.addFile('/repo/jsonVisitor.m', h8Src)
            const shape1 = await ws1.queryShape(uri1, findPos(h8Src, 'out =', 0))
            assert.ok(shape1.coverageCauses.some(c => c.affects.includes('consumed')), 'jsonencode(transform(s)) must not suppress consumption taint on synthesized out.extra')

            const m2ReadSrc = [
                'function x = readNested(s)',
                'x = s.b.c;',
                'end'
            ].join('\n')
            const m2MutateSrc = [
                'function mutateNested(outer, k)',
                'outer.a.b.(k) = 42;',
                'end'
            ].join('\n')
            const ws2 = makeWorkspace()
            const uri2 = ws2.addFile('/repo/readNested.m', m2ReadSrc)
            ws2.addFile('/repo/mutateNested.m', m2MutateSrc)
            const usage2 = await ws2.query(uri2, findPos(m2ReadSrc, 'c;', 0))
            assert.ok(usage2.coverageCauses.length > 0, 'outer.a.b.(k) = 42 must overlap s.b.c across suffix boundary')

            const m4Src = [
                'function main()',
                "foo(struct('a', 1));",
                "invoke(@foo, struct('a', struct('b', 2)));",
                'end',
                'function invoke(fn, arg)',
                'fn(arg);',
                'end',
                'function y = foo(s)',
                'sub = s.a;',
                'y = sub.b;',
                'end'
            ].join('\n')
            const ws3 = makeWorkspace()
            const uri3 = ws3.addFile('/repo/escapedHandle.m', m4Src)
            const shape3 = await ws3.queryShape(uri3, findPos(m4Src, 's.a', 0))
            assert.ok('b' in (shape3.fields.a?.children ?? {}) || shape3.coverageCauses.length > 0, 'escaped @foo handle must not suppress sub.b read via closed-world isPrimitiveField')
        }
    })

    it('treats bare builtins resolved inside matlabroot as unshadowed while keeping external and imported overrides shadowed', async () => {
        const src = [
            'function out = demo(x)',
            'if ~isnumeric(x)',
            "    error('bad');",
            'end',
            'g = complex(zeros(2, 2));',
            'g(:, 1) = x;',
            "out = struct('a', x, 'g', permute(g, [2, 1]));",
            'allowed = {\'a\', \'g\'};',
            'extra = setdiff(fieldnames(out), allowed);',
            'if ~isempty(extra)',
            "    error('extra');",
            'end',
            'end'
        ].join('\n')

        const pkgShadow = 'function y = setdiff(a, b)\ny = a;\nend\n'

        // 1. POSIX matlabroot: shipped toolbox builtins are NOT shadowed even when +pkg/setdiff.m triggers bare probing
        {
            const ws = makeWorkspace({
                matlabRoot: '/opt/matlab/R2026b',
                pathMap: {
                    setdiff: '/opt/matlab/R2026b/toolbox/matlab/ops/setdiff.m'
                }
            })
            ws.addFile('/repo/+pkg/setdiff.m', pkgShadow, 'pkg')
            const uri = ws.addFile('/repo/demo.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.deepStrictEqual(shape.coverageCauses, [], 'shipped POSIX matlabroot builtins must not be treated as shadowed')
        }

        // 2. Windows matlabroot: backslash canonicalFileKey prefix match must work identically
        {
            const ws = makeWorkspace({
                matlabRoot: 'C:\\Program Files\\MATLAB\\R2026b',
                pathMap: {
                    setdiff: 'C:\\Program Files\\MATLAB\\R2026b\\toolbox\\matlab\\ops\\setdiff.m'
                }
            })
            ws.addFile('C:\\repo\\+pkg\\setdiff.m', pkgShadow, 'pkg')
            const uri = ws.addFile('C:\\repo\\demo.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.deepStrictEqual(shape.coverageCauses, [], 'shipped Windows matlabroot builtins must not be treated as shadowed')
        }

        // 3. External third-party toolbox (including prefix-collision directory name) MUST remain shadowed
        {
            const ws = makeWorkspace({
                matlabRoot: '/opt/matlab/R2026b',
                pathMap: {
                    setdiff: '/opt/matlab/R2026b_custom/setdiff.m'
                }
            })
            ws.addFile('/repo/+pkg/setdiff.m', pkgShadow, 'pkg')
            const uri = ws.addFile('/repo/demo.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.ok(shape.coverageCauses.length > 0, 'external non-matlabroot override must still shadow setdiff')
        }

        // 4. Imported external override inside matlabroot path still shadows via import tier
        {
            const importedSrc = [
                'function out = demoImport(x)',
                'import ext.setdiff',
                "out = struct('a', 1);",
                "extra = setdiff(fieldnames(out), {'a'});",
                'if ~isempty(extra)',
                "    error('extra');",
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace({
                matlabRoot: '/opt/matlab/R2026b',
                pathMap: {
                    'ext.setdiff': '/opt/matlab/R2026b/toolbox/ext/+ext/setdiff.m'
                }
            })
            const uri = ws.addFile('/repo/demoImport.m', importedSrc)
            const shape = await ws.queryShape(uri, findPos(importedSrc, 'out = struct', 0))
            assert.ok(shape.coverageCauses.length > 0, 'explicitly imported override must remain shadowed even under matlabroot')
        }
    })

    it('preserves precision across branch-local arithmetic refinement, loop convergence, bracket concats, transpose arithmetic, multi-dim scalar cells, and frame-aware helper specialization', async () => {
        // 1. Branch-local arithmetic refinement (`k1Db` copy + join) and definite primitive local (`k1Lin`)
        //    plus lazy frame-aware `isDefiniteNonScalarStruct` allowing helper specialization
        {
            const src = [
                'function out = top(kDesiredDb)',
                "cfg = struct('delay', 2.0);",
                'out = caller(cfg, kDesiredDb);',
                'end',
                'function out = caller(cfg, kDesiredDb)',
                'tbl = makeTable(0.0, 5.0, kDesiredDb);',
                "v = optionalField(cfg, 'delay', tbl.defaultDelay);",
                "out = struct('delay', v, 'k1', tbl.k1Db, 'kLin', tbl.kFactorLin);",
                'end',
                'function tbl = makeTable(delaysSec, defaultDelay, kDesiredDb)',
                'kLinVec = zeros(1, 2);',
                'kDefaultLin = 1 / (2 * 0.5);',
                'if isempty(kDesiredDb)',
                '    k1Db = NaN;',
                '    k1Lin = kDefaultLin;',
                'else',
                '    kLinVec(1) = 10^(kDesiredDb / 10);',
                '    k1Db = kDesiredDb;',
                '    k1Lin = 10^(kDesiredDb / 10);',
                'end',
                "tbl = struct('delays', delaysSec, 'defaultDelay', defaultDelay, 'kFactorLin', k1Lin, 'k1Db', k1Db, 'kVec', kLinVec);",
                'end',
                'function val = optionalField(source, fieldName, defaultVal)',
                'if isfield(source, fieldName) && ~isempty(source.(fieldName))',
                '    val = source.(fieldName);',
                'else',
                '    val = defaultVal;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace({ eagerInstantiateNodeLimit: 0 })
            const uri = ws.addFile('/repo/tablesFlow.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.deepStrictEqual(shape.coverageCauses, [], 'lazy frame-aware scalar struct + branch-local arithmetic refinement must keep helper specialization complete')
        }

        // 2. Arithmetic inside a loop converges without loop_carried_taint and does not refine across 0-iteration exit
        {
            const src = [
                'function out = loopArith(n, x)',
                "s = struct('a', 1);",
                'acc = 0;',
                'for i = 1:n',
                '    acc = acc + (x + 1);',
                'end',
                "out = struct('v', s.a, 'x', x);",
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/loopArith.m', src)
            const usage = await ws.query(uri, findPos(src, "a', 1", 0))
            assert.deepStrictEqual(usage.coverageCauses, [], 'untouched struct must not pick up loop_carried_taint from arithmetic inside loop')
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.ok(shape.coverageCauses.length > 0, '0-iteration-possible loop must NOT refine x as proven non-cell after the loop')
        }

        // 3. Validated numeric bracket concats (`[val, val]`, `[val(1), val(2)]`), relational ops,
        //    multi-dim scalar cell indexing (`cases{k, 1}`), and postfix transpose inside arithmetic (`(0:3).' * 2`)
        {
            const src = [
                'function out = numericPatterns(val, n)',
                'if ~isnumeric(val)',
                "    error('bad');",
                'end',
                'if isscalar(val)',
                '    b = [val, val];',
                'else',
                '    b = [val(1), val(2)];',
                'end',
                'ok = b(1) <= b(2);',
                'cases = {uint8(1), int8(2); uint16(3), uint8(4)};',
                'out = struct();',
                'for k = 1:size(cases, 1)',
                "    rec = struct('a', cases{k, 1}, 'b', cases{k, 2}, 'bounds', b, 'ok', ok);",
                '    out.delay = rec.a;',
                'end',
                "symIdx = out.delay / 2 + (0:3).' * 2 + 1;",
                'out.n = numel(symIdx);',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/numericPatterns.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.deepStrictEqual(shape.coverageCauses, [], 'validated bracket concats, relational ops, 2D scalar cell indexing, and (0:3).\' arithmetic must stay complete')
        }

        // 4. Soundness guard: try-block arithmetic and short-circuit arithmetic still preserve potential cell/struct inputs
        {
            const src = [
                'function out = unsoundGuards(flag, x)',
                'if flag && (x + 1 > 0)',
                '    y = 1;',
                'end',
                'try',
                '    z = x + 1;',
                'catch',
                "    out = struct('a', x);",
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/unsoundGuards.m', src)
            const shape = await ws.queryShape(uri, findPos(src, 'out = struct', 0))
            assert.ok(shape.coverageCauses.length > 0, 'short-circuit and try-block arithmetic must not prove x non-cell in catch')
        }

        // 5. Soundness guard: bare paren write on complex(zeros) stays numeric, while `a = []; a(1:2) = {1, 2}` stays non-scalar
        {
            const src = [
                'function [good, bad] = numericWrite(v)',
                'g = complex(zeros(2, 2));',
                'g(:, 1) = v;',
                "good = struct('g', g);",
                'a = [];',
                'a(1:2) = {1, 2};',
                "bad = struct('a', a);",
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/numericWrite.m', src)
            const goodShape = await ws.queryShape(uri, findPos(src, 'good = struct', 0))
            assert.deepStrictEqual(goodShape.coverageCauses, [], 'paren write into complex(zeros) stays numeric and scalar')
            const badShape = await ws.queryShape(uri, findPos(src, 'bad = struct', 0))
            assert.ok(badShape.coverageCauses.length > 0, 'empty [] converted to cell by paren write must not prove scalar struct')
        }

        // 6. MemoizedValue stays active alongside inline arrayfun/cellfun lambdas and clean captured evalc,
        //    while dynamic cellfun(fn, ...) still disables memoization soundly
        {
            const helperSrc = [
                'function out = helper()',
                "out = struct('v', 1);",
                'end'
            ].join('\n')
            const memoStore = [
                'function varargout = store(action, varargin)',
                'persistent dict',
                'if isempty(dict), dict = struct(); end',
                'switch action',
                "case 'put'",
                '    ns = char(varargin{1});',
                '    key = varargin{2};',
                '    data = varargin{3};',
                '    if ~isfield(dict, ns), dict.(ns) = fresh(); end',
                '    bucket = dict.(ns);',
                '    at = locate(bucket.names, key);',
                '    if at > 0',
                '        bucket.items{at} = data;',
                '    else',
                '        bucket.names{end+1} = key;',
                '        bucket.items{end+1} = data;',
                '    end',
                '    dict.(ns) = bucket;',
                "case 'get'",
                '    ns = char(varargin{1});',
                '    key = varargin{2};',
                '    bucket = dict.(ns);',
                '    at = locate(bucket.names, key);',
                '    if at > 0',
                '        data = bucket.items{at};',
                '        varargout = {true, data};',
                '    else',
                '        varargout = {false, []};',
                '    end',
                'end',
                'end',
                'function b = fresh()',
                "b = struct('names', {{}}, 'items', {{}});",
                'end',
                'function ix = locate(keys, query)',
                'ix = 0;',
                'for i = numel(keys):-1:1',
                '    if same(keys{i}, query)',
                '        ix = i;',
                '        return',
                '    end',
                'end',
                'end',
                'function ok = same(left, right)',
                'count = numel(left);',
                'if count ~= numel(right)',
                '    ok = false;',
                '    return',
                'end',
                'for j = 1:count',
                '    a = left{j};',
                '    b = right{j};',
                '    if ~strcmp(class(a),class(b)) || ~isequal(size(a),size(b)) || ...',
                '            isreal(a) ~= isreal(b) || ~isequaln(a,b)',
                '        ok = false;',
                '        return',
                '    end',
                'end',
                'ok = true;',
                'end'
            ].join('\n')
            const baseSrc = [
                'function s = sample(k, vals, fn)',
                'nums = arrayfun(@(x) x + 1, vals);',
                "evalc('pkg.helper()');",
                's = struct();',
                's.waveform = build(k);',
                's.count = numel(nums);',
                'end',
                'function result = build(k)',
                'key = {k};',
                "[hit, cached] = store('get', 'wave', key);",
                'if hit',
                '    result = cached;',
                '    return',
                'end',
                "result = struct('rate', 1);",
                "store('put', 'wave', key, result);",
                'end',
                memoStore
            ].join('\n')
            const wsClean = makeWorkspace({ pathMap: { 'pkg.helper': '/repo/+pkg/helper.m' } })
            wsClean.addFile('/repo/+pkg/helper.m', helperSrc, 'pkg')
            const uriClean = wsClean.addFile('/repo/sample.m', baseSrc)
            const shapeClean = await wsClean.queryShape(uriClean, findPos(baseSrc, 's.waveform', 0))
            assert.strictEqual(
                shapeClean.fields.waveform.status,
                'complete',
                'inline arrayfun lambda and clean captured evalc must keep MemoizedValue guarded hit narrowing active'
            )

            const dynSrc = baseSrc.replace('nums = arrayfun(@(x) x + 1, vals);', 'nums = cellfun(fn, vals);')
            const wsDyn = makeWorkspace({ pathMap: { 'pkg.helper': '/repo/+pkg/helper.m' } })
            wsDyn.addFile('/repo/+pkg/helper.m', helperSrc, 'pkg')
            const uriDyn = wsDyn.addFile('/repo/sample.m', dynSrc)
            const shapeDyn = await wsDyn.queryShape(uriDyn, findPos(dynSrc, 's.waveform', 0))
            assert.strictEqual(
                shapeDyn.fields.waveform.status,
                'partial',
                'dynamic cellfun(fn, vals) must still conservatively open MemoizedValue'
            )
        }

        // 7. iterationLocals stays intact for loops when an unrelated eval(dyn) is outside the loop
        {
            const src = [
                'function out = loopAfterEval(dyn, n)',
                'eval(dyn);',
                "out = struct('a', 1);",
                'for k = 1:n',
                '    tmp = struct();',
                '    tmp.v = k;',
                '    y = tmp.v;',
                'end',
                'end'
            ].join('\n')
            const ws = makeWorkspace()
            const uri = ws.addFile('/repo/loopAfterEval.m', src)
            const usage = await ws.query(uri, findPos(src, 'v = k', 0))
            assert.ok(usage.readers.length === 1, 'iteration-local struct read inside clean loop must resolve even when eval(dyn) precedes loop')
        }
    })
})
