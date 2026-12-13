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

    let wsEpoch = 1
    const eligibleFileKeys = new Set<string>()
    const getState = (): WorkspaceIndexState => ({
        state: options.wsState?.state ?? 'complete',
        epoch: wsEpoch,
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
        isUriEligibleForWorkspace: () => true,
        ensureWorkspaceIndexed: sinon.stub().callsFake(async () => getState())
    } as unknown as WorkspaceIndexer

    const ensureAllOpenStub = sinon.stub().resolves(true)
    const documentIndexer = {
        ensureAllOpenDocumentsIndexed: ensureAllOpenStub
    } as unknown as DocumentIndexer

    let pathEpochVal = 1
    const pathSynchronizer = {
        ensurePathReady: sinon.stub().callsFake(async () => pathEpochVal),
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

    const addFile = (fsPath: string, src: string, fnName: string, inputs: string[], outputs: string[]): string => {
        const uri = toCanonicalFileUri(fsPath)
        const ci = makeSimpleCodeInfo(fnName, inputs, outputs, src.split('\n').length - 1)
        fileInfoIndex.parseAndStoreCodeInfo(uri, ci, src)
        const key = canonicalFileKey(uri)
        eligibleFileKeys.add(key)
        openDocs.set(key, TextDocument.create(uri, 'matlab', 1, src))
        return uri
    }

    return { provider, documentManager, ensureAllOpenStub, fileInfoIndex, addFile }
}

describe('FieldPathProvider (Wave 9a)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('throws RequestFailed when MATLAB is unavailable and returns unsupported when indexWorkspace=false or wsState=idle', async () => {
        const h1 = makeHarness({ matlabAvailable: false })
        const u1 = h1.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend', 'a', [], [])
        await assert.rejects(
            async () => await h1.provider.handleFieldPathUsagesWithStatusRequest(
                { textDocument: { uri: u1 }, position: Position.create(1, 2) },
                h1.documentManager
            ),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed
        )
        sinon.restore()

        const h2 = makeHarness({ indexWorkspace: false })
        const u2 = h2.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend', 'a', [], [])
        const r2 = await h2.provider.handleFieldPathUsagesWithStatusRequest(
            { textDocument: { uri: u2 }, position: Position.create(1, 2) },
            h2.documentManager
        )
        assert.strictEqual(r2.status, 'unsupported')
        sinon.restore()

        const h3 = makeHarness({ wsState: { state: 'idle' } })
        const u3 = h3.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend', 'a', [], [])
        const r3 = await h3.provider.handleFieldPathUsagesWithStatusRequest(
            { textDocument: { uri: u3 }, position: Position.create(1, 2) },
            h3.documentManager
        )
        assert.strictEqual(r3.status, 'unsupported')
    })

    it('flushes all open docs, throws on failed workspace indexing or repeated snapshot mutation, and downgrades all categories on failedFiles/missingReleaseEnv', async () => {
        const hFail = makeHarness({ wsState: { state: 'failed', error: 'disk error' } })
        const uFail = hFail.addFile('/repo/a.m', 'function a()\ns.x = 1;\nend', 'a', [], [])
        await assert.rejects(
            async () => await hFail.provider.handleFieldPathUsagesWithStatusRequest(
                { textDocument: { uri: uFail }, position: Position.create(1, 2) },
                hFail.documentManager
            ),
            /disk error/
        )
        sinon.restore()

        const hMut = makeHarness({ mutateSnapshotOnCall: true })
        const uMut = hMut.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend', 'a', [], [])
        await assert.rejects(
            async () => await hMut.provider.handleFieldPathUsagesWithStatusRequest(
                { textDocument: { uri: uMut }, position: Position.create(3, 6) },
                hMut.documentManager
            ),
            (err: unknown) => err instanceof ResponseError && err.code === LSPErrorCodes.ContentModified
        )
        assert.strictEqual(hMut.ensureAllOpenStub.callCount, 2)
        sinon.restore()

        const hPartial = makeHarness({
            envInfo: null,
            wsState: { failedFiles: [toCanonicalFileUri('/repo/broken.m')] }
        })
        const uPart = hPartial.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend', 'a', [], [])
        const rPart = await hPartial.provider.handleFieldPathUsagesWithStatusRequest(
            { textDocument: { uri: uPart }, position: Position.create(3, 6) },
            hPartial.documentManager
        )
        assert.strictEqual(rPart.status, 'partial')
        assert.strictEqual(rPart.producers.status, 'partial')
        assert.strictEqual(rPart.readers.status, 'partial')
        assert.strictEqual(rPart.existenceChecks.status, 'partial')
        assert.strictEqual(rPart.failedFiles.length, 1)
    })

    it('downgrades all categories on partial workspace discovery with empty failed/skipped arrays and refreshes workspace roots on retry (#4, #19)', async () => {
        // #4: wsState.state === 'partial' with empty failedFiles/skippedFiles must downgrade ALL categories
        const hDisc = makeHarness({
            wsState: {
                state: 'partial',
                error: 'Directory scan permission denied',
                failedFiles: [],
                skippedFiles: []
            }
        })
        const uDisc = hDisc.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend', 'a', [], [])
        const rDisc = await hDisc.provider.handleFieldPathUsagesWithStatusRequest(
            { textDocument: { uri: uDisc }, position: Position.create(3, 6) },
            hDisc.documentManager
        )
        assert.strictEqual(rDisc.status, 'partial')
        assert.strictEqual(rDisc.producers.status, 'partial')
        assert.strictEqual(rDisc.readers.status, 'partial')
        assert.strictEqual(rDisc.existenceChecks.status, 'partial')
        assert.ok((rDisc.reason ?? '').includes('Directory scan permission denied'), rDisc.reason)
        sinon.restore()

        // #19: Rebuilds workspace roots inside each retry attempt when workspace folders change between attempts
        const hRetry = makeHarness({})
        const uRetry = hRetry.addFile('/repo/a.m', 'function a()\ns = struct();\ns.x = 1;\nv = s.x;\nend', 'a', [], [])
        let folderCallCount = 0
        let pathCheckCount = 0
        const depsAny = (hRetry.provider as unknown as {
            deps: {
                workspaceIndexer: { getWorkspaceFolderUris: () => string[] }
                pathSynchronizer: { getPathEpoch: () => number, ensurePathReady: () => Promise<number> }
            }
        }).deps
        depsAny.workspaceIndexer.getWorkspaceFolderUris = () => {
            folderCallCount += 1
            return folderCallCount === 1
                ? [toCanonicalFileUri('/repo')]
                : [toCanonicalFileUri('/repo'), toCanonicalFileUri('/extra')]
        }
        depsAny.pathSynchronizer.ensurePathReady = async () => (folderCallCount === 1 ? 1 : 2)
        depsAny.pathSynchronizer.getPathEpoch = () => {
            pathCheckCount += 1
            // Attempt 1 captured pathEpoch=1, verification sees 2 -> triggers retry; Attempt 2 captures 2, sees 2 -> succeeds!
            return 2
        }
        const rRetry = await hRetry.provider.handleFieldPathUsagesWithStatusRequest(
            { textDocument: { uri: uRetry }, position: Position.create(3, 6) },
            hRetry.documentManager
        )
        assert.strictEqual(rRetry.status, 'complete')
        assert.strictEqual(folderCallCount, 2, 'getWorkspaceFolderUris must be called on each retry attempt')
        assert.ok(pathCheckCount >= 2)
    })
})
