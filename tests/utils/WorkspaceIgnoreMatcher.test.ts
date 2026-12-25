// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import WorkspaceIgnoreMatcher, {
    MATLAB_ALWAYS_IGNORED_DIRS,
    SERENA_ALWAYS_IGNORED_DIRS
} from '../../src/utils/WorkspaceIgnoreMatcher'

describe('WorkspaceIgnoreMatcher', () => {
    it('always ignores and prunes the full union of Serena and MATLAB always-ignored dirs', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['!.git/**', '!slprj/**'],
            ignoredPathsBaseUri: 'file:///C:/repo',
            platform: 'win32'
        })

        for (const dir of [...SERENA_ALWAYS_IGNORED_DIRS, ...MATLAB_ALWAYS_IGNORED_DIRS]) {
            assert.strictEqual(
                matcher.shouldDescendDirectory(`C:\\repo\\${dir}`),
                false,
                `Expected ${dir} to be pruned`
            )
            assert.strictEqual(
                matcher.isFileIgnored(`C:\\repo\\${dir}\\foo.m`),
                true,
                `Expected file under ${dir} to be ignored`
            )
        }

        assert.strictEqual(matcher.shouldDescendDirectory('C:\\repo\\matlab\\src'), true)
        assert.strictEqual(matcher.isFileIgnored('C:\\repo\\matlab\\src\\foo.m'), false)
    })

    it('applies ordered repo-root-relative rules with negations and precedence', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: [
                '# comment line',
                'matlab/generated/**',
                '!matlab/generated/keep.m',
                '*.tmp.m',
                '!important.tmp.m'
            ],
            ignoredPathsBaseUri: 'file:///C:/repo',
            platform: 'win32'
        })

        assert.strictEqual(matcher.isFileIgnored('C:\\repo\\matlab\\generated\\drop.m'), true)
        assert.strictEqual(matcher.isFileIgnored('C:\\repo\\matlab\\generated\\keep.m'), false)
        assert.strictEqual(matcher.isFileIgnored('C:\\repo\\matlab\\src\\scratch.tmp.m'), true)
        assert.strictEqual(matcher.isFileIgnored('C:\\repo\\matlab\\src\\important.tmp.m'), false)
        assert.strictEqual(matcher.shouldDescendDirectory('C:\\repo\\matlab\\generated'), true)
    })

    it('prunes ignored directories when no subsequent negation rule exists', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['build/', 'matlab/cache/'],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })

        assert.strictEqual(matcher.shouldDescendDirectory('/repo/build'), false)
        assert.strictEqual(matcher.shouldDescendDirectory('/repo/matlab/cache'), false)
        assert.strictEqual(matcher.isFileIgnored('/repo/build/file.m'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/src/build.m'), false)
    })

    it('supports directory rule followed by a later negation rule', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['matlab/out/', '!matlab/out/keep.m'],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })

        assert.strictEqual(matcher.shouldDescendDirectory('/repo/matlab/out'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/matlab/out/drop.m'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/matlab/out/keep.m'), false)
    })

    it('does not rebase repo-rooted custom rules onto external additional workspace folders (#12)', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['/generated/**', 'secret.m'],
            ignoredPathsBaseUri: 'file:///repo',
            workspaceFolderUris: ['file:///repo', 'file:///external'],
            platform: 'linux'
        })

        // Inside repo base: custom rules apply
        assert.strictEqual(matcher.isFileIgnored('/repo/generated/a.m'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/secret.m'), true)

        // External additional workspace folder: custom repo-relative rules do NOT apply
        assert.strictEqual(matcher.isFileIgnored('/external/generated/a.m'), false)
        assert.strictEqual(matcher.isFileIgnored('/external/secret.m'), false)

        // Always-ignored directories STILL apply on the external folder
        assert.strictEqual(matcher.shouldDescendDirectory('/external/.git'), false)
        assert.strictEqual(matcher.isFileIgnored('/external/slprj/model.m'), true)
    })

    it('preserves gitwildmatch backslash escapes for metacharacters and spaces (#12)', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: [
                'literal\\*.m',
                'single\\?.m',
                'my\\ file.m',
                'trail\\ '
            ],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })

        assert.strictEqual(matcher.isFileIgnored('/repo/literal*.m'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/literalABC.m'), false)
        assert.strictEqual(matcher.isFileIgnored('/repo/single?.m'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/singleX.m'), false)
        assert.strictEqual(matcher.isFileIgnored('/repo/my file.m'), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/trail '), true)
        assert.strictEqual(matcher.isFileIgnored('/repo/trail'), false)
    })

    it('handles negated ancestors and segment-bounded double-star globs accurately (re-review #5)', () => {
        const ancestorMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['build/', '!build/', 'a/b/', '!a/'],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })
        assert.strictEqual(ancestorMatcher.isFileIgnored('/repo/build/file.m'), false)
        assert.strictEqual(ancestorMatcher.isFileIgnored('/repo/a/b/c.m'), true)

        // Independent parent exclusion must NOT be cleared by a deeper negation (final review #5)
        const nestedParentMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['a/', 'a/b/', '!a/b/'],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })
        assert.strictEqual(nestedParentMatcher.isFileIgnored('/repo/a/b/c.m'), true)
        assert.strictEqual(nestedParentMatcher.isFileIgnored('/repo/a/x.m'), true)

        // Pruning must use the active ignore rule index so a later negated dir rule doesn't mask an earlier child negation
        const pruningConsistencyMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['a/', '!a/b/keep.m', 'a/b/', '!a/b/'],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })
        assert.strictEqual(pruningConsistencyMatcher.shouldDescendDirectory('/repo/a/b'), true)
        assert.strictEqual(pruningConsistencyMatcher.isFileIgnored('/repo/a/b/keep.m'), false)
        assert.strictEqual(pruningConsistencyMatcher.isFileIgnored('/repo/a/b/drop.m'), true)

        const starMatcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['foo**bar/baz.m', 'deep/**/target.m'],
            ignoredPathsBaseUri: 'file:///repo',
            platform: 'linux'
        })
        // Embedded '**' must NOT match across '/'
        assert.strictEqual(starMatcher.isFileIgnored('/repo/fooxxxbar/baz.m'), true)
        assert.strictEqual(starMatcher.isFileIgnored('/repo/foo/x/bar/baz.m'), false)
        // Segment-bounded '/**/' matches across zero or more directories
        assert.strictEqual(starMatcher.isFileIgnored('/repo/deep/target.m'), true)
        assert.strictEqual(starMatcher.isFileIgnored('/repo/deep/x/y/target.m'), true)
    })

    it('does not prune a configured workspace root under an ignored ancestor and tolerates malformed char classes', () => {
        const matcher = new WorkspaceIgnoreMatcher({
            ignoredPaths: ['[z-a]', 'ignored/**'],
            workspaceFolderUris: ['file:///home/.cache/my_repo'],
            platform: 'linux'
        })
        assert.strictEqual(matcher.shouldDescendDirectory('/home/.cache/my_repo'), true)
        assert.strictEqual(matcher.isFileIgnored('/home/.cache/my_repo/app.m'), false)
        assert.strictEqual(matcher.isFileIgnored('/home/.cache/my_repo/ignored/a.m'), true)
    })
})
