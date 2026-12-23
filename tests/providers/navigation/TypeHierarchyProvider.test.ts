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
})
