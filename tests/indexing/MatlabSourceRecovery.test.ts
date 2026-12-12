// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { Position, Range } from 'vscode-languageserver'
import FileInfoIndex, { CodeInfo, NamedRange } from '../../src/indexing/FileInfoIndex'
import {
    classifyMethodStrictlyPrivateStatus,
    classifyPropertyAttributes,
    classifyPropertyConstantStatus,
    findAnonymousLambdaParamAtPosition,
    parseMethodBlockAttributes,
    parsePropertyBlockAttributes,
    parseScopeImports,
    recoverClassRefMember,
    recoverDottedChainAt,
    SourceIndex
} from '../../src/indexing/MatlabSourceRecovery'

type RangeTuple = [number, number, number, number]

function r (tuple: RangeTuple): Range {
    return Range.create(...tuple)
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

describe('MatlabSourceRecovery (Phase 2.1)', () => {
    describe('Dot-Member Recovery Parser', () => {
        it('recovers dropped .member after classReferences including @ handles and verifies exact UTF-16 slices', () => {
            const src = [
                'function f(p)',
                '    x = PropProbe.CONST_A;',
                '    h = @LocalClass.staticMethod;',
                '    s = "🚀"; y = LocalClass.staticMethod(3);',
                '    c = ColorEnum.Red;',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)

            const propRef: NamedRange = { name: 'PropProbe', range: r([1, 8, 1, 17]) }
            const propRec = recoverClassRefMember(idx, propRef)
            assert.strictEqual(propRec.isFunctionHandle, false)
            assert.strictEqual(propRec.trailingComponents.length, 1)
            assert.strictEqual(propRec.trailingComponents[0].name, 'CONST_A')
            assert.strictEqual(idx.sliceRange(propRec.trailingComponents[0].range), 'CONST_A')
            assert.deepStrictEqual(propRec.trailingComponents[0].range, r([1, 18, 1, 25]))

            const handleRef: NamedRange = { name: 'LocalClass', range: r([2, 9, 2, 19]) }
            const handleRec = recoverClassRefMember(idx, handleRef)
            assert.strictEqual(handleRec.isFunctionHandle, true)
            assert.strictEqual(handleRec.trailingComponents.length, 1)
            assert.strictEqual(handleRec.trailingComponents[0].name, 'staticMethod')
            assert.strictEqual(idx.sliceRange(handleRec.trailingComponents[0].range), 'staticMethod')
            assert.deepStrictEqual(handleRec.trailingComponents[0].range, r([2, 20, 2, 32]))

            // Non-BMP rocket emoji occupies 2 UTF-16 code units: "🚀" = 4 chars -> LocalClass starts at col 18
            const rocketClassStart = src.split('\n')[3].indexOf('LocalClass')
            const rocketRef: NamedRange = { name: 'LocalClass', range: r([3, rocketClassStart, 3, rocketClassStart + 10]) }
            const rocketRec = recoverClassRefMember(idx, rocketRef)
            assert.strictEqual(rocketRec.trailingComponents.length, 1)
            assert.strictEqual(rocketRec.trailingComponents[0].name, 'staticMethod')
            assert.strictEqual(idx.sliceRange(rocketRec.trailingComponents[0].range), 'staticMethod')
            assert.strictEqual(rocketRec.hasChainedAccessAfterCallOrIndex, false)

            const enumRef: NamedRange = { name: 'ColorEnum', range: r([4, 8, 4, 17]) }
            const enumRec = recoverClassRefMember(idx, enumRef)
            assert.strictEqual(enumRec.trailingComponents.length, 1)
            assert.strictEqual(enumRec.trailingComponents[0].name, 'Red')
            assert.strictEqual(idx.sliceRange(enumRec.trailingComponents[0].range), 'Red')
        })

        it('recovers whitespace-before-dot and multiline ... continuations while ignoring elementwise operators', () => {
            const src = [
                'y1 = ClassB . staticMethod(1);',
                'y2 = ClassB ... % trailing comment',
                '    . ...',
                '    staticMethod(2);',
                'y3 = ClassB .* 2 + ClassB.\';'
            ].join('\n')
            const idx = new SourceIndex(src)

            const wsRec = recoverDottedChainAt(idx, [{ name: 'ClassB', range: r([0, 5, 0, 11]) }])
            assert.deepStrictEqual(wsRec.components.map(c => c.name), ['ClassB', 'staticMethod'])
            assert.strictEqual(idx.sliceRange(wsRec.components[1].range), 'staticMethod')
            assert.deepStrictEqual(wsRec.components[1].range, r([0, 14, 0, 26]))
            assert.strictEqual(wsRec.parseAmbiguous, false)

            const mlRec = recoverDottedChainAt(idx, [{ name: 'ClassB', range: r([1, 5, 1, 11]) }])
            assert.deepStrictEqual(mlRec.components.map(c => c.name), ['ClassB', 'staticMethod'])
            assert.strictEqual(idx.sliceRange(mlRec.components[1].range), 'staticMethod')
            assert.deepStrictEqual(mlRec.components[1].range, r([3, 4, 3, 16]))
            assert.strictEqual(mlRec.parseAmbiguous, false)

            // Elementwise `.*` and nonconjugate transpose `.'` must NOT be treated as member dots
            const elemRec = recoverDottedChainAt(idx, [{ name: 'ClassB', range: r([4, 5, 4, 11]) }])
            assert.deepStrictEqual(elemRec.components.map(c => c.name), ['ClassB'])
            assert.strictEqual(elemRec.parseAmbiguous, false)

            const transpStart = src.split('\n')[4].lastIndexOf('ClassB')
            const transpRec = recoverDottedChainAt(idx, [{ name: 'ClassB', range: r([4, transpStart, 4, transpStart + 6]) }])
            assert.deepStrictEqual(transpRec.components.map(c => c.name), ['ClassB'])
            assert.strictEqual(transpRec.parseAmbiguous, false)
        })

        it('flags chained indexing, dynamic member access, and unterminated continuations as ambiguous', () => {
            const src = [
                'a = ClassA.method(1, "x.y").sub;',
                'b = ClassA.Prop.sub;',
                'c = ClassA.(fieldName);',
                'd = ClassA ...'
            ].join('\n')
            const idx = new SourceIndex(src)

            const callChain = recoverClassRefMember(idx, { name: 'ClassA', range: r([0, 4, 0, 10]) })
            assert.deepStrictEqual(callChain.trailingComponents.map(c => c.name), ['method'])
            assert.strictEqual(callChain.hasChainedAccessAfterCallOrIndex, true)

            const propChain = recoverClassRefMember(idx, { name: 'ClassA', range: r([1, 4, 1, 10]) })
            assert.deepStrictEqual(propChain.trailingComponents.map(c => c.name), ['Prop', 'sub'])

            const dynAccess = recoverClassRefMember(idx, { name: 'ClassA', range: r([2, 4, 2, 10]) })
            assert.strictEqual(dynAccess.trailingComponents.length, 0)
            assert.strictEqual(dynAccess.hasDynamicMemberAccess, true)

            const eofCont = recoverClassRefMember(idx, { name: 'ClassA', range: r([3, 4, 3, 10]) })
            assert.strictEqual(eofCont.parseAmbiguous, true)
        })
    })

    describe('Scoped Import Recovery Parser', () => {
        it('parses exact, wildcard, multi-item, multiline ... continuations, and order-sensitive clear import', () => {
            const src = [
                'import pkgA.fn1 pkgB.* % comment',
                'import pkgC.fn2 ...',
                '    pkgD.ClassD',
                'L = import; % query only',
                'fn1();',
                'clear import;',
                'fn1();'
            ].join('\n')
            const idx = new SourceIndex(src)
            const fileInfoIndex = new FileInfoIndex()
            const raw = makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionScopes: [],
                    functionOrUnboundReferences: [
                        { name: 'import', range: [0, 0, 0, 6], components: [{ name: 'import', range: [0, 0, 0, 6] }] },
                        { name: 'import', range: [1, 0, 1, 6], components: [{ name: 'import', range: [1, 0, 1, 6] }] },
                        { name: 'import', range: [3, 4, 3, 10], components: [{ name: 'import', range: [3, 4, 3, 10] }] },
                        { name: 'clear', range: [5, 0, 5, 5], components: [{ name: 'clear', range: [5, 0, 5, 5] }] }
                    ]
                }
            })
            const codeInfo = fileInfoIndex.parseAndStoreCodeInfo('file:///imp.m', raw, src)
            const table = parseScopeImports(idx, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks)

            const beforeClear = table.getActiveImportsAt(Position.create(4, 0))
            assert.strictEqual(beforeClear.isAmbiguous, false)
            assert.strictEqual(beforeClear.exactByAlias.get('fn1'), 'pkgA.fn1')
            assert.strictEqual(beforeClear.exactByAlias.get('fn2'), 'pkgC.fn2')
            assert.strictEqual(beforeClear.exactByAlias.get('ClassD'), 'pkgD.ClassD')
            assert.deepStrictEqual(beforeClear.wildcardPrefixes, ['pkgB'])

            const afterClear = table.getActiveImportsAt(Position.create(6, 0))
            assert.strictEqual(afterClear.isAmbiguous, false)
            assert.strictEqual(afterClear.exactByAlias.size, 0)
            assert.deepStrictEqual(afterClear.wildcardPrefixes, [])
        })

        it('downgrades functional import(...), conditional import, and nested-function import interaction to ambiguous', () => {
            const src = [
                'function outer()',
                '    if cond',
                '        import pkgA.fn',
                '    end',
                '    import(\'pkgB.fn\');',
                '    fn();',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)
            const fileInfoIndex = new FileInfoIndex()
            const raw = makeCodeInfo({
                conditionalBlocks: [
                    { range: [1, 4, 3, 7], startKeywordRange: [1, 4, 1, 6], endKeywordRange: [3, 4, 3, 7], middleKeywordRanges: [] }
                ],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionOrUnboundReferences: [],
                    functionScopes: [{
                        declarationNameId: { name: 'outer', range: [0, 9, 0, 14] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [],
                        variableReferences: [],
                        globals: [],
                        inputArgs: [],
                        outputArgs: [],
                        argumentsBlocks: [],
                        nestedScopes: [],
                        functionOrUnboundReferences: [
                            { name: 'import', range: [2, 8, 2, 14], components: [{ name: 'import', range: [2, 8, 2, 14] }] },
                            { name: 'import', range: [4, 4, 4, 10], components: [{ name: 'import', range: [4, 4, 4, 10] }] }
                        ]
                    }]
                }
            })
            const codeInfo = fileInfoIndex.parseAndStoreCodeInfo('file:///cond_imp.m', raw, src)
            const outerScope = codeInfo.globalScopeInfo.functionScopes.get('outer')!.functionScopeInfo!
            const table = parseScopeImports(idx, outerScope, codeInfo.conditionalBlocks)

            const snap = table.getActiveImportsAt(Position.create(5, 4))
            assert.strictEqual(snap.isAmbiguous, true)
            assert.ok(snap.ambiguityReasons.some(msg => /Conditional/i.test(msg)))
            assert.ok(snap.ambiguityReasons.some(msg => /Functional/i.test(msg)))
        })
    })

    describe('Property-Block Attribute Parser', () => {
        it('parses Constant, Constant = false, ~Constant, and multiline ... properties headers accurately', () => {
            const src = [
                'classdef PropProbeAdv',
                '    properties (Constant)',
                '        CONST_A = 1',
                '    end',
                '    properties (Constant = false, Access = private)',
                '        NOT_CONST_FALSE = 2',
                '    end',
                '    properties ( ... % header comment',
                '        Constant = true, ...',
                '        GetAccess = public, SetAccess = private)',
                '        CONST_MULTI = 3',
                '    end',
                '    properties (~Constant)',
                '        NOT_CONST_TILDE = 4',
                '    end',
                '    properties',
                '        PLAIN_PROP = 5',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)

            assert.strictEqual(parsePropertyBlockAttributes(idx, r([1, 4, 3, 7])).isConstant, true)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([4, 4, 6, 7])).isConstant, false)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([7, 4, 11, 7])).isConstant, true)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([12, 4, 14, 7])).isConstant, false)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([15, 4, 17, 7])).isConstant, false)

            // Verify classifyPropertyConstantStatus works even when propertiesBlocks.name is truncated as in R2026b
            const fileInfoIndex = new FileInfoIndex()
            const raw = makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PropProbeAdv', range: [0, 9, 0, 21] },
                        range: [0, 0, 18, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [
                            { name: 'properties (Constant)', range: [1, 4, 3, 7] },
                            { name: 'properties (Constant = false, Access = private)', range: [4, 4, 6, 7] },
                            { name: 'properties ( ...', range: [7, 4, 11, 7] }
                        ],
                        enumerationsBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        properties: [
                            { name: 'CONST_A', range: [2, 8, 2, 15], isPublic: true },
                            { name: 'NOT_CONST_FALSE', range: [5, 8, 5, 23], isPublic: false },
                            { name: 'CONST_MULTI', range: [10, 8, 10, 19], isPublic: true }
                        ],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            })
            const codeInfo = fileInfoIndex.parseAndStoreCodeInfo('file:///PropProbeAdv.m', raw, src)
            const classInfo = codeInfo.globalScopeInfo.classScope!
            const classdefInfo = classInfo.classdefInfo!

            assert.strictEqual(classifyPropertyConstantStatus(idx, classdefInfo, classInfo.properties.get('CONST_A')!), true)
            assert.strictEqual(classifyPropertyConstantStatus(idx, classdefInfo, classInfo.properties.get('NOT_CONST_FALSE')!), false)
            assert.strictEqual(classifyPropertyConstantStatus(idx, classdefInfo, classInfo.properties.get('CONST_MULTI')!), true)
        })

        it('distinguishes strictly private property/method blocks from protected, access-list, and mixed Get/SetAccess blocks (#3)', () => {
            const src = [
                'classdef AccessProbe',
                '    properties (Access = private)',
                '        PrivP = 1',
                '    end',
                '    properties (GetAccess = private, SetAccess = private)',
                '        BothPrivP = 2',
                '    end',
                '    properties (GetAccess = private, SetAccess = public)',
                '        WriteOnlyPubP = 3',
                '    end',
                '    properties (Access = protected)',
                '        ProtP = 4',
                '    end',
                '    properties (Access = ?FriendCls)',
                '        FriendP = 5',
                '    end',
                '    properties (Access = {?FriendA, ?FriendB})',
                '        FriendListP = 6',
                '    end',
                '    methods (Static, Access = private)',
                '        function privStat()',
                '        end',
                '    end',
                '    methods (Static, Access = protected)',
                '        function protStat()',
                '        end',
                '    end',
                '    methods (Access = ?FriendCls)',
                '        function friendInst(obj)',
                '        end',
                '    end',
                '    methods (Access = \'private\')',
                '        function quotedPrivInst(obj)',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)

            assert.strictEqual(parsePropertyBlockAttributes(idx, r([1, 4, 3, 7])).isStrictlyPrivateAccess, true)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([4, 4, 6, 7])).isStrictlyPrivateAccess, true)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([7, 4, 9, 7])).isStrictlyPrivateAccess, false)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([10, 4, 12, 7])).isStrictlyPrivateAccess, false)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([13, 4, 15, 7])).isStrictlyPrivateAccess, false)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([16, 4, 18, 7])).isStrictlyPrivateAccess, false)

            assert.strictEqual(parseMethodBlockAttributes(idx, r([19, 4, 22, 7])).isStrictlyPrivateAccess, true)
            assert.strictEqual(parseMethodBlockAttributes(idx, r([23, 4, 26, 7])).isStrictlyPrivateAccess, false)
            assert.strictEqual(parseMethodBlockAttributes(idx, r([27, 4, 30, 7])).isStrictlyPrivateAccess, false)
            assert.strictEqual(parseMethodBlockAttributes(idx, r([31, 4, 34, 7])).isStrictlyPrivateAccess, true)

            const fileInfoIndex = new FileInfoIndex()
            const raw = makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'AccessProbe', range: [0, 9, 0, 20] },
                        range: [0, 0, 35, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [
                            { name: 'properties (Access = private)', range: [1, 4, 3, 7] },
                            { name: 'properties (GetAccess = private, SetAccess = public)', range: [7, 4, 9, 7] }
                        ],
                        enumerationsBlocks: [],
                        methodsBlocks: [
                            { name: 'methods (Static, Access = private)', range: [19, 4, 22, 7] },
                            { name: 'methods (Static, Access = protected)', range: [23, 4, 26, 7] }
                        ],
                        eventsBlocks: [],
                        properties: [
                            { name: 'PrivP', range: [2, 8, 2, 13], isPublic: false },
                            { name: 'WriteOnlyPubP', range: [8, 8, 8, 21], isPublic: false }
                        ],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            })
            const codeInfo = fileInfoIndex.parseAndStoreCodeInfo('file:///AccessProbe.m', raw, src)
            const classInfo = codeInfo.globalScopeInfo.classScope!
            const classdefInfo = classInfo.classdefInfo!

            assert.deepStrictEqual(
                classifyPropertyAttributes(idx, classdefInfo, classInfo.properties.get('PrivP')!),
                { isConstant: false, isStrictlyPrivateAccess: true }
            )
            assert.deepStrictEqual(
                classifyPropertyAttributes(idx, classdefInfo, classInfo.properties.get('WriteOnlyPubP')!),
                { isConstant: false, isStrictlyPrivateAccess: false }
            )
            assert.strictEqual(classifyMethodStrictlyPrivateStatus(idx, classdefInfo, Position.create(20, 17)), true)
            assert.strictEqual(classifyMethodStrictlyPrivateStatus(idx, classdefInfo, Position.create(24, 17)), false)
        })

        it('treats empty access lists {} as strictly private for properties and methods (R2026b parity)', () => {
            const src = [
                'classdef EmptyAccessProbe',
                '    properties (Access = {})',
                '        EmpP = 1',
                '    end',
                '    properties (GetAccess = { }, SetAccess = {})',
                '        EmpBothP = 2',
                '    end',
                '    properties (GetAccess = {}, SetAccess = public)',
                '        EmpGetOnlyP = 3',
                '    end',
                '    methods (Static, Access = {})',
                '        function empStat()',
                '        end',
                '    end',
                '    methods (Access = {})',
                '        function empInst(obj)',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)

            assert.strictEqual(parsePropertyBlockAttributes(idx, r([1, 4, 3, 7])).isStrictlyPrivateAccess, true)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([4, 4, 6, 7])).isStrictlyPrivateAccess, true)
            assert.strictEqual(parsePropertyBlockAttributes(idx, r([7, 4, 9, 7])).isStrictlyPrivateAccess, false)
            assert.strictEqual(parseMethodBlockAttributes(idx, r([10, 4, 13, 7])).isStrictlyPrivateAccess, true)
            assert.strictEqual(parseMethodBlockAttributes(idx, r([14, 4, 17, 7])).isStrictlyPrivateAccess, true)
        })
    })

    describe('Phase 2 Review Hardening Regressions', () => {
        it('flags transpose-chained access and unbalanced calls after recovered members (#9)', () => {
            const src = [
                'a = C.m("abc"\').sub;',
                'b = C.m()\'.sub;',
                'c = C.m().\'.sub;',
                'd = C.m(1;'
            ].join('\n')
            const idx = new SourceIndex(src)

            const r0 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([0, 4, 0, 5]) },
                { name: 'm', range: r([0, 6, 0, 7]) }
            ])
            assert.strictEqual(r0.hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(r0.parseAmbiguous, false)

            const r1 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([1, 4, 1, 5]) },
                { name: 'm', range: r([1, 6, 1, 7]) }
            ])
            assert.strictEqual(r1.hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(r1.parseAmbiguous, false)

            const r2 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([2, 4, 2, 5]) },
                { name: 'm', range: r([2, 6, 2, 7]) }
            ])
            assert.strictEqual(r2.hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(r2.parseAmbiguous, false)

            const r3 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([3, 4, 3, 5]) },
                { name: 'm', range: r([3, 6, 3, 7]) }
            ])
            assert.strictEqual(r3.parseAmbiguous, true)

            // Also verify via recoverClassRefMember (e.g., classReferences dropping `.m`)
            const cr0 = recoverClassRefMember(idx, { name: 'C', range: r([0, 4, 0, 5]) })
            assert.deepStrictEqual(cr0.trailingComponents.map(c => c.name), ['m'])
            assert.strictEqual(cr0.hasChainedAccessAfterCallOrIndex, true)

            const cr1 = recoverClassRefMember(idx, { name: 'C', range: r([1, 4, 1, 5]) })
            assert.strictEqual(cr1.hasChainedAccessAfterCallOrIndex, true)

            const cr2 = recoverClassRefMember(idx, { name: 'C', range: r([2, 4, 2, 5]) })
            assert.strictEqual(cr2.hasChainedAccessAfterCallOrIndex, true)

            const cr3 = recoverClassRefMember(idx, { name: 'C', range: r([3, 4, 3, 5]) })
            assert.strictEqual(cr3.parseAmbiguous, true)
        })

        it('flags bare transpose chaining without () or {} while keeping plain transpose and elementwise ops clean', () => {
            const src = [
                'a = C.m\'.sub;',
                'b = C.m.\'.sub;',
                'c = C.m\';',
                'd = C.m .* 2;'
            ].join('\n')
            const idx = new SourceIndex(src)

            const r0 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([0, 4, 0, 5]) },
                { name: 'm', range: r([0, 6, 0, 7]) }
            ])
            assert.strictEqual(r0.hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(r0.parseAmbiguous, false)

            const r1 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([1, 4, 1, 5]) },
                { name: 'm', range: r([1, 6, 1, 7]) }
            ])
            assert.strictEqual(r1.hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(r1.parseAmbiguous, false)

            const r2 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([2, 4, 2, 5]) },
                { name: 'm', range: r([2, 6, 2, 7]) }
            ])
            assert.strictEqual(r2.hasChainedAccessAfterCallOrIndex, false)
            assert.strictEqual(r2.parseAmbiguous, false)

            const r3 = recoverDottedChainAt(idx, [
                { name: 'C', range: r([3, 4, 3, 5]) },
                { name: 'm', range: r([3, 6, 3, 7]) }
            ])
            assert.strictEqual(r3.hasChainedAccessAfterCallOrIndex, false)
            assert.strictEqual(r3.parseAmbiguous, false)

            // Also verify via recoverClassRefMember
            assert.strictEqual(recoverClassRefMember(idx, { name: 'C', range: r([0, 4, 0, 5]) }).hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(recoverClassRefMember(idx, { name: 'C', range: r([1, 4, 1, 5]) }).hasChainedAccessAfterCallOrIndex, true)
            assert.strictEqual(recoverClassRefMember(idx, { name: 'C', range: r([2, 4, 2, 5]) }).hasChainedAccessAfterCallOrIndex, false)

            // Command-syntax character argument after whitespace (`C.m '.sub'`) MUST NOT be mistaken for transpose
            const cmdSrc = 'C.m \'.sub\';\n'
            const cmdIdx = new SourceIndex(cmdSrc)
            const cmdRec = recoverDottedChainAt(cmdIdx, [
                { name: 'C', range: r([0, 0, 0, 1]) },
                { name: 'm', range: r([0, 2, 0, 3]) }
            ])
            assert.strictEqual(cmdRec.hasChainedAccessAfterCallOrIndex, false)
            assert.strictEqual(cmdRec.parseAmbiguous, false)
            assert.strictEqual(recoverClassRefMember(cmdIdx, { name: 'C', range: r([0, 0, 0, 1]) }).hasChainedAccessAfterCallOrIndex, false)
        })

        it('normalizes single-quoted command clear while retaining double-quoted command clear and decoding functional clear("import")', () => {
            const makeScopeCodeInfo = (
                refs: Array<{ name: string, line: number, col: number }>
            ): CodeInfo => makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionScopes: [],
                    functionOrUnboundReferences: refs.map(({ name, line, col }) => ({
                        name,
                        range: [line, col, line, col + name.length] as RangeTuple,
                        components: [{ name, range: [line, col, line, col + name.length] as RangeTuple }]
                    }))
                }
            })

            const fileInfoIndex = new FileInfoIndex()
            const src = [
                'import pkg.fn',
                'clear -regexp \'^import$\'',
                'clear "import"',
                'clear -regexp "import"',
                'fn();',
                'clear \'import\'',
                'fn();',
                'import pkg.fn',
                'clear -regexp \'import\'',
                'fn();',
                'clear("import")',
                'fn();',
                'import pkg.fn',
                'clear \'a b\' \'import\'',
                'fn();'
            ].join('\n')
            const idx = new SourceIndex(src)
            const ci = fileInfoIndex.parseAndStoreCodeInfo(
                'file:///clear_quoted_cmd.m',
                makeScopeCodeInfo([
                    { name: 'import', line: 0, col: 0 },
                    { name: 'clear', line: 1, col: 0 },
                    { name: 'clear', line: 2, col: 0 },
                    { name: 'clear', line: 3, col: 0 },
                    { name: 'clear', line: 5, col: 0 },
                    { name: 'import', line: 7, col: 0 },
                    { name: 'clear', line: 8, col: 0 },
                    { name: 'clear', line: 10, col: 0 },
                    { name: 'import', line: 12, col: 0 },
                    { name: 'clear', line: 13, col: 0 }
                ]),
                src
            )
            const table = parseScopeImports(idx, ci.globalScopeInfo, ci.conditionalBlocks)

            // Line 4: after `clear -regexp '^import$'`, `clear "import"`, and `clear -regexp "import"` ->
            // all are no-ops in MATLAB (verified live R2026b); pkg.fn stays active and unambiguous!
            const s4 = table.getActiveImportsAt(Position.create(4, 0))
            assert.strictEqual(s4.exactByAlias.get('fn'), 'pkg.fn')
            assert.strictEqual(s4.isAmbiguous, false)

            // Line 6: after command `clear 'import'` -> unconditionally cleared
            const s6 = table.getActiveImportsAt(Position.create(6, 0))
            assert.strictEqual(s6.exactByAlias.size, 0)
            assert.strictEqual(s6.isAmbiguous, false)

            // Line 9: after `clear -regexp 'import'` -> ambiguous (keeps exact mapping for conservative downgrade)
            const s9 = table.getActiveImportsAt(Position.create(9, 0))
            assert.strictEqual(s9.exactByAlias.get('fn'), 'pkg.fn')
            assert.strictEqual(s9.isAmbiguous, true)

            // Line 11: after functional `clear("import")` -> unconditionally cleared including prior ambiguity
            const s11 = table.getActiveImportsAt(Position.create(11, 0))
            assert.strictEqual(s11.exactByAlias.size, 0)
            assert.strictEqual(s11.isAmbiguous, false)

            // Line 14: after `clear 'a b' 'import'` -> multi-arg with single-quoted space + 'import' -> ambiguous
            const s14 = table.getActiveImportsAt(Position.create(14, 0))
            assert.strictEqual(s14.isAmbiguous, true)
        })

        it('handles clear -regexp import, functional clear(...), and ambiguity reset on unconditional clear import (#5, #10)', () => {
            const makeScopeCodeInfo = (
                refs: Array<{ name: string, line: number, col: number }>,
                condBlocks: CodeInfo['conditionalBlocks'] = []
            ): CodeInfo => makeCodeInfo({
                conditionalBlocks: condBlocks,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionScopes: [],
                    functionOrUnboundReferences: refs.map(({ name, line, col }) => ({
                        name,
                        range: [line, col, line, col + name.length] as RangeTuple,
                        components: [{ name, range: [line, col, line, col + name.length] as RangeTuple }]
                    }))
                }
            })

            const fileInfoIndex = new FileInfoIndex()

            // 1. `clear -regexp import` is ambiguous (clears imports in R2026b base workspace, errors in functions),
            //    and MUST NOT silently wipe imports as an unconditional clear_import.
            //    `clear -regexp ^import$` and `clear x` are no-ops.
            const src1 = [
                'import pkg.fn',
                'clear -regexp ^import$',
                'clear x',
                'fn();',
                'clear -regexp import',
                'fn();'
            ].join('\n')
            const idx1 = new SourceIndex(src1)
            const ci1 = fileInfoIndex.parseAndStoreCodeInfo(
                'file:///clear_regexp.m',
                makeScopeCodeInfo([
                    { name: 'import', line: 0, col: 0 },
                    { name: 'clear', line: 1, col: 0 },
                    { name: 'clear', line: 2, col: 0 },
                    { name: 'clear', line: 4, col: 0 }
                ]),
                src1
            )
            const table1 = parseScopeImports(idx1, ci1.globalScopeInfo, ci1.conditionalBlocks)

            const beforeAmbig = table1.getActiveImportsAt(Position.create(3, 0))
            assert.strictEqual(beforeAmbig.exactByAlias.get('fn'), 'pkg.fn')
            assert.strictEqual(beforeAmbig.isAmbiguous, false)

            const afterRegexpImport = table1.getActiveImportsAt(Position.create(5, 0))
            assert.strictEqual(afterRegexpImport.exactByAlias.get('fn'), 'pkg.fn')
            assert.strictEqual(afterRegexpImport.isAmbiguous, true)

            // 2. Functional clear(...) cases
            const src2 = [
                'import pkg.fn',
                'clear(\'-regexp\', \'^import$\')',
                'fn();',
                'clear(\'import\')',
                'fn();',
                'import pkg.fn',
                'clear(varName)',
                'fn();'
            ].join('\n')
            const idx2 = new SourceIndex(src2)
            const ci2 = fileInfoIndex.parseAndStoreCodeInfo(
                'file:///clear_func.m',
                makeScopeCodeInfo([
                    { name: 'import', line: 0, col: 0 },
                    { name: 'clear', line: 1, col: 0 },
                    { name: 'clear', line: 3, col: 0 },
                    { name: 'import', line: 5, col: 0 },
                    { name: 'clear', line: 6, col: 0 }
                ]),
                src2
            )
            const table2 = parseScopeImports(idx2, ci2.globalScopeInfo, ci2.conditionalBlocks)

            const afterSafeFnClear = table2.getActiveImportsAt(Position.create(2, 0))
            assert.strictEqual(afterSafeFnClear.exactByAlias.get('fn'), 'pkg.fn')
            assert.strictEqual(afterSafeFnClear.isAmbiguous, false)

            const afterFnClearImport = table2.getActiveImportsAt(Position.create(4, 0))
            assert.strictEqual(afterFnClearImport.exactByAlias.size, 0)
            assert.strictEqual(afterFnClearImport.isAmbiguous, false)

            const afterDynClear = table2.getActiveImportsAt(Position.create(7, 0))
            assert.strictEqual(afterDynClear.isAmbiguous, true)

            // 3. Unconditional `clear import` clears prior conditional ambiguity (#10)
            const src3 = [
                'if flag',
                '    import pkg.foo',
                'end',
                'foo();',
                'clear import',
                'foo();'
            ].join('\n')
            const idx3 = new SourceIndex(src3)
            const ci3 = fileInfoIndex.parseAndStoreCodeInfo(
                'file:///clear_reset.m',
                makeScopeCodeInfo(
                    [
                        { name: 'import', line: 1, col: 4 },
                        { name: 'clear', line: 4, col: 0 }
                    ],
                    [{
                        range: [0, 0, 2, 3],
                        startKeywordRange: [0, 0, 0, 2],
                        endKeywordRange: [2, 0, 2, 3],
                        middleKeywordRanges: []
                    }]
                ),
                src3
            )
            const table3 = parseScopeImports(idx3, ci3.globalScopeInfo, ci3.conditionalBlocks)

            const beforeReset = table3.getActiveImportsAt(Position.create(3, 0))
            assert.strictEqual(beforeReset.isAmbiguous, true)

            const afterReset = table3.getActiveImportsAt(Position.create(5, 0))
            assert.strictEqual(afterReset.exactByAlias.size, 0)
            assert.strictEqual(afterReset.wildcardPrefixes.length, 0)
            assert.strictEqual(afterReset.isAmbiguous, false)
            assert.strictEqual(afterReset.ambiguityReasons.length, 0)
        })
    })

    describe('Anonymous Lambda Parameter Detector', () => {
        it('detects lambda parameter decls and uses while never matching package/function calls inside @()', () => {
            const src = [
                'f = @(z, w) aa.generateJammerBatch(z) + w.field;',
                'verifyError(tc, @() aa.dbToPower(10), "err");'
            ].join('\n')
            const idx = new SourceIndex(src)

            // Cursor on `z` declaration in `@(z, w)`
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 6))?.paramName, 'z')
            // Cursor on `w` declaration in `@(z, w)`
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 9))?.paramName, 'w')
            // Cursor on `z` inside call argument
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 35))?.paramName, 'z')
            // Cursor on `w` before `.field`
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 40))?.paramName, 'w')
            // Cursor on `field` after `.` -> NOT lambda param itself
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 43)), null)
            // Cursor on `aa` or `generateJammerBatch` inside `@(z, w)` -> NOT a lambda param
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 12)), null)
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(0, 20)), null)
            // Cursor on `aa` or `dbToPower` inside `@()` -> NOT a lambda param
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(1, 20)), null)
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(1, 25)), null)
        })

        it('ignores anonymous lambda syntax inside %{ ... %} block comments (#12)', () => {
            const src = [
                '%{',
                'f = @(z) z + 1;',
                '%}',
                'g = @(z) z + 2;'
            ].join('\n')
            const idx = new SourceIndex(src)

            // Inside block comment -> null
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(1, 6)), null)
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(1, 9)), null)
            // Outside block comment -> detected
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(3, 6))?.paramName, 'z')
            assert.strictEqual(findAnonymousLambdaParamAtPosition(idx, Position.create(3, 9))?.paramName, 'z')
        })
    })
})
