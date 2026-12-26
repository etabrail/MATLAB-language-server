// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildPairedHarnesses } = require('../../build/buildPairedHarnesses.cjs') as {
    buildPairedHarnesses: (
        outputDir: string,
        options?: { metafile?: boolean }
    ) => Promise<Record<string, { outfile: string, metafile?: { inputs: Record<string, unknown> } }>>
}

describe('buildPairedHarnesses', function () {
    // Each test builds all bundles, which exceeds the default limit on slow machines
    this.timeout(30000)

    it('builds three focused CommonJS harness bundles without unit-test dependencies', async () => {
        const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-paired-harnesses-'))
        try {
            const results = await buildPairedHarnesses(outDir, { metafile: true })
            assert.deepStrictEqual(Object.keys(results).sort(), ['field', 'navigation', 'symbols'])

            for (const [name, info] of Object.entries(results)) {
                assert.strictEqual(fs.existsSync(info.outfile), true, `Expected ${name}.cjs to exist`)
                const mod = require(info.outfile) as { startPairedStdioHarness?: unknown }
                assert.strictEqual(typeof mod.startPairedStdioHarness, 'function', `Expected ${name}.cjs to export startPairedStdioHarness`)

                const inputs = Object.keys(info.metafile?.inputs ?? {})
                assert.strictEqual(
                    inputs.some(input => input.includes('node_modules/sinon/')),
                    false,
                    `${name}.cjs must not bundle sinon`
                )
            }

            const fieldInputs = Object.keys(results.field.metafile?.inputs ?? {})
            assert.strictEqual(
                fieldInputs.some(input => input.endsWith('fieldAnalysisTestSupport.ts')),
                false,
                'field.cjs must not bundle unit-test harness factory'
            )
            assert.strictEqual(
                fieldInputs.some(input => input.endsWith('MatlabLifecycleManager.ts')),
                false,
                'field.cjs must not bundle MatlabLifecycleManager'
            )
            assert.strictEqual(
                fieldInputs.some(input => input.endsWith('navigationStdioHarness.ts') || input.endsWith('querySymbolsStdioHarness.ts')),
                false,
                'field.cjs must stay isolated from other stdio harnesses'
            )
            const navInputs = Object.keys(results.navigation.metafile?.inputs ?? {})
            assert.strictEqual(
                navInputs.some(input => input.endsWith('fieldAnalysisStdioHarness.ts') || input.endsWith('querySymbolsStdioHarness.ts')),
                false,
                'navigation.cjs must stay isolated from other stdio harnesses'
            )
            const symInputs = Object.keys(results.symbols.metafile?.inputs ?? {})
            assert.strictEqual(
                symInputs.some(input => input.endsWith('fieldAnalysisStdioHarness.ts') || input.endsWith('navigationStdioHarness.ts')),
                false,
                'symbols.cjs must stay isolated from other stdio harnesses'
            )
        } finally {
            fs.rmSync(outDir, { recursive: true, force: true })
        }
    })

    it('supports --metafile via CLI and rejects unknown flags', () => {
        const builder = path.resolve(__dirname, '../../build/buildPairedHarnesses.cjs')
        const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-paired-harnesses-cli-'))
        try {
            const bad = spawnSync(process.execPath, [builder, outDir, '--bogus'], { encoding: 'utf8' })
            assert.notStrictEqual(bad.status, 0)
            assert.match(bad.stderr, /Unknown option: --bogus/)

            const ok = spawnSync(process.execPath, [builder, outDir, '--metafile'], { encoding: 'utf8' })
            assert.strictEqual(ok.status, 0, ok.stderr)
            const summary = JSON.parse(ok.stdout) as Record<string, { outfile: string, inputs: string[] }>
            assert.deepStrictEqual(Object.keys(summary).sort(), ['field', 'navigation', 'symbols'])
            assert.strictEqual(fs.existsSync(summary.field.outfile), true)
        } finally {
            fs.rmSync(outDir, { recursive: true, force: true })
        }
    })
})
