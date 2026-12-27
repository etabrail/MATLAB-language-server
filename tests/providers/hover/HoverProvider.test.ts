// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import {
    Location,
    MarkupContent,
    MarkupKind,
    Position,
    Range,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { CodeInfo } from '../../../src/indexing/FileInfoIndex'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import HoverProvider from '../../../src/providers/hover/HoverProvider'
import {
    buildExternalHelpCacheKey,
    MvmExternalHelpProvider,
    MvmHelpClient
} from '../../../src/providers/hover/MvmExternalHelpProvider'
import type { DefinitionWithStatusResult } from '../../../src/providers/navigation/DefinitionResults'
import DefinitionProvider from '../../../src/providers/navigation/DefinitionProvider'
import NavigationSupportProvider from '../../../src/providers/navigation/NavigationSupportProvider'
import PathResolver from '../../../src/providers/navigation/PathResolver'

const CALLER_URI = 'file:///repo/matlab/caller.m'
const TARGET_URI = 'file:///repo/matlab/src/+aa/targetFn.m'

function makeMdaStruct (fields: Record<string, unknown>): unknown {
    const mwdata: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) {
        if (typeof v === 'string') {
            mwdata[k] = [{ mwtype: 'char', mwsize: [1, v.length], mwdata: [v] }]
        } else if (typeof v === 'boolean') {
            mwdata[k] = [v]
        } else {
            mwdata[k] = [v]
        }
    }
    return { mwtype: 'struct', mwsize: [1, 1], mwdata }
}

