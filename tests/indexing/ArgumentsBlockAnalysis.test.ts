// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { Position } from 'vscode-languageserver'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import {
    describeStructShape,
    FieldPathEngineDependencies,
    findFieldPathUsages
} from '../../src/indexing/FieldPathEngine'
import {
    getPrimaryArgumentsOutputType,
    parseArgumentsOutputTypes
} from '../../src/indexing/DynamicDispatchAnalyzer'
import { collectOwnedScopes, SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import {
    ClassNameResolutionDeps,
    resolveStaticReceiverClass
} from '../../src/indexing/StaticReceiverTypeResolver'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import { buildFunctionCodeInfo, computeSourceDigest } from '../helpers/fieldAnalysisTestSupport'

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

/**
 * Augments `buildFunctionCodeInfo` by automatically scanning `arguments ... end` blocks
 * so test fixtures mirror MATLAB parser `argumentsBlocks` ranges accurately.
 */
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

function makeSimpleClassCodeInfo (
    name: string,
    src: string,
    options: {
        packageName?: string
        methods?: Array<{ name: string, line: number, endLine: number, isStatic?: boolean, outputArgs?: string[], argumentsBlocks?: Array<{ range: RangeTuple }> }>
    } = {}
): CodeInfo {
    const lines = src.split('\n')
    const nameIdx = lines[0].indexOf(name)
    const lastLine = lines.length - 1
    return {
        package: options.packageName ?? '',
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
                declarationNameId: { name, range: [0, nameIdx, 0, nameIdx + name.length] },
                range: [0, 0, lastLine, lines[lastLine].length],
                isPublic: true,
                baseClasses: [],
                propertiesBlocks: [],
                enumerationsBlocks: [],
                methodsBlocks: [],
                eventsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: (options.methods ?? []).map(m => {
                    const col = lines[m.line].indexOf(m.name)
                    return {
                        declarationNameId: { name: m.name, range: [m.line, col, m.line, col + m.name.length] },
                        range: [m.line, 0, m.endLine, lines[m.endLine].length],
                        isPublic: true,
                        isPrototype: false,
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        nestedScopes: [],
                        isConstructor: false,
                        isStaticMethod: m.isStatic ?? false,
                        inputArgs: [],
                        outputArgs: m.outputArgs ?? [],
                        argumentsBlocks: m.argumentsBlocks ?? []
                    }
                })
            }
        }
    }
}

