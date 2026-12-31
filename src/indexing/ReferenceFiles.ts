// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import type { FileIndexEntry, MatlabCodeInfo } from './FileInfoIndex'
import { collectOwnedScopes, ScopedVisitContext, SourceIndex } from './MatlabSourceRecovery'
import {
    analyzeFileDynamicDispatch,
    EMPTY_DISPATCH,
    mayHaveDispatchOrImports,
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
    readonly text: string | undefined
    readonly sourceIndex: SourceIndex | null
    readonly ownedScopes: ScopedVisitContext[]
    readonly dynamic: FileDynamicDispatchAnalysis
}

// Each independent parse owns its source, scopes and dispatch analysis.
// Path shadows, class aggregates and target-specific clears stay request-local.
const preparedFiles = new WeakMap<MatlabCodeInfo, PreparedFile>()

const NO_CLEARS: ReadonlySet<string> = new Set()

// Ordinary files need line offsets and scopes only when a scan reaches them.
class SimpleReferenceFile implements PreparedFile {
    readonly dynamic = EMPTY_DISPATCH
    readonly hasAmbiguousImports = false
    readonly verifiedClears = NO_CLEARS
    readonly restoresPath = false
    readonly fixtureRoot = null
    readonly scopedRoot = null
    readonly setupRoot = null
    readonly visits = []
    private scopes?: ScopedVisitContext[]

    constructor (
        readonly key: string,
        readonly uri: string,
        readonly associatedClassKey: string | undefined,
        readonly codeInfo: MatlabCodeInfo,
        readonly text: string
    ) {}

    get sourceIndex (): SourceIndex {
        return SourceIndex.forNormalizedText(this.codeInfo, this.text)
    }

    get ownedScopes (): ScopedVisitContext[] {
        this.scopes ??= collectOwnedScopes(this.codeInfo, this.sourceIndex)
        return this.scopes
    }
}

