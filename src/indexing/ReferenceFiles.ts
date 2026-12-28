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
import { ExpressionRequest, prefetchExpressions, resolveExpressionFileOnly } from './ExpressionFileResolver'
import type { EligibleWorkspaceFilesResult } from './WorkspaceAnalysisSnapshot'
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

// Each independent parse owns its source, scopes and dispatch analysis.
// Path shadows, class aggregates and target-specific clears stay request-local.
const preparedFiles = new WeakMap<MatlabCodeInfo, PreparedFile>()

function cachedFile (entry: Readonly<FileIndexEntry>): PreparedFile | undefined {
    if (entry.status !== 'ok' || entry.codeInfo == null) return
    const cached = preparedFiles.get(entry.codeInfo)
    return cached != null && cached.uri === entry.uri && cached.sourceIndex?.text === entry.normalizedSourceText ? cached : undefined
}
const NO_CLEARS: ReadonlySet<string> = new Set()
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

/** Ordered files for successive full-workspace scans in one tracked traversal. */
export class ReferenceWorkspace {
    readonly files = new Map<string, PreparedFile>()
    readonly refreshKeys = new Set<string>()
    readonly dispatchFiles = new Map<string, PreparedFile>()

    constructor (readonly eligible: EligibleWorkspaceFilesResult) {}

    get keysToPrepare (): ReadonlySet<string> {
        return this.files.size === 0 ? this.eligible.keysToIndex : this.refreshKeys
    }

    record (file: PreparedFile, usesPathBuiltins: boolean): void {
        this.files.set(file.key, file)
        // Recheck path shadows and target-specific clear(which(...)) imports.
        // Reserve their place in both maps so refreshed entries stay in scan order.
        const refresh = usesPathBuiltins || file.hasAmbiguousImports
        if (refresh) this.refreshKeys.add(file.key)
        if (refresh || file.dynamic.runCalls.length > 0 || needsDispatchScan(file)) {
            this.dispatchFiles.set(file.key, file)
        }
    }
}

export function needsDispatchScan ({ dynamic, codeInfo }: PreparedFile): boolean {
    const refs = codeInfo.globalScopeInfo.functionOrUnboundReferences
    return refs.has('clear') || refs.has('clearvars') || dynamic.evalCalls.length > 0 ||
        dynamic.cdCalls.length > 0 || dynamic.pathMutations.length > 0 || dynamic.stringDispatchCalls.length > 0
}

type FilePreparationDependencies = Pick<CrossFileReferencesDependencies,
'referenceWorkspace' | 'fileInfoIndex' | 'trackedView' | 'documentManager' | 'pathResolver' | 'pathSynchronizer'
>

interface PreparedReferenceFiles {
    readonly preparedByKey: ReadonlyMap<string, PreparedFile>
    readonly dispatchFiles: ReadonlyMap<string, PreparedFile>
    readonly extraFailedFiles: string[]
}

/** Resolve path builtins in one batch before checking each file for local shadows. */
export async function prepareReferenceFiles (
    entryKeySet: ReadonlySet<string>,
    skippedKeys: ReadonlySet<string>,
    definitionKey: string | undefined,
    deps: FilePreparationDependencies
): Promise<PreparedReferenceFiles> {
    const extraFailedFiles: string[] = []
    // Private methods use a separate class folder search set.
    const workspace = deps.referenceWorkspace?.eligible.keysToIndex === entryKeySet ? deps.referenceWorkspace : undefined
    const preparedByKey = workspace?.files ?? new Map<string, PreparedFile>()
    const keys = workspace?.keysToPrepare ?? entryKeySet
    const dispatchFiles = workspace?.dispatchFiles ?? new Map<string, PreparedFile>()
    if (keys.size === 0) return { preparedByKey, dispatchFiles, extraFailedFiles }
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

    const record = (file: PreparedFile, usesPathBuiltins: boolean): void => {
        if (workspace != null) {
            workspace.record(file, usesPathBuiltins)
        } else {
            preparedByKey.set(file.key, file)
            if (file.dynamic.runCalls.length > 0 || needsDispatchScan(file)) dispatchFiles.set(file.key, file)
        }
    }

    // Record the warm prefix in scan order. Only the remaining files need a second visit after prefetch.
    const remaining: string[] = []
    const requests: ExpressionRequest[] = []
    for (const key of keys) {
        const entry = getEntry(key)
        const cached = entry == null ? undefined : cachedFile(entry)
        if (remaining.length === 0 && cached != null) {
            record(cached, false)
            continue
        }
        remaining.push(key)
        if (entry == null || cached != null) continue
        const text = entry.normalizedSourceText ?? SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)?.text
        if (text == null) continue
        for (const expression of findMentionedPathBuiltins(text)) {
            requests.push({ expression, contextUri: entry.uri, scopeKey: 'global' })
        }
    }
    if (requests.length > 0) await prefetchExpressions(requests, deps.pathResolver)

    for (const key of remaining) {
        const entry = getEntry(key)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
            workspace?.refreshKeys.add(key)
            if (!skippedKeys.has(key)) {
                const failedUri = entry?.uri ?? (key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : toCanonicalFileUri(key))
                extraFailedFiles.push(failedUri)
            }
            continue
        }
        const uri = entry.uri
        const associatedClassKey = entry.associatedClassKey
        const codeInfo = entry.codeInfo
        const cached = cachedFile(entry)
        if (cached != null) {
            record(cached, false)
            continue
        }
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
        const fileFsPath = tryGetNormalizedFsPath(uri) ?? ''
        const names = sourceIndex == null ? [] : findMentionedPathBuiltins(sourceIndex.text)
        const shadowedPathBuiltins = names.length > 0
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
        let verifiedClears: Set<string> | undefined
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
                        verifiedClears ??= new Set()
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
            verifiedClears: verifiedClears ?? NO_CLEARS,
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
        if (names.length === 0 && !hasAmbiguousImports && codeInfo.associatedClassInfo == null &&
            sourceIndex != null && sourceIndex.text === entry.normalizedSourceText) {
            preparedFiles.set(codeInfo, prepared)
        }
        record(prepared, names.length > 0)
    }
    return { preparedByKey, dispatchFiles, extraFailedFiles }
}
