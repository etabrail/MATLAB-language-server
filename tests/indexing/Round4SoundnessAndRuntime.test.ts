// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as http from 'http'
import { AddressInfo } from 'net'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    DiagnosticSeverity,
    DocumentHighlightKind,
    Position,
    Range,
    TextDocuments,
    TextEdit
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { URI } from 'vscode-uri'
import ClientConnection from '../../src/ClientConnection'
import {
    buildClassHierarchyIndex,
    ExternalClassMetadataProvider,
    ExternalClassMetadataResult
} from '../../src/indexing/ClassHierarchyIndex'
import { parseTypedProperties } from '../../src/indexing/DynamicDispatchAnalyzer'
import {
    describeStructShape,
    FieldPathEngineDependencies,
    FieldPathUsageAnalysis,
    findFieldPathUsages,
    StructShapeAnalysis
} from '../../src/indexing/FieldPathEngine'
import FileInfoIndex, { CodeInfo, ConditionalBlockInfo } from '../../src/indexing/FileInfoIndex'
import Indexer from '../../src/indexing/Indexer'
import { collectOwnedScopes, SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import { ClassNameResolutionDeps, resolveStaticReceiverClass } from '../../src/indexing/StaticReceiverTypeResolver'
import { WorkspaceAnalysisSnapshot } from '../../src/indexing/WorkspaceAnalysisSnapshot'
import WorkspaceIndexer, { WorkspaceIndexTimeoutError } from '../../src/indexing/WorkspaceIndexer'
import Licensing from '../../src/licensing'
import { setMatlabVersion } from '../../src/licensing/config'
import { MHLMLicenseType } from '../../src/licensing/types'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { IMVM } from '../../src/mvm/impl/MVM'
import BlockMatchingProvider from '../../src/providers/highlighting/BlockMatchingProvider'
import LintingSupportProvider from '../../src/providers/linting/LintingSupportProvider'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import SemanticTokensProvider from '../../src/providers/semanticTokens/SemanticTokensProvider'
import { evaluateMatlabContractGuards } from '../../src/refactoring/MatlabContractGuards'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import WorkspaceIgnoreMatcher from '../../src/utils/WorkspaceIgnoreMatcher'
import { buildFunctionCodeInfo, computeSourceDigest } from '../helpers/fieldAnalysisTestSupport'
import getMockMvm from '../mocks/Mvm.mock'

type RangeTuple = [number, number, number, number]

function findPos (source: string, needle: string, occurrence = 0): Position {
    let idx = -1
    let from = 0
    for (let k = 0; k <= occurrence; k++) {
        idx = source.indexOf(needle, from)
        assert.ok(idx >= 0, `Could not find occurrence #${k} of "${needle}" in:\n${source}`)
        from = idx + 1
    }
    const before = source.slice(0, idx)
    const lines = before.split('\n')
    return Position.create(lines.length - 1, lines[lines.length - 1].length)
}

function buildFunctionCodeInfoWithArgs (source: string, pkg = ''): CodeInfo {
    const ci = buildFunctionCodeInfo(source, pkg)
    const lines = source.split('\n')
    for (const fn of ci.globalScope.functionScopes) {
        const fnStart = fn.range[0]
        const fnEnd = fn.range[2]
        const blocks: Array<{ range: RangeTuple }> = []
        for (let li = fnStart + 1; li <= fnEnd; li++) {
            const m = /^(\s*)arguments\b/.exec(lines[li])
            if (m != null) {
                const startCol = m[1].length
                for (let endLi = li + 1; endLi <= fnEnd; endLi++) {
                    const endM = /^(\s*)end\b/.exec(lines[endLi])
                    if (endM != null) {
                        blocks.push({ range: [li, startCol, endLi, endM[1].length + 3] })
                        li = endLi
                        break
                    }
                }
            }
        }
        fn.argumentsBlocks = blocks
    }
    return ci
}

function makeFieldEngineWorkspace (files: ReadonlyArray<{ uri: string, source: string }>): {
    readonly uris: string[]
    readonly query: (uri: string, pos: Position, eagerLimit?: number) => Promise<FieldPathUsageAnalysis>
    readonly queryShape: (uri: string, pos: Position, eagerLimit?: number) => Promise<StructShapeAnalysis>
} {
    const fileInfoIndex = new FileInfoIndex()
    const eligibleKeys = new Set<string>()
    const resolveMap = new Map<string, string>()
    const uris: string[] = []

    for (const file of files) {
        const canonicalUri = toCanonicalFileUri(file.uri)
        const ci = buildFunctionCodeInfoWithArgs(file.source)
        fileInfoIndex.parseAndStoreCodeInfo(canonicalUri, ci, file.source, computeSourceDigest(file.source))
        eligibleKeys.add(canonicalFileKey(canonicalUri))
        const match = /([^/\\]+)\.m$/i.exec(file.uri)
        if (match != null) {
            resolveMap.set(match[1], canonicalUri)
        }
        uris.push(canonicalUri)
    }

    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
            const hit = resolveMap.get(expr)
            if (hit != null) {
                return {
                    status: 'resolved',
                    uri: hit,
                    canonicalKey: canonicalFileKey(hit),
                    fsPath: tryGetNormalizedFsPath(hit) ?? hit
                }
            }
            return { status: 'not_found' }
        }
    } as unknown as PathResolver

    const deps: FieldPathEngineDependencies = {
        fileInfoIndex,
        pathResolver,
        pathEpoch: 1,
        isUriInWorkspace: (u: string) => eligibleKeys.has(canonicalFileKey(u)),
        inheritNestedImports: true
    }

    const query = async (uri: string, pos: Position, eagerLimit?: number): Promise<FieldPathUsageAnalysis> => {
        const res = await findFieldPathUsages({
            targetUri: uri,
            position: pos,
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            eagerInstantiateNodeLimit: eagerLimit,
            deps
        })
        assert.notStrictEqual(res.status, 'unsupported', 'Expected field-path usage analysis, got unsupported')
        return res as FieldPathUsageAnalysis
    }

    const queryShape = async (uri: string, pos: Position, eagerLimit?: number): Promise<StructShapeAnalysis> => {
        const res = await describeStructShape({
            targetUri: uri,
            position: pos,
            maxDepth: 4,
            siteMode: 'sampled',
            eligibleKeys,
            failedFiles: [],
            skippedFiles: [],
            workspaceDiscoveryIncomplete: false,
            missingReleaseEnv: false,
            eagerInstantiateNodeLimit: eagerLimit,
            deps
        })
        assert.notStrictEqual(res.status, 'unsupported', 'Expected struct shape analysis, got unsupported')
        return res as StructShapeAnalysis
    }

    return { uris, query, queryShape }
}

