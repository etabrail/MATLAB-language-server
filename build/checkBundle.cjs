// Exercise the installed entry point in a separate process, including its runtime dependencies.
'use strict'
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { join, resolve } = require('node:path')
const { pathToFileURL, fileURLToPath } = require('node:url')
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = require('vscode-languageserver/node')
const { protocolVersion: version } = require('../tests/fixtures/matlab-navigation.json')

function parseArgs (argv) {
    let live = false
    let entryScript = join(__dirname, '..', 'out', 'index.js')
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--live') {
            live = true
        } else if (arg === '--entry') {
            if (i + 1 >= argv.length) {
                throw new Error('--entry requires a path to out/index.js')
            }
            entryScript = resolve(argv[++i])
        } else {
            throw new Error(`Unknown option: ${arg}`)
        }
    }
    return { live, entryScript }
}

async function check ({ live, entryScript }) {
    const root = join(__dirname, 'probe')
    const file = join(root, 'bundleProbe.m')
    const rootUri = pathToFileURL(root).href
    const folders = [{ uri: rootUri, name: 'bundle' }]
    const child = spawn(process.execPath, [entryScript, '--stdio'],
        { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] })
    const rpc = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin))
    const ready = Promise.withResolvers()
    const closed = Promise.withResolvers()
    const deadline = setTimeout(() => {
        console.error('Bundle did not finish within 120 seconds')
        child.kill()
    }, 120000)
    child.on('exit', code => {
        closed.resolve(code)
        rpc.dispose()
    })
    rpc.onNotification('window/logMessage', ({ message }) => {
        if (/mvm attach success|adding workspace folder/i.test(message)) ready.resolve()
    })
    rpc.onRequest('workspace/workspaceFolders', () => folders)
    rpc.onRequest('workspace/configuration', ({ items }) => items.map(() => ({
        installPath: process.env.MATLAB_PATH || '',
        matlabConnectionTiming: live ? 'onStart' : 'never',
        indexWorkspace: false
    })))
    rpc.onRequest('client/registerCapability', () => null)
    rpc.listen()
    try {
        const experimental = { matlabAnalysisProtocol: { version } }
        const result = await rpc.sendRequest('initialize', {
            processId: process.pid, rootUri, workspaceFolders: folders,
            capabilities: { experimental, workspace: { configuration: true, workspaceFolders: true } }
        })
        assert.deepEqual(result.capabilities.experimental.matlabAnalysisProtocol, experimental.matlabAnalysisProtocol)
        await rpc.sendNotification('initialized', {})
        if (live) {
            await Promise.race([ready.promise, closed.promise])
            const result = await rpc.sendRequest('matlab/querySymbols', {
                scope: { kind: 'file', uri: pathToFileURL(file).href },
                selector: { kind: 'namePath', segments: [{ name: 'bundleProbe' }], matchMode: 'exact' },
                view: 'logical', depth: 0
            })
            assert.equal(result.outcome, 'analyzed')
            assert.equal(result.matchedRootIds.length, 1)
            assert.equal(fileURLToPath(result.files[0].revision.uri).toLowerCase(), file.toLowerCase())
            assert.equal(result.files[0].symbols[0].name, 'bundleProbe')
        }
        await rpc.sendRequest('shutdown')
        await rpc.sendNotification('exit')
        assert.equal(await closed.promise, 0)
        console.log('Bundle OK, protocol v' + version + (live ? ', resolved bundleProbe.m' : ''))
    } finally {
        clearTimeout(deadline)
        if (child.exitCode === null) child.kill()
        rpc.dispose()
    }
}

check(parseArgs(process.argv.slice(2))).catch(error => {
    console.error(error)
    process.exitCode = 1
})
