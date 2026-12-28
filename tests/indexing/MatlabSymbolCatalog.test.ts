// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as crypto from 'crypto'
import { SymbolKind } from 'vscode-languageserver'

import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import MatlabSymbolCatalog, {
    AnalyzedSymbolQueryResult,
    CatalogSymbolRecord,
    SymbolQueryFile
} from '../../src/indexing/MatlabSymbolCatalog'
import { canonicalFileKey } from '../../src/utils/CanonicalUriUtils'
import { loadMatlabFixture } from '../helpers/matlabAnalysisFixtures'

type RangeTuple = [startLine: number, startCharacter: number, endLine: number, endCharacter: number]
type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

function createRawFunction (
    name: string,
    nameRange: RangeTuple,
    functionRange: RangeTuple,
    options: {
        isPublic?: boolean
        isPrototype?: boolean
        nestedScopes?: RawFunctionInfo[]
    } = {}
): RawFunctionInfo {
    return {
        declarationNameId: { name, range: nameRange },
        range: functionRange,
        isPublic: options.isPublic ?? true,
        isPrototype: options.isPrototype ?? false,
        isConstructor: false,
        isStaticMethod: false,
        variableDefinitions: [],
        variableReferences: [],
        functionOrUnboundReferences: [],
        globals: [],
        nestedScopes: options.nestedScopes ?? [],
        inputArgs: [],
        outputArgs: [],
        argumentsBlocks: []
    }
}

function createCodeInfo (
    overrides: Partial<CodeInfo> = {},
    functionScopes: RawFunctionInfo[] = []
): CodeInfo {
    return {
        package: '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        ...overrides,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes,
            ...(overrides.globalScope ?? {})
        }
    }
}

function allSymbols (result: { readonly files: readonly SymbolQueryFile[] }): CatalogSymbolRecord[] {
    const symbols: CatalogSymbolRecord[] = []
    for (const file of result.files) {
        symbols.push(...file.symbols)
    }
    return symbols
}

function symbolFileKeys (result: { readonly files: readonly SymbolQueryFile[] }): Map<string, string> {
    const keys = new Map<string, string>()
    for (const file of result.files) {
        const key = canonicalFileKey(file.revision.uri)
        for (const sym of file.symbols) {
            keys.set(sym.id, key)
        }
    }
    return keys
}

function assertProjectedViewInvariants (result: AnalyzedSymbolQueryResult, depth: number): void {
    assert.strictEqual(result.outcome, 'analyzed')
    assert.deepStrictEqual(result.limitations, [])
    const normalizedDepth = Math.max(0, depth)
    const symbols = allSymbols(result)
    const fileKeyById = symbolFileKeys(result)
    const byId = new Map<string, CatalogSymbolRecord>()
    for (const sym of symbols) {
        assert.ok(!('uri' in sym), `Wire symbol ${sym.id} must not carry a uri field`)
        assert.ok(!byId.has(sym.id), `Duplicate symbol id ${sym.id}`)
        byId.set(sym.id, sym)
    }

    const groupUris = result.files.map(file => file.revision.uri)
    assert.deepStrictEqual(groupUris, [...groupUris].sort(), 'Expected file groups sorted by revision.uri')
    const sourceKeys = new Set(result.files.map(file => canonicalFileKey(file.revision.uri)))
    assert.strictEqual(sourceKeys.size, result.files.length, 'Expected unique URIs in file groups')
    for (const file of result.files) {
        assert.ok(file.symbols.length > 0, `Expected nonempty symbol group for ${file.revision.uri}`)
    }
    const symbolKeys = new Set(fileKeyById.values())
    assert.strictEqual(fileKeyById.size, symbols.length, 'Expected unique symbol IDs across file groups')
    assert.deepStrictEqual(sourceKeys, symbolKeys, 'Expected file groups to match emitted symbol URIs 1-to-1')

    const seenRoots = new Set<string>()
    for (const rootId of result.matchedRootIds) {
        assert.ok(!seenRoots.has(rootId), `Duplicate matchedRootId ${rootId}`)
        seenRoots.add(rootId)
        assert.ok(byId.has(rootId), `matchedRootId ${rootId} missing from symbols`)
    }

    // Strict forest checks: unique childIds, valid targets, no self-loops, in-degree <= 1, acyclic.
    const parentById = new Map<string, string>()
    for (const sym of symbols) {
        if (sym.childIds !== undefined) {
            const seenChildren = new Set<string>()
            for (const cid of sym.childIds) {
                assert.ok(!seenChildren.has(cid), `Duplicate childId ${cid} on ${sym.id}`)
                seenChildren.add(cid)
                assert.ok(byId.has(cid), `childId ${cid} missing from symbols`)
                assert.notStrictEqual(cid, sym.id, `Self-loop on ${sym.id}`)
                assert.ok(!parentById.has(cid), `Multiple parents for ${cid}`)
                parentById.set(cid, sym.id)
            }
        }
    }
    const visitState = new Map<string, number>()
    const checkAcyclic = (id: string): void => {
        visitState.set(id, 1)
        const sym = byId.get(id)
        if (sym?.childIds !== undefined) {
            for (const cid of sym.childIds) {
                const st = visitState.get(cid) ?? 0
                assert.notStrictEqual(st, 1, `Cycle detected involving ${cid}`)
                if (st === 0) {
                    checkAcyclic(cid)
                }
            }
        }
        visitState.set(id, 2)
    }
    for (const sym of symbols) {
        if ((visitState.get(sym.id) ?? 0) === 0) {
            checkAcyclic(sym.id)
        }
    }

    // Multi-source BFS reachability and bidirectional childIds presence invariant.
    const maxRem = new Map<string, number>()
    const queue: Array<{ readonly id: string, readonly rem: number }> = []
    for (const rootId of result.matchedRootIds) {
        maxRem.set(rootId, normalizedDepth)
        queue.push({ id: rootId, rem: normalizedDepth })
    }
    for (let idx = 0; idx < queue.length; idx++) {
        const { id, rem } = queue[idx]
        if (rem <= 0) {
            continue
        }
        const sym = byId.get(id)
        if (sym?.childIds !== undefined) {
            for (const cid of sym.childIds) {
                if (!maxRem.has(cid)) {
                    maxRem.set(cid, rem - 1)
                    queue.push({ id: cid, rem: rem - 1 })
                }
            }
        }
    }
    assert.strictEqual(maxRem.size, symbols.length, 'Every emitted symbol must be reachable from matchedRootIds within depth')
    for (const sym of symbols) {
        const rem = maxRem.get(sym.id)
        assert.notStrictEqual(rem, undefined)
        assert.strictEqual(
            sym.childIds === undefined,
            rem === 0,
            `Expected childIds omitted iff remaining depth is 0 for ${sym.id} (rem=${String(rem)})`
        )
    }
}

