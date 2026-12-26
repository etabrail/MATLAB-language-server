// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    Range,
    RenameFile,
    ResponseError,
    TextDocumentEdit,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { assertPlanned, assertRefused } from '../helpers/mutationTestSupport'
import { PackagedCodeFixture } from '../helpers/packagedCodeSupport'
import MutationPlanningSession, { PublishedMutation, RenameRefusal } from '../../src/refactoring/MutationPlanningSession'
import { buildCommittedSource } from '../../src/indexing/CommittedSource'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { computeRawByteSha256 } from '../../src/indexing/Indexer'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import WorkspaceIndexer from '../../src/indexing/WorkspaceIndexer'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import ConfigurationManager from '../../src/lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import { ExternalClassMetadataProvider } from '../../src/indexing/ClassHierarchyIndex'
import MutationPlanManager from '../../src/refactoring/MutationPlanManager'
import RenameSymbolProvider from '../../src/providers/rename/RenameSymbolProvider'
import MatlabRenameEnvironmentService, {
    RenameEnvironmentInfo,
    RenameEnvironmentProvider,
    SymbolCollisionProbeRequest,
    SymbolCollisionProbeResult
} from '../../src/refactoring/MatlabRenameEnvironmentService'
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
        globals?: string[]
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
        globals: opts.globals ?? [],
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

const DEFAULT_MATLAB_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

interface RenameTestHarness {
    readonly rootDir: string
    readonly rootUri: string
    readonly fileInfoIndex: FileInfoIndex
    readonly eligibleFileKeys: Set<string>
    readonly documentManager: TextDocuments<TextDocument>
    readonly openDocs: Map<string, TextDocument>
    readonly resolveMap: Map<string, PathResolutionResult>
    readonly externalMetaMap: Map<string, any>
    readonly envInfo: { value: RenameEnvironmentInfo }
    readonly probeHandler: { fn: (req: SymbolCollisionProbeRequest) => SymbolCollisionProbeResult }
    readonly mutationPlanManager: MutationPlanManager
    readonly packagedCode: PackagedCodeFixture
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathResolver: {
        resolvePath: (name: string) => Promise<PathResolutionResult>
        invalidateCache: () => void
    }
    readonly session: MutationPlanningSession
    readonly renameProvider: RenameSymbolProvider
    readonly addDiskFile: (relPath: string, rawContent: string, codeInfo: CodeInfo) => Promise<string>
    readonly addRawDiskFile: (relPath: string, rawContent: string) => Promise<string>
    readonly openDoc: (uri: string, overrideText?: string, version?: number) => Promise<TextDocument>
    readonly closeDoc: (uri: string) => Promise<void>
    readonly planRename: (uri: string, selection: string | [number, number], newName: string) => Promise<PublishedMutation | RenameRefusal>
    readonly cleanup: () => Promise<void>
}

async function createRenameHarness (): Promise<RenameTestHarness> {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-rename-'))
    const rootUri = toCanonicalFileUri(rootDir)
    const fileInfoIndex = new FileInfoIndex()
    const openDocs = new Map<string, TextDocument>()
    const eligibleKeys = new Set<string>()
    const diskCodeInfoByKey = new Map<string, CodeInfo>()
    const resolveMap = new Map<string, PathResolutionResult>()
    const externalMetaMap = new Map<string, any>()

    const envInfo = {
        value: {
            namelengthmax: 63,
            keywords: DEFAULT_MATLAB_KEYWORDS,
            matlabRelease: 'R2026b',
            isR2019bOrLater: true,
            isR2026aOrLater: true
        } as RenameEnvironmentInfo
    }

    const probeHandler = {
        fn: (req: SymbolCollisionProbeRequest): SymbolCollisionProbeResult => ({
            candidate: req.candidate,
            contextDir: req.contextDir ?? '',
            entries: [],
            isBuiltin: false,
            existCode: 0,
            hasLoadedSimulinkModel: false
        })
    }

    let wsEpoch = 1
    let mutEpoch = 1
    let pathEpoch = 1
    let resolverCacheEpoch = 1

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
            state: 'complete' as const,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch,
            eligibleFileKeys: new Set(eligibleKeys),
            failedFiles: [],
            skippedFiles: []
        }),
        getStatus: () => ({
            state: 'complete' as const,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch
        }),
        getDiagnosticState: () => ({
            state: 'complete' as const,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch,
            failedFiles: [],
            skippedFiles: []
        }),
        getMutationEpoch: () => mutEpoch,
        getWorkspaceFolderUris: () => [rootUri],
        ensureWorkspaceIndexed: async () => ({
            state: 'complete' as const,
            epoch: wsEpoch,
            mutationEpoch: mutEpoch,
            eligibleFileKeys: new Set(eligibleKeys),
            failedFiles: [],
            skippedFiles: []
        }),
        ensureClassFolderReady: async () => undefined,
        getClassFolderErrorState: () => ({ status: 'ok' as const }),
        isUriEligibleForWorkspace: () => true,
        awaitPendingMutations: async () => undefined,
        syncChangedUrisFromDisk: async () => {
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
        resolvePath: async (name: string): Promise<PathResolutionResult> => {
            const hit = resolveMap.get(name)
            if (hit != null) {
                return hit
            }
            if (externalMetaMap.has(name)) {
                return {
                    status: 'resolved',
                    uri: `file:///matlab_toolbox/${name.replace(/\./g, '/')}.m`,
                    canonicalKey: `file:///matlab_toolbox/${name.replace(/\./g, '/')}.m`,
                    fsPath: `/matlab_toolbox/${name.replace(/\./g, '/')}.m`
                }
            }
            return { status: 'not_found' }
        }
    }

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

    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => envInfo.value,
        probeSymbolCollisions: async (requests: readonly SymbolCollisionProbeRequest[]) => {
            return requests.map(r => probeHandler.fn(r))
        },
        invalidatePathCache: () => undefined,
        invalidateSessionCache: () => undefined
    }

    const matlabLifecycleManager = {
        isMatlabConnected: () => true,
        getMatlabConnection: async () => ({})
    } as unknown as MatlabLifecycleManager

    const packagedCode = new PackagedCodeFixture(rootDir)
    const mutationPlanManager = new MutationPlanManager({
        fileInfoIndex,
        documentManager,
        documentIndexer,
        workspaceIndexer,
        indexer,
        pathSynchronizer,
        pathResolver: pathResolver as unknown as PathResolver,
        externalMetadataProvider,
        renameEnvProvider
    })

    const renameProvider = new RenameSymbolProvider(
        matlabLifecycleManager,
        documentIndexer,
        fileInfoIndex,
        {
            indexer,
            pathResolver: pathResolver as unknown as PathResolver,
            workspaceIndexer,
            pathSynchronizer,
            renameEnvProvider,
            externalMetadataProvider,
            packagedCode: packagedCode.reader
        }
    )

    const addDiskFile = async (relPath: string, rawContent: string, codeInfo: CodeInfo): Promise<string> => {
        const fullPath = path.join(rootDir, relPath)
        await fs.mkdir(path.dirname(fullPath), { recursive: true })
        await fs.writeFile(fullPath, rawContent, 'utf8')
        const uri = toCanonicalFileUri(fullPath)
        const key = canonicalFileKey(uri)
        const buf = await fs.readFile(fullPath)
        const rawSha = computeRawByteSha256(buf)
        const normText = normalizeMatlabSourceText(rawContent)
        diskCodeInfoByKey.set(key, codeInfo)
        const tok = fileInfoIndex.beginDiskIndex(uri)
        assert.ok(tok != null)
        fileInfoIndex.commitCodeInfo(uri, codeInfo, tok, normText, rawSha)
        eligibleKeys.add(key)
        return uri
    }

    const addRawDiskFile = async (relPath: string, rawContent: string): Promise<string> => {
        const fullPath = path.join(rootDir, relPath)
        await fs.mkdir(path.dirname(fullPath), { recursive: true })
        await fs.writeFile(fullPath, rawContent, 'utf8')
        return toCanonicalFileUri(fullPath)
    }

    const openDoc = async (uri: string, overrideText?: string, version: number = 1): Promise<TextDocument> => {
        const canonUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonUri)
        const fsPath = tryGetNormalizedFsPath(canonUri)
        let text = overrideText
        if (text == null && fsPath != null) {
            text = await fs.readFile(fsPath, 'utf8')
        }
        const doc = TextDocument.create(canonUri, 'matlab', version, text ?? '')
        openDocs.set(key, doc)
        const ci = diskCodeInfoByKey.get(key)
        const tok = fileInfoIndex.markDocumentOpen(canonUri, version)
        if (ci != null) {
            fileInfoIndex.commitCodeInfo(
                canonUri,
                ci,
                tok,
                normalizeMatlabSourceText(doc.getText()),
                computeRawByteSha256(Buffer.from(doc.getText(), 'utf8'))
            )
        }
        return doc
    }

    const closeDoc = async (uri: string): Promise<void> => {
        const canonUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonUri)
        openDocs.delete(key)
        const closeToken = fileInfoIndex.markDocumentClosed(canonUri)
        wsEpoch += 1
        mutEpoch += 1
        resolverCacheEpoch += 1
        const fsPath = tryGetNormalizedFsPath(canonUri)
        if (fsPath != null) {
            const buf = await fs.readFile(fsPath)
            const ci = diskCodeInfoByKey.get(key)
            if (ci != null) {
                fileInfoIndex.commitCodeInfo(
                    canonUri,
                    ci,
                    closeToken,
                    normalizeMatlabSourceText(buf.toString('utf8')),
                    computeRawByteSha256(buf)
                )
            }
        }
    }

    const session = new MutationPlanningSession(
        {
            matlabLifecycleManager, fileInfoIndex, indexer, documentIndexer,
            pathResolver: pathResolver as unknown as PathResolver,
            workspaceIndexer, pathSynchronizer, externalMetadataProvider, renameEnvProvider,
            packagedCode: packagedCode.reader
        },
        renameProvider,
        { planSafeDelete: async () => assert.fail('Expected rename') },
        mutationPlanManager
    )

    const planRename = async (
        uri: string,
        selection: string | [number, number],
        newName: string
    ): Promise<PublishedMutation | RenameRefusal> => {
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
        const result = await session.plan({ operation: 'rename', target, newName }, documentManager)
        assert.ok(result.outcome === 'planned' || 'collisions' in result)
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
        envInfo,
        probeHandler,
        mutationPlanManager,
        packagedCode,
        workspaceIndexer,
        pathResolver,
        session,
        renameProvider,
        addDiskFile,
        addRawDiskFile,
        openDoc,
        closeDoc,
        planRename,
        cleanup: async () => {
            await fs.rm(rootDir, { recursive: true, force: true })
        }
    }
}

function setFullRenameCapabilities (): void {
    ClientCapabilitiesManager.initialize({
        workspace: {
            workspaceEdit: {
                documentChanges: true,
                resourceOperations: ['delete', 'rename']
            }
        }
    })
}