function makeClassCodeInfo (
    name: string,
    src: string,
    options: {
        baseClasses?: Array<{ name: string, range: RangeTuple }>
        propertiesBlocks?: RangeTuple[]
        methodsBlocks?: RangeTuple[]
        properties?: Array<{ name: string, range: RangeTuple, isPublic?: boolean }>
        methods?: Array<{ name: string, declRange: RangeTuple, range: RangeTuple, isConstructor?: boolean, isPublic?: boolean }>
    } = {}
): CodeInfo {
    const lines = src.split('\n')
    const nameIdx = lines[0].indexOf(name)
    const lastLine = lines.length - 1
    return {
        package: '',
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
                declarationNameId: { name, range: [0, nameIdx, 0, nameIdx + name.length] },
                range: [0, 0, lastLine, lines[lastLine].length],
                isPublic: true,
                baseClasses: options.baseClasses ?? [],
                propertiesBlocks: (options.propertiesBlocks ?? []).map(r => ({ name: 'properties', range: r })),
                enumerationsBlocks: [],
                methodsBlocks: (options.methodsBlocks ?? []).map(r => ({ name: 'methods', range: r })),
                eventsBlocks: [],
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
                    isPrototype: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    isConstructor: m.isConstructor ?? false,
                    isStaticMethod: false,
                    inputArgs: [],
                    outputArgs: [],
                    argumentsBlocks: []
                }))
            }
        }
    }
}

