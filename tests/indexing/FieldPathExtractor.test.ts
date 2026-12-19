// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import {
    extractFileFieldPathIR,
    getCachedOrExtractFileFieldPathIR,
    parseFunctionHeader
} from '../../src/indexing/FieldPathExtractor'
import { SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import { toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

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

describe('FieldPathExtractor (Wave 9a)', () => {
    it('parses multiline function headers preserving positional order, ~ placeholders, whitespace outputs, and varargin/varargout', () => {
        const src = [
            'function [y ~ meta varargout] = sampleFn( ...',
            '    cfg, ~, varargin)',
            'y = cfg.x;',
            'end'
        ].join('\n')
        const idx = new FileInfoIndex()
        const ci = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/sampleFn.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeRawFunction('sampleFn', [0, 32, 0, 40], [0, 0, 3, 3], {
                            inputArgs: ['cfg', 'varargin'],
                            outputArgs: ['y', 'meta', 'varargout']
                        })
                    ]
                }
            }),
            src
        )
        const fnScope = ci.globalScopeInfo.functionScopes.get('sampleFn')!.functionScopeInfo!
        const header = parseFunctionHeader(new SourceIndex(src), fnScope)
        assert.deepStrictEqual(header.outputParams, ['y', null, 'meta', 'varargout'])
        assert.deepStrictEqual(header.inputParams, ['cfg', null, 'varargin'])
        assert.strictEqual(header.hasVarargin, true)
        assert.strictEqual(header.hasVarargout, true)
    })

    it('classifies singleton-cell, empty-cell, multi-cell, and variable-value struct(...) shapes accurately', () => {
        const src = [
            'function testShapes(entries, maybeCell)',
            'sScalar = struct(\'fields\', {entries}, \'count\', 3);',
            'sEmpty = struct(\'a\', {});',
            'sMulti = struct(\'a\', {1, 2});',
            'sVar = struct(\'a\', maybeCell);',
            'sConv = struct(entries);',
            'end'
        ].join('\n')
        const idx = new FileInfoIndex()
        const ci = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/testShapes.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeRawFunction('testShapes', [0, 9, 0, 19], [0, 0, 6, 3], {
                            inputArgs: ['entries', 'maybeCell']
                        })
                    ]
                }
            }),
            src
        )
        const ir = extractFileFieldPathIR(ci, src, '/repo/testShapes.m')
        const scope = ir.scopes[0]
        assert.strictEqual(scope.syntaxIssues.length, 0)
        const shapes = new Map<string, string>()
        for (const stmt of scope.statements) {
            if (stmt.kind === 'assign' && stmt.lhs.kind === 'var') {
                if (stmt.rhs.kind === 'struct_literal') {
                    shapes.set(stmt.lhs.name, stmt.rhs.shape)
                } else if (stmt.rhs.kind === 'struct_conversion') {
                    shapes.set(stmt.lhs.name, 'conversion')
                }
            }
        }
        assert.strictEqual(shapes.get('sScalar'), 'scalar')
        assert.strictEqual(shapes.get('sEmpty'), 'non_scalar')
        assert.strictEqual(shapes.get('sMulti'), 'non_scalar')
        assert.strictEqual(shapes.get('sVar'), 'unknown_cell')
        assert.strictEqual(shapes.get('sConv'), 'conversion')
    })

    it('handles indexed end, multi-statement lines, chained indexing, anonymous captures, and omitted function end', () => {
        const src = [
            'function f(baseCfg, val, fn)',
            'badCfgs = {};',
            'c = baseCfg; c.channel.cfo = -0.01; badCfgs{end + 1} = c;',
            'v = val(1).(fn{1});',
            'h = @(x) x.localField + baseCfg.channel.cfo;',
            'function helper(a)',
            'y = a.z;'
        ].join('\n')
        const idx = new FileInfoIndex()
        const ci = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/f.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeRawFunction('f', [0, 9, 0, 10], [0, 0, 4, 44], {
                            inputArgs: ['baseCfg', 'val', 'fn'],
                            variableDefinitions: [
                                { name: 'badCfgs', range: [1, 0, 1, 7], components: [{ name: 'badCfgs', range: [1, 0, 1, 7] }] },
                                { name: 'c', range: [2, 0, 2, 1], components: [{ name: 'c', range: [2, 0, 2, 1] }] },
                                { name: 'v', range: [3, 0, 3, 1], components: [{ name: 'v', range: [3, 0, 3, 1] }] },
                                { name: 'h', range: [4, 0, 4, 1], components: [{ name: 'h', range: [4, 0, 4, 1] }] }
                            ]
                        }),
                        makeRawFunction('helper', [5, 9, 5, 15], [5, 0, 6, 8], {
                            inputArgs: ['a']
                        })
                    ]
                }
            }),
            src
        )
        const ir = extractFileFieldPathIR(ci, src, '/repo/f.m')
        assert.strictEqual(ir.syntaxIssues.length, 0)
        const fScope = ir.scopes.find(s => s.shortName === 'f')!
        assert.strictEqual(fScope.statements.length, 6)
        // badCfgs{end + 1} = c parsed as indexed LHS without treating `end` as block terminator
        const badAssign = fScope.statements[3]
        assert.strictEqual(badAssign.kind, 'assign')
        if (badAssign.kind === 'assign') {
            assert.strictEqual(badAssign.lhs.kind, 'indexed')
            if (badAssign.lhs.kind === 'indexed') {
                assert.strictEqual(badAssign.lhs.rootName, 'badCfgs')
                assert.strictEqual(badAssign.lhs.indexKind, 'brace')
            }
        }
        // val(1).(fn{1}) parsed as indexed_access with trailing dynamic segment
        const chainedAssign = fScope.statements[4]
        assert.strictEqual(chainedAssign.kind, 'assign')
        if (chainedAssign.kind === 'assign') {
            assert.strictEqual(chainedAssign.rhs.kind, 'indexed_access')
            if (chainedAssign.rhs.kind === 'indexed_access') {
                assert.strictEqual(chainedAssign.rhs.trailingSegments.length, 1)
                assert.strictEqual(chainedAssign.rhs.trailingSegments[0].kind, 'dynamic')
            }
        }
        // Anonymous function captures baseCfg but NOT lambda parameter x
        const handleAssign = fScope.statements[5]
        assert.strictEqual(handleAssign.kind, 'assign')
        if (handleAssign.kind === 'assign') {
            assert.strictEqual(handleAssign.rhs.kind, 'anonymous_func')
            if (handleAssign.rhs.kind === 'anonymous_func') {
                assert.deepStrictEqual(handleAssign.rhs.params, ['x'])
                assert.deepStrictEqual(handleAssign.rhs.capturedVars, ['baseCfg'])
            }
        }
        // Local helper with omitted `end` still extracted cleanly
        const helperScope = ir.scopes.find(s => s.shortName === 'helper')!
        assert.strictEqual(helperScope.statements.length, 1)
    })

    it('recognizes keyParamIndices with persistent and helper syntax', () => {
        const src = [
            'function out = validateLike(cfg)',
            'persistent expected expectedNames',
            'if isempty(expected)',
            '    expected = makeModel();',
            '    expectedNames = fieldnames(expected);',
            'end',
            'if ~isstruct(cfg)',
            '    fail(\'bad\');',
            'end',
            'out = expected;',
            'end',
            'function fail(msg)',
            'error(\'id\', msg);',
            'end',
            'function val = getField(src, key, def)',
            'if isfield(src, key)',
            '    val = src.(key);',
            'else',
            '    val = def;',
            'end',
            'end',
            'function cacheLike(k, v)',
            'persistent store',
            'if isempty(store)',
            '    store = struct();',
            'end',
            'store.(k) = v;',
            'end'
        ].join('\n')
        const idx = new FileInfoIndex()
        const ci = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/validateLike.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeRawFunction('validateLike', [0, 15, 0, 27], [0, 0, 10, 3], {
                            inputArgs: ['cfg'],
                            outputArgs: ['out']
                        }),
                        makeRawFunction('fail', [11, 9, 11, 13], [11, 0, 13, 3], {
                            inputArgs: ['msg']
                        }),
                        makeRawFunction('getField', [14, 15, 14, 23], [14, 0, 20, 3], {
                            inputArgs: ['src', 'key', 'def'],
                            outputArgs: ['val']
                        }),
                        makeRawFunction('cacheLike', [21, 9, 21, 18], [21, 0, 27, 3], {
                            inputArgs: ['k', 'v']
                        })
                    ]
                }
            }),
            src
        )
        const ir = extractFileFieldPathIR(ci, src, '/repo/validateLike.m')
        const getFieldScope = ir.scopes.find(s => s.shortName === 'getField')!
        assert.deepStrictEqual(getFieldScope.keyParamIndices, [1])
    })

    it('detects builtin shadowing, function-scope clear/load, numeric setfield/getfield indexing, and unsupported_syntax fail-closed', () => {
        const src = [
            'function f(s, idx)',
            'clear s;',
            'load(\'data.mat\');',
            'x = setfield(s, 1, \'a\', 5);',
            'y = getfield(s, {1}, \'a\');',
            'z = s.a(1;',
            'end',
            'function isfield(a, b)',
            'end'
        ].join('\n')
        const idx = new FileInfoIndex()
        const ci = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/taint.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeRawFunction('f', [0, 9, 0, 10], [0, 0, 6, 3], {
                            inputArgs: ['s', 'idx']
                        }),
                        makeRawFunction('isfield', [7, 9, 7, 16], [7, 0, 8, 3], {
                            inputArgs: ['a', 'b']
                        })
                    ]
                }
            }),
            src
        )
        const ir = extractFileFieldPathIR(ci, src, '/repo/taint.m')
        const fScope = ir.scopes.find(s => s.shortName === 'f')!
        assert.strictEqual(fScope.shadowedBuiltins.has('isfield'), true)
        assert.strictEqual(fScope.statements[0].kind, 'clear')
        assert.strictEqual(fScope.statements[1].kind, 'bare_load')
        assert.strictEqual(fScope.statements[2].kind, 'assign')
        if (fScope.statements[2].kind === 'assign') {
            assert.strictEqual(fScope.statements[2].rhs.kind, 'setfield')
            if (fScope.statements[2].rhs.kind === 'setfield') {
                assert.strictEqual(fScope.statements[2].rhs.isDynamicOrIndexed, true)
            }
        }
        assert.strictEqual(fScope.statements[3].kind, 'assign')
        if (fScope.statements[3].kind === 'assign') {
            assert.strictEqual(fScope.statements[3].rhs.kind, 'getfield')
            if (fScope.statements[3].rhs.kind === 'getfield') {
                assert.strictEqual(fScope.statements[3].rhs.isDynamicOrIndexed, true)
            }
        }
        assert.ok(fScope.syntaxIssues.length > 0, 'Unbalanced delimiter must emit unsupported_syntax issue')
    })

    it('invalidates WeakMap IR cache when MatlabCodeInfo instance or normalized source changes', () => {
        const src1 = 'function f(s)\nx = s.a;\nend'
        const src2 = 'function f(s)\nx = s.b;\nend'
        const idx = new FileInfoIndex()
        const ci1 = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/cacheTest.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeRawFunction('f', [0, 9, 0, 10], [0, 0, 2, 3], { inputArgs: ['s'] })]
                }
            }),
            src1
        )
        const ir1a = getCachedOrExtractFileFieldPathIR(ci1, src1, '/repo/cacheTest.m')
        const ir1b = getCachedOrExtractFileFieldPathIR(ci1, src1, '/repo/cacheTest.m')
        assert.strictEqual(ir1a, ir1b)

        // Same codeInfo object with changed source text invalidates cache
        const ir1c = getCachedOrExtractFileFieldPathIR(ci1, src2, '/repo/cacheTest.m')
        assert.notStrictEqual(ir1a, ir1c)

        // Replaced MatlabCodeInfo object (even without generation change) invalidates cache
        const ci2 = idx.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/cacheTest.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeRawFunction('f', [0, 9, 0, 10], [0, 0, 2, 3], { inputArgs: ['s'] })]
                }
            }),
            src1
        )
        const ir2 = getCachedOrExtractFileFieldPathIR(ci2, src1, '/repo/cacheTest.m')
        assert.notStrictEqual(ir1a, ir2)
    })

    it('handles char-concat vs string-array keys, shadowed non-cell builtins, indexed-LHS tails, nested key mutation, and fail-closed syntax issues', () => {
        const idx = new FileInfoIndex()
        const extract = (fsPath: string, src: string, raw: Parameters<typeof makeCodeInfo>[0]) => {
            const ci = idx.parseAndStoreCodeInfo(toCanonicalFileUri(fsPath), makeCodeInfo(raw), src)
            return extractFileFieldPathIR(ci, src, fsPath)
        }

        // 1. Char concatenation ['a','b'] -> single key 'ab', while ["a","b"] -> ['a','b']
        const keySrc = [
            'function f(s)',
            'a = isfield(s, [\'a\', \'b\']);',
            'b = isfield(s, ["a", "b"]);',
            'end'
        ].join('\n')
        const irKey = extract('/repo/keyForms.m', keySrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('f', [0, 9, 0, 10], [0, 0, 3, 3], { inputArgs: ['s'] })]
            }
        })
        const ks = irKey.scopes[0]
        assert.strictEqual(ks.statements[0].kind, 'assign')
        if (ks.statements[0].kind === 'assign' && ks.statements[0].rhs.kind === 'isfield') {
            assert.deepStrictEqual(ks.statements[0].rhs.literalKeys?.map(k => k.key), ['ab'])
        }
        assert.strictEqual(ks.statements[1].kind, 'assign')
        if (ks.statements[1].kind === 'assign' && ks.statements[1].rhs.kind === 'isfield') {
            assert.deepStrictEqual(ks.statements[1].rhs.literalKeys?.map(k => k.key), ['a', 'b'])
        }

        // 2. Shadowed local `string` helper prevents false scalar proof in struct('a', string(0))
        const shadowSrc = [
            'function s = f()',
            's = struct(\'a\', string(0));',
            'end',
            'function out = string(~)',
            'out = {1, 2};',
            'end'
        ].join('\n')
        const irShadow = extract('/repo/shadowNonCell.m', shadowSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    makeRawFunction('f', [0, 13, 0, 14], [0, 0, 2, 3], { outputArgs: ['s'] }),
                    makeRawFunction('string', [3, 15, 3, 21], [3, 0, 5, 3], { outputArgs: ['out'] })
                ]
            }
        })
        const shStmt = irShadow.scopes[0].statements[0]
        assert.strictEqual(shStmt.kind, 'assign')
        if (shStmt.kind === 'assign' && shStmt.rhs.kind === 'struct_literal') {
            assert.strictEqual(shStmt.rhs.shape, 'unknown_cell')
        }

        // 3. Indexed-LHS trailing indexes and dynamic selectors are preserved in indexExprs
        const lhsSrc = [
            'function out = g(out, keys, dynKey)',
            'out(1).a(keys.b) = 0;',
            'out(1).(dynKey) = 1;',
            'end'
        ].join('\n')
        const irLhs = extract('/repo/lhsTails.m', lhsSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('g', [0, 15, 0, 16], [0, 0, 3, 3], { inputArgs: ['out', 'keys', 'dynKey'], outputArgs: ['out'] })]
            }
        })
        const l0 = irLhs.scopes[0].statements[0]
        assert.strictEqual(l0.kind, 'assign')
        if (l0.kind === 'assign' && l0.lhs.kind === 'indexed') {
            assert.strictEqual(l0.lhs.indexExprs.length, 2)
            assert.strictEqual(l0.lhs.indexExprs[1].kind, 'dotted_access')
        }
        const l1 = irLhs.scopes[0].statements[1]
        assert.strictEqual(l1.kind, 'assign')
        if (l1.kind === 'assign' && l1.lhs.kind === 'indexed') {
            assert.strictEqual(l1.lhs.hasTrailingDynamic, true)
            assert.strictEqual(l1.lhs.indexExprs.length, 2)
        }

        // 4. Fail-closed syntax issues: unterminated single/double quotes at newline, malformed header, unterminated if block
        const badSrc = [
            'function h(a, 123)',
            'x = \'unterminated',
            'y = "also_unterminated',
            'if a',
            '    z = 1;'
        ].join('\n')
        const irBad = extract('/repo/badSyntax.m', badSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('h', [0, 9, 0, 10], [0, 0, 4, 10], { inputArgs: ['a'] })]
            }
        })
        const reasons = irBad.syntaxIssues.map(i => i.reason).join(' | ')
        assert.ok(reasons.includes('Malformed function input parameter list'), reasons)
        assert.ok(reasons.includes('Unterminated single-quoted character vector'), reasons)
        assert.ok(reasons.includes('Unterminated double-quoted string literal'), reasons)
        assert.ok(reasons.includes('Unterminated if block'), reasons)

        // 6. Nested key mutation excludes key parameter from keyParamIndices (#5b)
        const nestedKeySrc = [
            'function v = h(s, k)',
            '    mutateKey();',
            '    v = s.(k);',
            '    function mutateKey()',
            '        k = \'other\';',
            '    end',
            'end'
        ].join('\n')
        const irNestKey = extract('/repo/nestedKey.m', nestedKeySrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    makeRawFunction('h', [0, 13, 0, 14], [0, 0, 6, 3], {
                        inputArgs: ['s', 'k'],
                        outputArgs: ['v'],
                        nestedScopes: [
                            makeRawFunction('mutateKey', [3, 13, 3, 22], [3, 4, 5, 7], {
                                variableDefinitions: [{ name: 'k', range: [4, 8, 4, 9], components: [{ name: 'k', range: [4, 8, 4, 9] }] }]
                            })
                        ]
                    })
                ]
            }
        })
        assert.deepStrictEqual(irNestKey.scopes[0].keyParamIndices, [])

        // 7. Sibling nested function `string` shadows builtin in `struct('a', string(0))` (#15)
        const sibSrc = [
            'function outer()',
            '    function s = f()',
            '        s = struct(\'a\', string(0));',
            '    end',
            '    function out = string(~)',
            '        out = {1, 2};',
            '    end',
            'end'
        ].join('\n')
        const irSib = extract('/repo/sibShadow.m', sibSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    makeRawFunction('outer', [0, 9, 0, 14], [0, 0, 7, 3], {
                        nestedScopes: [
                            makeRawFunction('f', [1, 17, 1, 18], [1, 4, 3, 7], { outputArgs: ['s'] }),
                            makeRawFunction('string', [4, 19, 4, 25], [4, 4, 6, 7], { outputArgs: ['out'] })
                        ]
                    })
                ]
            }
        })
        const fSib = irSib.scopes.find(s => s.shortName === 'f')
        assert.ok(fSib != null)
        assert.strictEqual(fSib.statements[0].kind, 'assign')
        if (fSib.statements[0].kind !== 'assign') {
            assert.fail('Expected assign statement')
        }
        assert.strictEqual(fSib.statements[0].rhs.kind, 'struct_literal')
        if (fSib.statements[0].rhs.kind !== 'struct_literal') {
            assert.fail('Expected struct_literal RHS')
        }
        assert.strictEqual(fSib.statements[0].rhs.shape, 'unknown_cell')

        // 8. Omitted function-closing `end` with inner `if ... end` emits ZERO syntax issues (#17)
        const omitEndSrc = [
            'function y = f(x)',
            'if x',
            '    y = 1;',
            'end'
        ].join('\n')
        const irOmit = extract('/repo/omitEnd.m', omitEndSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('f', [0, 13, 0, 14], [0, 0, 3, 3], { inputArgs: ['x'], outputArgs: ['y'] })]
            }
        })
        assert.strictEqual(irOmit.syntaxIssues.length, 0, `Unexpected syntax issues: ${JSON.stringify(irOmit.syntaxIssues)}`)

        // 9. Consecutive-comma header `function y = f(a,,b)` emits malformed header issue (#17)
        const commaSrc = [
            'function y = f(a,,b)',
            'y = a;',
            'end'
        ].join('\n')
        const irComma = extract('/repo/badComma.m', commaSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('f', [0, 13, 0, 14], [0, 0, 2, 3], { inputArgs: ['a', 'b'], outputArgs: ['y'] })]
            }
        })
        assert.ok(irComma.syntaxIssues.some(i => i.reason.includes('Malformed function input parameter list')))

        // 10. Dynamic-first LHS tail `s.(k).a(keys.b) = 0` preserves trailingExprs (#7)
        const dynTailSrc = [
            'function f(s, k, keys)',
            's.(k).a(keys.b) = 0;',
            'end'
        ].join('\n')
        const irDynTail = extract('/repo/dynTail.m', dynTailSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('f', [0, 9, 0, 10], [0, 0, 2, 3], { inputArgs: ['s', 'k', 'keys'] })]
            }
        })
        const dt0 = irDynTail.scopes[0].statements[0]
        assert.strictEqual(dt0.kind, 'assign')
        if (dt0.kind !== 'assign') {
            assert.fail('Expected assign statement')
        }
        assert.strictEqual(dt0.lhs.kind, 'dynamic_field')
        if (dt0.lhs.kind !== 'dynamic_field') {
            assert.fail('Expected dynamic_field LHS')
        }
        assert.strictEqual(dt0.lhs.hasTrailingDynamicOrIndex, true)
        assert.strictEqual(dt0.lhs.trailingExprs?.length, 1)
        assert.strictEqual(dt0.lhs.trailingExprs?.[0].kind, 'dotted_access')

        // 11. Script trailing unmatched `end` emits FieldSyntaxIssue (Round 3 #4)
        const scriptEndSrc = [
            's = struct(\'a\', 1);',
            'v = s.a;',
            'end'
        ].join('\n')
        const irScriptEnd = extract('/repo/scriptEnd.m', scriptEndSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: []
            }
        })
        assert.ok(irScriptEnd.syntaxIssues.some(i => i.reason.includes('Unexpected unmatched end keyword')))

        // 12. Adjacent output parameter `[a~]` without separator emits malformed header issue (Round 3 #6)
        const adjOutSrc = [
            'function [a~] = f()',
            'a = 1;',
            'end'
        ].join('\n')
        const irAdjOut = extract('/repo/adjOut.m', adjOutSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('f', [0, 16, 0, 17], [0, 0, 2, 3], { outputArgs: ['a'] })]
            }
        })
        assert.ok(irAdjOut.syntaxIssues.some(i => i.reason.includes('Malformed function output parameter list')))

        // 13. Bare `true`/`false` retain identifier + range, and `short_circuit` retains evaluationContext
        const logicalSrc = [
            'function v = logicalCtx(flag, s)',
            'if false & s.x',
            '    v = true || s.x;',
            'end',
            'end'
        ].join('\n')
        const irLogical = extract('/repo/logicalCtx.m', logicalSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('logicalCtx', [0, 13, 0, 23], [0, 0, 4, 3], {
                    inputArgs: ['flag', 's'],
                    outputArgs: ['v']
                })]
            }
        })
        const ifStmt = irLogical.scopes[0].statements[0]
        assert.strictEqual(ifStmt.kind, 'branch')
        if (ifStmt.kind !== 'branch') {
            assert.fail('Expected branch statement')
        }
        const cond = ifStmt.branches[0].condExpr
        assert.ok(cond != null && cond.kind === 'short_circuit')
        if (cond == null || cond.kind !== 'short_circuit') {
            assert.fail('Expected short_circuit condition')
        }
        assert.strictEqual(cond.operator, '&')
        assert.strictEqual(cond.evaluationContext, 'conditional')
        assert.deepStrictEqual(cond.operands[0], {
            kind: 'var',
            name: 'false',
            range: { start: { line: 1, character: 3 }, end: { line: 1, character: 8 } }
        })
        const assignStmt = ifStmt.branches[0].body[0]
        assert.strictEqual(assignStmt.kind, 'assign')
        if (assignStmt.kind !== 'assign' || assignStmt.rhs.kind !== 'short_circuit') {
            assert.fail('Expected short_circuit RHS assignment')
        }
        assert.strictEqual(assignStmt.rhs.operator, '||')
        assert.strictEqual(assignStmt.rhs.evaluationContext, 'value')
        assert.deepStrictEqual(assignStmt.rhs.operands[0], {
            kind: 'var',
            name: 'true',
            range: { start: { line: 2, character: 8 }, end: { line: 2, character: 12 } }
        })

        // 14. Matrix rows, signed ranges and omitted handlers retain executable control facts.
        const controlSrc = [
            'function v = control()',
            'for k = [1;2]',
            'v = 1;',
            'end',
            'for k = [1 2]',
            'v = 2;',
            'end',
            'for k = 1:-1:2',
            'v = 3;',
            'end',
            'try',
            'error(\'x\');',
            'end',
            'try',
            'error(\'x\');',
            'catch',
            'end',
            'end'
        ].join('\n')
        const irControl = extract('/repo/control.m', controlSrc, {
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [makeRawFunction('control', [0, 13, 0, 20], [0, 0, 17, 3], { outputArgs: ['v'] })]
            }
        })
        const controlStatements = irControl.scopes[0].statements
        for (const [index, expectedShape] of [
            [0, { rows: 2, columns: 1 }],
            [1, { rows: 1, columns: 2 }]
        ] as const) {
            const loop = controlStatements[index]
            assert.strictEqual(loop.kind, 'loop')
            if (loop.kind !== 'loop' || loop.iterOrCondExpr?.kind !== 'composite') {
                assert.fail('Expected composite loop header')
            }
            assert.deepStrictEqual(loop.iterOrCondExpr.matrixShape, expectedShape)
        }
        const rangeLoop = controlStatements[2]
        assert.strictEqual(rangeLoop.kind, 'loop')
        if (rangeLoop.kind !== 'loop' || rangeLoop.iterOrCondExpr?.kind !== 'composite') {
            assert.fail('Expected stepped range header')
        }
        assert.deepStrictEqual(rangeLoop.iterOrCondExpr.integerRange, { start: 1, step: -1, end: 2 })
        for (const index of [3, 4]) {
            const statement = controlStatements[index]
            assert.strictEqual(statement.kind, 'try_catch')
            if (statement.kind === 'try_catch') {
                assert.deepStrictEqual(statement.catchBody, [])
            }
        }
    })

    it('preserves rectangular cell dimensions without widening character vectors or nested literals', () => {
        const cases: ReadonlyArray<{
            readonly header: string
            readonly dimensions?: { readonly rows: number, readonly columns: number }
            readonly elements: number
        }> = [
            { header: '{}', dimensions: { rows: 0, columns: 0 }, elements: 0 },
            { header: '{1;2}', dimensions: { rows: 2, columns: 1 }, elements: 2 },
            { header: '{1,2}', dimensions: { rows: 1, columns: 2 }, elements: 2 },
            { header: '{1 2}', dimensions: { rows: 1, columns: 2 }, elements: 2 },
            { header: '{1\n2}', dimensions: { rows: 2, columns: 1 }, elements: 2 },
            { header: '{1,...\n2}', dimensions: { rows: 1, columns: 2 }, elements: 2 },
            { header: "{{1,2};'ab'}", dimensions: { rows: 2, columns: 1 }, elements: 2 },
            { header: "{'ab','c'}", dimensions: { rows: 1, columns: 2 }, elements: 2 },
            { header: '{1,2;3}', elements: 3 },
            { header: '{1,,2}', elements: 2 }
        ]
        const lines = ['function v = cells()']
        for (let index = 0; index < cases.length; index++) {
            lines.push(`for k = ${cases[index].header}`, `v = ${index};`, 'end')
        }
        lines.push('end')
        const source = lines.join('\n')
        const index = new FileInfoIndex()
        const ci = index.parseAndStoreCodeInfo(
            toCanonicalFileUri('/repo/cells.m'),
            makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeRawFunction('cells', [0, 13, 0, 17], [0, 0, lines.length - 1, 3], { outputArgs: ['v'] })]
                }
            }),
            source
        )
        const ir = extractFileFieldPathIR(ci, source, '/repo/cells.m')
        const loops = ir.scopes[0].statements.filter(statement => statement.kind === 'loop')
        assert.strictEqual(loops.length, cases.length)
        for (let index = 0; index < cases.length; index++) {
            const loop = loops[index]
            assert.strictEqual(loop.kind, 'loop')
            if (loop.kind !== 'loop' || loop.iterOrCondExpr?.kind !== 'cell_literal') {
                assert.fail(`Expected cell loop header for ${cases[index].header}`)
            }
            assert.deepStrictEqual(loop.iterOrCondExpr.dimensions, cases[index].dimensions, cases[index].header)
            assert.strictEqual(loop.iterOrCondExpr.elements.length, cases[index].elements, cases[index].header)
        }
    })
})
