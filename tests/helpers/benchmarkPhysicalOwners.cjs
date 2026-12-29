// Copyright 2026 The MathWorks, Inc.

// Run with node --expose-gc and the path of the server checkout to measure.
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const { resolve } = require('node:path')
const assert = require('node:assert/strict')
const from = createRequire(resolve(process.argv[2], 'package.json'))
from('tsx/cjs')
const FileInfoIndex = from('./src/indexing/FileInfoIndex.ts').default
const { NavigationReadTracker, createPhysicalOwnerResolver } = from('./src/indexing/MatlabNavigationSession.ts')
const { buildNavigationCodeInfo, commitNavigationFixtureSource } = from('./tests/helpers/navigationAnalysisTestSupport.ts')
const { prepareReferenceFiles, ReferenceWorkspace, ReferenceFileCache } = from('./src/indexing/ReferenceFiles.ts')
const { Range } = from('vscode-languageserver')

const index = new FileInfoIndex()
const callers = Number(process.argv[3])
const lines = Number(process.argv[4])
const entries = []
for (let i = 0; i < callers; i++) {
    const name = 'worker' + i
    const uri = pathToFileURL(resolve(name + '.m')).href
    const rawSource = 'function y = ' + name + '(x)\n' + '    y = target(x);\n'.repeat(lines) + 'end\n'
    const { entry } = commitNavigationFixtureSource(index, {
        uri, rawSource, codeInfo: buildNavigationCodeInfo(rawSource), lifecycleState: 'closed'
    })
    entries.push(entry)
}

function heap () {
    global.gc()
    global.gc()
    return process.memoryUsage().heapUsed
}

function sweep () {
    const tracker = new NavigationReadTracker(index, undefined, {}, {}, 0, 0, null)
    const site = Range.create(lines, 8, lines, 14)
    const start = performance.now()
    for (const entry of entries) {
        const analysis = tracker.getPhysicalFile(entry.uri)
        const resolveOwner = createPhysicalOwnerResolver(entry.uri, entry, analysis)
        assert.equal(resolveOwner(site).kind, 'entity')
    }
    return performance.now() - start
}

async function run () {
    // Prepare the same simple callers as a workspace reference scan.
    const keysToIndex = new Set(entries.map(entry => entry.canonicalKey))
    const referenceWorkspace = new ReferenceWorkspace({ keysToIndex })
    await prepareReferenceFiles(keysToIndex, new Set(), undefined, {
        fileInfoIndex: index,
        referenceWorkspace,
        referenceFileCache: new ReferenceFileCache()
    })
    for (const file of referenceWorkspace.files.values()) assert.ok(file.sourceIndex)

    const before = heap()
    const first = sweep()
    for (let i = 0; i < 5; i++) sweep()
    const samples = Array.from({ length: 25 }, sweep).sort((a, b) => a - b)
    setImmediate(() => {
        const after = heap()
        assert.equal(referenceWorkspace.files.size, callers)
        console.log([callers, lines, before, after, after - before, first.toFixed(3), samples[12].toFixed(3)].join(','))
    })
}
run()
