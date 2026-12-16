// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { CancellationTokenSource, ErrorCodes, LSPErrorCodes, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from '../../src/indexing/FileInfoIndex'
import MatlabNavigationSession, { NavigationSessionDependencies } from '../../src/indexing/MatlabNavigationSession'
import { parsePlanMutationParams } from '../../src/providers/navigation/MatlabNavigationProtocol'
import { buildNavigationCodeInfo, commitNavigationFixtureSource, sha256Hex } from '../helpers/navigationAnalysisTestSupport'
import MutationPlanManager, { MutationPlanManagerDependencies } from '../../src/refactoring/MutationPlanManager'

describe('Mutation plan validation', () => {
    it('rejects client-supplied exceptions to workspace freshness checks', async () => {
        const manager = new MutationPlanManager({} as MutationPlanManagerDependencies)
        const request = { planId: 'unissued', editDigest: '0'.repeat(64), closedPlanningUris: [] }
        await assert.rejects(manager.validatePlanFreshness(request),
            (error: unknown) => error instanceof ResponseError && error.code === ErrorCodes.InvalidParams)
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
