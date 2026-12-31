// Build a self-contained, deterministic, cross-platform MATLAB Language Server release archive (.tar.gz).
'use strict'
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const REPO_ROOT = path.resolve(__dirname, '..')
const BLOCK_SIZE = 512

function compareCodeUnits (a, b) {
    return a < b ? -1 : a > b ? 1 : 0
}

function readProtocolVersion (repoRoot) {
    const fixturePath = path.join(repoRoot, 'tests', 'fixtures', 'matlab-navigation.json')
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
    const version = fixture.protocolVersion
    if (!Number.isInteger(version) || version <= 0) {
        throw new Error(`Invalid protocolVersion in ${fixturePath}: ${String(version)}`)
    }
    const protocolTsPath = path.join(repoRoot, 'src', 'lifecycle', 'MatlabAnalysisProtocol.ts')
    if (fs.existsSync(protocolTsPath)) {
        const tsSource = fs.readFileSync(protocolTsPath, 'utf8')
        const match = /MATLAB_ANALYSIS_PROTOCOL_VERSION\s*=\s*(\d+)/.exec(tsSource)
        if (match == null || Number(match[1]) !== version) {
            throw new Error(
                `Protocol version mismatch between ${fixturePath} (${version}) and ${protocolTsPath} (${match?.[1] ?? 'missing'}).`
            )
        }
    }
    return version
}

function readNodeMinMajor (pkg) {
    const engine = pkg?.engines?.node
    if (typeof engine !== 'string') {
        throw new Error('package.json is missing engines.node')
    }
    const match = /(\d+)/.exec(engine)
    if (match == null) {
        throw new Error(`Cannot parse minimum Node.js major version from engines.node=${JSON.stringify(engine)}`)
    }
    return Number(match[1])
}

function readGitRevision (repoRoot) {
    try {
        const rev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
        return rev || null
    } catch {
        return null
    }
}

function readWebpackExternals (repoRoot) {
    const webpackConfigPath = path.join(repoRoot, 'webpack.config.js')
    const webpackConfig = require(webpackConfigPath)
    const externals = webpackConfig?.externals
    if (externals == null) {
        return []
    }
    if (!Array.isArray(externals) || !externals.every(item => typeof item === 'string' && item.trim() !== '')) {
        throw new Error(`Unsupported webpack externals format in ${webpackConfigPath}; expected string[]`)
    }
    return [...externals].sort(compareCodeUnits)
}

function resolvePackageDir (nodeModulesRoots, packageName) {
    for (const [index, root] of nodeModulesRoots.entries()) {
        const candidate = path.join(root, ...packageName.split('/'))
        if (fs.existsSync(path.join(candidate, 'package.json'))) {
            // A hoisted package cannot load dependencies private to the package that required it.
            return { pkgDir: candidate, ancestorRoots: nodeModulesRoots.slice(index) }
        }
    }
    throw new Error(`Required runtime external package "${packageName}" was not found under node_modules.`)
}

/**
 * Computes the transitive production `dependencies` closure (excluding optionalDependencies such as
 * platform-specific `fsevents` and devDependencies) for the given webpack externals.
 */
function collectRuntimeClosure (repoRoot, externals) {
    const topNodeModules = path.join(repoRoot, 'node_modules')
    const realTopNodeModules = fs.existsSync(topNodeModules) ? fs.realpathSync(topNodeModules) : topNodeModules
    const visitedDirs = new Map() // archivePrefix -> absDir
    const packageNames = new Set()

    function visit (packageName, searchRoots) {
        const { pkgDir, ancestorRoots } = resolvePackageDir(searchRoots, packageName)
        const relFromTop = path.relative(topNodeModules, pkgDir).split(path.sep).join('/')
        if (relFromTop === '..' || relFromTop.startsWith('../') || path.isAbsolute(relFromTop)) {
            throw new Error(`Resolved package "${packageName}" outside node_modules: ${pkgDir}`)
        }
        if (fs.lstatSync(pkgDir).isSymbolicLink()) {
            throw new Error(`Refusing to bundle symbolic link package "${packageName}": ${pkgDir}`)
        }
        const realPkgDir = fs.realpathSync(pkgDir)
        const realRel = path.relative(realTopNodeModules, realPkgDir).split(path.sep).join('/')
        if (realRel === '..' || realRel.startsWith('../') || path.isAbsolute(realRel)) {
            throw new Error(`Resolved package "${packageName}" escapes node_modules via symlink: ${pkgDir} -> ${realPkgDir}`)
        }
        const archivePrefix = `node_modules/${relFromTop}`
        packageNames.add(packageName)
        if (visitedDirs.has(archivePrefix)) {
            return
        }
        visitedDirs.set(archivePrefix, pkgDir)

        const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
        const deps = Object.keys(pkgJson.dependencies ?? {}).sort(compareCodeUnits)
        const nestedNodeModules = path.join(pkgDir, 'node_modules')
        const nextRoots = fs.existsSync(nestedNodeModules) ? [nestedNodeModules, ...ancestorRoots] : ancestorRoots
        for (const dep of deps) {
            visit(dep, nextRoots)
        }
    }

    for (const ext of externals) {
        visit(ext, [topNodeModules])
    }

    return {
        packageDirs: [...visitedDirs.entries()].sort((a, b) => compareCodeUnits(a[0], b[0])),
        bundledPackages: [...packageNames].sort(compareCodeUnits)
    }
}

