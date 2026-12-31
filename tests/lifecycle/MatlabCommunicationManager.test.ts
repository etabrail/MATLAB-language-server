// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import childProcess = require('child_process')
import { EventEmitter } from 'events'
import * as fs from 'fs'
import https = require('https')
import * as os from 'os'
import * as path from 'path'
import { PassThrough } from 'stream'
import tls = require('tls')
import sinon from 'sinon'

import Client = require('../../src/lifecycle/faye.generated.cjs')
import MatlabCommunicationManager, { LifecycleEventType } from '../../src/lifecycle/MatlabCommunicationManager'

describe('MatlabCommunicationManager', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('loads the manager and opens direct and proxied WebSockets without DEP0040 or DEP0169', function () {
        this.timeout(30000)
        const probe = path.resolve(__dirname, '../helpers/matlabWebSocket.cjs')
        childProcess.execFileSync(process.execPath, ['--throw-deprecation', '--require', 'tsx/cjs', probe], { timeout: 25000 })
    })

    it('passes the launch environment to MATLAB without inheriting editor variables', () => {
        sinon.stub(process, 'env').value({
            ...process.env, VSCODE_PID: '123', ELECTRON_RUN_AS_NODE: '1', MATLABPATH: 'old'
        })
        const child = new childProcess.ChildProcess()
        const spawn = sinon.stub(childProcess, 'spawn').returns(child)
        const args = ['-nodesktop', '-nosplash']
        const launched = MatlabCommunicationManager.launchNewMatlab('matlab', args, 'logs', {
            MATLABPATH: 'project', HTTPS_PROXY: 'https://proxy.example.com'
        })
        assert.ok(launched)
        assert.strictEqual(launched.matlabProcess, child)
        assert.deepStrictEqual(spawn.firstCall.args.slice(0, 2), ['matlab', args])
        const env = spawn.firstCall.args[2].env
        assert.strictEqual(env.VSCODE_PID, undefined)
        assert.strictEqual(env.ELECTRON_RUN_AS_NODE, undefined)
        assert.strictEqual(env.MATLABPATH, 'project')
        assert.strictEqual(env.HTTPS_PROXY, 'https://proxy.example.com')
        assert.strictEqual(env.MATLAB_LOG_DIR, 'logs')
        assert.match(env.MWAPIKEY, /^[a-zA-Z0-9._~-]{1024}$/)
        launched.matlabConnection.close()
    })

    it('preserves the remote wire channels and forwards transport events until close', async () => {
        const publish = sinon.stub(Client.prototype, 'publish')
        const subscription = Object.assign(Promise.resolve(), { cancel: sinon.spy(), unsubscribe: sinon.spy() })
        const subscribe = sinon.stub(Client.prototype, 'subscribe').returns(subscription)
        const disconnect = sinon.stub(Client.prototype, 'disconnect')
        const connection = await MatlabCommunicationManager.connectToExistingMatlab('https://matlab.example.com/messageservice/async')
        const events: LifecycleEventType[] = []
        connection.setLifecycleListener(event => events.push(event))
        await connection.initialize()

        // Keep the startup channel used by the upstream client.
        sinon.assert.calledOnceWithExactly(publish, '/matlabmatlabls/connection/startup', {})
        assert.strictEqual(connection.getChannelId(), '0')
        assert.strictEqual(connection.getChannelId(), '1')
        const callback = sinon.spy()
        const sub = connection.subscribe('/matlabls/response/1', callback)
        sinon.assert.calledOnceWithExactly(subscribe, '/matlab/matlabls/response/1', callback)
        assert.strictEqual(sub, subscription)
        connection.publish('/matlabls/request', { id: '1' })
        sinon.assert.calledWithExactly(publish, '/matlab/matlabls/request', { id: '1' })
        connection.unsubscribe(sub)
        sinon.assert.calledOnce(subscription.cancel)

        const client = publish.firstCall.thisValue as EventEmitter
        client.emit('transport:up')
        client.emit('transport:down')
        connection.close()
        sinon.assert.calledOnce(disconnect)
        client.emit('transport:up')
        assert.deepStrictEqual(events, [LifecycleEventType.CONNECTED, LifecycleEventType.DISCONNECTED])
    })

    for (const connected of [false, true]) {
        it('stops retrying after close ' + (connected ? 'when MATLAB stops replying' : 'during a failed handshake'), async () => {
            const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
            const requests: PassThrough[] = []
            sinon.stub(https, 'request').callsFake((() => {
                const request = new PassThrough()
                requests.push(request)
                return request
            }) as unknown as typeof https.request)
            const socket = Object.assign(new PassThrough(), { setTimeout () {}, setNoDelay () {} })
            sinon.stub(tls, 'connect').returns(socket as unknown as tls.TLSSocket)
            const connection = await MatlabCommunicationManager.connectToExistingMatlab('https://localhost:31516/messageservice/async')
            connection.setLifecycleListener(event => {
                if (event === LifecycleEventType.DISCONNECTED) connection.close()
            })
            await connection.initialize()
            await clock.tickAsync(10)
            const [hello] = JSON.parse(requests[0].read().toString())
            assert.strictEqual(hello.channel, '/meta/handshake')
            if (connected) {
                const response = Object.assign(new PassThrough(), { headers: {} })
                requests[0].emit('response', response)
                response.end(JSON.stringify([{
                    id: hello.id, channel: hello.channel, successful: true, clientId: 'test',
                    supportedConnectionTypes: ['long-polling']
                }]))
                await clock.tickAsync(10)
                assert.ok(requests.length > 1)
            }

            requests.at(-1)!.emit('error', new Error('MATLAB stopped'))
            await clock.tickAsync(10)
            if (connected) {
                const messages = JSON.parse(requests.at(-1)!.read().toString())
                assert.ok(messages.some((message: { channel: string }) => message.channel === '/meta/disconnect'))
            }
            const sent = requests.length
            await clock.tickAsync(90000)
            assert.strictEqual(requests.length, sent)
            assert.strictEqual(socket.destroyed, true)
        })
    }

    it('cancels local initialization while reading the MATLAB certificate', async () => {
        sinon.stub(childProcess, 'spawn').returns(new childProcess.ChildProcess())
        const launch = MatlabCommunicationManager.launchNewMatlab('matlab', [], os.tmpdir())
        assert.ok(launch)
        const connection = launch.matlabConnection
        const starting = connection.initialize(31516, __filename)
        connection.close()
        await assert.rejects(starting, /MATLAB startup cancelled/)
    })

    it('sends the Bayeux handshake to localhost pinned to IPv4 with the TLS CA and API key', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-comm-test-'))
        const certPath = path.join(tempDir, 'thisMatlab.pem')
        const certContents = Buffer.from('fake-ca-certificate')
        fs.writeFileSync(certPath, certContents)

        const fakeChild = Object.assign(new EventEmitter(), {
            pid: 4242,
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: sinon.stub().returns(true)
        })
        const spawn = sinon.stub(childProcess, 'spawn').returns(fakeChild as unknown as childProcess.ChildProcess)

        let capturedOptions: Record<string, unknown> | undefined
        const fakeRequest = new EventEmitter() as EventEmitter & { end: () => void, destroy: () => void }
        fakeRequest.end = () => {}
        fakeRequest.destroy = () => {}
        sinon.stub(https, 'request').callsFake(((options: Record<string, unknown>) => {
            capturedOptions = options
            return fakeRequest
        }) as unknown as typeof https.request)

        try {
            const conn = MatlabCommunicationManager.launchNewMatlab('matlab', [], tempDir, {})
            assert.ok(conn != null)
            try {
                await conn.matlabConnection.initialize(31516, certPath)
                conn.matlabConnection.publish('matlabls/connection/startup', {})
                await clock.tickAsync(10)
                assert.ok(capturedOptions != null)

                assert.strictEqual(capturedOptions.host, 'localhost')
                assert.notStrictEqual(capturedOptions.servername, '127.0.0.1')
                assert.strictEqual(Number(capturedOptions.port), 31516)
                assert.strictEqual(capturedOptions.path, '/messageservice/async')
                assert.strictEqual(capturedOptions.method, 'POST')
                const headers = capturedOptions.headers as Record<string, string>
                assert.strictEqual(typeof headers.mwapikey, 'string')
                assert.strictEqual(headers.mwapikey, spawn.firstCall.args[2].env.MWAPIKEY)
                const ca = capturedOptions.ca as Buffer
                assert.ok(Buffer.isBuffer(ca) && ca.equals(certContents))
                const lookup = capturedOptions.lookup as (
                    hostname: string,
                    options: { all?: boolean },
                    callback: (err: NodeJS.ErrnoException | null, addressOrAddresses: unknown, family?: number) => void
                ) => void
                assert.strictEqual(typeof lookup, 'function')

                let single: [unknown, number | undefined] | undefined
                lookup('localhost', {}, (err, address, family) => {
                    assert.strictEqual(err, null)
                    single = [address, family]
                })
                assert.deepStrictEqual(single, ['127.0.0.1', 4])

                let all: unknown
                lookup('localhost', { all: true }, (err, addresses) => {
                    assert.strictEqual(err, null)
                    all = addresses
                })
                assert.deepStrictEqual(all, [{ address: '127.0.0.1', family: 4 }])
            } finally {
                conn.matlabConnection.close()
            }
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true })
        }
    })
})
