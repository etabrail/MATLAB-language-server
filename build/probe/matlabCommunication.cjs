// Run each manager in its own process. The upstream module changes process.env
// and DNS defaults when it loads and connects.
'use strict'

const child = require('node:child_process')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { Duplex, PassThrough } = require('node:stream')
const tls = require('node:tls')
const sinon = require('sinon')

const certificate = fs.readFileSync(__filename)
const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
const spawn = sinon.stub(child, 'spawn').returns(new child.ChildProcess())
const send = sinon.stub(https, 'request').callsFake(() => new PassThrough())
const sockets = sinon.stub(tls, 'connect').callsFake((options, connected) => {
    // Let Faye write the full HTTP upgrade. Leave it unanswered to exercise
    // long polling on the same connection.
    const stream = new Duplex({
        read () {},
        write (chunk, encoding, done) {
            this.upgrade += chunk.toString()
            done()
        }
    })
    queueMicrotask(connected)
    return Object.assign(stream, { upgrade: '', setTimeout () {}, setNoDelay () {} })
})
// Windows supplies some host variables even with an explicit child env.
// Give both managers the same synthetic environment before module loading.
sinon.stub(process, 'env').value({
    MATLABPATH: 'initial', VSCODE_PID: '123', ELECTRON_RUN_AS_NODE: '1', LANG: 'en_AU.UTF-8'
})
const { default: manager, LifecycleEventType } = require(process.argv[2])

function transportOptions ({ port, ca, lookup, ...options }) {
    // This fork pins localhost to IPv4 with a lookup callback.
    return { ...options, port: Number(port), certificate: ca?.equals(certificate) }
}

function webSocket ({ args, returnValue }) {
    const [request, ...lines] = returnValue.upgrade.trim().split('\r\n')
    const headers = {}
    for (const line of lines) {
        const colon = line.indexOf(':')
        const name = line.slice(0, colon).toLowerCase()
        headers[name] = name === 'sec-websocket-key' ? '<nonce>' : line.slice(colon + 1).trim()
    }
    return { ...transportOptions(args[0]), request, headers }
}

async function exchange (connection, apiKey) {
    const events = []
    const received = []
    const channelIds = [connection.getChannelId(), connection.getChannelId()]
    connection.setLifecycleListener(event => events.push(event))
    if (apiKey) await connection.initialize(31516, __filename)
    else await connection.initialize()

    const sub = connection.subscribe('/matlabls/response/1', message => received.push(message))
    const messages = []
    const requests = []
    let poll
    async function reply () {
        await clock.tickAsync(50)
        const calls = send.getCalls()
        send.resetHistory()
        for (const call of calls) {
            requests.push(transportOptions(call.args[0]))
            const batch = JSON.parse(call.returnValue.read().toString())
            const replies = []
            for (const { id, clientId, ...message } of batch) {
                messages.push(message)
                const { channel, subscription } = message
                // Keep the long poll open until the disconnect exchange.
                if (channel === '/meta/connect') {
                    poll = call.returnValue
                    continue
                }
                const ack = { id, channel, subscription, successful: true, clientId: 'test' }
                if (channel === '/meta/handshake') ack.supportedConnectionTypes = ['long-polling']
                replies.push(ack)
                if (channel === '/meta/subscribe') replies.push({ channel: subscription, data: { result: 42 } })
            }
            if (replies.length) {
                const response = Object.assign(new PassThrough(), { headers: {} })
                call.returnValue.emit('response', response)
                response.end(JSON.stringify(replies))
            }
        }
    }

    await reply() // Handshake
    await reply() // Subscribe and open the long poll
    connection.publish('/matlabls/request', { id: '1' })
    await reply()
    connection.unsubscribe(sub)
    await reply()
    assert.ok(poll, 'Expected a Bayeux connect request')
    poll.emit('error', new Error('Simulated transport loss'))
    connection.close()
    await reply()
    const webSockets = sockets.getCalls().map(webSocket)
    sockets.resetHistory()
    return { channelIds, events, received, requests, webSockets, messages }
}

async function main () {
    const command = path.resolve('MATLAB', 'bin', 'matlab')
    const args = ['-nodesktop', '-r', 'initmatlabls']
    const launch = manager.launchNewMatlab(command, args, 'logs', { MATLABPATH: 'project', HTTPS_PROXY: 'https://proxy.example' })
    const [executable, argv, options] = spawn.firstCall.args
    const { MWAPIKEY } = options.env
    const local = await exchange(launch.matlabConnection, MWAPIKEY)
    const remote = await exchange(await manager.connectToExistingMatlab('https://matlab.example:8443/messageservice/async?session=test'))
    sinon.stub(os, 'platform').returns('darwin')
    sinon.stub(os, 'arch').returns('arm64')
    manager.launchNewMatlab(command, args, 'logs')
    const trace = {
        LifecycleEventType, executable, argv, options, appleSiliconCwd: spawn.lastCall.args[2].cwd,
        processReturned: launch.matlabProcess === spawn.firstCall.returnValue,
        keyLength: MWAPIKEY.length, urlSafe: /^[a-zA-Z0-9._~-]+$/.test(MWAPIKEY),
        local, remote
    }
    // Use one marker everywhere so the test also verifies that both
    // transports send the exact key supplied to the child process.
    return JSON.stringify(trace, (key, value) =>
        typeof value === 'string' ? value.replaceAll(MWAPIKEY, '<launch key>') : value)
}

main().then(result => console.log(result), error => {
    console.error(error)
    process.exitCode = 1
})
