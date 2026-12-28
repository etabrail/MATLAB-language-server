// Copyright 2026 The MathWorks, Inc.

// Run with node --expose-gc and a checkout to compare retained JavaScript heap.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

const repo = resolve(process.argv[2])
const from = createRequire(join(repo, 'package.json'))
from('tsx/cjs')
const FileInfoIndex = from('./src/indexing/FileInfoIndex.ts').default
const Indexer = from('./src/indexing/Indexer.ts').default
const ConfigurationManager = from('./src/lifecycle/ConfigurationManager.ts').default
const { TextDocument } = from('vscode-languageserver-textdocument')
ConfigurationManager.getConfiguration = async () => ({ maxFileSizeForAnalysis: 0 })

async function heap () {
    await new Promise(resolve => setImmediate(resolve))
    global.gc()
    global.gc()
    return process.memoryUsage().heapUsed
}

async function measure (folder, count, disk, draft, original, edited) {
    // Deliver independent copies of the MATLAB results without retaining the requests.
    const index = new FileInfoIndex()
    const lifecycle = { isLocalSession: false, getEstablishedSessionRevision: () => 'test' }
    let calls = 0
    const mvm = {
        isReady: () => true,
        feval: async (method, outputs, [text]) => {
            calls++
            return { codeInfo: JSON.parse(text === disk ? original : edited) }
        }
    }
    const indexer = new Indexer(lifecycle, mvm, index)
    const uris = []
    for (let i = 0; i < count; i++) {
        const dir = join(folder, String(i), '+example')
        mkdirSync(dir, { recursive: true })
        const file = join(dir, 'trial.m')
        writeFileSync(file, disk)
        uris.push(pathToFileURL(file).href)
    }
    const start = await heap()
    for (const uri of uris) {
        assert.equal((await indexer.indexFileFromDisk(uri)).status, 'ok')
        const doc = TextDocument.create(uri, 'matlab', 1, draft)
        assert.equal((await indexer.indexDocumentWithResult(doc, index.markDocumentOpen(uri, 1))).status, 'ok')
    }
    const open = await heap()
    for (const uri of uris) {
        assert.equal((await indexer.indexFileFromDisk(uri, index.markDocumentClosed(uri))).status, 'ok')
        assert.equal(index.getEntry(uri).normalizedSourceText, disk)
    }
    const closed = await heap()
    assert.equal(Array.from(index.getAllEntries()).length, count)
    return [calls, open - start, closed - start]
}

async function run () {
    const folder = mkdtempSync(join(tmpdir(), 'discard-'))
    try {
        const samples = []
        for (const n of [0, 500]) {
            const lines = '    y = y + x;\n'.repeat(n)
            samples.push('function y = trial(x)\n    y = x + 1;\n' + lines + 'end\n',
                'function y = trial(x)\n    y = step1(x);\n' + lines +
                '    function z = step1(v)\n        z = v + 1;\n    end\nend\n')
        }
        writeFileSync(join(folder, 'edits.json'), JSON.stringify(samples))
        execFileSync('matlab', ['-batch', "addpath('matlab','tests/helpers'); parseEditSamples"], {
            cwd: repo, env: { ...process.env, MATLABLS_EDIT_SAMPLES: folder }
        })
        const parsed = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8')).map(data => JSON.stringify(data))
        console.log('assignments,files,calls,open_bytes,closed_bytes')
        for (const [offset, n, count] of [[0, 0, 256], [2, 500, 32]]) {
            const trial = size => measure(folder, size, samples[offset], samples[offset + 1], parsed[offset], parsed[offset + 1])
            await trial(8)
            console.log([n, count, ...await trial(count)].join(','))
        }
    } finally {
        rmSync(folder, { recursive: true, force: true })
    }
}
void run()
