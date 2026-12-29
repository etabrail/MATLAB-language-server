// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { connect } from 'node:net'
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

    if (process.platform === 'win32') {
        it('uses local paths and misses before the regular response and still reports MATLAB errors', async () => {
            const resolver = new PathResolver(mockMvm, undefined, { isLocalSession: true })
            const caller = 'file:///C:/repo/trial.m'
            const target = 'C:\\repo\\caf\u00e9\\gain.m'
            let finish!: () => void
            const regular = new Promise<void>(resolve => { finish = resolve })
            mockMvm.feval.callsFake(async (_handler: string, _outputs: number, [name, , id]: string[]) => {
                if (name === 'failure') return { error: { msg: 'Path lookup failed' } }
                const value = name === 'gain' ? target : ''
                connect('\\\\.\\pipe\\matlabls-index-' + id).end(JSON.stringify(value))
                await regular
                return { result: [value] }
            })

            const found = await resolver.resolvePath('gain', caller)
            assert.strictEqual(found.status, 'resolved')
            assert.strictEqual(found.fsPath, target)
            assert.deepStrictEqual(await resolver.resolvePath('other', caller), { status: 'not_found' })
            finish()
            assert.deepStrictEqual(await resolver.resolvePath('failure', caller), { status: 'error', message: 'Path lookup failed' })
        })

        it('uses the completed local batch in request order and retries only failed items', async () => {
            const resolver = new PathResolver(mockMvm, undefined, { isLocalSession: true })
            const target = 'C:\\repo\\caf\u00e9\\gain.m'
            const caller = 'file:///C:/repo/caller.m'
            const requests = ['gain', 'missing', 'failed', 'gain'].map(identifier => ({ identifier, contextFileUri: caller }))
            let finish!: () => void
            const regular = new Promise<void>(resolve => { finish = resolve })
            mockMvm.feval.callsFake(async (_handler: string, _outputs: number, [input, id]: string[]) => {
                const names = JSON.parse(input).map((item: { name: string }) => item.name)
                if (names.length === 1) {
                    assert.deepStrictEqual(names, ['failed'])
                    return { result: [JSON.stringify({ paths: [target], errors: [''] })] }
                }
                assert.deepStrictEqual(names, ['gain', 'missing', 'failed'])
                const reply = JSON.stringify({ paths: [target, '', ''], errors: ['', '', 'lookup failed'] })
                connect('\\\\.\\pipe\\matlabls-index-' + id).end(JSON.stringify(reply))
                await regular
                return { result: [reply] }
            })

            const [found, missing, failed, duplicate] = await resolver.resolvePathsBatch(requests)
            finish()
            assert.strictEqual(found.status, 'resolved')
            assert.strictEqual(found.fsPath, target)
            assert.deepStrictEqual(duplicate, found)
            assert.deepStrictEqual(missing, { status: 'not_found' })
            assert.deepStrictEqual(failed, { status: 'error', message: 'lookup failed' })
            assert.deepStrictEqual(await resolver.resolvePathsBatch(requests), [found, missing, found, found])
        })

        it('reuses only successful related lookups in the same context and path epoch', async () => {
            const resolver = new PathResolver(mockMvm, undefined, { isLocalSession: true })
            const caller = 'file:///C:/repo/run.m'
            const gain = 'C:\\repo\\gain.m'
            const scale = 'C:\\repo\\scale.m'
            const elsewhere = 'C:\\other\\scale.m'
            const lookup = (identifier: string, contextFileUri = caller) => ({ identifier, contextFileUri })
            const batch = (paths: string[], errors = paths.map(() => '')) => ({
                result: [JSON.stringify({ paths, errors })]
            })
            mockMvm.feval.onFirstCall().resolves(batch([gain, scale, '', ''], ['', '', 'unavailable', '']))
            mockMvm.feval.onSecondCall().resolves(batch([elsewhere, gain, gain]))
            mockMvm.feval.onThirdCall().resolves(batch([elsewhere]))

            const found = await resolver.resolvePathsBatch([lookup('gain')], () => ['gain', 'scale', 'failed', 'missing'])
            assert.strictEqual(found.length, 1)
            assert.strictEqual(found[0].status, 'resolved')
            assert.strictEqual(found[0].fsPath, gain)
            resolver.invalidateCache('buffer')
            const [same, other, retried, appeared] = await resolver.resolvePathsBatch([
                lookup('scale'), lookup('scale', 'file:///C:/other/run.m'), lookup('failed'), lookup('missing')
            ])
            assert.strictEqual(same.status, 'resolved')
            assert.strictEqual(same.fsPath, scale)
            assert.strictEqual(other.status, 'resolved')
            assert.strictEqual(other.fsPath, elsewhere)
            assert.deepStrictEqual(retried, found[0])
            assert.deepStrictEqual(appeared, found[0])

            resolver.invalidateCache()
            assert.deepStrictEqual(await resolver.resolvePathsBatch([lookup('scale')]), [other])
        })

        it('reuses confirmed neighbors only in the original context and scope until a path change', async () => {
            const resolver = new PathResolver(mockMvm, undefined, { isLocalSession: true })
            const caller = 'file:///C:/repo/trial.m'
            const first = 'C:\\repo\\scale.m'
            const second = 'C:\\repo\\offset.m'
            let finish!: () => void
            const regular = new Promise<void>(resolve => { finish = resolve })
            mockMvm.feval.callsFake(async (_handler: string, _outputs: number, [name, , id]: string[]) => {
                if (name !== 'scale') return { result: [''] }
                connect('\\\\.\\pipe\\matlabls-index-' + id).end(JSON.stringify([first, second]))
                await regular
                return { result: [first] }
            })

            const found = await resolver.resolvePath('scale', caller, 'inner')
            finish()
            assert.strictEqual(found.status, 'resolved')
            assert.strictEqual(found.fsPath, first)
            resolver.invalidateCache('buffer')
            const [neighbor] = await resolver.resolvePathsBatch([
                { identifier: 'offset', contextFileUri: caller, scopeKey: 'inner' }
            ])
            assert.strictEqual(neighbor.status, 'resolved')
            assert.strictEqual(neighbor.fsPath, second)
            assert.deepStrictEqual(await resolver.resolvePath('offset', caller, 'inner'), neighbor)
            assert.strictEqual(mockMvm.feval.callCount, 1)
            assert.strictEqual((await resolver.resolvePath('offset', caller, 'outer')).status, 'not_found')
            assert.strictEqual((await resolver.resolvePath('offset', 'file:///C:/other.m', 'inner')).status, 'not_found')
            resolver.invalidateCache()
            assert.strictEqual((await resolver.resolvePath('offset', caller, 'inner')).status, 'not_found')
        })

        it('discards neighbors from a lookup overtaken by a path change', async () => {
            const resolver = new PathResolver(mockMvm, undefined, { isLocalSession: true })
            const caller = 'file:///C:/repo/trial.m'
            let finish!: () => void
            const regular = new Promise<void>(resolve => { finish = resolve })
            mockMvm.feval.callsFake(async (_handler: string, _outputs: number, [name, , id]: string[]) => {
                if (name === 'offset') return { result: ['C:\\new\\offset.m'] }
                resolver.invalidateCache()
                connect('\\\\.\\pipe\\matlabls-index-' + id).end(JSON.stringify(['C:\\old\\scale.m', 'C:\\old\\offset.m']))
                await regular
                return { result: ['C:\\old\\scale.m'] }
            })

            await resolver.resolvePath('scale', caller)
            finish()
            const current = await resolver.resolvePath('offset', caller)
            assert.strictEqual(current.status, 'resolved')
            assert.strictEqual(current.fsPath, 'C:\\new\\offset.m')
        })
    }

    it('caches resolved and not_found results keyed by epoch, canonical context, scope, and expression', async () => {
        const resolvedFsPath = process.platform === 'win32'
            ? 'C:\\repo\\src\\+aa\\generateJammerBatch.m'
            : '/repo/src/+aa/generateJammerBatch.m'
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                if (args[0] === 'aa.generateJammerBatch') {
                    return { result: [resolvedFsPath] }
                }
                return { result: [''] }
            }
            return { result: [] }
        })

        const callerUri = process.platform === 'win32' ? 'file:///C:/repo/Caller.m' : 'file:///repo/Caller.m'
        const altCallerUri = process.platform === 'win32' ? 'file:///c%3A/repo/caller.m' : 'file:///repo/./Caller.m'

        const first = await pathResolver.resolvePath('aa.generateJammerBatch', callerUri, 'scopeA')
        assert.strictEqual(first.status, 'resolved')

        // Alternate equivalent URI spelling hits same canonical cache entry
        const second = await pathResolver.resolvePath('aa.generateJammerBatch', altCallerUri, 'scopeA')
        assert.deepStrictEqual(second, first)

        const resolveCalls = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(resolveCalls.length, 1)

        // Different scopeKey produces a distinct cache key
        await pathResolver.resolvePath('aa.generateJammerBatch', callerUri, 'scopeB')
        const resolveCallsAfterScope = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(resolveCallsAfterScope.length, 2)

        // not_found is also cached distinctly from error
        const nf1 = await pathResolver.resolvePath('missingFn', callerUri)
        const nf2 = await pathResolver.resolvePath('missingFn', callerUri)
        assert.deepStrictEqual(nf1, { status: 'not_found' })
        assert.deepStrictEqual(nf2, { status: 'not_found' })
        const nfCalls = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath' && c.args[2][0] === 'missingFn')
        assert.strictEqual(nfCalls.length, 1)
    })

    it('keeps resolved paths across unsaved edits and refreshes them after a disk change', async () => {
        const contextFileUri = 'file:///repo/trial.m'
        let folder = 'original'
        const calls: string[] = []
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: string[]) => {
            if (fn === 'matlabls.handlers.navigation.resolveNamesToPaths') {
                return { result: [JSON.stringify({ paths: ['/original/gain.m', ''], errors: ['', ''] })] }
            }
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                calls.push(args[0])
                return { result: ['/' + folder + '/' + args[0] + '.m'] }
            }
            return { result: [] }
        })

        const [gain, missing] = await pathResolver.resolvePathsBatch([
            { identifier: 'gain', contextFileUri }, { identifier: 'offset', contextFileUri }
        ])
        assert.strictEqual(gain.status, 'resolved')
        assert.strictEqual(missing.status, 'not_found')
        const epoch = pathResolver.getCacheEpoch()
        pathResolver.invalidateCache('buffer')
        assert.ok(pathResolver.getCacheEpoch() > epoch)
        assert.deepStrictEqual(await pathResolver.resolvePath('gain', contextFileUri), gain)
        assert.strictEqual((await pathResolver.resolvePath('offset', contextFileUri)).status, 'resolved')
        assert.deepStrictEqual(calls, ['offset'])

        folder = 'replacement'
        pathResolver.invalidateCache()
        const next = await pathResolver.resolvePath('gain', contextFileUri)
        assert.strictEqual(next.status, 'resolved')
        assert.ok(next.fsPath.includes('replacement'))
        assert.deepStrictEqual(calls, ['offset', 'gain'])
    })

    it('keeps a large batch for the whole revision and rechecks only overflow after an edit', async () => {
        const sizes: number[] = []
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: string[]) => {
            if (fn !== 'matlabls.handlers.navigation.resolveNamesToPaths') return { result: [] }
            const requests = JSON.parse(args[0]) as Array<{ name: string }>
            sizes.push(requests.length)
            const paths = requests.map(({ name }) => '/repo/' + name + '.m')
            return { result: [JSON.stringify({ paths })] }
        })

        const requests = Array.from({ length: 1025 }, (_, i) => ({
            identifier: 'gain' + i, contextFileUri: 'file:///repo/trial.m'
        }))
        const paths = await pathResolver.resolvePathsBatch(requests)
        assert.deepStrictEqual(await pathResolver.resolvePathsBatch(requests), paths)
        pathResolver.invalidateCache('buffer')
        assert.deepStrictEqual(await pathResolver.resolvePathsBatch(requests), paths)
        assert.deepStrictEqual(sizes, [1025, 1])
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

        const errRes = await pathResolver.resolvePath('foo', 'file:///C:/missing/caller.m')
        assert.strictEqual(errRes.status, 'error')
        assert.match(errRes.message, /NonExistentFolder/)

        const okRes = await pathResolver.resolvePath('foo', 'file:///C:/missing/caller.m')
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

        const inflight = pathResolver.resolvePath('foo', 'file:///C:/repo/caller.m')
        await new Promise(resolve => setImmediate(resolve))

        // Invalidate while first resolution is still in flight
        pathResolver.invalidateCache()

        resolveFirst({ result: ['C:\\repo\\oldTarget.m'] })
        const firstRes = await inflight
        assert.strictEqual(firstRes.status, 'resolved')

        // Next call must NOT get oldTarget.m from cache
        const secondRes = await pathResolver.resolvePath('foo', 'file:///C:/repo/caller.m')
        assert.strictEqual(secondRes.status, 'resolved')
        assert.ok(secondRes.fsPath.endsWith('newTarget.m'))
        assert.strictEqual(calls, 2)
    })

    it('preserves UNC / network authority paths cleanly in resolvePath (re-review #6)', async () => {
        const networkTarget = process.platform === 'win32'
            ? '\\\\server\\share\\pkg\\target.m'
            : '//server/share/pkg/target.m'
        const expectedPrefix = process.platform === 'win32' ? '\\\\server\\share' : '//server/share'
        mockMvm.feval.callsFake(async (fn: string) => {
            if (fn === 'matlabls.handlers.navigation.resolveNameToPath') {
                return { result: [networkTarget] }
            }
            return { result: [] }
        })

        const res = await pathResolver.resolvePath('target', 'file://server/share/caller.m')
        assert.strictEqual(res.status, 'resolved')
        assert.strictEqual(res.uri, 'file://server/share/pkg/target.m')
        assert.ok(res.fsPath.startsWith(expectedPrefix))
    })

    it('shares a sibling batch but keeps a cache entry per caller and scope', async () => {
        const resolver = new PathResolver(mockMvm)
        const requests = Array.from({ length: 128 }, (_, i) => ({
            identifier: 'gain', contextFileUri: `file:///repo/run${i}.m`, scopeKey: 'main'
        }))
        const widths: number[] = []
        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: string[]) => {
            const wire = JSON.parse(args[0]) as Array<{ name: string }>
            widths.push(wire.length)
            return { result: [JSON.stringify({ paths: wire.map(r => `/repo/${r.name}.m`) })] }
        })

        const results = await resolver.resolvePathsBatch(requests)
        assert.strictEqual(results.length, requests.length)
        const first = results[0]
        assert.strictEqual(first.status, 'resolved')
        assert.ok(results.every(r => r.status === 'resolved' && r.uri === first.uri))
        resolver.invalidateCache('buffer')
        assert.deepStrictEqual(await resolver.resolvePathsBatch(requests), results)
        assert.deepStrictEqual(widths, [1])

        await resolver.resolvePathsBatch([{ ...requests[0], scopeKey: 'inner' }])
        await resolver.resolvePathsBatch([{ ...requests[0], contextFileUri: 'file:///repo/another.m' }])
        resolver.invalidateCache()
        assert.deepStrictEqual(await resolver.resolvePathsBatch(requests), results)
        assert.deepStrictEqual(widths, [1, 1, 1, 1])
    })

    it('keeps distinct fallback folders and retries a shared error for both callers', async () => {
        const resolver = new PathResolver(mockMvm)
        const request = (file: string) => ({ identifier: 'gain', contextFileUri: `file:///repo/${file}.m` })
        const siblings = [request('left/a'), request('left/b')]
        const batch = (paths: string[], errors: string[] = []) => ({ result: [JSON.stringify({ paths, errors })] })
        mockMvm.feval.onFirstCall().resolves(batch([''], ['unavailable']))
        mockMvm.feval.onSecondCall().resolves(batch(['/repo/left/gain.m', '/repo/right/gain.m', '/repo/left/gain.m']))

        const failed = await resolver.resolvePathsBatch(siblings)
        assert.deepStrictEqual(failed, siblings.map(() => ({ status: 'error', message: 'unavailable' })))
        const results = await resolver.resolvePathsBatch([siblings[0], request('right/a'), siblings[1]])
        assert.strictEqual(results[0].status, 'resolved')
        assert.strictEqual(results[1].status, 'resolved')
        assert.notStrictEqual(results[0].uri, results[1].uri)
        assert.deepStrictEqual(results[0], results[2])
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
        const singleHit = await pathResolver.resolvePath('aa.compile', 'file:///C:/repo/caller.m')
        const singleNf = await pathResolver.resolvePath('missingFn', 'file:///C:/repo/caller.m')
        assert.deepStrictEqual(singleHit, out[0])
        assert.deepStrictEqual(singleNf, { status: 'not_found' })
        const singleCallsBefore = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(singleCallsBefore.length, 0)

        // Error item was NOT cached, so retrying invokes single resolution
        const retryErr = await pathResolver.resolvePath('badDir', 'file:///C:/missing/caller.m')
        assert.strictEqual(retryErr.status, 'resolved')
        const singleCallsAfter = mockMvm.feval.getCalls().filter((c: any) => c.args[0] === 'matlabls.handlers.navigation.resolveNameToPath')
        assert.strictEqual(singleCallsAfter.length, 1)
    })
})
