// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { SymbolKind, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    ExternalClassMetadata,
    ExternalClassMetadataProvider,
    ExternalClassMetadataResult
} from '../../src/indexing/ClassHierarchyIndex'
import FileInfoIndex from '../../src/indexing/FileInfoIndex'
import {
    classifyMatlabFileKind,
    classifyTestDeclaration,
    inspectFunctionBasedTestFacts,
    isTestNamedScript
} from '../../src/indexing/MatlabTestSemantics'
import { SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import { WorkspaceAnalysisSnapshot } from '../../src/indexing/WorkspaceAnalysisSnapshot'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import {
    buildNavigationCodeInfo,
    commitNavigationFixtureSource
} from '../helpers/navigationAnalysisTestSupport'

function makeExternalMeta (
    name: string,
    directSuperclasses: readonly string[] = [],
    transitiveSuperclasses: readonly string[] = directSuperclasses
): ExternalClassMetadataResult {
    const metadata: ExternalClassMetadata = {
        name,
        isAbstract: true,
        isSealed: false,
        restrictsSubclassing: false,
        directSuperclasses,
        transitiveSuperclasses,
        abstractMethods: [],
        abstractProperties: [],
        methods: [],
        properties: []
    }
    return { status: 'ok', metadata }
}

const FRAMEWORK_METADATA: Readonly<Record<string, ExternalClassMetadataResult>> = {
    'matlab.unittest.TestCase': makeExternalMeta('matlab.unittest.TestCase'),
    'matlab.perftest.TestCase': makeExternalMeta('matlab.perftest.TestCase', ['matlab.unittest.TestCase']),
    'matlab.uitest.TestCase': makeExternalMeta('matlab.uitest.TestCase', ['matlab.unittest.TestCase']),
    'external.CustomTestBase': makeExternalMeta('external.CustomTestBase', ['matlab.unittest.TestCase'])
}

function createMetadataProvider (
    records: Readonly<Record<string, ExternalClassMetadataResult>> = FRAMEWORK_METADATA
): ExternalClassMetadataProvider {
    return {
        getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
            return records[className] ?? { status: 'not_found', className }
        }
    }
}

async function buildHierarchy (
    index: FileInfoIndex,
    metadataRecords: Readonly<Record<string, ExternalClassMetadataResult>> = FRAMEWORK_METADATA
): Promise<ClassHierarchyIndex> {
    const entries = Array.from(index.getAllEntries())
    const candidateFileKeys = new Set(entries.map(e => e.canonicalKey))
    const byQualifiedName = new Map<string, string>()
    for (const entry of entries) {
        const cls = entry.codeInfo?.globalScopeInfo.classScope?.classdefInfo
        if (cls != null) {
            const pkg = entry.codeInfo?.package ?? ''
            const qn = pkg.length > 0 ? `${pkg}.${cls.declarationNameId.name}` : cls.declarationNameId.name
            byQualifiedName.set(qn, entry.uri)
        }
    }
    const pathResolver = {
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
            const uri = byQualifiedName.get(expr)
            if (uri == null) return { status: 'not_found' }
            const fsPath = tryGetNormalizedFsPath(uri)
            if (fsPath == null) return { status: 'not_found' }
            return { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath }
        }
    } as unknown as PathResolver
    const documentManager = {
        get: () => undefined,
        all: () => []
    } as unknown as TextDocuments<TextDocument>
    const snapshot: WorkspaceAnalysisSnapshot = {
        workspaceEpoch: 1,
        workspaceMutationEpoch: 1,
        pathEpoch: 1,
        resolverCacheEpoch: 1,
        openDocumentVersions: new Map(),
        indexedEntries: new Map()
    }
    return await buildClassHierarchyIndex(
        {
            fileInfoIndex: index,
            documentManager,
            pathResolver,
            externalMetadataProvider: createMetadataProvider(metadataRecords)
        },
        snapshot,
        candidateFileKeys
    )
}

