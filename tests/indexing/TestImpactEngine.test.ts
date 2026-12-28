// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    CancellationTokenSource,
    ErrorCodes,
    LSPErrorCodes,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    ExternalClassMetadata,
    ExternalClassMetadataProvider,
    ExternalClassMetadataResult
} from '../../src/indexing/ClassHierarchyIndex'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex from '../../src/indexing/FileInfoIndex'
import Indexer, { IndexSingleResult } from '../../src/indexing/Indexer'
import { NavigationSessionDependencies } from '../../src/indexing/MatlabNavigationSession'
import { resolveMatlabTestImpact } from '../../src/indexing/TestImpactEngine'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../src/notifications/NotificationService'
import {
    NavigationSourceRecord,
    parseTestImpactParams,
    TestImpactResult
} from '../../src/providers/navigation/MatlabNavigationProtocol'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import TestImpactProvider from '../../src/providers/navigation/TestImpactProvider'
import { RenameEnvironmentProvider } from '../../src/refactoring/MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../src/utils/CanonicalUriUtils'
import {
    buildNavigationCodeInfo,
    commitNavigationFixtureSource,
    sha256Hex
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
    'matlab.uitest.TestCase': makeExternalMeta('matlab.uitest.TestCase', ['matlab.unittest.TestCase'])
}

interface FixtureFileSpec {
    readonly relPath: string
    readonly source: string
    readonly pkg?: string
    readonly classDefFolder?: string
    readonly isExternalClassMethod?: boolean
    readonly lifecycleState?: 'open' | 'closed'
    readonly openVersion?: number
    readonly diskSource?: string
    readonly markFailed?: string
    readonly markSkipped?: string
}

interface HarnessContext {
    readonly rootDir: string
    readonly rootUri: string
    readonly fileInfoIndex: FileInfoIndex
    readonly liveDocs: Map<string, TextDocument>
    readonly documentManager: TextDocuments<TextDocument>
    readonly deps: NavigationSessionDependencies
    readonly provider: TestImpactProvider
    uriFor: (relPath: string) => string
    sourceRecordFor: (relPath: string, opts?: { lifecycleState?: 'open' | 'closed', version?: number, text?: string }) => NavigationSourceRecord
    bumpPathEpoch: () => void
    mutateDiskFile: (relPath: string, newSource: string) => void
    cleanup: () => void
}

