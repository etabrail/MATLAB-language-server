// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import {
    buildClassHierarchyIndex,
    evaluateMethodOverrideLegality,
    ExternalClassMetadataProvider,
    ExternalClassMetadataResult,
    externalClassNodeKey,
    MvmExternalClassMetadataProvider
} from '../../src/indexing/ClassHierarchyIndex'
import { WorkspaceAnalysisSnapshot } from '../../src/indexing/WorkspaceAnalysisSnapshot'
import PathResolver, { ResolvePathResult } from '../../src/providers/navigation/PathResolver'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import MVM from '../../src/mvm/impl/MVM'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

type RangeTuple = [number, number, number, number]

function makeClassCodeInfo (
    name: string,
    src: string,
    options: {
        packageName?: string
        baseClasses?: Array<{ name: string, range: RangeTuple }>
        methodsBlocks?: RangeTuple[]
        propertiesBlocks?: RangeTuple[]
        eventsBlocks?: RangeTuple[]
        properties?: Array<{ name: string, range: RangeTuple, isPublic?: boolean }>
        methods?: Array<{
            name: string
            declRange: RangeTuple
            range: RangeTuple
            isPrototype?: boolean
            isConstructor?: boolean
            isStatic?: boolean
            isPublic?: boolean
        }>
        classDefFolder?: string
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
        classDefFolder: options.classDefFolder,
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
                propertiesBlocks: (options.propertiesBlocks ?? []).map(r => ({ name: 'properties', range: r })),
                enumerationsBlocks: [],
                methodsBlocks: (options.methodsBlocks ?? []).map(r => ({ name: 'methods', range: r })),
                eventsBlocks: (options.eventsBlocks ?? []).map(r => ({ name: 'events', range: r })),
                properties: (options.properties ?? []).map(p => ({
                    name: p.name,
                    range: p.range,
                    isPublic: p.isPublic ?? true
                })),
                enumerations: [],
                nestedScopes: (options.methods ?? []).map(m => ({
                    declarationNameId: { name: m.name, range: m.declRange },
                    range: m.range,
                    isPublic: m.isPublic ?? true,
                    isPrototype: m.isPrototype ?? false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    isConstructor: m.isConstructor ?? false,
                    isStaticMethod: m.isStatic ?? false,
                    inputArgs: [],
                    outputArgs: [],
                    argumentsBlocks: []
                }))
            }
        }
    }
}

function makeSnapshot (pathEpoch = 1): WorkspaceAnalysisSnapshot {
    return {
        workspaceEpoch: 1,
        mutationEpoch: 1,
        contentRevision: 1,
        pathEpoch,
        resolverCacheEpoch: 1,
        openDocumentVersions: new Map(),
        openDocumentGenerations: new Map(),
        scannedClosedFileGenerations: new Map(),
        scannedFileKeys: new Set()
    }
}

function createFakePathResolver (mapping: Record<string, string>): PathResolver {
    return {
        getCacheEpoch: () => 1,
        resolvePathDetailed: async (name: string): Promise<ResolvePathResult> => {
            const uri = mapping[name]
            if (uri != null) {
                const canonical = toCanonicalFileUri(uri)
                return { status: 'resolved', uri: canonical, canonicalKey: canonicalFileKey(canonical) }
            }
            return { status: 'not_found' }
        }
    } as unknown as PathResolver
}

function createEmptyDocs (): TextDocuments<TextDocument> {
    return {
        get: () => undefined,
        all: () => []
    } as unknown as TextDocuments<TextDocument>
}

