// Copyright 2026 The MathWorks, Inc.

import * as assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import {
    isDirectoryPath,
    isRegularFilePath,
    PathResolverLike,
    resolveExpressionFileOnly
} from '../../src/indexing/ExpressionFileResolver'
import type { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

describe('ExpressionFileResolver', () => {
    it('distinguishes directories, regular files, and missing paths on disk', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-expr-file-resolver-'))
        try {
            const subDir = path.join(tmpDir, 'subdir')
            const regularFile = path.join(tmpDir, 'helper.m')
            const missingPath = path.join(tmpDir, 'does_not_exist.m')
            await fs.mkdir(subDir)
            await fs.writeFile(regularFile, 'function helper()\nend\n', 'utf8')

            assert.strictEqual(await isDirectoryPath(subDir), true)
            assert.strictEqual(await isDirectoryPath(regularFile), false)
            assert.strictEqual(await isDirectoryPath(missingPath), false)
            assert.strictEqual(await isDirectoryPath(''), false)

            assert.strictEqual(await isRegularFilePath(regularFile), true)
            assert.strictEqual(await isRegularFilePath(subDir), false)
            assert.strictEqual(await isRegularFilePath(missingPath), false)
            assert.strictEqual(await isRegularFilePath(''), false)

            // fs.stat follows directory symlinks/junctions (unlike lstat-based mutation guards).
            const linkedDir = path.join(tmpDir, 'linkedSubdir')
            await fs.symlink(subDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir')
            assert.strictEqual(await isDirectoryPath(linkedDir), true)
            assert.strictEqual(await isRegularFilePath(linkedDir), false)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('returns resolved regular files and forwards arguments verbatim to pathResolver', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-expr-file-resolver-'))
        try {
            const targetFile = path.join(tmpDir, 'target.m')
            await fs.writeFile(targetFile, 'disp(1)\n', 'utf8')
            const targetUri = toCanonicalFileUri(targetFile)
            const targetResult: PathResolutionResult = {
                status: 'resolved',
                fsPath: targetFile,
                uri: targetUri,
                canonicalKey: canonicalFileKey(targetUri)
            }

            const calls: Array<{ expression: string, contextUri: string, scopeKey?: string }> = []
            const resolver: PathResolverLike = {
                resolvePath: async (expression, contextUri, scopeKey) => {
                    calls.push({ expression, contextUri, scopeKey })
                    return targetResult
                }
            }

            const contextUri = toCanonicalFileUri(path.join(tmpDir, 'caller.m'))
            const resolved = await resolveExpressionFileOnly('pkg.target', contextUri, 'fn:main', resolver)

            assert.deepStrictEqual(resolved, targetResult)
            assert.deepStrictEqual(calls, [{
                expression: 'pkg.target',
                contextUri,
                scopeKey: 'fn:main'
            }])
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('classifies resolved directory paths with status directory', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-expr-file-resolver-'))
        try {
            const pkgDir = path.join(tmpDir, '+pkg')
            await fs.mkdir(pkgDir)
            const pkgUri = toCanonicalFileUri(pkgDir)
            const resolver: PathResolverLike = {
                resolvePath: async () => ({
                    status: 'resolved',
                    fsPath: pkgDir,
                    uri: pkgUri,
                    canonicalKey: canonicalFileKey(pkgUri)
                })
            }

            const res = await resolveExpressionFileOnly('pkg', toCanonicalFileUri(path.join(tmpDir, 'caller.m')), '', resolver)
            assert.deepStrictEqual(res, {
                status: 'directory',
                fsPath: pkgDir
            })
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('passes through not_found and error outcomes without calling dirCheck', async () => {
        let dirCheckCalls = 0
        const countingDirCheck = async (): Promise<boolean> => {
            dirCheckCalls += 1
            return false
        }

        const notFoundResolver: PathResolverLike = {
            resolvePath: async () => ({ status: 'not_found' })
        }
        const errorResolver: PathResolverLike = {
            resolvePath: async () => ({ status: 'error', message: 'MATLAB busy' })
        }

        assert.deepStrictEqual(
            await resolveExpressionFileOnly('missingSym', 'file:///caller.m', '', notFoundResolver, countingDirCheck),
            { status: 'not_found' }
        )
        assert.deepStrictEqual(
            await resolveExpressionFileOnly('brokenSym', 'file:///caller.m', '', errorResolver, countingDirCheck),
            { status: 'error', message: 'MATLAB busy' }
        )
        assert.strictEqual(dirCheckCalls, 0)
    })

    it('respects custom dirCheck overrides for resolved targets', async () => {
        const resolvedTarget: PathResolutionResult = {
            status: 'resolved',
            fsPath: '/virtual/pkg',
            uri: 'file:///virtual/pkg',
            canonicalKey: 'file:///virtual/pkg'
        }
        const resolver: PathResolverLike = {
            resolvePath: async () => resolvedTarget
        }

        const asDir = await resolveExpressionFileOnly('pkg', 'file:///caller.m', '', resolver, async () => true)
        assert.deepStrictEqual(asDir, { status: 'directory', fsPath: '/virtual/pkg' })

        const asFile = await resolveExpressionFileOnly('pkg', 'file:///caller.m', '', resolver, async () => false)
        assert.deepStrictEqual(asFile, resolvedTarget)
    })
})
