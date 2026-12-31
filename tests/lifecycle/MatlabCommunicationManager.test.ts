// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import childProcess = require('child_process')
import { EventEmitter } from 'events'
import * as fs from 'fs'
import https = require('https')
import * as os from 'os'
import * as path from 'path'
import { PassThrough } from 'stream'
import sinon from 'sinon'

import MatlabCommunicationManager from '../../src/lifecycle/MatlabCommunicationManager'

describe('MatlabCommunicationManager', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('loads the manager and opens direct and proxied WebSockets without DEP0040 or DEP0169', function () {
        this.timeout(30000)
        const probe = path.resolve(__dirname, '../helpers/matlabWebSocket.cjs')
        childProcess.execFileSync(process.execPath, ['--throw-deprecation', probe], { timeout: 25000 })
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
        sinon.stub(childProcess, 'spawn').returns(fakeChild as unknown as childProcess.ChildProcess)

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
                assert.ok(headers.mwapikey.length > 0)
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