// Webpack inlines Faye, so the runtime package copy does not include its notices.
function matlabClientNotices (repoRoot) {
    const notices = ['This release modifies Faye, faye-websocket and tunnel-agent for MATLAB transport and shutdown.']
    for (const [name, dir] of collectRuntimeClosure(repoRoot, ['faye']).packageDirs) {
        // csprng and sequin publish the MIT notice in their README.
        const license = fs.readdirSync(dir).find(file => /^LICENSE(\.md|\.txt)?$/i.test(file))
        const text = fs.readFileSync(path.join(dir, license ?? 'README.md'), 'utf8')
        notices.push(name, license ? text : text.split('## License').at(-1))
    }
    return Buffer.from(notices.join('\n\n'), 'utf8')
}

function collectRegularFiles (rootDir, archivePrefix, options = {}) {
    const skipDirNames = new Set(options.skipDirNames ?? [])
    const entries = []

    function walk (currentDir, currentPrefix) {
        const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true })
            .sort((a, b) => compareCodeUnits(a.name, b.name))
        for (const entry of dirEntries) {
            const fullPath = path.join(currentDir, entry.name)
            const archivePath = `${currentPrefix}/${entry.name}`
            if (entry.isSymbolicLink()) {
                continue
            }
            if (entry.isDirectory()) {
                if (skipDirNames.has(entry.name)) {
                    continue
                }
                walk(fullPath, archivePath)
            } else if (entry.isFile()) {
                entries.push({
                    archivePath,
                    content: fs.readFileSync(fullPath),
                    mode: 0o644
                })
            }
        }
    }

    walk(rootDir, archivePrefix)
    return entries
}

function writeOctal (buf, offset, length, value) {
    const str = value.toString(8).padStart(length - 1, '0')
    if (str.length > length - 1) {
        throw new Error(`Value ${value} overflows tar octal field of length ${length}`)
    }
    buf.write(str, offset, length - 1, 'ascii')
    buf[offset + length - 1] = 0
}

function splitUstarPath (archivePath) {
    const bytes = Buffer.from(archivePath, 'utf8')
    if (bytes.length <= 100) {
        return { name: archivePath, prefix: '' }
    }
    // Split at the rightmost '/' that keeps prefix <= 155 bytes and name <= 100 bytes
    let splitIdx = archivePath.lastIndexOf('/')
    while (splitIdx > 0) {
        const prefix = archivePath.slice(0, splitIdx)
        const name = archivePath.slice(splitIdx + 1)
        if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100 && name.length > 0) {
            return { name, prefix }
        }
        splitIdx = archivePath.lastIndexOf('/', splitIdx - 1)
    }
    return null
}

