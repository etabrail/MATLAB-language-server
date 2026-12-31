// Use a fresh process so a cached module cannot mask a Node deprecation.
'use strict'

const assert = require('node:assert/strict')
const https = require('node:https')
const tls = require('node:tls')
const { Duplex, PassThrough } = require('node:stream')
const sinon = require('sinon')
const manager = require('../../src/lifecycle/MatlabCommunicationManager').default

function socket () {
    return Object.assign(new Duplex({
        read () {},
        write (chunk, encoding, done) {
            this.sent += chunk.toString()
            done()
        }
    }), { sent: '', setTimeout () {}, setNoDelay () {} })
}

async function checkSocket (target, host, port, servername, viaProxy) {
    delete process.env.HTTPS_PROXY
    delete process.env.https_proxy
    if (viaProxy) process.env.https_proxy = 'https://proxy.example.com:8888'

    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const send = sinon.stub(https, 'request').callsFake(() => new PassThrough())
    const connect = sinon.stub(tls, 'connect').callsFake(socket)
    const connection = await manager.connectToExistingMatlab(target)
    try {
        await connection.initialize()
        await clock.tickAsync(10)

        // Faye probes WebSocket while the Bayeux handshake is in flight.
        // Reply with a cookie and check the next HTTP request.
        const request = send.firstCall.returnValue
        assert.equal(send.firstCall.args[0].host, host)
        const [hello] = JSON.parse(request.read().toString())
        assert.equal(hello.channel, '/meta/handshake')
        const domain = host.endsWith('.example.com') ? '; Domain=example.com' : ''
        const response = Object.assign(new PassThrough(), { headers: { 'set-cookie': ['session=test; Secure; Path=/' + domain] } })
        request.emit('response', response)
        response.end(JSON.stringify([{
            id: hello.id, channel: hello.channel, successful: true, clientId: 'test',
            supportedConnectionTypes: ['long-polling']
        }]))
        await clock.tickAsync(10)

        assert.equal(send.lastCall.args[0].headers.Cookie, 'session=test')
        assert.ok(connect.calledOnce)
        if (viaProxy) {
            const [proxyOptions, connected] = connect.firstCall.args
            assert.equal(proxyOptions.host, 'proxy.example.com')
            assert.equal(proxyOptions.servername, 'proxy.example.com')
            assert.equal(Number(proxyOptions.port), 8888)
            connected()
            const proxySocket = connect.firstCall.returnValue
            assert.ok(proxySocket.sent.startsWith('CONNECT ' + new URL(target).hostname + ':' + port + ' '))
            proxySocket.push('HTTP/1.1 200 Connection Established\r\n\r\n')
            await clock.tickAsync(0)
            assert.ok(connect.calledTwice)
            assert.equal(connect.lastCall.args[0].socket, proxySocket)
        }

        const [options] = connect.lastCall.args
        assert.equal(options.host, host)
        if (!viaProxy) assert.equal(Number(options.port), port)
        assert.equal(options.servername, servername)

        let pendingTunnel
        if (viaProxy) {
            const pending = send.lastCall
            // Exercise the separate tunnel used for HTTPS long polling.
            const [poll] = send.firstCall.args
            poll.agent.addRequest({ onSocket () {} }, poll)
            const tunnel = send.lastCall
            assert.equal(tunnel.args[0].method, 'CONNECT')
            assert.equal(tunnel.args[0].path, new URL(target).hostname + ':' + port)
            const stream = socket()
            tunnel.returnValue.emit('connect', { statusCode: 200 }, stream, Buffer.alloc(0))
            const tlsOptions = connect.lastCall.args.at(-1)
            assert.equal(tlsOptions.socket, stream)
            assert.equal(tlsOptions.host, host)
            assert.equal(tlsOptions.servername, servername)

            // Leave the next CONNECT unanswered when the session closes.
            pending.args[0].agent.addRequest(pending.returnValue, pending.args[0])
            pendingTunnel = send.lastCall.returnValue
        }

        // Faye splits batches at 2048 characters. Each message must keep its
        // own batch's request so close can cancel every outstanding POST.
        const start = send.callCount
        if (viaProxy) connection.publish('/MobileWSB/ClientMsg', { text: 'small' })
        connection.publish('/MobileWSB/ClientMsg', { text: 'x'.repeat(4096) })
        await clock.tickAsync(10)
        const posts = send.getCalls().slice(start)
        assert.equal(posts.length, viaProxy ? 2 : 1)
        connection.close()
        await clock.tickAsync(1100)
        for (const post of posts) assert.ok(post.returnValue.destroyed)
        if (pendingTunnel) assert.ok(pendingTunnel.destroyed)
    } finally {
        connection.close()
        sinon.restore()
    }
}

async function main () {
    for (const proxy of [false, true]) {
        await checkSocket('https://localhost:31516/messageservice/async', 'localhost', 31516, 'localhost', proxy)
        await checkSocket('https://127.0.0.1:31516/messageservice/async', '127.0.0.1', 31516, undefined, proxy)
        await checkSocket('https://[::1]:31517/messageservice/async', '::1', 31517, undefined, proxy)
        const host = 'xn--bcher-kva.example.com'
        await checkSocket('https://bücher.example.com/messageservice/async', host, 443, host, proxy)
    }
}

main().catch(error => {
    console.error(error)
    process.exitCode = 1
})
