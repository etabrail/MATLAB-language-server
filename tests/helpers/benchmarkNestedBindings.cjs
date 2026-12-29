// Copyright 2026 The MathWorks, Inc.

// Run from the server root with MATLAB on PATH. Pass the server checkouts in column order.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

function source (expression, bound, count = 0) {
    const binding = bound ? '    abs = x;\n' : ''
    return 'function y = trial(x)\n    y = x;\n' + '    y = y + x;\n'.repeat(count) + binding +
        '    y = inner(1);\n    function z = inner(v)\n        z = ' + expression + ';\n    end\nend\n'
}

const cases = [
    ['result_field', 'abs(v).field'],
    ['dotted', 'abs.v'],
    ['same_line', 'abs(v); z = abs(v)'],
    ['comment', 'abs(v) % abs'],
    ['row_vector', 'abs([1 v])'],
    ['range', 'abs(1:2)'],
    ['two_lines', 'abs(v)\n        z = z + abs(1)'],
    ['bare_colon', 'abs(:)'],
    ['direct', 'abs(v)'],
    ['large', 'abs(v)', 500],
    ['many', Array(32).fill('abs(v)').join(' + ')],
    ['argument', 'sin(abs)'],
    ['composed', 'sin(abs(v + 1))'],
    ['vector', 'abs([v])'],
    ['local', 'v + 1']
]
const versions = cases.flatMap(([, expression, count]) => [false, true].map(bound => source(expression, bound, count)))
const folder = mkdtempSync(join(tmpdir(), 'matlab-captures-'))
try {
    writeFileSync(join(folder, 'edits.json'), JSON.stringify(versions))
    execFileSync('matlab', ['-batch', "addpath('matlab','tests/helpers'); parseEditSamples"], {
        env: { ...process.env, MATLABLS_EDIT_SAMPLES: folder }
    })
    const results = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8'))
    const variants = process.argv.slice(2).map(root => {
        const from = createRequire(resolve(root, 'package.json'))
        from('tsx/cjs')
        return from('./src/indexing/UpdateFunctionParse.ts').default
    })
    console.log('expression,edit,round,position,variant,accepted,us')
    for (const [index, before] of versions.entries()) {
        const after = versions[index ^ 1]
        const name = cases[Math.floor(index / 2)][0]
        for (let round = -29; round <= 120; round++) {
            for (let position = 0; position < variants.length; position++) {
                const variant = (position + round + 30) % variants.length
                const update = variants[variant]
                const start = performance.now()
                const result = update(results[index], before, after)
                const elapsed = (performance.now() - start) * 1000
                if (round === -29 && result) assert.deepEqual(result, results[index ^ 1])
                const edit = index % 2 === 0 ? 'add' : 'remove'
                if (round > 0) console.log([name, edit, round, position + 1, variant, !!result, elapsed.toFixed(3)].join(','))
            }
        }
    }
} finally {
    rmSync(folder, { recursive: true, force: true })
}
