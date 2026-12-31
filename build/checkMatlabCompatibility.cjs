'use strict'

const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { createTwoFilesPatch } = require('diff')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const manager = 'src/lifecycle/MatlabCommunicationManager'
const probe = path.join(__dirname, 'probe', 'matlabCommunication.cjs')

function git (...args) {
    return execFileSync('git', args, { cwd: root, maxBuffer: 8 * 1024 * 1024 })
}

function source (ref, file) {
    return git('cat-file', 'blob', ref + ':' + file)
}

// Preserve startup metadata and type aliases that TypeScript erases. Compare
// emitted code for the rest so an unused import does not trigger a review.
function normalize (file, text) {
    const options = { removeComments: true, newLine: ts.NewLineKind.LineFeed }
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
    const printer = ts.createPrinter(options)
    const parts = tree.statements
        .filter(s => tree.isDeclarationFile || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s))
        .map(s => printer.printNode(ts.EmitHint.Unspecified, s, tree))
    if (!tree.isDeclarationFile) {
        parts.push(ts.transpileModule(text, {
            fileName: file,
            compilerOptions: { ...options, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }
        }).outputText)
    }
    return parts.join('\n')
}

function checkTypes (declaration) {
    const contract = path.join(__dirname, 'probe', 'matlabCommunicationContract.ts')
    const program = ts.createProgram([contract], {
        paths: { 'upstream-manager': [declaration] },
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        types: ['node'],
        strict: true,
        noEmit: true,
        skipLibCheck: true
    })
    return ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), {
        getCanonicalFileName: name => name,
        getCurrentDirectory: () => root,
        getNewLine: () => '\n'
    })
}

function runProbe (entry, local) {
    // Only the fork uses the TypeScript loader. The old upstream bundle still
    // uses deprecated Node APIs. Keep strict deprecation checks on our code.
    entry = fs.realpathSync(entry)
    const flags = local
        ? ['--throw-deprecation', '--require', 'tsx/cjs']
        : ['--permission', '--allow-fs-read=' + probe, '--allow-fs-read=' + entry, '--allow-fs-read=' + path.join(root, 'node_modules')]
    const result = spawnSync(process.execPath, [...flags, probe, entry], {
        cwd: root,
        encoding: 'utf8',
        timeout: 15000,
        env: { SystemRoot: process.env.SystemRoot }
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Probe failed for ${entry}\n${result.stderr}`)
    return JSON.parse(result.stdout)
}

function review (reviewed, candidate) {
    const changes = []
    for (const file of [manager + '.d.ts', 'src/lifecycle/MatlabSession.ts', 'src/utils/ProxyUtils.ts']) {
        const before = normalize(file, source(reviewed, file).toString())
        const after = normalize(file, source(candidate, file).toString())
        if (before !== after) {
            changes.push(createTwoFilesPatch(file, file, before, after, reviewed, candidate))
        }
    }

    // MATLAB code and P-code require a live review when they change.
    const changed = git('diff', '--name-only', reviewed, candidate, '--', manager + '.js',
        'matlab/initmatlabls.m', 'matlab/+matlabls/+internal/CommunicationManager.p').toString().split('\n')
    if (changed.includes(manager + '.js')) {
        console.log('Upstream manager JavaScript changed. Comparing simulated launch and transport behavior.')
    }
    const helpers = changed.filter(file => file.startsWith('matlab/'))
    if (helpers.length) changes.push('Review changed MATLAB helpers with a live session:\n' + helpers.join('\n'))

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matlab-upstream-'))
    try {
        const declaration = path.join(dir, 'MatlabCommunicationManager.d.ts')
        fs.writeFileSync(declaration, source(candidate, manager + '.d.ts'))
        const diagnostics = checkTypes(declaration)
        if (diagnostics) changes.push(diagnostics)

        const entry = path.join(dir, 'MatlabCommunicationManager.js')
        fs.writeFileSync(entry, source(candidate, manager + '.js'))
        const expected = runProbe(path.join(root, manager + '.ts'), true)
        try {
            const actual = runProbe(entry, false)
            if (!isDeepStrictEqual(expected, actual)) {
                changes.push(createTwoFilesPatch('fork', candidate,
                    JSON.stringify(expected, null, 2), JSON.stringify(actual, null, 2), 'launch and Bayeux', 'launch and Bayeux'))
            }
        } catch (error) {
            changes.push(error.message)
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
    return changes
}

async function main () {
    const [reviewed, candidate] = process.argv.slice(2)
    if (!reviewed || !candidate) throw new Error('Usage: npm run check-upstream-client -- <reviewed-ref> <candidate-ref>')
    await import('./buildMatlabClient.mjs')
    const changes = review(reviewed, candidate)
    if (changes.length) {
        console.error(`MATLAB compatibility review required (${reviewed} to ${candidate})\n` + changes.join('\n'))
        process.exitCode = 1
    } else {
        console.log(`MATLAB compatibility checks passed for ${candidate} against ${reviewed} and the fork.`)
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.message)
        process.exitCode = 1
    })
}

module.exports = { normalize, checkTypes, runProbe }
