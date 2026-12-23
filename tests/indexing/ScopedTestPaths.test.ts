// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import {
    analyzeFileDynamicDispatch, capturedDirectCall, isTestPathRestore, privateDirectoryVisits, scopedPathAddition, testClassPathRoot
} from '../../src/indexing/DynamicDispatchAnalyzer'
import { MatlabClassInfo, MatlabCodeInfo, MatlabFunctionScopeInfo } from '../../src/indexing/FileInfoIndex'
import { collectOwnedScopes, SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import { boundStartup, capturedErrorHandler, independentStartup, indexedTestSelection } from '../../src/indexing/ScopedExecution'
import { namedHandleAt } from '../../src/indexing/NamedHandle'
import { relativeFileListSites } from '../../src/refactoring/RelativeFileList'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'
import { buildFunctionCodeInfo } from '../helpers/fieldAnalysisTestSupport'

const root = path.resolve('matlab')
const testFile = path.join(root, 'tests', 'Example.m')

function fixture (
    lines: string[],
    isClass = false,
    file = testFile,
    mutateFn?: (fn: ReturnType<typeof buildFunctionCodeInfo>['globalScope']['functionScopes'][number]) => void
) {
    const source = new SourceIndex(lines.join('\n'))
    const raw = buildFunctionCodeInfo(source.text)
    const fn = raw.globalScope.functionScopes[0]
    lines.forEach((text, row) => {
        for (const match of text.matchAll(/\b(dir|cd|addpath|rmpath|path|runtests|fullfile)\(/g)) {
            const name = match[1]
            const range: [number, number, number, number] = [row, match.index, row, match.index + name.length]
            fn.functionOrUnboundReferences.push({ name, range, components: [{ name, range }] })
        }
    })
    mutateFn?.(fn)
    if (isClass) {
        const endLine = lines.length - 1
        raw.hasClassInfo = true
        fn.nestedScopes = raw.globalScope.functionScopes.slice(1).map(nested => ({
            ...nested,
            range: [nested.range[0], nested.range[1], Math.min(nested.range[2], endLine - 3), 3]
        }))
        fn.range = [5, 0, endLine - 2, 3]
        raw.globalScope.functionScopes = []
        raw.globalScope.classScope = {
            declarationNameId: { name: 'Example', range: [0, 9, 0, 16] },
            range: [0, 0, endLine, 3],
            isPublic: true,
            baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 19, 0, 43] }],
            propertiesBlocks: [{ name: 'properties', range: [1, 0, 3, 3] }],
            properties: [{ name: 'Root', range: [2, 0, 2, 4], isPublic: true }],
            methodsBlocks: [{ name: lines[4], range: [4, 0, endLine - 1, 3] }],
            enumerationsBlocks: [],
            eventsBlocks: [],
            enumerations: [],
            nestedScopes: [fn]
        }
    }
    const codeInfo = new MatlabCodeInfo(toCanonicalFileUri(file), raw, isClass ? new MatlabClassInfo() : undefined)
    const scopes = collectOwnedScopes(codeInfo, source)
    const method = scopes.find(ctx => ctx.scope instanceof MatlabFunctionScopeInfo)
    assert.ok(method != null)
    const dispatch = analyzeFileDynamicDispatch(codeInfo, source, file, scopes)
    return { source, context: { ...method, codeInfo }, dispatch }
}

