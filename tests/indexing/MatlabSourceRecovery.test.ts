// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { Position, Range } from 'vscode-languageserver'
import FileInfoIndex, { CodeInfo, NamedRange } from '../../src/indexing/FileInfoIndex'
import {
    classifyMethodAttributes,
    classifyMethodStrictlyPrivateStatus,
    classifyPropertyAttributes,
    classifyPropertyConstantStatus,
    findAnonymousLambdaParamAtPosition,
    isMemberDotAt,
    parseClassdefAttributes,
    parseEventDeclarations,
    parseExactStringLiteralSpan,
    parseMethodBlockAttributes,
    parsePersistentDeclarations,
    parsePropertyBlockAttributes,
    parseScopeImports,
    readCallArguments,
    readDottedIdentifierAt,
    recoverClassRefMember,
    recoverDottedChainAt,
    SourceIndex,
    splitTopLevelSpans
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
        it('parses whole-body exact, wildcard, multi-item, multiline ... continuations, and literal functional import(...) with exact component ranges', () => {
            const src = [
                'fn1(); % call BEFORE import resolves under MATLAB whole-body scope',
                'import pkgA.fn1 pkgB.* % comment',
                'import pkgC.fn2 ...',
                '    pkgD.ClassD',
                'import(\'pkgE.fn3\', "pkgF.*");',
                'L = import; % query only',
                'M = import(); % query only',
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
                        { name: 'import', range: [1, 0, 1, 6], components: [{ name: 'import', range: [1, 0, 1, 6] }] },
                        { name: 'import', range: [2, 0, 2, 6], components: [{ name: 'import', range: [2, 0, 2, 6] }] },
                        { name: 'import', range: [4, 0, 4, 6], components: [{ name: 'import', range: [4, 0, 4, 6] }] },
                        { name: 'import', range: [5, 4, 5, 10], components: [{ name: 'import', range: [5, 4, 5, 10] }] },
                        { name: 'import', range: [6, 4, 6, 10], components: [{ name: 'import', range: [6, 4, 6, 10] }] }
                    ]
                }
            })
            const codeInfo = fileInfoIndex.parseAndStoreCodeInfo('file:///imp.m', raw, src)
            const table = parseScopeImports(idx, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks, undefined, 'file:///imp.m')

            // Line 0 (BEFORE any import) sees the exact same whole-body imports as line 7!
            const beforeImport = table.getActiveImportsAt(Position.create(0, 0))
            const afterImport = table.getActiveImportsAt(Position.create(7, 0))
            assert.strictEqual(beforeImport, afterImport)
            assert.strictEqual(beforeImport.isAmbiguous, false)
            assert.strictEqual(beforeImport.exactByAlias.get('fn1'), 'pkgA.fn1')
            assert.strictEqual(beforeImport.exactByAlias.get('fn2'), 'pkgC.fn2')
            assert.strictEqual(beforeImport.exactByAlias.get('ClassD'), 'pkgD.ClassD')
            assert.strictEqual(beforeImport.exactByAlias.get('fn3'), 'pkgE.fn3')
            assert.deepStrictEqual(beforeImport.wildcardPrefixes, ['pkgB', 'pkgF'])

            // Verify physical statement identity and exact UTF-16 component slices (excluding quotes)
            const physical = table.getPhysicalImportItems()
            assert.strictEqual(physical.length, 6)
            assert.ok(physical.every(item => !item.isInherited && item.uri === 'file:///imp.m'))

            const fn3Item = physical.find(item => item.kind === 'exact' && item.alias === 'fn3')
            assert.ok(fn3Item != null && fn3Item.kind === 'exact')
            assert.strictEqual(fn3Item.syntax, 'function_string')
            assert.deepStrictEqual(fn3Item.components.map(c => idx.sliceRange(c.range)), ['pkgE', 'fn3'])

            const pkgFItem = physical.find(item => item.kind === 'wildcard' && item.prefix === 'pkgF')
            assert.ok(pkgFItem != null && pkgFItem.kind === 'wildcard')
            assert.strictEqual(pkgFItem.syntax, 'function_string')
            assert.deepStrictEqual(pkgFItem.components.map(c => idx.sliceRange(c.range)), ['pkgF'])
            assert.strictEqual(idx.sliceRange(pkgFItem.wildcardRange), '*')
        })

        it('downgrades non-literal functional import(...) and conditional import to ambiguous, while inheriting whole-body parent imports into nested functions without duplicating physical statements', () => {
            const src = [
                'function outer(pkgVar)',
                '    if cond',
                '        import pkgA.fn',
                '    end',
                '    import(pkgVar);',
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
                        inputArgs: ['pkgVar'],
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
            const table = parseScopeImports(idx, outerScope, codeInfo.conditionalBlocks, undefined, 'file:///cond_imp.m')

            const snap = table.getScopeImports()
            assert.strictEqual(snap.isAmbiguous, true)
            assert.ok(snap.ambiguityReasons.some(msg => /Conditional/i.test(msg)))
            assert.ok(snap.ambiguityReasons.some(msg => /Non-literal|functional/i.test(msg)))

            // Clean nested-function inheritance (including parent import written AFTER nested function!)
            const nestedSrc = [
                'function outer()',
                '    function inner()',
                '        fn1();',
                '    end',
                '    import pkgA.fn1',
                'end'
            ].join('\n')
            const nestedIdx = new SourceIndex(nestedSrc)
            const nestedRaw = makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    globals: [],
                    functionOrUnboundReferences: [],
                    functionScopes: [{
                        declarationNameId: { name: 'outer', range: [0, 9, 0, 14] },
                        range: [0, 0, 5, 3],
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
                        functionOrUnboundReferences: [
                            { name: 'import', range: [4, 4, 4, 10], components: [{ name: 'import', range: [4, 4, 4, 10] }] }
                        ],
                        nestedScopes: [{
                            declarationNameId: { name: 'inner', range: [1, 13, 1, 18] },
                            range: [1, 4, 3, 7],
                            isPublic: false,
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
                                { name: 'fn1', range: [2, 8, 2, 11], components: [{ name: 'fn1', range: [2, 8, 2, 11] }] }
                            ]
                        }]
                    }]
                }
            })
            const nestedCi = fileInfoIndex.parseAndStoreCodeInfo('file:///nested_imp.m', nestedRaw, nestedSrc)
            const nOuter = nestedCi.globalScopeInfo.functionScopes.get('outer')!.functionScopeInfo!
            const nInner = nOuter.functionScopes.get('inner')!.functionScopeInfo!
            const outerTable = parseScopeImports(nestedIdx, nOuter, nestedCi.conditionalBlocks)
            const innerTable = parseScopeImports(nestedIdx, nInner, nestedCi.conditionalBlocks, outerTable)

            assert.strictEqual(outerTable.getPhysicalImportItems().length, 1)
            // URI is automatically derived from the function's enclosing global scope even without explicit uri argument
            assert.strictEqual(outerTable.getPhysicalImportItems()[0].uri, nestedCi.uri)
            assert.strictEqual(innerTable.getPhysicalImportItems().length, 0)
            assert.strictEqual(innerTable.getScopeImports().isAmbiguous, false)
            assert.strictEqual(innerTable.getScopeImports().exactByAlias.get('fn1'), 'pkgA.fn1')

            // H13: getDynamicImportsBefore fails closed on inherited outer-function imports (cannot prove runtime ordering vs evalc)
            const dynSnap = innerTable.getDynamicImportsBefore(Position.create(2, 8))
            assert.strictEqual(dynSnap.isAmbiguous, true)
            assert.strictEqual(dynSnap.exactByAlias.has('fn1'), false)
            assert.strictEqual(dynSnap.ambiguousAliases?.has('fn1'), true)
        })

        it('preserves effective import winners and wildcard ordering across three-level nested functions and flags same-scope nested conflict', () => {
            const makeFnScope = (
                name: string,
                declRange: [number, number, number, number],
                range: [number, number, number, number],
                overrides: Record<string, unknown> = {}
            ): any => ({
                declarationNameId: { name, range: declRange },
                range,
                isPublic: true,
                isPrototype: false,
                isConstructor: false,
                isStaticMethod: false,
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                inputArgs: [],
                outputArgs: [],
                argumentsBlocks: [],
                nestedScopes: [],
                ...overrides
            })
            const src = [
                'function outer()',
                '    import pkgA.foo pkgA.*',
                '    function middle()',
                '        import pkgB.foo pkgB.*',
                '        function inner()',
                '            foo();',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)
            const fileInfoIndex = new FileInfoIndex()
            const raw = makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFnScope('outer', [0, 9, 0, 14], [0, 0, 8, 3], {
                            functionOrUnboundReferences: [
                                { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] }
                            ],
                            nestedScopes: [
                                makeFnScope('middle', [2, 13, 2, 19], [2, 4, 7, 7], {
                                    isPublic: false,
                                    functionOrUnboundReferences: [
                                        { name: 'import', range: [3, 8, 3, 14], components: [{ name: 'import', range: [3, 8, 3, 14] }] }
                                    ],
                                    nestedScopes: [
                                        makeFnScope('inner', [4, 17, 4, 22], [4, 8, 6, 11], {
                                            isPublic: false,
                                            functionOrUnboundReferences: [
                                                { name: 'foo', range: [5, 12, 5, 15], components: [{ name: 'foo', range: [5, 12, 5, 15] }] }
                                            ]
                                        })
                                    ]
                                })
                            ]
                        })
                    ]
                }
            })
            const ci = fileInfoIndex.parseAndStoreCodeInfo('file:///three_level.m', raw, src)
            const outerScope = ci.globalScopeInfo.functionScopes.get('outer')!.functionScopeInfo!
            const middleScope = outerScope.functionScopes.get('middle')!.functionScopeInfo!
            const innerScope = middleScope.functionScopes.get('inner')!.functionScopeInfo!

            const outerTable = parseScopeImports(idx, outerScope, ci.conditionalBlocks)
            const middleTable = parseScopeImports(idx, middleScope, ci.conditionalBlocks, outerTable)
            const innerTable = parseScopeImports(idx, innerScope, ci.conditionalBlocks, middleTable)

            assert.strictEqual(outerTable.getScopeImports().exactByAlias.get('foo'), 'pkgA.foo')
            assert.strictEqual(middleTable.getScopeImports().isAmbiguous, false)
            assert.strictEqual(middleTable.getScopeImports().exactByAlias.get('foo'), 'pkgB.foo')
            assert.deepStrictEqual(middleTable.getScopeImports().wildcardPrefixes, ['pkgB', 'pkgA'])

            // Inner inherits ONLY middle's effective winners (pkgB.foo + ['pkgB', 'pkgA']), NO false conflict!
            assert.strictEqual(innerTable.getScopeImports().isAmbiguous, false)
            assert.strictEqual(innerTable.getScopeImports().exactByAlias.get('foo'), 'pkgB.foo')
            assert.deepStrictEqual(innerTable.getScopeImports().wildcardPrefixes, ['pkgB', 'pkgA'])
            assert.strictEqual(innerTable.getPhysicalImportItems().length, 0)
            const inheritedExact = innerTable.getEffectiveExactItems().find(i => i.alias === 'foo')!
            assert.strictEqual(inheritedExact.isInherited, true)
            assert.strictEqual(inheritedExact.uri, ci.uri)
            assert.strictEqual(inheritedExact.statementId, `${ci.uri}:3:8`)

            // Same-scope conflict: explicit `import pkgA.foo` + direct nested `function foo()`
            const conflictSrc = [
                'function bad()',
                '    import pkgA.foo',
                '    function foo()',
                '    end',
                'end'
            ].join('\n')
            const conflictRaw = makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFnScope('bad', [0, 9, 0, 12], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] }
                            ],
                            nestedScopes: [
                                makeFnScope('foo', [2, 13, 2, 16], [2, 4, 3, 7], { isPublic: false })
                            ]
                        })
                    ]
                }
            })
            const conflictCi = fileInfoIndex.parseAndStoreCodeInfo('file:///conflict_nested.m', conflictRaw, conflictSrc)
            const conflictScope = conflictCi.globalScopeInfo.functionScopes.get('bad')!.functionScopeInfo!
            const conflictTable = parseScopeImports(new SourceIndex(conflictSrc), conflictScope, conflictCi.conditionalBlocks)
            assert.strictEqual(conflictTable.getScopeImports().isAmbiguous, true)
            assert.ok(conflictTable.getScopeImports().ambiguityReasons.some(msg => msg.includes('nested function "foo"')))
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

            const privAttrs = classifyPropertyAttributes(idx, classdefInfo, classInfo.properties.get('PrivP')!)
            assert.strictEqual(privAttrs.isConstant, false)
            assert.strictEqual(privAttrs.isStrictlyPrivateAccess, true)

            const writeOnlyAttrs = classifyPropertyAttributes(idx, classdefInfo, classInfo.properties.get('WriteOnlyPubP')!)
            assert.strictEqual(writeOnlyAttrs.isConstant, false)
            assert.strictEqual(writeOnlyAttrs.isStrictlyPrivateAccess, false)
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

        it('keeps non-import clear forms clean while marking clear import / clear \'import\' / clear("import") ambiguous in functions and scripts', () => {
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

            // 1. Safe no-op clear forms (`clear -regexp '^import$'`, `clear "import"`, `clear -regexp "import"`, `clear x`, `clear('-regexp', '^import$')`)
            const safeSrc = [
                'import pkg.fn',
                'clear -regexp \'^import$\'',
                'clear "import"',
                'clear -regexp "import"',
                'clear x',
                'clear(\'-regexp\', \'^import$\')',
                'fn();'
            ].join('\n')
            const safeIdx = new SourceIndex(safeSrc)
            const safeCi = fileInfoIndex.parseAndStoreCodeInfo(
                'file:///clear_safe.m',
                makeScopeCodeInfo([
                    { name: 'import', line: 0, col: 0 },
                    { name: 'clear', line: 1, col: 0 },
                    { name: 'clear', line: 2, col: 0 },
                    { name: 'clear', line: 3, col: 0 },
                    { name: 'clear', line: 4, col: 0 },
                    { name: 'clear', line: 5, col: 0 }
                ]),
                safeSrc
            )
            const safeTable = parseScopeImports(safeIdx, safeCi.globalScopeInfo, safeCi.conditionalBlocks)
            assert.strictEqual(safeTable.getScopeImports().exactByAlias.get('fn'), 'pkg.fn')
            assert.strictEqual(safeTable.getScopeImports().isAmbiguous, false)

            // 2. Single-quoted command `clear 'import'`, functional `clear("import")`, `clear -regexp 'import'`, and `clear 'a b' 'import'`
            //    all mark the scope ambiguous (never wiping earlier imports or clearing prior ambiguity)
            for (const clearStmt of [
                'clear import',
                'clear \'import\'',
                'clear("import")',
                'clear(\'import\')',
                'clear -regexp import',
                'clear -regexp \'import\'',
                'clear \'a b\' \'import\'',
                'clear(varName)'
            ]) {
                const ambSrc = ['import pkg.fn', clearStmt, 'fn();'].join('\n')
                const ambIdx = new SourceIndex(ambSrc)
                const ambCi = fileInfoIndex.parseAndStoreCodeInfo(
                    'file:///clear_amb.m',
                    makeScopeCodeInfo([
                        { name: 'import', line: 0, col: 0 },
                        { name: 'clear', line: 1, col: 0 }
                    ]),
                    ambSrc
                )
                const ambTable = parseScopeImports(ambIdx, ambCi.globalScopeInfo, ambCi.conditionalBlocks)
                const snap = ambTable.getScopeImports()
                assert.strictEqual(snap.exactByAlias.get('fn'), 'pkg.fn', `Expected pkg.fn retained for: ${clearStmt}`)
                assert.strictEqual(snap.isAmbiguous, true, `Expected ambiguity for: ${clearStmt}`)
            }
        })

        it('never allows clear import to erase prior conditional ambiguity', () => {
            const fileInfoIndex = new FileInfoIndex()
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
                'file:///clear_no_reset.m',
                makeCodeInfo({
                    conditionalBlocks: [{
                        range: [0, 0, 2, 3],
                        startKeywordRange: [0, 0, 0, 2],
                        endKeywordRange: [2, 0, 2, 3],
                        middleKeywordRanges: []
                    }],
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        globals: [],
                        functionScopes: [],
                        functionOrUnboundReferences: [
                            { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] },
                            { name: 'clear', range: [4, 0, 4, 5], components: [{ name: 'clear', range: [4, 0, 4, 5] }] }
                        ]
                    }
                }),
                src3
            )
            const table3 = parseScopeImports(idx3, ci3.globalScopeInfo, ci3.conditionalBlocks)
            const snap = table3.getScopeImports()
            assert.strictEqual(snap.isAmbiguous, true)
            assert.ok(snap.ambiguityReasons.some(r => /Conditional/i.test(r)))
            assert.ok(snap.ambiguityReasons.some(r => /clear import/i.test(r)))
        })

        it('recovers persistent variable declarations with exact ranges while ignoring comments, strings, fields, and nested functions', () => {
            const src = [
                'function out = cacheFn(action)',
                '    % persistent ignoredComment',
                '    %{',
                '    persistent ignoredBlock',
                '    %}',
                '    s.persistent = 1;',
                '    msg = "persistent ignoredString";',
                '    persistent store',
                '    persistent cacheA cacheB ...',
                '        cacheC;',
                '    function inner()',
                '        persistent innerOnly',
                '        innerOnly = 1;',
                '    end',
                '    out = store;',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)
            const fileInfoIndex = new FileInfoIndex()
            const ci = fileInfoIndex.parseAndStoreCodeInfo(
                'file:///cacheFn.m',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [{
                            declarationNameId: { name: 'cacheFn', range: [0, 15, 0, 22] },
                            range: [0, 0, 15, 3],
                            isPublic: true,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            inputArgs: ['action'],
                            outputArgs: ['out'],
                            argumentsBlocks: [],
                            nestedScopes: [{
                                declarationNameId: { name: 'inner', range: [10, 13, 10, 18] },
                                range: [10, 4, 13, 7],
                                isPublic: false,
                                isPrototype: false,
                                isConstructor: false,
                                isStaticMethod: false,
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                inputArgs: [],
                                outputArgs: [],
                                argumentsBlocks: [],
                                nestedScopes: []
                            }]
                        }]
                    }
                }),
                src
            )
            const outerScope = ci.globalScopeInfo.functionScopes.get('cacheFn')!.functionScopeInfo!
            const innerScope = outerScope.functionScopes.get('inner')!.functionScopeInfo!

            const outerPersistent = parsePersistentDeclarations(idx, outerScope)
            assert.deepStrictEqual(
                Array.from(outerPersistent.keys()).sort(),
                ['cacheA', 'cacheB', 'cacheC', 'store']
            )
            assert.strictEqual(idx.sliceRange(outerPersistent.get('store')![0]), 'store')
            assert.strictEqual(idx.sliceRange(outerPersistent.get('cacheC')![0]), 'cacheC')
            assert.strictEqual(outerPersistent.has('innerOnly'), false)

            const innerPersistent = parsePersistentDeclarations(idx, innerScope)
            assert.deepStrictEqual(Array.from(innerPersistent.keys()), ['innerOnly'])
            assert.strictEqual(idx.sliceRange(innerPersistent.get('innerOnly')![0]), 'innerOnly')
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

    describe('Wave 4 Classdef, Extended Method/Property Attributes, and Events', () => {
        it('parses classdef Abstract, Sealed, and AllowedSubclasses attributes without coercing unknown to false', () => {
            const plainSrc = 'classdef Plain < handle\nend\n'
            const plain = parseClassdefAttributes(new SourceIndex(plainSrc), r([0, 0, 1, 3]))
            assert.strictEqual(plain.isAbstract, false)
            assert.strictEqual(plain.isSealed, false)
            assert.strictEqual(plain.allowedSubclasses, 'unrestricted')
            assert.strictEqual(plain.isEffectivelySealed, false)

            const sealedSrc = 'classdef (Sealed, Abstract = false) FinalCls < handle\nend\n'
            const sealed = parseClassdefAttributes(new SourceIndex(sealedSrc), r([0, 0, 1, 3]))
            assert.strictEqual(sealed.isAbstract, false)
            assert.strictEqual(sealed.isSealed, true)
            assert.strictEqual(sealed.isEffectivelySealed, true)

            const emptyAllowedSrc = 'classdef (AllowedSubclasses = {}) NoKids\nend\n'
            const emptyAllowed = parseClassdefAttributes(new SourceIndex(emptyAllowedSrc), r([0, 0, 1, 3]))
            assert.strictEqual(emptyAllowed.allowedSubclasses, 'none')
            assert.strictEqual(emptyAllowed.isEffectivelySealed, true)

            const singleAllowedSrc = 'classdef (Abstract, AllowedSubclasses = ?pkg.SubA) BaseA\nend\n'
            const singleAllowed = parseClassdefAttributes(new SourceIndex(singleAllowedSrc), r([0, 0, 1, 3]))
            assert.strictEqual(singleAllowed.isAbstract, true)
            assert.deepStrictEqual(singleAllowed.allowedSubclasses, { kind: 'restricted', allowedClasses: ['pkg.SubA'] })
            assert.strictEqual(singleAllowed.isEffectivelySealed, false)

            const multiAllowedSrc = [
                'classdef (AllowedSubclasses = ... % list',
                '    {?pkg.SubA, ?SubB}) BaseB',
                'end'
            ].join('\n')
            const multiAllowed = parseClassdefAttributes(new SourceIndex(multiAllowedSrc), r([0, 0, 2, 3]))
            assert.deepStrictEqual(multiAllowed.allowedSubclasses, { kind: 'restricted', allowedClasses: ['pkg.SubA', 'SubB'] })
            assert.strictEqual(multiAllowed.isEffectivelySealed, false)

            const unknownSrc = 'classdef (AllowedSubclasses = getAllowed()) DynamicBase\nend\n'
            const unknown = parseClassdefAttributes(new SourceIndex(unknownSrc), r([0, 0, 1, 3]))
            assert.strictEqual(unknown.allowedSubclasses, 'unknown')
            assert.strictEqual(unknown.isEffectivelySealed, 'unknown')

            const unknownSealedSrc = 'classdef (Sealed = getFlag()) DynamicSealed\nend\n'
            const unknownSealed = parseClassdefAttributes(new SourceIndex(unknownSealedSrc), r([0, 0, 1, 3]))
            assert.strictEqual(unknownSealed.isSealed, 'unknown')
            assert.strictEqual(unknownSealed.isEffectivelySealed, 'unknown')
        })

        it('parses extended method block attributes including access lists, Abstract, Sealed, Static, and unittest flags', () => {
            const src = [
                'classdef Demo < matlab.unittest.TestCase',
                '    methods (Abstract, Access = {?pkg.FriendA, ?FriendB})',
                '        doWork(obj)',
                '    end',
                '    methods (Sealed, Static, Access = {})',
                '        function helper()',
                '        end',
                '    end',
                '    methods (Test, TestMethodSetup = false, TestParameterDefinition)',
                '        function testCase(tc)',
                '        end',
                '    end',
                '    methods (TestClassSetup, TestMethodTeardown, TestClassTeardown)',
                '        function setup(tc)',
                '        end',
                '    end',
                '    methods (Access = getAccess(), Sealed = unknownFlag)',
                '        function dyn(obj)',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)

            const abstractBlock = parseMethodBlockAttributes(idx, r([1, 4, 3, 7]))
            assert.strictEqual(abstractBlock.isAbstract, true)
            assert.strictEqual(abstractBlock.isSealed, false)
            assert.strictEqual(abstractBlock.isStrictlyPrivateAccess, false)
            assert.deepStrictEqual(abstractBlock.accessLevel, {
                kind: 'access_list',
                allowedClasses: ['pkg.FriendA', 'FriendB']
            })

            const sealedPrivBlock = parseMethodBlockAttributes(idx, r([4, 4, 7, 7]))
            assert.strictEqual(sealedPrivBlock.isSealed, true)
            assert.strictEqual(sealedPrivBlock.isStatic, true)
            assert.strictEqual(sealedPrivBlock.accessLevel, 'private')
            assert.strictEqual(sealedPrivBlock.isStrictlyPrivateAccess, true)

            const testBlock = parseMethodBlockAttributes(idx, r([8, 4, 11, 7]))
            assert.strictEqual(testBlock.isTest, true)
            assert.strictEqual(testBlock.isTestMethodSetup, false)
            assert.strictEqual(testBlock.isTestParameterDefinition, true)

            const setupBlock = parseMethodBlockAttributes(idx, r([12, 4, 15, 7]))
            assert.strictEqual(setupBlock.isTestClassSetup, true)
            assert.strictEqual(setupBlock.isTestMethodTeardown, true)
            assert.strictEqual(setupBlock.isTestClassTeardown, true)

            const unknownBlock = parseMethodBlockAttributes(idx, r([16, 4, 19, 7]))
            assert.strictEqual(unknownBlock.accessLevel, 'unknown')
            assert.strictEqual(unknownBlock.isStrictlyPrivateAccess, 'unknown')
            assert.strictEqual(unknownBlock.isSealed, 'unknown')

            // Verify classifyMethodAttributes locates the enclosing block
            const index = new FileInfoIndex()
            const ci = index.parseAndStoreCodeInfo(
                'file:///repo/Demo.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'Demo', range: [0, 9, 0, 13] },
                            range: [0, 0, 20, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 16, 0, 40] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods', range: [1, 4, 3, 7] },
                                { name: 'methods', range: [4, 4, 7, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        }
                    }
                }),
                src
            )
            const classdef = ci.globalScopeInfo.classScope!.classdefInfo!
            const classified = classifyMethodAttributes(idx, classdef, Position.create(2, 8))
            assert.ok(classified != null)
            assert.strictEqual(classified.isAbstract, true)
            assert.deepStrictEqual(classified.accessLevel, {
                kind: 'access_list',
                allowedClasses: ['pkg.FriendA', 'FriendB']
            })
        })

        it('parses extended property block attributes including Abstract, unittest parameters, and access lists', () => {
            const src = [
                'classdef Props',
                '    properties (Abstract, GetAccess = {?FriendA}, SetAccess = private)',
                '        AbstractVal',
                '    end',
                '    properties (TestParameter, ClassSetupParameter, MethodSetupParameter)',
                '        ParamA = {1, 2}',
                '    end',
                '    properties (Constant, Access = ?pkg.Helper)',
                '        K = 42',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)

            const absProps = parsePropertyBlockAttributes(idx, r([1, 4, 3, 7]))
            assert.strictEqual(absProps.isAbstract, true)
            assert.strictEqual(absProps.isConstant, false)
            assert.deepStrictEqual(absProps.getAccess, { kind: 'access_list', allowedClasses: ['FriendA'] })
            assert.strictEqual(absProps.setAccess, 'private')
            assert.strictEqual(absProps.isStrictlyPrivateAccess, false)

            const testProps = parsePropertyBlockAttributes(idx, r([4, 4, 6, 7]))
            assert.strictEqual(testProps.isTestParameter, true)
            assert.strictEqual(testProps.isClassSetupParameter, true)
            assert.strictEqual(testProps.isMethodSetupParameter, true)

            const constProps = parsePropertyBlockAttributes(idx, r([7, 4, 9, 7]))
            assert.strictEqual(constProps.isConstant, true)
            assert.deepStrictEqual(constProps.getAccess, { kind: 'access_list', allowedClasses: ['pkg.Helper'] })
            assert.deepStrictEqual(constProps.setAccess, { kind: 'access_list', allowedClasses: ['pkg.Helper'] })
        })

        it('parses event declarations across multiple events blocks', () => {
            const src = [
                'classdef EvtClass < handle',
                '    events (ListenAccess = public, NotifyAccess = protected)',
                '        DataReady % inline comment',
                '        StateChanged;',
                '    end',
                '    events',
                '        Completed',
                '    end',
                'end'
            ].join('\n')
            const idx = new SourceIndex(src)
            const index = new FileInfoIndex()
            const ci = index.parseAndStoreCodeInfo(
                'file:///repo/EvtClass.m',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'EvtClass', range: [0, 9, 0, 17] },
                            range: [0, 0, 8, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'handle', range: [0, 20, 0, 26] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [],
                            eventsBlocks: [
                                { name: 'events', range: [1, 4, 4, 7] },
                                { name: 'events', range: [5, 4, 7, 7] }
                            ],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        }
                    }
                }),
                src
            )
            const events = parseEventDeclarations(idx, ci.globalScopeInfo.classScope!.classdefInfo!)
            assert.deepStrictEqual(events.map(e => e.name), ['DataReady', 'StateChanged', 'Completed'])
            for (const ev of events) {
                assert.strictEqual(idx.sliceRange(ev.range), ev.name)
            }
        })
    })

    describe('consolidated dotted-identifier, member-dot, and span helpers', () => {
        it('distinguishes member dots from element-wise operators, transpose, and continuations', () => {
            assert.strictEqual(isMemberDotAt('a.b', 1), true)
            assert.strictEqual(isMemberDotAt('a.(f)', 1), true)
            assert.strictEqual(isMemberDotAt('a.*b', 1), false)
            assert.strictEqual(isMemberDotAt('a./b', 1), false)
            assert.strictEqual(isMemberDotAt('a.\\b', 1), false)
            assert.strictEqual(isMemberDotAt('a.^2', 1), false)
            assert.strictEqual(isMemberDotAt('a.\'', 1), false)
            assert.strictEqual(isMemberDotAt('a ...\n b', 2), false)
        })

        it('preserves strict vs prefix modes on dynamic fields, element-wise ops, and trailing garbage', () => {
            const dynIdx = new SourceIndex('s.x.(f)')
            assert.strictEqual(readDottedIdentifierAt(dynIdx, 0, { mode: 'strict' }), null)
            const dynPrefix = readDottedIdentifierAt(dynIdx, 0, { mode: 'prefix' })
            assert.ok(dynPrefix != null)
            assert.strictEqual(dynPrefix.qualifiedName, 's.x')
            assert.strictEqual(dynPrefix.endOffset, 3)

            const elemIdx = new SourceIndex('a.b.*c')
            const elemStrict = readDottedIdentifierAt(elemIdx, 0, { mode: 'strict' })
            assert.ok(elemStrict != null)
            assert.strictEqual(elemStrict.qualifiedName, 'a.b')

            const transIdx = new SourceIndex('a.b.\'')
            const transStrict = readDottedIdentifierAt(transIdx, 0, { mode: 'strict' })
            assert.ok(transStrict != null)
            assert.strictEqual(transStrict.qualifiedName, 'a.b')

            const badContIdx = new SourceIndex('a. ...')
            assert.strictEqual(readDottedIdentifierAt(badContIdx, 0, { mode: 'strict' }), null)
            const badContPrefix = readDottedIdentifierAt(badContIdx, 0, { mode: 'prefix' })
            assert.ok(badContPrefix != null)
            assert.strictEqual(badContPrefix.qualifiedName, 'a')

            const trailingDotIdx = new SourceIndex('a.123')
            assert.strictEqual(readDottedIdentifierAt(trailingDotIdx, 0, { mode: 'strict' }), null)
            const trailingPrefix = readDottedIdentifierAt(trailingDotIdx, 0, { mode: 'prefix' })
            assert.ok(trailingPrefix != null)
            assert.strictEqual(trailingPrefix.qualifiedName, 'a')
        })

        it('splits top-level spans respecting comma vs comma-semicolon separators and parses string literals', () => {
            const text = '\'a,b\', [1; 2]; "c""d"'
            const commaOnly = splitTopLevelSpans(text, 0, text.length, ',')
            assert.strictEqual(commaOnly.spans.length, 2)
            const commaSemi = splitTopLevelSpans(text, 0, text.length, ';,')
            assert.strictEqual(commaSemi.spans.length, 3)

            const lit1 = parseExactStringLiteralSpan(text, commaSemi.spans[0])
            assert.ok(lit1 != null)
            assert.strictEqual(lit1.value, 'a,b')
            assert.strictEqual(lit1.hasEscapedQuotes, false)

            const lit3 = parseExactStringLiteralSpan(text, commaSemi.spans[2])
            assert.ok(lit3 != null)
            assert.strictEqual(lit3.value, 'c"d')
            assert.strictEqual(lit3.hasEscapedQuotes, true)

            const call = readCallArguments('isfield(cfg.channel, \'cfoMax\')', 0, 7)
            assert.strictEqual(call.kind, 'functional')
            if (call.kind === 'functional') {
                assert.strictEqual(call.spans.length, 2)
            }
        })
    })
})
