// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import type { FileIndexEntry, MatlabCodeInfo } from './FileInfoIndex'
import { collectOwnedScopes, ScopedVisitContext, SourceIndex } from './MatlabSourceRecovery'
import {
    analyzeFileDynamicDispatch,
    FileDynamicDispatchAnalysis,
    privateDirectoryVisits,
    scopedPathAddition,
    testClassPathRoot,
    isTestPathRestore
} from './DynamicDispatchAnalyzer'
import { fixtureDirectoryVisit } from './ScopedExecution'
import { prefetchExpressions, resolveExpressionFileOnly } from './ExpressionFileResolver'
import type { CrossFileReferencesDependencies } from './ReferenceSearchTypes'

export interface PreparedFile {
    readonly shadowedPathBuiltins?: ReadonlySet<string>
    readonly fixtureRoot: string | null
    readonly hasAmbiguousImports: boolean
    readonly verifiedClears: ReadonlySet<string>
    readonly restoresPath: boolean
    readonly scopedRoot: string | null
    readonly setupRoot: string | null
    readonly visits: ReturnType<typeof privateDirectoryVisits>
    readonly key: string
    readonly uri: string
    readonly associatedClassKey: string | undefined
    readonly codeInfo: MatlabCodeInfo
    readonly sourceIndex: SourceIndex | null
    readonly ownedScopes: ScopedVisitContext[]
    readonly dynamic: FileDynamicDispatchAnalysis
}

const PATH_EVAL_BUILTINS = ['mfilename', 'fileparts', 'fullfile', 'string', 'pwd', 'which', 'onCleanup', 'path',
    'tempname', 'mkdir', 'rmfield', 'struct', 'restoredefaultpath', 'addpath', 'runtests'] as const
