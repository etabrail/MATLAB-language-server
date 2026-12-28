// Copyright 2026 The MathWorks, Inc.

// Run with node --expose-gc and the path of the server checkout to measure.
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const { resolve } = require('node:path')
const from = createRequire(resolve(process.argv[2], 'package.json'))
from('tsx/cjs')
const FileInfoIndex = from('./src/indexing/FileInfoIndex.ts').default
const { prepareReferenceFiles } = from('./src/indexing/ReferenceFiles.ts')
const { buildNavigationCodeInfo, commitNavigationFixtureSource } = from('./tests/helpers/navigationAnalysisTestSupport.ts')
const index = new FileInfoIndex()
const keys = new Set()
for (let i = 0; i < 3000; i++) {
    const name = 'worker' + i
    const uri = pathToFileURL(resolve(name + '.m')).href
    const rawSource = 'function y = ' + name + '(x)\n    y = x + 1;\nend\n'
    const { entry } = commitNavigationFixtureSource(index, {
        uri, rawSource, codeInfo: buildNavigationCodeInfo(rawSource), lifecycleState: 'closed'
    })
    keys.add(entry.canonicalKey)
}

const deps = { fileInfoIndex: index, pathResolver: {} }
const heap = () => {
    global.gc()
    global.gc()
    return process.memoryUsage().heapUsed
}
const once = async () => {
    const result = await prepareReferenceFiles(keys, new Set(), undefined, deps)
    if (result.preparedByKey.size !== keys.size) throw Error('incomplete')
}

async function run () {
    const before = heap()
    const start = performance.now()
    await once()
    const first = performance.now() - start
    for (let i = 0; i < 4; i++) await once()

    // Release the last scan before measuring the retained heap.
    setImmediate(() => {
        const after = heap()
        console.log([keys.size, before, after, after - before, first.toFixed(3)].join(','))
    })
}
run()