describe('Scoped test paths', () => {
    it('follows a qualified handle binding through a capture but rejects shadowing and reassignment', () => {
        const target = (parameter: string, changes: string[]): string | undefined => {
            const use = `result = cellfun(@(${parameter}) apply(x), rows);`
            const lines = ['function result = run(rows)', 'apply = @pkg.convert;', ...changes, use, 'end']
            const { source, context } = fixture(lines)
            return namedHandleAt(context.scope, source, 'apply', { line: lines.length - 2, character: use.indexOf('apply(') })
        }
        assert.strictEqual(target('x', []), 'pkg.convert')
        assert.strictEqual(target('apply', []), undefined)
        assert.strictEqual(target('x', ['apply = @pkg.other;']), undefined)
    })

    it('selects the sibling file literal only when it resolves to the moved file', () => {
        const lines = ['function out = report()', "out = fullfile(fileparts(mfilename('fullpath')), 'worker.m');",
            "disp('worker.m');", "other = fullfile(pwd, 'worker.m');", 'end']
        const { source, context } = fixture(lines)
        const sites = (folder: string) => relativeFileListSites(context.codeInfo, source, 'worker', canonicalFileKey(path.join(folder, 'worker.m')))
        assert.deepStrictEqual(sites(path.dirname(testFile)).map(s => [s.range.start.line, s.range.start.character]), [[1, lines[1].indexOf('worker')]])
        assert.deepStrictEqual(sites(root), [])
    })

    it('binds a conditional path addition to the unchanged path captured by onCleanup', () => {
        const lines = [
            'function runChecks(flag)', "root = fileparts(mfilename('fullpath'));", 'if flag',
            "d = fullfile(root, 'bench');", 'old = path;', 'guard = onCleanup(@() path(old)); %#ok<NASGU>',
            'addpath(d);', 'end', 'end'
        ]
        const visit = (src: string[], shadowed = new Set<string>()) => {
            const { source, context, dispatch } = fixture(src)
            return scopedPathAddition(source, { ...context, shadowedPathBuiltins: shadowed }, testFile, dispatch.pathMutations)
        }
        assert.strictEqual(visit(lines), path.join(path.dirname(testFile), 'bench'))
        assert.strictEqual(visit(lines, new Set(['path'])), null)
        assert.strictEqual(visit(lines.map(line => line.replace('path(old)', 'path(other)'))), null)
        assert.strictEqual(visit(lines.map(line => line.replace("fullfile(root, 'bench')", 'chooseFolder()'))), null)
    })

    it('checks path restoration on both exits of a guarded directory visit', () => {
        const src = [
            'function out = visit(opts)', "dirName = fullfile(fileparts(mfilename('fullpath')), 'bench');",
            'saved = path;', '', '% Visit the benchmark directory.', 'try', '    addpath(dirName);',
            '    out = measure( ...', '        opts.count, opts.warmup);',
            'catch problem', '    path(saved);', '    rethrow(problem);', 'end', 'path(saved);', 'end'
        ]
        const check = (changes: Record<number, string>) => {
            const { source, context, dispatch } = fixture(src.map((line, i) => changes[i] ?? line))
            return scopedPathAddition(source, context, testFile, dispatch.pathMutations)
        }
        assert.strictEqual(check({}), path.join(path.dirname(testFile), 'bench'))
        assert.strictEqual(check({ 2: 'saved = getPath();' }), null)
        assert.strictEqual(check({ 7: '    return; out = measure( ...' }), null)
        assert.strictEqual(check({ 7: '    saved = measure( ...' }), null)
        assert.strictEqual(check({ 10: '    path(other);' }), null)
        assert.strictEqual(check({ 11: '    rethrow(other);' }), null)
        assert.strictEqual(check({ 13: '' }), null)
        assert.strictEqual(check({ 13: 'path(other);' }), null)
    })

    it('follows a pure path through local test and benchmark helpers', () => {
        const lines = [
            'function runChecks(flag)', "base = fileparts(mfilename('fullpath'));",
            'if flag', 'runTestsIn(base);', 'visit(5, ...', '    base);', 'end', 'end',
            'function runTestsIn(folder)', "runtests(fullfile(folder, 'tests'));", 'end',
            'function visit(count, folder)', "d = fullfile(folder, 'bench');", 'old = path;',
            'guard = onCleanup(@() path(old));', 'addpath(d);', 'measure(count);', 'end'
        ]
        const resolve = (changes: Record<number, string> = {}, fixture = lines) => {
            const src = fixture.map((line, n) => changes[n] ?? line)
            const source = new SourceIndex(src.join('\n'))
            const raw = buildFunctionCodeInfo(source.text)
            const fns = raw.globalScope.functionScopes
            for (const fn of fns.slice(1)) fn.isPublic = false
            src.forEach((line, row) => {
                if (line.startsWith('function')) return
                const fn = fns.find(f => row >= f.range[0] && row <= f.range[2])
                assert.ok(fn != null)
                const member = /^(\w+)\.(\w*)/.exec(line)
                if (member != null) {
                    const range: [number, number, number, number] = [row, 0, row, member[0].length]
                    fn.variableDefinitions.push({ name: member[0], range, components: member.slice(1).filter(Boolean).map(name => ({ name, range })) })
                }
                for (const m of line.matchAll(/\b(runTestsIn|visit|runtests|addpath|path|selected|initialize|rootDir)\(/g)) {
                    const name = m[1]
                    const range: [number, number, number, number] = [row, m.index, row, m.index + name.length]
                    fn.functionOrUnboundReferences.push({ name, range, components: [{ name, range }] })
                }
            })
            const codeInfo = new MatlabCodeInfo(toCanonicalFileUri(testFile), raw)
            const scopes = collectOwnedScopes(codeInfo, source)
            const visit = scopes.find(s => s.scope === codeInfo.globalScopeInfo.functionScopes.get('visit')?.functionScopeInfo)
            assert.ok(visit != null)
            const dispatch = analyzeFileDynamicDispatch(codeInfo, source, testFile, scopes)
            return [dispatch.stringDispatchCalls[0]?.testSelection?.path ?? null,
                scopedPathAddition(source, { ...visit, codeInfo }, testFile, dispatch.pathMutations)]
        }
        const tests = path.join(path.dirname(testFile), 'tests')
        const bench = path.join(path.dirname(testFile), 'bench')
        assert.deepStrictEqual(resolve(), [tests, bench])
        assert.deepStrictEqual(resolve({ 1: 'base = choose();' }), [null, null])
        assert.deepStrictEqual(resolve({ 2: 'base = pwd;' }), [null, null])
        assert.deepStrictEqual(resolve({ 3: 'runTestsIn(base); runTestsIn(other);' }), [null, bench])
        assert.deepStrictEqual(resolve({ 9: "folder = pwd; runtests(fullfile(folder, 'tests'));" }), [null, bench])
        assert.deepStrictEqual(resolve({ 14: 'guard = onCleanup(@() path(other));' }), [tests, null])
        assert.deepStrictEqual(resolve({ 2: 'callback = @visit;' }), [tests, null])

        const wrapper = [
            'function runChecks()', 's = initialize();', 'selected(s);', 'end',
            'function s = initialize()', "s = struct('dir', rootDir(), 'other', 1);", 's.other = 2;', 'end',
            'function x = rootDir()', "x = fileparts(mfilename('fullpath'));", 'end',
            'function selected(s)', 'runTestsIn(s.dir);', 'visit(1, s.dir);', 'end',
            ...lines.slice(8)
        ]
        assert.deepStrictEqual(resolve({}, wrapper), [tests, bench])
        assert.deepStrictEqual(resolve({ 6: 's.dir = elsewhere();' }, wrapper), [null, null])
        assert.deepStrictEqual(resolve({ 6: 's.(key) = elsewhere();' }, wrapper), [null, null])
        assert.deepStrictEqual(resolve({ 9: 'x = pwd;' }, wrapper), [null, null])
        assert.deepStrictEqual(resolve({ 12: 'runTestsIn(s.other);' }, wrapper), [null, bench])
    })

    it('recognizes a direct call with literal struct keys in a continued evalc character vector', () => {
        const expr = [
            'evalc( ...',
            "  ['pkg.launch(struct(''cfg'', cfg, ''snr'', 8, ' ...",
            "   '''jam'', true, ''stream'', ' ...",
            "   'RandStream(''mt19937ar'', ''Seed'', 7)));'])"
        ].join('\n')
        assert.strictEqual(capturedDirectCall(expr, 'other'), 'pkg.launch')
        for (const name of ['launch', 'struct', 'RandStream', 'cfg']) {
            assert.strictEqual(capturedDirectCall(expr, name), null)
        }
        for (const change of ['next(cfg)', 'cfg, other()', 'cfg)); extra(); pkg.launch(struct(']) {
            assert.strictEqual(capturedDirectCall(expr.replace(', cfg,', ', ' + change + ','), 'unrelated'), null)
        }
        assert.strictEqual(capturedDirectCall(expr.replace("''jam''", 'key'), 'other'), null)
        assert.strictEqual(capturedDirectCall(expr.replace("''cfg''", "''cfg'' ' fieldName '"), 'other'), null)
    })

    it('binds runtests to indexed classes and an exact test procedure', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scoped-tests-'))
        const file = path.join(dir, 'Example.m')
        const cls = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end', 'methods (Test)',
            'function testKnown(tc)', 'disp(tc);', '', '', '', 'end', 'end', 'end'
        ], true, file)
        const indexed = new Map([[canonicalFileKey(file), { codeInfo: cls.context.codeInfo, sourceIndex: cls.source }]])
        await fs.writeFile(file, cls.source.text)
        try {
            const { dispatch } = fixture([
                'function check()', "base = fileparts(mfilename('fullpath'));",
                "f = fullfile(base, 'Example.m');", 'runtests(base);', "runtests(f, 'ProcedureName', ...",
                "    'testKnown');", 'end'
            ], false, path.join(dir, 'check.m'))
            const [all, one] = dispatch.stringDispatchCalls.map(c => c.testSelection)
            assert.ok(all != null && one != null)
            assert.strictEqual(await indexedTestSelection(all, indexed), true)
            assert.strictEqual(await indexedTestSelection(one, indexed), true)
            assert.strictEqual(await indexedTestSelection(all, new Map()), false)
            assert.strictEqual(await indexedTestSelection({ ...one, procedure: 'testOther' }, indexed), false)
            const atDir = path.join(dir, '@OtherTest')
            const pkgDir = path.join(dir, '+helpers')
            await fs.mkdir(atDir)
            try {
                assert.strictEqual(await indexedTestSelection(all, indexed), false)
            } finally {
                await fs.rmdir(atDir)
            }
            await fs.mkdir(pkgDir)
            try {
                assert.strictEqual(await indexedTestSelection(all, indexed), true)
            } finally {
                await fs.rmdir(pkgDir)
            }
        } finally {
            await fs.unlink(file)
            await fs.rmdir(dir)
        }
    })

    it('binds only the specified worker input after a path reset', () => {
        const worker = path.join(root, 'runJob.m')
        const src = [
            'function runJob(folder)', 'folder = string(folder);', 'restoredefaultpath;',
            "run(fullfile(folder, 'matlab', 'startup.m'));", 'end'
        ]
        const profile = JSON.stringify({ worker, inputs: { folder: root }, independentInput: 'folder' })
        function resolve (bindings?: string, lines = src, file = worker, shadowed?: Set<string>) {
            const { source, dispatch } = fixture(lines, false, file)
            assert.strictEqual(dispatch.runCalls.length, 1)
            return boundStartup(source, toCanonicalFileUri(file), dispatch.runCalls[0], bindings, shadowed)
        }
        const file = path.join(root, 'matlab', 'startup.m')
        assert.deepStrictEqual(resolve(profile), { file, independent: true })
        assert.deepStrictEqual(resolve(JSON.stringify({ worker, inputs: { folder: root } })), { file, independent: false })
        assert.strictEqual(resolve(), null)
        assert.strictEqual(resolve(profile, src, path.join(root, 'other', 'runJob.m')), null)
        assert.strictEqual(resolve(profile, src, worker, new Set(['restoredefaultpath'])), null)
        assert.strictEqual(resolve(profile, [...src.slice(0, 3), 'folder = pwd;', ...src.slice(3)]), null)
    })

    it('checks the entire independent startup without running it', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-'))
        const file = path.join(dir, 'startup.m')
        const srcDir = path.join(dir, 'src')
        const header = "f = mfilename('fullpath');\nbase = fileparts(f);\ns = fullfile(base, 'src');\n"
        await fs.mkdir(srcDir)
        try {
            await fs.writeFile(file, header + 'addpath(s);')
            assert.strictEqual(await independentStartup(file, 'score'), true)
            assert.strictEqual(await independentStartup(file, 'addpath'), false)
            await fs.writeFile(file, header + 'setupTools();\naddpath(s);')
            assert.strictEqual(await independentStartup(file, 'score'), false)
        } finally {
            await fs.unlink(file)
            await fs.rmdir(srcDir)
            await fs.rmdir(dir)
        }
    })

    it('keeps the handler outside constant evalc code subject to reference scanning', () => {
        function handler (invocation: string) {
            const lines = [
                'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
                'methods (Test)', 'function testError(tc)', 'request = @() runDemo(1);',
                invocation, '', '', 'end', 'end', 'end'
            ]
            const { source, dispatch } = fixture(lines, true)
            assert.strictEqual(dispatch.evalCalls.length, 1)
            return capturedErrorHandler(source, dispatch.evalCalls[0])
        }
        const captured = handler("evalc(['tc.verifyError(request, ' '''aa:bad'');']);")
        assert.strictEqual(captured?.name, 'runDemo')
        assert.deepStrictEqual(captured.range.start, { line: 6, character: 14 })
        assert.deepStrictEqual(captured.range.end, { line: 6, character: 21 })
        assert.strictEqual(handler("request = @() other(); evalc(['tc.verifyError(request, ''aa:bad'');']);"), null)
        assert.strictEqual(handler("evalc(['tc.verifyError(other, ''aa:bad'');']);"), null)
        assert.strictEqual(handler("evalc(['tc.verifyError(request, ''aa:bad''); f();']);"), null)
        assert.strictEqual(handler("runDemo = @() 1; evalc(['tc.verifyError(request, ''aa:bad'');']);"), null)
        const withPropWrite = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function testError(tc)', "tc.Root = 'x';", 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);", '', 'end', 'end', 'end'
        ], true, testFile, fn => {
            fn.variableDefinitions.push(
                { name: 'tc', range: [5, 19, 5, 21], components: [{ name: 'tc', range: [5, 19, 5, 21] }] },
                {
                    name: 'tc',
                    range: [6, 0, 6, 7],
                    components: [{ name: 'tc', range: [6, 0, 6, 2] }, { name: 'Root', range: [6, 3, 6, 7] }]
                }
            )
        })
        assert.strictEqual(capturedErrorHandler(withPropWrite.source, withPropWrite.dispatch.evalCalls[0])?.name, 'runDemo')
        const withReceiverReassign = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function testError(tc)', 'tc = other;', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);", '', 'end', 'end', 'end'
        ], true, testFile, fn => {
            fn.variableDefinitions.push(
                { name: 'tc', range: [5, 19, 5, 21], components: [{ name: 'tc', range: [5, 19, 5, 21] }] }
            )
        })
        assert.strictEqual(capturedErrorHandler(withReceiverReassign.source, withReceiverReassign.dispatch.evalCalls[0]), null)
        const withNestedMut = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function testError(tc)', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);",
            'function inner()', 'request = @() other();', 'end', 'end', 'end', 'end'
        ], true)
        assert.strictEqual(capturedErrorHandler(withNestedMut.source, withNestedMut.dispatch.evalCalls[0]), null)
        const withNestedTcMut = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function testError(tc)', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);",
            'function inner()', 'tc = other;', 'end', 'end', 'end', 'end'
        ], true)
        assert.strictEqual(capturedErrorHandler(withNestedTcMut.source, withNestedTcMut.dispatch.evalCalls[0]), null)
        const withOutputShadow = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function runDemo = testError(tc)', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);", '', '', 'end', 'end', 'end'
        ], true)
        assert.strictEqual(capturedErrorHandler(withOutputShadow.source, withOutputShadow.dispatch.evalCalls[0]), null)
        const withGlobalRequest = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function testError(tc)', 'global request;', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);", '', 'end', 'end', 'end'
        ], true, testFile, fn => {
            fn.globals.push('request')
        })
        assert.strictEqual(capturedErrorHandler(withGlobalRequest.source, withGlobalRequest.dispatch.evalCalls[0]), null)
        const withAbstractTest = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test, Abstract)', 'function testError(tc)', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);", '', '', 'end', 'end', 'end'
        ], true)
        assert.strictEqual(capturedErrorHandler(withAbstractTest.source, withAbstractTest.dispatch.evalCalls[0]), null)
        // H16: leading `~` makes `tc` parameter 2 even though inputArgs.size === 1 -> must fail closed!
        const withLeadingTilde = fixture([
            'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
            'methods (Test)', 'function testError(~, tc)', 'request = @() runDemo(1);',
            "evalc(['tc.verifyError(request, ' '''aa:bad'');']);", '', '', 'end', 'end', 'end'
        ], true)
        assert.strictEqual(capturedErrorHandler(withLeadingTilde.source, withLeadingTilde.dispatch.evalCalls[0]), null)
    })

    const setup = [
        'classdef Example < matlab.unittest.TestCase', 'properties', 'Root', 'end',
        'methods (TestClassSetup)', 'function setup(tc)',
        "testDir = fileparts(mfilename('fullpath'));",
        'tc.Root = string(fileparts(testDir));',
        'addpath(tc.Root);', 'tc.addTeardown(@() rmpath(tc.Root));', 'end', 'end', 'end'
    ]
    function setupRoot (changes: Record<number, string> = {}) {
        const { source, context, dispatch } = fixture(setup.map((line, i) => changes[i] ?? line), true)
        return testClassPathRoot(source, context, testFile, dispatch.pathMutations)
    }

    it('recovers a test class path captured by the paired teardown', () => {
        const recovered = setupRoot()
        assert.ok(recovered != null)
        assert.strictEqual(canonicalFileKey(recovered), canonicalFileKey(root))
    })

    it('rejects ordinary mutations, unknown values and mismatched teardown paths', () => {
        assert.strictEqual(setupRoot({ 4: 'methods' }), null)
        assert.strictEqual(setupRoot({ 7: 'tc.Root = pwd;' }), null)
        assert.strictEqual(setupRoot({ 9: 'rmpath(tc.Root);' }), null)
        assert.strictEqual(setupRoot({ 9: 'tc.addTeardown(@() rmpath(tc.Other));' }), null)
        assert.strictEqual(setupRoot({ 7: '% tc.Root = string(fileparts(testDir));' }), null)
    })

    it('recognizes a saved path only in a teardown with a single capture', () => {
        const trial = [...setup]
        trial.splice(4, 6, 'methods (Test)', 'function demo(tc)', 'saved = path;', 'state = rng;',
            'tc.addTeardown(@() path(saved));', 'tc.addTeardown(@() rng(state));')
        const restore = (lines: string[]): boolean => {
            const { source, context, dispatch } = fixture(lines, true)
            return isTestPathRestore(source, context, dispatch.pathMutations[0])
        }
        assert.strictEqual(restore(trial), true)
        trial[7] = 'saved = otherPath();'
        assert.strictEqual(restore(trial), false)
    })

    it('limits evalc recovery to a single unrelated call with literal code', () => {
        const expr = "evalc(['result = run_demo(' ...\n    '\"tiny\", 5489, opts);'])"
        assert.strictEqual(capturedDirectCall(expr, 'helper'), 'run_demo')
        assert.strictEqual(capturedDirectCall(expr, 'run_demo'), null)
        assert.strictEqual(capturedDirectCall(expr.replace('opts', 'helper()'), 'helper'), null)
        assert.strictEqual(capturedDirectCall(expr.replace('opts);', 'opts); other();'), 'helper'), null)
        assert.strictEqual(capturedDirectCall("evalc(['x = foo(' input ');'])", 'helper'), null)
        const capture = "evalc( ...\n 'p.run(cfg, 8, -2, true, RandStream(''mt19937ar'', ''Seed'', 7));')"
        assert.strictEqual(capturedDirectCall(capture, 'helper'), 'p.run')
        assert.strictEqual(capturedDirectCall(capture, 'run'), null)
        assert.strictEqual(capturedDirectCall(capture, 'RandStream'), null)
        assert.strictEqual(capturedDirectCall(capture.replace('cfg', 'next(cfg)'), 'helper'), null)
        assert.strictEqual(capturedDirectCall(capture.replace(");'", "); extra();'"), 'helper'), null)
    })

    it('pairs only a captured working directory with a known private directory visit', () => {
        const lines = ['function test()', "d = fullfile(fileparts(which('pkg.worker')), 'private');",
            'saved = pwd;', 'restore = onCleanup(@() cd(saved));', 'cd(d);', 'end']
        const { source, context, dispatch } = fixture(lines)
        assert.deepStrictEqual(privateDirectoryVisits(source, context, dispatch.cdCalls).map(v => v.anchor), ['pkg.worker'])
        assert.deepStrictEqual(privateDirectoryVisits(source, { ...context, shadowedPathBuiltins: new Set(['which']) }, dispatch.cdCalls), [])
        for (const change of ['cd(opts.artifactRoot);', 'cd(saved);']) {
            const altered = fixture(lines.map(line => line === 'cd(d);' ? change : line))
            assert.deepStrictEqual(privateDirectoryVisits(altered.source, altered.context, altered.dispatch.cdCalls), [])
        }
    })

    it('includes only the filename stem bound to the moved file in a local directory listing', () => {
        const lines = ['function version()', 'folder = fileparts(mfilename("fullpath"));',
            'names = ["worker.m", ...', '    "another.m"];', 'disp("worker.m") % "worker.m"',
            'info = dir(fullfile(folder, names(i)));', 'end']
        const dir = path.join(root, '+pkg')
        const { source, context } = fixture(lines, false, path.join(dir, 'version.m'))
        const target = canonicalFileKey(path.join(dir, 'worker.m'))
        const sites = relativeFileListSites(context.codeInfo, source, 'worker', target)
        assert.deepStrictEqual(sites.map(s => [s.range.start.line, s.range.start.character, s.range.end.character]), [[2, 10, 16]])
        assert.deepStrictEqual(relativeFileListSites(context.codeInfo, source, 'worker', canonicalFileKey(path.join(root, 'worker.m'))), [])
        const other = fixture(lines.map(line => line.startsWith('info') ? 'disp(names(i));' : line), false, path.join(dir, 'version.m'))
        assert.deepStrictEqual(relativeFileListSites(other.context.codeInfo, other.source, 'worker', target), [])
    })
})