function seedFile (
    index: FileInfoIndex,
    relPath: string,
    source: string,
    options: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean } = {}
): string {
    const uri = toCanonicalFileUri(`file:///C:/repo/${relPath}`)
    const classDefFolder = options.classDefFolder != null
        ? toCanonicalFileUri(`file:///C:/repo/${options.classDefFolder}`)
        : undefined
    const codeInfo = buildNavigationCodeInfo(source, {
        pkg: options.pkg,
        classDefFolder,
        isExternalClassMethod: options.isExternalClassMethod,
        parseEventsBlocks: true,
        parseNestedFunctions: true
    })
    commitNavigationFixtureSource(index, {
        uri,
        rawSource: source,
        codeInfo,
        lifecycleState: 'closed'
    })
    return uri
}

function findPos (source: string, token: string, occurrence = 1): { line: number, character: number } {
    const lines = source.split('\n')
    let count = 0
    for (let li = 0; li < lines.length; li++) {
        let idx = lines[li].indexOf(token)
        while (idx >= 0) {
            count += 1
            if (count === occurrence) {
                return { line: li, character: idx }
            }
            idx = lines[li].indexOf(token, idx + 1)
        }
    }
    throw new Error(`Token "${token}" (#${occurrence}) not found`)
}

describe('MatlabTestSemantics', () => {
    it('distinguishes billing.TestCase from matlab.unittest.TestCase and classifies InvoiceTest/testInvoice', async () => {
        const index = new FileInfoIndex()
        const billingTestCaseSrc = 'classdef TestCase\nend\n'
        const invoiceSrc = 'classdef Invoice < billing.TestCase\nend\n'
        const invoiceTestSrc = [
            'classdef InvoiceTest < matlab.unittest.TestCase',
            '    methods (Test)',
            '        function testInvoice(tc)',
            '            tc.verifyClass(Invoice(), "Invoice");',
            '        end',
            '    end',
            'end',
            ''
        ].join('\n')

        seedFile(index, '+billing/TestCase.m', billingTestCaseSrc, { pkg: 'billing' })
        const invoiceUri = seedFile(index, 'Invoice.m', invoiceSrc)
        const testUri = seedFile(index, 'InvoiceTest.m', invoiceTestSrc)

        const hierarchy = await buildHierarchy(index)

        const invoiceEntry = index.getEntry(invoiceUri)!
        const invoiceCls = classifyTestDeclaration({
            entry: invoiceEntry,
            sourceIndex: SourceIndex.forEntry(invoiceEntry),
            symbolKind: SymbolKind.Class,
            selectionPosition: findPos(invoiceSrc, 'Invoice'),
            symbolName: 'Invoice',
            hierarchy
        })
        assert.strictEqual(invoiceCls.match, null)
        assert.deepStrictEqual(invoiceCls.gaps, [])

        const testEntry = index.getEntry(testUri)!
        const testMethodCls = classifyTestDeclaration({
            entry: testEntry,
            sourceIndex: SourceIndex.forEntry(testEntry),
            symbolKind: SymbolKind.Method,
            selectionPosition: findPos(invoiceTestSrc, 'testInvoice'),
            symbolName: 'testInvoice',
            hierarchy
        })
        assert.ok(testMethodCls.match != null)
        assert.strictEqual(testMethodCls.match.kind, 'unittest_method')
        assert.strictEqual(testMethodCls.match.procedure, 'testInvoice')
        assert.strictEqual(testMethodCls.match.runnable, true)
        assert.strictEqual(testMethodCls.match.suiteUri, testUri)
        assert.deepStrictEqual(testMethodCls.gaps, [])
    })

    it('surfaces unresolved_superclass gap when external framework metadata is unavailable', async () => {
        const index = new FileInfoIndex()
        const testSrc = [
            'classdef InvoiceTest < matlab.unittest.TestCase',
            '    methods (Test)',
            '        function testInvoice(tc)',
            '            disp(tc);',
            '        end',
            '    end',
            'end',
            ''
        ].join('\n')
        const testUri = seedFile(index, 'InvoiceTest.m', testSrc)
        const hierarchy = await buildHierarchy(index, {})
        const entry = index.getEntry(testUri)!
        const result = classifyTestDeclaration({
            entry,
            sourceIndex: SourceIndex.forEntry(entry),
            symbolKind: SymbolKind.Class,
            selectionPosition: findPos(testSrc, 'InvoiceTest'),
            symbolName: 'InvoiceTest',
            hierarchy
        })
        assert.strictEqual(result.match, null)
        assert.ok(result.gaps.some(g => g.code === 'unresolved_superclass'))
    })

    it('recognizes perftest, uitest, and external/workspace intermediate framework bases', async () => {
        const index = new FileInfoIndex()
        const perfSrc = 'classdef PerfSuite < matlab.perftest.TestCase\n    methods (Test)\n        function testPerf(tc)\n        end\n    end\nend\n'
        const uiSrc = 'classdef UiSuite < matlab.uitest.TestCase\n    methods (Test)\n        function testUi(tc)\n        end\n    end\nend\n'
        const extDerivedSrc = 'classdef ExtDerived < external.CustomTestBase\n    methods (Test)\n        function testExt(tc)\n        end\n    end\nend\n'
        const wsBaseSrc = 'classdef (Abstract) WsBase < matlab.unittest.TestCase\nend\n'
        const wsChildSrc = 'classdef WsChild < WsBase\n    methods (Test)\n        function testChild(tc)\n        end\n    end\nend\n'

        const perfUri = seedFile(index, 'PerfSuite.m', perfSrc)
        const uiUri = seedFile(index, 'UiSuite.m', uiSrc)
        const extUri = seedFile(index, 'ExtDerived.m', extDerivedSrc)
        const wsBaseUri = seedFile(index, 'WsBase.m', wsBaseSrc)
        const wsChildUri = seedFile(index, 'WsChild.m', wsChildSrc)

        const hierarchy = await buildHierarchy(index)

        for (const [uri, src, name] of [
            [perfUri, perfSrc, 'testPerf'],
            [uiUri, uiSrc, 'testUi'],
            [extUri, extDerivedSrc, 'testExt'],
            [wsChildUri, wsChildSrc, 'testChild']
        ] as const) {
            const entry = index.getEntry(uri)!
            const res = classifyTestDeclaration({
                entry,
                sourceIndex: SourceIndex.forEntry(entry),
                symbolKind: SymbolKind.Method,
                selectionPosition: findPos(src, name),
                symbolName: name,
                hierarchy
            })
            assert.strictEqual(res.match?.kind, 'unittest_method')
            assert.strictEqual(res.match?.runnable, true)
            assert.strictEqual(res.match?.procedure, name)
        }

        const baseEntry = index.getEntry(wsBaseUri)!
        const baseRes = classifyTestDeclaration({
            entry: baseEntry,
            sourceIndex: SourceIndex.forEntry(baseEntry),
            symbolKind: SymbolKind.Class,
            selectionPosition: findPos(wsBaseSrc, 'WsBase'),
            symbolName: 'WsBase',
            hierarchy
        })
        assert.strictEqual(baseRes.match?.kind, 'unittest_class')
        assert.strictEqual(baseRes.match?.runnable, false)
    })

    it('handles TestParameterDefinition, parameter properties, get./set. accessors, constructors (SymbolKind.Method), setup/teardown, and ordinary helpers', async () => {
        const index = new FileInfoIndex()
        const src = [
            'classdef ParamTest < matlab.unittest.TestCase',
            '    properties (TestParameter)',
            '        P = {1, 2}',
            '    end',
            '    properties (ClassSetupParameter)',
            '        SetupP = {10}',
            '    end',
            '    properties',
            '        OrdinaryProp = 0',
            '    end',
            '    methods (Static, TestParameterDefinition)',
            '        function [X] = defineParams()',
            '            X = {1};',
            '        end',
            '    end',
            '    methods (TestClassSetup)',
            '        function initSuite(tc)',
            '        end',
            '    end',
            '    methods',
            '        function obj = ParamTest()',
            '        end',
            '        function v = get.P(obj)',
            '            v = obj.P;',
            '        end',
            '        function obj = set.SetupP(obj, v)',
            '            obj.SetupP = v;',
            '        end',
            '        function v = get.OrdinaryProp(obj)',
            '            v = obj.OrdinaryProp;',
            '        end',
            '        function regularHelper(tc)',
            '        end',
            '    end',
            'end',
            ''
        ].join('\n')
        const uri = seedFile(index, 'ParamTest.m', src)
        const hierarchy = await buildHierarchy(index)
        const entry = index.getEntry(uri)!
        const sourceIndex = SourceIndex.forEntry(entry)

        // Constructor emitted as SymbolKind.Method must still classify via isConstructor -> unittest_class
        const ctorRes = classifyTestDeclaration({
            entry,
            sourceIndex,
            symbolKind: SymbolKind.Method,
            selectionPosition: findPos(src, 'ParamTest', 2),
            symbolName: 'ParamTest',
            hierarchy
        })
        assert.strictEqual(ctorRes.match?.kind, 'unittest_class')
        assert.strictEqual(ctorRes.match?.runnable, true)

        for (const [token, kind] of [
            ['defineParams', SymbolKind.Method],
            ['initSuite', SymbolKind.Method],
            ['P', SymbolKind.Property],
            ['SetupP', SymbolKind.Property],
            ['get.P', SymbolKind.Method],
            ['set.SetupP', SymbolKind.Method]
        ] as const) {
            const res = classifyTestDeclaration({
                entry,
                sourceIndex,
                symbolKind: kind,
                selectionPosition: findPos(src, token),
                symbolName: token,
                hierarchy
            })
            assert.strictEqual(res.match?.kind, 'unittest_class', `Expected unittest_class for ${token}`)
            assert.strictEqual(res.match?.runnable, true)
        }

        // Ordinary property, its accessor, and regular helper must stay non-test
        for (const [token, kind] of [
            ['OrdinaryProp', SymbolKind.Property],
            ['get.OrdinaryProp', SymbolKind.Method],
            ['regularHelper', SymbolKind.Method]
        ] as const) {
            const res = classifyTestDeclaration({
                entry,
                sourceIndex,
                symbolKind: kind,
                selectionPosition: findPos(src, token),
                symbolName: token,
                hierarchy
            })
            assert.strictEqual(res.match, null, `Expected non-test for ${token}`)
        }
    })

    it('walks nested functions inside inline methods and external @Class/method.m files', async () => {
        const index = new FileInfoIndex()
        const folderClassSrc = [
            'classdef FolderTest < matlab.unittest.TestCase',
            '    methods (Test)',
            '        testProto(tc)',
            '        function testInline(tc)',
            '            innerInline();',
            '            function innerInline()',
            '                disp(1);',
            '            end',
            '        end',
            '    end',
            'end',
            ''
        ].join('\n')
        const protoSrc = [
            'function testProto(tc)',
            '    innerExternal();',
            '    function innerExternal()',
            '        disp(2);',
            '    end',
            'end',
            ''
        ].join('\n')
        const classUri = seedFile(index, '@FolderTest/FolderTest.m', folderClassSrc, { classDefFolder: '@FolderTest' })
        const protoUri = seedFile(index, '@FolderTest/testProto.m', protoSrc, {
            classDefFolder: '@FolderTest',
            isExternalClassMethod: true
        })

        const hierarchy = await buildHierarchy(index)

        const classEntry = index.getEntry(classUri)!
        const inlineNestedRes = classifyTestDeclaration({
            entry: classEntry,
            sourceIndex: SourceIndex.forEntry(classEntry),
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(folderClassSrc, 'innerInline', 2),
            symbolName: 'innerInline',
            hierarchy
        })
        assert.strictEqual(inlineNestedRes.match?.kind, 'unittest_method')
        assert.strictEqual(inlineNestedRes.match?.procedure, 'testInline')
        assert.strictEqual(inlineNestedRes.match?.suiteUri, classUri)
        assert.strictEqual(inlineNestedRes.match?.runnable, true)

        const protoEntry = index.getEntry(protoUri)!
        const protoNestedRes = classifyTestDeclaration({
            entry: protoEntry,
            sourceIndex: SourceIndex.forEntry(protoEntry),
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(protoSrc, 'innerExternal', 2),
            symbolName: 'innerExternal',
            hierarchy
        })
        assert.strictEqual(protoNestedRes.match?.kind, 'unittest_method')
        assert.strictEqual(protoNestedRes.match?.procedure, 'testProto')
        assert.strictEqual(protoNestedRes.match?.suiteUri, classUri)
        assert.strictEqual(protoNestedRes.match?.runnable, true)
    })

    it('emits unknown_class_attribute and runnable=false when classdef Abstract uses dynamic expression', async () => {
        const index = new FileInfoIndex()
        const src = [
            'classdef (Abstract = flag) DynamicAbstractTest < matlab.unittest.TestCase',
            '    methods (Test)',
            '        function testDyn(tc)',
            '        end',
            '    end',
            'end',
            ''
        ].join('\n')
        const uri = seedFile(index, 'DynamicAbstractTest.m', src)
        const hierarchy = await buildHierarchy(index)
        const entry = index.getEntry(uri)!
        const res = classifyTestDeclaration({
            entry,
            sourceIndex: SourceIndex.forEntry(entry),
            symbolKind: SymbolKind.Method,
            selectionPosition: findPos(src, 'testDyn'),
            symbolName: 'testDyn',
            hierarchy
        })
        assert.strictEqual(res.match?.kind, 'unittest_method')
        assert.strictEqual(res.match?.runnable, false)
        assert.ok(res.gaps.some(g => g.code === 'unknown_class_attribute'))
    })

    it('splits functiontests vs standalone localfunctions, restricts matches to top-level functions, and flags unresolved dispatch', async () => {
        const index = new FileInfoIndex()
        const fnTestSrc = [
            'function tests = myFuncTest',
            '    tests = functiontests(localfunctions);',
            'end',
            'function setupOnce(testCase)',
            'end',
            'function testAlpha(testCase)',
            '    helper();',
            'end',
            'function helper()',
            '    testNestedFake();',
            '    function testNestedFake()',
            '        disp(1);',
            '    end',
            'end',
            ''
        ].join('\n')
        const standaloneLocalSrc = [
            'function fns = exportHelpers',
            '    fns = localfunctions;',
            'end',
            'function testLookalike()',
            'end',
            ''
        ].join('\n')
        const dynamicSrc = [
            'function out = maybeSuite(fn)',
            '    out = feval(fn);',
            'end',
            'function testMaybe()',
            'end',
            ''
        ].join('\n')

        const fnTestUri = seedFile(index, 'myFuncTest.m', fnTestSrc)
        const standaloneUri = seedFile(index, 'exportHelpers.m', standaloneLocalSrc)
        const dynamicUri = seedFile(index, 'maybeSuite.m', dynamicSrc)
        const hierarchy = await buildHierarchy(index)

        const fnEntry = index.getEntry(fnTestUri)!
        const fnSource = SourceIndex.forEntry(fnEntry)
        const fnFacts = inspectFunctionBasedTestFacts(fnEntry.codeInfo!, fnSource)
        assert.strictEqual(fnFacts.isConfirmedSuite, true)
        assert.strictEqual(fnFacts.guardDetection, 'confirmed')

        for (const name of ['myFuncTest', 'setupOnce', 'testAlpha']) {
            const res = classifyTestDeclaration({
                entry: fnEntry,
                sourceIndex: fnSource,
                symbolKind: SymbolKind.Function,
                selectionPosition: findPos(fnTestSrc, name),
                symbolName: name,
                hierarchy
            })
            assert.strictEqual(res.match?.kind, 'function_test', `Expected function_test for ${name}`)
            assert.strictEqual(res.match?.runnable, true)
            assert.strictEqual(res.match?.procedure, undefined)
        }

        // Ordinary helper and nested test* inside helper must NOT match
        const helperRes = classifyTestDeclaration({
            entry: fnEntry,
            sourceIndex: fnSource,
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(fnTestSrc, 'helper', 2),
            symbolName: 'helper',
            hierarchy
        })
        assert.strictEqual(helperRes.match, null)

        const nestedFakeRes = classifyTestDeclaration({
            entry: fnEntry,
            sourceIndex: fnSource,
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(fnTestSrc, 'testNestedFake', 2),
            symbolName: 'testNestedFake',
            hierarchy
        })
        assert.strictEqual(nestedFakeRes.match, null)

        // Standalone localfunctions: guardDetection remains conservative ('confirmed') for mutations,
        // while test-impact isConfirmedSuite is false!
        const standaloneEntry = index.getEntry(standaloneUri)!
        const standaloneSource = SourceIndex.forEntry(standaloneEntry)
        const standaloneFacts = inspectFunctionBasedTestFacts(standaloneEntry.codeInfo!, standaloneSource)
        assert.strictEqual(standaloneFacts.hasLocalFunctionsPrimitive, true)
        assert.strictEqual(standaloneFacts.hasFunctionTestsPrimitive, false)
        assert.strictEqual(standaloneFacts.isConfirmedSuite, false)
        assert.strictEqual(standaloneFacts.guardDetection, 'confirmed')
        const standaloneRes = classifyTestDeclaration({
            entry: standaloneEntry,
            sourceIndex: standaloneSource,
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(standaloneLocalSrc, 'testLookalike'),
            symbolName: 'testLookalike',
            hierarchy
        })
        assert.strictEqual(standaloneRes.match, null)

        // Unresolved dynamic dispatch emits unresolved_function_test_dispatch
        const dynEntry = index.getEntry(dynamicUri)!
        const dynSource = SourceIndex.forEntry(dynEntry)
        const dynRes = classifyTestDeclaration({
            entry: dynEntry,
            sourceIndex: dynSource,
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(dynamicSrc, 'testMaybe'),
            symbolName: 'testMaybe',
            hierarchy
        })
        assert.strictEqual(dynRes.match, null)
        assert.ok(dynRes.gaps.some(g => g.code === 'unresolved_function_test_dispatch'))

        // functiontests called ONLY in a local helper (not the primary function) must NOT establish a runnable suite
        const localHelperSuiteSrc = [
            'function y = prodEntry(x)',
            '    y = x + 1;',
            'end',
            'function s = buildInternalSuite()',
            '    s = functiontests(localfunctions);',
            'end',
            'function testNotRunnable()',
            'end',
            ''
        ].join('\n')
        const localHelperSuiteUri = seedFile(index, 'prodEntry.m', localHelperSuiteSrc)
        const localHelperEntry = index.getEntry(localHelperSuiteUri)!
        const localHelperSource = SourceIndex.forEntry(localHelperEntry)
        const localHelperFacts = inspectFunctionBasedTestFacts(localHelperEntry.codeInfo!, localHelperSource)
        assert.strictEqual(localHelperFacts.hasFunctionTestsPrimitive, true)
        assert.strictEqual(localHelperFacts.hasPrimaryFunctionTestsPrimitive, false)
        assert.strictEqual(localHelperFacts.isConfirmedSuite, false)
        assert.strictEqual(localHelperFacts.guardDetection, 'confirmed')
        const localHelperRes = classifyTestDeclaration({
            entry: localHelperEntry,
            sourceIndex: localHelperSource,
            symbolKind: SymbolKind.Function,
            selectionPosition: findPos(localHelperSuiteSrc, 'testNotRunnable'),
            symbolName: 'testNotRunnable',
            hierarchy
        })
        assert.strictEqual(localHelperRes.match, null)
        assert.ok(localHelperRes.gaps.some(g => g.code === 'unresolved_function_test_dispatch'))
    })

    it('distinguishes empty/comment-only files from executable scripts and named test scripts', () => {
        const index = new FileInfoIndex()
        const emptyUri = seedFile(index, 'emptyOnly.m', '% just a comment\n   \n')
        const testScriptUri = seedFile(index, 'test_named_script.m', 'x = 1;\nassert(x == 1);\n')
        const prodScriptUri = seedFile(index, 'runWorkflow.m', 'y = helper(1);\n')

        const emptyEntry = index.getEntry(emptyUri)!
        const testScriptEntry = index.getEntry(testScriptUri)!
        const prodScriptEntry = index.getEntry(prodScriptUri)!

        assert.strictEqual(classifyMatlabFileKind(emptyEntry, SourceIndex.forEntry(emptyEntry)), 'empty')
        assert.strictEqual(classifyMatlabFileKind(testScriptEntry, SourceIndex.forEntry(testScriptEntry)), 'script')
        assert.strictEqual(classifyMatlabFileKind(prodScriptEntry, SourceIndex.forEntry(prodScriptEntry)), 'script')

        assert.strictEqual(isTestNamedScript(testScriptUri), true)
        assert.strictEqual(isTestNamedScript(prodScriptUri), false)
        assert.strictEqual(isTestNamedScript('file:///C:/repo/TestSuiteRunner.m'), true)
        assert.strictEqual(isTestNamedScript('file:///C:/repo/my_feature_test.m'), true)
        assert.strictEqual(isTestNamedScript('file:///C:/repo/BillingTests.m'), true)
    })
})
