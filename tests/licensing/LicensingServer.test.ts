// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { HttpsProxyAgent } from 'hpagent'
import { BreakpointInfo } from '../../src/debug/DebugServices'
import { isAtStatementStart } from '../../src/indexing/MatlabSourceRecovery'
import { getMatlabVersion, setInstallPath, setMatlabVersion } from '../../src/licensing/config'
import { startLicensingServer, stopLicensingServer, url as licensingUrl } from '../../src/licensing/server'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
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

    it('ClientCapabilitiesManager.hasWorkspaceConfiguration requires strict true', () => {
        ClientCapabilitiesManager.initialize({ workspace: { configuration: false } })
        assert.strictEqual(ClientCapabilitiesManager.hasWorkspaceConfiguration(), false)
        ClientCapabilitiesManager.initialize({ workspace: { configuration: true } })
        assert.strictEqual(ClientCapabilitiesManager.hasWorkspaceConfiguration(), true)
    })

    it('setInstallPath invalidates stale cached version and awaits updated VersionInfo.xml', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-ver-'))
        try {
            const r1 = path.join(tmpRoot, 'R2025a')
            const r2 = path.join(tmpRoot, 'R2026b')
            fs.mkdirSync(r1, { recursive: true })
            fs.mkdirSync(r2, { recursive: true })
            fs.writeFileSync(path.join(r1, 'VersionInfo.xml'), '<MathWorks_version_info><release>R2025a</release></MathWorks_version_info>')
            fs.writeFileSync(path.join(r2, 'VersionInfo.xml'), '<MathWorks_version_info><release>R2026b</release></MathWorks_version_info>')

            setInstallPath(r1)
            assert.strictEqual(await getMatlabVersion(), 'R2025a')
            setInstallPath(r2)
            assert.strictEqual(await getMatlabVersion(), 'R2026b')
        } finally {
            setMatlabVersion(null)
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('isAtStatementStart accepts else/try/otherwise/spmd prefixes and rejects post-continuation lines', () => {
        const s1 = 'if c, x = 1; else import pkg.Foo; end'
        assert.strictEqual(isAtStatementStart(s1, s1.indexOf('import')), true)

        const s2 = 'try clear import; catch, end'
        assert.strictEqual(isAtStatementStart(s2, s2.indexOf('clear')), true)

        const s3 = 'x = ...\n    clear + 1'
        assert.strictEqual(isAtStatementStart(s3, s3.indexOf('clear')), false)
    })
})
