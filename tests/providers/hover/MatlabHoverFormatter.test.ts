// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { Location, Position, Range } from 'vscode-languageserver'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import {
    formatNotFoundFallbackHover,
    formatResolvedHover,
    MAX_HOVER_MARKDOWN_CHARS,
    truncateHoverMarkdown
} from '../../../src/providers/hover/MatlabHoverFormatter'

type RangeTuple = [number, number, number, number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

function toRange (t: RangeTuple): Range {
    return Range.create(t[0], t[1], t[2], t[3])
}

function makeRawFn (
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

function makeBaseCodeInfo (overrides: Partial<CodeInfo> = {}): CodeInfo {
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

describe('MatlabHoverFormatter (Wave 8b)', () => {
    let fileInfoIndex: FileInfoIndex

    beforeEach(() => {
        fileInfoIndex = new FileInfoIndex()
    })

    it('formats multiline package functions with ~ placeholders, continuations, arguments blocks, and strips % Copyright', () => {
        const uri = 'file:///repo/matlab/src/+aa/sampleFn.m'
        const src = [
            'function [~, out] = sampleFn( ... % inline header comment',
            '    ~, x, label)',
            '%SAMPLEFN Compute calibrated output.',
            '%',
            '%   [~, out] = aa.sampleFn(~, x, label) preserves duplicate ~ placeholders.',
            '%   Copyright 2026 The MathWorks, Inc.',
            '',
            '    arguments (Input)',
            '        ~',
            '        x (1, :) double {mustBeFinite} = [1, 2]',
            '        label (1, 1) string = "ok)"',
            '    end',
            '    arguments (Output)',
            '        ~',
            '        out (1, :) double',
            '    end',
            '    out = x;',
            'end'
        ].join('\n')

        const fn = makeRawFn('sampleFn', [0, 20, 0, 28], [0, 0, 17, 3], {
            inputArgs: ['x', 'label'],
            outputArgs: ['out'],
            argumentsBlocks: [
                { range: [7, 4, 11, 7] },
                { range: [12, 4, 15, 7] }
            ]
        })
        const codeInfo = makeBaseCodeInfo({
            package: 'aa',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [fn]
            }
        })
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, src)

        const md = formatResolvedHover([Location.create(uri, toRange([0, 20, 0, 28]))], fileInfoIndex)
        assert.ok(md != null)
        assert.ok(md.includes('% package function — aa.sampleFn'))
        assert.ok(md.includes('function [~, out] = sampleFn(~, x, label)'))
        assert.ok(md.includes('arguments (Input)'))
        assert.ok(md.includes('x (1, :) double {mustBeFinite} = [1, 2]'))
        assert.ok(md.includes('arguments (Output)'))
        assert.ok(md.includes('SAMPLEFN Compute calibrated output.'))
        assert.ok(!md.includes('Copyright 2026'))
    })

    it(' handles parameterless declarations, never skips blank lines to grab implementation comments, and supports %{ %} block help', () => {
        const uriNoHelp = 'file:///repo/noHelp.m'
        const srcNoHelp = [
            'function y = noHelp',
            '',
            '% Implementation comment separated by blank line (NOT MATLAB help)',
            'y = 42;',
            'end'
        ].join('\n')
        const fnNoHelp = makeRawFn('noHelp', [0, 13, 0, 19], [0, 0, 4, 3], { outputArgs: ['y'] })
        fileInfoIndex.parseAndStoreCodeInfo(uriNoHelp, makeBaseCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [fnNoHelp]
            }
        }), srcNoHelp)

        const mdNoHelp = formatResolvedHover([Location.create(uriNoHelp, toRange([0, 13, 0, 19]))], fileInfoIndex)
        assert.ok(mdNoHelp != null)
        assert.ok(mdNoHelp.includes('function y = noHelp'))
        assert.ok(!mdNoHelp.includes('Implementation comment'))

        const uriBlock = 'file:///repo/blockHelp.m'
        const srcBlock = [
            'function blockHelp()',
            '%{',
            'Block help line 1',
            '',
            '%% Inside block comment stays intact',
            'Block help line 2',
            '%}',
            'disp(1);',
            'end'
        ].join('\n')
        const fnBlock = makeRawFn('blockHelp', [0, 9, 0, 18], [0, 0, 8, 3])
        fileInfoIndex.parseAndStoreCodeInfo(uriBlock, makeBaseCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [fnBlock]
            }
        }), srcBlock)

        const mdBlock = formatResolvedHover([Location.create(uriBlock, toRange([0, 9, 0, 18]))], fileInfoIndex)
        assert.ok(mdBlock != null)
        assert.ok(mdBlock.includes('Block help line 1'))
        assert.ok(mdBlock.includes('%% Inside block comment stays intact'))
        assert.ok(mdBlock.includes('Block help line 2'))
    })

    it('returns null on malformed/unbalanced function headers and labels local/nested/private functions distinctly', () => {
        const badUri = 'file:///repo/badHeader.m'
        const badSrc = 'function [a, b = badHeader(x\nend\n'
        const badFn = makeRawFn('badHeader', [0, 17, 0, 26], [0, 0, 1, 3])
        fileInfoIndex.parseAndStoreCodeInfo(badUri, makeBaseCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [badFn]
            }
        }), badSrc)
        assert.strictEqual(
            formatResolvedHover([Location.create(badUri, toRange([0, 17, 0, 26]))], fileInfoIndex),
            null
        )

        const privUri = 'file:///repo/+pkg/private/secretHelper.m'
        const privSrc = 'function y = secretHelper(x)\n%SECRETHELPER Private helper.\ny = x;\nend\n'
        const privFn = makeRawFn('secretHelper', [0, 13, 0, 25], [0, 0, 3, 3])
        fileInfoIndex.parseAndStoreCodeInfo(privUri, makeBaseCodeInfo({
            package: 'pkg',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [privFn]
            }
        }), privSrc)
        const privMd = formatResolvedHover([Location.create(privUri, toRange([0, 13, 0, 25]))], fileInfoIndex)
        assert.ok(privMd != null)
        assert.ok(privMd.includes('% private function — secretHelper'))
        assert.ok(!privMd.includes('private/'))
        assert.ok(!privMd.includes('pkg.secretHelper'))

        const hostUri = 'file:///repo/+pkg/hostFn.m'
        const hostSrc = [
            'function y = hostFn(x)',
            '    y = innerNested(x) + fileLocal(x);',
            '    function z = innerNested(a)',
            '        z = a + 1;',
            '    end',
            'end',
            'function w = fileLocal(b)',
            '    w = b * 2;',
            'end'
        ].join('\n')
        const nestedFn = makeRawFn('innerNested', [2, 17, 2, 28], [2, 4, 4, 7], { isPublic: false })
        const mainFn = makeRawFn('hostFn', [0, 13, 0, 19], [0, 0, 5, 3], { nestedScopes: [nestedFn] })
        const localFn = makeRawFn('fileLocal', [6, 13, 6, 22], [6, 0, 8, 3], { isPublic: false })
        fileInfoIndex.parseAndStoreCodeInfo(hostUri, makeBaseCodeInfo({
            package: 'pkg',
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [mainFn, localFn]
            }
        }), hostSrc)

        const nestedMd = formatResolvedHover([Location.create(hostUri, toRange([2, 17, 2, 28]))], fileInfoIndex)
        assert.ok(nestedMd != null && nestedMd.includes('% nested function in hostFn'))
        assert.ok(!nestedMd.includes('pkg.innerNested'))

        const localMd = formatResolvedHover([Location.create(hostUri, toRange([6, 13, 6, 22]))], fileInfoIndex)
        assert.ok(localMd != null && localMd.includes('% local function in hostFn.m'))
        assert.ok(!localMd.includes('pkg.fileLocal'))
    })

    it('formats classdef, constructors, properties, enums, events, and @Class concrete-over-prototype with prototype help fallback', () => {
        const classFolderUri = 'file:///repo/+pkg/@Sensor'
        const classUri = 'file:///repo/+pkg/@Sensor/Sensor.m'
        const extMethodUri = 'file:///repo/+pkg/@Sensor/calibrate.m'

        const classSrc = [
            'classdef (Sealed) Sensor < handle',
            '%SENSOR Precision IQ sensor.',
            '    properties (Constant)',
            '        MaxRate (1, 1) double = 100 % Hz cap',
            '    end',
            '    enumeration',
            '        Idle (0) % Standby state',
            '    end',
            '    events (ListenAccess = protected)',
            '        Triggered % Fired on threshold',
            '    end',
            '    methods',
            '        function obj = Sensor(id)',
            '        %SENSOR Construct sensor.',
            '            obj.Id = id;',
            '        end',
            '        % Prototype doc on Sensor.m used when calibrate.m has no local help',
            '        y = calibrate(obj, gain)',
            '    end',
            'end'
        ].join('\n')

        const extMethodSrc = [
            'function y = calibrate(obj, gain)',
            '    y = gain;',
            'end'
        ].join('\n')

        const ctorFn = makeRawFn('Sensor', [12, 23, 12, 29], [12, 8, 15, 11], { isConstructor: true })
        const protoFn = makeRawFn('calibrate', [17, 12, 17, 21], [17, 8, 17, 32], { isPrototype: true })
        const classCodeInfo = makeBaseCodeInfo({
            package: 'pkg',
            hasClassInfo: true,
            classDefFolder: classFolderUri,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Sensor', range: [0, 18, 0, 24] },
                    range: [0, 0, 19, 3],
                    isPublic: true,
                    baseClasses: [{ name: 'handle', range: [0, 27, 0, 33] }],
                    propertiesBlocks: [{ name: 'properties (Constant)', range: [2, 4, 4, 7] }],
                    enumerationsBlocks: [{ name: 'enumeration', range: [5, 4, 7, 7] }],
                    eventsBlocks: [{ name: 'events (ListenAccess = protected)', range: [8, 4, 10, 7] }],
                    methodsBlocks: [{ name: 'methods', range: [11, 4, 18, 7] }],
                    properties: [{ name: 'MaxRate', range: [3, 8, 3, 15], isPublic: true }],
                    enumerations: [{ name: 'Idle', range: [6, 8, 6, 12], isPublic: true }],
                    nestedScopes: [ctorFn, protoFn]
                },
                functionScopes: []
            }
        })

        const extMethodCodeInfo = makeBaseCodeInfo({
            package: 'pkg',
            hasClassInfo: true,
            classDefFolder: classFolderUri,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFn('calibrate', [0, 13, 0, 22], [0, 0, 2, 3])]
            }
        })

        fileInfoIndex.parseAndStoreCodeInfo(classUri, classCodeInfo, classSrc)
        fileInfoIndex.parseAndStoreCodeInfo(extMethodUri, extMethodCodeInfo, extMethodSrc)

        // 1. Classdef (and ClassName(...) constructor call targets resolve to classdef)
        const clsMd = formatResolvedHover([Location.create(classUri, toRange([0, 18, 0, 24]))], fileInfoIndex)
        assert.ok(clsMd != null)
        assert.ok(clsMd.includes('% class (Sealed)'))
        assert.ok(clsMd.includes('classdef (Sealed) pkg.Sensor < handle'))
        assert.ok(clsMd.includes('SENSOR Precision IQ sensor.'))

        // 2. Constructor declaration itself
        const ctorMd = formatResolvedHover([Location.create(classUri, toRange([12, 23, 12, 29]))], fileInfoIndex)
        assert.ok(ctorMd != null)
        assert.ok(ctorMd.includes('% constructor of pkg.Sensor'))
        assert.ok(ctorMd.includes('function obj = Sensor(id)'))
        assert.ok(ctorMd.includes('SENSOR Construct sensor.'))

        // 3. Property (also used when get.MaxRate / set.MaxRate resolves to Property)
        const propMd = formatResolvedHover([Location.create(classUri, toRange([3, 8, 3, 15]))], fileInfoIndex)
        assert.ok(propMd != null)
        assert.ok(propMd.includes('% property (Constant) — pkg.Sensor.MaxRate'))
        assert.ok(propMd.includes('MaxRate (1, 1) double = 100'))
        assert.ok(propMd.includes('Hz cap'))

        // 4. Enum member
        const enumMd = formatResolvedHover([Location.create(classUri, toRange([6, 8, 6, 12]))], fileInfoIndex)
        assert.ok(enumMd != null)
        assert.ok(enumMd.includes('% enumeration member — pkg.Sensor.Idle'))
        assert.ok(enumMd.includes('Idle (0)'))
        assert.ok(enumMd.includes('Standby state'))

        // 5. Event declaration with ListenAccess attribute
        const evMd = formatResolvedHover([Location.create(classUri, toRange([9, 8, 9, 17]))], fileInfoIndex)
        assert.ok(evMd != null)
        assert.ok(evMd.includes('% event (ListenAccess = protected) — pkg.Sensor.Triggered'))
        assert.ok(evMd.includes('Fired on threshold'))

        // 6. @Class concrete method preferred over prototype IN EITHER ORDER (Medium #4), falling back to prototype's doc comment
        const methodMd = formatResolvedHover([
            Location.create(classUri, toRange([17, 12, 17, 21])),
            Location.create(extMethodUri, toRange([0, 13, 0, 22]))
        ], fileInfoIndex)
        assert.ok(methodMd != null)
        assert.ok(methodMd.includes('% method of pkg.Sensor — pkg.Sensor.calibrate'))
        assert.ok(methodMd.includes('function y = calibrate(obj, gain)'))
        assert.ok(methodMd.includes('Prototype doc on Sensor.m used when calibrate.m has no local help'))

        const reversedMethodMd = formatResolvedHover([
            Location.create(extMethodUri, toRange([0, 13, 0, 22])),
            Location.create(classUri, toRange([17, 12, 17, 21]))
        ], fileInfoIndex)
        assert.strictEqual(reversedMethodMd, methodMd)

        // Unrelated locations in @Sensor/Sensor.m (e.g., classdef or property) MUST NOT be discarded
        // when paired with concrete @Sensor/calibrate.m (Re-audit Medium #1 -> heterogeneous -> null!)
        assert.strictEqual(
            formatResolvedHover([
                Location.create(extMethodUri, toRange([0, 13, 0, 22])),
                Location.create(classUri, toRange([0, 18, 0, 24]))
            ], fileInfoIndex),
            null
        )
        assert.strictEqual(
            formatResolvedHover([
                Location.create(classUri, toRange([17, 12, 17, 21])),
                Location.create(extMethodUri, toRange([0, 13, 0, 22])),
                Location.create(classUri, toRange([3, 8, 3, 15]))
            ], fileInfoIndex),
            null
        )
    })

    it('handles multi-location variables/persistent/struct fields, bare global fallback, and script (0,0) vs variable (0,0)', () => {
        const fnUri = 'file:///repo/stateful.m'
        const fnSrc = [
            'function stateful()',
            '    persistent store',
            '    global G_ONLY',
            '    store = struct();',
            '    cfg.alpha = 1;',
            '    cfg.alpha = 2;',
            'end'
        ].join('\n')
        const fn = makeRawFn('stateful', [0, 9, 0, 17], [0, 0, 6, 3], {
            globals: ['G_ONLY'],
            variableDefinitions: [
                { name: 'store', range: [3, 4, 3, 9], components: [{ name: 'store', range: [3, 4, 3, 9] }] },
                {
                    name: 'cfg.alpha',
                    range: [4, 4, 4, 13],
                    components: [
                        { name: 'cfg', range: [4, 4, 4, 7] },
                        { name: 'alpha', range: [4, 8, 4, 13] }
                    ]
                },
                {
                    name: 'cfg.alpha',
                    range: [5, 4, 5, 13],
                    components: [
                        { name: 'cfg', range: [5, 4, 5, 7] },
                        { name: 'alpha', range: [5, 8, 5, 13] }
                    ]
                }
            ]
        })
        fileInfoIndex.parseAndStoreCodeInfo(fnUri, makeBaseCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [fn]
            }
        }), fnSrc)

        // Persistent declaration + assignment (2 locations)
        const persMd = formatResolvedHover([
            Location.create(fnUri, toRange([1, 15, 1, 20])),
            Location.create(fnUri, toRange([3, 4, 3, 9]))
        ], fileInfoIndex)
        assert.ok(persMd != null)
        assert.ok(persMd.includes('persistent store'))
        assert.ok(persMd.includes('2 definition/write sites in stateful'))

        // Multi-site struct-field writes
        const fieldMd = formatResolvedHover([
            Location.create(fnUri, toRange([4, 8, 4, 13])),
            Location.create(fnUri, toRange([5, 8, 5, 13]))
        ], fileInfoIndex)
        assert.ok(fieldMd != null)
        assert.ok(fieldMd.includes('% struct field (2 field write sites in stateful)'))
        assert.ok(fieldMd.includes('cfg.alpha'))

        // Bare global G_ONLY fallback on not_found
        const globalMd = formatNotFoundFallbackHover(fnUri, Position.create(2, 13), fileInfoIndex)
        assert.ok(globalMd != null)
        assert.ok(globalMd.includes('global G_ONLY'))

        // Direct (0,0) on a script starting with a variable assignment does NOT trigger script-header fallback,
        // while (0,0)-(0,0) script usage sentinel DOES render script hover
        const varScriptUri = 'file:///repo/varAtZero.m'
        const varScriptSrc = 'x0 = 1;\n'
        fileInfoIndex.parseAndStoreCodeInfo(varScriptUri, makeBaseCodeInfo({
            globalScope: {
                variableDefinitions: [{ name: 'x0', range: [0, 0, 0, 2], components: [{ name: 'x0', range: [0, 0, 0, 2] }] }],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: []
            }
        }), varScriptSrc)
        assert.strictEqual(formatNotFoundFallbackHover(varScriptUri, Position.create(0, 0), fileInfoIndex), null)
        const varHover = formatResolvedHover([Location.create(varScriptUri, toRange([0, 0, 0, 2]))], fileInfoIndex)
        assert.ok(varHover != null && varHover.includes('local variable') && varHover.includes('x0'))

        const docScriptUri = 'file:///repo/initScript.m'
        const docScriptSrc = '%INITSCRIPT Initialize paths.\naddpath(\'src\');\n'
        fileInfoIndex.parseAndStoreCodeInfo(docScriptUri, makeBaseCodeInfo(), docScriptSrc)
        const scriptSentinelHover = formatResolvedHover([Location.create(docScriptUri, toRange([0, 0, 0, 0]))], fileInfoIndex)
        assert.ok(scriptSentinelHover != null && scriptSentinelHover.includes('% script — initScript.m') && scriptSentinelHover.includes('INITSCRIPT Initialize paths.'))
        const scriptDirectZeroHover = formatNotFoundFallbackHover(docScriptUri, Position.create(0, 0), fileInfoIndex)
        assert.ok(scriptDirectZeroHover != null && scriptDirectZeroHover.includes('INITSCRIPT Initialize paths.'))
    })

    it('truncates oversized hover output cleanly within 4096 chars without breaking code fences or UTF-16 surrogate pairs', () => {
        const emojiChunk = '😀'.repeat(600)
        const longFence = '```matlab\nfunction big()\n' + `% ${emojiChunk}\n`.repeat(10) + '```'
        const truncated = truncateHoverMarkdown(longFence, 300)
        assert.ok(truncated.length <= 300)
        assert.ok(truncated.endsWith('*(truncated)*'))

        // Verify balanced ``` fences
        const fenceMatches = truncated.split('\n').filter(l => l.trimStart().startsWith('```'))
        assert.strictEqual(fenceMatches.length % 2, 0, 'Expected closing code fence to be preserved')

        // Verify zero lone UTF-16 surrogates
        for (let i = 0; i < truncated.length; i++) {
            const code = truncated.charCodeAt(i)
            if (code >= 0xD800 && code <= 0xDBFF) {
                const next = truncated.charCodeAt(i + 1)
                assert.ok(next >= 0xDC00 && next <= 0xDFFF, `Unpaired high surrogate at index ${i}`)
                i += 1
            } else {
                assert.ok(!(code >= 0xDC00 && code <= 0xDFFF), `Unpaired low surrogate at index ${i}`)
            }
        }
        assert.strictEqual(MAX_HOVER_MARKDOWN_CHARS, 4096)

        // CommonMark 0-3 leading space fence indentation rule:
        // (a) 4-space indented closing-looking line inside open ```matlab fence does NOT close it -> appends \n```
        const openWithFourSpaceInner = '```matlab\n    ```'
        assert.strictEqual(truncateHoverMarkdown(openWithFourSpaceInner, 300), '```matlab\n    ```\n```')
        // (b) 4-space indented opening-looking line outside any fence is indented code, NOT an open fence -> unchanged
        const fourSpaceCodeLine = '    ```matlab\ncode'
        assert.strictEqual(truncateHoverMarkdown(fourSpaceCodeLine, 300), fourSpaceCodeLine)
    })

    it('formats private, protected, and ?Class access-list badges on methods and properties', () => {
        const uri = 'file:///repo/Guard.m'
        const src = [
            'classdef Guard',
            '    properties (GetAccess = protected, SetAccess = {?FriendA, ?FriendB})',
            '        Token (1, 1) string',
            '    end',
            '    methods (Static, Access = private)',
            '        function y = secret(x)',
            '            y = x;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const secretFn = makeRawFn('secret', [5, 21, 5, 27], [5, 8, 7, 11], { isStaticMethod: true, isPublic: false })
        fileInfoIndex.parseAndStoreCodeInfo(uri, makeBaseCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Guard', range: [0, 9, 0, 14] },
                    range: [0, 0, 9, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                    enumerationsBlocks: [],
                    eventsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [4, 4, 8, 7] }],
                    properties: [{ name: 'Token', range: [2, 8, 2, 13], isPublic: false }],
                    enumerations: [],
                    nestedScopes: [secretFn]
                },
                functionScopes: []
            }
        }), src)

        const propMd = formatResolvedHover([Location.create(uri, toRange([2, 8, 2, 13]))], fileInfoIndex)
        assert.ok(propMd != null)
        assert.ok(propMd.includes('GetAccess = protected'))
        assert.ok(propMd.includes('SetAccess = {?FriendA, ?FriendB}'))

        const methodMd = formatResolvedHover([Location.create(uri, toRange([5, 21, 5, 27]))], fileInfoIndex)
        assert.ok(methodMd != null)
        assert.ok(methodMd.includes('(Static, Access = private)'))
    })

    it('qualifies package classdef by exact declaration range on attribute-name collisions and terminates pre-decl %{ %} at Copyright', () => {
        // Low #9: `classdef (Sealed) Sealed` in `+pkg` must become `classdef (Sealed) pkg.Sealed` (never `classdef (pkg.Sealed) Sealed`),
        // and Low #8: pre-declaration `%{ ... %}` block must stop at `Copyright` rather than retaining lines after `Copyright`.
        const uri = 'file:///repo/+pkg/Sealed.m'
        const src = [
            '%{',
            'SEALED Pre-declaration block summary.',
            'Copyright 2026 The MathWorks, Inc.',
            'License prose after copyright must NOT be retained.',
            '%}',
            'classdef (Sealed) Sealed < handle',
            'end'
        ].join('\n')
        fileInfoIndex.parseAndStoreCodeInfo(uri, makeBaseCodeInfo({
            package: 'pkg',
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'Sealed', range: [5, 18, 5, 24] },
                    range: [5, 0, 6, 3],
                    isPublic: true,
                    baseClasses: [{ name: 'handle', range: [5, 27, 5, 33] }],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    eventsBlocks: [],
                    methodsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: []
                },
                functionScopes: []
            }
        }), src)

        const clsMd = formatResolvedHover([Location.create(uri, toRange([5, 18, 5, 24]))], fileInfoIndex)
        assert.ok(clsMd != null)
        assert.ok(clsMd.includes('classdef (Sealed) pkg.Sealed < handle'), clsMd)
        assert.ok(!clsMd.includes('(pkg.Sealed)'), clsMd)
        assert.ok(clsMd.includes('SEALED Pre-declaration block summary.'), clsMd)
        assert.ok(!clsMd.includes('Copyright 2026'), clsMd)
        assert.ok(!clsMd.includes('License prose after copyright'), clsMd)

        // Re-audit Low #3 & #4: plain-% pre-declaration Copyright cutoff (preserving summary BEFORE Copyright
        // and dropping license lines AFTER Copyright) + nested %{ %} delimiter stripping
        const plainPreUri = 'file:///repo/PlainPre.m'
        const plainPreSrc = [
            '% Summary before plain copyright.',
            '% Copyright 2026 Example Corp.',
            '% License prose after plain copyright must be dropped.',
            'classdef PlainPre',
            '    methods',
            '        %{',
            '        Outer nested block intro.',
            '        %{',
            '        Inner nested block body.',
            '        %}',
            '        %}',
            '        function run(obj)',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const runFn = makeRawFn('run', [11, 17, 11, 20], [11, 8, 12, 11])
        fileInfoIndex.parseAndStoreCodeInfo(plainPreUri, makeBaseCodeInfo({
            hasClassInfo: true,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: 'PlainPre', range: [3, 9, 3, 17] },
                    range: [3, 0, 14, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    eventsBlocks: [],
                    methodsBlocks: [{ name: 'methods', range: [4, 4, 13, 7] }],
                    properties: [],
                    enumerations: [],
                    nestedScopes: [runFn]
                },
                functionScopes: []
            }
        }), plainPreSrc)

        const plainClsMd = formatResolvedHover([Location.create(plainPreUri, toRange([3, 9, 3, 17]))], fileInfoIndex)
        assert.ok(plainClsMd != null)
        assert.ok(plainClsMd.includes('Summary before plain copyright.'), plainClsMd)
        assert.ok(!plainClsMd.includes('Copyright 2026'), plainClsMd)
        assert.ok(!plainClsMd.includes('License prose after plain copyright'), plainClsMd)

        const nestedMethodMd = formatResolvedHover([Location.create(plainPreUri, toRange([11, 17, 11, 20]))], fileInfoIndex)
        assert.ok(nestedMethodMd != null)
        assert.ok(nestedMethodMd.includes('Outer nested block intro.'), nestedMethodMd)
        assert.ok(nestedMethodMd.includes('Inner nested block body.'), nestedMethodMd)
        assert.ok(!nestedMethodMd.includes('%{'), nestedMethodMd)
        assert.ok(!nestedMethodMd.includes('%}'), nestedMethodMd)
    })

    it('formats hover for root struct variables initialized via dotted field writes', () => {
        const fileInfoIndex = new FileInfoIndex()
        const uri = 'file:///repo/structHover.m'
        const src = 'function structHover()\n    s.a = 1;\nend\n'
        const fn = makeRawFn('structHover', [0, 9, 0, 20], [0, 0, 2, 3], {
            variableDefinitions: [{
                name: 's.a',
                range: [1, 4, 1, 7],
                components: [
                    { name: 's', range: [1, 4, 1, 5] },
                    { name: 'a', range: [1, 6, 1, 7] }
                ]
            }]
        })
        fileInfoIndex.parseAndStoreCodeInfo(uri, makeBaseCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [fn]
            }
        }), src)

        const rootMd = formatResolvedHover([Location.create(uri, toRange([1, 4, 1, 5]))], fileInfoIndex)
        assert.ok(rootMd != null, 'Expected non-null hover for root struct variable s')
        assert.ok(rootMd.includes('s'), rootMd)
    })
})