describe('Round 4 soundness, runtime lifecycle, BOM alignment, and contract guard regressions', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('shifts line-0 lint diagnostic ranges and quick-fix TextEdits by +1 for UTF-8 BOM documents and resets queues on disconnect', async () => {
        const mlm = new MatlabLifecycleManager()
        sinon.stub(mlm, 'getMatlabConnection').resolves({} as never)
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            installPath: '',
            matlabConnectionTiming: ConnectionTiming.OnStart,
            indexWorkspace: false,
            telemetry: false,
            signIn: false,
            maxFileSizeForAnalysis: 0,
            workspaceIndexTimeoutMs: 10000
        } as Settings)

        const mockMvm = getMockMvm() as unknown as IMVM & {
            isReady: sinon.SinonStub
            feval: sinon.SinonStub
        }
        mockMvm.isReady.returns(true)
        const rawLintLines = [
            'L 1 (C 5): NOPRT: ML1: Terminate statement with semicolon to suppress output. (CAN FIX)',
            '----FIX MESSAGE<NOPRT> <Add semicolon>',
            '----CHANGE MESSAGE L 1 (C 5);  L 1 (C 4):  <;>',
            'L 2 (C 1-3): NASGU: ML1: Unused variable.'
        ]
        mockMvm.feval.resolves({ result: [{ mwtype: 'cell', mwsize: [1, rawLintLines.length], mwdata: rawLintLines }] })

        const sendDiagnosticsStub = sinon.stub()
        sinon.stub(ClientConnection, 'getConnection').returns({
            sendDiagnostics: sendDiagnosticsStub
        } as never)

        const provider = new LintingSupportProvider(mlm, mockMvm)
        const uri = 'file:///C:/workspace/bom_lint.m'
        const bomDoc = TextDocument.create(uri, 'matlab', 1, '\uFEFFx = 1\nfoo = 2;\n')
        const docs = {
            get: (u: string) => u === uri ? bomDoc : undefined,
            all: () => [bomDoc]
        } as unknown as TextDocuments<TextDocument>

        const report = await provider.handleDocumentDiagnosticRequest({ textDocument: { uri } }, docs)
        assert.strictEqual(report.kind, 'full')
        assert.strictEqual(report.items.length, 2)
        // Line 0 shifted +1 for leading U+FEFF; line 1 unchanged
        assert.deepStrictEqual(report.items[0].range, Range.create(0, 5, 0, 6))
        assert.strictEqual(report.items[0].severity, DiagnosticSeverity.Warning)
        assert.deepStrictEqual(report.items[1].range, Range.create(1, 0, 1, 3))

        const actions = provider.handleCodeActionRequest({
            textDocument: { uri },
            range: Range.create(0, 5, 0, 6),
            context: { diagnostics: [report.items[0]] }
        })
        assert.strictEqual(actions.length, 1)
        const docChange = actions[0].edit?.documentChanges?.[0] as { edits: TextEdit[] }
        assert.deepStrictEqual(docChange.edits[0], TextEdit.insert(Position.create(0, 6), ';'))

        // handleMatlabDisconnected must cancel pending timers/queues and invalidate stale pre-disconnect runs
        let releaseStuck!: (v: unknown) => void
        mockMvm.feval.onSecondCall().returns(new Promise(resolve => { releaseStuck = resolve }))
        mockMvm.feval.onThirdCall().resolves({ result: [{ mwtype: 'cell', mwsize: [1, 0], mwdata: [] }] })

        const staleRun = provider.lintDocument(bomDoc)
        await new Promise(resolve => setTimeout(resolve, 10))
        provider.handleMatlabDisconnected()

        // New lint after reconnect must not block behind the stuck pre-disconnect task
        const freshRun = provider.lintDocument(bomDoc)
        await freshRun
        assert.strictEqual(sendDiagnosticsStub.callCount, 1)

        // Settling the stale pre-disconnect promise must not overwrite fresh diagnostics
        releaseStuck({ result: [{ mwtype: 'cell', mwsize: [1, rawLintLines.length], mwdata: rawLintLines }] })
        await staleRun
        assert.strictEqual(sendDiagnosticsStub.callCount, 1)
    })

    it('unblocks both timed and untimed WorkspaceIndexer waiters on disconnect without misclassifying as timeout', async () => {
        const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-r4-wsidx-'))
        try {
            await fs.writeFile(path.join(tmpRoot, 'a.m'), 'function a()\nend\n', 'utf8')
            const fileInfoIndex = new FileInfoIndex()
            const mockMvm = getMockMvm() as unknown as IMVM & { isReady: sinon.SinonStub }
            mockMvm.isReady.returns(true)
            const mlm = new MatlabLifecycleManager()
            sinon.stub(mlm, 'isMatlabConnected').returns(true)
            sinon.stub(mlm, 'getMatlabConnection').resolves({} as never)
            const indexer = new Indexer(mlm, mockMvm, fileInfoIndex)
            const wsIndexer = new WorkspaceIndexer(indexer, fileInfoIndex)

            sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
                installPath: '',
                matlabConnectionTiming: ConnectionTiming.OnStart,
                indexWorkspace: true,
                telemetry: false,
                signIn: false,
                maxFileSizeForAnalysis: 0,
                workspaceIndexTimeoutMs: 10000
            } as Settings)
            ClientCapabilitiesManager.initialize({
                workspace: {
                    workspaceFolders: true,
                    configuration: true
                }
            })
            sinon.stub(ClientConnection, 'getConnection').returns({
                workspace: {
                    getWorkspaceFolders: async () => [{ uri: URI.file(tmpRoot).toString(), name: 'root' }],
                    onDidChangeWorkspaceFolders: () => undefined
                }
            } as never)
            wsIndexer.setupCallbacks()

            let releaseScan!: () => void
            sinon.stub(indexer, 'indexFolders').returns(new Promise(resolve => {
                releaseScan = () => resolve({
                    discoveredFiles: [],
                    indexedFiles: [],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveryErrors: []
                })
            }))

            const untimedWaiter = wsIndexer.ensureWorkspaceIndexed()
            const timedWaiter = wsIndexer.ensureWorkspaceIndexed(60_000)
            await new Promise(resolve => setTimeout(resolve, 20))
            assert.strictEqual(wsIndexer.getState().state, 'indexing')

            wsIndexer.handleMatlabDisconnected()

            const untimedState = await untimedWaiter
            assert.strictEqual(untimedState.state, 'idle')

            await assert.rejects(
                async () => await timedWaiter,
                (err: unknown) => err instanceof Error && !(err instanceof WorkspaceIndexTimeoutError) && /disconnected/i.test(err.message)
            )
            releaseScan()
        } finally {
            await fs.rm(tmpRoot, { recursive: true, force: true })
        }
    })

    it('preserves all MHLM entitlement children inside a single entitlements XML wrapper and rejects malformed XML cleanly', async () => {
        let mode: 'multi' | 'malformed' = 'multi'
        const server = http.createServer((req, res) => {
            if (req.url?.includes('/tokens/access') === true) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ accessTokenString: 'tok' }))
                return
            }
            res.writeHead(200, { 'content-type': 'application/xml' })
            if (mode === 'multi') {
                res.end([
                    '<describe_entitlements_response>',
                    '  <entitlements>',
                    '    <entitlement><id>ent-1</id><label>License One</label><license_number>101</license_number></entitlement>',
                    '    <entitlement><id>ent-2</id><label>License Two</label><license_number>202</license_number></entitlement>',
                    '  </entitlements>',
                    '</describe_entitlements_response>'
                ].join(''))
            } else {
                res.end('<unexpected_root />')
            }
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
        const port = (server.address() as AddressInfo).port
        const prevMwa = Licensing.mwaApiEndpoint
        const prevMhlm = Licensing.mhlmApiEndpoint
        const licensing = new Licensing()
        const prevData = licensing.data
        const prevError = licensing.error

        try {
            setMatlabVersion('R2026b')
            Licensing.mwaApiEndpoint = `http://127.0.0.1:${port}`
            Licensing.mhlmApiEndpoint = `http://127.0.0.1:${port}/entitlements`
            licensing.data = {
                type: MHLMLicenseType,
                identity_token: 'id-tok',
                source_id: 'src',
                expiry: new Date(Date.now() + 86400000).toISOString(),
                first_name: 'A',
                last_name: 'B',
                display_name: 'A B',
                user_id: 'u1',
                profile_id: 'p1',
                email_addr: 'a@example.com',
                entitlements: [],
                entitlement_id: null
            }

            const ok = await licensing.updateEntitlements()
            assert.strictEqual(ok, true)
            const stored = (licensing.data as { entitlements: Array<{ id: string }> }).entitlements
            assert.deepStrictEqual(stored.map(e => e.id), ['ent-1', 'ent-2'])

            mode = 'malformed'
            const bad = await licensing.updateEntitlements()
            assert.strictEqual(bad, false)
            assert.ok(licensing.error != null)
        } finally {
            setMatlabVersion(null)
            Licensing.mwaApiEndpoint = prevMwa
            Licensing.mhlmApiEndpoint = prevMhlm
            licensing.data = prevData
            licensing.error = prevError
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })

    it('aligns BlockMatchingProvider and SemanticTokensProvider line-0 coordinates for UTF-8 BOM documents', async () => {
        const uri = 'file:///bom_block.m'
        const fileInfoIndex = new FileInfoIndex()
        const blockProvider = new BlockMatchingProvider(fileInfoIndex)

        const condBlock: ConditionalBlockInfo = {
            range: Range.create(0, 0, 2, 3),
            startKeywordRange: Range.create(0, 0, 0, 2),
            endKeywordRange: Range.create(2, 0, 2, 3),
            middleKeywordRanges: []
        }
        const mockCodeInfo = {
            conditionalBlocks: [condBlock],
            globalScopeInfo: {
                classScope: undefined,
                functionScopes: new Map(),
                variables: new Map([
                    ['x', {
                        references: [{ components: [{ range: Range.create(0, 3, 0, 4) }] }],
                        definitions: []
                    }]
                ]),
                globals: new Map(),
                functionOrUnboundReferences: new Map()
            }
        }
        sinon.stub(fileInfoIndex, 'getCodeInfo').withArgs(uri).returns(mockCodeInfo as never)

        const bomDoc = TextDocument.create(uri, 'matlab', 1, '\uFEFFif x > 0\n    y = 1;\nend\n')
        // Cursor directly on BOM at (0, 0) must not match `if`
        assert.strictEqual(blockProvider.getBlockHighlights(bomDoc, Position.create(0, 0)), null)
        // Cursor on `if` at (0, 1) must highlight (0,1)-(0,3) and (2,0)-(2,3)
        const highlights = blockProvider.getBlockHighlights(bomDoc, Position.create(0, 1))
        assert.deepStrictEqual(highlights, [
            { range: Range.create(0, 1, 0, 3), kind: DocumentHighlightKind.Text },
            { range: Range.create(2, 0, 2, 3), kind: DocumentHighlightKind.Text }
        ])

        // SemanticTokensProvider shifts line-0 token start column by +1 (from col 3 -> col 4)
        const mlm = new MatlabLifecycleManager()
        sinon.stub(mlm, 'getMatlabConnection').resolves({} as never)
        const semanticProvider = new SemanticTokensProvider(mlm, {} as never, fileInfoIndex)
        const docs = { get: (u: string) => u === uri ? bomDoc : undefined } as unknown as TextDocuments<TextDocument>
        const tokens = await semanticProvider.handleSemanticTokensRequest({ textDocument: { uri } }, docs)
        assert.ok(tokens != null)
        assert.strictEqual(tokens.data[0], 0) // deltaLine 0
        assert.strictEqual(tokens.data[1], 4) // deltaStart shifted +1 for BOM
        assert.strictEqual(tokens.data[2], 1) // length of 'x'
    })

    it('prevents WorkspaceIgnoreMatcher bracket character classes from crossing slash segment boundaries', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            workspaceFolderUris: ['file:///repo'],
            ignoredPathsBaseUri: 'file:///repo',
            ignoredPaths: ['a[!x]b.m', 'c[.-0]d.m'],
            platform: 'linux'
        })
        assert.strictEqual(matcher.isFileIgnored('file:///repo/ayb.m'), true)
        assert.strictEqual(matcher.isFileIgnored('file:///repo/a/b.m'), false)
        assert.strictEqual(matcher.isFileIgnored('file:///repo/c.d.m'), true)
        assert.strictEqual(matcher.isFileIgnored('file:///repo/c/d.m'), false)
    })

    it('blocks base member renames colliding with subclass implicit constructor name or unresolved sibling superclasses', async () => {
        const baseSrc = 'classdef Base\n    methods\n        function run(obj)\n        end\n    end\nend\n'
        const subSrc = 'classdef Sub < Base & MissingSibling\nend\n'
        const subCleanSrc = 'classdef SubClean < Base\nend\n'

        const baseUri = toCanonicalFileUri('file:///repo/Base.m')
        const subUri = toCanonicalFileUri('file:///repo/Sub.m')
        const subCleanUri = toCanonicalFileUri('file:///repo/SubClean.m')

        const fileInfoIndex = new FileInfoIndex()
        fileInfoIndex.parseAndStoreCodeInfo(baseUri, makeClassCodeInfo('Base', baseSrc, {
            methodsBlocks: [[1, 4, 4, 7]],
            methods: [{ name: 'run', declRange: [2, 17, 2, 20], range: [2, 8, 3, 11] }]
        }), baseSrc)
        fileInfoIndex.parseAndStoreCodeInfo(subCleanUri, makeClassCodeInfo('SubClean', subCleanSrc, {
            baseClasses: [{ name: 'Base', range: [0, 20, 0, 24] }]
        }), subCleanSrc)

        const metaProvider: ExternalClassMetadataProvider = {
            getMetadata: async (name: string): Promise<ExternalClassMetadataResult> => ({ status: 'not_found', className: name })
        }
        const pathResolver = {
            getCacheEpoch: () => 1,
            resolvePath: async (expr: string): Promise<PathResolutionResult> => {
                if (expr === 'Base') {
                    return { status: 'resolved', uri: baseUri, canonicalKey: canonicalFileKey(baseUri), fsPath: '/repo/Base.m' }
                }
                return { status: 'not_found' }
            }
        } as unknown as PathResolver
        const documentManager = { get: () => undefined, all: () => [] } as unknown as TextDocuments<TextDocument>
        const makeHierarchy = async (keys: Set<string>) => {
            const snapshot: WorkspaceAnalysisSnapshot = {
                workspaceEpoch: 1,
                mutationEpoch: 1,
                indexContentRevision: fileInfoIndex.getContentRevision(),
                pathEpoch: 1,
                resolverCacheEpoch: 1,
                openFiles: new Map()
            }
            return await buildClassHierarchyIndex(
                { fileInfoIndex, documentManager, pathResolver, externalMetadataProvider: metaProvider },
                snapshot,
                keys
            )
        }

        const baseKey = canonicalFileKey(baseUri)
        const h1 = await makeHierarchy(new Set([baseKey, canonicalFileKey(subCleanUri)]))
        const ctorCollision = evaluateMatlabContractGuards({
            operation: 'rename',
            target: {
                kind: 'local_class',
                memberKind: 'method',
                memberName: 'run',
                canonicalClassDefKey: baseKey,
                classDefUri: baseUri,
                qualifiedClassName: 'Base'
            } as never,
            targetUri: baseUri,
            newName: 'SubClean',
            fileInfoIndex,
            documentManager,
            hierarchy: h1
        })
        assert.strictEqual(ctorCollision.blocked, true)
        assert.strictEqual(ctorCollision.reasonCode, 'subclass_member_collision')

        fileInfoIndex.parseAndStoreCodeInfo(subUri, makeClassCodeInfo('Sub', subSrc, {
            baseClasses: [
                { name: 'Base', range: [0, 15, 0, 19] },
                { name: 'MissingSibling', range: [0, 22, 0, 36] }
            ]
        }), subSrc)
        const h2 = await makeHierarchy(new Set([baseKey, canonicalFileKey(subUri)]))
        const unresolvedSibling = evaluateMatlabContractGuards({
            operation: 'rename',
            target: {
                kind: 'local_class',
                memberKind: 'method',
                memberName: 'run',
                canonicalClassDefKey: baseKey,
                classDefUri: baseUri,
                qualifiedClassName: 'Base'
            } as never,
            targetUri: baseUri,
            newName: 'renamedRun',
            fileInfoIndex,
            documentManager,
            hierarchy: h2
        })
        assert.strictEqual(unresolvedSibling.blocked, true)
        assert.strictEqual(unresolvedSibling.reasonCode, 'unresolved_superclass')
    })

    it('guards converter-method bare class constructors in soundness mode and skips typed properties with custom getters', async () => {
        const otherSrc = 'classdef Other\nend\n'
        const fnSrc = 'function demo(t)\n    x = Other(t);\n    x.work();\nend\n'
        const otherUri = toCanonicalFileUri('file:///repo/Other.m')
        const fnUri = toCanonicalFileUri('file:///repo/demo.m')

        const fileInfoIndex = new FileInfoIndex()
        fileInfoIndex.parseAndStoreCodeInfo(otherUri, makeClassCodeInfo('Other', otherSrc), otherSrc)
        fileInfoIndex.parseAndStoreCodeInfo(fnUri, buildFunctionCodeInfo(fnSrc), fnSrc)

        const documentManager = { get: () => undefined, all: () => [] } as unknown as TextDocuments<TextDocument>
        const pathResolver = {
            getCacheEpoch: () => 1,
            resolvePath: async (expr: string): Promise<PathResolutionResult> =>
                expr === 'Other'
                    ? { status: 'resolved', uri: otherUri, canonicalKey: canonicalFileKey(otherUri), fsPath: '/repo/Other.m' }
                    : { status: 'not_found' }
        } as unknown as PathResolver
        const codeInfo = fileInfoIndex.getCodeInfo(fnUri)!
        const sourceIndex = new SourceIndex(fnSrc)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
        const fnCtx = ownedScopes.find(s => s.scopeKey !== 'global')!

        const baseDeps: ClassNameResolutionDeps = {
            fileInfoIndex,
            pathResolver,
            documentManager,
            pathEpoch: 1,
            isUriInWorkspace: () => true,
            inheritNestedImports: true
        }
        // Soundness pruning mode (requireSingleParamForSelfReceiver: true) must NOT assume `Other(t)` returns `Other`
        const soundRes = await resolveStaticReceiverClass('x', fnCtx, codeInfo, fnUri, sourceIndex, ownedScopes, {
            ...baseDeps,
            requireSingleParamForSelfReceiver: true
        })
        assert.strictEqual(soundRes.kind, 'not_found')

        // parseTypedProperties skips properties defining a `get.<propName>` accessor
        const clsSrc = [
            'classdef Box',
            '    properties',
            '        plain (1,1) Other',
            '        computed (1,1) Other',
            '    end',
            '    methods',
            '        function v = get.computed(obj)',
            '            v = obj.plain;',
            '        end',
            '    end',
            'end'
        ].join('\n')
        const clsUri = toCanonicalFileUri('file:///repo/Box.m')
        fileInfoIndex.parseAndStoreCodeInfo(clsUri, makeClassCodeInfo('Box', clsSrc, {
            propertiesBlocks: [[1, 4, 4, 7]],
            methodsBlocks: [[5, 4, 9, 7]],
            properties: [
                { name: 'plain', range: [2, 8, 2, 13] },
                { name: 'computed', range: [3, 8, 3, 16] }
            ],
            methods: [{ name: 'get.computed', declRange: [6, 21, 6, 33], range: [6, 8, 8, 11] }]
        }), clsSrc)
        const clsInfo = fileInfoIndex.getCodeInfo(clsUri)!.globalScopeInfo.classScope!
        const typedProps = parseTypedProperties(new SourceIndex(clsSrc), clsInfo)
        assert.strictEqual(typedProps.get('plain'), 'Other')
        assert.strictEqual(typedProps.has('computed'), false)
    })

    it('preserves field-path soundness across transpose, unmodeled loop escapes, throwing control literals, CSLs, and char-column loops', async () => {
        // 1. Postfix transpose `c'` transposes CellLayout dimensions (1x2 -> 2x1) instead of discarding `'`
        const transposeSrc = [
            'function y = runTranspose()',
            "    c = {struct('a', 1), struct('b', 2)};",
            "    t = c';",
            '    s = t{2, 1};',
            '    y = s.b;',
            'end'
        ].join('\n')
        const wsT = makeFieldEngineWorkspace([{ uri: 'file:///repo/runTranspose.m', source: transposeSrc }])
        const resT = await wsT.query(wsT.uris[0], findPos(transposeSrc, 'b;', 0))
        assert.strictEqual(resT.producers.length, 1)
        assert.strictEqual(resT.readers.length, 1)

        // 2. Unmodeled for-loop variable passed to helper retains aggregate taint on source struct
        const loopEscapeSrc = [
            'function y = runLoopEscape()',
            "    s = struct('a', 1);",
            "    t = struct('a', 2);",
            '    y = 0;',
            '    for item = [s t]',
            '        y = consume(item);',
            '    end',
            'end',
            'function v = consume(x)',
            '    v = x.a;',
            'end'
        ].join('\n')
        const wsL = makeFieldEngineWorkspace([{ uri: 'file:///repo/runLoopEscape.m', source: loopEscapeSrc }])
        const resL = await wsL.query(wsL.uris[0], findPos(loopEscapeSrc, 'a\', 1', 0))
        assert.notStrictEqual(resL.status, 'complete')

        // 3. Throwing string/complex control literal preserves catch reachability
        const throwLitSrc = [
            'function y = runThrowLit()',
            '    s.recovered = 7;',
            '    y = 0;',
            '    try',
            '        if "abc"',
            '            y = 1;',
            '        end',
            '    catch',
            '        y = s.recovered;',
            '    end',
            'end'
        ].join('\n')
        const wsLit = makeFieldEngineWorkspace([{ uri: 'file:///repo/runThrowLit.m', source: throwLitSrc }])
        const resLit = await wsLit.query(wsLit.uris[0], findPos(throwLitSrc, 'recovered = 7', 0))
        assert.ok(resLit.readers.some(r => r.range.start.line === 8))

        // 4. CSL in setfield / getfield and before name-value arguments degrades conservatively (eager & lazy parity)
        const cslSrc = [
            'function y = runCslNv(c)',
            "    s = struct('a', 1, 'b', 2);",
            "    s = setfield(c{:}, 'a', 9);",
            '    y = s.a;',
            'end'
        ].join('\n')
        const wsCsl = makeFieldEngineWorkspace([{ uri: 'file:///repo/runCslNv.m', source: cslSrc }])
        const eagerCsl = await wsCsl.query(wsCsl.uris[0], findPos(cslSrc, 'a;', 0))
        const lazyCsl = await wsCsl.query(wsCsl.uris[0], findPos(cslSrc, 'a;', 0), 0)
        assert.notStrictEqual(eagerCsl.status, 'complete')
        assert.strictEqual(eagerCsl.status, lazyCsl.status)

        // 5. `for k = req.keys` where `req.keys = 'ab'` iterates char columns ('a', 'b'), never single field 'ab'
        const charLoopSrc = [
            'function y = runCharLoop()',
            "    s = struct('a', 1, 'b', 2, 'ab', 3);",
            "    req.keys = 'ab';",
            '    y = 0;',
            '    for k = req.keys',
            '        y = s.(k);',
            '    end',
            'end'
        ].join('\n')
        const wsChar = makeFieldEngineWorkspace([{ uri: 'file:///repo/runCharLoop.m', source: charLoopSrc }])
        const shapeChar = await wsChar.queryShape(wsChar.uris[0], findPos(charLoopSrc, 's = struct', 0))
        assert.strictEqual(shapeChar.fields.ab.consumed, 'never')
        assert.notStrictEqual(shapeChar.fields.a.consumed, 'never')
    })
})
