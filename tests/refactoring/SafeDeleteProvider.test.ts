// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    CancellationToken,
    CancellationTokenSource,
    DeleteFile,
    ErrorCodes,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocumentEdit,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { assertPlanned, assertRefused } from '../helpers/mutationTestSupport'
import { PackagedCodeFixture } from '../helpers/packagedCodeSupport'
import MutationPlanningSession, { PublishedMutation, SafeDeleteRefusal } from '../../src/refactoring/MutationPlanningSession'
import { buildCommittedSource } from '../../src/indexing/CommittedSource'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { computeRawByteSha256 } from '../../src/indexing/Indexer'
import WorkspaceIgnoreMatcher from '../../src/utils/WorkspaceIgnoreMatcher'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import WorkspaceIndexer from '../../src/indexing/WorkspaceIndexer'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import ConfigurationManager from '../../src/lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import { ExternalClassMetadataProvider } from '../../src/indexing/ClassHierarchyIndex'
import MutationPlanManager, { computeWorkspaceEditDigest } from '../../src/refactoring/MutationPlanManager'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../src/refactoring/MatlabRenameEnvironmentService'
import SafeDeleteProvider from '../../src/providers/refactoring/SafeDeleteProvider'
import { captureWorkspaceAnalysisSnapshot } from '../../src/indexing/WorkspaceAnalysisSnapshot'
import {
    canonicalFileKey,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../src/utils/CanonicalUriUtils'
import ClientConnection from '../../src/ClientConnection'
import getMockConnection from '../mocks/Connection.mock'

type RawRange = [number, number, number, number]

function makeRef (line: number, startChar: number, expr: string): any {
    const parts = expr.split('.')
    const components: any[] = []
    let cur = startChar
    for (const part of parts) {
        components.push({
            name: part,
            range: [line, cur, line, cur + part.length]
        })
        cur += part.length + 1
    }
    return {
        name: expr,
        range: [line, startChar, line, startChar + expr.length],
        components
    }
}

function makeFn (
    name: string,
    declRange: RawRange,
    bodyRange: RawRange,
    opts: {
        isPublic?: boolean
        isConstructor?: boolean
        isStaticMethod?: boolean
        isPrototype?: boolean
        inputArgs?: string[]
        outputArgs?: string[]
        variableDefinitions?: any[]
        variableReferences?: any[]
        functionOrUnboundReferences?: any[]
        nestedScopes?: any[]
    } = {}
): any {
    return {
        declarationNameId: { name, range: declRange },
        range: bodyRange,
        isPublic: opts.isPublic ?? true,
        isConstructor: opts.isConstructor ?? false,
        isStaticMethod: opts.isStaticMethod ?? false,
        isPrototype: opts.isPrototype ?? false,
        inputArgs: opts.inputArgs ?? [],
        outputArgs: opts.outputArgs ?? [],
        variableDefinitions: opts.variableDefinitions ?? [],
        variableReferences: opts.variableReferences ?? [],
        functionOrUnboundReferences: opts.functionOrUnboundReferences ?? [],
        argumentsBlocks: [],
        globals: [],
        nestedScopes: opts.nestedScopes ?? []
    }
}

function makeCodeInfo (partial: Partial<CodeInfo>): CodeInfo {
    return {
        package: partial.package ?? '',
        sections: partial.sections ?? [],
        classReferences: partial.classReferences ?? [],
        conditionalBlocks: partial.conditionalBlocks ?? [],
        hasClassInfo: partial.hasClassInfo ?? false,
        classDefFolder: partial.classDefFolder,
        globalScope: partial.globalScope ?? {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: []
        }
    }
}

interface DiskTestHarness {
    readonly rootDir: string
    readonly rootUri: string
    readonly fileInfoIndex: FileInfoIndex
    readonly eligibleFileKeys: Set<string>
    readonly documentManager: TextDocuments<TextDocument>
    readonly openDocs: Map<string, TextDocument>
    readonly resolveMap: Map<string, PathResolutionResult>
    readonly externalMetaMap: Map<string, any>
    readonly mutationPlanManager: MutationPlanManager
    readonly packagedCode: PackagedCodeFixture
    readonly planSafeDelete: (uri: string, selection: string | [number, number], cancellationToken?: CancellationToken) => Promise<PublishedMutation | SafeDeleteRefusal>
    readonly envInfo: { value: RenameEnvironmentInfo | null }
    readonly pathSynchronizer: PathSynchronizer
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathResolver: { resolvePath: (name: string) => Promise<PathResolutionResult> }
    readonly session: MutationPlanningSession
    readonly addDiskFile: (relPath: string, rawContent: string, codeInfo: CodeInfo) => Promise<string>
    readonly openDoc: (uri: string, overrideText?: string, version?: number) => Promise<TextDocument>
    readonly closeDoc: (uri: string) => Promise<void>
    readonly setWsState: (state: 'complete' | 'partial' | 'failed', extras?: { failedFiles?: string[], skippedFiles?: string[] }) => void
    readonly cleanup: () => Promise<void>
}

async function createDiskHarness (): Promise<DiskTestHarness> {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-safedelete-'))
    const rootUri = toCanonicalFileUri(rootDir)
    const fileInfoIndex = new FileInfoIndex()
    const openDocs = new Map<string, TextDocument>()
    const eligibleKeys = new Set<string>()
    const diskCodeInfoByKey = new Map<string, CodeInfo>()
    const resolveMap = new Map<string, PathResolutionResult>()
    const externalMetaMap = new Map<string, any>()

    let wsEpoch = 1
    let mutEpoch = 1
    let pathEpoch = 1
    let resolverCacheEpoch = 1
    let wsStatus: 'complete' | 'partial' | 'failed' = 'complete'
    let failedFiles: string[] = []
    let skippedFiles: string[] = []

    const documentManager = {
        get: (u: string) => openDocs.get(canonicalFileKey(u)),
        all: () => Array.from(openDocs.values())
    } as unknown as TextDocuments<TextDocument>

    const realIndexer = new Indexer({} as any, { isReady: () => true } as any, fileInfoIndex)
    const indexer = {
        discoverMFiles: async (roots: string[], matcher: any, opts?: any) => await realIndexer.discoverMFiles(roots, matcher, opts),
        indexDocument: async () => undefined,
        indexFileFromDisk: async (uri: string) => {
            const key = canonicalFileKey(uri)
            const fsPath = tryGetNormalizedFsPath(uri)
            if (fsPath == null) {
                return { status: 'error', errorInfo: 'Invalid URI.' }
            }
            try {
                const buf = await fs.readFile(fsPath)
                const rawHash = computeRawByteSha256(buf)
                const normText = normalizeMatlabSourceText(buf.toString('utf8'))
                const ci = diskCodeInfoByKey.get(key)
                if (ci != null) {
                    const tok = fileInfoIndex.beginDiskIndex(uri)
                    if (tok != null) {
                        fileInfoIndex.commitCodeInfo(uri, ci, tok, normText, rawHash)
                    }
                    return { status: 'ok' }
                }
                return { status: 'error', errorInfo: 'No mock CodeInfo registered.' }
            } catch {
                fileInfoIndex.deleteFile(uri)
                eligibleKeys.delete(key)
                return { status: 'deleted' }
            }
        }
    } as unknown as Indexer

    const documentIndexer = {
        ensureDocumentIndexIsUpdated: async () => true,
        ensureAllOpenDocumentsIndexed: async () => true,
        awaitCloseReindexForUris: async () => undefined
    } as unknown as DocumentIndexer

    const workspaceIndexer = {
        getState: () => ({
            state: wsStatus,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch,
            eligibleFileKeys: new Set(eligibleKeys),
            failedFiles: [...failedFiles],
            skippedFiles: [...skippedFiles]
        }),
        getStatus: () => ({
            state: wsStatus,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch
        }),
        getDiagnosticState: () => ({
            state: wsStatus,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch,
            failedFiles: [...failedFiles],
            skippedFiles: [...skippedFiles]
        }),
        getMutationEpoch: () => mutEpoch,
        getWorkspaceFolderUris: () => [rootUri],
        ensureWorkspaceIndexed: async () => ({
            state: wsStatus,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch,
            eligibleFileKeys: new Set(eligibleKeys),
            failedFiles: [...failedFiles],
            skippedFiles: [...skippedFiles]
        }),
        ensureClassFolderReady: async () => undefined,
        getClassFolderErrorState: () => ({ status: 'ok' as const }),
        isUriEligibleForWorkspace: () => true,
        awaitPendingMutations: async () => undefined,
        syncChangedUrisFromDisk: async (changedUris: readonly string[]) => {
            for (const uri of changedUris) {
                const key = canonicalFileKey(uri)
                const fsPath = tryGetNormalizedFsPath(uri)
                if (fsPath == null) {
                    continue
                }
                try {
                    const st = await fs.stat(fsPath)
                    if (st.isFile()) {
                        const buf = await fs.readFile(fsPath)
                        const ci = diskCodeInfoByKey.get(key)
                        if (ci != null) {
                            const tok = fileInfoIndex.invalidateForDiskMutation(uri)
                            if (tok != null) {
                                fileInfoIndex.commitCodeInfo(uri, ci, tok, normalizeMatlabSourceText(buf.toString('utf8')), computeRawByteSha256(buf))
                            }
                        }
                    }
                } catch {
                    fileInfoIndex.deleteFile(uri)
                    eligibleKeys.delete(key)
                }
            }
            wsEpoch += 1
            mutEpoch += 1
        }
    } as unknown as WorkspaceIndexer

    const pathSynchronizer = {
        getPathEpoch: () => pathEpoch,
        ensurePathReady: async () => pathEpoch,
        getOrderedActivePaths: async () => [rootDir],
        runRehash: async () => {
            pathEpoch += 1
            return pathEpoch
        }
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => resolverCacheEpoch,
        invalidateCache: () => { resolverCacheEpoch += 1 },
        resolveNameToPathWithStatus: async (name: string) => {
            return resolveMap.get(name) ?? { status: 'not_found' as const }
        },
        resolvePath: async (name: string) => {
            const hit = resolveMap.get(name)
            if (hit != null) {
                return hit
            }
            if (externalMetaMap.has(name)) {
                return {
                    status: 'resolved' as const,
                    uri: `file:///matlab_toolbox/${name.replace(/\./g, '/')}.m`,
                    canonicalKey: `file:///matlab_toolbox/${name.replace(/\./g, '/')}.m`,
                    fsPath: `/matlab_toolbox/${name.replace(/\./g, '/')}.m`
                }
            }
            return { status: 'not_found' as const }
        }
    } as unknown as PathResolver

    const externalMetadataProvider: ExternalClassMetadataProvider & { invalidateCache: () => void } = {
        getMetadata: async (className: string) => {
            const meta = externalMetaMap.get(className)
            if (meta != null) {
                return { status: 'ok' as const, metadata: meta }
            }
            return { status: 'not_found' as const, className }
        },
        invalidateCache: () => undefined
    }

    const matlabLifecycleManager = {
        isMatlabConnected: () => true
    } as unknown as MatlabLifecycleManager

    const envInfo: { value: RenameEnvironmentInfo | null } = {
        value: {
            namelengthmax: 63,
            keywords: new Set(['if', 'else', 'end', 'function', 'classdef']),
            matlabRelease: 'R2026b',
            isR2019bOrLater: true,
            isR2026aOrLater: true
        }
    }
    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => envInfo.value,
        probeSymbolCollisions: async () => []
    }

    const packagedCode = new PackagedCodeFixture(rootDir)
    const mutationPlanManager = new MutationPlanManager({
        fileInfoIndex,
        documentManager,
        documentIndexer,
        workspaceIndexer,
        indexer,
        pathSynchronizer,
        pathResolver,
        externalMetadataProvider,
        renameEnvProvider
    })

    const safeDeleteProvider = new SafeDeleteProvider({ fileInfoIndex, workspaceIndexer })

    const addDiskFile = async (relPath: string, rawContent: string, codeInfo: CodeInfo): Promise<string> => {
        const absPath = path.join(rootDir, relPath)
        await fs.mkdir(path.dirname(absPath), { recursive: true })
        await fs.writeFile(absPath, rawContent, 'utf8')
        const uri = toCanonicalFileUri(absPath)
        const key = canonicalFileKey(uri)
        const buf = await fs.readFile(absPath)
        const rawSha = computeRawByteSha256(buf)
        diskCodeInfoByKey.set(key, codeInfo)
        const tok = fileInfoIndex.beginDiskIndex(uri)
        if (tok != null) {
            fileInfoIndex.commitCodeInfo(uri, codeInfo, tok, normalizeMatlabSourceText(rawContent), rawSha)
        }
        eligibleKeys.add(key)
        return uri
    }

    const openDoc = async (uri: string, overrideText?: string, version: number = 1): Promise<TextDocument> => {
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        const absPath = tryGetNormalizedFsPath(canonical) as string
        const text = overrideText ?? (await fs.readFile(absPath, 'utf8')).replace(/\r\n/g, '\n')
        const doc = TextDocument.create(canonical, 'matlab', version, text)
        openDocs.set(key, doc)
        const tok = fileInfoIndex.markDocumentOpen(canonical, version)
        const ci = diskCodeInfoByKey.get(key)
        if (ci != null) {
            fileInfoIndex.commitCodeInfo(
                canonical,
                ci,
                tok,
                normalizeMatlabSourceText(text),
                computeRawByteSha256(Buffer.from(text, 'utf8'))
            )
        }
        return doc
    }

    const closeDoc = async (uri: string): Promise<void> => {
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        openDocs.delete(key)
        const closedTok = fileInfoIndex.markDocumentClosed(canonical)
        resolverCacheEpoch += 1
        wsEpoch += 1
        mutEpoch += 1
        const absPath = tryGetNormalizedFsPath(canonical) as string
        const buf = await fs.readFile(absPath)
        const ci = diskCodeInfoByKey.get(key)
        if (ci != null) {
            fileInfoIndex.commitCodeInfo(
                canonical,
                ci,
                closedTok,
                normalizeMatlabSourceText(buf.toString('utf8')),
                computeRawByteSha256(buf)
            )
        }
    }

    const session = new MutationPlanningSession(
        {
            matlabLifecycleManager, fileInfoIndex, indexer, documentIndexer, pathResolver,
            workspaceIndexer, pathSynchronizer, externalMetadataProvider, renameEnvProvider,
            packagedCode: packagedCode.reader
        },
        { planRename: async () => assert.fail('Expected safe delete') },
        safeDeleteProvider,
        mutationPlanManager
    )

    const planSafeDelete = async (
        uri: string,
        selection: string | [number, number],
        cancellationToken?: CancellationToken
    ): Promise<PublishedMutation | SafeDeleteRefusal> => {
        const source = buildCommittedSource(fileInfoIndex.getEntry(uri), canonicalFileKey(uri))
        assert.ok(source != null)
        const target = typeof selection === 'string'
            ? {
                kind: 'name',
                source,
                selector: {
                    kind: 'namePath',
                    matchMode: 'suffix',
                    segments: selection.split('/').map(name => ({ name }))
                }
            }
            : { kind: 'position', source, position: Position.create(...selection) }
        const result = await session.plan({ operation: 'safeDelete', target }, documentManager, { cancellationToken })
        assert.ok(result.outcome === 'planned' || ('blockingSites' in result && !('collisions' in result)))
        return result
    }

    return {
        rootDir,
        rootUri,
        fileInfoIndex,
        eligibleFileKeys: eligibleKeys,
        documentManager,
        openDocs,
        resolveMap,
        externalMetaMap,
        mutationPlanManager,
        packagedCode,
        planSafeDelete,
        envInfo,
        pathSynchronizer,
        workspaceIndexer,
        pathResolver,
        session,
        addDiskFile,
        openDoc,
        closeDoc,
        setWsState: (state, extras) => {
            wsStatus = state
            failedFiles = extras?.failedFiles ?? []
            skippedFiles = extras?.skippedFiles ?? []
        },
        cleanup: async () => {
            await fs.rm(rootDir, { recursive: true, force: true })
        }
    }
}

