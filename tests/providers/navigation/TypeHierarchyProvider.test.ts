// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { Position, SymbolKind, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import TypeHierarchyProvider from '../../../src/providers/navigation/TypeHierarchyProvider'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import type { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import PathResolver, { PathResolutionResult } from '../../../src/providers/navigation/PathResolver'
import { WorkspaceIndexState } from '../../../src/indexing/WorkspaceIndexer'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../../src/utils/CanonicalUriUtils'

type RangeTuple = [number, number, number, number]

function createSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.Never,
        indexWorkspace: true,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false,
        ...overrides
    }
}

function makeClassCodeInfo (
    name: string,
    src: string,
    options: {
        packageName?: string
        baseClasses?: Array<{ name: string, range: RangeTuple }>
    } = {}
): CodeInfo {
    const lines = src.split('\n')
    const nameIdx = lines[0].indexOf(name)
    const declRange: RangeTuple = [0, nameIdx, 0, nameIdx + name.length]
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
                declarationNameId: { name, range: declRange },
                range: [0, 0, lastLine, lines[lastLine].length],
                isPublic: true,
                baseClasses: options.baseClasses ?? [],
                propertiesBlocks: [],
                enumerationsBlocks: [],
                methodsBlocks: [],
                eventsBlocks: [],
                properties: [],
                enumerations: [],
                nestedScopes: []
            }
        }
    }
}

function makeFunctionCodeInfo (name: string, src: string): CodeInfo {
    const lines = src.split('\n')
    const nameIdx = lines[0].indexOf(name)
    const lastLine = lines.length - 1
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
                declarationNameId: { name, range: [0, nameIdx, 0, nameIdx + name.length] },
                range: [0, 0, lastLine, lines[lastLine].length],
                isPublic: true,
                isPrototype: false,
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                nestedScopes: [],
                isConstructor: false,
                isStaticMethod: false,
                inputArgs: [],
                outputArgs: [],
                argumentsBlocks: []
            }]
        }
    }
}

function createHarness (settingsOverrides: Partial<Settings> = {}) {
    const fileInfoIndex = new FileInfoIndex()
    const docs = new Map<string, TextDocument>()
    const eligibleFileKeys = new Set<string>()
    const resolveMap = new Map<string, string>()

    const documentManager = {
        get: (uri: string) => docs.get(toCanonicalFileUri(uri)),
        all: () => Array.from(docs.values())
    } as unknown as TextDocuments<TextDocument>

    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
            const targetUri = resolveMap.get(expr)
            if (targetUri != null) {
                return {
                    status: 'resolved',
                    fsPath: tryGetNormalizedFsPath(targetUri) ?? targetUri,
                    uri: targetUri,
                    canonicalKey: canonicalFileKey(targetUri)
                }
            }
            return { status: 'not_found' }
        }
    } as unknown as PathResolver

    const wsState = (): WorkspaceIndexState => ({
        state: 'complete',
        epoch: 1,
        mutationEpoch: 1,
        eligibleFileKeys,
        failedFiles: [],
        skippedFiles: []
    })

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => wsState(),
        getStatus: () => wsState(),
        getMutationEpoch: () => 1,
        getWorkspaceFolderUris: () => ['file:///repo'],
        isUriEligibleForWorkspace: () => true
    }

    const getMatlabConnectionStub = sinon.stub().resolves({} as MatlabConnection)

    const provider = new TypeHierarchyProvider({
        matlabLifecycleManager: {
            getMatlabConnection: getMatlabConnectionStub
        },
        fileInfoIndex,
        documentIndexer: {
            ensureDocumentIndexIsUpdated: async () => true,
            ensureAllOpenDocumentsIndexed: async () => {}
        },
        pathResolver,
        workspaceIndexer,
        pathSynchronizer: {
            ensurePathReady: async () => 1,
            getPathEpoch: () => 1
        }
    })

    const addClass = (
        rawUri: string,
        name: string,
        src: string,
        options: {
            packageName?: string
            baseClasses?: Array<{ name: string, range: RangeTuple }>
            open?: boolean
        } = {}
    ): string => {
        const uri = toCanonicalFileUri(rawUri)
        const codeInfo = makeClassCodeInfo(name, src, options)
        const qualified = options.packageName != null && options.packageName.length > 0
            ? `${options.packageName}.${name}`
            : name
        resolveMap.set(qualified, uri)
        eligibleFileKeys.add(canonicalFileKey(uri))
        if (options.open !== false) {
            fileInfoIndex.markDocumentOpen(uri, 1)
            const doc = TextDocument.create(uri, 'matlab', 1, src)
            docs.set(uri, doc)
        }
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, src)
        return uri
    }

    const addFile = (rawUri: string, name: string, src: string, codeInfoOverride?: CodeInfo): string => {
        const uri = toCanonicalFileUri(rawUri)
        const codeInfo = codeInfoOverride ?? makeFunctionCodeInfo(name, src)
        eligibleFileKeys.add(canonicalFileKey(uri))
        fileInfoIndex.markDocumentOpen(uri, 1)
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, src)
        const doc = TextDocument.create(uri, 'matlab', 1, src)
        docs.set(uri, doc)
        return uri
    }

    const configStub = sinon.stub(ConfigurationManager, 'getConfiguration').resolves(createSettings(settingsOverrides))

    return {
        provider,
        documentManager,
        fileInfoIndex,
        docs,
        getMatlabConnectionStub,
        addClass,
        addFile,
        restore: () => configStub.restore()
    }
}

