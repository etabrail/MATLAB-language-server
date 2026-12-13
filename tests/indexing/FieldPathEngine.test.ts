// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { Position, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import { ExternalClassMetadataProvider } from '../../src/indexing/ClassHierarchyIndex'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import {
    FieldPathEngineDependencies,
    findFieldPathUsages
} from '../../src/indexing/FieldPathEngine'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

type RangeTuple = [number, number, number, number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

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

/**
 * Automatically builds minimal CodeInfo for simple function-only MATLAB test fixtures by scanning
 * `function ...` headers and local variable assignments (mirroring MATLAB's MTree scope boundaries).
 */
function autoCodeInfoForFunctions (source: string, pkg = '', extra: Partial<CodeInfo> = {}): CodeInfo {
    const lines = source.split('\n')
    const fnStarts: Array<{ line: number, name: string, nameCol: number, inputs: string[], outputs: string[] }> = []

    for (let li = 0; li < lines.length; li++) {
        const m = /^\s*function\s+(?:(?:\[([^\]]*)\]|([A-Za-z]\w*))\s*=\s*)?([A-Za-z]\w*)(?:\s*\(([^)]*)\))?/.exec(lines[li])
        if (m != null) {
            const name = m[3]
            const nameCol = lines[li].indexOf(name, lines[li].indexOf('function') + 8)
            const outRaw = m[1] ?? m[2] ?? ''
            const outputs = outRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            const inRaw = m[4] ?? ''
            const inputs = inRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            fnStarts.push({ line: li, name, nameCol, inputs, outputs })
        }
    }

    const functionScopes: RawFunctionInfo[] = []
    for (let i = 0; i < fnStarts.length; i++) {
        const cur = fnStarts[i]
        const endLine = i + 1 < fnStarts.length ? fnStarts[i + 1].line - 1 : lines.length - 1
        const varDefs: RawFunctionInfo['variableDefinitions'] = []
        const unboundRefs: RawFunctionInfo['functionOrUnboundReferences'] = []

        for (let li = cur.line + 1; li <= endLine; li++) {
            const assignMatch = /^\s*([A-Za-z]\w*)\s*=(?!=)/.exec(lines[li])
            if (assignMatch != null) {
                const vName = assignMatch[1]
                const col = lines[li].indexOf(vName)
                varDefs.push({
                    name: vName,
                    range: [li, col, li, col + vName.length],
                    components: [{ name: vName, range: [li, col, li, col + vName.length] }]
                })
            }
            for (const builtin of ['eval', 'evalc', 'evalin', 'assignin', 'run']) {
                const re = new RegExp(`\\b${builtin}\\b`, 'g')
                let bm = re.exec(lines[li])
                while (bm != null) {
                    unboundRefs.push({
                        name: builtin,
                        range: [li, bm.index, li, bm.index + builtin.length],
                        components: [{ name: builtin, range: [li, bm.index, li, bm.index + builtin.length] }]
                    })
                    bm = re.exec(lines[li])
                }
            }
        }

        functionScopes.push(makeRawFunction(
            cur.name,
            [cur.line, cur.nameCol, cur.line, cur.nameCol + cur.name.length],
            [cur.line, 0, endLine, lines[endLine].length],
            {
                inputArgs: cur.inputs,
                outputArgs: cur.outputs,
                variableDefinitions: varDefs,
                functionOrUnboundReferences: unboundRefs
            }
        ))
    }

    return makeCodeInfo({
        package: pkg,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes
        },
        ...extra
    })
}

