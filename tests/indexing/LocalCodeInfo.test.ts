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

    it('includes the property accessor prefix in the method name and its range', async () => {
        const source = (signature: string): string => [
            'classdef Sensor', '    properties (Constant)', '        Limit = 2', '    end',
            '    methods', '        function ' + signature, '            disp(t);', '        end', '    end', 'end', ''
        ].join('\n')
        for (const [prefix, signature] of [['get.', 'v = get.Limit(t)'], ['set.', 't = set.Limit(t, v)']]) {
            const plain = await localCodeInfo(source(signature.replace(prefix, '')), '/work/Sensor.m')
            assert.equal(plain?.globalScope.classScope?.nestedScopes[0].declarationNameId.name, 'Limit')
            const method = (await localCodeInfo(source(signature), '/work/Sensor.m'))?.globalScope.classScope?.nestedScopes[0]
            const start = '        function '.length + signature.indexOf(prefix)
            assert.deepEqual(method?.declarationNameId, { name: prefix + 'Limit', range: [5, start, 5, start + 9] })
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

    it('keeps captures but hides shadowed parameters of nested anonymous functions', async () => {
        const fn = await scope('u = 2;\nf = @(x) callee(x) + b;\ng = @(u) @(v) other(u, v);\ny = f(x) + g(u);')
        assert.deepEqual(fn.variableReferences.map(r => r.name), ['y', 'x', 'b', 'u', 'f', 'b', 'g', 'y', 'f', 'x', 'g', 'u'])
        assert.deepEqual(fn.functionOrUnboundReferences.map(r => [r.name, r.firstArgIdName]), [
            ['callee', undefined], ['other', undefined]
        ])
    })

    it('records positional input types in the declaring function only', async () => {
        const source = [
            'function y=probe(x)', 'y=double(x);', 'end',
            'function y=local(x)', 'arguments', 'x (1,1) double', 'end', 'y=double(x);', 'end', ''
        ].join('\n')
        const result = await localCodeInfo(source, file)
        assert.ok(result)
        assert.deepEqual(result.classReferences.map(r => [r.name, r.range[0]]), [['double', 5], ['double', 7]])
        const [primary, local] = result.globalScope.functionScopes
        assert.equal(primary.functionOrUnboundReferences[0].name, 'double')
        assert.deepEqual(local.argumentsBlocks, [{ range: [4, 0, 6, 3] }])
        assert.deepEqual(local.variableDefinitions.map(r => r.range[0]), [5, 3, 3, 7])
        assert.deepEqual(local.variableReferences.map(r => r.range[0]), [3, 3, 5, 7, 7])
    })

    it('indexes validator and default calls without applying body dispatch rules', async () => {
        const input = [
            'function z=probe(x,y)', 'arguments', 'x double {mustBePositive(x)}',
            'y double = make(x)', 'end', '', 'z = other(x) + y;', 'end'
        ].join('\n')
        const data = await localCodeInfo(input, file)
        const fn = data?.globalScope.functionScopes[0]
        assert.deepEqual(fn?.argumentsBlocks, [{ range: [1, 0, 4, 3] }])
        assert.deepEqual(fn?.functionOrUnboundReferences.map(r => [r.name, r.firstArgIdName]), [
            ['mustBePositive', undefined], ['make', undefined], ['other', 'x']
        ])
        assert.deepEqual(fn?.variableReferences.map(r => r.name), ['z', 'x', 'y', 'x', 'x', 'y', 'x', 'z', 'x', 'y'])
    })

    it('binds the input name separately from its name-value field', async () => {
        const input = [
            'function z=probe(x,opts)', 'arguments', 'x double', 'opts.Mode string = "x"', 'end',
            'z=foo(x,opts.Mode);', 'end'
        ].join('\n')
        const fn = (await localCodeInfo(input, file))?.globalScope.functionScopes[0]
        assert.deepEqual(fn?.variableDefinitions.map(r => r.name), ['x', 'opts', 'x', 'opts', 'z', 'z'])
        assert.deepEqual(fn?.variableReferences.map(r => r.name), ['z', 'x', 'opts', 'x', 'opts', 'z', 'x', 'opts.Mode'])
    })

    it('indexes event blocks and keeps the first line of continued access lists', async () => {
        const source = [
            'classdef Sensor < handle', 'events', 'Updated', 'Changed', 'end',
            'properties', 'Value double {mustBeInteger}', 'end',
            'methods (Access = {?p.A,...', '    ?q.B})', 'function y=read(obj)', 'y=obj.Value;', 'end', 'end', 'end'
        ].join('\n')
        const info = await localCodeInfo(source, '/work/Sensor.m')
        const cls = info?.globalScope.classScope
        assert.deepEqual(cls?.eventsBlocks, [{ name: 'events', range: [1, 0, 4, 3] }])
        assert.deepEqual(cls?.methodsBlocks, [{ name: 'methods (Access = {?p.A,...', range: [8, 0, 13, 3] }])
        assert.equal(cls?.nestedScopes[0].isPublic, true)
        assert.deepEqual(info?.classReferences.map(r => r.name), ['Sensor', 'handle', 'double'])
    })

    it('inherits argument types in nested functions', async () => {
        const input = [
            'function y=probe(x)', 'arguments', 'x double', 'end', 'y=local(x);',
            'function y=local(x)', 'y=double(x);', 'end', 'end', ''
        ].join('\n')
        const data = await localCodeInfo(input, file)
        assert.deepEqual(data?.classReferences.map(r => [r.name, r.range[0]]), [['double', 2], ['double', 6]])
        assert.deepEqual(data?.globalScope.functionScopes[0].nestedScopes[0].functionOrUnboundReferences, [])
    })

    it('keeps immutable properties public and reads explicit static and access flags', async () => {
        const source = [
            'classdef (Hidden, Abstract) Sensor', 'properties (Abstract, SetAccess=immutable)', 'Name', 'end',
            "methods (Access='private', Static=true)", 'function y=read(x)', 'y=x;', 'end', 'end', 'end'
        ].join('\n')
        const cls = (await localCodeInfo(source, '/work/Sensor.m'))?.globalScope.classScope
        assert.equal(cls?.properties[0].isPublic, true)
        assert.equal(cls?.nestedScopes[0].isStaticMethod, true)
        assert.equal(cls?.nestedScopes[0].isPublic, false)
    })

    it('keeps qualified types, hidden members and signed enumeration values', async () => {
        const source = [
            'classdef (Sealed) Sensor', 'properties (Hidden, SetAccess=private)', 'Value tools.Sample', 'end',
            'methods', 'function y=read(obj,x)', 'arguments', 'obj Sensor', 'x tools.Sample',
            'end', 'y=x;', 'end', 'end', 'end'
        ].join('\n')
        const info = await localCodeInfo(source, '/work/Sensor.m')
        assert.deepEqual(info?.classReferences.map(r => r.name), ['Sensor', 'tools.Sample', 'Sensor', 'tools.Sample'])
        assert.equal(info?.globalScope.classScope?.properties[0].isPublic, true)
        const enumeration = 'classdef (Sealed = true) Mode < int8\nenumeration\nOff(-1)\nOn(1)\nend\nend\n'
        const mode = await localCodeInfo(enumeration, '/work/Mode.m')
        assert.deepEqual(mode?.globalScope.classScope?.enumerations.map(r => r.name), ['Off', 'On'])
    })

    it('orders declarations before arguments and assignments and puts loop variables last', async () => {
        const fn = await scope('persistent p\nglobal g h\nglobal g\nparfor i = 1:3\np(i) = x;\nend\ny = g + h;')
        assert.deepEqual(fn.globals, ['g', 'h', 'g'])
        assert.deepEqual(fn.variableDefinitions.map(d => d.name), ['p', 'g', 'h', 'g', 'x', 'b', 'y', 'p', 'y', 'i'])
    })

    it('preserves section endpoints and separates script references from local functions', async () => {
        const data = await localCodeInfo('%% First\nx=3;\n%% Second\ny=foo(x);\n', file)
        assert.deepEqual(data?.sections, [
            { name: ['First'], range: [0, 0, 1, 4], isExplicit: true },
            { name: ['Second'], range: [2, 0, 4, 9], isExplicit: true }
        ])
        assert.equal(data?.globalScope.functionOrUnboundReferences[0].firstArgIdName, 'x')
        const mixed = await localCodeInfo('item = 3;\n' + wrap('y = item(x);') + 'z = probe(item);\n', file)
        assert.deepEqual(mixed?.globalScope.variableDefinitions.map(d => d.name), ['item', 'z'])
        assert.equal(mixed?.globalScope.functionScopes[0].isPublic, true)
        assert.equal(mixed?.globalScope.functionScopes[0].functionOrUnboundReferences[0].name, 'item')
        const secondary = await localCodeInfo(wrap('y=x;').replace('probe', 'primary') + wrap('y=x;'), file)
        assert.deepEqual(secondary?.globalScope.functionScopes.map(f => f.isPublic), [false, false])
    })

    it('tracks package ancestors and marks only direct class folder members', async () => {
        const folder = 'C:\\work\\+tools\\alpha\\beta\\+sub\\@Sensor'
        const data = await localCodeInfo(wrap('y=x;'), folder + '\\probe.m')
        assert.deepEqual(data?.package, ['tools.sub'])
        assert.equal(data?.classDefFolder, folder)
        assert.equal(data?.hasClassInfo, true)
        const helper = await localCodeInfo(wrap('y=x;'), folder + '\\private\\probe.m')
        assert.equal(helper?.hasClassInfo, false)
        assert.equal(helper?.classDefFolder, undefined)
    })

    it('binds method references using property types declared later', async () => {
        const source = [
            'classdef Sensor', 'methods', 'function show(~)', 'disp(Later);', 'end', 'end',
            'properties (Access=private)', 'Value (1,1) Later', 'end', 'end'
        ].join('\n')
        const info = await localCodeInfo(source, '/work/Sensor.m')
        assert.deepEqual(info?.classReferences.map(r => [r.name, r.range[0]]), [['Sensor', 0], ['Later', 3], ['Later', 7]])
        const cls = info?.globalScope.classScope
        assert.equal(cls?.properties[0].isPublic, false)
        assert.equal(cls?.nestedScopes[0].functionOrUnboundReferences[0].firstArgIdName, 'Later')
        const late = source.replace('methods', 'properties\nFirst = Later.make(3)\nend\nmethods')
        assert.equal(await localCodeInfo(late, '/work/Sensor.m'), undefined)
    })

    it('records superclass dispatch and the arguments inside it separately', async () => {
        const source = [
            'classdef Device < tools.Base', 'methods', 'function y=read(obj,x)',
            'y=read@tools.Base(obj,x);', 'end', 'end', 'end'
        ].join('\n')
        const data = await localCodeInfo(source, '/work/Device.m')
        assert.deepEqual(data?.classReferences.map(r => r.name), ['Device', 'tools.Base', 'tools.Base'])
        const fn = data?.globalScope.classScope?.nestedScopes[0]
        assert.deepEqual(fn?.functionOrUnboundReferences.map(r => [r.name, r.firstArgIdName]), [['read', undefined]])
        assert.deepEqual(fn?.variableReferences.map(r => r.name), ['y', 'obj', 'x', 'y', 'obj', 'x'])
        const indirect = await localCodeInfo(source.replace('read@tools.Base', 'read@tools.Parent'), '/work/Device.m')
        assert.deepEqual(indirect?.classReferences.map(r => r.name), ['Device', 'tools.Base', 'tools.Parent'])
    })

    it('keeps enumeration members and starts a method prototype at the first output', async () => {
        const source = [
            'classdef Sensor', 'enumeration', 'Low, High', 'end', 'methods (Static)',
            '    [x,y] = read(t)', 'end', 'end'
        ].join('\n')
        const cls = (await localCodeInfo(source, '/work/@Sensor/Sensor.m'))?.globalScope.classScope
        assert.deepEqual(cls?.enumerations.map(e => e.name), ['Low', 'High'])
        const fn = cls?.nestedScopes[0]
        assert.equal(fn?.isPrototype, true)
        assert.equal(fn?.isStaticMethod, true)
        assert.deepEqual(fn?.outputArgs, ['x', 'y'])
        assert.deepEqual(fn?.range, [5, 5, 5, 19])
    })

    it('keeps the leading identifier of a dynamic chain and evaluates all later indices in order', async () => {
        const fn = await scope('y = x.(b)(1).name(callee(b)) + x.(b){2}.(b);')
        assert.deepEqual(fn.variableReferences.slice(4).map(r => [r.name, r.range[1]]), [
            ['x', 4], ['b', 7], ['b', 25], ['x', 31], ['b', 34], ['b', 41]
        ])
        assert.deepEqual(fn.functionOrUnboundReferences.map(r => [r.name, r.firstArgIdName]), [['callee', 'b']])
        const fields = await scope('x.(b).c = 1;\nx.(b)(2).d = b;\nx.a{1}{b} = 3;\ny = x;')
        assert.deepEqual(fields.variableDefinitions.map(r => r.name), ['x', 'b', 'y', 'x', 'x', 'x.a', 'y'])
        const dynamic = await scope('y = x.(b)(1).(g);')
        assert.deepEqual(dynamic.functionOrUnboundReferences.map(r => r.name), ['g'])
        const dotted = await scope('y = tools. ...\n    run(x);')
        assert.deepEqual(dotted.functionOrUnboundReferences, [{
            name: 'tools.run', range: [1, 4, 2, 7],
            components: [{ name: 'tools', range: [1, 4, 1, 9] }, { name: 'run', range: [2, 4, 2, 7] }]
        }])
    })

    it('separates argument groups, repeated option names and ignored inputs', async () => {
        const repeated = await scope([
            'arguments', 'x double', 'end', 'arguments (Repeating)', 'b double', 'end',
            'arguments (Output)', 'y single', 'end', 'y = x;'
        ].join('\n'))
        assert.deepEqual(repeated.argumentsBlocks.map(b => b.range), [[1, 0, 3, 3], [4, 0, 6, 3], [7, 0, 9, 3]])
        assert.deepEqual(repeated.variableDefinitions.map(r => r.name), ['x', 'b', 'y', 'x', 'b', 'y', 'y'])
        const output = await scope('arguments (Output)\ny double\nend\ny = x;')
        assert.deepEqual(output.variableDefinitions.map(r => r.name), ['y', 'x', 'b', 'y', 'y'])
        const grouped = await scope('arguments\nx double\nb.Mode string\nb.Name string\nend\ny = x;')
        assert.deepEqual(grouped.variableDefinitions.map(r => r.name), ['x', 'b', 'b', 'x', 'b', 'y', 'y'])
        const options = await localCodeInfo(wrap('arguments\nx double\nb.?tools.Options\nend\ny = x;'), file)
        assert.deepEqual(options?.classReferences[1], { name: 'tools.Options', range: [3, 3, 3, 16] })
        const ignored = await localCodeInfo('function y = probe(~, x)\narguments\n~ double\nx double\nend\ny = x;\nend\n', file)
        assert.deepEqual(ignored?.classReferences.map(t => t.range), [[2, 2, 2, 8], [3, 2, 3, 8]])
        assert.deepEqual(ignored?.globalScope.functionScopes[0].variableDefinitions.map(r => r.name), ['x', 'x', 'y', 'y'])
    })

    it('binds class attributes, initializers and superclass calls across methods', async () => {
        const source = [
            'classdef Probe < handle', 'properties (SetObservable, GetAccess=private) % Flags',
            'A double = double.empty', 'end', 'methods', 'function y=foo(obj)', 'y=double(obj.A);', 'end', 'end', 'end'
        ].join('\n')
        const info = await localCodeInfo(source, '/work/Probe.m')
        assert.deepEqual(info?.classReferences.map(r => r.name), ['Probe', 'handle', 'double', 'double', 'double'])
        assert.equal(info?.globalScope.classScope?.properties[0].isPublic, false)
        assert.deepEqual(info?.globalScope.classScope?.propertiesBlocks, [
            { name: 'properties (SetObservable, GetAccess=private) % Flags', range: [1, 0, 3, 3] }
        ])
        const events = await localCodeInfo('classdef probe\nevents (NotifyAccess=private)\nChanged\nend\nend', file)
        assert.deepEqual(events?.globalScope.classScope?.eventsBlocks, [
            { name: 'events (NotifyAccess=private)', range: [1, 0, 3, 3] }
        ])
        const separated = await localCodeInfo('classdef probe\nmethods(Static); % Factory  \nend\nend', file)
        assert.equal(separated?.globalScope.classScope?.methodsBlocks[0].name, 'methods(Static); % Factory')
        const cls = await localCodeInfo([
            'classdef Probe', 'methods', 'function y=run(obj)', 'y=Other.Constant;', 'end',
            'function y=call(obj)', 'y=call@Other(obj);', 'end', 'end', 'end'
        ].join('\n'), '/work/Probe.m')
        assert.deepEqual(cls?.classReferences.map(r => [r.name, r.range[0]]), [['Probe', 0], ['Other', 3], ['Other', 6]])
        const member = await localCodeInfo(wrap('x = fetch@tools.Parent(x,b);\ny = x;'), '/work/@Device/probe.m')
        assert.deepEqual(member?.classReferences.map(r => r.name), ['tools.Parent'])
        assert.equal(member?.globalScope.functionScopes[0].functionOrUnboundReferences[0].name, 'fetch')
    })

    it('keeps sections inside their branch and distinguishes continuations from text', async () => {
        const nested = await localCodeInfo(wrap('%% Inside\ny = x;'), file)
        assert.deepEqual(nested?.sections[1], { name: ['Inside'], range: [1, 0, 2, 6], isExplicit: true })
        for (const header of ['if x > 0 % wait...', "if strcmp(x, '...')"]) {
            const info = await localCodeInfo(wrap('y = 0;\n' + header + '\n%% Inner\ny = 1;\nend'), file)
            assert.deepEqual(info?.sections.slice(1), [{ name: ['Inner'], range: [3, 0, 4, 6], isExplicit: true }])
        }
        const branch = await localCodeInfo(wrap('if x\n  y=x;\nelseif x > 0 && ...\n    b\n%% Next\n  y=b;\nend'), file)
        assert.deepEqual(branch?.sections.slice(1), [{ name: ['Next'], range: [5, 0, 6, 6], isExplicit: true }])
        const matrix = await localCodeInfo(wrap('y = [1 2\n%% Middle\n3 x];'), file)
        assert.deepEqual(matrix?.sections, [{ name: ['Section1'], range: [0, 0, 5, 0], isExplicit: false }])
    })

    it('keeps conditional ranges inside block comments and binds only executable text', async () => {
        const info = await localCodeInfo(wrap('%{\nif x\n%% Ghost\ny = hidden(x);\nelse\nfoo(x);\nend\n%}\ny = visible(b);'), file)
        assert.deepEqual(info?.conditionalBlocks, [{
            range: [2, 0, 7, 3], startKeywordRange: [2, 0, 2, 2], endKeywordRange: [7, 0, 7, 3], middleKeywordRanges: [[5, 0, 5, 4]]
        }])
        assert.deepEqual(info?.globalScope.functionScopes[0].functionOrUnboundReferences.map(r => r.name), ['visible'])
        assert.deepEqual(info?.sections, [{ name: ['Section1'], range: [0, 0, 11, 0], isExplicit: false }])
        const nested = await localCodeInfo('%{\nif x\n%{\nif y\nend\n%}\nend\n%}\n', file)
        assert.deepEqual(nested?.conditionalBlocks.map(b => b.range), [[3, 0, 4, 3], [1, 0, 6, 3]])
        assert.deepEqual(nested?.globalScope.functionOrUnboundReferences, [])
    })

    it('defers commented clauses that change an enclosing block in MATLAB', async () => {
        for (const [head, clause] of [
            ['if x', 'else'], ['if x', 'elseif b'], ['if x', 'end'],
            ['switch x\ncase 1', 'case 2'], ['switch x\ncase 1', 'otherwise'], ['try', 'catch err']
        ]) {
            const body = [head, 'y=x;', '%{', clause, '%}', 'y=b;', 'end'].join('\n')
            assert.equal(await localCodeInfo(wrap(body), file), undefined, clause)
        }
    })

    it('keeps control flow within each outer block comment', async () => {
        const opening = ['%{', 'if x', '%}', 'if b', 'y=1;']
        for (const tail of [
            ['%{', 'end', '%}', 'end'],
            ['%{', 'else', '%}', 'y=b;', 'end', '%{', 'end', '%}']
        ]) {
            assert.equal(await localCodeInfo(wrap([...opening, ...tail].join('\n')), file), undefined)
        }

        const splitFunction = '%{\nfunction foo\nif x\nend\n%}\nif b\ny=1;\n%{\nend\n%}\nend'
        assert.equal(await localCodeInfo(wrap(splitFunction), file), undefined)

        const separate = await localCodeInfo(wrap('%{\nif x\nend\n%}\nif b\ny=1;\n%{\nif b\nend\n%}\nend'), file)
        assert.deepEqual(separate?.conditionalBlocks.map(b => b.range), [[2, 0, 3, 3], [8, 0, 9, 3], [5, 0, 11, 3]])
    })

    it('ends implicit scopes at the last statement or empty signature', async () => {
        const block = await localCodeInfo('function y=probe(x)\ny=x;\nif x\ny=1;\nend', file)
        assert.deepEqual(block?.globalScope.functionScopes[0].range, [0, 0, 4, 3])
        const empty = await localCodeInfo('function probe(~, x)\n% Help\n', file)
        assert.deepEqual(empty?.globalScope.functionScopes[0].range, [0, 0, 0, 20])
        const groups = await localCodeInfo('function y = probe(x)\n%% First\ny = helper(x);\n%% Second\ny = y + 1;\n\nfunction z = helper(x)\n%% Inner\nz = x;\n', file)
        assert.deepEqual(groups?.sections.map(r => r.range), [[0, 0, 9, 0], [1, 0, 2, 14], [3, 0, 4, 10], [7, 0, 8, 6]])
    })

    it('binds parallel options, command names and shadowed anonymous parameters', async () => {
        const parallel = await scope('y = zeros(1, x);\nparfor (i = 1:x, b)\ny(i) = i;\nend')
        assert.deepEqual(parallel.variableReferences.map(v => v.name), ['y', 'x', 'b', 'y', 'x', 'i', 'x', 'b', 'y', 'i', 'i'])
        const closure = await scope('y = @(x) cellfun(@x.run, b);')
        assert.deepEqual(closure.variableReferences.map(r => r.name), ['y', 'x', 'b', 'y', 'b'])
        const command = await scope('hold on\ny=x;')
        assert.deepEqual(command.functionOrUnboundReferences.map(r => r.name), ['hold'])
        const assigned = await scope('info = load("data.mat");\ny = x + info.n;')
        assert.deepEqual(assigned.variableReferences.slice(-2).map(r => r.name), ['x', 'info.n'])
    })

    it('defers ambiguous bindings and incomplete buffers to MATLAB', async () => {
        for (const code of [
            wrap('y = gain(x) + gain(:,1);'), wrap('y = methods ...\n {x};'),
            wrap('y = gain(x,:);'), wrap('y = f(,);'), wrap('y = x(1)(2);'),
            wrap('load("data.mat", "info");\ny = x + info;'), wrap('a = x;\na -b\ny = a;'),
            'function y=probe(x)\ny=helper(x);\nend\nfunction z=helper(x)\nz=x;\n'
        ]) assert.equal(await localCodeInfo(code, file), undefined, code)
        assert.equal((await localCodeInfo(wrap('y=x;'), '/work/other.m'))?.globalScope.functionScopes[0].isPublic, false)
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
