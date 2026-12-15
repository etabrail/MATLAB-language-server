// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'

import { ExternalClassMetadataProvider, ExternalClassMetadataResult } from '../../src/indexing/ClassHierarchyIndex'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { IndexSingleResult } from '../../src/indexing/Indexer'
import MatlabNavigationSession from '../../src/indexing/MatlabNavigationSession'
import MatlabSymbolCatalog from '../../src/indexing/MatlabSymbolCatalog'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../src/notifications/NotificationService'
import DefinitionProvider from '../../src/providers/navigation/DefinitionProvider'
import { DefinitionV6Params, ImplementationsV7Params, ReferencesV6Params } from '../../src/providers/navigation/MatlabNavigationProtocol'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { RenameEnvironmentProvider } from '../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, isPathWithinFolder, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'
import {
    buildNavigationCodeInfo,
    commitNavigationFixtureSource,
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
    externalMetadataMap: Map<string, ExternalClassMetadataResult>
    eligibleKeys: Set<string>
    session: MatlabNavigationSession
    bumpMutationEpoch: () => void
    setPathEpoch: (next: number) => void
    setEnsurePathReadyHook: (fn: ((callNum: number) => number | void) | null) => void
    setEnvHook: (fn: ((callNum: number) => void) | null) => void
    setSessionRevision: (next: string | null) => void
    setResolveHook: (fn: ((expr: string, callNum: number) => PathResolutionResult | void) | null) => void
    setIndexHook: (fn: ((uri: string, callNum: number) => IndexSingleResult | void) | null) => void
    setMetadataHook: (fn: ((className: string, callNum: number) => ExternalClassMetadataResult | void) | null) => void
    getResolveCalls: () => number
    getIndexCalls: () => number
    getEnsurePathReadyCalls: () => number
    seedClosed: (uri: string, source: string | Buffer, opts?: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean, codeInfo?: CodeInfo, includeInEligible?: boolean }) => string
    seedOpen: (uri: string, source: string, version: number, opts?: { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean, codeInfo?: CodeInfo, includeInEligible?: boolean }) => string
}