function makeWorkspace (options: {
    pathMap?: Record<string, string>
    externalMetadata?: Record<string, { name: string, isSealed?: boolean, transitiveSuperclasses?: string[] }>
} = {}) {
    const fileInfoIndex = new FileInfoIndex()
    const documentManager = new TextDocuments(TextDocument)
    const eligibleKeys = new Set<string>()
    const pathMap = options.pathMap ?? {}
    const workspaceUris = new Set<string>()

    const addFile = (fsPath: string, source: string, pkg = '', customCodeInfo?: CodeInfo): string => {
        const uri = toCanonicalFileUri(fsPath)
        const ci = customCodeInfo ?? autoCodeInfoForFunctions(source, pkg)
        fileInfoIndex.parseAndStoreCodeInfo(uri, ci, source)
        const key = canonicalFileKey(uri)
        eligibleKeys.add(key)
        workspaceUris.add(key)
        return uri
    }

    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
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
                        allowedSubclasses: null,
                        directSuperclasses: [],
                        transitiveSuperclasses: meta.transitiveSuperclasses ?? [],
                        abstractMethods: [],
                        concreteMethods: [],
                        abstractProperties: [],
                        concreteProperties: [],
                        events: [],
                        enumerations: []
                    }
                }
            }
            return { status: 'not_found', className }
        }
    }

    const deps: FieldPathEngineDependencies = {
        fileInfoIndex,
        documentManager,
        pathResolver,
        externalMetadataProvider,
        pathEpoch: 1,
        isUriInWorkspace: (uri: string) => workspaceUris.has(canonicalFileKey(uri)),
        inheritNestedImports: true
    }

    const query = async (uri: string, pos: Position) => await findFieldPathUsages({
        targetUri: uri,
        position: pos,
        eligibleKeys,
        failedFiles: [],
        skippedFiles: [],
        missingReleaseEnv: false,
        deps
    })

    return { addFile, query, deps, eligibleKeys }
}

