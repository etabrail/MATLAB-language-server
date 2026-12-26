// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'
import { WorkspaceFolder } from 'vscode-languageserver'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import ClientConnection from '../../src/ClientConnection'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import { IMVM, MatlabMVMConnectionState } from '../../src/mvm/impl/MVM'
import getMockMvm from '../mocks/Mvm.mock'

interface Deferred<T = void> {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (err: unknown) => void
}

function createDeferred<T = void> (): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (err: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

describe('PathSynchronizer', () => {
    let mockMvm: any
    let lifecycleManager: MatlabLifecycleManager
    let pathSynchronizer: PathSynchronizer
    let workspaceFolders: WorkspaceFolder[]
    let folderChangeHandler: ((event: { added: WorkspaceFolder[], removed: WorkspaceFolder[] }) => void) | undefined

    beforeEach(() => {
        mockMvm = getMockMvm()
        lifecycleManager = new MatlabLifecycleManager()
        workspaceFolders = [
            { uri: 'file:///C:/repo/matlab', name: 'matlab' },
            { uri: 'file:///C:/repo/matlab/tests', name: 'tests' }
        ]
        folderChangeHandler = undefined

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
                getWorkspaceFolders: sinon.stub().callsFake(async () => workspaceFolders),
                onDidChangeWorkspaceFolders: (cb: any) => {
                    folderChangeHandler = cb
                }
            }
        }
        ClientConnection._setConnection(mockConnection)
        ClientCapabilitiesManager.initialize({
            workspace: { workspaceFolders: true }
        })

        pathSynchronizer = new PathSynchronizer(lifecycleManager, mockMvm)
    })

    afterEach(() => {
        sinon.restore()
        ClientConnection._clearConnection()
    })

    it('awaits cd strictly before addpath on connect and advances pathEpoch only after success', async () => {
        const callOrder: string[] = []
        const cdDeferred = createDeferred<any>()
        const addpathDeferred = createDeferred<any>()

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake((fn: string) => {
            callOrder.push(fn)
            if (fn === 'cd') {
                return cdDeferred.promise
            }
            if (fn === 'addpath') {
                return addpathDeferred.promise
            }
            return Promise.resolve({ result: [] })
        })

        const observedEpochs: number[] = []
        pathSynchronizer.onPathEpochChanged(epoch => observedEpochs.push(epoch))
        pathSynchronizer.initialize()

        // Wait a tick for cd to be invoked
        await new Promise(resolve => setImmediate(resolve))
        assert.deepStrictEqual(callOrder, ['cd'], 'addpath must not start before cd finishes')
        assert.strictEqual(pathSynchronizer.getPathEpoch(), 0)

        const readyPromise = pathSynchronizer.ensurePathReady()
        cdDeferred.resolve({ result: [] })
        await new Promise(resolve => setImmediate(resolve))
        assert.deepStrictEqual(callOrder, ['cd', 'addpath'])
        assert.strictEqual(pathSynchronizer.getPathEpoch(), 0)

        addpathDeferred.resolve({ result: [] })
        const epoch = await readyPromise
        assert.strictEqual(epoch, 1)
        assert.deepStrictEqual(observedEpochs, [1])
    })

    it('propagates connect sync errors without advancing pathEpoch and allows clean retry', async () => {
        mockMvm.isReady.returns(true)
        mockMvm.feval.onFirstCall().resolves({ error: { msg: 'cd failed' } })
        mockMvm.feval.resolves({ result: [] })

        pathSynchronizer.initialize()

        await assert.rejects(
            async () => { await pathSynchronizer.ensurePathReady() },
            /cd failed/
        )
        assert.strictEqual(pathSynchronizer.getPathEpoch(), 0)

        // Subsequent ensurePathReady retries and succeeds
        const epoch = await pathSynchronizer.ensurePathReady()
        assert.strictEqual(epoch, 1)
    })

    it('serializes runSerializedPathOp with workspace folder mutations on one queue', async () => {
        const events: string[] = []
        const resolveOpDeferred = createDeferred<string>()

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake(async (fn: string) => {
            events.push(`mvm:${fn}`)
            if (fn === 'pwd') {
                return { result: ['C:\\repo\\matlab'] }
            }
            return { result: [] }
        })

        pathSynchronizer.initialize()
        pathSynchronizer.setupWorkspaceListeners()
        await pathSynchronizer.ensurePathReady()
        events.length = 0

        const op1 = pathSynchronizer.runSerializedPathOp(async () => {
            events.push('op1:start')
            const val = await resolveOpDeferred.promise
            events.push('op1:end')
            return val
        })

        assert.ok(folderChangeHandler != null)
        const folderUpdate = pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [{ uri: 'file:///C:/repo/extra', name: 'extra' }],
            removed: []
        })

        await new Promise(resolve => setImmediate(resolve))
        assert.deepStrictEqual(events, ['op1:start'], 'folder update must wait behind in-flight serialized path op')

        resolveOpDeferred.resolve('ok')
        assert.strictEqual(await op1, 'ok')
        const newEpoch = await folderUpdate
        assert.strictEqual(newEpoch, 2)
        assert.deepStrictEqual(events, ['op1:start', 'op1:end', 'mvm:addpath'])
    })

    it('resets readiness on disconnect and re-syncs cleanly on reconnect', async () => {
        mockMvm.isReady.returns(true)
        mockMvm.feval.resolves({ result: [] })

        pathSynchronizer.initialize()
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)

        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        assert.strictEqual(pathSynchronizer.getPathEpoch(), 2)
        await assert.rejects(async () => { await pathSynchronizer.ensurePathReady() }, /not ready/)

        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 3)
    })

    it('fails ensurePathReady after folder addpath/rmpath failure, ignores unrelated op errors, and resumes on resync (#4)', async () => {
        let failNextAddpath = false
        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake(async (fn: string) => {
            if (fn === 'pwd') {
                return { result: ['C:\\repo\\matlab'] }
            }
            if (fn === 'addpath' && failNextAddpath) {
                failNextAddpath = false
                return { error: { msg: 'addpath denied' } }
            }
            return { result: [] }
        })

        pathSynchronizer.initialize()
        pathSynchronizer.setupWorkspaceListeners()
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)

        // Unrelated serialized op failure MUST NOT poison path readiness
        await assert.rejects(
            async () => {
                await pathSynchronizer.runSerializedPathOp(async () => {
                    throw new Error('transient resolver error')
                })
            },
            /transient resolver error/
        )
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)

        // Folder addpath failure MUST reject ensurePathReady instead of returning stale epoch 1
        failNextAddpath = true
        await assert.rejects(
            async () => {
                await pathSynchronizer.handleWorkspaceFoldersChanged({
                    added: [{ uri: 'file:///C:/repo/newdir', name: 'newdir' }],
                    removed: []
                })
            },
            /addpath denied/
        )
        assert.strictEqual(pathSynchronizer.getPathEpoch(), 1)
        await assert.rejects(
            async () => { await pathSynchronizer.ensurePathReady() },
            /addpath denied/
        )

        // Explicit resync clears error and resumes readiness cleanly
        const recoveredEpoch = await pathSynchronizer.resyncPath()
        assert.strictEqual(recoveredEpoch, 2)
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 2)
    })

    it('replays failed rmpath on resyncPath and replays failed folder A when unrelated folder B is added (re-review #1)', async () => {
        const rmpathCalls: string[] = []
        const addpathCalls: string[] = []
        let failRmpathOnce = true
        let failFolderA = true

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'pwd') {
                return { result: ['C:\\repo\\matlab'] }
            }
            if (fn === 'rmpath') {
                const arg = String(args[0])
                rmpathCalls.push(arg)
                if (failRmpathOnce) {
                    failRmpathOnce = false
                    return { error: { msg: 'rmpath locked' } }
                }
                return { result: [] }
            }
            if (fn === 'addpath') {
                const arg = String(args[0])
                addpathCalls.push(arg)
                if (failFolderA && arg.includes('folderA')) {
                    return { error: { msg: 'folderA missing' } }
                }
                return { result: [] }
            }
            return { result: [] }
        })

        pathSynchronizer.initialize()
        pathSynchronizer.setupWorkspaceListeners()
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)

        // 1. Failed rmpath -> ensurePathReady rejects; resyncPath MUST replay rmpath!
        await assert.rejects(
            async () => {
                await pathSynchronizer.handleWorkspaceFoldersChanged({
                    added: [],
                    removed: [{ uri: 'file:///C:/repo/matlab/tests', name: 'tests' }]
                })
            },
            /rmpath locked/
        )
        await assert.rejects(async () => { await pathSynchronizer.ensurePathReady() }, /rmpath locked/)
        assert.strictEqual(rmpathCalls.length, 1)

        const afterResync = await pathSynchronizer.resyncPath()
        assert.strictEqual(afterResync, 2)
        assert.strictEqual(rmpathCalls.length, 2, 'resyncPath must replay the failed rmpath delta')
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 2)

        // 2. Failed addpath for folderA -> unrelated addpath for folderB MUST replay folderA too
        await assert.rejects(
            async () => {
                await pathSynchronizer.handleWorkspaceFoldersChanged({
                    added: [{ uri: 'file:///C:/repo/folderA', name: 'folderA' }],
                    removed: []
                })
            },
            /folderA missing/
        )

        // While folderA still fails, adding unrelated folderB must NOT clear folderA's error
        await assert.rejects(
            async () => {
                await pathSynchronizer.handleWorkspaceFoldersChanged({
                    added: [{ uri: 'file:///C:/repo/folderB', name: 'folderB' }],
                    removed: []
                })
            },
            /folderA missing/
        )
        assert.ok(addpathCalls[addpathCalls.length - 1].includes('folderA'))
        assert.ok(addpathCalls[addpathCalls.length - 1].includes('folderB'))
        await assert.rejects(async () => { await pathSynchronizer.ensurePathReady() }, /folderA missing/)

        // Once folderA succeeds, resync applies both folderA and folderB and resumes readiness
        failFolderA = false
        assert.strictEqual(await pathSynchronizer.resyncPath(), 3)
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 3)
    })

    it('ignores pre-disconnect addpath/rmpath completions and rejections so reconnect reapplies all paths cleanly (final review #2)', async () => {
        const oldAddpathDeferred = createDeferred<any>()
        const newAddpathCalls: string[] = []
        let addpathCount = 0

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake((fn: string, _nargout: number, args: any[]) => {
            if (fn === 'addpath') {
                addpathCount += 1
                if (addpathCount === 1) {
                    return oldAddpathDeferred.promise
                }
                newAddpathCalls.push(String(args[0]))
            }
            return Promise.resolve({ result: [] })
        })

        pathSynchronizer.initialize()
        await new Promise(resolve => setImmediate(resolve))
        assert.strictEqual(addpathCount, 1)

        // Disconnect while old addpath is still in flight
        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)

        // Old addpath resolves AFTER disconnect -> MUST NOT populate appliedPaths for the new connection!
        oldAddpathDeferred.resolve({ result: [] })
        await new Promise(resolve => setImmediate(resolve))

        // Reconnect -> new connection MUST call addpath for all desired workspace folders
        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)
        await pathSynchronizer.ensurePathReady()

        // 1. Stale addpath RESOLVES across disconnect/reconnect -> MUST NOT populate appliedPaths for new connection
        assert.strictEqual(newAddpathCalls.length, 1, 'Reconnect must reapply all desired paths instead of skipping due to stale completion')
        assert.ok(newAddpathCalls[0].includes('matlab'))

        // 2. Stale addpath REJECTS across disconnect/reconnect -> MUST NOT poison new connection
        const staleAddDeferred = createDeferred<any>()
        let interceptAdd = true
        mockMvm.feval.callsFake((fn: string, _nargout: number, args: any[]) => {
            if (fn === 'addpath' && interceptAdd) {
                interceptAdd = false
                return staleAddDeferred.promise
            }
            if (fn === 'addpath') {
                newAddpathCalls.push(String(args[0]))
            }
            return Promise.resolve({ result: [] })
        })
        const staleAddPromise = pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [{ uri: 'file:///C:/repo/stale_add', name: 'stale_add' }],
            removed: []
        })
        await new Promise(resolve => setImmediate(resolve))
        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)
        staleAddDeferred.reject(new Error('stale addpath failure from dead process'))
        await assert.rejects(async () => { await staleAddPromise }, /connection changed/)
        assert.ok((await pathSynchronizer.ensurePathReady()) > 0)

        // 3. Stale rmpath RESOLVES across disconnect/reconnect -> MUST NOT corrupt new connection
        const staleRmResolveDeferred = createDeferred<any>()
        let interceptRmResolve = true
        mockMvm.feval.callsFake((fn: string) => {
            if (fn === 'pwd') {
                return Promise.resolve({ result: ['C:\\repo\\matlab'] })
            }
            if (fn === 'rmpath' && interceptRmResolve) {
                interceptRmResolve = false
                return staleRmResolveDeferred.promise
            }
            return Promise.resolve({ result: [] })
        })
        const staleRmResolvePromise = pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [],
            removed: [{ uri: 'file:///C:/repo/matlab/tests', name: 'tests' }]
        })
        await new Promise(resolve => setImmediate(resolve))
        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)
        staleRmResolveDeferred.resolve({ result: [] })
        await assert.rejects(async () => { await staleRmResolvePromise }, /connection changed/)
        assert.ok((await pathSynchronizer.ensurePathReady()) > 0)

        // 4. Stale rmpath REJECTS across disconnect/reconnect -> MUST NOT poison new connection
        const oldRmpathDeferred = createDeferred<any>()
        let failRmpathPending = true
        mockMvm.feval.callsFake((fn: string) => {
            if (fn === 'pwd') {
                return Promise.resolve({ result: ['C:\\repo\\matlab'] })
            }
            if (fn === 'rmpath' && failRmpathPending) {
                failRmpathPending = false
                return oldRmpathDeferred.promise
            }
            return Promise.resolve({ result: [] })
        })

        const staleRmPromise = pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [],
            removed: [{ uri: 'file:///C:/repo/matlab/tests', name: 'tests' }]
        })
        await new Promise(resolve => setImmediate(resolve))

        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)

        oldRmpathDeferred.reject(new Error('stale rmpath failure from dead process'))
        await assert.rejects(async () => { await staleRmPromise }, /connection changed/)

        // New connection MUST NOT be poisoned by stale rmpath rejection
        const epochAfterReconnect = await pathSynchronizer.ensurePathReady()
        assert.ok(epochAfterReconnect > 0)
    })

    it('retries failed initial cd before addpath when a subsequent folder mutation arrives (final review #4)', async () => {
        const events: string[] = []
        let failFirstCd = true

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake(async (fn: string) => {
            events.push(fn)
            if (fn === 'cd' && failFirstCd) {
                failFirstCd = false
                return { error: { msg: 'initial cd failed' } }
            }
            return { result: [] }
        })

        pathSynchronizer.initialize()
        await assert.rejects(async () => { await pathSynchronizer.ensurePathReady() }, /initial cd failed/)
        events.length = 0

        // Subsequent folder mutation while !isSynchronized MUST retry cd before addpath
        const epoch = await pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [{ uri: 'file:///C:/repo/extra', name: 'extra' }],
            removed: []
        })
        assert.strictEqual(epoch, 1)
        assert.deepStrictEqual(events, ['cd', 'addpath'])
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)
    })

    it('stabilizes ensurePathReady across mid-wait folder mutations and disconnect/reconnect transitions (round 4 #3)', async () => {
        const blockerOp = createDeferred<void>()
        let failExtraAddpath = true

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'addpath' && failExtraAddpath && String(args[0]).includes('bad_extra')) {
                return { error: { msg: 'bad_extra addpath failed' } }
            }
            return { result: [] }
        })

        pathSynchronizer.initialize()
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)

        // 1. Enqueue a failing folder mutation WHILE ensurePathReady waits on an earlier queue entry
        const opPromise = pathSynchronizer.runSerializedPathOp(async () => {
            await blockerOp.promise
        })
        const readyPromise1 = pathSynchronizer.ensurePathReady()
        await new Promise(resolve => setImmediate(resolve))

        const failingFolderMutation = pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [{ uri: 'file:///C:/repo/bad_extra', name: 'bad_extra' }],
            removed: []
        })

        blockerOp.resolve()
        await opPromise
        await assert.rejects(async () => { await failingFolderMutation }, /bad_extra addpath failed/)
        await assert.rejects(async () => { await readyPromise1 }, /bad_extra addpath failed/)

        // Recover path state
        failExtraAddpath = false
        assert.strictEqual(await pathSynchronizer.resyncPath(), 2)

        // 2. Disconnect and reconnect WHILE ensurePathReady waits on an earlier queue entry
        const blockerOp2 = createDeferred<void>()
        const newConnAddpathDeferred = createDeferred<any>()
        let interceptReconnectAddpath = false
        let reconnectAddpathCompleted = false

        mockMvm.feval.callsFake((fn: string) => {
            if (fn === 'addpath' && interceptReconnectAddpath) {
                interceptReconnectAddpath = false
                return newConnAddpathDeferred.promise.then(res => {
                    reconnectAddpathCompleted = true
                    return res
                })
            }
            return Promise.resolve({ result: [] })
        })

        const opPromise2 = pathSynchronizer.runSerializedPathOp(async () => {
            await blockerOp2.promise
        })
        const readyPromise2 = pathSynchronizer.ensurePathReady()
        await new Promise(resolve => setImmediate(resolve))

        // Disconnect and immediately reconnect with deferred addpath on the new connection
        interceptReconnectAddpath = true
        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)

        // Release old queue entry -> ensurePathReady MUST NOT resolve before new connection's addpath completes!
        let ready2Settled = false
        void readyPromise2.then(() => { ready2Settled = true })
        blockerOp2.resolve()
        await opPromise2
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.strictEqual(ready2Settled, false, 'ensurePathReady must wait for new connection sync to complete')
        assert.strictEqual(reconnectAddpathCompleted, false)

        newConnAddpathDeferred.resolve({ result: [] })
        const epochAfterReconnect = await readyPromise2
        assert.strictEqual(reconnectAddpathCompleted, true)
        assert.ok(epochAfterReconnect >= 4)
    })

    it('waits for already-queued recovery after initial cd failure instead of rethrowing superseded error, and rejects promptly without recovery (round 5 #2)', async () => {
        // Case 1: Initial cd fails while a folder mutation that retries cd is already queued behind it
        const firstCdDeferred = createDeferred<any>()
        const recoveryCdDeferred = createDeferred<any>()
        let cdCount = 0

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake((fn: string) => {
            if (fn === 'cd') {
                cdCount += 1
                if (cdCount === 1) {
                    return firstCdDeferred.promise
                }
                return recoveryCdDeferred.promise
            }
            return Promise.resolve({ result: [] })
        })

        pathSynchronizer.initialize()
        await new Promise(resolve => setImmediate(resolve))
        assert.strictEqual(cdCount, 1)

        // Queue a folder mutation BEHIND the pending initial connect sync before calling ensurePathReady()
        const folderRecoveryPromise = pathSynchronizer.handleWorkspaceFoldersChanged({
            added: [{ uri: 'file:///C:/repo/extra', name: 'extra' }],
            removed: []
        })
        const readyPromise = pathSynchronizer.ensurePathReady()
        let readySettled = false
        void readyPromise.then(() => { readySettled = true }, () => { readySettled = true })

        // Fail initial cd -> ensurePathReady MUST NOT immediately reject while folder recovery is still queued
        firstCdDeferred.resolve({ error: { msg: 'transient initial cd failure' } })
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.strictEqual(cdCount, 2, 'Queued folder mutation should retry cd')
        assert.strictEqual(readySettled, false, 'ensurePathReady must wait for queued recovery before settling')

        // Complete queued recovery -> both folderRecoveryPromise and readyPromise resolve cleanly
        recoveryCdDeferred.resolve({ result: [] })
        const [folderEpoch, readyEpoch] = await Promise.all([folderRecoveryPromise, readyPromise])
        assert.strictEqual(folderEpoch, 1)
        assert.strictEqual(readyEpoch, 1)

        // Case 2: Same persistent cd failure WITHOUT queued recovery must reject promptly (no 20-pass auto-retry loop)
        const isolatedSync = new PathSynchronizer(lifecycleManager, mockMvm)
        let persistentCdCalls = 0
        mockMvm.feval.callsFake(async (fn: string) => {
            if (fn === 'cd') {
                persistentCdCalls += 1
                return { error: { msg: 'persistent cd permission error' } }
            }
            return { result: [] }
        })

        isolatedSync.initialize()
        await assert.rejects(
            async () => { await isolatedSync.ensurePathReady() },
            /persistent cd permission error/
        )
        assert.strictEqual(persistentCdCalls, 1, 'Persistent failure without queued recovery must reject promptly without auto-retry spinning')
    })

    it('moves CWD to a remaining workspace folder before rmpath, advances pathEpoch on partial mutation failure, and hides active paths while failed', async () => {
        const events: string[] = []
        let failRmpathOnce = true

        const matlabFolderUri = process.platform === 'win32' ? 'file:///C:/repo/matlab' : 'file:///repo/matlab'
        const testsFolderUri = process.platform === 'win32' ? 'file:///C:/repo/matlab/tests' : 'file:///repo/matlab/tests'
        const matlabFolderFsPath = process.platform === 'win32' ? 'C:\\repo\\matlab' : '/repo/matlab'
        const testsFolderFsPath = process.platform === 'win32' ? 'C:\\repo\\matlab\\tests' : '/repo/matlab/tests'
        workspaceFolders = [
            { uri: matlabFolderUri, name: 'matlab' },
            { uri: testsFolderUri, name: 'tests' }
        ]

        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            events.push(`${fn}:${String(args?.[0] ?? '')}`)
            if (fn === 'pwd') {
                return { result: [matlabFolderFsPath] }
            }
            if (fn === 'path') {
                return { result: [testsFolderFsPath] }
            }
            if (fn === 'rmpath' && failRmpathOnce) {
                failRmpathOnce = false
                return { error: { msg: 'rmpath partial failure' } }
            }
            return { result: [] }
        })

        pathSynchronizer.initialize()
        pathSynchronizer.setupWorkspaceListeners()
        assert.strictEqual(await pathSynchronizer.ensurePathReady(), 1)
        events.length = 0

        // Removing the folder holding CWD must cd to the remaining folder before rmpath;
        // when rmpath then fails, pathEpoch must advance because CWD already changed.
        await assert.rejects(
            async () => {
                await pathSynchronizer.handleWorkspaceFoldersChanged({
                    added: [],
                    removed: [{ uri: matlabFolderUri, name: 'matlab' }]
                })
            },
            /rmpath partial failure/
        )
        const cdIndex = events.findIndex(e => e.startsWith('cd:') && e.includes('tests'))
        const rmIndex = events.findIndex(e => e.startsWith('rmpath:'))
        assert.ok(cdIndex >= 0 && rmIndex > cdIndex, `Expected cd to remaining folder before rmpath, saw ${JSON.stringify(events)}`)
        assert.strictEqual(pathSynchronizer.getPathEpoch(), 2)
        assert.strictEqual(await pathSynchronizer.getOrderedActivePaths(), null)

        // Recovering via resyncPath clears the error and restores active path queries
        assert.strictEqual(await pathSynchronizer.resyncPath(), 3)
        const activePaths = await pathSynchronizer.getOrderedActivePaths()
        assert.ok(activePaths != null && activePaths.length === 1)
    })

    it('resets a stalled serialization queue on MVM disconnect so reconnect syncs immediately', async () => {
        const neverResolvingAddpath = createDeferred<any>()
        let addpathCalls = 0
        mockMvm.isReady.returns(true)
        mockMvm.feval.callsFake((fn: string) => {
            if (fn === 'addpath') {
                addpathCalls += 1
                if (addpathCalls === 1) {
                    return neverResolvingAddpath.promise
                }
            }
            return Promise.resolve({ result: [] })
        })

        pathSynchronizer.initialize()
        await new Promise(resolve => setImmediate(resolve))
        assert.strictEqual(addpathCalls, 1)

        // Disconnect while the first addpath is stuck forever -> reconnect MUST NOT hang behind it!
        mockMvm.isReady.returns(false)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.DISCONNECTED)
        mockMvm.isReady.returns(true)
        mockMvm._emitEvent(IMVM.Events.stateChange, MatlabMVMConnectionState.CONNECTED)

        const epoch = await pathSynchronizer.ensurePathReady()
        assert.ok(epoch >= 1)
        assert.strictEqual(addpathCalls, 2)
        assert.strictEqual(pathSynchronizer.getLastPathSyncError(), null)
    })
})
