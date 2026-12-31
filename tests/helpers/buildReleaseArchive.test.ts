// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { spawnSync } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildReleaseArchive, collectRuntimeClosure, createDeterministicTarGz } = require('../../build/buildReleaseArchive.cjs') as {
    buildReleaseArchive: (options?: {
        repoRoot?: string
        outputDir?: string
        entryScriptPath?: string
        archiveBaseName?: string
        revision?: string | null
    }) => {
        archivePath: string
        sha256Path: string
        manifestPath: string
        archiveFilename: string
        sha256: string
        sizeBytes: number
        fileCount: number
        protocolVersion: number
        version: string
        revision: string | null
        nodeMinMajor: number
        externals: string[]
        bundledPackages: string[]
    }
    collectRuntimeClosure: (repoRoot: string, externals: string[]) => { packageDirs: Array<[string, string]> }
    createDeterministicTarGz: (entries: Array<{ archivePath: string, content: Buffer | string, mode?: number }>) => Buffer
}

function listTarEntries (gzPath: string): Map<string, Buffer> {
    const tar = zlib.gunzipSync(fs.readFileSync(gzPath))
    const files = new Map<string, Buffer>()
    let offset = 0
    let pendingPaxPath: string | null = null

    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512)
        if (header.every(b => b === 0)) {
            break
        }
        const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
        const prefixField = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
        const sizeStr = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
        const size = parseInt(sizeStr || '0', 8)
        const typeflag = String.fromCharCode(header[156])
        offset += 512

        const data = Buffer.from(tar.subarray(offset, offset + size))
        offset += Math.ceil(size / 512) * 512

        if (typeflag === 'x') {
            const text = data.toString('utf8')
            const match = /\d+ path=([^\n]+)\n/.exec(text)
            if (match != null) {
                pendingPaxPath = match[1]
            }
            continue
        }

        const fullName = pendingPaxPath ?? (prefixField ? `${prefixField}/${nameField}` : nameField)
        pendingPaxPath = null
        files.set(fullName, data)
    }
    return files
}

