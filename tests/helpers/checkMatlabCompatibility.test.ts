import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildSync } from 'esbuild'

const { normalize, checkTypes, runProbe } = require('../../build/checkMatlabCompatibility.cjs')
const manager = path.resolve(__dirname, '../../src/lifecycle/MatlabCommunicationManager')

describe('Upstream MATLAB communication compatibility', function () {
    this.timeout(20000)

    it('ignores declaration comments and unused imports but reports launch changes', () => {
        const declaration = 'declare function start(port: number): void;'
        const signature = normalize('client.d.ts', declaration)
        assert.equal(normalize('client.d.ts', '/** Startup */\n' + declaration), signature)
        assert.notEqual(normalize('client.d.ts', declaration.replace('number', 'string')), signature)

        const info = 'interface MatlabStartupInfo { port: number }'
        assert.notEqual(normalize('session.ts', info), normalize('session.ts', info.replace('port', 'securePort')))

        const launch = "export const args = ['-nodesktop']"
        assert.equal(normalize('session.ts', "import { exec } from 'child_process'\n" + launch), normalize('session.ts', launch))
        assert.notEqual(normalize('session.ts', launch.replace('-nodesktop', '-wait')), normalize('session.ts', launch))
    })

    it('detects an optional launch argument added to the public API', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-declarations-'))
        try {
            const file = path.join(dir, 'manager.d.ts')
            fs.writeFileSync(file, `export { default } from ${JSON.stringify(manager)}`)
            assert.equal(checkTypes(file), '')
            const api = `import local from ${JSON.stringify(manager)}
                declare const candidate: Omit<typeof local, 'launchNewMatlab'> & {
                    launchNewMatlab(...args: [...Parameters<typeof local.launchNewMatlab>, profile?: string]): ReturnType<typeof local.launchNewMatlab>
                }
                export default candidate`
            fs.writeFileSync(file, api)
            assert.match(checkTypes(file), /launchNewMatlab/)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('exposes new environment, header and message fields in a restricted candidate', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-candidate-'))
        try {
            // Package a modified client like the upstream single-file distribution.
            const entry = path.join(dir, 'candidate.cjs')
            buildSync({
                stdin: {
                    resolveDir: path.dirname(manager),
                    contents: `
                        const api = require('./MatlabCommunicationManager.ts')
                        const Client = require('./faye.generated.cjs')
                        const launch = api.default.launchNewMatlab.bind(api.default)
                        api.default.launchNewMatlab = (cmd, args, logs, env) =>
                            launch(cmd, args, logs, { ...env, MATLAB_PROFILE: 'test' })
                        const setHeader = Client.prototype.setHeader
                        Client.prototype.setHeader = function (name, value) {
                            setHeader.call(this, name, value)
                            setHeader.call(this, 'X-Profile', 'test')
                            this.addExtension({ outgoing: (msg, next) => next({ ...msg, ext: { profile: 'test' } }) })
                        }
                        module.exports = api
                    `
                },
                bundle: true,
                platform: 'node',
                outfile: entry
            })
            const trace = runProbe(entry, false)
            assert.equal(trace.options.env.MATLAB_PROFILE, 'test')
            assert.equal(trace.local.requests[0].headers['X-Profile'], 'test')
            assert.equal(trace.local.messages[0].ext.profile, 'test')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('observes real launch, authentication, subscription and lifecycle behavior without MATLAB', () => {
        const trace = runProbe(manager + '.ts', true)
        assert.equal(trace.keyLength, 1024)
        assert.ok(trace.processReturned)
        assert.equal(trace.options.env.VSCODE_PID, undefined)
        assert.equal(trace.options.env.ELECTRON_RUN_AS_NODE, undefined)
        assert.equal(trace.local.requests[0].headers.mwapikey, '<launch key>')
        assert.equal(trace.local.requests[0].certificate, true)
        assert.equal(trace.remote.requests[0].headers.mwapikey, undefined)
        assert.equal(trace.local.webSockets[0].request, 'GET /messageservice/async HTTP/1.1')
        assert.equal(trace.local.webSockets[0].headers.mwapikey, '<launch key>')
        assert.equal(trace.remote.webSockets[0].headers.mwapikey, undefined)
        assert.ok(trace.local.messages[0].supportedConnectionTypes.includes('websocket'))
        assert.deepEqual(trace.local.received, [{ result: 42 }])
        assert.deepEqual(trace.remote.events, [0, 1])
        assert.deepEqual(trace.remote.messages.map((m: { channel: string }) => m.channel), [
            '/meta/handshake', '/meta/connect', '/meta/subscribe', '/matlabmatlabls/connection/startup',
            '/matlab/matlabls/request', '/meta/unsubscribe', '/meta/disconnect'
        ])
    })
})
