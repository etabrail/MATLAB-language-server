// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import PathResolver from '../../../src/providers/navigation/PathResolver'
import PathSynchronizer from '../../../src/lifecycle/PathSynchronizer'
import MatlabLifecycleManager from '../../../src/lifecycle/MatlabLifecycleManager'
import ClientConnection from '../../../src/ClientConnection'
import ClientCapabilitiesManager from '../../../src/lifecycle/ClientCapabilitiesManager'
import getMockMvm from '../../mocks/Mvm.mock'

describe('PathResolver', () => {
    let mockMvm: any
    let pathSynchronizer: PathSynchronizer
    let pathResolver: PathResolver

    beforeEach(() => {
        mockMvm = getMockMvm()
        mockMvm.isReady.returns(true)

        const mockConnection: any = {
            console: {
                connection: {},
                error: sinon.stub(),
                warn: sinon.stub(),
                info: sinon.stub(),
                log: sinon.stub()
            },
            sendNotification: sinon.stub(),
            workspace: {
                getWorkspaceFolders: sinon.stub().resolves([]),
                onDidChangeWorkspaceFolders: sinon.stub()
            }
        }
        ClientConnection._setConnection(mockConnection)
        ClientCapabilitiesManager.initialize({ workspace: { workspaceFolders: true } })

        pathSynchronizer = new PathSynchronizer(new MatlabLifecycleManager(), mockMvm)
        pathSynchronizer.initialize()
        pathResolver = new PathResolver(mockMvm, pathSynchronizer)
    })

    afterEach(() => {
        sinon.restore()
        ClientConnection._clearConnection()
    })

    it('caches resolved and not_found results keyed by epoch, canonical context, scope, and expression', async () => {
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                if (args[0] === 'aa.generateJammerBatch') {
                    return { result: ['C:\\repo\\src\\+aa\\generateJammerBatch.m'] }
                }
                return { result: [''] }
            }
            return { result: [] }
        })

        const first = await pathResolver.resolvePathDetailed('aa.generateJammerBatch', 'file:///C:/repo/Caller.m', 'scopeA')
        assert.strictEqual(first.status, 'resolved')

        // Different Windows URI casing hits same canonical cache entry
        const second = await pathResolver.resolvePathDetailed('aa.generateJammerBatch', 'file:///c%3A/repo/caller.m', 'scopeA')
        assert.deepStrictEqual(second, first)

        const resolveCalls = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(resolveCalls.length, 1)

        // Different scopeKey produces a distinct cache key
        await pathResolver.resolvePathDetailed('aa.generateJammerBatch', 'file:///C:/repo/Caller.m', 'scopeB')
        const resolveCallsAfterScope = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(resolveCallsAfterScope.length, 2)

        // not_found is also cached distinctly from error
        const nf1 = await pathResolver.resolvePathDetailed('missingFn', 'file:///C:/repo/Caller.m')
        const nf2 = await pathResolver.resolvePathDetailed('missingFn', 'file:///C:/repo/Caller.m')
        assert.deepStrictEqual(nf1, { status: 'not_found' })
        assert.deepStrictEqual(nf2, { status: 'not_found' })
        const nfCalls = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath' && c.args[2][0] === 'missingFn')
        assert.strictEqual(nfCalls.length, 1)
    })

    it('never caches genuine resolver errors and distinguishes them from not_found', async () => {
        let attempt = 0
        mockMvm.feval.callsFake(async (fn: string) => {
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                attempt += 1
                if (attempt === 1) {
                    return { error: { msg: 'MATLAB:cd:NonExistentFolder' } }
                }
                return { result: ['C:\\repo\\foo.m'] }
            }
            return { result: [] }
        })

        const errRes = await pathResolver.resolvePathDetailed('foo', 'file:///C:/missing/caller.m')
        assert.strictEqual(errRes.status, 'error')
        assert.match(errRes.message, /NonExistentFolder/)

        const okRes = await pathResolver.resolvePathDetailed('foo', 'file:///C:/missing/caller.m')
        assert.strictEqual(okRes.status, 'resolved')
        assert.strictEqual(attempt, 2)
    })

    it('prevents an in-flight resolution from repopulating cache after invalidation', async () => {
        let resolveFirst!: (value: any) => void
        let calls = 0
        mockMvm.feval.callsFake((fn: string) => {
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                calls += 1
                if (calls === 1) {
                    return new Promise(resolve => { resolveFirst = resolve })
                }
                return Promise.resolve({ result: ['C:\\repo\\newTarget.m'] })
            }
            return Promise.resolve({ result: [] })
        })

        const inflight = pathResolver.resolvePathDetailed('foo', 'file:///C:/repo/caller.m')
        await new Promise(resolve => setImmediate(resolve))

        // Invalidate while first resolution is still in flight
        pathResolver.invalidateCache()

        resolveFirst({ result: ['C:\\repo\\oldTarget.m'] })
        const firstRes = await inflight
        assert.strictEqual(firstRes.status, 'resolved')

        // Next call must NOT get oldTarget.m from cache
        const secondRes = await pathResolver.resolvePathDetailed('foo', 'file:///C:/repo/caller.m')
        assert.strictEqual(secondRes.status, 'resolved')
        assert.ok(secondRes.fsPath.endsWith('newTarget.m'))
        assert.strictEqual(calls, 2)
    })

    it('preserves UNC / network authority paths cleanly in resolvePathDetailed (re-review #6)', async () => {
        mockMvm.feval.callsFake(async (fn: string) => {
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                return { result: ['\\\\server\\share\\pkg\\target.m'] }
            }
            return { result: [] }
        })

        const res = await pathResolver.resolvePathDetailed('target', 'file://server/share/caller.m')
        assert.strictEqual(res.status, 'resolved')
        assert.strictEqual(res.uri, 'file://server/share/pkg/target.m')
        assert.ok(res.fsPath.startsWith('\\\\server\\share'))
    })

    it('batch-resolves paths in one MVM call, populates cache for subsequent single lookups, and never caches per-item errors', async () => {
        let batchCalls = 0
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.navigation.resolveNamesToPaths') {
                batchCalls += 1
                const reqs = JSON.parse(args[0]) as Array<{ name: string, contextFile: string }>
                const paths = reqs.map(r => r.name === 'aa.compile' ? 'C:\\repo\\+aa\\compile.m' : '')
                const errors = reqs.map(r => r.name === 'badDir' ? 'MATLAB:cd:NonExistentFolder' : '')
                return { result: [JSON.stringify({ paths, errors })] }
            }
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                return { result: ['C:\\repo\\recovered.m'] }
            }
            return { result: [] }
        })

        const out = await pathResolver.resolvePathsBatch([
            { identifier: 'aa.compile', contextFileUri: 'file:///C:/repo/caller.m' },
            { identifier: 'aa.compile', contextFileUri: 'file:///c%3A/repo/CALLER.m' },
            { identifier: 'missingFn', contextFileUri: 'file:///C:/repo/caller.m' },
            { identifier: 'badDir', contextFileUri: 'file:///C:/missing/caller.m' }
        ])

        assert.strictEqual(batchCalls, 1)
        assert.strictEqual(out[0].status, 'resolved')
        assert.deepStrictEqual(out[1], out[0])
        assert.deepStrictEqual(out[2], { status: 'not_found' })
        assert.strictEqual(out[3].status, 'error')

        // Subsequent single lookups for resolved and not_found hit cache without calling resolveNameToPath
        const singleHit = await pathResolver.resolvePathDetailed('aa.compile', 'file:///C:/repo/caller.m')
        const singleNf = await pathResolver.resolvePathDetailed('missingFn', 'file:///C:/repo/caller.m')
        assert.deepStrictEqual(singleHit, out[0])
        assert.deepStrictEqual(singleNf, { status: 'not_found' })
        const singleCallsBefore = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(singleCallsBefore.length, 0)

        // Error item was NOT cached, so retrying invokes single resolution
        const retryErr = await pathResolver.resolvePathDetailed('badDir', 'file:///C:/missing/caller.m')
        assert.strictEqual(retryErr.status, 'resolved')
        const singleCallsAfter = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(singleCallsAfter.length, 1)
    })
})