describe('FieldPathEngine (Wave 9a Soundness & jam-da Fixtures)', () => {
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
        assert.strictEqual(res.status, 'complete', `Unexpected status: ${res.reason} | unresolved=${JSON.stringify(res.unresolvedCandidates)}`)
        assert.strictEqual(res.producers.status, 'complete')
        assert.strictEqual(res.readers.status, 'complete')
        assert.strictEqual(res.existenceChecks.status, 'complete')

        // Single producer from iqScenarioConfig.m (disjoint meta.channel is NOT included!)
        assert.strictEqual(res.producers.items.length, 1)
        assert.strictEqual(res.producers.items[0].uri, cfgUri)
        assert.strictEqual(res.producers.items[0].range.start.line, 3)

        // Single reader at line 4 (disjoint meta.channel read at line 7 is NOT included!)
        assert.strictEqual(res.readers.items.length, 1)
        assert.strictEqual(res.readers.items[0].uri, genUri)
        assert.strictEqual(res.readers.items[0].range.start.line, 4)

        // Single existence check at line 1
        assert.strictEqual(res.existenceChecks.items.length, 1)
        assert.strictEqual(res.existenceChecks.items[0].range.start.line, 1)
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
        assert.strictEqual(rCfg.status, 'complete')
        assert.deepStrictEqual(rCfg.producers.items.map(p => p.range.start.line), [2])
        assert.deepStrictEqual(rCfg.readers.items.map(r => r.range.start.line), [3])

        // Querying v2 = cfgNoGuard.waveform.guardSymbols sees ONLY line 5 as producer and line 6 as reader
        const rNoGuard = await ws.query(uri, findPos(src, 'guardSymbols', 3))
        assert.strictEqual(rNoGuard.status, 'complete')
        assert.deepStrictEqual(rNoGuard.producers.items.map(p => p.range.start.line), [5])
        assert.deepStrictEqual(rNoGuard.readers.items.map(r => r.range.start.line), [6])

        // Linear intermediate version counterexample: querying `s` after `s.b = 2` (at `y = s` / `y.a`)
        // must NOT pull earlier `x = s` reads into `y`'s version-preserving slice!
        // Note: querying `y.a` is a leaf query (s.b is disjoint from `a`), whereas querying intermediate `s.b` vs `s` stops at overlapping `s.b = 2`.
        const rY = await ws.query(linUri, findPos(linearSrc, 'b', 0))
        assert.strictEqual(rY.status, 'complete')
        assert.deepStrictEqual(rY.producers.items.map(p => p.range.start.line), [5])
        assert.strictEqual(rY.readers.items.some(r => r.range.start.line === 4), false)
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
        assert.strictEqual(res.status, 'complete', `Unexpected status: ${res.reason} | unresolved=${JSON.stringify(res.unresolvedCandidates)}`)
        assert.strictEqual(res.producers.items.length, 1)
        assert.strictEqual(res.producers.items[0].uri, testUri)
        assert.strictEqual(res.producers.items[0].range.start.line, 3)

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
        assert.strictEqual(resKill.producers.items.some(p => p.range.start.line === 2), false)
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
        assert.strictEqual(res.producers.status, 'complete', `Unexpected producer status: ${res.producers.reasons.join('; ')} | unresolved=${JSON.stringify(res.unresolvedCandidates)}`)
        assert.strictEqual(res.producers.items.length, 1)
        assert.strictEqual(res.producers.items[0].uri, modelUri)
        assert.strictEqual(res.producers.items[0].range.start.line, 2)
        // existenceChecks is partial because validateModel calls fieldnames(expected)
        assert.strictEqual(res.existenceChecks.status, 'partial')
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

        // Querying 'overlapFraction' at getField call site resolves producer in main.m + helper_read + helper_existence_check!
        const resGet = await ws.query(jUri, findPos(jammerSrc, 'overlapFraction', 0))
        assert.strictEqual(resGet.producers.status, 'complete', `Unexpected producer status: ${resGet.producers.reasons.join('; ')} | unresolved=${JSON.stringify(resGet.unresolvedCandidates)}`)
        assert.strictEqual(resGet.producers.items.length, 1)
        assert.strictEqual(resGet.producers.items[0].uri, mUri)
        assert.ok(resGet.readers.items.some(r => r.syntaxKind === 'helper_read' && r.viaHelper === 'generateJammerBatch/getField'))
        assert.ok(resGet.existenceChecks.items.some(e => e.syntaxKind === 'helper_existence_check' && e.viaHelper === 'generateJammerBatch/getField'))

        // Querying cfg.jammer.tone at copyConfiguredKnobs sees helper_read + helper_existence_check AND dynamic taint from copyKnobs!
        const resKnobs = await ws.query(nUri, findPos(normSrc, 'tone', 0))
        assert.ok(resKnobs.readers.items.some(r => r.syntaxKind === 'helper_read' && r.viaHelper === 'normalizeSpec/copyConfiguredKnobs'))
        assert.ok(resKnobs.existenceChecks.items.some(e => e.syntaxKind === 'helper_existence_check' && e.viaHelper === 'normalizeSpec/copyConfiguredKnobs'))
        assert.strictEqual(resKnobs.readers.status, 'partial')
        assert.strictEqual(resKnobs.existenceChecks.status, 'partial')
    })

    it('keeps backward-only producer status complete on iqScenarioModel while flagging forward dynamic writes, and separates independent jsondecode vs dependent externalIdentity', async () => {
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

        // Cursor on model.name WRITE at line 4:
        // - producers.status MUST stay 'complete' (backward-only; forward dynamic write mut.(fn) does NOT contaminate producers!)
        // - schema = jsondecode(fileread(...)) is independent_external_api and does NOT cause false noise!
        // - readers.status is 'partial' because of downstream mut.(fn) dynamic write on copy!
        const r1 = await ws.query(u1, findPos(src, 'name', 2))
        assert.strictEqual(r1.producers.status, 'complete')
        assert.strictEqual(r1.producers.items.length, 1)
        assert.strictEqual(r1.readers.status, 'partial')
        assert.strictEqual(r1.unresolvedCandidates.some(c => c.expression.includes('schema.name')), false)

        // Dependent external API `externalIdentity(cfg)` must NOT be treated as disjoint!
        const r2 = await ws.query(u2, findPos(depSrc, 'alpha', 1))
        assert.strictEqual(r2.producers.status, 'partial')
        assert.ok(r2.unresolvedCandidates.some(c => c.kind === 'unresolved_call_edge'))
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
        assert.strictEqual(rBad.producers.status, 'partial')
        assert.ok(rBad.unresolvedCandidates.some(c => c.kind === 'non_scalar_indexing'))

        const ws2 = makeWorkspace()
        const u2 = ws2.addFile('/repo/testRmAndOrder.m', rmAndOrderSrc)
        // orderfields preserves provenance cleanly (complete!) with both unconditional & conditional producers
        const rOrd = await ws2.query(u2, findPos(rmAndOrderSrc, 'version', 2))
        assert.strictEqual(rOrd.status, 'complete')
        assert.strictEqual(rOrd.producers.items.length, 2)
        assert.strictEqual(rOrd.producers.items.filter(p => p.conditional).length, 1)
        // rmfield kills cfoPolicy for `gone = stripped.cfoPolicy`
        const rGone = await ws2.query(u2, findPos(rmAndOrderSrc, 'cfoPolicy', 2))
        assert.strictEqual(rGone.producers.items.length, 0)
        // Cursor directly on rmfield key `'cfoPolicy'` selects pre-kill `(base, ['cfoPolicy'])` and finds the producer!
        const rPreKill = await ws2.query(u2, findPos(rmAndOrderSrc, 'cfoPolicy', 1))
        assert.strictEqual(rPreKill.producers.items.length, 1)

        // Per-call-site relational summary isolation: r1.k sees ONLY s1 (line 4), NOT s2 (line 5)!
        const ws3 = makeWorkspace()
        const u3 = ws3.addFile('/repo/testIsolation.m', isoSrc)
        const rIso = await ws3.query(u3, findPos(isoSrc, 'k', 2))
        assert.strictEqual(rIso.producers.status, 'complete', `Unexpected producer status: ${rIso.producers.reasons.join('; ')} | unresolved=${JSON.stringify(rIso.unresolvedCandidates)}`)
        assert.deepStrictEqual(rIso.producers.items.map(p => p.range.start.line), [4])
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
        const rObj = await wsObj.query(uObj, findPos(objSrc, 'State', 0))
        assert.strictEqual(rObj.status, 'unsupported')
        assert.ok((rObj.reason ?? '').includes('RandStream'))

        const wsEval = makeWorkspace()
        const uEval = wsEval.addFile('/repo/evalCaller.m', evalSrc)
        const rEval = await wsEval.query(uEval, findPos(evalSrc, 'x', 1))
        assert.strictEqual(rEval.status, 'partial')
        assert.ok(rEval.unresolvedCandidates.some(c => c.kind === 'eval_or_assignin_taint'))

        // Recursive cycle terminates cleanly via memoization and reports partial
        const wsRec = makeWorkspace()
        const uRec = wsRec.addFile('/repo/rec.m', recSrc)
        const rRec = await wsRec.query(uRec, findPos(recSrc, 'a', 0))
        assert.strictEqual(rRec.status, 'partial')

        // Mutated persistent store reports mutated_persistent_storage
        const wsCache = makeWorkspace()
        const uCache = wsCache.addFile('/repo/cacheStore.m', cacheSrc)
        const rCache = await wsCache.query(uCache, findPos(cacheSrc, 'alpha', 1))
        assert.strictEqual(rCache.status, 'partial')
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
        assert.strictEqual(rLoop.status, 'partial')
        assert.strictEqual(rLoop.producers.status, 'partial')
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
        assert.strictEqual(rBreak.producers.status, 'complete')
        const breakProdLines = rBreak.producers.items.map(p => p.range.start.line)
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
        const tryProdLines = rTry.producers.items.map(p => p.range.start.line)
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
        assert.strictEqual(rMixed.producers.items.length, 1)
        assert.strictEqual(rMixed.producers.items[0].range.start.line, 1)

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
        assert.strictEqual(rBase.producers.status, 'partial')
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
        assert.ok(rGf.readers.items.some(r => r.range.start.line === 2), `Expected k.a reader at line 2: ${JSON.stringify(rGf.readers.items)}`)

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
        assert.strictEqual(rNested.readers.status, 'partial', 'Fresh root holding unknown nested param must NOT be proven disjoint')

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
        assert.strictEqual(rSfU.producers.status, 'partial', 'Unlinked setfield write must downgrade producers to partial')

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
        assert.strictEqual(rAnc.status, 'complete')
        assert.ok(rAnc.readers.items.some(r => r.range.start.line === 4 && r.matchRole === 'ancestor_access'))
        assert.ok(rAnc.existenceChecks.items.some(e => e.range.start.line === 3 && e.matchRole === 'ancestor_access'))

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
        assert.strictEqual(rPersArg.producers.status, 'partial')
        assert.ok(rPersArg.unresolvedCandidates.some(c => c.kind === 'mutated_persistent_storage'))

        // #12: Script dotted write is NOT treated as fresh local struct
        const scrWriteSrc = [
            'cfg.foo = 1;',
            'x = cfg.bar;'
        ].join('\n')
        const wsScr = makeWorkspace()
        const uScr = wsScr.addFile('/repo/scrWrite.m', scrWriteSrc)
        const rScr = await wsScr.query(uScr, findPos(scrWriteSrc, 'bar', 0))
        assert.strictEqual(rScr.producers.status, 'partial')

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
        assert.strictEqual(rBare.producers.status, 'complete')
        assert.deepStrictEqual(rBare.producers.items.map(p => p.range.start.line), [9])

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
        assert.strictEqual(rBefore.producers.status, 'complete')
        assert.strictEqual(rBefore.readers.status, 'partial')
        const afterPos = findPos(nonRetroSrc, 'v2 = s.a;', 0)
        const rAfter = await wsEvalOrd.query(uEvalOrd, Position.create(afterPos.line, afterPos.character + 7))
        assert.strictEqual(rAfter.producers.status, 'partial')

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
        assert.strictEqual(rOpFoo.readers.status, 'partial', 'Operator overload plus(a, b) reading a.foo must NOT be suppressed as disjoint')
        // Normal instance method `readMax(obj)` reading `obj.bar` IS proven non-struct -> `s.bar` stays complete!
        const rOpBar = await wsOp.query(uOp, findPos(callerOpSrc, 'bar', 1))
        assert.strictEqual(rOpBar.readers.status, 'complete', `Normal classdef method obj.bar should remain disjoint: ${rOpBar.readers.reasons.join('; ')}`)
        // Direct query on `obj.bar` inside classdef method returns unsupported
        const rDirectObj = await wsOp.query(uBox, findPos(clsOpSrc, 'bar', 0))
        assert.strictEqual(rDirectObj.status, 'unsupported')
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
        assert.strictEqual(rSpecPers.producers.status, 'partial')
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
        assert.strictEqual(rDirGlob.producers.status, 'partial')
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
        assert.strictEqual(rDotH.producers.status, 'complete')
        assert.deepStrictEqual(rDotH.producers.items.map(p => p.range.start.line), [3])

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
        const rMultiH = await wsMultiH.query(uMultiH, Position.create(mhPos.line, mhPos.character + 9))
        assert.strictEqual(rMultiH.status, 'unsupported')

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
        assert.ok(rDynLhs.readers.items.some(r => r.range.start.line === 2), `Expected keys.b reader at line 2: ${JSON.stringify(rDynLhs.readers.items)}`)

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
        assert.strictEqual(rHop.producers.status, 'complete')
        assert.deepStrictEqual(rHop.producers.items.map(p => p.range.start.line), [1])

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
        assert.strictEqual(rTwoTry.producers.status, 'partial')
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
        assert.strictEqual(rGfH.status, 'complete', `Expected complete for literal-only getfield helper: ${rGfH.reason} | ${JSON.stringify(rGfH.unresolvedCandidates)}`)
        assert.ok(rGfH.readers.items.some(r => r.syntaxKind === 'helper_read'))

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
        assert.strictEqual(rXor.readers.status, 'partial')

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
        const rMixT = await wsMixT.query(uMixT, Position.create(mixTPos.line, mixTPos.character + 1))
        assert.strictEqual(rMixT.status, 'unsupported')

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
        assert.strictEqual(rCondRet.status, 'complete')
        assert.strictEqual(rCondRet.readers.items.length, 1)
        assert.ok(rCondRet.readers.items[0].expression.includes('s.y'))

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
        assert.strictEqual(rAssignThrow.status, 'complete')
        assert.strictEqual(rAssignThrow.producers.items.length, 1)
        assert.strictEqual(rAssignThrow.readers.items.length, 0)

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
        assert.strictEqual(rMultiCall.status, 'complete', `Expected complete: ${rMultiCall.reason} | ${JSON.stringify(rMultiCall.unresolvedCandidates)}`)
        assert.strictEqual(rMultiCall.readers.items.length, 1)
        assert.ok(rMultiCall.readers.items[0].expression.includes('k.b'))
    })
})