async function addLocalFunction (h: RenameTestHarness): Promise<string> {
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

describe('Wave 6: RenameSymbolProvider & MathWorks 10-Step Validator', () => {
    let configStub: sinon.SinonStub

    beforeEach(() => {
        ClientConnection._setConnection(getMockConnection())
        setFullRenameCapabilities()
        configStub = sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
            installPath: '',
            matlabConnectionTiming: 'onStart',
            indexWorkspace: true,
            telemetry: false,
            signIn: false,
            maxFileSizeForIndexing: 0,
            ignoredPaths: [],
            ignoredPathsBaseUri: ''
        } as any)
    })

    afterEach(() => {
        configStub.restore()
        sinon.restore()
    })

    for (const event of ['close', 'reopen', 'edit']) {
        it(`rejects a standard editor rename after a document ${event}`, async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addLocalFunction(h)
                const doc = await h.openDoc(uri)
                if (event !== 'edit') {
                    const discover = sinon.stub(h.workspaceIndexer, 'ensureWorkspaceIndexed')
                    discover.callsFake(async () => h.workspaceIndexer.getState())
                    discover.onFirstCall().callsFake(async () => {
                        const initial = h.workspaceIndexer.getState()
                        await h.closeDoc(uri)
                        if (event === 'reopen') {
                            await h.openDoc(uri, doc.getText(), doc.version)
                            // Force a retry with the original cursor and a new document of the same version.
                            return initial
                        }
                        return h.workspaceIndexer.getState()
                    })
                }
                const pending = h.renameProvider.handleRenameRequest(
                    { textDocument: { uri }, position: Position.create(3, 9), newName: 'newHelper' },
                    h.documentManager
                )
                if (event === 'edit') {
                    // TextDocument.update changes the same instance while the connection is pending.
                    TextDocument.update(doc, [{ text: doc.getText() }], doc.version + 1)
                }
                await assert.rejects(pending,
                    (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified)
            } finally {
                await h.cleanup()
            }
        })
    }

    it('refuses to rename a function which an app uses', async () => {
        const h = await createRenameHarness()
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
            await h.openDoc(fooUri)
            const appUri = await h.packagedCode.add('viewer.mlapp', {
                code: 'foo();\n',
                codeInfo: makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [makeRef(0, 0, 'foo')],
                        globals: [],
                        functionScopes: []
                    }
                })
            })

            const result = await h.planRename(fooUri, 'foo', 'bar')
            assertRefused(result, 'rejected')
            assert.strictEqual(result.reasonCode, 'blocking_references')
            assert.deepStrictEqual(result.blockingSites, [
                { uri: appUri, range: Range.create(0, 0, 0, 3), role: 'identifier' }
            ])
            await assert.rejects(
                async () => await h.renameProvider.handleRenameRequest(
                    { textDocument: { uri: fooUri }, position: Position.create(0, 10), newName: 'bar' }, h.documentManager
                ),
                /viewer\.mlapp/
            )
        } finally {
            await h.cleanup()
        }
    })

    it('refuses to plan a rename on a blank line between functions', async () => {
        const h = await createRenameHarness()
        try {
            const uri = await addLocalFunction(h)
            const result = await h.planRename(uri, [2, 0], 'newHelper')
            assertRefused(result, 'unsupported')
        } finally {
            await h.cleanup()
        }
    })

    it('rejects repeated workspace changes between discovery and reference analysis', async () => {
        const h = await createRenameHarness()
        try {
            const uri = await addLocalFunction(h)
            sinon.stub(h.workspaceIndexer, 'ensureWorkspaceIndexed').callsFake(async () => {
                const discovered = h.workspaceIndexer.getState()
                await h.workspaceIndexer.syncChangedUrisFromDisk([])
                return discovered
            })
            await assert.rejects(
                async () => await h.planRename(uri, 'helper', 'newHelper'),
                (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
            )
        } finally {
            await h.cleanup()
        }
    })

    it('plans a closed local function rename against its exact on-disk bytes', async () => {
        const h = await createRenameHarness()
        try {
            const uri = await addLocalFunction(h)
            const result = await h.planRename(uri, 'helper', 'newHelper')
            assertPlanned(result)
            const [edit] = result.workspaceEdit.documentChanges as TextDocumentEdit[]
            assert.deepStrictEqual(edit.textDocument, { uri, version: null })
            assert.strictEqual(edit.edits[0].range.start.line, 3)
            assert.strictEqual(edit.edits[0].newText, 'newHelper')
            assert.strictEqual(result.planToken.resources.files[uri], computeRawByteSha256(await fs.readFile(path.join(h.rootDir, 'main.m'))))
            const seal = await h.mutationPlanManager.validatePlanFreshness({
                planId: result.planToken.planId,
                editDigest: result.planToken.editDigest
            })
            assert.strictEqual(seal.outcome, 'fresh')
        } finally {
            await h.cleanup()
        }
    })

    it('plans one dense edit batch per file with UTF-16 positions before a declaration move', async () => {
        const h = await createRenameHarness()
        try {
            const declarationSource = 'function oldFn()\r\nend\r\n'
            const declarationUri = await h.addDiskFile('oldFn.m', declarationSource, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('oldFn', [0, 9, 0, 14], [0, 0, 1, 3])]
                }
            }))
            const callerLine = "x = '😀'; oldFn(); oldFn(); % oldFn"
            const callerReferences = Array.from({ length: 25 }, (_, line) => [
                makeRef(line, 10, 'oldFn'),
                makeRef(line, 19, 'oldFn')
            ]).flat()
            const callerUri = await h.addDiskFile('caller.m', `${callerLine}\r\n`.repeat(25), makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: callerReferences,
                    globals: [],
                    functionScopes: []
                }
            }))
            h.resolveMap.set('oldFn', {
                status: 'resolved',
                uri: declarationUri,
                canonicalKey: canonicalFileKey(declarationUri),
                fsPath: tryGetNormalizedFsPath(declarationUri)!
            })

            const result = await h.planRename(declarationUri, 'oldFn', 'betterName')

            assertPlanned(result)
            const changes = result.workspaceEdit.documentChanges ?? []
            const textEdits = changes.filter((change): change is TextDocumentEdit => !('kind' in change))
            const editsByUri = new Map(textEdits.map(edit => [edit.textDocument.uri, edit.edits]))
            assert.deepStrictEqual([...editsByUri.keys()].sort(), [declarationUri, callerUri].sort())
            assert.strictEqual(editsByUri.get(declarationUri)?.length, 1)
            const callerEdits = editsByUri.get(callerUri)
            assert.strictEqual(callerEdits?.length, 50)
            assert.ok(textEdits.every(edit => edit.edits.every(item => item.newText === 'betterName')))
            assert.deepStrictEqual(callerEdits?.slice(0, 2).map(edit => [
                edit.range.start.line,
                edit.range.start.character,
                edit.range.end.character
            ]), [[24, 19, 24], [24, 10, 15]])
            const firstRename = changes.findIndex(change => 'kind' in change && change.kind === 'rename')
            assert.ok(firstRename >= textEdits.length)
        } finally {
            await h.cleanup()
        }
    })

    it('rejects invalid identifiers, dynamic namelengthmax overflow, iskeyword, context-sensitive keywords, and no-op', async () => {
        const h = await createRenameHarness()
        try {
            const src = [
                'function y = foo(x)',
                '    y = x + 1;',
                'end'
            ].join('\n')
            const uri = await h.addDiskFile('foo.m', src, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('foo', [0, 13, 0, 16], [0, 0, 2, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 17, 'x'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(1, 8, 'x')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            await h.openDoc(uri)

            // No-op
            const sameRes = await h.planRename(uri, [0, 14], 'foo')
            assertRefused(sameRes, 'rejected')

            // Invalid syntax
            const badSyntax = await h.planRename(uri, [0, 14], '123invalid')
            assertRefused(badSyntax, 'rejected')

            // Dynamic namelengthmax overflow
            const tooLong = 'a'.repeat(64)
            const lenRes = await h.planRename(uri, [0, 14], tooLong)
            assertRefused(lenRes, 'rejected')
            assert.strictEqual(lenRes.reasonCode, 'name_too_long')

            // Dynamic MVM iskeyword
            const kwRes = await h.planRename(uri, [0, 14], 'parfor')
            assertRefused(kwRes, 'rejected')
            assert.strictEqual(kwRes.reasonCode, 'reserved_keyword')

            // Context-sensitive keyword
            const ctxKwRes = await h.planRename(uri, [0, 14], 'arguments')
            assertRefused(ctxKwRes, 'rejected')
            assert.strictEqual(ctxKwRes.reasonCode, 'context_keyword')

            // Apply the identifier limit from the same release that supplied import semantics.
            const release = h.envInfo.value
            let limits = { ...release, namelengthmax: 5 }
            Object.defineProperty(h.envInfo, 'value', {
                get: () => {
                    const captured = limits
                    limits = release
                    return captured
                }
            })
            const tooLongForRelease = await h.planRename(uri, 'foo', 'validName')
            assertRefused(tooLongForRelease, 'rejected')
            assert.strictEqual(tooLongForRelease.reasonCode, 'name_too_long')
        } finally {
            await h.cleanup()
        }
    })

    it('renames persistent variables including declaration and rejects local bare-reference shadowing', async () => {
        const h = await createRenameHarness()
        try {
            const src = [
                'function y = cacheFn(v)',
                '    persistent store',
                '    if isempty(store)',
                '        store = v;',
                '    end',
                '    y = store + helperCall();',
                'end'
            ].join('\n')
            const uri = await h.addDiskFile('cacheFn.m', src, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('cacheFn', [0, 13, 0, 20], [0, 0, 6, 3], {
                            inputArgs: ['v'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 21, 'v'), makeRef(3, 8, 'store'), makeRef(5, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 21, 'v'), makeRef(2, 15, 'store'), makeRef(3, 8, 'store'), makeRef(3, 16, 'v'), makeRef(5, 4, 'y'), makeRef(5, 8, 'store')],
                            functionOrUnboundReferences: [makeRef(2, 7, 'isempty'), makeRef(5, 16, 'helperCall')]
                        })
                    ]
                }
            }))
            await h.openDoc(uri)

            // Clean rename of persistent `store` -> `cachedVal` edits persistent decl + all usages, zero RenameFile ops
            const ok = await h.planRename(uri, [1, 16], 'cachedVal')
            assertPlanned(ok)
            assert.strictEqual(ok.workspaceEdit.documentChanges?.length, 1)
            const docEdit = ok.workspaceEdit.documentChanges?.[0] as TextDocumentEdit
            assert.strictEqual(docEdit.edits.length, 4)
            assert.deepStrictEqual(
                docEdit.edits.map(e => e.range.start.line).sort((a, b) => a - b),
                [1, 2, 3, 5]
            )

            // Reject renaming `store` to `helperCall` (would shadow bare function call!)
            const shadow = await h.planRename(uri, [1, 16], 'helperCall')
            assertRefused(shadow, 'rejected')
            assert.ok(shadow.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'shadows_bare_reference'))
        } finally {
            await h.cleanup()
        }
    })

    it('atomically renames strictly-private property AND its get./set. accessor suffixes, while refusing direct accessor rename', async () => {
        const h = await createRenameHarness()
        try {
            const src = [
                'classdef Box',
                '    properties (Access = private)',
                '        secret = 1',
                '    end',
                '    methods',
                '        function v = get.secret(obj)',
                '            v = obj.secret;',
                '        end',
                '        function obj = set.secret(obj, v)',
                '            obj.secret = v;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const uri = await h.addDiskFile('Box.m', src, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Box', range: [0, 9, 0, 12] },
                        range: [0, 0, 12, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        methodsBlocks: [{ name: 'methods', range: [4, 4, 11, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [
                            { name: 'secret', range: [2, 8, 2, 14], isPublic: false }
                        ],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('get.secret', [5, 21, 5, 31], [5, 8, 7, 11], {
                                inputArgs: ['obj'],
                                outputArgs: ['v'],
                                variableDefinitions: [makeRef(5, 17, 'v'), makeRef(5, 32, 'obj'), makeRef(6, 12, 'v')],
                                variableReferences: [makeRef(6, 16, 'obj.secret')]
                            }),
                            makeFn('set.secret', [8, 23, 8, 33], [8, 8, 10, 11], {
                                inputArgs: ['obj', 'v'],
                                outputArgs: ['obj'],
                                variableDefinitions: [makeRef(8, 17, 'obj'), makeRef(8, 34, 'obj'), makeRef(8, 39, 'v'), makeRef(9, 12, 'obj.secret')],
                                variableReferences: [makeRef(8, 17, 'obj'), makeRef(8, 34, 'obj'), makeRef(8, 39, 'v'), makeRef(9, 12, 'obj.secret'), makeRef(9, 25, 'v')]
                            })
                        ]
                    }
                }
            }))
            h.resolveMap.set('Box', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            await h.openDoc(uri)

            // 1. Direct rename on `get.secret` MUST be refused (and prepareRename returns null)
            const prepAcc = await h.renameProvider.prepareRename(
                { textDocument: { uri }, position: Position.create(5, 24) },
                h.documentManager
            )
            assert.strictEqual(prepAcc, null)
            const directAcc = await h.planRename(uri, [5, 24], 'hidden')
            assertRefused(directAcc, 'unsupported')

            // 2. Renaming property `secret` -> `hidden` updates decl, both obj.secret refs, AND ONLY suffix of get.secret / set.secret
            const res = await h.planRename(uri, 'Box/secret', 'hidden')
            assertPlanned(res)
            const docEdit = res.workspaceEdit.documentChanges?.[0] as TextDocumentEdit
            const editedLinesCols = docEdit.edits
                .map(e => [e.range.start.line, e.range.start.character, e.range.end.character])
                .sort((a, b) => a[0] - b[0])
            assert.deepStrictEqual(editedLinesCols, [
                [2, 8, 14], // secret = 1
                [5, 25, 31], // get.[secret]
                [6, 20, 26], // obj.[secret]
                [8, 27, 33], // set.[secret]
                [9, 16, 22] // obj.[secret]
            ])
        } finally {
            await h.cleanup()
        }
    })

    it('refuses @Class rename when the class folder is or contains a workspace root regardless of folder order', async () => {
        const h = await createRenameHarness()
        try {
            const clsDir = path.join(h.rootDir, '@Solo')
            const privDir = path.join(clsDir, 'private')
            await fs.mkdir(privDir, { recursive: true })
            const makeClassInfo = (name: string, folder: string): CodeInfo => makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: folder,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name, range: [0, 9, 0, 9 + name.length] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            })
            const clsUri = await h.addDiskFile('@Solo/Solo.m', 'classdef Solo\nend\n', makeClassInfo('Solo', clsDir))
            const siblingDir = path.join(h.rootDir, '@Solo2')
            await h.addDiskFile('@Solo2/Solo2.m', 'classdef Solo2\nend\n', makeClassInfo('Solo2', siblingDir))
            const fnUri = await h.addDiskFile('standaloneFn.m', 'function y = standaloneFn()\n    y = 1;\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('standaloneFn', [0, 13, 0, 25], [0, 0, 2, 3], { outputArgs: ['y'] })]
                }
            }))
            h.resolveMap.set('Solo', { status: 'resolved', uri: clsUri, canonicalKey: canonicalFileKey(clsUri), fsPath: tryGetNormalizedFsPath(clsUri)! })
            h.resolveMap.set('standaloneFn', { status: 'resolved', uri: fnUri, canonicalKey: canonicalFileKey(fnUri), fsPath: tryGetNormalizedFsPath(fnUri)! })

            const clsDirUri = toCanonicalFileUri(clsDir)
            const privDirUri = toCanonicalFileUri(privDir)
            const siblingDirUri = toCanonicalFileUri(siblingDir)
            const setRoots = (folders: string[]): void => {
                ;(h.workspaceIndexer as any).getWorkspaceFolderUris = () => folders
            }

            for (const protectedDir of [clsDirUri, privDirUri]) {
                for (const folders of [[h.rootUri, protectedDir], [protectedDir, h.rootUri]]) {
                    setRoots(folders)
                    const res = await h.planRename(clsUri, 'Solo', 'New')
                    assertRefused(res, 'unsupported')
                    assert.strictEqual(res.reasonCode, 'workspace_root_conflict')
                    assert.strictEqual(res.scan, 'complete')
                    assert.deepStrictEqual(res.collisions, [])
                    assert.deepStrictEqual(res.failedFiles, [])
                    assert.deepStrictEqual(res.skippedFiles, [])
                    assert.deepStrictEqual(res.unresolvedCandidates, [])

                    await h.openDoc(clsUri)
                    await assert.rejects(
                        async () => await h.renameProvider.handleRenameRequest(
                            { textDocument: { uri: clsUri }, position: Position.create(0, 10), newName: 'New' },
                            h.documentManager
                        ),
                        (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidRequest
                    )
                    await h.closeDoc(clsUri)
                }
            }

            setRoots([h.rootUri, clsDirUri])
            const fileRename = await h.planRename(fnUri, 'standaloneFn', 'renamedFn')
            assertPlanned(fileRename)

            setRoots([h.rootUri, siblingDirUri])
            const siblingRename = await h.planRename(clsUri, 'Solo', 'New')
            assertPlanned(siblingRename)
            const renames = (siblingRename.workspaceEdit.documentChanges ?? []).filter((c): c is RenameFile => 'kind' in c && c.kind === 'rename')
            assert.deepStrictEqual(renames.map(r => [r.oldUri, r.newUri]), [
                [clsUri, toCanonicalFileUri(path.join(clsDir, 'New.m'))],
                [clsDirUri, toCanonicalFileUri(path.join(h.rootDir, '@New'))]
            ])
        } finally {
            await h.cleanup()
        }
    })

    it('renames @Class folder in strict deterministic order (TextDocumentEdits -> inner Class.m -> @Class dir) and seals @Class descendants in MutationPlanManager', async () => {
        const h = await createRenameHarness()
        try {
            const clsSrc = [
                'classdef MyClass',
                '    methods',
                '        function obj = MyClass()',
                '        end',
                '    end',
                '    methods (Static)',
                '        y = extStatic(x)',
                '    end',
                'end'
            ].join('\n')
            const extSrc = [
                'function y = extStatic(x)',
                '    y = x * 2;',
                'end'
            ].join('\n')
            const callerSrc = [
                'function out = useCls()',
                '    obj = MyClass();',
                '    mc = ?MyClass;',
                '    mc2 = meta.class.fromName(\'MyClass\');',
                '    out = {obj, mc, mc2};',
                'end'
            ].join('\n')

            const clsUri = await h.addDiskFile('@MyClass/MyClass.m', clsSrc, makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: path.join(h.rootDir, '@MyClass'),
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'MyClass', range: [0, 9, 0, 16] },
                        range: [0, 0, 8, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 4, 7] },
                            { name: 'methods', range: [5, 4, 7, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('MyClass', [2, 23, 2, 30], [2, 8, 3, 11], {
                                isConstructor: true,
                                outputArgs: ['obj'],
                                variableDefinitions: [makeRef(2, 17, 'obj')]
                            }),
                            makeFn('extStatic', [6, 12, 6, 21], [6, 8, 6, 24], {
                                isStaticMethod: true,
                                isPrototype: true,
                                inputArgs: ['x'],
                                outputArgs: ['y']
                            })
                        ]
                    }
                }
            }))
            const extUri = await h.addDiskFile('@MyClass/extStatic.m', extSrc, makeCodeInfo({
                classDefFolder: path.join(h.rootDir, '@MyClass'),
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('extStatic', [0, 13, 0, 22], [0, 0, 2, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 23, 'x'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(1, 8, 'x')]
                        })
                    ]
                }
            }))
            const emptyClassDir = path.join(h.rootDir, '@MyClass', 'private')
            await fs.mkdir(emptyClassDir, { recursive: true })
            const callerUri = await h.addDiskFile('useCls.m', callerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('useCls', [0, 15, 0, 21], [0, 0, 5, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'obj'), makeRef(2, 4, 'mc'), makeRef(3, 4, 'mc2'), makeRef(4, 4, 'out')],
                            variableReferences: [makeRef(4, 11, 'obj'), makeRef(4, 16, 'mc'), makeRef(4, 20, 'mc2')],
                            functionOrUnboundReferences: [makeRef(1, 10, 'MyClass'), makeRef(3, 10, 'meta.class.fromName')]
                        })
                    ]
                }
            }))

            h.resolveMap.set('MyClass', { status: 'resolved', uri: clsUri, canonicalKey: canonicalFileKey(clsUri), fsPath: tryGetNormalizedFsPath(clsUri)! })
            h.resolveMap.set('useCls', { status: 'resolved', uri: callerUri, canonicalKey: canonicalFileKey(callerUri), fsPath: tryGetNormalizedFsPath(callerUri)! })
            const res = await h.planRename(clsUri, 'MyClass', 'RenamedClass')
            assertPlanned(res)

            // Verify MutationPlanManager sealed BOTH MyClass.m AND external @MyClass/extStatic.m in the resource inventory!
            assert.ok(extUri in res.planToken.resources.files, 'Expected @MyClass/extStatic.m to be hashed in planToken.resources.files')
            assert.ok(clsUri in res.planToken.resources.files)
            assert.ok(callerUri in res.planToken.resources.files)
            assert.deepStrictEqual(res.planToken.resources.directories, [
                toCanonicalFileUri(path.join(h.rootDir, '@MyClass')),
                toCanonicalFileUri(emptyClassDir)
            ])

            // Removing an empty directory after planning changes the sealed tree and must block execution.
            assert.strictEqual((await h.mutationPlanManager.validatePlanFreshness({
                planId: res.planToken.planId,
                editDigest: res.planToken.editDigest
            })).outcome, 'fresh')
            await fs.rmdir(emptyClassDir)
            assert.deepStrictEqual(await h.mutationPlanManager.validatePlanFreshness({
                planId: res.planToken.planId,
                editDigest: res.planToken.editDigest
            }), {
                outcome: 'stale',
                reasonCode: 'directory_changed',
                affectedUris: [toCanonicalFileUri(path.join(h.rootDir, '@MyClass'))]
            })
            await fs.mkdir(emptyClassDir)

            // Verify exact documentChanges ordering:
            // 1. All TextDocumentEdits (MyClass.m classdef + ctor, useCls.m call + ?MyClass + fromName)
            // 2. Inner RenameFile (@MyClass/MyClass.m -> @MyClass/RenamedClass.m)
            // 3. Outer directory RenameFile (@MyClass -> @RenamedClass)
            const changes = res.workspaceEdit.documentChanges ?? []
            const classEdit = changes.find(c => 'textDocument' in c && c.textDocument.uri === clsUri) as TextDocumentEdit
            assert.ok(classEdit != null)
            assert.deepStrictEqual(classEdit.edits.map(edit => [
                edit.range.start.line, edit.range.start.character, edit.range.end.line, edit.range.end.character, edit.newText
            ]), [
                [2, 23, 2, 30, 'RenamedClass'],
                [0, 9, 0, 16, 'RenamedClass']
            ])
            assert.strictEqual(res.summary, 'Rename MyClass to RenamedClass (5 edit(s) across 2 file(s) and 2 file/folder rename(s))')
            const firstRenameIdx = changes.findIndex(c => 'kind' in c && c.kind === 'rename')
            assert.ok(firstRenameIdx >= 2, 'Expected TextDocumentEdits before RenameFile ops')
            const renameOps = changes.slice(firstRenameIdx) as RenameFile[]
            assert.strictEqual(renameOps.length, 2)
            assert.strictEqual(renameOps[0].oldUri, clsUri)
            assert.strictEqual(renameOps[0].newUri, toCanonicalFileUri(path.join(h.rootDir, '@MyClass', 'RenamedClass.m')))
            assert.strictEqual(renameOps[1].oldUri, toCanonicalFileUri(path.join(h.rootDir, '@MyClass')))
            assert.strictEqual(renameOps[1].newUri, toCanonicalFileUri(path.join(h.rootDir, '@RenamedClass')))

            // Verify caller edited all 3 sites (constructor call, ?MyClass, meta.class.fromName('MyClass'))
            const callerEdit = changes.find(c => 'textDocument' in c && c.textDocument.uri === callerUri) as TextDocumentEdit
            assert.ok(callerEdit != null)
            assert.strictEqual(callerEdit.edits.length, 3)

            // Verify freshness validation detects if an external file is dropped at @RenamedClass before commit!
            await fs.mkdir(path.join(h.rootDir, '@RenamedClass'), { recursive: true })
            const stale = await h.mutationPlanManager.validatePlanFreshness({
                planId: res.planToken.planId,
                editDigest: res.planToken.editDigest
            })
            assert.deepStrictEqual(stale, {
                outcome: 'stale', reasonCode: 'rename_destination_changed', affectedUris: [renameOps[1].newUri]
            })
        } finally {
            await h.cleanup()
        }
    })

    it('rejects bar.m <-> @bar/ sibling shadowing, R2025a+ disp built-in, +Class/new.m namespace shadowing, string-dispatch, and static loadobj', async () => {
        const h = await createRenameHarness()
        try {
            const fnSrc = 'function y = myFunc(x)\n    y = x;\nend\n'
            const fnUri = await h.addDiskFile('myFunc.m', fnSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('myFunc', [0, 13, 0, 19], [0, 0, 2, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 20, 'x'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(1, 8, 'x')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('myFunc', { status: 'resolved', uri: fnUri, canonicalKey: canonicalFileKey(fnUri), fsPath: tryGetNormalizedFsPath(fnUri)! })

            // Create sibling `@OtherCls/` folder -> renaming `myFunc` -> `OtherCls` MUST fail (`bar.m <-> @bar/`)
            await h.addRawDiskFile('@OtherCls/OtherCls.m', 'classdef OtherCls\nend\n')
            await h.openDoc(fnUri)

            const atShadow = await h.planRename(fnUri, [0, 14], 'OtherCls')
            assertRefused(atShadow, 'rejected')
            assert.deepStrictEqual(atShadow.collisions, [{
                kind: 'resource_conflict',
                uri: toCanonicalFileUri(path.join(h.rootDir, '@OtherCls')),
                causes: ['filesystem_shadowing']
            }])

            // R2025a+ built-in `disp` (PathResolver returns not_found, MVM `which`/`exist('disp','builtin')` catches it!)
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                entries: req.candidate === 'disp' ? ['built-in (C:\\MATLAB\\disp)'] : [],
                isBuiltin: req.candidate === 'disp',
                existCode: req.candidate === 'disp' ? 5 : 0,
                hasLoadedSimulinkModel: false
            })
            const dispRes = await h.planRename(fnUri, [0, 14], 'disp')
            assertRefused(dispRes, 'rejected')
            assert.deepStrictEqual(dispRes.collisions, [{
                kind: 'destination_conflict',
                uri: fnUri,
                cause: 'builtin_shadowing'
            }])

            // Literal string-dispatch (`feval('myFunc')`) -> rejected as a blocking site, not a name collision
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                entries: [],
                isBuiltin: false,
                existCode: 0,
                hasLoadedSimulinkModel: false
            })
            const callerSrc = 'function callDyn()\n    feval(\'myFunc\', 1);\nend\n'
            const callerUri = await h.addDiskFile('callDyn.m', callerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callDyn', [0, 9, 0, 16], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'feval')]
                        })
                    ]
                }
            }))
            const dynReject = await h.planRename(fnUri, [0, 14], 'cleanRenamedFn')
            assertRefused(dynReject, 'rejected')
            assert.strictEqual(dynReject.reasonCode, 'blocking_references')
            assert.strictEqual(dynReject.scan, 'complete')
            assert.deepStrictEqual(dynReject.collisions, [])
            assert.deepStrictEqual(dynReject.blockingSites, [{
                uri: callerUri,
                range: Range.create(1, 11, 1, 17),
                role: 'string_dispatch',
                expression: "feval('myFunc', 1)"
            }])

            // Static method: `+FooCls/clashStatic.m` namespace precedence AND bidirectional `loadobj` guard
            const clsSrc = [
                'classdef FooCls',
                '    methods (Static)',
                '        function y = okStatic(x)',
                '            y = x;',
                '        end',
                '        function obj = loadobj(s)',
                '            obj = s;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const clsUri = await h.addDiskFile('FooCls.m', clsSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'FooCls', range: [0, 9, 0, 15] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 8, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('okStatic', [2, 21, 2, 29], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: ['y'] }),
                            makeFn('loadobj', [5, 23, 5, 30], [5, 8, 7, 11], { isStaticMethod: true, inputArgs: ['s'], outputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('FooCls', { status: 'resolved', uri: clsUri, canonicalKey: canonicalFileKey(clsUri), fsPath: tryGetNormalizedFsPath(clsUri)! })
            await h.openDoc(clsUri)

            // Renaming static `loadobj` -> blocked by MatlabContractGuards
            const loadobjOld = await h.planRename(clsUri, [5, 25], 'customLoad')
            assertRefused(loadobjOld, 'unsupported')
            // Renaming `okStatic` -> `loadobj` -> blocked bidirectionally by MatlabContractGuards
            const loadobjNew = await h.planRename(clsUri, [2, 23], 'loadobj')
            assertRefused(loadobjNew, 'unsupported')

            // `+FooCls/nsClash.m` namespace precedence over `FooCls.nsClash`
            const nsUri = await h.addDiskFile('+FooCls/nsClash.m', 'function nsClash()\nend\n', makeCodeInfo({
                package: 'FooCls',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('nsClash', [0, 9, 0, 16], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('FooCls.nsClash', { status: 'resolved', uri: nsUri, canonicalKey: canonicalFileKey(nsUri), fsPath: tryGetNormalizedFsPath(nsUri)! })
            const nsRes = await h.planRename(clsUri, [2, 23], 'nsClash')
            assertRefused(nsRes, 'rejected')
            assert.deepStrictEqual(nsRes.collisions, [{
                kind: 'destination_conflict',
                uri: nsUri,
                cause: 'namespace_precedence_shadowing',
                relatedUri: clsUri
            }])
        } finally {
            await h.cleanup()
        }
    })

    it('separates mixed string-dispatch blockers from name collisions before validating the destination', async () => {
        const h = await createRenameHarness()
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
            const mixedCallerSrc = 'function caller()\n    foo(); feval(\'foo\');\nend\n'
            const callerUri = await h.addDiskFile('caller.m', mixedCallerSrc, makeCodeInfo({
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
            await h.addDiskFile('freshName.m', 'function freshName()\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('freshName', [0, 9, 0, 18], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: path.join(h.rootDir, 'foo.m') })
            await h.openDoc(fooUri)

            const expectedBlocker = [{
                uri: callerUri,
                range: Range.create(1, 18, 1, 21),
                role: 'string_dispatch',
                expression: "feval('foo')"
            }]
            for (const newName of ['freshName', 'otherName']) {
                const blocked = await h.planRename(fooUri, [0, 10], newName)
                assertRefused(blocked, 'rejected')
                assert.strictEqual(blocked.reasonCode, 'blocking_references')
                assert.strictEqual(blocked.scan, 'complete')
                assert.deepStrictEqual(blocked.collisions, [])
                assert.deepStrictEqual(blocked.blockingSites, expectedBlocker)
            }
            await assert.rejects(
                async () => await h.renameProvider.handleRenameRequest(
                    { textDocument: { uri: fooUri }, position: Position.create(0, 10), newName: 'freshName' },
                    h.documentManager
                ),
                (err: unknown) => err instanceof ResponseError &&
                    err.code === ErrorCodes.InvalidRequest &&
                    err.message === "Literal string-dispatch reference (feval('foo')) cannot be safely renamed automatically."
            )

            // Removing the literal leaves an editable direct call; the destination conflict is now checked.
            const directCallerSrc = 'function caller()\n    foo();\nend\n'
            await h.addDiskFile('caller.m', directCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'foo')]
                    })]
                }
            }))
            const collision = await h.planRename(fooUri, [0, 10], 'freshName')
            assertRefused(collision, 'rejected')
            assert.strictEqual(collision.reasonCode, 'rename_collision')
            assert.deepStrictEqual(collision.blockingSites, [])
            assert.ok(collision.collisions.length > 0)
            const retiredKinds: Record<string, true> = { string_dispatch_reference: true, run_script_reference: true }
            assert.ok(collision.collisions.every(c => !(c.kind in retiredKinds)))

            const renamed = await h.planRename(fooUri, [0, 10], 'otherName')
            assertPlanned(renamed)
        } finally {
            await h.cleanup()
        }
    })

    it('discards stale string-dispatch blockers from an invalidated attempt and plans from the final attempt', async () => {
        const h = await createRenameHarness()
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
            const callerUri = await h.addDiskFile('caller.m', 'function caller()\n    feval(\'foo\');\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'feval')]
                    })]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: path.join(h.rootDir, 'foo.m') })
            await h.openDoc(fooUri)

            let mutated = false
            const origResolve = h.pathResolver.resolvePath.bind(h.pathResolver)
            h.pathResolver.resolvePath = async (name: string) => {
                if (!mutated && name === 'foo') {
                    mutated = true
                    await h.addDiskFile('caller.m', 'function caller()\nend\n', makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('caller', [0, 9, 0, 15], [0, 0, 1, 3])]
                        }
                    }))
                    await h.workspaceIndexer.syncChangedUrisFromDisk([callerUri])
                }
                return await origResolve(name)
            }

            let attempts = 0
            const source = buildCommittedSource(h.fileInfoIndex.getEntry(fooUri), canonicalFileKey(fooUri))
            assert.ok(source != null)
            const result = await h.session.plan({
                operation: 'rename',
                target: { kind: 'position', source, position: Position.create(0, 10) },
                newName: 'freshName'
            }, h.documentManager, { onAttempt: () => { attempts++ } })
            assert.strictEqual(attempts, 2, 'Mid-attempt caller removal must trigger a second planning attempt')
            assertPlanned(result)
        } finally {
            await h.cleanup()
        }
    })

    describe('v43 grouped resource conflicts', () => {
        const addFooAndCaller = async (h: RenameTestHarness): Promise<{ fooUri: string, callerUri: string }> => {
            const fooSrc = 'function foo()\nend\n'
            const fooUri = await h.addDiskFile('foo.m', fooSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('foo', [0, 9, 0, 12], [0, 0, 1, 3])]
                }
            }))
            const callerSrc = 'function caller()\n    foo();\nend\n'
            const callerUri = await h.addDiskFile('caller.m', callerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('caller', [0, 9, 0, 15], [0, 0, 2, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'foo')]
                    })]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: tryGetNormalizedFsPath(fooUri)! })
            return { fooUri, callerUri }
        }

        const addCompetingFolders = async (h: RenameTestHarness): Promise<{ plusUri: string, atUri: string }> => {
            const plusUri = await h.addRawDiskFile('+freshName/helper.m', 'function helper()\nend\n')
            const atUri = await h.addRawDiskFile('@freshName/freshName.m', 'classdef freshName\nend\n')
            return {
                plusUri: toCanonicalFileUri(path.dirname(tryGetNormalizedFsPath(plusUri)!)),
                atUri: toCanonicalFileUri(path.dirname(tryGetNormalizedFsPath(atUri)!))
            }
        }

        it('reports both competing +freshName and @freshName folders in canonical order with filesystem_shadowing', async () => {
            const h = await createRenameHarness()
            try {
                const { fooUri, callerUri } = await addFooAndCaller(h)
                const { plusUri, atUri } = await addCompetingFolders(h)
                const fooBefore = await fs.readFile(tryGetNormalizedFsPath(fooUri)!, 'utf8')
                const callerBefore = await fs.readFile(tryGetNormalizedFsPath(callerUri)!, 'utf8')
                await h.openDoc(fooUri)

                const res = await h.planRename(fooUri, [0, 9], 'freshName')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.strictEqual(res.scan, 'complete')
                assert.deepStrictEqual(res.blockingSites, [])
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'resource_conflict', uri: plusUri, causes: ['filesystem_shadowing'] },
                    { kind: 'resource_conflict', uri: atUri, causes: ['filesystem_shadowing'] }
                ])

                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri: fooUri }, position: Position.create(0, 9), newName: 'freshName' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidRequest
                )
                assert.strictEqual(await fs.readFile(tryGetNormalizedFsPath(fooUri)!, 'utf8'), fooBefore)
                assert.strictEqual(await fs.readFile(tryGetNormalizedFsPath(callerUri)!, 'utf8'), callerBefore)
            } finally {
                await h.cleanup()
            }
        })

        it('merges destination_exists and filesystem_shadowing for a lone freshName.m using directory-entry spelling', async () => {
            const h = await createRenameHarness()
            try {
                const { fooUri } = await addFooAndCaller(h)
                const destName = process.platform === 'win32' ? 'FreshName.m' : 'freshName.m'
                const destUri = await h.addRawDiskFile(destName, 'function freshName()\nend\n')
                await h.openDoc(fooUri)

                const res = await h.planRename(fooUri, [0, 9], 'freshName')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'resource_conflict',
                    uri: destUri,
                    causes: ['destination_exists', 'filesystem_shadowing']
                }])
            } finally {
                await h.cleanup()
            }
        })

        it('places an occupied freshName.m with both causes before +freshName and @freshName', async () => {
            const h = await createRenameHarness()
            try {
                const { fooUri } = await addFooAndCaller(h)
                const fileUri = await h.addRawDiskFile('freshName.m', 'function freshName()\nend\n')
                const { plusUri, atUri } = await addCompetingFolders(h)
                await h.openDoc(fooUri)

                const res = await h.planRename(fooUri, [0, 9], 'freshName')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'resource_conflict', uri: fileUri, causes: ['destination_exists', 'filesystem_shadowing'] },
                    { kind: 'resource_conflict', uri: plusUri, causes: ['filesystem_shadowing'] },
                    { kind: 'resource_conflict', uri: atUri, causes: ['filesystem_shadowing'] }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('groups inner class file, destination class folder, and package conflicts in move order for @Old -> freshName', async () => {
            const h = await createRenameHarness()
            try {
                const oldFolder = path.join(h.rootDir, '@Old')
                const oldSrc = 'classdef Old\nend\n'
                const oldUri = await h.addDiskFile('@Old/Old.m', oldSrc, makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: oldFolder,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'Old', range: [0, 9, 0, 12] },
                            range: [0, 0, 1, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            methodsBlocks: [],
                            eventsBlocks: [],
                            enumerationsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        }
                    }
                }))
                const innerConflictUri = await h.addRawDiskFile('@Old/freshName.m', 'function freshName(obj)\nend\n')
                await h.addRawDiskFile('@freshName/freshName.m', 'classdef freshName\nend\n')
                const { plusUri, atUri } = await addCompetingFolders(h)
                h.resolveMap.set('Old', { status: 'resolved', uri: oldUri, canonicalKey: canonicalFileKey(oldUri), fsPath: tryGetNormalizedFsPath(oldUri)! })
                await h.openDoc(oldUri)

                const res = await h.planRename(oldUri, [0, 10], 'freshName')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'resource_conflict', uri: innerConflictUri, causes: ['destination_exists', 'filesystem_shadowing'] },
                    { kind: 'resource_conflict', uri: atUri, causes: ['destination_exists', 'filesystem_shadowing'] },
                    { kind: 'resource_conflict', uri: plusUri, causes: ['filesystem_shadowing'] }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('keeps ranged class member binding conflicts ahead of grouped resource conflicts and preserves case-only moves', async () => {
            for (const member of ['method', 'event', 'enumeration_member'] as const) {
                const h = await createRenameHarness()
                try {
                    const oldFolder = path.join(h.rootDir, '@Old')
                    const memberLine = member === 'method'
                        ? '        function freshName(obj)'
                        : '    freshName'
                    const memberCol = member === 'method' ? 19 : 4
                    const memberRange: RawRange = [2, memberCol, 2, memberCol + 'freshName'.length]
                    const oldSrc = [
                        'classdef Old',
                        member === 'method' ? '    methods' : member === 'event' ? '    events' : '    enumeration',
                        memberLine,
                        '    end',
                        'end'
                    ].join('\n')
                    const oldUri = await h.addDiskFile('@Old/Old.m', oldSrc, makeCodeInfo({
                        hasClassInfo: true,
                        classDefFolder: oldFolder,
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [],
                            classScope: {
                                declarationNameId: { name: 'Old', range: [0, 9, 0, 12] },
                                range: [0, 0, 4, 3],
                                isPublic: true,
                                baseClasses: [],
                                propertiesBlocks: [],
                                methodsBlocks: member === 'method' ? [{ name: 'methods', range: [1, 4, 3, 7] }] : [],
                                eventsBlocks: member === 'event' ? [{ name: 'events', range: [1, 4, 3, 7] }] : [],
                                enumerationsBlocks: member === 'enumeration_member' ? [{ name: 'enumeration', range: [1, 4, 3, 7] }] : [],
                                properties: [],
                                enumerations: member === 'enumeration_member' ? [{ name: 'freshName', range: memberRange, isPublic: true }] : [],
                                nestedScopes: member === 'method'
                                    ? [makeFn('freshName', memberRange, [2, 8, 3, 11], { inputArgs: ['obj'] })]
                                    : []
                            }
                        }
                    }))
                    const { plusUri, atUri } = await addCompetingFolders(h)
                    h.resolveMap.set('Old', { status: 'resolved', uri: oldUri, canonicalKey: canonicalFileKey(oldUri), fsPath: tryGetNormalizedFsPath(oldUri)! })
                    await h.openDoc(oldUri)

                    const res = await h.planRename(oldUri, [0, 10], 'freshName')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [
                        { kind: 'binding_conflict', bindingKind: member, uri: oldUri, range: Range.create(...memberRange) },
                        { kind: 'resource_conflict', uri: atUri, causes: ['destination_exists', 'filesystem_shadowing'] },
                        { kind: 'resource_conflict', uri: plusUri, causes: ['filesystem_shadowing'] }
                    ])
                    if (member === 'method') {
                        await assert.rejects(
                            async () => await h.renameProvider.handleRenameRequest(
                                { textDocument: { uri: oldUri }, position: Position.create(0, 10), newName: 'freshName' },
                                h.documentManager
                            ),
                            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidRequest
                        )
                    }
                } finally {
                    await h.cleanup()
                }
            }

            // Case-only class move control still plans both moves and seals fresh
            const h = await createRenameHarness()
            try {
                const oldFolder = path.join(h.rootDir, '@Old')
                const oldUri = await h.addDiskFile('@Old/Old.m', 'classdef Old\nend\n', makeCodeInfo({
                    hasClassInfo: true,
                    classDefFolder: oldFolder,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'Old', range: [0, 9, 0, 12] },
                            range: [0, 0, 1, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            methodsBlocks: [],
                            eventsBlocks: [],
                            enumerationsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: []
                        }
                    }
                }))
                h.resolveMap.set('Old', { status: 'resolved', uri: oldUri, canonicalKey: canonicalFileKey(oldUri), fsPath: tryGetNormalizedFsPath(oldUri)! })
                await h.openDoc(oldUri)
                const res = await h.planRename(oldUri, [0, 10], 'old')
                assertPlanned(res)
                assert.strictEqual((await h.mutationPlanManager.validatePlanFreshness({ planId: res.planToken.planId, editDigest: res.planToken.editDigest })).outcome, 'fresh')
            } finally {
                await h.cleanup()
            }
        })

        it('discards attempt-1 resource conflict collector state on retry without duplicating records', async () => {
            const h = await createRenameHarness()
            try {
                const { fooUri } = await addFooAndCaller(h)
                const { plusUri, atUri } = await addCompetingFolders(h)
                const attemptOneOnlyPath = path.join(tryGetNormalizedFsPath(fooUri)!, '..', 'freshName.p')
                await fs.writeFile(attemptOneOnlyPath, 'attempt one only')
                await h.openDoc(fooUri)

                let planCalls = 0
                const origPlanRename = h.renameProvider.planRename.bind(h.renameProvider)
                h.renameProvider.planRename = async (...args) => {
                    const draft = await origPlanRename(...args)
                    planCalls++
                    if (planCalls === 1) {
                        assert.ok('collisions' in draft && draft.collisions.length === 3)
                        await fs.unlink(attemptOneOnlyPath)
                        h.pathResolver.invalidateCache()
                    }
                    return draft
                }

                let attempts = 0
                const source = buildCommittedSource(h.fileInfoIndex.getEntry(fooUri), canonicalFileKey(fooUri))
                assert.ok(source != null)
                const res = await h.session.plan({
                    operation: 'rename',
                    target: { kind: 'position', source, position: Position.create(0, 9) },
                    newName: 'freshName'
                }, h.documentManager, { onAttempt: () => { attempts++ } })
                assert.strictEqual(attempts, 2, 'Resolver cache invalidation after attempt-1 validation must trigger a retry')
                assert.strictEqual(planCalls, 2)
                assertRefused(res, 'rejected')
                assert.ok('collisions' in res)
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'resource_conflict', uri: plusUri, causes: ['filesystem_shadowing'] },
                    { kind: 'resource_conflict', uri: atUri, causes: ['filesystem_shadowing'] }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('plans a case-only foo -> Foo rename with declaration/call edits and the foo.m -> Foo.m move', async () => {
            const h = await createRenameHarness()
            try {
                const { fooUri, callerUri } = await addFooAndCaller(h)
                h.probeHandler.fn = (req) => ({
                    candidate: req.candidate,
                    contextDir: req.contextDir ?? '',
                    entries: req.candidate === 'Foo' ? [`${tryGetNormalizedFsPath(fooUri)!}  % foo`] : [],
                    isBuiltin: false,
                    existCode: req.candidate === 'Foo' ? 2 : 0,
                    hasLoadedSimulinkModel: false
                })
                await h.openDoc(fooUri)

                const res = await h.planRename(fooUri, [0, 9], 'Foo')
                assertPlanned(res)
                const changes = res.workspaceEdit.documentChanges ?? []
                const edits = changes.filter((c): c is TextDocumentEdit => 'textDocument' in c)
                assert.deepStrictEqual(edits.map(e => [e.textDocument.uri, e.edits.map(edit => [edit.range, edit.newText])]), [
                    [callerUri, [[Range.create(1, 4, 1, 7), 'Foo']]],
                    [fooUri, [[Range.create(0, 9, 0, 12), 'Foo']]]
                ])
                const renames = changes.filter((c): c is RenameFile => 'kind' in c && c.kind === 'rename')
                assert.deepStrictEqual(renames, [{
                    kind: 'rename',
                    oldUri: fooUri,
                    newUri: toCanonicalFileUri(path.join(h.rootDir, 'Foo.m')),
                    options: { overwrite: false, ignoreIfExists: false }
                }])
            } finally {
                await h.cleanup()
            }
        })
    })

    describe('v50 import-precedence rename conflicts', () => {
        const addPackageFunction = async (h: RenameTestHarness, pkg: string, name: string): Promise<string> => {
            const uri = await h.addDiskFile(`+${pkg}/${name}.m`, `function ${name}()\nend\n`, makeCodeInfo({
                package: pkg,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn(name, [0, 9, 0, 9 + name.length], [0, 0, 1, 3])]
                }
            }))
            const qualified = `${pkg}.${name}`
            h.resolveMap.set(qualified, { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return uri
        }

        const addRootFunction = async (h: RenameTestHarness, name: string): Promise<string> => {
            const uri = await h.addDiskFile(`${name}.m`, `function ${name}()\nend\n`, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn(name, [0, 9, 0, 9 + name.length], [0, 0, 1, 3])]
                }
            }))
            h.resolveMap.set(name, { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return uri
        }

        const addDemoCaller = async (
            h: RenameTestHarness,
            lines: string[],
            refs: CodeInfo['globalScope']['functionOrUnboundReferences']
        ): Promise<string> => {
            const uri = await h.addDiskFile('demo.m', lines.join('\n') + '\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('demo', [0, 9, 0, 13], [0, 0, lines.length - 1, 3], {
                        functionOrUnboundReferences: refs
                    })]
                }
            }))
            h.resolveMap.set('demo', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return uri
        }

        const importRefs = (line: number, indent: number, qualified: string): CodeInfo['globalScope']['functionOrUnboundReferences'] => [
            makeRef(line, indent, 'import'),
            makeRef(line, indent + 7, qualified)
        ]

        const emptyProbe = (req: SymbolCollisionProbeRequest): SymbolCollisionProbeResult => ({
            candidate: req.candidate,
            contextDir: req.contextDir ?? '',
            entries: [],
            isBuiltin: false,
            existCode: 0,
            hasLoadedSimulinkModel: false
        })

        it('reports one destination conflict when both lookup contexts find the same built-in or loaded Simulink model', async () => {
            const h = await createRenameHarness()
            try {
                const fnUri = await addRootFunction(h, 'myHelperFunction')
                await h.openDoc(fnUri)

                h.probeHandler.fn = req => ({
                    ...emptyProbe(req),
                    entries: req.candidate === 'disp' ? ['built-in (C:\\MATLAB\\disp)'] : [],
                    isBuiltin: req.candidate === 'disp',
                    existCode: req.candidate === 'disp' ? 5 : 0
                })
                const builtinRes = await h.planRename(fnUri, [0, 12], 'disp')
                assertRefused(builtinRes, 'rejected')
                assert.deepStrictEqual(builtinRes.collisions, [{
                    kind: 'destination_conflict',
                    uri: fnUri,
                    cause: 'builtin_shadowing'
                }])

                h.probeHandler.fn = req => ({
                    ...emptyProbe(req),
                    hasLoadedSimulinkModel: req.candidate === 'slModel'
                })
                const modelRes = await h.planRename(fnUri, [0, 12], 'slModel')
                assertRefused(modelRes, 'rejected')
                assert.deepStrictEqual(modelRes.collisions, [{
                    kind: 'destination_conflict',
                    uri: fnUri,
                    cause: 'simulink_model_shadowing'
                }])
            } finally {
                await h.cleanup()
            }
        })

        it('counts repeated path probes once and distinct context paths twice', async () => {
            const h = await createRenameHarness()
            try {
                const fnUri = await addRootFunction(h, 'myHelperFunction')
                await h.openDoc(fnUri)
                const onePath = path.join(h.rootDir, 'extOne', 'taken.m')
                const twoPath = path.join(h.rootDir, 'extTwo', 'taken.m')
                await h.addRawDiskFile('extOne/taken.m', 'function taken()\nend\n')
                await h.addRawDiskFile('extTwo/taken.m', 'function taken()\nend\n')

                // 1. Only the default context finds a path -> 1 record
                h.probeHandler.fn = req => ({
                    ...emptyProbe(req),
                    entries: req.candidate === 'taken' && (req.contextDir ?? '').length === 0 ? [onePath] : []
                })
                const oneRes = await h.planRename(fnUri, [0, 12], 'taken')
                assertRefused(oneRes, 'rejected')
                assert.deepStrictEqual(oneRes.collisions, [{
                    kind: 'destination_conflict',
                    uri: fnUri,
                    cause: 'path_shadowing',
                    relatedUri: toCanonicalFileUri(onePath)
                }])

                // 2. Both contexts find the SAME path -> 1 record
                h.probeHandler.fn = req => ({
                    ...emptyProbe(req),
                    entries: req.candidate === 'taken' ? [onePath] : []
                })
                const sameRes = await h.planRename(fnUri, [0, 12], 'taken')
                assertRefused(sameRes, 'rejected')
                assert.deepStrictEqual(sameRes.collisions, [{
                    kind: 'destination_conflict',
                    uri: fnUri,
                    cause: 'path_shadowing',
                    relatedUri: toCanonicalFileUri(onePath)
                }])

                // 3. Default context and package-root context find DIFFERENT paths -> 2 records
                h.probeHandler.fn = req => ({
                    ...emptyProbe(req),
                    entries: req.candidate === 'taken'
                        ? [(req.contextDir ?? '').length > 0 ? twoPath : onePath]
                        : []
                })
                const diffRes = await h.planRename(fnUri, [0, 12], 'taken')
                assertRefused(diffRes, 'rejected')
                assert.deepStrictEqual(diffRes.collisions, [
                    {
                        kind: 'destination_conflict',
                        uri: fnUri,
                        cause: 'path_shadowing',
                        relatedUri: toCanonicalFileUri(onePath)
                    },
                    {
                        kind: 'destination_conflict',
                        uri: fnUri,
                        cause: 'path_shadowing',
                        relatedUri: toCanonicalFileUri(twoPath)
                    }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('selects one exact-import site conflict for mixed exact and wildcard imports in either order', async () => {
            for (const [first, second] of [
                ['    import package.sampleFunction', '    import package.*'],
                ['    import package.*', '    import package.sampleFunction']
            ] as const) {
                const h = await createRenameHarness()
                try {
                    const fnUri = await addPackageFunction(h, 'package', 'sampleFunction')
                    const firstQualified = first.endsWith('.*') ? 'package.*' : 'package.sampleFunction'
                    const secondQualified = second.endsWith('.*') ? 'package.*' : 'package.sampleFunction'
                    const demoUri = await addDemoCaller(h, [
                        'function demo()',
                        first,
                        second,
                        '    sampleFunction(1,2,3);',
                        '    taken();',
                        'end'
                    ], [
                        ...importRefs(1, 4, firstQualified),
                        ...importRefs(2, 4, secondQualified),
                        makeRef(3, 4, 'sampleFunction'),
                        makeRef(4, 4, 'taken')
                    ])
                    await h.openDoc(fnUri)

                    const res = await h.planRename(fnUri, [0, 12], 'taken')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [{
                        kind: 'site_conflict',
                        uri: demoUri,
                        range: Range.create(4, 4, 4, 9),
                        cause: 'step2_import_hijack'
                    }])
                } finally {
                    await h.cleanup()
                }
            }
        })

        it('preserves exact then wildcard conflict order across scopes in one mixed-import file', async () => {
            const h = await createRenameHarness()
            try {
                const fnUri = await addPackageFunction(h, 'package', 'sampleFunction')
                const demoUri = await h.addDiskFile('demo.m', [
                    'function demo()',
                    '    import package.sampleFunction',
                    '    import package.*',
                    '    sampleFunction(1,2,3);',
                    '    taken();',
                    'end',
                    'function side()',
                    '    import package.*',
                    '    taken();',
                    'end'
                ].join('\n') + '\n', makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [
                            makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                                functionOrUnboundReferences: [
                                    ...importRefs(1, 4, 'package.sampleFunction'),
                                    ...importRefs(2, 4, 'package.*'),
                                    makeRef(3, 4, 'sampleFunction'),
                                    makeRef(4, 4, 'taken')
                                ]
                            }),
                            makeFn('side', [6, 9, 6, 13], [6, 0, 9, 3], {
                                functionOrUnboundReferences: [
                                    ...importRefs(7, 4, 'package.*'),
                                    makeRef(8, 4, 'taken')
                                ]
                            })
                        ]
                    }
                }))
                h.resolveMap.set('demo', { status: 'resolved', uri: demoUri, canonicalKey: canonicalFileKey(demoUri), fsPath: tryGetNormalizedFsPath(demoUri)! })
                await h.openDoc(fnUri)

                const res = await h.planRename(fnUri, [0, 12], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'site_conflict', uri: demoUri, range: Range.create(4, 4, 4, 9), cause: 'step2_import_hijack' },
                    { kind: 'site_conflict', uri: demoUri, range: Range.create(8, 4, 8, 9), cause: 'step5_wildcard_reverse_capture' }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('reports two mixed-import sites for two calls and keeps exact-only, wildcard-only, and unedited-file controls', async () => {
            // 1. Two affected calls in one caller -> 2 distinct site conflicts
            {
                const h = await createRenameHarness()
                try {
                    const fnUri = await addPackageFunction(h, 'package', 'sampleFunction')
                    const demoUri = await addDemoCaller(h, [
                        'function demo()',
                        '    import package.sampleFunction',
                        '    import package.*',
                        '    sampleFunction(1,2,3);',
                        '    taken(); taken();',
                        'end'
                    ], [
                        ...importRefs(1, 4, 'package.sampleFunction'),
                        ...importRefs(2, 4, 'package.*'),
                        makeRef(3, 4, 'sampleFunction'),
                        makeRef(4, 4, 'taken'),
                        makeRef(4, 13, 'taken')
                    ])
                    await h.openDoc(fnUri)
                    const res = await h.planRename(fnUri, [0, 12], 'taken')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [
                        { kind: 'site_conflict', uri: demoUri, range: Range.create(4, 4, 4, 9), cause: 'step2_import_hijack' },
                        { kind: 'site_conflict', uri: demoUri, range: Range.create(4, 13, 4, 18), cause: 'step2_import_hijack' }
                    ])
                } finally {
                    await h.cleanup()
                }
            }

            // 2. Exact-only control -> 1 step2_import_hijack
            {
                const h = await createRenameHarness()
                try {
                    const fnUri = await addPackageFunction(h, 'package', 'sampleFunction')
                    const demoUri = await addDemoCaller(h, [
                        'function demo()',
                        '    import package.sampleFunction',
                        '    sampleFunction(1,2,3);',
                        '    taken();',
                        'end'
                    ], [
                        ...importRefs(1, 4, 'package.sampleFunction'),
                        makeRef(2, 4, 'sampleFunction'),
                        makeRef(3, 4, 'taken')
                    ])
                    await h.openDoc(fnUri)
                    const res = await h.planRename(fnUri, [0, 12], 'taken')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [
                        { kind: 'site_conflict', uri: demoUri, range: Range.create(3, 4, 3, 9), cause: 'step2_import_hijack' }
                    ])
                } finally {
                    await h.cleanup()
                }
            }

            // 3. Wildcard-only control -> 1 step5_wildcard_reverse_capture
            {
                const h = await createRenameHarness()
                try {
                    const fnUri = await addPackageFunction(h, 'package', 'sampleFunction')
                    const demoUri = await addDemoCaller(h, [
                        'function demo()',
                        '    import package.*',
                        '    sampleFunction(1,2,3);',
                        '    taken();',
                        'end'
                    ], [
                        ...importRefs(1, 4, 'package.*'),
                        makeRef(2, 4, 'sampleFunction'),
                        makeRef(3, 4, 'taken')
                    ])
                    await h.openDoc(fnUri)
                    const res = await h.planRename(fnUri, [0, 12], 'taken')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [
                        { kind: 'site_conflict', uri: demoUri, range: Range.create(3, 4, 3, 9), cause: 'step5_wildcard_reverse_capture' }
                    ])
                } finally {
                    await h.cleanup()
                }
            }

            // 4. Mixed-import file with NO edited call sites -> still selects exact import over wildcard
            {
                const h = await createRenameHarness()
                try {
                    const fnUri = await addPackageFunction(h, 'package', 'sampleFunction')
                    const callerUri = await addDemoCaller(h, [
                        'function demo()',
                        '    sampleFunction(1,2,3);',
                        'end'
                    ], [makeRef(1, 4, 'sampleFunction')])
                    const sideUri = await h.addDiskFile('side.m', [
                        'function side()',
                        '    import package.sampleFunction',
                        '    import package.*',
                        '    taken();',
                        'end'
                    ].join('\n') + '\n', makeCodeInfo({
                        globalScope: {
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            functionScopes: [makeFn('side', [0, 9, 0, 13], [0, 0, 4, 3], {
                                functionOrUnboundReferences: [
                                    ...importRefs(1, 4, 'package.sampleFunction'),
                                    ...importRefs(2, 4, 'package.*'),
                                    makeRef(3, 4, 'taken')
                                ]
                            })]
                        }
                    }))
                    h.resolveMap.set('side', { status: 'resolved', uri: sideUri, canonicalKey: canonicalFileKey(sideUri), fsPath: tryGetNormalizedFsPath(sideUri)! })
                    await h.openDoc(fnUri)
                    const res = await h.planRename(fnUri, [0, 12], 'taken')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [
                        { kind: 'site_conflict', uri: sideUri, range: Range.create(3, 4, 3, 9), cause: 'step2_import_hijack' }
                    ])
                    assert.ok(callerUri.length > 0)
                } finally {
                    await h.cleanup()
                }
            }
        })

        it('selects one private-static mixed-import site conflict and discards collector and projection state on retry', async () => {
            const h = await createRenameHarness()
            try {
                const privLines = [
                    'classdef PrivCls',
                    '    methods (Static, Access = private)',
                    '        function privFn()',
                    '        end',
                    '    end',
                    '    methods (Static)',
                    '        function run()',
                    '            import PrivCls.privFn',
                    '            import PrivCls.*',
                    '            privFn();',
                    '            taken();',
                    '        end',
                    '    end',
                    'end'
                ]
                const privUri = await h.addDiskFile('PrivCls.m', privLines.join('\n') + '\n', makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'PrivCls', range: [0, 9, 0, 16] },
                            range: [0, 0, 13, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            methodsBlocks: [
                                { name: 'methods', range: [1, 4, 4, 7] },
                                { name: 'methods', range: [5, 4, 12, 7] }
                            ],
                            eventsBlocks: [],
                            enumerationsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('privFn', [2, 17, 2, 23], [2, 8, 3, 11], { isStaticMethod: true, isPublic: false }),
                                makeFn('run', [6, 17, 6, 20], [6, 8, 11, 11], {
                                    isStaticMethod: true,
                                    functionOrUnboundReferences: [
                                        ...importRefs(7, 12, 'PrivCls.privFn'),
                                        ...importRefs(8, 12, 'PrivCls.*'),
                                        makeRef(9, 12, 'privFn'),
                                        makeRef(10, 12, 'taken')
                                    ]
                                })
                            ]
                        }
                    }
                }))
                h.resolveMap.set('PrivCls', { status: 'resolved', uri: privUri, canonicalKey: canonicalFileKey(privUri), fsPath: tryGetNormalizedFsPath(privUri)! })
                await h.openDoc(privUri)

                let planCalls = 0
                const origPlanRename = h.renameProvider.planRename.bind(h.renameProvider)
                h.renameProvider.planRename = async (...args) => {
                    const draft = await origPlanRename(...args)
                    planCalls++
                    if (planCalls === 1) {
                        assert.ok('collisions' in draft && draft.collisions.length === 1)
                        h.pathResolver.invalidateCache()
                    }
                    return draft
                }
                let attempts = 0
                const source = buildCommittedSource(h.fileInfoIndex.getEntry(privUri), canonicalFileKey(privUri))
                assert.ok(source != null)
                const retryRes = await h.session.plan({
                    operation: 'rename',
                    target: { kind: 'position', source, position: Position.create(2, 17) },
                    newName: 'taken'
                }, h.documentManager, { onAttempt: () => { attempts++ } })
                assert.strictEqual(attempts, 2)
                assert.strictEqual(planCalls, 2)
                assertRefused(retryRes, 'rejected')
                assert.ok('collisions' in retryRes)
                assert.deepStrictEqual(retryRes.collisions, [{
                    kind: 'site_conflict',
                    uri: privUri,
                    range: Range.create(10, 12, 10, 17),
                    cause: 'step2_import_hijack'
                }])

                // Destination conflict collector also resets across retries
                const fnUri = await addRootFunction(h, 'myHelperFunction')
                await h.openDoc(fnUri)
                h.probeHandler.fn = req => ({
                    ...emptyProbe(req),
                    isBuiltin: req.candidate === 'disp',
                    existCode: req.candidate === 'disp' ? 5 : 0
                })
                planCalls = 0
                h.renameProvider.planRename = async (...args) => {
                    const draft = await origPlanRename(...args)
                    planCalls++
                    if (planCalls === 1) {
                        assert.ok('collisions' in draft && draft.collisions.length === 1)
                        h.pathResolver.invalidateCache()
                    }
                    return draft
                }
                const fnSource = buildCommittedSource(h.fileInfoIndex.getEntry(fnUri), canonicalFileKey(fnUri))
                assert.ok(fnSource != null)
                const destRetry = await h.session.plan({
                    operation: 'rename',
                    target: { kind: 'position', source: fnSource, position: Position.create(0, 12) },
                    newName: 'disp'
                }, h.documentManager)
                assertRefused(destRetry, 'rejected')
                assert.ok('collisions' in destRetry)
                assert.deepStrictEqual(destRetry.collisions, [{
                    kind: 'destination_conflict',
                    uri: fnUri,
                    cause: 'builtin_shadowing'
                }])
            } finally {
                await h.cleanup()
            }
        })
    })

    describe('v48 class member rename conflicts', () => {
        const addExternalHoldItem = async (h: RenameTestHarness, folder: string): Promise<string> => {
            return await h.addDiskFile('@Tray/holdItem.m', 'function holdItem(obj)\nend\n', makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: folder,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn('holdItem', [0, 9, 0, 17], [0, 0, 1, 3], { inputArgs: ['obj'] })]
                }
            }))
        }

        const trayCodeInfo = (folder: string, opts: {
            ctor?: boolean
            prototype?: boolean
            abstractMethod?: boolean
            methodAccess?: 'public' | 'private_static' | 'private_instance'
        } = {}): CodeInfo => {
            const lines = ['classdef Tray']
            const methodsBlocks: Array<{ name: string, range: RawRange }> = []
            const nestedScopes: any[] = []
            if (opts.ctor === true) {
                lines.push('    methods', '        function obj = Tray()', '        end', '    end')
                methodsBlocks.push({ name: 'methods', range: [1, 4, 4, 7] })
                nestedScopes.push(makeFn('Tray', [2, 23, 2, 27], [2, 8, 3, 11], { isConstructor: true, outputArgs: ['obj'] }))
            }
            if (opts.prototype === true || opts.abstractMethod === true) {
                const abs = opts.abstractMethod === true
                lines.push(abs ? '    methods (Abstract)' : '    methods', abs ? '        taken(obj)' : '        holdItem(obj)', '    end')
                const start = lines.length - 3
                methodsBlocks.push({ name: 'methods', range: [start, 4, start + 2, 7] })
                nestedScopes.push(makeFn(abs ? 'taken' : 'holdItem', [start + 1, 8, start + 1, abs ? 13 : 16], [start + 1, 8, start + 1, abs ? 17 : 16], {
                    isPrototype: true,
                    inputArgs: ['obj']
                }))
            }
            const header = opts.methodAccess === 'private_static'
                ? '    methods (Static, Access = private)'
                : opts.methodAccess === 'private_instance'
                    ? '    methods (Access = private)'
                    : '    methods (Static)'
            lines.push(header)
            const mStart = lines.length - 1
            lines.push(opts.methodAccess === 'private_instance' ? '        function work(obj)' : '        function work()', '        end', '    end', 'end')
            methodsBlocks.push({ name: 'methods', range: [mStart, 4, mStart + 3, 7] })
            const fnLine = mStart + 1
            nestedScopes.push(makeFn('work', [fnLine, 17, fnLine, 21], [fnLine, 8, fnLine + 1, 11], {
                isStaticMethod: opts.methodAccess !== 'private_instance',
                inputArgs: opts.methodAccess === 'private_instance' ? ['obj'] : []
            }))
            const src = lines.join('\n') + '\n'
            return makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: folder,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'Tray', range: [0, 9, 0, 13] },
                        range: [0, 0, lines.length - 1, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks,
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes
                    }
                }
            })
        }

        const addTray = async (h: RenameTestHarness, opts: Parameters<typeof trayCodeInfo>[1] = {}): Promise<{ uri: string, src: string, workLine: number }> => {
            const folder = path.join(h.rootDir, '@Tray')
            const ci = trayCodeInfo(folder, opts)
            const src = [
                'classdef Tray',
                ...(opts.ctor === true ? ['    methods', '        function obj = Tray()', '        end', '    end'] : []),
                ...(opts.prototype === true || opts.abstractMethod === true
                    ? [opts.abstractMethod === true ? '    methods (Abstract)' : '    methods', opts.abstractMethod === true ? '        taken(obj)' : '        holdItem(obj)', '    end']
                    : []),
                opts.methodAccess === 'private_static'
                    ? '    methods (Static, Access = private)'
                    : opts.methodAccess === 'private_instance' ? '    methods (Access = private)' : '    methods (Static)',
                opts.methodAccess === 'private_instance' ? '        function work(obj)' : '        function work()',
                '        end',
                '    end',
                'end',
                ''
            ].join('\n')
            const uri = await h.addDiskFile('@Tray/Tray.m', src, ci)
            h.resolveMap.set('Tray', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return { uri, src, workLine: src.split('\n').findIndex(l => l.includes('function work')) }
        }

        it('refuses indexed external methods at the implementation range, rejects standard LSP rename, and seals late excluded siblings as stale', async () => {
            const h = await createRenameHarness()
            try {
                const { uri, src, workLine } = await addTray(h)
                const holdItemUri = await addExternalHoldItem(h, path.join(h.rootDir, '@Tray'))
                await h.openDoc(uri)

                const res = await h.planRename(uri, 'Tray/work', 'holdItem')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'method',
                    uri: holdItemUri,
                    range: Range.create(0, 9, 0, 17)
                }])
                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri }, position: Position.create(workLine, 18), newName: 'holdItem' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InvalidRequest
                )

                // Free name seals while unchanged
                const free = await h.planRename(uri, 'Tray/work', 'freshOp')
                assertPlanned(free)
                assert.deepStrictEqual(Object.keys(free.planToken.resources.files), [uri])
                assert.strictEqual((await h.mutationPlanManager.validatePlanFreshness({ planId: free.planToken.planId, editDigest: free.planToken.editDigest })).outcome, 'fresh')

                // Late-created excluded sibling invalidates sealing without entering the token
                configStub.resolves({
                    installPath: '',
                    matlabConnectionTiming: 'onStart',
                    indexWorkspace: true,
                    ignoredPaths: ['@Tray/laterOp.m'],
                    ignoredPathsBaseUri: h.rootDir
                } as any)
                const late = await h.planRename(uri, 'Tray/work', 'laterOp')
                assertPlanned(late)
                assert.deepStrictEqual(Object.keys(late.planToken.resources.files), [uri])
                const lateUri = await h.addRawDiskFile('@Tray/laterOp.m', 'function laterOp(obj)\nend\n')
                assert.deepStrictEqual(await h.mutationPlanManager.validatePlanFreshness({ planId: late.planToken.planId, editDigest: late.planToken.editDigest }), {
                    outcome: 'stale',
                    reasonCode: 'rename_destination_changed',
                    affectedUris: [lateUri]
                })
                assert.strictEqual(await fs.readFile(tryGetNormalizedFsPath(uri)!, 'utf8'), src)
            } finally {
                await h.cleanup()
            }
        })

        it('refuses disk-only sibling methods for public static, private static, private instance and private property members', async () => {
            for (const opts of [
                {},
                { methodAccess: 'private_static' },
                { methodAccess: 'private_instance' },
                { property: true }
            ] as const) {
                const h = await createRenameHarness()
                try {
                    configStub.resolves({
                        installPath: '',
                        matlabConnectionTiming: 'onStart',
                        indexWorkspace: true,
                        ignoredPaths: ['@Tray/holdItem.m'],
                        ignoredPathsBaseUri: h.rootDir
                    } as any)
                    const folder = path.join(h.rootDir, '@Tray')
                    const holdItemUri = await h.addRawDiskFile('@Tray/holdItem.m', 'function holdItem(obj)\nend\n')
                    let uri: string
                    let selector: string
                    if ('property' in opts) {
                        const src = 'classdef Tray\n    properties (Access = private)\n        Secret = 1\n    end\nend\n'
                        uri = await h.addDiskFile('@Tray/Tray.m', src, makeCodeInfo({
                            hasClassInfo: true,
                            classDefFolder: folder,
                            globalScope: {
                                variableDefinitions: [],
                                variableReferences: [],
                                functionOrUnboundReferences: [],
                                globals: [],
                                functionScopes: [],
                                classScope: {
                                    declarationNameId: { name: 'Tray', range: [0, 9, 0, 13] },
                                    range: [0, 0, 4, 3],
                                    isPublic: true,
                                    baseClasses: [],
                                    propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                                    methodsBlocks: [],
                                    eventsBlocks: [],
                                    enumerationsBlocks: [],
                                    properties: [{ name: 'Secret', range: [2, 8, 2, 14], isPublic: false }],
                                    enumerations: [],
                                    nestedScopes: []
                                }
                            }
                        }))
                        h.resolveMap.set('Tray', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
                        selector = 'Tray/Secret'
                    } else {
                        ;({ uri } = await addTray(h, opts))
                        selector = 'Tray/work'
                    }
                    await h.openDoc(uri)

                    const res = await h.planRename(uri, selector, 'holdItem')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [{
                        kind: 'resource_conflict',
                        uri: holdItemUri,
                        causes: ['filesystem_shadowing']
                    }])
                } finally {
                    await h.cleanup()
                }
            }
        })

        it('allows inline method renames beside ordinary class files outside @Class folders', async () => {
            const h = await createRenameHarness()
            try {
                configStub.resolves({
                    installPath: '',
                    matlabConnectionTiming: 'onStart',
                    indexWorkspace: true,
                    ignoredPaths: ['holdItem.m'],
                    ignoredPathsBaseUri: h.rootDir
                } as any)
                await h.addRawDiskFile('holdItem.m', 'function holdItem(obj)\nend\n')
                const src = 'classdef Tray\n    methods (Static)\n        function work()\n        end\n    end\nend\n'
                // Ordinary folder: no classDefFolder and no @Class parent, so no sibling method lookup applies
                const ci = trayCodeInfo('')
                ci.classDefFolder = undefined
                const uri = await h.addDiskFile('Tray.m', src, ci)
                h.resolveMap.set('Tray', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
                await h.openDoc(uri)

                const res = await h.planRename(uri, 'Tray/work', 'holdItem')
                assertPlanned(res)
                assert.strictEqual((await h.mutationPlanManager.validatePlanFreshness({ planId: res.planToken.planId, editDigest: res.planToken.editDigest })).outcome, 'fresh')
            } finally {
                await h.cleanup()
            }
        })

        it('reports one class_name binding for member renames to the class name with explicit or implicit constructors', async () => {
            for (const ctor of [true, false]) {
                const h = await createRenameHarness()
                try {
                    const { uri } = await addTray(h, { ctor })
                    await h.openDoc(uri)
                    const res = await h.planRename(uri, 'Tray/work', 'Tray')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [{
                        kind: 'binding_conflict',
                        bindingKind: 'class_name',
                        uri,
                        range: Range.create(0, 9, 0, 13)
                    }])
                } finally {
                    await h.cleanup()
                }
            }
        })

        it('prefers external implementations over prototypes and falls back to prototype-only declarations', async () => {
            const h = await createRenameHarness()
            try {
                const { uri } = await addTray(h, { prototype: true })
                const holdItemUri = await addExternalHoldItem(h, path.join(h.rootDir, '@Tray'))
                await h.openDoc(uri)
                const res = await h.planRename(uri, 'Tray/work', 'holdItem')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'method',
                    uri: holdItemUri,
                    range: Range.create(0, 9, 0, 17)
                }])
            } finally {
                await h.cleanup()
            }

            const abs = await createRenameHarness()
            try {
                const { uri } = await addTray(abs, { abstractMethod: true })
                await abs.openDoc(uri)
                const res = await abs.planRename(uri, 'Tray/work', 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'method',
                    uri,
                    range: Range.create(2, 8, 2, 13)
                }])
            } finally {
                await abs.cleanup()
            }
        })

        it('reports one property binding at the existing property identifier and keeps five accessor edits for a fresh name', async () => {
            const h = await createRenameHarness()
            try {
                const src = [
                    'classdef Box',
                    '    properties (Access = private)',
                    '        secret = 1',
                    '        hidden = 2',
                    '    end',
                    '    methods',
                    '        function v = get.hidden(obj)',
                    '            v = obj.hidden;',
                    '        end',
                    '        function obj = set.hidden(obj, v)',
                    '            obj.hidden = v;',
                    '        end',
                    '    end',
                    'end'
                ].join('\n')
                const uri = await h.addDiskFile('Box.m', src, makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'Box', range: [0, 9, 0, 12] },
                            range: [0, 0, 13, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [{ name: 'properties', range: [1, 4, 4, 7] }],
                            methodsBlocks: [{ name: 'methods', range: [5, 4, 12, 7] }],
                            eventsBlocks: [],
                            enumerationsBlocks: [],
                            properties: [
                                { name: 'secret', range: [2, 8, 2, 14], isPublic: false },
                                { name: 'hidden', range: [3, 8, 3, 14], isPublic: false }
                            ],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('get.hidden', [6, 21, 6, 31], [6, 8, 8, 11], {
                                    inputArgs: ['obj'],
                                    outputArgs: ['v'],
                                    variableDefinitions: [makeRef(6, 17, 'v'), makeRef(6, 32, 'obj'), makeRef(7, 12, 'v')],
                                    variableReferences: [makeRef(7, 16, 'obj.hidden')]
                                }),
                                makeFn('set.hidden', [9, 23, 9, 33], [9, 8, 11, 11], {
                                    inputArgs: ['obj', 'v'],
                                    outputArgs: ['obj'],
                                    variableDefinitions: [makeRef(9, 17, 'obj'), makeRef(9, 34, 'obj'), makeRef(9, 39, 'v'), makeRef(10, 12, 'obj.hidden')],
                                    variableReferences: [makeRef(9, 17, 'obj'), makeRef(9, 34, 'obj'), makeRef(9, 39, 'v'), makeRef(10, 12, 'obj.hidden'), makeRef(10, 25, 'v')]
                                })
                            ]
                        }
                    }
                }))
                h.resolveMap.set('Box', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
                await h.openDoc(uri)

                const collision = await h.planRename(uri, 'Box/secret', 'hidden')
                assertRefused(collision, 'rejected')
                assert.deepStrictEqual(collision.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'property',
                    uri,
                    range: Range.create(3, 8, 3, 14)
                }])

                const fresh = await h.planRename(uri, 'Box/hidden', 'freshProp')
                assertPlanned(fresh)
                const docEdit = fresh.workspaceEdit.documentChanges?.[0] as TextDocumentEdit
                const edited = docEdit.edits
                    .map(e => [e.range.start.line, e.range.start.character, e.range.end.character])
                    .sort((a, b) => a[0] - b[0])
                assert.deepStrictEqual(edited, [
                    [3, 8, 14],
                    [6, 25, 31],
                    [7, 20, 26],
                    [9, 27, 33],
                    [10, 16, 22]
                ])
            } finally {
                await h.cleanup()
            }
        })
    })

    describe('v47 exact import rename conflicts', () => {
        const addPackageFunction = async (h: RenameTestHarness, pkg: string, name: string): Promise<string> => {
            const uri = await h.addDiskFile(`+${pkg}/${name}.m`, `function ${name}()\nend\n`, makeCodeInfo({
                package: pkg,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn(name, [0, 9, 0, 9 + name.length], [0, 0, 1, 3])]
                }
            }))
            const qualified = `${pkg}.${name}`
            h.resolveMap.set(qualified, { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return uri
        }

        const addCallerFile = async (
            h: RenameTestHarness,
            relPath: string,
            lines: string[],
            scopes: CodeInfo['globalScope']['functionScopes'],
            globalVarDefs: CodeInfo['globalScope']['variableDefinitions'] = [],
            globalRefs: CodeInfo['globalScope']['functionOrUnboundReferences'] = []
        ): Promise<string> => {
            const uri = await h.addDiskFile(relPath, lines.join('\n') + '\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: globalVarDefs,
                    variableReferences: [],
                    functionOrUnboundReferences: globalRefs,
                    globals: [],
                    functionScopes: scopes
                }
            }))
            h.resolveMap.set(relPath.replace(/\.m$/, ''), { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return uri
        }

        const importLineRefs = (line: number, indent: number, qualified: string): CodeInfo['globalScope']['functionOrUnboundReferences'] => [
            makeRef(line, indent, 'import'),
            makeRef(line, indent + 7, qualified)
        ]

        it('reports the pre-existing direct import once regardless of import order', async () => {
            for (const [first, second, expectedLine] of [
                ['    import other.taken', '    import pkg.oldFn', 1],
                ['    import pkg.oldFn', '    import other.taken', 2]
            ] as const) {
                const h = await createRenameHarness()
                try {
                    const oldFnUri = await addPackageFunction(h, 'pkg', 'oldFn')
                    await addPackageFunction(h, 'other', 'taken')
                    const demoUri = await addCallerFile(h, 'demo.m', [
                        'function demo()',
                        first,
                        second,
                        '    oldFn(); taken(); taken();',
                        'end'
                    ], [
                        makeFn('demo', [0, 9, 0, 13], [0, 0, 4, 3], {
                            functionOrUnboundReferences: [
                                ...importLineRefs(1, 4, first.endsWith('other.taken') ? 'other.taken' : 'pkg.oldFn'),
                                ...importLineRefs(2, 4, second.endsWith('other.taken') ? 'other.taken' : 'pkg.oldFn'),
                                makeRef(3, 4, 'oldFn'),
                                makeRef(3, 13, 'taken'),
                                makeRef(3, 22, 'taken')
                            ]
                        })
                    ])
                    const beforeDemo = await fs.readFile(path.join(h.rootDir, 'demo.m'), 'utf8')
                    await h.openDoc(oldFnUri)

                    const res = await h.planRename(oldFnUri, [0, 9], 'taken')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [{
                        kind: 'binding_conflict',
                        bindingKind: 'explicit_import',
                        uri: demoUri,
                        range: Range.create(expectedLine, 17, expectedLine, 22)
                    }])
                    assert.strictEqual(await fs.readFile(path.join(h.rootDir, 'demo.m'), 'utf8'), beforeDemo)
                } finally {
                    await h.cleanup()
                }
            }
        })

        it('keeps independent variable captures in a second file alongside the disputed import', async () => {
            const h = await createRenameHarness()
            try {
                const oldFnUri = await addPackageFunction(h, 'pkg', 'oldFn')
                await addPackageFunction(h, 'other', 'taken')
                const demoUri = await addCallerFile(h, 'demo.m', [
                    'function demo()',
                    '    import other.taken',
                    '    import pkg.oldFn',
                    '    oldFn(); taken(); taken();',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 4, 3], {
                        functionOrUnboundReferences: [
                            ...importLineRefs(1, 4, 'other.taken'),
                            ...importLineRefs(2, 4, 'pkg.oldFn'),
                            makeRef(3, 4, 'oldFn'),
                            makeRef(3, 13, 'taken'),
                            makeRef(3, 22, 'taken')
                        ]
                    })
                ])
                const sideUri = await addCallerFile(h, 'side.m', [
                    'function side(taken)',
                    '    import pkg.oldFn',
                    '    oldFn(); oldFn();',
                    'end'
                ], [
                    makeFn('side', [0, 9, 0, 13], [0, 0, 3, 3], {
                        inputArgs: ['taken'],
                        variableDefinitions: [makeRef(0, 14, 'taken')],
                        variableReferences: [makeRef(0, 14, 'taken')],
                        functionOrUnboundReferences: [
                            ...importLineRefs(1, 4, 'pkg.oldFn'),
                            makeRef(2, 4, 'oldFn'),
                            makeRef(2, 13, 'oldFn')
                        ]
                    })
                ])
                await h.openDoc(oldFnUri)

                const res = await h.planRename(oldFnUri, [0, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    {
                        kind: 'binding_conflict',
                        bindingKind: 'explicit_import',
                        uri: demoUri,
                        range: Range.create(1, 17, 1, 22)
                    },
                    {
                        kind: 'binding_conflict',
                        bindingKind: 'variable',
                        uri: sideUri,
                        range: Range.create(0, 14, 0, 19)
                    },
                    {
                        kind: 'site_conflict',
                        cause: 'step1_variable_capture',
                        uri: sideUri,
                        range: Range.create(2, 4, 2, 9)
                    },
                    {
                        kind: 'site_conflict',
                        cause: 'step1_variable_capture',
                        uri: sideUri,
                        range: Range.create(2, 13, 2, 18)
                    }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('locates a nested function binding introduced by a workspace rename', async () => {
            const h = await createRenameHarness()
            try {
                const oldFnUri = await addPackageFunction(h, 'pkg', 'oldFn')
                const nestedUri = await addCallerFile(h, 'nestedCaller.m', [
                    'function demo()',
                    '    import pkg.oldFn',
                    '    oldFn();',
                    '    function taken()',
                    '    end',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                        functionOrUnboundReferences: [...importLineRefs(1, 4, 'pkg.oldFn'), makeRef(2, 4, 'oldFn')],
                        nestedScopes: [makeFn('taken', [3, 13, 3, 18], [3, 4, 4, 7], { isPublic: false })]
                    })
                ])
                await h.openDoc(oldFnUri)

                const nestedRes = await h.planRename(oldFnUri, [0, 9], 'taken')
                assertRefused(nestedRes, 'rejected')
                assert.deepStrictEqual(nestedRes.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'nested_function',
                    uri: nestedUri,
                    range: Range.create(3, 13, 3, 18)
                }])
            } finally {
                await h.cleanup()
            }
        })

        it('locates a script variable binding and edited-site captures in a workspace rename', async () => {
            const h = await createRenameHarness()
            try {
                const oldFnUri = await addPackageFunction(h, 'pkg', 'oldFn')
                const scriptUri = await addCallerFile(h, 'scriptCaller.m', [
                    'import pkg.oldFn',
                    'taken = 1;',
                    'oldFn(); oldFn();'
                ], [], [makeRef(1, 0, 'taken')], [
                    ...importLineRefs(0, 0, 'pkg.oldFn'),
                    makeRef(2, 0, 'oldFn'),
                    makeRef(2, 9, 'oldFn')
                ])
                await h.openDoc(oldFnUri)

                const scriptRes = await h.planRename(oldFnUri, [0, 9], 'taken')
                assertRefused(scriptRes, 'rejected')
                assert.deepStrictEqual(scriptRes.collisions, [
                    {
                        kind: 'binding_conflict',
                        bindingKind: 'variable',
                        uri: scriptUri,
                        range: Range.create(1, 0, 1, 5)
                    },
                    {
                        kind: 'site_conflict',
                        cause: 'step1_variable_capture',
                        uri: scriptUri,
                        range: Range.create(2, 0, 2, 5)
                    },
                    {
                        kind: 'site_conflict',
                        cause: 'step1_variable_capture',
                        uri: scriptUri,
                        range: Range.create(2, 9, 2, 14)
                    }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('reports private static import clashes, variable bindings, and edited-site captures in order', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFunction(h, 'other', 'taken')
                const privSrc = [
                    'classdef PrivCls',
                    '    methods (Static, Access = private)',
                    '        function privFn()',
                    '        end',
                    '    end',
                    '    methods (Static)',
                    '        function run(taken)',
                    '            import PrivCls.privFn',
                    '            privFn();',
                    '        end',
                    '        function otherUse()',
                    '            import PrivCls.privFn',
                    '            import other.taken',
                    '            privFn(); taken();',
                    '        end',
                    '    end',
                    'end'
                ].join('\n')
                const privUri = await h.addDiskFile('PrivCls.m', privSrc, makeCodeInfo({
                    hasClassInfo: true,
                    globalScope: {
                        variableDefinitions: [],
                        variableReferences: [],
                        functionOrUnboundReferences: [],
                        globals: [],
                        functionScopes: [],
                        classScope: {
                            declarationNameId: { name: 'PrivCls', range: [0, 9, 0, 16] },
                            range: [0, 0, 16, 3],
                            isPublic: true,
                            baseClasses: [],
                            propertiesBlocks: [],
                            methodsBlocks: [
                                { name: 'methods', range: [1, 4, 4, 7] },
                                { name: 'methods', range: [5, 4, 15, 7] }
                            ],
                            eventsBlocks: [],
                            enumerationsBlocks: [],
                            properties: [],
                            enumerations: [],
                            nestedScopes: [
                                makeFn('privFn', [2, 17, 2, 23], [2, 8, 3, 11], { isStaticMethod: true, isPublic: false }),
                                makeFn('run', [6, 17, 6, 20], [6, 8, 9, 11], {
                                    isStaticMethod: true,
                                    inputArgs: ['taken'],
                                    variableDefinitions: [makeRef(6, 21, 'taken')],
                                    variableReferences: [makeRef(6, 21, 'taken')],
                                    functionOrUnboundReferences: [
                                        ...importLineRefs(7, 12, 'PrivCls.privFn'),
                                        makeRef(8, 12, 'privFn')
                                    ]
                                }),
                                makeFn('otherUse', [10, 17, 10, 25], [10, 8, 14, 11], {
                                    isStaticMethod: true,
                                    functionOrUnboundReferences: [
                                        ...importLineRefs(11, 12, 'PrivCls.privFn'),
                                        ...importLineRefs(12, 12, 'other.taken'),
                                        makeRef(13, 12, 'privFn'),
                                        makeRef(13, 21, 'taken')
                                    ]
                                })
                            ]
                        }
                    }
                }))
                h.resolveMap.set('PrivCls', { status: 'resolved', uri: privUri, canonicalKey: canonicalFileKey(privUri), fsPath: tryGetNormalizedFsPath(privUri)! })
                await h.openDoc(privUri)

                const res = await h.planRename(privUri, [2, 17], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    {
                        kind: 'binding_conflict',
                        bindingKind: 'explicit_import',
                        uri: privUri,
                        range: Range.create(12, 25, 12, 30)
                    },
                    {
                        kind: 'binding_conflict',
                        bindingKind: 'variable',
                        uri: privUri,
                        range: Range.create(6, 21, 6, 26)
                    },
                    {
                        kind: 'site_conflict',
                        cause: 'step1_variable_capture',
                        uri: privUri,
                        range: Range.create(8, 12, 8, 18)
                    }
                ])
            } finally {
                await h.cleanup()
            }
        })

        it('resets disputed-import binding state on retry and plans freshFn edits and file move', async () => {
            const h = await createRenameHarness()
            try {
                const oldFnUri = await addPackageFunction(h, 'pkg', 'oldFn')
                await addPackageFunction(h, 'other', 'taken')
                const demoUri = await addCallerFile(h, 'demo.m', [
                    'function demo()',
                    '    import other.taken',
                    '    import pkg.oldFn',
                    '    oldFn(); taken(); taken();',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 4, 3], {
                        functionOrUnboundReferences: [
                            ...importLineRefs(1, 4, 'other.taken'),
                            ...importLineRefs(2, 4, 'pkg.oldFn'),
                            makeRef(3, 4, 'oldFn'),
                            makeRef(3, 13, 'taken'),
                            makeRef(3, 22, 'taken')
                        ]
                    })
                ])
                await h.openDoc(oldFnUri)

                let planCalls = 0
                const origPlanRename = h.renameProvider.planRename.bind(h.renameProvider)
                h.renameProvider.planRename = async (...args) => {
                    const draft = await origPlanRename(...args)
                    planCalls++
                    if (planCalls === 1) {
                        assert.ok('collisions' in draft && draft.collisions.length === 1)
                        h.pathResolver.invalidateCache()
                    }
                    return draft
                }

                let attempts = 0
                const source = buildCommittedSource(h.fileInfoIndex.getEntry(oldFnUri), canonicalFileKey(oldFnUri))
                assert.ok(source != null)
                const retryRes = await h.session.plan({
                    operation: 'rename',
                    target: { kind: 'position', source, position: Position.create(0, 9) },
                    newName: 'taken'
                }, h.documentManager, { onAttempt: () => { attempts++ } })
                assert.strictEqual(attempts, 2)
                assert.strictEqual(planCalls, 2)
                assertRefused(retryRes, 'rejected')
                assert.ok('collisions' in retryRes)
                assert.deepStrictEqual(retryRes.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'explicit_import',
                    uri: demoUri,
                    range: Range.create(1, 17, 1, 22)
                }])

                const planned = await h.planRename(oldFnUri, [0, 9], 'freshFn')
                assertPlanned(planned)
                const changes = planned.workspaceEdit.documentChanges ?? []
                const docEdits = changes.filter((c): c is TextDocumentEdit => 'textDocument' in c)
                assert.strictEqual(docEdits.length, 2)
                const editsByUri = new Map(docEdits.map(e => [e.textDocument.uri, e.edits]))
                assert.deepStrictEqual(editsByUri.get(oldFnUri)?.map(e => [e.range, e.newText]), [
                    [Range.create(0, 9, 0, 14), 'freshFn']
                ])
                assert.deepStrictEqual(editsByUri.get(demoUri)?.map(e => [e.range, e.newText]), [
                    [Range.create(3, 4, 3, 9), 'freshFn'],
                    [Range.create(2, 15, 2, 20), 'freshFn']
                ])
                const moves = changes.filter((c): c is RenameFile => 'kind' in c && c.kind === 'rename')
                assert.strictEqual(moves.length, 1)
                assert.strictEqual(moves[0].oldUri, oldFnUri)
                assert.strictEqual(moves[0].newUri, toCanonicalFileUri(path.join(h.rootDir, '+pkg', 'freshFn.m')))
            } finally {
                await h.cleanup()
            }
        })
    })

    describe('v46 binding conflicts', () => {
        const baseLines = [
            'function demo()',
            '    helper();',
            'end',
            'function helper()',
            'end',
            'function taken()',
            'end'
        ]
        const baseScopes = () => [
            makeFn('demo', [0, 9, 0, 13], [0, 0, 2, 3], {
                functionOrUnboundReferences: [makeRef(1, 4, 'helper')]
            }),
            makeFn('helper', [3, 9, 3, 15], [3, 0, 4, 3], { isPublic: false }),
            makeFn('taken', [5, 9, 5, 14], [5, 0, 6, 3], { isPublic: false })
        ]
        const addDemoFile = async (h: RenameTestHarness, lines: string[], scopes: CodeInfo['globalScope']['functionScopes']): Promise<string> => {
            const uri = await h.addDiskFile('demo.m', lines.join('\n'), makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: scopes
                }
            }))
            h.resolveMap.set('demo', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            return uri
        }
        const readDemoFile = async (h: RenameTestHarness): Promise<string> => await fs.readFile(path.join(h.rootDir, 'demo.m'), 'utf8')
        const sortedLocalEdits = (result: PublishedMutation, uri: string): Array<[number, number, number, string]> => {
            const docEdits = (result.workspaceEdit.documentChanges ?? []).filter((c): c is TextDocumentEdit => 'textDocument' in c)
            assert.deepStrictEqual(docEdits.map(e => e.textDocument), [{ uri, version: 1 }])
            return docEdits[0].edits
                .map(e => [e.range.start.line, e.range.start.character, e.range.end.character, e.newText] as [number, number, number, string])
                .sort((a, b) => a[0] - b[0] || a[1] - b[1])
        }

        it('local: reports the single local declaration at 5:9 across all affected scopes', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, baseLines, baseScopes())
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [3, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.strictEqual(res.scan, 'complete')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'local_function',
                    uri,
                    range: Range.create(5, 9, 5, 14)
                }])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('extra: appending an empty extra function yields the identical single local conflict', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [...baseLines, 'function extra()', 'end'], [
                    ...baseScopes(),
                    makeFn('extra', [7, 9, 7, 14], [7, 0, 8, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [3, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'local_function',
                    uri,
                    range: Range.create(5, 9, 5, 14)
                }])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('primary: renaming helper -> demo reports one primary declaration at 0:9', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, baseLines.slice(0, 5), baseScopes().slice(0, 2))
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [3, 9], 'demo')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'primary_function',
                    uri,
                    range: Range.create(0, 9, 0, 13)
                }])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('mixed: reports the local declaration at 5:9 plus separate bare calls at 10:4 and 10:13, keeping the first diagnostic for LSP', async () => {
            const h = await createRenameHarness()
            try {
                const lines = [
                    ...baseLines,
                    'function extra()',
                    'end',
                    'function other()',
                    '    taken(); taken();',
                    'end'
                ]
                const uri = await addDemoFile(h, lines, [
                    ...baseScopes(),
                    makeFn('extra', [7, 9, 7, 14], [7, 0, 8, 3], { isPublic: false }),
                    makeFn('other', [9, 9, 9, 14], [9, 0, 11, 3], {
                        isPublic: false,
                        functionOrUnboundReferences: [makeRef(10, 4, 'taken'), makeRef(10, 13, 'taken')]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [3, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'local_function', uri, range: Range.create(5, 9, 5, 14) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(10, 4, 10, 9) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(10, 13, 10, 18) }
                ])

                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri }, position: Position.create(3, 9), newName: 'taken' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError &&
                        err.code === ErrorCodes.InvalidRequest &&
                        err.message === 'File-local function "taken" already exists in "demo.m".'
                )
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('nested-target: nested helper -> taken reports only the sibling nested declaration at 4:13', async () => {
            const h = await createRenameHarness()
            try {
                const lines = [
                    'function demo()',
                    '    helper();',
                    '    function helper()',
                    '    end',
                    '    function taken()',
                    '    end',
                    'end',
                    'function other()',
                    '    function taken()',
                    '    end',
                    'end'
                ]
                const uri = await addDemoFile(h, lines, [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 6, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('helper', [2, 13, 2, 19], [2, 4, 3, 7], { isPublic: false }),
                            makeFn('taken', [4, 13, 4, 18], [4, 4, 5, 7], { isPublic: false })
                        ]
                    }),
                    makeFn('other', [7, 9, 7, 14], [7, 0, 10, 3], {
                        isPublic: false,
                        nestedScopes: [
                            makeFn('taken', [8, 13, 8, 18], [8, 4, 9, 7], { isPublic: false })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [1, 6], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'nested_function',
                    uri,
                    range: Range.create(4, 13, 4, 18)
                }])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('two-parents: file-level helper -> taken reports nested declarations under demo and other once each', async () => {
            const h = await createRenameHarness()
            try {
                const lines = [
                    'function demo()',
                    '    helper();',
                    '    function taken()',
                    '    end',
                    'end',
                    'function helper()',
                    'end',
                    'function other()',
                    '    function taken()',
                    '    end',
                    'end'
                ]
                const uri = await addDemoFile(h, lines, [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 4, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('taken', [2, 13, 2, 18], [2, 4, 3, 7], { isPublic: false })
                        ]
                    }),
                    makeFn('helper', [5, 9, 5, 15], [5, 0, 6, 3], { isPublic: false }),
                    makeFn('other', [7, 9, 7, 14], [7, 0, 10, 3], {
                        isPublic: false,
                        nestedScopes: [
                            makeFn('taken', [8, 13, 8, 18], [8, 4, 9, 7], { isPublic: false })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [5, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'nested_function', uri, range: Range.create(2, 13, 2, 18) },
                    { kind: 'binding_conflict', bindingKind: 'nested_function', uri, range: Range.create(8, 13, 8, 18) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('parameter: worker(x) parameter x -> taken reports the enclosing parent nested declaration at 1:13', async () => {
            const h = await createRenameHarness()
            try {
                const lines = [
                    'function demo()',
                    '    function taken()',
                    '    end',
                    '    function worker(x)',
                    '    end',
                    'end'
                ]
                const uri = await addDemoFile(h, lines, [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                        nestedScopes: [
                            makeFn('taken', [1, 13, 1, 18], [1, 4, 2, 7], { isPublic: false }),
                            makeFn('worker', [3, 13, 3, 19], [3, 4, 4, 7], {
                                isPublic: false,
                                inputArgs: ['x'],
                                variableDefinitions: [makeRef(3, 20, 'x')]
                            })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [3, 20], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'nested_function',
                    uri,
                    range: Range.create(1, 13, 1, 18)
                }])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable in nested scope: reports direct nested, every enclosing-parent nested, and top-level local declarations once each', async () => {
            const h = await createRenameHarness()
            try {
                const lines = [
                    'function demo()',
                    '    function outer()',
                    '        function taken()',
                    '        end',
                    '        function inner(x)',
                    '            function taken()',
                    '            end',
                    '        end',
                    '    end',
                    '    function taken()',
                    '    end',
                    'end',
                    'function taken()',
                    'end'
                ]
                const uri = await addDemoFile(h, lines, [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 11, 3], {
                        nestedScopes: [
                            makeFn('outer', [1, 13, 1, 18], [1, 4, 8, 7], {
                                isPublic: false,
                                nestedScopes: [
                                    makeFn('taken', [2, 17, 2, 22], [2, 8, 3, 11], { isPublic: false }),
                                    makeFn('inner', [4, 17, 4, 22], [4, 8, 7, 11], {
                                        isPublic: false,
                                        inputArgs: ['x'],
                                        variableDefinitions: [makeRef(4, 23, 'x')],
                                        nestedScopes: [
                                            makeFn('taken', [5, 21, 5, 26], [5, 12, 6, 15], { isPublic: false })
                                        ]
                                    })
                                ]
                            }),
                            makeFn('taken', [9, 13, 9, 18], [9, 4, 10, 7], { isPublic: false })
                        ]
                    }),
                    makeFn('taken', [12, 9, 12, 14], [12, 0, 13, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [4, 23], 'taken')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'nested_function', uri, range: Range.create(5, 21, 5, 26) },
                    { kind: 'binding_conflict', bindingKind: 'nested_function', uri, range: Range.create(9, 13, 9, 18) },
                    { kind: 'binding_conflict', bindingKind: 'nested_function', uri, range: Range.create(2, 17, 2, 22) },
                    { kind: 'binding_conflict', bindingKind: 'local_function', uri, range: Range.create(12, 9, 12, 14) }
                ])

                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri }, position: Position.create(4, 23), newName: 'taken' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError &&
                        err.code === ErrorCodes.InvalidRequest &&
                        err.message === 'Nested function "taken" already exists in scope "fn:4:8:inner".'
                )
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('unrelated: nested helper -> taken without a sibling conflict edits only its declaration and call site', async () => {
            const h = await createRenameHarness()
            try {
                const lines = [
                    'function demo()',
                    '    helper();',
                    '    function helper()',
                    '    end',
                    'end',
                    'function other()',
                    '    function taken()',
                    '    end',
                    'end'
                ]
                const uri = await addDemoFile(h, lines, [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 4, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('helper', [2, 13, 2, 19], [2, 4, 3, 7], { isPublic: false })
                        ]
                    }),
                    makeFn('other', [5, 9, 5, 14], [5, 0, 8, 3], {
                        isPublic: false,
                        nestedScopes: [
                            makeFn('taken', [6, 13, 6, 18], [6, 4, 7, 7], { isPublic: false })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [2, 13], 'taken')
                assertPlanned(res)
                assert.deepStrictEqual(sortedLocalEdits(res, uri), [
                    [1, 4, 10, 'taken'],
                    [2, 13, 19, 'taken']
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('retry: invalidating resolver_cache_epoch after attempt 1 still reports the single local declaration', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, baseLines, baseScopes())
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                let planCalls = 0
                const origPlanRename = h.renameProvider.planRename.bind(h.renameProvider)
                h.renameProvider.planRename = async (...args) => {
                    const draft = await origPlanRename(...args)
                    planCalls++
                    if (planCalls === 1) {
                        assert.ok('collisions' in draft && draft.collisions.length === 1)
                        h.pathResolver.invalidateCache()
                    }
                    return draft
                }

                let attempts = 0
                const source = buildCommittedSource(h.fileInfoIndex.getEntry(uri), canonicalFileKey(uri))
                assert.ok(source != null)
                const res = await h.session.plan({
                    operation: 'rename',
                    target: { kind: 'position', source, position: Position.create(3, 9) },
                    newName: 'taken'
                }, h.documentManager, { onAttempt: () => { attempts++ } })

                assert.strictEqual(attempts, 2, 'Resolver cache invalidation after attempt-1 validation must trigger a retry')
                assert.strictEqual(planCalls, 2)
                assertRefused(res, 'rejected')
                assert.ok('collisions' in res)
                assert.deepStrictEqual(res.collisions, [{
                    kind: 'binding_conflict',
                    bindingKind: 'local_function',
                    uri,
                    range: Range.create(5, 9, 5, 14)
                }])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('fresh: renaming file-level helper -> freshName edits only its declaration and call site', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, baseLines, baseScopes())
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [1, 4], 'freshName')
                assertPlanned(res)
                assert.deepStrictEqual(sortedLocalEdits(res, uri), [
                    [1, 4, 10, 'freshName'],
                    [3, 9, 15, 'freshName']
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        const addPackageFn = async (h: RenameTestHarness, pkgName: string, fnName: string): Promise<void> => {
            const src = `function ${fnName}()\nend\n`
            const uri = await h.addDiskFile(`+${pkgName}/${fnName}.m`, src, makeCodeInfo({
                package: pkgName,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [makeFn(fnName, [0, 9, 0, 9 + fnName.length], [0, 0, 1, 3])]
                }
            }))
            const qualified = `${pkgName}.${fnName}`
            h.resolveMap.set(qualified, { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
        }

        it('variable: shared child write or shared read keeps the parent binding location', async () => {
            const h = await createRenameHarness()
            try {
                // 1. Parent assignment `size = 1;` at 1:4 shared with child write `size = size + 1;`
                const writeUri = await addDemoFile(h, [
                    'function demo()',
                    '    size = 1;',
                    '    helper();',
                    '    function child1()',
                    '        size = size + 1;',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 6, 3], {
                        variableDefinitions: [makeRef(1, 4, 'size')],
                        variableReferences: [makeRef(1, 4, 'size')],
                        functionOrUnboundReferences: [makeRef(2, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [3, 13, 3, 19], [3, 4, 5, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(4, 8, 'size')],
                                variableReferences: [makeRef(4, 8, 'size'), makeRef(4, 16, 'size')]
                            })
                        ]
                    }),
                    makeFn('helper', [7, 9, 7, 15], [7, 0, 8, 3], { isPublic: false })
                ])
                const beforeWrite = await readDemoFile(h)
                await h.openDoc(writeUri)
                const writeRes = await h.planRename(writeUri, [7, 9], 'size')
                assertRefused(writeRes, 'rejected')
                assert.deepStrictEqual(writeRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: writeUri, range: Range.create(1, 4, 1, 8) }
                ])
                assert.strictEqual(await readDemoFile(h), beforeWrite)
                await h.closeDoc(writeUri)

                // 2. Parent parameter `size` at 0:14 shared with child read `y = size + 1;`
                const readUri = await addDemoFile(h, [
                    'function demo(size)',
                    '    helper();',
                    '    function child1()',
                    '        y = size + 1;',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                        inputArgs: ['size'],
                        variableDefinitions: [makeRef(0, 14, 'size')],
                        variableReferences: [makeRef(0, 14, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(3, 8, 'y')],
                                variableReferences: [makeRef(3, 8, 'y'), makeRef(3, 12, 'size')]
                            })
                        ]
                    }),
                    makeFn('helper', [6, 9, 6, 15], [6, 0, 7, 3], { isPublic: false })
                ])
                const beforeRead = await readDemoFile(h)
                await h.openDoc(readUri)
                const readRes = await h.planRename(readUri, [6, 9], 'size')
                assertRefused(readRes, 'rejected')
                assert.deepStrictEqual(readRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: readUri, range: Range.create(0, 14, 0, 18) }
                ])
                assert.strictEqual(await readDemoFile(h), beforeRead)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: child write earlier in the file than the parent definition still resolves to the parent binding', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    helper();',
                    '    function child1()',
                    '        size = size + 1;',
                    '    end',
                    '    size = 1;',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 6, 3], {
                        variableDefinitions: [makeRef(5, 4, 'size')],
                        variableReferences: [makeRef(5, 4, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(3, 8, 'size')],
                                variableReferences: [makeRef(3, 8, 'size'), makeRef(3, 16, 'size')]
                            })
                        ]
                    }),
                    makeFn('helper', [7, 9, 7, 15], [7, 0, 8, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [7, 9], 'size')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(5, 4, 5, 8) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: independent sibling assignments and sibling parameters each report two distinct bindings', async () => {
            const h = await createRenameHarness()
            try {
                // 1. Independent sibling assignments
                const assignUri = await addDemoFile(h, [
                    'function demo()',
                    '    helper();',
                    '    function child1()',
                    '        size = 1;',
                    '    end',
                    '    function child2()',
                    '        size = 2;',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 8, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(3, 8, 'size')],
                                variableReferences: [makeRef(3, 8, 'size')]
                            }),
                            makeFn('child2', [5, 13, 5, 19], [5, 4, 7, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(6, 8, 'size')],
                                variableReferences: [makeRef(6, 8, 'size')]
                            })
                        ]
                    }),
                    makeFn('helper', [9, 9, 9, 15], [9, 0, 10, 3], { isPublic: false })
                ])
                const beforeAssign = await readDemoFile(h)
                await h.openDoc(assignUri)
                const assignRes = await h.planRename(assignUri, [9, 9], 'size')
                assertRefused(assignRes, 'rejected')
                assert.deepStrictEqual(assignRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: assignUri, range: Range.create(3, 8, 3, 12) },
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: assignUri, range: Range.create(6, 8, 6, 12) }
                ])
                assert.strictEqual(await readDemoFile(h), beforeAssign)
                await h.closeDoc(assignUri)

                // 2. Independent sibling parameters
                const paramUri = await addDemoFile(h, [
                    'function demo()',
                    '    helper();',
                    '    function child1(size)',
                    '    end',
                    '    function child2(size)',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 6, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 3, 7], {
                                isPublic: false,
                                inputArgs: ['size'],
                                variableDefinitions: [makeRef(2, 20, 'size')],
                                variableReferences: [makeRef(2, 20, 'size')]
                            }),
                            makeFn('child2', [4, 13, 4, 19], [4, 4, 5, 7], {
                                isPublic: false,
                                inputArgs: ['size'],
                                variableDefinitions: [makeRef(4, 20, 'size')],
                                variableReferences: [makeRef(4, 20, 'size')]
                            })
                        ]
                    }),
                    makeFn('helper', [7, 9, 7, 15], [7, 0, 8, 3], { isPublic: false })
                ])
                const beforeParam = await readDemoFile(h)
                await h.openDoc(paramUri)
                const paramRes = await h.planRename(paramUri, [7, 9], 'size')
                assertRefused(paramRes, 'rejected')
                assert.deepStrictEqual(paramRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: paramUri, range: Range.create(2, 20, 2, 24) },
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: paramUri, range: Range.create(4, 20, 4, 24) }
                ])
                assert.strictEqual(await readDemoFile(h), beforeParam)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: function size = demo(size) reports only the earlier output identifier at 0:9', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function size = demo(size)',
                    '    helper();',
                    '    size(1);',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 16, 0, 20], [0, 0, 3, 3], {
                        inputArgs: ['size'],
                        outputArgs: ['size'],
                        variableDefinitions: [makeRef(0, 9, 'size'), makeRef(0, 21, 'size')],
                        variableReferences: [makeRef(0, 9, 'size'), makeRef(0, 21, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper'), makeRef(2, 4, 'size')]
                    }),
                    makeFn('helper', [4, 9, 4, 15], [4, 0, 5, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [4, 9], 'size')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(0, 9, 0, 13) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(2, 4, 2, 8) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('order: an earlier unqualified bare reference stays ahead of a child variable definition', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    helper();',
                    '    size(1);',
                    '    function child1()',
                    '        size = 1;',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 6, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper'), makeRef(2, 4, 'size')],
                        nestedScopes: [
                            makeFn('child1', [3, 13, 3, 19], [3, 4, 5, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(4, 8, 'size')],
                                variableReferences: [makeRef(4, 8, 'size')]
                            })
                        ]
                    }),
                    makeFn('helper', [7, 9, 7, 15], [7, 0, 8, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [7, 9], 'size')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(2, 4, 2, 8) },
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(4, 8, 4, 12) }
                ])
                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri }, position: Position.create(7, 9), newName: 'size' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError &&
                        err.code === ErrorCodes.InvalidRequest &&
                        err.message === 'Renaming "helper" to "size" would shadow existing call/reference "size" at line 3.'
                )
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('import: parent exact import and child override import report two explicit_import bindings', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFn(h, 'pkg', 'taken')
                await addPackageFn(h, 'alt', 'taken')
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    import pkg.taken',
                    '    helper();',
                    '    function child1()',
                    '        import alt.taken',
                    '        taken();',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 7, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'pkg.taken'), makeRef(2, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [3, 13, 3, 19], [3, 4, 6, 7], {
                                isPublic: false,
                                functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'alt.taken'), makeRef(5, 8, 'taken')]
                            })
                        ]
                    }),
                    makeFn('helper', [8, 9, 8, 15], [8, 0, 9, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [8, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.strictEqual(res.reasonCode, 'rename_collision')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'explicit_import', uri, range: Range.create(1, 15, 1, 20) },
                    { kind: 'binding_conflict', bindingKind: 'explicit_import', uri, range: Range.create(4, 19, 4, 24) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(5, 8, 5, 13) }
                ])
                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri }, position: Position.create(8, 9), newName: 'taken' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError &&
                        err.code === ErrorCodes.InvalidRequest &&
                        err.message.startsWith('Name "taken" collides with explicit import "pkg.taken"')
                )
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('import: multi-item import reports only the conflicting item at 1:24', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFn(h, 'pkg', 'free')
                await addPackageFn(h, 'pkg', 'taken')
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    import pkg.free pkg.taken',
                    '    helper();',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'pkg.free'), makeRef(1, 20, 'pkg.taken'), makeRef(2, 4, 'helper')]
                    }),
                    makeFn('helper', [4, 9, 4, 15], [4, 0, 5, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [4, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'explicit_import', uri, range: Range.create(1, 24, 1, 29) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('import: quoted functional import reports only the last component at 1:16', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFn(h, 'pkg', 'taken')
                const uri = await addDemoFile(h, [
                    'function demo()',
                    "    import('pkg.taken');",
                    '    helper();',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 4, 'helper')]
                    }),
                    makeFn('helper', [4, 9, 4, 15], [4, 0, 5, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [4, 9], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'explicit_import', uri, range: Range.create(1, 16, 1, 21) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('import: wildcard import with a matching package function leaves the local rename planned', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFn(h, 'pkg', 'taken')
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    import pkg.*',
                    '    helper();',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 3, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'pkg.*'), makeRef(2, 4, 'helper')]
                    }),
                    makeFn('helper', [4, 9, 4, 15], [4, 0, 5, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [4, 9], 'taken')
                assertPlanned(res)
                assert.deepStrictEqual(sortedLocalEdits(res, uri), [
                    [2, 4, 10, 'taken'],
                    [4, 9, 15, 'taken']
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: persistent, global, output, and dotted-field assignments report their defining identifier', async () => {
            const h = await createRenameHarness()
            try {
                const cases: Array<{
                    name: string
                    lines: string[]
                    demoDeclRange?: RawRange
                    demoOpts: Parameters<typeof makeFn>[3]
                    expected: Range
                }> = [
                    {
                        name: 'persistent',
                        lines: ['function demo()', '    persistent size', '    size = 1;', '    helper();', 'end'],
                        demoOpts: {
                            variableDefinitions: [makeRef(2, 4, 'size')],
                            variableReferences: [makeRef(2, 4, 'size')],
                            functionOrUnboundReferences: [makeRef(3, 4, 'helper')]
                        },
                        expected: Range.create(1, 15, 1, 19)
                    },
                    {
                        name: 'global',
                        lines: ['function demo()', '    global size', '    size = 1;', '    helper();', 'end'],
                        demoOpts: {
                            globals: ['size'],
                            variableDefinitions: [makeRef(2, 4, 'size')],
                            variableReferences: [makeRef(2, 4, 'size')],
                            functionOrUnboundReferences: [makeRef(3, 4, 'helper')]
                        },
                        expected: Range.create(1, 11, 1, 15)
                    },
                    {
                        name: 'output',
                        lines: ['function size = demo()', '    size = 1;', '    helper();', 'end'],
                        demoDeclRange: [0, 16, 0, 20],
                        demoOpts: {
                            outputArgs: ['size'],
                            variableDefinitions: [makeRef(0, 9, 'size'), makeRef(1, 4, 'size')],
                            variableReferences: [makeRef(0, 9, 'size'), makeRef(1, 4, 'size')],
                            functionOrUnboundReferences: [makeRef(2, 4, 'helper')]
                        },
                        expected: Range.create(0, 9, 0, 13)
                    },
                    {
                        name: 'field',
                        lines: ['function demo()', '    size.field = 1;', '    helper();', 'end'],
                        demoOpts: {
                            variableDefinitions: [makeRef(1, 4, 'size.field')],
                            variableReferences: [makeRef(1, 4, 'size.field')],
                            functionOrUnboundReferences: [makeRef(2, 4, 'helper')]
                        },
                        expected: Range.create(1, 4, 1, 8)
                    }
                ]
                for (const tc of cases) {
                    const helperLine = tc.lines.length
                    const uri = await addDemoFile(h, [...tc.lines, 'function helper()', 'end'], [
                        makeFn('demo', tc.demoDeclRange ?? [0, 9, 0, 13], [0, 0, helperLine - 1, 3], tc.demoOpts),
                        makeFn('helper', [helperLine, 9, helperLine, 15], [helperLine, 0, helperLine + 1, 3], { isPublic: false })
                    ])
                    const before = await readDemoFile(h)
                    await h.openDoc(uri)
                    const res = await h.planRename(uri, [helperLine, 9], 'size')
                    assertRefused(res, 'rejected')
                    assert.deepStrictEqual(res.collisions, [
                        { kind: 'binding_conflict', bindingKind: 'variable', uri, range: tc.expected }
                    ], tc.name)
                    assert.strictEqual(await readDemoFile(h), before)
                    await h.closeDoc(uri)
                }
            } finally {
                await h.cleanup()
            }
        })

        it('variable: script assignment reports the global-scope binding at 0:0', async () => {
            const h = await createRenameHarness()
            try {
                const scriptText = ['size = 1;', 'helper();', 'function helper()', 'end'].join('\n')
                const scriptUri = await h.addDiskFile('script.m', scriptText, makeCodeInfo({
                    globalScope: {
                        variableDefinitions: [makeRef(0, 0, 'size')],
                        variableReferences: [makeRef(0, 0, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 0, 'helper')],
                        globals: [],
                        functionScopes: [makeFn('helper', [2, 9, 2, 15], [2, 0, 3, 3], { isPublic: false })]
                    }
                }))
                const before = await fs.readFile(path.join(h.rootDir, 'script.m'), 'utf8')
                await h.openDoc(scriptUri)

                const res = await h.planRename(scriptUri, [2, 9], 'size')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri: scriptUri, range: Range.create(0, 0, 0, 4) }
                ])
                assert.strictEqual(await fs.readFile(path.join(h.rootDir, 'script.m'), 'utf8'), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: child parameter rename sees an enclosing parent parameter outside affectedScopes', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo(size)',
                    '    function child1(x)',
                    '        x = x + 1;',
                    '    end',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 4, 3], {
                        inputArgs: ['size'],
                        variableDefinitions: [makeRef(0, 14, 'size')],
                        variableReferences: [makeRef(0, 14, 'size')],
                        nestedScopes: [
                            makeFn('child1', [1, 13, 1, 19], [1, 4, 3, 7], {
                                isPublic: false,
                                inputArgs: ['x'],
                                variableDefinitions: [makeRef(1, 20, 'x'), makeRef(2, 8, 'x')],
                                variableReferences: [makeRef(1, 20, 'x'), makeRef(2, 8, 'x'), makeRef(2, 12, 'x')]
                            })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [1, 20], 'size')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(0, 14, 0, 18) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: child parameter size shields renaming the outer x parameter to size', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo(x)',
                    '    x = x + 1;',
                    '    function child1(size)',
                    '        size = size + 1;',
                    '    end',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                        inputArgs: ['x'],
                        variableDefinitions: [makeRef(0, 14, 'x'), makeRef(1, 4, 'x')],
                        variableReferences: [makeRef(0, 14, 'x'), makeRef(1, 4, 'x'), makeRef(1, 8, 'x')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                inputArgs: ['size'],
                                variableDefinitions: [makeRef(2, 20, 'size'), makeRef(3, 8, 'size')],
                                variableReferences: [makeRef(2, 20, 'size'), makeRef(3, 8, 'size'), makeRef(3, 16, 'size')]
                            })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [0, 14], 'size')
                assertPlanned(res)
                assert.deepStrictEqual(sortedLocalEdits(res, uri), [
                    [0, 14, 15, 'size'],
                    [1, 4, 5, 'size'],
                    [1, 8, 9, 'size']
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: read-only parent with two sibling writers owns one binding at the earliest child writer', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    disp(size);',
                    '    function child1()',
                    '        size = 1;',
                    '    end',
                    '    function child2(x)',
                    '        size = 2;',
                    '        x = x + 1;',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 9, 3], {
                        variableReferences: [makeRef(1, 9, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'disp')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(3, 8, 'size')],
                                variableReferences: [makeRef(3, 8, 'size')]
                            }),
                            makeFn('child2', [5, 13, 5, 19], [5, 4, 8, 7], {
                                isPublic: false,
                                inputArgs: ['x'],
                                variableDefinitions: [makeRef(5, 20, 'x'), makeRef(6, 8, 'size'), makeRef(7, 8, 'x')],
                                variableReferences: [makeRef(5, 20, 'x'), makeRef(6, 8, 'size'), makeRef(7, 8, 'x'), makeRef(7, 12, 'x')]
                            })
                        ]
                    }),
                    makeFn('helper', [10, 9, 10, 15], [10, 0, 11, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const helperRes = await h.planRename(uri, [10, 9], 'size')
                assertRefused(helperRes, 'rejected')
                assert.deepStrictEqual(helperRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(3, 8, 3, 12) }
                ])

                // Renaming child2's parameter x excludes child1 (and read-only demo) from affectedScopes,
                // yet the shared parent binding must still resolve to child1's `size = 1;` at 3:8.
                const paramRes = await h.planRename(uri, [5, 20], 'size')
                assertRefused(paramRes, 'rejected')
                assert.deepStrictEqual(paramRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(3, 8, 3, 12) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('variable: pure read-only parent with no definition still reports the earliest read range', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    disp(size);',
                    '    function child1(x)',
                    '        x = x + 1;',
                    '    end',
                    'end',
                    'function helper()',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                        variableReferences: [makeRef(1, 9, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'disp')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                inputArgs: ['x'],
                                variableDefinitions: [makeRef(2, 20, 'x'), makeRef(3, 8, 'x')],
                                variableReferences: [makeRef(2, 20, 'x'), makeRef(3, 8, 'x'), makeRef(3, 12, 'x')]
                            })
                        ]
                    }),
                    makeFn('helper', [6, 9, 6, 15], [6, 0, 7, 3], { isPublic: false })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const helperRes = await h.planRename(uri, [6, 9], 'size')
                assertRefused(helperRes, 'rejected')
                assert.deepStrictEqual(helperRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(1, 9, 1, 13) }
                ])

                const paramRes = await h.planRename(uri, [2, 20], 'size')
                assertRefused(paramRes, 'rejected')
                assert.deepStrictEqual(paramRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(1, 9, 1, 13) }
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('import: child parameter rename inherits a parent exact import on R2019b+ but not on pre-R2019b', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFn(h, 'pkg', 'taken')
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    import pkg.taken',
                    '    function child1(x)',
                    '        x = x + 1;',
                    '    end',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 5, 3], {
                        functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'pkg.taken')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 4, 7], {
                                isPublic: false,
                                inputArgs: ['x'],
                                variableDefinitions: [makeRef(2, 20, 'x'), makeRef(3, 8, 'x')],
                                variableReferences: [makeRef(2, 20, 'x'), makeRef(3, 8, 'x'), makeRef(3, 12, 'x')]
                            })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const modernRes = await h.planRename(uri, [2, 20], 'taken')
                assertRefused(modernRes, 'rejected')
                assert.deepStrictEqual(modernRes.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'explicit_import', uri, range: Range.create(1, 15, 1, 20) }
                ])

                h.envInfo.value = {
                    namelengthmax: 63,
                    keywords: DEFAULT_MATLAB_KEYWORDS,
                    matlabRelease: 'R2019a',
                    isR2019bOrLater: false,
                    isR2026aOrLater: false
                }
                const legacyRes = await h.planRename(uri, [2, 20], 'taken')
                assertPlanned(legacyRes)
                assert.deepStrictEqual(sortedLocalEdits(legacyRes, uri), [
                    [2, 20, 21, 'taken'],
                    [3, 8, 9, 'taken'],
                    [3, 12, 13, 'taken']
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('import: pre-R2019b outer variable rename hitting a nested exact import reports explicit_import binding_conflict', async () => {
            const h = await createRenameHarness()
            try {
                await addPackageFn(h, 'pkg', 'taken')
                h.envInfo.value = {
                    namelengthmax: 63,
                    keywords: DEFAULT_MATLAB_KEYWORDS,
                    matlabRelease: 'R2019a',
                    isR2019bOrLater: false,
                    isR2026aOrLater: false
                }
                const uri = await addDemoFile(h, [
                    'function demo()',
                    '    x = 42;',
                    '    function inner()',
                    '        import pkg.taken',
                    '        y = taken();',
                    '    end',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 6, 3], {
                        variableDefinitions: [makeRef(1, 4, 'x')],
                        variableReferences: [makeRef(1, 4, 'x')],
                        nestedScopes: [
                            makeFn('inner', [2, 13, 2, 18], [2, 4, 5, 7], {
                                isPublic: false,
                                variableDefinitions: [makeRef(4, 8, 'y')],
                                variableReferences: [makeRef(4, 8, 'y')],
                                functionOrUnboundReferences: [makeRef(3, 8, 'import'), makeRef(3, 15, 'pkg.taken'), makeRef(4, 12, 'taken')]
                            })
                        ]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                const res = await h.planRename(uri, [1, 4], 'taken')
                assertRefused(res, 'rejected')
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'explicit_import', uri, range: Range.create(3, 19, 3, 24) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(4, 12, 4, 17) }
                ])
                await assert.rejects(
                    async () => await h.renameProvider.handleRenameRequest(
                        { textDocument: { uri }, position: Position.create(1, 4), newName: 'taken' },
                        h.documentManager
                    ),
                    (err: unknown) => err instanceof ResponseError &&
                        err.code === ErrorCodes.InvalidRequest &&
                        err.message === 'Name "taken" collides with explicit import "pkg.taken" in scope "fn:2:4:inner".'
                )
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })

        it('retry: invalidating resolver_cache_epoch does not leak or duplicate variable and bare-reference collisions', async () => {
            const h = await createRenameHarness()
            try {
                const uri = await addDemoFile(h, [
                    'function demo(size)',
                    '    helper();',
                    '    function child1()',
                    '    end',
                    '    function child2()',
                    '    end',
                    '    function child3()',
                    '    end',
                    '    function child4()',
                    '    end',
                    'end',
                    'function helper()',
                    'end',
                    'function other()',
                    '    size(1); size(2);',
                    'end'
                ], [
                    makeFn('demo', [0, 9, 0, 13], [0, 0, 10, 3], {
                        inputArgs: ['size'],
                        variableDefinitions: [makeRef(0, 14, 'size')],
                        variableReferences: [makeRef(0, 14, 'size')],
                        functionOrUnboundReferences: [makeRef(1, 4, 'helper')],
                        nestedScopes: [
                            makeFn('child1', [2, 13, 2, 19], [2, 4, 3, 7], { isPublic: false }),
                            makeFn('child2', [4, 13, 4, 19], [4, 4, 5, 7], { isPublic: false }),
                            makeFn('child3', [6, 13, 6, 19], [6, 4, 7, 7], { isPublic: false }),
                            makeFn('child4', [8, 13, 8, 19], [8, 4, 9, 7], { isPublic: false })
                        ]
                    }),
                    makeFn('helper', [11, 9, 11, 15], [11, 0, 12, 3], { isPublic: false }),
                    makeFn('other', [13, 9, 13, 14], [13, 0, 15, 3], {
                        isPublic: false,
                        functionOrUnboundReferences: [makeRef(14, 4, 'size'), makeRef(14, 13, 'size')]
                    })
                ])
                const before = await readDemoFile(h)
                await h.openDoc(uri)

                let planCalls = 0
                const origPlanRename = h.renameProvider.planRename.bind(h.renameProvider)
                h.renameProvider.planRename = async (...args) => {
                    const draft = await origPlanRename(...args)
                    planCalls++
                    if (planCalls === 1) {
                        assert.ok('collisions' in draft && draft.collisions.length === 3)
                        h.pathResolver.invalidateCache()
                    }
                    return draft
                }

                let attempts = 0
                const source = buildCommittedSource(h.fileInfoIndex.getEntry(uri), canonicalFileKey(uri))
                assert.ok(source != null)
                const res = await h.session.plan({
                    operation: 'rename',
                    target: { kind: 'position', source, position: Position.create(11, 9) },
                    newName: 'size'
                }, h.documentManager, { onAttempt: () => { attempts++ } })

                assert.strictEqual(attempts, 2)
                assert.strictEqual(planCalls, 2)
                assertRefused(res, 'rejected')
                assert.ok('collisions' in res)
                assert.deepStrictEqual(res.collisions, [
                    { kind: 'binding_conflict', bindingKind: 'variable', uri, range: Range.create(0, 14, 0, 18) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(14, 4, 14, 8) },
                    { kind: 'site_conflict', cause: 'shadows_bare_reference', uri, range: Range.create(14, 13, 14, 17) }
                ])
                assert.strictEqual(await readDemoFile(h), before)

                const fresh = await h.planRename(uri, [1, 4], 'freshName')
                assertPlanned(fresh)
                assert.deepStrictEqual(sortedLocalEdits(fresh, uri), [
                    [1, 4, 10, 'freshName'],
                    [11, 9, 15, 'freshName']
                ])
                assert.strictEqual(await readDemoFile(h), before)
            } finally {
                await h.cleanup()
            }
        })
    })

    it('enforces exact MathWorks 10-step caller precedence: rejects captures (Steps 1-10) AND accepts legal Step 2 exact & Step 5 wildcard outranking lower tiers', async () => {
        const h = await createRenameHarness()
        try {
            // Package target `+pkg/oldFn.m`
            const fnSrc = 'function y = oldFn(x)\n    y = x + 1;\nend\n'
            const fnUri = await h.addDiskFile('+pkg/oldFn.m', fnSrc, makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('oldFn', [0, 13, 0, 18], [0, 0, 2, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 19, 'x'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(1, 8, 'x')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('pkg.oldFn', { status: 'resolved', uri: fnUri, canonicalKey: canonicalFileKey(fnUri), fsPath: tryGetNormalizedFsPath(fnUri)! })
            await h.openDoc(fnUri)

            // Caller with `import pkg.oldFn` AND a `private/newFn.m` (Step 6) AND local function `newFn` (Step 4, uncalled in exactCaller)
            // Step 2 exact import (`import pkg.newFn`) LEGALLY outranks Step 4 local fn, Step 6 private/newFn.m, and Step 10 built-in!
            await h.addRawDiskFile('exactDir/private/newFn.m', 'function y = newFn(x)\n    y = -x;\nend\n')
            const exactCallerSrc = [
                'function y = exactCaller(a)',
                '    import pkg.oldFn',
                '    y = oldFn(a);',
                'end',
                'function z = newFn(b)',
                '    z = b;',
                'end'
            ].join('\n')
            const exactCallerUri = await h.addDiskFile('exactDir/exactCaller.m', exactCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('exactCaller', [0, 13, 0, 24], [0, 0, 3, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 25, 'a'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(2, 14, 'a')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'oldFn')]
                        }),
                        makeFn('newFn', [4, 13, 4, 18], [4, 0, 6, 3], {
                            isPublic: false,
                            inputArgs: ['b'],
                            outputArgs: ['z']
                        })
                    ]
                }
            }))
            h.resolveMap.set('exactCaller', { status: 'resolved', uri: exactCallerUri, canonicalKey: canonicalFileKey(exactCallerUri), fsPath: tryGetNormalizedFsPath(exactCallerUri)! })

            // Caller with `import pkg.*` AND `private/newFn.m` (Step 6) -> Step 5 wildcard LEGALLY outranks Step 6 private/!
            await h.addRawDiskFile('wcDir/private/newFn.m', 'function y = newFn(x)\n    y = -x;\nend\n')
            const wcCallerSrc = [
                'function y = wcCaller(a)',
                '    import pkg.*',
                '    y = oldFn(a);',
                'end'
            ].join('\n')
            const wcCallerUri = await h.addDiskFile('wcDir/wcCaller.m', wcCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('wcCaller', [0, 13, 0, 21], [0, 0, 3, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 22, 'a'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(2, 14, 'a')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'oldFn')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('wcCaller', { status: 'resolved', uri: wcCallerUri, canonicalKey: canonicalFileKey(wcCallerUri), fsPath: tryGetNormalizedFsPath(wcCallerUri)! })

            // Both Step 2 exact & Step 5 wildcard outrank Step 6 `private/newFn.m` -> ACCEPTED!
            const legalAccept = await h.planRename(fnUri, [0, 14], 'newFn')
            assertPlanned(legalAccept)

            // Now add a Step 5 reverse wildcard hijack: unrelated file with `import pkg.*` already calling bare `newFn()`!
            const revWildcardSrc = [
                'function y = revWildcard()',
                '    import pkg.*',
                '    y = newFn(42);',
                'end'
            ].join('\n')
            await h.addDiskFile('revDir/revWildcard.m', revWildcardSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('revWildcard', [0, 13, 0, 24], [0, 0, 3, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'newFn')]
                        })
                    ]
                }
            }))
            const revReject = await h.planRename(fnUri, [0, 14], 'newFn')
            assertRefused(revReject, 'rejected')
            assert.ok(revReject.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step5_wildcard_reverse_capture'))

            // Now test root function `rootFn.m` captured at Step 6 (`private/`), Step 7 (object method), Step 8 (Simulink), & pre-R2026a `@Class`
            const rootFnSrc = 'function y = rootFn(a)\n    y = a;\nend\n'
            const rootFnUri = await h.addDiskFile('lib/rootFn.m', rootFnSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('rootFn', [0, 13, 0, 19], [0, 0, 2, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['y']
                        })
                    ]
                }
            }))
            h.resolveMap.set('rootFn', { status: 'resolved', uri: rootFnUri, canonicalKey: canonicalFileKey(rootFnUri), fsPath: tryGetNormalizedFsPath(rootFnUri)! })
            const bareCallerSrc = 'function y = bareCaller(obj)\n    y = rootFn(obj);\nend\n'
            const bareCallerUri = await h.addDiskFile('app/bareCaller.m', bareCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('bareCaller', [0, 13, 0, 23], [0, 0, 2, 3], {
                            inputArgs: ['obj'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 24, 'obj'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(1, 15, 'obj')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'rootFn')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('bareCaller', { status: 'resolved', uri: bareCallerUri, canonicalKey: canonicalFileKey(bareCallerUri), fsPath: tryGetNormalizedFsPath(bareCallerUri)! })
            await h.openDoc(rootFnUri)

            // Step 6 private/ capture
            await h.addRawDiskFile('app/private/privTarget.m', 'function y = privTarget(a)\n    y = a;\nend\n')
            const step6 = await h.planRename(rootFnUri, [0, 14], 'privTarget')
            assertRefused(step6, 'rejected')
            assert.ok(step6.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step6_private_function_capture'))

            // Preserve percent signs in the method path before the MATLAB annotation.
            const methodPath = path.join(h.rootDir, '100%complete', '@Widget', 'objMethod.m')
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                entries: req.candidate === 'objMethod' ? [`${methodPath}  % Widget method`] : [],
                isBuiltin: false,
                existCode: 0,
                hasLoadedSimulinkModel: false
            })
            const step7 = await h.planRename(rootFnUri, [0, 14], 'objMethod')
            assertRefused(step7, 'rejected')
            const methodCapture = step7.collisions.find(c => c.kind === 'site_conflict' && c.cause === 'step7_object_function_capture')
            assert.ok(methodCapture != null && 'relatedUri' in methodCapture)
            assert.strictEqual(methodCapture.relatedUri, toCanonicalFileUri(methodPath))

            // Step 8 loaded Simulink model capture
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                entries: [],
                isBuiltin: false,
                existCode: 0,
                hasLoadedSimulinkModel: req.candidate === 'slModel'
            })
            const step8 = await h.planRename(rootFnUri, [0, 14], 'slModel')
            assertRefused(step8, 'rejected')
            assert.ok(step8.collisions.some(c =>
                (c.kind === 'destination_conflict' && c.cause === 'simulink_model_shadowing') ||
                (c.kind === 'site_conflict' && c.cause === 'step8_simulink_model_capture')
            ))

            // Step 10 pre-R2026a `@Class` precedence
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2025b',
                isR2019bOrLater: true,
                isR2026aOrLater: false
            }
            const oldStyleClassPath = process.platform === 'win32'
                ? 'C:\\other\\@OldStyleCls\\OldStyleCls.m'
                : '/other/@OldStyleCls/OldStyleCls.m'
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                entries: req.candidate === 'OldStyleCls' ? [`${oldStyleClassPath}  % OldStyleCls constructor`] : [],
                isBuiltin: false,
                existCode: 2,
                hasLoadedSimulinkModel: false
            })
            const pre26a = await h.planRename(rootFnUri, [0, 14], 'OldStyleCls')
            assertRefused(pre26a, 'rejected')
            assert.ok(pre26a.collisions.some(c =>
                (c.kind === 'destination_conflict' || c.kind === 'site_conflict') && c.cause === 'pre_r2026a_class_precedence'
            ))
        } finally {
            await h.cleanup()
        }
    })

    it('requires versioned edits for standard textDocument/rename and resource support only for moves', async () => {
        const h = await createRenameHarness()
        try {
            const src = [
                'function y = pubFn(localArg)',
                '    y = localArg + 1;',
                'end'
            ].join('\n')
            const uri = await h.addDiskFile('pubFn.m', src, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('pubFn', [0, 13, 0, 18], [0, 0, 2, 3], {
                            inputArgs: ['localArg'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 19, 'localArg'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 19, 'localArg'), makeRef(1, 4, 'y'), makeRef(1, 8, 'localArg')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('pubFn', { status: 'resolved', uri, canonicalKey: canonicalFileKey(uri), fsPath: tryGetNormalizedFsPath(uri)! })
            const doc = await h.openDoc(uri, src, 7)
            const renameLocal = async () => await h.renameProvider.handleRenameRequest(
                { textDocument: { uri }, position: Position.create(0, 20), newName: 'renamedArg' },
                h.documentManager
            )
            const renameFile = async () => await h.renameProvider.handleRenameRequest(
                { textDocument: { uri }, position: Position.create(0, 14), newName: 'renamedPubFn' },
                h.documentManager
            )
            const invalidRequest = (err: unknown): boolean => err instanceof ResponseError && err.code === ErrorCodes.InvalidRequest

            ClientCapabilitiesManager.initialize({ workspace: { workspaceEdit: { documentChanges: false } } })
            await assert.rejects(renameLocal, invalidRequest)
            await assert.rejects(renameFile, invalidRequest)

            ClientCapabilitiesManager.initialize({ workspace: { workspaceEdit: { documentChanges: true } } })
            await assert.rejects(renameFile, invalidRequest)
            const localEdit = await renameLocal()
            assert.deepStrictEqual(Object.keys(localEdit ?? {}), ['documentChanges'])
            const [change] = localEdit?.documentChanges as TextDocumentEdit[]
            assert.deepStrictEqual(change.textDocument, { uri, version: doc.version })
            assert.strictEqual(change.edits.length, 2)
        } finally {
            await h.cleanup()
        }
    })

    it('supports genuine case-only @Class rename on case-insensitive volumes, updates inherited Sub.baseStatic(), and blocks TestCase / functiontests / untyped receiver static calls', async () => {
        const h = await createRenameHarness()
        try {
            // 1. Genuine case-only `@CaseCls` -> `@caseCls` with bare caller in same parent dir
            const caseClsSrc = [
                'classdef CaseCls',
                '    methods',
                '        function obj = CaseCls()',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const caseClsUri = await h.addDiskFile('@CaseCls/CaseCls.m', caseClsSrc, makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: path.join(h.rootDir, '@CaseCls'),
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'CaseCls', range: [0, 9, 0, 16] },
                        range: [0, 0, 5, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 4, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('CaseCls', [2, 23, 2, 30], [2, 8, 3, 11], {
                                isConstructor: true,
                                outputArgs: ['obj'],
                                variableDefinitions: [makeRef(2, 17, 'obj')],
                                variableReferences: [makeRef(2, 17, 'obj')]
                            })
                        ]
                    }
                }
            }))
            const caseCallerSrc = 'function o = makeCase()\n    o = CaseCls();\nend\n'
            const caseCallerUri = await h.addDiskFile('makeCase.m', caseCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('makeCase', [0, 13, 0, 21], [0, 0, 2, 3], {
                            outputArgs: ['o'],
                            variableDefinitions: [makeRef(0, 9, 'o'), makeRef(1, 4, 'o')],
                            variableReferences: [makeRef(0, 9, 'o'), makeRef(1, 4, 'o')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'CaseCls')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('CaseCls', { status: 'resolved', uri: caseClsUri, canonicalKey: canonicalFileKey(caseClsUri), fsPath: tryGetNormalizedFsPath(caseClsUri)! })
            h.resolveMap.set('makeCase', { status: 'resolved', uri: caseCallerUri, canonicalKey: canonicalFileKey(caseCallerUri), fsPath: tryGetNormalizedFsPath(caseCallerUri)! })
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                // Simulate Windows case-insensitive `which('caseCls', '-all')` returning `@CaseCls/CaseCls.m`!
                entries: req.candidate.toLowerCase() === 'casecls' ? [`${tryGetNormalizedFsPath(caseClsUri)!}  % CaseCls constructor`] : [],
                isBuiltin: false,
                existCode: req.candidate.toLowerCase() === 'casecls' ? 2 : 0,
                hasLoadedSimulinkModel: false
            })
            await h.openDoc(caseClsUri)

            const caseRes = await h.planRename(caseClsUri, [0, 11], 'caseCls')
            assertPlanned(caseRes)

            // 2. Inherited static method `SubCls.baseStatic()` updates both `BaseCls` and `SubCls` call,
            //    while untyped receiver `obj.baseStatic()` downgrades to `partial`!
            h.probeHandler.fn = (req) => ({
                candidate: req.candidate,
                contextDir: req.contextDir ?? '',
                entries: [],
                isBuiltin: false,
                existCode: 0,
                hasLoadedSimulinkModel: false
            })
            const baseSrc = [
                'classdef BaseCls',
                '    methods (Static)',
                '        function y = baseStatic(x)',
                '            y = x + 1;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const subSrc = 'classdef SubCls < BaseCls\nend\n'
            const callSubSrc = 'function y = callSub()\n    y = SubCls.baseStatic(3);\nend\n'
            const baseUri = await h.addDiskFile('BaseCls.m', baseSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'BaseCls', range: [0, 9, 0, 16] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('baseStatic', [2, 21, 2, 31], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: ['y'] })
                        ]
                    }
                }
            }))
            const subUri = await h.addDiskFile('SubCls.m', subSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubCls', range: [0, 9, 0, 15] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'BaseCls', range: [0, 18, 0, 25] }],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            const callSubUri = await h.addDiskFile('callSub.m', callSubSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callSub', [0, 13, 0, 20], [0, 0, 2, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(1, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'SubCls.baseStatic')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('BaseCls', { status: 'resolved', uri: baseUri, canonicalKey: canonicalFileKey(baseUri), fsPath: tryGetNormalizedFsPath(baseUri)! })
            h.resolveMap.set('SubCls', { status: 'resolved', uri: subUri, canonicalKey: canonicalFileKey(subUri), fsPath: tryGetNormalizedFsPath(subUri)! })
            await h.openDoc(baseUri)

            const staticOk = await h.planRename(baseUri, [2, 23], 'baseStaticV2')
            assertPlanned(staticOk)
            const editedUris = (staticOk.workspaceEdit.documentChanges ?? [])
                .filter((c): c is TextDocumentEdit => 'textDocument' in c)
                .map(c => c.textDocument.uri)
            assert.ok(editedUris.includes(baseUri))
            assert.ok(editedUris.includes(callSubUri))

            // Add untyped receiver `obj.baseStatic(3)` -> MUST refuse (`partial`)!
            const dynRecvSrc = 'function y = callObj(obj)\n    y = obj.baseStatic(3);\nend\n'
            await h.addDiskFile('callObj.m', dynRecvSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callObj', [0, 13, 0, 20], [0, 0, 2, 3], {
                            inputArgs: ['obj'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 21, 'obj'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 21, 'obj'), makeRef(1, 4, 'y'), makeRef(1, 8, 'obj.baseStatic')]
                        })
                    ]
                }
            }))
            const staticPartial = await h.planRename(baseUri, [2, 23], 'baseStaticV2')
            assertRefused(staticPartial, 'partial')
            assert.ok(staticPartial.unresolvedCandidates.length > 0)

            // 3. Function-based unit test (`functiontests(localfunctions)`) & class-based unit test (`TestCase`) refused
            const fnTestSrc = 'function tests = myFuncTest()\n    tests = functiontests(localfunctions);\nend\n'
            const fnTestUri = await h.addDiskFile('myFuncTest.m', fnTestSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('myFuncTest', [0, 17, 0, 27], [0, 0, 2, 3], {
                            outputArgs: ['tests'],
                            functionOrUnboundReferences: [makeRef(1, 12, 'functiontests'), makeRef(1, 26, 'localfunctions')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('myFuncTest', { status: 'resolved', uri: fnTestUri, canonicalKey: canonicalFileKey(fnTestUri), fsPath: tryGetNormalizedFsPath(fnTestUri)! })
            await h.openDoc(fnTestUri)
            const fnTestRes = await h.planRename(fnTestUri, [0, 19], 'myFuncTestV2')
            assertRefused(fnTestRes, 'unsupported')

            h.externalMetaMap.set('matlab.unittest.TestCase', {
                name: 'matlab.unittest.TestCase',
                directSuperclasses: [],
                abstractMethods: [],
                abstractProperties: [],
                methods: [],
                properties: [],
                isSealed: false,
                allowedSubclasses: 'unrestricted'
            })
            const tcSrc = 'classdef MyUnitTest < matlab.unittest.TestCase\nend\n'
            const tcUri = await h.addDiskFile('MyUnitTest.m', tcSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'MyUnitTest', range: [0, 9, 0, 19] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'matlab.unittest.TestCase', range: [0, 22, 0, 46] }],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            h.resolveMap.set('MyUnitTest', { status: 'resolved', uri: tcUri, canonicalKey: canonicalFileKey(tcUri), fsPath: tryGetNormalizedFsPath(tcUri)! })
            await h.openDoc(tcUri)
            const tcRes = await h.planRename(tcUri, [0, 11], 'MyUnitTestV2')
            assertRefused(tcRes, 'unsupported')
        } finally {
            await h.cleanup()
        }
    })

    it('distinguishes struct dynamic-field LHS/value-context accesses from void/lambda dynamic calls for zero-output static methods', async () => {
        const h = await createRenameHarness()
        try {
            const valSrc = [
                'classdef ValCls',
                '    methods (Static)',
                '        function checkScalar(x)',
                '            assert(isscalar(x));',
                '        end',
                '        function y = getScalar(x)',
                '            y = x;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const valUri = await h.addDiskFile('ValCls.m', valSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ValCls', range: [0, 9, 0, 15] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 8, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('checkScalar', [2, 17, 2, 28], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] }),
                            makeFn('getScalar', [5, 21, 5, 30], [5, 8, 7, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: ['y'] })
                        ]
                    }
                }
            }))
            // File with struct dynamic-field LHS & value-producing accesses (just like jam-da's cache.m!)
            const structSrc = [
                'function out = useStruct(s, k)',
                '    s.(k) = 1;',
                '    s.(k).hits = 2;',
                '    v = s.(k);',
                '    out = dispVal(s.(k));',
                'end'
            ].join('\n')
            await h.addDiskFile('useStruct.m', structSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('useStruct', [0, 15, 0, 24], [0, 0, 5, 3], {
                            inputArgs: ['s', 'k'],
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(0, 25, 's'), makeRef(0, 28, 'k'), makeRef(3, 4, 'v'), makeRef(4, 4, 'out')],
                            variableReferences: [
                                makeRef(0, 9, 'out'), makeRef(0, 25, 's'), makeRef(0, 28, 'k'),
                                makeRef(1, 4, 's'), makeRef(1, 7, 'k'),
                                makeRef(2, 4, 's'), makeRef(2, 7, 'k'),
                                makeRef(3, 4, 'v'), makeRef(3, 8, 's'), makeRef(3, 11, 'k'),
                                makeRef(4, 4, 'out'), makeRef(4, 18, 's'), makeRef(4, 21, 'k')
                            ],
                            functionOrUnboundReferences: [makeRef(4, 10, 'dispVal')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('ValCls', { status: 'resolved', uri: valUri, canonicalKey: canonicalFileKey(valUri), fsPath: tryGetNormalizedFsPath(valUri)! })
            await h.openDoc(valUri)

            // 1. Zero-output `checkScalar`: all struct LHS & value-context accesses are provably disjoint -> COMPLETE!
            const okZeroOut = await h.planRename(valUri, [2, 19], 'checkScalarV2')
            assertPlanned(okZeroOut)

            // 2. Value-returning `getScalar`: `v = s.(k)` COULD invoke a 1-output static method -> PARTIAL (fail closed)!
            const partialValOut = await h.planRename(valUri, [5, 23], 'getScalarV2')
            assertRefused(partialValOut, 'partial')

            // 3. Adding `onCleanup(@() obj.(m)(1))` MUST fail closed (`partial`) even for zero-output `checkScalar`!
            const lambdaSrc = [
                'function c = makeCleanup(obj, m)',
                '    c = onCleanup(@() obj.(m)(1));',
                'end'
            ].join('\n')
            await h.addDiskFile('makeCleanup.m', lambdaSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('makeCleanup', [0, 13, 0, 24], [0, 0, 2, 3], {
                            inputArgs: ['obj', 'm'],
                            outputArgs: ['c'],
                            variableDefinitions: [makeRef(0, 9, 'c'), makeRef(0, 25, 'obj'), makeRef(0, 30, 'm'), makeRef(1, 4, 'c')],
                            variableReferences: [makeRef(0, 9, 'c'), makeRef(0, 25, 'obj'), makeRef(0, 30, 'm'), makeRef(1, 4, 'c'), makeRef(1, 22, 'obj'), makeRef(1, 27, 'm')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'onCleanup')]
                        })
                    ]
                }
            }))
            const lambdaPartial = await h.planRename(valUri, [2, 19], 'checkScalarV2')
            assertRefused(lambdaPartial, 'partial')
        } finally {
            await h.cleanup()
        }
    })

    it('unwraps 1x1 MDA struct arrays, validates strict booleans, and never persistently caches collision probes', async () => {
        let envCalls = 0
        let probeCalls = 0
        let probeVariant = 1

        const mockMvm = {
            isReady: () => true,
            feval: async (fnName: string, _nargout: number, args: any[]) => {
                if (fnName === 'matlabls.handlers.refactoring.getRenameEnvironmentInfo') {
                    envCalls += 1
                    return {
                        result: [{
                            mwtype: 'struct',
                            mwsize: [1, 1],
                            mwdata: {
                                status: ['ok'],
                                namelengthmax: [63],
                                keywords: [{ mwtype: 'cell', mwsize: [1, 2], mwdata: ['if', 'end'] }],
                                matlabRelease: ['R2026b'],
                                isR2019bOrLater: [true],
                                isR2026aOrLater: [true]
                            }
                        }]
                    }
                }
                if (fnName === 'matlabls.handlers.refactoring.checkSymbolCollisions') {
                    probeCalls += 1
                    const cands: string[] = args[0]?.mwdata ?? []
                    if (probeVariant === 3) {
                        // Malformed boolean payload must fail closed (null)
                        return {
                            result: [{
                                mwtype: 'struct',
                                mwsize: [1, 1],
                                mwdata: {
                                    status: ['ok'],
                                    probes: [{
                                        mwtype: 'cell',
                                        mwsize: [1, 1],
                                        mwdata: [{
                                            mwtype: 'struct',
                                            mwsize: [1, 1],
                                            mwdata: {
                                                candidate: [cands[0]],
                                                contextDir: [''],
                                                entries: [{ mwtype: 'cell', mwsize: [0, 0], mwdata: [] }],
                                                isBuiltin: [{ mwtype: 'bogus', mwsize: [1, 1], mwdata: [] }],
                                                hasLoadedSimulinkModel: [false],
                                                existCode: [0],
                                                errorInfo: ['']
                                            }
                                        }]
                                    }]
                                }
                            }]
                        }
                    }
                    const simLoaded = probeVariant === 2
                    const entryArr = simLoaded ? ['myModel % Simulink model (loaded)'] : []
                    return {
                        result: [{
                            mwtype: 'struct',
                            mwsize: [1, 1],
                            mwdata: {
                                status: ['ok'],
                                probes: [{
                                    mwtype: 'cell',
                                    mwsize: [1, cands.length],
                                    mwdata: cands.map(c => ({
                                        mwtype: 'struct',
                                        mwsize: [1, 1],
                                        mwdata: {
                                            candidate: [c],
                                            contextDir: [''],
                                            entries: [{ mwtype: 'cell', mwsize: [1, entryArr.length], mwdata: entryArr }],
                                            isBuiltin: [false],
                                            hasLoadedSimulinkModel: [simLoaded],
                                            existCode: [simLoaded ? 4 : 0],
                                            errorInfo: ['']
                                        }
                                    }))
                                }]
                            }
                        }]
                    }
                }
                throw new Error(`Unexpected feval: ${fnName}`)
            }
        } as any

        const svc = new MatlabRenameEnvironmentService(mockMvm)
        const env = await svc.getEnvironmentInfo()
        assert.ok(env != null)
        assert.strictEqual(env?.namelengthmax, 63)
        assert.strictEqual(env?.isR2019bOrLater, true)
        assert.strictEqual(env?.isR2026aOrLater, true)
        assert.ok(env?.keywords.has('if'))
        assert.strictEqual(envCalls, 1)

        // Single-call deduplication: two identical requests produce ONE feval with 2 outputs
        const r1 = await svc.probeSymbolCollisions([
            { candidate: 'myModel', contextDir: '' },
            { candidate: 'myModel', contextDir: '' }
        ])
        assert.ok(r1 != null && r1.length === 2)
        assert.strictEqual(probeCalls, 1)
        assert.strictEqual(r1[0].hasLoadedSimulinkModel, false)

        // Separate call MUST NOT return stale cached probe!
        probeVariant = 2
        const r2 = await svc.probeSymbolCollisions([{ candidate: 'myModel', contextDir: '' }])
        assert.ok(r2 != null && r2.length === 1)
        assert.strictEqual(probeCalls, 2)
        assert.strictEqual(r2[0].hasLoadedSimulinkModel, true)
        assert.strictEqual(r2[0].existCode, 4)

        // Malformed boolean fails closed
        probeVariant = 3
        const r3 = await svc.probeSymbolCollisions([{ candidate: 'myModel', contextDir: '' }])
        assert.strictEqual(r3, null)
    })

    it('validates private_static_method caller scopes and hardens dynamic-field, grouped lambda, and inherited subsref checks', async () => {
        const h = await createRenameHarness()
        try {
            // 1. private_static_method with intra-class bare import & variable collision
            const privSrc = [
                'classdef PrivCls',
                '    methods (Static, Access = private)',
                '        function y = privFn(a)',
                '            y = a + 1;',
                '        end',
                '    end',
                '    methods (Static)',
                '        function out = run(a)',
                '            import PrivCls.privFn',
                '            x = 10;',
                '            out = privFn(a) + x;',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const privUri = await h.addDiskFile('PrivCls.m', privSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PrivCls', range: [0, 9, 0, 16] },
                        range: [0, 0, 13, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 5, 7] },
                            { name: 'methods', range: [6, 4, 12, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('privFn', [2, 21, 2, 27], [2, 8, 4, 11], { isStaticMethod: true, isPublic: false, inputArgs: ['a'], outputArgs: ['y'] }),
                            makeFn('run', [7, 23, 7, 26], [7, 8, 11, 11], {
                                isStaticMethod: true,
                                inputArgs: ['a'],
                                outputArgs: ['out'],
                                variableDefinitions: [makeRef(7, 17, 'out'), makeRef(7, 27, 'a'), makeRef(9, 12, 'x'), makeRef(10, 12, 'out')],
                                variableReferences: [makeRef(7, 17, 'out'), makeRef(7, 27, 'a'), makeRef(9, 12, 'x'), makeRef(10, 12, 'out'), makeRef(10, 25, 'a'), makeRef(10, 30, 'x')],
                                functionOrUnboundReferences: [makeRef(8, 12, 'import'), makeRef(8, 19, 'PrivCls.privFn'), makeRef(10, 18, 'privFn')]
                            })
                        ]
                    }
                }
            }))
            h.resolveMap.set('PrivCls', { status: 'resolved', uri: privUri, canonicalKey: canonicalFileKey(privUri), fsPath: tryGetNormalizedFsPath(privUri)! })
            await h.openDoc(privUri)

            // Renaming privFn -> x conflicts with local variable x + exact import inside run!
            const privConflict = await h.planRename(privUri, [2, 23], 'x')
            assertRefused(privConflict, 'rejected')
            assert.ok(privConflict.collisions.length > 0)

            // Renaming privFn -> privFnV2 succeeds cleanly!
            const privOk = await h.planRename(privUri, 'PrivCls/privFn', 'privFnV2')
            assertPlanned(privOk)

            // 2. Dynamic-field hardening: indexed write `s.(k)(1) = 1` & `if s.(k)` allowed;
            //    `s.(m).ping()` after dynamic access, grouped lambda `@() (obj.(m)())`, and inherited `subsref` MUST fail closed!
            const baseSubsrSrc = [
                'classdef BaseSubsr',
                '    methods',
                '        function v = subsref(obj, S)',
                '            v = builtin(\'subsref\', obj, S);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const baseSubsrUri = await h.addDiskFile('BaseSubsr.m', baseSubsrSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'BaseSubsr', range: [0, 9, 0, 18] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('subsref', [2, 21, 2, 28], [2, 8, 4, 11], { inputArgs: ['obj', 'S'], outputArgs: ['v'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('BaseSubsr', { status: 'resolved', uri: baseSubsrUri, canonicalKey: canonicalFileKey(baseSubsrUri), fsPath: tryGetNormalizedFsPath(baseSubsrUri)! })

            const subValSrc = [
                'classdef SubVal < BaseSubsr',
                '    methods (Static)',
                '        function ping(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const subValUri = await h.addDiskFile('SubVal.m', subValSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubVal', range: [0, 9, 0, 15] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'BaseSubsr', range: [0, 18, 0, 27] }],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('ping', [2, 17, 2, 21], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('SubVal', { status: 'resolved', uri: subValUri, canonicalKey: canonicalFileKey(subValUri), fsPath: tryGetNormalizedFsPath(subValUri)! })

            const plainValSrc = [
                'classdef PlainVal',
                '    methods (Static)',
                '        function ping(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const plainValUri = await h.addDiskFile('PlainVal.m', plainValSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PlainVal', range: [0, 9, 0, 17] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('ping', [2, 17, 2, 21], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('PlainVal', { status: 'resolved', uri: plainValUri, canonicalKey: canonicalFileKey(plainValUri), fsPath: tryGetNormalizedFsPath(plainValUri)! })

            // Indexed struct write + `if s.(k)` -> safe for PlainVal, PARTIAL for SubVal (inherits subsref!)
            const structIdxSrc = [
                'function ok = checkStruct(s, k)',
                '    s.(k)(1) = 42;',
                '    if s.(k)',
                '        ok = true;',
                '    else',
                '        ok = false;',
                '    end',
                'end'
            ].join('\n')
            await h.addDiskFile('checkStruct.m', structIdxSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('checkStruct', [0, 14, 0, 25], [0, 0, 7, 3], {
                            inputArgs: ['s', 'k'],
                            outputArgs: ['ok'],
                            variableDefinitions: [makeRef(0, 9, 'ok'), makeRef(0, 26, 's'), makeRef(0, 29, 'k'), makeRef(3, 8, 'ok'), makeRef(5, 8, 'ok')],
                            variableReferences: [
                                makeRef(0, 9, 'ok'), makeRef(0, 26, 's'), makeRef(0, 29, 'k'),
                                makeRef(1, 4, 's'), makeRef(1, 7, 'k'),
                                makeRef(2, 7, 's'), makeRef(2, 10, 'k'),
                                makeRef(3, 8, 'ok'), makeRef(5, 8, 'ok')
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(plainValUri)
            await h.openDoc(subValUri)
            const plainOk = await h.planRename(plainValUri, [2, 19], 'pingV2')
            assertPlanned(plainOk)
            const subValPartial = await h.planRename(subValUri, [2, 19], 'pingV2')
            assertRefused(subValPartial, 'partial')

            // Chained dynamic access `s.(m).ping(1)` -> MUST fail closed (`partial`) on PlainVal!
            const chainedSrc = [
                'function callChained(s, m)',
                '    x = s.(m).ping(1);',
                'end'
            ].join('\n')
            const chainedUri = await h.addDiskFile('callChained.m', chainedSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callChained', [0, 9, 0, 20], [0, 0, 2, 3], {
                            inputArgs: ['s', 'm'],
                            variableDefinitions: [makeRef(0, 21, 's'), makeRef(0, 24, 'm'), makeRef(1, 4, 'x')],
                            variableReferences: [makeRef(0, 21, 's'), makeRef(0, 24, 'm'), makeRef(1, 4, 'x'), makeRef(1, 8, 's'), makeRef(1, 11, 'm')]
                        })
                    ]
                }
            }))
            const chainedPartial = await h.planRename(plainValUri, [2, 19], 'pingV2')
            assertRefused(chainedPartial, 'partial')
            // Remove chained file and test grouped lambda `@() (obj.(m)(1))`
            h.fileInfoIndex.deleteFile(chainedUri)
            h.eligibleFileKeys.delete(canonicalFileKey(chainedUri))
            await fs.unlink(tryGetNormalizedFsPath(chainedUri)!)

            const groupedLambdaSrc = [
                'function c = groupedCleanup(obj, m)',
                '    c = onCleanup(@() (obj.(m)(1)));',
                'end'
            ].join('\n')
            await h.addDiskFile('groupedCleanup.m', groupedLambdaSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('groupedCleanup', [0, 13, 0, 27], [0, 0, 2, 3], {
                            inputArgs: ['obj', 'm'],
                            outputArgs: ['c'],
                            variableDefinitions: [makeRef(0, 9, 'c'), makeRef(0, 28, 'obj'), makeRef(0, 33, 'm'), makeRef(1, 4, 'c')],
                            variableReferences: [makeRef(0, 9, 'c'), makeRef(0, 28, 'obj'), makeRef(0, 33, 'm'), makeRef(1, 4, 'c'), makeRef(1, 23, 'obj'), makeRef(1, 28, 'm')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'onCleanup')]
                        })
                    ]
                }
            }))
            const groupedPartial = await h.planRename(plainValUri, [2, 19], 'pingV2')
            assertRefused(groupedPartial, 'partial')
        } finally {
            await h.cleanup()
        }
    })

    it('enforces R2019b+ exact import conflicts, continued call Step 7 dispatch, Step 7 static/private exclusions, and exact which entry parsing', async () => {
        const h = await createRenameHarness()
        try {
            // 1. R2019b+ exact import vs same-scope nested function conflict
            const pkgFnSrc = 'function y = pkgFn(x)\n    y = x + 1;\nend\n'
            const pkgFnUri = await h.addDiskFile('+mypkg/pkgFn.m', pkgFnSrc, makeCodeInfo({
                package: 'mypkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('pkgFn', [0, 13, 0, 18], [0, 0, 2, 3], { inputArgs: ['x'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('mypkg.pkgFn', { status: 'resolved', uri: pkgFnUri, canonicalKey: canonicalFileKey(pkgFnUri), fsPath: tryGetNormalizedFsPath(pkgFnUri)! })

            const importCallerSrc = [
                'function y = useImport(x)',
                '    import mypkg.pkgFn',
                '    y = pkgFn(x) + helper(x);',
                '    function z = helper(v)',
                '        z = v;',
                '    end',
                'end'
            ].join('\n')
            const importCallerUri = await h.addDiskFile('useImport.m', importCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('useImport', [0, 13, 0, 22], [0, 0, 6, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 23, 'x'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 23, 'x'), makeRef(2, 4, 'y'), makeRef(2, 14, 'x'), makeRef(2, 26, 'x')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'mypkg.pkgFn'), makeRef(2, 8, 'pkgFn'), makeRef(2, 19, 'helper')],
                            nestedScopes: [
                                makeFn('helper', [3, 17, 3, 23], [3, 4, 5, 7], { inputArgs: ['v'], outputArgs: ['z'] })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(pkgFnUri)
            const nestedImpConflict = await h.planRename(pkgFnUri, [0, 15], 'helper')
            assertRefused(nestedImpConflict, 'rejected')
            assert.deepStrictEqual(nestedImpConflict.collisions, [
                {
                    kind: 'binding_conflict',
                    bindingKind: 'nested_function',
                    uri: importCallerUri,
                    range: Range.create(3, 17, 3, 23)
                },
                {
                    kind: 'site_conflict',
                    cause: 'step2_import_hijack',
                    uri: importCallerUri,
                    range: Range.create(2, 19, 2, 25)
                }
            ])

            // 2. Step 7: Static and strictly-private methods on unrelated classes MUST NOT false-positive,
            //    while a continued-line call `bareFn ...\n (w)` with an instance method MUST be caught!
            const bareFnSrc = 'function y = bareFn(x)\n    y = x;\nend\n'
            const bareFnUri = await h.addDiskFile('bareFn.m', bareFnSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('bareFn', [0, 13, 0, 19], [0, 0, 2, 3], { inputArgs: ['x'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('bareFn', { status: 'resolved', uri: bareFnUri, canonicalKey: canonicalFileKey(bareFnUri), fsPath: tryGetNormalizedFsPath(bareFnUri)! })

            const helperClsSrc = [
                'classdef HelperCls',
                '    methods (Static)',
                '        function staticOnly(x)',
                '            disp(x);',
                '        end',
                '    end',
                '    methods (Access = private)',
                '        function privOnly(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                '    methods',
                '        function instMethod(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const helperClsUri = await h.addDiskFile('HelperCls.m', helperClsSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'HelperCls', range: [0, 9, 0, 18] },
                        range: [0, 0, 16, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 5, 7] },
                            { name: 'methods', range: [6, 4, 10, 7] },
                            { name: 'methods', range: [11, 4, 15, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('staticOnly', [2, 17, 2, 27], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'] }),
                            makeFn('privOnly', [7, 17, 7, 25], [7, 8, 9, 11], { isPublic: false, inputArgs: ['obj'] }),
                            makeFn('instMethod', [12, 17, 12, 27], [12, 8, 14, 11], { inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('HelperCls', { status: 'resolved', uri: helperClsUri, canonicalKey: canonicalFileKey(helperClsUri), fsPath: tryGetNormalizedFsPath(helperClsUri)! })

            const contCallerSrc = [
                'function y = contCaller(w)',
                '    y = bareFn ...',
                '        (w);',
                'end'
            ].join('\n')
            await h.addDiskFile('contCaller.m', contCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('contCaller', [0, 13, 0, 23], [0, 0, 3, 3], {
                            inputArgs: ['w'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 24, 'w'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 24, 'w'), makeRef(1, 4, 'y'), makeRef(2, 9, 'w')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'bareFn')]
                        })
                    ]
                }
            }))
            await h.openDoc(bareFnUri)

            // Static & private methods on HelperCls are NOT dispatched as bare object methods -> complete!
            const okStatic = await h.planRename(bareFnUri, [0, 15], 'staticOnly')
            assertPlanned(okStatic)
            const okPriv = await h.planRename(bareFnUri, [0, 15], 'privOnly')
            assertPlanned(okPriv)
            // Instance method `instMethod` MUST be caught even across line continuation `bareFn ...\n (w)`!
            const step7Hit = await h.planRename(bareFnUri, [0, 15], 'instMethod')
            assertRefused(step7Hit, 'rejected')
            assert.ok(step7Hit.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step7_object_function_capture'))

            // 3. `which` path folder containing "not found" MUST still collide (not skipped!),
            //    and folder named `SimulinkHelpers` MUST NOT trigger `step9_simulink_model_collision`!
            h.probeHandler.fn = (req) => {
                if (req.candidate === 'notFoundDirTarget') {
                    return {
                        candidate: req.candidate,
                        contextDir: req.contextDir ?? '',
                        entries: [path.join('C:', 'work', 'not found', 'notFoundDirTarget.m')],
                        isBuiltin: false,
                        hasLoadedSimulinkModel: false,
                        existCode: 2
                    }
                }
                if (req.candidate === 'simFolderTarget') {
                    return {
                        candidate: req.candidate,
                        contextDir: req.contextDir ?? '',
                        entries: [path.join('C:', 'SimulinkHelpers', 'simFolderTarget.m')],
                        isBuiltin: false,
                        hasLoadedSimulinkModel: false,
                        existCode: 2
                    }
                }
                return {
                    candidate: req.candidate,
                    contextDir: req.contextDir ?? '',
                    entries: [],
                    isBuiltin: false,
                    hasLoadedSimulinkModel: false,
                    existCode: 0
                }
            }
            const nfCol = await h.planRename(bareFnUri, [0, 15], 'notFoundDirTarget')
            assertRefused(nfCol, 'rejected')
            assert.ok(nfCol.collisions.some(c =>
                (c.kind === 'destination_conflict' && c.cause === 'path_shadowing') ||
                (c.kind === 'site_conflict' && c.cause === 'step10_path_capture')
            ))

            const simFolderCol = await h.planRename(bareFnUri, [0, 15], 'simFolderTarget')
            assertRefused(simFolderCol, 'rejected')
            assert.ok(simFolderCol.collisions.every(c =>
                !('cause' in c && (c.cause === 'simulink_model_shadowing' || c.cause === 'step8_simulink_model_capture'))
            ))
            assert.ok(simFolderCol.collisions.some(c =>
                (c.kind === 'destination_conflict' && c.cause === 'path_shadowing') ||
                (c.kind === 'site_conflict' && c.cause === 'step10_path_capture')
            ))
        } finally {
            await h.cleanup()
        }
    })

    it('enforces external cross-kind contracts, multiple-inheritance sibling collisions, and allows legal private base-member renames', async () => {
        const h = await createRenameHarness()
        try {
            // 1. External cross-kind: property colliding with external method `handle.addlistener`,
            //    and method colliding with external property `ExtWithProp.ExtProp`
            h.externalMetaMap.set('ExtWithProp', {
                name: 'ExtWithProp',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: [],
                transitiveSuperclasses: [],
                abstractMethods: [],
                abstractProperties: [],
                methods: [{ name: 'extMethod', definingClass: 'ExtWithProp', isAbstract: false, isSealed: false, isStatic: false, access: 'public' }],
                properties: [{ name: 'ExtProp', definingClass: 'ExtWithProp', isAbstract: false, isConstant: false, getAccess: 'public', setAccess: 'public' }]
            })
            const subExtSrc = [
                'classdef SubExt < ExtWithProp',
                '    properties (Access = private)',
                '        myProp',
                '    end',
                '    methods (Access = private)',
                '        function myMethod(obj)',
                '            disp(obj.myProp);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const subExtUri = await h.addDiskFile('SubExt.m', subExtSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubExt', range: [0, 9, 0, 15] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'ExtWithProp', range: [0, 18, 0, 29] }],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        methodsBlocks: [{ name: 'methods', range: [4, 4, 8, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [{ name: 'myProp', isPublic: false, range: [2, 8, 2, 14] }],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('myMethod', [5, 17, 5, 25], [5, 8, 7, 11], {
                                isPublic: false,
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(5, 26, 'obj')],
                                variableReferences: [makeRef(5, 26, 'obj'), makeRef(6, 17, 'obj.myProp')]
                            })
                        ]
                    }
                }
            }))
            h.resolveMap.set('SubExt', { status: 'resolved', uri: subExtUri, canonicalKey: canonicalFileKey(subExtUri), fsPath: tryGetNormalizedFsPath(subExtUri)! })
            await h.openDoc(subExtUri)

            const propHitsExtMethod = await h.planRename(subExtUri, [2, 10], 'extMethod')
            assertRefused(propHitsExtMethod, 'unsupported')
            assert.strictEqual(propHitsExtMethod.reasonCode, 'external_base_method')
            const methodHitsExtProp = await h.planRename(subExtUri, [5, 20], 'ExtProp')
            assertRefused(methodHitsExtProp, 'unsupported')
            assert.strictEqual(methodHitsExtProp.reasonCode, 'external_base_property')

            // 2. Multiple inheritance `ChildMI < ParentA & ParentB`: renaming ParentA.foo (Static) -> bar collides with ParentB.bar!
            const parentASrc = [
                'classdef ParentA',
                '    methods (Static)',
                '        function foo(x)',
                '            disp(x);',
                '        end',
                '    end',
                '    methods (Access = private)',
                '        function privA(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const parentAUri = await h.addDiskFile('ParentA.m', parentASrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ParentA', range: [0, 9, 0, 16] },
                        range: [0, 0, 11, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 5, 7] },
                            { name: 'methods', range: [6, 4, 10, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('foo', [2, 17, 2, 20], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'] }),
                            makeFn('privA', [7, 17, 7, 22], [7, 8, 9, 11], { isPublic: false, inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            const parentBSrc = [
                'classdef ParentB',
                '    methods',
                '        function bar(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const parentBUri = await h.addDiskFile('ParentB.m', parentBSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ParentB', range: [0, 9, 0, 16] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('bar', [2, 17, 2, 20], [2, 8, 4, 11], { inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            const childMISrc = [
                'classdef ChildMI < ParentA & ParentB',
                '    methods',
                '        function childOwn(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const childMIUri = await h.addDiskFile('ChildMI.m', childMISrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ChildMI', range: [0, 9, 0, 16] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [
                            { name: 'ParentA', range: [0, 19, 0, 26] },
                            { name: 'ParentB', range: [0, 29, 0, 36] }
                        ],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('childOwn', [2, 17, 2, 25], [2, 8, 4, 11], { inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('ParentA', { status: 'resolved', uri: parentAUri, canonicalKey: canonicalFileKey(parentAUri), fsPath: tryGetNormalizedFsPath(parentAUri)! })
            h.resolveMap.set('ParentB', { status: 'resolved', uri: parentBUri, canonicalKey: canonicalFileKey(parentBUri), fsPath: tryGetNormalizedFsPath(parentBUri)! })
            h.resolveMap.set('ChildMI', { status: 'resolved', uri: childMIUri, canonicalKey: canonicalFileKey(childMIUri), fsPath: tryGetNormalizedFsPath(childMIUri)! })
            await h.openDoc(parentAUri)

            const miCollision = await h.planRename(parentAUri, [2, 18], 'bar')
            assertRefused(miCollision, 'unsupported')
            assert.strictEqual(miCollision.reasonCode, 'multiple_inheritance_collision')

            // 3. Strictly-private base method `ParentA.privA` renamed to `childOwn` (independent subclass method) is LEGAL!
            const privRenameOk = await h.planRename(parentAUri, [7, 19], 'childOwn')
            assertPlanned(privRenameOk)
        } finally {
            await h.cleanup()
        }
    })

    it('detects case-only rename destination drift in MutationPlanManager and gates prepareRename on indexWorkspace', async () => {
        const h = await createRenameHarness()
        try {
            const fooSrc = 'function y = foo(x)\n    y = x;\nend\n'
            const fooUri = await h.addDiskFile('foo.m', fooSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('foo', [0, 13, 0, 16], [0, 0, 2, 3], {
                            inputArgs: ['x'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 17, 'x'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 17, 'x'), makeRef(1, 4, 'y'), makeRef(1, 8, 'x')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('foo', { status: 'resolved', uri: fooUri, canonicalKey: canonicalFileKey(fooUri), fsPath: tryGetNormalizedFsPath(fooUri)! })
            await h.openDoc(fooUri)

            // 1. prepareRename returns null when indexWorkspace is false (even for local variables!)
            configStub.resolves({
                installPath: '',
                matlabConnectionTiming: 'onStart',
                indexWorkspace: false,
                telemetry: false,
                signIn: false,
                maxFileSizeForIndexing: 0,
                ignoredPaths: [],
                ignoredPathsBaseUri: ''
            } as any)
            try {
                const prep = await h.renameProvider.prepareRename({
                    textDocument: { uri: fooUri },
                    position: { line: 0, character: 17 }
                }, h.documentManager)
                assert.strictEqual(prep, null)
            } finally {
                configStub.resolves({
                    installPath: '',
                    matlabConnectionTiming: 'onStart',
                    indexWorkspace: true,
                    telemetry: false,
                    signIn: false,
                    maxFileSizeForIndexing: 0,
                    ignoredPaths: [],
                    ignoredPathsBaseUri: ''
                } as any)
            }

            // 2. Case-only file rename `foo.m` -> `Foo.m`: freshness passes initially, then fails if on-disk casing changes!
            await h.closeDoc(fooUri)
            const planRes = await h.planRename(fooUri, [0, 14], 'Foo')
            assertPlanned(planRes)

            const freshBefore = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: planRes.planToken.editDigest
            })
            assert.deepStrictEqual(freshBefore, { outcome: 'fresh', sealedPlanId: planRes.planToken.planId })

            // Externally rename `foo.m` -> `Foo.m` on disk (two-step via temp name so Windows updates exact directory entry)
            const oldFs = tryGetNormalizedFsPath(fooUri)!
            const tmpFs = path.join(path.dirname(oldFs), 'foo_tmp_swap.m')
            const newFs = path.join(path.dirname(oldFs), 'Foo.m')
            await fs.rename(oldFs, tmpFs)
            await fs.rename(tmpFs, newFs)

            const freshAfter = await h.mutationPlanManager.validatePlanFreshness({
                planId: planRes.planToken.planId,
                editDigest: planRes.planToken.editDigest
            })
            assert.strictEqual(freshAfter.outcome, 'stale')
        } finally {
            await h.cleanup()
        }
    })

    it('handles block comments in continuations for both Step 7 and Rule 1 without false accepts', async () => {
        const h = await createRenameHarness()
        try {
            // 1. Step 7: `bareFn ...\n%{\ncomment\n%}\n(w);` MUST be classified as `may_pass_object` -> rejected!
            const bareFnSrc = 'function y = bareFn(x)\n    y = x;\nend\n'
            const bareFnUri = await h.addDiskFile('bareFn.m', bareFnSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('bareFn', [0, 13, 0, 19], [0, 0, 2, 3], { inputArgs: ['x'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('bareFn', { status: 'resolved', uri: bareFnUri, canonicalKey: canonicalFileKey(bareFnUri), fsPath: tryGetNormalizedFsPath(bareFnUri)! })

            const objClsSrc = [
                'classdef ObjCls',
                '    methods',
                '        function targetM(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const objClsUri = await h.addDiskFile('ObjCls.m', objClsSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ObjCls', range: [0, 9, 0, 15] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('targetM', [2, 17, 2, 24], [2, 8, 4, 11], { inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('ObjCls', { status: 'resolved', uri: objClsUri, canonicalKey: canonicalFileKey(objClsUri), fsPath: tryGetNormalizedFsPath(objClsUri)! })

            const blockContSrc = [
                'function y = blockCaller(w)',
                '    y = bareFn ...',
                '%{',
                'block comment',
                '%}',
                '        (w);',
                'end'
            ].join('\n')
            await h.addDiskFile('blockCaller.m', blockContSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('blockCaller', [0, 13, 0, 24], [0, 0, 6, 3], {
                            inputArgs: ['w'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 25, 'w'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 25, 'w'), makeRef(1, 4, 'y'), makeRef(5, 9, 'w')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'bareFn')]
                        })
                    ]
                }
            }))
            await h.openDoc(bareFnUri)
            const step7Block = await h.planRename(bareFnUri, [0, 15], 'targetM')
            assertRefused(step7Block, 'rejected')
            assert.ok(step7Block.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step7_object_function_capture'))

            // 2. Rule 1: `s.(m) ...\n%{\n=\n%}\n();` MUST NOT stop at the commented `=` -> fails closed (`partial`)!
            const staticClsSrc = [
                'classdef StaticCls',
                '    methods (Static)',
                '        function runZero(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const staticClsUri = await h.addDiskFile('StaticCls.m', staticClsSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'StaticCls', range: [0, 9, 0, 18] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('runZero', [2, 17, 2, 24], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('StaticCls', { status: 'resolved', uri: staticClsUri, canonicalKey: canonicalFileKey(staticClsUri), fsPath: tryGetNormalizedFsPath(staticClsUri)! })

            const blockDynSrc = [
                'function callDynBlock(s, m)',
                '    s.(m) ...',
                '%{',
                '=',
                '%}',
                '    ();',
                'end'
            ].join('\n')
            await h.addDiskFile('callDynBlock.m', blockDynSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callDynBlock', [0, 9, 0, 21], [0, 0, 6, 3], {
                            inputArgs: ['s', 'm'],
                            variableDefinitions: [makeRef(0, 22, 's'), makeRef(0, 25, 'm')],
                            variableReferences: [makeRef(0, 22, 's'), makeRef(0, 25, 'm'), makeRef(1, 4, 's'), makeRef(1, 7, 'm')]
                        })
                    ]
                }
            }))
            await h.openDoc(staticClsUri)
            const dynBlockPartial = await h.planRename(staticClsUri, [2, 19], 'runZeroV2')
            assertRefused(dynBlockPartial, 'partial')
        } finally {
            await h.cleanup()
        }
    })

    it('catches reverse wildcard capture in unedited @Class/private helpers for private_static_method', async () => {
        const h = await createRenameHarness()
        try {
            const clsFolderUri = toCanonicalFileUri(path.join(h.rootDir, '@PrivC'))
            const clsSrc = [
                'classdef PrivC',
                '    methods (Static, Access = private)',
                '        function oldPriv()',
                '            disp(1);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const clsUri = await h.addDiskFile('@PrivC/PrivC.m', clsSrc, makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: clsFolderUri,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PrivC', range: [0, 9, 0, 14] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('oldPriv', [2, 17, 2, 24], [2, 8, 4, 11], { isStaticMethod: true, isPublic: false })
                        ]
                    }
                }
            }))
            h.resolveMap.set('PrivC', { status: 'resolved', uri: clsUri, canonicalKey: canonicalFileKey(clsUri), fsPath: tryGetNormalizedFsPath(clsUri)! })

            // Unedited `@PrivC/private/helper.m` has `import PrivC.*` and calls `newPriv()` (no `oldPriv` reference!)
            const helperSrc = [
                'function y = helper()',
                '    import PrivC.*',
                '    y = newPriv();',
                'end'
            ].join('\n')
            await h.addDiskFile('@PrivC/private/helper.m', helperSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('helper', [0, 13, 0, 19], [0, 0, 3, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'newPriv')]
                        })
                    ]
                }
            }))
            await h.openDoc(clsUri)

            const res = await h.planRename(clsUri, [2, 19], 'newPriv')
            assertRefused(res, 'rejected')
            assert.ok(res.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step5_wildcard_reverse_capture'))
        } finally {
            await h.cleanup()
        }
    })

    it('detects custom indexing overloads on external descendants and secondary multiple-inheritance parents', async () => {
        const h = await createRenameHarness()
        try {
            const baseSrc = [
                'classdef BaseIdx',
                '    methods (Static)',
                '        function ping(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const baseUri = await h.addDiskFile('BaseIdx.m', baseSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'BaseIdx', range: [0, 9, 0, 16] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('ping', [2, 17, 2, 21], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('BaseIdx', { status: 'resolved', uri: baseUri, canonicalKey: canonicalFileKey(baseUri), fsPath: tryGetNormalizedFsPath(baseUri)! })

            const dynReaderSrc = 'function v = readDyn(s, k)\n    v = s.(k);\nend\n'
            await h.addDiskFile('readDyn.m', dynReaderSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('readDyn', [0, 13, 0, 20], [0, 0, 2, 3], {
                            inputArgs: ['s', 'k'],
                            outputArgs: ['v'],
                            variableDefinitions: [makeRef(0, 9, 'v'), makeRef(0, 21, 's'), makeRef(0, 24, 'k'), makeRef(1, 4, 'v')],
                            variableReferences: [makeRef(0, 9, 'v'), makeRef(0, 21, 's'), makeRef(0, 24, 'k'), makeRef(1, 4, 'v'), makeRef(1, 8, 's'), makeRef(1, 11, 'k')]
                        })
                    ]
                }
            }))

            // Case 1: External intermediary `ExtMid < BaseIdx` defines `subsref`, workspace `SubViaExt < ExtMid`
            h.externalMetaMap.set('ExtMid', {
                name: 'ExtMid',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: ['BaseIdx'],
                transitiveSuperclasses: ['BaseIdx'],
                abstractMethods: [],
                abstractProperties: [],
                methods: [{ name: 'subsref', definingClass: 'ExtMid', isAbstract: false, isSealed: false, isStatic: false, access: 'public' }],
                properties: []
            })
            const subExtSrc = 'classdef SubViaExt < ExtMid\nend\n'
            const subExtUri = await h.addDiskFile('SubViaExt.m', subExtSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubViaExt', range: [0, 9, 0, 18] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'ExtMid', range: [0, 21, 0, 27] }],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            h.resolveMap.set('SubViaExt', { status: 'resolved', uri: subExtUri, canonicalKey: canonicalFileKey(subExtUri), fsPath: tryGetNormalizedFsPath(subExtUri)! })
            await h.openDoc(baseUri)

            const viaExtRes = await h.planRename(baseUri, [2, 19], 'pingV2')
            assertRefused(viaExtRes, 'partial')

            // Remove SubViaExt and test Case 2: Multiple-inheritance `SubMI < BaseIdx & SubsrMixin`
            h.fileInfoIndex.deleteFile(subExtUri)
            h.eligibleFileKeys.delete(canonicalFileKey(subExtUri))
            await fs.unlink(tryGetNormalizedFsPath(subExtUri)!)

            const mixinSrc = [
                'classdef SubsrMixin',
                '    methods',
                '        function v = subsref(obj, S)',
                '            v = builtin(\'subsref\', obj, S);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const mixinUri = await h.addDiskFile('SubsrMixin.m', mixinSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubsrMixin', range: [0, 9, 0, 19] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('subsref', [2, 21, 2, 28], [2, 8, 4, 11], { inputArgs: ['obj', 'S'], outputArgs: ['v'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('SubsrMixin', { status: 'resolved', uri: mixinUri, canonicalKey: canonicalFileKey(mixinUri), fsPath: tryGetNormalizedFsPath(mixinUri)! })

            const subMiSrc = 'classdef SubMI < BaseIdx & SubsrMixin\nend\n'
            const subMiUri = await h.addDiskFile('SubMI.m', subMiSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'SubMI', range: [0, 9, 0, 14] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [
                            { name: 'BaseIdx', range: [0, 17, 0, 24] },
                            { name: 'SubsrMixin', range: [0, 27, 0, 37] }
                        ],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            h.resolveMap.set('SubMI', { status: 'resolved', uri: subMiUri, canonicalKey: canonicalFileKey(subMiUri), fsPath: tryGetNormalizedFsPath(subMiUri)! })

            const miRes = await h.planRename(baseUri, [2, 19], 'pingV2')
            assertRefused(miRes, 'partial')
        } finally {
            await h.cleanup()
        }
    })

    it('separates nested exact-import legality from outer bindings and gates R2019a vs R2019b+ precedence', async () => {
        const h = await createRenameHarness()
        try {
            const pkgFnSrc = 'function y = pkgFn(a)\n    y = a + 1;\nend\n'
            const pkgFnUri = await h.addDiskFile('+mypkg/pkgFn.m', pkgFnSrc, makeCodeInfo({
                package: 'mypkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('pkgFn', [0, 13, 0, 18], [0, 0, 2, 3], { inputArgs: ['a'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('mypkg.pkgFn', { status: 'resolved', uri: pkgFnUri, canonicalKey: canonicalFileKey(pkgFnUri), fsPath: tryGetNormalizedFsPath(pkgFnUri)! })

            // Outer declares `x = 1` and sibling nested function `sibling()`; nested `inner()` declares `import mypkg.pkgFn`
            // without referencing `x` or `sibling` -> nested exact import legally shadows outer `x` and `sibling`!
            const nestedImpSrc = [
                'function out = outerFn(a)',
                '    x = 1;',
                '    out = inner(a) + x + sibling(a);',
                '    function r = inner(v)',
                '        import mypkg.pkgFn',
                '        r = pkgFn(v);',
                '    end',
                '    function s = sibling(v)',
                '        s = v;',
                '    end',
                'end'
            ].join('\n')
            const nestedImpUri = await h.addDiskFile('outerFn.m', nestedImpSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerFn', [0, 15, 0, 22], [0, 0, 10, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(0, 23, 'a'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(0, 23, 'a'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out'), makeRef(2, 16, 'a'), makeRef(2, 21, 'x'), makeRef(2, 33, 'a')],
                            functionOrUnboundReferences: [makeRef(2, 10, 'inner'), makeRef(2, 25, 'sibling')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    inputArgs: ['v'],
                                    outputArgs: ['r'],
                                    variableDefinitions: [makeRef(3, 13, 'r'), makeRef(3, 23, 'v'), makeRef(5, 8, 'r')],
                                    variableReferences: [makeRef(3, 13, 'r'), makeRef(3, 23, 'v'), makeRef(5, 8, 'r'), makeRef(5, 18, 'v')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'mypkg.pkgFn'), makeRef(5, 12, 'pkgFn')]
                                }),
                                makeFn('sibling', [7, 17, 7, 24], [7, 4, 9, 7], { inputArgs: ['v'], outputArgs: ['s'] })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(pkgFnUri)

            // Under R2026b (isR2019bOrLater=true), nested exact import legally shadows unshared outer `x` and sibling `sibling`!
            const shadowOuterVarOk = await h.planRename(pkgFnUri, [0, 15], 'x')
            assertPlanned(shadowOuterVarOk)
            const shadowSiblingOk = await h.planRename(pkgFnUri, [0, 15], 'sibling')
            assertPlanned(shadowSiblingOk)

            // Remove outerFn.m and test R2019a vs R2019b+ wildcard vs local function precedence
            h.fileInfoIndex.deleteFile(nestedImpUri)
            h.eligibleFileKeys.delete(canonicalFileKey(nestedImpUri))
            await fs.unlink(tryGetNormalizedFsPath(nestedImpUri)!)

            const wcLocalSrc = [
                'function y = useWc(a)',
                '    import mypkg.*',
                '    y = pkgFn(a);',
                'end',
                'function z = targetLocal(v)',
                '    z = v;',
                'end'
            ].join('\n')
            await h.addDiskFile('useWc.m', wcLocalSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('useWc', [0, 13, 0, 18], [0, 0, 3, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 19, 'a'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 19, 'a'), makeRef(2, 4, 'y'), makeRef(2, 14, 'a')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'pkgFn')]
                        }),
                        makeFn('targetLocal', [4, 13, 4, 24], [4, 0, 6, 3], { isPublic: false, inputArgs: ['v'], outputArgs: ['z'] })
                    ]
                }
            }))

            // Under R2019b+: local function outranks wildcard import -> REJECTED (`step4_local_function_capture`)!
            const r19bRes = await h.planRename(pkgFnUri, [0, 15], 'targetLocal')
            assertRefused(r19bRes, 'rejected')
            assert.ok(r19bRes.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step4_local_function_capture'))

            // Under R2019a (isR2019bOrLater=false): wildcard import outranks local function -> COMPLETE!
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const r19aRes = await h.planRename(pkgFnUri, [0, 15], 'targetLocal')
            assertPlanned(r19aRes)
        } finally {
            await h.cleanup()
        }
    })

    it('excludes MVM static/private Step 7 entries, Simulink class methods, private external members, and expands Rule 1/2', async () => {
        const h = await createRenameHarness()
        try {
            // 1. MVM Step 7 static/private exclusions + Simulink class method non-misclassification
            const bareFnSrc = 'function y = bareFn(x)\n    y = x;\nend\n'
            const bareFnUri = await h.addDiskFile('bareFn.m', bareFnSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('bareFn', [0, 13, 0, 19], [0, 0, 2, 3], { inputArgs: ['x'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('bareFn', { status: 'resolved', uri: bareFnUri, canonicalKey: canonicalFileKey(bareFnUri), fsPath: tryGetNormalizedFsPath(bareFnUri)! })

            const helperClsSrc = [
                'classdef HelperCls',
                '    methods (Access = private)',
                '        function privOnly(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const helperClsUri = await h.addDiskFile('HelperCls.m', helperClsSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'HelperCls', range: [0, 9, 0, 18] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('privOnly', [2, 17, 2, 25], [2, 8, 4, 11], { isPublic: false, inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('HelperCls', { status: 'resolved', uri: helperClsUri, canonicalKey: canonicalFileKey(helperClsUri), fsPath: tryGetNormalizedFsPath(helperClsUri)! })

            const callerSrc = 'function y = callBare(w)\n    y = bareFn(w);\nend\n'
            await h.addDiskFile('callBare.m', callerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callBare', [0, 13, 0, 21], [0, 0, 2, 3], {
                            inputArgs: ['w'],
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(0, 22, 'w'), makeRef(1, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(0, 22, 'w'), makeRef(1, 4, 'y'), makeRef(1, 15, 'w')],
                            functionOrUnboundReferences: [makeRef(1, 8, 'bareFn')]
                        })
                    ]
                }
            }))
            await h.openDoc(bareFnUri)

            const helperFs = tryGetNormalizedFsPath(helperClsUri)!
            h.probeHandler.fn = (req) => {
                if (req.candidate === 'staticFromMvm') {
                    return {
                        candidate: req.candidate,
                        contextDir: req.contextDir ?? '',
                        entries: ['C:\\work\\@HelperCls\\staticFromMvm.m  % HelperCls static method'],
                        isBuiltin: false,
                        hasLoadedSimulinkModel: false,
                        existCode: 2
                    }
                }
                if (req.candidate === 'privOnly') {
                    return {
                        candidate: req.candidate,
                        contextDir: req.contextDir ?? '',
                        entries: [`${helperFs}  % HelperCls method`],
                        isBuiltin: false,
                        hasLoadedSimulinkModel: false,
                        existCode: 2
                    }
                }
                if (req.candidate === 'slMethodName') {
                    return {
                        candidate: req.candidate,
                        contextDir: req.contextDir ?? '',
                        entries: ['C:\\work\\target.m  % Simulink.BlockDiagram method'],
                        isBuiltin: false,
                        hasLoadedSimulinkModel: false,
                        existCode: 2
                    }
                }
                return {
                    candidate: req.candidate,
                    contextDir: req.contextDir ?? '',
                    entries: [],
                    isBuiltin: false,
                    hasLoadedSimulinkModel: false,
                    existCode: 0
                }
            }
            const okStaticMvm = await h.planRename(bareFnUri, [0, 15], 'staticFromMvm')
            assertPlanned(okStaticMvm)
            const okPrivMvm = await h.planRename(bareFnUri, [0, 15], 'privOnly')
            assertPlanned(okPrivMvm)
            // Simulink class method is NOT a loaded Simulink model (`simulink_model_shadowing`); only Step 7 object method applies!
            const slMethodRes = await h.planRename(bareFnUri, [0, 15], 'slMethodName')
            assertRefused(slMethodRes, 'rejected')
            assert.ok(slMethodRes.collisions.every(c => !('cause' in c && c.cause === 'simulink_model_shadowing')))
            assert.ok(slMethodRes.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step7_object_function_capture'))

            // 2. Strictly private external members do NOT cause false rejection in derived workspace classes!
            h.externalMetaMap.set('ExtPrivBase', {
                name: 'ExtPrivBase',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: [],
                transitiveSuperclasses: [],
                abstractMethods: [],
                abstractProperties: [],
                methods: [{ name: 'extPrivM', definingClass: 'ExtPrivBase', isAbstract: false, isSealed: false, isStatic: false, access: 'private' }],
                properties: [{ name: 'extPrivP', definingClass: 'ExtPrivBase', isAbstract: false, isConstant: false, getAccess: 'private', setAccess: 'private' }]
            })
            const derivedSrc = [
                'classdef DerivedPriv < ExtPrivBase',
                '    properties (Access = private)',
                '        myP',
                '    end',
                '    methods (Access = private)',
                '        function myM(obj)',
                '            disp(obj.myP);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const derivedUri = await h.addDiskFile('DerivedPriv.m', derivedSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'DerivedPriv', range: [0, 9, 0, 20] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'ExtPrivBase', range: [0, 23, 0, 34] }],
                        propertiesBlocks: [{ name: 'properties', range: [1, 4, 3, 7] }],
                        methodsBlocks: [{ name: 'methods', range: [4, 4, 8, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [{ name: 'myP', isPublic: false, range: [2, 8, 2, 11] }],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('myM', [5, 17, 5, 20], [5, 8, 7, 11], {
                                isPublic: false,
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(5, 21, 'obj')],
                                variableReferences: [makeRef(5, 21, 'obj'), makeRef(6, 17, 'obj.myP')]
                            })
                        ]
                    }
                }
            }))
            h.resolveMap.set('DerivedPriv', { status: 'resolved', uri: derivedUri, canonicalKey: canonicalFileKey(derivedUri), fsPath: tryGetNormalizedFsPath(derivedUri)! })
            await h.openDoc(derivedUri)

            const okPrivExtProp = await h.planRename(derivedUri, [5, 18], 'extPrivP')
            assertPlanned(okPrivExtProp)
            const okPrivExtMethod = await h.planRename(derivedUri, [2, 9], 'extPrivM')
            assertPlanned(okPrivExtMethod)

            // 3. Rule 1 indexed LHS write (`s.(k)(1) = val`) works even for value-returning static methods;
            //    Rule 2 brace indexing (`s.(m){1}`), colon (`s.(m):1`), and grouped lambda op (`@() (1 + obj.(m)())`)
            //    are recognized as provably value-producing for zero-output static methods!
            const staticR12Src = [
                'classdef StaticR12',
                '    methods (Static)',
                '        function y = valMethod(x)',
                '            y = x;',
                '        end',
                '        function zeroMethod(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const staticR12Uri = await h.addDiskFile('StaticR12.m', staticR12Src, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'StaticR12', range: [0, 9, 0, 18] },
                        range: [0, 0, 9, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 8, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('valMethod', [2, 21, 2, 30], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: ['y'] }),
                            makeFn('zeroMethod', [5, 17, 5, 27], [5, 8, 7, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('StaticR12', { status: 'resolved', uri: staticR12Uri, canonicalKey: canonicalFileKey(staticR12Uri), fsPath: tryGetNormalizedFsPath(staticR12Uri)! })

            const idxWriteSrc = 'function writeIdx(s, k)\n    s.(k)(1) = 42;\nend\n'
            await h.addDiskFile('writeIdx.m', idxWriteSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('writeIdx', [0, 9, 0, 17], [0, 0, 2, 3], {
                            inputArgs: ['s', 'k'],
                            variableDefinitions: [makeRef(0, 18, 's'), makeRef(0, 21, 'k')],
                            variableReferences: [makeRef(0, 18, 's'), makeRef(0, 21, 'k'), makeRef(1, 4, 's'), makeRef(1, 7, 'k')]
                        })
                    ]
                }
            }))
            await h.openDoc(staticR12Uri)

            // Value-returning `valMethod` suppresses `s.(k)(1) = 42` via Rule 1 -> COMPLETE!
            const okValIdxWrite = await h.planRename(staticR12Uri, [2, 23], 'valMethodV2')
            assertPlanned(okValIdxWrite)

            // Add brace indexing `s.(m){1};`, colon `s.(m):1;`, and grouped lambda op `@() (1 + obj.(m)())`
            const valCtxSrc = [
                'function c = valContexts(s, obj, m)',
                '    s.(m){1};',
                '    s.(m):1;',
                '    c = onCleanup(@() (1 + obj.(m)()));',
                'end'
            ].join('\n')
            await h.addDiskFile('valContexts.m', valCtxSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('valContexts', [0, 13, 0, 24], [0, 0, 4, 3], {
                            inputArgs: ['s', 'obj', 'm'],
                            outputArgs: ['c'],
                            variableDefinitions: [makeRef(0, 9, 'c'), makeRef(0, 25, 's'), makeRef(0, 28, 'obj'), makeRef(0, 33, 'm'), makeRef(3, 4, 'c')],
                            variableReferences: [
                                makeRef(0, 9, 'c'), makeRef(0, 25, 's'), makeRef(0, 28, 'obj'), makeRef(0, 33, 'm'),
                                makeRef(1, 4, 's'), makeRef(1, 7, 'm'),
                                makeRef(2, 4, 's'), makeRef(2, 7, 'm'),
                                makeRef(3, 4, 'c'), makeRef(3, 27, 'obj'), makeRef(3, 32, 'm')
                            ],
                            functionOrUnboundReferences: [makeRef(3, 8, 'onCleanup')]
                        })
                    ]
                }
            }))

            // Zero-output `zeroMethod` suppresses all three provably value-producing sites -> COMPLETE!
            const okZeroValCtx = await h.planRename(staticR12Uri, [5, 20], 'zeroMethodV2')
            assertPlanned(okZeroValCtx)
            // Value-returning `valMethod` still fails closed (`partial`) on `valContexts.m`!
            const partialValCtx = await h.planRename(staticR12Uri, [2, 23], 'valMethodV2')
            assertRefused(partialValCtx, 'partial')
        } finally {
            await h.cleanup()
        }
    })

    it('handles block comments in inspectChainedOrDynamicReceiverAccess and fails closed on inherited external-subclass static calls', async () => {
        const h = await createRenameHarness()
        try {
            const clsSrc = [
                'classdef RecvBase',
                '    methods (Static)',
                '        function ping(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const clsUri = await h.addDiskFile('RecvBase.m', clsSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'RecvBase', range: [0, 9, 0, 17] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('ping', [2, 17, 2, 21], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('RecvBase', { status: 'resolved', uri: clsUri, canonicalKey: canonicalFileKey(clsUri), fsPath: tryGetNormalizedFsPath(clsUri)! })
            await h.openDoc(clsUri)

            // Repro A: `s ...\n%{\ncomment\n%}\n.(m)(1);` -> MUST fail closed (`partial`)
            const reproASrc = [
                'function callA(s, m)',
                '    s ...',
                '%{',
                'comment',
                '%}',
                '    .(m)(1);',
                'end'
            ].join('\n')
            const reproAUri = await h.addDiskFile('callA.m', reproASrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callA', [0, 9, 0, 14], [0, 0, 6, 3], {
                            inputArgs: ['s', 'm'],
                            variableDefinitions: [makeRef(0, 15, 's'), makeRef(0, 18, 'm')],
                            variableReferences: [makeRef(0, 15, 's'), makeRef(0, 18, 'm'), makeRef(1, 4, 's'), makeRef(5, 6, 'm')]
                        })
                    ]
                }
            }))
            const resA = await h.planRename(clsUri, [2, 19], 'pingV2')
            assertRefused(resA, 'partial')
            h.fileInfoIndex.deleteFile(reproAUri)
            h.eligibleFileKeys.delete(canonicalFileKey(reproAUri))
            await fs.unlink(tryGetNormalizedFsPath(reproAUri)!)

            // Repro B: `s.(m ...\n%{\n).x\n%}\n)();` -> commented `).x` MUST NOT suppress void call -> `partial`!
            const reproBSrc = [
                'function callB(s, m)',
                '    s.(m ...',
                '%{',
                ').x',
                '%}',
                '    )();',
                'end'
            ].join('\n')
            const reproBUri = await h.addDiskFile('callB.m', reproBSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callB', [0, 9, 0, 14], [0, 0, 6, 3], {
                            inputArgs: ['s', 'm'],
                            variableDefinitions: [makeRef(0, 15, 's'), makeRef(0, 18, 'm')],
                            variableReferences: [makeRef(0, 15, 's'), makeRef(0, 18, 'm'), makeRef(1, 4, 's'), makeRef(1, 7, 'm')]
                        })
                    ]
                }
            }))
            const resB = await h.planRename(clsUri, [2, 19], 'pingV2')
            assertRefused(resB, 'partial')
            h.fileInfoIndex.deleteFile(reproBUri)
            h.eligibleFileKeys.delete(canonicalFileKey(reproBUri))
            await fs.unlink(tryGetNormalizedFsPath(reproBUri)!)

            // High #5: External `ExtSub < RecvBase` (no subsref, inherits `ping`) + workspace caller `ExtSub.ping(1)` -> `partial`!
            h.externalMetaMap.set('ExtSub', {
                name: 'ExtSub',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: ['RecvBase'],
                transitiveSuperclasses: ['RecvBase'],
                abstractMethods: [],
                abstractProperties: [],
                methods: [{ name: 'ping', definingClass: 'RecvBase', isAbstract: false, isSealed: false, isStatic: true, access: 'public' }],
                properties: []
            })
            const wsChildSrc = 'classdef WsBelowExt < ExtSub\nend\n'
            const wsChildUri = await h.addDiskFile('WsBelowExt.m', wsChildSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'WsBelowExt', range: [0, 9, 0, 19] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'ExtSub', range: [0, 22, 0, 28] }],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            h.resolveMap.set('WsBelowExt', { status: 'resolved', uri: wsChildUri, canonicalKey: canonicalFileKey(wsChildUri), fsPath: tryGetNormalizedFsPath(wsChildUri)! })

            const extCallerSrc = 'function callExt()\n    ExtSub.ping(1);\nend\n'
            await h.addDiskFile('callExt.m', extCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callExt', [0, 9, 0, 16], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'ExtSub.ping')]
                        })
                    ]
                }
            }))
            const resExt = await h.planRename(clsUri, [2, 19], 'pingV2')
            assertRefused(resExt, 'partial')
            assert.ok(resExt.unresolvedCandidates.some(u => u.expression.includes('ExtSub')))
        } finally {
            await h.cleanup()
        }
    })

    it('enforces R2019a outer-var precedence & no parent-import inheritance, and nested reverse wildcard capture', async () => {
        const h = await createRenameHarness()
        try {
            const pkgFnSrc = 'function y = pkgFn(a)\n    y = a + 1;\nend\n'
            const pkgFnUri = await h.addDiskFile('+mypkg/pkgFn.m', pkgFnSrc, makeCodeInfo({
                package: 'mypkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('pkgFn', [0, 13, 0, 18], [0, 0, 2, 3], { inputArgs: ['a'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('mypkg.pkgFn', { status: 'resolved', uri: pkgFnUri, canonicalKey: canonicalFileKey(pkgFnUri), fsPath: tryGetNormalizedFsPath(pkgFnUri)! })
            await h.openDoc(pkgFnUri)

            // 1. High #3 (R2019b+): Outer declares `newFn = 1`, nested has `import mypkg.*` and calls `newFn()`
            //    without referencing outer `newFn` -> reverse wildcard capture MUST reject!
            const revNestedSrc = [
                'function out = revOuter()',
                '    newFn = 1;',
                '    out = inner() + newFn;',
                '    function r = inner()',
                '        import mypkg.*',
                '        r = newFn();',
                '    end',
                'end'
            ].join('\n')
            const revNestedUri = await h.addDiskFile('revOuter.m', revNestedSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('revOuter', [0, 15, 0, 23], [0, 0, 7, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'newFn'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'newFn'), makeRef(2, 4, 'out'), makeRef(2, 20, 'newFn')],
                            functionOrUnboundReferences: [makeRef(2, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    outputArgs: ['r'],
                                    variableDefinitions: [makeRef(3, 13, 'r'), makeRef(5, 8, 'r')],
                                    variableReferences: [makeRef(3, 13, 'r'), makeRef(5, 8, 'r')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(5, 12, 'newFn')]
                                })
                            ]
                        })
                    ]
                }
            }))
            const revWcHit = await h.planRename(pkgFnUri, [0, 15], 'newFn')
            assertRefused(revWcHit, 'rejected')
            assert.ok(revWcHit.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step5_wildcard_reverse_capture'))

            h.fileInfoIndex.deleteFile(revNestedUri)
            h.eligibleFileKeys.delete(canonicalFileKey(revNestedUri))
            await fs.unlink(tryGetNormalizedFsPath(revNestedUri)!)

            // 2. High #2 (R2019a): outer `x = 1`, nested `import mypkg.pkgFn; pkgFn(v)` renamed to `x` -> REJECTED!
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const r19aOuterVarSrc = [
                'function out = outerVarR19a(a)',
                '    x = 1;',
                '    out = inner(a) + x;',
                '    function r = inner(v)',
                '        import mypkg.pkgFn',
                '        r = pkgFn(v);',
                '    end',
                'end'
            ].join('\n')
            const r19aOuterVarUri = await h.addDiskFile('outerVarR19a.m', r19aOuterVarSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerVarR19a', [0, 15, 0, 27], [0, 0, 7, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(0, 28, 'a'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(0, 28, 'a'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out'), makeRef(2, 16, 'a'), makeRef(2, 21, 'x')],
                            functionOrUnboundReferences: [makeRef(2, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    inputArgs: ['v'],
                                    outputArgs: ['r'],
                                    variableDefinitions: [makeRef(3, 13, 'r'), makeRef(3, 23, 'v'), makeRef(5, 8, 'r')],
                                    variableReferences: [makeRef(3, 13, 'r'), makeRef(3, 23, 'v'), makeRef(5, 8, 'r'), makeRef(5, 18, 'v')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'mypkg.pkgFn'), makeRef(5, 12, 'pkgFn')]
                                })
                            ]
                        })
                    ]
                }
            }))
            const r19aVarConflict = await h.planRename(pkgFnUri, [0, 15], 'x')
            assertRefused(r19aVarConflict, 'rejected')
            assert.ok(r19aVarConflict.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step1_variable_capture'))

            h.fileInfoIndex.deleteFile(r19aOuterVarUri)
            h.eligibleFileKeys.delete(canonicalFileKey(r19aOuterVarUri))
            await fs.unlink(tryGetNormalizedFsPath(r19aOuterVarUri)!)

            // 3. High #2 (R2019a): outer `import mypkg.pkgFn;`, nested (NO import) calls `pkgFn()` ->
            //    nested call MUST NOT be edited under R2019a (nested functions do not inherit imports before R2019b)!
            const r19aNoInheritSrc = [
                'function out = outerImpR19a(a)',
                '    import mypkg.pkgFn',
                '    out = pkgFn(a) + inner(a);',
                '    function r = inner(v)',
                '        r = pkgFn(v);',
                '    end',
                'end'
            ].join('\n')
            const r19aNoInheritUri = await h.addDiskFile('outerImpR19a.m', r19aNoInheritSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerImpR19a', [0, 15, 0, 27], [0, 0, 6, 3], {
                            inputArgs: ['a'],
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(0, 28, 'a'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(0, 28, 'a'), makeRef(2, 4, 'out'), makeRef(2, 16, 'a'), makeRef(2, 27, 'a')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'mypkg.pkgFn'), makeRef(2, 10, 'pkgFn'), makeRef(2, 21, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 5, 7], {
                                    inputArgs: ['v'],
                                    outputArgs: ['r'],
                                    variableDefinitions: [makeRef(3, 13, 'r'), makeRef(3, 23, 'v'), makeRef(4, 8, 'r')],
                                    variableReferences: [makeRef(3, 13, 'r'), makeRef(3, 23, 'v'), makeRef(4, 8, 'r'), makeRef(4, 18, 'v')],
                                    functionOrUnboundReferences: [makeRef(4, 12, 'pkgFn')]
                                })
                            ]
                        })
                    ]
                }
            }))
            const r19aEditRes = await h.planRename(pkgFnUri, [0, 15], 'pkgFnV2')
            assertPlanned(r19aEditRes)
            const outerDocEdits = (r19aEditRes.workspaceEdit.documentChanges ?? []).filter(
                (dc): dc is TextDocumentEdit => 'textDocument' in dc && canonicalFileKey(dc.textDocument.uri) === canonicalFileKey(r19aNoInheritUri)
            )
            assert.strictEqual(outerDocEdits.length, 1)
            const editedLines = outerDocEdits[0].edits.map(e => e.range.start.line).sort((a, b) => a - b)
            // Only lines 1 (import) and 2 (outer call) are edited — line 4 (nested call) MUST NOT be edited!
            assert.deepStrictEqual(editedLines, [1, 2])
        } finally {
            await h.cleanup()
        }
    })

    it('enforces class-scoped ordered wildcard capture, ignores foreign aggregated @Class method scopes, and rejects malformed string arrays', async () => {
        const h = await createRenameHarness()
        try {
            // 1. High #4a: private_static_method with competing `import Other.*` before `import ClsWc.*`
            const otherFnSrc = 'function y = targetWc()\n    y = 1;\nend\n'
            await h.addDiskFile('+Other/targetWc.m', otherFnSrc, makeCodeInfo({
                package: 'Other',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('targetWc', [0, 13, 0, 21], [0, 0, 2, 3], { outputArgs: ['y'] })
                    ]
                }
            }))

            const clsWcSrc = [
                'classdef ClsWc',
                '    methods (Static, Access = private)',
                '        function oldPrivStatic()',
                '            disp(1);',
                '        end',
                '    end',
                '    methods (Access = private)',
                '        function oldPrivInst(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                '    methods',
                '        function runStatic(obj)',
                '            import Other.*',
                '            import ClsWc.*',
                '            oldPrivStatic();',
                '            disp(obj);',
                '        end',
                '        function runInst(obj)',
                '            import Other.*',
                '            oldPrivInst(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const clsWcUri = await h.addDiskFile('ClsWc.m', clsWcSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ClsWc', range: [0, 9, 0, 14] },
                        range: [0, 0, 23, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 5, 7] },
                            { name: 'methods', range: [6, 4, 10, 7] },
                            { name: 'methods', range: [11, 4, 22, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('oldPrivStatic', [2, 17, 2, 30], [2, 8, 4, 11], { isStaticMethod: true, isPublic: false }),
                            makeFn('oldPrivInst', [7, 17, 7, 28], [7, 8, 9, 11], { isPublic: false, inputArgs: ['obj'] }),
                            makeFn('runStatic', [12, 17, 12, 26], [12, 8, 17, 11], {
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(12, 27, 'obj')],
                                variableReferences: [makeRef(12, 27, 'obj'), makeRef(16, 17, 'obj')],
                                functionOrUnboundReferences: [makeRef(13, 12, 'import'), makeRef(14, 12, 'import'), makeRef(15, 12, 'oldPrivStatic')]
                            }),
                            makeFn('runInst', [18, 17, 18, 24], [18, 8, 21, 11], {
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(18, 25, 'obj')],
                                variableReferences: [makeRef(18, 25, 'obj'), makeRef(20, 24, 'obj')],
                                functionOrUnboundReferences: [makeRef(19, 12, 'import'), { ...makeRef(20, 12, 'oldPrivInst'), firstArgIdName: 'obj' }]
                            })
                        ]
                    }
                }
            }))
            h.resolveMap.set('ClsWc', { status: 'resolved', uri: clsWcUri, canonicalKey: canonicalFileKey(clsWcUri), fsPath: tryGetNormalizedFsPath(clsWcUri)! })
            await h.openDoc(clsWcUri)

            // Competing `import Other.*` before `import ClsWc.*` captures `targetWc()` -> REJECTED!
            const privStaticWcHit = await h.planRename(clsWcUri, [2, 19], 'targetWc')
            assertRefused(privStaticWcHit, 'rejected')
            assert.ok(privStaticWcHit.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step5_wildcard_import_capture'))

            // High #4b: private instance method `oldPrivInst(obj)` in method with `import Other.*` -> REJECTED!
            const privInstWcHit = await h.planRename(clsWcUri, [7, 19], 'targetWc')
            assertRefused(privInstWcHit, 'rejected')
            assert.ok(privInstWcHit.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step5_wildcard_import_capture'))

            // 2. Medium #1: Aggregated external `@AggC/other.m` method scope MUST NOT cause phantom Step 1
            //    collision inside `@AggC/AggC.m` when ranges overlap!
            const aggFolderUri = toCanonicalFileUri(path.join(h.rootDir, '@AggC'))
            const aggClsSrc = [
                'classdef AggC',
                '    methods (Access = private)',
                '        function oldAgg(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                '    methods',
                '        function run(obj)',
                '            oldAgg(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const aggClsUri = await h.addDiskFile('@AggC/AggC.m', aggClsSrc, makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: aggFolderUri,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'AggC', range: [0, 9, 0, 13] },
                        range: [0, 0, 11, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [
                        ],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 5, 7] },
                            { name: 'methods', range: [6, 4, 10, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('oldAgg', [2, 17, 2, 23], [2, 8, 4, 11], { isPublic: false, inputArgs: ['obj'] }),
                            makeFn('run', [7, 17, 7, 20], [7, 8, 9, 11], {
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(7, 21, 'obj')],
                                variableReferences: [makeRef(7, 21, 'obj'), makeRef(8, 19, 'obj')],
                                functionOrUnboundReferences: [{ ...makeRef(8, 12, 'oldAgg'), firstArgIdName: 'obj' }]
                            })
                        ]
                    }
                }
            }))
            // External `@AggC/other.m` has a narrower range overlapping lines 7-9 AND declares variable `targetAgg`!
            const otherExtSrc = [
                '% pad', '% pad', '% pad', '% pad', '% pad', '% pad', '% pad',
                'function other(obj)',
                '    targetAgg = 1; disp(obj);',
                'end'
            ].join('\n')
            await h.addDiskFile('@AggC/other.m', otherExtSrc, makeCodeInfo({
                classDefFolder: aggFolderUri,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('other', [7, 9, 7, 14], [7, 0, 9, 3], {
                            inputArgs: ['obj'],
                            variableDefinitions: [makeRef(7, 15, 'obj'), makeRef(8, 4, 'targetAgg')],
                            variableReferences: [makeRef(7, 15, 'obj'), makeRef(8, 4, 'targetAgg'), makeRef(8, 24, 'obj')]
                        })
                    ]
                }
            }))
            h.resolveMap.set('AggC', { status: 'resolved', uri: aggClsUri, canonicalKey: canonicalFileKey(aggClsUri), fsPath: tryGetNormalizedFsPath(aggClsUri)! })
            await h.openDoc(aggClsUri)
            // Aggregated `other` scope belongs to `@AggC/other.m`, NOT `@AggC/AggC.m` -> NO phantom Step 1 collision -> COMPLETE!
            const aggOk = await h.planRename(aggClsUri, [2, 19], 'targetAgg')
            assertPlanned(aggOk)

            // 3. Valid singleton plain arrays succeed in MdaParser AND genuinely parsed malformed MDA nested cells fail closed (`null`)!
            const singletonPlainMvm = {
                isReady: () => true,
                feval: async (fnName: string) => {
                    if (fnName === 'matlabls.handlers.refactoring.getRenameEnvironmentInfo') {
                        return {
                            result: [{
                                status: 'ok',
                                namelengthmax: 63,
                                keywords: ['if'],
                                matlabRelease: 'R2026b',
                                isR2019bOrLater: true,
                                isR2026aOrLater: true
                            }]
                        }
                    }
                    return {
                        result: [{
                            status: 'ok',
                            probes: [{
                                candidate: 'foo',
                                contextDir: '',
                                entries: ['C:\\a\\foo.m'],
                                isBuiltin: false,
                                hasLoadedSimulinkModel: false,
                                existCode: 2,
                                errorInfo: ''
                            }]
                        }]
                    }
                }
            } as any
            const singletonSvc = new MatlabRenameEnvironmentService(singletonPlainMvm)
            const singleEnv = await singletonSvc.getEnvironmentInfo()
            assert.ok(singleEnv != null && singleEnv.keywords.has('if'))
            const singleProbe = await singletonSvc.probeSymbolCollisions([{ candidate: 'foo', contextDir: '' }])
            assert.ok(singleProbe != null && singleProbe.length === 1 && singleProbe[0].entries[0] === 'C:\\a\\foo.m')

            const badMdaMvm = {
                isReady: () => true,
                feval: async (fnName: string) => {
                    if (fnName === 'matlabls.handlers.refactoring.getRenameEnvironmentInfo') {
                        return {
                            result: [{
                                mwtype: 'struct',
                                mwsize: [1, 1],
                                mwdata: {
                                    status: ['ok'],
                                    namelengthmax: [63],
                                    keywords: [{
                                        mwtype: 'cell',
                                        mwsize: [1, 2],
                                        mwdata: ['if', { mwtype: 'cell', mwsize: [1, 1], mwdata: ['end'] }]
                                    }],
                                    matlabRelease: ['R2026b'],
                                    isR2019bOrLater: [true],
                                    isR2026aOrLater: [true]
                                }
                            }]
                        }
                    }
                    return {
                        result: [{
                            mwtype: 'struct',
                            mwsize: [1, 1],
                            mwdata: {
                                status: ['ok'],
                                probes: [{
                                    mwtype: 'cell',
                                    mwsize: [1, 1],
                                    mwdata: [{
                                        mwtype: 'struct',
                                        mwsize: [1, 1],
                                        mwdata: {
                                            candidate: ['foo'],
                                            contextDir: [''],
                                            entries: [{
                                                mwtype: 'cell',
                                                mwsize: [1, 2],
                                                mwdata: ['C:\\a\\foo.m', { mwtype: 'cell', mwsize: [1, 1], mwdata: ['C:\\b\\foo.m'] }]
                                            }],
                                            isBuiltin: [false],
                                            hasLoadedSimulinkModel: [false],
                                            existCode: [2],
                                            errorInfo: ['']
                                        }
                                    }]
                                }]
                            }
                        }]
                    }
                }
            } as any
            const badSvc = new MatlabRenameEnvironmentService(badMdaMvm)
            assert.strictEqual(await badSvc.getEnvironmentInfo(), null)
            assert.strictEqual(await badSvc.probeSymbolCollisions([{ candidate: 'foo', contextDir: '' }]), null)
        } finally {
            await h.cleanup()
        }
    })

    it('enforces R2019a local-target discovery & prepareRename, classReferences reverse capture, private-method Step 6/Step 7, and package-qualified external-subclass string dispatch', async () => {
        const h = await createRenameHarness()
        try {
            // 1. High #1 + Low #1: R2019a local nested function + outer `import pkg.feval` & outer `import pkg.foo`
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const r19aFevalSrc = [
                'function y = outerFeval()',
                '    import pkg.feval',
                '    y = caller();',
                '    function z = caller()',
                '        z = feval(\'localFn\');',
                '    end',
                '    function r = localFn()',
                '        r = 1;',
                '    end',
                'end'
            ].join('\n')
            const r19aFevalUri = await h.addDiskFile('outerFeval.m', r19aFevalSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerFeval', [0, 13, 0, 23], [0, 0, 9, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'pkg.feval'), makeRef(2, 8, 'caller')],
                            nestedScopes: [
                                makeFn('caller', [3, 17, 3, 23], [3, 4, 5, 7], {
                                    isPublic: false,
                                    outputArgs: ['z'],
                                    variableDefinitions: [makeRef(3, 13, 'z'), makeRef(4, 8, 'z')],
                                    variableReferences: [makeRef(3, 13, 'z'), makeRef(4, 8, 'z')],
                                    functionOrUnboundReferences: [makeRef(4, 12, 'feval')]
                                }),
                                makeFn('localFn', [6, 17, 6, 24], [6, 4, 8, 7], {
                                    isPublic: false,
                                    outputArgs: ['r'],
                                    variableDefinitions: [makeRef(6, 13, 'r'), makeRef(7, 8, 'r')],
                                    variableReferences: [makeRef(6, 13, 'r'), makeRef(7, 8, 'r')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(r19aFevalUri)
            // Nested `caller()` does NOT inherit `import pkg.feval` on R2019a -> `feval('localFn')` is builtin feval -> REJECTED!
            const r19aFevalRes = await h.planRename(r19aFevalUri, [6, 19], 'localFnV2')
            assertRefused(r19aFevalRes, 'rejected')
            assert.strictEqual(r19aFevalRes.reasonCode, 'blocking_references')
            assert.deepStrictEqual(r19aFevalRes.collisions, [])
            assert.deepStrictEqual(r19aFevalRes.blockingSites, [{
                uri: r19aFevalUri,
                range: Range.create(4, 19, 4, 26),
                role: 'string_dispatch',
                expression: "feval('localFn')"
            }])

            const r19aSiblingSrc = [
                'function y = outerSib()',
                '    import pkg.sibFn',
                '    y = sibFn() + caller();',
                '    function z = caller()',
                '        z = sibFn();',
                '    end',
                '    function r = sibFn()',
                '        r = 1;',
                '    end',
                'end'
            ].join('\n')
            const r19aSiblingUri = await h.addDiskFile('outerSib.m', r19aSiblingSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerSib', [0, 13, 0, 21], [0, 0, 9, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(1, 11, 'pkg.sibFn'), makeRef(2, 8, 'sibFn'), makeRef(2, 18, 'caller')],
                            nestedScopes: [
                                makeFn('caller', [3, 17, 3, 23], [3, 4, 5, 7], {
                                    isPublic: false,
                                    outputArgs: ['z'],
                                    variableDefinitions: [makeRef(3, 13, 'z'), makeRef(4, 8, 'z')],
                                    variableReferences: [makeRef(3, 13, 'z'), makeRef(4, 8, 'z')],
                                    functionOrUnboundReferences: [makeRef(4, 12, 'sibFn')]
                                }),
                                makeFn('sibFn', [6, 17, 6, 22], [6, 4, 8, 7], {
                                    isPublic: false,
                                    outputArgs: ['r'],
                                    variableDefinitions: [makeRef(6, 13, 'r'), makeRef(7, 8, 'r')],
                                    variableReferences: [makeRef(6, 13, 'r'), makeRef(7, 8, 'r')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(r19aSiblingUri)
            // On R2019a, `prepareRename` on nested `sibFn()` at line 4 resolves to local sibling `sibFn` (not `pkg.sibFn`)!
            const prepSib = await h.renameProvider.prepareRename({
                textDocument: { uri: r19aSiblingUri },
                position: { line: 4, character: 14 }
            }, h.documentManager)
            assert.ok(prepSib != null && prepSib.placeholder === 'sibFn')
            // Renaming sibling nested `sibFn` edits ONLY lines 4 and 6 (NOT outer line 2 bound to `import pkg.sibFn`)!
            const r19aSibRes = await h.planRename(r19aSiblingUri, [6, 19], 'sibFnV2')
            assertPlanned(r19aSibRes)
            const sibEdits = (r19aSibRes.workspaceEdit.documentChanges ?? []).filter(
                (dc): dc is TextDocumentEdit => 'textDocument' in dc && canonicalFileKey(dc.textDocument.uri) === canonicalFileKey(r19aSiblingUri)
            )
            assert.strictEqual(sibEdits.length, 1)
            assert.deepStrictEqual(sibEdits[0].edits.map(e => e.range.start.line).sort((a, b) => a - b), [4, 6])

            // Clean up R2019a-specific fixtures before restoring R2026b environment
            await h.closeDoc(r19aFevalUri)
            await h.closeDoc(r19aSiblingUri)
            h.fileInfoIndex.deleteFile(r19aFevalUri)
            h.eligibleFileKeys.delete(canonicalFileKey(r19aFevalUri))
            await fs.unlink(tryGetNormalizedFsPath(r19aFevalUri)!)
            h.fileInfoIndex.deleteFile(r19aSiblingUri)
            h.eligibleFileKeys.delete(canonicalFileKey(r19aSiblingUri))
            await fs.unlink(tryGetNormalizedFsPath(r19aSiblingUri)!)

            // Restore R2026b env for remaining checks
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2026b',
                isR2019bOrLater: true,
                isR2026aOrLater: true
            }

            // 2. High #2: Reverse wildcard capture of single-component `classReferences` (`NewCls()`)
            const pkgOldSrc = 'classdef OldCls\nend\n'
            const pkgOldUri = await h.addDiskFile('+pkg/OldCls.m', pkgOldSrc, makeCodeInfo({
                package: 'pkg',
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'OldCls', range: [0, 9, 0, 15] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            h.resolveMap.set('pkg.OldCls', { status: 'resolved', uri: pkgOldUri, canonicalKey: canonicalFileKey(pkgOldUri), fsPath: tryGetNormalizedFsPath(pkgOldUri)! })

            const ctorCallerSrc = [
                'function obj = makeNew()',
                '    import pkg.*',
                '    obj = NewCls();',
                'end'
            ].join('\n')
            await h.addDiskFile('makeNew.m', ctorCallerSrc, makeCodeInfo({
                classReferences: [{ name: 'NewCls', range: [2, 10, 2, 16] }],
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('makeNew', [0, 15, 0, 22], [0, 0, 3, 3], {
                            outputArgs: ['obj'],
                            variableDefinitions: [makeRef(0, 9, 'obj'), makeRef(2, 4, 'obj')],
                            variableReferences: [makeRef(0, 9, 'obj'), makeRef(2, 4, 'obj')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import')]
                        })
                    ]
                }
            }))
            await h.openDoc(pkgOldUri)
            const clsRefRev = await h.planRename(pkgOldUri, [0, 11], 'NewCls')
            assertRefused(clsRefRev, 'rejected')
            assert.ok(clsRefRev.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step5_wildcard_reverse_capture'))

            // 3. High #3 + High #4 + Medium #1: Private instance method Step 6 `private/`, reverse capture of computed
            //    object args `newComp(PrivStep6())`, and exemption when shadowed by `import Other.newImp`!
            await h.addRawDiskFile('private/privShadowM.m', 'function y = privShadowM(x)\n    y = x;\nend\n')
            const privS6Src = [
                'classdef PrivStep6',
                '    methods (Access = private)',
                '        function oldM(obj)',
                '            disp(obj);',
                '        end',
                '    end',
                '    methods',
                '        function run(obj)',
                '            oldM(obj);',
                '        end',
                '        function callComputed()',
                '            newComp(PrivStep6());',
                '        end',
                '        function callImported(obj)',
                '            import Other.newImp',
                '            newImp(obj);',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const privS6Uri = await h.addDiskFile('PrivStep6.m', privS6Src, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PrivStep6', range: [0, 9, 0, 18] },
                        range: [0, 0, 18, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [
                            { name: 'methods', range: [1, 4, 5, 7] },
                            { name: 'methods', range: [6, 4, 17, 7] }
                        ],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('oldM', [2, 17, 2, 21], [2, 8, 4, 11], { isPublic: false, inputArgs: ['obj'] }),
                            makeFn('run', [7, 17, 7, 20], [7, 8, 9, 11], {
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(7, 21, 'obj')],
                                variableReferences: [makeRef(7, 21, 'obj'), makeRef(8, 17, 'obj')],
                                functionOrUnboundReferences: [{ ...makeRef(8, 12, 'oldM'), firstArgIdName: 'obj' }]
                            }),
                            makeFn('callComputed', [10, 17, 10, 29], [10, 8, 12, 11], {
                                functionOrUnboundReferences: [makeRef(11, 12, 'newComp'), makeRef(11, 20, 'PrivStep6')]
                            }),
                            makeFn('callImported', [13, 17, 13, 29], [13, 8, 16, 11], {
                                inputArgs: ['obj'],
                                variableDefinitions: [makeRef(13, 30, 'obj')],
                                variableReferences: [makeRef(13, 30, 'obj'), makeRef(15, 19, 'obj')],
                                functionOrUnboundReferences: [makeRef(14, 12, 'import'), makeRef(14, 19, 'Other.newImp'), { ...makeRef(15, 12, 'newImp'), firstArgIdName: 'obj' }]
                            })
                        ]
                    }
                }
            }))
            h.resolveMap.set('PrivStep6', { status: 'resolved', uri: privS6Uri, canonicalKey: canonicalFileKey(privS6Uri), fsPath: tryGetNormalizedFsPath(privS6Uri)! })
            await h.openDoc(privS6Uri)

            // High #3: sibling `private/privShadowM.m` captures `privShadowM(obj)` at Step 6 -> REJECTED!
            const step6PrivHit = await h.planRename(privS6Uri, [2, 19], 'privShadowM')
            assertRefused(step6PrivHit, 'rejected')
            assert.ok(step6PrivHit.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step6_private_function_capture'))

            // High #4: computed object arg `newComp(PrivStep6())` (no firstArgIdName) -> REJECTED!
            const compArgHit = await h.planRename(privS6Uri, [2, 19], 'newComp')
            assertRefused(compArgHit, 'rejected')
            assert.ok(compArgHit.collisions.some(c => c.kind === 'site_conflict' && c.cause === 'step7_object_function_capture'))

            // Medium #1: `import Other.newImp; newImp(obj)` stays bound to Step 2 import -> COMPLETE!
            const impShadowOk = await h.planRename(privS6Uri, [2, 19], 'newImp')
            assertPlanned(impShadowOk)

            // 4. High #5 + Medium #2: Package-qualified external subclass `ext.ExtSub < PkgBase`
            const pkgBaseSrc = [
                'classdef PkgBase',
                '    methods (Static)',
                '        function ping(x)',
                '            assert(isscalar(x));',
                '        end',
                '    end',
                'end'
            ].join('\n')
            const pkgBaseUri = await h.addDiskFile('PkgBase.m', pkgBaseSrc, makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'PkgBase', range: [0, 9, 0, 16] },
                        range: [0, 0, 6, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 5, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('ping', [2, 17, 2, 21], [2, 8, 4, 11], { isStaticMethod: true, inputArgs: ['x'], outputArgs: [] })
                        ]
                    }
                }
            }))
            h.resolveMap.set('PkgBase', { status: 'resolved', uri: pkgBaseUri, canonicalKey: canonicalFileKey(pkgBaseUri), fsPath: tryGetNormalizedFsPath(pkgBaseUri)! })
            h.externalMetaMap.set('ext.ExtSub', {
                name: 'ext.ExtSub',
                isAbstract: false,
                isSealed: false,
                restrictsSubclassing: false,
                directSuperclasses: ['PkgBase'],
                transitiveSuperclasses: ['PkgBase'],
                abstractMethods: [],
                abstractProperties: [],
                methods: [{ name: 'ping', definingClass: 'PkgBase', isAbstract: false, isSealed: false, isStatic: true, access: 'public' }],
                properties: []
            })
            const belowExtUri = await h.addDiskFile('BelowExtPkg.m', 'classdef BelowExtPkg < ext.ExtSub\nend\n', makeCodeInfo({
                hasClassInfo: true,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'BelowExtPkg', range: [0, 9, 0, 20] },
                        range: [0, 0, 1, 3],
                        isPublic: true,
                        baseClasses: [{ name: 'ext.ExtSub', range: [0, 23, 0, 33] }],
                        propertiesBlocks: [],
                        methodsBlocks: [],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: []
                    }
                }
            }))
            h.resolveMap.set('BelowExtPkg', { status: 'resolved', uri: belowExtUri, canonicalKey: canonicalFileKey(belowExtUri), fsPath: tryGetNormalizedFsPath(belowExtUri)! })

            // Medium #2: Unrelated `other.ExtSub.ping(1)` MUST NOT trigger false `partial`!
            await h.addDiskFile('callOtherPkg.m', 'function callOtherPkg()\n    other.ExtSub.ping(1);\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callOtherPkg', [0, 9, 0, 21], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'other.ExtSub.ping')]
                        })
                    ]
                }
            }))
            await h.openDoc(pkgBaseUri)
            const otherPkgOk = await h.planRename(pkgBaseUri, [2, 19], 'pingV2')
            assertPlanned(otherPkgOk)

            // High #5a: `feval('ext.ExtSub.ping', 1)` MUST fail closed (`partial`)!
            const extFevalUri = await h.addDiskFile('callExtFeval.m', 'function callExtFeval()\n    feval(\'ext.ExtSub.ping\', 1);\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callExtFeval', [0, 9, 0, 21], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'feval')]
                        })
                    ]
                }
            }))
            const extFevalPartial = await h.planRename(pkgBaseUri, [2, 19], 'pingV2')
            assertRefused(extFevalPartial, 'partial')
            h.fileInfoIndex.deleteFile(extFevalUri)
            h.eligibleFileKeys.delete(canonicalFileKey(extFevalUri))
            await fs.unlink(tryGetNormalizedFsPath(extFevalUri)!)

            // High #5b: `runtests('ext.ExtSub/ping')` MUST fail closed (`partial`)!
            await h.addDiskFile('callExtRuntests.m', 'function callExtRuntests()\n    runtests(\'ext.ExtSub/ping\');\nend\n', makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('callExtRuntests', [0, 9, 0, 24], [0, 0, 2, 3], {
                            functionOrUnboundReferences: [makeRef(1, 4, 'runtests')]
                        })
                    ]
                }
            }))
            const extRtPartial = await h.planRename(pkgBaseUri, [2, 19], 'pingV2')
            assertRefused(extRtPartial, 'partial')
        } finally {
            await h.cleanup()
        }
    })

    it('enforces R2019a wildcard local-fn & outer-var shadowing, ordered earlier-wildcard reverse exemption, and external method prototype Step 6 skip', async () => {
        const h = await createRenameHarness()
        try {
            // 1. High #1 (R2019a): wildcard import outranks local function -> declaration & usage sites fail closed!
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const wcLocalSrc = [
                'function y = useLocalWc()',
                '    import mypkg.*',
                '    y = targetLocal();',
                'end',
                'function r = targetLocal()',
                '    r = 1;',
                'end'
            ].join('\n')
            const wcLocalUri = await h.addDiskFile('useLocalWc.m', wcLocalSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('useLocalWc', [0, 13, 0, 23], [0, 0, 3, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(2, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 8, 'targetLocal')]
                        }),
                        makeFn('targetLocal', [4, 13, 4, 24], [4, 0, 6, 3], {
                            isPublic: false,
                            outputArgs: ['r'],
                            variableDefinitions: [makeRef(4, 9, 'r'), makeRef(5, 4, 'r')],
                            variableReferences: [makeRef(4, 9, 'r'), makeRef(5, 4, 'r')]
                        })
                    ]
                }
            }))
            await h.openDoc(wcLocalUri)
            // Declaration-site rename MUST fail closed (`partial`), not blindly edit `targetLocal()` under `import mypkg.*`!
            const r19aDeclRes = await h.planRename(wcLocalUri, [4, 15], 'targetLocalV2')
            assertRefused(r19aDeclRes, 'partial')
            assert.ok(r19aDeclRes.unresolvedCandidates.length > 0)
            // Usage-site rename on `targetLocal()` MUST NOT misbind to local `targetLocal`!
            const r19aUsageRes = await h.planRename(wcLocalUri, [2, 10], 'targetLocalV2')
            assert.strictEqual(r19aUsageRes.outcome, 'refused')

            await h.closeDoc(wcLocalUri)
            h.fileInfoIndex.deleteFile(wcLocalUri)
            h.eligibleFileKeys.delete(canonicalFileKey(wcLocalUri))
            await fs.unlink(tryGetNormalizedFsPath(wcLocalUri)!)

            // 2. High #2 (R2019a): outer variable `f` shadows nested `import pkg.f` -> `f(2)` is NOT edited when renaming `pkg.f -> pkg.g`!
            const pkgFSrc = 'function y = f(x)\n    y = x;\nend\n'
            const pkgFUri = await h.addDiskFile('+pkg/f.m', pkgFSrc, makeCodeInfo({
                package: 'pkg',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('f', [0, 13, 0, 14], [0, 0, 2, 3], { inputArgs: ['x'], outputArgs: ['y'] })
                    ]
                }
            }))
            h.resolveMap.set('pkg.f', { status: 'resolved', uri: pkgFUri, canonicalKey: canonicalFileKey(pkgFUri), fsPath: tryGetNormalizedFsPath(pkgFUri)! })

            const outerVarFSrc = [
                'function out = outerVarF()',
                '    f = [10, 20];',
                '    out = inner() + f(1);',
                '    function z = inner()',
                '        import pkg.f',
                '        z = f(2);',
                '    end',
                'end'
            ].join('\n')
            const outerVarFUri = await h.addDiskFile('outerVarF.m', outerVarFSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerVarF', [0, 15, 0, 24], [0, 0, 7, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'f'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'f'), makeRef(2, 4, 'out'), makeRef(2, 20, 'f')],
                            functionOrUnboundReferences: [makeRef(2, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    isPublic: false,
                                    outputArgs: ['z'],
                                    variableDefinitions: [makeRef(3, 13, 'z'), makeRef(5, 8, 'z')],
                                    variableReferences: [makeRef(3, 13, 'z'), makeRef(5, 8, 'z')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'pkg.f'), makeRef(5, 12, 'f')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(pkgFUri)
            const r19aFRes = await h.planRename(pkgFUri, [0, 13], 'g')
            assertPlanned(r19aFRes)
            const outerFEdits = (r19aFRes.workspaceEdit.documentChanges ?? []).filter(
                (dc): dc is TextDocumentEdit => 'textDocument' in dc && canonicalFileKey(dc.textDocument.uri) === canonicalFileKey(outerVarFUri)
            )
            assert.strictEqual(outerFEdits.length, 1)
            // Only line 4 (`import pkg.f`) is edited — line 5 (`f(2)` indexing outer variable `f`) MUST NOT be edited!
            assert.deepStrictEqual(outerFEdits[0].edits.map(e => e.range.start.line), [4])

            // Round 6 High #1 (R2019a usage-site rename): cursor on `f(2)` inside `inner()` MUST select
            // the enclosing variable / parameter / persistent / global binding instead of `pkg.f`!
            // 2a. Outer local variable usage site (`outerVarFUri`, line 5, col 12)
            await h.openDoc(outerVarFUri)
            const r19aVarUsageRes = await h.planRename(outerVarFUri, [5, 12], 'g')
            assertPlanned(r19aVarUsageRes)
            assert.strictEqual(
                (r19aVarUsageRes.workspaceEdit.documentChanges ?? []).some(dc => 'kind' in dc && dc.kind === 'rename'),
                false,
                'Usage-site rename of outer variable on R2019a must NOT rename +pkg/f.m'
            )
            const varUsageEdits = (r19aVarUsageRes.workspaceEdit.documentChanges ?? []).filter(
                (dc): dc is TextDocumentEdit => 'textDocument' in dc
            )
            assert.strictEqual(varUsageEdits.length, 1)
            assert.strictEqual(canonicalFileKey(varUsageEdits[0].textDocument.uri), canonicalFileKey(outerVarFUri))
            assert.deepStrictEqual(
                varUsageEdits[0].edits.map(e => e.range.start.line).sort((a, b) => a - b),
                [1, 2, 5]
            )
            await h.closeDoc(outerVarFUri)

            // 2b. Outer parameter usage site (`outerParamF(f)`, line 4, col 12)
            const outerParamFSrc = [
                'function out = outerParamF(f)',
                '    out = inner() + f(1);',
                '    function z = inner()',
                '        import pkg.f',
                '        z = f(2);',
                '    end',
                'end'
            ].join('\n')
            const outerParamFUri = await h.addDiskFile('outerParamF.m', outerParamFSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerParamF', [0, 15, 0, 26], [0, 0, 6, 3], {
                            inputArgs: ['f'],
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(0, 27, 'f'), makeRef(1, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(0, 27, 'f'), makeRef(1, 4, 'out'), makeRef(1, 20, 'f')],
                            functionOrUnboundReferences: [makeRef(1, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [2, 17, 2, 22], [2, 4, 5, 7], {
                                    isPublic: false,
                                    outputArgs: ['z'],
                                    variableDefinitions: [makeRef(2, 13, 'z'), makeRef(4, 8, 'z')],
                                    variableReferences: [makeRef(2, 13, 'z'), makeRef(4, 8, 'z')],
                                    functionOrUnboundReferences: [makeRef(3, 8, 'import'), makeRef(3, 15, 'pkg.f'), makeRef(4, 12, 'f')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(outerParamFUri)
            const r19aParamUsageRes = await h.planRename(outerParamFUri, [4, 12], 'g')
            assertPlanned(r19aParamUsageRes)
            assert.strictEqual(
                (r19aParamUsageRes.workspaceEdit.documentChanges ?? []).some(dc => 'kind' in dc && dc.kind === 'rename'),
                false,
                'Usage-site rename of outer parameter on R2019a must NOT rename +pkg/f.m'
            )
            const paramUsageEdits = (r19aParamUsageRes.workspaceEdit.documentChanges ?? []).filter(
                (dc): dc is TextDocumentEdit => 'textDocument' in dc
            )
            assert.strictEqual(paramUsageEdits.length, 1)
            assert.strictEqual(canonicalFileKey(paramUsageEdits[0].textDocument.uri), canonicalFileKey(outerParamFUri))
            assert.deepStrictEqual(
                paramUsageEdits[0].edits.map(e => e.range.start.line).sort((a, b) => a - b),
                [0, 1, 4]
            )
            await h.closeDoc(outerParamFUri)
            h.fileInfoIndex.deleteFile(outerParamFUri)
            h.eligibleFileKeys.delete(canonicalFileKey(outerParamFUri))
            await fs.unlink(tryGetNormalizedFsPath(outerParamFUri)!)

            // 2c. Outer persistent variable usage site (`outerPersistF`, line 6, col 12)
            const outerPersistFSrc = [
                'function out = outerPersistF()',
                '    persistent f',
                '    f = [10, 20];',
                '    out = inner();',
                '    function z = inner()',
                '        import pkg.f',
                '        z = f(2);',
                '    end',
                'end'
            ].join('\n')
            const outerPersistFUri = await h.addDiskFile('outerPersistF.m', outerPersistFSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerPersistF', [0, 15, 0, 28], [0, 0, 8, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(2, 4, 'f'), makeRef(3, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(2, 4, 'f'), makeRef(3, 4, 'out')],
                            functionOrUnboundReferences: [makeRef(3, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [4, 17, 4, 22], [4, 4, 7, 7], {
                                    isPublic: false,
                                    outputArgs: ['z'],
                                    variableDefinitions: [makeRef(4, 13, 'z'), makeRef(6, 8, 'z')],
                                    variableReferences: [makeRef(4, 13, 'z'), makeRef(6, 8, 'z')],
                                    functionOrUnboundReferences: [makeRef(5, 8, 'import'), makeRef(5, 15, 'pkg.f'), makeRef(6, 12, 'f')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(outerPersistFUri)
            const r19aPersistUsageRes = await h.planRename(outerPersistFUri, [6, 12], 'g')
            assertPlanned(r19aPersistUsageRes)
            assert.strictEqual(
                (r19aPersistUsageRes.workspaceEdit.documentChanges ?? []).some(dc => 'kind' in dc && dc.kind === 'rename'),
                false,
                'Usage-site rename of outer persistent variable on R2019a must NOT rename +pkg/f.m'
            )
            const persistUsageEdits = (r19aPersistUsageRes.workspaceEdit.documentChanges ?? []).filter(
                (dc): dc is TextDocumentEdit => 'textDocument' in dc
            )
            assert.strictEqual(persistUsageEdits.length, 1)
            assert.strictEqual(canonicalFileKey(persistUsageEdits[0].textDocument.uri), canonicalFileKey(outerPersistFUri))
            assert.deepStrictEqual(
                persistUsageEdits[0].edits.map(e => e.range.start.line).sort((a, b) => a - b),
                [1, 2, 6]
            )
            await h.closeDoc(outerPersistFUri)
            h.fileInfoIndex.deleteFile(outerPersistFUri)
            h.eligibleFileKeys.delete(canonicalFileKey(outerPersistFUri))
            await fs.unlink(tryGetNormalizedFsPath(outerPersistFUri)!)

            // 2d. Outer global variable usage site (`outerGlobalF`, line 5, col 12) -> unsupported global
            const outerGlobalFSrc = [
                'function out = outerGlobalF()',
                '    global f',
                '    out = inner();',
                '    function z = inner()',
                '        import pkg.f',
                '        z = f(2);',
                '    end',
                'end'
            ].join('\n')
            const outerGlobalFUri = await h.addDiskFile('outerGlobalF.m', outerGlobalFSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('outerGlobalF', [0, 15, 0, 27], [0, 0, 7, 3], {
                            outputArgs: ['out'],
                            globals: ['f'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(2, 4, 'out')],
                            functionOrUnboundReferences: [makeRef(2, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    isPublic: false,
                                    outputArgs: ['z'],
                                    variableDefinitions: [makeRef(3, 13, 'z'), makeRef(5, 8, 'z')],
                                    variableReferences: [makeRef(3, 13, 'z'), makeRef(5, 8, 'z')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'pkg.f'), makeRef(5, 12, 'f')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(outerGlobalFUri)
            const r19aGlobalUsageRes = await h.planRename(outerGlobalFUri, [5, 12], 'g')
            assertRefused(r19aGlobalUsageRes, 'unsupported')
            assert.strictEqual(r19aGlobalUsageRes.reasonCode, 'global_variable')
            await h.closeDoc(outerGlobalFUri)
            h.fileInfoIndex.deleteFile(outerGlobalFUri)
            h.eligibleFileKeys.delete(canonicalFileKey(outerGlobalFUri))
            await fs.unlink(tryGetNormalizedFsPath(outerGlobalFUri)!)

            // Restore R2026b and clean up outerVarF
            h.fileInfoIndex.deleteFile(outerVarFUri)
            h.eligibleFileKeys.delete(canonicalFileKey(outerVarFUri))
            await fs.unlink(tryGetNormalizedFsPath(outerVarFUri)!)
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2026b',
                isR2019bOrLater: true,
                isR2026aOrLater: true
            }

            // 3. Medium #1: Reverse wildcard capture MUST skip when earlier `import other.*` already wins over `import pkg.*`!
            await h.addDiskFile('+other/newTarget.m', 'function y = newTarget()\n    y = 777;\nend\n', makeCodeInfo({
                package: 'other',
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('newTarget', [0, 13, 0, 22], [0, 0, 2, 3], { outputArgs: ['y'] })
                    ]
                }
            }))
            const wcOrderCallerSrc = [
                'function y = wcOrderCaller()',
                '    import other.*',
                '    import pkg.*',
                '    y = newTarget();',
                'end'
            ].join('\n')
            await h.addDiskFile('wcOrderCaller.m', wcOrderCallerSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('wcOrderCaller', [0, 13, 0, 26], [0, 0, 4, 3], {
                            outputArgs: ['y'],
                            variableDefinitions: [makeRef(0, 9, 'y'), makeRef(3, 4, 'y')],
                            variableReferences: [makeRef(0, 9, 'y'), makeRef(3, 4, 'y')],
                            functionOrUnboundReferences: [makeRef(1, 4, 'import'), makeRef(2, 4, 'import'), makeRef(3, 8, 'newTarget')]
                        })
                    ]
                }
            }))
            // Renaming `pkg.f -> pkg.newTarget` leaves `newTarget()` bound to earlier `import other.*` -> COMPLETE!
            const wcOrderOk = await h.planRename(pkgFUri, [0, 13], 'newTarget')
            assertPlanned(wcOrderOk)

            // 4. Medium #2: External method prototype in `@ProtoC/ProtoC.m` skipped before Step 6 `private/newM.m` check!
            const protoFolderUri = toCanonicalFileUri(path.join(h.rootDir, '@ProtoC'))
            const protoClsSrc = [
                'classdef ProtoC',
                '    methods (Access = private)',
                '        oldM(obj)',
                '    end',
                'end'
            ].join('\n')
            const protoClsUri = await h.addDiskFile('@ProtoC/ProtoC.m', protoClsSrc, makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: protoFolderUri,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [],
                    classScope: {
                        declarationNameId: { name: 'ProtoC', range: [0, 9, 0, 15] },
                        range: [0, 0, 4, 3],
                        isPublic: true,
                        baseClasses: [],
                        propertiesBlocks: [],
                        methodsBlocks: [{ name: 'methods', range: [1, 4, 3, 7] }],
                        eventsBlocks: [],
                        enumerationsBlocks: [],
                        properties: [],
                        enumerations: [],
                        nestedScopes: [
                            makeFn('oldM', [2, 8, 2, 12], [2, 8, 2, 17], { isPublic: false, isPrototype: true, inputArgs: ['obj'] })
                        ]
                    }
                }
            }))
            const protoImplSrc = 'function oldM(obj)\n    disp(obj);\nend\n'
            const protoImplUri = await h.addDiskFile('@ProtoC/oldM.m', protoImplSrc, makeCodeInfo({
                hasClassInfo: true,
                classDefFolder: protoFolderUri,
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('oldM', [0, 9, 0, 13], [0, 0, 2, 3], { isPublic: false, inputArgs: ['obj'] })
                    ]
                }
            }))
            await h.addRawDiskFile('@ProtoC/private/newM.m', 'function newM(obj)\n    disp(obj);\nend\n')
            h.resolveMap.set('ProtoC', { status: 'resolved', uri: protoClsUri, canonicalKey: canonicalFileKey(protoClsUri), fsPath: tryGetNormalizedFsPath(protoClsUri)! })
            await h.openDoc(protoImplUri)

            // No executable calls to `oldM` exist — prototype in `@ProtoC/ProtoC.m` MUST NOT trigger Step 6 capture -> COMPLETE!
            const protoOk = await h.planRename(protoImplUri, [0, 10], 'newM')
            assertPlanned(protoOk)
            const protoChanges = protoOk.workspaceEdit.documentChanges ?? []
            const protoImplEdit = protoChanges.find(c => 'textDocument' in c && c.textDocument.uri === protoImplUri) as TextDocumentEdit
            const protoClassEdit = protoChanges.find(c => 'textDocument' in c && c.textDocument.uri === protoClsUri) as TextDocumentEdit
            assert.ok(protoImplEdit != null)
            assert.ok(protoClassEdit != null)
            assert.deepStrictEqual(protoImplEdit.edits.map(edit => [
                edit.range.start.line, edit.range.start.character, edit.range.end.line, edit.range.end.character, edit.newText
            ]), [[0, 9, 0, 13, 'newM']])
            assert.deepStrictEqual(protoClassEdit.edits.map(edit => [
                edit.range.start.line, edit.range.start.character, edit.range.end.line, edit.range.end.character, edit.newText
            ]), [[2, 8, 2, 12, 'newM']])
            assert.strictEqual(protoChanges.filter(c => 'textDocument' in c).length, 2)
            const protoRenames = protoChanges.filter((c): c is RenameFile => 'kind' in c && c.kind === 'rename')
            assert.deepStrictEqual(protoRenames.map(rename => [rename.oldUri, rename.newUri]), [[
                protoImplUri,
                toCanonicalFileUri(path.join(h.rootDir, '@ProtoC', 'newM.m'))
            ]])

            // 5. Round 7 Medium #1: Nested descendant shielding for variable renames (empirically verified in MATLAB R2026b)
            // 5a. Case A (R2026b): outer `x -> pkgFn`, unedited `inner` has `import pkg.pkgFn; y = pkgFn()` -> COMPLETE!
            const shieldASrc = [
                'function out = shieldA()',
                '    x = 42;',
                '    out = x + inner();',
                '    function y = inner()',
                '        import pkg.pkgFn',
                '        y = pkgFn();',
                '    end',
                'end'
            ].join('\n')
            const shieldAUri = await h.addDiskFile('shieldA.m', shieldASrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('shieldA', [0, 15, 0, 22], [0, 0, 7, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out'), makeRef(2, 10, 'x')],
                            functionOrUnboundReferences: [makeRef(2, 14, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    isPublic: false,
                                    outputArgs: ['y'],
                                    variableDefinitions: [makeRef(3, 13, 'y'), makeRef(5, 8, 'y')],
                                    variableReferences: [makeRef(3, 13, 'y'), makeRef(5, 8, 'y')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'pkg.pkgFn'), makeRef(5, 12, 'pkgFn')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(shieldAUri)
            const shieldARes = await h.planRename(shieldAUri, [1, 4], 'pkgFn')
            assertPlanned(shieldARes)

            // 5b. Case A on R2019a (`!isR2019bOrLater`): outer variable beats nested exact import -> REJECTED!
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2019a',
                isR2019bOrLater: false,
                isR2026aOrLater: false
            }
            const shieldAR19a = await h.planRename(shieldAUri, [1, 4], 'pkgFn')
            assertRefused(shieldAR19a, 'rejected')
            h.envInfo.value = {
                namelengthmax: 63,
                keywords: DEFAULT_MATLAB_KEYWORDS,
                matlabRelease: 'R2026b',
                isR2019bOrLater: true,
                isR2026aOrLater: true
            }
            await h.closeDoc(shieldAUri)

            // 5c. Case A2 (R2026b): `inner` ALSO reads `x` alongside `import pkg.pkgFn` -> REJECTED (would turn `x` into `pkg.pkgFn()`!)
            const shieldA2Src = [
                'function out = shieldA2()',
                '    x = 42;',
                '    out = inner();',
                '    function y = inner()',
                '        import pkg.pkgFn',
                '        y = x + pkgFn();',
                '    end',
                'end'
            ].join('\n')
            const shieldA2Uri = await h.addDiskFile('shieldA2.m', shieldA2Src, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('shieldA2', [0, 15, 0, 23], [0, 0, 7, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            functionOrUnboundReferences: [makeRef(2, 10, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 6, 7], {
                                    isPublic: false,
                                    outputArgs: ['y'],
                                    variableDefinitions: [makeRef(3, 13, 'y'), makeRef(5, 8, 'y')],
                                    variableReferences: [makeRef(3, 13, 'y'), makeRef(5, 8, 'y'), makeRef(5, 12, 'x')],
                                    functionOrUnboundReferences: [makeRef(4, 8, 'import'), makeRef(4, 15, 'pkg.pkgFn'), makeRef(5, 16, 'pkgFn')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(shieldA2Uri)
            const shieldA2Res = await h.planRename(shieldA2Uri, [1, 4], 'pkgFn')
            assertRefused(shieldA2Res, 'rejected')
            await h.closeDoc(shieldA2Uri)

            // 5d. Case B2 (R2026b): unedited `inner(newName)` declares own parameter `newName` -> COMPLETE!
            const shieldB2Src = [
                'function out = shieldB2()',
                '    x = 42;',
                '    out = x + inner(10);',
                '    function y = inner(newName)',
                '        y = newName + 1;',
                '    end',
                'end'
            ].join('\n')
            const shieldB2Uri = await h.addDiskFile('shieldB2.m', shieldB2Src, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('shieldB2', [0, 15, 0, 23], [0, 0, 6, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out'), makeRef(2, 10, 'x')],
                            functionOrUnboundReferences: [makeRef(2, 14, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 5, 7], {
                                    isPublic: false,
                                    inputArgs: ['newName'],
                                    outputArgs: ['y'],
                                    variableDefinitions: [makeRef(3, 13, 'y'), makeRef(3, 23, 'newName'), makeRef(4, 8, 'y')],
                                    variableReferences: [makeRef(3, 13, 'y'), makeRef(3, 23, 'newName'), makeRef(4, 8, 'y'), makeRef(4, 12, 'newName')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(shieldB2Uri)
            const shieldB2Res = await h.planRename(shieldB2Uri, [1, 4], 'newName')
            assertPlanned(shieldB2Res)
            await h.closeDoc(shieldB2Uri)

            // 5e. Case B (R2026b): `inner(x)` shadows `oldName` `x` (NOT `newName`) and calls `newName()` -> MUST REJECT!
            //     (Live MATLAB R2026b proves renaming outer `x -> newName` shares outer `newName` into `inner(x)` and hijacks `newName()`!)
            const shieldBSrc = [
                'function out = shieldB()',
                '    x = 42;',
                '    out = x + inner(10);',
                '    function y = inner(x)',
                '        y = x + newName();',
                '    end',
                'end'
            ].join('\n')
            const shieldBUri = await h.addDiskFile('shieldB.m', shieldBSrc, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('shieldB', [0, 15, 0, 22], [0, 0, 6, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out'), makeRef(2, 10, 'x')],
                            functionOrUnboundReferences: [makeRef(2, 14, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 5, 7], {
                                    isPublic: false,
                                    inputArgs: ['x'],
                                    outputArgs: ['y'],
                                    variableDefinitions: [makeRef(3, 13, 'y'), makeRef(3, 23, 'x'), makeRef(4, 8, 'y')],
                                    variableReferences: [makeRef(3, 13, 'y'), makeRef(3, 23, 'x'), makeRef(4, 8, 'y'), makeRef(4, 12, 'x')],
                                    functionOrUnboundReferences: [makeRef(4, 16, 'newName')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(shieldBUri)
            const shieldBRes = await h.planRename(shieldBUri, [1, 4], 'newName')
            assertRefused(shieldBRes, 'rejected')
            await h.closeDoc(shieldBUri)

            // 5f. Case B4 (R2026b): `inner()` declares `persistent newName` -> MUST REJECT (MATLAB compile error!)
            const shieldB4Src = [
                'function out = shieldB4()',
                '    x = 42;',
                '    out = x + inner();',
                '    function y = inner()',
                '        persistent newName',
                '        newName = 7;',
                '        y = newName;',
                '    end',
                'end'
            ].join('\n')
            const shieldB4Uri = await h.addDiskFile('shieldB4.m', shieldB4Src, makeCodeInfo({
                globalScope: {
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    functionScopes: [
                        makeFn('shieldB4', [0, 15, 0, 23], [0, 0, 8, 3], {
                            outputArgs: ['out'],
                            variableDefinitions: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out')],
                            variableReferences: [makeRef(0, 9, 'out'), makeRef(1, 4, 'x'), makeRef(2, 4, 'out'), makeRef(2, 10, 'x')],
                            functionOrUnboundReferences: [makeRef(2, 14, 'inner')],
                            nestedScopes: [
                                makeFn('inner', [3, 17, 3, 22], [3, 4, 7, 7], {
                                    isPublic: false,
                                    outputArgs: ['y'],
                                    variableDefinitions: [makeRef(3, 13, 'y'), makeRef(5, 8, 'newName'), makeRef(6, 8, 'y')],
                                    variableReferences: [makeRef(3, 13, 'y'), makeRef(5, 8, 'newName'), makeRef(6, 8, 'y'), makeRef(6, 12, 'newName')]
                                })
                            ]
                        })
                    ]
                }
            }))
            await h.openDoc(shieldB4Uri)
            const shieldB4Res = await h.planRename(shieldB4Uri, [1, 4], 'newName')
            assertRefused(shieldB4Res, 'rejected')
            await h.closeDoc(shieldB4Uri)
        } finally {
            await h.cleanup()
        }
    })
})