async function addLocalFunction (h: DiskTestHarness): Promise<string> {
    const source = 'function main()\r\nend\r\n\r\nfunction helper()\r\nend\r\n'
    return await h.addDiskFile('main.m', source, makeCodeInfo({
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: [
                makeFn('main', [0, 9, 0, 13], [0, 0, 1, 3]),
                makeFn('helper', [3, 9, 3, 15], [3, 0, 4, 3], { isPublic: false })
            ]
        }
    }))
}

describe('Wave 5 SafeDeleteProvider, MatlabContractGuards, & MutationPlanManager', () => {
    beforeEach(() => {
        ClientConnection._setConnection(getMockConnection())
        ClientCapabilitiesManager.initialize({
            workspace: {
                workspaceEdit: {
                    documentChanges: true,
                    resourceOperations: ['delete']
                }
            }
        })
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            installPath: '',
            matlabConnectionTiming: 'onStart',
            indexWorkspace: true,
            telemetry: false,
            signIn: false,
            maxFileSizeForAnalysis: 0,
            ignoredPaths: [],
            ignoredPathsBaseUri: ''
        } as any)
    })

    afterEach(() => {
        sinon.restore()
        ClientConnection._clearConnection()
    })

    /** A live script which calls `name`, assigns the variable `helper` and has no other references. */
    function liveScriptCalling (name: string): { code: string, codeInfo: CodeInfo } {
        return {
            code: `helper = 1;\nresult = ${name}(helper);\n`,
            codeInfo: makeCodeInfo({
                globalScope: {
                    variableDefinitions: [makeRef(0, 0, 'helper'), makeRef(1, 0, 'result')],
                    variableReferences: [makeRef(1, 10 + name.length, 'helper')],
                    functionOrUnboundReferences: [makeRef(1, 9, name)],
                    globals: [],
                    functionScopes: []
                }
            })
        }
    }

    it('counts an independent property read but excludes reads in the getter removed with it', async () => {
        const h = await createDiskHarness()
        try {
            const src = [
                'classdef Reading',
                '    properties (Access = private)',
                '        Val',
                '    end',
                '    methods',
                '        function v = get.Val(obj)',
                '            v = obj.Val;',
                '        end',
                '        function v = read(obj)',
                '            v = obj.Val;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const method = (name: string, line: number): CodeInfo['globalScope']['functionScopes'][number] => makeFn(
                name, [line, 21, line, 21 + name.length], [line, 8, line + 2, 11], {
                    inputArgs: ['obj'],
                    outputArgs: ['v'],
                    variableDefinitions: [makeRef(line, 17, 'v'), makeRef(line, 22 + name.length, 'obj')],
                    variableReferences: [makeRef(line + 1, 12, 'v'), makeRef(line + 1, 16, 'obj.Val')]
                })
            const raw = makeCodeInfo({ hasClassInfo: true })
            raw.globalScope.classScope = {
                declarationNameId: { name: 'Reading', range: [0, 9, 0, 16] },
                range: [0, 0, 12, 3],
                isPublic: true,
                baseClasses: [],
                propertiesBlocks: [{ name: 'properties (Access = private)', range: [1, 4, 3, 7] }],
                methodsBlocks: [{ name: 'methods', range: [4, 4, 11, 7] }],
                enumerationsBlocks: [],
                eventsBlocks: [],
                properties: [{ name: 'Val', range: [2, 8, 2, 11], isPublic: false }],
                enumerations: [],
                nestedScopes: [method('get.Val', 5), method('read', 8)]
            }
            const uri = await h.addDiskFile('Reading.m', src, raw)
            h.resolveMap.set('Reading', {
                status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: path.join(h.rootDir, 'Reading.m')
            })
            const result = await h.planSafeDelete(uri, 'Val')
            assertRefused(result, 'rejected')
            assert.deepStrictEqual(result.blockingSites, [
                { uri, range: Range.create(9, 20, 9, 23), role: 'identifier' }
            ])
        } finally {
            await h.cleanup()
        }
    })

    it('refuses to plan a deletion on a blank line between functions', async () => {
        const h = await createDiskHarness()
        try {
            const uri = await addLocalFunction(h)
            const result = await h.planSafeDelete(uri, [2, 0])
            assertRefused(result, 'unsupported')
        } finally {
            await h.cleanup()
        }
    })

    it('reports mixed identifier and string-dispatch blockers with roles and expressions', async () => {
        const h = await createDiskHarness()
        try {
            const fooUri = await h.addDiskFile('foo.m', 'function foo()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }))
            const callerSrc = 'function caller()\n    foo(); feval(\'foo\');\nend\n'
            const callerUri = await h.addDiskFile('caller.m', callerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'foo'), makeRef(1, 11, 'feval')]
                    })]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: path.join(h.rootDir, 'foo.m') })

            const result = await h.planSafeDelete(fooUri, [0, 10])
            assertRefused(result, 'rejected')
            assert.strictEqual(result.reasonCode, 'blocking_references')
            assert.deepStrictEqual(result.blockingSites, [
                { uri: callerUri, range: Range.create(1, 4, 1, 7), role: 'identifier' },
                { uri: callerUri, range: Range.create(1, 18, 1, 21), role: 'string_dispatch', expression: "feval('foo')" }
            ])
        } finally {
            await h.cleanup()
        }
    })

    it('refuses to delete a function which only a live script uses', async () => {
        const h = await createDiskHarness()
        try {
            const fooUri = await h.addDiskFile('foo.m', 'function foo()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: path.join(h.rootDir, 'foo.m') })
            const liveUri = await h.packagedCode.add('analysis.mlx', liveScriptCalling('foo'))

            const result = await h.planSafeDelete(fooUri, 'foo')
            assertRefused(result, 'rejected')
            assert.strictEqual(result.reasonCode, 'blocking_references')
            assert.strictEqual(result.scan, 'complete')
            assert.deepStrictEqual(result.blockingSites, [
                { uri: liveUri, range: Range.create(1, 9, 1, 12), role: 'identifier' }
            ])
        } finally {
            await h.cleanup()
        }
    })

    it('deletes a function whose name a live script uses only for a variable', async () => {
        const h = await createDiskHarness()
        try {
            const helperUri = await h.addDiskFile('helper.m', 'function helper()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('helper', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('helper', { status: 'resolved', uri: helperUri, canonicalKey: canonicalFileKey(helperUri), fsPath: path.join(h.rootDir, 'helper.m') })
            await h.packagedCode.add('analysis.mlx', liveScriptCalling('disp'))

            assertPlanned(await h.planSafeDelete(helperUri, 'helper'))
        } finally {
            await h.cleanup()
        }
    })

    it('refuses to delete a function while an app cannot be read', async () => {
        const h = await createDiskHarness()
        try {
            const fooUri = await h.addDiskFile('foo.m', 'function foo()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: path.join(h.rootDir, 'foo.m') })
            const appUri = await h.packagedCode.add('viewer.mlapp')

            const result = await h.planSafeDelete(fooUri, 'foo')
            assertRefused(result, 'partial')
            assert.strictEqual(result.reasonCode, 'references_incomplete')
            assert.deepStrictEqual(result.failedFiles, [appUri])
        } finally {
            await h.cleanup()
        }
    })

    it('retains only final-attempt blocking sites when a mid-attempt mutation retries safe delete', async () => {
        const h = await createDiskHarness()
        try {
            const fooUri = await h.addDiskFile('foo.m', 'function foo()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }))
            const staleCallerUri = await h.addDiskFile('staleCaller.m', 'function staleCaller()\n    foo();\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('staleCaller', [0, 9, 0, 20], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'foo')]
                    })]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: path.join(h.rootDir, 'foo.m') })

            let mutated = false
            const liveCallerSrc = 'function liveCaller()\n    foo();\nend\n'
            const origResolve = h.pathResolver.resolvePath.bind(h.pathResolver)
            h.pathResolver.resolvePath = async (name: string) => {
                if (!mutated && name === 'foo') {
                    mutated = true
                    await fs.rm(path.join(h.rootDir, 'staleCaller.m'))
                    await h.addDiskFile('liveCaller.m', liveCallerSrc, makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('liveCaller', [0, 9, 0, 19], [0, 0, 2, 3], {
                                functionOrUnboundReferences: [makeRef(1, 4, 'foo')]
                            })]
                        }
                    }))
                    await h.workspaceIndexer.syncChangedUrisFromDisk([staleCallerUri])
                }
                return await origResolve(name)
            }

            let attempts = 0
            const source = buildCommittedSource(h.fileInfoIndex.getEntry(fooUri), canonicalFileKey(fooUri))
            assert.ok(source != null)
            const result = await h.session.plan({
                operation: 'safeDelete',
                target: { kind: 'position', source, position: Position.create(0, 10) }
            }, h.documentManager, { onAttempt: () => { attempts++ } })
            assert.strictEqual(attempts, 2, 'Mid-attempt mutation must trigger a second planning attempt')
            assert.strictEqual('collisions' in result, false)
            assertRefused(result, 'rejected')
            assert.strictEqual(result.reasonCode, 'blocking_references')
            assert.strictEqual(result.scan, 'complete')
            const liveCallerUri = toCanonicalFileUri(path.join(h.rootDir, 'liveCaller.m'))
            assert.deepStrictEqual(result.blockingSites, [
                { uri: liveCallerUri, range: Range.create(1, 4, 1, 7), role: 'identifier' }
            ])
        } finally {
            await h.cleanup()
        }
    })

    it('rejects repeated workspace changes between discovery and reference analysis', async () => {
        const h = await createDiskHarness()
        try {
            const uri = await addLocalFunction(h)
            sinon.stub(h.workspaceIndexer, 'ensureWorkspaceIndexed').callsFake(async () => {
                const discovered = h.workspaceIndexer.getState()
                await h.workspaceIndexer.syncChangedUrisFromDisk([])
                return discovered
            })
            await assert.rejects(
                async () => await h.planSafeDelete(uri, 'helper'),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
        } finally {
            await h.cleanup()
        }
    })

    for (const stage of ['workspace indexing', 'plan preparation']) {
        it('preserves published plans when cancelled during ' + stage, async function () {
            this.timeout(15_000)
            const h = await createDiskHarness()
            try {
                const uri = await addLocalFunction(h)
                const manager = h.mutationPlanManager
                const tokens: Array<{ planId: string, editDigest: string }> = []
                const publishNext = async (): Promise<void> => {
                    const result = await h.planSafeDelete(uri, 'helper')
                    assertPlanned(result)
                    const { planId, editDigest } = result.planToken
                    tokens.push({ planId, editDigest })
                }
                const checkActive = async (): Promise<void> => {
                    for (const token of tokens) {
                        const seal = await manager.validatePlanFreshness(token)
                        assert.strictEqual(seal.outcome, 'fresh')
                    }
                }

                for (const count of [63, 64]) {
                    while (tokens.length < count) await publishNext()
                    await checkActive()

                    const cancellation = new CancellationTokenSource()
                    const index = h.workspaceIndexer.ensureWorkspaceIndexed.bind(h.workspaceIndexer)
                    const prepare = manager.preparePlan.bind(manager)
                    const stub = stage === 'workspace indexing'
                        ? sinon.stub(h.workspaceIndexer, 'ensureWorkspaceIndexed').callsFake(async timeout => {
                            const pending = index(timeout)
                            cancellation.cancel()
                            return await pending
                        })
                        : sinon.stub(manager, 'preparePlan').callsFake(async input => {
                            const pending = prepare(input)
                            cancellation.cancel()
                            return await pending
                        })
                    try {
                        await assert.rejects(
                            h.planSafeDelete(uri, 'helper', cancellation.token),
                            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestCancelled
                        )
                    } finally {
                        stub.restore()
                        cancellation.dispose()
                    }
                    await checkActive()
                }

                // A successful 65th publication evicts exactly the oldest token.
                await publishNext()
                const oldest = tokens.shift()
                assert.ok(oldest != null)
                assert.strictEqual((await manager.validatePlanFreshness(oldest)).outcome, 'stale')
                await checkActive()
            } finally {
                await h.cleanup()
            }
        })
    }

    for (const reason of ['revoked', 'expired']) {
        it('does not seal a plan ' + reason + ' during validation', async () => {
            const h = await createDiskHarness()
            try {
                const uri = await addLocalFunction(h)
                const plan = await h.planSafeDelete(uri, 'helper')
                assertPlanned(plan)
                const { planToken } = plan
                const pending = h.mutationPlanManager.validatePlanFreshness({
                    planId: planToken.planId,
                    editDigest: planToken.editDigest
                })
                if (reason === 'revoked') {
                    h.mutationPlanManager.clearAllPlans()
                } else {
                    const future = Date.now() + 6 * 60_000
                    sinon.stub(Date, 'now').returns(future)
                }
                const result = await pending
                assert.deepStrictEqual(result, { outcome: 'stale', reasonCode: 'plan_inactive', affectedUris: [] })
            } finally {
                await h.cleanup()
            }
        })
    }

    for (const reasonCode of ['path_changed', 'workspace_changed'] as const) {
        it('reports ' + reasonCode + ' without inventing an affected file', async () => {
            const h = await createDiskHarness()
            try {
                const uri = await addLocalFunction(h)
                const plan = await h.planSafeDelete(uri, 'helper')
                assertPlanned(plan)
                const { planId, editDigest } = plan.planToken
                if (reasonCode === 'path_changed') {
                    await h.pathSynchronizer.runRehash()
                } else {
                    const epoch = h.workspaceIndexer.getMutationEpoch()
                    sinon.stub(h.workspaceIndexer, 'getMutationEpoch').returns(epoch + 1)
                }
                const result = await h.mutationPlanManager.validatePlanFreshness({ planId, editDigest })
                assert.deepStrictEqual(result, { outcome: 'stale', reasonCode, affectedUris: [] })
            } finally {
                await h.cleanup()
            }
        })
    }

    it('plans a closed local function deletion against its exact on-disk bytes', async () => {
        const h = await createDiskHarness()
        try {
            const uri = await addLocalFunction(h)
            const result = await h.planSafeDelete(uri, 'helper')
            assertPlanned(result)
            const [edit] = result.workspaceEdit.documentChanges as TextDocumentEdit[]
            assert.deepStrictEqual(edit.textDocument, { uri, version: null })
            assert.strictEqual(edit.edits[0].range.start.line, 3)
            assert.strictEqual(edit.edits[0].newText, '')
            assert.strictEqual(result.planToken.resources.files[uri], computeRawByteSha256(await fs.readFile(path.join(h.rootDir, 'main.m'))))
            assert.deepStrictEqual(result.planToken.resources.directories, [])
            const seal = await h.mutationPlanManager.validatePlanFreshness({
                planId: result.planToken.planId,
                editDigest: result.planToken.editDigest
            })
            assert.strictEqual(seal.outcome, 'fresh')
        } finally {
            await h.cleanup()
        }
    })

    it('keeps variable deletion unsupported and reports both direct and dynamic reads', async () => {
        const h = await createDiskHarness()
        try {
            const raw = makeCodeInfo({})
            raw.globalScope.functionScopes.push(makeFn('example', [0, 9, 0, 16], [0, 0, 4, 3], {
                variableDefinitions: [makeRef(1, 4, 'value')],
                variableReferences: [makeRef(1, 4, 'value'), makeRef(2, 9, 'value')],
                functionOrUnboundReferences: [makeRef(2, 4, 'disp'), makeRef(3, 4, 'eval')]
            }))
            const uri = await h.addDiskFile(
                'example.m',
                'function example()\n    value = 1;\n    disp(value);\n    eval(\'disp(value)\');\nend\n',
                raw
            )
            const result = await h.planSafeDelete(uri, [1, 4])
            assertRefused(result, 'unsupported')
            assert.strictEqual(result.reasonCode, 'variable_delete')
            assert.strictEqual(result.scan, 'partial')
            assert.deepStrictEqual(result.unresolvedCandidates.map(candidate => candidate.causeCode), ['dynamic_dispatch'])
            assert.deepStrictEqual(result.unresolvedCandidates, [{
                uri,
                range: Range.create(3, 4, 3, 4 + "eval('disp(value)')".length),
                expression: "eval('disp(value)')",
                causeCode: 'dynamic_dispatch'
            }])
            for (const candidate of result.unresolvedCandidates) {
                assert.deepStrictEqual(Object.keys(candidate).sort(), ['causeCode', 'expression', 'range', 'uri'])
                assert.strictEqual('reason' in candidate, false)
            }
            assert.deepStrictEqual(result.blockingSites, [
                { uri, range: Range.create(2, 9, 2, 14), role: 'identifier' }
            ])
            assert.deepStrictEqual(result.unresolvedCandidates.map(candidate => candidate.range.start.line), [3])
        } finally {
            await h.cleanup()
        }
    })

    it('reports script_variable_conflict without reason when a run(...) script injects the deleted function name', async () => {
        const h = await createDiskHarness()
        try {
            const targetUri = await h.addDiskFile(
                'conflictTarget.m',
                'function conflictTarget()\nend\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('conflictTarget', [0, 9, 0, 23], [0, 0, 1, 3])]
                    }
                })
            )
            const scriptUri = await h.addDiskFile(
                'injectConflict.m',
                'conflictTarget = 1;\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'conflictTarget')],
                        variableReferences: [makeRef(0, 0, 'conflictTarget')],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: []
                    }
                })
            )
            const callerUri = await h.addDiskFile(
                'runConflictCaller.m',
                "function runConflictCaller()\n    run('injectConflict.m');\nend\n",
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('runConflictCaller', [0, 9, 0, 26], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'run')]
                        })]
                    }
                })
            )
            h.resolveMap.set('conflictTarget', {
                status: 'resolved',
                uri: targetUri,
                canonicalKey: canonicalFileKey(targetUri),
                fsPath: path.join(h.rootDir, 'conflictTarget.m')
            })
            h.resolveMap.set('injectConflict', {
                status: 'resolved',
                uri: scriptUri,
                canonicalKey: canonicalFileKey(scriptUri),
                fsPath: path.join(h.rootDir, 'injectConflict.m')
            })
            await h.openDoc(targetUri)
            const result = await h.planSafeDelete(targetUri, [0, 12])
            assertRefused(result, 'partial')
            assert.deepStrictEqual(result.unresolvedCandidates, [{
                uri: callerUri,
                range: Range.create(1, 4, 1, 4 + "run('injectConflict.m')".length),
                expression: "run('injectConflict.m')",
                causeCode: 'script_variable_conflict'
            }])
            for (const candidate of result.unresolvedCandidates) {
                assert.deepStrictEqual(Object.keys(candidate).sort(), ['causeCode', 'expression', 'range', 'uri'])
                assert.strictEqual('reason' in candidate, false)
            }
        } finally {
            await h.cleanup()
        }
    })

    it('plans sole primary function deletion, refuses referenced/multi-function/functiontests/local-var targets, and enforces client capabilities', async () => {
        const h = await createDiskHarness()
        try {
            const unusedUri = await h.addDiskFile(
                '+aa/unusedFn.m',
                'function y = unusedFn(x)\r\n    y = x + 1;\r\nend\r\n',
                makeCodeInfo({
                    package: 'aa',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('unusedFn', [0, 13, 0, 21], [0, 0, 2, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 22, 'x'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 22, 'x'), makeRef(1, 4, 'y'), makeRef(1, 8, 'x')]
                        })]
                    }
                })
            )
            h.resolveMap.set('aa.unusedFn', {
                status: 'resolved',
                uri: unusedUri,
                canonicalKey: canonicalFileKey(unusedUri),
                fsPath: path.join(h.rootDir, '+aa', 'unusedFn.m')
            })

            await h.openDoc(unusedUri)

            // 1. Clean sole primary function deletion
            const okRes = await h.planSafeDelete(unusedUri, [0, 15])
            assertPlanned(okRes)
            assert.deepStrictEqual(okRes.workspaceEdit.documentChanges, [
                {
                    kind: 'delete',
                    uri: unusedUri,
                    options: { recursive: false, ignoreIfNotExists: false }
                }
            ])

            // 1b. Referenced primary function -> refused with non-complete status + blockingSites (#14)
            const usedUri = await h.addDiskFile(
                '+aa/usedFn.m',
                'function y = usedFn(x)\n    y = x + 1;\nend\n',
                makeCodeInfo({
                    package: 'aa',
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('usedFn', [0, 13, 0, 19], [0, 0, 2, 3])]
                    }
                })
            )
            h.resolveMap.set('aa.usedFn', {
                status: 'resolved',
                uri: usedUri,
                canonicalKey: canonicalFileKey(usedUri),
                fsPath: path.join(h.rootDir, '+aa', 'usedFn.m')
            })
            const callerUri = await h.addDiskFile(
                'callerOfUsed.m',
                'function callerOfUsed()\n    aa.usedFn(1);\nend\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('callerOfUsed', [0, 9, 0, 21], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'aa.usedFn')]
                        })]
                    }
                })
            )
            await h.openDoc(usedUri)
            const referencedRes = await h.planSafeDelete(usedUri, [0, 15])
            assertRefused(referencedRes, 'rejected')
            assert.deepStrictEqual(referencedRes.blockingSites, [
                { uri: callerUri, range: Range.create(1, 7, 1, 13), role: 'identifier' }
            ])
            await h.closeDoc(usedUri)

            // 2. Local variable inside unusedFn -> refused ('unsupported')
            const localVarRes = await h.planSafeDelete(unusedUri, [1, 4])
            assertRefused(localVarRes, 'unsupported')

            // 3. Primary function WITH local helper -> refused; unreferenced local helper -> allowed!
            const withHelperUri = await h.addDiskFile(
                'withHelper.m',
                'function y = withHelper(x)\n    y = x;\nend\n\nfunction z = deadHelper(w)\n    z = w;\nend\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('withHelper', [0, 13, 0, 23], [0, 0, 2, 3]),
                            makeFn('deadHelper', [4, 13, 4, 23], [4, 0, 6, 3], { isPublic: false })
                        ]
                    }
                })
            )
            h.resolveMap.set('withHelper', {
                status: 'resolved',
                uri: withHelperUri,
                canonicalKey: canonicalFileKey(withHelperUri),
                fsPath: path.join(h.rootDir, 'withHelper.m')
            })
            await h.openDoc(withHelperUri)

            const primaryWithHelperRes = await h.planSafeDelete(withHelperUri, [0, 15])
            assertRefused(primaryWithHelperRes, 'unsupported')
            assert.strictEqual(primaryWithHelperRes.reasonCode, 'local_helpers')

            const deadHelperRes = await h.planSafeDelete(withHelperUri, [4, 15])
            assertPlanned(deadHelperRes)
            const docEdit = deadHelperRes.workspaceEdit.documentChanges?.[0] as TextDocumentEdit
            assert.strictEqual(docEdit.textDocument.uri, withHelperUri)
            assert.strictEqual(docEdit.edits.length, 1)

            // 4. Indirect functiontests(localfunctions) protects primary AND local test functions!
            const fnTestUri = await h.addDiskFile(
                'indirectTest.m',
                'function tests = indirectTest\n    f = localfunctions;\n    tests = functiontests(f);\nend\n\nfunction testAlpha(tc)\n    disp(tc);\nend\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('indirectTest', [0, 17, 0, 29], [0, 0, 3, 3], {
                                functionOrUnboundReferences: [
                                    makeRef(1, 8, 'localfunctions'),
                                    makeRef(2, 12, 'functiontests')
                                ]
                            }),
                            makeFn('testAlpha', [5, 9, 5, 18], [5, 0, 7, 3], { isPublic: false })
                        ]
                    }
                })
            )
            h.resolveMap.set('indirectTest', {
                status: 'resolved',
                uri: fnTestUri,
                canonicalKey: canonicalFileKey(fnTestUri),
                fsPath: path.join(h.rootDir, 'indirectTest.m')
            })
            await h.openDoc(fnTestUri)

            const fnTestPrimaryRes = await h.planSafeDelete(fnTestUri, [0, 20])
            assertRefused(fnTestPrimaryRes, 'unsupported')
            assert.strictEqual(fnTestPrimaryRes.reasonCode, 'function_based_unit_test')

            const fnTestLocalRes = await h.planSafeDelete(fnTestUri, [5, 11])
            assertRefused(fnTestLocalRes, 'unsupported')
            assert.strictEqual(fnTestLocalRes.reasonCode, 'function_based_unit_test')

            // 5. Missing DeleteFile client capability -> refused cleanly
            ClientCapabilitiesManager.initialize({ workspace: { workspaceEdit: { documentChanges: true } } })
            const noCapRes = await h.planSafeDelete(unusedUri, [0, 15])
            assertRefused(noCapRes, 'unsupported')
        } finally {
            await h.cleanup()
        }
    })

    it('refuses @Class safe delete when the class folder is or contains a workspace root regardless of folder order', async () => {
        const h = await createDiskHarness()
        try {
            const clsDir = path.join(h.rootDir, '@Solo')
            const privDir = path.join(clsDir, 'private')
            await fs.mkdir(privDir, { recursive: true })
            const clsUri = await h.addDiskFile('@Solo/Solo.m', 'classdef Solo\nend\n', makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: toCanonicalFileUri(clsDir),
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Solo', range: [0, 9, 0, 13] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        enumerationsBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            const unusedUri = await h.addDiskFile('unusedFn.m', 'function unusedFn()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('unusedFn', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('Solo', {
                status: 'resolved',
                uri: clsUri,
                canonicalKey: canonicalFileKey(clsUri),
                fsPath: path.join(clsDir, 'Solo.m')
            })

            const clsDirUri = toCanonicalFileUri(clsDir)
            const privDirUri = toCanonicalFileUri(privDir)
            const siblingDir = path.join(h.rootDir, '@Solo2')
            await fs.mkdir(siblingDir, { recursive: true })
            const siblingDirUri = toCanonicalFileUri(siblingDir)
            const setRoots = (folders: string[]): void => {
                ;(h.workspaceIndexer as any).getWorkspaceFolderUris = () => folders
            }

            for (const protectedDir of [clsDirUri, privDirUri]) {
                for (const folders of [[h.rootUri, protectedDir], [protectedDir, h.rootUri]]) {
                    setRoots(folders)
                    const res = await h.planSafeDelete(clsUri, 'Solo')
                    assertRefused(res, 'unsupported')
                    assert.strictEqual(res.reasonCode, 'workspace_root_conflict')
                    assert.strictEqual(res.scan, 'complete')
                    assert.deepStrictEqual(res.blockingSites, [])
                    assert.deepStrictEqual(res.failedFiles, [])
                    assert.deepStrictEqual(res.skippedFiles, [])
                    assert.deepStrictEqual(res.unresolvedCandidates, [])
                }
            }

            setRoots([h.rootUri, clsDirUri])
            const fileDelete = await h.planSafeDelete(unusedUri, 'unusedFn')
            assertPlanned(fileDelete)

            setRoots([h.rootUri, siblingDirUri])
            const siblingDelete = await h.planSafeDelete(clsUri, 'Solo')
            assertPlanned(siblingDelete)
            assert.deepStrictEqual(
                (siblingDelete.workspaceEdit.documentChanges ?? []).map(op => (op as DeleteFile).uri),
                [clsUri, privDirUri, clsDirUri]
            )
        } finally {
            await h.cleanup()
        }
    })

    it('enforces @Class folder child-before-parent deletion, external method prototype removal, private property+accessor co-deletion, and OOP/TestCase/special-method guards', async () => {
        const h = await createDiskHarness()
        try {
            // 1. @SoloClass/SoloClass.m with an EMPTY @SoloClass/private/ subdir -> child-before-parent DeleteFile!
            const soloClassUri = await h.addDiskFile(
                '@SoloClass/SoloClass.m',
                'classdef SoloClass\n    methods\n        function obj = SoloClass()\n        end\n    end\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: toCanonicalFileUri(path.join(h.rootDir, '@SoloClass')),
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'SoloClass', range: [0, 9, 0, 18] },
                            range: [0, 0, 5, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods', range: [1, 4, 4, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('SoloClass', [2, 23, 2, 32], [2, 8, 3, 11], { isConstructor: true })
                            ]
                        }
                    }
                })
            )
            const emptyPrivDir = path.join(h.rootDir, '@SoloClass', 'private')
            await fs.mkdir(emptyPrivDir, { recursive: true })
            h.resolveMap.set('SoloClass', {
                status: 'resolved',
                uri: soloClassUri,
                canonicalKey: canonicalFileKey(soloClassUri),
                fsPath: path.join(h.rootDir, '@SoloClass', 'SoloClass.m')
            })
            await h.openDoc(soloClassUri)

            // Constructor-only deletion is REFUSED
            const ctorRes = await h.planSafeDelete(soloClassUri, [2, 25])
            assertRefused(ctorRes, 'unsupported')
            assert.strictEqual(ctorRes.reasonCode, 'constructor_only_delete')

            // Whole classdef deletion succeeds with child-before-parent DeleteFile order!
            const classRes = await h.planSafeDelete(soloClassUri, 'SoloClass')
            assertPlanned(classRes)
            const delOps = (classRes.workspaceEdit.documentChanges ?? []) as DeleteFile[]
            assert.deepStrictEqual(
                delOps.map(op => op.uri),
                [
                    soloClassUri,
                    toCanonicalFileUri(emptyPrivDir),
                    toCanonicalFileUri(path.join(h.rootDir, '@SoloClass'))
                ]
            )
            // The v35 token inventories the class folder tree, empty subdirectories included.
            assert.deepStrictEqual(
                classRes.planToken.resources.directories,
                [
                    toCanonicalFileUri(path.join(h.rootDir, '@SoloClass')),
                    toCanonicalFileUri(emptyPrivDir)
                ]
            )

            // Adding a non-.m file inside @SoloClass/private/ blocks deletion!
            const strayFile = path.join(emptyPrivDir, 'README.txt')
            await fs.writeFile(strayFile, 'notes', 'utf8')
            const blockedByStray = await h.planSafeDelete(soloClassUri, 'SoloClass')
            assertRefused(blockedByStray, 'unsupported')
            await fs.unlink(strayFile)
            await h.closeDoc(soloClassUri)

            // 2. Strictly-private inline property WITH get.Val & set.Val accessors + multi-property line + special method `loadobj`
            const propSrc = [
                'classdef PropClass',
                '    properties (Access = private)',
                '        Val (1,1) double = 0',
                '        A = 1; B = 2',
                '    end',
                '    methods',
                '        function v = get.Val(obj)',
                '            v = obj.Val;',
                '        end',
                '        function obj = set.Val(obj, v)',
                '            obj.Val = v;',
                '        end',
                '    end',
                '    methods (Static)',
                '        function obj = loadobj(s)',
                '            obj = s;',
                '        end',
                '    end',
                'end'
            ].join('\n') + '\n'

            const propClassUri = await h.addDiskFile(
                'PropClass.m',
                propSrc,
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'PropClass', range: [0, 9, 0, 18] },
                            range: [0, 0, 18, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [{ name: 'properties (Access = private)', range: [1, 4, 4, 7] }],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods', range: [5, 4, 12, 7] },
                                { name: 'methods (Static)', range: [13, 4, 17, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [
                                { name: 'Val', range: [2, 8, 2, 11], isPublic: false },
                                { name: 'A', range: [3, 8, 3, 9], isPublic: false },
                                { name: 'B', range: [3, 15, 3, 16], isPublic: false }
                            ],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('get.Val', [6, 21, 6, 28], [6, 8, 8, 11], {
                                    inputArgs: ['obj'],
                                    variableDefinitions: [makeRef(6, 17, 'v'), makeRef(6, 29, 'obj')],
                                    variableReferences: [makeRef(6, 17, 'v'), makeRef(6, 29, 'obj'), makeRef(7, 12, 'v'), makeRef(7, 16, 'obj.Val')]
                                }),
                                makeFn('set.Val', [9, 23, 9, 30], [9, 8, 11, 11], {
                                    inputArgs: ['obj', 'v'],
                                    variableDefinitions: [makeRef(9, 17, 'obj'), makeRef(9, 31, 'obj'), makeRef(9, 36, 'v')],
                                    variableReferences: [makeRef(9, 17, 'obj'), makeRef(9, 31, 'obj'), makeRef(9, 36, 'v'), makeRef(10, 12, 'obj.Val'), makeRef(10, 22, 'v')]
                                }),
                                makeFn('loadobj', [14, 23, 14, 30], [14, 8, 16, 11], { isStaticMethod: true })
                            ]
                        }
                    }
                })
            )
            h.resolveMap.set('PropClass', {
                status: 'resolved',
                uri: propClassUri,
                canonicalKey: canonicalFileKey(propClassUri),
                fsPath: path.join(h.rootDir, 'PropClass.m')
            })
            await h.openDoc(propClassUri)

            // Deleting `Val` co-deletes `Val`, `get.Val`, and `set.Val` atomically (3 non-overlapping edits)!
            const propRes = await h.planSafeDelete(propClassUri, 'Val')
            assertPlanned(propRes)
            const propDocEdit = propRes.workspaceEdit.documentChanges?.[0] as TextDocumentEdit
            assert.strictEqual(propDocEdit.edits.length, 3)

            // Multi-property line `A = 1; B = 2` -> REFUSED fail-closed!
            const multiPropRes = await h.planSafeDelete(propClassUri, [3, 8])
            assertRefused(multiPropRes, 'unsupported')

            // Special static lifecycle method `loadobj` -> REFUSED by MatlabContractGuards!
            const loadobjRes = await h.planSafeDelete(propClassUri, [14, 25])
            assertRefused(loadobjRes, 'unsupported')
            assert.strictEqual(loadobjRes.reasonCode, 'matlab_special_method')
            await h.closeDoc(propClassUri)

            // 3. Class inheriting from matlab.unittest.TestCase -> REFUSED by MatlabContractGuards!
            h.externalMetaMap.set('handle', {
                name: 'handle',
                isAbstract: true,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: [],
                transitiveSuperclasses: [],
                abstractMethods: [],
                abstractProperties: [],
                methods: [],
                properties: []
            })
            h.externalMetaMap.set('matlab.unittest.TestCase', {
                name: 'matlab.unittest.TestCase',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: ['handle'],
                transitiveSuperclasses: ['handle'],
                abstractMethods: [],
                abstractProperties: [],
                methods: [],
                properties: []
            })
            const testClassUri = await h.addDiskFile(
                'MyUnitTest.m',
                'classdef MyUnitTest < matlab.unittest.TestCase\n    methods (Test)\n        function verifyThing(tc)\n        end\n    end\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'MyUnitTest', range: [0, 9, 0, 19] },
                            range: [0, 0, 5, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 22, 0, 46] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Test)', range: [1, 4, 4, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('verifyThing', [2, 17, 2, 28], [2, 8, 3, 11])
                            ]
                        }
                    }
                })
            )
            h.resolveMap.set('MyUnitTest', {
                status: 'resolved',
                uri: testClassUri,
                canonicalKey: canonicalFileKey(testClassUri),
                fsPath: path.join(h.rootDir, 'MyUnitTest.m')
            })
            await h.openDoc(testClassUri)
            const testClassRes = await h.planSafeDelete(testClassUri, [0, 12])
            assertRefused(testClassRes, 'unsupported')
            assert.strictEqual(testClassRes.reasonCode, 'class_based_unit_test_class')
            // Public inline methods (Test) method must also be refused by contract guard (not unsupported_layout).
            const testMethodRes = await h.planSafeDelete(testClassUri, [2, 20])
            assertRefused(testMethodRes, 'unsupported')
            assert.strictEqual(testMethodRes.reasonCode, 'class_based_unit_test_method')
            await h.closeDoc(testClassUri)

            // 4. External @ExtCls/staticExt.m (prototyped Static) -> TextDocumentEdit on ExtCls.m + DeleteFile!
            //    External @ExtCls/unproto.m (unprototyped default-public) -> REFUSED!
            const extFolderUri = toCanonicalFileUri(path.join(h.rootDir, '@ExtCls'))
            const extClsSrc = [
                'classdef ExtCls',
                '    methods (Static)',
                '        y = staticExt(x)',
                '    end',
                'end'
            ].join('\n') + '\n'
            const extClsUri = await h.addDiskFile(
                '@ExtCls/ExtCls.m',
                extClsSrc,
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: extFolderUri,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'ExtCls', range: [0, 9, 0, 15] },
                            range: [0, 0, 4, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 3, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('staticExt', [2, 12, 2, 21], [2, 8, 2, 24], {
                                    isStaticMethod: true,
                                    isPrototype: true
                                })
                            ]
                        }
                    }
                })
            )
            const staticExtUri = await h.addDiskFile(
                '@ExtCls/staticExt.m',
                'function y = staticExt(x)\n    y = x;\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: extFolderUri,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('staticExt', [0, 13, 0, 22], [0, 0, 2, 3], { isStaticMethod: true })
                        ]
                    }
                })
            )
            const unprotoUri = await h.addDiskFile(
                '@ExtCls/unproto.m',
                'function y = unproto(obj)\n    y = obj;\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: extFolderUri,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('unproto', [0, 13, 0, 20], [0, 0, 2, 3], { inputArgs: ['obj'] })
                        ]
                    }
                })
            )
            h.resolveMap.set('ExtCls', {
                status: 'resolved',
                uri: extClsUri,
                canonicalKey: canonicalFileKey(extClsUri),
                fsPath: path.join(h.rootDir, '@ExtCls', 'ExtCls.m')
            })

            await h.openDoc(staticExtUri)
            const staticExtRes = await h.planSafeDelete(staticExtUri, 'staticExt')
            assertPlanned(staticExtRes)
            assert.strictEqual(staticExtRes.workspaceEdit.documentChanges?.length, 2)
            assert.strictEqual((staticExtRes.workspaceEdit.documentChanges?.[0] as TextDocumentEdit).textDocument.uri, extClsUri)
            assert.strictEqual((staticExtRes.workspaceEdit.documentChanges?.[1] as DeleteFile).uri, staticExtUri)
            await h.closeDoc(staticExtUri)

            await h.openDoc(unprotoUri)
            const unprotoRes = await h.planSafeDelete(unprotoUri, [0, 15])
            assertRefused(unprotoRes, 'unsupported')
            await h.closeDoc(unprotoUri)

            // 5. OOP inheritance contracts: Abstract method, overridden superclass static method, and subclass implementing Abstract method -> REFUSED!
            const baseOopUri = await h.addDiskFile(
                'BaseOop.m',
                'classdef BaseOop\n    methods (Abstract, Static)\n        mustImpl()\n    end\n    methods (Static)\n        function overridable()\n        end\n    end\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'BaseOop', range: [0, 9, 0, 16] },
                            range: [0, 0, 8, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [
                                { name: 'methods (Abstract, Static)', range: [1, 4, 3, 7] },
                                { name: 'methods (Static)', range: [4, 4, 7, 7] }
                            ],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('mustImpl', [2, 8, 2, 16], [2, 8, 2, 18], { isStaticMethod: true, isPrototype: true }),
                                makeFn('overridable', [5, 17, 5, 28], [5, 8, 6, 11], { isStaticMethod: true })
                            ]
                        }
                    }
                })
            )
            const subOopUri = await h.addDiskFile(
                'SubOop.m',
                'classdef SubOop < BaseOop\n    methods (Static)\n        function mustImpl()\n        end\n        function overridable()\n        end\n    end\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'SubOop', range: [0, 9, 0, 15] },
                            range: [0, 0, 7, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'BaseOop', range: [0, 18, 0, 25] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static)', range: [1, 4, 6, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('mustImpl', [2, 17, 2, 25], [2, 8, 3, 11], { isStaticMethod: true }),
                                makeFn('overridable', [4, 17, 4, 28], [4, 8, 5, 11], { isStaticMethod: true })
                            ]
                        }
                    }
                })
            )
            h.resolveMap.set('BaseOop', {
                status: 'resolved',
                uri: baseOopUri,
                canonicalKey: canonicalFileKey(baseOopUri),
                fsPath: path.join(h.rootDir, 'BaseOop.m')
            })
            h.resolveMap.set('SubOop', {
                status: 'resolved',
                uri: subOopUri,
                canonicalKey: canonicalFileKey(subOopUri),
                fsPath: path.join(h.rootDir, 'SubOop.m')
            })

            await h.openDoc(baseOopUri)
            const absMethodRes = await h.planSafeDelete(baseOopUri, [2, 10])
            assertRefused(absMethodRes, 'unsupported')

            const overriddenBaseRes = await h.planSafeDelete(baseOopUri, [5, 19])
            assertRefused(overriddenBaseRes, 'unsupported')
            assert.strictEqual(overriddenBaseRes.reasonCode, 'overridden_in_subclass')
            await h.closeDoc(baseOopUri)

            await h.openDoc(subOopUri)
            const implAbsRes = await h.planSafeDelete(subOopUri, [2, 19])
            assertRefused(implAbsRes, 'unsupported')
            assert.strictEqual(implAbsRes.reasonCode, 'abstract_superclass_contract')
            await h.closeDoc(subOopUri)
        } finally {
            await h.cleanup()
        }
    })

    it('refuses safe delete on public TestCase test methods with class_based_unit_test_method even with calls or partial coverage', async () => {
        const h = await createDiskHarness()
        try {
            const calledTestSrc = [
                'classdef CalledUnitTest < matlab.unittest.TestCase',
                '    methods (Test)',
                '        function verifyThing(tc)',
                '        end',
                '        function check(tc)',
                '            tc.verifyThing();',
                '            eval(dyn);',
                '        end',
                '    end',
                'end'
            ].join('\n') + '\n'
            const calledTestUri = await h.addDiskFile(
                'CalledUnitTest.m',
                calledTestSrc,
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'CalledUnitTest', range: [0, 9, 0, 23] },
                            range: [0, 0, 9, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 26, 0, 50] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Test)', range: [1, 4, 8, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('verifyThing', [2, 17, 2, 28], [2, 8, 3, 11], { inputArgs: ['tc'] }),
                                makeFn('check', [4, 17, 4, 22], [4, 8, 7, 11], {
                                    inputArgs: ['tc'],
                                    variableDefinitions: [makeRef(4, 23, 'tc')],
                                    variableReferences: [makeRef(5, 12, 'tc.verifyThing')],
                                    functionOrUnboundReferences: [makeRef(6, 12, 'eval')]
                                })
                            ]
                        }
                    }
                })
            )
            await h.openDoc(calledTestUri)
            const calledDeclRes = await h.planSafeDelete(calledTestUri, [2, 20])
            assertRefused(calledDeclRes, 'unsupported')
            assert.strictEqual(calledDeclRes.reasonCode, 'class_based_unit_test_method')
            const calledSiteRes = await h.planSafeDelete(calledTestUri, [5, 17])
            assertRefused(calledSiteRes, 'unsupported')
            assert.strictEqual(calledSiteRes.reasonCode, 'class_based_unit_test_method')
            await h.closeDoc(calledTestUri)
        } finally {
            await h.cleanup()
        }
    })

    it('MutationPlanManager seals a closed CRLF file, catches unobserved disk creations/edits/tampered digests, and runs rehash sync barrier', async () => {
        const h = await createDiskHarness()
        try {
            // Write CRLF file on disk (simulating Windows checkout)
            const crlfContent = 'function y = crlfTarget(x)\r\n    y = x * 2;\r\nend\r\n'
            const targetUri = await h.addDiskFile(
                'crlfTarget.m',
                crlfContent,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('crlfTarget', [0, 13, 0, 23], [0, 0, 2, 3])]
                    }
                })
            )
            h.resolveMap.set('crlfTarget', {
                status: 'resolved',
                uri: targetUri,
                canonicalKey: canonicalFileKey(targetUri),
                fsPath: path.join(h.rootDir, 'crlfTarget.m')
            })

            const planRes = await h.planSafeDelete(targetUri, [0, 15])
            assertPlanned(planRes)

            // resources.files MUST match exact raw bytes on disk (CRLF), NOT LF-normalized open text!
            const actualDiskHash = computeRawByteSha256(await fs.readFile(path.join(h.rootDir, 'crlfTarget.m')))
            assert.strictEqual(planRes.planToken.resources.files[targetUri], actualDiskHash)

            // 1. Tampered editDigest -> rejected
            const badDigest = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: '0'.repeat(64)
            })
            assert.deepStrictEqual(badDigest, { outcome: 'stale', reasonCode: 'digest_mismatch', affectedUris: [] })

            // 2. Validate the same closed revision.
            const sealOk = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: computeWorkspaceEditDigest(planRes.workspaceEdit)
            })
            assert.deepStrictEqual(sealOk, { outcome: 'fresh', sealedPlanId: planRes.planToken.planId })

            // 3. Unobserved external `.m` file created on disk (no watcher!) -> MUST fail closed!
            const sneakyPath = path.join(h.rootDir, 'sneakyCaller.m')
            await fs.writeFile(sneakyPath, 'function sneakyCaller()\n    crlfTarget(1);\nend\n', 'utf8')
            const sealWithNewFile = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: planRes.planToken.editDigest
            })
            assert.deepStrictEqual(sealWithNewFile, {
                outcome: 'stale', reasonCode: 'file_set_changed', affectedUris: [toCanonicalFileUri(sneakyPath)]
            })
            await fs.unlink(sneakyPath)

            // 4. External byte modification on disk -> MUST fail closed!
            await fs.writeFile(path.join(h.rootDir, 'crlfTarget.m'), crlfContent.replace(/\r\n/g, '\n'), 'utf8')
            const sealWithByteDrift = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: planRes.planToken.editDigest
            })
            assert.deepStrictEqual(sealWithByteDrift, {
                outcome: 'stale', reasonCode: 'disk_content_changed', affectedUris: [targetUri]
            })

            // 5. Simulate deleting file on disk and running syncAfterWorkspaceMutation barrier
            await fs.unlink(path.join(h.rootDir, 'crlfTarget.m'))
            const pathBefore = h.pathSynchronizer.getPathEpoch()
            const syncRes = await h.mutationPlanManager.syncAfterWorkspaceMutation({
                changedUris: [targetUri]
            })
            assert.deepStrictEqual(syncRes, {
                outcome: 'synced', workspaceEpoch: h.workspaceIndexer.getState().epoch, pathEpoch: pathBefore + 1
            })
            assert.strictEqual(h.fileInfoIndex.getEntry(targetUri), undefined)

            // Plan was cleared by syncAfterWorkspaceMutation
            const afterSyncValidate = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: planRes.planToken.editDigest
            })
            assert.deepStrictEqual(afterSyncValidate, { outcome: 'stale', reasonCode: 'plan_inactive', affectedUris: [] })

            // A partial index reports each affected file once, with no successful epochs.
            h.setWsState('partial', { failedFiles: ['file:///repo/broken.m'], skippedFiles: ['file:///repo/%62roken.m'] })
            const failedSync = await h.mutationPlanManager.syncAfterWorkspaceMutation({
                changedUris: [targetUri]
            })
            assert.deepStrictEqual(failedSync, {
                outcome: 'failed', reasonCode: 'index_incomplete', affectedUris: ['file:///repo/broken.m']
            })
        } finally {
            await h.cleanup()
        }
    })

    it('Round-1 Regressions (#3, #6, #8, #9, #13, #18, #19, #20, #21, #23)', async () => {
        const h = await createDiskHarness()
        try {
            // --- #6: Function-based test reached via literal `feval('localfunctions')` / `feval('functiontests', f)` ---
            const fevalTestUri = await h.addDiskFile(
                'fevalFnTest.m',
                'function tests = fevalFnTest\n    f = feval(\'localfunctions\');\n    tests = feval(\'functiontests\', f);\nend\n\nfunction testOne(tc)\n    disp(tc);\nend\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('fevalFnTest', [0, 17, 0, 28], [0, 0, 3, 3], {
                                functionOrUnboundReferences: [makeRef(1, 8, 'feval'), makeRef(2, 12, 'feval')]
                            }),
                            makeFn('testOne', [5, 9, 5, 16], [5, 0, 7, 3], { isPublic: false })
                        ]
                    }
                })
            )
            h.resolveMap.set('fevalFnTest', {
                status: 'resolved',
                uri: fevalTestUri,
                canonicalKey: canonicalFileKey(fevalTestUri),
                fsPath: path.join(h.rootDir, 'fevalFnTest.m')
            })
            await h.openDoc(fevalTestUri)
            const fevalPrimary = await h.planSafeDelete(fevalTestUri, [0, 20])
            assertRefused(fevalPrimary, 'unsupported')
            const fevalLocal = await h.planSafeDelete(fevalTestUri, [5, 11])
            assertRefused(fevalLocal, 'unsupported')
            await h.closeDoc(fevalTestUri)

            // --- #8: Unresolved indirect external superclass (`ExtA` -> missing `ExtB`) degrades class deletion to `partial` ---
            h.externalMetaMap.set('ExtA', {
                name: 'ExtA',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: ['ExtMissingIndirect'],
                transitiveSuperclasses: ['ExtMissingIndirect'],
                abstractMethods: [],
                abstractProperties: [],
                methods: [],
                properties: []
            })
            const indirectExtClsUri = await h.addDiskFile(
                'SubOfExtA.m',
                'classdef SubOfExtA < ExtA\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'SubOfExtA', range: [0, 9, 0, 18] },
                            range: [0, 0, 1, 3],
                            isPublic: true,
                            baseClasses: [{ name: 'ExtA', range: [0, 21, 0, 25] }],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        }
                    }
                })
            )
            h.resolveMap.set('SubOfExtA', {
                status: 'resolved',
                uri: indirectExtClsUri,
                canonicalKey: canonicalFileKey(indirectExtClsUri),
                fsPath: path.join(h.rootDir, 'SubOfExtA.m')
            })
            await h.openDoc(indirectExtClsUri)
            const indirectExtRes = await h.planSafeDelete(indirectExtClsUri, [0, 11])
            assertRefused(indirectExtRes, 'partial')
            await h.closeDoc(indirectExtClsUri)

            // --- #21: Unknown `Static` attribute degrades method deletion to `partial` ---
            const unkStaticUri = await h.addDiskFile(
                'UnkStaticCls.m',
                'classdef UnkStaticCls\n    methods (Static = unknownExpr)\n        function m()\n        end\n    end\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'UnkStaticCls', range: [0, 9, 0, 21] },
                            range: [0, 0, 5, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [{ name: 'methods (Static = unknownExpr)', range: [1, 4, 4, 7] }],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('m', [2, 17, 2, 18], [2, 8, 3, 11], { isStaticMethod: true, isPublic: true })
                            ]
                        }
                    }
                })
            )
            h.resolveMap.set('UnkStaticCls', {
                status: 'resolved',
                uri: unkStaticUri,
                canonicalKey: canonicalFileKey(unkStaticUri),
                fsPath: path.join(h.rootDir, 'UnkStaticCls.m')
            })
            await h.openDoc(unkStaticUri)
            const unkStaticRes = await h.planSafeDelete(unkStaticUri, [2, 17])
            assertRefused(unkStaticRes, 'partial')
            await h.closeDoc(unkStaticUri)

            // --- #3, #18, #20, #23: Disk drift behind open doc,
            //     @Class directory-tree seal, strict RPC params, and hard I/O ResponseError ---
            const stayOpenUri = await h.addDiskFile(
                'stayOpen.m',
                'function stayOpen()\nend\n',
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('stayOpen', [0, 9, 0, 17], [0, 0, 1, 3])]
                    }
                })
            )
            const atFolderDir = path.join(h.rootDir, '@SealCls')
            await fs.mkdir(path.join(atFolderDir, 'private'), { recursive: true })
            const sealClsUri = await h.addDiskFile(
                '@SealCls/SealCls.m',
                'classdef SealCls\nend\n',
                makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: toCanonicalFileUri(atFolderDir),
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'SealCls', range: [0, 9, 0, 16] },
                            range: [0, 0, 1, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            enumerationsBlocks: [],
                            methodsBlocks: [],
                            eventsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        }
                    }
                })
            )
            h.resolveMap.set('SealCls', {
                status: 'resolved',
                uri: sealClsUri,
                canonicalKey: canonicalFileKey(sealClsUri),
                fsPath: path.join(atFolderDir, 'SealCls.m')
            })
            await h.openDoc(stayOpenUri)

            const sealPlan = await h.planSafeDelete(sealClsUri, [0, 11])
            assertPlanned(sealPlan)

            // Reject malformed changed URIs.
            await assert.rejects(
                async () => await h.mutationPlanManager.syncAfterWorkspaceMutation({
                    changedUris: [123 as any]
                }),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
            )

            // #3: External disk modification behind `stayOpen.m` (which remains open!) -> MUST fail freshness!
            const stayOpenPath = path.join(h.rootDir, 'stayOpen.m')
            const origStayOpen = await fs.readFile(stayOpenPath, 'utf8')
            await fs.writeFile(stayOpenPath, 'function stayOpen()\n    SealCls();\nend\n', 'utf8')
            const openDiskDriftRes = await h.mutationPlanManager.validatePlanFreshness({
                planId: sealPlan.planToken.planId,
                editDigest: sealPlan.planToken.editDigest
            })
            assert.deepStrictEqual(openDiskDriftRes, {
                outcome: 'stale', reasonCode: 'disk_content_changed', affectedUris: [stayOpenUri]
            })
            // Restore stayOpen.m
            await fs.writeFile(stayOpenPath, origStayOpen, 'utf8')

            // #18: Adding a non-`.m` file (`private/README.txt`) inside `@SealCls/` after planning -> MUST fail freshness!
            const extraNonM = path.join(atFolderDir, 'private', 'README.txt')
            await fs.writeFile(extraNonM, 'do not delete', 'utf8')
            const treeDriftRes = await h.mutationPlanManager.validatePlanFreshness({
                planId: sealPlan.planToken.planId,
                editDigest: sealPlan.planToken.editDigest
            })
            assert.deepStrictEqual(treeDriftRes, {
                outcome: 'stale', reasonCode: 'directory_changed', affectedUris: [toCanonicalFileUri(atFolderDir)]
            })
            await fs.unlink(extraNonM)

            // Clean state now seals!
            const sealOk2 = await h.mutationPlanManager.validatePlanFreshness({
                planId: sealPlan.planToken.planId,
                editDigest: sealPlan.planToken.editDigest
            })
            assert.strictEqual(sealOk2.outcome, 'fresh')

            // #23: Hard discovery error during validatePlanFreshness throws ResponseError(InternalError)
            const origDiscover = (h.mutationPlanManager as any).deps.indexer.discoverMFiles
            ;(h.mutationPlanManager as any).deps.indexer.discoverMFiles = async () => ({
                files: [],
                errors: ['EACCES: permission denied'],
                skippedSymlinks: []
            })
            await assert.rejects(
                async () => await h.mutationPlanManager.validatePlanFreshness({
                    planId: sealPlan.planToken.planId,
                    editDigest: sealPlan.planToken.editDigest
                }),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError && !err.message.includes('EACCES')
            )
            // Discovery reports skipped symlinks as text. Do not expose the embedded path.
            ;(h.mutationPlanManager as any).deps.indexer.discoverMFiles = async () => ({
                files: [],
                errors: [],
                skippedSymlinks: ['Skipped symbolic link in ' + h.rootDir]
            })
            const unverified = await h.mutationPlanManager.validatePlanFreshness({
                planId: sealPlan.planToken.planId,
                editDigest: sealPlan.planToken.editDigest
            })
            assert.deepStrictEqual(unverified, { outcome: 'stale', reasonCode: 'unverified_symlink', affectedUris: [] })
            ;(h.mutationPlanManager as any).deps.indexer.discoverMFiles = origDiscover
            await h.closeDoc(stayOpenUri)

            // --- #9: Symlink / directory junction fail-closed in Indexer.discoverMFiles AND SafeDeleteProvider ---
            const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-ext-link-'))
            try {
                await fs.writeFile(path.join(externalDir, 'LinkedCls.m'), 'classdef LinkedCls\nend\n', 'utf8')
                const junctionAtCls = path.join(h.rootDir, '@LinkedCls')
                await fs.symlink(externalDir, junctionAtCls, process.platform === 'win32' ? 'junction' : 'dir')

                const realIndexer = new Indexer(
                    {} as unknown as MatlabLifecycleManager,
                    {} as any,
                    h.fileInfoIndex
                )
                const matcher = new WorkspaceIgnoreMatcher({
                    ignoredPaths: [],
                    ignoredPathsBaseUri: '',
                    workspaceFolderUris: [h.rootUri]
                })
                const discWithLink = await realIndexer.discoverMFiles([h.rootUri], matcher)
                assert.ok(discWithLink.skippedSymlinks.length > 0, 'Skipped directory symlink/junction must be reported')

                // SafeDeleteProvider must refuse deleting through a symlinked/junctioned `@LinkedCls` root!
                const hSym = await createDiskHarness()
                try {
                    const symAtCls = path.join(hSym.rootDir, '@LinkedCls')
                    await fs.symlink(externalDir, symAtCls, process.platform === 'win32' ? 'junction' : 'dir')
                    const linkedClsUri = toCanonicalFileUri(path.join(symAtCls, 'LinkedCls.m'))
                    const linkedCodeInfo = makeCodeInfo({
                        hasClassInfo: true,
                        classDefFolder: toCanonicalFileUri(symAtCls),
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [],
                            classScope: {
                                declarationNameId: { name: 'LinkedCls', range: [0, 9, 0, 18] },
                                range: [0, 0, 1, 3],
                                isPublic: true,
                                baseClasses: [],
                                propertiesBlocks: [],
                                enumerationsBlocks: [],
                                methodsBlocks: [],
                                eventsBlocks: [],
                                properties: [],
                                enumerations: [],
                                nestedScopes: []
                            }
                        }
                    })
                    const linkedDoc = TextDocument.create(linkedClsUri, 'matlab', 1, 'classdef LinkedCls\nend\n')
                    hSym.openDocs.set(canonicalFileKey(linkedClsUri), linkedDoc)
                    const tokLink = hSym.fileInfoIndex.markDocumentOpen(linkedClsUri, 1)
                    hSym.fileInfoIndex.commitCodeInfo(
                        linkedClsUri,
                        linkedCodeInfo,
                        tokLink,
                        'classdef LinkedCls\nend\n',
                        computeRawByteSha256(Buffer.from('classdef LinkedCls\nend\n', 'utf8'))
                    )
                    hSym.eligibleFileKeys.add(canonicalFileKey(linkedClsUri))
                    hSym.resolveMap.set('LinkedCls', {
                        status: 'resolved',
                        uri: linkedClsUri,
                        canonicalKey: canonicalFileKey(linkedClsUri),
                        fsPath: path.join(symAtCls, 'LinkedCls.m')
                    })
                    const symlinkDelRes = await hSym.planSafeDelete(linkedClsUri, [0, 11])
                    assertRefused(symlinkDelRes, 'unsupported')
                    assert.strictEqual(symlinkDelRes.reasonCode, 'symbolic_link')
                } finally {
                    await hSym.cleanup()
                }
                await fs.rm(junctionAtCls, { recursive: true, force: true })
            } finally {
                await fs.rm(externalDir, { recursive: true, force: true })
            }

            // --- #19: PathSynchronizer.runRehash rejects null MVM response & MutationPlanManager invalidates caches on failure ---
            const fakeMvm = {
                isReady: () => true,
                on: () => {},
                feval: async () => null
            } as any
            const ps = new PathSynchronizer({} as unknown as MatlabLifecycleManager, fakeMvm)
            ;(ps as any).isSynchronized = true
            await assert.rejects(
                async () => await ps.runRehash(),
                /(?:empty|malformed) MVM response/
            )

            // When runRehash throws inside syncAfterWorkspaceMutation, resolver cache MUST still be invalidated!
            let resolverInvalidations = 0
            const origInvalidate = (h.mutationPlanManager as any).deps.pathResolver.invalidateCache
            ;(h.mutationPlanManager as any).deps.pathResolver.invalidateCache = () => {
                resolverInvalidations += 1
                origInvalidate()
            }
            const origRehash = (h.mutationPlanManager as any).deps.pathSynchronizer.runRehash
            ;(h.mutationPlanManager as any).deps.pathSynchronizer.runRehash = async () => {
                throw new Error('simulated rehash failure')
            }
            const failedSyncRes = await h.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [] })
            assert.deepStrictEqual(failedSyncRes, { outcome: 'failed', reasonCode: 'sync_failed', affectedUris: [] })
            assert.strictEqual(resolverInvalidations, 1)
            ;(h.mutationPlanManager as any).deps.pathSynchronizer.runRehash = origRehash
        } finally {
            await h.cleanup()
        }
    })

    it('Round-2 Regressions (C1 builtin guard, C3 mid-scan open-doc TOCTOU, H8 root-realpath & symlink sync, H9 eligibleFileKeys, M2-M8)', async () => {
        // --- C1: `builtin('functiontests', ...)` triggers function-based test guard ---
        const builtinTestSrc =
            'function tests = builtinFnTest\n' +
            '    tests = builtin(\'functiontests\', localfunctions);\n' +
            'end\n' +
            'function testCaseB(tc)\n' +
            'end\n'
        const builtinTestCode = makeCodeInfo({
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [
                    makeFn('builtinFnTest', [0, 17, 0, 30], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 12, 'builtin')]
                    }),
                    makeFn('testCaseB', [3, 9, 3, 18], [3, 0, 4, 3])
                ]
            }
        })
        const hGuard = await createDiskHarness()
        try {
            const btUri = await hGuard.addDiskFile('builtinFnTest.m', builtinTestSrc, builtinTestCode)
            await hGuard.openDoc(btUri, builtinTestSrc, 1)
            const btRes = await hGuard.planSafeDelete(btUri, [3, 11])
            assertRefused(btRes, 'unsupported')
        } finally {
            await hGuard.cleanup()
        }

        // --- M2 & Round-3 #8: PathSynchronizer.runRehash rejects `{}`, `[]`, and nonempty `{ result: ['unexpected'] }` without advancing pathEpoch ---
        for (const badPayload of [{}, [], 'ok', { result: null }, { result: ['unexpected'] }]) {
            const badMvm = {
                isReady: () => true,
                on: () => {},
                feval: async () => badPayload
            } as any
            const ps = new PathSynchronizer({} as unknown as MatlabLifecycleManager, badMvm)
            ;(ps as any).isSynchronized = true
            const epochBefore = ps.getPathEpoch()
            await assert.rejects(async () => await ps.runRehash(), /malformed MVM response/)
            assert.strictEqual(ps.getPathEpoch(), epochBefore)
        }

        const h = await createDiskHarness()
        try {
            // --- C3: Remaining-open caller changes on disk MID-SCAN (after pre-scan check, during discoverMFiles) -> MUST fail closed ---
            const tgtSrc = 'function r2Tgt()\nend\n'
            const openCallerSrc = 'function r2Open()\nend\n'
            const tgtUri = await h.addDiskFile('r2Tgt.m', tgtSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('r2Tgt', [0, 9, 0, 14], [0, 0, 1, 3])]
                }
            }))
            const openCallerUri = await h.addDiskFile('r2Open.m', openCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('r2Open', [0, 9, 0, 15], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('r2Tgt', {
                status: 'resolved',
                uri: tgtUri,
                canonicalKey: canonicalFileKey(tgtUri),
                fsPath: path.join(h.rootDir, 'r2Tgt.m')
            })
            await h.openDoc(openCallerUri, openCallerSrc, 1)

            const planRes = await h.planSafeDelete(tgtUri, [0, 10])
            assertPlanned(planRes)

            // Intercept discoverMFiles to silently mutate r2Open.m on disk MID-SCAN!
            const origDiscover = (h.mutationPlanManager as any).deps.indexer.discoverMFiles.bind((h.mutationPlanManager as any).deps.indexer)
            let injectedMidScan = false
            ;(h.mutationPlanManager as any).deps.indexer.discoverMFiles = async (...args: any[]) => {
                const res = await origDiscover(...args)
                if (!injectedMidScan) {
                    injectedMidScan = true
                    await fs.writeFile(path.join(h.rootDir, 'r2Open.m'), 'function r2Open()\n    r2Tgt();\nend\n', 'utf8')
                }
                return res
            }
            const midScanSeal = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: planRes.planToken.editDigest
            })
            ;(h.mutationPlanManager as any).deps.indexer.discoverMFiles = origDiscover
            assert.strictEqual(injectedMidScan, true)
            assert.strictEqual(midScanSeal.outcome, 'stale')
            assert.strictEqual(midScanSeal.reasonCode, 'disk_content_changed')
            // Restore r2Open.m on disk for subsequent checks
            await fs.writeFile(path.join(h.rootDir, 'r2Open.m'), openCallerSrc, 'utf8')

            // A caller lifecycle change invalidates the plan even for normalized-equivalent text.
            const crlfCallerSrc = 'function crlfCaller()\r\n    x = 1;\r\nend\r\n'
            const crlfCallerUri = await h.addDiskFile('crlfCaller.m', crlfCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('crlfCaller', [0, 9, 0, 19], [0, 0, 2, 3])]
                }
            }))
            await h.closeDoc(openCallerUri)
            await h.openDoc(crlfCallerUri, crlfCallerSrc.replace(/\r\n/g, '\n'), 1)
            const planM6 = await h.planSafeDelete(tgtUri, [0, 10])
            assertPlanned(planM6)
            // Save crlfCaller.m in LF and close it.
            await fs.writeFile(path.join(h.rootDir, 'crlfCaller.m'), crlfCallerSrc.replace(/\r\n/g, '\n'), 'utf8')
            await h.closeDoc(crlfCallerUri)
            const sealM6 = await h.mutationPlanManager.validatePlanFreshness({
                planId: planM6.planToken.planId,
                editDigest: planM6.planToken.editDigest
            })
            assert.deepStrictEqual(sealM6, {
                outcome: 'stale', reasonCode: 'open_documents_changed', affectedUris: [crlfCallerUri]
            })

            // --- M7: Open unsaved file (absent on disk at planning) removed from eligibleDiskKeys ---
            const unsavedPath = path.join(h.rootDir, 'unsavedM7.m')
            const unsavedUri = toCanonicalFileUri(unsavedPath)
            const unsavedCode = makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('unsavedM7', [0, 9, 0, 18], [0, 0, 1, 3])]
                }
            })
            const unsavedText = 'function unsavedM7()\nend\n'
            h.openDocs.set(canonicalFileKey(unsavedUri), TextDocument.create(unsavedUri, 'matlab', 1, unsavedText))
            const tokUnsaved = h.fileInfoIndex.markDocumentOpen(unsavedUri, 1)
            h.fileInfoIndex.commitCodeInfo(
                unsavedUri,
                unsavedCode,
                tokUnsaved,
                unsavedText,
                computeRawByteSha256(Buffer.from(unsavedText, 'utf8'))
            )
            // Force unsaved key into eligibleFileKeys to prove planning excludes absent open files from eligibleDiskKeys!
            h.eligibleFileKeys.add(canonicalFileKey(unsavedUri))
            const planM7 = await h.planSafeDelete(tgtUri, [0, 10])
            assertPlanned(planM7)
            const sealM7 = await h.mutationPlanManager.validatePlanFreshness({
                planId: planM7.planToken.planId,
                editDigest: planM7.planToken.editDigest
            })
            assert.strictEqual(sealM7.outcome, 'fresh')
            h.eligibleFileKeys.delete(canonicalFileKey(unsavedUri))
            h.openDocs.delete(canonicalFileKey(unsavedUri))
            h.fileInfoIndex.deleteFile(unsavedUri)

            // --- M4: Non-file URI rejected by syncAfterWorkspaceMutation with ResponseError(InvalidParams) ---
            await assert.rejects(
                async () => await h.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: ['untitled:Untitled-1'] }),
                (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidParams
            )

            // --- M3: Failure BEFORE runRehash still invalidates resolver cache ---
            let earlyInvalidations = 0
            const origInv2 = (h.mutationPlanManager as any).deps.pathResolver.invalidateCache
            ;(h.mutationPlanManager as any).deps.pathResolver.invalidateCache = () => {
                earlyInvalidations += 1
                origInv2()
            }
            const origSyncDisk = (h.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk
            ;(h.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk = async () => {
                throw new Error('pre-rehash disk sync failure')
            }
            const earlyFail = await h.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [tgtUri] })
            assert.deepStrictEqual(earlyFail, { outcome: 'failed', reasonCode: 'sync_failed', affectedUris: [tgtUri] })
            assert.strictEqual(earlyInvalidations, 1)
            ;(h.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk = origSyncDisk
            ;(h.mutationPlanManager as any).deps.pathResolver.invalidateCache = origInv2

            // --- H9: syncAfterWorkspaceMutation rejects surviving eligible file missing from eligibleFileKeys ---
            h.eligibleFileKeys.delete(canonicalFileKey(tgtUri))
            const h9Sync = await h.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [tgtUri] })
            assert.deepStrictEqual(h9Sync, { outcome: 'failed', reasonCode: 'index_mismatch', affectedUris: [tgtUri] })
            h.eligibleFileKeys.add(canonicalFileKey(tgtUri))

            // --- M5: Ignored `.m` directory symlink with negation rule is NOT silently skipped ---
            const targetMDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-mdir-target-'))
            const linkMDir = path.join(h.rootDir, 'ignoredDir.m')
            try {
                await fs.writeFile(path.join(targetMDir, 'kept.m'), 'function kept\nend\n', 'utf8')
                await fs.symlink(targetMDir, linkMDir, 'junction')
                const matcher = new WorkspaceIgnoreMatcher({
                    ignoredPaths: ['ignoredDir.m', '!ignoredDir.m/kept.m'],
                    ignoredPathsBaseUri: h.rootUri,
                    workspaceFolderUris: [h.rootUri]
                })
                const discM5 = await new Indexer({} as any, { isReady: () => true } as any, h.fileInfoIndex).discoverMFiles([h.rootUri], matcher)
                assert.ok(discM5.skippedSymlinks.length > 0, 'Expected ignored .m directory symlink with negation rule to be recorded in skippedSymlinks')
                // Also H8: directly supplied symlink dir in syncAfterWorkspaceMutation fails closed!
                const symSync = await h.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [toCanonicalFileUri(linkMDir)] })
                assert.strictEqual(symSync.outcome, 'failed')
            } finally {
                await fs.rm(linkMDir, { recursive: true, force: true })
                await fs.rm(targetMDir, { recursive: true, force: true })
            }
        } finally {
            await h.cleanup()
        }

        // --- H8: Workspace-root symlink retargeted to a byte-identical tree fails freshness sealing ---
        const rootParent = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-root-retarget-'))
        try {
            const treeA = path.join(rootParent, 'treeA')
            const treeB = path.join(rootParent, 'treeB')
            const rootLink = path.join(rootParent, 'activeRoot')
            await fs.mkdir(treeA, { recursive: true })
            await fs.mkdir(treeB, { recursive: true })
            const identicalSrc = 'function identicalFn()\nend\n'
            await fs.writeFile(path.join(treeA, 'identicalFn.m'), identicalSrc, 'utf8')
            await fs.writeFile(path.join(treeB, 'identicalFn.m'), identicalSrc, 'utf8')
            await fs.symlink(treeA, rootLink, 'junction')

            const hRoot = await createDiskHarness()
            try {
                const linkRootUri = toCanonicalFileUri(rootLink)
                ;(hRoot.mutationPlanManager as any).deps.workspaceIndexer.getWorkspaceFolderUris = () => [linkRootUri]
                const fnUri = toCanonicalFileUri(path.join(rootLink, 'identicalFn.m'))
                const fnCode = makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('identicalFn', [0, 9, 0, 20], [0, 0, 1, 3])]
                    }
                })
                hRoot.openDocs.set(canonicalFileKey(fnUri), TextDocument.create(fnUri, 'matlab', 1, identicalSrc))
                const tokRoot = hRoot.fileInfoIndex.markDocumentOpen(fnUri, 1)
                hRoot.fileInfoIndex.commitCodeInfo(
                    fnUri,
                    fnCode,
                    tokRoot,
                    identicalSrc,
                    computeRawByteSha256(Buffer.from(identicalSrc, 'utf8'))
                )
                hRoot.eligibleFileKeys.clear()
                hRoot.eligibleFileKeys.add(canonicalFileKey(fnUri))
                hRoot.resolveMap.set('identicalFn', {
                    status: 'resolved',
                    uri: fnUri,
                    canonicalKey: canonicalFileKey(fnUri),
                    fsPath: path.join(rootLink, 'identicalFn.m')
                })
                const rootPlan = await hRoot.planSafeDelete(fnUri, [0, 11])
                assertPlanned(rootPlan)
                // Retarget workspace root junction from treeA -> byte-identical treeB!
                await fs.rm(rootLink, { recursive: true, force: true })
                await fs.symlink(treeB, rootLink, 'junction')
                const retargetSeal = await hRoot.mutationPlanManager.validatePlanFreshness({
                    planId: rootPlan.planToken.planId,
                    editDigest: rootPlan.planToken.editDigest
                })
                assert.strictEqual(retargetSeal.outcome, 'stale')
                assert.strictEqual(retargetSeal.reasonCode, 'workspace_roots_changed')
            } finally {
                await hRoot.cleanup()
            }
        } finally {
            await fs.rm(rootParent, { recursive: true, force: true })
        }

        // --- Round-3 #3: Directory-to-file replacement (`pkg/` -> regular non-`.m` file `pkg`) rejects residual descendants & evicts them ---
        const hDir2File = await createDiskHarness()
        try {
            const pkgDir = path.join(hDir2File.rootDir, 'pkg')
            await fs.mkdir(pkgDir, { recursive: true })
            const childUri = await hDir2File.addDiskFile('pkg/a.m', 'function a()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('a', [0, 9, 0, 10], [0, 0, 1, 3])]
                }
            }))
            // Replace directory `pkg/` with regular non-`.m` file `pkg` on disk!
            await fs.rm(pkgDir, { recursive: true, force: true })
            await fs.writeFile(pkgDir, 'plain text file', 'utf8')
            const pkgUri = toCanonicalFileUri(pkgDir)

            // Terminal check MUST reject if stale `pkg/a.m` remains in index
            const origSyncDisk = (hDir2File.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk
            ;(hDir2File.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk = async () => {}
            const staleDir2FileRes = await hDir2File.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [pkgUri] })
            assert.deepStrictEqual(staleDir2FileRes, { outcome: 'failed', reasonCode: 'index_mismatch', affectedUris: [pkgUri] })
            ;(hDir2File.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk = origSyncDisk

            // Real WorkspaceIndexer.syncChangedUrisFromDisk MUST emit Deleted for `pkg/a.m` when `pkg/` becomes a regular file!
            const realWs = new WorkspaceIndexer(
                new Indexer({} as any, { isReady: () => true } as any, hDir2File.fileInfoIndex),
                hDir2File.fileInfoIndex
            )
            ;(realWs as any).cachedWorkspaceFolderUris = [hDir2File.rootUri]
            ;(realWs as any).eligibleFileKeys.add(canonicalFileKey(childUri))
            const emittedEvents: any[] = []
            ;(realWs as any).handleDidChangeWatchedFiles = async (p: any) => {
                emittedEvents.push(...p.changes)
            }
            await realWs.syncChangedUrisFromDisk([pkgUri])
            assert.ok(emittedEvents.some(ev => canonicalFileKey(ev.uri) === canonicalFileKey(childUri) && ev.type === 3))

            // --- Round-3 #4: Stale close-after-immediate-reopen of a newly saved file admits it into eligibleFileKeys ---
            const newlySavedPath = path.join(hDir2File.rootDir, 'freshSaved.m')
            await fs.writeFile(newlySavedPath, 'function freshSaved()\nend\n', 'utf8')
            const newlySavedUri = toCanonicalFileUri(newlySavedPath)
            const newlySavedKey = canonicalFileKey(newlySavedUri)
            const tokOpen = hDir2File.fileInfoIndex.markDocumentOpen(newlySavedUri, 1)
            hDir2File.fileInfoIndex.commitCodeInfo(
                newlySavedUri,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('freshSaved', [0, 9, 0, 19], [0, 0, 1, 3])]
                    }
                }),
                tokOpen,
                'function freshSaved()\nend\n',
                computeRawByteSha256(Buffer.from('function freshSaved()\nend\n', 'utf8'))
            )
            assert.strictEqual(realWs.getState().eligibleFileKeys.has(newlySavedKey), false)
            realWs.trackCloseReindex({
                uri: newlySavedUri,
                canonicalKey: newlySavedKey,
                promise: Promise.resolve({ status: 'stale' })
            })
            await realWs.awaitPendingMutations()
            assert.strictEqual(realWs.getState().eligibleFileKeys.has(newlySavedKey), true)

            // Reconcile the synthetic discovery cases before testing file content changes.
            hDir2File.fileInfoIndex.deleteFile(childUri)
            hDir2File.eligibleFileKeys.delete(canonicalFileKey(childUri))
            hDir2File.fileInfoIndex.deleteFile(newlySavedUri)
            await fs.unlink(newlySavedPath)

            // --- Round-3 #9: Changing CRLF to LF invalidates the exact file digest ---
            const crlfTargetSrc = 'function crlfOnly()\r\nend\r\n'
            const crlfTargetUri = await hDir2File.addDiskFile('crlfOnly.m', crlfTargetSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('crlfOnly', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }))
            hDir2File.resolveMap.set('crlfOnly', {
                status: 'resolved',
                uri: crlfTargetUri,
                canonicalKey: canonicalFileKey(crlfTargetUri),
                fsPath: path.join(hDir2File.rootDir, 'crlfOnly.m')
            })
            const planR3_9 = await hDir2File.planSafeDelete(crlfTargetUri, [0, 11])
            assertPlanned(planR3_9)
            const cleanR3_9 = await hDir2File.mutationPlanManager.validatePlanFreshness({
                planId: planR3_9.planToken.planId,
                editDigest: planR3_9.planToken.editDigest
            })
            assert.strictEqual(cleanR3_9.outcome, 'fresh')
            await fs.writeFile(path.join(hDir2File.rootDir, 'crlfOnly.m'), crlfTargetSrc.replace(/\r\n/g, '\n'), 'utf8')
            const sealR3_9 = await hDir2File.mutationPlanManager.validatePlanFreshness({
                planId: planR3_9.planToken.planId,
                editDigest: planR3_9.planToken.editDigest
            })
            assert.deepStrictEqual(sealR3_9, { outcome: 'stale', reasonCode: 'disk_content_changed', affectedUris: [crlfTargetUri] })

            await fs.writeFile(path.join(hDir2File.rootDir, 'crlfOnly.m'), crlfTargetSrc, 'utf8')

            // A discarded edit to an open caller invalidates the delete plan.
            const dTargetSrc = 'function dTgt()\nend\n'
            const dCallerDiskSrc = 'function dCaller()\n    dTgt();\nend\n'
            const dCallerCleanBuf = 'function dCaller()\nend\n'
            const dTgtUri = await hDir2File.addDiskFile('dTgt.m', dTargetSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dTgt', [0, 9, 0, 13], [0, 0, 1, 3])]
                }
            }))
            const dCallerUri = await hDir2File.addDiskFile('dCaller.m', dCallerDiskSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dCaller', [0, 9, 0, 16], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'dTgt')]
                    })]
                }
            }))
            hDir2File.resolveMap.set('dTgt', {
                status: 'resolved',
                uri: dTgtUri,
                canonicalKey: canonicalFileKey(dTgtUri),
                fsPath: path.join(hDir2File.rootDir, 'dTgt.m')
            })
            // Edit dCaller buffer in memory to remove the call to dTgt() WITHOUT saving to disk!
            hDir2File.openDocs.set(canonicalFileKey(dCallerUri), TextDocument.create(dCallerUri, 'matlab', 2, dCallerCleanBuf))
            const tokDirty = hDir2File.fileInfoIndex.markDocumentOpen(dCallerUri, 2)
            hDir2File.fileInfoIndex.commitCodeInfo(
                dCallerUri,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('dCaller', [0, 9, 0, 16], [0, 0, 1, 3])]
                    }
                }),
                tokDirty,
                dCallerCleanBuf,
                computeRawByteSha256(Buffer.from(dCallerCleanBuf, 'utf8'))
            )
            const dirtyPlan = await hDir2File.planSafeDelete(dTgtUri, [0, 10])
            assertPlanned(dirtyPlan)
            // The caller no longer matches its planned revision after a dirty close.
            await hDir2File.closeDoc(dCallerUri)
            const dirtySeal = await hDir2File.mutationPlanManager.validatePlanFreshness({
                planId: dirtyPlan.planToken.planId,
                editDigest: dirtyPlan.planToken.editDigest
            })
            assert.strictEqual(dirtySeal.outcome, 'stale')

            // --- Round-4 #4: File-to-directory replacement (`foo2dir.m` -> empty dir `foo2dir.m/`) evicts exact file key ---
            const f2dUri = await hDir2File.addDiskFile('foo2dir.m', 'function foo2dir()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('foo2dir', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }))
            const f2dPath = path.join(hDir2File.rootDir, 'foo2dir.m')
            await fs.unlink(f2dPath)
            await fs.mkdir(f2dPath)
            // Terminal check MUST reject if exact former file key stays indexed/eligible!
            ;(hDir2File.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk = async () => {}
            const f2dFail = await hDir2File.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [f2dUri] })
            assert.strictEqual(f2dFail.outcome, 'failed')
            ;(hDir2File.mutationPlanManager as any).deps.workspaceIndexer.syncChangedUrisFromDisk = origSyncDisk
            // Real WorkspaceIndexer.syncChangedUrisFromDisk emits Deleted for exact key `foo2dir.m`!
            emittedEvents.length = 0
            ;(realWs as any).eligibleFileKeys.add(canonicalFileKey(f2dUri))
            await realWs.syncChangedUrisFromDisk([f2dUri])
            assert.ok(emittedEvents.some(ev => canonicalFileKey(ev.uri) === canonicalFileKey(f2dUri) && ev.type === 3))
            await fs.rmdir(f2dPath)
            hDir2File.fileInfoIndex.deleteFile(f2dUri)
            hDir2File.eligibleFileKeys.delete(canonicalFileKey(f2dUri))

            // --- Round-4 #5: Open dirty touched file left open MUST fail validatePlanFreshness ---
            const dirtyOpenTgtUri = await hDir2File.addDiskFile('dirtyOpenTgt.m', 'function dirtyOpenTgt()\n    x = 1;\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('dirtyOpenTgt', [0, 9, 0, 21], [0, 0, 2, 3])]
                }
            }))
            // The disk state differs from the open buffer used to plan this deletion.
            const dirtyBuf = 'function dirtyOpenTgt()\n    x = 999;\nend\n'
            hDir2File.openDocs.set(canonicalFileKey(dirtyOpenTgtUri), TextDocument.create(dirtyOpenTgtUri, 'matlab', 2, dirtyBuf))
            const tokDo = hDir2File.fileInfoIndex.markDocumentOpen(dirtyOpenTgtUri, 2)
            hDir2File.fileInfoIndex.commitCodeInfo(
                dirtyOpenTgtUri,
                makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [makeFn('dirtyOpenTgt', [0, 9, 0, 21], [0, 0, 2, 3])]
                    }
                }),
                tokDo,
                dirtyBuf,
                computeRawByteSha256(Buffer.from(dirtyBuf, 'utf8'))
            )
            const snapDo = captureWorkspaceAnalysisSnapshot(
                {
                    workspaceIndexer: hDir2File.workspaceIndexer,
                    fileInfoIndex: hDir2File.fileInfoIndex,
                    pathSynchronizer: hDir2File.pathSynchronizer,
                    pathResolver: (hDir2File.mutationPlanManager as any).deps.pathResolver,
                    documentManager: hDir2File.documentManager
                },
                {
                    includeContentHashes: true,
                    scannedFileKeys: hDir2File.eligibleFileKeys
                }
            )
            const prepared = await hDir2File.mutationPlanManager.preparePlan({
                operation: 'safe_delete',
                target: {
                    kind: 'position',
                    source: {
                        uri: dirtyOpenTgtUri,
                        lifecycleState: 'open',
                        openVersion: 2,
                        textUtf8Sha256: computeRawByteSha256(Buffer.from(dirtyBuf))
                    },
                    position: Position.create(0, 9)
                },
                workspaceEdit: { documentChanges: [{ kind: 'delete', uri: dirtyOpenTgtUri }] },
                snapshot: snapDo,
                eligibleWorkspaceKeys: hDir2File.eligibleFileKeys
            })
            assert.ok(prepared != null)
            const doToken = hDir2File.mutationPlanManager.publishPlan(prepared)
            const doSeal = await hDir2File.mutationPlanManager.validatePlanFreshness({
                planId: doToken.planId,
                editDigest: doToken.editDigest
            })
            assert.strictEqual(doSeal.outcome, 'stale')
            assert.strictEqual(doSeal.reasonCode, 'touched_file_mismatch')
            await hDir2File.closeDoc(dirtyOpenTgtUri)

            // Concurrent epoch drift during terminal verification invalidates the sync result.
            const origGetStatus = hDir2File.workspaceIndexer.getStatus
            hDir2File.workspaceIndexer.getStatus = () => {
                const st = origGetStatus.call(hDir2File.workspaceIndexer)
                return { ...st, epoch: st.epoch + 1 }
            }
            const driftSync = await hDir2File.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [dTgtUri] })
            assert.deepStrictEqual(driftSync, { outcome: 'failed', reasonCode: 'workspace_changed', affectedUris: [dTgtUri] })
            hDir2File.workspaceIndexer.getStatus = origGetStatus

            // --- Round-5 #2: Terminal sync MUST reject stale open-document AST (`indexedOpenVersion !== openVersion`) ---
            const staleOpenUri = await hDir2File.addDiskFile('staleOpenAst.m', 'function staleOpenAst()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('staleOpenAst', [0, 9, 0, 21], [0, 0, 1, 3])]
                }
            }))
            await hDir2File.openDoc(staleOpenUri, 'function staleOpenAst()\n    x = 1;\nend\n', 1)
            // Deliver version 2 through markDocumentChanged WITHOUT committing version-2 AST (`status` stays `'ok'`, `indexedOpenVersion === 1`, `openVersion === 2`)
            hDir2File.openDocs.set(
                canonicalFileKey(staleOpenUri),
                TextDocument.create(staleOpenUri, 'matlab', 2, 'function staleOpenAst()\n    x = 2;\nend\n')
            )
            hDir2File.fileInfoIndex.markDocumentChanged(staleOpenUri, 2)
            const staleOpenSync = await hDir2File.mutationPlanManager.syncAfterWorkspaceMutation({ changedUris: [staleOpenUri] })
            assert.deepStrictEqual(staleOpenSync, {
                outcome: 'failed', reasonCode: 'index_mismatch', affectedUris: [staleOpenUri]
            })
            await hDir2File.closeDoc(staleOpenUri)

            // --- Round-5 #3: Non-regular filesystem replacement flushes BOTH exact former file AND descendant deletions ---
            const nonRegUri = await hDir2File.addDiskFile('nonRegTarget.m', 'function nonRegTarget()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('nonRegTarget', [0, 9, 0, 21], [0, 0, 1, 3])]
                }
            }))
            emittedEvents.length = 0
            ;(realWs as any).eligibleFileKeys.add(canonicalFileKey(nonRegUri))
            const origLstatPath = (realWs as any).lstatPath
            ;(realWs as any).lstatPath = async () => ({
                isSymbolicLink: () => false,
                isDirectory: () => false,
                isFile: () => false
            })
            try {
                let threw = false
                try {
                    await realWs.syncChangedUrisFromDisk([nonRegUri])
                } catch {
                    threw = true
                }
                assert.strictEqual(threw, true)
                assert.ok(emittedEvents.some(ev => canonicalFileKey(ev.uri) === canonicalFileKey(nonRegUri) && ev.type === 3))
            } finally {
                ;(realWs as any).lstatPath = origLstatPath
            }
        } finally {
            await hDir2File.cleanup()
        }
    })

    it('uses release-aware import semantics on R2019a and fails closed when release info is unavailable', async () => {
        const h = await createDiskHarness()
        try {
            const pkgFSrc = 'function y = f()\n    y = 1;\nend\n'
            const pkgFUri = await h.addDiskFile('+pkg/f.m', pkgFSrc, makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('f', [0, 13, 0, 14], [0, 0, 2, 3], { outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('pkg.f', {
                status: 'resolved',
                uri: pkgFUri,
                canonicalKey: canonicalFileKey(pkgFUri),
                fsPath: tryGetNormalizedFsPath(pkgFUri)!
            })

            const callerSrc = [
                'function y = caller()',
                '    import pkg.*',
                '    y = f();',
                'end',
                'function y = f()',
                '    y = 2;',
                'end'
            ].join('\n')
            const callerUri = await h.addDiskFile('caller.m', callerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('caller', [0, 13, 0, 19], [0, 0, 3, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'f')]
                        }),
                        makeFn('f', [4, 13, 4, 14], [4, 0, 6, 3], { isPublic: false, outputArgs: ['y'] })
                    ]
                }
            }))
            await h.openDoc(pkgFUri)

            // 1. On R2019a, `import pkg.*` outranks file-local `f`, so `caller.m:2` references `pkg.f` -> MUST refuse deletion!
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: new Set(['if', 'else', 'end', 'function', 'classdef']),
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const r19aRes = await h.planSafeDelete(pkgFUri, [0, 13])
            assertRefused(r19aRes, 'rejected')
            assert.ok(
                r19aRes.blockingSites.some(site => canonicalFileKey(site.uri) === canonicalFileKey(callerUri) && site.range.start.line === 2 && site.role === 'identifier'),
                `Expected blocking reference at caller.m:2 on R2019a, got ${JSON.stringify(r19aRes)}`
            )

            // 2. When MATLAB release metadata is unavailable, safe delete MUST fail closed with `partial`!
            h.envInfo.value = null
            const missingEnvRes = await h.planSafeDelete(pkgFUri, [0, 13])
            assertRefused(missingEnvRes, 'partial')
            assert.strictEqual(missingEnvRes.reasonCode, 'release_unavailable')
            assert.strictEqual(missingEnvRes.scan, 'not_run')
        } finally {
            await h.cleanup()
        }
    })

    it('ignores unrelated non-eligible failed index entries during mutation planning while still failing closed on missing eligible hashes', async () => {
        const h = await createDiskHarness()
        try {
            const targetSrc = 'function unusedFn()\n    localHelper();\nend\nfunction localHelper()\nend\n'
            const targetUri = await h.addDiskFile('unusedFn.m', targetSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('unusedFn', [0, 9, 0, 17], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'localHelper')]
                        }),
                        makeFn('localHelper', [3, 9, 3, 20], [3, 0, 4, 3], { isPublic: false })
                    ]
                }
            }))
            const helperSrc = 'function other()\nend\n'
            const helperUri = await h.addDiskFile('other.m', helperSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('other', [0, 9, 0, 14], [0, 0, 1, 3])]
                }
            }))

            // Seed a non-eligible failed closed .mlx entry (rawByteSha256 === undefined) in FileInfoIndex
            const mlxUri = toCanonicalFileUri(path.join(h.rootDir, 'notebook.mlx'))
            h.fileInfoIndex.markFileFailed(mlxUri, 'Binary .mlx file failed parse')
            assert.strictEqual(h.fileInfoIndex.getEntry(mlxUri)?.rawByteSha256, undefined)

            // 1. Workspace-level safe delete MUST succeed despite the unrelated failed .mlx entry
            const wsRes = await h.planSafeDelete(helperUri, [0, 9])
            assert.strictEqual(wsRes.outcome, 'planned', `Expected planned, got ${JSON.stringify(wsRes)}`)
            const wsSeal = await h.mutationPlanManager.validatePlanFreshness({
                planId: wsRes.planToken.planId,
                editDigest: wsRes.planToken.editDigest
            })
            assert.strictEqual(wsSeal.outcome, 'fresh')

            // 2. Local-file mutation (where scannedFileKeys is omitted) MUST ALSO succeed despite the failed .mlx entry
            const localUnusedSrc = 'function keepMe()\nend\nfunction deadLocal()\nend\n'
            const localUnusedUri = await h.addDiskFile('keepMe.m', localUnusedSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('keepMe', [0, 9, 0, 15], [0, 0, 1, 3]),
                        makeFn('deadLocal', [2, 9, 2, 18], [2, 0, 3, 3], { isPublic: false })
                    ]
                }
            }))
            const localRes = await h.planSafeDelete(localUnusedUri, [2, 9])
            assert.strictEqual(localRes.outcome, 'planned', `Expected local planned, got ${JSON.stringify(localRes)}`)
            const localSeal = await h.mutationPlanManager.validatePlanFreshness({
                planId: localRes.planToken.planId,
                editDigest: localRes.planToken.editDigest
            })
            assert.strictEqual(localSeal.outcome, 'fresh')

            // 3. Clearing the rawByteSha256 of an ELIGIBLE closed .m file MUST still fail closed (`preparePlan` returns null)
            const snap = captureWorkspaceAnalysisSnapshot(
                {
                    workspaceIndexer: h.workspaceIndexer,
                    fileInfoIndex: h.fileInfoIndex,
                    pathSynchronizer: h.pathSynchronizer,
                    pathResolver: (h.mutationPlanManager as any).deps.pathResolver,
                    documentManager: h.documentManager
                },
                { includeContentHashes: true, scannedFileKeys: h.eligibleFileKeys }
            )
            const tamperedHashes = new Map(snap.closedFileHashes)
            tamperedHashes.set(canonicalFileKey(targetUri), undefined)
            const unverified = await h.mutationPlanManager.preparePlan({
                operation: 'safe_delete',
                target: {
                    kind: 'position',
                    source: {
                        uri: helperUri,
                        lifecycleState: 'closed',
                        rawByteSha256: computeRawByteSha256(Buffer.from(helperSrc, 'utf8'))
                    },
                    position: Position.create(0, 9)
                },
                workspaceEdit: { documentChanges: [{ kind: 'delete', uri: helperUri }] },
                snapshot: { ...snap, closedFileHashes: tamperedHashes },
                eligibleWorkspaceKeys: h.eligibleFileKeys
            })
            assert.strictEqual(unverified, null)
        } finally {
            await h.cleanup()
        }
    })

    it('allows rollback syncAfterWorkspaceMutation with requireCompleteWorkspace=false when unrelated files failed', async () => {
        const h = await createDiskHarness()
        try {
            const targetSrc = 'function targetFn()\nend\n'
            const targetUri = await h.addDiskFile('targetFn.m', targetSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('targetFn', [0, 9, 0, 17], [0, 0, 1, 3])]
                }
            }))
            const brokenSrc = 'function broken(\n'
            const brokenUri = await h.addDiskFile('broken.m', brokenSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: []
                }
            }))
            h.fileInfoIndex.markFileFailed(brokenUri, 'syntax error in unrelated file')
            const origEnsure = h.workspaceIndexer.ensureWorkspaceIndexed.bind(h.workspaceIndexer)
            sinon.stub(h.workspaceIndexer, 'ensureWorkspaceIndexed').callsFake(async () => ({
                ...(await origEnsure()),
                state: 'partial' as const,
                failedFiles: [brokenUri]
            }))

            // Partial workspace state with unrelated broken.m fails strict sync (default requireCompleteWorkspace=true)
            // but succeeds when requireCompleteWorkspace=false (rollback resync) once targetFn.m converges.
            const strictRes = await h.mutationPlanManager.syncAfterWorkspaceMutation({
                changedUris: [targetUri]
            })
            assert.strictEqual(strictRes.outcome, 'failed')

            const rollbackRes = await h.mutationPlanManager.syncAfterWorkspaceMutation({
                changedUris: [targetUri],
                requireCompleteWorkspace: false
            })
            assert.strictEqual(rollbackRes.outcome, 'synced')
        } finally {
            await h.cleanup()
        }
    })
})
