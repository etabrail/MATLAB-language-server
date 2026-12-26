// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    Position,
    Range,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    describeStructShape,
    FieldPathEngineDependencies,
    FieldPathUsageAnalysis,
    findFieldPathUsages,
    StructShapeAnalysis
} from '../../src/indexing/FieldPathEngine'
import FileInfoIndex, { CodeInfo, MatlabFunctionScopeInfo } from '../../src/indexing/FileInfoIndex'
import {
    collectOwnedScopes,
    findAnonymousLambdaParamAtPosition,
    SourceIndex
} from '../../src/indexing/MatlabSourceRecovery'
import { ClassNameResolutionDeps, resolveStaticReceiverClass } from '../../src/indexing/StaticReceiverTypeResolver'
import parseMda from '../../src/mvm/MdaParser'
import FoldingSupportProvider from '../../src/providers/folding/FoldingSupportProvider'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import {
    hasUtf8Bom,
    lspPositionToAnalysisPosition,
    shiftLineZeroRangeForBom,
    shiftWorkspaceEditForOpenBom
} from '../../src/utils/PositionUtils'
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
    readonly queryShape: (uri: string, pos: Position) => Promise<StructShapeAnalysis>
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
        assert.strictEqual(res.outcome, 'analyzed', 'Expected field-path usage analysis, got unsupported')
        return res as FieldPathUsageAnalysis
    }

    const queryShape = async (uri: string, pos: Position): Promise<StructShapeAnalysis> => {
        const res = await describeStructShape({
            targetUri: uri,
            position: pos,
            maxDepth: 4,
            siteMode: 'sampled',
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            deps
        })
        assert.strictEqual(res.outcome, 'analyzed', 'Expected struct shape analysis, got unsupported')
        return res as StructShapeAnalysis
    }

    return { uris, query, queryShape }
}