function createHarness (
    files: readonly FixtureFileSpec[],
    options: {
        readonly indexWorkspace?: boolean
        readonly matlabAvailable?: boolean
        readonly externalMetadata?: Readonly<Record<string, ExternalClassMetadataResult>> | null
        readonly onEnsurePathReady?: (call: number) => void
        readonly onResolvePath?: (call: number, expr: string) => void
    } = {}
): HarnessContext {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-test-impact-'))
    const rootUri = toCanonicalFileUri(rootDir)
    const fileInfoIndex = new FileInfoIndex()
    const eligibleFileKeys = new Set<string>()
    const skippedFiles: string[] = []
    const failedFiles: string[] = []
    const liveDocs = new Map<string, TextDocument>()
    const specsByKey = new Map<string, FixtureFileSpec>()

    const uriFor = (relPath: string): string => toCanonicalFileUri(path.join(rootDir, relPath))

    for (const spec of files) {
        const fsPath = path.join(rootDir, spec.relPath)
        fs.mkdirSync(path.dirname(fsPath), { recursive: true })
        fs.writeFileSync(fsPath, spec.diskSource ?? spec.source, 'utf8')
        const canonicalUri = toCanonicalFileUri(fsPath)
        const key = canonicalFileKey(canonicalUri)
        specsByKey.set(key, spec)
        const lifecycle = spec.lifecycleState ?? 'closed'
        const version = spec.openVersion ?? 1
        if (lifecycle === 'open') {
            liveDocs.set(key, TextDocument.create(canonicalUri, 'matlab', version, spec.source))
        }
        if (spec.markFailed != null) {
            fileInfoIndex.markFileFailed(canonicalUri, spec.markFailed)
            failedFiles.push(canonicalUri)
        } else if (spec.markSkipped != null) {
            fileInfoIndex.markFileSkipped(canonicalUri, spec.markSkipped)
            skippedFiles.push(canonicalUri)
        } else {
            const codeInfo = buildNavigationCodeInfo(spec.source, {
                pkg: spec.pkg,
                classDefFolder: spec.classDefFolder != null ? uriFor(spec.classDefFolder) : undefined,
                isExternalClassMethod: spec.isExternalClassMethod,
                parseEventsBlocks: true,
                parseNestedFunctions: true
            })
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: canonicalUri,
                rawSource: spec.source,
                codeInfo,
                lifecycleState: lifecycle,
                openVersion: version
            })
        }
        eligibleFileKeys.add(key)
    }

    let pathEpoch = 1
    let workspaceMutationEpoch = 1
    let ensurePathCalls = 0
    let resolvePathCalls = 0

    const settings: Settings = {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: options.indexWorkspace ?? true,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false
    }
    sinon.stub(ConfigurationManager, 'getConfiguration').resolves(settings)
    sinon.stub(NotificationService, 'sendNotification')

    const wsState: WorkspaceIndexState = {
        state: !(options.indexWorkspace ?? true) ? 'idle' : (skippedFiles.length > 0 || failedFiles.length > 0) ? 'partial' : 'complete',
        epoch: 1,
        mutationEpoch: workspaceMutationEpoch,
        eligibleFileKeys,
        failedFiles,
        skippedFiles
    }

    const matlabLifecycleManager = {
        isMatlabConnected: () => options.matlabAvailable ?? true,
        hasEstablishedMatlabSession: () => options.matlabAvailable ?? true,
        getEstablishedSessionRevision: () => (options.matlabAvailable ?? true) ? '1:1' : null,
        getMatlabConnection: async () => (options.matlabAvailable ?? true) ? ({} as MatlabConnection) : null
    } as unknown as MatlabLifecycleManager

    const indexClosedFromDisk = async (uri: string): Promise<IndexSingleResult> => {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        const spec = specsByKey.get(key)
        if (spec?.markFailed != null) {
            fileInfoIndex.markFileFailed(canonicalUri, spec.markFailed)
            return { status: 'error' }
        }
        if (spec?.markSkipped != null) {
            fileInfoIndex.markFileSkipped(canonicalUri, spec.markSkipped)
            return { status: 'skippedSizeLimit', errorInfo: spec.markSkipped }
        }
        const fsPath = tryGetNormalizedFsPath(canonicalUri)
        if (fsPath == null || !fs.existsSync(fsPath)) {
            return { status: 'error' }
        }
        const rawBytes = fs.readFileSync(fsPath)
        const text = rawBytes.toString('utf8')
        commitNavigationFixtureSource(fileInfoIndex, {
            uri: canonicalUri,
            rawSource: rawBytes,
            codeInfo: buildNavigationCodeInfo(text, {
                pkg: spec?.pkg,
                classDefFolder: spec?.classDefFolder != null ? uriFor(spec.classDefFolder) : undefined,
                isExternalClassMethod: spec?.isExternalClassMethod,
                parseEventsBlocks: true,
                parseNestedFunctions: true
            }),
            lifecycleState: 'closed'
        })
        return { status: 'ok' }
    }

    const indexer = {
        ensureClosedFileIndexedFromDisk: indexClosedFromDisk,
        indexFileFromDisk: indexClosedFromDisk
    } as unknown as Indexer

    const documentIndexer = {
        awaitCloseReindexForUris: async () => {},
        ensureDocumentParsed: async (doc: TextDocument) => {
            const canonicalUri = toCanonicalFileUri(doc.uri)
            const key = canonicalFileKey(canonicalUri)
            const existing = fileInfoIndex.getEntryByCanonicalKey(key)
            if (existing?.lifecycleState !== 'open' || existing.indexedOpenVersion !== doc.version) {
                const spec = specsByKey.get(key)
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri: canonicalUri,
                    rawSource: doc.getText(),
                    codeInfo: buildNavigationCodeInfo(doc.getText(), {
                        pkg: spec?.pkg,
                        classDefFolder: spec?.classDefFolder != null ? uriFor(spec.classDefFolder) : undefined,
                        isExternalClassMethod: spec?.isExternalClassMethod,
                        parseEventsBlocks: true,
                        parseNestedFunctions: true
                    }),
                    lifecycleState: 'open',
                    openVersion: doc.version
                })
            }
            return true
        },
        ensureDocumentIndexIsUpdated: async (doc: TextDocument) => await documentIndexer.ensureDocumentParsed(doc),
        ensureAllOpenDocumentsParsed: async (docs: readonly TextDocument[]) => {
            for (const d of docs) await documentIndexer.ensureDocumentParsed(d)
            return true
        },
        ensureAllOpenDocumentsIndexed: async (docs: readonly TextDocument[]) => {
            for (const d of docs) await documentIndexer.ensureDocumentParsed(d)
            return true
        }
    } as unknown as DocumentIndexer

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => ({ ...wsState, mutationEpoch: workspaceMutationEpoch }),
        awaitPendingMutations: async () => {},
        indexClassFolderSiblings: async () => {},
        getState: () => ({ ...wsState, mutationEpoch: workspaceMutationEpoch }),
        getStatus: () => ({ ...wsState, mutationEpoch: workspaceMutationEpoch }),
        getDiagnosticState: () => ({ ...wsState, mutationEpoch: workspaceMutationEpoch }),
        getMutationEpoch: () => workspaceMutationEpoch,
        getWorkspaceFolderUris: () => [rootUri],
        isUriEligibleForWorkspace: (uri: string) => isPathWithinFolder(toCanonicalFileUri(uri), rootUri)
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        ensurePathReady: async () => {
            ensurePathCalls += 1
            options.onEnsurePathReady?.(ensurePathCalls)
            return pathEpoch
        },
        getPathEpoch: () => pathEpoch,
        getSynchronizedWorkingDirectory: async () => rootDir
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => 1,
        checkBuiltins: async () => new Set<string>(),
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
            resolvePathCalls += 1
            options.onResolvePath?.(resolvePathCalls, expr)
            for (const entry of fileInfoIndex.getAllEntries()) {
                const cls = entry.codeInfo?.globalScopeInfo.classScope?.classdefInfo
                if (cls != null) {
                    const pkg = entry.codeInfo?.package ?? ''
                    const qn = pkg.length > 0 ? `${pkg}.${cls.declarationNameId.name}` : cls.declarationNameId.name
                    if (qn === expr) {
                        const fsPath = tryGetNormalizedFsPath(entry.uri)
                        if (fsPath != null) {
                            return { status: 'resolved', uri: entry.uri, canonicalKey: entry.canonicalKey, fsPath }
                        }
                    }
                }
                for (const fn of entry.codeInfo?.globalScopeInfo.functionScopes.values() ?? []) {
                    const fnName = fn.functionScopeInfo?.declarationNameId.name
                    if (fn.isPublic && fnName != null) {
                        const pkg = entry.codeInfo?.package ?? ''
                        const qn = pkg.length > 0 ? `${pkg}.${fnName}` : fnName
                        if (qn === expr) {
                            const fsPath = tryGetNormalizedFsPath(entry.uri)
                            if (fsPath != null) {
                                return { status: 'resolved', uri: entry.uri, canonicalKey: entry.canonicalKey, fsPath }
                            }
                        }
                    }
                }
            }
            return { status: 'not_found' }
        }
    } as unknown as PathResolver

    const externalMetadataProvider: ExternalClassMetadataProvider | undefined =
        options.externalMetadata === null
            ? undefined
            : {
                getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
                    const map = options.externalMetadata ?? FRAMEWORK_METADATA
                    return map[className] ?? { status: 'not_found', className }
                }
            }

    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => ({
            namelengthmax: 63,
            keywords: new Set(['if', 'end', 'function']),
            matlabRelease: 'R2026b'
        }),
        probeSymbolCollisions: async () => []
    }

    const deps: NavigationSessionDependencies = {
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        workspaceIndexer,
        pathSynchronizer,
        pathResolver,
        externalMetadataProvider,
        renameEnvProvider
    }

    const documentManager = {
        get: (uri: string) => liveDocs.get(canonicalFileKey(toCanonicalFileUri(uri))),
        all: () => Array.from(liveDocs.values())
    } as unknown as TextDocuments<TextDocument>

    const provider = new TestImpactProvider(deps)

    const sourceRecordFor = (
        relPath: string,
        opts: { lifecycleState?: 'open' | 'closed', version?: number, text?: string } = {}
    ): NavigationSourceRecord => {
        const uri = uriFor(relPath)
        const key = canonicalFileKey(uri)
        const spec = specsByKey.get(key)
        const lifecycle = opts.lifecycleState ?? spec?.lifecycleState ?? 'closed'
        if (lifecycle === 'open') {
            const text = opts.text ?? liveDocs.get(key)?.getText() ?? spec?.source ?? ''
            return {
                uri,
                lifecycleState: 'open',
                openVersion: opts.version ?? liveDocs.get(key)?.version ?? spec?.openVersion ?? 1,
                textUtf8Sha256: sha256Hex(text)
            }
        }
        const fsPath = path.join(rootDir, relPath)
        const rawBytes = opts.text != null ? Buffer.from(opts.text, 'utf8') : fs.readFileSync(fsPath)
        return {
            uri,
            lifecycleState: 'closed',
            rawByteSha256: sha256Hex(rawBytes)
        }
    }

    return {
        rootDir,
        rootUri,
        fileInfoIndex,
        liveDocs,
        documentManager,
        deps,
        provider,
        uriFor,
        sourceRecordFor,
        bumpPathEpoch: () => { pathEpoch += 1 },
        mutateDiskFile: (relPath: string, newSource: string) => {
            const fsPath = path.join(rootDir, relPath)
            fs.writeFileSync(fsPath, newSource, 'utf8')
            const canonicalUri = toCanonicalFileUri(fsPath)
            const key = canonicalFileKey(canonicalUri)
            const spec = specsByKey.get(key)
            commitNavigationFixtureSource(fileInfoIndex, {
                uri: canonicalUri,
                rawSource: newSource,
                codeInfo: buildNavigationCodeInfo(newSource, {
                    pkg: spec?.pkg,
                    classDefFolder: spec?.classDefFolder != null ? uriFor(spec.classDefFolder) : undefined,
                    isExternalClassMethod: spec?.isExternalClassMethod,
                    parseEventsBlocks: true,
                    parseNestedFunctions: true
                }),
                lifecycleState: 'closed'
            })
            workspaceMutationEpoch += 1
        },
        cleanup: () => {
            sinon.restore()
            fs.rmSync(rootDir, { recursive: true, force: true })
        }
    }
}

