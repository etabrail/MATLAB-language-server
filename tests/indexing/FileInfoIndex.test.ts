// Copyright 2025 The MathWorks, Inc.

import assert from 'assert'

import FileInfoIndex, {
    CodeInfo, MatlabClassReferenceInfo, MatlabFunctionOrUnboundReferenceInfo, MatlabVariableInfo, ScopedNamedRange,
    SectionInfo
} from '../../src/indexing/FileInfoIndex'

import { Range } from 'vscode-languageserver'
import { canonicalFileKey, prepareCanonicalFolderKey } from '../../src/utils/CanonicalUriUtils'

describe('FileInfoIndex', () => {
    let fileInfoIndex: FileInfoIndex

    const resourceFilePathPrefix = './rawCodeDataResourceFiles'
    const specCasesResourceFilePathPrefix = `${resourceFilePathPrefix}/improvedCodeAnalysisSpecCases`
    const generalCasesResourceFilePathPrefix = `${specCasesResourceFilePathPrefix}/generalCases`
    const functionCasesResourceFilePathPrefix = `${specCasesResourceFilePathPrefix}/functionCases`
    const classCasesResourceFilePathPrefix = `${specCasesResourceFilePathPrefix}/classCases`

    // General cases
    let G_1_rawCodeData: CodeInfo
    let G_2_rawCodeData: CodeInfo

    // Function cases
    let F_1_rawCodeData: CodeInfo
    let F_2_rawCodeData: CodeInfo
    let F_3_rawCodeData: CodeInfo
    let F_9_rawCodeData: CodeInfo

    // Class cases
    let C_1_rawCodeData: CodeInfo
    let C_2_rawCodeData: CodeInfo
    let C_3_rawCodeData: CodeInfo

    // Additional test files
    let MyClass_rawCodeData: CodeInfo

    before(() => {
        // General cases
        G_1_rawCodeData = require(`${generalCasesResourceFilePathPrefix}/G_1.json`)
        G_2_rawCodeData = require(`${generalCasesResourceFilePathPrefix}/G_2.json`)

        // Function cases
        F_1_rawCodeData = require(`${functionCasesResourceFilePathPrefix}/F_1.json`)
        F_2_rawCodeData = require(`${functionCasesResourceFilePathPrefix}/F_2.json`)
        F_3_rawCodeData = require(`${functionCasesResourceFilePathPrefix}/F_3.json`)
        F_9_rawCodeData = require(`${functionCasesResourceFilePathPrefix}/F_9.json`)

        // Class cases
        C_1_rawCodeData = require(`${classCasesResourceFilePathPrefix}/C_1.json`)
        C_2_rawCodeData = require(`${classCasesResourceFilePathPrefix}/C_2.json`)
        C_3_rawCodeData = require(`${classCasesResourceFilePathPrefix}/C_3.json`)

        // Additional test files
        MyClass_rawCodeData = require(`${resourceFilePathPrefix}/@MyClass/MyClass.json`)
    })

    const setup = () => {
        fileInfoIndex = new FileInfoIndex()
    }

    describe('#parseAndStoreCodeInfo', () => {
        beforeEach(() => setup())

        it('stores the parsed code info in the code info cache', () => {
            const parsedCodeData = fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_1_rawCodeData)

            assert.strictEqual(
                fileInfoIndex.getCodeInfo('G_1.m'),
                parsedCodeData
            )
        })

        it('overwrites old code info for a file with new code info for the same file', () => {
            fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_1_rawCodeData)
            // as if the contents of G_1.m were updated to match G_2.m
            const updatedParsedCodeData = fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_2_rawCodeData)

            assert.strictEqual(
                fileInfoIndex.getCodeInfo('G_1.m'),
                updatedParsedCodeData
            )
        })

        it('does not overwrite code info for a file with code info for a different file', () => {
            const G_1_pcd = fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_1_rawCodeData)
            const G_2_pcd = fileInfoIndex.parseAndStoreCodeInfo('G_2.m', G_2_rawCodeData)

            assert.strictEqual(
                fileInfoIndex.getCodeInfo('G_1.m'),
                G_1_pcd
            )
            assert.strictEqual(
                fileInfoIndex.getCodeInfo('G_2.m'),
                G_2_pcd
            )
        })

        it('correctly transfers basic info from the top-level CodeInfo object', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_1_rawCodeData)

            assert.strictEqual(pcd.package, '')
            assert.strictEqual(pcd.classDefFolder, undefined)
            assert.strictEqual(pcd.uri, 'G_1.m')
            assert.strictEqual(pcd.associatedClassInfo, undefined)

            assert.deepStrictEqual(
                pcd.sections,
                [
                    {
                        name: 'Section1',
                        range: Range.create(0, 0, 3, 0),
                        isExplicit: false
                    }
                ] satisfies SectionInfo[]
            )

            assert.deepStrictEqual(pcd.classReferences, new Map())
        })

        it('correctly parses class references', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_2.m', C_2_rawCodeData)

            const C_2_references = new MatlabClassReferenceInfo()
            C_2_references.addReference({
                name: 'C_2',
                range: Range.create(0, 9, 0, 12)
            })

            const OtherClass_references = new MatlabClassReferenceInfo()
            OtherClass_references.addReference({
                name: 'OtherClass',
                range: Range.create(0, 15, 0, 25)
            })
            OtherClass_references.addReference({
                name: 'OtherClass',
                range: Range.create(3, 21, 3, 31)
            })
            OtherClass_references.addReference({
                name: 'OtherClass',
                range: Range.create(9, 4, 9, 14)
            })
            OtherClass_references.addReference({
                name: 'OtherClass',
                range: Range.create(10, 4, 10, 14)
            })

            assert.deepStrictEqual(
                pcd.classReferences,
                new Map<string, MatlabClassReferenceInfo>([
                    ['C_2', C_2_references],
                    ['OtherClass', OtherClass_references]
                ])
            )
        })

        it('correctly parses variable references and definitions in the global scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_1_rawCodeData)

            const x_variableInfo = new MatlabVariableInfo()

            x_variableInfo.addReference({
                name: 'x',
                range: Range.create(0, 0, 0, 1),
                components: [
                    {
                        name: 'x',
                        range: Range.create(0, 0, 0, 1)
                    }
                ]
            })
            x_variableInfo.addReference({
                name: 'x',
                range: Range.create(1, 0, 1, 1),
                components: [
                    {
                        name: 'x',
                        range: Range.create(1, 0, 1, 1)
                    }
                ]
            })
            x_variableInfo.addReference({
                name: 'x',
                range: Range.create(2, 4, 2, 5),
                components: [
                    {
                        name: 'x',
                        range: Range.create(2, 4, 2, 5)
                    }
                ]
            })

            x_variableInfo.addDefinition({
                name: 'x',
                range: Range.create(0, 0, 0, 1),
                components: [
                    {
                        name: 'x',
                        range: Range.create(0, 0, 0, 1)
                    }
                ]
            })
            x_variableInfo.addDefinition({
                name: 'x',
                range: Range.create(1, 0, 1, 1),
                components: [
                    {
                        name: 'x',
                        range: Range.create(1, 0, 1, 1)
                    }
                ]
            })

            const y_variableInfo = new MatlabVariableInfo()

            y_variableInfo.addReference({
                name: 'y',
                range: Range.create(2, 0, 2, 1),
                components: [
                    {
                        name: 'y',
                        range: Range.create(2, 0, 2, 1)
                    }
                ]
            })

            y_variableInfo.addDefinition({
                name: 'y',
                range: Range.create(2, 0, 2, 1),
                components: [
                    {
                        name: 'y',
                        range: Range.create(2, 0, 2, 1)
                    }
                ]
            })

            assert.deepStrictEqual(
                pcd.globalScopeInfo.variables,
                new Map<string, MatlabVariableInfo>([
                    ['x', x_variableInfo],
                    ['y', y_variableInfo]
                ])
            )
        })

        it('correctly parses function or unbound references in the global scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('G_2.m', G_2_rawCodeData)

            const fun_references = new MatlabFunctionOrUnboundReferenceInfo()
            fun_references.addReference({
                name: 'fun',
                range: Range.create(0, 0, 0, 3),
                components: [
                    {
                        name: 'fun',
                        range: Range.create(0, 0, 0, 3)
                    }
                ],
                firstArgIdName: undefined
            })
            fun_references.addReference({
                name: 'fun',
                range: Range.create(5, 0, 5, 3),
                components: [
                    {
                        name: 'fun',
                        range: Range.create(5, 0, 5, 3)
                    }
                ],
                firstArgIdName: undefined
            })

            assert.deepStrictEqual(
                pcd.globalScopeInfo.functionOrUnboundReferences,
                new Map<string, MatlabFunctionOrUnboundReferenceInfo>([
                    ['fun', fun_references]
                ])
            )
        })

        it('correctly constructs the function scopes map in the global scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_3.m', F_3_rawCodeData)

            // Check that there is function info for f1 and f2 (but not f3)
            assert.deepStrictEqual([...pcd.globalScopeInfo.functionScopes.keys()].sort(), ['f1', 'f2'])
        })

        it('correctly creates the parent link from a global scope to its code info', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('G_1.m', G_1_rawCodeData)

            assert.strictEqual(pcd.globalScopeInfo.codeInfo, pcd)
        })

        it('creates the correct structure and transfers basic info for a function with only an implementation', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_1.m', F_1_rawCodeData)

            const functionInfo = pcd.globalScopeInfo.functionScopes.get('fun')

            assert.ok(functionInfo)
            // (raw code data has false, since the function name
            // does not match the file name)
            assert.strictEqual(functionInfo.isPublic, false)
            assert.strictEqual(functionInfo.hasPrototypeInfo, false)
            assert.strictEqual(functionInfo.isStaticMethod, false)
            assert.strictEqual(functionInfo.isConstructor, false)
            
            const functionScopeInfo = functionInfo.functionScopeInfo

            assert.ok(functionScopeInfo)
            assert.deepStrictEqual(
                functionScopeInfo.declarationNameId,
                {
                    name: 'fun',
                    range: Range.create(0, 9, 0, 12)
                }
            )
            assert.deepStrictEqual(
                functionScopeInfo.range,
                Range.create(0, 0, 1, 3)
            )
        })

        it('correctly parses variable references and definitions in a function scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_2.m', F_2_rawCodeData)

            // Variable info for f1

            const x_variableInfo = new MatlabVariableInfo()

            x_variableInfo.addReference({
                name: 'x',
                range: Range.create(1, 4, 1, 5),
                components: [
                    {
                        name: 'x',
                        range: Range.create(1, 4, 1, 5)
                    }
                ]
            })
            x_variableInfo.addReference({
                name: 'x',
                range: Range.create(2, 4, 2, 5),
                components: [
                    {
                        name: 'x',
                        range: Range.create(2, 4, 2, 5)
                    }
                ]
            })
            x_variableInfo.addReference({
                name: 'x',
                range: Range.create(3, 8, 3, 9),
                components: [
                    {
                        name: 'x',
                        range: Range.create(3, 8, 3, 9)
                    }
                ]
            })

            x_variableInfo.addDefinition({
                name: 'x',
                range: Range.create(1, 4, 1, 5),
                components: [
                    {
                        name: 'x',
                        range: Range.create(1, 4, 1, 5)
                    }
                ]
            })
            x_variableInfo.addDefinition({
                name: 'x',
                range: Range.create(2, 4, 2, 5),
                components: [
                    {
                        name: 'x',
                        range: Range.create(2, 4, 2, 5)
                    }
                ]
            })

            const y_variableInfo = new MatlabVariableInfo()

            y_variableInfo.addReference({
                name: 'y',
                range: Range.create(3, 4, 3, 5),
                components: [
                    {
                        name: 'y',
                        range: Range.create(3, 4, 3, 5)
                    }
                ]
            })

            y_variableInfo.addDefinition({
                name: 'y',
                range: Range.create(3, 4, 3, 5),
                components: [
                    {
                        name: 'y',
                        range: Range.create(3, 4, 3, 5)
                    }
                ]
            })

            const f1FunctionScopeInfo = pcd.globalScopeInfo.functionScopes.get('f1')?.functionScopeInfo

            assert.ok(f1FunctionScopeInfo)
            assert.deepStrictEqual(
                f1FunctionScopeInfo.variables,
                new Map<string, MatlabVariableInfo>([
                    ['x', x_variableInfo],
                    ['y', y_variableInfo]
                ])
            )
        })

        it('correctly parses function or unbound references in a function scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_9.m', F_9_rawCodeData)

            // Function or unbound reference info for parent

            const disp_references = new MatlabFunctionOrUnboundReferenceInfo()
            disp_references.addReference({
                name: 'disp',
                range: Range.create(2, 4, 2, 8),
                components: [
                    {
                        name: 'disp',
                        range: Range.create(2, 4, 2, 8)
                    }
                ],
                firstArgIdName: 'x'
            })

            const parentFunctionScopeInfo = pcd.globalScopeInfo.functionScopes.get('parent')?.functionScopeInfo

            assert.ok(parentFunctionScopeInfo)
            assert.deepStrictEqual(
                parentFunctionScopeInfo.functionOrUnboundReferences,
                new Map<string, MatlabFunctionOrUnboundReferenceInfo>([
                    ['disp', disp_references]
                ])
            )
        })

        it('correctly constructs the function scopes map in a function scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_3.m', F_3_rawCodeData)
            const f2FunctionScopeInfo = pcd.globalScopeInfo.functionScopes.get('f2')?.functionScopeInfo

            assert.ok(f2FunctionScopeInfo)
            // Check that there is function info for f3 (but not f1 or f2)
            assert.deepStrictEqual([...f2FunctionScopeInfo.functionScopes.keys()], ['f3'])
        })

        it('correctly parses input and output args in a function scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_3.m', C_3_rawCodeData)
            const setMyPropertyFunctionScopeInfo =
                pcd.globalScopeInfo.classScope?.functionScopes.get('set.MyProperty')?.functionScopeInfo

            assert.ok(setMyPropertyFunctionScopeInfo)
            // Order is important (for determining presumed class instances)
            assert.deepStrictEqual(
                [...setMyPropertyFunctionScopeInfo.inputArgs],
                ['obj', 'val']
            )
            assert.deepStrictEqual(
                [...setMyPropertyFunctionScopeInfo.outputArgs],
                ['obj']
            )
        })

        it('correctly creates the parent link from a function scope to its global scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_1.m', F_1_rawCodeData)
            const funFunctionScopeInfo = pcd.globalScopeInfo.functionScopes.get('fun')?.functionScopeInfo

            assert.ok(funFunctionScopeInfo)
            assert.strictEqual(funFunctionScopeInfo.parentScope, pcd.globalScopeInfo)
        })

        it('correctly creates the sibling link from a function scope to its function info', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('F_1.m', F_1_rawCodeData)

            const funFunctionInfo = pcd.globalScopeInfo.functionScopes.get('fun')

            assert.ok(funFunctionInfo)

            const funFunctionScopeInfo = funFunctionInfo.functionScopeInfo

            assert.ok(funFunctionScopeInfo)
            assert.strictEqual(funFunctionScopeInfo.functionInfo, funFunctionInfo)
        })

        it('creates associated class info and class scope links for a classdef file', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_1.m', C_1_rawCodeData)

            assert.ok(pcd.associatedClassInfo)
            assert.ok(pcd.globalScopeInfo.classScope)
            assert.strictEqual(pcd.associatedClassInfo, pcd.globalScopeInfo.classScope)
        })

        it('correctly parses property declarations for a class', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_3.m', C_3_rawCodeData)

            const propertiesMap = new Map<string, ScopedNamedRange>([
                [
                    'MyProperty',
                    {
                        name: 'MyProperty',
                        range: Range.create(2, 8, 2, 18),
                        isPublic: true
                    }
                ],
                [
                    'ConstantProperty',
                    {
                        name: 'ConstantProperty',
                        range: Range.create(5, 8, 5, 24),
                        isPublic: true
                    }
                ]
            ])

            const classInfo = pcd.globalScopeInfo.classScope

            assert.ok(classInfo)
            assert.deepStrictEqual(classInfo.properties, propertiesMap)
        })

        it('correctly constructs the function scopes map for a class with no supplementary method files', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_1.m', C_1_rawCodeData)
            const classInfo = pcd.globalScopeInfo.classScope
    
            assert.ok(classInfo)
            // Check that there is function info for C_1 and staticMethod (but not for local)
            assert.deepStrictEqual([...classInfo.functionScopes.keys()], ['C_1', 'staticMethod'])
        })

        it('creates a link to the classdef info for a classdef file', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_1.m', C_1_rawCodeData)
            const classInfo = pcd.globalScopeInfo.classScope

            assert.ok(classInfo)
            assert.ok(classInfo.classdefInfo)
        })

        it('correctly transfers basic info into the classdef info for a classdef file', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('MyClass.m', MyClass_rawCodeData)
            const classdefInfo = pcd.globalScopeInfo.classScope?.classdefInfo
            
            assert.ok(classdefInfo)
            assert.deepStrictEqual(
                classdefInfo.declarationNameId,
                {
                    name: 'MyClass',
                    range: Range.create(0, 9, 0, 16)
                }
            )
            assert.deepStrictEqual(
                classdefInfo.range,
                Range.create(0, 0, 26, 3)
            )
            assert.strictEqual(classdefInfo.isPublic, true)
            assert.deepStrictEqual(
                classdefInfo.baseClasses,
                [
                    {
                        name: 'Base1',
                        range: Range.create(0, 19, 0, 24)
                    },
                    {
                        name: 'Base2',
                        range: Range.create(0, 27, 0, 32)
                    },
                    {
                        name: 'Base3',
                        range: Range.create(0, 35, 0, 40)
                    }
                ]
            )
            assert.deepStrictEqual(
                classdefInfo.propertiesBlocks,
                [
                    {
                        name: 'properties',
                        range: Range.create(1, 4, 3, 7)
                    },
                    {
                        name: 'properties (Constant)',
                        range: Range.create(5, 4, 7, 7)
                    }
                ]
            )
            assert.deepStrictEqual(
                classdefInfo.enumerationsBlocks,
                [
                    {
                        name: 'enumeration',
                        range: Range.create(9, 4, 11, 7)
                    },
                    {
                        name: 'enumeration',
                        range: Range.create(13, 4, 15, 7)
                    }
                ]
            )
            assert.deepStrictEqual(
                classdefInfo.methodsBlocks,
                [
                    {
                        name: 'methods',
                        range: Range.create(17, 4, 21, 7)
                    },
                    {
                        name: 'methods (Static)',
                        range: Range.create(23, 4, 25, 7)
                    }
                ]
            )
        })

        it('correctly creates the parent link from classdef info to its global scope', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_1.m', C_1_rawCodeData)
            const classdefInfo = pcd.globalScopeInfo.classScope?.classdefInfo
            
            assert.ok(classdefInfo)
            assert.strictEqual(classdefInfo.parentScope, pcd.globalScopeInfo)
        })

        it('correctly creates the sibling link from classdef info to its class info', () => {
            const pcd = fileInfoIndex.parseAndStoreCodeInfo('C_1.m', C_1_rawCodeData)

            const classInfo = pcd.globalScopeInfo.classScope
            assert.ok(classInfo)

            const classdefInfo = classInfo.classdefInfo

            assert.ok(classdefInfo)
            assert.strictEqual(classdefInfo.classInfo, classInfo)
        })
    })

    describe('Phase 1 canonical identity, lifecycle generations, scalar classScope, & atomic @Class aggregates', () => {
        beforeEach(() => setup())

        function createSimpleFunctionRaw (name: string): CodeInfo {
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
                    functionScopes: [{
                        declarationNameId: { name, range: [0, 9, 0, 9 + name.length] },
                        range: [0, 0, 1, 3],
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
                        argumentsBlocks: []
                    }]
                }
            }
        }

        function createAtClassdefRaw (className: string, methodProtoName: string, classDefFolder: string): CodeInfo {
            return {
                package: '',
                sections: [],
                classReferences: [{ name: className, range: [0, 9, 0, 9 + className.length] }],
                conditionalBlocks: [],
                hasClassInfo: true,
                classDefFolder,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: className, range: [0, 9, 0, 9 + className.length] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [{
                            declarationNameId: { name: methodProtoName, range: [2, 8, 2, 8 + methodProtoName.length] },
                            range: [2, 8, 2, 8 + methodProtoName.length],
                            isPublic: true,
                            isPrototype: true,
                            isConstructor: false,
                            isStaticMethod: true,
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: [],
                            outputArgs: [],
                            argumentsBlocks: []
                        }]
                    },
                    functionScopes: []
                }
            }
        }

        function createAtClassMethodRaw (methodName: string, classDefFolder: string): CodeInfo {
            // Mirrors live R2026b Phase 0 R2 schema for @AtClass/helper.m:
            // hasClassInfo = true, classDefFolder set, globalScope.classScope OMITTED!
            return {
                package: '',
                sections: [],
                classReferences: [],
                conditionalBlocks: [],
                hasClassInfo: true,
                classDefFolder,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [{
                        declarationNameId: { name: methodName, range: [0, 9, 0, 9 + methodName.length] },
                        range: [0, 0, 2, 3],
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
                        argumentsBlocks: []
                    }]
                }
            }
        }

        it('unifies Windows file:///C:/... and file:///c%3A/... into a single canonical cache entry', () => {
            if (process.platform !== 'win32') {
                return
            }

            const upperUri = 'file:///C:/Repo/MyFunc.m'
            const lowerEncodedUri = 'file:///c%3A/repo/myfunc.m'
            const committed = fileInfoIndex.parseAndStoreCodeInfo(upperUri, createSimpleFunctionRaw('MyFunc'))

            assert.strictEqual(fileInfoIndex.hasCodeInfo(lowerEncodedUri), true)
            assert.strictEqual(fileInfoIndex.getCodeInfo(lowerEncodedUri), committed)

            const entries = Array.from(fileInfoIndex.entries())
            assert.strictEqual(entries.length, 1)
        })

        it('rejects stale open and disk commits across open -> edit -> close -> reopen -> delete', () => {
            const uri = 'file:///C:/repo/lifecycle.m'

            const openV1 = fileInfoIndex.markDocumentOpen(uri, 1)
            const editV2 = fileInfoIndex.markDocumentChanged(uri, 2)

            // Out-of-order stale v1 commit rejected
            assert.strictEqual(fileInfoIndex.commitCodeInfo(uri, createSimpleFunctionRaw('v1'), openV1), null)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(uri), false)

            // Current v2 commits cleanly
            assert.ok(fileInfoIndex.commitCodeInfo(uri, createSimpleFunctionRaw('v2'), editV2) != null)
            assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('v2'), true)

            // Disk index refused while file is open
            assert.strictEqual(fileInfoIndex.beginDiskIndex(uri), null)

            // Close bumps generation and allows closed disk re-index token
            const closedToken = fileInfoIndex.markDocumentClosed(uri)
            assert.strictEqual(fileInfoIndex.commitCodeInfo(uri, createSimpleFunctionRaw('lateOpen'), editV2), null)

            // Immediate reopen bumps generation again -> close-triggered disk re-index rejected!
            const reopenV1 = fileInfoIndex.markDocumentOpen(uri, 1)
            assert.strictEqual(fileInfoIndex.commitCodeInfo(uri, createSimpleFunctionRaw('staleDisk'), closedToken), null)
            assert.strictEqual(fileInfoIndex.deleteFileIfTokenMatches(uri, closedToken), false)
            assert.ok(fileInfoIndex.commitCodeInfo(uri, createSimpleFunctionRaw('reopened'), reopenV1) != null)
            assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('reopened'), true)

            // Delete evicts entry cleanly
            assert.strictEqual(fileInfoIndex.deleteFile(uri), true)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(uri), false)
            assert.strictEqual(fileInfoIndex.commitCodeInfo(uri, createSimpleFunctionRaw('afterDelete'), reopenV1), null)
        })

        it('rebuilds @Class aggregates atomically, preserving open classdef edits when closed siblings update or delete', () => {
            const classFolder = process.platform === 'win32' ? 'C:\\repo\\@AtClass' : '/repo/@AtClass'
            const classdefUri = process.platform === 'win32'
                ? 'file:///C:/repo/%40AtClass/AtClass.m'
                : 'file:///repo/%40AtClass/AtClass.m'
            const helperUri = process.platform === 'win32'
                ? 'file:///C:/repo/@AtClass/helper.m'
                : 'file:///repo/@AtClass/helper.m'

            // Open classdef with unsaved edit
            const openClassdefToken = fileInfoIndex.markDocumentOpen(classdefUri, 1)
            const classdefCode = fileInfoIndex.commitCodeInfo(
                classdefUri,
                createAtClassdefRaw('AtClass', 'helper', classFolder),
                openClassdefToken
            )
            assert.ok(classdefCode != null)

            // Closed supplementary method file (omits globalScope.classScope, sets hasClassInfo + classDefFolder)
            const diskHelperToken = fileInfoIndex.beginDiskIndex(helperUri)
            assert.ok(diskHelperToken != null)
            const helperCode = fileInfoIndex.commitCodeInfo(
                helperUri,
                createAtClassMethodRaw('helper', classFolder),
                diskHelperToken
            )
            assert.ok(helperCode != null)

            // Both share rebuilt MatlabClassInfo with prototype metadata (isStaticMethod) + implementation body
            const refreshedClassdef = fileInfoIndex.getCodeInfo(classdefUri)
            assert.ok(refreshedClassdef?.associatedClassInfo != null)
            assert.strictEqual(refreshedClassdef!.associatedClassInfo, helperCode!.associatedClassInfo)
            const helperMethod = refreshedClassdef!.associatedClassInfo!.functionScopes.get('helper')
            assert.ok(helperMethod != null)
            assert.strictEqual(helperMethod!.hasPrototypeInfo, true)
            assert.strictEqual(helperMethod!.isStaticMethod, true)
            assert.ok(helperMethod!.functionScopeInfo != null)

            // Deleting supplementary helper removes its implementation while preserving open classdef prototype
            fileInfoIndex.deleteFile(helperUri)
            const afterHelperDelete = fileInfoIndex.getCodeInfo(classdefUri)
            assert.ok(afterHelperDelete?.associatedClassInfo != null)
            const protoOnly = afterHelperDelete!.associatedClassInfo!.functionScopes.get('helper')
            assert.strictEqual(protoOnly?.hasPrototypeInfo, true)
            assert.strictEqual(protoOnly?.functionScopeInfo, undefined)

            // Deleting classdef removes the last contribution and cleans up the aggregate
            fileInfoIndex.deleteFile(classdefUri)
            assert.strictEqual(fileInfoIndex.getClassInfo(classdefUri), undefined)
        })

        it('invalidates @Class aggregate and surviving helpers when classdef is deleted or fails while helper remains (#8)', () => {
            const classFolder = process.platform === 'win32' ? 'C:\\repo\\@AtClass2' : '/repo/@AtClass2'
            const classdefUri = process.platform === 'win32'
                ? 'file:///C:/repo/@AtClass2/AtClass2.m'
                : 'file:///repo/@AtClass2/AtClass2.m'
            const helperUri = process.platform === 'win32'
                ? 'file:///C:/repo/@AtClass2/helper.m'
                : 'file:///repo/@AtClass2/helper.m'

            fileInfoIndex.parseAndStoreCodeInfo(classdefUri, createAtClassdefRaw('AtClass2', 'helper', classFolder))
            fileInfoIndex.parseAndStoreCodeInfo(helperUri, createAtClassMethodRaw('helper', classFolder))
            assert.ok(fileInfoIndex.getClassInfo(classdefUri) != null)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true)

            // Deleting classdef while helper remains MUST invalidate aggregate and prevent helper from serving class refs
            fileInfoIndex.deleteFile(classdefUri)
            assert.strictEqual(fileInfoIndex.getClassInfo(classdefUri), undefined)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), false)
            assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.status, 'error')

            // Re-committing valid classdef atomically restores aggregate and surviving helper
            fileInfoIndex.parseAndStoreCodeInfo(classdefUri, createAtClassdefRaw('AtClass2', 'helper', classFolder))
            assert.ok(fileInfoIndex.getClassInfo(classdefUri) != null)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true)
            assert.ok(fileInfoIndex.getClassInfo(classdefUri)?.functionScopes.get('helper')?.functionScopeInfo != null)

            // Failing classdef parse while helper remains also invalidates aggregate and surviving helper
            fileInfoIndex.markFileFailed(classdefUri, 'syntax error in classdef')
            assert.strictEqual(fileInfoIndex.getClassInfo(classdefUri), undefined)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), false)
            assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.status, 'error')
        })

        it('rejects malformed non-object/array globalScope.classScope as a file error instead of non-class AST (#15)', () => {
            const uri = 'file:///C:/repo/malformed_class_scope.m'
            const malformed = createSimpleFunctionRaw('malformed') as any
            malformed.globalScope.classScope = [{ bad: true }]

            const token = fileInfoIndex.beginDiskIndex(uri)
            assert.ok(token != null)
            const committed = fileInfoIndex.commitCodeInfo(uri, malformed, token)

            assert.strictEqual(committed, null)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(uri), false)
            assert.strictEqual(fileInfoIndex.getEntry(uri)?.status, 'error')
            assert.match(fileInfoIndex.getEntry(uri)?.errorInfo ?? '', /Malformed globalScope\.classScope/)

            // Explicit null classScope MUST also be rejected as malformed (re-review #9)
            const nullUri = 'file:///C:/repo/null_class_scope.m'
            const nullScope = createSimpleFunctionRaw('nullScope') as any
            nullScope.globalScope.classScope = null
            const nullToken = fileInfoIndex.beginDiskIndex(nullUri)
            assert.ok(nullToken != null)
            assert.strictEqual(fileInfoIndex.commitCodeInfo(nullUri, nullScope, nullToken), null)
            assert.strictEqual(fileInfoIndex.getEntry(nullUri)?.status, 'error')
        })

        it('keeps @Class aggregates invalidated across fresh-batch classdef failure, classdef losing classScope, and multi-helper removal (re-review #3)', () => {
            // Case 1: Fresh batch where classdef fails FIRST, then helper commits -> must stay invalidated!
            const freshDir = process.platform === 'win32' ? 'C:\\repo\\@FreshFail' : '/repo/@FreshFail'
            const freshClassdef = process.platform === 'win32'
                ? 'file:///C:/repo/@FreshFail/FreshFail.m'
                : 'file:///repo/@FreshFail/FreshFail.m'
            const freshHelper = process.platform === 'win32'
                ? 'file:///C:/repo/@FreshFail/helper.m'
                : 'file:///repo/@FreshFail/helper.m'

            fileInfoIndex.markFileFailed(freshClassdef, 'classdef syntax error')
            const helperTok = fileInfoIndex.beginDiskIndex(freshHelper)
            assert.ok(helperTok != null)
            assert.strictEqual(
                fileInfoIndex.commitCodeInfo(freshHelper, createAtClassMethodRaw('helper', freshDir), helperTok),
                null
            )
            assert.strictEqual(fileInfoIndex.getClassInfo(freshClassdef), undefined)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(freshHelper), false)
            assert.strictEqual(fileInfoIndex.getEntry(freshHelper)?.status, 'error')

            // Case 2: Classdef loses classScope on reparse -> invalidates aggregate and all helpers!
            const loseDir = process.platform === 'win32' ? 'C:\\repo\\@LoseScope' : '/repo/@LoseScope'
            const loseClassdef = process.platform === 'win32'
                ? 'file:///C:/repo/@LoseScope/LoseScope.m'
                : 'file:///repo/@LoseScope/LoseScope.m'
            const h1 = process.platform === 'win32'
                ? 'file:///C:/repo/@LoseScope/h1.m'
                : 'file:///repo/@LoseScope/h1.m'
            const h2 = process.platform === 'win32'
                ? 'file:///C:/repo/@LoseScope/h2.m'
                : 'file:///repo/@LoseScope/h2.m'

            fileInfoIndex.parseAndStoreCodeInfo(loseClassdef, createAtClassdefRaw('LoseScope', 'h1', loseDir))
            fileInfoIndex.parseAndStoreCodeInfo(h1, createAtClassMethodRaw('h1', loseDir))
            fileInfoIndex.parseAndStoreCodeInfo(h2, createAtClassMethodRaw('h2', loseDir))
            assert.ok(fileInfoIndex.getClassInfo(loseClassdef) != null)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(h1), true)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(h2), true)

            const reparseTok = fileInfoIndex.invalidateForDiskMutation(loseClassdef)
            assert.ok(reparseTok != null)
            assert.strictEqual(
                fileInfoIndex.commitCodeInfo(loseClassdef, createAtClassMethodRaw('LoseScope', loseDir), reparseTok),
                null
            )
            assert.strictEqual(fileInfoIndex.getClassInfo(loseClassdef), undefined)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(h1), false)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(h2), false)

            // Case 3: Removing one helper while aggregate is invalidated MUST keep remaining helper invalidated!
            fileInfoIndex.deleteFile(h1)
            assert.strictEqual(fileInfoIndex.getClassInfo(loseClassdef), undefined)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(h2), false)
            assert.strictEqual(fileInfoIndex.getEntry(h2)?.status, 'error')

            // Restoring valid classdef restores aggregate + surviving h2
            fileInfoIndex.parseAndStoreCodeInfo(loseClassdef, createAtClassdefRaw('LoseScope', 'h2', loseDir))
            assert.ok(fileInfoIndex.getClassInfo(loseClassdef) != null)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(h2), true)
        })

        it('matches multiple folders in one index walk with exact, strict-descendant, and sibling boundaries', () => {
            const solo = 'file:///C:/repo/%40Solo/Solo.m'
            const nested = 'file:///C:/repo/%40Solo/nested/helper.m'
            const sibling = 'file:///C:/repo/%40Solo2/Solo2.m'
            fileInfoIndex.parseAndStoreCodeInfo(sibling, createSimpleFunctionRaw('Solo2'))
            fileInfoIndex.parseAndStoreCodeInfo(nested, createSimpleFunctionRaw('helper'))
            fileInfoIndex.parseAndStoreCodeInfo(solo, createSimpleFunctionRaw('Solo'))
            fileInfoIndex.parseAndStoreCodeInfo('untitled:Untitled-1', createSimpleFunctionRaw('untitled'))

            const soloFolder = prepareCanonicalFolderKey('file:///C:/repo/%40Solo')
            const nestedFolder = prepareCanonicalFolderKey('file:///C:/repo/%40Solo/nested')
            const siblingFolder = prepareCanonicalFolderKey('file:///C:/repo/%40Solo2')
            const descendants = fileInfoIndex.getEntriesWithinFolders([soloFolder, nestedFolder, siblingFolder], false)
            const keys = (folder: typeof soloFolder): string[] =>
                (descendants.get(folder) ?? []).map(entry => entry.canonicalKey)
            assert.deepStrictEqual(keys(soloFolder), [canonicalFileKey(nested), canonicalFileKey(solo)])
            assert.deepStrictEqual(keys(nestedFolder), [canonicalFileKey(nested)])
            assert.deepStrictEqual(keys(siblingFolder), [canonicalFileKey(sibling)])

            const soloFile = prepareCanonicalFolderKey(solo)
            const withExact = fileInfoIndex.getEntriesWithinFolders([soloFile], true)
            assert.deepStrictEqual((withExact.get(soloFile) ?? []).map(entry => entry.canonicalKey), [canonicalFileKey(solo)])

            const lookup = fileInfoIndex.createFolderEntryLookup([nestedFolder], false)
            assert.deepStrictEqual(lookup(nestedFolder).map(entry => entry.canonicalKey), [canonicalFileKey(nested)])
            const late = 'file:///C:/repo/%40Solo/nested/late.m'
            fileInfoIndex.parseAndStoreCodeInfo(late, createSimpleFunctionRaw('late'))
            assert.deepStrictEqual(lookup(nestedFolder).map(entry => entry.canonicalKey), [canonicalFileKey(nested), canonicalFileKey(late)])
        })

        it('evicts stale CodeInfo on markFileFailed and markFileSkipped and enforces path boundaries on clearFolder', () => {
            const fooUri = 'file:///C:/repo/foo/a.m'
            const foobarUri = 'file:///C:/repo/foobar/b.m'

            fileInfoIndex.parseAndStoreCodeInfo(fooUri, createSimpleFunctionRaw('a'))
            fileInfoIndex.parseAndStoreCodeInfo(foobarUri, createSimpleFunctionRaw('b'))

            // clearFolder('/repo/foo') MUST NOT clear '/repo/foobar/b.m'
            const removed = fileInfoIndex.clearFolder('file:///C:/repo/foo')
            assert.strictEqual(removed.length, 1)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(fooUri), false)
            assert.strictEqual(fileInfoIndex.hasCodeInfo(foobarUri), true)

            // markFileFailed / markFileSkipped evict stale cached AST
            fileInfoIndex.markFileFailed(foobarUri, 'syntax error')
            assert.strictEqual(fileInfoIndex.hasCodeInfo(foobarUri), false)
            assert.strictEqual(fileInfoIndex.getEntry(foobarUri)?.status, 'error')

            fileInfoIndex.parseAndStoreCodeInfo(foobarUri, createSimpleFunctionRaw('b'))
            assert.strictEqual(fileInfoIndex.hasCodeInfo(foobarUri), true)
            fileInfoIndex.markFileSkipped(foobarUri, 'exceeded limit')
            assert.strictEqual(fileInfoIndex.hasCodeInfo(foobarUri), false)
            assert.strictEqual(fileInfoIndex.getEntry(foobarUri)?.status, 'skippedSizeLimit')
        })

        it('preserves existing @Class method implementations against mismatched helper filenames and gives empty explicit sections a fallback name', () => {
            const classFolder = process.platform === 'win32' ? 'C:\\repo\\@GuardClass' : '/repo/@GuardClass'
            const classdefUri = process.platform === 'win32'
                ? 'file:///C:/repo/@GuardClass/GuardClass.m'
                : 'file:///repo/@GuardClass/GuardClass.m'
            const realMethodUri = process.platform === 'win32'
                ? 'file:///C:/repo/@GuardClass/doWork.m'
                : 'file:///repo/@GuardClass/doWork.m'
            const mismatchedFileUri = process.platform === 'win32'
                ? 'file:///C:/repo/@GuardClass/otherFile.m'
                : 'file:///repo/@GuardClass/otherFile.m'

            fileInfoIndex.parseAndStoreCodeInfo(classdefUri, createAtClassdefRaw('GuardClass', 'doWork', classFolder))
            fileInfoIndex.parseAndStoreCodeInfo(realMethodUri, createAtClassMethodRaw('doWork', classFolder))
            fileInfoIndex.parseAndStoreCodeInfo(mismatchedFileUri, createAtClassMethodRaw('doWork', classFolder))

            const classInfo = fileInfoIndex.getClassInfo(classdefUri)
            assert.ok(classInfo != null)
            const method = classInfo.functionScopes.get('doWork')
            assert.ok(method?.functionScopeInfo != null)
            assert.strictEqual(
                canonicalFileKey(method.functionScopeInfo.parentScope.codeInfo.uri),
                canonicalFileKey(realMethodUri)
            )

            // Empty explicit %% section header gets a non-empty line-based fallback name
            const sectionRaw = createSimpleFunctionRaw('withEmptySection')
            sectionRaw.sections = [{ name: '   ', range: [2, 0, 4, 0], isExplicit: true }]
            const sectionUri = 'file:///C:/repo/withEmptySection.m'
            const parsed = fileInfoIndex.parseAndStoreCodeInfo(sectionUri, sectionRaw)
            assert.strictEqual(parsed.sections.length, 1)
            assert.strictEqual(parsed.sections[0].name, 'Section (line 3)')
        })

        it('retains healthy @Class siblings across concurrent generation bumps without dropping the classdef aggregate', () => {
            const classFolder = process.platform === 'win32' ? 'C:\\repo\\@ConcurrentClass' : '/repo/@ConcurrentClass'
            const classdefUri = process.platform === 'win32'
                ? 'file:///C:/repo/@ConcurrentClass/ConcurrentClass.m'
                : 'file:///repo/@ConcurrentClass/ConcurrentClass.m'
            const helperUri = process.platform === 'win32'
                ? 'file:///C:/repo/@ConcurrentClass/helper.m'
                : 'file:///repo/@ConcurrentClass/helper.m'

            fileInfoIndex.parseAndStoreCodeInfo(classdefUri, createAtClassdefRaw('ConcurrentClass', 'helper', classFolder))
            fileInfoIndex.parseAndStoreCodeInfo(helperUri, createAtClassMethodRaw('helper', classFolder))
            assert.ok(fileInfoIndex.getClassInfo(classdefUri) != null)

            // Begin a disk mutation on the classdef (bumping its generation while its cached entry is still status 'ok')
            const pendingClassdefTok = fileInfoIndex.invalidateForDiskMutation(classdefUri)
            assert.ok(pendingClassdefTok != null)

            // Re-commit helper while classdef has a bumped generation -> classdef contribution MUST stay retained!
            const helperTok = fileInfoIndex.invalidateForDiskMutation(helperUri)
            assert.ok(helperTok != null)
            const recommitted = fileInfoIndex.commitCodeInfo(helperUri, createAtClassMethodRaw('helper', classFolder), helperTok)
            assert.ok(recommitted != null)
            assert.ok(fileInfoIndex.getClassInfo(classdefUri) != null, 'classdef aggregate must remain valid across concurrent generation bump')
            assert.strictEqual(fileInfoIndex.getCodeInfo(helperUri)?.associatedClassInfo, fileInfoIndex.getClassInfo(classdefUri))
        })
    })
})