describe('Round 5 soundness, BOM alignment, and runtime regressions', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('does not treat element-wise | with potentially empty operand as enforcing required isfield', async () => {
        const src = [
            'function check(s, flags)',
            "if flags | ~isfield(s, 'opt')",
            "    error('missing');",
            'end',
            'end'
        ].join('\n')
        const ws = makeFieldEngineWorkspace([{ uri: 'file:///repo/check.m', source: src }])
        const shape = await ws.queryShape(ws.uris[0], findPos(src, 's', 0))
        assert.notStrictEqual(shape.fields.opt?.consumed, 'required')
    })

    it('still proves required isfield for scalar-logical ~isfield | ~isfield guards', async () => {
        const src = [
            'function check(s)',
            "if ~isfield(s, 'a') | ~isfield(s, 'b')",
            "    error('missing');",
            'end',
            'end'
        ].join('\n')
        const ws = makeFieldEngineWorkspace([{ uri: 'file:///repo/checkScalar.m', source: src }])
        const shape = await ws.queryShape(ws.uris[0], findPos(src, 's', 0))
        assert.strictEqual(shape.fields.a?.consumed, 'required')
        assert.strictEqual(shape.fields.b?.consumed, 'required')
    })

    it('does not assume non-cell for struct() member validated without singleton-cell wrapper', async () => {
        const src = [
            'function out = example(x)',
            "check(struct('input', x));",
            "out = struct('val', x);",
            'end',
            'function check(req)',
            "r = struct('n', req.input);",
            'if ~valid(r)',
            "    error('invalid');",
            'end',
            'end',
            'function ok = valid(a)',
            'ok = isnumeric(a.n) && isscalar(a.n);',
            'end'
        ].join('\n')
        const ws = makeFieldEngineWorkspace([{ uri: 'file:///repo/example.m', source: src }])
        const shape = await ws.queryShape(ws.uris[0], findPos(src, 'out', 0))
        assert.ok(shape.coverageCauses.length > 0 || shape.status !== 'complete',
            'Unwrapped struct() validation must not prove x is non-cell for downstream struct() expansion')
    })

    it('propagates non-logical struct argument from later caller to earlier try/if callee on pass 1', async () => {
        const src = [
            'function v = a_helper(flag)',
            "s = struct('x', 1);",
            "t = struct('x', 2);",
            'v = 0;',
            'try',
            '    if flag',
            '        s = t;',
            '    end',
            'catch',
            '    v = s.x;',
            'end',
            'end',
            'function r = z_caller()',
            "r = a_helper(struct('k', 1));",
            'end'
        ].join('\n')
        const ws = makeFieldEngineWorkspace([{ uri: 'file:///repo/order.m', source: src }])
        const sxPos = findPos(src, 's.x', 0)
        const usage = await ws.query(ws.uris[0], Position.create(sxPos.line, sxPos.character + 2))
        assert.ok(usage.producers.length >= 1, 'Pass 1 must observe struct argument from later caller so catch branch is reachable')
    })

    it('recognizes eval inside subexpression as workspace mutation', async () => {
        const src = [
            'function out = mutator()',
            "s = struct('a', 1);",
            "x = eval('s.a = 2;');",
            'out = s.a;',
            'end'
        ].join('\n')
        const ws = makeFieldEngineWorkspace([{ uri: 'file:///repo/mutator.m', source: src }])
        const shape = await ws.queryShape(ws.uris[0], findPos(src, 's', 0))
        assert.notStrictEqual(shape.status, 'complete')
    })

    it('degrades conditional constructor assignment when variable also has dotted field writes', async () => {
        const src = [
            'function f(cond)',
            'if cond',
            '    obj = Alpha();',
            'end',
            'obj.x = 1;',
            'end'
        ].join('\n')
        const alphaSrc = 'classdef Alpha\nend\n'
        const fileInfoIndex = new FileInfoIndex()
        const fnUri = toCanonicalFileUri('file:///repo/f.m')
        const alphaUri = toCanonicalFileUri('file:///repo/Alpha.m')
        const fnCi = buildFunctionCodeInfo(src)
        fnCi.conditionalBlocks = [{
            range: [1, 0, 3, 3],
            startKeywordRange: [1, 0, 1, 2],
            middleKeywordRanges: [],
            endKeywordRange: [3, 0, 3, 3]
        }]
        fnCi.globalScope.functionScopes[0].variableDefinitions = [
            { range: [2, 4, 2, 7], components: [{ name: 'obj', range: [2, 4, 2, 7] }] },
            { range: [4, 0, 4, 5], components: [{ name: 'obj', range: [4, 0, 4, 3] }, { name: 'x', range: [4, 4, 4, 5] }] }
        ]
        fileInfoIndex.parseAndStoreCodeInfo(fnUri, fnCi, src, computeSourceDigest(src))
        fileInfoIndex.parseAndStoreCodeInfo(alphaUri, {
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
                    declarationNameId: { name: 'Alpha', range: [0, 9, 0, 14] },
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
        }, alphaSrc, computeSourceDigest(alphaSrc))
        const entry = fileInfoIndex.getEntry(fnUri)
        assert.ok(entry?.codeInfo != null)
        const sourceIndex = new SourceIndex(src)
        const owned = collectOwnedScopes(entry.codeInfo, sourceIndex)
        const fnCtx = owned.find(c => c.scope instanceof MatlabFunctionScopeInfo)
        assert.ok(fnCtx != null)
        const eligibleKeys = new Set([canonicalFileKey(fnUri), canonicalFileKey(alphaUri)])
        const resolveMap = new Map<string, string>([['Alpha', alphaUri]])
        const deps: ClassNameResolutionDeps = {
            fileInfoIndex,
            pathResolver: {
                getCacheEpoch: () => 1,
                resolvePath: async (expr: string): Promise<PathResolutionResult> => {
                    const hit = resolveMap.get(expr)
                    if (hit != null) {
                        return { status: 'resolved', uri: hit, canonicalKey: canonicalFileKey(hit), fsPath: tryGetNormalizedFsPath(hit) ?? hit }
                    }
                    return { status: 'not_found' }
                }
            } as unknown as PathResolver,
            pathEpoch: 1,
            isUriInWorkspace: (u: string) => eligibleKeys.has(canonicalFileKey(u)),
            inheritNestedImports: true
        }
        const resolved = await resolveStaticReceiverClass('obj', fnCtx, entry.codeInfo, fnUri, sourceIndex, owned, deps)
        assert.strictEqual(resolved.kind, 'not_found')
    })

    it('recovers anonymous lambda parameter when continuation line carries a comment', () => {
        const src = [
            'function f()',
            'h = @( ... % param comment',
            '    x) x + 1;',
            'end'
        ].join('\n')
        const idx = new SourceIndex(src)
        const hit = findAnonymousLambdaParamAtPosition(idx, findPos(src, 'x)', 0))
        assert.ok(hit != null)
        assert.strictEqual(hit.paramName, 'x')
    })

    it('shifts line-0 positions and WorkspaceEdit ranges accurately for UTF-8 BOM documents', () => {
        const bomUri = 'file:///repo/bom.m'
        const bomDoc = TextDocument.create(bomUri, 'matlab', 1, '\uFEFFfunction y = foo()\ny = 1;\nend\n')
        assert.strictEqual(hasUtf8Bom(bomDoc), true)
        assert.strictEqual(lspPositionToAnalysisPosition(Position.create(0, 0), true), null)
        assert.deepStrictEqual(lspPositionToAnalysisPosition(Position.create(0, 14), true), Position.create(0, 13))
        assert.deepStrictEqual(lspPositionToAnalysisPosition(Position.create(1, 4), true), Position.create(1, 4))
        assert.deepStrictEqual(
            shiftLineZeroRangeForBom(Range.create(0, 13, 0, 16), true),
            Range.create(0, 14, 0, 17)
        )
        const docs = {
            all: () => [bomDoc],
            get: (u: string) => u === bomUri ? bomDoc : undefined
        } as unknown as TextDocuments<TextDocument>
        const shifted = shiftWorkspaceEditForOpenBom({
            changes: {
                [bomUri]: [
                    { range: Range.create(0, 13, 0, 16), newText: 'bar' },
                    { range: Range.create(1, 0, 1, 1), newText: 'z' }
                ]
            }
        }, docs)
        assert.deepStrictEqual(shifted?.changes?.[bomUri]?.[0].range, Range.create(0, 14, 0, 17))
        assert.deepStrictEqual(shifted?.changes?.[bomUri]?.[1].range, Range.create(1, 0, 1, 1))
    })

    it('strips UTF-8 BOM before passing document text to MVM folding handler', async () => {
        const mockMvm = getMockMvm()
        mockMvm.isReady.returns(true)
        mockMvm.feval.resolves({ result: [[]] })
        const mlm = new MatlabLifecycleManager()
        sinon.stub(mlm, 'getMatlabConnection').resolves({} as never)
        sinon.stub(mlm, 'getMatlabRelease').returns('R2025a')
        const provider = new FoldingSupportProvider(mlm, mockMvm as never)
        const bomUri = 'file:///repo/fold_bom.m'
        const bomDoc = TextDocument.create(bomUri, 'matlab', 1, '\uFEFFfunction y = foo()\ny = 1;\nend\n')
        const docs = {
            get: (u: string) => u === bomUri ? bomDoc : undefined
        } as unknown as TextDocuments<TextDocument>
        await provider.handleFoldingRangeRequest({ textDocument: { uri: bomUri } }, docs)
        sinon.assert.calledOnce(mockMvm.feval)
        const sentCode = mockMvm.feval.firstCall.args[2][0] as string
        assert.strictEqual(sentCode.startsWith('\uFEFF'), false)
        assert.strictEqual(sentCode.startsWith('function y = foo()'), true)
    })

    it('decodes logical MDA values as booleans and preserves 3D+ array nesting', () => {
        const logicalParsed = parseMda({
            mwtype: 'logical',
            mwsize: [1, 3],
            mwdata: [1, 0, 1]
        })
        assert.deepStrictEqual(logicalParsed, [true, false, true])

        const threeDimParsed = parseMda({
            mwtype: 'double',
            mwsize: [2, 2, 2],
            mwdata: [1, 2, 3, 4, 5, 6, 7, 8]
        })
        assert.deepStrictEqual(threeDimParsed, [
            [[1, 3], [2, 4]],
            [[5, 7], [6, 8]]
        ])
    })
})
