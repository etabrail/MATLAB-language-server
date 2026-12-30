// Copyright 2026 The MathWorks, Inc.

import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import localCodeInfo from '../../src/indexing/local/LocalCodeInfo'

const file = '/work/probe.m'
const wrap = (body: string): string => 'function y = probe(x, b)\n' + body + '\nend\n'

async function scope (body: string) {
    const result = await localCodeInfo(wrap(body), file)
    assert.ok(result, body)
    return result.globalScope.functionScopes[0]
}

describe('Local MATLAB index records', () => {
    it('matches the complete R2026b record for a new package caller', async () => {
        const input = 'function y = probe(x)\n    y = callee(x) + 17;\nend\n'
        function ref (name: string, line: number, column: number) {
            const range = [line, column, line, column + name.length]
            return { name, range, components: [{ name, range }] }
        }
        const x = ref('x', 0, 19)
        const y = ref('y', 0, 9)
        const write = ref('y', 1, 4)
        assert.deepEqual(await localCodeInfo(input, 'C:\\work\\+p\\+tools\\private\\probe.m'), {
            package: ['p.tools'],
            hasClassInfo: false,
            sections: [{ name: ['Section1'], range: [0, 0, 3, 0], isExplicit: false }],
            classReferences: [],
            conditionalBlocks: [],
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                globals: [],
                functionOrUnboundReferences: [],
                functionScopes: [{
                    declarationNameId: { name: 'probe', range: [0, 13, 0, 18] },
                    range: [0, 0, 2, 3],
                    isPublic: true,
                    isConstructor: false,
                    isStaticMethod: false,
                    isPrototype: false,
                    inputArgs: ['x'],
                    outputArgs: ['y'],
                    variableDefinitions: [x, y, write],
                    variableReferences: [y, x, write, ref('x', 1, 15)],
                    functionOrUnboundReferences: [{ ...ref('callee', 1, 8), firstArgIdName: 'x' }],
                    argumentsBlocks: [],
                    globals: [],
                    nestedScopes: []
                }]
            }
        })
    })

    it('keeps UTF-16 positions, direct arguments and continued calls', async () => {
        const result = await scope('s = "🧮"; y = methods(x) + events ...\n    (x) + foo(Name=bar(b));')
        const calls = result.functionOrUnboundReferences
        assert.deepEqual(calls.map(c => [c.name, c.firstArgIdName]), [
            ['methods', 'x'], ['events', 'x'], ['foo', undefined], ['bar', 'b']
        ])
        assert.deepEqual(calls[0].range, [1, 14, 1, 21])
    })

    it('binds all reads after discovering assignments and preserves index arguments', async () => {
        const result = await scope('gain = x;\ny = gain(:,1) + foo(x(:,1)) + x{b}.a + x{1}{b};')
        assert.deepEqual(result.functionOrUnboundReferences.map(r => r.name), ['foo'])
        assert.deepEqual(result.variableReferences.slice(-7).map(r => r.name), ['y', 'gain', 'x', 'x', 'b', 'x', 'b'])
        const indexed = await scope('s(x).a(b) = x;\ny = s;')
        assert.deepEqual(indexed.variableDefinitions.slice(-2).map(r => r.name), ['s', 'y'])
        assert.deepEqual(indexed.variableReferences.slice(-6).map(r => r.name), ['s', 'x', 'b', 'x', 'y', 's'])
    })

    it('orders nested blocks by their closing positions and binds catch variables', async () => {
        const data = await localCodeInfo(wrap([
            'function helper()', 'if b', 'disp(x);', 'end', 'end',
            'try', 'y = compute(x);', 'catch err', 'y = err.message;', 'end'
        ].join('\n')), file)
        assert.ok(data)
        assert.deepEqual(data.conditionalBlocks.map(b => b.endKeywordRange[0]), [4, 10])
        assert.deepEqual(data.conditionalBlocks[1].middleKeywordRanges, [[8, 0, 8, 5]])
        const fn = data.globalScope.functionScopes[0]
        assert.deepEqual(fn.variableReferences.slice(-3).map(r => r.name), ['err', 'y', 'err.message'])
        assert.ok(!fn.variableDefinitions.some(r => r.name === 'err'))
        assert.deepEqual(fn.nestedScopes[0].variableReferences.map(r => r.name), ['b', 'x'])
    })

    it('defers a statement on the line after a bare catch and keeps a named exception', async () => {
        for (const body of [
            'try\n    y=foo(x);\ncatch\n    cleanup\nend',
            'try\n    y=foo(x);\ncatch % ignore\n    cleanup;\n    y=b;\nend'
        ]) assert.equal(await localCodeInfo(wrap(body), file), undefined, body)
        const named = await scope('try\n    y=foo(x);\ncatch cleanup\n    y=cleanup.message;\nend')
        assert.deepEqual(named.variableReferences.slice(-3).map(r => r.name), ['cleanup', 'y', 'cleanup.message'])
        assert.deepEqual(named.functionOrUnboundReferences.map(r => r.name), ['foo'])
    })

    it('defers property accessors but indexes the same methods without the prefix', async () => {
        const source = (signature: string): string => [
            'classdef Sensor', '    properties (Constant)', '        Limit = 2', '    end',
            '    methods', '        function ' + signature, '            disp(t);', '        end', '    end', 'end', ''
        ].join('\n')
        for (const [prefix, signature] of [['get.', 'v = get.Limit(t)'], ['set.', 't = set.Limit(t, v)']]) {
            const plain = await localCodeInfo(source(signature.replace(prefix, '')), '/work/Sensor.m')
            assert.equal(plain?.globalScope.classScope?.nestedScopes[0].declarationNameId.name, 'Limit')
            assert.equal(await localCodeInfo(source(signature), '/work/Sensor.m'), undefined, signature)
        }
    })

    it('indexes test methods with constants, ignored arguments and zero-argument closures', async () => {
        const source = [
            'classdef Sensor < matlab.unittest.TestCase',
            '    properties (Constant)', '        Limit = 2', '    end',
            '    methods (Test)', '        function check(t, ~)',
            '            t.verifyError(@() calc(t.Limit), "sample:bad");',
            '        end', '    end', 'end', ''
        ].join('\n')
        const data = await localCodeInfo(source, '/work/Sensor.m')
        assert.ok(data?.hasClassInfo)
        assert.deepEqual(data.classReferences.map(r => r.name), ['Sensor', 'matlab.unittest.TestCase'])
        const cls = data.globalScope.classScope
        assert.ok(cls)
        assert.deepEqual(cls.properties, [{ name: 'Limit', range: [2, 8, 2, 13], isPublic: true }])
        assert.deepEqual(cls.methodsBlocks, [{ name: 'methods (Test)', range: [4, 4, 8, 7] }])
        const fn = cls.nestedScopes[0]
        assert.deepEqual(fn.inputArgs, ['t', ''])
        assert.deepEqual(fn.variableReferences.map(r => r.name), ['t', 't.verifyError', 't.Limit'])
        assert.deepEqual(fn.functionOrUnboundReferences.map(r => r.name), ['calc'])
    })

    it('defers ambiguous bindings, incomplete buffers and unsupported classes to MATLAB', async () => {
        for (const code of [
            wrap('y = gain(x) + gain(:,1);'), wrap('y = methods ...\n {x};'),
            wrap('y = gain(x,:);'), wrap('y = f(,);'), wrap('y = @(x) x;'),
            'function y=probe(x)\ny=x;\nif x\ny=1;\nend', '%% Heading\n' + wrap('y = x;'),
            'y = f(1);', 'classdef probe\nmethods\nfunction y = f(t)\ny = probe();\nend\nend\nend',
            'classdef probe\nend\nfunction y = f()\ny=probe();\nend',
            'classdef probe\nproperties (Access = private)\nvalue\nend\nend'
        ]) assert.equal(await localCodeInfo(code, file), undefined, code)
        assert.equal(await localCodeInfo(wrap('y=x;'), '/work/@C/probe.m'), undefined)
        assert.equal(await localCodeInfo(wrap('y=x;'), '/work/other.m'), undefined)
    })

    it('defers excessive nesting without affecting later wide files', async () => {
        const parens = (n: number): string => wrap('y = ' + '('.repeat(n) + 'x' + ')'.repeat(n) + ';')
        assert.ok(await localCodeInfo(parens(32), file))
        assert.equal(await localCodeInfo(parens(33), file), undefined)
        assert.equal(await localCodeInfo(wrap('y=x' + '+x'.repeat(1000) + ';'), file), undefined)
        assert.equal(await localCodeInfo(wrap('y=x' + '+x'.repeat(20000) + ';'), file), undefined)
        const wide = await scope('y = x;\n' + 'y = y+1;\n'.repeat(128))
        assert.equal(wide.variableDefinitions.length, 132)
    })
})