describe('buildReleaseArchive', () => {
    it('builds a deterministic self-contained archive with runtime dependencies, matlab helpers, and verified SHA-256', () => {
        const outDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-release-1-'))
        const outDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-release-2-'))
        const stubEntry = path.join(outDir1, 'stub-index.js')
        try {
            fs.writeFileSync(stubEntry, 'console.log("stub");\n', 'utf8')
            const res1 = buildReleaseArchive({
                outputDir: outDir1,
                entryScriptPath: stubEntry,
                archiveBaseName: 'test-release',
                revision: '0123456789abcdef0123456789abcdef01234567'
            })
            const res2 = buildReleaseArchive({
                outputDir: outDir2,
                entryScriptPath: stubEntry,
                archiveBaseName: 'test-release',
                revision: '0123456789abcdef0123456789abcdef01234567'
            })

            assert.strictEqual(res1.sha256, res2.sha256, 'Archive must be byte-for-byte deterministic')
            assert.strictEqual(res1.protocolVersion, 56)
            assert.strictEqual(res1.nodeMinMajor, 26)
            assert.ok(res1.bundledPackages.includes('chokidar'))
            assert.strictEqual(res1.bundledPackages.includes('fsevents'), false, 'Optional native fsevents must not be bundled')
            assert.strictEqual(res1.bundledPackages.includes('mocha'), false, 'devDependencies must not be bundled')

            const actualSha = crypto.createHash('sha256').update(fs.readFileSync(res1.archivePath)).digest('hex')
            assert.strictEqual(actualSha, res1.sha256)
            assert.strictEqual(fs.readFileSync(res1.sha256Path, 'utf8'), `${res1.sha256}  test-release.tar.gz\n`)

            const externalManifest = JSON.parse(fs.readFileSync(res1.manifestPath, 'utf8'))
            assert.strictEqual(externalManifest.sha256, res1.sha256)
            assert.strictEqual(externalManifest.protocolVersion, 56)
            assert.strictEqual(externalManifest.entryScript, 'out/index.js')

            const entries = listTarEntries(res1.archivePath)
            assert.ok(entries.has('out/index.js'))
            assert.ok(entries.has('matlab/initmatlabls.m'))
            assert.ok(entries.has('node_modules/chokidar/index.js'))
            assert.ok(entries.has('node_modules/express/index.js'))
            assert.ok(entries.has('node_modules/yargs/index.cjs'))
            assert.ok(entries.has('node_modules/yargs-parser/build/index.cjs'))
            assert.ok(entries.has('node_modules/web-tree-sitter/web-tree-sitter.cjs'))
            assert.ok(entries.has('node_modules/web-tree-sitter/web-tree-sitter.wasm'))
            assert.ok(entries.has('node_modules/@lumis-sh/wasm-matlab/tree-sitter-matlab.wasm'))
            assert.ok(entries.has('package.json'))
            assert.ok(entries.has('LICENSE'))
            const notices = entries.get('MATLAB-CLIENT-NOTICES.txt')!.toString('utf8')
            assert.match(notices, /node_modules\/faye-websocket/)
            assert.match(notices, /node_modules\/tunnel-agent/)
            assert.match(notices, /Copyright 2009-\d+ James Coglan/)
            assert.ok(entries.has('release-manifest.json'))
            const embeddedManifest = JSON.parse(entries.get('release-manifest.json')!.toString('utf8'))
            assert.strictEqual(embeddedManifest.protocolVersion, 56)
            assert.strictEqual(embeddedManifest.revision, '0123456789abcdef0123456789abcdef01234567')
        } finally {
            fs.rmSync(outDir1, { recursive: true, force: true })
            fs.rmSync(outDir2, { recursive: true, force: true })
        }
    })

    it('resolves dependencies of a hoisted package from its own directory', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-runtime-'))
        function addPackage (relativePath: string, dependencies: Record<string, string>): void {
            const dir = path.join(root, 'node_modules', relativePath)
            fs.mkdirSync(dir, { recursive: true })
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies }))
        }
        try {
            addPackage('app', { shared: '1', utility: '1' })
            addPackage('app/node_modules/utility', {})
            addPackage('shared', { utility: '2' })
            addPackage('utility', {})

            const { packageDirs } = collectRuntimeClosure(root, ['app'])
            const paths = new Map(packageDirs)
            assert.ok(paths.has('node_modules/app/node_modules/utility'))
            assert.ok(paths.has('node_modules/utility'))
        } finally {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    it('writes PAX headers for paths longer than USTAR limits and rejects unsafe paths and archive names', () => {
        const longPath = 'a/'.repeat(60) + 'very_long_filename_数据_' + 'x'.repeat(80) + '.txt'
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-pax-'))
        const stubEntry = path.join(tmpDir, 'stub.js')
        try {
            const gzPath = path.join(tmpDir, 'long.tar.gz')
            fs.writeFileSync(gzPath, createDeterministicTarGz([{ archivePath: longPath, content: 'hello pax' }]))
            const entries = listTarEntries(gzPath)
            assert.strictEqual(entries.get(longPath)?.toString('utf8'), 'hello pax')
            assert.throws(() => createDeterministicTarGz([{ archivePath: '../escape.txt', content: 'bad' }]), /Unsafe archive path/)
            assert.throws(() => createDeterministicTarGz([{ archivePath: 'C:/evil.txt', content: 'bad' }]), /Unsafe archive path/)
            assert.throws(() => createDeterministicTarGz([{ archivePath: 'a\nb.txt', content: 'bad' }]), /Unsafe archive path/)
            assert.throws(() => createDeterministicTarGz([{ archivePath: './a.txt', content: 'bad' }]), /Unsafe archive path/)
            assert.throws(() => createDeterministicTarGz([
                { archivePath: 'Foo.txt', content: '1' },
                { archivePath: 'foo.txt', content: '2' }
            ]), /Case-colliding archive entry/)

            const winSepGz = createDeterministicTarGz([
                { archivePath: 'a\\b.txt', content: '1' },
                { archivePath: 'aA.txt', content: '2' }
            ])
            const posixSepGz = createDeterministicTarGz([
                { archivePath: 'a/b.txt', content: '1' },
                { archivePath: 'aA.txt', content: '2' }
            ])
            assert.strictEqual(Buffer.compare(winSepGz, posixSepGz), 0, 'Tar ordering must normalize separators before sorting')

            fs.writeFileSync(stubEntry, 'console.log(1)\n', 'utf8')
            for (const badName of ['../evil', 'nested/name', 'win\\name', '']) {
                assert.throws(
                    () => buildReleaseArchive({ outputDir: tmpDir, entryScriptPath: stubEntry, archiveBaseName: badName }),
                    /Invalid archive base name/
                )
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('runs extracted production archive standalone via checkBundle --entry when out/index.js is built', function () {
        this.timeout(30000)
        const repoRoot = path.resolve(__dirname, '../..')
        const realEntry = path.join(repoRoot, 'out', 'index.js')
        if (!fs.existsSync(realEntry)) {
            this.skip()
        }

        const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-standalone-out-'))
        const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-standalone-run-'))
        try {
            const res = buildReleaseArchive({ outputDir: outDir })
            const entries = listTarEntries(res.archivePath)
            if (fs.existsSync(realEntry + '.LICENSE.txt')) {
                assert.deepStrictEqual(entries.get('out/index.js.LICENSE.txt'), fs.readFileSync(realEntry + '.LICENSE.txt'))
            }
            for (const [relPath, content] of entries.entries()) {
                const dest = path.join(extractDir, relPath)
                fs.mkdirSync(path.dirname(dest), { recursive: true })
                fs.writeFileSync(dest, content)
            }

            const checkScript = path.join(repoRoot, 'build', 'checkBundle.cjs')
            const proc = spawnSync(process.execPath, [checkScript, '--entry', path.join(extractDir, 'out', 'index.js')], {
                cwd: extractDir,
                encoding: 'utf8'
            })
            assert.strictEqual(proc.status, 0, `Standalone archive check failed:\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`)
            assert.match(proc.stdout, /Bundle OK, protocol v56/)
        } finally {
            fs.rmSync(outDir, { recursive: true, force: true })
            fs.rmSync(extractDir, { recursive: true, force: true })
        }
    })
})