function createHarness (indexWorkspace = true): SessionHarness {
    sinon.stub(ConfigurationManager, 'getConfiguration').resolves(makeSettings(indexWorkspace))
    sinon.stub(NotificationService, 'sendNotification')

    const fileInfoIndex = new FileInfoIndex()
    const openDocs = new Map<string, TextDocument>()
    const diskFiles = new Map<string, Buffer>()
    const pathMap = new Map<string, string>()
    const externalMetadataMap = new Map<string, ExternalClassMetadataResult>()
    const eligibleKeys = new Set<string>()
    const excludedKeys = new Set<string>()
    const fileOptsByKey = new Map<string, { pkg?: string, classDefFolder?: string, isExternalClassMethod?: boolean }>()

    let pathEpoch = 1
    let resolverCacheEpoch = 1
    let sessionRevision: string | null = '1:1'
    let workspaceMutationEpoch = 1
    let resolveCalls = 0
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

    const workspaceIndexer = {
        ensureWorkspaceIndexed: async (): Promise<WorkspaceIndexState> => ({
            state: indexWorkspace ? 'complete' : 'idle',
            epoch: 1,
            mutationEpoch: workspaceMutationEpoch,
            eligibleFileKeys: eligibleKeys,
            failedFiles: [],
            skippedFiles: []
        }),
        getState: (): WorkspaceIndexState => ({
            state: indexWorkspace ? 'complete' : 'idle',
            epoch: 1,
            mutationEpoch: workspaceMutationEpoch,
            eligibleFileKeys: eligibleKeys,
            failedFiles: [],
            skippedFiles: []
        }),
        awaitPendingMutations: async () => {},
        indexClassFolderSiblings: async () => {},
        getMutationEpoch: () => workspaceMutationEpoch,
        getWorkspaceFolderUris: () => [toCanonicalFileUri('file:///ws')],
        isUriEligibleForWorkspace: (uri: string) => {
            const canonical = toCanonicalFileUri(uri)
            if (excludedKeys.has(canonicalFileKey(canonical))) {
                return false
            }
            return isPathWithinFolder(canonical, toCanonicalFileUri('file:///ws'))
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
        getPathEpoch: () => pathEpoch
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => resolverCacheEpoch,
        invalidateCache: () => { resolverCacheEpoch += 1 },
        resolvePathDetailed: async (expr: string): Promise<PathResolutionResult> => {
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
                fsPath: uri.replace('file:///', '/')
            }
        }
    } as unknown as PathResolver

    const matlabLifecycleManager = {
        isMatlabConnected: () => true,
        hasEstablishedMatlabSession: () => sessionRevision != null,
        getEstablishedSessionRevision: () => sessionRevision,
        getMatlabConnection: async () => ({} as MatlabConnection)
    } as unknown as MatlabLifecycleManager

    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => {
            envCalls += 1
            envHook?.(envCalls)
            return {
                namelengthmax: 63,
                keywords: new Set(['if', 'end', 'function']),
                matlabRelease: 'R2026b',
                isR2019bOrLater: true,
                isR2026aOrLater: true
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

    const definitionProvider = new DefinitionProvider({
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
        definitionProvider
    )

    return {
        fileInfoIndex,
        documentManager,
        openDocs,
        diskFiles,
        pathMap,
        externalMetadataMap,
        eligibleKeys,
        session,
        bumpMutationEpoch: () => { workspaceMutationEpoch += 1 },
        setPathEpoch: (next: number) => { pathEpoch = next },
        setEnsurePathReadyHook: (fn) => { ensurePathReadyHook = fn },
        setEnvHook: (fn) => { envHook = fn },
        setSessionRevision: (next: string | null) => { sessionRevision = next },
        setResolveHook: (fn) => { resolveHook = fn },
        setIndexHook: (fn) => { indexHook = fn },
        setMetadataHook: (fn) => { metadataHook = fn },
        getResolveCalls: () => resolveCalls,
        getIndexCalls: () => indexCalls,
        getEnsurePathReadyCalls: () => ensurePathReadyCalls,
        seedClosed,
        seedOpen
    }
}

describe('MatlabNavigationSession semantic consistency and attempt budgets (P4)', () => {
    afterEach(() => {
        sinon.restore()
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
        assert.strictEqual(res.status, 'resolved')
        assert.strictEqual(h.getResolveCalls(), 2)
        const decl = res.entities.find(e => e.id === res.declarationIds[0])!
        assert.strictEqual(decl.selectionRange.start.line, 1)
        const calleeSource = res.sources.find(s => s.uri === calleeUri)!
        assert.strictEqual(calleeSource.lifecycleState, 'closed')
        assert.strictEqual(calleeSource.rawByteSha256, v2Sha)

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

    it('N16 scope transition: shares the single 2-attempt budget when a reference target changes from local_class to workspace scope', async () => {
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

        // On attempt 1 (local_class / private_static_method), mutate MyClass from private to public
        // after tracker pins MyClass.m (during ensureAllOpenDocumentsIndexed);
        // on attempt 2 (now workspace scope!), mutate pathEpoch during ensureWorkspaceIndexed -> terminal ContentModified!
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

        let wsEnsureCalls = 0
        const origEnsureWs = deps.workspaceIndexer.ensureWorkspaceIndexed
        deps.workspaceIndexer.ensureWorkspaceIndexed = async () => {
            wsEnsureCalls += 1
            if (wsEnsureCalls === 1) {
                h.setPathEpoch(2)
            }
            return await origEnsureWs()
        }

        const refParams: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: clsUri,
                selector: { kind: 'namePath', segments: [{ name: 'helper' }], matchMode: 'suffix' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        await assert.rejects(
            async () => await h.session.resolveReferencesV6(refParams, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(flushCalls, 2, 'Scope transition from local_class to workspace must consume attempt 1 and share the 2-attempt budget')
        assert.strictEqual(wsEnsureCalls, 1, 'Workspace branch must run only on the single remaining attempt 2')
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
        const implSource = res.sources.find(s => s.uri === methodUri)!
        assert.strictEqual(implSource.lifecycleState, 'closed')
        assert.strictEqual(implSource.rawByteSha256, methodV2Sha)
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
        assert.strictEqual(res.status, 'resolved')
        assert.strictEqual(h.getResolveCalls(), 1, 'Lazy load must complete on attempt 1 without self-invalidation')
        assert.strictEqual(h.getIndexCalls(), 1)
        const decl = res.entities.find(e => e.id === res.declarationIds[0])!
        assert.strictEqual(decl.uri, calleeUri)
        const calleeSource = res.sources.find(s => s.uri === calleeUri)!
        assert.strictEqual(calleeSource.lifecycleState, 'closed')
        assert.strictEqual(calleeSource.rawByteSha256, sha256Hex(calleeBuf))
    })

    it('N22: preserves exact hashes and UTF-16 coordinates for BOM, CRLF, bare CR, and astral/non-BMP vectors', async () => {
        const vecPath = path.resolve(__dirname, '../fixtures/matlab-source-revision-v7.json')
        const vecData = JSON.parse(fs.readFileSync(vecPath, 'utf8')) as {
            protocolVersion: number
            vectors: Record<string, { rawBytesBase64?: string, rawByteSha256?: string, text?: string, textUtf8Sha256?: string }>
        }
        assert.strictEqual(vecData.protocolVersion, 7)

        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const callerSrc = 'function y = caller()\n    demo();\nend\n'
        const callerSha = h.seedClosed(callerUri, callerSrc)

        for (const name of ['bom_crlf', 'bare_cr', 'non_bmp'] as const) {
            const vec = vecData.vectors[name]
            const rawBuf = Buffer.from(vec.rawBytesBase64!, 'base64')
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
            assert.strictEqual(res.status, 'resolved', `Expected resolved for ${name}`)
            const srcRec = res.sources.find(s => s.uri === demoUri)!
            assert.strictEqual(srcRec.lifecycleState, 'closed')
            assert.strictEqual(srcRec.rawByteSha256, vec.rawByteSha256)
            const decl = res.entities.find(e => e.id === res.declarationIds[0])!
            assert.strictEqual(decl.selectionRange.start.line, 0)
            assert.strictEqual(decl.selectionRange.start.character, 9)
            assert.strictEqual(decl.selectionRange.end.character, 13)
        }
    })

    it('N26: incomplete named scope returns target_incomplete rather than target_not_found or complete empty references', async () => {
        const h = createHarness(true)
        const brokenUri = toCanonicalFileUri('file:///ws/broken.m')
        h.fileInfoIndex.markFileFailed(brokenUri, 'Syntax error during parse')

        const params: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: brokenUri,
                selector: { kind: 'namePath', segments: [{ name: 'anything' }], matchMode: 'suffix' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        await assert.rejects(
            async () => await h.session.resolveReferencesV6(params, h.documentManager),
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

        const params: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: targetUri,
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        const res = await h.session.resolveReferencesV6(params, h.documentManager)
        assert.strictEqual(res.status, 'complete')
        assert.strictEqual(res.occurrences.length, 1)
        assert.strictEqual(h.getResolveCalls(), 1, 'Cold-start ensurePathReady 0 -> 1 must not self-invalidate attempt 1')
    })

    it('named reference selection resolves after environment info so mid-env mutation cannot mix revisions', async () => {
        const h = createHarness(true)
        const targetUri = toCanonicalFileUri('file:///ws/target.m')
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const v1 = 'function y = target(x)\n    y = x + 1;\nend\n'
        const v2 = '% header comment shifted target to line 1\nfunction y = target(x)\n    y = x + 2;\nend\n'
        h.seedClosed(targetUri, v1)
        h.seedClosed(callerUri, 'function z = caller(a)\n    z = target(a);\nend\n')
        h.pathMap.set('target', targetUri)

        let v2Sha = ''
        h.setEnvHook((callNum) => {
            if (callNum === 1) {
                v2Sha = h.seedClosed(targetUri, v2)
            }
        })

        const params: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: targetUri,
                selector: { kind: 'namePath', segments: [{ name: 'target' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }

        const res = await h.session.resolveReferencesV6(params, h.documentManager)
        assert.strictEqual(res.status, 'complete')
        const targetEnt = res.entities.find(e => e.id === res.targetEntityId)!
        assert.strictEqual(targetEnt.selectionRange.start.line, 1, 'Selected target entity range must match post-mutation v2')
        const targetSrc = res.sources.find(s => s.uri === targetUri)!
        assert.strictEqual(targetSrc.lifecycleState, 'closed')
        assert.strictEqual(targetSrc.rawByteSha256, v2Sha, 'Target source digest must match v2')
    })

    it('missing source caused by mid-attempt eviction triggers consistency retry instead of RequestFailed', async () => {
        const h = createHarness(true)
        const callerUri = toCanonicalFileUri('file:///ws/caller.m')
        const calleeUri = toCanonicalFileUri('file:///ws/callee.m')
        const callerSha = h.seedClosed(callerUri, 'function y = caller(x)\n    y = callee(x);\nend\n')
        const calleeSrc = 'function y = callee(x)\n    y = x + 1;\nend\n'
        h.seedClosed(calleeUri, calleeSrc)
        h.pathMap.set('callee', calleeUri)

        // Evict callee's committed entry right AFTER DefinitionProvider.resolveAtPosition returns on attempt 1
        // so buildDefinitionV6FromLegacyOutcome observes missingSourceUris after a mid-attempt mutation,
        // then restore callee before attempt 2. Must retry (not fail immediately with RequestFailed).
        const defProvider = (h.session as unknown as { definitionProvider: DefinitionProvider }).definitionProvider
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
        assert.strictEqual(res.status, 'resolved')
        const decl = res.entities.find(e => e.id === res.declarationIds[0])!
        assert.strictEqual(decl.uri, midUri, 'Mutating intermediate ancestor Mid.m must invalidate attempt 1 and resolve to Mid.ping on attempt 2')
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
        const params: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: clsUri,
                selector: {
                    kind: 'namePath',
                    segments: [{ name: 'Holder' }, { name: 'get.Prop' }],
                    matchMode: 'exact'
                }
            },
            includeDeclaration: false,
            includeImports: false
        }
        const res = await h.session.resolveReferencesV6(params, h.documentManager)
        assert.strictEqual(res.status, 'unsupported')
        assert.ok(res.targetEntityId != null, 'Opaque dotted method must be selected and returned as targetEntityId')
        const targetEnt = res.entities.find(e => e.id === res.targetEntityId)!
        assert.strictEqual(targetEnt.name, 'get.Prop')

        // Duplicate top-level sections disambiguated strictly by overloadIndex
        const secUri = toCanonicalFileUri('file:///ws/sections.m')
        const secSrc = '%% Setup\nx = 1;\n%% Setup\ny = 2;\n'
        h.seedClosed(secUri, secSrc)
        const dupParamsNoIdx: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: secUri,
                selector: { kind: 'namePath', segments: [{ name: 'Setup' }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }
        await assert.rejects(
            async () => await h.session.resolveReferencesV6(dupParamsNoIdx, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed && (err.data as { reason?: string })?.reason === 'target_ambiguous'
        )
        const dupParamsWithIdx: ReferencesV6Params = {
            target: {
                kind: 'name',
                uri: secUri,
                selector: { kind: 'namePath', segments: [{ name: 'Setup', overloadIndex: 1 }], matchMode: 'exact' }
            },
            includeDeclaration: false,
            includeImports: false
        }
        const secRes = await h.session.resolveReferencesV6(dupParamsWithIdx, h.documentManager)
        assert.strictEqual(secRes.status, 'complete')
        assert.ok(secRes.targetEntityId != null)
        const secEnt = secRes.entities.find(e => e.id === secRes.targetEntityId)!
        assert.strictEqual(secEnt.overloadIndex, 1)
        assert.strictEqual(secEnt.range.start.line, 2)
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
        assert.strictEqual(res.status, 'resolved')
        const decl = res.entities.find(e => e.id === res.declarationIds[0])!
        assert.strictEqual(decl.entityKind, 'binding')
        assert.strictEqual(decl.symbolKind, SymbolKind.Field)
        assert.strictEqual(decl.name, 'alpha')
    })

    describe('matlab/resolveImplementations (protocol v7)', () => {
        it('rejects target replacement Base.run -> Base.log on bound position (0 retries) and re-selects on named target (target_not_found)', async () => {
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

            const posParams: ImplementationsV7Params = {
                target: {
                    kind: 'position',
                    source: { uri: baseUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: baseV1Sha },
                    position: Position.create(2, 21)
                }
            }
            await assert.rejects(
                async () => await h.session.resolveImplementationsV7(posParams, h.documentManager, {
                    onAttempt: () => { posAttempts += 1 }
                }),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
            assert.strictEqual(posAttempts, 1, 'Bound input replacement must reject on attempt 1 with zero retries')

            // 2. Named target Base/run mutated in-flight to Base.log -> attempt 2 re-runs selector -> target_not_found
            h.seedOpen(baseUri, baseRunSrc, 3)
            let namedAttempts = 0
            let namedMutated = false
            h.setResolveHook(() => {
                if (!namedMutated) {
                    namedMutated = true
                    h.seedOpen(baseUri, baseLogSrc, 4)
                }
            })
            const namedParams: ImplementationsV7Params = {
                target: {
                    kind: 'name',
                    uri: baseUri,
                    selector: { kind: 'namePath', segments: [{ name: 'Base' }, { name: 'run' }], matchMode: 'exact' }
                }
            }
            await assert.rejects(
                async () => await h.session.resolveImplementationsV7(namedParams, h.documentManager, {
                    onAttempt: () => { namedAttempts += 1 }
                }),
                (err: unknown) =>
                    err instanceof ResponseError &&
                    err.code === LSPErrorCodes.RequestFailed &&
                    (err.data as { reason?: string })?.reason === 'target_not_found'
            )
            assert.strictEqual(namedAttempts, 2, 'Named target invalidation must retry once and re-run selector')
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
                    async () => await h.session.resolveImplementationsV7(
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
            const res = await h.session.resolveImplementationsV7(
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
            assert.strictEqual(res.status, 'complete')
            assert.strictEqual(res.implementationIds.length, 1)
            assert.strictEqual(h.openDocs.size, 0, 'Closed files must remain closed')

            // 2. Repeated dependency mutation on every attempt -> ContentModified after exactly 2 attempts
            let repeatedAttempts = 0
            h.setResolveHook(() => {
                h.bumpMutationEpoch()
            })
            await assert.rejects(
                async () => await h.session.resolveImplementationsV7(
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
            const realCatalogBuild = MatlabSymbolCatalog.build.bind(MatlabSymbolCatalog)
            sinon.stub(MatlabSymbolCatalog, 'build').callsFake(input => {
                if (!injectedSelectionRace) {
                    injectedSelectionRace = true
                    h.bumpMutationEpoch()
                    return realCatalogBuild({
                        ...input,
                        eligibleKeys: new Set<string>()
                    })
                }
                return realCatalogBuild(input)
            })
            const namedRes = await h.session.resolveImplementationsV7(
                {
                    target: {
                        kind: 'name',
                        uri: baseUri,
                        selector: { kind: 'namePath', segments: [{ name: 'Base' }, { name: 'run' }], matchMode: 'exact' }
                    }
                },
                h.documentManager,
                { onAttempt: () => { selAttempts += 1 } }
            )
            assert.strictEqual(selAttempts, 2)
            assert.strictEqual(namedRes.status, 'complete')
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

            // 1. Constructor -> complete with empty implementationIds and SymbolKind.Method target
            const ctorRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: clsUri, lifecycleState: 'closed', rawByteSha256: clsSha },
                    position: Position.create(11, 23)
                }
            }, h.documentManager)
            assert.strictEqual(ctorRes.status, 'complete')
            assert.deepStrictEqual(ctorRes.implementationIds, [])
            assert.strictEqual(ctorRes.target.kind, 'entity')
            const ctorEnt = ctorRes.entities.find(e => e.id === ctorRes.target.entityId)!
            assert.strictEqual(ctorEnt.entityKind, 'symbol')
            assert.strictEqual(ctorEnt.symbolKind, SymbolKind.Method)

            // 2. @Proto prototype -> preserves target declarationRole === 'prototype' and returns @Proto/doWork.m with 'implementation'
            const protoRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: protoUri, lifecycleState: 'closed', rawByteSha256: protoSha },
                    position: Position.create(2, 12)
                }
            }, h.documentManager)
            assert.strictEqual(protoRes.status, 'complete')
            assert.strictEqual(protoRes.target.kind, 'entity')
            const protoTargetEnt = protoRes.entities.find(e => e.id === protoRes.target.entityId)!
            assert.strictEqual(protoTargetEnt.entityKind, 'symbol')
            if (protoTargetEnt.entityKind === 'symbol') {
                assert.strictEqual(protoTargetEnt.declarationRole, 'prototype')
            }
            assert.strictEqual(protoRes.implementationIds.length, 1)
            const protoImplEnt = protoRes.entities.find(e => e.id === protoRes.implementationIds[0])!
            assert.strictEqual(protoImplEnt.uri, protoImplUri)
            assert.strictEqual(protoImplEnt.entityKind, 'symbol')
            if (protoImplEnt.entityKind === 'symbol') {
                assert.strictEqual(protoImplEnt.declarationRole, 'implementation')
            }

            // 3. Abstract property -> complete returning RichSub.AbsProp
            const absPropRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: clsUri, lifecycleState: 'closed', rawByteSha256: clsSha },
                    position: Position.create(2, 8)
                }
            }, h.documentManager)
            assert.strictEqual(absPropRes.status, 'complete')
            assert.strictEqual(absPropRes.implementationIds.length, 1)
            const implProp = absPropRes.entities.find(e => e.id === absPropRes.implementationIds[0])!
            assert.strictEqual(implProp.uri, subUri)
            assert.strictEqual(implProp.symbolKind, SymbolKind.Property)

            // 4. Concrete property, enum member, get. accessor, standalone function -> target-verified unsupported
            for (const [uri, sha, pos, expectedKind] of [
                [clsUri, clsSha, Position.create(5, 8), SymbolKind.Property],
                [clsUri, clsSha, Position.create(8, 8), SymbolKind.EnumMember],
                [clsUri, clsSha, Position.create(13, 21), SymbolKind.Method],
                [fnUri, fnSha, Position.create(0, 13), SymbolKind.Function]
            ] as const) {
                const unsup = await h.session.resolveImplementationsV7({
                    target: {
                        kind: 'position',
                        source: { uri, lifecycleState: 'closed', rawByteSha256: sha },
                        position: pos
                    }
                }, h.documentManager)
                assert.strictEqual(unsup.status, 'unsupported')
                assert.ok(unsup.target != null && unsup.target.kind === 'entity')
                const ent = unsup.entities.find(e => e.id === unsup.target?.entityId)!
                assert.strictEqual(ent.symbolKind, expectedKind)
            }

            // 5. Named script section -> target-verified unsupported with entityKind === 'section'
            const secUnsup = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'name',
                    uri: scriptUri,
                    selector: { kind: 'namePath', segments: [{ name: 'Intro' }], matchMode: 'exact' }
                }
            }, h.documentManager)
            assert.strictEqual(secUnsup.status, 'unsupported')
            assert.ok(secUnsup.target != null && secUnsup.target.kind === 'entity')
            const secEnt = secUnsup.entities.find(e => e.id === secUnsup.target?.entityId)!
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
            const extRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: subExtUri, lifecycleState: 'closed', rawByteSha256: subExtSha },
                    position: Position.create(0, 20)
                }
            }, h.documentManager)
            assert.strictEqual(extRes.status, 'complete')
            assert.strictEqual(extRes.target.kind, 'external')
            assert.strictEqual(extRes.target.externalTarget.qualifiedName, 'CustomTestBase')
            assert.strictEqual(extRes.implementationIds.length, 1)
            assert.strictEqual(extRes.entities.length, 1)
            assert.strictEqual(extRes.entities[0].uri, subExtUri)

            // 2. Direct external open file outside workspace -> target.kind === 'external', local ExtChild returned
            const directExtRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: extOpenUri, lifecycleState: 'open', openVersion: 1, textUtf8Sha256: extOpenSha },
                    position: Position.create(0, 9)
                }
            }, h.documentManager)
            assert.strictEqual(directExtRes.status, 'complete')
            assert.strictEqual(directExtRes.target.kind, 'external')
            assert.strictEqual(directExtRes.target.externalTarget.qualifiedName, 'CustomExtBase')
            assert.strictEqual(directExtRes.implementationIds.length, 1)
            assert.strictEqual(directExtRes.entities.length, 1)
            assert.strictEqual(directExtRes.entities[0].uri, extChildUri)

            // 3. Unresolved external superclass FlakyExt -> partial, target.kind === 'external', preserves FlakySub URI & name
            const subFlakySha = h.seedClosed(subFlakyUri, subFlakySrc)
            const flakyRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: subFlakyUri, lifecycleState: 'closed', rawByteSha256: subFlakySha },
                    position: Position.create(0, 22)
                }
            }, h.documentManager)
            assert.strictEqual(flakyRes.status, 'partial')
            assert.strictEqual(flakyRes.target.kind, 'external')
            assert.strictEqual(flakyRes.target.externalTarget.qualifiedName, 'FlakyExt')
            assert.strictEqual(flakyRes.unresolvedSuperclasses.length, 1)
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].subclassUri, subFlakyUri)
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].subclassName, 'FlakySub')
            assert.strictEqual(flakyRes.unresolvedSuperclasses[0].superclassName, 'FlakyExt')

            // 4. Ignored workspace base inside file:///ws -> MUST keep local target.kind === 'entity' (never reclassified external)
            const ignoredSubSha = h.seedClosed(ignoredSubUri, ignoredSubSrc)
            const ignoredRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: ignoredSubUri, lifecycleState: 'closed', rawByteSha256: ignoredSubSha },
                    position: Position.create(0, 24)
                }
            }, h.documentManager)
            assert.strictEqual(ignoredRes.status, 'unsupported')
            assert.ok(ignoredRes.target != null && ignoredRes.target.kind === 'entity')
            const ignoredEnt = ignoredRes.entities.find(e => e.id === ignoredRes.target?.entityId)!
            assert.strictEqual(ignoredEnt.uri, ignoredBaseUri)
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

            const skippedRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: skippedSubUri, lifecycleState: 'closed', rawByteSha256: skippedSubSha },
                    position: Position.create(0, 24)
                }
            }, h.documentManager)
            assert.strictEqual(skippedRes.status, 'unsupported')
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
            const outsideRes = await h2.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: outsideSubUri, lifecycleState: 'closed', rawByteSha256: outsideSubSha },
                    position: Position.create(0, 24)
                }
            }, h2.documentManager)
            assert.strictEqual(outsideRes.status, 'complete')
            assert.strictEqual(outsideRes.target.kind, 'external')
            assert.strictEqual(outsideRes.target.externalTarget.qualifiedName, 'OutsideUnindexedBase')
            assert.strictEqual(outsideRes.target.externalTarget.uri, outsideUnindexedUri)
            assert.strictEqual(outsideRes.implementationIds.length, 1)
        })

        it('omits unmatched implementation sites as partial without creating variable bindings, and returns targetless unsupported when indexWorkspace is false', async () => {
            const h = createHarness(true)
            const baseUri = toCanonicalFileUri('file:///ws/Base.m')
            const badSubUri = toCanonicalFileUri('file:///ws/BadSub.m')
            const baseSrc = 'classdef Base\n    methods\n        function y = run(obj)\n            y = 1;\n        end\n    end\nend\n'
            const badSubSrc = 'classdef BadSub < Base\n    methods\n        function y = run(obj)\n            y = 2;\n        end\n        function y = dup(obj)\n            y = 3;\n        end\n    end\nend\n'
            const baseSha = h.seedClosed(baseUri, baseSrc)
            const badSubInfo = buildNavigationCodeInfo(badSubSrc)
            // Force two distinct physical methods in BadSub to share the exact same declaration range (ambiguous match -> omit + partial)
            const badMethods = badSubInfo.globalScope.classScope!.nestedScopes
            badMethods[1].declarationNameId.range = [...badMethods[0].declarationNameId.range]
            h.seedClosed(badSubUri, badSubSrc, { codeInfo: badSubInfo })
            h.pathMap.set('Base', baseUri)

            const partialRes = await h.session.resolveImplementationsV7({
                target: {
                    kind: 'position',
                    source: { uri: baseUri, lifecycleState: 'closed', rawByteSha256: baseSha },
                    position: Position.create(2, 21)
                }
            }, h.documentManager)
            assert.strictEqual(partialRes.status, 'partial')
            assert.deepStrictEqual(partialRes.implementationIds, [])
            assert.ok(partialRes.entities.every(e => e.entityKind === 'symbol'))

            sinon.restore()
            const disabled = createHarness(false)
            let disabledAttempts = 0
            const disabledRes = await disabled.session.resolveImplementationsV7(
                {
                    target: {
                        kind: 'name',
                        uri: baseUri,
                        selector: { kind: 'namePath', segments: [{ name: 'Base' }], matchMode: 'exact' }
                    }
                },
                disabled.documentManager,
                { onAttempt: () => { disabledAttempts += 1 } }
            )
            assert.strictEqual(disabledAttempts, 0)
            assert.strictEqual(disabledRes.status, 'unsupported')
            assert.strictEqual('target' in disabledRes, false)
            assert.deepStrictEqual(disabledRes.entities, [])
            assert.deepStrictEqual(disabledRes.sources, [])
        })
    })
})
