// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    Location,
    Position,
    Range,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import { ExternalClassMetadataProvider, ExternalClassMetadataResult } from '../../src/indexing/ClassHierarchyIndex'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { IndexSingleResult } from '../../src/indexing/Indexer'
import { addDeclarationEntities, buildDefinitionFromOutcome, materializeExactSymbolEntityForLocation } from '../../src/indexing/MatlabDefinitionResolver'
import MatlabNavigationSession, { NavigationReadTracker } from '../../src/indexing/MatlabNavigationSession'
import { NavigationFileBuilder } from '../../src/indexing/NavigationFileBuilder'
import PhysicalFileAnalysis from '../../src/indexing/PhysicalFileAnalysis'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../src/notifications/NotificationService'
import { DefinitionSessions } from '../../src/providers/navigation/DefinitionSessions'
import {
    AnalyzedCalls,
    DefinitionV6Params,
    ImplementationsParams,
    NavigationEntity,
    NavigationFile,
    NavigationSourceRecord,
    OutgoingCallee,
    OutgoingParams,
    OutgoingResult,
    ReferencesParams
} from '../../src/providers/navigation/MatlabNavigationProtocol'
import { encodeReferenceRuns } from '../../src/providers/navigation/ReferenceRuns'
import ReferenceDeltas from '../../src/providers/navigation/ReferenceDeltas'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { RenameEnvironmentProvider } from '../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, isPathWithinFolder, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'
import { loadMatlabFixture } from '../helpers/matlabAnalysisFixtures'
import {
    assertCompleteNavigation,
    buildNavigationCodeInfo,
    commitNavigationFixtureSource,
    makeRawIdentifier,
    resolveEdgeCallee,
    sha256Hex
} from '../helpers/navigationAnalysisTestSupport'

function makeSettings (indexWorkspace: boolean): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.Never,
        indexWorkspace,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false
    }
}

interface SessionHarness {
    fileInfoIndex: FileInfoIndex
    documentManager: TextDocuments<TextDocument>
    openDocs: Map<string, TextDocument>
    diskFiles: Map<string, Buffer>
    pathMap: Map<string, string>
    pathResolver: PathResolver
    builtins: Set<string>
    externalMetadataMap: Map<string, ExternalClassMetadataResult>
    eligibleKeys: Set<string>
    session: MatlabNavigationSession
    definitions: DefinitionSessions
    bumpMutationEpoch: () => void
    setPathEpoch: (next: number) => void
    invalidateResolverCache: () => void
    setSynchronizedWorkingDirectory: (next: string | null) => void
    setMatlabAvailable: (available: boolean) => void
    setEnsurePathReadyHook: (fn: ((callNum: number) => number | void) | null) => void
    setEnvHook: (fn: ((callNum: number) => void) | null) => void
    setSessionRevision: (next: string | null) => void
    setResolveHook: (fn: ((expr: string, callNum: number) => PathResolutionResult | void) | null) => void
    setIndexHook: (fn: ((uri: string, callNum: number) => IndexSingleResult | void) | null) => void
    setMetadataHook: (fn: ((className: string, callNum: number) => ExternalClassMetadataResult | void) | null) => void
    getResolveCalls: () => number
    getCheckBuiltinsCalls: () => number
    getIndexCalls: () => number
    getEnsurePathReadyCalls: () => number
    seedClosed: (uri: string, source: string | Buffer, opts?: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean, codeInfo?: CodeInfo, includeInEligible?: boolean }) => string
    seedOpen: (uri: string, source: string, version: number, opts?: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean, codeInfo?: CodeInfo, includeInEligible?: boolean }) => string
}

function createHarness (
    indexWorkspace = true,
    workspaceRoot = 'file:///ws',
    options: { skippedFiles?: string[], discoveryError?: string, releaseUnavailable?: boolean } = {}
): SessionHarness {
    sinon.stub(ConfigurationManager, 'getConfiguration').resolves(makeSettings(indexWorkspace))
    sinon.stub(NotificationService, 'sendNotification')

    const fileInfoIndex = new FileInfoIndex()
    const openDocs = new Map<string, TextDocument>()
    const diskFiles = new Map<string, Buffer>()
    const pathMap = new Map<string, string>()
    const builtins = new Set<string>()
    const externalMetadataMap = new Map<string, ExternalClassMetadataResult>()
    const eligibleKeys = new Set<string>()
    const excludedKeys = new Set<string>()
    const fileOptsByKey = new Map<string, { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean }>()

    const workspaceRootUri = toCanonicalFileUri(workspaceRoot)
    let synchronizedWorkingDirectory: string | null = tryGetNormalizedFsPath(workspaceRootUri)
    let matlabAvailable = true
    let pathEpoch = 1
    let resolverCacheEpoch = 1
    let sessionRevision: string | null = '1:1'
    let workspaceMutationEpoch = 1
    let resolveCalls = 0
    let checkBuiltinsCalls = 0
    let indexCalls = 0
    let ensurePathReadyCalls = 0
    let envCalls = 0
    let metadataCalls = 0
    let resolveHook: ((expr: string, callNum: number) => PathResolutionResult | void) | null = null
    let indexHook: ((uri: string, callNum: number) => IndexSingleResult | void) | null = null
    let ensurePathReadyHook: ((callNum: number) => number | void) | null = null
    let envHook: ((callNum: number) => void) | null = null
    let metadataHook: ((className: string, callNum: number) => ExternalClassMetadataResult | void) | null = null

    const documentManager = {
        get: (uri: string) => openDocs.get(canonicalFileKey(uri)),
        all: () => Array.from(openDocs.values())
    } as unknown as TextDocuments<TextDocument>

    const seedClosed = (
        uri: string,
        source: string | Buffer,
        opts?: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean, codeInfo?: CodeInfo, includeInEligible?: boolean }
    ): string => {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        const buf = typeof source === 'string' ? Buffer.from(source, 'utf8') : source
        diskFiles.set(key, buf)
        if (opts != null) {
            fileOptsByKey.set(key, {
                pkg: opts.pkg,
                classDefFolder: opts.classDefFolder != null ? toCanonicalFileUri(opts.classDefFolder) : undefined,
                isExternalClassMethod: opts.isExternalClassMethod
            })
        }
        const rawText = buf.toString('utf8')
        const codeInfo = opts?.codeInfo ?? buildNavigationCodeInfo(rawText, {
            pkg: opts?.pkg,
            classDefFolder: opts?.classDefFolder != null ? toCanonicalFileUri(opts.classDefFolder) : undefined,
            isExternalClassMethod: opts?.isExternalClassMethod
        })
        commitNavigationFixtureSource(fileInfoIndex, {
            uri: canonicalUri,
            rawSource: buf,
            codeInfo,
            lifecycleState: 'closed'
        })
        if (opts?.includeInEligible === false) {
            eligibleKeys.delete(key)
            excludedKeys.add(key)
        } else {
            excludedKeys.delete(key)
            eligibleKeys.add(key)
        }
        workspaceMutationEpoch += 1
        return sha256Hex(buf)
    }

    const seedOpen = (
        uri: string,
        source: string,
        version: number,
        opts?: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean, codeInfo?: CodeInfo, includeInEligible?: boolean }
    ): string => {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        openDocs.set(key, TextDocument.create(canonicalUri, 'matlab', version, source))
        if (opts != null) {
            fileOptsByKey.set(key, {
                pkg: opts.pkg,
                classDefFolder: opts.classDefFolder != null ? toCanonicalFileUri(opts.classDefFolder) : undefined,
                isExternalClassMethod: opts.isExternalClassMethod
            })
        }
        const codeInfo = opts?.codeInfo ?? buildNavigationCodeInfo(source, {
            pkg: opts?.pkg,
            classDefFolder: opts?.classDefFolder != null ? toCanonicalFileUri(opts.classDefFolder) : undefined,
            isExternalClassMethod: opts?.isExternalClassMethod
        })
        commitNavigationFixtureSource(fileInfoIndex, {
            uri: canonicalUri,
            rawSource: source,
            codeInfo,
            lifecycleState: 'open',
            openVersion: version
        })
        if (opts?.includeInEligible === false) {
            eligibleKeys.delete(key)
            excludedKeys.add(key)
        } else {
            excludedKeys.delete(key)
            eligibleKeys.add(key)
        }
        workspaceMutationEpoch += 1
        return sha256Hex(source)
    }

    const indexClosed = async (uri: string): Promise<IndexSingleResult> => {
        indexCalls += 1
        const hookRes = indexHook?.(uri, indexCalls)
        if (hookRes != null) {
            return hookRes
        }
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        const buf = diskFiles.get(key)
        if (buf == null) {
            return { status: 'error' }
        }
        const opts = fileOptsByKey.get(key)
        commitNavigationFixtureSource(fileInfoIndex, {
            uri: canonicalUri,
            rawSource: buf,
            codeInfo: buildNavigationCodeInfo(buf.toString('utf8'), opts),
            lifecycleState: 'closed'
        })
        return { status: 'ok' }
    }

    const indexer = {
        ensureClosedFileIndexedFromDisk: indexClosed,
        indexFileFromDisk: indexClosed,
        indexFile: async (uri: string) => { await indexClosed(uri) },
        indexFolders: async () => ({
            status: 'complete' as const,
            indexedFiles: [],
            failedFiles: [],
            skippedFiles: [],
            discoveredFileKeys: new Set<string>(),
            discoveryErrors: []
        })
    } as unknown as Indexer

    const documentIndexer = {
        ensureDocumentParsed: async () => true,
        ensureDocumentIndexIsUpdated: async () => true,
        ensureAllOpenDocumentsParsed: async () => true,
        ensureAllOpenDocumentsIndexed: async () => true
    } as unknown as DocumentIndexer

    const skippedFiles = options.skippedFiles ?? []
    for (const uri of skippedFiles) {
        fileInfoIndex.markFileSkipped(uri, 'File exceeds maxFileSizeForAnalysis')
        eligibleKeys.add(canonicalFileKey(uri))
    }
    const partial = skippedFiles.length > 0 || options.discoveryError != null
    const workspaceState = (): WorkspaceIndexState => ({
        state: !indexWorkspace ? 'idle' : (partial ? 'partial' : 'complete'),
        epoch: 1,
        mutationEpoch: workspaceMutationEpoch,
        eligibleFileKeys: eligibleKeys,
        failedFiles: [],
        skippedFiles,
        error: options.discoveryError
    })
    const workspaceIndexer = {
        ensureWorkspaceIndexed: async () => workspaceState(),
        getState: workspaceState,
        getStatus: workspaceState,
        getDiagnosticState: workspaceState,
        awaitPendingMutations: async () => {},
        indexClassFolderSiblings: async () => {},
        getMutationEpoch: () => workspaceMutationEpoch,
        getWorkspaceFolderUris: () => [workspaceRootUri],
        isUriEligibleForWorkspace: (uri: string) => {
            const canonical = toCanonicalFileUri(uri)
            if (excludedKeys.has(canonicalFileKey(canonical))) {
                return false
            }
            return isPathWithinFolder(canonical, workspaceRootUri)
        }
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        ensurePathReady: async () => {
            ensurePathReadyCalls += 1
            const next = ensurePathReadyHook?.(ensurePathReadyCalls)
            if (typeof next === 'number') {
                pathEpoch = next
            }
            return pathEpoch
        },
        getPathEpoch: () => pathEpoch,
        getSynchronizedWorkingDirectory: async () => synchronizedWorkingDirectory
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => resolverCacheEpoch,
        invalidateCache: () => { resolverCacheEpoch += 1 },
        checkBuiltins: async (names: readonly string[]): Promise<Set<string>> => {
            checkBuiltinsCalls += 1
            return new Set(names.filter(n => builtins.has(n)))
        },
        resolvePath: async (expr: string): Promise<PathResolutionResult> => {
            resolveCalls += 1
            const hookRes = resolveHook?.(expr, resolveCalls)
            if (hookRes != null) {
                return hookRes
            }
            const mapped = pathMap.get(expr)
            if (mapped == null) {
                return { status: 'not_found' }
            }
            const uri = toCanonicalFileUri(mapped)
            return {
                status: 'resolved',
                uri,
                canonicalKey: canonicalFileKey(uri),
                fsPath: tryGetNormalizedFsPath(uri) ?? uri.replace('file:///', '/')
            }
        }
    } as unknown as PathResolver

    const matlabLifecycleManager = {
        isMatlabConnected: () => matlabAvailable,
        hasEstablishedMatlabSession: () => matlabAvailable && sessionRevision != null,
        getEstablishedSessionRevision: () => sessionRevision,
        getMatlabConnection: async () => matlabAvailable ? ({} as MatlabConnection) : null
    } as unknown as MatlabLifecycleManager

    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => {
            envCalls += 1
            envHook?.(envCalls)
            if (options.releaseUnavailable === true) return null
            return {
                namelengthmax: 63,
                keywords: new Set(['if', 'end', 'function']),
                matlabRelease: 'R2026b'
            }
        },
        probeSymbolCollisions: async () => []
    }

    const externalMetadataProvider: ExternalClassMetadataProvider = {
        getMetadata: async (className: string): Promise<ExternalClassMetadataResult> => {
            metadataCalls += 1
            const hookRes = metadataHook?.(className, metadataCalls)
            if (hookRes != null) {
                return hookRes
            }
            return externalMetadataMap.get(className) ?? { status: 'not_found', className }
        }
    }

    const definitions = new DefinitionSessions({
        matlabLifecycleManager,
        fileInfoIndex,
        indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        externalMetadataProvider
    })

    const session = new MatlabNavigationSession(
        {
            matlabLifecycleManager,
            fileInfoIndex,
            indexer,
            documentIndexer,
            pathResolver,
            workspaceIndexer,
            pathSynchronizer,
            externalMetadataProvider,
            renameEnvProvider,
            readDiskBytes: async (fsPath: string) => {
                const candidateKey = canonicalFileKey(toCanonicalFileUri(fsPath))
                const exact = diskFiles.get(candidateKey)
                if (exact != null) {
                    return exact
                }
                const normalizedFs = fsPath.replace(/\\/g, '/').toLowerCase()
                for (const [k, buf] of diskFiles.entries()) {
                    const decodedKey = decodeURIComponent(k).replace(/\\/g, '/').toLowerCase()
                    if (decodedKey.endsWith(normalizedFs)) {
                        return buf
                    }
                }
                throw new Error(`Disk file not found in harness: ${fsPath}`)
            }
        },
        definitions
    )

    return {
        fileInfoIndex,
        documentManager,
        openDocs,
        diskFiles,
        pathMap,
        pathResolver,
        builtins,
        externalMetadataMap,
        eligibleKeys,
        session,
        definitions,
        bumpMutationEpoch: () => { workspaceMutationEpoch += 1 },
        setPathEpoch: (next: number) => { pathEpoch = next },
        invalidateResolverCache: () => { resolverCacheEpoch += 1 },
        setSynchronizedWorkingDirectory: (next: string | null) => { synchronizedWorkingDirectory = next },
        setMatlabAvailable: (available: boolean) => { matlabAvailable = available },
        setEnsurePathReadyHook: (fn) => { ensurePathReadyHook = fn },
        setEnvHook: (fn) => { envHook = fn },
        setSessionRevision: (next: string | null) => { sessionRevision = next },
        setResolveHook: (fn) => { resolveHook = fn },
        setIndexHook: (fn) => { indexHook = fn },
        setMetadataHook: (fn) => { metadataHook = fn },
        getResolveCalls: () => resolveCalls,
        getCheckBuiltinsCalls: () => checkBuiltinsCalls,
        getIndexCalls: () => indexCalls,
        getEnsurePathReadyCalls: () => ensurePathReadyCalls,
        seedClosed,
        seedOpen
    }
}

function newTracker (h: SessionHarness): NavigationReadTracker {
    const resolver = sinon.createStubInstance(PathResolver)
    resolver.getCacheEpoch.returns(0)
    const lifecycle = sinon.createStubInstance(MatlabLifecycleManager)
    lifecycle.getEstablishedSessionRevision.returns(null)
    return new NavigationReadTracker(h.fileInfoIndex, undefined, resolver, lifecycle, 0, 0, null)
}

function physicalFileFor (h: SessionHarness, uri: string): PhysicalFileAnalysis {
    const entry = h.fileInfoIndex.getEntry(uri)
    assert.ok(entry?.codeInfo != null && entry.normalizedSourceText != null)
    return new PhysicalFileAnalysis(entry.codeInfo, entry.normalizedSourceText)
}

function sourceFor (h: SessionHarness, uri: string): NavigationSourceRecord {
    const key = canonicalFileKey(uri)
    const open = h.openDocs.get(key)
    if (open != null) {
        return { uri, lifecycleState: 'open', openVersion: open.version, textUtf8Sha256: sha256Hex(open.getText()) }
    }
    const bytes = h.diskFiles.get(key)
    assert.ok(bytes != null, 'No disk fixture for ' + uri)
    return { uri, lifecycleState: 'closed', rawByteSha256: sha256Hex(bytes) }
}

function allEntities (result: { readonly files: readonly NavigationFile[] }): NavigationEntity[] {
    return result.files.flatMap(file => file.entities)
}

function entityById (result: { readonly files: readonly NavigationFile[] }, id: string): NavigationEntity | undefined {
    return allEntities(result).find(entity => entity.id === id)
}

function entityUri (result: { readonly files: readonly NavigationFile[] }, id: string): string | undefined {
    return result.files.find(file => file.entities.some(entity => entity.id === id))?.revision.uri
}

function assertNoEntityUris (files: readonly NavigationFile[]): void {
    for (const file of files) {
        for (const entity of file.entities) {
            assert.ok(!('uri' in entity), `Local entity ${entity.id} must not carry a top-level uri`)
        }
    }
}

