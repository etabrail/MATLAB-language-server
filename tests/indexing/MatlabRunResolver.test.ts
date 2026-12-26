// Copyright 2026 The MathWorks, Inc.

import * as assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { ErrorCodes, ResponseError } from 'vscode-languageserver'
import FileInfoIndex, { FileIndexEntry } from '../../src/indexing/FileInfoIndex'
import { analyzeFileDynamicDispatch } from '../../src/indexing/DynamicDispatchAnalyzer'
import { EMPTY_SCOPE_IMPORT_TABLE, SourceIndex } from '../../src/indexing/MatlabSourceRecovery'
import MatlabRunResolver, { RunCall } from '../../src/indexing/MatlabRunResolver'
import { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import {
    canonicalFileKey,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../src/utils/CanonicalUriUtils'
import {
    buildNavigationCodeInfo,
    commitNavigationFixtureSource,
    makeRawIdentifier
} from '../helpers/navigationAnalysisTestSupport'

function extractSingleRunCall (callerPath: string, callText: string): { callerUri: string, runCall: RunCall, hasCdInScope: boolean } {
    const fileInfoIndex = new FileInfoIndex()
    const text = `${callText}\n`
    const rawInfo = buildNavigationCodeInfo(text)
    const runIdent = makeRawIdentifier(0, 0, 'run')
    const hasRunRef = rawInfo.globalScope.functionOrUnboundReferences.some(
        r => r.name === 'run' && r.range[0] === 0 && r.range[1] === 0
    )
    const codeInfo = {
        ...rawInfo,
        globalScope: {
            ...rawInfo.globalScope,
            functionOrUnboundReferences: hasRunRef
                ? rawInfo.globalScope.functionOrUnboundReferences
                : [...rawInfo.globalScope.functionOrUnboundReferences, runIdent]
        }
    }
    const seeded = commitNavigationFixtureSource(fileInfoIndex, {
        uri: callerPath,
        rawSource: text,
        codeInfo,
        lifecycleState: 'closed'
    })
    const entry = fileInfoIndex.getEntry(seeded.canonicalUri)!
    const parsedCodeInfo = entry.codeInfo!
    const sourceIndex = new SourceIndex(seeded.normalizedSourceText)
    const ownedScopes = [{
        scope: parsedCodeInfo.globalScopeInfo,
        scopeKey: 'global',
        importTable: EMPTY_SCOPE_IMPORT_TABLE,
        parentFunctionScopes: []
    }]
    const analysis = analyzeFileDynamicDispatch(
        parsedCodeInfo,
        sourceIndex,
        tryGetNormalizedFsPath(seeded.canonicalUri) ?? callerPath,
        ownedScopes
    )
    assert.strictEqual(analysis.runCalls.length, 1, `Expected 1 runCall for ${callText}, got ${analysis.runCalls.length}`)
    return {
        callerUri: seeded.canonicalUri,
        runCall: analysis.runCalls[0],
        hasCdInScope: analysis.scopesWithCd.has(analysis.runCalls[0].scopeKey)
    }
}

describe('MatlabRunResolver', () => {
    const workspaceRoot = process.platform === 'win32' ? 'C:/fixture' : '/fixture'
    const externalRoot = process.platform === 'win32' ? 'C:/external' : '/external'
    const setupPath = `${workspaceRoot}/setup.m`
    const callerPath = `${workspaceRoot}/caller.m`

    for (const [label, script, call] of [
        ['first column', 'x = 1;\n', `run('${workspaceRoot}/setup.m')`],
        ['one space', ' x = 1;\n', `run('${workspaceRoot}/setup.m')`],
        ['comment', '% setup\nx = 1;\n', `run('${workspaceRoot}/setup.m')`],
        ['bare name', ' x = 1;\n', 'run setup'],
        ['relative name', ' x = 1;\n', "run('setup.m')"],
        ['missing file', '', `run('${workspaceRoot}/missing.m')`]
    ] as const) {
        it(`resolves baseline row: ${label}`, async () => {
            const fileInfoIndex = new FileInfoIndex()
            let setupUri = ''
            let setupEntry: Readonly<FileIndexEntry> | undefined
            if (script.length > 0) {
                const seeded = commitNavigationFixtureSource(fileInfoIndex, {
                    uri: setupPath,
                    rawSource: script,
                    codeInfo: buildNavigationCodeInfo(script),
                    lifecycleState: 'closed'
                })
                setupUri = seeded.canonicalUri
                setupEntry = fileInfoIndex.getEntry(seeded.canonicalUri)
            }

            const pathMap = new Map<string, PathResolutionResult>()
            if (script.length > 0) {
                const canonicalUri = toCanonicalFileUri(setupPath)
                pathMap.set('setup', {
                    status: 'resolved',
                    uri: canonicalUri,
                    canonicalKey: canonicalFileKey(canonicalUri),
                    fsPath: tryGetNormalizedFsPath(canonicalUri) ?? setupPath
                })
            }

            const resolver = new MatlabRunResolver({
                pathResolver: {
                    resolvePath: async (expr: string): Promise<PathResolutionResult> =>
                        pathMap.get(expr) ?? { status: 'not_found' }
                },
                lookupEntry: (_uri: string, canonicalKey: string) =>
                    setupEntry != null && canonicalKey === setupEntry.canonicalKey ? setupEntry : undefined,
                isUriInWorkspace: (uri: string) => isPathWithinFolder(uri, workspaceRoot),
                allowExternal: true
            })

            const { callerUri, runCall, hasCdInScope } = extractSingleRunCall(callerPath, call)
            const result = await resolver.resolve(runCall, {
                callerUri,
                synchronizedWorkingDirectory: workspaceRoot,
                isNestedScript: false,
                hasCdInScope
            })

            if (script.length > 0) {
                assert.strictEqual(result.status, 'local')
                assert.strictEqual(result.uri, setupUri)
                assert.strictEqual(result.canonicalKey, canonicalFileKey(setupUri))
            } else {
                assert.strictEqual(result.status, 'unresolved')
                assert.ok(result.reason.length > 0)
            }
        })
    }

    it('resolves relative subfolder against synchronized working directory and refuses when CWD is unknown', async () => {
        const subSetupPath = `${workspaceRoot}/sub/setup.m`
        const fileInfoIndex = new FileInfoIndex()
        const seeded = commitNavigationFixtureSource(fileInfoIndex, {
            uri: subSetupPath,
            rawSource: 'y = 2;\n',
            codeInfo: buildNavigationCodeInfo('y = 2;\n'),
            lifecycleState: 'closed'
        })
        const subEntry = fileInfoIndex.getEntry(seeded.canonicalUri)!

        const resolver = new MatlabRunResolver({
            pathResolver: {
                resolvePath: async () => ({ status: 'not_found' })
            },
            lookupEntry: (_uri, key) => key === subEntry.canonicalKey ? subEntry : undefined,
            isUriInWorkspace: (uri) => isPathWithinFolder(uri, workspaceRoot),
            allowExternal: true
        })

        const { callerUri, runCall } = extractSingleRunCall(callerPath, "run('sub/setup.m')")
        const withCwd = await resolver.resolve(runCall, {
            callerUri,
            synchronizedWorkingDirectory: workspaceRoot,
            isNestedScript: false,
            hasCdInScope: false
        })
        assert.strictEqual(withCwd.status, 'local')
        assert.strictEqual(withCwd.uri, seeded.canonicalUri)

        const withoutCwd = await resolver.resolve(runCall, {
            callerUri,
            synchronizedWorkingDirectory: null,
            isNestedScript: false,
            hasCdInScope: false
        })
        assert.strictEqual(withoutCwd.status, 'unresolved')
    })

    it('marks relative run calls unresolved when the enclosing scope contains cd', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const seeded = commitNavigationFixtureSource(fileInfoIndex, {
            uri: setupPath,
            rawSource: 'x = 1;\n',
            codeInfo: buildNavigationCodeInfo('x = 1;\n'),
            lifecycleState: 'closed'
        })
        const setupEntry = fileInfoIndex.getEntry(seeded.canonicalUri)!
        const canonicalUri = seeded.canonicalUri

        const resolver = new MatlabRunResolver({
            pathResolver: {
                resolvePath: async (expr) => expr === 'setup'
                    ? {
                        status: 'resolved',
                        uri: canonicalUri,
                        canonicalKey: canonicalFileKey(canonicalUri),
                        fsPath: tryGetNormalizedFsPath(canonicalUri) ?? setupPath
                    }
                    : { status: 'not_found' }
            },
            lookupEntry: (_uri, key) => key === setupEntry.canonicalKey ? setupEntry : undefined,
            isUriInWorkspace: (uri) => isPathWithinFolder(uri, workspaceRoot),
            allowExternal: true
        })

        const bare = extractSingleRunCall(callerPath, 'run setup')
        const bareRes = await resolver.resolve(bare.runCall, {
            callerUri: bare.callerUri,
            synchronizedWorkingDirectory: workspaceRoot,
            isNestedScript: false,
            hasCdInScope: true
        })
        assert.strictEqual(bareRes.status, 'unresolved')
        assert.match(bareRes.reason, /cd/i)

        const abs = extractSingleRunCall(callerPath, `run('${workspaceRoot}/setup.m')`)
        const absRes = await resolver.resolve(abs.runCall, {
            callerUri: abs.callerUri,
            synchronizedWorkingDirectory: workspaceRoot,
            isNestedScript: false,
            hasCdInScope: true
        })
        assert.strictEqual(absRes.status, 'local')
        assert.strictEqual(absRes.uri, canonicalUri)
    })

    it('rejects function files, directories, and entries without committed source evidence', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-run-resolver-'))
        try {
            const subDir = path.join(tmpDir, 'dirTarget')
            await fs.mkdir(subDir)
            const fnPath = path.join(tmpDir, 'fnTarget.m')
            const noShaPath = path.join(tmpDir, 'noSha.m')

            const fileInfoIndex = new FileInfoIndex()
            const fnSeed = commitNavigationFixtureSource(fileInfoIndex, {
                uri: fnPath,
                rawSource: 'function fnTarget()\nend\n',
                codeInfo: buildNavigationCodeInfo('function fnTarget()\nend\n'),
                lifecycleState: 'closed'
            })
            const fnEntry = fileInfoIndex.getEntry(fnSeed.canonicalUri)!
            const tok = fileInfoIndex.invalidateForDiskMutation(toCanonicalFileUri(noShaPath))
            assert.ok(tok != null)
            fileInfoIndex.commitCodeInfo(
                toCanonicalFileUri(noShaPath),
                buildNavigationCodeInfo('x = 1;\n'),
                tok,
                'x = 1;\n'
            )
            const noShaEntry = fileInfoIndex.getEntry(toCanonicalFileUri(noShaPath))!
            assert.ok(noShaEntry != null)

            const resolver = new MatlabRunResolver({
                pathResolver: {
                    resolvePath: async (expr) => {
                        if (expr === 'dirTarget') {
                            const u = toCanonicalFileUri(subDir)
                            return { status: 'resolved', uri: u, canonicalKey: canonicalFileKey(u), fsPath: subDir }
                        }
                        if (expr === 'fnTarget') {
                            return {
                                status: 'resolved',
                                uri: fnSeed.canonicalUri,
                                canonicalKey: fnEntry.canonicalKey,
                                fsPath: fnPath
                            }
                        }
                        return { status: 'not_found' }
                    }
                },
                lookupEntry: (_uri, key) => {
                    if (key === fnEntry.canonicalKey) return fnEntry
                    if (key === noShaEntry.canonicalKey) return noShaEntry
                    return undefined
                },
                isUriInWorkspace: (uri) => isPathWithinFolder(uri, tmpDir),
                allowExternal: true
            })

            const dirCall = extractSingleRunCall(path.join(tmpDir, 'caller.m'), "run('dirTarget')")
            const dirRes = await resolver.resolve(dirCall.runCall, {
                callerUri: dirCall.callerUri,
                synchronizedWorkingDirectory: tmpDir,
                isNestedScript: false,
                hasCdInScope: false
            })
            assert.strictEqual(dirRes.status, 'unresolved')

            const fnCall = extractSingleRunCall(path.join(tmpDir, 'caller.m'), "run('fnTarget')")
            const fnRes = await resolver.resolve(fnCall.runCall, {
                callerUri: fnCall.callerUri,
                synchronizedWorkingDirectory: tmpDir,
                isNestedScript: false,
                hasCdInScope: false
            })
            assert.strictEqual(fnRes.status, 'unresolved')

            const noShaCall = extractSingleRunCall(
                path.join(tmpDir, 'caller.m'),
                `run('${noShaPath.replace(/\\/g, '/')}')`
            )
            const noShaRes = await resolver.resolve(noShaCall.runCall, {
                callerUri: noShaCall.callerUri,
                synchronizedWorkingDirectory: tmpDir,
                isNestedScript: false,
                hasCdInScope: false
            })
            assert.strictEqual(noShaRes.status, 'unresolved')
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('enforces nested-script folder precedence and unindexed file shadowing', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-run-nested-'))
        try {
            const nestedDir = path.join(tmpDir, 'nested')
            await fs.mkdir(nestedDir)
            const indexedNested = path.join(nestedDir, 'helper.m')
            const unindexedShadow = path.join(nestedDir, 'shadow.m')
            await fs.writeFile(unindexedShadow, 'z = 1;\n', 'utf8')

            const fileInfoIndex = new FileInfoIndex()
            const helperSeed = commitNavigationFixtureSource(fileInfoIndex, {
                uri: indexedNested,
                rawSource: 'a = 1;\n',
                codeInfo: buildNavigationCodeInfo('a = 1;\n'),
                lifecycleState: 'closed'
            })
            const helperEntry = fileInfoIndex.getEntry(helperSeed.canonicalUri)!

            let pathResolverCalled = false
            const resolver = new MatlabRunResolver({
                pathResolver: {
                    resolvePath: async () => {
                        pathResolverCalled = true
                        return { status: 'not_found' }
                    }
                },
                lookupEntry: (_uri, key) => key === helperEntry.canonicalKey ? helperEntry : undefined,
                isUriInWorkspace: (uri) => isPathWithinFolder(uri, tmpDir),
                allowExternal: false
            })

            const hit = extractSingleRunCall(path.join(nestedDir, 'outer.m'), 'run helper')
            const hitRes = await resolver.resolve(hit.runCall, {
                callerUri: hit.callerUri,
                synchronizedWorkingDirectory: nestedDir,
                isNestedScript: true,
                hasCdInScope: false
            })
            assert.strictEqual(hitRes.status, 'local')
            assert.strictEqual(hitRes.uri, helperSeed.canonicalUri)
            assert.strictEqual(pathResolverCalled, false)

            const shadowed = extractSingleRunCall(path.join(nestedDir, 'outer.m'), 'run shadow')
            const shadowRes = await resolver.resolve(shadowed.runCall, {
                callerUri: shadowed.callerUri,
                synchronizedWorkingDirectory: nestedDir,
                isNestedScript: true,
                hasCdInScope: false
            })
            assert.strictEqual(shadowRes.status, 'unresolved')
            assert.match(shadowRes.reason, /unindexed file/i)
            assert.strictEqual(pathResolverCalled, false)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('preserves PathResolver errors and proves external scripts without classifying relative strings as external', async () => {
        const extPath = `${externalRoot}/toolbox/extScript.m`
        const extUri = toCanonicalFileUri(extPath)
        const resolver = new MatlabRunResolver({
            pathResolver: {
                resolvePath: async (expr) => {
                    if (expr === 'broken') {
                        return { status: 'error', message: 'MVM crashed' }
                    }
                    if (expr === 'extScript') {
                        return {
                            status: 'resolved',
                            uri: extUri,
                            canonicalKey: canonicalFileKey(extUri),
                            fsPath: tryGetNormalizedFsPath(extUri) ?? extPath
                        }
                    }
                    return { status: 'not_found' }
                }
            },
            lookupEntry: () => undefined,
            isUriInWorkspace: (uri) => isPathWithinFolder(uri, workspaceRoot),
            allowExternal: true
        })

        const broken = extractSingleRunCall(callerPath, 'run broken')
        await assert.rejects(
            () => resolver.resolve(broken.runCall, {
                callerUri: broken.callerUri,
                synchronizedWorkingDirectory: workspaceRoot,
                isNestedScript: false,
                hasCdInScope: false
            }),
            (err: unknown) => err instanceof ResponseError && err.code === ErrorCodes.InternalError && /MVM crashed/.test(err.message)
        )

        const ext = extractSingleRunCall(callerPath, 'run extScript')
        const extRes = await resolver.resolve(ext.runCall, {
            callerUri: ext.callerUri,
            synchronizedWorkingDirectory: workspaceRoot,
            isNestedScript: false,
            hasCdInScope: false
        })
        assert.strictEqual(extRes.status, 'external')
        assert.strictEqual(extRes.externalTarget.uri, extUri)
        assert.strictEqual(extRes.externalTarget.kind, 'script')

        const unknownBare = extractSingleRunCall(callerPath, 'run unknownScript')
        const unknownRes = await resolver.resolve(unknownBare.runCall, {
            callerUri: unknownBare.callerUri,
            synchronizedWorkingDirectory: workspaceRoot,
            isNestedScript: false,
            hasCdInScope: false
        })
        assert.strictEqual(unknownRes.status, 'unresolved')
    })

    describe('V9 resolution', () => {
        it('emits file-origin script target without fsPath for an external script', async () => {
            const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-run-v9-'))
            try {
                const workspaceRoot = path.join(tmpDir, 'v9_ws')
                const externalDir = path.join(tmpDir, 'v9_ext')
                await fs.mkdir(workspaceRoot, { recursive: true })
                await fs.mkdir(externalDir, { recursive: true })

                const callerPath = path.join(workspaceRoot, 'caller.m')
                const extPath = path.join(externalDir, 'extScript.m')
                await fs.writeFile(extPath, 'x = 1;\n')
                const extUri = toCanonicalFileUri(extPath)

                const resolver = new MatlabRunResolver({
                    pathResolver: {
                        resolvePath: async (expr: string) => {
                            if (expr === 'extScript') {
                                return {
                                    status: 'resolved',
                                    uri: extUri,
                                    canonicalKey: canonicalFileKey(extUri),
                                    fsPath: tryGetNormalizedFsPath(extUri) ?? extPath
                                }
                            }
                            return { status: 'not_found' }
                        }
                    },
                    lookupEntry: () => undefined,
                    isUriInWorkspace: (uri) => isPathWithinFolder(uri, workspaceRoot),
                    allowExternal: true
                })

                const extBare = extractSingleRunCall(callerPath, 'run extScript')
                const extBareRes = await resolver.resolve(extBare.runCall, {
                    callerUri: extBare.callerUri,
                    synchronizedWorkingDirectory: workspaceRoot,
                    isNestedScript: false,
                    hasCdInScope: false
                })
                assert.strictEqual(extBareRes.status, 'external')
                assert.deepStrictEqual(JSON.parse(JSON.stringify(extBareRes.externalTarget)), {
                    origin: 'file',
                    qualifiedName: 'extScript',
                    kind: 'script',
                    uri: extUri
                })

                const extAbs = extractSingleRunCall(callerPath, `run('${extPath.replace(/\\/g, '/')}')`)
                const extAbsRes = await resolver.resolve(extAbs.runCall, {
                    callerUri: extAbs.callerUri,
                    synchronizedWorkingDirectory: workspaceRoot,
                    isNestedScript: false,
                    hasCdInScope: false
                })
                assert.strictEqual(extAbsRes.status, 'external')
                assert.deepStrictEqual(JSON.parse(JSON.stringify(extAbsRes.externalTarget)), {
                    origin: 'file',
                    qualifiedName: 'extScript',
                    kind: 'script',
                    uri: extUri
                })
            } finally {
                await fs.rm(tmpDir, { recursive: true, force: true })
            }
        })

        it('continues past a sibling directory to resolve <path>.m', async () => {
            const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-run-dir-sibling-'))
            try {
                const wsDir = path.join(tmpDir, 'ws')
                const siblingDir = path.join(wsDir, 'setup')
                const scriptPath = path.join(wsDir, 'setup.m')
                const callerPathLocal = path.join(wsDir, 'caller.m')
                await fs.mkdir(siblingDir, { recursive: true })
                await fs.writeFile(scriptPath, 'a = 1;\n')

                const fileInfoIndex = new FileInfoIndex()
                const seeded = commitNavigationFixtureSource(fileInfoIndex, {
                    uri: scriptPath,
                    rawSource: 'a = 1;\n',
                    codeInfo: buildNavigationCodeInfo('a = 1;\n'),
                    lifecycleState: 'closed'
                })
                const scriptEntry = fileInfoIndex.getEntry(seeded.canonicalUri)!

                const resolver = new MatlabRunResolver({
                    pathResolver: { resolvePath: async () => ({ status: 'not_found' }) },
                    lookupEntry: (_uri, key) => key === scriptEntry.canonicalKey ? scriptEntry : undefined,
                    isUriInWorkspace: (uri) => isPathWithinFolder(uri, wsDir),
                    allowExternal: true
                })

                const noExtTarget = path.join(wsDir, 'setup').replace(/\\/g, '/')
                const { callerUri, runCall } = extractSingleRunCall(callerPathLocal, `run('${noExtTarget}')`)
                const res = await resolver.resolve(runCall, {
                    callerUri,
                    synchronizedWorkingDirectory: wsDir,
                    isNestedScript: false,
                    hasCdInScope: false
                })
                assert.strictEqual(res.status, 'local')
                assert.strictEqual(res.uri, seeded.canonicalUri)
            } finally {
                await fs.rm(tmpDir, { recursive: true, force: true })
            }
        })
    })
})