function buildTarHeader ({ name, prefix = '', size, mode = 0o644, typeflag = '0' }) {
    const header = Buffer.alloc(BLOCK_SIZE, 0)
    header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8')
    writeOctal(header, 100, 8, mode)
    writeOctal(header, 108, 8, 0) // uid
    writeOctal(header, 116, 8, 0) // gid
    writeOctal(header, 124, 12, size)
    writeOctal(header, 136, 12, 0) // deterministic mtime = 0
    header.fill(0x20, 148, 156) // checksum placeholder spaces
    header.write(typeflag, 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    if (prefix) {
        header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8')
    }
    let checksum = 0
    for (let i = 0; i < BLOCK_SIZE; i++) {
        checksum += header[i]
    }
    const checksumStr = checksum.toString(8).padStart(6, '0')
    header.write(checksumStr, 148, 6, 'ascii')
    header[154] = 0
    header[155] = 0x20
    return header
}

function buildPaxRecord (key, value) {
    const body = ` ${key}=${value}\n`
    let totalLen = Buffer.byteLength(body, 'utf8') + 1
    while (true) {
        const candidate = `${totalLen}${body}`
        const candidateBytes = Buffer.byteLength(candidate, 'utf8')
        if (candidateBytes === totalLen) {
            return Buffer.from(candidate, 'utf8')
        }
        totalLen = candidateBytes
    }
}

function padToBlock (buf) {
    const rem = buf.length % BLOCK_SIZE
    if (rem === 0) {
        return buf
    }
    return Buffer.concat([buf, Buffer.alloc(BLOCK_SIZE - rem, 0)])
}

/**
 * Produces a deterministic POSIX USTAR/PAX `.tar.gz` buffer from `{ archivePath, content, mode }[]`.
 */
function createDeterministicTarGz (entries) {
    const normalizedEntries = entries.map(entry => {
        const cleanPath = String(entry.archivePath ?? '').replace(/\\/g, '/')
        const segments = cleanPath.split('/')
        if (
            !cleanPath ||
            cleanPath.startsWith('/') ||
            cleanPath.endsWith('/') ||
            cleanPath.includes(':') ||
            cleanPath.includes('\0') ||
            cleanPath.includes('\r') ||
            cleanPath.includes('\n') ||
            segments.some(seg => seg === '' || seg === '.' || seg === '..')
        ) {
            throw new Error(`Unsafe archive path: ${entry.archivePath}`)
        }
        return { ...entry, cleanPath }
    })
    const sorted = normalizedEntries.sort((a, b) => compareCodeUnits(a.cleanPath, b.cleanPath))
    const seen = new Set()
    const seenFolded = new Set()
    const chunks = []

    for (const entry of sorted) {
        const cleanPath = entry.cleanPath
        if (seen.has(cleanPath)) {
            throw new Error(`Duplicate archive entry: ${cleanPath}`)
        }
        const folded = cleanPath.toLowerCase()
        if (seenFolded.has(folded)) {
            throw new Error(`Case-colliding archive entry: ${cleanPath}`)
        }
        seen.add(cleanPath)
        seenFolded.add(folded)

        const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8')
        const ustar = splitUstarPath(cleanPath)
        if (ustar == null) {
            const pathHash = crypto.createHash('sha256').update(cleanPath).digest('hex').slice(0, 32)
            const paxPayload = buildPaxRecord('path', cleanPath)
            chunks.push(buildTarHeader({ name: `PaxHeaders.0/${pathHash}`, size: paxPayload.length, mode: 0o644, typeflag: 'x' }))
            chunks.push(padToBlock(paxPayload))
            chunks.push(buildTarHeader({ name: `PaxData/${pathHash}`, size: content.length, mode: entry.mode ?? 0o644, typeflag: '0' }))
        } else {
            chunks.push(buildTarHeader({
                name: ustar.name,
                prefix: ustar.prefix,
                size: content.length,
                mode: entry.mode ?? 0o644,
                typeflag: '0'
            }))
        }
        if (content.length > 0) {
            chunks.push(padToBlock(content))
        }
    }

    // Two 512-byte zero blocks mark end-of-archive
    chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0))
    const tarBuf = Buffer.concat(chunks)
    const gzBuf = zlib.gzipSync(tarBuf, { level: 9 })
    // Zero gzip mtime (bytes 4..7) and normalize OS byte (byte 9 = 3 / Unix) for cross-OS reproducibility
    gzBuf[4] = 0
    gzBuf[5] = 0
    gzBuf[6] = 0
    gzBuf[7] = 0
    gzBuf[9] = 3
    return gzBuf
}

function writeFileAtomic (filePath, content) {
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
        fs.writeFileSync(tmpPath, content)
        fs.renameSync(tmpPath, filePath)
    } catch (err) {
        try {
            fs.unlinkSync(tmpPath)
        } catch {
            // Best-effort cleanup of failed atomic staging file
        }
        throw err
    }
}

