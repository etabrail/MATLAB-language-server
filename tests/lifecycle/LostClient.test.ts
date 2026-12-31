// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { spawn } from 'child_process'
import { once } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node'
import { MATLAB_ANALYSIS_PROTOCOL_VERSION } from '../../src/lifecycle/MatlabAnalysisProtocol'

function isAlive (pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

async function waitFor<T> (read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs
    let value = read()
    while (value === undefined && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
        value = read()
    }
    return value
}

describe('Server process that loses its client', () => {
    let folder: string
    let matlabPid: number | undefined

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-lost-client-'))
        matlabPid = undefined
    })

    afterEach(() => {
        if (matlabPid !== undefined && isAlive(matlabPid)) {
            process.kill(matlabPid, 'SIGKILL')
        }
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    for (const { state, requestShutdown } of [
        { state: 'without a shutdown request', requestShutdown: false },
        { state: 'before the shutdown request is answered', requestShutdown: true }
    ]) {
        it(`terminates a starting MATLAB if the client disappears ${state}`, async function () {
            this.timeout(60000)
            const pidFile = path.join(folder, 'matlab.pid')
            const server = spawn(
                process.execPath,
                ['--import', 'tsx', path.join(__dirname, '..', 'helpers', 'standInMatlabServer.ts'), '--stdio'],
                {
                    env: { ...process.env, STAND_IN_MATLAB_PID_FILE: pidFile, TEMP: folder, TMP: folder, TMPDIR: folder },
                    stdio: ['pipe', 'pipe', 'inherit'],
                    windowsHide: true
                }
            )
            const exited = once(server, 'exit')
            const client = createMessageConnection(new StreamMessageReader(server.stdout), new StreamMessageWriter(server.stdin))
            client.onError(() => {})
            client.onRequest('workspace/configuration', ({ items }: { items: unknown[] }) => items.map(() => ({
                installPath: '', matlabConnectionTiming: 'onStart', indexWorkspace: false, signIn: false
            })))
            client.onRequest('client/registerCapability', () => null)
            client.listen()

            try {
                await client.sendRequest('initialize', {
                    processId: process.pid,
                    rootUri: null,
                    capabilities: {
                        experimental: { matlabAnalysisProtocol: { version: MATLAB_ANALYSIS_PROTOCOL_VERSION } },
                        workspace: { configuration: true }
                    }
                })
                await client.sendNotification('initialized', {})
                matlabPid = await waitFor(() => {
                    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : ''
                    return text === '' ? undefined : Number(text)
                }, 30000)
                assert.ok(matlabPid !== undefined, 'The stand-in for MATLAB should be running')
                const pid = matlabPid

                if (requestShutdown) {
                    client.sendRequest('shutdown').catch(() => {})
                }
                server.stdin.end()
                await exited

                assert.ok(await waitFor(() => isAlive(pid) ? undefined : true, 2000), 'MATLAB should end with the server')
            } finally {
                client.dispose()
                server.kill()
            }
        })
    }
})
