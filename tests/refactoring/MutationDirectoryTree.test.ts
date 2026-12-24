// Copyright 2026 The MathWorks, Inc.

import * as assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { captureDirectoryTree } from '../../src/refactoring/MutationDirectoryTree'
import {
    canonicalFileKey,
    normalizeFileSystemPath,
    toCanonicalFileUri
} from '../../src/utils/CanonicalUriUtils'

describe('MutationDirectoryTree', () => {
    it('captures nested files and empty subdirectories with depths and canonical identities', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-dir-tree-'))
        try {
            const rootDir = path.join(tmpDir, '@MyClass')
            const emptyPrivateDir = path.join(rootDir, 'private')
            const subDir = path.join(rootDir, 'sub')
            const nestedDir = path.join(subDir, 'nested')
            const emptyLeafDir = path.join(subDir, 'emptyLeaf')
            const classFile = path.join(rootDir, 'MyClass.m')
            const nestedFile = path.join(nestedDir, 'helper.m')

            await fs.mkdir(emptyPrivateDir, { recursive: true })
            await fs.mkdir(nestedDir, { recursive: true })
            await fs.mkdir(emptyLeafDir, { recursive: true })
            await fs.writeFile(classFile, 'classdef MyClass\nend\n', 'utf8')
            await fs.writeFile(nestedFile, 'function helper()\nend\n', 'utf8')

            const result = await captureDirectoryTree(rootDir)
            assert.strictEqual(result.ok, true)
            if (!result.ok) {
                return
            }

            assert.strictEqual(result.tree.rootFsPath, normalizeFileSystemPath(rootDir))
            assert.strictEqual(result.tree.rootUri, toCanonicalFileUri(rootDir))

            // Trailing path separator on dirFsPath still produces a normalized rootUri without trailing slash.
            const trailingSlashRes = await captureDirectoryTree(`${rootDir}${path.sep}`)
            assert.strictEqual(trailingSlashRes.ok, true)
            if (trailingSlashRes.ok) {
                assert.strictEqual(trailingSlashRes.tree.rootFsPath, normalizeFileSystemPath(rootDir))
                assert.strictEqual(trailingSlashRes.tree.rootUri, toCanonicalFileUri(normalizeFileSystemPath(rootDir)))
            }

            // Explicit dirUri spelling is preserved through toCanonicalFileUri.
            const explicitUri = toCanonicalFileUri(normalizeFileSystemPath(rootDir))
            const explicitRes = await captureDirectoryTree(rootDir, explicitUri)
            assert.strictEqual(explicitRes.ok, true)
            if (explicitRes.ok) {
                assert.strictEqual(explicitRes.tree.rootUri, explicitUri)
            }

            const actualFiles = [...result.tree.files].sort((a, b) => a.key.localeCompare(b.key))
            const expectedFiles = [classFile, nestedFile]
                .map(fsPath => {
                    const normalized = normalizeFileSystemPath(fsPath)
                    const uri = toCanonicalFileUri(normalized)
                    return { fsPath: normalized, uri, key: canonicalFileKey(uri) }
                })
                .sort((a, b) => a.key.localeCompare(b.key))
            assert.deepStrictEqual(actualFiles, expectedFiles)

            const actualDirs = [...result.tree.directories].sort((a, b) => a.key.localeCompare(b.key))
            const expectedDirs = [
                { fsPath: emptyPrivateDir, depth: 1 },
                { fsPath: subDir, depth: 1 },
                { fsPath: nestedDir, depth: 2 },
                { fsPath: emptyLeafDir, depth: 2 }
            ]
                .map(({ fsPath, depth }) => {
                    const normalized = normalizeFileSystemPath(fsPath)
                    const uri = toCanonicalFileUri(normalized)
                    return { fsPath: normalized, uri, key: canonicalFileKey(uri), depth }
                })
                .sort((a, b) => a.key.localeCompare(b.key))
            assert.deepStrictEqual(actualDirs, expectedDirs)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('reports missing and not_directory roots accurately', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-dir-tree-'))
        try {
            const missingDir = path.join(tmpDir, 'does_not_exist')
            const missingRes = await captureDirectoryTree(missingDir)
            assert.strictEqual(missingRes.ok, false)
            if (!missingRes.ok) {
                assert.strictEqual(missingRes.reason, 'missing')
                assert.strictEqual(missingRes.fsPath, normalizeFileSystemPath(missingDir))
                assert.strictEqual(missingRes.operation, 'inspect')
            }

            const regularFile = path.join(tmpDir, 'plain.m')
            await fs.writeFile(regularFile, 'x = 1;\n', 'utf8')
            const notDirRes = await captureDirectoryTree(regularFile)
            assert.deepStrictEqual(notDirRes, {
                ok: false,
                reason: 'not_directory',
                fsPath: normalizeFileSystemPath(regularFile)
            })
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('fails closed on root and nested symbolic links', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-dir-tree-'))
        try {
            const realTargetDir = path.join(tmpDir, 'realTarget')
            const rootLinkDir = path.join(tmpDir, 'rootLink')
            const parentDir = path.join(tmpDir, 'parent')
            const nestedDir = path.join(parentDir, 'sub')
            const nestedLinkDir = path.join(nestedDir, 'linked')
            await fs.mkdir(realTargetDir, { recursive: true })
            await fs.mkdir(nestedDir, { recursive: true })

            const linkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir'
            await fs.symlink(realTargetDir, rootLinkDir, linkType)
            await fs.symlink(realTargetDir, nestedLinkDir, linkType)

            const rootRes = await captureDirectoryTree(rootLinkDir)
            assert.deepStrictEqual(rootRes, {
                ok: false,
                reason: 'symbolic_link',
                fsPath: normalizeFileSystemPath(rootLinkDir)
            })

            const nestedRes = await captureDirectoryTree(parentDir)
            assert.deepStrictEqual(nestedRes, {
                ok: false,
                reason: 'symbolic_link',
                fsPath: normalizeFileSystemPath(nestedLinkDir),
                entryName: 'linked'
            })
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('enforces the maxEntries budget and rejects invalid budgets with RangeError', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-dir-tree-'))
        try {
            const emptyDir = path.join(tmpDir, 'empty')
            const boundedDir = path.join(tmpDir, 'bounded')
            const subDir = path.join(boundedDir, 'sub')
            await fs.mkdir(emptyDir, { recursive: true })
            await fs.mkdir(subDir, { recursive: true })
            await fs.writeFile(path.join(boundedDir, 'a.m'), 'a = 1;\n', 'utf8')
            await fs.writeFile(path.join(subDir, 'b.m'), 'b = 2;\n', 'utf8')

            // Empty directory fits a zero-entry budget; non-empty directory exceeds it.
            const zeroEmpty = await captureDirectoryTree(emptyDir, undefined, 0)
            assert.strictEqual(zeroEmpty.ok, true)
            if (zeroEmpty.ok) {
                assert.deepStrictEqual(zeroEmpty.tree.files, [])
                assert.deepStrictEqual(zeroEmpty.tree.directories, [])
            }

            const zeroNonEmpty = await captureDirectoryTree(boundedDir, undefined, 0)
            assert.strictEqual(zeroNonEmpty.ok, false)
            if (!zeroNonEmpty.ok) {
                assert.strictEqual(zeroNonEmpty.reason, 'too_many_entries')
            }

            // Three total entries (a.m, sub/, sub/b.m) fit maxEntries=3 and exceed maxEntries=2.
            const exactFit = await captureDirectoryTree(boundedDir, undefined, 3)
            assert.strictEqual(exactFit.ok, true)
            if (exactFit.ok) {
                assert.strictEqual(exactFit.tree.files.length, 2)
                assert.strictEqual(exactFit.tree.directories.length, 1)
            }

            const overBudget = await captureDirectoryTree(boundedDir, undefined, 2)
            assert.strictEqual(overBudget.ok, false)
            if (!overBudget.ok) {
                assert.strictEqual(overBudget.reason, 'too_many_entries')
            }

            for (const invalidBudget of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
                await assert.rejects(
                    async () => await captureDirectoryTree(emptyDir, undefined, invalidBudget),
                    RangeError
                )
            }
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })
})