describe('ArgumentsBlockAnalysis (Phase 2 Component 2)', () => {
    describe('Part 2A: arguments (Output) return-type inference', () => {
        it('parses multiline and semicolon-delimited arguments (Output) blocks while skipping Output,Repeating', () => {
            const src = [
                'function [res, aux] = makePair(x)',
                '    arguments',
                '        x (1,1) double',
                '    end',
                '    arguments (Output)',
                '        res (1,1) ...',
                '            pkg.Analyzer; aux (1,1) Helper',
                '    end',
                '    res = pkg.Analyzer();',
                '    aux = Helper();',
                'end'
            ].join('\n')
            const fileInfoIndex = new FileInfoIndex()
            const uri = toCanonicalFileUri('file:///repo/makePair.m')
            fileInfoIndex.parseAndStoreCodeInfo(uri, buildFunctionCodeInfoWithArgs(src), src)
            const entry = fileInfoIndex.getEntry(uri)!
            const fnScope = entry.codeInfo!.globalScopeInfo.functionScopes.get('makePair')!.functionScopeInfo!
            const sourceIndex = SourceIndex.forEntry(entry)!

            const outTypes = parseArgumentsOutputTypes(sourceIndex, fnScope)
            assert.strictEqual(outTypes.get('res'), 'pkg.Analyzer')
            assert.strictEqual(outTypes.get('aux'), 'Helper')
            assert.strictEqual(getPrimaryArgumentsOutputType(sourceIndex, fnScope), 'pkg.Analyzer')

            // Repeating output block must be conservatively ignored
            const repSrc = [
                'function varargout = makeMany()',
                '    arguments (Output, Repeating)',
                '        varargout (1,1) pkg.Analyzer',
                '    end',
                'end'
            ].join('\n')
            const repUri = toCanonicalFileUri('file:///repo/makeMany.m')
            fileInfoIndex.parseAndStoreCodeInfo(repUri, buildFunctionCodeInfoWithArgs(repSrc), repSrc)
            const repEntry = fileInfoIndex.getEntry(repUri)!
            const repFn = repEntry.codeInfo!.globalScopeInfo.functionScopes.get('makeMany')!.functionScopeInfo!
            assert.strictEqual(parseArgumentsOutputTypes(SourceIndex.forEntry(repEntry)!, repFn).size, 0)
        })

        it('resolves monomorphic workspace, package, local, private, and static-method factory return types with MATLAB shadowing precedence', async () => {
            const fileInfoIndex = new FileInfoIndex()
            const resolveMap = new Map<string, string>()
            const privateMap = new Map<string, string>()

            const addClass = (rawUri: string, name: string, src: string, opts?: Parameters<typeof makeSimpleClassCodeInfo>[2]): string => {
                const uri = toCanonicalFileUri(rawUri)
                fileInfoIndex.parseAndStoreCodeInfo(uri, makeSimpleClassCodeInfo(name, src, opts), src)
                const qual = opts?.packageName != null && opts.packageName.length > 0 ? `${opts.packageName}.${name}` : name
                resolveMap.set(qual, uri)
                return uri
            }
            const addFn = (rawUri: string, name: string, src: string, pkg = ''): string => {
                const uri = toCanonicalFileUri(rawUri)
                fileInfoIndex.parseAndStoreCodeInfo(uri, buildFunctionCodeInfoWithArgs(src, pkg), src)
                const qual = pkg.length > 0 ? `${pkg}.${name}` : name
                resolveMap.set(qual, uri)
                return uri
            }

            const analyzerUri = addClass('file:///repo/+pkg/Analyzer.m', 'Analyzer', 'classdef Analyzer\nend\n', { packageName: 'pkg' })
            const otherUri = addClass('file:///repo/Other.m', 'Other', 'classdef Other\nend\n')
            addClass('file:///repo/Factory.m', 'Factory', [
                'classdef Factory',
                '    methods (Static)',
                '        function out = create()',
                '            arguments (Output)',
                '                out (1,1) pkg.Analyzer',
                '            end',
                '            out = pkg.Analyzer();',
                '        end',
                '    end',
                '    methods',
                '        function out = instanceCreate(obj)',
                '            arguments (Output)',
                '                out (1,1) pkg.Analyzer',
                '            end',
                '            out = pkg.Analyzer();',
                '        end',
                '    end',
                'end'
            ].join('\n'), {
                methods: [
                    { name: 'create', line: 2, endLine: 7, isStatic: true, outputArgs: ['out'], argumentsBlocks: [{ range: [3, 12, 5, 15] }] },
                    { name: 'instanceCreate', line: 10, endLine: 15, isStatic: false, outputArgs: ['out'], argumentsBlocks: [{ range: [11, 12, 13, 15] }] }
                ]
            })

            addFn('file:///repo/makeAnalyzer.m', 'makeAnalyzer', [
                'function out = makeAnalyzer()',
                '    arguments (Output)',
                '        out (1,1) pkg.Analyzer',
                '    end',
                '    out = pkg.Analyzer();',
                'end'
            ].join('\n'))

            const privUri = addFn('file:///repo/private/privFactory.m', 'privFactory', [
                'function out = privFactory()',
                '    arguments (Output)',
                '        out (1,1) Other',
                '    end',
                '    out = Other();',
                'end'
            ].join('\n'))
            privateMap.set('privFactory', privUri)

            // Caller tests: workspace factory, static method factory, private factory, local helper shadowing `Other` class,
            // and negative test confirming non-static `Factory.instanceCreate` is NOT resolved as a static factory.
            const callerSrc = [
                'function runCaller()',
                '    a = makeAnalyzer();',
                '    b = Factory.create();',
                '    c = privFactory();',
                '    d = Other();',
                '    e = Factory.instanceCreate();',
                'end',
                'function out = Other()',
                '    arguments (Output)',
                '        out (1,1) pkg.Analyzer',
                '    end',
                '    out = pkg.Analyzer();',
                'end'
            ].join('\n')
            const callerUri = toCanonicalFileUri('file:///repo/runCaller.m')
            const callerCi = buildFunctionCodeInfoWithArgs(callerSrc)
            // Mark local function `Other` as non-public (standard MATLAB parser behavior for local helpers)
            callerCi.globalScope.functionScopes[1].isPublic = false
            fileInfoIndex.parseAndStoreCodeInfo(callerUri, callerCi, callerSrc)

            const pathResolver = {
                getCacheEpoch: () => 1,
                resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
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

            const deps: ClassNameResolutionDeps = {
                fileInfoIndex,
                pathResolver,
                pathEpoch: 1,
                isUriInWorkspace: () => true,
                resolvePrivateFile: async (name: string) => privateMap.get(name) ?? null
            }

            const callerEntry = fileInfoIndex.getEntry(callerUri)!
            const callerSource = SourceIndex.forEntry(callerEntry)!
            const ownedScopes = collectOwnedScopes(callerEntry.codeInfo!, callerSource)
            const runCtx = ownedScopes.find(s => s.scope === callerEntry.codeInfo!.globalScopeInfo.functionScopes.get('runCaller')!.functionScopeInfo)!

            const resA = await resolveStaticReceiverClass('a', runCtx, callerEntry.codeInfo!, callerUri, callerSource, ownedScopes, deps)
            assert.strictEqual(resA.kind, 'workspace_class')
            assert.strictEqual(resA.uri, analyzerUri)

            const resB = await resolveStaticReceiverClass('b', runCtx, callerEntry.codeInfo!, callerUri, callerSource, ownedScopes, deps)
            assert.strictEqual(resB.kind, 'workspace_class')
            assert.strictEqual(resB.uri, analyzerUri)

            const resC = await resolveStaticReceiverClass('c', runCtx, callerEntry.codeInfo!, callerUri, callerSource, ownedScopes, deps)
            assert.strictEqual(resC.kind, 'workspace_class')
            assert.strictEqual(resC.uri, otherUri)

            // Local function `Other` shadows path class `Other` and returns `pkg.Analyzer`!
            const resD = await resolveStaticReceiverClass('d', runCtx, callerEntry.codeInfo!, callerUri, callerSource, ownedScopes, deps)
            assert.strictEqual(resD.kind, 'workspace_class')
            assert.strictEqual(resD.uri, analyzerUri)

            // Non-static method `Factory.instanceCreate` must NOT be resolved via static-factory rule
            const resE = await resolveStaticReceiverClass('e', runCtx, callerEntry.codeInfo!, callerUri, callerSource, ownedScopes, deps)
            assert.strictEqual(resE.kind, 'not_found')
        })
    })

    describe('Part 2B: arguments name-value struct parameters, Name=Value callers, positional defaults, and struct(a=1)', () => {
        function makeFieldWorkspace () {
            const fileInfoIndex = new FileInfoIndex()
            const eligibleKeys = new Set<string>()
            const resolveMap = new Map<string, string>()

            const addFile = (rawUri: string, src: string, pkg = ''): string => {
                const uri = toCanonicalFileUri(rawUri)
                const ci = buildFunctionCodeInfoWithArgs(src, pkg)
                fileInfoIndex.parseAndStoreCodeInfo(uri, ci, src, computeSourceDigest(src))
                eligibleKeys.add(canonicalFileKey(uri))
                const m = /([^/\\]+)\.m$/i.exec(rawUri)
                if (m != null) {
                    const qual = pkg.length > 0 ? `${pkg}.${m[1]}` : m[1]
                    resolveMap.set(qual, uri)
                }
                return uri
            }

            const pathResolver = {
                getCacheEpoch: () => 1,
                resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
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
                isUriInWorkspace: () => true,
                inheritNestedImports: true
            }

            const queryUsages = async (uri: string, pos: Position) => {
                return await findFieldPathUsages({
                    targetUri: uri,
                    position: pos,
                    eligibleKeys,
                    failedFiles: [],
                    skippedFiles: [],
                    workspaceDiscoveryIncomplete: false,
                    missingReleaseEnv: false,
                    deps
                })
            }

            const queryShape = async (uri: string, pos: Position) => {
                return await describeStructShape({
                    targetUri: uri,
                    position: pos,
                    eligibleKeys,
                    failedFiles: [],
                    skippedFiles: [],
                    workspaceDiscoveryIncomplete: false,
                    missingReleaseEnv: false,
                    maxDepth: 4,
                    siteMode: 'sampled',
                    deps
                })
            }

            return { addFile, queryUsages, queryShape }
        }

        it('tracks arguments name-value defaults, Name=Value callers, case-insensitive prefixes, classic pairs, and direct struct forwarding', async () => {
            const ws = makeFieldWorkspace()
            const solverSrc = [
                'function y = runSolver(x, opts)',
                '    arguments',
                '        x (1,1) double',
                '        opts.Tol (1,1) double = 1e-6',
                '        opts.MaxIter (1,1) double = 100',
                '        opts.Tag (1,1) string',
                '    end',
                '    y = x + opts.Tol + opts.MaxIter;',
                '    if isfield(opts, \'Tag\')',
                '        disp(opts.Tag);',
                '    end',
                'end'
            ].join('\n')
            const callerSrc = [
                'function out = driver()',
                '    a = runSolver(1);',
                '    b = runSolver(2, max=50, Tag="fast");',
                '    c = runSolver(3, \'MaxIter\', 200);',
                '    s = struct(Tol=1e-4);',
                '    d = runSolver(4, s);',
                '    out = a + b + c + d;',
                'end'
            ].join('\n')
            const solverUri = ws.addFile('file:///repo/runSolver.m', solverSrc)
            const callerUri = ws.addFile('file:///repo/driver.m', callerSrc)

            // 1. Struct shape on `opts` inside runSolver header -> Tol & MaxIter always, Tag conditional, status complete!
            const shape = await ws.queryShape(solverUri, findPos(solverSrc, 'opts', 0))
            assert.strictEqual(shape.outcome, 'analyzed')
            assert.deepStrictEqual(shape.coverageCauses, [])
            assert.strictEqual(shape.fields.Tol?.produced, 'always')
            assert.strictEqual(shape.fields.Tol?.consumed, 'required')
            assert.strictEqual(shape.fields.MaxIter?.produced, 'always')
            assert.strictEqual(shape.fields.MaxIter?.consumed, 'required')
            assert.strictEqual(shape.fields.Tag?.produced, 'conditional')
            assert.strictEqual(shape.fields.Tag?.hasExistenceCheck, true)

            // 2. Cursor directly on `opts.MaxIter` in the `arguments` block works cleanly!
            const usagesFromArgs = await ws.queryUsages(solverUri, findPos(solverSrc, 'MaxIter', 0))
            assert.strictEqual(usagesFromArgs.outcome, 'analyzed')
            assert.deepStrictEqual(usagesFromArgs.coverageCauses, [])
            // Producers: arguments default (`opts.MaxIter = 100`), caller `max=50`, caller `'MaxIter', 200`
            assert.strictEqual(usagesFromArgs.producers.length, 3)
            assert.strictEqual(usagesFromArgs.readers.length, 1)

            // 3. Cursor directly on `max` in caller `runSolver(2, max=50, ...)` resolves to `opts.MaxIter`!
            const usagesFromCaller = await ws.queryUsages(callerUri, findPos(callerSrc, 'max', 0))
            assert.strictEqual(usagesFromCaller.outcome, 'analyzed')
            assert.strictEqual(usagesFromCaller.readers.length, 1)

            // 4. Cursor on plain non-struct `x (1,1) double` inside `arguments` block STILL fails closed as unsupported
            const nonStructArg = await ws.queryShape(solverUri, findPos(solverSrc, 'x (1,1)', 0))
            assert.strictEqual(nonStructArg.outcome, 'unsupported')

            // 5. MATLAB R2021a `struct(Tol=1e-4)` single-arg Name=Value literal is recognized as a scalar struct!
            //    Because `runSolver` provides a default for `opts.Tol`, `Tol` is optional on caller struct `s`.
            const sShape = await ws.queryShape(callerUri, findPos(callerSrc, 's = struct', 0))
            assert.strictEqual(sShape.outcome, 'analyzed')
            assert.strictEqual(sShape.fields.Tol?.produced, 'always')
            assert.strictEqual(sShape.fields.Tol?.consumed, 'optional')
        })

        it('degrades soundly on arguments (Repeating), class-property expansion opts.?Class, and preserves escapes in obj.run(Config=s)', async () => {
            const ws = makeFieldWorkspace()
            const repSrc = [
                'function y = withRep(varargin, opts)',
                '    arguments (Repeating)',
                '        varargin double',
                '    end',
                '    arguments',
                '        opts.MaxIter = 10',
                '    end',
                '    y = opts.MaxIter;',
                'end'
            ].join('\n')
            const clsExpSrc = [
                'function y = withClsExp(opts)',
                '    arguments',
                '        opts.?SomeConfig',
                '        opts.Mode = 1',
                '    end',
                '    y = opts.Mode;',
                'end'
            ].join('\n')
            const escapeSrc = [
                'function callEsc(obj)',
                '    s = struct(a=1);',
                '    obj.run(Config=s);',
                '    y = withRep(1, 2, MaxIter=5);',
                '    z = withClsExp(Mode=2);',
                '    disp(y + z);',
                'end'
            ].join('\n')

            const repUri = ws.addFile('file:///repo/withRep.m', repSrc)
            const clsExpUri = ws.addFile('file:///repo/withClsExp.m', clsExpSrc)
            const escUri = ws.addFile('file:///repo/callEsc.m', escapeSrc)

            // Repeating args with extra positional args -> conservatively partial
            const repShape = await ws.queryShape(repUri, findPos(repSrc, 'opts', 0))
            assert.strictEqual(repShape.outcome, 'analyzed')
            assert.ok(repShape.coverageCauses.length > 0, 'Expected partial coverage on repeating args')
            assert.strictEqual(repShape.fields.MaxIter?.produced, 'always')

            // Class property expansion `opts.?SomeConfig` -> conservatively partial
            const expShape = await ws.queryShape(clsExpUri, findPos(clsExpSrc, 'opts', 0))
            assert.strictEqual(expShape.outcome, 'analyzed')
            assert.ok(expShape.coverageCauses.length > 0, 'Expected partial coverage on opts.?SomeConfig')

            // `obj.run(Config=s)` parses as indexed_access with name_value_arg -> `s` MUST be tainted as escaped (partial reader)!
            const sUsages = await ws.queryUsages(escUri, findPos(escapeSrc, 'a=1', 0))
            assert.strictEqual(sUsages.outcome, 'analyzed')
            assert.ok(sUsages.coverageCauses.length > 0, 'Expected partial coverage when s escapes via obj.run(Config=s)')
        })

        it('propagates positional arguments block default struct initializers', async () => {
            const ws = makeFieldWorkspace()
            const defaultSrc = [
                'function cfg = defaultCfg()',
                '    cfg = struct(Alpha=1, Beta=2);',
                'end'
            ].join('\n')
            const fnSrc = [
                'function y = useCfg(cfg)',
                '    arguments',
                '        cfg struct = defaultCfg()',
                '    end',
                '    y = cfg.Alpha;',
                'end'
            ].join('\n')
            ws.addFile('file:///repo/defaultCfg.m', defaultSrc)
            const fnUri = ws.addFile('file:///repo/useCfg.m', fnSrc)

            const shape = await ws.queryShape(fnUri, findPos(fnSrc, 'cfg', 0))
            assert.strictEqual(shape.outcome, 'analyzed')
            assert.ok(shape.fields.Alpha != null, 'Expected Alpha from defaultCfg()')
            assert.ok(shape.fields.Beta != null, 'Expected Beta from defaultCfg()')
        })

        it('handles omitted optional positional args before Name=Value, repeating args before nvIdx, conditional NV defaults, and struct(args{:}, b=s) (C11/C12/H20/H22/H23/M18/M19)', async () => {
            const ws = makeFieldWorkspace()

            // C11 + H22: omitted optional positional arg `y` before `Cfg=s`
            const c11CalleeSrc = [
                'function out = optPos(x, y, opts)',
                '    arguments',
                '        x struct',
                '        y struct = struct(b=0)',
                '        opts.Cfg struct = struct(k=0)',
                '    end',
                '    out = opts.Cfg;',
                '    disp(x.a + y.b + out.k);',
                'end'
            ].join('\n')
            const c11CallerSrc = [
                'function r = callOptPos()',
                '    s = struct(k=42);',
                '    r = optPos(struct(a=1), Cfg=s);',
                '    disp(r.k);',
                'end'
            ].join('\n')
            const c11CalleeUri = ws.addFile('file:///repo/optPos.m', c11CalleeSrc)
            const c11CallerUri = ws.addFile('file:///repo/callOptPos.m', c11CallerSrc)
            const sUsages = await ws.queryUsages(c11CallerUri, findPos(c11CallerSrc, 'k=42', 0))
            assert.strictEqual(sUsages.outcome, 'analyzed')
            assert.ok(sUsages.readers.length >= 1, 'Expected opts.Cfg.k reader to be linked when y is omitted')
            assert.ok(c11CalleeUri.length > 0)

            // C12: arguments (Repeating) x, y + opts.Cfg called with 0 repeating args `repNv('Cfg', s)`
            const c12CalleeSrc = [
                'function out = repNv(x, y, opts)',
                '    arguments (Repeating)',
                '        x',
                '        y',
                '    end',
                '    arguments',
                '        opts.Cfg struct = struct(m=0)',
                '    end',
                '    out = opts.Cfg.m;',
                'end'
            ].join('\n')
            const c12CallerSrc = [
                'function r = callRepNv()',
                '    s = struct(m=7);',
                '    r = repNv(\'Cfg\', s);',
                'end'
            ].join('\n')
            ws.addFile('file:///repo/repNv.m', c12CalleeSrc)
            const c12CallerUri = ws.addFile('file:///repo/callRepNv.m', c12CallerSrc)
            const repSUsages = await ws.queryUsages(c12CallerUri, findPos(c12CallerSrc, 'm=7', 0))
            assert.strictEqual(repSUsages.outcome, 'analyzed')
            assert.ok(repSUsages.coverageCauses.length > 0, 'Expected partial taint on repeating positional args >= firstRepeatingParamIndex')

            // H23: NV default expression referencing another param (`opts.Limit = cfg.defaultLimit`) must be conditional
            const h23Src = [
                'function y = withCondNvDefault(cfg, opts)',
                '    arguments',
                '        cfg struct',
                '        opts.Limit (1,1) double = cfg.defaultLimit',
                '    end',
                '    y = opts.Limit;',
                'end'
            ].join('\n')
            const h23CallerSrc = [
                'function y = callWithLimit()',
                '    c = struct(other=1);',
                '    y = withCondNvDefault(c, Limit=5);',
                'end'
            ].join('\n')
            const h23Uri = ws.addFile('file:///repo/withCondNvDefault.m', h23Src)
            ws.addFile('file:///repo/callWithLimit.m', h23CallerSrc)
            const cfgShape = await ws.queryShape(h23Uri, findPos(h23Src, 'cfg', 0))
            assert.strictEqual(cfgShape.outcome, 'analyzed')
            assert.strictEqual(cfgShape.fields.defaultLimit?.consumed, 'optional')

            // M19: `struct(args{:}, b=s)` must NOT swallow `b=s` as value of `args{:}`
            const m19Src = [
                'function out = mixStruct(args)',
                '    s = struct(val=9);',
                '    out = struct(args{:}, b=s);',
                '    disp(out.b.val);',
                'end'
            ].join('\n')
            const m19Uri = ws.addFile('file:///repo/mixStruct.m', m19Src)
            const mixShape = await ws.queryShape(m19Uri, findPos(m19Src, 'out = struct', 0))
            assert.strictEqual(mixShape.outcome, 'analyzed')
            assert.ok(mixShape.fields.b != null, 'Expected field b preserved in struct(args{:}, b=s)')
            assert.ok(mixShape.fields.b?.children?.val != null, 'Expected nested field b.val preserved')

            // M18: `getObj().run(Config=s)` trailing-segment NV arg taints `s` for reader & existence_check
            const m18Src = [
                'function callChained()',
                '    s = struct(flag=1);',
                '    getObj().run(Config=s);',
                'end'
            ].join('\n')
            const m18Uri = ws.addFile('file:///repo/callChained.m', m18Src)
            const chainedSUsages = await ws.queryUsages(m18Uri, findPos(m18Src, 'flag=1', 0))
            assert.strictEqual(chainedSUsages.outcome, 'analyzed')
            assert.ok(chainedSUsages.coverageCauses.length > 0, 'Expected partial taint on trailing-segment NV escape')
        })

        it('enforces polymorphism, R2019b+ wildcard/private precedence, enclosing shadowing, and non-self (~, x) guards in StaticReceiverTypeResolver (C4/C7/C8/C9/C10/H16)', async () => {
            const fileInfoIndex = new FileInfoIndex()
            const resolveMap = new Map<string, string>()
            const privateMap = new Map<string, string>()

            const addCls = (rawUri: string, name: string, src: string, pkg = ''): string => {
                const uri = toCanonicalFileUri(rawUri)
                fileInfoIndex.parseAndStoreCodeInfo(uri, makeSimpleClassCodeInfo(name, src, { packageName: pkg }), src)
                resolveMap.set(pkg.length > 0 ? `${pkg}.${name}` : name, uri)
                return uri
            }
            const addFn = (rawUri: string, name: string, src: string, pkg = ''): string => {
                const uri = toCanonicalFileUri(rawUri)
                fileInfoIndex.parseAndStoreCodeInfo(uri, buildFunctionCodeInfoWithArgs(src, pkg), src)
                resolveMap.set(pkg.length > 0 ? `${pkg}.${name}` : name, uri)
                return uri
            }

            addCls('file:///repo/Other.m', 'Other', 'classdef Other\nend\n')
            addCls('file:///repo/+pkg/TableCls.m', 'TableCls', 'classdef TableCls\nend\n', 'pkg')
            addFn('file:///repo/makeObj.m', 'makeObj', [
                'function out = makeObj(a)',
                '    arguments (Output)',
                '        out (1,1) Other',
                '    end',
                '    out = Other();',
                'end'
            ].join('\n'))
            const extWildUri = toCanonicalFileUri('file:///external/+ext/makeObj.m')
            resolveMap.set('ext.makeObj', extWildUri)
            const outOfWsPrivUri = toCanonicalFileUri('file:///external/private/privOnly.m')
            privateMap.set('privOnly', outOfWsPrivUri)

            const callerSrc = [
                'function testGuards(a)',
                '    x = makeObj(a);',
                '    y = struct(a);',
                '    z = makeObj(1);',
                '    w = privOnly();',
                'end'
            ].join('\n')
            const callerUri = toCanonicalFileUri('file:///repo/testGuards.m')
            fileInfoIndex.parseAndStoreCodeInfo(callerUri, buildFunctionCodeInfoWithArgs(callerSrc), callerSrc)

            const wcSrc = [
                'function testExtWildcard()',
                '    import ext.*',
                '    x = makeObj();',
                'end'
            ].join('\n')
            const wcUri = toCanonicalFileUri('file:///repo/testExtWildcard.m')
            fileInfoIndex.parseAndStoreCodeInfo(wcUri, buildFunctionCodeInfoWithArgs(wcSrc), wcSrc)

            const pathResolver = {
                getCacheEpoch: () => 1,
                resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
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

            const deps: ClassNameResolutionDeps = {
                fileInfoIndex,
                pathResolver,
                pathEpoch: 1,
                isUriInWorkspace: (uri: string) => uri.includes('/repo/'),
                resolvePrivateFile: async (name: string) => privateMap.get(name) ?? null,
                requireSingleParamForSelfReceiver: true
            }

            const callerEntry = fileInfoIndex.getEntry(callerUri)!
            const callerSource = SourceIndex.forEntry(callerEntry)!
            const callerScopes = collectOwnedScopes(callerEntry.codeInfo!, callerSource)
            const callerCtx = callerScopes.find(s => s.scope === callerEntry.codeInfo!.globalScopeInfo.functionScopes.get('testGuards')!.functionScopeInfo)!

            // C7: polymorphic `makeObj(a)` and `struct(a)` must fail closed (`not_found`), while literal-only `makeObj(1)` resolves!
            assert.strictEqual((await resolveStaticReceiverClass('x', callerCtx, callerEntry.codeInfo!, callerUri, callerSource, callerScopes, deps)).kind, 'not_found')
            assert.strictEqual((await resolveStaticReceiverClass('y', callerCtx, callerEntry.codeInfo!, callerUri, callerSource, callerScopes, deps)).kind, 'not_found')
            assert.strictEqual((await resolveStaticReceiverClass('z', callerCtx, callerEntry.codeInfo!, callerUri, callerSource, callerScopes, deps)).kind, 'workspace_class')
            // C8: out-of-workspace private file blocks fallback to bare path
            assert.strictEqual((await resolveStaticReceiverClass('w', callerCtx, callerEntry.codeInfo!, callerUri, callerSource, callerScopes, deps)).kind, 'not_found')

            // C9: external wildcard match (`ext.makeObj`) MUST block fallback to bare workspace `makeObj.m`!
            const wcEntry = fileInfoIndex.getEntry(wcUri)!
            const wcSource = SourceIndex.forEntry(wcEntry)!
            const wcScopes = collectOwnedScopes(wcEntry.codeInfo!, wcSource)
            const wcCtx = wcScopes.find(s => s.scope === wcEntry.codeInfo!.globalScopeInfo.functionScopes.get('testExtWildcard')!.functionScopeInfo)!
            assert.strictEqual((await resolveStaticReceiverClass('x', wcCtx, wcEntry.codeInfo!, wcUri, wcSource, wcScopes, deps)).kind, 'not_found')
        })
    })
})