function readyFile (key: string, entry: Readonly<FileIndexEntry>, allowDeferred: boolean): PreparedFile | undefined {
    if (entry.status !== 'ok' || entry.codeInfo == null) return
    const { uri, codeInfo, normalizedSourceText: text } = entry
    const cached = preparedFiles.get(codeInfo)
    if (cached != null && cached.uri === uri && cached.text === text) return cached
    if (!allowDeferred || codeInfo.associatedClassInfo != null || text == null || mayHaveDispatchOrImports(text)) return

    const file = new SimpleReferenceFile(key, uri, entry.associatedClassKey, codeInfo, text)
    preparedFiles.set(codeInfo, file)
    return file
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

/** One navigation session keeps the last scan in workspace order. */
export class ReferenceFileCache {
    private last?: { revision: number, keys: string[], workspace: ReferenceWorkspace }

    open (eligible: EligibleWorkspaceFilesResult, revision: number, index?: CrossFileReferencesDependencies['fileInfoIndex']): ReferenceWorkspace {
        const previous = this.last
        if (previous != null && this.sameKeys(previous.keys, eligible.keysToIndex)) {
            const { workspace } = previous
            if (previous.revision === revision) return new ReferenceWorkspace(eligible, workspace)
            // Only a complete scan without path-dependent files can replace a single entry.
            if (index != null && workspace.refreshKeys.size === 0 && workspace.dispatchFiles.size === 0 &&
                workspace.files.size === previous.keys.length) {
                const key = index.getSingleChangedFileSince(previous.revision)
                if (key != null && workspace.files.has(key)) {
                    const entry = index.getEntryByCanonicalKey(key)
                    const file = entry?.lifecycleState === 'closed' && entry.codeInfo?.classDefFolder == null
                        ? readyFile(key, entry, true)
                        : undefined
                    if (file instanceof SimpleReferenceFile && !needsDispatchScan(file)) {
                        return new ReferenceWorkspace(eligible, workspace, file)
                    }
                }
            }
        }
        this.last = undefined
        return new ReferenceWorkspace(eligible)
    }

    remember (workspace: ReferenceWorkspace, revision: number): void {
        if (this.last?.revision === revision && this.last.workspace.files === workspace.files) return
        this.last = { revision, keys: Array.from(workspace.eligible.keysToIndex), workspace }
    }

    private sameKeys (previous: readonly string[], current: ReadonlySet<string>): boolean {
        if (previous.length !== current.size) return false
        let i = 0
        for (const key of current) {
            if (key !== previous[i++]) return false
        }
        return true
    }
}

/** Preserve scan order while refreshing path-sensitive and target-dependent files. */
export class ReferenceWorkspace {
    readonly files: Map<string, PreparedFile>
    readonly refreshKeys: Set<string>
    readonly dispatchFiles: Map<string, PreparedFile>
    private readonly matching: Map<string, string[]>

    constructor (readonly eligible: EligibleWorkspaceFilesResult, previous?: ReferenceWorkspace, replacement?: PreparedFile) {
        // Only a scan with nothing to refresh can share its maps across concurrent requests.
        const stable = previous?.refreshKeys.size === 0 && replacement == null
        this.files = stable ? previous.files : new Map(previous?.files)
        this.dispatchFiles = stable ? previous.dispatchFiles : new Map(previous?.dispatchFiles)
        this.refreshKeys = new Set(previous?.refreshKeys)
        if (replacement == null) {
            this.matching = previous?.matching ?? new Map()
        } else {
            this.matching = new Map()
            for (const [name, keys] of previous?.matching ?? []) {
                if (keys.includes(replacement.key) === this.matches(replacement, name)) this.matching.set(name, keys)
            }
            this.record(replacement, false)
        }
    }

    private matches (file: PreparedFile, name: string): boolean {
        return file.hasAmbiguousImports || file.text?.includes(name) !== false
    }

    candidates (name: string): Iterable<PreparedFile> {
        const cached = this.matching.get(name)
        if (cached != null) return cached.map(key => this.files.get(key) as PreparedFile)
        const matches: PreparedFile[] = []
        for (const file of this.files.values()) {
            if (this.matches(file, name)) matches.push(file)
        }
        if (matches.length <= 64) {
            if (this.matching.size === 8) this.matching.clear()
            this.matching.set(name, matches.map(file => file.key))
        }
        return matches
    }

    get keysToPrepare (): ReadonlySet<string> {
        return this.files.size === 0 ? this.eligible.keysToIndex : this.refreshKeys
    }

    record (file: PreparedFile, usesPathBuiltins: boolean): void {
        this.files.set(file.key, file)
        // Recheck path shadows and target-specific clear(which(...)) imports.
        // Reserve their place in both maps so refreshed entries stay in scan order.
        const refresh = usesPathBuiltins || file.hasAmbiguousImports || preparedFiles.get(file.codeInfo) !== file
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
'referenceWorkspace' | 'referenceFileCache' | 'fileInfoIndex' | 'trackedView' | 'documentManager' | 'pathResolver' | 'pathSynchronizer'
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

    // Sibling files share the same local shadow probes for this preparation pass.
    const localShadows = new Map<string, boolean>()
    const hasLocalShadow = async (candidate: string): Promise<boolean> => {
        const known = localShadows.get(candidate)
        if (known != null) return known
        const found = entryKeySet.has(canonicalFileKey(candidate)) ||
            await fs.access(candidate).then(() => true, () => false)
        localShadows.set(candidate, found)
        return found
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
                    if (await hasLocalShadow(cand)) {
                        localShadow = true
                        break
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

    // The public navigation scan validates the whole index revision before returning.
    // Keep individual dependencies for class folders and other search modes.
    const useSnapshot = workspace != null && deps.referenceFileCache != null
    const getEntry = (key: string): Readonly<FileIndexEntry> | undefined => {
        if (deps.trackedView == null) return deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (useSnapshot) {
            const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
            if (entry?.codeInfo?.classDefFolder == null) return entry
        }
        return deps.trackedView.getEntryByCanonicalKey(key)
    }

    const record = (file: PreparedFile, usesPathBuiltins: boolean): void => {
        if (workspace != null) {
            workspace.record(file, usesPathBuiltins)
        } else {
            preparedByKey.set(file.key, file)
            if (file.dynamic.runCalls.length > 0 || needsDispatchScan(file)) dispatchFiles.set(file.key, file)
        }
    }

    // Record ready files in scan order until the first file that needs full analysis.
    const remaining: string[] = []
    const requests: ExpressionRequest[] = []
    for (const key of keys) {
        const entry = getEntry(key)
        const ready = entry == null ? undefined : readyFile(key, entry, useSnapshot)
        if (remaining.length === 0 && ready != null) {
            record(ready, false)
            continue
        }
        remaining.push(key)
        if (entry == null || ready != null) continue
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
        const cached = readyFile(key, entry, false)
        if (cached != null) {
            record(cached, false)
            continue
        }
        const sourceIndex = !useSnapshot || entry.normalizedSourceText == null
            ? SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
            : SourceIndex.forNormalizedText(entry, entry.normalizedSourceText)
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
            text: sourceIndex?.text,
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
