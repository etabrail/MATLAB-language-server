// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { HttpsProxyAgent } from 'hpagent'
import { BreakpointInfo } from '../../src/debug/DebugServices'
import { startLicensingServer, stopLicensingServer, url as licensingUrl } from '../../src/licensing/server'
import { splitLaunchCommandArgs } from '../../src/lifecycle/MatlabSession'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { cacheAndClearProxyEnvironmentVariables, getProxyAgent } from '../../src/utils/ProxyUtils'

describe('Runtime, licensing, proxy, and debug helpers', () => {
    afterEach(() => {
        stopLicensingServer()
    })

    it('starts licensing server asynchronously on loopback 127.0.0.1 and stops cleanly', async () => {
        const mLM = new MatlabLifecycleManager()
        const startedUrl = await startLicensingServer(process.cwd(), mLM)
        const parsed = new URL(startedUrl)
        assert.strictEqual(parsed.protocol, 'http:')
        assert.strictEqual(parsed.hostname, '127.0.0.1')
        assert.ok(Number(parsed.port) > 0)
        assert.strictEqual(licensingUrl, startedUrl)

        stopLicensingServer()
        assert.strictEqual(licensingUrl, null)
    })

    it('uses HttpsProxyAgent for https URLs', () => {
        const prevHttps = process.env.HTTPS_PROXY
        const prevHttp = process.env.HTTP_PROXY
        try {
            process.env.HTTPS_PROXY = 'http://proxy.example.com:8443'
            cacheAndClearProxyEnvironmentVariables()
            const agent = getProxyAgent('https://www.mathworks.com/')
            assert.ok(agent instanceof HttpsProxyAgent)
        } finally {
            if (prevHttps !== undefined) process.env.HTTPS_PROXY = prevHttps
            else delete process.env.HTTPS_PROXY
            if (prevHttp !== undefined) process.env.HTTP_PROXY = prevHttp
            else delete process.env.HTTP_PROXY
        }
    })

    it('preserves BreakpointInfo anonymousFunctionIndex and disabled condition regex', () => {
        const enabledBp = new BreakpointInfo('/tmp/foo.m', 10, 'x > 0', 2)
        assert.strictEqual(enabledBp.anonymousFunctionIndex, 2)
        assert.strictEqual(enabledBp.enabled, true)

        const disabledBp = new BreakpointInfo('/tmp/foo.m', 10, 'false && (x > 0)', 1)
        assert.strictEqual(disabledBp.anonymousFunctionIndex, 1)
        assert.strictEqual(disabledBp.enabled, false)
    })

    it('splits multi-flag matlabLaunchCommandArgs without injecting empty arguments', () => {
        assert.deepStrictEqual(splitLaunchCommandArgs(''), [])
        assert.deepStrictEqual(splitLaunchCommandArgs('   '), [])
        assert.deepStrictEqual(
            splitLaunchCommandArgs('-nojvm -sd "C:/Program Files/My Proj" -logfile \'out.log\''),
            ['-nojvm', '-sd', 'C:/Program Files/My Proj', '-logfile', 'out.log']
        )
    })
})