function assertExactEntityClosure (result: Extract<TestImpactResult, { outcome: 'analyzed' }>): void {
    const defined = new Set<string>()
    for (const file of result.files) {
        for (const entity of file.entities) {
            assert.strictEqual(defined.has(entity.id), false, `Duplicate entity id ${entity.id}`)
            defined.add(entity.id)
        }
    }
    const referenced = new Set<string>()
    for (const sr of result.seedResults) {
        for (const id of sr.rootIds) referenced.add(id)
    }
    for (const sel of result.selections) {
        referenced.add(sel.suiteId)
        for (const id of sel.chainIds) referenced.add(id)
    }
    for (const gap of result.gaps) {
        const anchors = [
            gap.seedIndex != null ? 'seedIndex' : null,
            gap.entityId != null ? 'entityId' : null,
            gap.uri != null ? 'uri' : null
        ].filter(Boolean)
        assert.ok(anchors.length <= 1, `Gap has multiple anchors: ${JSON.stringify(gap)}`)
        if (gap.entityId != null) referenced.add(gap.entityId)
    }
    assert.deepStrictEqual([...referenced].sort(), [...defined].sort(), 'Entity closure mismatch')
}

function entityById (result: Extract<TestImpactResult, { outcome: 'analyzed' }>): Map<string, { uri: string, namePath: string, entityKind: string }> {
    const out = new Map<string, { uri: string, namePath: string, entityKind: string }>()
    for (const file of result.files) {
        for (const entity of file.entities) {
            out.set(entity.id, { uri: file.revision.uri, namePath: entity.namePath, entityKind: entity.entityKind })
        }
    }
    return out
}

