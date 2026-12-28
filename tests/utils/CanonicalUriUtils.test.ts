// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import {
    canonicalFileKey,
    classifyCanonicalFileKey,
    dirnameNormalizedPath,
    getAssociatedClassdefUriFromClassFolder,
    hasPrivateFolderSegment,
    isInPrivateFolder,
    isPathWithinFolder,
    joinNormalizedPath,
    normalizeFileSystemPath,
    normalizeMatlabSourceText,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../src/utils/CanonicalUriUtils'

describe('CanonicalUriUtils', () => {
    it('keeps platform-specific identities separate for repeated conversions of one URI', () => {
        const uri = 'file:///C:/Work/Lead%20in/Foo.m'
        for (const platform of ['win32', 'linux', 'win32', 'linux'] as const) {
            const windows = platform === 'win32'
            assert.strictEqual(tryGetNormalizedFsPath(uri, platform), windows ? 'C:\\Work\\Lead in\\Foo.m' : '/C:/Work/Lead in/Foo.m')
            assert.strictEqual(canonicalFileKey(uri, platform), windows ? 'file:c:\\work\\lead in\\foo.m' : 'file:/C:/Work/Lead in/Foo.m')
            assert.strictEqual(toCanonicalFileUri(uri, platform), windows ? 'file:///c%3A/Work/Lead%20in/Foo.m' : 'file:///C%3A/Work/Lead%20in/Foo.m')
        }
    })

    describe('#normalizeMatlabSourceText', () => {
        it('strips at most one leading UTF-8 BOM and normalizes CRLF and CR to LF', () => {
            assert.strictEqual(normalizeMatlabSourceText('\uFEFFfunction y = f()\r\n    y = 1;\r\nend\r'), 'function y = f()\n    y = 1;\nend\n')
            assert.strictEqual(normalizeMatlabSourceText('\uFEFF\uFEFFx = 1;\r\n'), '\uFEFFx = 1;\n')
            assert.strictEqual(normalizeMatlabSourceText('\uFEFF'), '')
        })

        it('preserves non-BMP UTF-16 surrogate pairs accurately', () => {
            const text = '\uFEFFs = "🚀";\r\ntargetCall();\r\n'
            const normalized = normalizeMatlabSourceText(text)
            assert.strictEqual(normalized, 's = "🚀";\ntargetCall();\n')
            assert.strictEqual(normalized.indexOf('targetCall'), 10)
        })
    })

    describe('#canonicalFileKey', () => {
        it('canonicalizes Windows drive casing, percent-encoding, and raw paths identically', () => {
            const k1 = canonicalFileKey('file:///C:/wrk/Repo/Foo.m', 'win32')
            const k2 = canonicalFileKey('file:///c%3A/wrk/repo/foo.m', 'win32')
            const k3 = canonicalFileKey('C:\\wrk\\Repo\\Foo.m', 'win32')
            const k4 = canonicalFileKey('c:/wrk/Repo/./sub/../Foo.m', 'win32')

            assert.strictEqual(k1, k2)
            assert.strictEqual(k1, k3)
            assert.strictEqual(k1, k4)
            assert.strictEqual(k1, 'file:c:\\wrk\\repo\\foo.m')
        })

        it('preserves Windows UNC paths consistently across URI and filesystem forms', () => {
            const k1 = canonicalFileKey('file://server/Share/Dir/Func.m', 'win32')
            const k2 = canonicalFileKey('\\\\SERVER\\share\\Dir\\func.m', 'win32')

            assert.strictEqual(k1, k2)
            assert.strictEqual(k1, 'file:\\\\server\\share\\dir\\func.m')
        })

        it('preserves case sensitivity on POSIX platforms', () => {
            const upper = canonicalFileKey('file:///Users/Dev/Foo.m', 'linux')
            const lower = canonicalFileKey('file:///Users/Dev/foo.m', 'linux')
            const fsUpper = canonicalFileKey('/Users/Dev/Foo.m', 'linux')

            assert.strictEqual(upper, fsUpper)
            assert.notStrictEqual(upper, lower)
        })

        it('preserves POSIX URI authorities distinct from local paths (#14)', () => {
            const remoteUri = 'file://server/share/a.m'
            const localUri = 'file:///server/share/a.m'

            const remoteKey = canonicalFileKey(remoteUri, 'linux')
            const localKey = canonicalFileKey(localUri, 'linux')
            assert.notStrictEqual(remoteKey, localKey)
            assert.strictEqual(remoteKey, 'file://server/share/a.m')
            assert.strictEqual(localKey, 'file:/server/share/a.m')

            assert.strictEqual(toCanonicalFileUri(remoteUri, 'linux'), 'file://server/share/a.m')
            assert.strictEqual(tryGetNormalizedFsPath(remoteUri, 'linux'), '//server/share/a.m')
            assert.strictEqual(isPathWithinFolder(remoteUri, 'file://server/share', 'linux'), true)
            assert.strictEqual(isPathWithinFolder(remoteUri, 'file:///server/share', 'linux'), false)
            assert.strictEqual(isPathWithinFolder(remoteUri, 'file:///', 'linux'), false)

            // Authority-preserving join/dirname/normalize and @Class derivation on POSIX (re-review #6)
            assert.strictEqual(joinNormalizedPath('//server/share', 'dir/a.m', 'linux'), '//server/share/dir/a.m')
            assert.strictEqual(dirnameNormalizedPath('//server/share/dir/a.m', 'linux'), '//server/share/dir')
            assert.strictEqual(normalizeFileSystemPath('//server/share/dir/../a.m', 'linux'), '//server/share/a.m')
            assert.strictEqual(
                getAssociatedClassdefUriFromClassFolder('file://server/share/@AtClass/helper.m', undefined, 'linux'),
                'file://server/share/%40AtClass/AtClass.m'
            )
        })

        it('handles non-file and untitled URIs with scheme-prefixed keys without crashing', () => {
            assert.strictEqual(canonicalFileKey('untitled:Untitled-1'), 'uri:untitled:Untitled-1')
            assert.strictEqual(canonicalFileKey('vscode-notebook-cell://host/nb.ipynb#c1'), 'uri:vscode-notebook-cell://host/nb.ipynb#c1')
            assert.strictEqual(tryGetNormalizedFsPath('untitled:Untitled-1'), null)
            assert.strictEqual(toCanonicalFileUri('untitled:Untitled-1'), 'untitled:Untitled-1')
        })

        it('keeps bare non-URI test keys distinct and stable', () => {
            assert.strictEqual(canonicalFileKey('G_1.m'), 'raw:G_1.m')
            assert.strictEqual(toCanonicalFileUri('G_1.m'), 'G_1.m')
        })
    })

    describe('#isPathWithinFolder', () => {
        it('enforces strict path-component boundaries (never naive string prefix)', () => {
            assert.strictEqual(isPathWithinFolder('file:///C:/repo/foo/a.m', 'file:///C:/repo/foo', 'win32'), true)
            assert.strictEqual(isPathWithinFolder('file:///C:/repo/foo/sub/a.m', 'file:///C:/repo/foo/', 'win32'), true)
            assert.strictEqual(isPathWithinFolder('file:///C:/repo/foobar/a.m', 'file:///C:/repo/foo', 'win32'), false)

            assert.strictEqual(isPathWithinFolder('/repo/foo/a.m', '/repo/foo', 'linux'), true)
            assert.strictEqual(isPathWithinFolder('/repo/foobar/a.m', '/repo/foo', 'linux'), false)
            assert.strictEqual(isPathWithinFolder('/repo/Foo/a.m', '/repo/foo', 'linux'), false)
        })
    })

    describe('#classifyCanonicalFileKey', () => {
        it('distinguishes exact keys, strict descendants, siblings, authorities, and non-file keys', () => {
            const windowsFolder = prepareCanonicalFolderKey('file:///C:/repo/%40Solo', 'win32')
            assert.strictEqual(
                classifyCanonicalFileKey(canonicalFileKey('file:///c:/REPO/%40Solo', 'win32'), windowsFolder),
                'exact'
            )
            assert.strictEqual(
                classifyCanonicalFileKey(canonicalFileKey('file:///C:/repo/@Solo/nested/My%20File.m', 'win32'), windowsFolder),
                'descendant'
            )
            assert.strictEqual(
                classifyCanonicalFileKey(canonicalFileKey('file:///C:/repo/@Solo2/Solo.m', 'win32'), windowsFolder),
                'outside'
            )

            const uncFolder = prepareCanonicalFolderKey('\\\\SERVER\\Share\\Root', 'win32')
            assert.strictEqual(
                classifyCanonicalFileKey(canonicalFileKey('file://server/share/root/Child.m', 'win32'), uncFolder),
                'descendant'
            )

            const posixRoot = prepareCanonicalFolderKey('file:///', 'linux')
            assert.strictEqual(classifyCanonicalFileKey(canonicalFileKey('/local/a.m', 'linux'), posixRoot), 'descendant')
            assert.strictEqual(classifyCanonicalFileKey(canonicalFileKey('file://server/share/a.m', 'linux'), posixRoot), 'outside')
            assert.strictEqual(classifyCanonicalFileKey(canonicalFileKey('untitled:Untitled-1', 'linux'), posixRoot), 'outside')
        })
    })

    describe('#getAssociatedClassdefUriFromClassFolder', () => {
        it('extracts classdef path from both %40 and @ class folder URIs and classDefFolder', () => {
            const fromPercent = getAssociatedClassdefUriFromClassFolder(
                'file:///C:/repo/%40AtClass/helper.m', undefined, 'win32'
            )
            const fromAt = getAssociatedClassdefUriFromClassFolder(
                'file:///C:/repo/@AtClass/helper.m', undefined, 'win32'
            )
            const fromFolder = getAssociatedClassdefUriFromClassFolder(
                'file:///C:/repo/@AtClass/helper.m', 'C:\\repo\\@AtClass', 'win32'
            )

            assert.ok(fromPercent != null)
            assert.strictEqual(canonicalFileKey(fromPercent, 'win32'), canonicalFileKey('C:\\repo\\@AtClass\\AtClass.m', 'win32'))
            assert.strictEqual(canonicalFileKey(fromAt!, 'win32'), canonicalFileKey('C:\\repo\\@AtClass\\AtClass.m', 'win32'))
            assert.strictEqual(canonicalFileKey(fromFolder!, 'win32'), canonicalFileKey('C:\\repo\\@AtClass\\AtClass.m', 'win32'))
        })
    })

    describe('#isInPrivateFolder', () => {
        it('detects direct private/ folder membership accurately', () => {
            assert.strictEqual(isInPrivateFolder('file:///C:/repo/pkg/private/secret.m', 'win32'), true)
            assert.strictEqual(isInPrivateFolder('file:///C:/repo/pkg/private_dir/secret.m', 'win32'), false)
            assert.strictEqual(isInPrivateFolder('/repo/pkg/private/secret.m', 'linux'), true)
            assert.strictEqual(isInPrivateFolder('/repo/pkg/Private/secret.m', 'linux'), false)
        })
    })

    describe('#hasPrivateFolderSegment', () => {
        it('detects MATLAB private/ folders without false positives on macOS /private/var or ancestor folders', () => {
            assert.strictEqual(hasPrivateFolderSegment('file:///private/var/folders/ab/repo/foo.m', 'darwin'), false)
            assert.strictEqual(hasPrivateFolderSegment('file:///private/tmp/repo/+pkg/@MyClass/MyClass.m', 'darwin'), false)
            assert.strictEqual(hasPrivateFolderSegment('file:///C:/private/proj/foo.m', 'win32'), false)
            assert.strictEqual(hasPrivateFolderSegment('file:///private/var/repo/private/secret.m', 'darwin'), true)
            assert.strictEqual(hasPrivateFolderSegment('file:///repo/private/@MyClass/MyClass.m', 'linux'), true)
            assert.strictEqual(hasPrivateFolderSegment('file:///repo/private/+pkg/@MyClass/MyClass.m', 'linux'), true)
            assert.strictEqual(hasPrivateFolderSegment('file:///repo/Private/secret.m', 'linux'), false)
            assert.strictEqual(hasPrivateFolderSegment('file:///repo/Private/secret.m', 'darwin'), true)
        })
    })

    describe('#toCanonicalFileUri trailing separators', () => {
        it('strips trailing directory separators consistently on the host platform', () => {
            const withSlash = process.platform === 'win32'
                ? 'file:///C:/Users/example/'
                : 'file:///tmp/example/'
            const withoutSlash = process.platform === 'win32'
                ? 'file:///C:/Users/example'
                : 'file:///tmp/example'
            assert.strictEqual(toCanonicalFileUri(withSlash), toCanonicalFileUri(withoutSlash))
        })

        it('keeps canonicalFileKey invariant across toCanonicalFileUri on both win32 and linux', () => {
            for (const [uri, plat] of [
                ['file:///C:/repo/Base.m', 'win32'],
                ['file:///C:/repo/Base.m', 'linux'],
                ['file://server/C:/repo/Base.m', 'linux'],
                ['C:\\repo\\@AtClass\\AtClass.m', 'win32'],
                ['\\\\server\\share\\pkg\\target.m', 'win32'],
                ['file://server/share/pkg/target.m', 'linux'],
                ['/repo/Base.m', 'linux']
            ] as const) {
                const canonical = toCanonicalFileUri(uri, plat)
                assert.strictEqual(canonicalFileKey(canonical, plat), canonicalFileKey(uri, plat))
            }
            assert.strictEqual(toCanonicalFileUri('file:///C:/repo/Base.m', 'linux'), 'file:///C%3A/repo/Base.m')
            assert.strictEqual(toCanonicalFileUri('file://server/C:/repo/Base.m', 'linux'), 'file://server/C%3A/repo/Base.m')
            assert.strictEqual(toCanonicalFileUri('C:\\repo\\@AtClass\\AtClass.m', 'win32'), 'file:///c%3A/repo/%40AtClass/AtClass.m')
            assert.strictEqual(toCanonicalFileUri('\\\\server\\share\\pkg\\target.m', 'win32'), 'file://server/share/pkg/target.m')
        })
    })
})
