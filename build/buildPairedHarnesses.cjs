// Build the three focused paired stdio harness bundles into a caller-owned directory.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')

const HARNESS_ENTRIES = {
    field: {
        file: './tests/helpers/fieldAnalysisStdioHarness',
        symbol: 'startFieldAnalysisStdioHarness'
    },
    navigation: {
        file: './tests/helpers/navigationStdioHarness',
        symbol: 'startNavigationStdioHarness'
    },
    symbols: {
        file: './tests/helpers/querySymbolsStdioHarness',
        symbol: 'startQuerySymbolsStdioHarness'
    }
}

async function buildPairedHarnesses (outputDir, options = {}) {
    if (typeof outputDir !== 'string' || outputDir.trim() === '') {
        throw new Error('Usage: node build/buildPairedHarnesses.cjs <output-dir> [--metafile]')
    }
    const repoRoot = path.resolve(__dirname, '..')
    const resolvedOut = path.resolve(outputDir)
    fs.mkdirSync(resolvedOut, { recursive: true })

    const results = {}
    await Promise.all(Object.entries(HARNESS_ENTRIES).map(async ([name, entry]) => {
        const outfile = path.join(resolvedOut, `${name}.cjs`)
        const built = await esbuild.build({
            platform: 'node',
            target: 'node26',
            format: 'cjs',
            bundle: true,
            metafile: options.metafile === true,
            stdin: {
                contents: `export { ${entry.symbol} as startPairedStdioHarness } from ${JSON.stringify(entry.file)}\n`,
                resolveDir: repoRoot,
                loader: 'ts'
            },
            outfile
        })
        results[name] = { outfile, metafile: built.metafile }
    }))
    return results
}

if (require.main === module) {
    const args = process.argv.slice(2)
    let metafile = false
    const positional = []
    let afterDoubleDash = false
    for (const arg of args) {
        if (!afterDoubleDash && arg === '--') {
            afterDoubleDash = true
            continue
        }
        if (!afterDoubleDash && arg === '--metafile') {
            metafile = true
            continue
        }
        if (!afterDoubleDash && arg.startsWith('-')) {
            console.error(`Unknown option: ${arg}`)
            console.error('Usage: node build/buildPairedHarnesses.cjs <output-dir> [--metafile]')
            process.exit(1)
        }
        positional.push(arg)
    }
    if (positional.length !== 1) {
        console.error('Usage: node build/buildPairedHarnesses.cjs <output-dir> [--metafile]')
        process.exit(1)
    }
    buildPairedHarnesses(positional[0], { metafile }).then(results => {
        if (metafile) {
            const summary = Object.fromEntries(
                Object.entries(results).map(([name, info]) => [
                    name,
                    {
                        outfile: info.outfile,
                        inputs: Object.keys(info.metafile?.inputs ?? {}).sort()
                    }
                ])
            )
            console.log(JSON.stringify(summary))
        }
    }).catch(err => {
        console.error(err)
        process.exitCode = 1
    })
}

module.exports = { HARNESS_ENTRIES, buildPairedHarnesses }
