// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    LSPErrorCodes,
    Position,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import DocumentIndexer from '../../../src/indexing/DocumentIndexer'
import Indexer from '../../../src/indexing/Indexer'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import NotificationService from '../../../src/notifications/NotificationService'
import PathResolver, { PathResolutionResult } from '../../../src/providers/navigation/PathResolver'
import FieldPathProvider from '../../../src/providers/navigation/FieldPathProvider'
import { RenameEnvironmentInfo, RenameEnvironmentProvider } from '../../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri } from '../../../src/utils/CanonicalUriUtils'

function makeSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: true,
        maxFileSizeForIndexing: 0,
        signIn: false,
        telemetry: false,
        defaultEditor: false,
        ...overrides
    }
}

function makeSimpleCodeInfo (fnName: string, inputs: string[], outputs: string[], endLine: number): CodeInfo {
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
                declarationNameId: { name: fnName, range: [0, 9, 0, 9 + fnName.length] },
                range: [0, 0, endLine, 3],
                isPublic: true,
                isPrototype: false,
                isConstructor: false,
                isStaticMethod: false,
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                nestedScopes: [],
                inputArgs: inputs,
                outputArgs: outputs,
                argumentsBlocks: []
            }]
        }
    }
}

function makeHarness (options: {
    matlabAvailable?: boolean
    indexWorkspace?: boolean
    wsState?: Partial<WorkspaceIndexState>
    envInfo?: RenameEnvironmentInfo | null
    mutateSnapshotOnCall?: boolean
    isUriEligibleForWorkspace?: (uri: string) => boolean
    onEnsurePathReady?: (attemptIndex: number) => void
    onFlushOpenDocs?: (attemptIndex: number) => void
} = {}) {
    const fileInfoIndex = new FileInfoIndex()
    const matlabLifecycleManager = new MatlabLifecycleManager()
    sinon.stub(NotificationService, 'sendNotification')
    sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves(
        options.matlabAvailable === false ? null : ({} as MatlabConnection)
    )
    sinon.stub(ConfigurationManager, 'getConfiguration').resolves(
        makeSettings({ indexWorkspace: options.indexWorkspace ?? true })
    )

    const openDocs = new Map<string, TextDocument>()
    const documentManager = new TextDocuments(TextDocument)
    sinon.stub(documentManager, 'get').callsFake((uri: string) => openDocs.get(canonicalFileKey(uri)))
    sinon.stub(documentManager, 'all').callsFake(() => Array.from(openDocs.values()))

    const eligibleFileKeys = new Set<string>()
    const getState = (): WorkspaceIndexState => ({
        state: options.wsState?.state ?? 'complete',
        epoch: 1,
        mutationEpoch: 1,
        indexedFiles: [],
        failedFiles: options.wsState?.failedFiles ?? [],
        skippedFiles: options.wsState?.skippedFiles ?? [],
        eligibleFileKeys,
        error: options.wsState?.error
    })

    const workspaceIndexer = {
        getState,
        getMutationEpoch: () => 1,
        getWorkspaceFolderUris: () => [toCanonicalFileUri('/repo')],
        isUriEligibleForWorkspace: (uri: string) => options.isUriEligibleForWorkspace?.(uri) ?? true,
        ensureWorkspaceIndexed: sinon.stub().callsFake(async () => getState())
    } as unknown as WorkspaceIndexer

    let flushAttempt = 0
    const documentIndexer = {
        ensureAllOpenDocumentsIndexed: sinon.stub().callsFake(async () => {
            flushAttempt += 1
            options.onFlushOpenDocs?.(flushAttempt)
            return true
        })
    } as unknown as DocumentIndexer

    let pathEpochVal = 1
    let pathReadyAttempt = 0
    const pathSynchronizer = {
        ensurePathReady: sinon.stub().callsFake(async () => {
            pathReadyAttempt += 1
            options.onEnsurePathReady?.(pathReadyAttempt)
            return pathEpochVal
        }),
        getPathEpoch: () => {
            if (options.mutateSnapshotOnCall === true) {
                pathEpochVal += 1
            }
            return pathEpochVal
        }
    } as unknown as PathSynchronizer

    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePathDetailed: sinon.stub().resolves({ status: 'not_found' } as PathResolutionResult)
    } as unknown as PathResolver

    const renameEnvProvider: RenameEnvironmentProvider = {
        getEnvironmentInfo: async () => options.envInfo !== undefined
            ? options.envInfo
            : {
                namelengthmax: 63,
                keywords: new Set(['if', 'end', 'function']),
                matlabRelease: 'R2026b',
                isR2019bOrLater: true,
                isR2026aOrLater: true
            },
        probeSymbolCollisions: async () => []
    }

    const provider = new FieldPathProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        indexer: {} as Indexer,
        documentIndexer,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        renameEnvProvider
    })

    const addFile = (
        fsPath: string,
        src: string,
        fnName: string,
        inputs: string[],
        outputs: string[],
        opts?: { includeInEligible?: boolean, openVersion?: number }
    ): string => {
        const uri = toCanonicalFileUri(fsPath)
        const lines = src.split('\n')
        const ci = makeSimpleCodeInfo(fnName, inputs, outputs, lines.length - 1)
        const nameCol = lines[0].indexOf(fnName)
        ci.globalScope.functionScopes[0].declarationNameId.range = [0, nameCol, 0, nameCol + fnName.length]
        const version = opts?.openVersion ?? 1
        if (opts?.openVersion != null) {
            const token = fileInfoIndex.markDocumentOpen(uri, version)
            fileInfoIndex.commitCodeInfo(uri, ci, token, src)
        } else {
            fileInfoIndex.parseAndStoreCodeInfo(uri, ci, src)
        }
        const key = canonicalFileKey(uri)
        if (opts?.includeInEligible !== false) {
            eligibleFileKeys.add(key)
        }
        openDocs.set(key, TextDocument.create(uri, 'matlab', version, src))
        return uri
    }

    return { provider, documentManager, fileInfoIndex, openDocs, eligibleFileKeys, addFile, makeSimpleCodeInfo }
}

