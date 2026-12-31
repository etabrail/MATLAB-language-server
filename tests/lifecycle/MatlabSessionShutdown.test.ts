// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import childProcess, { ChildProcess, spawn } from 'child_process'
import { EventEmitter, once } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import ClientConnection from '../../src/ClientConnection'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, { Argument } from '../../src/lifecycle/ConfigurationManager'
import MatlabCommunicationManager, { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import LifecycleNotificationHelper from '../../src/lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import MatlabSession, { LocalMatlabSession } from '../../src/lifecycle/MatlabSession'
import Logger from '../../src/logging/Logger'

function isAlive (pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (err: unknown) {
        return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM'
    }
}

function createStubConnection (): MatlabConnection {
    return {
        close: sinon.stub(),
        setLifecycleListener: sinon.stub(),
        initialize: sinon.stub().resolves()
    } as unknown as MatlabConnection
}

describe('LocalMatlabSession & MatlabLifecycleManager bounded shutdown', () => {
    beforeEach(() => {
        sinon.stub(Logger, 'log')
        sinon.stub(Logger, 'warn')
        sinon.stub(Logger, 'error')
        sinon.stub(LifecycleNotificationHelper, 'notifyConnectionStatusChange')
    })

    afterEach(() => {
        sinon.restore()
    })

    it('enables MATLAB project events unless the client opts out at launch', async () => {
        sinon.stub(ClientConnection, 'getConnection').returns({} as ReturnType<typeof ClientConnection.getConnection>)
        sinon.stub(ClientCapabilitiesManager, 'hasWorkspaceFolders').returns(false)
        sinon.stub(ConfigurationManager, 'getArgument').returns('')
        const settings = sinon.stub(ConfigurationManager, 'getConfiguration')
        const launch = sinon.stub(MatlabCommunicationManager, 'launchNewMatlab').throws(new Error('Captured launch'))
        for (const projectNotifications of [undefined, false, true]) {
            settings.resolves({
                installPath: '', signIn: false, projectNotifications
            } as Awaited<ReturnType<typeof ConfigurationManager.getConfiguration>>)
            await assert.rejects(new MatlabLifecycleManager().connectToMatlab(), /Captured launch/)
            const args = launch.lastCall.args[1]
            const command = args[args.indexOf('-r') + 1]
            assert.ok(command.endsWith(projectNotifications === false ? ', false)' : ', true)'))
        }
    })

    it('makes a local session ready only after the transport acknowledges a subscription', async () => {
        let acknowledge!: () => void
        const pending = new Promise<void>(resolve => { acknowledge = resolve })
        const connection = createStubConnection()
        connection.subscribe = sinon.stub().returns(pending)
        const unsubscribe = sinon.stub()
        connection.unsubscribe = unsubscribe
        const session = new LocalMatlabSession()
        const matlabProcess = new ChildProcess()
        session.initialize(connection, matlabProcess)

        const connected = sinon.spy()
        const startup = session.startConnection(1234, 'cert', 123, 'R2026b', '26.2.0.1 (R2026b)').then(connected)
        await new Promise(resolve => setImmediate(resolve))
        sinon.assert.notCalled(connected)

        acknowledge()
        await startup
        sinon.assert.calledOnce(connected)
        assert.strictEqual(session.matlabVersion, '26.2.0.1 (R2026b)')
        sinon.assert.calledOnceWithExactly(unsubscribe, pending)

        // The process ID is made up, so end the session before the test process exits
        matlabProcess.emit('close')
    })

    it('awaits graceful child process exit cleanly in shutdownAndWait even if status notification throws', async function () {
        this.timeout(10000)
        ;(LifecycleNotificationHelper.notifyConnectionStatusChange as sinon.SinonStub).throws(new Error('client closed'))
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore',
            windowsHide: true
        })
        assert.ok(child.pid != null)

        const session = new LocalMatlabSession()
        session.initialize(createStubConnection(), child)

        try {
            const started = Date.now()
            await session.shutdownAndWait(4000)
            const elapsed = Date.now() - started

            assert.strictEqual(isAlive(child.pid), false, 'Child process should be terminated before shutdownAndWait resolves')
            assert.ok(elapsed < 4000, `Expected prompt exit, took ${elapsed}ms`)
            // Calling shutdownAndWait a second time is an idempotent no-op
            await session.shutdownAndWait(1000)
        } finally {
            try { process.kill(child.pid, 'SIGKILL') } catch {}
        }
    })

    it('terminates child and grandchild process tree and releases working directory lock before resolving', async function () {
        this.timeout(15000)
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-shutdown-tree-'))
        const pidFile = path.join(tmpDir, 'grandchild.pid')
        const script = [
            'const { spawn } = require("child_process");',
            'const fs = require("fs");',
            // Ignore SIGTERM on POSIX to exercise escalation; spawn a grandchild holding tmpDir as cwd
            'process.on("SIGTERM", () => {});',
            'const grand = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { cwd: process.cwd(), stdio: "ignore", windowsHide: true });',
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));`,
            'setInterval(() => {}, 1000);'
        ].join('\n')

        const child = spawn(process.execPath, ['-e', script], {
            cwd: tmpDir,
            stdio: 'ignore',
            windowsHide: true
        })
        assert.ok(child.pid != null)

        // Wait until grandchild PID file is written
        let grandchildPid: number | null = null
        const waitDeadline = Date.now() + 5000
        while (Date.now() < waitDeadline) {
            if (fs.existsSync(pidFile)) {
                const text = fs.readFileSync(pidFile, 'utf8').trim()
                if (/^\d+$/.test(text)) {
                    grandchildPid = Number(text)
                    break
                }
            }
            await new Promise(resolve => setTimeout(resolve, 25))
        }
        assert.ok(grandchildPid != null && isAlive(grandchildPid), 'Grandchild process should be running')

        const session = new LocalMatlabSession()
        session.initialize(createStubConnection(), child)
        // On Windows, taskkill /T /F kills the grandchild automatically via the parent tree even without recordMatlabPid
        if (os.platform() !== 'win32') {
            session.recordMatlabPid(grandchildPid)
        }

        try {
            await session.shutdownAndWait(5000)
            assert.strictEqual(isAlive(child.pid), false, 'Parent child process must be terminated')
            assert.strictEqual(isAlive(grandchildPid), false, 'Grandchild process must be terminated')
            // Directory removal must succeed once process tree exits (allow brief Windows kernel handle release)
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
            assert.strictEqual(fs.existsSync(tmpDir), false)
        } finally {
            try { process.kill(child.pid, 'SIGKILL') } catch {}
            if (grandchildPid != null) {
                try { process.kill(grandchildPid, 'SIGKILL') } catch {}
            }
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        }
    })

    it('disconnectFromMatlabAndWait awaits active and starting sessions and emits disconnected once', async () => {
        const manager = new MatlabLifecycleManager()
        let disconnectedCount = 0
        manager.eventEmitter.on('disconnected', () => { disconnectedCount += 1 })

        let shutdownFinished = false
        const fakeSession: MatlabSession = {
            sessionId: 99,
            eventEmitter: new EventEmitter(),
            startConnection: async () => {},
            getConnection: () => null,
            getMatlabRelease: () => 'R2026b',
            shutdown: sinon.stub(),
            shutdownAndWait: async () => {
                await new Promise(resolve => setTimeout(resolve, 30))
                shutdownFinished = true
                fakeSession.eventEmitter.emit('shutdown')
            }
        }
        ;(manager as unknown as { matlabSession: MatlabSession | null }).matlabSession = fakeSession

        await manager.disconnectFromMatlabAndWait(1000)
        assert.strictEqual(shutdownFinished, true)
        assert.strictEqual(disconnectedCount, 1)
        assert.strictEqual(manager.hasEstablishedMatlabSession(), false)

        // Mid-boot startingSession is also awaited and torn down without incrementing disconnectedCount
        let startingShutdownFinished = false
        const startingSession: MatlabSession = {
            sessionId: 100,
            eventEmitter: new EventEmitter(),
            startConnection: async () => {},
            getConnection: () => null,
            getMatlabRelease: () => null,
            shutdown: sinon.stub(),
            shutdownAndWait: async () => {
                await new Promise(resolve => setTimeout(resolve, 20))
                startingShutdownFinished = true
            }
        }
        ;(manager as unknown as { startingSession: MatlabSession | null }).startingSession = startingSession

        await manager.disconnectFromMatlabAndWait(1000)
        assert.strictEqual(startingShutdownFinished, true)
        assert.strictEqual(disconnectedCount, 1)
    })

    for (const method of ['shutdown', 'shutdownAndWait'] as const) {
        it(`terminates a process that taskkill missed because MATLAB had just started it (${method})`, async function () {
            if (os.platform() !== 'win32') {
                this.skip()
            }
            this.timeout(20000)
            // Starts a process that survives its parent for each line of input, and prints its process ID
            const launcher = spawn(process.execPath, ['-e', `
                process.stdin.on('data', () => {
                    const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
                        { detached: true, stdio: 'ignore', windowsHide: true })
                    console.log(child.pid)
                })`], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
            const startChild = async (): Promise<number> => {
                launcher.stdin.write('\n')
                const [output] = await once(launcher.stdout, 'data')
                return Number(output)
            }
            const olderChild = await startChild()
            // The clocks of Node.js and of the process list can differ by some milliseconds
            await new Promise(resolve => setTimeout(resolve, 200))
            const session = new LocalMatlabSession()
            session.initialize(createStubConnection(), launcher)
            const lateChild = await startChild()

            // Reports the launcher and its parent, as taskkill does, but misses the children
            const spawnSync = childProcess.spawnSync
            sinon.stub(childProcess, 'spawnSync').callsFake(((command: string, ...rest: unknown[]) => {
                if (command !== 'taskkill') {
                    return Reflect.apply(spawnSync, childProcess, [command, ...rest])
                }
                launcher.kill()
                return { stdout: `SUCCESS: The process with PID ${launcher.pid} (child process of PID ${process.pid}) has been terminated.\r\n`, stderr: '' }
            }) as typeof spawnSync)

            try {
                await session[method]()
                assert.strictEqual(isAlive(lateChild), false, 'The process MATLAB had just started must be terminated')
                assert.strictEqual(isAlive(olderChild), true, 'A process older than the session must be kept')
            } finally {
                for (const pid of [launcher.pid, olderChild, lateChild]) {
                    try { process.kill(pid as number, 'SIGKILL') } catch {}
                }
            }
        })
    }

    it('terminates a late-recorded MATLAB PID even if shutdownAndWait already completed earlier', async function () {
        this.timeout(10000)
        const session = new LocalMatlabSession()
        // Initial shutdown before any child PID is attached completes immediately
        await session.shutdownAndWait(1000)
        assert.strictEqual(session.isActive(), false)

        // Late child process recorded during mid-boot cancellation must still be terminated by a follow-up shutdownAndWait
        const lateChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore',
            windowsHide: true
        })
        assert.ok(lateChild.pid != null)
        session.recordMatlabPid(lateChild.pid)
        try {
            await session.shutdownAndWait(4000)
            assert.strictEqual(isAlive(lateChild.pid), false, 'Late-recorded PID must be terminated')
        } finally {
            try { process.kill(lateChild.pid, 'SIGKILL') } catch {}
        }
    })

    it('disconnect clears in-flight connectionPromise immediately without letting a cancelled attempt clobber a reconnect', async () => {
        sinon.stub(ConfigurationManager, 'getArgument').withArgs(Argument.MatlabUrl).returns('https://localhost:31415')

        let resolveFirst!: (conn: MatlabConnection) => void
        let resolveSecond!: (conn: MatlabConnection) => void
        const firstConnPromise = new Promise<MatlabConnection>(resolve => { resolveFirst = resolve })
        const secondConnPromise = new Promise<MatlabConnection>(resolve => { resolveSecond = resolve })
        const connectStub = sinon.stub(MatlabCommunicationManager, 'connectToExistingMatlab')
        connectStub.onFirstCall().returns(firstConnPromise)
        connectStub.onSecondCall().returns(secondConnPromise)

        const firstConn = createStubConnection()
        const secondConn = createStubConnection()

        const manager = new MatlabLifecycleManager()
        const firstConnect = manager.connectToMatlab()
        assert.strictEqual(manager.isMatlabConnected(), true)

        await manager.disconnectFromMatlabAndWait(1000)
        assert.strictEqual(manager.isMatlabConnected(), false)

        // Start a fresh reconnect before the cancelled first launch resolves
        const secondConnect = manager.connectToMatlab()
        assert.strictEqual(manager.isMatlabConnected(), true)
        assert.strictEqual(connectStub.callCount, 2)

        // Resolving the cancelled first launch tears down its connection and rejects firstConnect without clobbering secondConnect
        resolveFirst(firstConn)
        await assert.rejects(firstConnect, /MATLAB startup cancelled/)
        assert.strictEqual((firstConn.close as sinon.SinonStub).callCount, 1)
        assert.strictEqual(manager.isMatlabConnected(), true)

        resolveSecond(secondConn)
        const active = await secondConnect
        assert.strictEqual(active.getConnection(), secondConn)
        assert.strictEqual(manager.hasEstablishedMatlabSession(), true)
    })

    it('rejects launchNewMatlab cleanly without hanging when launch setup throws mid-boot', async () => {
        sinon.stub(ClientConnection, 'getConnection').returns({} as ReturnType<typeof ClientConnection.getConnection>)
        sinon.stub(ClientCapabilitiesManager, 'hasWorkspaceFolders').returns(false)
        const configStub = sinon.stub(ConfigurationManager, 'getConfiguration')
        configStub.onFirstCall().resolves({ signIn: false } as Awaited<ReturnType<typeof ConfigurationManager.getConfiguration>>)
        configStub.onSecondCall().rejects(new Error('Simulated launch configuration failure'))

        const manager = new MatlabLifecycleManager()
        const launchPromise = manager.connectToMatlab()
        await assert.rejects(launchPromise, /Simulated launch configuration failure/)
        assert.strictEqual(manager.isMatlabConnected(), false)
        assert.strictEqual(manager.hasEstablishedMatlabSession(), false)
    })
})