describe('TestImpactEngine & protocol validation', () => {
    afterEach(() => {
        sinon.restore()
    })

    describe('parseTestImpactParams strict closed validation', () => {
        const validSource = { uri: 'file:///C:/repo/a.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }

        it('accepts valid file and named seeds with deduplicated sources', () => {
            const parsed = parseTestImpactParams({
                sources: [validSource],
                seeds: [
                    { kind: 'file', sourceId: 0 },
                    { kind: 'name', sourceId: 0, selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'foo' }] } }
                ],
                maxDepth: 4,
                maxNodes: 128
            })
            assert.strictEqual(parsed.sources.length, 1)
            assert.strictEqual(parsed.seeds.length, 2)
        })

        for (const [label, raw] of [
            ['empty sources', { sources: [], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 4, maxNodes: 128 }],
            ['empty seeds', { sources: [validSource], seeds: [], maxDepth: 4, maxNodes: 128 }],
            ['duplicate source key', { sources: [validSource, { ...validSource }], seeds: [{ kind: 'file', sourceId: 0 }, { kind: 'file', sourceId: 1 }], maxDepth: 4, maxNodes: 128 }],
            ['unreferenced source', { sources: [validSource, { ...validSource, uri: 'file:///C:/repo/b.m' }], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 4, maxNodes: 128 }],
            ['out of range sourceId', { sources: [validSource], seeds: [{ kind: 'file', sourceId: 1 }], maxDepth: 4, maxNodes: 128 }],
            ['maxDepth > 12', { sources: [validSource], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 13, maxNodes: 128 }],
            ['maxNodes < 1', { sources: [validSource], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 4, maxNodes: 0 }],
            ['maxNodes > 1024', { sources: [validSource], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 4, maxNodes: 1025 }],
            ['extra top-level key', { sources: [validSource], seeds: [{ kind: 'file', sourceId: 0 }], maxDepth: 4, maxNodes: 128, extra: true }]
        ] as const) {
            it(`rejects ${label} with InvalidParams`, () => {
                assert.throws(
                    () => parseTestImpactParams(raw),
                    (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
                )
            })
        }
    })

    it('resolves Invoice (billing.TestCase) and control (billing.Record) identically to InvoiceTest/testInvoice at distance 1', async () => {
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

        for (const [baseName, baseFile] of [
            ['TestCase', '+billing/TestCase.m'],
            ['Record', '+billing/Record.m']
        ] as const) {
            const h = createHarness([
                { relPath: baseFile, source: `classdef ${baseName}\nend\n`, pkg: 'billing' },
                { relPath: 'Invoice.m', source: `classdef Invoice < billing.${baseName}\nend\n` },
                { relPath: 'InvoiceTest.m', source: invoiceTestSrc }
            ])
            try {
                // Named seed
                const named = await h.provider.handleResolveTestImpactRequest({
                    sources: [h.sourceRecordFor('Invoice.m')],
                    seeds: [{
                        kind: 'name',
                        sourceId: 0,
                        selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'Invoice' }] }
                    }],
                    maxDepth: 4,
                    maxNodes: 128
                }, h.documentManager)

                assert.strictEqual(named.outcome, 'analyzed')
                assertExactEntityClosure(named)
                assert.deepStrictEqual(named.gaps, [])
                assert.strictEqual(named.analyzedNonTestCount, 1)
                assert.strictEqual(named.selections.length, 1)
                const sel = named.selections[0]
                assert.strictEqual(sel.kind, 'unittest_method')
                assert.strictEqual(sel.procedure, 'testInvoice')
                assert.strictEqual(sel.runnable, true)
                assert.strictEqual(sel.chainIds.length, 2)
                const entities = entityById(named)
                assert.strictEqual(entities.get(sel.suiteId)?.uri, h.uriFor('InvoiceTest.m'))
                assert.strictEqual(entities.get(sel.chainIds[0])?.namePath, 'Invoice')
                assert.strictEqual(entities.get(sel.chainIds[1])?.namePath, 'InvoiceTest/testInvoice')

                // Whole-file seed produces the exact same target
                const whole = await h.provider.handleResolveTestImpactRequest({
                    sources: [h.sourceRecordFor('Invoice.m')],
                    seeds: [{ kind: 'file', sourceId: 0 }],
                    maxDepth: 4,
                    maxNodes: 128
                }, h.documentManager)
                assert.strictEqual(whole.outcome, 'analyzed')
                assertExactEntityClosure(whole)
                assert.deepStrictEqual(whole.gaps, [])
                assert.strictEqual(whole.selections.length, 1)
                assert.strictEqual(whole.selections[0].procedure, 'testInvoice')
                assert.strictEqual(whole.selections[0].chainIds.length, 2)
            } finally {
                h.cleanup()
            }
        }
    })

    it('traces two-hop helper -> wrapper -> WrapperTest/testWrapper at distance 2', async () => {
        const h = createHarness([
            { relPath: 'helper.m', source: 'function y = helper(x)\n    y = x + 1;\nend\n' },
            { relPath: 'wrapper.m', source: 'function y = wrapper(x)\n    y = helper(x);\nend\n' },
            {
                relPath: 'WrapperTest.m',
                source: [
                    'classdef WrapperTest < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        function testWrapper(tc)',
                    '            tc.verifyEqual(wrapper(1), 2);',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            const res = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('helper.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.deepStrictEqual(res.gaps, [])
            assert.strictEqual(res.selections.length, 1)
            const sel = res.selections[0]
            assert.strictEqual(sel.kind, 'unittest_method')
            assert.strictEqual(sel.procedure, 'testWrapper')
            assert.strictEqual(sel.chainIds.length, 3)
            const entities = entityById(res)
            assert.deepStrictEqual(
                sel.chainIds.map(id => entities.get(id)?.namePath),
                ['helper', 'wrapper', 'WrapperTest/testWrapper']
            )

            // A direct seed takes precedence over a longer path through the first seed.
            const shared = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('helper.m'), h.sourceRecordFor('wrapper.m')],
                seeds: [
                    { kind: 'file', sourceId: 0 },
                    { kind: 'file', sourceId: 1 },
                    { kind: 'name', sourceId: 1, selector: { kind: 'namePath', segments: [{ name: 'wrapper' }], matchMode: 'exact' } }
                ],
                maxDepth: 1,
                maxNodes: 3
            }, h.documentManager)
            assert.strictEqual(shared.outcome, 'analyzed')
            assertExactEntityClosure(shared)
            // The method is reachable. Its suite is open to subclasses beyond the depth limit.
            assert.deepStrictEqual(shared.gaps, [
                { stage: 'budget', code: 'max_depth_reached', entityId: shared.selections[0].suiteId }
            ])
            assert.strictEqual(shared.visitedSymbolCount, 3)
            assert.strictEqual(shared.analyzedNonTestCount, 2)
            assert.deepStrictEqual(shared.seedResults[1].rootIds, shared.seedResults[2].rootIds)
            assert.strictEqual(shared.selections.length, 1)
            const chain = shared.selections[0].chainIds
            assert.strictEqual(chain[0], shared.seedResults[1].rootIds[0])
            const sharedEntities = entityById(shared)
            assert.deepStrictEqual(chain.map(id => sharedEntities.get(id)?.namePath), ['wrapper', 'WrapperTest/testWrapper'])
        } finally {
            h.cleanup()
        }
    })

    it('keeps indirect callers and unrelated import gaps across hops and refreshes edited files', async () => {
        const h = createHarness([
            { relPath: 'helper.m', source: 'function y = helper(x)\n    y = x + 1;\nend\n' },
            { relPath: 'wrapper.m', source: 'function y = wrapper(x)\n    y = helper(x);\nend\n' },
            { relPath: 'test_indirect.m', source: "y = feval('wrapper', 1);\nassert(y == 2);\n" },
            { relPath: 'setup.m', source: 'function setup()\n    clear import\nend\n' }
        ])
        try {
            const trace = async (): Promise<TestImpactResult> => await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('helper.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 16
            }, h.documentManager)
            const result = await trace()
            assert.strictEqual(result.outcome, 'analyzed')
            assert.deepStrictEqual(result.gaps, [
                { stage: 'references', code: 'unresolved_candidate', uri: h.uriFor('setup.m') }
            ])
            assert.strictEqual(result.selections.length, 1)
            const entities = entityById(result)
            assert.deepStrictEqual(result.selections[0].chainIds.map(id => entities.get(id)?.uri), [
                h.uriFor('helper.m'), h.uriFor('wrapper.m'), h.uriFor('test_indirect.m')
            ])

            h.mutateDiskFile('setup.m', 'function setup()\nend\n')
            h.mutateDiskFile('test_indirect.m', 'assert(helper(1) == 2);\n')
            const revised = await trace()
            assert.strictEqual(revised.outcome, 'analyzed')
            assert.deepStrictEqual(revised.gaps, [])
            assert.strictEqual(revised.selections.length, 1)
            assert.strictEqual(revised.selections[0].chainIds.length, 2)
        } finally {
            h.cleanup()
        }
    })

    it('preserves dynamic gaps and literal test edges around an edited dispatch file', async () => {
        const h = createHarness([
            { relPath: 'helper.m', source: 'function y = helper(x)\n    y = x;\nend\n' },
            { relPath: 'other.m', source: 'function y = other(x)\n    y = x;\nend\n' },
            { relPath: 'test_a.m', source: "assert(feval('helper', 1) == 1);\n" },
            { relPath: 'test_b.m', source: 'value = feval(getenv("ENTRY_POINT"), 1);\n' },
            { relPath: 'test_c.m', source: "assert(feval('other', 1) == 1);\nassert(feval('helper', 1) == 1);\n" }
        ])
        try {
            const trace = async (): Promise<TestImpactResult> => await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('helper.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 16
            }, h.documentManager)
            const first = await trace()
            assert.strictEqual(first.outcome, 'analyzed')
            assert.deepStrictEqual(first.gaps, [
                { stage: 'references', code: 'unresolved_candidate', uri: h.uriFor('test_b.m') }
            ])
            assert.strictEqual(first.selections.length, 2)
            assert.deepStrictEqual(await trace(), first)

            h.mutateDiskFile('test_b.m', "assert(feval('helper', 2) == 2);\n")
            const revised = await trace()
            assert.strictEqual(revised.outcome, 'analyzed')
            assert.deepStrictEqual(revised.gaps, [])
            const entities = entityById(revised)
            assert.deepStrictEqual(revised.selections.map(s => entities.get(s.suiteId)?.uri), [
                h.uriFor('test_a.m'), h.uriFor('test_b.m'), h.uriFor('test_c.m')
            ])
        } finally {
            h.cleanup()
        }
    })

    it('follows the selected target across repeated searches and a changed indirect caller', async () => {
        const h = createHarness([
            { relPath: 'left.m', source: 'function y = left(x)\n    y = x;\nend\n' },
            { relPath: 'right.m', source: 'function y = right(x)\n    y = x;\nend\n' },
            { relPath: 'test_a.m', source: "assert(feval('left', 1) == 1);\n" },
            { relPath: 'test_b.m', source: 'assert(right(2) == 2);\n' }
        ])
        try {
            const suites = async (seed: string): Promise<Array<string | undefined>> => {
                const result = await h.provider.handleResolveTestImpactRequest({
                    sources: [h.sourceRecordFor(seed)],
                    seeds: [{ kind: 'file', sourceId: 0 }],
                    maxDepth: 4,
                    maxNodes: 16
                }, h.documentManager)
                assert.strictEqual(result.outcome, 'analyzed')
                assert.deepStrictEqual(result.gaps, [])
                const entities = entityById(result)
                return result.selections.map(s => entities.get(s.suiteId)?.uri).sort()
            }
            assert.deepStrictEqual(await suites('left.m'), [h.uriFor('test_a.m')])
            assert.deepStrictEqual(await suites('right.m'), [h.uriFor('test_b.m')])
            h.mutateDiskFile('test_a.m', "assert(feval('right', 1) == 1);\n")
            assert.deepStrictEqual(await suites('right.m'), [h.uriFor('test_a.m'), h.uriFor('test_b.m')])
            assert.deepStrictEqual(await suites('left.m'), [])
        } finally {
            h.cleanup()
        }
    })

    it('traces successive indirect calls through an open wrapper with incomplete workspace coverage', async () => {
        const h = createHarness([
            { relPath: 'inner.m', source: 'function y = inner(x)\n    y = x;\nend\n' },
            {
                relPath: 'outer.m',
                source: "function y = outer(x)\n    y = feval('inner', x);\nend\n",
                diskSource: 'function y = outer(x)\n    y = x;\nend\n',
                lifecycleState: 'open',
                openVersion: 2
            },
            { relPath: 'test_outer.m', source: "assert(feval('outer', 1) == 1);\n" },
            { relPath: 'broken.m', source: 'function broken(\n', markFailed: 'syntax error' },
            { relPath: 'huge.m', source: 'function huge()\nend\n', markSkipped: 'too large' }
        ])
        try {
            const result = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('inner.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 16
            }, h.documentManager)
            assert.strictEqual(result.outcome, 'analyzed')
            assert.deepStrictEqual(result.failedFiles, [h.uriFor('broken.m')])
            assert.deepStrictEqual(result.skippedFiles, [h.uriFor('huge.m')])
            const entities = entityById(result)
            assert.deepStrictEqual(result.selections.map(s => s.chainIds.map(id => entities.get(id)?.uri)), [
                [h.uriFor('inner.m'), h.uriFor('outer.m'), h.uriFor('test_outer.m')]
            ])
        } finally {
            h.cleanup()
        }
    })

    it('retains shared roots and seed diagnostics after exhausting the distinct node budget', async () => {
        const h = createHarness([{
            relPath: 'outer.m',
            source: 'function outer()\n    helper();\nend\nfunction helper()\nend\n'
        }])
        try {
            const helper = { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'helper' }] } as const
            const res = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('outer.m')],
                seeds: [
                    { kind: 'name', sourceId: 0, selector: helper },
                    { kind: 'file', sourceId: 0 },
                    { kind: 'name', sourceId: 0, selector: helper },
                    { kind: 'name', sourceId: 0, selector: { ...helper, segments: [{ name: 'missing' }] } }
                ],
                maxDepth: 1,
                maxNodes: 1
            }, h.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.strictEqual(res.visitedSymbolCount, 1)
            const [named, file, alias, missing] = res.seedResults
            assert.strictEqual(named.rootIds.length, 1)
            assert.deepStrictEqual(file.rootIds, named.rootIds)
            assert.deepStrictEqual(alias.rootIds, named.rootIds)
            assert.deepStrictEqual(missing.rootIds, [])
            assert.deepStrictEqual(res.gaps.filter(g => g.seedIndex != null), [
                { stage: 'budget', code: 'max_nodes_reached', seedIndex: 1 },
                { stage: 'seed', code: 'unresolved_seed', seedIndex: 3 }
            ])
        } finally {
            h.cleanup()
        }
    })

    it('keeps method selections at the depth limit when the suite was already expanded', async () => {
        const h = createHarness([
            { relPath: 'helper.m', source: 'function helper()\nend\n' },
            {
                relPath: 'BaseTest.m',
                source: 'classdef BaseTest < matlab.unittest.TestCase\n    methods (Test)\n        function testHelper(tc)\n            helper();\n        end\n    end\nend\n'
            },
            { relPath: 'ChildTest.m', source: 'classdef ChildTest < BaseTest\nend\n' }
        ])
        try {
            const res = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('BaseTest.m'), h.sourceRecordFor('helper.m')],
                seeds: [
                    { kind: 'name', sourceId: 0, selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'BaseTest' }] } },
                    { kind: 'file', sourceId: 1 }
                ],
                maxDepth: 1,
                maxNodes: 4
            }, h.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            const entities = entityById(res)
            assert.deepStrictEqual(res.selections.map(s => entities.get(s.chainIds[s.chainIds.length - 1])?.namePath), [
                'BaseTest', 'BaseTest/testHelper', 'ChildTest'
            ])
            assert.deepStrictEqual(res.gaps, [])
        } finally {
            h.cleanup()
        }
    })

    it('retains abstract TestCase with runnable=false and propagates to concrete descendant with runnable=true', async () => {
        const h = createHarness([
            {
                relPath: 'AbstractBaseTest.m',
                source: [
                    'classdef (Abstract) AbstractBaseTest < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        function testShared(tc)',
                    '            disp(tc);',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'ConcreteChildTest.m',
                source: 'classdef ConcreteChildTest < AbstractBaseTest\nend\n'
            }
        ])
        try {
            const res = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('AbstractBaseTest.m')],
                seeds: [{
                    kind: 'name',
                    sourceId: 0,
                    selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'AbstractBaseTest' }, { name: 'testShared' }] }
                }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.deepStrictEqual(res.gaps, [])
            assert.strictEqual(res.selections.length, 2)
            const entities = entityById(res)
            const bySuite = new Map(res.selections.map(s => [entities.get(s.suiteId)?.namePath, s]))
            assert.strictEqual(bySuite.get('AbstractBaseTest')?.runnable, false)
            assert.strictEqual(bySuite.get('AbstractBaseTest')?.kind, 'unittest_method')
            assert.strictEqual(bySuite.get('AbstractBaseTest')?.procedure, 'testShared')
            assert.strictEqual(bySuite.get('ConcreteChildTest')?.runnable, true)
            assert.strictEqual(bySuite.get('ConcreteChildTest')?.kind, 'unittest_class')
        } finally {
            h.cleanup()
        }
    })

    it('does not emit spurious max_depth_reached on a Sealed TestCase at depth === maxDepth', async () => {
        const h = createHarness([
            {
                relPath: 'SealedSuite.m',
                source: [
                    'classdef (Sealed) SealedSuite < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        function testSealed(tc)',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            const res = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('SealedSuite.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 0,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.deepStrictEqual(res.gaps, [])
            assert.strictEqual(res.selections.length, 2) // class + testSealed method
        } finally {
            h.cleanup()
        }
    })

    it('reports analyzedNonTestCount=0 with unsupported_symbol for sole Worker/compute and Event seeds, and traces private/ helpers', async () => {
        const h = createHarness([
            {
                relPath: 'Worker.m',
                source: [
                    'classdef Worker',
                    '    events',
                    '        Changed',
                    '    end',
                    '    methods',
                    '        function y = compute(obj, x)',
                    '            y = x + 1;',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'RunnerTest.m',
                source: [
                    'classdef RunnerTest < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        function testRunner(tc)',
                    '            w = Worker();',
                    '            tc.verifyNotEmpty(w);',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'private/privHelper.m',
                source: 'function y = privHelper(x)\n    y = x * 2;\nend\n'
            },
            {
                relPath: 'pubCaller.m',
                source: 'function y = pubCaller(x)\n    y = privHelper(x);\nend\n'
            },
            {
                relPath: 'PubCallerTest.m',
                source: [
                    'classdef PubCallerTest < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        function testPub(tc)',
                    '            tc.verifyEqual(pubCaller(2), 4);',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            // Sole public instance method -> analyzedNonTestCount = 0 + unsupported_symbol
            const computeOnly = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('Worker.m')],
                seeds: [{
                    kind: 'name',
                    sourceId: 0,
                    selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'Worker' }, { name: 'compute' }] }
                }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(computeOnly.outcome, 'analyzed')
            assertExactEntityClosure(computeOnly)
            assert.strictEqual(computeOnly.analyzedNonTestCount, 0)
            assert.strictEqual(computeOnly.selections.length, 0)
            assert.ok(computeOnly.gaps.some(g => g.code === 'unsupported_symbol'))

            // Sole Event seed -> analyzedNonTestCount = 0 + unsupported_symbol (never silent complete)
            const eventOnly = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('Worker.m')],
                seeds: [{
                    kind: 'name',
                    sourceId: 0,
                    selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'Worker' }, { name: 'Changed' }] }
                }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(eventOnly.outcome, 'analyzed')
            assertExactEntityClosure(eventOnly)
            assert.strictEqual(eventOnly.analyzedNonTestCount, 0)
            assert.strictEqual(eventOnly.selections.length, 0)
            assert.ok(eventOnly.gaps.some(g => g.code === 'unsupported_symbol'))

            // Whole-file Worker.m finds RunnerTest while preserving Worker/compute gap
            const workerFile = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('Worker.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(workerFile.outcome, 'analyzed')
            assertExactEntityClosure(workerFile)
            assert.strictEqual(workerFile.analyzedNonTestCount, 1)
            assert.strictEqual(workerFile.selections.length, 1)
            assert.strictEqual(workerFile.selections[0].procedure, 'testRunner')
            assert.ok(workerFile.gaps.some(g => g.code === 'unsupported_symbol'))

            // private/ helper function traces cleanly via RequestType.References
            const privRes = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('private/privHelper.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(privRes.outcome, 'analyzed')
            assertExactEntityClosure(privRes)
            assert.deepStrictEqual(privRes.gaps, [])
            assert.strictEqual(privRes.selections.length, 1)
            assert.strictEqual(privRes.selections[0].procedure, 'testPub')
        } finally {
            h.cleanup()
        }
    })

    it('handles empty files, named test scripts, production scripts, broken/skipped sibling seeds, and disabled indexing', async () => {
        const h = createHarness([
            { relPath: 'empty.m', source: '% comment only\n' },
            { relPath: 'test_smoke.m', source: 'x = 1;\nassert(x == 1);\n' },
            { relPath: 'prodScript.m', source: 'y = 1;\nfunction localHelper()\n    z = 2;\nend\n' },
            { relPath: 'broken.m', source: 'function broken(\n', markFailed: 'syntax error' },
            { relPath: 'huge.m', source: 'function huge()\nend\n', markSkipped: 'too large' },
            { relPath: 'good.m', source: 'function y = good(x)\n    y = x;\nend\n' },
            {
                relPath: 'GoodTest.m',
                source: 'classdef GoodTest < matlab.unittest.TestCase\n    methods (Test)\n        function testGood(tc)\n            tc.verifyEqual(good(1), 1);\n        end\n    end\nend\n'
            }
        ])
        try {
            const batch = await h.provider.handleResolveTestImpactRequest({
                sources: [
                    h.sourceRecordFor('empty.m'),
                    h.sourceRecordFor('test_smoke.m'),
                    h.sourceRecordFor('prodScript.m'),
                    h.sourceRecordFor('broken.m'),
                    h.sourceRecordFor('huge.m'),
                    h.sourceRecordFor('good.m')
                ],
                seeds: [
                    { kind: 'file', sourceId: 0 },
                    { kind: 'file', sourceId: 1 },
                    { kind: 'file', sourceId: 2 },
                    { kind: 'file', sourceId: 3 },
                    { kind: 'file', sourceId: 4 },
                    { kind: 'file', sourceId: 5 }
                ],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)

            assert.strictEqual(batch.outcome, 'analyzed')
            assertExactEntityClosure(batch)
            assert.strictEqual(batch.seedResults.length, 6)
            assert.ok(batch.gaps.some(g => g.stage === 'seed' && g.code === 'no_symbols_in_file' && g.seedIndex === 0))
            assert.ok(batch.gaps.some(g => g.stage === 'seed' && g.code === 'unsupported_script' && g.seedIndex === 2))
            assert.ok(batch.gaps.some(g => g.stage === 'seed' && g.code === 'seed_failed' && g.seedIndex === 3))
            assert.ok(batch.gaps.some(g => g.stage === 'seed' && g.code === 'seed_skipped_size_limit' && g.seedIndex === 4))
            assert.ok(batch.failedFiles.includes(h.uriFor('broken.m')))
            assert.ok(batch.skippedFiles.includes(h.uriFor('huge.m')))
            assert.strictEqual(batch.seedResults[1].rootIds.length, 1) // test_smoke file entity
            assert.ok(batch.selections.some(s => s.kind === 'test_file' && s.runnable))
            assert.ok(batch.selections.some(s => s.kind === 'unittest_method' && s.procedure === 'testGood'))
        } finally {
            h.cleanup()
        }

        // Disabled indexing -> outcome: unsupported, code: indexing_disabled
        const hDisabled = createHarness(
            [{ relPath: 'a.m', source: 'function a()\nend\n' }],
            { indexWorkspace: false }
        )
        try {
            const res = await hDisabled.provider.handleResolveTestImpactRequest({
                sources: [hDisabled.sourceRecordFor('a.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, hDisabled.documentManager)
            assert.deepStrictEqual(res, { outcome: 'unsupported', code: 'indexing_disabled' })
        } finally {
            hDisabled.cleanup()
        }
    })

    it('rejects second-seed drift with ContentModified even on simultaneous dependency change, retries once on dependency change, and honors cancellation', async () => {
        // 1. Dependency change retries once and succeeds
        let attempts = 0
        const hRetry = createHarness(
            [
                { relPath: 'a.m', source: 'function y = a(x)\n    y = x;\nend\n' },
                { relPath: 'ATest.m', source: 'classdef ATest < matlab.unittest.TestCase\n    methods (Test)\n        function testA(tc)\n            tc.verifyEqual(a(1), 1);\n        end\n    end\nend\n' }
            ],
            {
                onEnsurePathReady: call => {
                    if (call === 1) {
                        hRetry.mutateDiskFile('ATest.m', 'classdef ATest < matlab.unittest.TestCase\n    methods (Test)\n        function testA(tc)\n            tc.verifyEqual(a(2), 2);\n        end\n    end\nend\n')
                    }
                }
            }
        )
        try {
            const res = await resolveMatlabTestImpact(
                parseTestImpactParams({
                    sources: [hRetry.sourceRecordFor('a.m')],
                    seeds: [{ kind: 'file', sourceId: 0 }],
                    maxDepth: 4,
                    maxNodes: 128
                }),
                hRetry.deps,
                hRetry.documentManager,
                { onAttempt: () => { attempts += 1 } }
            )
            assert.strictEqual(res.outcome, 'analyzed')
            assert.strictEqual(attempts, 2)
            assert.strictEqual(res.selections.length, 1)
        } finally {
            hRetry.cleanup()
        }

        // 2. Second seed drift + simultaneous dependency change -> ContentModified with NO retry
        let seedDriftAttempts = 0
        const hSeedDrift = createHarness(
            [
                { relPath: 'first.m', source: 'function y = first(x)\n    y = x;\nend\n' },
                { relPath: 'second.m', source: 'function y = second(x)\n    y = x;\nend\n' },
                { relPath: 'dep.m', source: 'function y = dep(x)\n    y = first(x);\nend\n' }
            ],
            {
                onEnsurePathReady: call => {
                    if (call === 1) {
                        // Mutate both dependency AND second seed simultaneously
                        hSeedDrift.mutateDiskFile('dep.m', 'function y = dep(x)\n    y = first(x) + 1;\nend\n')
                        hSeedDrift.mutateDiskFile('second.m', 'function y = second(x)\n    y = x + 99;\nend\n')
                    }
                }
            }
        )
        try {
            await assert.rejects(
                async () => await resolveMatlabTestImpact(
                    parseTestImpactParams({
                        sources: [hSeedDrift.sourceRecordFor('first.m'), hSeedDrift.sourceRecordFor('second.m')],
                        seeds: [
                            { kind: 'file', sourceId: 0 },
                            { kind: 'file', sourceId: 1 }
                        ],
                        maxDepth: 4,
                        maxNodes: 128
                    }),
                    hSeedDrift.deps,
                    hSeedDrift.documentManager,
                    { onAttempt: () => { seedDriftAttempts += 1 } }
                ),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
            assert.strictEqual(seedDriftAttempts, 1)
        } finally {
            hSeedDrift.cleanup()
        }

        // 3. Cancellation throws RequestCancelled
        const hCancel = createHarness([{ relPath: 'a.m', source: 'function a()\nend\n' }])
        try {
            const cts = new CancellationTokenSource()
            cts.cancel()
            await assert.rejects(
                async () => await hCancel.provider.handleResolveTestImpactRequest(
                    {
                        sources: [hCancel.sourceRecordFor('a.m')],
                        seeds: [{ kind: 'file', sourceId: 0 }],
                        maxDepth: 4,
                        maxNodes: 128
                    },
                    hCancel.documentManager,
                    { cancellationToken: cts.token }
                ),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
            )
        } finally {
            hCancel.cleanup()
        }
    })

    it('resolves @FolderTest/testProto.m nested helper to @FolderTest/FolderTest.m suite while preserving physical chainIds', async () => {
        const h = createHarness([
            { relPath: 'coreOp.m', source: 'function y = coreOp(x)\n    y = x + 1;\nend\n' },
            {
                relPath: '@FolderTest/FolderTest.m',
                classDefFolder: '@FolderTest',
                source: [
                    'classdef FolderTest < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        testProto(tc)',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: '@FolderTest/testProto.m',
                classDefFolder: '@FolderTest',
                isExternalClassMethod: true,
                source: [
                    'function testProto(tc)',
                    '    runNested();',
                    '    function runNested()',
                    '        coreOp(1);',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            const res = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('coreOp.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.deepStrictEqual(res.gaps, [])
            assert.strictEqual(res.selections.length, 1)
            const sel = res.selections[0]
            assert.strictEqual(sel.kind, 'unittest_method')
            assert.strictEqual(sel.procedure, 'testProto')
            assert.strictEqual(sel.runnable, true)
            const entities = entityById(res)
            assert.strictEqual(entities.get(sel.suiteId)?.uri, h.uriFor('@FolderTest/FolderTest.m'))
            assert.strictEqual(entities.get(sel.chainIds[sel.chainIds.length - 1])?.uri, h.uriFor('@FolderTest/testProto.m'))
        } finally {
            h.cleanup()
        }
    })

    it('handles converging diamond callers, recursion, open buffer differing from disk, and maxNodes cut frontier', async () => {
        const h = createHarness([
            {
                relPath: 'leaf.m',
                source: 'function y = leaf(x)\n    y = x + 1;\nend\n',
                diskSource: 'function y = leaf(x)\n    y = x;\nend\n',
                lifecycleState: 'open',
                openVersion: 3
            },
            { relPath: 'left.m', source: 'function y = left(x)\n    y = leaf(x) + right(x);\nend\n' },
            { relPath: 'right.m', source: 'function y = right(x)\n    y = leaf(x) + left(x);\nend\n' },
            {
                relPath: 'DiamondTest.m',
                source: [
                    'classdef DiamondTest < matlab.unittest.TestCase',
                    '    methods (Test)',
                    '        function testDiamond(tc)',
                    '            tc.verifyNotEmpty(left(1) + right(1));',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            // Full run deduplicates converging callers and handles mutual recursion without looping
            const full = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('leaf.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(full.outcome, 'analyzed')
            assertExactEntityClosure(full)
            assert.deepStrictEqual(full.gaps, [])
            assert.strictEqual(full.selections.length, 1)
            assert.strictEqual(full.selections[0].procedure, 'testDiamond')
            assert.strictEqual(full.selections[0].chainIds.length, 3)

            // Tight maxNodes=2 stops traversal and reports max_nodes_reached
            const tight = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('leaf.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 2
            }, h.documentManager)
            assert.strictEqual(tight.outcome, 'analyzed')
            assertExactEntityClosure(tight)
            assert.strictEqual(tight.visitedSymbolCount, 2)
            assert.ok(tight.gaps.some(g => g.stage === 'budget' && g.code === 'max_nodes_reached'))
        } finally {
            h.cleanup()
        }
    })

    it('retries cleanly alongside unchanged failed/skipped seeds, reports all capped seeds, checks Event before maxDepth, and returns matlab_unavailable cleanly', async () => {
        // 1. Dependency retry alongside unchanged broken/skipped sibling seeds does NOT falsely throw ContentModified
        let retryAttempts = 0
        const hRetryBroken = createHarness(
            [
                { relPath: 'broken.m', source: 'function broken(\n', markFailed: 'syntax error' },
                { relPath: 'ok.m', source: 'function y = ok(x)\n    y = x;\nend\n' },
                { relPath: 'OkTest.m', source: 'classdef OkTest < matlab.unittest.TestCase\n    methods (Test)\n        function testOk(tc)\n            tc.verifyEqual(ok(1), 1);\n        end\n    end\nend\n' }
            ],
            {
                onEnsurePathReady: call => {
                    if (call === 1) {
                        hRetryBroken.mutateDiskFile('OkTest.m', 'classdef OkTest < matlab.unittest.TestCase\n    methods (Test)\n        function testOk(tc)\n            tc.verifyEqual(ok(2), 2);\n        end\n    end\nend\n')
                    }
                }
            }
        )
        try {
            const res = await resolveMatlabTestImpact(
                parseTestImpactParams({
                    sources: [hRetryBroken.sourceRecordFor('broken.m'), hRetryBroken.sourceRecordFor('ok.m')],
                    seeds: [{ kind: 'file', sourceId: 0 }, { kind: 'file', sourceId: 1 }],
                    maxDepth: 4,
                    maxNodes: 128
                }),
                hRetryBroken.deps,
                hRetryBroken.documentManager,
                { onAttempt: () => { retryAttempts += 1 } }
            )
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.strictEqual(retryAttempts, 2)
            assert.ok(res.gaps.some(g => g.stage === 'seed' && g.code === 'seed_failed' && g.seedIndex === 0))
            assert.strictEqual(res.selections.length, 1)
            assert.strictEqual(res.selections[0].procedure, 'testOk')
        } finally {
            hRetryBroken.cleanup()
        }

        // 2. Seed cap across 3 seeds records max_nodes_reached for EVERY skipped seed (indices 1 and 2)
        //    and Event at maxDepth=0 reports unsupported_symbol (not max_depth_reached)
        const hCap = createHarness([
            { relPath: 's0.m', source: 'function s0()\nend\n' },
            { relPath: 's1.m', source: 'function s1()\nend\n' },
            { relPath: 's2.m', source: 'function s2()\nend\n' },
            { relPath: 'Ev.m', source: 'classdef Ev\n    events\n        Ping\n    end\nend\n' }
        ])
        try {
            const capped = await hCap.provider.handleResolveTestImpactRequest({
                sources: [hCap.sourceRecordFor('s0.m'), hCap.sourceRecordFor('s1.m'), hCap.sourceRecordFor('s2.m')],
                seeds: [
                    { kind: 'file', sourceId: 0 },
                    { kind: 'file', sourceId: 1 },
                    { kind: 'file', sourceId: 2 }
                ],
                maxDepth: 4,
                maxNodes: 1
            }, hCap.documentManager)
            assert.strictEqual(capped.outcome, 'analyzed')
            assertExactEntityClosure(capped)
            const cappedSeedIndices = capped.gaps
                .filter(g => g.stage === 'budget' && g.code === 'max_nodes_reached')
                .map(g => g.seedIndex)
                .sort()
            assert.deepStrictEqual(cappedSeedIndices, [1, 2])

            const evDepth0 = await hCap.provider.handleResolveTestImpactRequest({
                sources: [hCap.sourceRecordFor('Ev.m')],
                seeds: [{
                    kind: 'name',
                    sourceId: 0,
                    selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'Ev' }, { name: 'Ping' }] }
                }],
                maxDepth: 0,
                maxNodes: 128
            }, hCap.documentManager)
            assert.strictEqual(evDepth0.outcome, 'analyzed')
            assertExactEntityClosure(evDepth0)
            assert.ok(evDepth0.gaps.some(g => g.code === 'unsupported_symbol'))
            assert.strictEqual(evDepth0.gaps.some(g => g.code === 'max_depth_reached'), false)
        } finally {
            hCap.cleanup()
        }

        // 3. matlab_unavailable returns unsupported without throwing ContentModified
        const hUnavail = createHarness(
            [{ relPath: 'a.m', source: 'function a()\nend\n' }],
            { matlabAvailable: false }
        )
        try {
            const unavailRes = await hUnavail.provider.handleResolveTestImpactRequest({
                sources: [{ uri: 'file:///C:/nonexistent/a.m', lifecycleState: 'closed', rawByteSha256: 'a'.repeat(64) }],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, hUnavail.documentManager)
            assert.deepStrictEqual(unavailRes, { outcome: 'unsupported', code: 'matlab_unavailable' })
        } finally {
            hUnavail.cleanup()
        }
    })

    it('keeps cross-file hierarchy gap reasons anchor-scoped without leaking other class names, and tolerates unchanged terminal seed re-indexing during workspace settlement', async () => {
        // 1. Cross-file redaction hygiene:
        //    - Admitted PublicBase with subclass SecretSub having undetermined AllowedSubclasses -> unverified_implementation on PublicBase must not leak SecretSub.
        //    - Admitted PublicSub < SecretBase (undetermined AllowedSubclasses) -> unknown_hierarchy_legality must be anchored to SecretBase.m URI, not PublicSub entity.
        //    - Admitted StaticBase.ping with SecretCycleA <-> SecretCycleB -> inheritance unresolved_candidate on StaticBase.m must not leak SecretCycleA/SecretCycleB.
        const h = createHarness([
            {
                relPath: 'PublicBase.m',
                source: [
                    'classdef PublicBase',
                    '    methods (Static)',
                    '        function y = ping()',
                    '            y = 1;',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'ignored/SecretSub.m',
                source: [
                    'classdef (AllowedSubclasses = unknownFlag) SecretSub < PublicBase',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'ignored/SecretBase.m',
                source: [
                    'classdef (AllowedSubclasses = unknownFlag) SecretBase < matlab.unittest.TestCase',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'PublicSub.m',
                source: [
                    'classdef PublicSub < SecretBase',
                    '    methods (Test)',
                    '        function testSub(tc)',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            const baseRes = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('PublicBase.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(baseRes.outcome, 'analyzed')
            assertExactEntityClosure(baseRes)
            const baseEntities = entityById(baseRes)
            const unverifiedGaps = baseRes.gaps.filter(g => g.code === 'unverified_implementation')
            assert.ok(unverifiedGaps.length > 0)
            let sawBaseAnchoredGap = false
            for (const g of baseRes.gaps) {
                assert.strictEqual('reason' in g, false, 'v56 TestImpactGap must not serialize wire reason prose')
            }
            for (const g of unverifiedGaps) {
                const anchorUri = g.entityId != null ? baseEntities.get(g.entityId)?.uri : g.uri
                if (anchorUri === h.uriFor('PublicBase.m')) {
                    sawBaseAnchoredGap = true
                } else {
                    // Any gap for SecretSub must be anchored to ignored/SecretSub.m so project admission redacts it
                    assert.strictEqual(anchorUri, h.uriFor('ignored/SecretSub.m'))
                }
            }
            assert.ok(sawBaseAnchoredGap)
            const inhCandidateGaps = baseRes.gaps.filter(g => g.code === 'unresolved_candidate' && g.uri === h.uriFor('PublicBase.m'))
            assert.ok(inhCandidateGaps.length > 0)
            for (const g of inhCandidateGaps) {
                assert.strictEqual('reason' in g, false)
            }

            const subRes = await h.provider.handleResolveTestImpactRequest({
                sources: [h.sourceRecordFor('PublicSub.m')],
                seeds: [{ kind: 'file', sourceId: 0 }],
                maxDepth: 4,
                maxNodes: 128
            }, h.documentManager)
            assert.strictEqual(subRes.outcome, 'analyzed')
            assertExactEntityClosure(subRes)
            const legalityGaps = subRes.gaps.filter(g => g.code === 'unknown_hierarchy_legality')
            assert.ok(legalityGaps.length > 0)
            for (const g of legalityGaps) {
                // Anchored to SecretBase.m (not PublicSub entity) so project admission redacts it when ignored
                assert.strictEqual(g.uri, h.uriFor('ignored/SecretBase.m'))
                assert.strictEqual(g.entityId, undefined)
            }
        } finally {
            h.cleanup()
        }

        // 2. Unchanged closed broken seed re-indexed during ensureWorkspaceIndexed does not throw false ContentModified
        const hTerminal = createHarness([
            { relPath: 'broken.m', source: 'function broken(\n', markFailed: 'syntax error' },
            { relPath: 'good.m', source: 'function y = good(x)\n    y = x;\nend\n' }
        ])
        try {
            const origEnsure = hTerminal.deps.workspaceIndexer!.ensureWorkspaceIndexed.bind(hTerminal.deps.workspaceIndexer)
            hTerminal.deps.workspaceIndexer!.ensureWorkspaceIndexed = async (timeoutMs: number) => {
                // Simulate workspace scan re-indexing unchanged broken.m (bumping its generation)
                const tok = hTerminal.deps.fileInfoIndex.beginDiskIndex(hTerminal.uriFor('broken.m'))
                if (tok != null) {
                    hTerminal.deps.fileInfoIndex.markFileFailed(hTerminal.uriFor('broken.m'), 'syntax error', tok)
                }
                return await origEnsure(timeoutMs)
            }
            const res = await hTerminal.provider.handleResolveTestImpactRequest({
                sources: [hTerminal.sourceRecordFor('broken.m'), hTerminal.sourceRecordFor('good.m')],
                seeds: [{ kind: 'file', sourceId: 0 }, { kind: 'file', sourceId: 1 }],
                maxDepth: 4,
                maxNodes: 128
            }, hTerminal.documentManager)
            assert.strictEqual(res.outcome, 'analyzed')
            assertExactEntityClosure(res)
            assert.ok(res.gaps.some(g => g.stage === 'seed' && g.code === 'seed_failed' && g.seedIndex === 0))
        } finally {
            hTerminal.cleanup()
        }

        // 3. Abstract property expands to concrete subclass TestParameter override without adding noise on concrete properties
        const hProp = createHarness([
            {
                relPath: 'BaseModel.m',
                source: [
                    'classdef (Abstract) BaseModel',
                    '    properties (Abstract)',
                    '        Scale',
                    '    end',
                    '    properties',
                    '        ConcreteProp = 1',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            },
            {
                relPath: 'ScaleParamTest.m',
                source: [
                    'classdef ScaleParamTest < BaseModel & matlab.unittest.TestCase',
                    '    properties (TestParameter)',
                    '        Scale = {1, 2}',
                    '    end',
                    '    methods (Test)',
                    '        function testScale(tc, Scale)',
                    '            tc.verifyGreaterThan(Scale, 0);',
                    '        end',
                    '    end',
                    'end',
                    ''
                ].join('\n')
            }
        ])
        try {
            const absPropRes = await hProp.provider.handleResolveTestImpactRequest({
                sources: [hProp.sourceRecordFor('BaseModel.m')],
                seeds: [{
                    kind: 'name',
                    sourceId: 0,
                    selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'BaseModel' }, { name: 'Scale' }] }
                }],
                maxDepth: 4,
                maxNodes: 128
            }, hProp.documentManager)
            assert.strictEqual(absPropRes.outcome, 'analyzed')
            assertExactEntityClosure(absPropRes)
            const absEntities = entityById(absPropRes)
            assert.ok(absPropRes.selections.some(s =>
                absEntities.get(s.suiteId)?.namePath === 'ScaleParamTest' && s.kind === 'unittest_class' && s.runnable
            ))

            const concPropRes = await hProp.provider.handleResolveTestImpactRequest({
                sources: [hProp.sourceRecordFor('BaseModel.m')],
                seeds: [{
                    kind: 'name',
                    sourceId: 0,
                    selector: { kind: 'namePath', matchMode: 'exact', segments: [{ name: 'BaseModel' }, { name: 'ConcreteProp' }] }
                }],
                maxDepth: 4,
                maxNodes: 128
            }, hProp.documentManager)
            assert.strictEqual(concPropRes.outcome, 'analyzed')
            assertExactEntityClosure(concPropRes)
            assert.strictEqual(concPropRes.gaps.some(g => g.code === 'unsupported_implementation'), false)
        } finally {
            hProp.cleanup()
        }
    })
})