describe('FieldPathProvider structShapeWithStatus (Wave 9b)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('returns typed StructShapeWithStatusResult unsupported when indexWorkspace is false or wsState is idle', async () => {
        const hDisabled = makeHarness({ indexWorkspace: false })
        const uri = hDisabled.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend', 'f', [], ['s'])
        const r1 = await hDisabled.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9),
            maxDepth: 2
        }, hDisabled.documentManager)
        assert.strictEqual(r1.status, 'unsupported')
        assert.strictEqual(r1.producedStatus, 'unsupported')
        assert.strictEqual(r1.consumedStatus, 'unsupported')
        assert.strictEqual(r1.maxDepth, 2)
        assert.strictEqual(r1.fieldCount, 0)
        assert.deepStrictEqual(r1.fields, {})

        sinon.restore()
        const hIdle = makeHarness({ wsState: { state: 'idle' } })
        const uri2 = hIdle.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend', 'f', [], ['s'])
        const r2 = await hIdle.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri: uri2 },
            position: Position.create(0, 9),
            maxDepth: 99
        }, hIdle.documentManager)
        assert.strictEqual(r2.status, 'unsupported')
        assert.strictEqual(r2.maxDepth, 8)
    })

    it('sanitizes maxDepth bounds [1, 8] with default 4 and returns complete struct shape', async () => {
        const h = makeHarness()
        const src = [
            'function cfg = build()',
            'cfg = struct();',
            'cfg.a = struct(\'b\', struct(\'c\', 1));',
            'x = cfg.a.b.c;',
            'end'
        ].join('\n')
        const uri = h.addFile('/repo/build.m', src, 'build', [], ['cfg'])

        // Non-integer maxDepth falls back to default 4
        const resDefault = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9),
            maxDepth: 1.5
        }, h.documentManager)
        assert.strictEqual(resDefault.status, 'complete')
        assert.strictEqual(resDefault.maxDepth, 4)
        assert.strictEqual(resDefault.truncatedByDepth, false)
        assert.strictEqual(resDefault.fieldCount, 3)

        // Clamped low maxDepth=0 -> 1
        const resClamped = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9),
            maxDepth: 0
        }, h.documentManager)
        assert.strictEqual(resClamped.status, 'complete')
        assert.strictEqual(resClamped.maxDepth, 1)
        assert.strictEqual(resClamped.truncatedByDepth, true)
        assert.strictEqual(resClamped.fieldCount, 1)
    })

    it('throws ContentModified when workspace snapshot keeps mutating across attempts', async () => {
        const h = makeHarness({ mutateSnapshotOnCall: true })
        const uri = h.addFile('/repo/f.m', 'function s = f()\ns = struct(\'a\', 1);\nend', 'f', [], ['s'])
        await assert.rejects(
            async () => await h.provider.handleStructShapeWithStatusRequest({
                textDocument: { uri },
                position: Position.create(0, 9)
            }, h.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
    })

    it('M11: retries and returns fresh v2 shape when an open doc mutates during pre-snapshot readiness, and throws ContentModified if stale on both attempts', async () => {
        const v1Src = 'function s = f()\ns = struct(\'oldField\', 1);\nend'
        const v2Src = 'function s = f()\ns = struct(\'newField\', 2);\nend'
        let targetUri = ''
        let targetKey = ''
        let harnessRef: ReturnType<typeof makeHarness> | null = null

        const h = makeHarness({
            onEnsurePathReady: (attempt) => {
                // Mutate open doc to v2 during attempt 1 readiness BEFORE snapshot capture
                if (attempt === 1 && harnessRef != null) {
                    harnessRef.fileInfoIndex.markDocumentChanged(targetUri, 2)
                    harnessRef.openDocs.set(targetKey, TextDocument.create(targetUri, 'matlab', 2, v2Src))
                }
            },
            onFlushOpenDocs: (attempt) => {
                // Attempt 2 flushes and commits v2 index
                if (attempt === 2 && harnessRef != null) {
                    const token = harnessRef.fileInfoIndex.markDocumentChanged(targetUri, 2)
                    const ci2 = harnessRef.makeSimpleCodeInfo('f', [], ['s'], 2)
                    const nameCol = v2Src.split('\n')[0].indexOf('f', 9)
                    ci2.globalScope.functionScopes[0].declarationNameId.range = [0, nameCol, 0, nameCol + 1]
                    harnessRef.fileInfoIndex.commitCodeInfo(targetUri, ci2, token, v2Src)
                }
            }
        })
        harnessRef = h
        targetUri = h.addFile('/repo/f.m', v1Src, 'f', [], ['s'], { openVersion: 1 })
        targetKey = canonicalFileKey(targetUri)

        const res = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri: targetUri },
            position: Position.create(0, 9)
        }, h.documentManager)
        assert.strictEqual(res.status, 'complete')
        assert.ok(res.fields.newField != null, 'Expected retry to analyze fresh v2 buffer')
        assert.strictEqual(res.fields.oldField, undefined)

        // Persistent stale open doc across both attempts throws ContentModified (never returns stale v1)
        sinon.restore()
        let staleRef: ReturnType<typeof makeHarness> | null = null
        let staleUri = ''
        let staleKey = ''
        const hStale = makeHarness({
            onEnsurePathReady: () => {
                if (staleRef != null) {
                    staleRef.fileInfoIndex.markDocumentChanged(staleUri, 2)
                    staleRef.openDocs.set(staleKey, TextDocument.create(staleUri, 'matlab', 2, v2Src))
                }
            }
        })
        staleRef = hStale
        staleUri = hStale.addFile('/repo/f.m', v1Src, 'f', [], ['s'], { openVersion: 1 })
        staleKey = canonicalFileKey(staleUri)
        await assert.rejects(
            async () => await hStale.provider.handleStructShapeWithStatusRequest({
                textDocument: { uri: staleUri },
                position: Position.create(0, 9)
            }, hStale.documentManager),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
    })

    it('M12: returns unsupported when target file is excluded by workspace eligibility rules', async () => {
        const h = makeHarness({
            isUriEligibleForWorkspace: () => false
        })
        const uri = h.addFile(
            '/repo/node_modules/excluded.m',
            'function s = excluded()\ns = struct(\'a\', 1);\nend',
            'excluded',
            [],
            ['s'],
            { includeInEligible: false }
        )
        const res = await h.provider.handleStructShapeWithStatusRequest({
            textDocument: { uri },
            position: Position.create(0, 9)
        }, h.documentManager)
        assert.strictEqual(res.status, 'unsupported')
        assert.ok((res.reason ?? '').includes('excluded'))
    })
})
