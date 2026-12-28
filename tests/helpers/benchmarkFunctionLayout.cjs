// Copyright 2026 The MathWorks, Inc.

// Run from the server root with MATLAB on PATH. Supply both server checkout paths.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const source = 'function y = trial(x)\n    y = x;\n    % Apply the step.\n' + '    y = y + x;\n'.repeat(500) + '    y = y + 1;\nend\n'
const cases = {
    local: source.replace('y = y + 1;', 'offset = x + 1;\n    y = y - offset;'),
    documented: source.replace('y = y + 1;', 'step = abs(x);\n    y = y + step;'),
    chain: source.replace('y = y + 1;', 'offset = x + 1;\n    adjusted = abs(offset);\n    y = y - adjusted;'),
    many: source.replace('y = y + 1;', Array.from({ length: 32 }, (_, i) =>
        'temp' + i + ' = x + ' + i + ';\n    y = y + temp' + i + ';').join('\n    ')),
    replace: source.replace('y + 1;', 'abs(x);'),
    span: source.replace('y + 1;', 'sin(x);\n    y = abs(y);\n    y = y - x;'),
    digit: source.replace('y + 1;', 'y + 2;'),
    declaration: source.replace('end\n', '    function z = local(v)\n        z = v;\n    end\nend\n'),
    note: source.replace('    y = y + 1;', '    % Offset the result.\n    y = y + 1;'),
    indent: source.replaceAll('    ', '  ')
}
const folder = mkdtempSync(join(tmpdir(), 'matlab-layout-'))
try {
    writeFileSync(join(folder, 'edits.json'), JSON.stringify([source, ...Object.values(cases)]))
    execFileSync('matlab', ['-batch', "addpath('matlab','tests/helpers'); parseEditSamples"], {
        env: { ...process.env, MATLABLS_EDIT_SAMPLES: folder }
    })
    const [raw, ...expected] = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8'))
    const variants = process.argv.slice(2).map(root => {
        const from = createRequire(resolve(root, 'package.json'))
        from('tsx/cjs')
        return from('./src/indexing/UpdateFunctionParse.ts').default
    })
    console.log('edit,round,position,variant,accepted,ms')
    for (const [index, [name, text]] of Object.entries(cases).entries()) {
        for (let round = -49; round <= 200; round++) {
            for (let position = 0; position < variants.length; position++) {
                const variant = (position + round + 50) % variants.length
                const update = variants[variant]
                const start = performance.now()
                const result = update(raw, source, text)
                const elapsed = performance.now() - start
                if (round === -49 && result) assert.deepEqual(result, expected[index])
                if (round > 0) console.log([name, round, position + 1, variant, !!result, elapsed.toFixed(6)].join(','))
            }
        }
    }
} finally {
    rmSync(folder, { recursive: true, force: true })
}
