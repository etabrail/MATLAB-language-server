// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { CancellationTokenSource, ErrorCodes, LSPErrorCodes, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import ClientConnection from '../../src/ClientConnection'
import FileInfoIndex from '../../src/indexing/FileInfoIndex'
import MatlabNavigationSession, { NavigationSessionDependencies } from '../../src/indexing/MatlabNavigationSession'
import { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, { Settings } from '../../src/lifecycle/ConfigurationManager'
import { parsePlanMutationParams } from '../../src/providers/navigation/MatlabNavigationProtocol'
import { MutationDependencies } from '../../src/refactoring/MutationAnalysis'
import MutationPlanningSession from '../../src/refactoring/MutationPlanningSession'
import { canonicalFileKey } from '../../src/utils/CanonicalUriUtils'
import { assertRefused } from '../helpers/mutationTestSupport'
import getMockConnection from '../mocks/Connection.mock'
import { buildNavigationCodeInfo, commitNavigationFixtureSource, sha256Hex } from '../helpers/navigationAnalysisTestSupport'
import MutationPlanManager, { MutationPlanManagerDependencies } from '../../src/refactoring/MutationPlanManager'

describe('Mutation plan validation', () => {
    it('rejects client-supplied exceptions to workspace freshness checks', async () => {
        const manager = new MutationPlanManager({} as MutationPlanManagerDependencies)
        const request = { planId: 'unissued', editDigest: '0'.repeat(64), closedPlanningUris: [] }
        await assert.rejects(manager.validatePlanFreshness(request),
            (error: unknown) => error instanceof ResponseError && error.code === ErrorCodes.InvalidParams)
    })

    it('rejects extra sync fields and non-file paths before revoking plans', async () => {
        const manager = new MutationPlanManager({} as MutationPlanManagerDependencies)
        const clear = sinon.spy(manager, 'clearAllPlans')
        for (const request of [
            { changedUris: [], force: true },
            { changedUris: ['/workspace/example.m'] },
            { changedUris: ['file:///workspace/example.m#part'] },
            { changedUris: ['file:///workspace/../example.m'] }
        ]) {
            await assert.rejects(manager.syncAfterWorkspaceMutation(request),
                (error: unknown) => error instanceof ResponseError && error.code === ErrorCodes.InvalidParams)
        }
        assert.strictEqual(clear.callCount, 0)
    })
})

describe('Source-bound mutation planning', () => {
    const uri = 'file:///workspace/main.m'
    const text = 'function main()\nend\n'
    const source = { uri, lifecycleState: 'open', openVersion: 0, textUtf8Sha256: sha256Hex(text) } as const
    const target = { kind: 'position', source, position: { line: 0, character: 9 } } as const
    const params = { operation: 'rename', target, newName: 'updated' }

    it('rejects unsupported combinations before preparing the target', () => {
        for (const malformed of [
            { ...params, operation: 'safeDelete' },
            { ...params, newName: ' ' },
            { ...params, target: { ...target, source: { ...source, openVersion: true } } },
            { ...params, target: { ...target, selector: {} } },
            { ...params, target: { ...target, position: { line: 0, character: -1 } } },
            { ...params, target: { ...target, source: { ...source, uri: 'file:///workspace/main.m#part' } } },
            { ...params, target: { ...target, source: { ...source, uri: 'file:///workspace/../main.m' } } }
        ]) {
            assert.throws(() => parsePlanMutationParams(malformed),
                (error: unknown) => error instanceof ResponseError && error.code === ErrorCodes.InvalidParams,
                JSON.stringify(malformed))
        }
    })

    for (const initial of ['partial', 'complete'] as const) {
        it('rechecks a refusal if ' + initial + ' workspace coverage changes during final source verification', async () => {
            const fileInfoIndex = new FileInfoIndex()
            const documents = { all: () => [], get: () => undefined } as unknown as TextDocuments<TextDocument>
            commitNavigationFixtureSource(fileInfoIndex, {
                uri, lifecycleState: 'closed', rawSource: text, codeInfo: buildNavigationCodeInfo(text)
            })
            // The declaration is outside the workspace. An eligible caller finishes indexing
            // while the server rereads the declaration from disk.
            const caller = 'file:///workspace/sub/caller.m'
            const workspace = (state: 'partial' | 'complete', mutationEpoch: number): WorkspaceIndexState => ({
                state, epoch: 1, mutationEpoch, eligibleFileKeys: new Set([canonicalFileKey(caller)]),
                failedFiles: state === 'partial' ? [caller] : [], skippedFiles: []
            })
            let current = workspace(initial, 1)
            let attempts = 0
            const deps = {
                fileInfoIndex,
                documentIndexer: { ensureAllOpenDocumentsIndexed: async () => true },
                matlabLifecycleManager: { isMatlabConnected: () => true },
                pathResolver: { getCacheEpoch: () => 0 },
                pathSynchronizer: { getPathEpoch: () => 0, ensurePathReady: async () => 0 },
                renameEnvProvider: { getEnvironmentInfo: async () => ({ isR2019bOrLater: true }) },
                workspaceIndexer: {
                    getState: () => current,
                    getStatus: () => current,
                    getMutationEpoch: () => current.mutationEpoch,
                    ensureWorkspaceIndexed: async () => current
                },
                readDiskBytes: async () => {
                    if (attempts === 1) current = workspace(initial === 'partial' ? 'complete' : 'partial', 2)
                    return Buffer.from(text)
                }
            } as unknown as MutationDependencies
            const fail = (): never => assert.fail('Refusal must precede edit preparation')
            const session = new MutationPlanningSession(deps, { planRename: fail }, { planSafeDelete: fail },
                { preparePlan: fail, publishPlan: fail })
            const closed = { uri, lifecycleState: 'closed', rawByteSha256: sha256Hex(text) }
            const sandbox = sinon.createSandbox()
            try {
                sandbox.stub(ClientConnection, 'getConnection').returns(getMockConnection())
                sandbox.stub(ConfigurationManager, 'getConfiguration').resolves({ indexWorkspace: true } as Settings)
                sandbox.stub(ClientCapabilitiesManager, 'hasWorkspaceEditDocumentChanges').returns(true)
                sandbox.stub(ClientCapabilitiesManager, 'hasWorkspaceEditResourceOperation').returns(true)
                const result = await session.plan({ ...params, target: { ...target, source: closed } }, documents,
                    { onAttempt: () => { attempts++ } })
                assertRefused(result, initial === 'partial' ? 'unsupported' : 'partial')
                assert.strictEqual(result.scan, 'not_run')
                assert.deepStrictEqual(result.failedFiles, current.failedFiles)
                assert.strictEqual(attempts, 2)
            } finally {
                sandbox.restore()
            }
        })
    }

    it('projects resource, binding, site, and destination conflicts to exact v50 wire shapes without internal messages', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const doc = TextDocument.create(uri, 'matlab', 0, text)
        const documents = { all: () => [doc], get: () => doc } as unknown as TextDocuments<TextDocument>
        commitNavigationFixtureSource(fileInfoIndex, {
            uri, lifecycleState: 'open', openVersion: 0, rawSource: text, codeInfo: buildNavigationCodeInfo(text)
        })
        const range = { start: { line: 1, character: 4 }, end: { line: 1, character: 7 } }
        const relatedUri = 'file:///workspace/other.m'
        const deps = {
            fileInfoIndex,
            documentIndexer: {
                ensureDocumentIndexIsUpdated: async () => true,
                ensureAllOpenDocumentsIndexed: async () => true
            },
            matlabLifecycleManager: { isMatlabConnected: () => true },
            pathResolver: { getCacheEpoch: () => 0 },
            pathSynchronizer: { getPathEpoch: () => 0, ensurePathReady: async () => 0 },
            renameEnvProvider: { getEnvironmentInfo: async () => ({ isR2019bOrLater: true }) },
            workspaceIndexer: {
                getState: () => ({
                    state: 'complete' as const,
                    epoch: 1,
                    mutationEpoch: 1,
                    eligibleFileKeys: new Set([canonicalFileKey(uri)]),
                    failedFiles: [],
                    skippedFiles: []
                }),
                getStatus: () => ({
                    state: 'complete' as const,
                    epoch: 1,
                    mutationEpoch: 1
                }),
                getMutationEpoch: () => 1,
                ensureWorkspaceIndexed: async () => ({
                    state: 'complete' as const,
                    epoch: 1,
                    mutationEpoch: 1,
                    eligibleFileKeys: new Set([canonicalFileKey(uri)]),
                    failedFiles: [],
                    skippedFiles: []
                })
            }
        } as unknown as MutationDependencies
        const fail = (): never => assert.fail('Refusal must not prepare or publish a plan')
        const session = new MutationPlanningSession(deps, {
            planRename: async () => ({
                outcome: 'refused' as const,
                code: 'rejected' as const,
                reasonCode: 'rename_collision' as const,
                reason: 'Internal diagnostic message',
                failedFiles: [],
                skippedFiles: [],
                unresolvedCandidates: [],
                blockingSites: [],
                collisions: [
                    {
                        kind: 'resource_conflict' as const,
                        uri: 'file:///workspace/freshName.m',
                        causes: ['destination_exists' as const, 'filesystem_shadowing' as const],
                        message: 'Internal resource conflict message'
                    },
                    {
                        kind: 'binding_conflict' as const,
                        bindingKind: 'nested_function' as const,
                        uri,
                        range: { start: { line: 2, character: 13 }, end: { line: 2, character: 18 } },
                        message: 'Internal nested function binding message'
                    },
                    {
                        kind: 'binding_conflict' as const,
                        bindingKind: 'variable' as const,
                        uri,
                        range: { start: { line: 0, character: 14 }, end: { line: 0, character: 18 } },
                        message: 'Internal variable binding message'
                    },
                    {
                        kind: 'binding_conflict' as const,
                        bindingKind: 'explicit_import' as const,
                        uri,
                        range: { start: { line: 1, character: 15 }, end: { line: 1, character: 20 } },
                        message: 'Internal explicit import binding message'
                    },
                    ...(['class_name', 'method', 'property', 'event', 'enumeration_member'] as const).map(bindingKind => ({
                        kind: 'binding_conflict' as const,
                        bindingKind,
                        uri: 'file:///workspace/@Box/Box.m',
                        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 9 + bindingKind.length } },
                        message: `Internal ${bindingKind} binding message`
                    })),
                    {
                        kind: 'site_conflict' as const,
                        cause: 'shadows_bare_reference' as const,
                        uri,
                        range,
                        relatedUri,
                        message: 'Internal site collision message'
                    },
                    {
                        kind: 'site_conflict' as const,
                        cause: 'pre_r2026a_class_precedence' as const,
                        uri,
                        range: { start: { line: 4, character: 8 }, end: { line: 4, character: 12 } },
                        message: 'Internal pre-R2026a site message'
                    },
                    {
                        kind: 'destination_conflict' as const,
                        cause: 'builtin_shadowing' as const,
                        uri,
                        message: 'Internal builtin destination message'
                    },
                    {
                        kind: 'destination_conflict' as const,
                        cause: 'pre_r2026a_class_precedence' as const,
                        uri,
                        relatedUri,
                        message: 'Internal pre-R2026a destination message'
                    }
                ]
            })
        }, { planSafeDelete: fail }, { preparePlan: fail, publishPlan: fail })

        const sandbox = sinon.createSandbox()
        try {
            sandbox.stub(ClientConnection, 'getConnection').returns(getMockConnection())
            sandbox.stub(ConfigurationManager, 'getConfiguration').resolves({ indexWorkspace: true } as Settings)
            sandbox.stub(ClientCapabilitiesManager, 'hasWorkspaceEditDocumentChanges').returns(true)
            sandbox.stub(ClientCapabilitiesManager, 'hasWorkspaceEditResourceOperation').returns(true)
            const result = await session.plan(params, documents)
            assertRefused(result, 'rejected')
            assert.ok('collisions' in result)
            assert.strictEqual(result.reasonCode, 'rename_collision')
            assert.deepStrictEqual(result.collisions, [
                {
                    kind: 'resource_conflict',
                    uri: 'file:///workspace/freshName.m',
                    causes: ['destination_exists', 'filesystem_shadowing']
                },
                {
                    kind: 'binding_conflict',
                    bindingKind: 'nested_function',
                    uri,
                    range: { start: { line: 2, character: 13 }, end: { line: 2, character: 18 } }
                },
                {
                    kind: 'binding_conflict',
                    bindingKind: 'variable',
                    uri,
                    range: { start: { line: 0, character: 14 }, end: { line: 0, character: 18 } }
                },
                {
                    kind: 'binding_conflict',
                    bindingKind: 'explicit_import',
                    uri,
                    range: { start: { line: 1, character: 15 }, end: { line: 1, character: 20 } }
                },
                ...(['class_name', 'method', 'property', 'event', 'enumeration_member'] as const).map(bindingKind => ({
                    kind: 'binding_conflict' as const,
                    bindingKind,
                    uri: 'file:///workspace/@Box/Box.m',
                    range: { start: { line: 0, character: 9 }, end: { line: 0, character: 9 + bindingKind.length } }
                })),
                {
                    kind: 'site_conflict',
                    cause: 'shadows_bare_reference',
                    uri,
                    range,
                    relatedUri
                },
                {
                    kind: 'site_conflict',
                    cause: 'pre_r2026a_class_precedence',
                    uri,
                    range: { start: { line: 4, character: 8 }, end: { line: 4, character: 12 } }
                },
                {
                    kind: 'destination_conflict',
                    cause: 'builtin_shadowing',
                    uri
                },
                {
                    kind: 'destination_conflict',
                    cause: 'pre_r2026a_class_precedence',
                    uri,
                    relatedUri
                }
            ])
        } finally {
            sandbox.restore()
        }
    })

    for (const event of ['startup', 'restart']) {
        it('keeps the mutation retry for dependency changes during MATLAB ' + event, async () => {
            const fileInfoIndex = new FileInfoIndex()
            const doc = TextDocument.create(uri, 'matlab', 0, text)
            const documents = { all: () => [doc], get: () => doc } as unknown as TextDocuments<TextDocument>
            commitNavigationFixtureSource(fileInfoIndex, {
                uri, lifecycleState: 'open', openVersion: 0, rawSource: text, codeInfo: buildNavigationCodeInfo(text)
            })

            // An onStart connection can finish while the target is being prepared.
            let revision = event === 'startup' ? null : 'first'
            const deps = {
                fileInfoIndex,
                matlabLifecycleManager: {
                    getEstablishedSessionRevision: () => revision,
                    getMatlabConnection: async () => {
                        revision ??= 'first'
                        return {}
                    }
                },
                documentIndexer: {
                    ensureDocumentParsed: async () => {
                        revision = event === 'startup' ? 'first' : 'second'
                        return true
                    }
                },
                pathResolver: { getCacheEpoch: () => 0 }
            } as unknown as NavigationSessionDependencies
            let attempts = 0
            const published: number[] = []
            const result = await new MatlabNavigationSession(deps).runBoundAnalysis(target, documents, undefined, async guard => {
                if (revision == null) {
                    await deps.matlabLifecycleManager.getMatlabConnection(true)
                    guard.beginSession()
                }
                await guard.prepare()
                await guard.track()
                return ++attempts
            }, attempt => {
                published.push(attempt)
                return attempt
            })
            assert.strictEqual(result, event === 'startup' ? 1 : 2)
            assert.deepStrictEqual(published, [result])
        })
    }

    for (const event of ['dependency', 'source', 'failure', 'cancellation', 'cancellation during invalidation']) {
        it('resolves concurrent mutation planning events in favor of ' + event, async () => {
            const fileInfoIndex = new FileInfoIndex()
            const doc = TextDocument.create(uri, 'matlab', 0, text)
            const documents = { all: () => [doc], get: () => doc } as unknown as TextDocuments<TextDocument>
            const seed = (): void => {
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri, lifecycleState: 'open', openVersion: 0, rawSource: text, codeInfo: buildNavigationCodeInfo(text)
                })
            }
            seed()
            let epoch = 0
            const deps = {
                fileInfoIndex,
                documentIndexer: { ensureDocumentParsed: async () => true },
                pathResolver: { getCacheEpoch: () => epoch },
                matlabLifecycleManager: {}
            } as unknown as NavigationSessionDependencies
            const cancellation = new CancellationTokenSource()
            const failure = new ResponseError(LSPErrorCodes.RequestFailed, 'Planning refused by MATLAB.')
            let attempts = 0
            const published: number[] = []
            const result = new MatlabNavigationSession(deps).runBoundAnalysis(
                target, documents, { cancellationToken: cancellation.token },
                async guard => {
                    await guard.prepare()
                    await guard.track()
                    if (++attempts === 1) {
                        if (event !== 'cancellation') epoch++
                        if (event.startsWith('cancellation')) cancellation.cancel()
                        if (event === 'failure') throw failure
                        if (event === 'source') {
                            fileInfoIndex.markDocumentClosed(uri)
                            seed()
                        }
                    }
                    return attempts
                },
                attempt => { published.push(attempt) }
            )
            if (event === 'failure') {
                await assert.rejects(result, (error: unknown) => error === failure)
            } else if (event === 'source' || event.startsWith('cancellation')) {
                const code = event === 'source' ? LSPErrorCodes.ContentModified : LSPErrorCodes.RequestCancelled
                await assert.rejects(result, (error: unknown) => error instanceof ResponseError && error.code === code)
            } else {
                await result
            }
            assert.deepStrictEqual(published, event === 'dependency' ? [2] : [])
            assert.strictEqual(attempts, event === 'dependency' ? 2 : 1)
        })
    }

    for (const scenario of ['cached', 'uncached', 'deleted during indexing', 'ordinary refresh']) {
        it('checks closed source continuity during preparation: ' + scenario, async () => {
            const fileInfoIndex = new FileInfoIndex()
            const documents = { all: () => [], get: () => undefined } as unknown as TextDocuments<TextDocument>
            const seed = (rawSource: string): void => {
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri, lifecycleState: 'closed', rawSource, codeInfo: buildNavigationCodeInfo(rawSource)
                })
            }
            if (scenario === 'cached') seed(text)
            if (scenario === 'ordinary refresh') seed(text.replace('main', 'old'))
            let exists = true
            const deps = {
                fileInfoIndex,
                pathResolver: { getCacheEpoch: () => 0 },
                matlabLifecycleManager: {},
                documentIndexer: {},
                readDiskBytes: async () => {
                    if (!exists) throw new Error('File removed')
                    return Buffer.from(text)
                },
                workspaceIndexer: {
                    awaitPendingMutations: async () => {
                        if (scenario === 'cached' || scenario === 'uncached') {
                            fileInfoIndex.markDocumentOpen(uri, 1)
                            fileInfoIndex.markDocumentClosed(uri)
                            seed(text)
                        }
                    }
                },
                indexer: {
                    ensureClosedFileIndexedFromDisk: async () => {
                        if (scenario === 'deleted during indexing') {
                            exists = false
                            return { status: 'deleted' }
                        }
                        seed(text)
                        return { status: 'ok' }
                    }
                }
            } as unknown as NavigationSessionDependencies
            let calls = 0
            const closed = { uri, lifecycleState: 'closed', rawByteSha256: sha256Hex(text) } as const
            const plan = new MatlabNavigationSession(deps).runBoundAnalysis(
                { ...target, source: closed }, documents, undefined, async guard => {
                    await guard.prepare()
                    await guard.track()
                    calls++
                }
            )
            if (scenario === 'ordinary refresh') {
                await plan
                assert.strictEqual(calls, 1)
            } else {
                await assert.rejects(plan, (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
                assert.strictEqual(calls, 0)
            }
        })
    }

    for (const scenario of ['version', 'same-version text', 'reopened during path sync', 'closed while parsing', 'closed while planning']) {
        it('reports stale input for ' + scenario, async () => {
            const fileInfoIndex = new FileInfoIndex()
            let doc: TextDocument | undefined = TextDocument.create(uri, 'matlab', 0, text)
            const documents = { all: () => doc == null ? [] : [doc], get: () => doc } as unknown as TextDocuments<TextDocument>
            const seed = (): void => {
                commitNavigationFixtureSource(fileInfoIndex, {
                    uri, lifecycleState: 'open', openVersion: 0,
                    rawSource: text, codeInfo: buildNavigationCodeInfo(text)
                })
            }
            seed()
            if (scenario === 'version') doc = TextDocument.create(uri, 'matlab', 1, text)
            if (scenario === 'same-version text') doc = TextDocument.create(uri, 'matlab', 0, text.replace('main', 'other'))
            const deps = {
                fileInfoIndex,
                pathResolver: { getCacheEpoch: () => 0 },
                matlabLifecycleManager: {},
                documentIndexer: {
                    ensureDocumentParsed: async () => {
                        if (scenario !== 'closed while parsing') return true
                        doc = undefined
                        fileInfoIndex.markDocumentClosed(uri)
                        return false
                    }
                },
                pathSynchronizer: {
                    getPathEpoch: () => 0,
                    ensurePathReady: async () => {
                        if (scenario === 'reopened during path sync') {
                            fileInfoIndex.markDocumentClosed(uri)
                            doc = TextDocument.create(uri, 'matlab', 0, text)
                            seed()
                        }
                        return 0
                    }
                }
            } as unknown as NavigationSessionDependencies
            const plan = new MatlabNavigationSession(deps).runBoundAnalysis(target, documents, undefined, async guard => {
                await guard.prepare()
                await guard.track()
                if (scenario === 'closed while planning') doc = undefined
            })
            await assert.rejects(plan,
                (error: unknown) => error instanceof ResponseError && error.code === LSPErrorCodes.ContentModified)
        })
    }
})