const SHIPPED_PATH_BUILTIN_REL_PATHS: Readonly<Record<string, readonly string[]>> = {
    fullfile: [
        path.join('toolbox', 'matlab', 'io', 'filesystem', 'fullfile.m'),
        path.join('toolbox', 'matlab', 'iofun', 'fullfile.m')
    ],
    fileparts: [
        path.join('toolbox', 'matlab', 'io', 'filesystem', 'fileparts.m'),
        path.join('toolbox', 'matlab', 'iofun', 'fileparts.m')
    ],
    mfilename: [
        path.join('toolbox', 'matlab', 'lang', 'mfilename.m')
    ],
    onCleanup: [path.join('toolbox', 'matlab', 'lang', 'onCleanup.m')],
    path: [path.join('toolbox', 'matlab', 'general', 'path.m')],
    addpath: [path.join('toolbox', 'matlab', 'general', 'addpath.m')],
    runtests: [path.join('toolbox', 'matlab', 'testframework', 'unittest', 'core', 'runtests.m')],
    tempname: [path.join('toolbox', 'matlab', 'io', 'filesystem', 'tempname.m')],
    rmfield: [path.join('toolbox', 'matlab', 'datatypes', 'struct', 'rmfield.m')],
    restoredefaultpath: [path.join('toolbox', 'local', 'restoredefaultpath.m')],
    pwd: [path.join('toolbox', 'matlab', 'general', 'pwd.m')]
}
const PATH_BUILTIN_MENTION_RE = /\b(?:mfilename|fileparts|fullfile|string|path|which)\b/
const PATH_CONSUMER_MENTION_RE = /\b(?:addpath|run|runtests|cd)\b|\b(?:path|clear)\s*\(/

const findMentionedPathBuiltins = (sourceText: string): readonly string[] =>
    PATH_BUILTIN_MENTION_RE.test(sourceText) && PATH_CONSUMER_MENTION_RE.test(sourceText)
        ? PATH_EVAL_BUILTINS.filter(name => new RegExp(`\\b${name}\\b`).test(sourceText))
        : []

type FilePreparationDependencies = Pick<CrossFileReferencesDependencies,
'preparedFiles' | 'fileInfoIndex' | 'trackedView' | 'documentManager' | 'pathResolver' | 'pathSynchronizer'
>

/** Resolve path builtins in one batch before checking each file for local shadows. */
export async function prepareReferenceFiles (
    entryKeySet: ReadonlySet<string>,
    skippedKeys: ReadonlySet<string>,
    definitionKey: string | undefined,
    deps: FilePreparationDependencies
): Promise<{ preparedByKey: ReadonlyMap<string, PreparedFile>, extraFailedFiles: string[] }> {
    const extraFailedFiles: string[] = []
    const preparedByKey = new Map<string, PreparedFile>()
    let matlabRootLoaded = false
    let trustedShippedBuiltinKeysByName: Map<string, ReadonlySet<string>> | null = null

    const getTrustedShippedBuiltinKeys = async (): Promise<Map<string, ReadonlySet<string>> | null> => {
        if (!matlabRootLoaded) {
            matlabRootLoaded = true
            if (typeof deps.pathSynchronizer.getMatlabRoot === 'function') {
                const root = await deps.pathSynchronizer.getMatlabRoot()
                if (root != null && root.length > 0) {
                    const map = new Map<string, ReadonlySet<string>>()
                    for (const [name, relPaths] of Object.entries(SHIPPED_PATH_BUILTIN_REL_PATHS)) {
                        const keys = new Set(relPaths.map(rel => canonicalFileKey(path.join(root, rel))))
                        // matlabls.setupShadows captures the shipped implementation in toolbox/local.
                        // Only the wrapper loaded by this server forwards to that captured handle.
                        if (name === 'restoredefaultpath') {
                            keys.add(canonicalFileKey(path.resolve(__dirname, '..', 'matlab', 'shadows', name, name + '.m')))
                        }
                        map.set(name, keys)
                    }
                    trustedShippedBuiltinKeysByName = map
                }
            }
        }
        return trustedShippedBuiltinKeysByName
    }

    const detectOnPathShadowedPathBuiltins = async (
        entryUri: string,
        fileFsPath: string,
        mentionedBuiltins: readonly string[]
    ): Promise<ReadonlySet<string> | undefined> => {
        const shadowed = new Set<string>()
        const dirPath = fileFsPath.length > 0 ? path.dirname(fileFsPath) : ''
        const trustedMap = await getTrustedShippedBuiltinKeys()

        for (const builtinName of mentionedBuiltins) {
            // 1. Check same folder and `private/` folder (indexed keys AND disk)
            let localShadow = false
            if (dirPath.length > 0) {
                const candidatePaths = [
                    path.join(dirPath, `${builtinName}.m`),
                    path.join(dirPath, 'private', `${builtinName}.m`),
                    path.join(dirPath, `${builtinName}.p`),
                    path.join(dirPath, 'private', `${builtinName}.p`)
                ]
                for (const cand of candidatePaths) {
                    if (entryKeySet.has(canonicalFileKey(cand))) {
                        localShadow = true
                        break
                    }
                    try {
                        await fs.access(cand)
                        localShadow = true
                        break
                    } catch {
                        // absent
                    }
                }
            }
            if (localShadow) {
                shadowed.add(builtinName)
                continue
            }
            // 2. Check live MATLAB search path / current folder resolution via PathResolver:
            //    Accept ONLY exact shipped MATLAB definition file paths (never trusting the whole
            //    `toolbox/matlab` subtree where a custom shadowing file could live).
            const res = await resolveExpressionFileOnly(builtinName, entryUri, 'global', deps.pathResolver)
            if (res.status === 'error') {
                shadowed.add(builtinName)
            } else if (res.status === 'resolved') {
                const trustedKeys = trustedMap?.get(builtinName)
                const isExactShippedBuiltin = trustedKeys?.has(res.canonicalKey) === true
                if (!isExactShippedBuiltin) {
                    shadowed.add(builtinName)
                }
            }
        }

        return shadowed.size > 0 ? shadowed : undefined
    }

    const getEntry = (key: string): Readonly<FileIndexEntry> | undefined => deps.trackedView != null
        ? deps.trackedView.getEntryByCanonicalKey(key)
        : deps.fileInfoIndex.getEntryByCanonicalKey(key)

    const mentions = new Map<string, readonly string[]>()
    await prefetchExpressions(Array.from(entryKeySet).flatMap(key => {
        if (deps.preparedFiles?.has(key) === true) return []
        const entry = getEntry(key)
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        if (entry == null || sourceIndex == null) return []
        const names = findMentionedPathBuiltins(sourceIndex.text)
        if (names.length > 0) mentions.set(key, names)
        return names.map(expression => ({ expression, contextUri: entry.uri, scopeKey: 'global' }))
    }), deps.pathResolver)

    for (const key of entryKeySet) {
        const cached = deps.preparedFiles?.get(key)
        if (cached != null) {
            preparedByKey.set(key, cached)
            continue
        }
        const entry = getEntry(key)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
            if (!skippedKeys.has(key)) {
                const failedUri = entry?.uri ?? (key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : toCanonicalFileUri(key))
                extraFailedFiles.push(failedUri)
            }
            continue
        }
        const uri = entry.uri
        const associatedClassKey = entry.associatedClassKey
        const codeInfo = entry.codeInfo
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
        const fileFsPath = tryGetNormalizedFsPath(uri) ?? ''
        const names = mentions.get(key)
        const shadowedPathBuiltins = names != null
            ? await detectOnPathShadowedPathBuiltins(uri, fileFsPath, names)
            : undefined
        const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes, shadowedPathBuiltins)
        const setup = dynamic.pathMutations.length > 0
            ? ownedScopes.find(ctx => ctx.scope === dynamic.pathMutations[0].scope)
            : undefined
        const isolated = setup != null && sourceIndex != null && dynamic.runCalls.length === 0 &&
            dynamic.evalCalls.length === 0 && dynamic.cdCalls.length === 0
        const setupContext = isolated ? { ...setup, codeInfo, shadowedPathBuiltins } : null
        const setupRoot = setupContext == null || sourceIndex == null
            ? null
            : testClassPathRoot(sourceIndex, setupContext, fileFsPath, dynamic.pathMutations)
        const scopedRoot = setupContext == null || sourceIndex == null
            ? null
            : scopedPathAddition(sourceIndex, setupContext, fileFsPath, dynamic.pathMutations)
        const restoresPath = setupContext != null && sourceIndex != null && dynamic.pathMutations.length === 1 &&
            isTestPathRestore(sourceIndex, setupContext, dynamic.pathMutations[0])
        const visits = sourceIndex == null || dynamic.cdCalls.length < 2
            ? []
            : ownedScopes.flatMap(ctx => privateDirectoryVisits(
                sourceIndex, { ...ctx, codeInfo, shadowedPathBuiltins },
                dynamic.cdCalls.filter(call => call.scope === ctx.scope)
            ))
        const hasAmbiguousImports = ownedScopes.some(ctx => ctx.importTable.events.some(ev => ev.kind === 'ambiguous'))
        const verifiedClears = new Set<string>()
        if (hasAmbiguousImports && definitionKey != null && shadowedPathBuiltins?.has('which') !== true) {
            for (const ctx of ownedScopes) {
                for (const ev of ctx.importTable.events) {
                    if (ev.kind !== 'ambiguous' || ev.expression == null || ev.isInherited === true ||
                        ctx.scope.variables.has('which') || ctx.scope.functionScopes.has('which') ||
                        codeInfo.globalScopeInfo.functionScopes.has('which')) continue
                    const match = /^clear\(\s*which\(\s*'(\w+(?:\.\w+)+)'\s*\)\s*\)$/.exec(ev.expression)
                    if (match == null) continue
                    const resolved = await resolveExpressionFileOnly(match[1], uri, ctx.scopeKey, deps.pathResolver)
                    if (resolved.status === 'resolved' && entryKeySet.has(resolved.canonicalKey) &&
                        resolved.canonicalKey !== definitionKey) {
                        verifiedClears.add(`${ev.position.line}:${ev.position.character}:${ev.reason}`)
                    }
                }
            }
        }
        const fixtureRoot = sourceIndex != null && dynamic.cdCalls.length === 3 && dynamic.pathMutations.length === 0 &&
            dynamic.runCalls.length === 0 && dynamic.evalCalls.length === 0
            ? fixtureDirectoryVisit(sourceIndex, fileFsPath, dynamic.cdCalls, shadowedPathBuiltins)
            : null
        const prepared = {
            shadowedPathBuiltins,
            hasAmbiguousImports,
            verifiedClears,
            fixtureRoot,
            restoresPath,
            scopedRoot,
            visits,
            setupRoot,
            key,
            uri,
            associatedClassKey,
            codeInfo,
            sourceIndex,
            ownedScopes,
            dynamic
        }
        preparedByKey.set(key, prepared)
        // Path shadows depend on the search set. A clear(which(...)) can name the current target.
        if (names == null && !hasAmbiguousImports) deps.preparedFiles?.set(key, prepared)
    }
    return { preparedByKey, extraFailedFiles }
}