describe('MatlabNavigationSession semantic consistency and attempt budgets (P4)', () => {
    afterEach(() => {
        sinon.restore()
    })

    for (const status of ['resolved', 'ambiguous'] as const) {
        it('rejects ' + status + ' location backed by another file', () => {
            const h = createHarness()
            const uri = toCanonicalFileUri('file:///ws/a.m')
            const other = toCanonicalFileUri('file:///ws/b.m')
            h.seedClosed(other, 'x=1;')
            const entry = h.fileInfoIndex.getEntry(other)
            assert.ok(entry != null)
            const tracker = sinon.createStubInstance(NavigationReadTracker)
            tracker.getEntry.returns(entry)
            const range = Range.create(0, 0, 0, 0)
            const built = buildDefinitionFromOutcome({
                status,
                locations: status === 'resolved' ? [{ uri, range }] : [],
                ...(status === 'ambiguous'
                    ? {
                        ambiguityCodes: ['import_scope'] as const,
                        candidates: [{ kind: 'local' as const, label: 'a', uri, range }]
                    }
                    : {})
            }, tracker, () => true)
            assert.deepStrictEqual(built, { missingSourceUris: [uri] })
        })
    }

    for (const replacement of ['x=10000;', 'x=2;']) {
        it('rejects mixed declaration revisions before sorting or merging ' + replacement, () => {
            const h = createHarness()
            const uri = toCanonicalFileUri('file:///ws/script.m')
            h.seedClosed(uri, 'x=1;')
            const original = h.fileInfoIndex.getEntry(uri)
            assert.ok(original != null)
            const first = { ...original }
            const firstFile = physicalFileFor(h, uri)
            h.seedClosed(uri, replacement)
            const current = h.fileInfoIndex.getEntry(uri)
            const tracker = sinon.createStubInstance(NavigationReadTracker)
            tracker.getEntry.returns(current).onFirstCall().returns(first)
            tracker.getPhysicalFile.returns(physicalFileFor(h, uri)).onFirstCall().returns(firstFile)
            const loc = { uri, range: Range.create(0, 0, 0, 0) }
            const built = buildDefinitionFromOutcome({
                status: 'resolved',
                locations: [loc, loc]
            }, tracker, () => true)
            assert.deepStrictEqual(built, { missingSourceUris: [uri] })
        })
    }

    it('detects a replacement immediately after returning a tracked dependency', () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/script.m')
        h.seedClosed(uri, 'x=1;')
        const original = h.fileInfoIndex.getEntry(uri)
        assert.ok(original != null)
        const first = { ...original }
        h.seedClosed(uri, 'x=10000;')
        const current = h.fileInfoIndex.getEntry(uri)
        sinon.stub(h.fileInfoIndex, 'getEntryByCanonicalKey').returns(current).onFirstCall().returns(first)
        const tracker = newTracker(h)
        assert.strictEqual(tracker.getEntry(uri)?.normalizedSourceText, 'x=1;')
        assert.strictEqual(tracker.checkConsistency().consistent, false)
    })

    it('shares physical analysis across aliases and detects replacement before the next attempt', () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/script.m')
        const alias = 'file:///ws/%73cript.m'

        h.seedClosed(uri, '')
        const tracker = newTracker(h)
        const first = tracker.getPhysicalFile(uri)
        assert.ok(first != null)
        const repeated = tracker.getPhysicalFile(alias)
        assert.strictEqual(repeated?.sourceIndex, first.sourceIndex)
        assert.strictEqual(repeated?.symbols, first.symbols)
        assert.strictEqual(repeated?.fileEntity, first.fileEntity)
        assert.deepStrictEqual(first.fileEntity.range, Range.create(0, 0, 0, 0))
        assert.strictEqual(tracker.checkConsistency().consistent, true)

        h.seedClosed(uri, 'x=10000;\n')
        assert.strictEqual(tracker.checkConsistency().consistent, false)
        const current = newTracker(h).getPhysicalFile(uri)
        assert.deepStrictEqual(current?.fileEntity.range, Range.create(0, 0, 0, 8))
    })

    it('keeps physical path snapshots intact across nested siblings', () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/siblings.m')
        const source = [
            'function first()',
            '    function nested()',
            '        function inner()',
            '        end',
            '    end',
            'end',
            'function second()',
            '    function nested()',
            '    end',
            'end'
        ].join('\n')
        const codeInfo = buildNavigationCodeInfo(source)
        const [first, firstNested, firstInner, second, secondNested] = codeInfo.globalScope.functionScopes
        first.range = [0, 0, 5, 3]
        first.nestedScopes = [{
            ...firstNested,
            range: [1, 4, 4, 7],
            isPublic: false,
            nestedScopes: [{ ...firstInner, range: [2, 8, 3, 11], isPublic: false }]
        }]
        second.range = [6, 0, 9, 3]
        second.nestedScopes = [{ ...secondNested, range: [7, 4, 8, 7], isPublic: false }]
        codeInfo.globalScope.functionScopes = [first, second]
        h.seedClosed(uri, source, { codeInfo })

        const symbols = physicalFileFor(h, uri).symbols
        const nested = symbols.filter(node => node.namePath.endsWith('/nested'))
        assert.strictEqual(nested.length, 2)
        assert.deepStrictEqual(nested.map(node => node.namePath), ['first/nested', 'second/nested'])
        assert.deepStrictEqual(nested.map(node => node.namePathSegments), [
            [{ name: 'first' }, { name: 'nested' }],
            [{ name: 'second' }, { name: 'nested' }]
        ])
        assert.deepStrictEqual(nested.map(node => node.containerName), ['first', 'second'])
        const inner = symbols.find(node => node.namePath === 'first/nested/inner')
        assert.ok(inner != null)
        assert.deepStrictEqual(inner.namePathSegments, [{ name: 'first' }, { name: 'nested' }, { name: 'inner' }])
        assert.strictEqual(inner.containerName, 'first/nested')
    })

    it('rejects navigation entities and occurrences backed by another file', () => {
        const h = createHarness()
        const sourceUri = toCanonicalFileUri('file:///ws/main.m')
        const wrongUri = toCanonicalFileUri('file:///ws/other.m')
        const text = 'function y = main()\n    y = 1;\nend\n'
        h.seedClosed(sourceUri, text)
        const entry = h.fileInfoIndex.getEntry(sourceUri)
        const builder = new NavigationFileBuilder()

        assert.strictEqual(builder.pinSource(wrongUri, entry), null)
        const source = builder.pinSource(sourceUri, entry)
        assert.ok(source != null)
        assert.strictEqual(builder.addEntity({ ...physicalFileFor(h, sourceUri).fileEntity, uri: wrongUri }, source), null)
        assert.strictEqual(addDeclarationEntities(builder, [Location.create(wrongUri, Range.create(0, 9, 0, 13))], newTracker(h)), null)
        assert.deepStrictEqual(builder.getMissingSourceUris(), [wrongUri])
        assert.deepStrictEqual(builder.buildFiles(), [])
        assert.deepStrictEqual(builder.buildReferenceFiles(), [])
    })

    it('preserves exact-symbol range precedence and rejects ambiguous matches', () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/main.m')
        h.seedClosed(uri, 'function y = main()\n    y = 1;\nend\nfunction y = helper()\n    y = 2;\nend\n')
        const file = physicalFileFor(h, uri)
        const functions = file.symbols.filter(node => node.leaf.symbol.kind === SymbolKind.Function)
        assert.strictEqual(functions.length, 2)
        const [main, helper] = functions
        const withSymbols = (symbols: typeof file.symbols): PhysicalFileAnalysis => {
            return { codeInfo: file.codeInfo, symbols } as unknown as PhysicalFileAnalysis
        }

        const fullRangeCompetitor = {
            ...helper,
            leaf: {
                ...helper.leaf,
                symbol: { ...helper.leaf.symbol, range: main.leaf.symbol.selectionRange }
            }
        }
        const selected = materializeExactSymbolEntityForLocation(
            Location.create(uri, main.leaf.symbol.selectionRange),
            withSymbols([fullRangeCompetitor, main])
        )
        assert.strictEqual(selected?.namePath, main.namePath)

        const fullRange = materializeExactSymbolEntityForLocation(
            Location.create(uri, main.leaf.symbol.range),
            file
        )
        assert.strictEqual(fullRange?.namePath, main.namePath)

        const ambiguous = materializeExactSymbolEntityForLocation(
            Location.create(uri, main.leaf.symbol.selectionRange),
            withSymbols([main, { ...main, namePath: 'duplicate' }])
        )
        assert.strictEqual(ambiguous, null)
    })

    it('reports missing source evidence when physical file analysis is unavailable for a declaration', () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/main.m')
        h.seedClosed(uri, 'function y = main()\n    y = 1;\nend\n')
        const tracker = newTracker(h)
        sinon.stub(tracker, 'getPhysicalFile').returns(undefined)
        const builder = new NavigationFileBuilder()

        assert.strictEqual(
            addDeclarationEntities(builder, [Location.create(uri, Range.create(0, 9, 0, 13))], tracker),
            null
        )
        assert.deepStrictEqual(builder.getMissingSourceUris(), [uri])
        assert.deepStrictEqual(builder.buildFiles(), [])
        assert.deepStrictEqual(builder.buildReferenceFiles(), [])
    })

    it('uses the indexed URI for named references through a case alias on Windows', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/target.m')
        const alias = toCanonicalFileUri('file:///WS/target.m')
        const text = 'function y = target(x)\n    y = x + 1;\nend\n'
        h.seedClosed(uri, text)

        if (process.platform !== 'win32') {
            const builder = new NavigationFileBuilder()
            const source = builder.pinSource(uri, h.fileInfoIndex.getEntry(uri))
            assert.ok(source != null)
            assert.strictEqual(builder.addEntity({ ...physicalFileFor(h, uri).fileEntity, uri: alias }, source), null)
            return
        }

        const result = await h.session.resolveReferences({
            target: {
                kind: 'name',
                source: sourceFor(h, alias),
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: true,
            includeImports: false
        }, h.documentManager)
        assertCompleteNavigation(result)
        assert.deepStrictEqual(result.files.map(file => file.revision), [sourceFor(h, uri)])
        assertNoEntityUris(result.files)
        assert.deepStrictEqual(result.files[0].entities.map(entity => entity.id), [result.targetEntityId])
        assert.strictEqual(entityUri(result, result.targetEntityId), uri)
        assert.deepStrictEqual(result.files[0].sites.map(site => site.role), ['declaration'])
    })

    it('pins one revision per file across aliases and repeated navigation locations', () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/main.m')
        const alias = 'file:///ws/%6Dain.m'
        const text = 'function y = main()\n    y = 1;\nend\n'
        h.seedOpen(uri, text, 0)
        const first = sourceFor(h, uri)
        const builder = new NavigationFileBuilder()

        const source = builder.pinSource(uri, h.fileInfoIndex.getEntry(uri))
        assert.ok(source != null)
        const id = builder.addEntity(physicalFileFor(h, uri).fileEntity, source)
        assert.ok(id != null)
        assert.deepStrictEqual(builder.pinSource(alias, h.fileInfoIndex.getEntry(alias)), first)
        assert.deepStrictEqual(builder.getPinnedFiles().map(file => file.revision), [first])
        assert.deepStrictEqual(builder.buildFiles().map(file => file.revision), [first])
        assert.deepStrictEqual(builder.buildFiles()[0].entities.map(entity => entity.id), [id])

        // Repeated declaration locations through a percent-encoded alias deduplicate onto the pinned revision.
        const tracker = newTracker(h)
        const firstIds = addDeclarationEntities(builder, [Location.create(alias, Range.create(0, 9, 0, 13))], tracker)
        const secondIds = addDeclarationEntities(builder, [Location.create(uri, Range.create(0, 9, 0, 13))], tracker)
        assert.ok(firstIds != null && secondIds != null)
        assert.deepStrictEqual(secondIds, firstIds)
        assert.deepStrictEqual(builder.getPinnedFiles().map(file => file.revision), [first])
        assert.strictEqual(builder.buildFiles().length, 1)

        h.seedOpen(uri, text, 1)
        assert.strictEqual(builder.pinSource(uri, h.fileInfoIndex.getEntry(uri)), null)
        assert.strictEqual(builder.pinSource(alias, h.fileInfoIndex.getEntry(alias)), null)
        assert.deepStrictEqual(builder.getMissingSourceUris(), [uri])
        assert.deepStrictEqual(builder.getPinnedFiles().map(file => file.revision), [first])
    })

    it('N05: rejects bound open version mismatch, same-version text digest mismatch, lifecycle mismatch, and in-flight transition as terminal ContentModified with 0 retries', async () => {
        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        const callerSrc = 'function y = caller(x)\n    y = callee(x);\nend\n'
        const calleeSrc = 'function y = callee(x)\n    y = x + 1;\nend\n'
        const callerSha = h.seedOpen(callerUri, callerSrc, 2)
        h.seedClosed(calleeUri, calleeSrc)
        h.pathMap.set('callee', calleeUri)

        // 1. Open version mismatch -> ContentModified, 0 resolvePath calls
        const badVersionParams: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: callerSha },
                position: Position.create(1, 10)
            }
        }
        await assert.rejects(
            async () => await h.session.resolveDefinitionV6(badVersionParams, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.getResolveCalls(), 0)

        // 2. Same-version text digest mismatch -> ContentModified, 0 resolvePath calls
        const badDigestParams: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'open', openVersion: 2, textUtf8Sha256: sha256Hex('different text') },
                position: Position.create(1, 10)
            }
        }
        await assert.rejects(
            async () => await h.session.resolveDefinitionV6(badDigestParams, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.getResolveCalls(), 0)

        // 3. Closed source record when document is actually open -> ContentModified
        const lifecycleMismatchParams: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                position: Position.create(1, 10)
            }
        }
        await assert.rejects(
            async () => await h.session.resolveDefinitionV6(lifecycleMismatchParams, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.getResolveCalls(), 0)

        // 4. In-flight bound-input lifecycle transition (close + reopen with same text/version during resolvePath) -> terminal ContentModified, 1 call (no retry)
        h.setResolveHook((_expr, callNum) => {
            if (callNum === 1) {
                h.fileInfoIndex.markDocumentClosed(callerUri)
                h.seedOpen(callerUri, callerSrc, 2)
            }
        })
        const validOpenParams: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'open', openVersion: 2, textUtf8Sha256: callerSha },
                position: Position.create(1, 10)
            }
        }
        await assert.rejects(
            async () => await h.session.resolveDefinitionV6(validOpenParams, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(h.getResolveCalls(), 1, 'Bound input transition must be terminal with 0 retries')
    })

    for (const operation of ['definition', 'references', 'named references', 'implementations', 'outgoing calls']) {
        it('rejects a reopened source during path synchronization for ' + operation, async () => {
            const h = createHarness(true)
            const uri = toCanonicalFileUri('file:///ws/caller.m')
            const text = operation === 'outgoing calls' ? 'y = callee(2);\n' : 'function y = caller(x)\n    y = callee(x);\nend\n'
            const source = { uri, lifecycleState: 'open' as const, openVersion: 2, textUtf8Sha256: h.seedOpen(uri, text, 2) }
            const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
            h.seedClosed(calleeUri, 'function y = callee(x)\n    y = x + 1;\nend\n')
            h.pathMap.set('callee', calleeUri)
            h.setEnsurePathReadyHook(n => {
                if (n === 1) {
                    h.fileInfoIndex.markDocumentClosed(uri)
                    h.seedOpen(uri, text, 2)
                }
            })
            const target = { kind: 'position' as const, source, position: Position.create(1, 10) }
            const run = async (): Promise<unknown> => {
                switch (operation) {
                    case 'definition': return await h.session.resolveDefinitionV6({ target }, h.documentManager)
                    case 'implementations': return await h.session.resolveImplementations({ target }, h.documentManager)
                    case 'outgoing calls': return await h.session.resolveOutgoingCalls({ target: { kind: 'script', source } }, h.documentManager)
                    default: return await h.session.resolveReferences({
                        target: operation === 'references'
                            ? target
                            : { kind: 'name', source, selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' } },
                        includeDeclaration: false,
                        includeImports: false
                    }, h.documentManager)
                }
            }
            await assert.rejects(run, (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
            assert.strictEqual(h.getEnsurePathReadyCalls(), 1)
        })
    }

    it('rejects an observed disk replacement before preparation even when the original bytes return', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/target.m')
        const text = 'function y = target(x)\n    y = x + 1;\nend\n'
        h.seedClosed(uri, text)
        h.setEnvHook(() => {
            h.seedClosed(uri, text.replace('+ 1', '+ 2'))
            h.seedClosed(uri, text)
        })
        await assert.rejects(h.session.resolveReferences({
            target: { kind: 'name', source: sourceFor(h, uri), selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' } },
            includeDeclaration: true,
            includeImports: false
        }, h.documentManager), (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
        assert.strictEqual(h.getEnsurePathReadyCalls(), 0)
    })

    it('rejects a source changed on disk during path synchronization before resolving the symbol', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/caller.m')
        const text = 'function y = caller(x)\n    y = callee(x);\nend\n'
        h.seedClosed(uri, text)
        const callee = toCanonicalFileUri('file:///ws/callee.m')
        h.seedClosed(callee, 'function y = callee(x)\n    y = x + 1;\nend\n')
        h.pathMap.set('callee', callee)
        // The file watcher has not yet reported the write. A later restore would mask it.
        h.setEnsurePathReadyHook(() => {
            h.diskFiles.set(canonicalFileKey(uri), Buffer.from(text.replace('callee', 'other')))
        })
        h.setResolveHook(() => {
            h.diskFiles.set(canonicalFileKey(uri), Buffer.from(text))
        })
        await assert.rejects(h.session.resolveDefinitionV6({
            target: { kind: 'position', source: sourceFor(h, uri), position: Position.create(1, 10) }
        }, h.documentManager), (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
        assert.strictEqual(h.getEnsurePathReadyCalls(), 1)
        assert.strictEqual(h.getResolveCalls(), 0)
    })

    for (const code of [LSPErrorCodes.RequestCancelled, ErrorCodes.InternalError]) {
        it('preserves a path error while the target changes, code ' + code, async () => {
            const h = createHarness()
            const uri = toCanonicalFileUri('file:///ws/caller.m')
            const text = 'function y = caller(x)\n    y = callee(x);\nend\n'
            const source = { uri, lifecycleState: 'open' as const, openVersion: 1, textUtf8Sha256: h.seedOpen(uri, text, 1) }
            const failure = new ResponseError(code, 'Path synchronization interrupted')
            h.setEnsurePathReadyHook(() => {
                h.fileInfoIndex.markDocumentClosed(uri)
                h.seedOpen(uri, text, 1)
                throw failure
            })
            await assert.rejects(h.session.resolveDefinitionV6({
                target: { kind: 'position', source, position: Position.create(1, 10) }
            }, h.documentManager), (error: unknown) => error === failure)
            assert.strictEqual(h.getEnsurePathReadyCalls(), 1)
        })
    }

    it('rejects a reopened source before retrying an invalidated reference scan', async () => {
        const h = createHarness(true)
        const uri = toCanonicalFileUri('file:///ws/caller.m')
        const text = 'function y = caller(x)\n    y = callee(x);\nend\n'
        const source = { uri, lifecycleState: 'open' as const, openVersion: 2, textUtf8Sha256: h.seedOpen(uri, text, 2) }
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        h.seedClosed(calleeUri, 'function y = callee(x)\n    y = x + 1;\nend\n')
        h.pathMap.set('callee', calleeUri)
        h.setResolveHook((_expr, n) => {
            if (n === 1) {
                h.fileInfoIndex.markDocumentClosed(uri)
                h.seedOpen(uri, text, 2)
            }
        })
        await assert.rejects(h.session.resolveReferences({
            target: { kind: 'position', source, position: Position.create(1, 10) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager), (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
    })

    it('N15 & N16: retries once on a dependency change and fails with ContentModified after two changes', async () => {
        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        const callerSrc = 'function y = caller(x)\n    y = callee(x);\nend\n'
        const calleeV1 = 'function y = callee(x)\n    y = x + 1;\nend\n'
        const calleeV2 = '% header comment\nfunction y = callee(x)\n    y = x + 2;\nend\n'
        const callerSha = h.seedClosed(callerUri, callerSrc)
        h.seedClosed(calleeUri, calleeV1)
        h.pathMap.set('callee', calleeUri)

        // N15: 1 dependency change during attempt 1 (pathEpoch + calleeV2) -> attempt 1 discarded, attempt 2 returns fresh v2 range & digest
        let v2Sha = ''
        h.setResolveHook((_expr, callNum) => {
            if (callNum === 1) {
                h.setPathEpoch(2)
                v2Sha = h.seedClosed(calleeUri, calleeV2)
            }
        })
        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                position: Position.create(1, 10)
            }
        }
        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.ok(res.status === 'resolved')
        assert.strictEqual(h.getResolveCalls(), 2)
        assertNoEntityUris(res.files)
        const decl = entityById(res, res.declarationIds[0])!
        assert.strictEqual(decl.selectionRange.start.line, 1)
        assert.strictEqual(entityUri(res, res.declarationIds[0]), calleeUri)
        const calleeFile = res.files.find(f => f.revision.uri === calleeUri)!
        assert.ok(calleeFile.revision.lifecycleState === 'closed')
        assert.strictEqual(calleeFile.revision.rawByteSha256, v2Sha)

        // N16: 2 consecutive dependency changes (then stability) -> terminal ContentModified after attempt 2
        let localCalls = 0
        h.setResolveHook(() => {
            localCalls += 1
            if (localCalls <= 2) {
                h.setPathEpoch(2 + localCalls)
                h.seedClosed(calleeUri, `% rev ${localCalls}\nfunction y = callee(x)\n    y = x + ${localCalls};\nend\n`)
            }
        })
        await assert.rejects(
            async () => await h.session.resolveDefinitionV6(params, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(localCalls, 2, 'Must stop after 2 attempts without a 3rd retry')
    })

    it('N16: a change to the source that alters reference scope stops analysis immediately', async () => {
        const h = createHarness(true)
        const clsUri = toCanonicalFileUri('file:///ws/MyClass.m')
        const callerUri = toCanonicalFileUri('file:///ws/use_cls.m')

        // Initially MyClass.secret is private static -> local_class / private_static_method scope
        const privateClsSrc = [
            'classdef MyClass',
            '    methods (Static, Access = private)',
            '        function y = helper(x)',
            '            y = x + 1;',
            '        end',
            '    end',
            'end'
        ].join('\n') + '\n'
        const publicClsSrc = [
            'classdef MyClass',
            '    methods (Static)',
            '        function y = helper(x)',
            '            y = x + 1;',
            '        end',
            '    end',
            'end'
        ].join('\n') + '\n'
        const callerSrc = 'function y = use_cls()\n    y = MyClass.helper(1);\nend\n'

        h.seedClosed(clsUri, privateClsSrc)
        h.seedClosed(callerUri, callerSrc)
        h.pathMap.set('MyClass', clsUri)

        let flushCalls = 0
        const deps = (h.session as unknown as {
            deps: { documentIndexer: DocumentIndexer, workspaceIndexer: WorkspaceIndexer }
        }).deps
        const origFlush = deps.documentIndexer.ensureAllOpenDocumentsIndexed
        deps.documentIndexer.ensureAllOpenDocumentsIndexed = async (docs) => {
            flushCalls += 1
            if (flushCalls === 1) {
                h.seedClosed(clsUri, publicClsSrc)
            }
            return await origFlush(docs)
        }

        const refParams: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, clsUri),
                selector: { kind: 'namePath', segments: [{ name: 'helper' }], matchMode: 'suffix' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        await assert.rejects(
            async () => await h.session.resolveReferences(refParams, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(flushCalls, 1)
    })

    it('N17: invalidates pinned state when an @Class sibling replaces CodeInfo identity without changing original file bytes', async () => {
        const h = createHarness(true)
        const widgetDir = toCanonicalFileUri('file:///ws/@Widget')
        const classdefUri = toCanonicalFileUri('file:///ws/@Widget/Widget.m')
        const methodUri = toCanonicalFileUri('file:///ws/@Widget/compute.m')
        const helperUri = toCanonicalFileUri('file:///ws/callee.m')

        const classdefSrc = 'classdef Widget\n    methods\n        y = compute(obj, x)\n    end\nend\n'
        const methodV1 = 'function y = compute(obj, x)\n    y = callee(x);\nend\n'
        const methodV2 = 'function y = compute(obj, x)\n    % updated sibling\n    y = callee(x);\nend\n'
        const helperSrc = 'function y = callee(x)\n    y = x + 1;\nend\n'

        const classdefSha = h.seedClosed(classdefUri, classdefSrc, { classDefFolder: widgetDir })
        h.seedClosed(methodUri, methodV1, { classDefFolder: widgetDir, isExternalClassMethod: true })
        h.seedClosed(helperUri, helperSrc)
        h.pathMap.set('Widget', classdefUri)

        const beforeClassdefEntry = h.fileInfoIndex.getEntry(classdefUri)!
        const beforeCodeInfo = beforeClassdefEntry.codeInfo
        const beforeGen = beforeClassdefEntry.generation

        // Mutate sibling @Widget/compute.m during attempt 1 (rebuilds @Widget class aggregate & replaces Widget.m CodeInfo without changing Widget.m bytes or generation!)
        let siblingMutated = false
        let methodV2Sha = ''
        h.setResolveHook((_expr, callNum) => {
            if (callNum === 1 && !siblingMutated) {
                siblingMutated = true
                methodV2Sha = h.seedClosed(methodUri, methodV2, { classDefFolder: widgetDir, isExternalClassMethod: true })
            }
        })

        // Trigger via resolvePath inside an @Widget method call or prototype lookup
        const origGetClassInfo = h.fileInfoIndex.getClassInfo.bind(h.fileInfoIndex)
        let classInfoReads = 0
        sinon.stub(h.fileInfoIndex, 'getClassInfo').callsFake((classKey: string) => {
            classInfoReads += 1
            if (classInfoReads === 2 && !siblingMutated) {
                siblingMutated = true
                methodV2Sha = h.seedClosed(methodUri, methodV2, { classDefFolder: widgetDir, isExternalClassMethod: true })
            }
            return origGetClassInfo(classKey)
        })

        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: classdefUri, lifecycleState: 'closed', rawByteSha256: classdefSha },
                position: Position.create(2, 13)
            }
        }
        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.strictEqual(siblingMutated, true, 'Expected sibling mutation during attempt 1')
        assert.strictEqual(h.fileInfoIndex.getEntry(classdefUri)!.generation, beforeGen, 'Original Widget.m generation stayed unchanged')
        assert.notStrictEqual(h.fileInfoIndex.getEntry(classdefUri)!.codeInfo, beforeCodeInfo, 'Aggregate rebuild replaced Widget.m CodeInfo identity')
        assert.strictEqual(res.status, 'resolved')
        // Must have retried and returned fresh compute.m v2 digest!
        assertNoEntityUris(res.files)
        const implFile = res.files.find(f => f.revision.uri === methodUri)!
        assert.ok(implFile.revision.lifecycleState === 'closed')
        assert.strictEqual(implFile.revision.rawByteSha256, methodV2Sha)
        assert.strictEqual(entityUri(res, res.declarationIds[0]), methodUri)
    })

    it('N18: completes targeted definition with lazy indexing of unread dependency without self-invalidation', async () => {
        const h = createHarness(false) // indexWorkspace = false
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        const callerSrc = 'function y = caller(x)\n    y = callee(x);\nend\n'
        const calleeSrc = 'function y = callee(x)\n    y = x + 1;\nend\n'

        const callerSha = h.seedClosed(callerUri, callerSrc)
        // Put callee.m on disk ONLY — NOT yet in FileInfoIndex!
        const calleeBuf = Buffer.from(calleeSrc, 'utf8')
        h.diskFiles.set(canonicalFileKey(calleeUri), calleeBuf)
        h.pathMap.set('callee', calleeUri)
        assert.strictEqual(h.fileInfoIndex.getEntry(calleeUri), undefined)

        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                position: Position.create(1, 10)
            }
        }
        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.ok(res.status === 'resolved')
        assert.strictEqual(h.getResolveCalls(), 1, 'Lazy load must complete on attempt 1 without self-invalidation')
        assert.strictEqual(h.getIndexCalls(), 1)
        assertNoEntityUris(res.files)
        const decl = entityById(res, res.declarationIds[0])!
        assert.ok(decl != null)
        assert.strictEqual(entityUri(res, res.declarationIds[0]), calleeUri)
        const calleeFile = res.files.find(f => f.revision.uri === calleeUri)!
        assert.ok(calleeFile.revision.lifecycleState === 'closed')
        assert.strictEqual(calleeFile.revision.rawByteSha256, sha256Hex(calleeBuf))
    })

    it('N22: preserves exact hashes and UTF-16 coordinates for BOM, CRLF, bare CR, and astral/non-BMP vectors', async () => {
        const { vectors } = loadMatlabFixture('matlab-source-revision')

        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const callerSrc = 'function y = caller()\n    demo();\nend\n'
        const callerSha = h.seedClosed(callerUri, callerSrc)

        for (const name of ['bom_crlf', 'bare_cr', 'non_bmp'] as const) {
            const vec = vectors[name]
            const rawBuf = Buffer.from(vec.rawBytesBase64, 'base64')
            assert.strictEqual(sha256Hex(rawBuf), vec.rawByteSha256)

            const demoUri = toCanonicalFileUri(`file:///ws/demo_${name}.m`)
            h.seedClosed(demoUri, rawBuf)
            h.pathMap.set('demo', demoUri)

            const res = await h.session.resolveDefinitionV6(
                {
                    target: {
                        kind: 'position',
                        source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                        position: Position.create(1, 5)
                    }
                },
                h.documentManager
            )
            assert.ok(res.status === 'resolved', `Expected resolved for ${name}`)
            assertNoEntityUris(res.files)
            const srcFile = res.files.find(f => f.revision.uri === demoUri)!
            assert.ok(srcFile.revision.lifecycleState === 'closed')
            assert.strictEqual(srcFile.revision.rawByteSha256, vec.rawByteSha256)
            const decl = entityById(res, res.declarationIds[0])!
            assert.ok(decl != null)
            assert.strictEqual(entityUri(res, res.declarationIds[0]), demoUri)
            assert.strictEqual(decl.selectionRange.start.line, 0)
            assert.strictEqual(decl.selectionRange.start.character, 9)
            assert.strictEqual(decl.selectionRange.end.character, 13)
        }
    })

    it('N26: incomplete named scope returns target_incomplete rather than target_not_found or complete empty references', async () => {
        const h = createHarness(true)
        const brokenUri = toCanonicalFileUri('file:///ws/broken.m')
        h.diskFiles.set(canonicalFileKey(brokenUri), Buffer.from('function broken('))
        h.setIndexHook(() => ({ status: 'error' }))
        h.fileInfoIndex.markFileFailed(brokenUri, 'Syntax error during parse')

        const params: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, brokenUri),
                selector: { kind: 'namePath', segments: [{ name: 'anything' }], matchMode: 'suffix' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        await assert.rejects(
            async () => await h.session.resolveReferences(params, h.documentManager),
            (err: unknown) => {
                if (!(err instanceof ResponseError) || err.code !== LSPErrorCodes.RequestFailed) {
                    return false
                }
                const data = err.data as { reason?: string, failedFiles?: Array<{ uri: string, reason: string }> } | undefined
                return data?.reason === 'target_incomplete' && Array.isArray(data.failedFiles) && data.failedFiles.length === 1
            }
        )
    })

    it('N28: invalidates on MATLAB session change during await and preserves non-retryable PathResolver error without retry', async () => {
        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        const callerSrc = 'function y = caller(x)\n    y = callee(x);\nend\n'
        const calleeSrc = 'function y = callee(x)\n    y = x + 1;\nend\n'
        const callerSha = h.seedClosed(callerUri, callerSrc)
        h.seedClosed(calleeUri, calleeSrc)
        h.pathMap.set('callee', calleeUri)

        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                position: Position.create(1, 10)
            }
        }

        // 1. MATLAB established session changes during attempt 1 -> retries and succeeds on attempt 2
        h.setResolveHook((_expr, callNum) => {
            if (callNum === 1) {
                h.setSessionRevision('2:1')
            }
        })
        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.strictEqual(res.status, 'resolved')
        assert.strictEqual(h.getResolveCalls(), 2, 'Session change during attempt 1 must trigger retry')

        // 2. Non-retryable PathResolver error -> fails immediately with InternalError (NO retry!)
        let errCalls = 0
        h.setResolveHook(() => {
            errCalls += 1
            return { status: 'error', message: 'MATLAB worker crashed' }
        })
        await assert.rejects(
            async () => await h.session.resolveDefinitionV6(params, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError && /MATLAB worker crashed/.test(err.message)
        )
        assert.strictEqual(errCalls, 1, 'Non-retryable PathResolver error must not consume a consistency retry')
    })

    it('reports workspace limitations separately from skipped files for references and implementations', async () => {
        const skippedFiles = ['LargeA', 'LargeB'].map(name => toCanonicalFileUri('file:///ws/' + name + '.m'))
        const h = createHarness(true, 'file:///ws', {
            skippedFiles,
            discoveryError: 'Could not enumerate file:///ws/unavailable',
            releaseUnavailable: true
        })
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        const base = toCanonicalFileUri('file:///ws/Base.m')
        const child = toCanonicalFileUri('file:///ws/Child.m')
        h.seedClosed(target, 'function y = target(x)\n    y = x + 1;\nend\n')
        h.seedClosed(caller, 'function y = caller(x)\n    y = target(x);\nend\n')
        h.seedClosed(base, 'classdef Base\nend\n')
        h.seedClosed(child, 'classdef Child < Base\nend\n')
        h.pathMap.set('target', target)
        h.pathMap.set('Base', base)

        const refs = await h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 13) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)
        const impl = await h.session.resolveImplementations({
            target: { kind: 'position', source: sourceFor(h, base), position: Position.create(0, 9) }
        }, h.documentManager)

        for (const result of [refs, impl]) {
            assert.ok(result.outcome === 'analyzed')
            assert.deepStrictEqual(result.limitations, ['release_unavailable', 'workspace_discovery'])
            assert.ok(!('status' in result))
            assert.ok(!('coverageCauses' in result))
            assert.deepStrictEqual(result.skippedFiles, skippedFiles)
        }
        assert.deepStrictEqual(refs.files.filter(file => file.sites.length > 0).map(file => file.revision.uri), [caller])
        assertNoEntityUris(impl.files)
        assert.deepStrictEqual(impl.implementationIds.map(id => entityUri(impl, id)), [child])
    })

    for (const [label, position] of [
        ['comment', Position.create(0, 4)],
        ['whitespace', Position.create(1, 2)]
    ] as const) {
        it('reports target_not_found for a reference position in ' + label, async () => {
            const h = createHarness()
            const uri = toCanonicalFileUri('file:///ws/script.m')
            h.seedClosed(uri, '% note\n    x = 1;\n')
            await assert.rejects(h.session.resolveReferences({
                target: { kind: 'position', source: sourceFor(h, uri), position },
                includeDeclaration: false,
                includeImports: false
            }, h.documentManager), (error: unknown) => {
                assert.ok(error instanceof ResponseError)
                assert.strictEqual(error.code, LSPErrorCodes.RequestFailed)
                assert.ok(error.message.trim().length > 0)
                assert.deepStrictEqual(error.data, { reason: 'target_not_found', message: error.message })
                return true
            })
        })
    }

    it('reports ContentModified before target_not_found when the reference source changes during selection', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/script.m')
        h.seedClosed(uri, '% note\n')

        // Change only the disk bytes as the workspace snapshot is captured after target inspection.
        const getRevision = h.fileInfoIndex.getContentRevision.bind(h.fileInfoIndex)
        sinon.stub(h.fileInfoIndex, 'getContentRevision').callsFake(() => {
            h.diskFiles.set(canonicalFileKey(uri), Buffer.from('  note = 1;\n'))
            return getRevision()
        })
        await assert.rejects(h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, uri), position: Position.create(0, 4) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager), (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
        assert.strictEqual(h.getEnsurePathReadyCalls(), 1)
    })

    it('returns complete reference evidence with no sites for an unused function', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/unused.m')
        h.seedClosed(uri, 'function unused()\nend\n')
        const source = sourceFor(h, uri)
        const result = await h.session.resolveReferences({
            target: { kind: 'position', source, position: Position.create(0, 9) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        assertCompleteNavigation(result)
        assertNoEntityUris(result.files)
        assert.deepStrictEqual(result.files.map(file => ({ revision: file.revision, sites: file.sites })), [{ revision: source, sites: [] }])
        assert.deepStrictEqual(result.files[0].entities.map(entity => entity.id), [result.targetEntityId])
        assert.strictEqual(entityById(result, result.targetEntityId)?.name, 'unused')
    })

    it('projects nonempty reference candidates to exact public wire records', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const script = toCanonicalFileUri('file:///ws/setup.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        h.seedClosed(target, 'function target()\nend\n')
        h.seedClosed(script, 'target = 1;\n')
        h.seedClosed(caller, "function caller()\n    run('setup.m');\nend\n")
        h.pathMap.set('target', target)
        h.pathMap.set('setup', script)

        const result = await h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 9) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        assert.ok(result.outcome === 'analyzed')
        assert.deepStrictEqual(result.unresolvedCandidates, [{
            uri: caller,
            range: Range.create(1, 4, 1, 18),
            expression: "run('setup.m')",
            causeCode: 'script_variable_conflict'
        }])
        assert.strictEqual('reason' in result.unresolvedCandidates[0], false)
    })

    it('returns unsupported without a target for a reference to an unresolved function', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/script.m')
        h.seedClosed(uri, 'missingFunction(1);\n')
        const result = await h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, uri), position: Position.create(0, 3) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        assert.ok(result.outcome === 'unsupported')
        assert.ok(result.reason.trim().length > 0)
        assert.deepStrictEqual(result, {
            outcome: 'unsupported',
            reason: result.reason,
            files: [],
            failedFiles: [],
            skippedFiles: [],
            unresolvedCandidates: []
        })
    })

    it('finds callers in previously unmatched files when the reference target changes', async () => {
        const h = createHarness()
        const first = toCanonicalFileUri('file:///ws/first.m')
        const second = toCanonicalFileUri('file:///ws/second.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        const script = toCanonicalFileUri('file:///ws/demo.m')
        const local = toCanonicalFileUri('file:///ws/local.m')
        h.seedClosed(first, 'function first()\nend\n')
        h.seedClosed(second, 'function second()\nend\n')
        h.seedClosed(caller, 'function caller()\n    first();\nend\n')
        h.seedClosed(script, '% script\nsecond();\nsecond();\n')
        h.seedClosed(local, 'function local()\n    second();\nend\nfunction second()\nend\n')
        h.pathMap.set('first', first)
        h.pathMap.set('second', second)

        const sites = async (uri: string) => {
            const result = await h.session.resolveReferences({
                target: { kind: 'position', source: sourceFor(h, uri), position: Position.create(0, 9) },
                includeDeclaration: false,
                includeImports: false
            }, h.documentManager)
            assertCompleteNavigation(result)
            return result.files.flatMap(file => file.sites.map(site => [file.revision.uri, site.span]))
        }

        assert.deepStrictEqual(await sites(first), [[caller, Range.create(1, 4, 1, 9)]])
        assert.deepStrictEqual(await sites(second), [[script, Range.create(1, 0, 1, 6)], [script, Range.create(2, 0, 2, 6)]])
    })

    it('includes a new caller when an unrelated file changes during the first reference scan', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        const other = toCanonicalFileUri('file:///ws/other.m')
        h.seedClosed(target, 'function target()\nend\n')
        h.seedClosed(caller, 'function caller()\n    target();\nend\n')
        h.seedClosed(other, 'function other()\nend\n')
        h.pathMap.set('target', target)
        h.setResolveHook((_expr, n) => {
            if (n === 1) h.seedClosed(other, 'function other()\n    target();\nend\n')
        })
        const result = await h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 9) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)
        assertCompleteNavigation(result)
        assert.deepStrictEqual(result.files.flatMap(file => file.sites.map(() => file.revision.uri)).sort(), [caller, other])
    })

    it('rechecks sparse callers after equal-size scope changes, edits and a new dynamic call', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const first = toCanonicalFileUri('file:///ws/first.m')
        const second = toCanonicalFileUri('file:///ws/second.m')
        const unused = toCanonicalFileUri('file:///ws/unused.m')
        h.seedClosed(target, 'function target()\nend\n')
        h.seedClosed(first, 'function first()\n    target();\nend\n')
        h.seedClosed(second, 'function second()\n    target();\nend\n')
        h.seedClosed(unused, 'function unused()\nend\n')
        h.pathMap.set('target', target)
        h.eligibleKeys.delete(canonicalFileKey(second))

        const query = async () => await h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 9) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)
        const callers = async (): Promise<string[]> => {
            const result = await query()
            assertCompleteNavigation(result)
            return result.files.flatMap(file => file.sites.map(() => file.revision.uri)).sort()
        }

        assert.deepStrictEqual(await callers(), [first])
        assert.deepStrictEqual(await callers(), [first])
        h.eligibleKeys.delete(canonicalFileKey(first))
        h.eligibleKeys.add(canonicalFileKey(second))
        h.bumpMutationEpoch()
        assert.deepStrictEqual(await callers(), [second])

        h.seedClosed(unused, 'function unused()\n    target();\nend\n')
        assert.deepStrictEqual(await callers(), [second, unused])
        h.seedClosed(second, 'function second()\n    feval(getenv("ENTRY_POINT"));\nend\n')
        const changed = await query()
        assert.strictEqual(changed.outcome, 'analyzed')
        assert.deepStrictEqual(changed.unresolvedCandidates.map(item => [item.uri, item.causeCode]), [[second, 'dynamic_dispatch']])
        assert.deepStrictEqual(await query(), changed)
    })

    it('uses each caller batch result and checks private siblings again on the next search', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const shadow = toCanonicalFileUri('file:///ws/a/private/target.m')
        const first = toCanonicalFileUri('file:///ws/a/first.m')
        const second = toCanonicalFileUri('file:///ws/a/second.m')
        const third = toCanonicalFileUri('file:///ws/b/third.m')
        const fourth = toCanonicalFileUri('file:///ws/b/fourth.m')
        h.seedClosed(target, 'function target()\nend\n')
        for (const [uri, name] of [[first, 'first'], [second, 'second'], [third, 'third'], [fourth, 'fourth']]) {
            h.seedClosed(uri, 'function ' + name + '()\n    unrelated();\n    target();\n    target();\nend\n')
        }
        h.pathMap.set('target', target)
        const resolved = (uri: string): PathResolutionResult => ({
            status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri) as string
        })
        h.pathResolver.resolvePathsBatch = async requests => requests.map(request => {
            if (request.contextFileUri === third) return resolved(toCanonicalFileUri('file:///elsewhere/target.m'))
            if (request.contextFileUri === fourth) return { status: 'error', message: 'retry individually' }
            return resolved(target)
        })
        const callers = async (): Promise<string[]> => {
            const result = await h.session.resolveReferences({
                target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 9) },
                includeDeclaration: false,
                includeImports: false
            }, h.documentManager)
            assertCompleteNavigation(result)
            return result.files.flatMap(file => file.sites.map(() => file.revision.uri))
        }

        assert.deepStrictEqual(await callers(), [first, first, second, second, fourth, fourth])
        h.seedClosed(shadow, 'function target()\nend\n')
        assert.deepStrictEqual(await callers(), [fourth, fourth])
    })

    it('keeps repeated reference sites separate across private shadows and path changes', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/a/caller.m')
        const other = toCanonicalFileUri('file:///ws/b/caller.m')
        const shadow = toCanonicalFileUri('file:///ws/b/private/target.m')
        const source = 'function caller()\n    target();\n    target();\nend\n'
        h.seedClosed(target, 'function target()\nend\n')
        h.seedClosed(caller, source)
        h.seedClosed(other, source)
        h.seedClosed(shadow, 'function target()\nend\n')
        h.pathMap.set('target', target)

        const query = async () => await h.session.resolveReferences({
            target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 9) },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        const result = await query()
        assertCompleteNavigation(result)
        assert.deepStrictEqual(result.files.flatMap(file => file.sites.map(site => [file.revision.uri, site.span])), [
            [caller, Range.create(1, 4, 1, 10)],
            [caller, Range.create(2, 4, 2, 10)]
        ])

        h.pathMap.delete('target')
        h.invalidateResolverCache()
        const changed = await query()
        assert.ok(changed.outcome === 'analyzed')
        assert.deepStrictEqual(changed.unresolvedCandidates.map(item => [item.uri, item.range, item.causeCode]), [
            [caller, Range.create(1, 4, 1, 10), 'unverified_reference'],
            [caller, Range.create(2, 4, 2, 10), 'unverified_reference']
        ])
    })

    it('reports the current local owner after an equal-length caller edit and a change to a script', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        h.seedClosed(target, 'function target()\nend\n')
        h.pathMap.set('target', target)

        const owner = async (): Promise<string> => {
            const result = await h.session.resolveReferences({
                target: { kind: 'position', source: sourceFor(h, target), position: Position.create(0, 9) },
                includeDeclaration: false,
                includeImports: false
            }, h.documentManager)
            assertCompleteNavigation(result)
            const file = result.files.find(group => group.revision.uri === caller)
            assert.ok(file != null)
            assert.deepStrictEqual(file.revision, sourceFor(h, caller))
            assert.strictEqual(file.sites.length, 1)
            const site = file.sites[0]
            assert.ok('ownerId' in site)
            const entity = file.entities.find(item => item.id === site.ownerId)
            assert.ok(entity != null)
            return entity.name
        }

        h.seedOpen(caller, 'function caller()\nend\nfunction alpha()\n    target();\nend\n', 1)
        assert.strictEqual(await owner(), 'alpha')
        assert.strictEqual(await owner(), 'alpha')
        h.seedOpen(caller, 'function caller()\nend\nfunction bravo()\n    target();\nend\n', 2)
        assert.strictEqual(await owner(), 'bravo')
        h.seedOpen(caller, 'target();\n', 3)
        assert.strictEqual(await owner(), 'caller')
    })

    it('keeps recursive targets fresh and reuses only matching owners from the submitted base', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        h.seedClosed(target, 'function y = target(x)\n    y = target(x-1);\nend\n')
        h.seedClosed(caller, 'function z = caller(a)\n    z = target(a);\nend\n')
        h.pathMap.set('target', target)
        const result = await h.session.resolveReferences({
            target: {
                kind: 'name',
                source: sourceFor(h, target),
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)
        assertCompleteNavigation(result)
        const files = result.files.map(encodeReferenceRuns)
        const reply = { ...result, files, readLease: { inputs: ['caller.m', 'target.m'] } }
        const deltas = new ReferenceDeltas()
        const first = deltas.encode(reply, 0)
        assert.deepStrictEqual(first.files, files)
        assert.ok(first.referenceDelta != null)
        const [owner, recursive] = files
        const renumbered = {
            ...owner,
            entities: owner.entities.map(e => ({ ...e, id: 'new' })),
            runs: owner.runs.map(run => ({ ...run, ownerId: 'new' }))
        }
        const second = deltas.encode({ ...reply, files: [recursive, renumbered] }, first.referenceDelta.cursor)
        assert.ok(second.outcome === 'analyzed' && second.referenceDelta != null)
        assert.deepStrictEqual(second.referenceDelta.order, [-1, 0])
        assert.strictEqual(second.referenceDelta.inputsUnchanged, true)
        assert.strictEqual(second.files[0].revision.uri, target)
        assert.deepStrictEqual(second.files[0].runs, [{ ...recursive.runs[0], ownerId: second.targetEntityId }])

        const changed = { ...owner, runs: owner.runs.map(run => ({ ...run, spans: [2, 8, 2, 14] })) }
        const third = deltas.encode({ ...reply, files: [changed, recursive] }, second.referenceDelta.cursor)
        assert.strictEqual(third.files.length, 2)
        const concurrent = deltas.encode(reply, second.referenceDelta.cursor)
        assert.deepStrictEqual(concurrent.files, files)
        assert.ok(concurrent.referenceDelta != null)
        const partial = { ...reply, skippedFiles: [caller] }
        assert.deepStrictEqual(deltas.encode(partial, concurrent.referenceDelta.cursor), partial)
        deltas.reset()
        assert.deepStrictEqual(deltas.encode(reply, concurrent.referenceDelta.cursor).files, files)
    })

    it('groups reference sites by indexed revision and preserves each physical owner', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        const script = toCanonicalFileUri('file:///ws/run_demo.m')
        h.seedClosed(target, 'function y = target(x)\n    y = x + 1;\nend\n')
        h.seedClosed(script, 'first = target(1);\n%% Analysis\nsecond = target(2);\n')
        h.seedOpen(caller, 'function z = caller(a)\n    a = target(a);\n    z = target(a);\nend\n', 0)
        h.pathMap.set('target', target)

        const result = await h.session.resolveReferences({
            target: {
                kind: 'name',
                source: sourceFor(h, target),
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        assertCompleteNavigation(result)
        assert.deepStrictEqual(result.files.map(file => file.revision), [caller, script, target].map(uri => sourceFor(h, uri)))
        assertNoEntityUris(result.files)
        const [callerFile, scriptFile, targetFile] = result.files
        assert.deepStrictEqual(targetFile.sites, [])
        assert.deepStrictEqual(callerFile.entities.map(entity => [entity.name, entity.namePath]), [['caller', 'caller']])
        const callerId = callerFile.entities[0].id
        assert.deepStrictEqual(callerFile.sites, [1, 2].map(line => ({
            span: Range.create(line, 8, line, 14),
            role: 'identifier',
            ownerId: callerId
        })))
        assert.deepStrictEqual(encodeReferenceRuns(callerFile).runs, [
            { role: 'identifier', ownerId: callerId, spans: [1, 8, 1, 14, 2, 8, 2, 14] }
        ])
        const scriptOwners = new Map(scriptFile.entities.map(entity => [entity.id, entity]))
        assert.deepStrictEqual(scriptFile.sites.map(site => {
            assert.ok('ownerId' in site)
            const entity = scriptOwners.get(site.ownerId)
            assert.ok(entity != null)
            assert.strictEqual(entityUri(result, site.ownerId), script)
            return [site.span.start.line, entityUri(result, site.ownerId), entity.entityKind]
        }), [[0, script, 'file'], [2, script, 'section']])
    })

    it('emits reference groups with sites and entities: [] when physical owners cannot be resolved', async () => {
        const h = createHarness()
        const target = toCanonicalFileUri('file:///ws/target.m')
        const caller = toCanonicalFileUri('file:///ws/caller.m')
        h.seedClosed(target, 'function y = target(x)\n    y = x + 1;\nend\n')
        const callerSrc = 'function z = caller(a)\n    z = target(a);\nend\nfunction w = other(b)\n    w = b;\nend\n'
        const callerInfo = buildNavigationCodeInfo(callerSrc)
        // Partially overlapping callable ranges make enclosing-owner selection ambiguous.
        callerInfo.globalScope.functionScopes[1].range = [1, 0, 5, 3]
        h.seedClosed(caller, callerSrc, { codeInfo: callerInfo })
        h.pathMap.set('target', target)

        const result = await h.session.resolveReferences({
            target: {
                kind: 'name',
                source: sourceFor(h, target),
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        assert.ok(result.outcome === 'analyzed')
        assert.deepStrictEqual(result.failedFiles, [])
        assert.deepStrictEqual(result.files.map(file => file.revision.uri), [caller, target])
        assertNoEntityUris(result.files)
        const [callerFile, targetFile] = result.files
        assert.deepStrictEqual(callerFile.entities, [])
        assert.deepStrictEqual(callerFile.sites, [{
            span: Range.create(1, 8, 1, 14),
            role: 'identifier',
            ownerIssue: 'ambiguous_callable'
        }])
        assert.deepStrictEqual(encodeReferenceRuns(callerFile).runs, [
            { spans: [1, 8, 1, 14], role: 'identifier', ownerIssue: 'ambiguous_callable' }
        ])
        assert.deepStrictEqual(targetFile.sites, [])
        assert.deepStrictEqual(targetFile.entities.map(entity => entity.id), [result.targetEntityId])
    })

    it('classifies a recursive target and its import once per physical range across index forms and filters', async () => {
        const { pkgTarget, usesPkg } = loadMatlabFixture('matlab-navigation').fixtures.recursive_and_imports
        const targetUri = toCanonicalFileUri(`file:///ws/${pkgTarget.relativePath}`)
        const callerUri = toCanonicalFileUri(`file:///ws/${usesPkg.relativePath}`)

        for (const withPkgTargetIndexEntry of [false, true]) {
            sinon.restore()
            const h = createHarness()
            h.seedClosed(targetUri, pkgTarget.source, { pkg: pkgTarget.package })
            const callerInfo = buildNavigationCodeInfo(usesPkg.source)
            if (withPkgTargetIndexEntry) {
                callerInfo.globalScope.functionScopes[0].functionOrUnboundReferences.push(
                    makeRawIdentifier(1, 11, 'pkg.target')
                )
            }
            h.seedClosed(callerUri, usesPkg.source, { codeInfo: callerInfo })
            h.pathMap.set('pkg.target', targetUri)

            for (const [includeDeclaration, includeImports, expectedCount] of [
                [false, false, 2],
                [false, true, 3],
                [true, false, 3],
                [true, true, 4]
            ] as const) {
                const result = await h.session.resolveReferences({
                    target: {
                        kind: 'position',
                        source: sourceFor(h, targetUri),
                        position: Position.create(pkgTarget.selectionRange[0], pkgTarget.selectionRange[1])
                    },
                    includeDeclaration,
                    includeImports
                }, h.documentManager)

                assertCompleteNavigation(result)
                assertNoEntityUris(result.files)
                assert.deepStrictEqual(result.files.map(file => file.revision), [targetUri, callerUri].map(uri => sourceFor(h, uri)))
                const [targetFile, callerFile] = result.files
                assert.deepStrictEqual(targetFile.entities.map(entity => entity.id), [result.targetEntityId])
                assert.deepStrictEqual(callerFile.entities.map(entity => entity.name), ['uses_pkg'])
                const callerEntityId = callerFile.entities[0].id

                const expectedSites: Array<{ uri: string, range: Range, role: string, ownerId: string }> = [
                    { uri: targetUri, range: Range.create(2, 12, 2, 18), role: 'identifier', ownerId: result.targetEntityId },
                    { uri: callerUri, range: Range.create(1, 15, 1, 21), role: 'import', ownerId: callerEntityId },
                    { uri: callerUri, range: Range.create(2, 8, 2, 14), role: 'identifier', ownerId: callerEntityId }
                ].filter(site => site.role !== 'import' || includeImports)
                if (includeDeclaration) {
                    expectedSites.unshift({
                        uri: targetUri,
                        range: Range.create(0, 13, 0, 19),
                        role: 'declaration',
                        ownerId: result.targetEntityId
                    })
                }
                assert.strictEqual(expectedSites.length, expectedCount)
                assert.deepStrictEqual(
                    result.files.flatMap(file => file.sites.map(site => {
                        assert.ok('ownerId' in site)
                        return {
                            uri: file.revision.uri,
                            range: site.span,
                            role: site.role,
                            ownerId: site.ownerId
                        }
                    })),
                    expectedSites
                )
            }
        }
    })

    it('discards stale caller occurrences when a reference scan retries after a mid-attempt mutation', async () => {
        const h = createHarness()
        const targetUri = toCanonicalFileUri('file:///ws/target.m')
        const staleCallerUri = toCanonicalFileUri('file:///ws/stale_caller.m')
        const liveCallerUri = toCanonicalFileUri('file:///ws/live_caller.m')
        h.seedClosed(targetUri, 'function y = target(x)\n    y = target(x) + 1;\nend\n')
        h.seedClosed(staleCallerUri, 'function z = stale_caller()\n    z = target(1);\nend\n')
        h.seedClosed(liveCallerUri, 'function z = live_caller()\n    z = 1;\nend\n')
        h.pathMap.set('target', targetUri)

        let mutated = false
        h.setResolveHook(() => {
            if (!mutated) {
                mutated = true
                h.seedClosed(staleCallerUri, 'function z = stale_caller()\n    z = 1;\nend\n')
                h.seedClosed(liveCallerUri, 'function z = live_caller()\n    z = target(2);\nend\n')
            }
        })

        const result = await h.session.resolveReferences({
            target: {
                kind: 'position',
                source: sourceFor(h, targetUri),
                position: Position.create(0, 13)
            },
            includeDeclaration: true,
            includeImports: true
        }, h.documentManager)

        assert.strictEqual(h.getResolveCalls(), 2, 'Stale caller mutation must trigger a second full reference attempt')
        assertCompleteNavigation(result)
        assert.deepStrictEqual(result.files.map(file => file.revision.uri), [liveCallerUri, targetUri])
        const [liveCallerFile, targetFile] = result.files
        const targetOwnerId = targetFile.entities.find(entity => entity.entityKind === 'symbol')?.id
        const callerOwnerId = liveCallerFile.entities.find(entity => entity.entityKind === 'symbol')?.id
        assert.ok(targetOwnerId != null && callerOwnerId != null)
        assert.deepStrictEqual(targetFile.sites, [
            { span: Range.create(0, 13, 0, 19), role: 'declaration', ownerId: targetOwnerId },
            { span: Range.create(1, 8, 1, 14), role: 'identifier', ownerId: targetOwnerId }
        ])
        assert.deepStrictEqual(encodeReferenceRuns(targetFile).runs, [
            { spans: [0, 13, 0, 19], role: 'declaration', ownerId: targetOwnerId },
            { spans: [1, 8, 1, 14], role: 'identifier', ownerId: targetOwnerId }
        ])
        assert.deepStrictEqual(liveCallerFile.sites, [
            { span: Range.create(1, 8, 1, 14), role: 'identifier', ownerId: callerOwnerId }
        ])
    })

    it('cold-start pathEpoch 0 -> 1 inside ensurePathReady succeeds on attempt 1 for matlab/referencesWithStatus', async () => {
        const h = createHarness(true)
        const targetUri = toCanonicalFileUri('file:///ws/target.m')
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        h.seedClosed(targetUri, 'function y = target(x)\n    y = x + 1;\nend\n')
        h.seedClosed(callerUri, 'function z = caller(a)\n    z = target(a);\nend\n')
        h.pathMap.set('target', targetUri)

        // Cold start: pathEpoch begins at 0 and ensurePathReady() initializes it to 1
        h.setPathEpoch(0)
        h.setEnsurePathReadyHook((callNum) => {
            if (callNum === 1) {
                return 1
            }
            return undefined
        })

        const params: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, targetUri),
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        const res = await h.session.resolveReferences(params, h.documentManager)
        assertCompleteNavigation(res)
        assert.deepStrictEqual(res.files.map(file => file.sites.length), [1, 0])
        assert.strictEqual(h.getResolveCalls(), 1, 'Cold-start ensurePathReady 0 -> 1 must not self-invalidate attempt 1')
    })

    it('rejects a change to a named reference source during environment lookup', async () => {
        const h = createHarness(true)
        const targetUri = toCanonicalFileUri('file:///ws/target.m')
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const v1 = 'function y = target(x)\n    y = x + 1;\nend\n'
        const v2 = '% header comment shifted target to line 1\nfunction y = target(x)\n    y = x + 2;\nend\n'
        h.seedClosed(targetUri, v1)
        h.seedClosed(callerUri, 'function z = caller(a)\n    z = target(a);\nend\n')
        h.pathMap.set('target', targetUri)

        h.setEnvHook((callNum) => {
            if (callNum === 1) {
                h.seedClosed(targetUri, v2)
            }
        })

        const params: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, targetUri),
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        await assert.rejects(h.session.resolveReferences(params, h.documentManager),
            (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
    })

    it('missing source caused by mid-attempt eviction triggers consistency retry instead of RequestFailed', async () => {
        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        const callerSha = h.seedClosed(callerUri, 'function y = caller(x)\n    y = callee(x);\nend\n')
        const calleeSrc = 'function y = callee(x)\n    y = x + 1;\nend\n'
        h.seedClosed(calleeUri, calleeSrc)
        h.pathMap.set('callee', calleeUri)

        // Evict callee's committed entry right AFTER resolveAtPosition returns on attempt 1
        // so buildDefinitionFromOutcome observes missingSourceUris after a mid-attempt mutation,
        // then restore callee before attempt 2. Must retry (not fail immediately with RequestFailed).
        const defProvider = h.definitions
        const origPrepare = defProvider.prepareTargetSession.bind(defProvider)
        let attemptCount = 0
        sinon.stub(defProvider, 'prepareTargetSession').callsFake(async (...args) => {
            attemptCount += 1
            const curAttempt = attemptCount
            if (curAttempt === 2) {
                h.seedClosed(calleeUri, calleeSrc)
            }
            const prepared = await origPrepare(...args)
            return {
                ...prepared,
                resolveAtPosition: async (pos) => {
                    const out = await prepared.resolveAtPosition(pos)
                    if (curAttempt === 1) {
                        h.fileInfoIndex.markFileFailed(calleeUri, 'Evicted mid-attempt')
                    }
                    return out
                }
            }
        })

        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                position: Position.create(1, 10)
            }
        }

        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.strictEqual(res.status, 'resolved')
        assert.strictEqual(attemptCount, 2, 'Mid-attempt eviction causing missing source must retry instead of throwing RequestFailed')
    })

    it('N28 intermediate ancestor: mutating an intermediate superclass invalidates inherited definition lookup', async () => {
        const h = createHarness(true)
        const baseUri = toCanonicalFileUri('file:///ws/Base.m')
        const midUri = toCanonicalFileUri('file:///ws/Mid.m')
        const subUri = toCanonicalFileUri('file:///ws/Sub.m')
        const callerUri = toCanonicalFileUri('file:///ws/useSub.m')

        const baseSrc = 'classdef Base\n    methods (Static)\n        function y = ping()\n            y = 1;\n        end\n    end\nend\n'
        const midV1 = 'classdef Mid < Base\nend\n'
        const midV2 = 'classdef Mid < Base\n    methods (Static)\n        function y = ping()\n            y = 2;\n        end\n    end\nend\n'
        const subSrc = 'classdef Sub < Mid\nend\n'
        const callerSrc = 'function y = useSub()\n    y = Sub.ping();\nend\n'

        h.seedClosed(baseUri, baseSrc)
        h.seedClosed(midUri, midV1)
        h.seedClosed(subUri, subSrc)
        const callerSha = h.seedClosed(callerUri, callerSrc)
        h.pathMap.set('Base', baseUri)
        h.pathMap.set('Mid', midUri)
        h.pathMap.set('Sub', subUri)

        // On attempt 1, mutate intermediate ancestor Mid.m when resolving Base (after Mid was pinned!)
        let midMutated = false
        h.setResolveHook((expr) => {
            if (expr === 'Base' && !midMutated) {
                midMutated = true
                h.seedClosed(midUri, midV2)
            }
        })

        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha },
                position: Position.create(1, 13)
            }
        }

        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.ok(res.status === 'resolved')
        assertNoEntityUris(res.files)
        const decl = entityById(res, res.declarationIds[0])!
        assert.ok(decl != null)
        assert.strictEqual(entityUri(res, res.declarationIds[0]), midUri, 'Mutating intermediate ancestor Mid.m must invalidate attempt 1 and resolve to Mid.ping on attempt 2')
    })

    it('N08: opaque dotted method (get.Prop) and overloadIndex exact selection work inside matlab/referencesWithStatus', async () => {
        const h = createHarness(true)
        const clsUri = toCanonicalFileUri('file:///ws/Holder.m')
        const clsSrc = [
            'classdef Holder',
            '    properties',
            '        Prop',
            '    end',
            '    methods',
            '        function v = get.Prop(obj)',
            '            v = obj.Prop;',
            '        end',
            '    end',
            'end',
            ''
        ].join('\n')
        h.seedClosed(clsUri, clsSrc)
        h.pathMap.set('Holder', clsUri)

        // Opaque dotted segment `get.Prop` selects the getter method cleanly (classified unsupported for cross-file refs, but target-verified!)
        const params: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, clsUri),
                selector: {
                    kind: 'namePath',
                    segments: [{ name: 'Holder' }, { name: 'get.Prop' }],
                    matchMode: 'exact'
                }
            },
            includeDeclaration: false,
            includeImports: false
        }
        const res = await h.session.resolveReferences(params, h.documentManager)
        assert.ok(res.outcome === 'unsupported')
        assert.ok(res.reason.trim().length > 0)
        assert.ok(!('limitations' in res))
        assert.ok(!('status' in res))
        assert.ok(!('coverageCauses' in res))
        assert.ok('targetEntityId' in res && res.targetEntityId != null, 'Opaque dotted method must be selected and returned as targetEntityId')
        assertNoEntityUris(res.files)
        const targetEnt = entityById(res, res.targetEntityId)!
        assert.ok(targetEnt != null)
        assert.strictEqual(targetEnt.name, 'get.Prop')
        assert.deepStrictEqual(res.files.map(file => ({ revision: file.revision, sites: file.sites })), [{ revision: sourceFor(h, clsUri), sites: [] }])

        // Duplicate top-level sections disambiguated strictly by overloadIndex
        const secUri = toCanonicalFileUri('file:///ws/sections.m')
        const secSrc = '%% Setup\nx = 1;\n%% Setup\ny = 2;\n'
        h.seedClosed(secUri, secSrc)
        const dupParamsNoIdx: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, secUri),
                selector: { kind: 'namePath', segments: [{ name: 'Setup' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }
        await assert.rejects(
            async () => await h.session.resolveReferences(dupParamsNoIdx, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed && (err.data as { reason?: string })?.reason === 'target_ambiguous'
        )
        const dupParamsWithIdx: ReferencesParams = {
            target: {
                kind: 'name',
                source: sourceFor(h, secUri),
                selector: { kind: 'namePath', segments: [{ name: 'Setup', overloadIndex: 1 }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }
        const secRes = await h.session.resolveReferences(dupParamsWithIdx, h.documentManager)
        assertCompleteNavigation(secRes)
        assert.ok(secRes.targetEntityId != null)
        assertNoEntityUris(secRes.files)
        const secEnt = entityById(secRes, secRes.targetEntityId)!
        assert.ok(secEnt != null)
        assert.ok(secEnt.entityKind === 'section')
        assert.strictEqual(secEnt.overloadIndex, 1)
        assert.strictEqual(secEnt.range.start.line, 2)
    })

    it('selects the declared event by exact qualified name in matlab/referencesWithStatus', async () => {
        const h = createHarness()
        const uri = toCanonicalFileUri('file:///ws/Sensor.m')
        const src = [
            'classdef Sensor < handle',
            '    events',
            '        StateChanged',
            '        DataReady',
            '    end',
            'end',
            ''
        ].join('\n')
        const codeInfo = buildNavigationCodeInfo(src)
        codeInfo.globalScope.classScope!.eventsBlocks.push({ name: 'events', range: [1, 4, 4, 7] })
        h.seedClosed(uri, src, { codeInfo })
        const source = sourceFor(h, uri)

        const res = await h.session.resolveReferences({
            target: {
                kind: 'name',
                source,
                selector: { kind: 'qualifiedName', qualifiedPath: 'Sensor.DataReady', matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }, h.documentManager)

        assert.ok('targetEntityId' in res && res.targetEntityId != null)
        assertNoEntityUris(res.files)
        const event = entityById(res, res.targetEntityId)
        assert.ok(event?.entityKind === 'symbol')
        assert.strictEqual(event.symbolKind, SymbolKind.Event)
        assert.strictEqual(event.name, 'DataReady')
        assert.strictEqual(event.qualifiedName, 'Sensor.DataReady')
        assert.deepStrictEqual(event.selectionRange, Range.create(3, 8, 3, 17))
        assert.deepStrictEqual(res.files.map(file => ({ revision: file.revision, sites: file.sites })), [{ revision: source, sites: [] }])
    })

    it('classifies multiline function-scoped struct field writes as SymbolKind.Field bindings', async () => {
        const h = createHarness(true)
        const fnUri = toCanonicalFileUri('file:///ws/multiField.m')
        const fnSrc = [
            'function y = multiField()',
            '    s. ...',
            '        alpha = 1;',
            '    y = s.alpha;',
            'end',
            ''
        ].join('\n')
        const multiFieldCodeInfo = buildNavigationCodeInfo(fnSrc)
        multiFieldCodeInfo.globalScope.functionScopes[0].variableDefinitions.push({
            name: 's.alpha',
            range: [1, 4, 2, 13],
            components: [
                { name: 's', range: [1, 4, 1, 5] },
                { name: 'alpha', range: [2, 8, 2, 13] }
            ]
        })
        const fnSha = h.seedClosed(fnUri, fnSrc, { codeInfo: multiFieldCodeInfo })

        const params: DefinitionV6Params = {
            target: {
                kind: 'position',
                source: { uri: fnUri, lifecycleState: 'closed', rawByteSha256: fnSha },
                position: Position.create(3, 11)
            }
        }
        const res = await h.session.resolveDefinitionV6(params, h.documentManager)
        assert.ok(res.status === 'resolved')
        assertNoEntityUris(res.files)
        const decl = entityById(res, res.declarationIds[0])!
        assert.ok(decl != null)
        assert.strictEqual(decl.entityKind, 'binding')
        assert.strictEqual(decl.symbolKind, SymbolKind.Field)
        assert.strictEqual(decl.name, 'alpha')
    })

    describe('matlab/resolveImplementations', () => {
        it('rejects replacement of Base.run by Base.log for bound positions and names', async () => {
            const h = createHarness(true)
            const baseUri = toCanonicalFileUri('file:///ws/Base.m')
            const childUri = toCanonicalFileUri('file:///ws/Child.m')
            const baseRunSrc = 'classdef Base\n    methods\n        function y = run(obj)\n            y = 1;\n        end\n    end\nend\n'
            const baseLogSrc = 'classdef Base\n    methods\n        function y = log(obj)\n            y = 2;\n        end\n    end\nend\n'
            const childBothSrc = [
                'classdef Child < Base',
                '    methods',
                '        function y = run(obj)',
                '            y = 10;',
                '        end',
                '        function y = log(obj)',
                '            y = 20;',
                '        end',
                '    end',
                'end',
                ''
            ].join('\n')

            const baseV1Sha = h.seedOpen(baseUri, baseRunSrc, 1)
            h.seedClosed(childUri, childBothSrc)
            h.pathMap.set('Base', baseUri)

            // 1. Bound position on Base.run mutated in-flight to Base.log -> terminal ContentModified on attempt 1 (0 retries!)
            let posAttempts = 0
            let mutatedOnce = false
            h.setResolveHook(() => {
                if (!mutatedOnce) {
                    mutatedOnce = true
                    h.seedOpen(baseUri, baseLogSrc, 2)
                }
            })

            const posParams: ImplementationsParams = {
                target: {
                    kind: 'position',
                    source: { uri: baseUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: baseV1Sha },
                    position: Position.create(2, 21)
                }
            }
            await assert.rejects(
                async () => await h.session.resolveImplementations(posParams, h.documentManager, {
                    onAttempt: () => { posAttempts += 1 }
                }),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
            assert.strictEqual(posAttempts, 1, 'Bound input replacement must reject on attempt 1 with zero retries')

            h.seedOpen(baseUri, baseRunSrc, 3)
            let namedAttempts = 0
            let namedMutated = false
            h.setResolveHook(() => {
                if (!namedMutated) {
                    namedMutated = true
                    h.seedOpen(baseUri, baseLogSrc, 4)
                }
            })
            const namedParams: ImplementationsParams = {
                target: {
                    kind: 'name',
                    source: sourceFor(h, baseUri),
                    selector: { kind: 'namePath', segments: [{ name: 'Base' }, { name: 'run' }], matchMode: 'exact' }
                }
            }
            await assert.rejects(
                async () => await h.session.resolveImplementations(namedParams, h.documentManager, {
                    onAttempt: () => { namedAttempts += 1 }
                }),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
            assert.strictEqual(namedAttempts, 1)
        })

        it('enforces bound-input ContentModified with 0 retries on early exits (constructor, unsupported, private, concrete property)', async () => {
            const h = createHarness(true)
            const ctorUri = toCanonicalFileUri('file:///ws/MyCtor.m')
            const fnUri = toCanonicalFileUri('file:///ws/standalone.m')
            const privUri = toCanonicalFileUri('file:///ws/private/Secret.m')
            const propUri = toCanonicalFileUri('file:///ws/ConcreteProp.m')

            const ctorSrc = 'classdef MyCtor\n    methods\n        function obj = MyCtor()\n        end\n    end\nend\n'
            const fnSrc = 'function y = standalone(x)\n    y = x;\nend\n'
            const privSrc = 'classdef Secret\nend\n'
            const propSrc = 'classdef ConcreteProp\n    properties\n        Val = 1\n    end\nend\n'

            const cases: Array<{ label: string, uri: string, src: string, pos: Position }> = [
                { label: 'constructor', uri: ctorUri, src: ctorSrc, pos: Position.create(2, 23) },
                { label: 'standalone', uri: fnUri, src: fnSrc, pos: Position.create(0, 13) },
                { label: 'private', uri: privUri, src: privSrc, pos: Position.create(0, 9) },
                { label: 'concrete_property', uri: propUri, src: propSrc, pos: Position.create(2, 8) }
            ]

            for (const c of cases) {
                const sha = h.seedClosed(c.uri, c.src)
                let attempts = 0
                h.setEnsurePathReadyHook(() => {
                    // Mutate disk bytes after prepareBoundTarget but before final check on attempt 1
                    h.diskFiles.set(canonicalFileKey(c.uri), Buffer.from(c.src + '% mutated\n', 'utf8'))
                })
                await assert.rejects(
                    async () => await h.session.resolveImplementations(
                        {
                            target: {
                                kind: 'position',
                                source: { uri: c.uri, lifecycleState: 'closed', rawByteSha256: sha },
                                position: c.pos
                            }
                        },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified,
                    `Expected ContentModified on early exit ${c.label}`
                )
                assert.strictEqual(attempts, 1, `Early exit ${c.label} must fail on attempt 1 with 0 retries`)
            }
        })

        it('retries implementation discovery when a watcher runs during path synchronization', async () => {
            const h = createHarness()
            const uri = toCanonicalFileUri('file:///ws/Base.m')
            h.seedClosed(uri, 'classdef Base\nend\n')
            h.setEnsurePathReadyHook(n => {
                if (n === 1) h.bumpMutationEpoch()
            })
            let attempts = 0
            const result = await h.session.resolveImplementations({
                target: { kind: 'position', source: sourceFor(h, uri), position: Position.create(0, 10) }
            }, h.documentManager, { onAttempt: () => { attempts++ } })
            assertCompleteNavigation(result)
            assert.strictEqual(attempts, 2)
        })

        it('retries once on dependency mutation, fails after 2 repeated invalidations, and converts concurrent named-selection invalidation to retry', async () => {
            const h = createHarness(true)
            const baseUri = toCanonicalFileUri('file:///ws/Base.m')
            const childUri = toCanonicalFileUri('file:///ws/Child.m')
            const baseSrc = 'classdef Base\n    methods\n        function y = run(obj)\n            y = 1;\n        end\n    end\nend\n'
            const childSrc = 'classdef Child < Base\n    methods\n        function y = run(obj)\n            y = 2;\n        end\n    end\nend\n'
            const baseSha = h.seedClosed(baseUri, baseSrc)
            h.seedClosed(childUri, childSrc)
            h.pathMap.set('Base', baseUri)

            // 1. Single dependency mutation -> retries once and succeeds; closed files stay closed
            let attempts = 0
            let bumpedOnce = false
            h.setResolveHook(() => {
                if (!bumpedOnce) {
                    bumpedOnce = true
                    h.bumpMutationEpoch()
                }
            })
            const res = await h.session.resolveImplementations(
                {
                    target: {
                        kind: 'position',
                        source: { uri: baseUri, lifecycleState: 'closed', rawByteSha256: baseSha },
                        position: Position.create(2, 21)
                    }
                },
                h.documentManager,
                { onAttempt: () => { attempts += 1 } }
            )
            assert.strictEqual(attempts, 2)
            assertCompleteNavigation(res)
            assert.strictEqual(res.implementationIds.length, 1)
            assert.strictEqual(h.openDocs.size, 0, 'Closed files must remain closed')

            // 2. Repeated dependency mutation on every attempt -> ContentModified after exactly 2 attempts
            let repeatedAttempts = 0
            h.setResolveHook(() => {
                h.bumpMutationEpoch()
            })
            await assert.rejects(
                async () => await h.session.resolveImplementations(
                    {
                        target: {
                            kind: 'position',
                            source: { uri: baseUri, lifecycleState: 'closed', rawByteSha256: baseSha },
                            position: Position.create(2, 21)
                        }
                    },
                    h.documentManager,
                    { onAttempt: () => { repeatedAttempts += 1 } }
                ),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
            assert.strictEqual(repeatedAttempts, 2)

            // 3. Concurrent invalidation during named selection -> converts to retry and succeeds on attempt 2
            h.setResolveHook(null)
            let selAttempts = 0
            let injectedSelectionRace = false
            const select = h.session.selectNamedNavigationTarget.bind(h.session)
            sinon.stub(h.session, 'selectNamedNavigationTarget').callsFake((uri, selector, entry, tracker) => {
                if (!injectedSelectionRace) {
                    injectedSelectionRace = true
                    h.bumpMutationEpoch()
                    return select(uri, { kind: 'namePath', segments: [{ name: 'missing' }], matchMode: 'exact' }, entry, tracker)
                }
                return select(uri, selector, entry, tracker)
            })
            const namedRes = await h.session.resolveImplementations(
                {
                    target: {
                        kind: 'name',
                        source: sourceFor(h, baseUri),
                        selector: { kind: 'namePath', segments: [{ name: 'Base' }, { name: 'run' }], matchMode: 'exact' }
                    }
                },
                h.documentManager,
                { onAttempt: () => { selAttempts += 1 } }
            )
            assert.strictEqual(selAttempts, 2)
            assertCompleteNavigation(namedRes)
            assert.strictEqual(namedRes.implementationIds.length, 1)
        })

        it('handles constructor, @Class prototype role, abstract/concrete properties, enum, accessor, function, and script section targets', async () => {
            const h = createHarness(true)
            const clsUri = toCanonicalFileUri('file:///ws/Rich.m')
            const clsSrc = [
                'classdef Rich',
                '    properties (Abstract)',
                '        AbsProp',
                '    end',
                '    properties',
                '        ConcProp = 1',
                '    end',
                '    enumeration',
                '        Red',
                '    end',
                '    methods',
                '        function obj = Rich()',
                '        end',
                '        function v = get.ConcProp(obj)',
                '            v = obj.ConcProp;',
                '        end',
                '    end',
                'end',
                ''
            ].join('\n')
            const subUri = toCanonicalFileUri('file:///ws/RichSub.m')
            const subSrc = 'classdef RichSub < Rich\n    properties\n        AbsProp = 2\n    end\nend\n'
            const protoFolder = toCanonicalFileUri('file:///ws/@Proto')
            const protoUri = toCanonicalFileUri('file:///ws/@Proto/Proto.m')
            const protoImplUri = toCanonicalFileUri('file:///ws/@Proto/doWork.m')
            const protoSrc = 'classdef Proto\n    methods\n        y = doWork(obj, x)\n    end\nend\n'
            const protoImplSrc = 'function y = doWork(obj, x)\n    y = x + 1;\nend\n'
            const fnUri = toCanonicalFileUri('file:///ws/plainFn.m')
            const fnSrc = 'function y = plainFn(x)\n    y = x;\nend\n'
            const scriptUri = toCanonicalFileUri('file:///ws/script.m')
            const scriptSrc = '%% Intro\nx = 1;\n'

            const clsSha = h.seedClosed(clsUri, clsSrc)
            h.seedClosed(subUri, subSrc)
            const protoSha = h.seedClosed(protoUri, protoSrc, { classDefFolder: protoFolder })
            h.seedClosed(protoImplUri, protoImplSrc, { classDefFolder: protoFolder, isExternalClassMethod: true })
            const fnSha = h.seedClosed(fnUri, fnSrc)
            h.seedClosed(scriptUri, scriptSrc)
            h.pathMap.set('Rich', clsUri)
            h.pathMap.set('Proto', protoUri)

            // 1. Constructor -> empty implementationIds and SymbolKind.Method target
            const ctorRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: clsUri, lifecycleState: 'closed', rawByteSha256: clsSha },
                    position: Position.create(11, 23)
                }
            }, h.documentManager)
            assertCompleteNavigation(ctorRes)
            assert.deepStrictEqual(ctorRes.implementationIds, [])
            assert.ok('target' in ctorRes && ctorRes.target.kind === 'entity')
            const ctorId = ctorRes.target.entityId
            assertNoEntityUris(ctorRes.files)
            const ctorEnt = entityById(ctorRes, ctorId)!
            assert.ok(ctorEnt != null)
            assert.strictEqual(ctorEnt.entityKind, 'symbol')
            assert.strictEqual(ctorEnt.symbolKind, SymbolKind.Method)

            // 2. @Proto prototype -> preserves target declarationRole === 'prototype' and returns @Proto/doWork.m with 'implementation'
            const protoRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: protoUri, lifecycleState: 'closed', rawByteSha256: protoSha },
                    position: Position.create(2, 12)
                }
            }, h.documentManager)
            assertCompleteNavigation(protoRes)
            assert.ok('target' in protoRes && protoRes.target.kind === 'entity')
            const protoId = protoRes.target.entityId
            assertNoEntityUris(protoRes.files)
            const protoTargetEnt = entityById(protoRes, protoId)!
            assert.ok(protoTargetEnt != null)
            assert.strictEqual(entityUri(protoRes, protoId), protoUri)
            assert.strictEqual(protoTargetEnt.entityKind, 'symbol')
            if (protoTargetEnt.entityKind === 'symbol') {
                assert.strictEqual(protoTargetEnt.declarationRole, 'prototype')
            }
            assert.strictEqual(protoRes.implementationIds.length, 1)
            const protoImplEnt = entityById(protoRes, protoRes.implementationIds[0])!
            assert.ok(protoImplEnt != null)
            assert.strictEqual(entityUri(protoRes, protoRes.implementationIds[0]), protoImplUri)
            assert.strictEqual(protoImplEnt.entityKind, 'symbol')
            if (protoImplEnt.entityKind === 'symbol') {
                assert.strictEqual(protoImplEnt.declarationRole, 'implementation')
            }

            // 3. Abstract property -> RichSub.AbsProp
            const absPropRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: clsUri, lifecycleState: 'closed', rawByteSha256: clsSha },
                    position: Position.create(2, 8)
                }
            }, h.documentManager)
            assertCompleteNavigation(absPropRes)
            assert.strictEqual(absPropRes.implementationIds.length, 1)
            assertNoEntityUris(absPropRes.files)
            const implProp = entityById(absPropRes, absPropRes.implementationIds[0])!
            assert.ok(implProp != null)
            assert.strictEqual(entityUri(absPropRes, absPropRes.implementationIds[0]), subUri)
            assert.strictEqual(implProp.symbolKind, SymbolKind.Property)

            // 4. Concrete property, enum member, get. accessor, standalone function -> target-verified unsupported
            for (const [uri, sha, pos, expectedKind] of [
                [clsUri, clsSha, Position.create(5, 8), SymbolKind.Property],
                [clsUri, clsSha, Position.create(8, 8), SymbolKind.EnumMember],
                [clsUri, clsSha, Position.create(13, 21), SymbolKind.Method],
                [fnUri, fnSha, Position.create(0, 13), SymbolKind.Function]
            ] as const) {
                const unsup = await h.session.resolveImplementations({
                    target: {
                        kind: 'position',
                        source: { uri, lifecycleState: 'closed', rawByteSha256: sha },
                        position: pos
                    }
                }, h.documentManager)
                assert.ok(unsup.outcome === 'unsupported')
                assert.ok(unsup.reason.trim().length > 0)
                assert.ok(!('limitations' in unsup))
                assert.ok(!('status' in unsup))
                assert.ok(!('coverageCauses' in unsup))
                assert.ok('target' in unsup && unsup.target.kind === 'entity')
                const entityId = unsup.target.entityId
                assertNoEntityUris(unsup.files)
                const ent = entityById(unsup, entityId)!
                assert.ok(ent != null)
                assert.strictEqual(ent.symbolKind, expectedKind)
            }

            // 5. Named script section -> target-verified unsupported with entityKind === 'section'
            const secUnsup = await h.session.resolveImplementations({
                target: {
                    kind: 'name',
                    source: sourceFor(h, scriptUri),
                    selector: { kind: 'namePath', segments: [{ name: 'Intro' }], matchMode: 'exact' }
                }
            }, h.documentManager)
            assert.strictEqual(secUnsup.outcome, 'unsupported')
            assert.ok('target' in secUnsup && secUnsup.target.kind === 'entity')
            const secId = secUnsup.target.entityId
            assertNoEntityUris(secUnsup.files)
            const secEnt = entityById(secUnsup, secId)!
            assert.ok(secEnt != null)
            assert.strictEqual(secEnt.entityKind, 'section')
        })

        it('distinguishes external targets (CustomTestBase, FlakyExt, outside-workspace CustomExtBase) from ignored workspace bases', async () => {
            const h = createHarness(true)
            const subExtUri = toCanonicalFileUri('file:///ws/tCheck.m')
            const subFlakyUri = toCanonicalFileUri('file:///ws/FlakySub.m')
            const extOpenUri = toCanonicalFileUri('file:///external/CustomExtBase.m')
            const extChildUri = toCanonicalFileUri('file:///ws/ExtChild.m')
            const ignoredBaseUri = toCanonicalFileUri('file:///ws/ignored/IgnoredBase.m')
            const ignoredSubUri = toCanonicalFileUri('file:///ws/IgnoredSub.m')

            const subExtSrc = 'classdef tCheck < CustomTestBase\nend\n'
            const subFlakySrc = 'classdef FlakySub < FlakyExt\nend\n'
            const extOpenSrc = 'classdef CustomExtBase\nend\n'
            const extChildSrc = 'classdef ExtChild < CustomExtBase\nend\n'
            const ignoredBaseSrc = 'classdef IgnoredBase\nend\n'
            const ignoredSubSrc = 'classdef IgnoredSub < IgnoredBase\nend\n'

            const subExtSha = h.seedClosed(subExtUri, subExtSrc)
            const extOpenSha = h.seedOpen(extOpenUri, extOpenSrc, 1, { includeInEligible: false })
            h.seedClosed(extChildUri, extChildSrc)
            h.seedClosed(ignoredBaseUri, ignoredBaseSrc, { includeInEligible: false })

            h.pathMap.set('IgnoredBase', ignoredBaseUri)
            h.externalMetadataMap.set('CustomTestBase', {
                status: 'ok',
                metadata: {
                    name: 'CustomTestBase',
                    isAbstract: true,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: [],
                    transitiveSuperclasses: [],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            })
            h.externalMetadataMap.set('CustomExtBase', {
                status: 'ok',
                metadata: {
                    name: 'CustomExtBase',
                    isAbstract: false,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: [],
                    transitiveSuperclasses: [],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            })
            h.externalMetadataMap.set('FlakyExt', {
                status: 'error',
                className: 'FlakyExt',
                message: 'MATLAB metaclass query failed for FlakyExt'
            })

            // 1. External superclass CustomTestBase -> target.kind === 'external', local tCheck returned
            const extRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: subExtUri, lifecycleState: 'closed', rawByteSha256: subExtSha },
                    position: Position.create(0, 20)
                }
            }, h.documentManager)
            assertCompleteNavigation(extRes)
            assert.ok('target' in extRes && extRes.target.kind === 'external')
            assert.strictEqual(extRes.target.externalTarget.qualifiedName, 'CustomTestBase')
            assert.strictEqual(extRes.implementationIds.length, 1)
            assertNoEntityUris(extRes.files)
            assert.strictEqual(allEntities(extRes).length, 1)
            assert.strictEqual(entityUri(extRes, extRes.implementationIds[0]), subExtUri)

            // 2. Direct external open file outside workspace -> target.kind === 'external', local ExtChild returned
            const directExtRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: extOpenUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: extOpenSha },
                    position: Position.create(0, 9)
                }
            }, h.documentManager)
            assertCompleteNavigation(directExtRes)
            assert.ok('target' in directExtRes && directExtRes.target.kind === 'external')
            assert.strictEqual(directExtRes.target.externalTarget.qualifiedName, 'CustomExtBase')
            assert.strictEqual(directExtRes.implementationIds.length, 1)
            assertNoEntityUris(directExtRes.files)
            assert.strictEqual(allEntities(directExtRes).length, 1)
            assert.strictEqual(entityUri(directExtRes, directExtRes.implementationIds[0]), extChildUri)

            // 3. Unresolved external superclass FlakyExt -> targetless analysis preserving FlakySub URI & name
            const subFlakySha = h.seedClosed(subFlakyUri, subFlakySrc)
            const flakyRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: subFlakyUri, lifecycleState: 'closed', rawByteSha256: subFlakySha },
                    position: Position.create(0, 22)
                }
            }, h.documentManager)
            assert.ok(flakyRes.outcome === 'analyzed')
            assert.deepStrictEqual(flakyRes.limitations, [])
            assert.ok(!('target' in flakyRes))
            assert.deepStrictEqual(flakyRes.implementationIds, [])
            assert.deepStrictEqual(flakyRes.files, [])
            assert.strictEqual(flakyRes.unresolvedSuperclasses.length, 1)
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].subclassUri, subFlakyUri)
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].subclassName, 'FlakySub')
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].superclassName, 'FlakyExt')
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].cause, 'metadata_error')

            // 4. Ignored workspace base inside file:///ws -> MUST keep local target.kind === 'entity' (never reclassified external)
            const ignoredSubSha = h.seedClosed(ignoredSubUri, ignoredSubSrc)
            const ignoredRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: ignoredSubUri, lifecycleState: 'closed', rawByteSha256: ignoredSubSha },
                    position: Position.create(0, 24)
                }
            }, h.documentManager)
            assert.strictEqual(ignoredRes.outcome, 'unsupported')
            assert.ok('target' in ignoredRes && ignoredRes.target.kind === 'entity')
            const ignoredId = ignoredRes.target.entityId
            assertNoEntityUris(ignoredRes.files)
            const ignoredEnt = entityById(ignoredRes, ignoredId)!
            assert.ok(ignoredEnt != null)
            assert.strictEqual(entityUri(ignoredRes, ignoredId), ignoredBaseUri)
        })

        it('retains release uncertainty when the selected external superclass cannot be verified', async () => {
            const h = createHarness(true, 'file:///ws', { releaseUnavailable: true })
            const uri = toCanonicalFileUri('file:///ws/Child.m')
            h.seedClosed(uri, 'classdef Child < ExternalBase\nend\n')
            h.externalMetadataMap.set('ExternalBase', {
                status: 'error',
                className: 'ExternalBase',
                message: 'MATLAB metaclass information is unavailable'
            })
            const result = await h.session.resolveImplementations({
                target: { kind: 'position', source: sourceFor(h, uri), position: Position.create(0, 17) }
            }, h.documentManager)

            assert.ok(result.outcome === 'analyzed')
            assert.deepStrictEqual(result.limitations, ['release_unavailable'])
            assert.deepStrictEqual(result.unresolvedSuperclasses.map(item => item.superclassName), ['ExternalBase'])
        })

        it('never falls through to externalMetadataProvider for unindexed or skipped in-workspace superclasses while preserving outside-workspace external superclasses', async () => {
            const h = createHarness(true)
            const skippedBaseUri = toCanonicalFileUri('file:///ws/ignored/SkippedBase.m')
            const skippedSubUri = toCanonicalFileUri('file:///ws/SkippedSub.m')
            const skippedSubSrc = 'classdef SkippedSub < SkippedBase\nend\n'
            const skippedSubSha = h.seedClosed(skippedSubUri, skippedSubSrc)
            h.fileInfoIndex.markFileSkipped(skippedBaseUri, 'File exceeds maxFileSizeForAnalysis')
            h.pathMap.set('SkippedBase', skippedBaseUri)
            h.externalMetadataMap.set('SkippedBase', {
                status: 'ok',
                metadata: {
                    name: 'SkippedBase',
                    isAbstract: true,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: [],
                    transitiveSuperclasses: [],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            })

            const skippedRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: skippedSubUri, lifecycleState: 'closed', rawByteSha256: skippedSubSha },
                    position: Position.create(0, 24)
                }
            }, h.documentManager)
            assert.ok(skippedRes.outcome === 'unsupported')
            assert.strictEqual('target' in skippedRes, false, 'Unindexed in-workspace superclass must never be misclassified as external')
            assert.ok(skippedRes.reason.includes('SkippedBase'))

            // Unindexed file genuinely outside all configured workspace folders still resolves as external
            sinon.restore()
            const h2 = createHarness(true)
            const outsideUnindexedUri = toCanonicalFileUri('file:///external_lib/OutsideUnindexedBase.m')
            const outsideSubUri = toCanonicalFileUri('file:///ws/OutsideSub.m')
            const outsideSubSrc = 'classdef OutsideSub < OutsideUnindexedBase\nend\n'
            const outsideSubSha = h2.seedClosed(outsideSubUri, outsideSubSrc)
            h2.pathMap.set('OutsideUnindexedBase', outsideUnindexedUri)
            h2.externalMetadataMap.set('OutsideUnindexedBase', {
                status: 'ok',
                metadata: {
                    name: 'OutsideUnindexedBase',
                    isAbstract: true,
                    isSealed: false,
                    restrictsSubclassing: false,
                    directSuperclasses: [],
                    transitiveSuperclasses: [],
                    abstractMethods: [],
                    abstractProperties: [],
                    methods: [],
                    properties: []
                }
            })
            const outsideRes = await h2.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: outsideSubUri, lifecycleState: 'closed', rawByteSha256: outsideSubSha },
                    position: Position.create(0, 24)
                }
            }, h2.documentManager)
            assertCompleteNavigation(outsideRes)
            assert.ok('target' in outsideRes && outsideRes.target.kind === 'external')
            assert.strictEqual(outsideRes.target.externalTarget.qualifiedName, 'OutsideUnindexedBase')
            assert.ok(outsideRes.target.externalTarget.origin === 'file')
            assert.strictEqual(outsideRes.target.externalTarget.uri, outsideUnindexedUri)
            assert.strictEqual(outsideRes.implementationIds.length, 1)
        })

        it('reports unverified implementation sites without creating variable bindings, and returns targetless unsupported when indexWorkspace is false', async () => {
            const h = createHarness(true)
            const baseUri = toCanonicalFileUri('file:///ws/Base.m')
            const badSubUri = toCanonicalFileUri('file:///ws/BadSub.m')
            const baseSrc = 'classdef Base\n    methods\n        function y = run(obj)\n            y = 1;\n        end\n    end\nend\n'
            const badSubSrc = 'classdef BadSub < Base\n    methods\n        function y = run(obj)\n            y = 2;\n        end\n        function y = dup(obj)\n            y = 3;\n        end\n    end\nend\n'
            const baseSha = h.seedClosed(baseUri, baseSrc)
            const badSubInfo = buildNavigationCodeInfo(badSubSrc)
            // Force two distinct physical methods in BadSub to share the exact same declaration range (ambiguous match -> omit the site)
            const badMethods = badSubInfo.globalScope.classScope!.nestedScopes
            badMethods[1].declarationNameId.range = [...badMethods[0].declarationNameId.range]
            h.seedClosed(badSubUri, badSubSrc, { codeInfo: badSubInfo })
            h.pathMap.set('Base', baseUri)

            const unverifiedRes = await h.session.resolveImplementations({
                target: {
                    kind: 'position',
                    source: { uri: baseUri, lifecycleState: 'closed', rawByteSha256: baseSha },
                    position: Position.create(2, 21)
                }
            }, h.documentManager)
            assert.ok(unverifiedRes.outcome === 'analyzed')
            assert.deepStrictEqual(unverifiedRes.limitations, ['unverified_implementation'])
            assert.deepStrictEqual(unverifiedRes.implementationIds, [])
            assertNoEntityUris(unverifiedRes.files)
            assert.ok(allEntities(unverifiedRes).every(e => e.entityKind === 'symbol'))

            sinon.restore()
            const disabled = createHarness(false)
            disabled.seedClosed(baseUri, 'classdef Base\nend\n')
            let disabledAttempts = 0
            const disabledRes = await disabled.session.resolveImplementations(
                {
                    target: {
                        kind: 'name',
                        source: sourceFor(disabled, baseUri),
                        selector: { kind: 'namePath', segments: [{ name: 'Base' }], matchMode: 'exact' }
                    }
                },
                disabled.documentManager,
                { onAttempt: () => { disabledAttempts += 1 } }
            )
            assert.strictEqual(disabledAttempts, 0)
            assert.ok(disabledRes.outcome === 'unsupported')
            assert.ok(disabledRes.reason.trim().length > 0)
            assert.ok(!('limitations' in disabledRes))
            assert.ok(!('status' in disabledRes))
            assert.ok(!('coverageCauses' in disabledRes))
            assert.strictEqual('target' in disabledRes, false)
            assert.deepStrictEqual(disabledRes.files, [])
        })
    })

    describe('matlab/resolveOutgoingCalls behavior and consistency', () => {
        function assertUnsupportedCalls (res: OutgoingResult): void {
            assert.ok(res.outcome === 'unsupported')
            assert.deepStrictEqual(Object.keys(res).sort(), ['outcome', 'reason'])
            assert.ok(res.reason.trim().length > 0)
        }

        function assertAnalyzedCalls (res: OutgoingResult): asserts res is AnalyzedCalls {
            assert.ok(res.outcome === 'analyzed')
            const keys = ['outcome', 'callerId', 'callerKind', 'callees', 'files', 'issues', 'sites']
            if (res.prototypeId != null) keys.push('prototypeId')
            assert.deepStrictEqual(Object.keys(res).sort(), keys.sort())

            assertNoEntityUris(res.files)
            const entities = allEntities(res)
            const entityIds = new Set(entities.map(e => e.id))
            assert.strictEqual(entityIds.size, entities.length, 'Entity IDs must be unique')

            const referencedIds = new Set<string>([res.callerId])
            if (res.prototypeId != null) {
                referencedIds.add(res.prototypeId)
            }
            const usedCalleeIds = new Set<number>()
            const usedIssueIds = new Set<number>()
            for (const site of res.sites) {
                if ('edges' in site) {
                    assert.ok(site.edges.length >= 1)
                    const siteEdgeKeys = new Set<string>()
                    for (const edge of site.edges) {
                        assert.deepStrictEqual(Object.keys(edge).sort(), ['calleeId', 'edgeKind', 'isVirtualDispatch'])
                        assert.ok(Number.isInteger(edge.calleeId) && edge.calleeId >= 0 && edge.calleeId < res.callees.length)
                        const edgeKey = JSON.stringify([edge.calleeId, edge.edgeKind, edge.isVirtualDispatch])
                        assert.ok(!siteEdgeKeys.has(edgeKey), 'Identical (calleeId, edgeKind, isVirtualDispatch) edges must be deduplicated per site')
                        siteEdgeKeys.add(edgeKey)

                        if (!usedCalleeIds.has(edge.calleeId)) {
                            assert.strictEqual(edge.calleeId, usedCalleeIds.size, 'Callee IDs must be assigned in first-use order')
                            usedCalleeIds.add(edge.calleeId)
                        }

                        const callee = resolveEdgeCallee(res, edge)
                        if (callee.kind === 'entity') {
                            referencedIds.add(callee.entityId)
                            const targetEnt = entityById(res, callee.entityId)
                            assert.ok(targetEnt != null)
                            assert.ok(targetEnt.entityKind === 'symbol' || targetEnt.entityKind === 'file')
                        }
                    }
                } else {
                    assert.ok(Number.isInteger(site.issueId) && site.issueId >= 0 && site.issueId < res.issues.length)
                    if (!usedIssueIds.has(site.issueId)) {
                        assert.strictEqual(site.issueId, usedIssueIds.size, 'Issue IDs must be assigned in first-use order')
                        usedIssueIds.add(site.issueId)
                    }
                    const issue = res.issues[site.issueId]
                    for (const cand of issue.candidates) {
                        if (cand.kind === 'local') {
                            referencedIds.add(cand.entityId)
                        }
                    }
                }
            }
            assert.strictEqual(usedCalleeIds.size, res.callees.length, 'Every callee row must be referenced by at least one edge')
            assert.strictEqual(usedIssueIds.size, res.issues.length, 'Every issue row must be referenced by at least one site')
            for (const callee of res.callees) {
                if (callee.kind === 'entity') {
                    assert.deepStrictEqual(Object.keys(callee).sort(), ['entityId', 'kind', 'targetKind'])
                    assert.notStrictEqual(callee.targetKind, 'unknown')
                    const targetEnt = entityById(res, callee.entityId)
                    assert.ok(targetEnt != null)
                    assert.ok(targetEnt.entityKind === 'symbol' || targetEnt.entityKind === 'file')
                    if (targetEnt.entityKind === 'file') {
                        assert.strictEqual(callee.targetKind, 'script')
                    }
                } else {
                    assert.deepStrictEqual(Object.keys(callee).sort(), ['externalTarget', 'kind'])
                    assert.notStrictEqual(callee.externalTarget.kind, 'property')
                    assert.notStrictEqual(callee.externalTarget.kind, 'event')
                    if (callee.externalTarget.kind === 'unknown') {
                        assert.strictEqual(callee.externalTarget.origin, 'file')
                    }
                }
            }
            assert.deepStrictEqual(Array.from(referencedIds).sort(), Array.from(entityIds).sort(), 'Entity table must match referenced IDs exactly')

            const sourceUris = res.files.map(f => f.revision.uri)
            assert.strictEqual(new Set(sourceUris).size, sourceUris.length, 'Source records must have unique URIs')
            const entityGroupUris = new Set(res.files.filter(f => f.entities.length > 0).map(f => f.revision.uri))
            assert.strictEqual(entityGroupUris.size, sourceUris.length, 'Every outgoing file group must hold at least one entity')
        }

        const fixtureRoot = process.platform === 'win32' ? 'C:/fixture' : '/fixture'
        const externalRoot = process.platform === 'win32' ? 'C:/other' : '/other'

        describe('V9 resolution', () => {
            const root = fixtureRoot
            const main = toCanonicalFileUri(root + '/main.m')
            const helper = toCanonicalFileUri(root + '/helper.m')
            const name = 'MetaOnly'
            const outside = toCanonicalFileUri(externalRoot + '/MetaOnly.mexw64')
            const cases = ['metadata', 'workspace_mex', 'builtin', 'external_mex', 'missing', 'workspace_conflict'] as const

            function arrange (indexed: boolean, evidence: typeof cases[number]): {
                h: SessionHarness
                digest: string
            } {
                const h = createHarness(indexed, root)
                const digest = h.seedClosed(main, 'function y = main(x)\n    y = helper(x);\n    z = MetaOnly();\nend\n')
                h.seedClosed(helper, 'function y = helper(x)\n    y = x + 1;\nend\n')
                h.pathMap.set('helper', helper)
                if (evidence === 'workspace_mex' || evidence === 'workspace_conflict') {
                    h.pathMap.set(name, toCanonicalFileUri(root + '/MetaOnly.mexw64'))
                }
                if (evidence === 'external_mex') h.pathMap.set(name, outside)
                if (evidence === 'builtin') h.builtins.add(name)
                if (evidence === 'metadata' || evidence === 'workspace_conflict') {
                    h.externalMetadataMap.set(name, {
                        status: 'ok',
                        metadata: {
                            name,
                            isAbstract: false,
                            isSealed: false,
                            restrictsSubclassing: false,
                            directSuperclasses: [],
                            transitiveSuperclasses: [],
                            abstractMethods: [],
                            abstractProperties: [],
                            methods: [],
                            properties: []
                        }
                    })
                }
                return { h, digest }
            }

            for (const indexed of [true, false]) {
                for (const evidence of cases) {
                    const label = evidence + ' indexWorkspace=' + String(indexed)
                    const localBinary = evidence === 'workspace_mex' || evidence === 'workspace_conflict'
                    const metadata = { origin: 'metadata', qualifiedName: name, kind: 'class' }
                    const file = { origin: 'file', qualifiedName: name, kind: 'unknown', uri: outside }
                    const builtin = { origin: 'builtin', qualifiedName: name, kind: 'builtin' }

                    it('definition ' + label, async () => {
                        const { h, digest } = arrange(indexed, evidence)
                        const res = await h.session.resolveDefinitionV6({
                            target: {
                                kind: 'position',
                                source: { uri: main, lifecycleState: 'closed', rawByteSha256: digest },
                                position: Position.create(2, 8)
                            }
                        }, h.documentManager)
                        if (evidence === 'metadata' || evidence === 'external_mex' || evidence === 'builtin') {
                            if (res.status !== 'external') {
                                throw new Error('Expected res.status=external, got ' + res.status)
                            }
                            const expectedTarget = evidence === 'metadata'
                                ? metadata
                                : (evidence === 'external_mex' ? file : builtin)
                            assert.deepStrictEqual(JSON.parse(JSON.stringify(res.externalTarget)), expectedTarget)
                        } else {
                            assert.strictEqual(res.status, localBinary ? 'unsupported' : 'not_found')
                            assert.ok(!('externalTarget' in res))
                        }
                        const expectedBuiltinCalls = (evidence === 'builtin' || evidence === 'missing') ? 1 : 0
                        assert.strictEqual(h.getCheckBuiltinsCalls(), expectedBuiltinCalls)
                    })

                    it('outgoing ' + label, async () => {
                        const { h } = arrange(indexed, evidence)
                        let attempts = 0
                        const res = await h.session.resolveOutgoingCalls({
                            target: {
                                kind: 'name',
                                source: sourceFor(h, main),
                                selector: { kind: 'namePath', segments: [{ name: 'main' }], matchMode: 'exact' }
                            }
                        }, h.documentManager, { onAttempt: () => { attempts += 1 } })
                        assert.strictEqual(attempts, 1)
                        assertAnalyzedCalls(res)
                        assert.strictEqual(res.sites.length, 2)
                        const [first, second] = res.sites
                        if (!('edges' in first)) {
                            throw new Error('Expected first outgoing site to be resolved')
                        }
                        assert.strictEqual(first.edges.length, 1)
                        assert.strictEqual(first.edges[0].calleeId, 0)
                        const local = resolveEdgeCallee(res, first.edges[0])
                        if (local.kind !== 'entity') {
                            throw new Error('Expected local.kind=entity, got ' + local.kind)
                        }
                        assert.strictEqual(entityUri(res, local.entityId), helper)
                        assert.strictEqual(second.expression, name)
                        if (localBinary || evidence === 'missing') {
                            if (!('issueId' in second)) {
                                throw new Error('Expected second outgoing site to be unresolved')
                            }
                            const issue = res.issues[second.issueId]
                            assert.strictEqual(issue.issue, localBinary ? 'unverified_target' : 'not_found')
                            assert.ok(issue.issue !== 'ambiguous' && issue.reason.trim().length > 0)
                            assert.strictEqual(res.callees.length, 1)
                            return
                        }
                        if (!('edges' in second)) {
                            throw new Error('Expected second outgoing site to be resolved')
                        }
                        assert.strictEqual(second.edges.length, 1)
                        const edge = second.edges[0]
                        assert.strictEqual(edge.calleeId, 1)
                        assert.strictEqual(res.callees.length, 2)
                        const callee = resolveEdgeCallee(res, edge)
                        if (callee.kind !== 'external') {
                            throw new Error('Expected callee.kind=external, got ' + callee.kind)
                        }
                        const expected = evidence === 'metadata' ? metadata : evidence === 'builtin' ? builtin : file
                        assert.deepStrictEqual(JSON.parse(JSON.stringify(callee.externalTarget)), expected)
                        if (evidence === 'metadata') assert.strictEqual(edge.edgeKind, 'constructor')
                        if (evidence === 'builtin') assert.strictEqual(h.getCheckBuiltinsCalls(), 1)
                    })
                }
            }
        })

        it('emits an empty callees table when every outgoing site is unresolved', async () => {
            const h = createHarness(false, fixtureRoot)
            const callerUri = toCanonicalFileUri(`${fixtureRoot}/allUnresolved.m`)
            const callerText = 'function y = allUnresolved(x)\n    y = missingFn(x);\nend\n'
            h.seedClosed(callerUri, callerText, { codeInfo: buildNavigationCodeInfo(callerText) })

            const res = await h.session.resolveOutgoingCalls(
                { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'allUnresolved' }], matchMode: 'exact' } } },
                h.documentManager
            )
            assertAnalyzedCalls(res)
            assert.deepStrictEqual(res.callees, [])
            assert.deepStrictEqual(res.sites.map(site => 'issueId' in site ? ['unresolved', res.issues[site.issueId].issue] : ['resolved', null]), [['unresolved', 'not_found']])
        })

        for (const indexWorkspace of [false, true]) {
            for (const [label, script, call] of [
                ['first column', 'x = 1;\n', `run('${fixtureRoot}/setup.m')`],
                ['one space', ' x = 1;\n', `run('${fixtureRoot}/setup.m')`],
                ['comment', '% setup\nx = 1;\n', `run('${fixtureRoot}/setup.m')`],
                ['bare name', ' x = 1;\n', 'run setup'],
                ['relative name', ' x = 1;\n', "run('setup.m')"],
                ['missing file', '', `run('${fixtureRoot}/missing.m')`]
            ] as const) {
                it(`resolves script row (${label}, indexWorkspace=${String(indexWorkspace)}) without fabricated (0,0) selection`, async () => {
                    const h = createHarness(indexWorkspace, fixtureRoot)
                    const setupUri = toCanonicalFileUri(`${fixtureRoot}/setup.m`)
                    if (script.length > 0) {
                        h.seedClosed(setupUri, script)
                        h.pathMap.set('setup', setupUri)
                    }
                    const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
                    const callerText = `${call}\n`
                    const baseInfo = buildNavigationCodeInfo(callerText)
                    const callerInfo: CodeInfo = {
                        ...baseInfo,
                        globalScope: {
                            ...baseInfo.globalScope,
                            functionOrUnboundReferences: [makeRawIdentifier(0, 0, 'run')]
                        }
                    }
                    const callerSha = h.seedClosed(callerUri, callerText, { codeInfo: callerInfo })

                    let attempts = 0
                    const res = await h.session.resolveOutgoingCalls(
                        {
                            target: {
                                kind: 'script',
                                source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha }
                            }
                        },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    )

                    assert.strictEqual(attempts, 1)
                    assertAnalyzedCalls(res)
                    if (script.length > 0) {
                        assert.strictEqual(res.callerKind, 'script')
                        assert.strictEqual(res.sites.length, 1)
                        assert.ok('edges' in res.sites[0])
                        if ('edges' in res.sites[0]) {
                            assert.strictEqual(res.sites[0].edges.length, 1)
                            const edge = res.sites[0].edges[0]
                            assert.strictEqual(edge.edgeKind, 'dynamic_literal_call')
                            const callee = resolveEdgeCallee(res, edge)
                            assert.ok(callee.kind === 'entity')
                            assert.strictEqual(callee.targetKind, 'script')
                            const targetEntity = entityById(res, callee.entityId)
                            assert.ok(targetEntity != null)
                            assert.strictEqual(targetEntity.entityKind, 'file')
                            assert.strictEqual(entityUri(res, callee.entityId), setupUri)
                        }
                    } else {
                        assert.strictEqual(res.callerKind, 'script')
                        assert.deepStrictEqual(res.callees, [])
                        assert.strictEqual(res.sites.length, 1)
                        assert.ok('issueId' in res.sites[0])
                    }
                })
            }
        }

        for (const [ending, endLine, endCharacter] of [
            ['', 0, 10],
            ['\n', 0, 10],
            ['\n\n', 1, 0]
        ] as const) {
            it('shares one script target with the correct UTF-16 range for ending ' + JSON.stringify(ending), async () => {
                const h = createHarness(false, fixtureRoot)
                const setupUri = toCanonicalFileUri(`${fixtureRoot}/setup.m`)
                h.seedClosed(setupUri, "disp('\u{1F680}')" + ending)
                h.pathMap.set('setup', setupUri)
                const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
                const callerText = "run('setup.m')\nrun('setup.m')\n"
                const codeInfo = buildNavigationCodeInfo(callerText)
                codeInfo.globalScope.functionOrUnboundReferences = [makeRawIdentifier(0, 0, 'run'), makeRawIdentifier(1, 0, 'run')]
                h.seedClosed(callerUri, callerText, { codeInfo })

                const res = await h.session.resolveOutgoingCalls({
                    target: { kind: 'script', source: sourceFor(h, callerUri) }
                }, h.documentManager)

                assertAnalyzedCalls(res)
                assert.deepStrictEqual(res.files.map(f => f.revision.uri), [callerUri, setupUri])
                const targets = res.files.find(f => f.revision.uri === setupUri)!.entities
                assert.strictEqual(targets.length, 1)
                const [target] = targets
                assert.strictEqual(target.entityKind, 'file')
                assert.deepStrictEqual(target.range, Range.create(0, 0, endLine, endCharacter))
                assert.deepStrictEqual(target.selectionRange, target.range)
                assert.strictEqual(res.sites.length, 2)
                for (const site of res.sites) {
                    assert.ok('edges' in site)
                    assert.deepStrictEqual(site.edges, [{ calleeId: 0, edgeKind: 'dynamic_literal_call', isVirtualDispatch: false }])
                    assert.deepStrictEqual(resolveEdgeCallee(res, site.edges[0]), { kind: 'entity', entityId: target.id, targetKind: 'script' })
                }
            })
        }

        it('preserves mixed-use per-site edge kinds, excludes nested bodies, and memoizes PathResolver lookups', async () => {
            const h = createHarness(false)
            const helperText = 'function p = dbToPower(x)\np = 10 .^ (x ./ 10);\nend\n'
            const dbUri = toCanonicalFileUri('file:///ws/+aa/dbToPower.m')
            h.seedClosed(dbUri, helperText, { pkg: 'aa' })
            h.pathMap.set('aa.dbToPower', dbUri)
            h.pathMap.set('zeros', toCanonicalFileUri('/matlab/toolbox/matlab/elmat/zeros.m'))

            const callerText = [
                'function y = mainFn(a)',
                '    p1 = aa.dbToPower(a);',
                '    p2 = aa.dbToPower(a + 1);',
                '    y = localHelper(p1 + p2);',
                '    fn = @localHelper;',
                '    z = nestedHelper(y);',
                '    g = @(t) localHelper(t);',
                '    function r = nestedHelper(v)',
                '        r = zeros(1, v);',
                '    end',
                'end',
                'function out = localHelper(x)',
                '    out = x;',
                'end'
            ].join('\n')
            const callerUri = toCanonicalFileUri('file:///ws/mainFn.m')
            const callerCodeInfo: CodeInfo = {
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
                    functionScopes: [
                        {
                            declarationNameId: { name: 'mainFn', range: [0, 13, 0, 19] },
                            range: [0, 0, 10, 3],
                            isPublic: true,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [
                                makeRawIdentifier(1, 4, 'p1'),
                                makeRawIdentifier(2, 4, 'p2'),
                                makeRawIdentifier(4, 4, 'fn'),
                                makeRawIdentifier(6, 4, 'g')
                            ],
                            variableReferences: [],
                            functionOrUnboundReferences: [
                                makeRawIdentifier(1, 9, 'aa.dbToPower'),
                                makeRawIdentifier(2, 9, 'aa.dbToPower'),
                                makeRawIdentifier(3, 8, 'localHelper'),
                                makeRawIdentifier(4, 10, 'localHelper'),
                                makeRawIdentifier(5, 8, 'nestedHelper'),
                                makeRawIdentifier(6, 13, 'localHelper')
                            ],
                            globals: [],
                            nestedScopes: [{
                                declarationNameId: { name: 'nestedHelper', range: [7, 17, 7, 29] },
                                range: [7, 4, 9, 7],
                                isPublic: false,
                                isPrototype: false,
                                isConstructor: false,
                                isStaticMethod: false,
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [makeRawIdentifier(8, 12, 'zeros')],
                                globals: [],
                                nestedScopes: [],
                                inputArgs: ['v'],
                                outputArgs: ['r'],
                                argumentsBlocks: []
                            }],
                            inputArgs: ['a'],
                            outputArgs: ['y'],
                            argumentsBlocks: []
                        },
                        {
                            declarationNameId: { name: 'localHelper', range: [11, 15, 11, 26] },
                            range: [11, 0, 13, 3],
                            isPublic: false,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: ['x'],
                            outputArgs: ['out'],
                            argumentsBlocks: []
                        }
                    ]
                }
            }
            h.seedClosed(callerUri, callerText, { codeInfo: callerCodeInfo })

            const res = await h.session.resolveOutgoingCalls(
                {
                    target: {
                        kind: 'name',
                        source: sourceFor(h, callerUri),
                        selector: { kind: 'namePath', segments: [{ name: 'mainFn' }], matchMode: 'exact' }
                    }
                },
                h.documentManager
            )

            assertAnalyzedCalls(res)
            assert.strictEqual(res.callerKind, 'function')
            assert.strictEqual(res.prototypeId, undefined)

            const targetId = (uri: string, namePath: string, line: number): string => {
                const entity = allEntities(res).find(e => entityUri(res, e.id) === uri && e.namePath === namePath)
                assert.ok(entity != null, namePath)
                assert.strictEqual(entity.selectionRange.start.line, line)
                return entity.id
            }
            const db = targetId(dbUri, 'dbToPower', 0)
            const local = targetId(callerUri, 'localHelper', 11)
            const nested = targetId(callerUri, 'mainFn/nestedHelper', 7)
            assert.deepStrictEqual(res.sites.map(site => {
                assert.ok('edges' in site)
                assert.strictEqual(site.edges.length, 1)
                const { edgeKind, calleeId } = site.edges[0]
                const callee = resolveEdgeCallee(res, site.edges[0])
                assert.ok(callee.kind === 'entity')
                return [site.range.start.line, edgeKind, calleeId, callee.entityId]
            }), [
                [1, 'direct_call', 0, db],
                [2, 'direct_call', 0, db],
                [3, 'direct_call', 1, local],
                [4, 'function_handle', 1, local],
                [5, 'direct_call', 2, nested],
                [6, 'direct_call', 1, local]
            ])
            assert.deepStrictEqual(res.callees.map(callee => callee.kind === 'entity' ? callee.entityId : ''), [db, local, nested])

            // Memoized PathResolver lookup for aa.dbToPower
            assert.strictEqual(h.getResolveCalls(), 1)
        })

        it('distinguishes equal declaration coordinates across files while preserving per-site edge kinds', async () => {
            const h = createHarness(false, fixtureRoot)
            const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
            const firstUri = toCanonicalFileUri(`${fixtureRoot}/first.m`)
            const otherUri = toCanonicalFileUri(`${fixtureRoot}/other.m`)
            const callerText = 'first();\nother();\nf = @first;'
            const callerInfo = buildNavigationCodeInfo(callerText)
            callerInfo.globalScope.functionOrUnboundReferences = [
                makeRawIdentifier(0, 0, 'first'),
                makeRawIdentifier(1, 0, 'other'),
                makeRawIdentifier(2, 5, 'first')
            ]
            h.seedClosed(callerUri, callerText, { codeInfo: callerInfo })
            h.seedClosed(firstUri, 'function y = first()\ny = 1;\nend')
            h.seedClosed(otherUri, 'function y = other()\ny = 1;\nend')
            h.pathMap.set('first', firstUri)
            h.pathMap.set('other', otherUri)

            const res = await h.session.resolveOutgoingCalls({
                target: { kind: 'script', source: sourceFor(h, callerUri) }
            }, h.documentManager)

            assertAnalyzedCalls(res)
            const targets = res.callees.map(callee => {
                assert.ok(callee.kind === 'entity')
                const entity = entityById(res, callee.entityId)
                assert.ok(entity != null)
                return entity
            })
            assert.deepStrictEqual(targets.map(entity => entityUri(res, entity.id)), [firstUri, otherUri])
            assert.deepStrictEqual(targets.map(entity => entity.selectionRange), [
                Range.create(0, 13, 0, 18),
                Range.create(0, 13, 0, 18)
            ])
            assert.deepStrictEqual(res.sites.map(site => {
                assert.ok('edges' in site)
                assert.strictEqual(site.edges.length, 1)
                return site.edges[0]
            }), [
                { calleeId: 0, edgeKind: 'direct_call', isVirtualDispatch: false },
                { calleeId: 1, edgeKind: 'direct_call', isVirtualDispatch: false },
                { calleeId: 0, edgeKind: 'function_handle', isVirtualDispatch: false }
            ])
        })

        it('refreshes a reused declaration after a dependency retry', async () => {
            const h = createHarness(false, fixtureRoot)
            const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
            const firstUri = toCanonicalFileUri(`${fixtureRoot}/first.m`)
            const otherUri = toCanonicalFileUri(`${fixtureRoot}/other.m`)
            const callerText = 'first();\nother();\nf = @first;'
            const callerInfo = buildNavigationCodeInfo(callerText)
            callerInfo.globalScope.functionOrUnboundReferences = [
                makeRawIdentifier(0, 0, 'first'),
                makeRawIdentifier(1, 0, 'other'),
                makeRawIdentifier(2, 5, 'first')
            ]
            h.seedClosed(callerUri, callerText, { codeInfo: callerInfo })
            h.seedClosed(firstUri, 'function y = first()\ny = 1;\nend')
            h.seedClosed(otherUri, 'function y = other()\ny = 1;\nend')
            h.pathMap.set('first', firstUri)
            h.pathMap.set('other', otherUri)

            let reseeded = false
            h.setResolveHook(expr => {
                if (expr === 'other' && !reseeded) {
                    reseeded = true
                    h.seedClosed(firstUri, 'function y = first()\ny = 2;\ny = y + 1;\nend')
                }
            })
            let attempts = 0
            const res = await h.session.resolveOutgoingCalls(
                { target: { kind: 'script', source: sourceFor(h, callerUri) } },
                h.documentManager,
                { onAttempt: () => { attempts += 1 } }
            )

            assert.strictEqual(attempts, 2)
            assertAnalyzedCalls(res)
            assert.strictEqual(res.callees.length, 2)
            const firstCallee = res.callees[0]
            assert.ok(firstCallee.kind === 'entity')
            assert.strictEqual(entityUri(res, firstCallee.entityId), firstUri)
            const firstEntity = entityById(res, firstCallee.entityId)
            assert.ok(firstEntity != null)
            assert.deepStrictEqual(firstEntity.range.end, Position.create(3, 3))
            assert.deepStrictEqual(res.sites.map(site => {
                assert.ok('edges' in site)
                assert.strictEqual(site.edges.length, 1)
                return site.edges[0].calleeId
            }), [0, 1, 0])
            for (const siteIndex of [0, 2]) {
                const site = res.sites[siteIndex]
                assert.ok('edges' in site)
                assert.deepStrictEqual(resolveEdgeCallee(res, site.edges[0]), {
                    kind: 'entity',
                    entityId: firstEntity.id,
                    targetKind: 'function'
                })
            }
        })

        it('handles arguments validators, feval/str2func/eval, indirect handles, typed virtual vs superclass dispatch, builtins, and unsupported targets', async () => {
            const h = createHarness(false)
            h.builtins.add('nargin')
            h.builtins.add('error')

            const defaultCfgUri = toCanonicalFileUri('file:///ws/defaultCfg.m')
            h.seedClosed(defaultCfgUri, 'function c = defaultCfg()\nc = struct();\nend\n')
            h.pathMap.set('defaultCfg', defaultCfgUri)
            h.pathMap.set('mustBePositive', toCanonicalFileUri('/matlab/toolbox/matlab/validators/mustBePositive.m'))

            const runTaskText = [
                'function out = runTask(x, cfg, dynName)',
                '    arguments',
                '        x (1,1) double {mustBePositive}',
                '        cfg = defaultCfg()',
                '        dynName',
                '    end',
                '    h = str2func(\'localWork\');',
                '    out = feval(\'localWork\', x);',
                '    out = h(out);',
                '    feval(dynName, out);',
                '    eval(\'out = out + 1;\');',
                '    if nargin < 1',
                '        error(\'bad\');',
                '    end',
                '    missingFn(out);',
                'end',
                'function y = localWork(v)',
                '    y = v;',
                'end'
            ].join('\n')
            const runTaskUri = toCanonicalFileUri('file:///ws/runTask.m')
            const runTaskCodeInfo: CodeInfo = {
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
                    functionScopes: [
                        {
                            declarationNameId: { name: 'runTask', range: [0, 15, 0, 22] },
                            range: [0, 0, 15, 3],
                            isPublic: true,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [
                                makeRawIdentifier(6, 4, 'h'),
                                makeRawIdentifier(7, 4, 'out'),
                                makeRawIdentifier(8, 4, 'out')
                            ],
                            variableReferences: [makeRawIdentifier(8, 10, 'h')],
                            functionOrUnboundReferences: [
                                makeRawIdentifier(6, 8, 'str2func'),
                                makeRawIdentifier(7, 10, 'feval'),
                                makeRawIdentifier(9, 4, 'feval'),
                                makeRawIdentifier(10, 4, 'eval'),
                                makeRawIdentifier(11, 7, 'nargin'),
                                makeRawIdentifier(12, 8, 'error'),
                                makeRawIdentifier(14, 4, 'missingFn')
                            ],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: ['x', 'cfg', 'dynName'],
                            outputArgs: ['out'],
                            argumentsBlocks: [{ range: [1, 4, 5, 7] }]
                        },
                        {
                            declarationNameId: { name: 'localWork', range: [16, 13, 16, 22] },
                            range: [16, 0, 18, 3],
                            isPublic: false,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: ['v'],
                            outputArgs: ['y'],
                            argumentsBlocks: []
                        }
                    ]
                }
            }
            h.seedClosed(runTaskUri, runTaskText, { codeInfo: runTaskCodeInfo })

            const res = await h.session.resolveOutgoingCalls(
                {
                    target: {
                        kind: 'name',
                        source: sourceFor(h, runTaskUri),
                        selector: { kind: 'namePath', segments: [{ name: 'runTask' }], matchMode: 'exact' }
                    }
                },
                h.documentManager
            )
            assertAnalyzedCalls(res)
            assert.strictEqual(h.getCheckBuiltinsCalls(), 1)

            const resolvedSites = res.sites.filter((s): s is Extract<typeof s, { edges: unknown }> => 'edges' in s)
            const unresolvedSites = res.sites.filter((s): s is Extract<typeof s, { issueId: number }> => 'issueId' in s)
            const externalCallees = resolvedSites
                .flatMap(s => s.edges.map(e => resolveEdgeCallee(res, e)))
                .filter((c): c is Extract<typeof c, { kind: 'external' }> => c.kind === 'external')
            const isExternalCallee = (callee: OutgoingCallee): callee is Extract<OutgoingCallee, { kind: 'external' }> =>
                callee.kind === 'external'
            assert.ok(resolvedSites.some(s => s.edges.some(e => {
                const callee = resolveEdgeCallee(res, e)
                return e.edgeKind === 'arguments_validator' && isExternalCallee(callee) && callee.externalTarget.qualifiedName === 'mustBePositive'
            })))
            assert.ok(externalCallees.some(c => c.externalTarget.kind === 'builtin' && c.externalTarget.qualifiedName === 'nargin'))
            assert.ok(externalCallees.some(c => c.externalTarget.kind === 'builtin' && c.externalTarget.qualifiedName === 'error'))
            const issues = new Set(unresolvedSites.map(s => res.issues[s.issueId].issue))
            assert.ok(issues.has('indirect_handle_call'))
            assert.ok(issues.has('dynamic_dispatch'))
            assert.ok(issues.has('eval_taint'))
            assert.ok(issues.has('not_found'))

            // Script request on a function file is unsupported
            const runTaskSha = sha256Hex(runTaskText)
            let scriptOnFnAttempts = 0
            const scriptOnFn = await h.session.resolveOutgoingCalls(
                {
                    target: {
                        kind: 'script',
                        source: { uri: runTaskUri, lifecycleState: 'closed', rawByteSha256: runTaskSha }
                    }
                },
                h.documentManager,
                { onAttempt: () => { scriptOnFnAttempts += 1 } }
            )
            assert.strictEqual(scriptOnFnAttempts, 1)
            assertUnsupportedCalls(scriptOnFn)

            // Virtual vs superclass dispatch + skipping property/struct indexing + untyped receiver + unsupported classdef/property/abstract prototype
            const baseUri = toCanonicalFileUri('file:///ws/BaseSvc.m')
            const baseText = [
                'classdef BaseSvc',
                '    properties',
                '        data',
                '    end',
                '    methods',
                '        function y = compute(obj, x)',
                '            y = x;',
                '        end',
                '    end',
                '    methods (Abstract)',
                '        y = protoOnly(obj)',
                '    end',
                'end'
            ].join('\n')
            const baseInfo: CodeInfo = {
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
                        declarationNameId: { name: 'BaseSvc', range: [0, 9, 0, 16] },
                        range: [0, 0, 12, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        methodsBlocks: [
                            { name: 'methods', range: [4, 4, 8, 7] },
                            { name: 'methods', range: [9, 4, 11, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [{ name: 'data', range: [2, 8, 2, 12], isPublic: true }],
                        enumerations: [],
                        nestedScopes: [
                            {
                                declarationNameId: { name: 'compute', range: [5, 21, 5, 28] },
                                range: [5, 8, 7, 11],
                                isPublic: true,
                                isPrototype: false,
                                isConstructor: false,
                                isStaticMethod: false,
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                nestedScopes: [],
                                inputArgs: ['obj', 'x'],
                                outputArgs: ['y'],
                                argumentsBlocks: []
                            },
                            {
                                declarationNameId: { name: 'protoOnly', range: [10, 12, 10, 21] },
                                range: [10, 8, 10, 26],
                                isPublic: true,
                                isPrototype: true,
                                isConstructor: false,
                                isStaticMethod: false,
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                nestedScopes: [],
                                inputArgs: ['obj'],
                                outputArgs: ['y'],
                                argumentsBlocks: []
                            }
                        ]
                    }
                }
            }
            h.seedClosed(baseUri, baseText, { codeInfo: baseInfo })
            h.pathMap.set('BaseSvc', baseUri)

            // Unsupported: classdef, property, prototype without body
            for (const segs of [[{ name: 'BaseSvc' }], [{ name: 'BaseSvc' }, { name: 'data' }], [{ name: 'BaseSvc' }, { name: 'protoOnly' }]]) {
                const unsup = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'name', source: sourceFor(h, baseUri), selector: { kind: 'namePath', segments: segs, matchMode: 'exact' } } },
                    h.documentManager
                )
                assertUnsupportedCalls(unsup)
            }

            const subUri = toCanonicalFileUri('file:///ws/SubSvc.m')
            const subText = [
                'classdef SubSvc < BaseSvc',
                '    methods',
                '        function y = run(obj, cfg, unknownObj)',
                '            y = obj.compute(1);',
                '            z = obj.compute@BaseSvc(2);',
                '            d = obj.data(1);',
                '            if isfield(cfg, \'arr\')',
                '                v = cfg.arr(1);',
                '            end',
                '            w = unknownObj.mystery(3);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const subInfo: CodeInfo = {
                package: '',
                sections: [],
                classReferences: [{ name: 'BaseSvc', range: [0, 18, 0, 25] }],
                conditionalBlocks: [],
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubSvc', range: [0, 9, 0, 15] },
                        range: [0, 0, 12, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'BaseSvc', range: [0, 18, 0, 25] }],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 11, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [{
                            declarationNameId: { name: 'run', range: [2, 21, 2, 24] },
                            range: [2, 8, 10, 11],
                            isPublic: true,
                            isPrototype: false,
                            isConstructor: false,
                            isStaticMethod: false,
                            variableDefinitions: [],
                            variableReferences: [
                                makeRawIdentifier(3, 16, 'obj.compute'),
                                makeRawIdentifier(4, 16, 'obj.compute'),
                                makeRawIdentifier(5, 16, 'obj.data'),
                                makeRawIdentifier(7, 20, 'cfg.arr'),
                                makeRawIdentifier(9, 16, 'unknownObj.mystery')
                            ],
                            functionOrUnboundReferences: [{
                                ...makeRawIdentifier(6, 15, 'isfield'),
                                firstArgIdName: 'cfg'
                            }],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: ['obj', 'cfg', 'unknownObj'],
                            outputArgs: ['y'],
                            argumentsBlocks: []
                        }]
                    }
                }
            }
            h.seedClosed(subUri, subText, { codeInfo: subInfo })
            h.pathMap.set('isfield', toCanonicalFileUri('/matlab/toolbox/matlab/datatypes/isfield.m'))

            const subRes = await h.session.resolveOutgoingCalls(
                { target: { kind: 'name', source: sourceFor(h, subUri), selector: { kind: 'namePath', segments: [{ name: 'SubSvc' }, { name: 'run' }], matchMode: 'exact' } } },
                h.documentManager
            )
            assertAnalyzedCalls(subRes)
            const computeEnt = allEntities(subRes).find(e => e.name === 'compute')
            assert.ok(computeEnt != null)
            const computeSites = subRes.sites.filter(
                (s): s is Extract<typeof s, { edges: unknown }> =>
                    'edges' in s && s.edges.some(e => {
                        const callee = resolveEdgeCallee(subRes, e)
                        return callee.kind === 'entity' && callee.entityId === computeEnt.id
                    })
            )
            assert.deepStrictEqual(computeSites.map(s => [s.range.start.line, s.edges[0].edgeKind, s.edges[0].isVirtualDispatch]), [
                [3, 'direct_call', true],
                [4, 'superclass_call', false]
            ])
            const subUnresolved = subRes.sites.filter((s): s is Extract<typeof s, { issueId: number }> => 'issueId' in s)
            assert.strictEqual(subUnresolved.length, 1)
            assert.strictEqual(subRes.issues[subUnresolved[0].issueId].issue, 'untyped_receiver')
            assert.strictEqual(subUnresolved[0].expression, 'unknownObj.mystery')
        })

        it('keeps else branch of if isfield(cfg, ...) unguarded in outgoing calls analysis', async () => {
            const h = createHarness(false)
            const runUri = toCanonicalFileUri('file:///ws/runIfElse.m')
            const runSrc = [
                'function runIfElse(cfg)',
                "    if isfield(cfg, 'arr')",
                '        v = cfg.arr(1);',
                '    else',
                '        w = cfg.other(2);',
                '    end',
                'end',
                ''
            ].join('\n')
            const runInfo: CodeInfo = {
                package: '',
                sections: [],
                classReferences: [],
                conditionalBlocks: [{
                    range: [1, 4, 5, 7],
                    startKeywordRange: [1, 4, 1, 6],
                    middleKeywordRanges: [[3, 4, 3, 8]],
                    endKeywordRange: [5, 4, 5, 7]
                }],
                hasClassInfo: false,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [{
                        declarationNameId: { name: 'runIfElse', range: [0, 9, 0, 18] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        isPrototype: false,
                        isConstructor: false,
                        isStaticMethod: false,
                        variableDefinitions: [],
                        variableReferences: [
                            makeRawIdentifier(2, 12, 'cfg.arr'),
                            makeRawIdentifier(4, 12, 'cfg.other')
                        ],
                        functionOrUnboundReferences: [{
                            ...makeRawIdentifier(1, 7, 'isfield'),
                            firstArgIdName: 'cfg'
                        }],
                        globals: [],
                        nestedScopes: [],
                        inputArgs: ['cfg'],
                        outputArgs: [],
                        argumentsBlocks: []
                    }]
                }
            }
            h.seedClosed(runUri, runSrc, { codeInfo: runInfo })
            h.pathMap.set('isfield', toCanonicalFileUri('/matlab/toolbox/matlab/datatypes/isfield.m'))

            const res = await h.session.resolveOutgoingCalls(
                { target: { kind: 'name', source: sourceFor(h, runUri), selector: { kind: 'namePath', segments: [{ name: 'runIfElse' }], matchMode: 'exact' } } },
                h.documentManager
            )
            assertAnalyzedCalls(res)
            const unresolved = res.sites.filter((s): s is Extract<typeof s, { issueId: number }> => 'issueId' in s)
            assert.ok(unresolved.some(s => s.expression === 'cfg.other'), 'else branch must remain unguarded')
            assert.ok(!unresolved.some(s => s.expression === 'cfg.arr'), 'positive if isfield branch should be guarded')
        })

        it('links @Class prototype to its concrete body in a second file with prototypeId and physical body coordinates', async () => {
            const h = createHarness(false)
            const classFolder = toCanonicalFileUri('file:///ws/@Widget')
            const classdefUri = toCanonicalFileUri('file:///ws/@Widget/Widget.m')
            const bodyUri = toCanonicalFileUri('file:///ws/@Widget/work.m')
            const helperUri = toCanonicalFileUri('file:///ws/helper.m')

            const classdefSrc = 'classdef Widget\n    methods\n        y = work(obj, x)\n    end\nend\n'
            const bodySrc = 'function y = work(obj, x)\n    y = helper(x);\nend\n'
            const helperSrc = 'function z = helper(a)\n    z = a + 1;\nend\n'

            h.seedClosed(classdefUri, classdefSrc, { classDefFolder: classFolder })
            h.seedClosed(bodyUri, bodySrc, { classDefFolder: classFolder, isExternalClassMethod: true })
            h.seedClosed(helperUri, helperSrc)
            h.pathMap.set('helper', helperUri)

            const res = await h.session.resolveOutgoingCalls(
                {
                    target: {
                        kind: 'name',
                        source: sourceFor(h, classdefUri),
                        selector: { kind: 'namePath', segments: [{ name: 'Widget' }, { name: 'work' }], matchMode: 'exact' }
                    }
                },
                h.documentManager
            )
            assertAnalyzedCalls(res)
            assert.ok(res.prototypeId != null, 'Expected prototypeId for distinct linked prototype')
            assert.notStrictEqual(res.prototypeId, res.callerId)

            const callerEntity = entityById(res, res.callerId)
            const protoEntity = entityById(res, res.prototypeId)
            assert.ok(callerEntity != null && protoEntity != null)
            assert.strictEqual(entityUri(res, res.callerId), bodyUri)
            assert.strictEqual(entityUri(res, res.prototypeId), classdefUri)
            assert.deepStrictEqual(
                res.files.find(f => f.revision.uri === bodyUri)?.entities.map(e => e.id),
                [res.callerId]
            )
            assert.deepStrictEqual(
                res.files.find(f => f.revision.uri === classdefUri)?.entities.map(e => e.id),
                [res.prototypeId]
            )
            assert.deepStrictEqual(res.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])
            assert.strictEqual(res.sites[0].range.start.line, 1)
        })

        it('enforces single-attempt terminal bound failures, one retry for dependency changes, CWD tracking, resolver errors, and cancellation', async () => {
            // 1. Bound script edit during attempt -> terminal ContentModified in 1 attempt
            {
                const h = createHarness(false, fixtureRoot)
                const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
                const setupUri = toCanonicalFileUri(`${fixtureRoot}/setup.m`)
                const callerSrc = 'run setup\n'
                const baseInfo = buildNavigationCodeInfo(callerSrc)
                const callerSha = h.seedOpen(callerUri, callerSrc, 1, {
                    codeInfo: { ...baseInfo, globalScope: { ...baseInfo.globalScope, functionOrUnboundReferences: [makeRawIdentifier(0, 0, 'run')] } }
                })
                h.seedClosed(setupUri, 'x = 1;\n')
                h.pathMap.set('setup', setupUri)
                h.setResolveHook(() => {
                    h.seedOpen(callerUri, 'run setup % edited\n', 2)
                })
                let attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'script', source: { uri: callerUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: callerSha } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
                )
                assert.strictEqual(attempts, 1)
            }

            {
                sinon.restore()
                const h = createHarness(false)
                const callerUri = toCanonicalFileUri('file:///ws/caller.m')
                const helperUri = toCanonicalFileUri('file:///ws/helper.m')
                h.seedClosed(callerUri, 'function y = origFn(x)\n    y = helper(x);\nend\n')
                h.seedClosed(helperUri, 'function z = helper(a)\n    z = a;\nend\n')
                h.pathMap.set('helper', helperUri)
                h.setResolveHook((_expr, callNum) => {
                    if (callNum === 1) {
                        h.seedClosed(callerUri, 'function y = replacedFn(x)\n    y = helper(x);\nend\n')
                    }
                })
                let attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'origFn' }], matchMode: 'exact' } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
                )
                assert.strictEqual(attempts, 1)
            }

            // 3. First lazy dependency load succeeds in 1 attempt
            {
                sinon.restore()
                const h = createHarness(false)
                const callerUri = toCanonicalFileUri('file:///ws/caller.m')
                const lazyUri = toCanonicalFileUri('file:///ws/lazyHelper.m')
                h.seedClosed(callerUri, 'function y = caller(x)\n    y = lazyHelper(x);\nend\n')
                h.diskFiles.set(canonicalFileKey(lazyUri), Buffer.from('function z = lazyHelper(a)\n    z = a + 1;\nend\n', 'utf8'))
                h.pathMap.set('lazyHelper', lazyUri)
                let attempts = 0
                const res = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' } } },
                    h.documentManager,
                    { onAttempt: () => { attempts += 1 } }
                )
                assert.strictEqual(attempts, 1)
                assertAnalyzedCalls(res)
                assert.deepStrictEqual(res.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])
            }

            // 4. Resolver cache invalidation once -> succeeds in 2 attempts; twice -> ContentModified in 2 attempts
            {
                sinon.restore()
                const h = createHarness(false)
                const callerUri = toCanonicalFileUri('file:///ws/caller.m')
                const helperUri = toCanonicalFileUri('file:///ws/helper.m')
                h.seedClosed(callerUri, 'function y = caller(x)\n    y = helper(x);\nend\n')
                h.seedClosed(helperUri, 'function z = helper(a)\n    z = a;\nend\n')
                h.pathMap.set('helper', helperUri)
                h.setResolveHook((_expr, callNum) => {
                    if (callNum === 1) {
                        h.invalidateResolverCache()
                    }
                })
                let attempts = 0
                const res = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' } } },
                    h.documentManager,
                    { onAttempt: () => { attempts += 1 } }
                )
                assert.strictEqual(attempts, 2)
                assertAnalyzedCalls(res)
                assert.deepStrictEqual(res.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])

                // Now invalidate on every call -> terminal ContentModified in 2 attempts
                h.setResolveHook(() => { h.invalidateResolverCache() })
                attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
                )
                assert.strictEqual(attempts, 2)
            }

            // 5. Working directory change during subfolder run -> retries once and succeeds with fresh CWD
            {
                sinon.restore()
                const h = createHarness(false, fixtureRoot)
                const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
                const sub1Uri = toCanonicalFileUri(`${fixtureRoot}/a/sub/setup.m`)
                const sub2Uri = toCanonicalFileUri(`${fixtureRoot}/b/sub/setup.m`)
                const callerSrc = "run('sub/setup.m')\n"
                const baseInfo = buildNavigationCodeInfo(callerSrc)
                const callerSha = h.seedClosed(callerUri, callerSrc, {
                    codeInfo: { ...baseInfo, globalScope: { ...baseInfo.globalScope, functionOrUnboundReferences: [makeRawIdentifier(0, 0, 'run')] } }
                })
                h.diskFiles.set(canonicalFileKey(sub1Uri), Buffer.from('x = 1;\n', 'utf8'))
                h.diskFiles.set(canonicalFileKey(sub2Uri), Buffer.from('x = 2;\n', 'utf8'))
                h.setSynchronizedWorkingDirectory(`${fixtureRoot}/a`)
                h.setIndexHook((_uri, callNum) => {
                    if (callNum === 1) {
                        h.setSynchronizedWorkingDirectory(`${fixtureRoot}/b`)
                    }
                })
                let attempts = 0
                const res = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'script', source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha } } },
                    h.documentManager,
                    { onAttempt: () => { attempts += 1 } }
                )
                assert.strictEqual(attempts, 2)
                assertAnalyzedCalls(res)
                assert.deepStrictEqual(res.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])
                assert.ok(res.files.some(f => f.revision.uri === sub2Uri))
                assert.strictEqual(res.files.some(f => f.revision.uri === sub1Uri), false)
            }

            // 6. Bound input and dependency change together -> bound failure takes priority in 1 attempt
            {
                sinon.restore()
                const h = createHarness(false, fixtureRoot)
                const callerUri = toCanonicalFileUri(`${fixtureRoot}/caller.m`)
                const setupUri = toCanonicalFileUri(`${fixtureRoot}/setup.m`)
                const callerSrc = 'run setup\n'
                const baseInfo = buildNavigationCodeInfo(callerSrc)
                const callerSha = h.seedOpen(callerUri, callerSrc, 1, {
                    codeInfo: { ...baseInfo, globalScope: { ...baseInfo.globalScope, functionOrUnboundReferences: [makeRawIdentifier(0, 0, 'run')] } }
                })
                h.seedClosed(setupUri, 'x = 1;\n')
                h.pathMap.set('setup', setupUri)
                h.setResolveHook(() => {
                    h.invalidateResolverCache()
                    h.seedOpen(callerUri, 'run setup % edited\n', 2)
                })
                let attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'script', source: { uri: callerUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: callerSha } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
                )
                assert.strictEqual(attempts, 1)
            }

            // 7. Resolver error and cancellation propagate immediately on attempt 1
            {
                sinon.restore()
                const h = createHarness(false)
                const callerUri = toCanonicalFileUri('file:///ws/caller.m')
                h.seedClosed(callerUri, 'function y = caller(x)\n    y = helper(x);\nend\n')
                h.setResolveHook(() => ({ status: 'error', message: 'resolver boom' }))
                let attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError && /resolver boom/.test(err.message)
                )
                assert.strictEqual(attempts, 1)

                h.setResolveHook(() => {
                    throw new ResponseError(LSPErrorCodes.RequestCancelled, 'cancelled by client')
                })
                attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'caller' }], matchMode: 'exact' } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
                )
                assert.strictEqual(attempts, 1)

                // Selection error on clean file takes 1 attempt
                h.setResolveHook(null)
                attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: 'doesNotExist' }], matchMode: 'exact' } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) =>
                        err instanceof ResponseError &&
                        err.code === LSPErrorCodes.RequestFailed &&
                        (err.data as { reason?: string } | undefined)?.reason === 'target_not_found'
                )
                assert.strictEqual(attempts, 1)
            }
        })

        it('exercises shared outgoing_scripts, outgoing_sites, outgoing_races fixtures and @Class sibling invalidation', async () => {
            const { outgoing_scripts: scripts, outgoing_sites: sites, outgoing_races: races } = loadMatlabFixture('matlab-navigation').fixtures

            // 1. Shared outgoing_scripts (first_column + bare_name)
            {
                const h = createHarness(false, fixtureRoot)
                const setupUri = toCanonicalFileUri(`${fixtureRoot}/${scripts.variants.first_column.relativePath}`)
                const callerUri = toCanonicalFileUri(`${fixtureRoot}/${scripts.callers.bare_name.relativePath}`)
                assert.strictEqual(h.seedClosed(setupUri, scripts.variants.first_column.source), scripts.variants.first_column.sha256)
                h.pathMap.set('setup', setupUri)
                const baseInfo = buildNavigationCodeInfo(scripts.callers.bare_name.source)
                const callerSha = h.seedClosed(callerUri, scripts.callers.bare_name.source, {
                    codeInfo: { ...baseInfo, globalScope: { ...baseInfo.globalScope, functionOrUnboundReferences: [makeRawIdentifier(0, 0, 'run')] } }
                })
                assert.strictEqual(callerSha, scripts.callers.bare_name.sha256)
                const res = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'script', source: { uri: callerUri, lifecycleState: 'closed', rawByteSha256: callerSha } } },
                    h.documentManager
                )
                assertAnalyzedCalls(res)
                assert.strictEqual(res.sites.length, 1)
                assert.ok('edges' in res.sites[0])
                if ('edges' in res.sites[0]) {
                    const edge = res.sites[0].edges[0]
                    const callee = resolveEdgeCallee(res, edge)
                    assert.ok(callee.kind === 'entity')
                    assert.strictEqual(callee.targetKind, scripts.variants.first_column.expectedTargetKind)
                    assert.strictEqual(edge.edgeKind, scripts.variants.first_column.expectedEdgeKind)
                }
            }

            // 2. Shared outgoing_sites: non-BMP UTF-16 offset + BOM/CRLF closed script + @ProtoCls sibling invalidation
            {
                sinon.restore()
                const h = createHarness(false)
                const helperUri = toCanonicalFileUri(`file:///ws/${sites.helper.relativePath}`)
                const nonBmpUri = toCanonicalFileUri(`file:///ws/${sites.nonBmpCaller.relativePath}`)
                const bomScriptUri = toCanonicalFileUri(`file:///ws/${sites.bomCrlfScript.relativePath}`)
                assert.strictEqual(h.seedClosed(helperUri, sites.helper.source), sites.helper.sha256)
                h.pathMap.set('helper', helperUri)

                const nonBmpBase = buildNavigationCodeInfo(sites.nonBmpCaller.source)
                const nonBmpInfo: CodeInfo = {
                    ...nonBmpBase,
                    globalScope: {
                        ...nonBmpBase.globalScope,
                        functionScopes: [{
                            ...nonBmpBase.globalScope.functionScopes[0],
                            functionOrUnboundReferences: [makeRawIdentifier(1, sites.nonBmpCaller.expectedHelperRange[1], 'helper')]
                        }]
                    }
                }
                assert.strictEqual(h.seedClosed(nonBmpUri, sites.nonBmpCaller.source, { codeInfo: nonBmpInfo }), sites.nonBmpCaller.sha256)
                const nonBmpRes = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'name', source: sourceFor(h, nonBmpUri), selector: { kind: 'namePath', segments: [{ name: 'nonBmpCaller' }], matchMode: 'exact' } } },
                    h.documentManager
                )
                assertAnalyzedCalls(nonBmpRes)
                assert.deepStrictEqual(nonBmpRes.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])
                const r = nonBmpRes.sites[0].range
                assert.deepStrictEqual([r.start.line, r.start.character, r.end.line, r.end.character], sites.nonBmpCaller.expectedHelperRange)

                const bomBytes = Buffer.from(sites.bomCrlfScript.rawBytesBase64, 'base64')
                const bomSha = h.seedClosed(bomScriptUri, bomBytes)
                assert.strictEqual(bomSha, sites.bomCrlfScript.rawByteSha256)
                const bomRes = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'script', source: { uri: bomScriptUri, lifecycleState: 'closed', rawByteSha256: bomSha } } },
                    h.documentManager
                )
                assertAnalyzedCalls(bomRes)
                assert.deepStrictEqual(bomRes.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])
                const br = bomRes.sites[0].range
                assert.deepStrictEqual([br.start.line, br.start.character, br.end.line, br.end.character], sites.bomCrlfScript.expectedHelperRange)

                // @Class sibling change invalidates attempt 1 and retries once to succeed on attempt 2
                const classFolder = toCanonicalFileUri('file:///ws/@ProtoCls')
                const clsUri = toCanonicalFileUri(`file:///ws/${sites.protoClassdef.relativePath}`)
                const bodyUri = toCanonicalFileUri(`file:///ws/${sites.protoBody.relativePath}`)
                const siblingUri = toCanonicalFileUri('file:///ws/@ProtoCls/extra.m')
                assert.strictEqual(h.seedClosed(clsUri, sites.protoClassdef.source, { classDefFolder: classFolder }), sites.protoClassdef.sha256)
                assert.strictEqual(h.seedClosed(bodyUri, sites.protoBody.source, { classDefFolder: classFolder, isExternalClassMethod: true }), sites.protoBody.sha256)
                let siblingMutated = false
                h.setResolveHook(() => {
                    if (!siblingMutated) {
                        siblingMutated = true
                        h.seedClosed(siblingUri, 'function z = extra(obj)\n    z = 1;\nend\n', { classDefFolder: classFolder, isExternalClassMethod: true })
                    }
                })
                let siblingAttempts = 0
                const protoRes = await h.session.resolveOutgoingCalls(
                    { target: { kind: 'name', source: sourceFor(h, clsUri), selector: { kind: 'namePath', segments: [{ name: 'ProtoCls' }, { name: 'compute' }], matchMode: 'exact' } } },
                    h.documentManager,
                    { onAttempt: () => { siblingAttempts += 1 } }
                )
                assert.strictEqual(siblingAttempts, 2)
                assertAnalyzedCalls(protoRes)
                assert.deepStrictEqual(protoRes.sites.map(site => 'edges' in site ? 'resolved' : 'unresolved'), ['resolved'])
                assert.ok(protoRes.prototypeId != null)
            }

            // 3. Shared outgoing_races: named caller replaced at same coordinates
            {
                sinon.restore()
                const h = createHarness(false)
                const callerUri = toCanonicalFileUri(`file:///ws/${races.callerBefore.relativePath}`)
                const helperUri = toCanonicalFileUri(`file:///ws/${races.helperV1.relativePath}`)
                assert.strictEqual(h.seedClosed(callerUri, races.callerBefore.source), races.callerBefore.sha256)
                assert.strictEqual(h.seedClosed(helperUri, races.helperV1.source), races.helperV1.sha256)
                h.pathMap.set('helper', helperUri)
                h.setResolveHook((_expr, callNum) => {
                    if (callNum === 1) {
                        assert.strictEqual(h.seedClosed(callerUri, races.callerAfter.source), races.callerAfter.sha256)
                    }
                })
                let attempts = 0
                await assert.rejects(
                    () => h.session.resolveOutgoingCalls(
                        { target: { kind: 'name', source: sourceFor(h, callerUri), selector: { kind: 'namePath', segments: [{ name: races.callerBefore.selectorName }], matchMode: 'exact' } } },
                        h.documentManager,
                        { onAttempt: () => { attempts += 1 } }
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
                )
                assert.strictEqual(attempts, 1)
            }
        })
    })
})