describe('HoverProvider & MvmExternalHelpProvider (Wave 8b & 8c)', () => {
    let fileInfoIndex: FileInfoIndex
    let lifecycleManager: MatlabLifecycleManager
    let documentManager: TextDocuments<TextDocument>
    let isConnected: boolean
    let mvmReady: boolean
    let getConnectionSpy: sinon.SinonStub

    beforeEach(() => {
        fileInfoIndex = new FileInfoIndex()
        lifecycleManager = new MatlabLifecycleManager()
        isConnected = true
        mvmReady = true
        sinon.stub(lifecycleManager, 'isMatlabConnected').callsFake(() => isConnected)
        sinon.stub(lifecycleManager, 'hasEstablishedMatlabSession').callsFake(() => isConnected)
        getConnectionSpy = sinon.stub(lifecycleManager, 'getMatlabConnection').resolves({} as any)

        const callerDoc = TextDocument.create(CALLER_URI, 'matlab', 1, 'y = aa.targetFn(1);\n')
        documentManager = {
            get: (u: string) => (u === CALLER_URI ? callerDoc : undefined),
            all: () => [callerDoc]
        } as unknown as TextDocuments<TextDocument>
    })

    afterEach(() => {
        sinon.restore()
    })

    it('returns null nonblockingly when MATLAB is disconnected, startup is pending, or MVM is not ready', async () => {
        const navStub = {
            resolveDefinitionForHover: sinon.stub().resolves({
                status: 'resolved',
                locations: [Location.create(TARGET_URI, Range.create(0, 13, 0, 21))]
            } satisfies DefinitionWithStatusResult)
        } as unknown as NavigationSupportProvider

        const provider = new HoverProvider({
            matlabLifecycleManager: lifecycleManager,
            mvm: { isReady: () => mvmReady },
            fileInfoIndex,
            navigationSupportProvider: navStub
        })

        // 1. Disconnected / pending connectionPromise -> does not even call resolveDefinitionForHover or getMatlabConnection
        isConnected = false
        const resDisconnected = await provider.handleHoverRequest(
            { textDocument: { uri: CALLER_URI }, position: Position.create(0, 9) },
            documentManager
        )
        assert.strictEqual(resDisconnected, null)
        assert.ok((navStub.resolveDefinitionForHover as sinon.SinonStub).notCalled)
        assert.ok(getConnectionSpy.notCalled)

        // 2. Real pending connectionPromise (where isMatlabConnected() === true, hasEstablishedMatlabSession() === false)
        //    even if mvmReady were stale-true: BOTH HoverProvider AND DefinitionProvider.resolveDefinitionForHover return null immediately!
        const pendingLm = new MatlabLifecycleManager()
        ;(pendingLm as unknown as { connectionPromise: Promise<unknown> }).connectionPromise = new Promise(() => {
            // intentionally never settles
        })
        assert.strictEqual(pendingLm.isMatlabConnected(), true)
        assert.strictEqual(pendingLm.hasEstablishedMatlabSession(), false)

        const pendingHoverProvider = new HoverProvider({
            matlabLifecycleManager: pendingLm,
            mvm: { isReady: () => true },
            fileInfoIndex,
            navigationSupportProvider: navStub
        })
        const resPending = await pendingHoverProvider.handleHoverRequest(
            { textDocument: { uri: CALLER_URI }, position: Position.create(0, 9) },
            documentManager
        )
        assert.strictEqual(resPending, null)
        assert.ok((navStub.resolveDefinitionForHover as sinon.SinonStub).notCalled)

        const prepareTargetSession = sinon.stub()
        const realDefProvider = new DefinitionProvider(pendingLm, { prepareTargetSession })
        const defPending = await realDefProvider.resolveDefinitionForHover(
            { textDocument: { uri: CALLER_URI }, position: Position.create(0, 9) },
            documentManager
        )
        assert.strictEqual(defPending, null)
        assert.ok(prepareTargetSession.notCalled)

        // 3. Connected socket, MVM not ready -> returns null immediately
        isConnected = true
        mvmReady = false
        const resMvmUnready = await provider.handleHoverRequest(
            { textDocument: { uri: CALLER_URI }, position: Position.create(0, 9) },
            documentManager
        )
        assert.strictEqual(resMvmUnready, null)
        assert.ok((navStub.resolveDefinitionForHover as sinon.SinonStub).notCalled)
    })

    it('omits Hover.range on cross-file resolved targets and returns null on ambiguous/unsupported', async () => {
        const targetSrc = 'function y = targetFn(x)\n%TARGETFN Cross-file target.\ny = x + 1;\nend\n'
        const targetCodeInfo: CodeInfo = {
            package: 'aa',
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
                    declarationNameId: { name: 'targetFn', range: [0, 13, 0, 21] },
                    range: [0, 0, 3, 3],
                    isPublic: true,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    inputArgs: ['x'],
                    outputArgs: ['y'],
                    argumentsBlocks: []
                }]
            }
        }
        fileInfoIndex.parseAndStoreCodeInfo(TARGET_URI, targetCodeInfo, targetSrc)

        const resolveStub = sinon.stub()
        const navStub = { resolveDefinitionForHover: resolveStub } as unknown as NavigationSupportProvider
        const provider = new HoverProvider({
            matlabLifecycleManager: lifecycleManager,
            mvm: { isReady: () => mvmReady },
            fileInfoIndex,
            navigationSupportProvider: navStub
        })

        // Cross-file resolved -> Hover.range MUST be undefined
        resolveStub.resolves({
            status: 'resolved',
            locations: [Location.create(TARGET_URI, Range.create(0, 13, 0, 21))]
        } satisfies DefinitionWithStatusResult)
        const hover = await provider.handleHoverRequest(
            { textDocument: { uri: CALLER_URI }, position: Position.create(0, 10) },
            documentManager
        )
        assert.ok(hover != null)
        assert.strictEqual(hover.range, undefined, 'Cross-file hover must omit Hover.range')
        assert.ok(MarkupContent.is(hover.contents))
        assert.strictEqual(hover.contents.kind, MarkupKind.Markdown)
        assert.ok(hover.contents.value.includes('aa.targetFn'))
        assert.ok(hover.contents.value.includes('TARGETFN Cross-file target.'))

        // Ambiguous & unsupported fail closed to null
        for (const badStatus of ['ambiguous', 'unsupported'] as const) {
            resolveStub.resolves({
                status: badStatus,
                locations: [],
                ...(badStatus === 'ambiguous'
                    ? { ambiguityCodes: ['import_scope'] as const, candidates: [] }
                    : { reason: 'test reason' })
            } satisfies DefinitionWithStatusResult)
            const badHover = await provider.handleHoverRequest(
                { textDocument: { uri: CALLER_URI }, position: Position.create(0, 10) },
                documentManager
            )
            assert.strictEqual(badHover, null)
        }
    })

    it('separates context-sensitive/shadowed external targets, coalesces in-flight queries, fences stale completions, and enforces soft response timeout', async () => {
        let pathEpoch = 1
        let resolverEpoch = 1
        const serializedQueue: Array<() => Promise<unknown>> = []
        let draining = false

        const drainQueue = async (): Promise<void> => {
            if (draining) {
                return
            }
            draining = true
            try {
                while (serializedQueue.length > 0) {
                    const nextOp = serializedQueue.shift()!
                    await nextOp()
                }
            } finally {
                draining = false
            }
        }

        let lastQueuedFakeOp: Promise<unknown> = Promise.resolve()
        const fakePathSync = {
            getPathEpoch: () => pathEpoch,
            ensurePathReady: async () => pathEpoch,
            runSerializedPathOp: <T>(op: () => Promise<T>): Promise<T> => {
                const p = new Promise<T>((resolve, reject) => {
                    serializedQueue.push(async () => {
                        try {
                            resolve(await op())
                        } catch (err) {
                            reject(err)
                        }
                    })
                    void drainQueue()
                })
                lastQueuedFakeOp = p.catch(() => null)
                return p
            }
        } as unknown as PathSynchronizer

        const fakePathResolver = {
            getCacheEpoch: () => resolverEpoch
        } as unknown as PathResolver

        const fevalStub = sinon.stub()
        const fakeMvm: MvmHelpClient = {
            isReady: () => mvmReady,
            feval: fevalStub
        }

        // 1. Context-sensitive / shadowed external cache key separation
        const keyA = buildExternalHelpCacheKey(
            { origin: 'file', qualifiedName: 'shadowFn', uri: 'file:///c%3A/toolboxA/shadowFn.m', kind: 'function' },
            'file:///repo/dir1/a.m'
        )
        const keyB = buildExternalHelpCacheKey(
            { origin: 'file', qualifiedName: 'shadowFn', uri: 'file:///c%3A/toolboxB/shadowFn.m', kind: 'function' },
            'file:///repo/dir2/b.m'
        )
        const keyBuiltinCtx1 = buildExternalHelpCacheKey(
            { origin: 'builtin', qualifiedName: 'helper', kind: 'builtin' },
            'file:///repo/dir1/a.m'
        )
        const keyBuiltinCtx2 = buildExternalHelpCacheKey(
            { origin: 'builtin', qualifiedName: 'helper', kind: 'builtin' },
            'file:///repo/dir2/b.m'
        )
        assert.notStrictEqual(keyA, keyB)
        assert.notStrictEqual(keyBuiltinCtx1, keyBuiltinCtx2)

        const extProvider = new MvmExternalHelpProvider(fakeMvm, fakePathSync, fakePathResolver, 40)

        // 2. Concurrent in-flight coalescing + caching
        fevalStub.onFirstCall().callsFake(async () => {
            return {
                result: [makeMdaStruct({
                    status: 'ok',
                    name: 'rcosdesign',
                    helpText: 'RCOSDESIGN Raised cosine FIR design.',
                    resolvedPath: 'C:/MATLAB/toolbox/signal/rcosdesign.m',
                    whichDescription: '',
                    truncated: false
                })]
            }
        })

        const targetRcos = {
            origin: 'file' as const,
            qualifiedName: 'rcosdesign',
            uri: 'file:///c%3A/MATLAB/toolbox/signal/rcosdesign.m',
            kind: 'function' as const
        }
        const [md1, md2] = await Promise.all([
            extProvider.getExternalHoverMarkdown(targetRcos, CALLER_URI),
            extProvider.getExternalHoverMarkdown(targetRcos, CALLER_URI)
        ])
        assert.strictEqual(fevalStub.callCount, 1, 'Expected duplicate in-flight lookups to coalesce')
        assert.strictEqual(md1, md2)
        assert.ok(md1.includes('RCOSDESIGN Raised cosine FIR design.'))

        // Cached hit does not invoke feval again
        const mdCached = await extProvider.getExternalHoverMarkdown(targetRcos, CALLER_URI)
        assert.strictEqual(fevalStub.callCount, 1)
        assert.strictEqual(mdCached, md1)

        // 3. Stale in-flight invalidation does NOT poison cache
        let releaseSlow!: (val: unknown) => void
        let markSecondFevalEntered!: () => void
        const secondFevalEntered = new Promise<void>(resolve => {
            markSecondFevalEntered = resolve
        })
        fevalStub.onSecondCall().callsFake(async () => {
            markSecondFevalEntered()
            return await new Promise(resolve => {
                releaseSlow = resolve
            })
        })
        const targetStale = {
            origin: 'file' as const,
            qualifiedName: 'upfirdn',
            uri: 'file:///c%3A/MATLAB/toolbox/signal/upfirdn.m',
            kind: 'function' as const
        }
        const staleLookup = extProvider.lookupExternalHelpBounded(targetStale, CALLER_URI)
        await secondFevalEntered
        extProvider.invalidateCache()
        releaseSlow({
            result: [makeMdaStruct({
                status: 'ok',
                name: 'upfirdn',
                helpText: 'STALE HELP SHOULD NOT CACHE',
                resolvedPath: 'C:/MATLAB/toolbox/signal/upfirdn.m',
                whichDescription: '',
                truncated: false
            })]
        })
        const staleRes = await staleLookup
        assert.strictEqual(staleRes, null)

        // Subsequent fresh lookup must call feval again (proving stale result was NOT cached)
        fevalStub.onThirdCall().resolves({
            result: [makeMdaStruct({
                status: 'ok',
                name: 'upfirdn',
                helpText: 'FRESH UPFIRDN HELP',
                resolvedPath: 'C:/MATLAB/toolbox/signal/upfirdn.m',
                whichDescription: '',
                truncated: false
            })]
        })
        const freshMd = await extProvider.getExternalHoverMarkdown(targetStale, CALLER_URI)
        assert.strictEqual(fevalStub.callCount, 3)
        assert.ok(freshMd.includes('FRESH UPFIRDN HELP'))

        // 4. Soft response timeout returns minimal metadata promptly while late completion populates cache cleanly
        let releaseLate!: (val: unknown) => void
        fevalStub.onCall(3).returns(new Promise(resolve => {
            releaseLate = resolve
        }))
        const targetSlow = {
            origin: 'file' as const,
            qualifiedName: 'RandStream',
            uri: 'file:///c%3A/MATLAB/toolbox/matlab/randfun/RandStream.m',
            kind: 'class' as const
        }
        const clock1 = sinon.useFakeTimers()
        let timedOutMd: string
        try {
            const timedOutPromise = extProvider.getExternalHoverMarkdown(targetSlow, CALLER_URI)
            await clock1.tickAsync(50)
            timedOutMd = await timedOutPromise
        } finally {
            clock1.restore()
        }
        assert.ok(timedOutMd.includes('% external class — RandStream'))
        assert.ok(timedOutMd.includes('RandStream.m'))

        releaseLate({
            result: [makeMdaStruct({
                status: 'ok',
                name: 'RandStream',
                helpText: 'RANDSTREAM Parallel random number stream.',
                resolvedPath: 'C:/MATLAB/toolbox/matlab/randfun/RandStream.m',
                whichDescription: '',
                truncated: false
            })]
        })
        await lastQueuedFakeOp

        // Next lookup hits the populated cache while queue serialization remains healthy
        const afterLateMd = await extProvider.getExternalHoverMarkdown(targetSlow, CALLER_URI)
        assert.strictEqual(fevalStub.callCount, 4)
        assert.ok(afterLateMd.includes('RANDSTREAM Parallel random number stream.'))

        // Epoch bump invalidates cache
        resolverEpoch += 1
        pathEpoch += 1
        fevalStub.onCall(4).resolves({
            result: [makeMdaStruct({
                status: 'ok',
                name: 'RandStream',
                helpText: 'RANDSTREAM Epoch 2 help.',
                resolvedPath: 'C:/MATLAB/toolbox/matlab/randfun/RandStream.m',
                whichDescription: '',
                truncated: false
            })]
        })
        const epoch2Md = await extProvider.getExternalHoverMarkdown(targetSlow, CALLER_URI)
        assert.strictEqual(fevalStub.callCount, 5)
        assert.ok(epoch2Md.includes('RANDSTREAM Epoch 2 help.'))

        // 5. Deferred ensurePathReady() is ALSO bounded by responseTimeoutMs (High #1)
        let releasePathReady!: (epoch: number) => void
        const pathReadyDeferred = new Promise<number>(resolve => {
            releasePathReady = resolve
        })
        let lastSlowPathOp: Promise<unknown> = Promise.resolve()
        const slowPathSync = {
            getPathEpoch: () => pathEpoch,
            ensurePathReady: async () => await pathReadyDeferred,
            runSerializedPathOp: async <T>(op: () => Promise<T>): Promise<T> => {
                const p = op()
                lastSlowPathOp = p.catch(() => null)
                return await p
            }
        } as unknown as PathSynchronizer
        const slowPathProvider = new MvmExternalHelpProvider(fakeMvm, slowPathSync, fakePathResolver, 30)
        const targetDeferredSync = {
            origin: 'file' as const,
            qualifiedName: 'fft',
            uri: 'file:///c%3A/MATLAB/toolbox/matlab/datafun/fft.m',
            kind: 'function' as const
        }
        fevalStub.onCall(5).resolves({
            result: [makeMdaStruct({
                status: 'ok',
                name: 'fft',
                helpText: 'FFT Discrete Fourier transform.',
                resolvedPath: 'C:/MATLAB/toolbox/matlab/datafun/fft.m',
                whichDescription: '',
                truncated: false
            })]
        })
        const clock2 = sinon.useFakeTimers()
        let syncCappedMd: string
        try {
            const syncCappedPromise = slowPathProvider.getExternalHoverMarkdown(targetDeferredSync, CALLER_URI)
            await clock2.tickAsync(40)
            syncCappedMd = await syncCappedPromise
        } finally {
            clock2.restore()
        }
        assert.ok(syncCappedMd.includes('% external function — fft'))
        assert.ok(!syncCappedMd.includes('FFT Discrete Fourier transform.'))

        // Once ensurePathReady settles while generation/epochs remain current, late completion caches cleanly
        releasePathReady(pathEpoch)
        await pathReadyDeferred
        await Promise.resolve()
        await lastSlowPathOp
        const afterSyncSettledMd = await slowPathProvider.getExternalHoverMarkdown(targetDeferredSync, CALLER_URI)
        assert.strictEqual(fevalStub.callCount, 6)
        assert.ok(afterSyncSettledMd.includes('FFT Discrete Fourier transform.'))

        // 6. Malformed status='ok', MVM error, rejected feval, and status='not_found' are NEVER cached (Medium #7)
        const uncachedTarget = {
            origin: 'file' as const,
            qualifiedName: 'malformedTarget',
            uri: 'file:///c%3A/MATLAB/toolbox/malformedTarget.m',
            kind: 'function' as const
        }
        fevalStub.onCall(6).resolves({ result: [{ status: 'ok' }] })
        fevalStub.onCall(7).resolves({ result: [{ status: 'ok', name: 'malformedTarget', helpText: 42, resolvedPath: '', whichDescription: '', truncated: false }] })
        fevalStub.onCall(8).resolves({ error: { msg: 'MVM failure' } })
        fevalStub.onCall(9).rejects(new Error('transport rejected'))
        fevalStub.onCall(10).resolves({ result: [makeMdaStruct({ status: 'not_found', name: 'malformedTarget' })] })
        fevalStub.onCall(11).resolves({
            result: [makeMdaStruct({
                status: 'ok',
                name: 'malformedTarget',
                helpText: 'VALID RECOVERED HELP',
                resolvedPath: 'C:/MATLAB/toolbox/malformedTarget.m',
                whichDescription: '',
                truncated: false
            })]
        })

        for (let attempt = 0; attempt < 5; attempt++) {
            const badInfo = await extProvider.lookupExternalHelpBounded(uncachedTarget, CALLER_URI)
            assert.strictEqual(badInfo, null, `Attempt ${attempt} should return null without caching`)
        }
        const recoveredMd = await extProvider.getExternalHoverMarkdown(uncachedTarget, CALLER_URI)
        assert.strictEqual(fevalStub.callCount, 12)
        assert.ok(recoveredMd.includes('VALID RECOVERED HELP'))
    })

    describe('V9 identity', () => {
        it('separates equal names in different folders, derives native fsPath from file URI, and isolates pathless caller contexts', async () => {
            const fevalStub = sinon.stub()
            fevalStub.onCall(0).resolves({
                result: [makeMdaStruct({
                    status: 'ok',
                    name: 'dupFn',
                    helpText: 'HELP FROM FOLDER A',
                    resolvedPath: 'C:/toolboxA/dupFn.m',
                    whichDescription: '',
                    truncated: false
                })]
            })
            fevalStub.onCall(1).resolves({
                result: [makeMdaStruct({
                    status: 'ok',
                    name: 'dupFn',
                    helpText: 'HELP FROM FOLDER B',
                    resolvedPath: 'C:/toolboxB/dupFn.m',
                    whichDescription: '',
                    truncated: false
                })]
            })
            fevalStub.onCall(2).resolves({
                result: [makeMdaStruct({
                    status: 'ok',
                    name: 'MetaCls',
                    helpText: 'META HELP DIR 1',
                    resolvedPath: '',
                    whichDescription: 'MetaCls is a built-in class',
                    truncated: false
                })]
            })
            fevalStub.onCall(3).resolves({
                result: [makeMdaStruct({
                    status: 'ok',
                    name: 'MetaCls',
                    helpText: 'META HELP DIR 2',
                    resolvedPath: '',
                    whichDescription: 'MetaCls is a built-in class',
                    truncated: false
                })]
            })

            const fakeMvm: MvmHelpClient = {
                isReady: () => true,
                feval: fevalStub
            }
            const extProvider = new MvmExternalHelpProvider(fakeMvm, undefined, undefined, 0)

            const fileTargetA = {
                origin: 'file' as const,
                qualifiedName: 'dupFn',
                kind: 'function' as const,
                uri: 'file:///c%3A/toolboxA/dupFn.m'
            }
            const fileTargetB = {
                origin: 'file' as const,
                qualifiedName: 'dupFn',
                kind: 'function' as const,
                uri: 'file:///c%3A/toolboxB/dupFn.m'
            }
            const metaTarget = {
                origin: 'metadata' as const,
                qualifiedName: 'MetaCls',
                kind: 'class' as const
            }

            // Distinct folders -> distinct cache keys & separate feval calls with derived native path
            assert.notStrictEqual(
                buildExternalHelpCacheKey(fileTargetA, 'file:///repo/dir1/a.m'),
                buildExternalHelpCacheKey(fileTargetB, 'file:///repo/dir1/a.m')
            )
            const mdA = await extProvider.getExternalHoverMarkdown(fileTargetA, 'file:///repo/dir1/a.m')
            const mdB = await extProvider.getExternalHoverMarkdown(fileTargetB, 'file:///repo/dir1/a.m')
            assert.strictEqual(fevalStub.callCount, 2)
            assert.ok(mdA.includes('HELP FROM FOLDER A'))
            assert.ok(mdB.includes('HELP FROM FOLDER B'))
            const passedPathA = fevalStub.getCall(0).args[2][1] as string
            const passedPathB = fevalStub.getCall(1).args[2][1] as string
            assert.ok(passedPathA.toLowerCase().includes('toolboxa') && passedPathA.toLowerCase().endsWith('dupfn.m'), `Expected derived path for A, got "${passedPathA}"`)
            assert.ok(passedPathB.toLowerCase().includes('toolboxb') && passedPathB.toLowerCase().endsWith('dupfn.m'), `Expected derived path for B, got "${passedPathB}"`)

            // Pathless metadata target isolates cache by caller directory and passes empty path
            assert.notStrictEqual(
                buildExternalHelpCacheKey(metaTarget, 'file:///repo/dir1/a.m'),
                buildExternalHelpCacheKey(metaTarget, 'file:///repo/dir2/b.m')
            )
            const mdMeta1 = await extProvider.getExternalHoverMarkdown(metaTarget, 'file:///repo/dir1/a.m')
            const mdMeta2 = await extProvider.getExternalHoverMarkdown(metaTarget, 'file:///repo/dir2/b.m')
            assert.strictEqual(fevalStub.callCount, 4)
            assert.ok(mdMeta1.includes('META HELP DIR 1'))
            assert.ok(mdMeta2.includes('META HELP DIR 2'))
            assert.strictEqual(fevalStub.getCall(2).args[2][1], '')
            assert.strictEqual(fevalStub.getCall(3).args[2][1], '')
        })

        it('renders external help markdown for built-in definition targets via HoverProvider', async () => {
            const fevalStub = sinon.stub().resolves({
                result: [makeMdaStruct({
                    status: 'ok',
                    name: 'sin',
                    helpText: 'sin    Sine of argument in radians.',
                    resolvedPath: '',
                    whichDescription: 'built-in (C:/MATLAB/toolbox/matlab/elfun/@double/sin)',
                    truncated: false
                })]
            })
            const extProvider = new MvmExternalHelpProvider(
                { isReady: () => true, feval: fevalStub },
                undefined,
                undefined,
                0
            )
            const navStub = {
                resolveDefinitionForHover: sinon.stub().resolves({
                    status: 'external',
                    locations: [],
                    externalTarget: { origin: 'builtin', qualifiedName: 'sin', kind: 'builtin' },
                    reason: 'Built-in MATLAB function "sin" has no workspace source declaration.'
                } satisfies DefinitionWithStatusResult)
            } as unknown as NavigationSupportProvider

            const provider = new HoverProvider({
                matlabLifecycleManager: lifecycleManager,
                mvm: { isReady: () => true },
                fileInfoIndex,
                navigationSupportProvider: navStub,
                externalHelpProvider: extProvider
            })

            const hover = await provider.handleHoverRequest(
                { textDocument: { uri: CALLER_URI }, position: Position.create(0, 4) },
                documentManager
            )
            assert.ok(hover != null)
            const contents = hover.contents as MarkupContent
            assert.strictEqual(contents.kind, MarkupKind.Markdown)
            assert.ok(contents.value.includes('% external builtin — sin'), contents.value)
            assert.ok(contents.value.includes('Sine of argument in radians.'), contents.value)
            assert.strictEqual(fevalStub.callCount, 1)
            assert.deepStrictEqual(fevalStub.getCall(0).args[2], ['sin', '', 'builtin'])
        })
    })
})