function buildReleaseArchive (options = {}) {
    const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT)
    const outputDir = path.resolve(options.outputDir ?? path.join(repoRoot, 'dist'))
    const entryScriptSource = path.resolve(options.entryScriptPath ?? path.join(repoRoot, 'out', 'index.js'))
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    const protocolVersion = readProtocolVersion(repoRoot)
    const baseName = options.archiveBaseName ?? `${pkg.name}-v${protocolVersion}-${pkg.version}`
    if (
        typeof baseName !== 'string' ||
        baseName.trim() === '' ||
        baseName === '.' ||
        baseName === '..' ||
        baseName.includes('/') ||
        baseName.includes('\\') ||
        path.basename(baseName) !== baseName
    ) {
        throw new Error(`Invalid archive base name: ${JSON.stringify(baseName)}`)
    }
    const archiveFilename = `${baseName}.tar.gz`

    const nodeMinMajor = readNodeMinMajor(pkg)
    const revision = options.revision !== undefined ? options.revision : readGitRevision(repoRoot)
    const externals = readWebpackExternals(repoRoot)

    if (!fs.existsSync(entryScriptSource) || !fs.statSync(entryScriptSource).isFile()) {
        throw new Error(`Missing built entry script ${entryScriptSource}. Run \`npm run package\` first.`)
    }
    const matlabDir = path.join(repoRoot, 'matlab')
    if (!fs.existsSync(path.join(matlabDir, 'initmatlabls.m'))) {
        throw new Error(`Missing MATLAB helper directory at ${matlabDir}`)
    }
    const licensePath = path.join(repoRoot, 'LICENSE')
    if (!fs.existsSync(licensePath)) {
        throw new Error(`Missing LICENSE file at ${licensePath}`)
    }

    const { packageDirs, bundledPackages } = collectRuntimeClosure(repoRoot, externals)
    const runtimePackageJson = {
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        license: pkg.license,
        main: './out/index.js',
        engines: pkg.engines
    }
    const embeddedManifest = {
        name: pkg.name,
        version: pkg.version,
        protocolVersion,
        nodeMinMajor,
        entryScript: 'out/index.js',
        revision,
        externals,
        bundledPackages
    }

    const entries = [
        { archivePath: 'LICENSE', content: fs.readFileSync(licensePath), mode: 0o644 },
        { archivePath: 'MATLAB-CLIENT-NOTICES.txt', content: matlabClientNotices(repoRoot), mode: 0o644 },
        { archivePath: 'package.json', content: Buffer.from(JSON.stringify(runtimePackageJson, null, 2) + '\n', 'utf8'), mode: 0o644 },
        { archivePath: 'release-manifest.json', content: Buffer.from(JSON.stringify(embeddedManifest, null, 2) + '\n', 'utf8'), mode: 0o644 },
        { archivePath: 'out/index.js', content: fs.readFileSync(entryScriptSource), mode: 0o644 },
        ...collectRegularFiles(matlabDir, 'matlab')
    ]

    const webpackNotices = entryScriptSource + '.LICENSE.txt'
    if (fs.existsSync(webpackNotices)) {
        entries.push({ archivePath: 'out/index.js.LICENSE.txt', content: fs.readFileSync(webpackNotices), mode: 0o644 })
    }

    for (const [archivePrefix, absDir] of packageDirs) {
        entries.push(...collectRegularFiles(absDir, archivePrefix, { skipDirNames: ['node_modules', '.bin'] }))
    }

    const gzBuf = createDeterministicTarGz(entries)
    const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex')
    fs.mkdirSync(outputDir, { recursive: true })
    const archivePath = path.join(outputDir, archiveFilename)
    const sha256Path = path.join(outputDir, `${archiveFilename}.sha256`)
    const manifestPath = path.join(outputDir, `${baseName}.manifest.json`)

    const externalManifest = {
        ...embeddedManifest,
        archive: archiveFilename,
        sha256,
        sizeBytes: gzBuf.length,
        fileCount: entries.length
    }

    writeFileAtomic(archivePath, gzBuf)
    writeFileAtomic(sha256Path, `${sha256}  ${archiveFilename}\n`)
    writeFileAtomic(manifestPath, JSON.stringify(externalManifest, null, 2) + '\n')

    return {
        archivePath,
        sha256Path,
        manifestPath,
        archiveFilename,
        sha256,
        sizeBytes: gzBuf.length,
        fileCount: entries.length,
        protocolVersion,
        version: pkg.version,
        revision,
        nodeMinMajor,
        externals,
        bundledPackages
    }
}

function parseCliArgs (argv) {
    const parsed = {}
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--output-dir') {
            if (i + 1 >= argv.length) throw new Error('--output-dir requires a value')
            parsed.outputDir = argv[++i]
        } else if (arg === '--name') {
            if (i + 1 >= argv.length) throw new Error('--name requires a value')
            parsed.archiveBaseName = argv[++i]
        } else if (arg === '--entry') {
            if (i + 1 >= argv.length) throw new Error('--entry requires a value')
            parsed.entryScriptPath = argv[++i]
        } else {
            throw new Error(`Unknown option: ${arg}`)
        }
    }
    return parsed
}

if (require.main === module) {
    try {
        const opts = parseCliArgs(process.argv.slice(2))
        const result = buildReleaseArchive(opts)
        console.log(JSON.stringify(result, null, 2))
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
    }
}

module.exports = {
    buildReleaseArchive,
    collectRuntimeClosure,
    createDeterministicTarGz
}