describe('MatlabSymbolCatalog', () => {
    let fileInfoIndex: FileInfoIndex
    let eligibleKeys: Set<string>

    const COMPILE_URI = 'file:///repo/src/+aa/+scenario/compile.m'
    const CODEC_URI = 'file:///repo/tests/+testutil/typedJsonCodec.m'
    const WIDGET_CLASS_URI = 'file:///repo/src/+pkg/@Widget/Widget.m'
    const WIDGET_HELPER_URI = 'file:///repo/src/+pkg/@Widget/helper.m'
    const WIDGET_UNPROTO_URI = 'file:///repo/src/+pkg/@Widget/unprototyped.m'
    const WIDGET_IGNORED_URI = 'file:///repo/src/+pkg/@Widget/ignoredSibling.m'
    const WIDGET_ALT_CLASS_URI = 'file:///repo/alt/+pkg/@Widget/Widget.m'
    const WIDGET_ALT_HELPER_URI = 'file:///repo/alt/+pkg/@Widget/helper.m'
    const PKG_PRIVATE_URI = 'file:///repo/src/+pkg/private/secret.m'
    const CLASS_PRIVATE_URI = 'file:///repo/src/+pkg/@Widget/private/internalOp.m'
    const OVERLOAD_URI = 'file:///repo/src/overloads.m'

    function storeClosedFixture (uri: string, codeInfo: CodeInfo, sourceText: string): void {
        const digest = crypto.createHash('sha256').update(Buffer.from(sourceText, 'utf8')).digest('hex')
        fileInfoIndex.parseAndStoreCodeInfo(uri, codeInfo, sourceText, digest)
    }

    function populateFixture (): void {
        // 1. +aa/+scenario/compile.m
        storeClosedFixture(
            COMPILE_URI,
            createCodeInfo({ package: 'aa.scenario' }, [
                createRawFunction('compile', [0, 9, 0, 16], [0, 0, 10, 3], {
                    isPublic: true,
                    nestedScopes: [
                        createRawFunction('inner', [3, 13, 3, 18], [3, 4, 5, 7], { isPublic: false })
                    ]
                }),
                createRawFunction('buildResult', [12, 9, 12, 20], [12, 0, 16, 3], { isPublic: false })
            ]),
            'function compile()\n    function inner()\n    end\nend\nfunction buildResult()\nend\n'
        )

        // 2. +testutil/typedJsonCodec.m
        storeClosedFixture(
            CODEC_URI,
            createCodeInfo({
                package: 'testutil',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'typedJsonCodec', range: [0, 9, 0, 23] },
                        range: [0, 0, 40, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [2, 4, 38, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('encode', [4, 17, 4, 23], [4, 8, 20, 11], { isPublic: true })
                        ]
                    },
                    functionScopes: [
                        createRawFunction('encodeStruct', [45, 9, 45, 21], [45, 0, 55, 3], { isPublic: false })
                    ]
                }
            }),
            'classdef typedJsonCodec\n    methods\n        function encode()\n        end\n    end\nend\nfunction encodeStruct()\nend\n'
        )

        // 3. +pkg/@Widget/Widget.m (including prototype for ignoredSibling + helper + unlinkedProto)
        const widgetSrc = [
            'classdef Widget',
            '    properties',
            '        Prop',
            '    end',
            '    events',
            '        Changed',
            '    end',
            '    methods',
            '        function v = get.Prop(obj)',
            '            v = obj.Prop;',
            '        end',
            '        function set.Prop(obj, v)',
            '            obj.Prop = v;',
            '        end',
            '        function out = pkg.Type(obj)',
            '            out = obj;',
            '        end',
            '        out = helper(obj)',
            '        out = ignoredSibling(obj)',
            '        out = unlinkedProto(obj)',
            '    end',
            'end'
        ].join('\n')
        storeClosedFixture(
            WIDGET_CLASS_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Widget',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'Widget', range: [0, 9, 0, 15] },
                        range: [0, 0, 21, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [7, 4, 20, 7] }],
                        eventsBlocks: [{ name: 'events', range: [4, 4, 6, 7] }],
                        properties: [{ name: 'Prop', range: [2, 8, 2, 12], isPublic: true }],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('get.Prop', [8, 21, 8, 29], [8, 8, 10, 11], { isPublic: true }),
                            createRawFunction('set.Prop', [11, 17, 11, 25], [11, 8, 13, 11], { isPublic: true }),
                            createRawFunction('pkg.Type', [14, 23, 14, 31], [14, 8, 16, 11], { isPublic: true }),
                            createRawFunction('helper', [17, 14, 17, 20], [17, 8, 17, 25], {
                                isPublic: true,
                                isPrototype: true
                            }),
                            createRawFunction('ignoredSibling', [18, 14, 18, 28], [18, 8, 18, 33], {
                                isPublic: true,
                                isPrototype: true
                            }),
                            createRawFunction('unlinkedProto', [19, 14, 19, 27], [19, 8, 19, 32], {
                                isPublic: true,
                                isPrototype: true
                            })
                        ]
                    },
                    functionScopes: []
                }
            }),
            widgetSrc
        )

        // 4. +pkg/@Widget/helper.m
        storeClosedFixture(
            WIDGET_HELPER_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Widget'
            }, [
                createRawFunction('helper', [0, 15, 0, 21], [0, 0, 4, 3], { isPublic: true }),
                createRawFunction('localHelper', [6, 9, 6, 20], [6, 0, 8, 3], { isPublic: false })
            ]),
            'function out = helper(obj)\n    out = obj;\nend\nfunction localHelper()\nend\n'
        )

        // 5. +pkg/@Widget/unprototyped.m
        storeClosedFixture(
            WIDGET_UNPROTO_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Widget'
            }, [
                createRawFunction('unprototyped', [0, 15, 0, 27], [0, 0, 3, 3], { isPublic: true })
            ]),
            'function out = unprototyped(obj)\n    out = obj;\nend\n'
        )

        // 6. +pkg/@Widget/ignoredSibling.m: present in FileInfoIndex (and thus MatlabClassInfo!)
        //    but intentionally NOT added to eligibleKeys.
        storeClosedFixture(
            WIDGET_IGNORED_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Widget'
            }, [
                createRawFunction('ignoredSibling', [0, 15, 0, 29], [0, 0, 3, 3], { isPublic: true })
            ]),
            'function out = ignoredSibling(obj)\n    out = obj;\nend\n'
        )

        // 7. Duplicate qualified name in alt/+pkg/@Widget
        storeClosedFixture(
            WIDGET_ALT_CLASS_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/alt/+pkg/@Widget',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'Widget', range: [0, 9, 0, 15] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('helper', [2, 14, 2, 20], [2, 8, 2, 25], {
                                isPublic: true,
                                isPrototype: true
                            })
                        ]
                    },
                    functionScopes: []
                }
            }),
            'classdef Widget\n    methods\n        out = helper(obj)\n    end\nend\n'
        )
        storeClosedFixture(
            WIDGET_ALT_HELPER_URI,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/alt/+pkg/@Widget'
            }, [
                createRawFunction('helper', [0, 15, 0, 21], [0, 0, 3, 3], { isPublic: true })
            ]),
            'function out = helper(obj)\n    out = obj;\nend\n'
        )

        // 8. private/ folders
        storeClosedFixture(
            PKG_PRIVATE_URI,
            createCodeInfo({ package: 'pkg' }, [
                createRawFunction('secret', [0, 9, 0, 15], [0, 0, 2, 3], { isPublic: false })
            ]),
            'function secret()\nend\n'
        )
        storeClosedFixture(
            CLASS_PRIVATE_URI,
            createCodeInfo({ package: 'pkg' }, [
                createRawFunction('internalOp', [0, 9, 0, 19], [0, 0, 2, 3], { isPublic: false })
            ]),
            'function internalOp()\nend\n'
        )

        // 9. Duplicate sibling names (function + explicit section) for overloadIndex testing
        storeClosedFixture(
            OVERLOAD_URI,
            createCodeInfo({
                sections: [
                    { name: 'dup', range: [4, 0, 6, 3], isExplicit: true }
                ]
            }, [
                createRawFunction('dup', [0, 9, 0, 12], [0, 0, 2, 3], { isPublic: true })
            ]),
            'function dup()\nend\n%% dup\nx = 1;\n'
        )

        eligibleKeys = new Set([
            canonicalFileKey(COMPILE_URI),
            canonicalFileKey(CODEC_URI),
            canonicalFileKey(WIDGET_CLASS_URI),
            canonicalFileKey(WIDGET_HELPER_URI),
            canonicalFileKey(WIDGET_UNPROTO_URI),
            canonicalFileKey(WIDGET_ALT_CLASS_URI),
            canonicalFileKey(WIDGET_ALT_HELPER_URI),
            canonicalFileKey(PKG_PRIVATE_URI),
            canonicalFileKey(CLASS_PRIVATE_URI),
            canonicalFileKey(OVERLOAD_URI)
        ])
    }

    function buildCatalog (): MatlabSymbolCatalog {
        return MatlabSymbolCatalog.build({
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex
        })
    }

    beforeEach(() => {
        fileInfoIndex = new FileInfoIndex()
        eligibleKeys = new Set()
        populateFixture()
    })

    it('computes qualifiedName, opaque dotted names, and private folder semantics accurately', () => {
        const catalog = buildCatalog()
        const res = catalog.query({
            scopeKind: 'workspace',
            view: 'physical',
            selector: { kind: 'all' },
            depth: 0
        })
        assert.deepStrictEqual(res.failedFiles, [])
        assert.deepStrictEqual(res.skippedFiles, [])
        assertProjectedViewInvariants(res, 0)

        const fileKeyById = symbolFileKeys(res)
        const byUriAndPath = new Map(allSymbols(res).map(s => [`${fileKeyById.get(s.id)}#${s.namePath}`, s]))

        const compileSym = byUriAndPath.get(`${canonicalFileKey(COMPILE_URI)}#compile`)
        assert.strictEqual(compileSym?.qualifiedName, 'aa.scenario.compile')
        assert.strictEqual(compileSym?.containerName, 'aa.scenario')

        const innerSym = byUriAndPath.get(`${canonicalFileKey(COMPILE_URI)}#compile/inner`)
        assert.strictEqual(innerSym?.qualifiedName, 'aa.scenario.compile/inner')
        assert.strictEqual(innerSym?.containerName, 'aa.scenario.compile')

        const buildResultSym = byUriAndPath.get(`${canonicalFileKey(COMPILE_URI)}#buildResult`)
        assert.strictEqual(buildResultSym?.qualifiedName, 'aa.scenario.compile/buildResult')
        assert.strictEqual(buildResultSym?.containerName, 'aa.scenario')

        assert.strictEqual(byUriAndPath.get(`${canonicalFileKey(CODEC_URI)}#typedJsonCodec`)?.qualifiedName, 'testutil.typedJsonCodec')
        assert.strictEqual(byUriAndPath.get(`${canonicalFileKey(CODEC_URI)}#typedJsonCodec/encode`)?.qualifiedName, 'testutil.typedJsonCodec.encode')
        assert.strictEqual(byUriAndPath.get(`${canonicalFileKey(CODEC_URI)}#encodeStruct`)?.qualifiedName, 'testutil.typedJsonCodec/encodeStruct')

        // Opaque dotted names stay single namespace components
        const getPropSym = byUriAndPath.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/get.Prop`)
        assert.strictEqual(getPropSym?.qualifiedName, 'pkg.Widget.get.Prop')
        const setPropSym = byUriAndPath.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/set.Prop`)
        assert.strictEqual(setPropSym?.qualifiedName, 'pkg.Widget.set.Prop')
        const convSym = byUriAndPath.get(`${canonicalFileKey(WIDGET_CLASS_URI)}#Widget/pkg.Type`)
        assert.strictEqual(convSym?.qualifiedName, 'pkg.Widget.pkg.Type')

        // Local helper inside external @Class method file stays a local helper, not a class member
        const localHelperSym = byUriAndPath.get(`${canonicalFileKey(WIDGET_HELPER_URI)}#localHelper`)
        assert.strictEqual(localHelperSym?.qualifiedName, 'pkg.Widget.helper/localHelper')

        // Private folders omit qualifiedName
        const pkgPrivate = byUriAndPath.get(`${canonicalFileKey(PKG_PRIVATE_URI)}#secret`)
        assert.strictEqual(pkgPrivate?.qualifiedName, undefined)
        const classPrivate = byUriAndPath.get(`${canonicalFileKey(CLASS_PRIVATE_URI)}#internalOp`)
        assert.strictEqual(classPrivate?.qualifiedName, undefined)
    })

    it('projects @Class logical view strictly over eligible files without leaking prototypes or ignored siblings', () => {
        const catalog = buildCatalog()
        const res = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Widget', matchMode: 'exact' },
            depth: 1
        })
        assert.deepStrictEqual(res.failedFiles, [])
        assert.deepStrictEqual(res.skippedFiles, [])
        assertProjectedViewInvariants(res, 1)

        // Two distinct pkg.Widget classes (src and alt)
        assert.strictEqual(res.matchedRootIds.length, 2)
        const byId = new Map(allSymbols(res).map(s => [s.id, s]))
        const fileKeyById = symbolFileKeys(res)

        const srcWidget = res.matchedRootIds
            .map(id => byId.get(id)!)
            .find(s => fileKeyById.get(s.id) === canonicalFileKey(WIDGET_CLASS_URI))
        assert.ok(srcWidget != null)
        assert.ok(srcWidget.childIds != null)

        const memberRecords = srcWidget.childIds.map(id => byId.get(id)!)
        const memberKey = (s: CatalogSymbolRecord): string => `${s.name}:${s.namePath}:${fileKeyById.get(s.id)}`
        const memberKeys = memberRecords.map(memberKey)

        // helper: concrete external implementation replaces prototype in logical view
        assert.ok(memberKeys.includes(`helper:helper:${canonicalFileKey(WIDGET_HELPER_URI)}`))
        assert.ok(!memberKeys.includes(`helper:Widget/helper:${canonicalFileKey(WIDGET_CLASS_URI)}`))

        // unprototyped: external concrete method appears as logical member
        assert.ok(memberKeys.includes(`unprototyped:unprototyped:${canonicalFileKey(WIDGET_UNPROTO_URI)}`))

        // localHelper inside helper.m must NOT be a logical member of Widget
        assert.ok(!memberRecords.some(m => m.name === 'localHelper'))

        // unlinkedProto: kept as prototype in Widget.m since no concrete sibling exists
        assert.ok(memberKeys.includes(`unlinkedProto:Widget/unlinkedProto:${canonicalFileKey(WIDGET_CLASS_URI)}`))

        // ignoredSibling: ignored file in FileInfoIndex MUST NOT leak into childIds or sources!
        const ignoredProto = memberRecords.find(m => m.name === 'ignoredSibling')
        assert.ok(ignoredProto != null, 'Expected ignoredSibling prototype to remain unlinked in Widget.m')
        assert.strictEqual(fileKeyById.get(ignoredProto.id), canonicalFileKey(WIDGET_CLASS_URI))
        assert.strictEqual(ignoredProto.namePath, 'Widget/ignoredSibling')
        assert.ok(!res.files.some(f => canonicalFileKey(f.revision.uri) === canonicalFileKey(WIDGET_IGNORED_URI)))

        // Superseded prototype helper in Widget.m is NOT emitted in logical view
        assert.ok(!allSymbols(res).some(s => s.name === 'helper' && fileKeyById.get(s.id) === canonicalFileKey(WIDGET_CLASS_URI)))

        // A file query keeps the same logical members across physical files.
        const scoped = catalog.query({
            scopeKind: 'file',
            rootFileKey: canonicalFileKey(WIDGET_CLASS_URI),
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Widget', matchMode: 'exact' },
            depth: 1
        })
        assertProjectedViewInvariants(scoped, 1)
        assert.deepStrictEqual(scoped.matchedRootIds, [srcWidget.id])
        const expectedIds = new Set([srcWidget.id, ...srcWidget.childIds])
        assert.deepStrictEqual(allSymbols(scoped), allSymbols(res).filter(sym => expectedIds.has(sym.id)))

        // Duplicate qualified names in src and alt must NOT cross-link or deduplicate
        const altWidget = res.matchedRootIds
            .map(id => byId.get(id)!)
            .find(s => fileKeyById.get(s.id) === canonicalFileKey(WIDGET_ALT_CLASS_URI))
        assert.ok(altWidget != null)
        assert.notStrictEqual(altWidget.id, srcWidget.id)
        const altHelper = (altWidget.childIds ?? []).map(id => byId.get(id)!).find(m => m.name === 'helper')!
        assert.strictEqual(fileKeyById.get(altHelper.id), canonicalFileKey(WIDGET_ALT_HELPER_URI))
        assert.strictEqual(altHelper.namePath, 'helper')
    })

    it('matches exact, suffix, substring, and anchoredSubstring selectors and rejects legacy mixed dot/slash aliases', () => {
        const catalog = buildCatalog()

        // Exact qualifiedName matches
        const qExact = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile', matchMode: 'exact' },
            depth: 0
        })
        assert.strictEqual(qExact.matchedRootIds.length, 1)
        assert.strictEqual(allSymbols(qExact).find(s => s.id === qExact.matchedRootIds[0])?.name, 'compile')

        // Suffix qualifiedName matches
        const qSuffix = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'scenario.compile', matchMode: 'suffix' },
            depth: 0
        })
        assert.strictEqual(qSuffix.matchedRootIds.length, 1)

        // Substring on final segment (opaque dotted name 'get.Prop' matches 'get.' and 'Prop' suffix)
        const qGetPrefix = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Widget.get.', matchMode: 'substring' },
            depth: 0
        })
        assert.strictEqual(qGetPrefix.matchedRootIds.length, 1)
        assert.strictEqual(allSymbols(qGetPrefix).find(s => s.id === qGetPrefix.matchedRootIds[0])?.name, 'get.Prop')

        // Exact opaque dotted names: get.Prop, set.Prop, pkg.Type
        for (const [qPath, expectedName] of [
            ['pkg.Widget.get.Prop', 'get.Prop'],
            ['pkg.Widget.set.Prop', 'set.Prop'],
            ['pkg.Widget.pkg.Type', 'pkg.Type']
        ] as const) {
            const r = catalog.query({
                scopeKind: 'workspace',
                view: 'logical',
                selector: { kind: 'qualifiedName', qualifiedPath: qPath, matchMode: 'exact' },
                depth: 0
            })
            assert.strictEqual(r.matchedRootIds.length, 1, `Expected 1 match for ${qPath}`)
            assert.strictEqual(allSymbols(r).find(s => s.id === r.matchedRootIds[0])?.name, expectedName)
        }

        // Strict '/' boundary: local helper matches with '/', NOT with '.'
        const qLocal = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: {
                kind: 'qualifiedName',
                qualifiedPath: 'aa.scenario.compile',
                localSegments: [{ name: 'buildResult' }],
                matchMode: 'exact'
            },
            depth: 0
        })
        assert.strictEqual(qLocal.matchedRootIds.length, 1)
        assert.strictEqual(allSymbols(qLocal).find(s => s.id === qLocal.matchedRootIds[0])?.name, 'buildResult')

        const qWrongDotForLocal = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.compile.buildResult', matchMode: 'exact' },
            depth: 0
        })
        assert.strictEqual(qWrongDotForLocal.matchedRootIds.length, 0)

        // Legacy mixed dot/slash aliases MUST NOT match:
        // 1. aa/scenario/compile
        const legacySlashPkg = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: {
                kind: 'namePath',
                segments: [{ name: 'aa' }, { name: 'scenario' }, { name: 'compile' }],
                matchMode: 'suffix'
            },
            depth: 0
        })
        assert.strictEqual(legacySlashPkg.matchedRootIds.length, 0)

        // 2. testutil.typedJsonCodec/encode (encode is a class member, NOT a local function!)
        const legacyMixedMember = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: {
                kind: 'qualifiedName',
                qualifiedPath: 'testutil.typedJsonCodec',
                localSegments: [{ name: 'encode' }],
                matchMode: 'suffix'
            },
            depth: 0
        })
        assert.strictEqual(legacyMixedMember.matchedRootIds.length, 0)

        // 3. Widget/unprototyped (unprototyped is an external file-local path 'unprototyped', NOT lexically inside Widget)
        const legacyWidgetSlash = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: {
                kind: 'namePath',
                segments: [{ name: 'Widget' }, { name: 'unprototyped' }],
                matchMode: 'suffix'
            },
            depth: 0
        })
        assert.strictEqual(legacyWidgetSlash.matchedRootIds.length, 0)

        // Logical workspace query for pkg.Widget.helper returns only the two concrete implementations and their sources
        const qLogicalHelper = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Widget.helper', matchMode: 'exact' },
            depth: 0
        })
        assertProjectedViewInvariants(qLogicalHelper, 0)
        assert.strictEqual(qLogicalHelper.matchedRootIds.length, 2)
        assert.strictEqual(allSymbols(qLogicalHelper).length, 2)
        const logicalHelperKeys = new Set(qLogicalHelper.files.map(f => canonicalFileKey(f.revision.uri)))
        assert.deepStrictEqual(
            logicalHelperKeys,
            new Set([canonicalFileKey(WIDGET_HELPER_URI), canonicalFileKey(WIDGET_ALT_HELPER_URI)])
        )

        // Physical query for pkg.Widget.helper returns prototypes AND implementations
        const qPhysicalHelper = catalog.query({
            scopeKind: 'workspace',
            view: 'physical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Widget.helper', matchMode: 'exact' },
            depth: 0
        })
        assertProjectedViewInvariants(qPhysicalHelper, 0)
        assert.strictEqual(qPhysicalHelper.matchedRootIds.length, 4)

        // anchoredSubstring matches only from the start of the qualified path / root namePath
        const qAnchoredSub = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'scenario.comp', matchMode: 'anchoredSubstring' },
            depth: 0
        })
        assert.strictEqual(qAnchoredSub.matchedRootIds.length, 0)
        const qAnchoredSubOk = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.comp', matchMode: 'anchoredSubstring' },
            depth: 0
        })
        assert.strictEqual(qAnchoredSubOk.matchedRootIds.length, 1)

        // Case sensitivity: MATLAB symbols must match case-sensitively
        const qWrongCase = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'aa.scenario.COMPILE', matchMode: 'exact' },
            depth: 0
        })
        assert.strictEqual(qWrongCase.matchedRootIds.length, 0)
    })

    it('matches qualified suffixes only at MATLAB component boundaries', () => {
        const catalog = buildCatalog()
        const names = (qualifiedPath: string): string[] => allSymbols(catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath, matchMode: 'suffix' },
            depth: 0
        })).map(symbol => symbol.qualifiedName ?? symbol.name)

        assert.deepStrictEqual(names('Widget.get.Prop'), ['pkg.Widget.get.Prop'])
        assert.deepStrictEqual(names('get.Prop').filter(name => name.startsWith('pkg.')), ['pkg.Widget.get.Prop'])
        assert.ok(!names('Prop').includes('pkg.Widget.get.Prop'))
        assert.deepStrictEqual(names('cenario.compile'), [])
        assert.deepStrictEqual(names('scenarioXcompile'), [])
    })

    it('counts matchedRootIds separately from expanded children, omits child lists on unexpanded nodes, and honors kind filters and overloadIndex', () => {
        const catalog = buildCatalog()

        // Depth 0: Widget is matched, childIds omitted because not expanded, sources limited to Widget.m files
        const depth0 = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Widget', matchMode: 'exact' },
            depth: 0
        })
        assertProjectedViewInvariants(depth0, 0)
        assert.strictEqual(depth0.matchedRootIds.length, 2)
        assert.strictEqual(allSymbols(depth0).length, 2)
        assert.deepStrictEqual(
            new Set(depth0.files.map(f => canonicalFileKey(f.revision.uri))),
            new Set([canonicalFileKey(WIDGET_CLASS_URI), canonicalFileKey(WIDGET_ALT_CLASS_URI)])
        )
        for (const id of depth0.matchedRootIds) {
            const sym = allSymbols(depth0).find(s => s.id === id)!
            assert.strictEqual(sym.childIds, undefined)
        }

        // Explicit empty includeKinds: [] matches nothing
        const emptyInclude = catalog.query({
            scopeKind: 'workspace',
            view: 'physical',
            selector: { kind: 'all' },
            includeKinds: [],
            depth: 0
        })
        assert.deepStrictEqual(emptyInclude.matchedRootIds, [])
        assert.deepStrictEqual(emptyInclude.files, [])

        // excludeKinds takes precedence over includeKinds
        const kindPrecedence = catalog.query({
            scopeKind: 'workspace',
            view: 'physical',
            selector: { kind: 'all' },
            includeKinds: [SymbolKind.Class, SymbolKind.Method],
            excludeKinds: [SymbolKind.Method],
            depth: 0
        })
        assert.ok(kindPrecedence.matchedRootIds.length > 0)
        for (const id of kindPrecedence.matchedRootIds) {
            assert.strictEqual(allSymbols(kindPrecedence).find(s => s.id === id)?.kind, SymbolKind.Class)
        }

        // Duplicate lexical sibling names get 0-based overloadIndex
        const overload0 = catalog.query({
            scopeKind: 'workspace',
            view: 'physical',
            selector: { kind: 'namePath', segments: [{ name: 'dup', overloadIndex: 0 }], matchMode: 'exact' },
            depth: 0
        })
        assert.strictEqual(overload0.matchedRootIds.length, 1)
        const dup0 = allSymbols(overload0).find(s => s.id === overload0.matchedRootIds[0])!
        assert.strictEqual(dup0.overloadIndex, 0)
        assert.strictEqual(dup0.namePath, 'dup[0]')

        const overload1 = catalog.query({
            scopeKind: 'workspace',
            view: 'physical',
            selector: { kind: 'namePath', segments: [{ name: 'dup', overloadIndex: 1 }], matchMode: 'exact' },
            depth: 0
        })
        assert.strictEqual(overload1.matchedRootIds.length, 1)
        const dup1 = allSymbols(overload1).find(s => s.id === overload1.matchedRootIds[0])!
        assert.strictEqual(dup1.overloadIndex, 1)
        assert.strictEqual(dup1.namePath, 'dup[1]')
    })

    it('emits canonical file:// URIs for missing index entries and supports bare opaque get.Prop inside private/ classes without leaking qualification', () => {
        const privClassUri = 'file:///repo/src/+pkg/private/PrivWidget.m'
        storeClosedFixture(
            privClassUri,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'PrivWidget', range: [0, 9, 0, 19] },
                        range: [0, 0, 10, 3],
                        isPublic: false,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 9, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('get.Prop', [2, 21, 2, 29], [2, 8, 4, 11], { isPublic: true })
                        ]
                    },
                    functionScopes: []
                }
            }),
            'classdef PrivWidget\n    methods\n        function v = get.Prop(obj)\n            v = obj;\n        end\n    end\nend\n'
        )
        const missingUri = 'file:///repo/src/missingFromIndex.m'
        const keys = new Set<string>([
            canonicalFileKey(privClassUri),
            canonicalFileKey(PKG_PRIVATE_URI),
            canonicalFileKey(missingUri)
        ])
        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: keys,
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex
        })

        // Missing entry is reported as a valid file:// URI, never raw canonicalFileKey (`file:...`)
        const allRes = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'all' },
            depth: 0
        })
        assert.strictEqual(allRes.outcome, 'analyzed')
        assert.deepStrictEqual(allRes.limitations, [])
        assert.strictEqual(allRes.failedFiles.length, 1)
        assert.ok(allRes.failedFiles[0].startsWith('file://'), `Expected file:// URI, got ${allRes.failedFiles[0]}`)

        // Bare unanchored get.Prop matches private class accessor, while qualified/anchored forms remain rejected
        const bareGetProp = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'get.Prop', matchMode: 'suffix' },
            depth: 0
        })
        assert.strictEqual(bareGetProp.matchedRootIds.length, 1)
        assert.strictEqual(allSymbols(bareGetProp).find(s => s.id === bareGetProp.matchedRootIds[0])?.name, 'get.Prop')

        for (const qPath of ['PrivWidget.get.Prop', 'pkg.PrivWidget.get.Prop', 'pkg.secret']) {
            const rejected = catalog.query({
                scopeKind: 'workspace',
                view: 'logical',
                selector: { kind: 'qualifiedName', qualifiedPath: qPath, matchMode: 'suffix' },
                depth: 0
            })
            assert.strictEqual(rejected.matchedRootIds.length, 0, `Expected 0 matches for private qualified query ${qPath}`)
        }
        const anchoredRejected = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'get.Prop', matchMode: 'exact' },
            depth: 0
        })
        assert.strictEqual(anchoredRejected.matchedRootIds.length, 0)
    })

    it('preserves matched root count and exact childIds when a matched root is also a descendant', () => {
        const nestedUri = 'file:///repo/src/nestedChain.m'
        storeClosedFixture(
            nestedUri,
            createCodeInfo({}, [
                createRawFunction('outerFn', [0, 9, 0, 16], [0, 0, 12, 3], {
                    isPublic: true,
                    nestedScopes: [
                        createRawFunction('midFn', [2, 13, 2, 18], [2, 4, 10, 7], {
                            isPublic: false,
                            nestedScopes: [
                                createRawFunction('innerFn', [4, 17, 4, 24], [4, 8, 8, 11], { isPublic: false })
                            ]
                        })
                    ]
                })
            ]),
            'function outerFn()\n    function midFn()\n        function innerFn()\n        end\n    end\nend\n'
        )
        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: new Set([canonicalFileKey(nestedUri)]),
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex
        })

        // depth=1 with all three matched as roots: outerFn -> [midFn], midFn -> [innerFn], innerFn -> []
        const depth1 = catalog.query({
            scopeKind: 'file',
            view: 'physical',
            selector: { kind: 'all' },
            depth: 1
        })
        assert.deepStrictEqual(depth1.failedFiles, [])
        assert.deepStrictEqual(depth1.skippedFiles, [])
        assertProjectedViewInvariants(depth1, 1)
        assert.strictEqual(depth1.matchedRootIds.length, 3)
        assert.strictEqual(allSymbols(depth1).length, 3)

        const byName = new Map(allSymbols(depth1).map(s => [s.name, s]))
        assert.deepStrictEqual(byName.get('outerFn')?.childIds, [byName.get('midFn')!.id])
        assert.deepStrictEqual(byName.get('midFn')?.childIds, [byName.get('innerFn')!.id])
        assert.deepStrictEqual(byName.get('innerFn')?.childIds, [])

        // depth=0 with all three matched as roots: all omit childIds
        const depth0 = catalog.query({
            scopeKind: 'file',
            view: 'physical',
            selector: { kind: 'all' },
            depth: 0
        })
        assert.deepStrictEqual(depth0.failedFiles, [])
        assert.deepStrictEqual(depth0.skippedFiles, [])
        assertProjectedViewInvariants(depth0, 0)
        assert.strictEqual(depth0.matchedRootIds.length, 3)
        for (const sym of allSymbols(depth0)) {
            assert.strictEqual(sym.childIds, undefined)
        }
    })

    it('reports the requested file when a lookup returns a different file', () => {
        const compileKey = canonicalFileKey(COMPILE_URI)
        const otherKey = canonicalFileKey(CODEC_URI)
        const compile = fileInfoIndex.getEntryByCanonicalKey(compileKey)!
        for (const status of ['ok', 'skippedSizeLimit'] as const) {
            fileInfoIndex.getEntryByCanonicalKey = key => key === otherKey ? { ...compile, status } : compile
            const result = MatlabSymbolCatalog.build({
                eligibleKeys: new Set([compileKey, otherKey]),
                failedFiles: [],
                skippedFiles: [],
                fileInfoIndex
            }).query({ scopeKind: 'workspace', view: 'physical', selector: { kind: 'all' }, depth: 0 })

            assert.deepStrictEqual(result.failedFiles.map(uri => canonicalFileKey(uri)), [otherKey])
            assert.deepStrictEqual(result.skippedFiles, [])
            assert.deepStrictEqual(result.files.map(file => file.revision.uri), [compile.uri])
            assertProjectedViewInvariants(result, 0)
        }
    })

    it('omits a parse from another file while preserving the verified catalog entry', () => {
        const compileKey = canonicalFileKey(COMPILE_URI)
        const otherKey = canonicalFileKey(CODEC_URI)
        const compile = fileInfoIndex.getEntryByCanonicalKey(compileKey)!
        const other = fileInfoIndex.getEntryByCanonicalKey(otherKey)!
        const mismatched = { ...other, codeInfo: compile.codeInfo }
        fileInfoIndex.getEntryByCanonicalKey = key => key === otherKey ? mismatched : compile

        const result = MatlabSymbolCatalog.build({
            eligibleKeys: new Set([compileKey, otherKey]),
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex
        }).query({ scopeKind: 'workspace', view: 'physical', selector: { kind: 'all' }, depth: 0 })

        assert.deepStrictEqual(result.failedFiles, [other.uri])
        assert.deepStrictEqual(result.files.map(file => file.revision), [{
            uri: compile.uri,
            lifecycleState: 'closed',
            rawByteSha256: compile.rawByteSha256
        }])
        assertProjectedViewInvariants(result, 0)
    })

    it('excludes malformed digests, missing indexedOpenVersion, and outdated open versions and reports their files', () => {
        const localIndex = new FileInfoIndex()
        const shaOf = (text: string): string => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

        // 1. Malformed stored hashes (uppercase, short, non-hex) are reported even for an empty result
        const badUpperUri = 'file:///repo/src/badUpper.m'
        const badShortUri = 'file:///repo/src/badShort.m'
        const badHexUri = 'file:///repo/src/badHex.m'
        localIndex.parseAndStoreCodeInfo(badUpperUri, createCodeInfo({}, [createRawFunction('badUpper', [0, 9, 0, 17], [0, 0, 2, 3])]), 'function badUpper()\nend\n', 'A'.repeat(64))
        localIndex.parseAndStoreCodeInfo(badShortUri, createCodeInfo({}, [createRawFunction('badShort', [0, 9, 0, 17], [0, 0, 2, 3])]), 'function badShort()\nend\n', 'a'.repeat(63))
        localIndex.parseAndStoreCodeInfo(badHexUri, createCodeInfo({}, [createRawFunction('badHex', [0, 9, 0, 15], [0, 0, 2, 3])]), 'function badHex()\nend\n', 'g'.repeat(64))

        // 2. Open entry with absent indexedOpenVersion (opened with undefined version)
        const noVerUri = 'file:///repo/src/openNoVer.m'
        const noVerText = 'function openNoVer()\nend\n'
        const noVerTok = localIndex.markDocumentOpen(noVerUri, undefined)
        assert.ok(localIndex.commitCodeInfo(noVerUri, createCodeInfo({}, [createRawFunction('openNoVer', [0, 9, 0, 18], [0, 0, 2, 3])]), noVerTok, noVerText, shaOf(noVerText)) != null)

        // 3. Open entry whose indexedOpenVersion is behind openVersion even if a valid hash exists
        const staleVerUri = 'file:///repo/src/openStaleVer.m'
        const staleVerText = 'function openStaleVer()\nend\n'
        const staleTok = localIndex.markDocumentOpen(staleVerUri, 1)
        assert.ok(localIndex.commitCodeInfo(staleVerUri, createCodeInfo({}, [createRawFunction('openStaleVer', [0, 9, 0, 21], [0, 0, 2, 3])]), staleTok, staleVerText, shaOf(staleVerText)) != null)
        localIndex.markDocumentChanged(staleVerUri, 2)
        assert.strictEqual(localIndex.getEntry(staleVerUri)?.indexedOpenVersion, 1)

        const allBadKeys = new Set([
            canonicalFileKey(badUpperUri),
            canonicalFileKey(badShortUri),
            canonicalFileKey(badHexUri),
            canonicalFileKey(noVerUri),
            canonicalFileKey(staleVerUri)
        ])
        const unverifiedCatalog = MatlabSymbolCatalog.build({
            eligibleKeys: allBadKeys,
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex: localIndex
        })
        const emptyRes = unverifiedCatalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'all' },
            depth: 0
        })
        assertProjectedViewInvariants(emptyRes, 0)
        assert.deepStrictEqual(emptyRes.matchedRootIds, [])
        assert.deepStrictEqual(emptyRes.files, [])
        assert.strictEqual(emptyRes.failedFiles.length, 5)
    })

    it('preserves logical class prototype and healthy external member when another external member lacks valid evidence', () => {
        const localIndex = new FileInfoIndex()
        const shaOf = (text: string): string => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

        const ownerUri = 'file:///repo/src/+pkg/@Gadget/Gadget.m'
        const goodExtUri = 'file:///repo/src/+pkg/@Gadget/goodExt.m'
        const badExtUri = 'file:///repo/src/+pkg/@Gadget/badExt.m'

        const ownerText = 'classdef Gadget\n    methods\n        out = badExt(obj)\n    end\nend\n'
        const goodExtText = 'function out = goodExt(obj)\n    out = obj;\nend\n'
        const badExtText = 'function out = badExt(obj)\n    out = obj;\nend\n'

        localIndex.parseAndStoreCodeInfo(
            ownerUri,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Gadget',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    classScope: {
                        declarationNameId: { name: 'Gadget', range: [0, 9, 0, 15] },
                        range: [0, 0, 4, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 3, 7] }],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            createRawFunction('badExt', [2, 14, 2, 20], [2, 8, 2, 25], {
                                isPublic: true,
                                isPrototype: true
                            })
                        ]
                    },
                    functionScopes: []
                }
            }),
            ownerText,
            shaOf(ownerText)
        )
        localIndex.parseAndStoreCodeInfo(
            goodExtUri,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Gadget'
            }, [
                createRawFunction('goodExt', [0, 15, 0, 22], [0, 0, 2, 3], { isPublic: true })
            ]),
            goodExtText,
            shaOf(goodExtText)
        )
        // Deliberately omit digest evidence on badExt.m
        localIndex.parseAndStoreCodeInfo(
            badExtUri,
            createCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                classDefFolder: 'file:///repo/src/+pkg/@Gadget'
            }, [
                createRawFunction('badExt', [0, 15, 0, 21], [0, 0, 2, 3], { isPublic: true })
            ]),
            badExtText
        )

        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: new Set([canonicalFileKey(ownerUri), canonicalFileKey(goodExtUri), canonicalFileKey(badExtUri)]),
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex: localIndex
        })
        const res = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'qualifiedName', qualifiedPath: 'pkg.Gadget', matchMode: 'exact' },
            depth: 1
        })

        assertProjectedViewInvariants(res, 1)
        assert.ok(res.failedFiles.some(u => canonicalFileKey(u) === canonicalFileKey(badExtUri)))
        assert.ok(!res.files.some(f => canonicalFileKey(f.revision.uri) === canonicalFileKey(badExtUri)))

        const byId = new Map(allSymbols(res).map(s => [s.id, s]))
        const fileKeyById = symbolFileKeys(res)
        assert.strictEqual(res.matchedRootIds.length, 1)
        const ownerSym = byId.get(res.matchedRootIds[0])!
        const members = (ownerSym.childIds ?? []).map(id => byId.get(id)!)
        // Valid external member is linked; prototype for excluded badExt stays unlinked inside Gadget.m
        const goodMember = members.find(m => m.name === 'goodExt')
        assert.ok(goodMember != null)
        assert.strictEqual(fileKeyById.get(goodMember.id), canonicalFileKey(goodExtUri))
        assert.notStrictEqual(fileKeyById.get(goodMember.id), fileKeyById.get(ownerSym.id))
        const retainedProto = members.find(m => m.name === 'badExt')
        assert.ok(retainedProto != null, 'Expected valid class prototype to remain when external implementation is excluded')
        assert.strictEqual(fileKeyById.get(retainedProto.id), canonicalFileKey(ownerUri))
        assert.strictEqual(retainedProto.namePath, 'Gadget/badExt')
    })

    it('emits exact open and closed source record shapes with independent fixed digests and signed int32 version bounds', () => {
        const { vectors } = loadMatlabFixture('matlab-source-revision')
        const localIndex = new FileInfoIndex()
        const closedUri = 'file:///repo/src/closedBomCrlf.m'
        const openZeroUri = 'file:///repo/src/openZero.m'
        const openMinUri = 'file:///repo/src/openMin.m'
        const openMaxUri = 'file:///repo/src/openMax.m'
        const openOutOfRangeUri = 'file:///repo/src/openOverflow.m'

        const closedRaw = Buffer.from(vectors.bom_crlf.rawBytesBase64, 'base64')
        const closedSha = crypto.createHash('sha256').update(closedRaw).digest('hex')
        assert.strictEqual(closedSha, vectors.bom_crlf.rawByteSha256)
        localIndex.parseAndStoreCodeInfo(
            closedUri,
            createCodeInfo({}, [createRawFunction('demo', [0, 9, 0, 13], [0, 0, 2, 3])]),
            'function demo()\n    x = 1;\nend\n% keep\n',
            closedSha
        )

        const openText = vectors.open_bom_crlf.text
        const openSha = crypto.createHash('sha256').update(Buffer.from(openText, 'utf8')).digest('hex')
        assert.strictEqual(openSha, vectors.open_bom_crlf.textUtf8Sha256)

        for (const [uri, fnName, ver] of [
            [openZeroUri, 'openZero', 0],
            [openMinUri, 'openMin', -2147483648],
            [openMaxUri, 'openMax', 2147483647],
            [openOutOfRangeUri, 'openOverflow', 2147483648]
        ] as const) {
            const tok = localIndex.markDocumentOpen(uri, ver)
            assert.ok(
                localIndex.commitCodeInfo(
                    uri,
                    createCodeInfo({}, [createRawFunction(fnName, [0, 9, 0, 9 + fnName.length], [0, 0, 2, 3])]),
                    tok,
                    'function liveBuf()\n    v = 42;\nend\n',
                    openSha
                ) != null
            )
        }

        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: new Set([
                canonicalFileKey(closedUri),
                canonicalFileKey(openZeroUri),
                canonicalFileKey(openMinUri),
                canonicalFileKey(openMaxUri),
                canonicalFileKey(openOutOfRangeUri)
            ]),
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex: localIndex
        })
        const res = catalog.query({
            scopeKind: 'workspace',
            view: 'logical',
            selector: { kind: 'all' },
            depth: 0
        })

        assertProjectedViewInvariants(res, 0)
        assert.ok(res.failedFiles.some(u => canonicalFileKey(u) === canonicalFileKey(openOutOfRangeUri)))

        const byKey = new Map(res.files.map(f => [canonicalFileKey(f.revision.uri), f.revision as unknown as Record<string, unknown>]))
        assert.strictEqual(byKey.size, 4)

        const closedRec = byKey.get(canonicalFileKey(closedUri))!
        assert.deepStrictEqual(Object.keys(closedRec).sort(), ['lifecycleState', 'rawByteSha256', 'uri'])
        assert.strictEqual(closedRec.lifecycleState, 'closed')
        assert.strictEqual(closedRec.rawByteSha256, vectors.bom_crlf.rawByteSha256)

        for (const [uri, expectedVer] of [
            [openZeroUri, 0],
            [openMinUri, -2147483648],
            [openMaxUri, 2147483647]
        ] as const) {
            const openRec = byKey.get(canonicalFileKey(uri))!
            assert.deepStrictEqual(Object.keys(openRec).sort(), ['lifecycleState', 'openVersion', 'textUtf8Sha256', 'uri'])
            assert.strictEqual(openRec.lifecycleState, 'open')
            assert.strictEqual(openRec.openVersion, expectedVer)
            assert.strictEqual(openRec.textUtf8Sha256, vectors.open_bom_crlf.textUtf8Sha256)
        }
    })
})
