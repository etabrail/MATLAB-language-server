// Copyright 2026 The MathWorks, Inc.

// From the server root, run node --import tsx tests/helpers/verifyFunctionEdits.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeInfo } from '../../src/indexing/FileInfoIndex'
import updateFunctionParse from '../../src/indexing/UpdateFunctionParse'

const versions: string[] = []
const bodies = [
    'y = CALL(x);',
    'y = CALL(CALL(x));',
    'y = CALL(x) + CALL(x + NUM);',
    'y = abs(CALL(x));',
    'if CALL(x) > NUM, y = x; elseif x > 0, y = CALL(1); else, y = 0; end',
    'switch CALL(x)\ncase NUM\n    y = x;\notherwise\n    y = 0;\nend',
    'y = [CALL(x), CALL(1), NUM*x];',
    'y = CALL(x.field);',
    'y = CALL(x(NUM).field) + x(NUM).other;',
    'y = CALL(x([1,\n        NUM]).field);',
    'y = x; y(NUM).field = CALL(x(NUM));',
    'apply = @(v) CALL(v); y = apply(x);',
    'y = CALL(x).field;',
    'y = x; for k = 1:NUM, y = CALL(y); end',
    'try, y = CALL(x); catch err, disp(err); end',
    'y = CALL(NUM) + x.^NUM;',
    'y = {x, CALL(x)};',
    'y = CALL(x);\n    %% Extra section\n    y = y + 1;',
    'y = CALL(x);\n    function z = other(v)\n        z = CALL(v);\n    end',
    'y = CALL(x);\n' + '    y = y + x;\n'.repeat(500)
]

function source (name: string, value: number, body: string): string {
    const code = body.replaceAll('CALL', name).replaceAll('NUM', String(value))
    return `function y = trial(x)\n    ${code}\n    function z = ${name}(v)\n        z = v + ${value};\n    end\nend\n`
}

// Include successive edits so range changes must compose in both directions.
for (const body of bodies) {
    for (const [name, value] of [['step9', 9], ['step10', 10], ['calculate', 123], ['f', 2],
        ['f', 1234], ['f', 1235], ['g', 1236], ['step9', 9]] as const) {
        versions.push(source(name, value, body))
    }
}

const folder = mkdtempSync(join(tmpdir(), 'matlab-edits-'))
try {
    writeFileSync(join(folder, 'edits.json'), JSON.stringify(versions))
    execFileSync('matlab', ['-batch', "addpath('matlab','tests/helpers'); parseEditSamples"], {
        env: { ...process.env, MATLABLS_EDIT_SAMPLES: folder },
        stdio: 'inherit'
    })
    const results: CodeInfo[] = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8'))
    const count = versions.length / bodies.length
    let compared = 0
    for (let start = 0; start < versions.length; start += count) {
        let current = results[start]
        assert.ok(!current.errorInfo, current.errorInfo)
        for (let i = start + 1; i < start + count; i++) {
            const copy = structuredClone(current)
            const updated = updateFunctionParse(current, versions[i - 1], versions[i])
            assert.deepEqual(current, copy)
            assert.ok(updated, versions[i])
            assert.deepEqual(updated, results[i], versions[i])
            current = updated
            compared++
        }
    }
    console.log(`All ${compared} incremental results match the MATLAB handler.`)
} finally {
    rmSync(folder, { recursive: true, force: true })
}