describe('TypeHierarchyProvider', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('resolves prepareTypeHierarchy, supertypes, and subtypes across multiple/diamond inheritance, packages, Sealed, and AllowedSubclasses', async () => {
        const h = createHarness()
        const baseSrc = 'classdef Base\nend\n'
        const mixinSrc = 'classdef (AllowedSubclasses = {?pkg.Child}) Mixin\nend\n'
        const sealedSrc = 'classdef (Sealed) SealedBase\nend\n'
        const childSrc = 'classdef Child < Base & Mixin\nend\n'
        const illegalSrc = 'classdef IllegalSub < Mixin\nend\n'
        const illegalSealedSrc = 'classdef IllegalSealed < SealedBase\nend\n'
        const grandSrc = 'classdef GrandChild < pkg.Child\nend\n'
        const callerSrc = 'function use()\nobj = pkg.Child();\nend\n'

        const baseUri = h.addClass('file:///repo/Base.m', 'Base', baseSrc)
        const mixinUri = h.addClass('file:///repo/Mixin.m', 'Mixin', mixinSrc)
        const sealedUri = h.addClass('file:///repo/SealedBase.m', 'SealedBase', sealedSrc)
        const childUri = h.addClass('file:///repo/+pkg/Child.m', 'Child', childSrc, {
            packageName: 'pkg',
            baseClasses: [
                { name: 'Base', range: [0, 17, 0, 21] },
                { name: 'Mixin', range: [0, 24, 0, 29] }
            ]
        })
        h.addClass('file:///repo/IllegalSub.m', 'IllegalSub', illegalSrc, {
            baseClasses: [{ name: 'Mixin', range: [0, 22, 0, 27] }]
        })
        h.addClass('file:///repo/IllegalSealed.m', 'IllegalSealed', illegalSealedSrc, {
            baseClasses: [{ name: 'SealedBase', range: [0, 25, 0, 35] }]
        })
        const grandUri = h.addClass('file:///repo/GrandChild.m', 'GrandChild', grandSrc, {
            baseClasses: [{ name: 'pkg.Child', range: [0, 22, 0, 31] }]
        })
        const callerUri = h.addFile('file:///repo/use.m', 'use', callerSrc)

        // Prepare from class name AND `classdef` keyword AND superclass reference AND constructor call
        const fromChildName = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: childUri }, position: Position.create(0, 10) },
            h.documentManager
        )
        assert.strictEqual(fromChildName?.length, 1)
        assert.strictEqual(fromChildName[0].name, 'Child')
        assert.strictEqual(fromChildName[0].detail, 'pkg.Child')
        assert.strictEqual(fromChildName[0].kind, SymbolKind.Class)

        const fromKeyword = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: childUri }, position: Position.create(0, 2) },
            h.documentManager
        )
        assert.strictEqual(fromKeyword?.[0].uri, childUri)

        const fromSuperRef = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: childUri }, position: Position.create(0, 18) },
            h.documentManager
        )
        assert.strictEqual(fromSuperRef?.[0].uri, baseUri)

        const fromCtorCall = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: callerUri }, position: Position.create(1, 12) },
            h.documentManager
        )
        assert.strictEqual(fromCtorCall?.[0].uri, childUri)

        // Direct supertypes of pkg.Child -> Base and Mixin
        const childSupers = await h.provider.handleSupertypes({ item: fromChildName[0] }, h.documentManager)
        assert.deepStrictEqual(childSupers?.map(s => s.name), ['Base', 'Mixin'])

        // Direct subtypes of pkg.Child -> GrandChild
        const childSubs = await h.provider.handleSubtypes({ item: fromChildName[0] }, h.documentManager)
        assert.deepStrictEqual(childSubs?.map(s => s.uri), [grandUri])

        // Direct subtypes of Mixin -> ONLY pkg.Child (IllegalSub blocked by AllowedSubclasses)
        const mixinPrepared = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: mixinUri }, position: Position.create(0, 46) },
            h.documentManager
        )
        assert.strictEqual(mixinPrepared?.length, 1)
        const mixinSubs = await h.provider.handleSubtypes({ item: mixinPrepared[0] }, h.documentManager)
        assert.deepStrictEqual(mixinSubs?.map(s => s.uri), [childUri])

        // Sealed class has 0 legal subtypes
        const sealedPrepared = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: sealedUri }, position: Position.create(0, 20) },
            h.documentManager
        )
        assert.strictEqual(sealedPrepared?.length, 1)
        const sealedSubs = await h.provider.handleSubtypes({ item: sealedPrepared[0] }, h.documentManager)
        assert.deepStrictEqual(sealedSubs, [])

        // Subtypes fallback when `item.data` is stripped by client
        const strippedItem = { ...fromChildName[0], data: undefined }
        const subsWithoutData = await h.provider.handleSubtypes({ item: strippedItem }, h.documentManager)
        assert.deepStrictEqual(subsWithoutData?.map(s => s.uri), [grandUri])
        assert.strictEqual(canonicalFileKey(subsWithoutData![0].uri), canonicalFileKey(grandUri))
    })

    it('handles inheritance cycles cleanly and returns null when indexWorkspace is disabled', async () => {
        const hCycle = createHarness()
        const aUri = hCycle.addClass('file:///repo/A.m', 'A', 'classdef A < B\nend\n', {
            baseClasses: [{ name: 'B', range: [0, 13, 0, 14] }]
        })
        const bUri = hCycle.addClass('file:///repo/B.m', 'B', 'classdef B < A\nend\n', {
            baseClasses: [{ name: 'A', range: [0, 13, 0, 14] }]
        })

        const aItem = await hCycle.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: aUri }, position: Position.create(0, 9) },
            hCycle.documentManager
        )
        assert.strictEqual(aItem?.length, 1)
        const aSupers = await hCycle.provider.handleSupertypes({ item: aItem[0] }, hCycle.documentManager)
        const aSubs = await hCycle.provider.handleSubtypes({ item: aItem[0] }, hCycle.documentManager)
        assert.deepStrictEqual(aSupers?.map(x => x.uri), [bUri])
        assert.deepStrictEqual(aSubs?.map(x => x.uri), [bUri])
        hCycle.restore()

        const hDisabled = createHarness({ indexWorkspace: false })
        const cUri = hDisabled.addClass('file:///repo/C.m', 'C', 'classdef C\nend\n')
        const disabledRes = await hDisabled.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: cUri }, position: Position.create(0, 9) },
            hDisabled.documentManager
        )
        assert.strictEqual(disabledRes, null)
        // L7: must not launch MATLAB when indexWorkspace is disabled
        assert.strictEqual(hDisabled.getMatlabConnectionStub.callCount, 0)
    })

    it('enforces cursor extraction boundaries, ignores comments/strings/shadowing, and keeps multi-parent illegality symmetric (H14/M15)', async () => {
        const h = createHarness()
        const baseUri = h.addClass('file:///repo/Base.m', 'Base', 'classdef Base\nend\n')
        const sealedUri = h.addClass('file:///repo/SealedBase.m', 'SealedBase', 'classdef (Sealed) SealedBase\nend\n')
        const badMultiUri = h.addClass('file:///repo/BadMulti.m', 'BadMulti', 'classdef BadMulti < Base & SealedBase\nend\n', {
            baseClasses: [
                { name: 'Base', range: [0, 20, 0, 24] },
                { name: 'SealedBase', range: [0, 27, 0, 37] }
            ]
        })
        const callerSrc = [
            'function caller()',
            '    Base.staticMethod();',
            '    x = getObj().Base;',
            '    % Base in comment',
            '    s = "Base in string";',
            'end'
        ].join('\n')
        const callerUri = h.addFile('file:///repo/caller.m', 'caller', callerSrc)

        // H14: cursor on `Base` in `Base.staticMethod()` resolves `Base` (not `Base.staticMethod`)
        const onStaticClass = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: callerUri }, position: Position.create(1, 5) },
            h.documentManager
        )
        assert.strictEqual(onStaticClass?.[0].uri, baseUri)

        // H14: `getObj().Base`, comments, and strings must return null
        assert.strictEqual(
            await h.provider.handlePrepareTypeHierarchy({ textDocument: { uri: callerUri }, position: Position.create(2, 18) }, h.documentManager),
            null
        )
        assert.strictEqual(
            await h.provider.handlePrepareTypeHierarchy({ textDocument: { uri: callerUri }, position: Position.create(3, 7) }, h.documentManager),
            null
        )
        assert.strictEqual(
            await h.provider.handlePrepareTypeHierarchy({ textDocument: { uri: callerUri }, position: Position.create(4, 10) }, h.documentManager),
            null
        )

        // M15: BadMulti < Base & SealedBase is illegal -> BOTH supertypes(BadMulti) and subtypes(Base) exclude the edge
        const badPrepared = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: badMultiUri }, position: Position.create(0, 10) },
            h.documentManager
        )
        assert.strictEqual(badPrepared?.length, 1)
        assert.deepStrictEqual(await h.provider.handleSupertypes({ item: badPrepared[0] }, h.documentManager), [])
        const basePrepared = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: baseUri }, position: Position.create(0, 10) },
            h.documentManager
        )
        assert.deepStrictEqual(await h.provider.handleSubtypes({ item: basePrepared![0] }, h.documentManager), [])
        assert.ok(sealedUri.length > 0)
    })

    it('enforces same-file constructor check (H15), restricts arguments-block exemption to type positions (M12), and lets R2019b+ exact imports outrank local helpers (L8)', async () => {
        const h = createHarness()
        const targetUri = h.addClass('file:///repo/+pkg/Target.m', 'Target', 'classdef Target\nend\n', { packageName: 'pkg' })
        const bareUri = h.addClass('file:///repo/Base.m', 'Base', 'classdef Base\nend\n')

        // H15: @FolderCls/otherMethod.m at same line/col as @FolderCls/FolderCls.m constructor must NOT match constructor
        const folderClsSrc = [
            'classdef FolderCls',
            '    methods',
            '        function obj = FolderCls()',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const folderClsCodeInfo = makeClassCodeInfo('FolderCls', folderClsSrc)
        folderClsCodeInfo.globalScope.classScope!.nestedScopes.push({
            declarationNameId: { name: 'FolderCls', range: [2, 23, 2, 32] },
            range: [2, 8, 3, 11],
            isPublic: true,
            isPrototype: false,
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            nestedScopes: [],
            isConstructor: true,
            isStaticMethod: false,
            inputArgs: [],
            outputArgs: ['obj'],
            argumentsBlocks: []
        })
        const folderClsUri = toCanonicalFileUri('file:///repo/@FolderCls/FolderCls.m')
        h.fileInfoIndex.markDocumentOpen(folderClsUri, 1)
        h.docs.set(folderClsUri, TextDocument.create(folderClsUri, 'matlab', 1, folderClsSrc))
        h.fileInfoIndex.parseAndStoreCodeInfo(folderClsUri, folderClsCodeInfo, folderClsSrc)

        const otherMethodSrc = [
            'function otherMethod(obj)',
            '    % padding',
            '    x = 1234567890;    notAClass = 1;',
            'end'
        ].join('\n')
        const otherMethodUri = h.addFile('file:///repo/@FolderCls/otherMethod.m', 'otherMethod', otherMethodSrc)
        const folderEntry = h.fileInfoIndex.getEntry(folderClsUri)!
        const otherEntry = h.fileInfoIndex.getEntry(otherMethodUri)!
        otherEntry.codeInfo!.associatedClassInfo = folderEntry.codeInfo!.globalScopeInfo.classScope
        // Cursor at (2, 24) matches FolderCls constructor range in FolderCls.m, NOT in otherMethod.m!
        assert.strictEqual(
            await h.provider.handlePrepareTypeHierarchy({ textDocument: { uri: otherMethodUri }, position: Position.create(2, 24) }, h.documentManager),
            null
        )

        // M12: parameter named `Base` in `arguments` block must NOT falsely resolve to class `Base`,
        // while type position `x (1,1) Base` MUST resolve to class `Base`.
        const argsSrc = [
            'function demo(Base, x)',
            '    arguments',
            '        Base (1,1) double',
            '        x (1,1) Base',
            '    end',
            'end'
        ].join('\n')
        const argsCi = makeFunctionCodeInfo('demo', argsSrc)
        argsCi.globalScope.functionScopes[0].inputArgs = ['Base', 'x']
        argsCi.globalScope.functionScopes[0].argumentsBlocks = [{ range: [1, 4, 4, 7] }]
        const argsUri = h.addFile('file:///repo/demo.m', 'demo', argsSrc, argsCi)

        // Parameter name `Base` at line 2 col 9 -> null (shadowed by parameter, not a type position)
        assert.strictEqual(
            await h.provider.handlePrepareTypeHierarchy({ textDocument: { uri: argsUri }, position: Position.create(2, 9) }, h.documentManager),
            null
        )
        // Type annotation `Base` at line 3 col 17 -> resolves to Base.m
        const onType = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: argsUri }, position: Position.create(3, 17) },
            h.documentManager
        )
        assert.strictEqual(onType?.[0].uri, bareUri)

        // L8: R2019b+ exact import `import pkg.Target` outranks file-local `function Target()`
        const impSrc = [
            'function caller()',
            '    import pkg.Target',
            '    t = Target();',
            'end',
            'function Target()',
            'end'
        ].join('\n')
        const impCi = makeFunctionCodeInfo('caller', impSrc)
        impCi.globalScope.functionScopes[0].range = [0, 0, 3, 3]
        impCi.globalScope.functionScopes[0].functionOrUnboundReferences = [
            { name: 'import', range: [1, 4, 1, 10], components: [{ name: 'import', range: [1, 4, 1, 10] }] }
        ]
        impCi.globalScope.functionScopes.push({
            declarationNameId: { name: 'Target', range: [4, 9, 4, 15] },
            range: [4, 0, 5, 3],
            isPublic: false,
            isPrototype: false,
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            nestedScopes: [],
            isConstructor: false,
            isStaticMethod: false,
            inputArgs: [],
            outputArgs: [],
            argumentsBlocks: []
        })
        const impUri = h.addFile('file:///repo/callerImp.m', 'caller', impSrc, impCi)
        const fromImp = await h.provider.handlePrepareTypeHierarchy(
            { textDocument: { uri: impUri }, position: Position.create(2, 9) },
            h.documentManager
        )
        assert.strictEqual(fromImp?.[0].uri, targetUri)

        // H15: runWithConsistentHierarchy retries when an open eligible document's indexedOpenVersion lags doc.version
        const baseDoc = h.docs.get(bareUri)!
        h.docs.set(bareUri, TextDocument.create(bareUri, 'matlab', 2, baseDoc.getText()))
        // Keep fileInfoIndex at indexedOpenVersion=1 on attempt 1; after both attempts fail mismatch, returns null cleanly
        // (and when updated to version 2 on attempt 2, succeeds!).
        let ensureCalls = 0
        const ensureStub = sinon.stub(
            (h.provider as unknown as { deps: { documentIndexer: { ensureAllOpenDocumentsIndexed: () => Promise<void> } } }).deps.documentIndexer,
            'ensureAllOpenDocumentsIndexed'
        ).callsFake(async () => {
            ensureCalls += 1
            if (ensureCalls === 2) {
                h.fileInfoIndex.markDocumentOpen(bareUri, 2)
                h.fileInfoIndex.parseAndStoreCodeInfo(bareUri, makeClassCodeInfo('Base', baseDoc.getText()), baseDoc.getText())
            }
        })
        try {
            const retried = await h.provider.handlePrepareTypeHierarchy(
                { textDocument: { uri: bareUri }, position: Position.create(0, 10) },
                h.documentManager
            )
            assert.strictEqual(ensureCalls, 2, 'Expected runWithConsistentHierarchy to retry on stale indexedOpenVersion')
            assert.strictEqual(retried?.[0].uri, bareUri)
        } finally {
            ensureStub.restore()
        }
    })
})