describe('ClassHierarchyIndex (Wave 4)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('resolves direct, transitive, and diamond subclasses without false cycles and records diamond ancestors', async () => {
        const index = new FileInfoIndex()
        const uris = {
            Base: 'file:///C:/repo/Base.m',
            Left: 'file:///C:/repo/Left.m',
            Right: 'file:///C:/repo/Right.m',
            Diamond: 'file:///C:/repo/Diamond.m'
        }
        const srcs = {
            Base: 'classdef Base\nend',
            Left: 'classdef Left < Base\nend',
            Right: 'classdef Right < Base\nend',
            Diamond: 'classdef Diamond < Left & Right\nend'
        }
        index.parseAndStoreCodeInfo(uris.Base, makeClassCodeInfo('Base', srcs.Base), srcs.Base)
        index.parseAndStoreCodeInfo(
            uris.Left,
            makeClassCodeInfo('Left', srcs.Left, { baseClasses: [{ name: 'Base', range: [0, 16, 0, 20] }] }),
            srcs.Left
        )
        index.parseAndStoreCodeInfo(
            uris.Right,
            makeClassCodeInfo('Right', srcs.Right, { baseClasses: [{ name: 'Base', range: [0, 17, 0, 21] }] }),
            srcs.Right
        )
        index.parseAndStoreCodeInfo(
            uris.Diamond,
            makeClassCodeInfo('Diamond', srcs.Diamond, {
                baseClasses: [
                    { name: 'Left', range: [0, 19, 0, 23] },
                    { name: 'Right', range: [0, 26, 0, 31] }
                ]
            }),
            srcs.Diamond
        )

        const resolver = createFakePathResolver(uris)
        const keys = new Set(Object.values(uris).map(u => canonicalFileKey(u)))
        const hierarchy = await buildClassHierarchyIndex(
            { fileInfoIndex: index, documentManager: createEmptyDocs(), pathResolver: resolver },
            makeSnapshot(),
            keys
        )

        const subRes = hierarchy.getTransitiveSubclasses(canonicalFileKey(uris.Base))
        assert.deepStrictEqual(subRes.subclasses.map(s => s.qualifiedName).sort(), ['Diamond', 'Left', 'Right'])
        assert.deepStrictEqual(subRes.cycles, [])
        assert.strictEqual(subRes.hasUnknownEdgeLegality, false)
        assert.deepStrictEqual(hierarchy.getUnresolvedSuperclasses(), [])

        // Diamond must inherit ancestor sets from BOTH branches (`Left` and `Right`)
        const diamondAncestors = subRes.ancestorsBelowRootBySubclass.get(canonicalFileKey(uris.Diamond))
        assert.ok(diamondAncestors != null)
        assert.deepStrictEqual(Array.from(diamondAncestors).sort(), ['Diamond', 'Left', 'Right'])

        // Verify Access = {?Right} override legality succeeds on Diamond even when Left was walked first
        assert.strictEqual(
            evaluateMethodOverrideLegality(
                {
                    accessLevel: { kind: 'access_list', allowedClasses: ['Right'] },
                    isSealed: false,
                    isStrictlyPrivateAccess: false
                },
                diamondAncestors
            ),
            'legal'
        )
        assert.strictEqual(
            evaluateMethodOverrideLegality(
                {
                    accessLevel: { kind: 'access_list', allowedClasses: ['UnrelatedFriend'] },
                    isSealed: false,
                    isStrictlyPrivateAccess: false
                },
                diamondAncestors
            ),
            'illegal'
        )
    })

    it('detects reachable cycles without infinite loops and preserves partial diagnostics', async () => {
        const index = new FileInfoIndex()
        const uriA = 'file:///C:/repo/CycleA.m'
        const uriB = 'file:///C:/repo/CycleB.m'
        const srcA = 'classdef CycleA < CycleB\nend'
        const srcB = 'classdef CycleB < CycleA\nend'

        index.parseAndStoreCodeInfo(
            uriA,
            makeClassCodeInfo('CycleA', srcA, { baseClasses: [{ name: 'CycleB', range: [0, 18, 0, 24] }] }),
            srcA
        )
        index.parseAndStoreCodeInfo(
            uriB,
            makeClassCodeInfo('CycleB', srcB, { baseClasses: [{ name: 'CycleA', range: [0, 18, 0, 24] }] }),
            srcB
        )

        const resolver = createFakePathResolver({ CycleA: uriA, CycleB: uriB })
        const hierarchy = await buildClassHierarchyIndex(
            { fileInfoIndex: index, documentManager: createEmptyDocs(), pathResolver: resolver },
            makeSnapshot(),
            new Set([canonicalFileKey(uriA), canonicalFileKey(uriB)])
        )

        const res = hierarchy.getTransitiveSubclasses(canonicalFileKey(uriA))
        assert.deepStrictEqual(res.subclasses.map(s => s.qualifiedName), ['CycleB'])
        assert.strictEqual(res.cycles.length, 1)
        assert.deepStrictEqual(res.cycles[0].classes, ['CycleA', 'CycleB', 'CycleA'])
    })

    it('enforces Sealed, AllowedSubclasses = {}, AllowedSubclasses = {?AllowedSub}, and no implicit same-package fallback', async () => {
        const index = new FileInfoIndex()
        const baseUri = 'file:///C:/repo/+pkg/RestrictedBase.m'
        const allowedUri = 'file:///C:/repo/+pkg/AllowedSub.m'
        const grandUri = 'file:///C:/repo/+pkg/GrandSub.m'
        const forbiddenUri = 'file:///C:/repo/+pkg/ForbiddenSub.m'
        const unqualUri = 'file:///C:/repo/+pkg/UnqualifiedSub.m'
        const emptyAllowedUri = 'file:///C:/repo/+pkg/EmptyAllowed.m'
        const illegalChildUri = 'file:///C:/repo/+pkg/IllegalChild.m'

        const baseSrc = 'classdef (AllowedSubclasses = ?pkg.AllowedSub) RestrictedBase\nend'
        const allowedSrc = 'classdef AllowedSub < pkg.RestrictedBase\nend'
        const grandSrc = 'classdef GrandSub < pkg.AllowedSub\nend'
        const forbiddenSrc = 'classdef ForbiddenSub < pkg.RestrictedBase\nend'
        const unqualSrc = 'classdef UnqualifiedSub < RestrictedBase\nend'
        const emptyAllowedSrc = 'classdef (AllowedSubclasses = {}) EmptyAllowed\nend'
        const illegalChildSrc = 'classdef IllegalChild < pkg.EmptyAllowed\nend'

        index.parseAndStoreCodeInfo(baseUri, makeClassCodeInfo('RestrictedBase', baseSrc, { packageName: 'pkg' }), baseSrc)
        index.parseAndStoreCodeInfo(
            allowedUri,
            makeClassCodeInfo('AllowedSub', allowedSrc, {
                packageName: 'pkg',
                baseClasses: [{ name: 'pkg.RestrictedBase', range: [0, 22, 0, 40] }]
            }),
            allowedSrc
        )
        index.parseAndStoreCodeInfo(
            grandUri,
            makeClassCodeInfo('GrandSub', grandSrc, {
                packageName: 'pkg',
                baseClasses: [{ name: 'pkg.AllowedSub', range: [0, 20, 0, 34] }]
            }),
            grandSrc
        )
        index.parseAndStoreCodeInfo(
            forbiddenUri,
            makeClassCodeInfo('ForbiddenSub', forbiddenSrc, {
                packageName: 'pkg',
                baseClasses: [{ name: 'pkg.RestrictedBase', range: [0, 24, 0, 42] }]
            }),
            forbiddenSrc
        )
        index.parseAndStoreCodeInfo(
            unqualUri,
            makeClassCodeInfo('UnqualifiedSub', unqualSrc, {
                packageName: 'pkg',
                baseClasses: [{ name: 'RestrictedBase', range: [0, 26, 0, 40] }]
            }),
            unqualSrc
        )
        index.parseAndStoreCodeInfo(emptyAllowedUri, makeClassCodeInfo('EmptyAllowed', emptyAllowedSrc, { packageName: 'pkg' }), emptyAllowedSrc)
        index.parseAndStoreCodeInfo(
            illegalChildUri,
            makeClassCodeInfo('IllegalChild', illegalChildSrc, {
                packageName: 'pkg',
                baseClasses: [{ name: 'pkg.EmptyAllowed', range: [0, 24, 0, 40] }]
            }),
            illegalChildSrc
        )

        // Only qualified `pkg.*` names resolve via PathResolver (no implicit same-package lookup for bare `RestrictedBase`)
        const resolver = createFakePathResolver({
            'pkg.RestrictedBase': baseUri,
            'pkg.AllowedSub': allowedUri,
            'pkg.EmptyAllowed': emptyAllowedUri
        })
        const allKeys = new Set([
            baseUri, allowedUri, grandUri, forbiddenUri, unqualUri, emptyAllowedUri, illegalChildUri
        ].map(u => canonicalFileKey(u)))

        const hierarchy = await buildClassHierarchyIndex(
            { fileInfoIndex: index, documentManager: createEmptyDocs(), pathResolver: resolver },
            makeSnapshot(),
            allKeys
        )

        const subRes = hierarchy.getTransitiveSubclasses(canonicalFileKey(baseUri))
        assert.deepStrictEqual(
            subRes.subclasses.map(s => s.qualifiedName).sort(),
            ['pkg.AllowedSub', 'pkg.GrandSub']
        )

        // `UnqualifiedSub < RestrictedBase` did NOT implicitly match `pkg.RestrictedBase`
        assert.ok(
            hierarchy.getUnresolvedSuperclasses().some(u =>
                u.subclassName === 'pkg.UnqualifiedSub' && u.superclassName === 'RestrictedBase'
            )
        )

        // `AllowedSubclasses = {}` is effectively Sealed -> 0 subclasses
        const emptyRes = hierarchy.getTransitiveSubclasses(canonicalFileKey(emptyAllowedUri))
        assert.deepStrictEqual(emptyRes.subclasses, [])
    })

    it('links external intermediary metadata (CustomTestBase < matlab.unittest.TestCase) and answers hasTransitiveAncestorByName', async () => {
        const index = new FileInfoIndex()
        const testUri = 'file:///C:/repo/tMyFeature.m'
        const testSrc = 'classdef tMyFeature < CustomTestBase\nend'
        index.parseAndStoreCodeInfo(
            testUri,
            makeClassCodeInfo('tMyFeature', testSrc, {
                baseClasses: [{ name: 'CustomTestBase', range: [0, 22, 0, 36] }]
            }),
            testSrc
        )

        const extProvider: ExternalClassMetadataProvider = {
            getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                if (className === 'CustomTestBase') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'CustomTestBase',
                            isAbstract: true,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: ['matlab.unittest.TestCase'],
                            transitiveSuperclasses: ['matlab.unittest.TestCase', 'handle'],
                            abstractMethods: ['runCheck'],
                            abstractProperties: [],
                            methods: [],
                            properties: []
                        }
                    }
                }
                return { status: 'not_found', className }
            }
        }

        const hierarchy = await buildClassHierarchyIndex(
            {
                fileInfoIndex: index,
                documentManager: createEmptyDocs(),
                pathResolver: createFakePathResolver({}),
                externalMetadataProvider: extProvider
            },
            makeSnapshot(),
            new Set([canonicalFileKey(testUri)])
        )

        assert.strictEqual(hierarchy.hasTransitiveAncestorByName(canonicalFileKey(testUri), 'CustomTestBase'), true)
        assert.strictEqual(hierarchy.hasTransitiveAncestorByName(canonicalFileKey(testUri), 'matlab.unittest.TestCase'), true)
        assert.strictEqual(hierarchy.hasTransitiveAncestorByName(canonicalFileKey(testUri), 'handle'), true)
        assert.strictEqual(hierarchy.hasTransitiveAncestorByName(canonicalFileKey(testUri), 'OtherBase'), false)

        const subsOfTestCase = hierarchy.getTransitiveSubclasses(externalClassNodeKey('matlab.unittest.TestCase'))
        assert.deepStrictEqual(subsOfTestCase.subclasses.map(s => s.qualifiedName), ['tMyFeature'])
    })

    it('caches MvmExternalClassMetadataProvider per pathEpoch + resolverEpoch and never caches transient errors', async () => {
        let resolverEpoch = 1
        let pathEpoch = 1
        const fakePathResolver = { getCacheEpoch: () => resolverEpoch } as unknown as PathResolver
        const fakeSync = {
            getPathEpoch: () => pathEpoch,
            runSerializedPathOp: async <T>(op: () => Promise<T>): Promise<T> => await op()
        } as unknown as PathSynchronizer

        let callCount = 0
        const fakeMvm = {
            isReady: () => true,
            feval: async () => {
                callCount++
                if (callCount === 1) {
                    return { error: { msg: 'transient error' } }
                }
                return {
                    result: [{
                        mwtype: 'struct',
                        mwsize: [1, 1],
                        mwdata: {
                            status: [{ mwtype: 'char', mwsize: [1, 2], mwdata: ['ok'] }],
                            name: [{ mwtype: 'char', mwsize: [1, 6], mwdata: ['handle'] }],
                            isAbstract: [true],
                            isSealed: [false],
                            restrictsSubclassing: [false],
                            directSuperclasses: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }],
                            transitiveSuperclasses: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }],
                            abstractMethods: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }],
                            abstractProperties: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }],
                            methods: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }],
                            properties: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }]
                        }
                    }]
                }
            }
        } as unknown as MVM

        const provider = new MvmExternalClassMetadataProvider(fakeMvm, fakeSync, fakePathResolver)

        // First call returns error -> must NOT be cached
        const r1 = await provider.getMetadata('handle', 1)
        assert.strictEqual(r1.status, 'error')
        assert.strictEqual(callCount, 1)

        // Second call retries and caches 'ok'
        const r2 = await provider.getMetadata('handle', 1)
        assert.strictEqual(r2.status, 'ok')
        assert.strictEqual(callCount, 2)

        // Third call hits cache
        const r3 = await provider.getMetadata('handle', 1)
        assert.strictEqual(r3.status, 'ok')
        assert.strictEqual(callCount, 2)

        // Advancing resolverEpoch or pathEpoch invalidates cache
        resolverEpoch = 2
        const r4 = await provider.getMetadata('handle', 1)
        assert.strictEqual(r4.status, 'ok')
        assert.strictEqual(callCount, 3)

        pathEpoch = 2
        const r5 = await provider.getMetadata('handle', 2)
        assert.strictEqual(r5.status, 'ok')
        assert.strictEqual(callCount, 4)
    })

    it('connects mixed workspace <- external <- workspace inheritance, enforces multi-parent legality, detects sealed self-cycles, rejects malformed MVM payloads, and scopes dependent unresolved superclasses (Review #1, #4, #7, #8, #10, #15)', async () => {
        const index = new FileInfoIndex()
        const baseUri = 'file:///C:/repo/Base.m'
        const subViaExtUri = 'file:///C:/repo/SubViaExt.m'
        const sealedOtherUri = 'file:///C:/repo/SealedOther.m'
        const unknownOtherUri = 'file:///C:/repo/UnknownOther.m'
        const badMultiUri = 'file:///C:/repo/BadMulti.m'
        const unknownMultiUri = 'file:///C:/repo/UnknownMulti.m'
        const sealedSelfUri = 'file:///C:/repo/SealedSelf.m'
        const privFolderUri = 'file:///C:/repo/private/@Hidden/Hidden.m'
        const unrelatedMissingUri = 'file:///C:/repo/Unrelated.m'

        const srcs = {
            Base: 'classdef Base\nend',
            SubViaExt: 'classdef SubViaExt < ExtMid\nend',
            SealedOther: 'classdef (Sealed) SealedOther\nend',
            UnknownOther: 'classdef (Sealed = dynFlag()) UnknownOther\nend',
            BadMulti: 'classdef BadMulti < Base & SealedOther\nend',
            UnknownMulti: 'classdef UnknownMulti < Base & UnknownOther\nend',
            SealedSelf: 'classdef (Sealed) SealedSelf < SealedSelf\nend',
            Hidden: 'classdef Hidden\nend',
            Unrelated: 'classdef Unrelated < MissingToolboxClass\nend'
        }

        index.parseAndStoreCodeInfo(baseUri, makeClassCodeInfo('Base', srcs.Base), srcs.Base)
        index.parseAndStoreCodeInfo(
            subViaExtUri,
            makeClassCodeInfo('SubViaExt', srcs.SubViaExt, { baseClasses: [{ name: 'ExtMid', range: [0, 21, 0, 27] }] }),
            srcs.SubViaExt
        )
        index.parseAndStoreCodeInfo(sealedOtherUri, makeClassCodeInfo('SealedOther', srcs.SealedOther), srcs.SealedOther)
        index.parseAndStoreCodeInfo(unknownOtherUri, makeClassCodeInfo('UnknownOther', srcs.UnknownOther), srcs.UnknownOther)
        index.parseAndStoreCodeInfo(
            badMultiUri,
            makeClassCodeInfo('BadMulti', srcs.BadMulti, {
                baseClasses: [
                    { name: 'Base', range: [0, 20, 0, 24] },
                    { name: 'SealedOther', range: [0, 27, 0, 38] }
                ]
            }),
            srcs.BadMulti
        )
        index.parseAndStoreCodeInfo(
            unknownMultiUri,
            makeClassCodeInfo('UnknownMulti', srcs.UnknownMulti, {
                baseClasses: [
                    { name: 'Base', range: [0, 24, 0, 28] },
                    { name: 'UnknownOther', range: [0, 31, 0, 43] }
                ]
            }),
            srcs.UnknownMulti
        )
        index.parseAndStoreCodeInfo(
            sealedSelfUri,
            makeClassCodeInfo('SealedSelf', srcs.SealedSelf, { baseClasses: [{ name: 'SealedSelf', range: [0, 31, 0, 41] }] }),
            srcs.SealedSelf
        )
        index.parseAndStoreCodeInfo(
            privFolderUri,
            makeClassCodeInfo('Hidden', srcs.Hidden, { classDefFolder: 'C:/repo/private/@Hidden' }),
            srcs.Hidden
        )
        index.parseAndStoreCodeInfo(
            unrelatedMissingUri,
            makeClassCodeInfo('Unrelated', srcs.Unrelated, { baseClasses: [{ name: 'MissingToolboxClass', range: [0, 21, 0, 40] }] }),
            srcs.Unrelated
        )

        const extProvider: ExternalClassMetadataProvider = {
            getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                if (className === 'ExtMid') {
                    return {
                        status: 'ok',
                        metadata: {
                            name: 'ExtMid',
                            isAbstract: false,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: ['Base'],
                            transitiveSuperclasses: ['Base'],
                            abstractMethods: [],
                            abstractProperties: [],
                            methods: [],
                            properties: []
                        }
                    }
                }
                return { status: 'not_found', className }
            }
        }

        const resolver = createFakePathResolver({
            Base: baseUri,
            SealedOther: sealedOtherUri,
            UnknownOther: unknownOtherUri,
            SealedSelf: sealedSelfUri
        })
        const allKeys = new Set([
            baseUri, subViaExtUri, sealedOtherUri, unknownOtherUri,
            badMultiUri, unknownMultiUri, sealedSelfUri, privFolderUri, unrelatedMissingUri
        ].map(u => canonicalFileKey(u)))

        const hierarchy = await buildClassHierarchyIndex(
            {
                fileInfoIndex: index,
                documentManager: createEmptyDocs(),
                pathResolver: resolver,
                externalMetadataProvider: extProvider
            },
            makeSnapshot(),
            allKeys
        )

        // #1 + #4: SubViaExt connected through external ExtMid back to workspace Base;
        // BadMulti excluded because SealedOther is Sealed; UnknownMulti triggers hasUnknownEdgeLegality
        const baseSubs = hierarchy.getTransitiveSubclasses(canonicalFileKey(baseUri))
        assert.deepStrictEqual(baseSubs.subclasses.map(s => s.qualifiedName).sort(), ['SubViaExt', 'UnknownMulti'])
        assert.strictEqual(baseSubs.hasUnknownEdgeLegality, true)

        // #7: Sealed self-cycle STILL reports cycle
        const selfCycleRes = hierarchy.getTransitiveSubclasses(canonicalFileKey(sealedSelfUri))
        assert.deepStrictEqual(selfCycleRes.subclasses, [])
        assert.strictEqual(selfCycleRes.cycles.length, 1)
        assert.deepStrictEqual(selfCycleRes.cycles[0].classes, ['SealedSelf', 'SealedSelf'])

        // #10: private/@Hidden/Hidden.m recognized as private folder
        assert.strictEqual(hierarchy.getWorkspaceClass(canonicalFileKey(privFolderUri))?.isInPrivateFolder, true)

        // #15: Unrelated not_found superclass is NOT dependent on Base, whereas it IS dependent on Unrelated
        const depForBase = hierarchy.getDependentUnresolvedSuperclasses(
            canonicalFileKey(baseUri),
            new Set(baseSubs.subclasses.map(s => s.canonicalKey))
        )
        assert.deepStrictEqual(depForBase, [])
        const depForUnrelated = hierarchy.getDependentUnresolvedSuperclasses(
            canonicalFileKey(unrelatedMissingUri),
            new Set()
        )
        assert.strictEqual(depForUnrelated.length, 1)
        assert.strictEqual(depForUnrelated[0].superclassName, 'MissingToolboxClass')

        // #8: Malformed MVM status='ok' payload returns error and is NEVER cached
        let badCalls = 0
        const malformedMvm = {
            isReady: () => true,
            feval: async () => {
                badCalls++
                return {
                    result: [{
                        status: 'ok',
                        name: 'BrokenMeta'
                        // missing isAbstract, isSealed, restrictsSubclassing, arrays
                    }]
                }
            }
        } as unknown as MVM
        const mvmProv = new MvmExternalClassMetadataProvider(malformedMvm)
        const m1 = await mvmProv.getMetadata('BrokenMeta', 1)
        const m2 = await mvmProv.getMetadata('BrokenMeta', 1)
        assert.strictEqual(m1.status, 'error')
        assert.strictEqual(m2.status, 'error')
        assert.strictEqual(badCalls, 2)
    })

    it('reconstructs multi-level external chains, honors Access={?DefiningClass}, and detects raw cycles behind illegal edges (Review R2 #1, #4, #7)', async () => {
        const index = new FileInfoIndex()
        const baseUri = 'file:///C:/repo/ChainBase.m'
        const restrictedUri = 'file:///C:/repo/ChainRestricted.m'
        const subOkUri = 'file:///C:/repo/ChainSubOk.m'
        const subBlockedUri = 'file:///C:/repo/ChainSubBlocked.m'
        const illCycAUri = 'file:///C:/repo/IllCycA.m'
        const illCycBUri = 'file:///C:/repo/IllCycB.m'

        const srcs = {
            ChainBase: 'classdef ChainBase\nend',
            ChainRestricted: 'classdef (AllowedSubclasses = {?OnlyAllowed}) ChainRestricted\nend',
            ChainSubOk: 'classdef ChainSubOk < ExtB\nend',
            ChainSubBlocked: 'classdef ChainSubBlocked < ExtLeafBlocked\nend',
            IllCycA: 'classdef (AllowedSubclasses = {?OnlyX}) IllCycA < IllCycB\nend',
            IllCycB: 'classdef IllCycB < IllCycA\nend'
        }

        index.parseAndStoreCodeInfo(baseUri, makeClassCodeInfo('ChainBase', srcs.ChainBase), srcs.ChainBase)
        index.parseAndStoreCodeInfo(restrictedUri, makeClassCodeInfo('ChainRestricted', srcs.ChainRestricted), srcs.ChainRestricted)
        index.parseAndStoreCodeInfo(
            subOkUri,
            makeClassCodeInfo('ChainSubOk', srcs.ChainSubOk, { baseClasses: [{ name: 'ExtB', range: [0, 22, 0, 26] }] }),
            srcs.ChainSubOk
        )
        index.parseAndStoreCodeInfo(
            subBlockedUri,
            makeClassCodeInfo('ChainSubBlocked', srcs.ChainSubBlocked, { baseClasses: [{ name: 'ExtLeafBlocked', range: [0, 27, 0, 41] }] }),
            srcs.ChainSubBlocked
        )
        index.parseAndStoreCodeInfo(
            illCycAUri,
            makeClassCodeInfo('IllCycA', srcs.IllCycA, { baseClasses: [{ name: 'IllCycB', range: [0, 50, 0, 57] }] }),
            srcs.IllCycA
        )
        index.parseAndStoreCodeInfo(
            illCycBUri,
            makeClassCodeInfo('IllCycB', srcs.IllCycB, { baseClasses: [{ name: 'IllCycA', range: [0, 19, 0, 26] }] }),
            srcs.IllCycB
        )

        const extMetaMap: Record<string, ExternalClassMetadataResult> = {
            ExtB: {
                status: 'ok',
                metadata: {
                    name: 'ExtB',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['ExtA'],
                    transitiveSuperclasses: ['ExtA', 'ChainBase'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            },
            ExtA: {
                status: 'ok',
                metadata: {
                    name: 'ExtA',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['ChainBase'],
                    transitiveSuperclasses: ['ChainBase'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            },
            ExtLeafBlocked: {
                status: 'ok',
                metadata: {
                    name: 'ExtLeafBlocked',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['ExtMidBlocked'],
                    transitiveSuperclasses: ['ExtMidBlocked', 'ChainRestricted'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            },
            ExtMidBlocked: {
                status: 'ok',
                metadata: {
                    name: 'ExtMidBlocked',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: ['ChainRestricted'],
                    transitiveSuperclasses: ['ChainRestricted'],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            }
        }

        const extProvider: ExternalClassMetadataProvider = {
            getMetadata: async (className: string) => extMetaMap[className] ?? { status: 'not_found', className }
        }

        const hierarchy = await buildClassHierarchyIndex(
            {
                fileInfoIndex: index,
                documentManager: createEmptyDocs(),
                pathResolver: createFakePathResolver({
                    ChainBase: baseUri,
                    ChainRestricted: restrictedUri,
                    IllCycA: illCycAUri,
                    IllCycB: illCycBUri
                }),
                externalMetadataProvider: extProvider
            },
            makeSnapshot(),
            new Set([baseUri, restrictedUri, subOkUri, subBlockedUri, illCycAUri, illCycBUri].map(u => canonicalFileKey(u)))
        )

        // R2 #1a: Multi-level chain preserves ExtA in ChainSubOk's ancestor set below ChainBase
        const okSubs = hierarchy.getTransitiveSubclasses(canonicalFileKey(baseUri))
        assert.deepStrictEqual(okSubs.subclasses.map(s => s.qualifiedName), ['ChainSubOk'])
        const okAncestors = okSubs.ancestorsBelowRootBySubclass.get(canonicalFileKey(subOkUri))
        assert.ok(okAncestors != null && okAncestors.has('ExtA') && okAncestors.has('ExtB'))

        // R2 #1b: AllowedSubclasses on ChainRestricted blocks ExtMidBlocked -> ExtLeafBlocked -> ChainSubBlocked
        const blockedSubs = hierarchy.getTransitiveSubclasses(canonicalFileKey(restrictedUri))
        assert.deepStrictEqual(blockedSubs.subclasses, [])

        // R2 #4: Access = {?DefiningClass} grants access to all subclasses
        assert.strictEqual(
            evaluateMethodOverrideLegality(
                { accessLevel: { kind: 'access_list', allowedClasses: ['ChainBase'] }, isSealed: false, isStrictlyPrivateAccess: false },
                new Set(['SubOnly']),
                'ChainBase'
            ),
            'legal'
        )

        // R2 #7: Non-sealed root with illegal-edge cycle (AllowedSubclasses={?OnlyX} A < B; B < A) still reports cycle!
        const illCycRes = hierarchy.getTransitiveSubclasses(canonicalFileKey(illCycAUri))
        assert.deepStrictEqual(illCycRes.subclasses, [])
        assert.strictEqual(illCycRes.cycles.length, 1)
        assert.deepStrictEqual(illCycRes.cycles[0].classes, ['IllCycA', 'IllCycB', 'IllCycA'])
    })
})
