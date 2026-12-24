// Copyright 2026 The MathWorks, Inc.

import * as assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { computeRawByteSha256 } from '../../src/indexing/Indexer'
import { captureDirectoryTree } from '../../src/refactoring/MutationDirectoryTree'
import {
    captureRenamedDirectoryTree,
    ExpectedDirectoryTree,
    verifyExpectedDirectoryTree
} from '../../src/refactoring/MutationResourceInventory'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

async function hashDiskFile (_key: string, fsPath: string): Promise<string | null> {
    try {
        return computeRawByteSha256(await fs.readFile(fsPath))
    } catch {
        return null
    }
}

describe('MutationResourceInventory directory tree sealing', () => {
    it('captures and verifies a renamed directory tree across content, openKeys, and directory mutations', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-res-inv-'))
        try {
            const classDir = path.join(tmpDir, '@MyClass')
            const emptyPrivateDir = path.join(classDir, 'private')
            const classFile = path.join(classDir, 'MyClass.m')
            const helperFile = path.join(classDir, 'helper.m')
            await fs.mkdir(emptyPrivateDir, { recursive: true })
            await fs.writeFile(classFile, 'classdef MyClass\nend\n', 'utf8')
            await fs.writeFile(helperFile, 'function helper()\nend\n', 'utf8')

            const classDirUri = toCanonicalFileUri(classDir)
            const snap = await captureRenamedDirectoryTree(classDirUri, classDir, hashDiskFile)
            assert.strictEqual(snap.ok, true)
            if (!snap.ok) {
                return
            }

            assert.strictEqual(snap.tree.kind, 'renamed_dir')
            assert.strictEqual(snap.fileHashesByUri.length, 2)
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), true)

            // Modifying a closed file invalidates the seal unless its key is marked open (already buffer-verified).
            const helperKey = canonicalFileKey(toCanonicalFileUri(helperFile))
            await fs.writeFile(helperFile, 'function helper()\n    disp(1)\nend\n', 'utf8')
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), false)
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree, new Set([helperKey])), true)

            // Restore file, then verify empty-directory removal and unexpected additions invalidate the seal.
            await fs.writeFile(helperFile, 'function helper()\nend\n', 'utf8')
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), true)

            await fs.rmdir(emptyPrivateDir)
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), false)
            await fs.mkdir(emptyPrivateDir)
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), true)

            const extraFile = path.join(emptyPrivateDir, 'stray.m')
            await fs.writeFile(extraFile, 'x = 1;\n', 'utf8')
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), false)
            await fs.rm(extraFile)
            assert.strictEqual(await verifyExpectedDirectoryTree(snap.tree), true)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('verifies class_folder trees and fails closed on missing classdef, extra files, or colliding directory keys', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-res-inv-'))
        try {
            const classDir = path.join(tmpDir, '@Demo')
            const emptySubA = path.join(classDir, 'a')
            const emptySubB = path.join(classDir, 'b')
            const classFile = path.join(classDir, 'Demo.m')
            await fs.mkdir(emptySubA, { recursive: true })
            await fs.mkdir(emptySubB, { recursive: true })
            await fs.writeFile(classFile, 'classdef Demo\nend\n', 'utf8')

            const captured = await captureDirectoryTree(classDir)
            assert.strictEqual(captured.ok, true)
            if (!captured.ok) {
                return
            }

            const classTree: ExpectedDirectoryTree = {
                ...captured.tree,
                kind: 'class_folder',
                allowedFileKey: canonicalFileKey(classFile)
            }
            assert.strictEqual(await verifyExpectedDirectoryTree(classTree), true)

            // Duplicate expected directory keys must fail closed rather than collapsing into a smaller set.
            const duplicateExpectedDirTree: ExpectedDirectoryTree = {
                ...classTree,
                directories: [captured.tree.directories[0], captured.tree.directories[0]]
            }
            assert.strictEqual(await verifyExpectedDirectoryTree(duplicateExpectedDirTree), false)

            // Vanished classdef file or unexpected sibling file must both fail verification.
            await fs.rm(classFile)
            assert.strictEqual(await verifyExpectedDirectoryTree(classTree), false)
            await fs.writeFile(classFile, 'classdef Demo\nend\n', 'utf8')
            assert.strictEqual(await verifyExpectedDirectoryTree(classTree), true)

            const stray = path.join(emptySubA, 'extra.txt')
            await fs.writeFile(stray, 'nope\n', 'utf8')
            assert.strictEqual(await verifyExpectedDirectoryTree(classTree), false)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('fails closed in captureRenamedDirectoryTree on missing roots, symlinks, or unresolved file hashes', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'matlab-mut-res-inv-'))
        try {
            const realDir = path.join(tmpDir, 'realDir')
            const linkDir = path.join(tmpDir, 'linkDir')
            const missingDir = path.join(tmpDir, 'missingDir')
            await fs.mkdir(realDir, { recursive: true })
            await fs.writeFile(path.join(realDir, 'f.m'), 'x = 1;\n', 'utf8')
            await fs.symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

            assert.deepStrictEqual(
                await captureRenamedDirectoryTree(toCanonicalFileUri(missingDir), missingDir, hashDiskFile),
                { ok: false }
            )
            assert.deepStrictEqual(
                await captureRenamedDirectoryTree(toCanonicalFileUri(linkDir), linkDir, hashDiskFile),
                { ok: false }
            )
            assert.deepStrictEqual(
                await captureRenamedDirectoryTree(toCanonicalFileUri(realDir), realDir, async () => null),
                { ok: false }
            )
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })
})
