// Copyright 2026 The MathWorks, Inc.

// Run with node and the path of the server checkout to measure.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const from = createRequire(resolve(process.argv[2], 'package.json'))
from('tsx/cjs')
const FileInfoIndex = from('./src/indexing/FileInfoIndex.ts').default
const WorkspaceSymbolCatalog = from('./src/providers/navigation/WorkspaceSymbolCatalog.ts').default
const { buildNavigationCodeInfo, commitNavigationFixtureSource } = from('./tests/helpers/navigationAnalysisTestSupport.ts')

const count = 4096
const index = new FileInfoIndex()
const catalog = new WorkspaceSymbolCatalog(index)
const files = { eligibleKeys: new Set(), failedFiles: [], skippedFiles: [] }

function commit (i, nested) {
    const pkg = 'model.part' + i
    const uri = pathToFileURL(resolve('+model', '+part' + i, 'calc.m')).href
    const child = nested ? '    function z = local(v)\n        z = v + 1;\n    end\n' : ''
    const rawSource = 'function y = calc(x)\n    y = x + 1;\n' + child + 'end\n'
    const codeInfo = buildNavigationCodeInfo(rawSource, { pkg, parseNestedFunctions: true })
    const { entry } = commitNavigationFixtureSource(index, { uri, rawSource, codeInfo, lifecycleState: 'closed' })
    files.eligibleKeys.add(entry.canonicalKey)
}

for (let i = 0; i < count; i++) commit(i, false)
catalog.get(files)

const all = { scopeKind: 'workspace', view: 'logical', depth: 0, selector: { kind: 'all' } }
const exact = {
    ...all, depth: 1,
    selector: { kind: 'qualifiedName', qualifiedPath: 'model.part20.calc', matchMode: 'exact' }
}

console.log('workload,round,update,exact,all')
for (const workload of ['same', 'resize']) {
    for (let round = -19; round <= 100; round++) {
        const nested = workload === 'resize' && round % 2 !== 0
        commit(20, nested)
        const start = performance.now()
        const snapshot = catalog.get(files)
        const updated = performance.now()
        const match = snapshot.query(exact)
        const queried = performance.now()
        const result = snapshot.query(all)
        const end = performance.now()

        assert.equal(match.matchedRootIds.length, 1)
        const [root, child] = match.files[0].symbols
        assert.equal(root.qualifiedName, exact.selector.qualifiedPath)
        assert.deepEqual(root.childIds, nested ? [child.id] : [])
        assert.equal(result.files.length, count)
        assert.equal(result.matchedRootIds.length, count + Number(nested))
        if (round > 0) {
            const ms = [updated - start, queried - updated, end - queried].map(t => t.toFixed(6))
            console.log([workload, round, ...ms].join(','))
        }
    }
}
