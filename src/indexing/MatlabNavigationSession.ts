// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import {
    CancellationToken,
    ErrorCodes,
    Location,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { buildCommittedSource, sameSourceRevision } from './CommittedSource'
import FileInfoIndex, {
    FileIndexEntry,
    FileLifecycleState,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    TrackedFileInfoView
} from './FileInfoIndex'
import {
    CrossFileReferencesDependencies,
    runSingleCrossFileReferencesAttempt
} from './CrossFileReferenceEngine'
import {
    captureWorkspaceAnalysisSnapshot,
    isWorkspaceAnalysisSnapshotUnchanged
} from './WorkspaceAnalysisSnapshot'
import { WorkspaceIndexState } from './WorkspaceIndexer'
import { matchesNamedSelector } from './MatlabSymbolCatalog'
import PhysicalFileAnalysis from './PhysicalFileAnalysis'
import {
    analyzeOutgoingCalls,
    buildCallerQualifiedName,
    classifyCallerKind,
    makeUnsupportedOutgoingResult,
    PreparedOutgoingCaller
} from './OutgoingCallsEngine'
import { findOpenDocumentByUri, getScopeUri } from './MatlabSourceRecovery'
import MatlabRunResolver, { isScriptEntry } from './MatlabRunResolver'
import {
    addDeclarationEntities,
    buildDefinitionFromOutcome,
    buildEntityFromFlattenedNode,
    comparePositions,
    compareRanges,
    materializeExactSymbolEntityForLocation
} from './MatlabDefinitionResolver'
import { NavigationFileBuilder } from './NavigationFileBuilder'
import type { ReferenceRole } from './ReferenceOccurrences'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs } from '../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../lifecycle/MatlabLifecycleManager'
import LifecycleNotificationHelper from '../lifecycle/LifecycleNotificationHelper'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import DefinitionProvider, { DefinitionDependencies } from '../providers/navigation/DefinitionProvider'
import {
    EMPTY_IMPLEMENTATION_DIAGNOSTICS,
    evaluateImplementations,
    ImplementationDependencies,
    implementationImportPolicy
} from './ImplementationEngine'
import PathResolver from '../providers/navigation/PathResolver'
import {
    BoundPositionTarget,
    BoundScriptTarget,
    BoundSymbolTarget,
    createTargetSelectionError,
    encodeReferenceCandidates,
    DefinitionV6Params,
    DefinitionV6Result,
    ImplementationsParams,
    ImplementationsResult,
    ImplementationTarget,
    NamedNavigationSelector,
    NavigationEntitySpec,
    NavigationSourceRecord,
    OutgoingParams,
    OutgoingResult,
    ReferenceOwnerIssue,
    ReferenceSite,
    ReferencesParams,
    ReferencesResult,
    SymbolNavigationEntitySpec,
    WorkspaceLimitation
} from '../providers/navigation/MatlabNavigationProtocol'
import { RequestType, reportTelemetry } from './SymbolSearchService'
import { ActionErrorConditions } from '../logging/TelemetryUtils'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    getAssociatedClassdefUriFromClassFolder,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { areRangesEqual } from '../utils/RangeUtils'

const MAX_CONSISTENCY_ATTEMPTS = 2

export type PhysicalOwnerResolution =
    | { readonly kind: 'entity', readonly entity: NavigationEntitySpec }
    | { readonly kind: 'unresolved', readonly issue: ReferenceOwnerIssue }

/**
 * Shared physical owner attribution for a committed MATLAB file, used by both
 * `matlab/referencesWithStatus` and `matlab/resolveTestImpact`.
 */
export function createPhysicalOwnerResolver (
    canonicalUri: string,
    entry: Readonly<FileIndexEntry>,
    analysis: PhysicalFileAnalysis | undefined
): (range: Range) => PhysicalOwnerResolution {
    if (analysis == null) {
        return () => ({ kind: 'unresolved', issue: 'source_unavailable' })
    }
    const errorInfo = entry.errorInfo
    if (errorInfo != null && errorInfo.trim().length > 0) {
        return () => ({ kind: 'unresolved', issue: 'parse_error' })
    }

    const file = analysis.fileEntity
    const flattened = analysis.symbols
    let callableSymbols: typeof flattened | undefined
    let classSymbols: typeof flattened | undefined
    let sectionSymbols: typeof flattened | undefined
    let boundarySymbols: typeof flattened | undefined

    type OwnerNode = typeof flattened[number] | null
    const resolvedByNode = new Map<OwnerNode, PhysicalOwnerResolution>()
    const ownerFor = (node: OwnerNode): PhysicalOwnerResolution => {
        const existing = resolvedByNode.get(node)
        if (existing != null) {
            return existing
        }
        const entity: NavigationEntitySpec = node == null ? file : buildEntityFromFlattenedNode(canonicalUri, node)
        const resolved: PhysicalOwnerResolution = { kind: 'entity', entity }
        resolvedByNode.set(node, resolved)
        return resolved
    }

    const containsFullRange = (outer: Range, inner: Range): boolean =>
        comparePositions(outer.start, inner.start) <= 0 && comparePositions(inner.end, outer.end) <= 0

    const pickDeepest = <T extends { readonly leaf: { readonly symbol: { readonly range: Range } } }>(
        candidates: readonly T[]
    ): { status: 'unique', item: T } | { status: 'ambiguous' } | { status: 'none' } => {
        if (candidates.length === 0) {
            return { status: 'none' }
        }
        const minimal = candidates.filter(cand =>
            !candidates.some(other =>
                other !== cand &&
                containsFullRange(cand.leaf.symbol.range, other.leaf.symbol.range) &&
                !areRangesEqual(cand.leaf.symbol.range, other.leaf.symbol.range)
            )
        )
        if (minimal.length !== 1) {
            return { status: 'ambiguous' }
        }
        const chosen = minimal[0]
        for (const other of candidates) {
            if (other !== chosen && !containsFullRange(other.leaf.symbol.range, chosen.leaf.symbol.range)) {
                return { status: 'ambiguous' }
            }
        }
        return { status: 'unique', item: chosen }
    }

    return occRange => {
        if (!containsFullRange(file.range, occRange)) {
            return { kind: 'unresolved', issue: 'out_of_bounds' }
        }

        // Priority 1: Deepest enclosing callable (function, method, constructor)
        callableSymbols ??= flattened.filter(f =>
            f.leaf.symbol.kind === SymbolKind.Function ||
            f.leaf.symbol.kind === SymbolKind.Method ||
            f.leaf.symbol.kind === SymbolKind.Constructor
        )
        const callables = callableSymbols.filter(f => containsFullRange(f.leaf.symbol.range, occRange))
        const bestCallable = pickDeepest(callables)
        if (bestCallable.status === 'ambiguous') {
            return { kind: 'unresolved', issue: 'ambiguous_callable' }
        }
        if (bestCallable.status === 'unique') {
            return ownerFor(bestCallable.item)
        }

        classSymbols ??= flattened.filter(f => f.leaf.symbol.kind === SymbolKind.Class)
        const enclosingClasses = classSymbols.filter(f => containsFullRange(f.leaf.symbol.range, occRange))

        // Priority 2: Explicit section for script-level code (never inside a callable or class)
        if (enclosingClasses.length === 0) {
            sectionSymbols ??= flattened.filter(f => f.leaf.symbol.kind === SymbolKind.Module)
            const sections = sectionSymbols.filter(f => containsFullRange(f.leaf.symbol.range, occRange))
            const bestSection = pickDeepest(sections)
            if (bestSection.status === 'ambiguous') {
                return { kind: 'unresolved', issue: 'ambiguous_section' }
            }
            if (bestSection.status === 'unique') {
                return ownerFor(bestSection.item)
            }
        }

        // Priority 3: Enclosing class for class-level code outside a callable
        const bestClass = pickDeepest(enclosingClasses)
        if (bestClass.status === 'ambiguous') {
            return { kind: 'unresolved', issue: 'ambiguous_class' }
        }
        if (bestClass.status === 'unique') {
            return ownerFor(bestClass.item)
        }

        // Priority 4: Actual file ONLY for proven top-level code (reject partial boundary straddles)
        boundarySymbols ??= flattened.filter(f => {
            const k = f.leaf.symbol.kind
            return k === SymbolKind.Function ||
                k === SymbolKind.Method ||
                k === SymbolKind.Constructor ||
                k === SymbolKind.Class ||
                k === SymbolKind.Module
        })
        const straddlesBoundary = boundarySymbols.some(f => {
            const r = f.leaf.symbol.range
            const startIn = isPositionWithinRange(occRange.start, r)
            const endIn = isPositionWithinRange(occRange.end, r)
            return startIn !== endIn
        })
        if (straddlesBoundary) {
            return { kind: 'unresolved', issue: 'boundary_straddle' }
        }

        return ownerFor(null)
    }
}

type ReferenceOwner =
    | { readonly kind: 'entity', readonly entityId: string }
    | { readonly kind: 'unresolved', readonly issue: ReferenceOwnerIssue }

export interface NavigationSessionDependencies extends DefinitionDependencies {
    readonly readDiskBytes?: (fsPath: string) => Promise<Buffer>
    readonly workspaceIndexTimeoutMs?: number
}

interface PinnedFileEntryState {
    analysis?: PhysicalFileAnalysis
    readonly canonicalKey: string
    readonly uri: string
    readonly present: boolean
    readonly lifecycleState?: FileLifecycleState
    readonly generation?: number
    readonly openVersion?: number
    readonly indexedOpenVersion?: number
    readonly status?: FileIndexEntry['status']
    readonly rawByteSha256?: string
    readonly normalizedSourceText?: string
    readonly codeInfo?: MatlabCodeInfo
    readonly associatedClassKey?: string
    readonly associatedClassInfo?: MatlabClassInfo
    readonly classContributionKeys?: readonly string[]
}

function workspaceLimitations (discoveryError: string | undefined, missingReleaseEnv: boolean): WorkspaceLimitation[] {
    const limitations: WorkspaceLimitation[] = []
    if (missingReleaseEnv) limitations.push('release_unavailable')
    if (discoveryError != null) limitations.push('workspace_discovery')
    return limitations
}

function sha256Buffer (buf: Buffer): string {
    return crypto.createHash('sha256').update(buf).digest('hex')
}

function sha256Utf8 (text: string): string {
    return sha256Buffer(Buffer.from(text, 'utf8'))
}

function areSortedArraysEqual (a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) {
        return false
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false
        }
    }
    return true
}

/**
 * Targeted semantic read tracker for a single authoritative navigation attempt.
 *
 * Pins every read dependency on first access (capturing primitive revision fields,
 * committed normalized text, `CodeInfo` object identity, and `@Class` aggregate
 * membership/object identity). Permits first lazy loads of unread dependencies while
 * detecting any mutation or class semantic replacement of already-read dependencies.
 */
export class NavigationReadTracker implements TrackedFileInfoView {
    private readonly pinnedByKey = new Map<string, PinnedFileEntryState>()
    private readonly pinnedClassFolders = new Map<string, { readonly folderUri: string, readonly memberKeys: readonly string[] }>()
    private invalidatedReason: string | null = null

    private readonly boundInputKeys: ReadonlySet<string>

    constructor (
        private readonly fileInfoIndex: FileInfoIndex,
        private readonly pathSynchronizer: PathSynchronizer | undefined,
        private readonly pathResolver: PathResolver,
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly initialPathEpoch: number,
        private readonly initialResolverCacheEpoch: number,
        private readonly initialSessionRevision: string | null,
        boundInputKey?: string | ReadonlySet<string>
    ) {
        if (boundInputKey == null) {
            this.boundInputKeys = new Set()
        } else if (typeof boundInputKey === 'string') {
            this.boundInputKeys = new Set([boundInputKey])
        } else {
            this.boundInputKeys = new Set(boundInputKey)
        }
    }

    private captureEntryState (
        canonicalKey: string,
        uri: string,
        entry: Readonly<FileIndexEntry> | undefined
    ): PinnedFileEntryState {
        if (entry == null) {
            return {
                canonicalKey,
                uri: toCanonicalFileUri(uri),
                present: false
            }
        }
        const classKey = entry.associatedClassKey ??
            (entry.codeInfo?.globalScopeInfo.classScope != null ? entry.canonicalKey : undefined)
        const classInfo = classKey != null ? this.fileInfoIndex.getClassInfo(classKey) : undefined
        const classContributionKeys = classKey != null
            ? this.fileInfoIndex.getClassContributionKeys(classKey).sort()
            : undefined

        return {
            canonicalKey: entry.canonicalKey,
            uri: entry.uri,
            present: true,
            lifecycleState: entry.lifecycleState,
            generation: entry.generation,
            openVersion: entry.openVersion,
            indexedOpenVersion: entry.indexedOpenVersion,
            status: entry.status,
            rawByteSha256: entry.rawByteSha256,
            normalizedSourceText: entry.normalizedSourceText,
            codeInfo: entry.codeInfo,
            associatedClassKey: classKey,
            associatedClassInfo: classInfo,
            classContributionKeys
        }
    }

    private statesMatch (pinned: PinnedFileEntryState, current: PinnedFileEntryState): boolean {
        if (pinned.canonicalKey !== current.canonicalKey || pinned.present !== current.present) {
            return false
        }
        if (!pinned.present) {
            return true
        }
        if (
            pinned.lifecycleState !== current.lifecycleState ||
            pinned.generation !== current.generation ||
            pinned.openVersion !== current.openVersion ||
            pinned.indexedOpenVersion !== current.indexedOpenVersion ||
            pinned.status !== current.status ||
            pinned.rawByteSha256 !== current.rawByteSha256 ||
            pinned.normalizedSourceText !== current.normalizedSourceText ||
            pinned.codeInfo !== current.codeInfo ||
            pinned.associatedClassKey !== current.associatedClassKey ||
            pinned.associatedClassInfo !== current.associatedClassInfo
        ) {
            return false
        }
        if (pinned.classContributionKeys != null || current.classContributionKeys != null) {
            if (pinned.classContributionKeys == null || current.classContributionKeys == null) {
                return false
            }
            if (!areSortedArraysEqual(pinned.classContributionKeys, current.classContributionKeys)) {
                return false
            }
        }
        return true
    }

    private pinOrVerifyKey (canonicalKey: string, uri: string): Readonly<FileIndexEntry> | undefined {
        const currentEntry = this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
        const currentState = this.captureEntryState(canonicalKey, uri, currentEntry)
        const existing = this.pinnedByKey.get(canonicalKey)
        if (existing == null) {
            this.pinnedByKey.set(canonicalKey, currentState)
            if (currentEntry?.codeInfo?.classDefFolder != null) {
                this.recordClassFolderDependency(currentEntry.codeInfo.classDefFolder)
            }
            return currentEntry
        }
        if (!this.statesMatch(existing, currentState)) {
            this.invalidatedReason = `Pinned semantic dependency changed for ${existing.uri}.`
        }
        return currentEntry
    }

    getEntry (uri: string): Readonly<FileIndexEntry> | undefined {
        const canonicalUri = toCanonicalFileUri(uri)
        return this.pinOrVerifyKey(canonicalFileKey(canonicalUri), canonicalUri)
    }

    getEntryByCanonicalKey (canonicalKey: string): Readonly<FileIndexEntry> | undefined {
        return this.pinOrVerifyKey(canonicalKey, canonicalKey)
    }

    getCodeInfo (uri: string): MatlabCodeInfo | undefined {
        const entry = this.getEntry(uri)
        return entry?.status === 'ok' ? entry.codeInfo : undefined
    }

    getPhysicalFile (uri: string): PhysicalFileAnalysis | undefined {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        this.pinOrVerifyKey(key, canonicalUri)
        const pinned = this.pinnedByKey.get(key)
        if (pinned?.status !== 'ok' || pinned.codeInfo == null || pinned.normalizedSourceText == null) return undefined
        pinned.analysis ??= new PhysicalFileAnalysis(pinned.codeInfo, pinned.normalizedSourceText)
        return pinned.analysis
    }

    recordClassFolderDependency (classDefFolderUri: string): void {
        const canonicalFolder = toCanonicalFileUri(classDefFolderUri)
        const folderKey = canonicalFileKey(canonicalFolder)
        const memberKeys = this.collectFolderMemberKeys(canonicalFolder)
        const existing = this.pinnedClassFolders.get(folderKey)
        if (existing == null) {
            this.pinnedClassFolders.set(folderKey, { folderUri: canonicalFolder, memberKeys })
            // Also pin every member currently in the class folder so sibling edits invalidate
            for (const memberKey of memberKeys) {
                const entry = this.fileInfoIndex.getEntryByCanonicalKey(memberKey)
                if (entry != null && !this.pinnedByKey.has(memberKey)) {
                    this.pinnedByKey.set(memberKey, this.captureEntryState(memberKey, entry.uri, entry))
                }
            }
        } else if (!areSortedArraysEqual(existing.memberKeys, memberKeys)) {
            this.invalidatedReason = `Class folder membership changed for ${canonicalFolder}.`
        }
    }

    getClassFolderEntries (classDefFolderUri: string): ReadonlyArray<Readonly<FileIndexEntry>> {
        this.recordClassFolderDependency(classDefFolderUri)
        const canonicalFolder = toCanonicalFileUri(classDefFolderUri)
        const folderKey = canonicalFileKey(canonicalFolder)
        const pinned = this.pinnedClassFolders.get(folderKey)
        if (pinned == null) {
            return []
        }
        const entries: Array<Readonly<FileIndexEntry>> = []
        for (const memberKey of pinned.memberKeys) {
            const entry = this.getEntryByCanonicalKey(memberKey)
            if (entry != null) {
                entries.push(entry)
            }
        }
        return entries
    }

    private collectFolderMemberKeys (canonicalFolderUri: string): string[] {
        const folder = prepareCanonicalFolderKey(canonicalFolderUri)
        const keys: string[] = []
        for (const entry of this.fileInfoIndex.getEntriesWithinFolder(folder)) {
            keys.push(entry.canonicalKey)
        }
        return keys.sort()
    }

    private boundInputOwnStateChanged (pinned: PinnedFileEntryState, current: PinnedFileEntryState): boolean {
        return pinned.present !== current.present ||
            pinned.lifecycleState !== current.lifecycleState ||
            pinned.generation !== current.generation ||
            pinned.openVersion !== current.openVersion ||
            pinned.indexedOpenVersion !== current.indexedOpenVersion ||
            pinned.rawByteSha256 !== current.rawByteSha256 ||
            pinned.normalizedSourceText !== current.normalizedSourceText
    }

    checkConsistency (): { consistent: true } | { consistent: false, kind: 'bound_input' | 'dependency', reason: string } {
        // Check ALL bound input own lifecycle/generation/source changes first (terminal, never retried)
        for (const boundKey of this.boundInputKeys) {
            const pinnedInput = this.pinnedByKey.get(boundKey)
            if (pinnedInput != null) {
                const entry = this.fileInfoIndex.getEntryByCanonicalKey(boundKey)
                const currentInput = this.captureEntryState(boundKey, pinnedInput.uri, entry)
                if (this.boundInputOwnStateChanged(pinnedInput, currentInput)) {
                    return {
                        consistent: false,
                        kind: 'bound_input',
                        reason: `Bound input "${pinnedInput.uri}" underwent a lifecycle or source transition during analysis.`
                    }
                }
            }
        }

        if (this.invalidatedReason != null) {
            return { consistent: false, kind: 'dependency', reason: this.invalidatedReason }
        }

        const currentPathEpoch = this.pathSynchronizer?.getPathEpoch() ?? 0
        if (currentPathEpoch !== this.initialPathEpoch) {
            return { consistent: false, kind: 'dependency', reason: `MATLAB path epoch changed (${this.initialPathEpoch} -> ${currentPathEpoch}).` }
        }

        const currentResolverEpoch = typeof this.pathResolver.getCacheEpoch === 'function'
            ? this.pathResolver.getCacheEpoch()
            : this.initialResolverCacheEpoch
        if (currentResolverEpoch !== this.initialResolverCacheEpoch) {
            return {
                consistent: false,
                kind: 'dependency',
                reason: `PathResolver cache epoch changed (${this.initialResolverCacheEpoch} -> ${currentResolverEpoch}).`
            }
        }

        const currentSessionRevision = typeof this.matlabLifecycleManager.getEstablishedSessionRevision === 'function'
            ? this.matlabLifecycleManager.getEstablishedSessionRevision()
            : null
        if (currentSessionRevision !== this.initialSessionRevision) {
            return {
                consistent: false,
                kind: 'dependency',
                reason: `Established MATLAB session changed (${String(this.initialSessionRevision)} -> ${String(currentSessionRevision)}).`
            }
        }

        for (const [key, pinned] of this.pinnedByKey.entries()) {
            const current = this.captureEntryState(key, pinned.uri, this.fileInfoIndex.getEntryByCanonicalKey(key))
            if (!this.statesMatch(pinned, current)) {
                return {
                    consistent: false,
                    kind: 'dependency',
                    reason: `Pinned semantic dependency changed before return for ${pinned.uri}.`
                }
            }
        }

        for (const { folderUri, memberKeys: pinnedMembers } of this.pinnedClassFolders.values()) {
            const currentMembers = this.collectFolderMemberKeys(folderUri)
            if (!areSortedArraysEqual(pinnedMembers, currentMembers)) {
                return {
                    consistent: false,
                    kind: 'dependency',
                    reason: `Class folder membership changed before return for ${folderUri}.`
                }
            }
        }

        return { consistent: true }
    }
}

class BoundInputStaleError extends Error {
    constructor (message: string) {
        super(message)
        this.name = 'BoundInputStaleError'
    }
}

export class ConsistencyInvalidatedError extends Error {
    constructor (message: string) {
        super(message)
        this.name = 'ConsistencyInvalidatedError'
    }
}

class UnverifiedResultError extends Error {}

class SourcePreparationError extends Error {
    constructor (readonly code: number, message: string) {
        super(message)
    }
}

interface PreparedSource {
    readonly canonicalUri: string
    readonly openDoc: TextDocument | null
    readonly entry: Readonly<FileIndexEntry>
    readonly syncedClassFolders: string[]
}

interface TrackedSource {
    readonly pathEpoch: number
    readonly tracker: NavigationReadTracker
    readonly entry: Readonly<FileIndexEntry>
}

/** Keep the original editor lifecycle across preparation, analysis and the single dependency retry. */
class BoundSourceGuard {
    private readonly source: NavigationSourceRecord
    private readonly canonicalUri: string
    private readonly lastClosedGeneration?: number
    private generation?: number
    private readonly readDiskBytes: (fsPath: string) => Promise<Buffer>
    private initialSessionRevision: string | null = null
    private readonly validators: Array<() => void> = []
    private tracker?: NavigationReadTracker

    constructor (
        private readonly deps: NavigationSessionDependencies,
        private readonly target: BoundSymbolTarget | BoundScriptTarget,
        private readonly documents: TextDocuments<TextDocument>,
        private readonly cancellationToken?: CancellationToken
    ) {
        this.source = target.source
        this.canonicalUri = toCanonicalFileUri(this.source.uri)
        const initial = deps.fileInfoIndex.getEntry(this.canonicalUri)
        this.lastClosedGeneration = initial?.lastClosedGeneration
        // Pin a matching disk entry immediately. A missing or stale cache still needs its first refresh.
        if (initial != null && (initial.lifecycleState === 'open' ||
            (this.source.lifecycleState === 'closed' && initial.status === 'ok' && initial.rawByteSha256 === this.source.rawByteSha256))) {
            this.generation = initial.generation
        }
        this.readDiskBytes = deps.readDiskBytes ?? (async fsPath => await fs.readFile(fsPath))
    }

    beginSession (): void {
        this.initialSessionRevision = this.deps.matlabLifecycleManager.getEstablishedSessionRevision?.() ?? null
    }

    throwIfCancelled (): void {
        if (this.cancellationToken?.isCancellationRequested === true) {
            throw new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.')
        }
    }

    private assertCurrent (): void {
        this.throwIfCancelled()
        const entry = this.deps.fileInfoIndex.getEntry(this.canonicalUri)
        if (entry?.lastClosedGeneration !== this.lastClosedGeneration ||
            (this.generation != null && entry?.generation !== this.generation) ||
            (entry != null && entry.lifecycleState !== this.source.lifecycleState)) {
            throw new BoundInputStaleError('Bound document underwent a lifecycle transition: ' + this.canonicalUri)
        }
    }

    onValidate (validate: () => void): void {
        this.validators.push(validate)
    }

    async run<T, R> (execute: BoundAnalysis<T>, finalize: (value: T) => R): Promise<R> {
        for (let attempt = 1; ; attempt++) {
            this.validators.length = 0
            this.tracker = undefined
            try {
                this.assertCurrent()
                this.beginSession()
                return await this.executeAttempt(execute, finalize)
            } catch (error) {
                if (error instanceof ConsistencyInvalidatedError && attempt < MAX_CONSISTENCY_ATTEMPTS) continue
                if (error instanceof BoundInputStaleError || error instanceof ConsistencyInvalidatedError) {
                    throw new ResponseError(LSPErrorCodes.ContentModified, error.message)
                }
                if (error instanceof UnverifiedResultError) throw new ResponseError(LSPErrorCodes.RequestFailed, error.message)
                if (error instanceof SourcePreparationError) throw new ResponseError(error.code, error.message)
                throw error
            }
        }
    }

    private async executeAttempt<T, R> (execute: BoundAnalysis<T>, finalize: (value: T) => R): Promise<R> {
        let outcome: { result: T } | { error: unknown }
        try {
            outcome = { result: await execute(this) }
        } catch (error) {
            // Recheck source-dependent failures only. Cancellation and unrelated errors must pass through.
            const reason = error instanceof ResponseError && error.code === LSPErrorCodes.RequestFailed
                ? error.data?.reason
                : undefined
            if (!(error instanceof UnverifiedResultError || error instanceof SourcePreparationError ||
                error instanceof ConsistencyInvalidatedError) &&
                reason !== 'target_not_found' && reason !== 'target_ambiguous' && reason !== 'target_incomplete') {
                throw error
            }
            outcome = { error }
        }

        // A stale source takes precedence over a dependency change, even on early exits.
        await this.verifyLiveSource()
        this.assertCurrent()
        const check = this.tracker?.checkConsistency()
        if (check != null && !check.consistent && check.kind === 'bound_input') {
            throw new BoundInputStaleError(check.reason)
        }
        if (check != null && !check.consistent) throw new ConsistencyInvalidatedError(check.reason)
        for (const validate of this.validators) validate()
        if ('error' in outcome) throw outcome.error
        this.throwIfCancelled()
        return finalize(outcome.result)
    }

    async prepare (): Promise<PreparedSource> {
        const canonicalUri = this.canonicalUri
        const openDoc = await this.verifyLiveSource()
        this.assertCurrent()
        try {
            const syncedClassFolders = await this.prepareBoundIndex(canonicalUri, this.source, openDoc, this.documents)
            await this.verifyLiveSource()
            this.assertCurrent()
            const entry = this.deps.fileInfoIndex.getEntry(canonicalUri)
            this.verifyCommittedEntryMatchesBoundSource(entry, this.source)
            this.generation = entry.generation
            return { canonicalUri, openDoc, entry, syncedClassFolders }
        } catch (error) {
            if (this.target.kind === 'name' && error instanceof SourcePreparationError) {
                throw createTargetSelectionError('target_incomplete', 'Cannot establish a unique target in ' + canonicalUri + '.', {
                    failedFiles: [{ uri: canonicalUri, reason: error.message }]
                })
            }
            throw error
        }
    }

    async track (): Promise<TrackedSource> {
        const { fileInfoIndex, pathSynchronizer, pathResolver, matlabLifecycleManager } = this.deps
        this.throwIfCancelled()
        let pathEpoch: number
        try {
            pathEpoch = await pathSynchronizer?.ensurePathReady?.() ?? pathSynchronizer?.getPathEpoch() ?? 0
        } catch (error) {
            if (error instanceof ResponseError) throw error
            throw new ResponseError(ErrorCodes.InternalError, 'MATLAB path synchronization failed: ' + String(error))
        }
        // A disk write during path synchronization can precede its file watcher event.
        await this.verifyLiveSource()
        this.assertCurrent()
        const tracker = new NavigationReadTracker(
            fileInfoIndex, pathSynchronizer, pathResolver, matlabLifecycleManager,
            pathEpoch, pathResolver.getCacheEpoch?.() ?? 0, this.initialSessionRevision,
            canonicalFileKey(this.canonicalUri)
        )
        this.tracker = tracker
        const entry = tracker.getEntry(this.canonicalUri)
        this.verifyCommittedEntryMatchesBoundSource(entry, this.source)
        return { pathEpoch, tracker, entry }
    }

    private async verifyLiveSource (): Promise<TextDocument | null> {
        this.throwIfCancelled()
        const source = this.source
        const documentManager = this.documents
        const canonicalUri = toCanonicalFileUri(source.uri)
        const openDoc = findOpenDocumentByUri(documentManager, canonicalUri)

        if (source.lifecycleState === 'open') {
            if (openDoc == null) {
                throw new BoundInputStaleError(
                    `Bound open document "${canonicalUri}" is currently closed.`
                )
            }
            if (openDoc.version !== source.openVersion) {
                throw new BoundInputStaleError(
                    `Bound open document "${canonicalUri}" version mismatch: expected ${source.openVersion}, got ${openDoc.version}.`
                )
            }
            const actualSha = sha256Utf8(openDoc.getText())
            if (actualSha !== source.textUtf8Sha256) {
                throw new BoundInputStaleError(
                    `Bound open document "${canonicalUri}" text digest mismatch at version ${openDoc.version}.`
                )
            }
            return openDoc
        }

        // Closed input must remain closed
        if (openDoc != null) {
            throw new BoundInputStaleError(
                `Bound closed file "${canonicalUri}" is currently open in the editor.`
            )
        }
        const fsPath = tryGetNormalizedFsPath(canonicalUri)
        if (fsPath == null) {
            throw new BoundInputStaleError(`Bound closed file URI is not a local filesystem path: "${canonicalUri}".`)
        }
        let rawBytes: Buffer
        try {
            rawBytes = await this.readDiskBytes(fsPath)
        } catch (err) {
            throw new BoundInputStaleError(
                `Bound closed file "${canonicalUri}" could not be read from disk: ${String(err)}`
            )
        }
        const actualSha = sha256Buffer(rawBytes)
        if (actualSha !== source.rawByteSha256) {
            throw new BoundInputStaleError(
                `Bound closed file "${canonicalUri}" disk byte digest mismatch.`
            )
        }
        return null
    }

    /**
     * Verifies that the committed `FileIndexEntry` describes the exact bound `source` record.
     */
    private verifyCommittedEntryMatchesBoundSource (
        entry: Readonly<FileIndexEntry> | undefined,
        source: NavigationSourceRecord
    ): asserts entry is Readonly<FileIndexEntry> {
        const canonicalUri = toCanonicalFileUri(source.uri)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
            if (entry?.status === 'error') {
                throw new SourcePreparationError(
                    ErrorCodes.InternalError,
                    entry.errorInfo ?? `Failed to index target file "${canonicalUri}".`
                )
            }
            const detail = entry?.status === 'skippedSizeLimit'
                ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                : (entry?.errorInfo ?? `Target file "${canonicalUri}" lacks committed parse evidence.`)
            throw new SourcePreparationError(LSPErrorCodes.RequestFailed, detail)
        }

        const record = buildCommittedSource(entry, canonicalFileKey(canonicalUri))
        if (record == null) {
            throw new SourcePreparationError(
                LSPErrorCodes.RequestFailed,
                `Target file "${canonicalUri}" lacks valid committed source evidence.`
            )
        }

        if (!sameSourceRevision(record, source)) {
            throw new BoundInputStaleError(
                `Committed parse entry for "${canonicalUri}" does not match bound ${source.lifecycleState} source revision.`
            )
        }
    }

    private async prepareBoundIndex (
        canonicalUri: string,
        source: NavigationSourceRecord,
        openDoc: TextDocument | null,
        documentManager: TextDocuments<TextDocument>
    ): Promise<string[]> {
        // Drain pending watched-file mutations
        if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.awaitPendingMutations === 'function') {
            await this.deps.workspaceIndexer.awaitPendingMutations()
        }

        // Prepare using the target's actual lifecycle
        if (source.lifecycleState === 'open') {
            if (openDoc == null) {
                throw new BoundInputStaleError(`Bound open document "${canonicalUri}" closed before preparation.`)
            }
            const flushed = typeof this.deps.documentIndexer.ensureDocumentParsed === 'function'
                ? await this.deps.documentIndexer.ensureDocumentParsed(openDoc)
                : await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(openDoc)
            if (!flushed) {
                const entryAfter = this.deps.fileInfoIndex.getEntry(canonicalUri)
                if (entryAfter?.status === 'skippedSizeLimit') {
                    throw new SourcePreparationError(
                        LSPErrorCodes.RequestFailed,
                        `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                    )
                }
                throw new SourcePreparationError(
                    ErrorCodes.InternalError,
                    entryAfter?.errorInfo ?? `Failed to index bound open document "${canonicalUri}".`
                )
            }
        } else {
            // Closed input remains closed; refresh from disk only if committed entry doesn't already match
            const existing = this.deps.fileInfoIndex.getEntry(canonicalUri)
            const existingRecord = buildCommittedSource(existing, canonicalFileKey(canonicalUri))
            const alreadyMatched = existingRecord != null && sameSourceRevision(existingRecord, source)

            if (!alreadyMatched) {
                if (typeof this.deps.indexer.ensureClosedFileIndexedFromDisk === 'function') {
                    const idxRes = await this.deps.indexer.ensureClosedFileIndexedFromDisk(canonicalUri)
                    if (idxRes.status === 'stale') {
                        throw new BoundInputStaleError(
                            `Bound closed file "${canonicalUri}" changed concurrently while indexing.`
                        )
                    }
                    if (idxRes.status === 'skippedSizeLimit') {
                        throw new SourcePreparationError(
                            LSPErrorCodes.RequestFailed,
                            `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                        )
                    }
                    if (idxRes.status !== 'ok') {
                        throw new SourcePreparationError(
                            ErrorCodes.InternalError,
                            `Failed to index bound closed file "${canonicalUri}" (status: ${idxRes.status}).`
                        )
                    }
                } else if (typeof this.deps.indexer.indexFileFromDisk === 'function') {
                    await this.deps.indexer.indexFileFromDisk(canonicalUri)
                } else if (typeof this.deps.indexer.indexFile === 'function') {
                    await this.deps.indexer.indexFile(canonicalUri)
                }
            }
        }

        // Flush other open documents so cross-file references to open editors are up to date
        if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
        } else if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsIndexed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
        }

        // Ensure @Class siblings for the target itself if inside an @Class folder
        const entryBeforeSiblings = this.deps.fileInfoIndex.getEntry(canonicalUri)
        const classDefFolder = entryBeforeSiblings?.codeInfo?.classDefFolder ?? (() => {
            const assoc = getAssociatedClassdefUriFromClassFolder(canonicalUri)
            if (assoc == null) {
                return undefined
            }
            const assocFs = tryGetNormalizedFsPath(assoc)
            return assocFs != null ? toCanonicalFileUri(dirnameNormalizedPath(assocFs)) : undefined
        })()
        const syncedClassFolders: string[] = []
        if (classDefFolder != null) {
            if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.indexClassFolderSiblings === 'function') {
                await this.deps.workspaceIndexer.indexClassFolderSiblings(classDefFolder, { doNotJoinActiveWorkspaceScan: true })
            } else if (typeof this.deps.indexer.indexFolders === 'function') {
                await this.deps.indexer.indexFolders([classDefFolder])
            }
            syncedClassFolders.push(classDefFolder)
        }

        return syncedClassFolders
    }
}

export interface PreparedMultiSeedFile {
    readonly sourceId: number
    readonly canonicalUri: string
    readonly fileKey: string
    readonly source: NavigationSourceRecord
    readonly status: 'ok' | 'failed' | 'skippedSizeLimit'
    readonly entry?: Readonly<FileIndexEntry>
}

interface MultiSourceBindingState {
    readonly sourceId: number
    readonly source: NavigationSourceRecord
    readonly canonicalUri: string
    readonly fileKey: string
    readonly lastClosedGeneration?: number
    generation?: number
    settledTerminal: boolean
}

/**
 * Multi-source consistency guard owning one set of bound seed revisions across
 * preparation, analysis, and at most one dependency-change retry.
 *
 * Unlike single-target `BoundSourceGuard`, committed seed parse errors or size-limit
 * skips (whose live revision still matches the submitted source) are surfaced per seed
 * so healthy sibling seeds in the same batch still run; any revision or lifecycle drift
 * on any submitted seed ends immediately with `ContentModified`.
 */
export class MultiBoundSourceGuard {
    private readonly bindings: MultiSourceBindingState[]
    private readonly readDiskBytes: (fsPath: string) => Promise<Buffer>
    private initialSessionRevision: string | null = null
    private readonly validators: Array<() => void> = []
    private tracker?: NavigationReadTracker

    constructor (
        private readonly deps: NavigationSessionDependencies,
        sources: readonly NavigationSourceRecord[],
        private readonly documents: TextDocuments<TextDocument>,
        private readonly cancellationToken?: CancellationToken
    ) {
        this.bindings = sources.map((source, sourceId) => {
            const canonicalUri = toCanonicalFileUri(source.uri)
            const fileKey = canonicalFileKey(canonicalUri)
            const initial = deps.fileInfoIndex.getEntry(canonicalUri)
            const lastClosedGeneration = initial?.lastClosedGeneration
            let generation: number | undefined
            if (initial != null && initial.status === 'ok' && (
                initial.lifecycleState === 'open' ||
                (source.lifecycleState === 'closed' && initial.rawByteSha256 === source.rawByteSha256)
            )) {
                generation = initial.generation
            }
            return {
                sourceId,
                source,
                canonicalUri,
                fileKey,
                lastClosedGeneration,
                generation,
                settledTerminal: false
            }
        })
        this.readDiskBytes = deps.readDiskBytes ?? (async fsPath => await fs.readFile(fsPath))
    }

    beginSession (): void {
        this.initialSessionRevision = this.deps.matlabLifecycleManager.getEstablishedSessionRevision?.() ?? null
    }

    throwIfCancelled (): void {
        if (this.cancellationToken?.isCancellationRequested === true) {
            throw new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.')
        }
    }

    onValidate (validate: () => void): void {
        this.validators.push(validate)
    }

    private assertAllCurrent (): void {
        this.throwIfCancelled()
        for (const binding of this.bindings) {
            const entry = this.deps.fileInfoIndex.getEntry(binding.canonicalUri)
            if (entry?.lastClosedGeneration !== binding.lastClosedGeneration ||
                (binding.generation != null && entry?.generation !== binding.generation) ||
                (entry != null && entry.lifecycleState !== binding.source.lifecycleState)) {
                throw new BoundInputStaleError('Bound document underwent a lifecycle transition: ' + binding.canonicalUri)
            }
        }
    }

    private async verifyLiveOne (binding: MultiSourceBindingState): Promise<TextDocument | null> {
        this.throwIfCancelled()
        const { source, canonicalUri } = binding
        const openDoc = findOpenDocumentByUri(this.documents, canonicalUri)

        if (source.lifecycleState === 'open') {
            if (openDoc == null) {
                throw new BoundInputStaleError(`Bound open document "${canonicalUri}" is currently closed.`)
            }
            if (openDoc.version !== source.openVersion) {
                throw new BoundInputStaleError(
                    `Bound open document "${canonicalUri}" version mismatch: expected ${source.openVersion}, got ${openDoc.version}.`
                )
            }
            if (sha256Utf8(openDoc.getText()) !== source.textUtf8Sha256) {
                throw new BoundInputStaleError(
                    `Bound open document "${canonicalUri}" text digest mismatch at version ${openDoc.version}.`
                )
            }
            return openDoc
        }

        if (openDoc != null) {
            throw new BoundInputStaleError(`Bound closed file "${canonicalUri}" is currently open in the editor.`)
        }
        const fsPath = tryGetNormalizedFsPath(canonicalUri)
        if (fsPath == null) {
            throw new BoundInputStaleError(`Bound closed file URI is not a local filesystem path: "${canonicalUri}".`)
        }
        let rawBytes: Buffer
        try {
            rawBytes = await this.readDiskBytes(fsPath)
        } catch (err) {
            throw new BoundInputStaleError(`Bound closed file "${canonicalUri}" could not be read from disk: ${String(err)}`)
        }
        if (sha256Buffer(rawBytes) !== source.rawByteSha256) {
            throw new BoundInputStaleError(`Bound closed file "${canonicalUri}" disk byte digest mismatch.`)
        }
        return null
    }

    private async verifyAllLiveSources (): Promise<Map<string, TextDocument | null>> {
        const docs = new Map<string, TextDocument | null>()
        for (const binding of this.bindings) {
            docs.set(binding.fileKey, await this.verifyLiveOne(binding))
        }
        return docs
    }

    async prepareAllSources (): Promise<PreparedMultiSeedFile[]> {
        if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.awaitPendingMutations === 'function') {
            await this.deps.workspaceIndexer.awaitPendingMutations()
        }
        const openDocs = await this.verifyAllLiveSources()
        this.assertAllCurrent()

        const classFoldersToSync = new Set<string>()
        for (const binding of this.bindings) {
            this.throwIfCancelled()
            const { source, canonicalUri, fileKey } = binding
            const openDoc = openDocs.get(fileKey) ?? null

            if (source.lifecycleState === 'open') {
                if (openDoc == null) {
                    throw new BoundInputStaleError(`Bound open document "${canonicalUri}" closed before preparation.`)
                }
                const existingOpen = this.deps.fileInfoIndex.getEntry(canonicalUri)
                const alreadySettledOpenTerminal = binding.settledTerminal &&
                    existingOpen != null &&
                    existingOpen.lifecycleState === 'open' &&
                    (existingOpen.status === 'error' || existingOpen.status === 'skippedSizeLimit')
                if (!alreadySettledOpenTerminal) {
                    if (typeof this.deps.documentIndexer.ensureDocumentParsed === 'function') {
                        await this.deps.documentIndexer.ensureDocumentParsed(openDoc)
                    } else {
                        await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(openDoc)
                    }
                }
            } else {
                const existing = this.deps.fileInfoIndex.getEntry(canonicalUri)
                const existingRecord = buildCommittedSource(existing, fileKey)
                const alreadyMatched = existingRecord != null && sameSourceRevision(existingRecord, source)
                const alreadySettledTerminal = binding.settledTerminal &&
                    existing != null &&
                    existing.lifecycleState === 'closed' &&
                    (existing.status === 'error' || existing.status === 'skippedSizeLimit')
                if (!alreadyMatched && !alreadySettledTerminal) {
                    if (typeof this.deps.indexer.ensureClosedFileIndexedFromDisk === 'function') {
                        const idxRes = await this.deps.indexer.ensureClosedFileIndexedFromDisk(canonicalUri)
                        if (idxRes.status === 'stale') {
                            throw new BoundInputStaleError(`Bound closed file "${canonicalUri}" changed concurrently while indexing.`)
                        }
                    } else if (typeof this.deps.indexer.indexFileFromDisk === 'function') {
                        await this.deps.indexer.indexFileFromDisk(canonicalUri)
                    } else if (typeof this.deps.indexer.indexFile === 'function') {
                        await this.deps.indexer.indexFile(canonicalUri)
                    }
                }
            }

            const entryAfter = this.deps.fileInfoIndex.getEntry(canonicalUri)
            const classDefFolder = entryAfter?.codeInfo?.classDefFolder ?? (() => {
                const assoc = getAssociatedClassdefUriFromClassFolder(canonicalUri)
                if (assoc == null) return undefined
                const assocFs = tryGetNormalizedFsPath(assoc)
                return assocFs != null ? toCanonicalFileUri(dirnameNormalizedPath(assocFs)) : undefined
            })()
            if (classDefFolder != null) {
                classFoldersToSync.add(classDefFolder)
            }
        }

        for (const classDefFolder of classFoldersToSync) {
            this.throwIfCancelled()
            if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.indexClassFolderSiblings === 'function') {
                await this.deps.workspaceIndexer.indexClassFolderSiblings(classDefFolder, { doNotJoinActiveWorkspaceScan: true })
            } else if (typeof this.deps.indexer.indexFolders === 'function') {
                await this.deps.indexer.indexFolders([classDefFolder])
            }
        }

        await this.verifyAllLiveSources()
        this.assertAllCurrent()

        const results: PreparedMultiSeedFile[] = []
        for (const binding of this.bindings) {
            const entry = this.deps.fileInfoIndex.getEntry(binding.canonicalUri)
            if (entry?.status === 'ok') {
                binding.generation = entry.generation
            } else if (entry?.status === 'error' || entry?.status === 'skippedSizeLimit') {
                binding.settledTerminal = true
            }
            if (entry?.status === 'skippedSizeLimit') {
                results.push({
                    sourceId: binding.sourceId,
                    canonicalUri: binding.canonicalUri,
                    fileKey: binding.fileKey,
                    source: binding.source,
                    status: 'skippedSizeLimit',
                    entry
                })
                continue
            }
            if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
                results.push({
                    sourceId: binding.sourceId,
                    canonicalUri: binding.canonicalUri,
                    fileKey: binding.fileKey,
                    source: binding.source,
                    status: 'failed',
                    entry
                })
                continue
            }
            const record = buildCommittedSource(entry, binding.fileKey)
            if (record == null) {
                results.push({
                    sourceId: binding.sourceId,
                    canonicalUri: binding.canonicalUri,
                    fileKey: binding.fileKey,
                    source: binding.source,
                    status: 'failed',
                    entry
                })
                continue
            }
            if (!sameSourceRevision(record, binding.source)) {
                throw new BoundInputStaleError(
                    `Committed parse entry for "${binding.canonicalUri}" does not match bound ${binding.source.lifecycleState} source revision.`
                )
            }
            results.push({
                sourceId: binding.sourceId,
                canonicalUri: binding.canonicalUri,
                fileKey: binding.fileKey,
                source: binding.source,
                status: 'ok',
                entry
            })
        }

        return results
    }

    async createTracker (pathEpoch: number, prepared: readonly PreparedMultiSeedFile[]): Promise<NavigationReadTracker> {
        // Re-verify all bound live sources after workspace settlement and path synchronization.
        await this.verifyAllLiveSources()
        this.assertAllCurrent()
        const boundKeys = new Set(this.bindings.map(b => b.fileKey))
        const tracker = new NavigationReadTracker(
            this.deps.fileInfoIndex,
            this.deps.pathSynchronizer,
            this.deps.pathResolver,
            this.deps.matlabLifecycleManager,
            pathEpoch,
            this.deps.pathResolver.getCacheEpoch?.() ?? 0,
            this.initialSessionRevision,
            boundKeys
        )
        this.tracker = tracker
        for (const item of prepared) {
            const entry = tracker.getEntry(item.canonicalUri)
            if (item.status === 'ok') {
                const record = buildCommittedSource(entry, item.fileKey)
                if (record == null || !sameSourceRevision(record, item.source)) {
                    throw new BoundInputStaleError(
                        `Committed parse entry for "${item.canonicalUri}" does not match bound ${item.source.lifecycleState} source revision.`
                    )
                }
            }
        }
        return tracker
    }

    async run<T, R> (
        execute: (guard: MultiBoundSourceGuard) => Promise<T>,
        finalize: (value: T) => R
    ): Promise<R> {
        for (let attempt = 1; ; attempt++) {
            this.validators.length = 0
            this.tracker = undefined
            try {
                this.assertAllCurrent()
                this.beginSession()
                return await this.executeAttempt(execute, finalize)
            } catch (error) {
                if (error instanceof ConsistencyInvalidatedError && attempt < MAX_CONSISTENCY_ATTEMPTS) continue
                if (error instanceof BoundInputStaleError || error instanceof ConsistencyInvalidatedError) {
                    throw new ResponseError(LSPErrorCodes.ContentModified, error.message)
                }
                if (error instanceof UnverifiedResultError) throw new ResponseError(LSPErrorCodes.RequestFailed, error.message)
                if (error instanceof SourcePreparationError) throw new ResponseError(error.code, error.message)
                throw error
            }
        }
    }

    private async executeAttempt<T, R> (
        execute: (guard: MultiBoundSourceGuard) => Promise<T>,
        finalize: (value: T) => R
    ): Promise<R> {
        let outcome: { result: T } | { error: unknown }
        try {
            outcome = { result: await execute(this) }
        } catch (error) {
            if (!(error instanceof UnverifiedResultError || error instanceof SourcePreparationError ||
                error instanceof ConsistencyInvalidatedError)) {
                throw error
            }
            outcome = { error }
        }

        // Any bound seed change takes precedence over a simultaneous dependency change.
        await this.verifyAllLiveSources()
        this.assertAllCurrent()
        const check = this.tracker?.checkConsistency()
        if (check != null && !check.consistent && check.kind === 'bound_input') {
            throw new BoundInputStaleError(check.reason)
        }
        if (check != null && !check.consistent) throw new ConsistencyInvalidatedError(check.reason)
        for (const validate of this.validators) validate()
        if ('error' in outcome) throw outcome.error
        this.throwIfCancelled()
        return finalize(outcome.result)
    }
}

export interface BoundAnalysisOptions {
    readonly cancellationToken?: CancellationToken
    readonly onAttempt?: () => void
}

export type BoundAnalysisAttempt = Pick<BoundSourceGuard, 'beginSession' | 'prepare' | 'track' | 'onValidate' | 'throwIfCancelled'>

type BoundAnalysis<T> = (attempt: BoundAnalysisAttempt) => Promise<T>

export default class MatlabNavigationSession {
    constructor (
        private readonly deps: NavigationSessionDependencies,
        private readonly definitionProvider?: DefinitionProvider
    ) {}

    /** Keep one target revision while retrying changes to its dependencies. */
    runBoundAnalysis<T> (
        target: BoundSymbolTarget | BoundScriptTarget,
        documentManager: TextDocuments<TextDocument>,
        options: BoundAnalysisOptions | undefined,
        execute: BoundAnalysis<T>
    ): Promise<T>

    /** Publish synchronously after validating the successful attempt, within the same retry boundary. */
    runBoundAnalysis<T, R> (
        target: BoundSymbolTarget | BoundScriptTarget,
        documentManager: TextDocuments<TextDocument>,
        options: BoundAnalysisOptions | undefined,
        execute: BoundAnalysis<T>,
        finalize: (value: T) => R
    ): Promise<R>

    async runBoundAnalysis<T, R> (
        target: BoundSymbolTarget | BoundScriptTarget,
        documentManager: TextDocuments<TextDocument>,
        options: BoundAnalysisOptions | undefined,
        execute: BoundAnalysis<T>,
        finalize?: (value: T) => R
    ): Promise<T | R> {
        const guard = new BoundSourceGuard(this.deps, target, documentManager, options?.cancellationToken)
        return await guard.run<T, T | R>(execute, finalize ?? (value => value))
    }

    private async connect (guard: BoundAnalysisAttempt, requestType: RequestType): Promise<void> {
        if (await this.deps.matlabLifecycleManager.getMatlabConnection(true) == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(requestType, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }
        guard.beginSession()
    }

    async resolveDefinitionV6 (
        params: DefinitionV6Params,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<DefinitionV6Result> {
        return await this.runBoundAnalysis(params.target, documentManager, options, async guard => {
            await this.connect(guard, RequestType.Definition)
            return await this.runSingleDefinitionAttempt(params.target, documentManager, guard)
        })
    }

    private async runSingleDefinitionAttempt (
        target: BoundPositionTarget,
        documentManager: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt
    ): Promise<DefinitionV6Result> {
        const { canonicalUri, openDoc, syncedClassFolders } = await guard.prepare()
        const { tracker } = await guard.track()

        if (this.definitionProvider == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'DefinitionProvider is not configured on MatlabNavigationSession.'
            )
        }
        const session = await this.definitionProvider.prepareTargetSession(
            canonicalUri,
            openDoc,
            documentManager,
            {
                trackedView: tracker,
                skipInitialTargetPreparation: true,
                preSyncedClassFolders: syncedClassFolders
            }
        )

        reportTelemetry(RequestType.Definition)

        const outcome = await session.resolveAtPosition(target.position)

        const built = buildDefinitionFromOutcome(
            outcome,
            tracker,
            session.isUriInWorkspace
        )

        if ('missingSourceUris' in built) {
            throw new UnverifiedResultError(`Resolved declaration lacks committed source evidence for: ${built.missingSourceUris.join(', ')}.`)
        }

        return built.result
    }

    async resolveReferences (
        params: ReferencesParams,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<ReferencesResult> {
        return await this.runBoundAnalysis(params.target, documentManager, options, async guard => {
            await this.connect(guard, RequestType.References)
            return await this.runSingleReferencesAttempt(params, documentManager, guard)
        })
    }

    selectNamedNavigationTarget (
        canonicalUri: string,
        selector: NamedNavigationSelector,
        entry: Readonly<FileIndexEntry> | undefined,
        tracker: NavigationReadTracker
    ): { position: Position, entity: NavigationEntitySpec } {
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
            const reason = entry?.status === 'skippedSizeLimit'
                ? 'File skipped due to MATLAB.maxFileSizeForAnalysis.'
                : (entry?.errorInfo ?? 'Committed parse information is unavailable.')
            throw createTargetSelectionError(
                'target_incomplete',
                `Cannot establish unique target in "${canonicalUri}": ${reason}`,
                { failedFiles: [{ uri: canonicalUri, reason }] }
            )
        }

        const file = tracker.getPhysicalFile(canonicalUri)
        const sourceRecord = buildCommittedSource(entry, canonicalFileKey(canonicalUri))
        if (file == null || sourceRecord == null) {
            throw createTargetSelectionError(
                'target_incomplete',
                `Cannot establish unique target in "${canonicalUri}": committed source evidence is unavailable.`,
                { failedFiles: [{ uri: canonicalUri, reason: 'Missing committed source digest or version evidence.' }] }
            )
        }

        let matched = file.symbols.filter(node => matchesNamedSelector(node, selector))
        if (matched.length === 0) {
            throw createTargetSelectionError(
                'target_not_found',
                `No matching symbol found in "${canonicalUri}".`
            )
        }

        if (matched.length > 1 && selector.matchMode === 'suffix') {
            // Structured exact tiebreak preserving overloadIndex and localSegments
            const exactSelector: NamedNavigationSelector = {
                ...selector,
                matchMode: 'exact'
            }
            const exact = matched.filter(node => matchesNamedSelector(node, exactSelector))
            if (exact.length === 1) matched = exact
        }

        if (matched.length > 1) {
            matched.sort((a, b) => {
                const order = comparePositions(a.leaf.symbol.range.start, b.leaf.symbol.range.start)
                if (order !== 0) return order
                if (a.namePath !== b.namePath) return a.namePath < b.namePath ? -1 : 1
                return a.leaf.symbol.kind - b.leaf.symbol.kind
            })
            throw createTargetSelectionError(
                'target_ambiguous',
                `Multiple symbols in "${canonicalUri}" match the requested selector.`,
                {
                    candidates: matched.map(m => ({
                        label: m.qualifiedName ?? m.namePath,
                        uri: sourceRecord.uri
                    }))
                }
            )
        }

        const selected = matched[0]
        return {
            position: selected.leaf.symbol.selectionRange.start,
            entity: buildEntityFromFlattenedNode(canonicalUri, selected)
        }
    }

    /** Prepare the committed file once. Each site can still have a different owner. */
    private preparePhysicalOwners (
        canonicalUri: string,
        entry: Readonly<FileIndexEntry>,
        source: NavigationSourceRecord,
        analysis: PhysicalFileAnalysis | undefined,
        builder: NavigationFileBuilder
    ): (range: Range) => ReferenceOwner | null {
        const resolve = createPhysicalOwnerResolver(canonicalUri, entry, analysis)
        const entityIds = new Map<NavigationEntitySpec, ReferenceOwner>()
        return occRange => {
            const resolved = resolve(occRange)
            if (resolved.kind === 'unresolved') {
                return resolved
            }
            const cached = entityIds.get(resolved.entity)
            if (cached != null) {
                return cached
            }
            const entityId = builder.addEntity(resolved.entity, source)
            if (entityId == null) {
                return null
            }
            const owner: ReferenceOwner = { kind: 'entity', entityId }
            entityIds.set(resolved.entity, owner)
            return owner
        }
    }

    private async runSingleReferencesAttempt (
        params: ReferencesParams,
        documentManager: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt
    ): Promise<ReferencesResult> {
        const workspaceIndexer = this.deps.workspaceIndexer
        const pathSynchronizer = this.deps.pathSynchronizer
        if (workspaceIndexer == null || pathSynchronizer == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Workspace cross-file indexing services are not initialized.'
            )
        }

        // Resolve release environment BEFORE preparing and pinning target state so there is no
        // async TOCTOU window between named target selection and tracker pinning.
        let inheritNestedImports = true
        let missingReleaseEnv = false
        if (this.deps.renameEnvProvider != null) {
            const envInfo = await this.deps.renameEnvProvider.getEnvironmentInfo()
            if (envInfo != null) {
                inheritNestedImports = envInfo.isR2019bOrLater
            } else {
                missingReleaseEnv = true
            }
        }

        const { canonicalUri } = await guard.prepare()
        const { tracker, entry } = await guard.track()
        const { position: selectedPosition, entity: preselectedTargetEntity } = params.target.kind === 'name'
            ? this.selectNamedNavigationTarget(canonicalUri, params.target.selector, entry, tracker)
            : { position: params.target.position, entity: undefined }

        const refDeps: CrossFileReferencesDependencies = {
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager,
            documentIndexer: this.deps.documentIndexer,
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            indexer: this.deps.indexer,
            requestType: RequestType.References,
            externalMetadataProvider: this.deps.externalMetadataProvider,
            inheritNestedImports,
            trackedView: tracker
        }

        const attemptOutcome = await runSingleCrossFileReferencesAttempt(canonicalUri, selectedPosition, refDeps)
        if (attemptOutcome.kind === 'invalidated') {
            throw new ConsistencyInvalidatedError(attemptOutcome.reason)
        }

        const { snapshot } = attemptOutcome
        guard.onValidate(() => {
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, refDeps)) {
                throw new ConsistencyInvalidatedError('Workspace changed during reference analysis.')
            }
        })

        // Bind a named selection directly, or use the declaration found at the requested position.
        const builder = new NavigationFileBuilder()
        let targetEntityId: string | undefined

        if (preselectedTargetEntity != null) {
            const targetEntry = tracker.getEntry(preselectedTargetEntity.uri)
            const targetSource = builder.pinSource(preselectedTargetEntity.uri, targetEntry)
            const id = targetSource != null ? builder.addEntity(preselectedTargetEntity, targetSource) : null
            if (id == null) {
                throw new UnverifiedResultError(`Selected target "${preselectedTargetEntity.namePath}" lacks committed source evidence.`)
            }
            targetEntityId = id
        } else if (attemptOutcome.kind !== 'noPositionTarget' && attemptOutcome.targetDeclarations.length > 0) {
            const wsConfig = attemptOutcome.kind === 'unsupported'
                ? await ConfigurationManager.getConfiguration()
                : undefined
            const shouldMaterializeTarget = attemptOutcome.kind !== 'unsupported' ||
                attemptOutcome.targetDeclarations.every(loc => {
                    const declKey = canonicalFileKey(loc.uri)
                    const entry = tracker.getEntryByCanonicalKey(declKey)
                    return entry != null && wsConfig != null && workspaceIndexer.isUriEligibleForWorkspace(loc.uri, wsConfig)
                })
            if (shouldMaterializeTarget) {
                const ids = addDeclarationEntities(builder, attemptOutcome.targetDeclarations, tracker, { primaryOnly: true })
                if (ids == null) {
                    throw new UnverifiedResultError(`Reference target lacks committed source evidence for: ${builder.getMissingSourceUris().join(', ')}.`)
                }
                targetEntityId = ids[0]
            }
        }

        if (attemptOutcome.kind === 'noPositionTarget') {
            if (targetEntityId == null) {
                throw createTargetSelectionError('target_not_found', 'No reference target at this position.')
            }

            // Named sections have a verified entity even when their heading has no selectable token.
            return {
                outcome: 'analyzed',
                limitations: workspaceLimitations(undefined, missingReleaseEnv),
                targetEntityId,
                symbolScope: 'file',
                files: builder.buildReferenceFiles(),
                failedFiles: [],
                skippedFiles: [],
                unresolvedCandidates: []
            }
        }

        if (attemptOutcome.kind === 'unsupported') {
            const diagnostics = {
                reason: attemptOutcome.reason,
                failedFiles: [],
                skippedFiles: [],
                unresolvedCandidates: []
            }
            if (targetEntityId == null) {
                return { outcome: 'unsupported', ...diagnostics, files: [] }
            }
            return {
                outcome: 'unsupported',
                ...diagnostics,
                targetEntityId,
                symbolScope: attemptOutcome.target.symbolScope,
                files: builder.buildReferenceFiles()
            }
        }

        if (targetEntityId == null) {
            throw new UnverifiedResultError('Selected reference target lacks verified declaration or committed source evidence.')
        }

        const { coverage, occurrences } = attemptOutcome
        const failedFilesSet = new Set<string>((coverage.failedFiles ?? []).map(u => toCanonicalFileUri(u)))
        const skippedFilesSet = new Set<string>((coverage.skippedFiles ?? []).map(u => toCanonicalFileUri(u)))
        const retainedOccurrences = occurrences.filter({
            includeDeclaration: params.includeDeclaration,
            includeImports: params.includeImports
        })

        // Pin each retained file once, including sites supplied through URI aliases.
        const groups = new Map<string, {
            entry: Readonly<FileIndexEntry>
            matches: Array<{ range: Range, role: ReferenceRole }>
        }>()
        for (const occurrence of retainedOccurrences) {
            const { uri, range } = occurrence.location
            const key = occurrence.fileKey
            let group = groups.get(key)
            if (group == null) {
                const entry = tracker.getEntry(uri)
                if (builder.pinSource(uri, entry) == null || entry == null) {
                    const missing = toCanonicalFileUri(uri)
                    failedFilesSet.add(missing)
                    continue
                }
                group = { entry, matches: [] }
                groups.set(key, group)
            }
            group.matches.push({ range, role: occurrence.role })
        }

        // Prepare sites while the builder emits files in indexed URI order.
        const files = builder.buildReferenceFiles(pinned => {
            const { fileKey, revision } = pinned
            const group = groups.get(fileKey)
            if (group == null) return []

            const sites: ReferenceSite[] = []
            const resolveOwner = this.preparePhysicalOwners(
                revision.uri,
                group.entry,
                revision,
                tracker.getPhysicalFile(revision.uri),
                builder
            )
            group.matches.sort((a, b) => {
                const order = compareRanges(a.range, b.range)
                if (order !== 0) return order
                return a.role < b.role ? -1 : (a.role > b.role ? 1 : 0)
            })
            for (const match of group.matches) {
                const owner = resolveOwner(match.range)
                if (owner == null) {
                    failedFilesSet.add(revision.uri)
                    continue
                }
                if (owner.kind === 'entity') {
                    sites.push({ span: match.range, role: match.role, ownerId: owner.entityId })
                } else {
                    sites.push({ span: match.range, role: match.role, ownerIssue: owner.issue })
                }
            }
            return sites
        })

        const failedFiles = Array.from(failedFilesSet).sort()
        const skippedFiles = Array.from(skippedFilesSet).sort()
        return {
            outcome: 'analyzed',
            limitations: workspaceLimitations(coverage.discoveryError, missingReleaseEnv),
            targetEntityId,
            symbolScope: coverage.symbolScope,
            files,
            failedFiles,
            skippedFiles,
            unresolvedCandidates: encodeReferenceCandidates(coverage.unresolvedCandidates ?? [])
        }
    }

    async resolveImplementations (
        params: ImplementationsParams,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<ImplementationsResult> {
        return await this.runBoundAnalysis(params.target, documentManager, options, async guard => {
            await this.connect(guard, RequestType.Definition)
            return await this.runSingleImplementationsAttempt(params, documentManager, guard, options)
        })
    }

    private async runSingleImplementationsAttempt (
        params: ImplementationsParams,
        documentManager: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt,
        options?: BoundAnalysisOptions
    ): Promise<ImplementationsResult> {
        const workspaceIndexer = this.deps.workspaceIndexer
        const pathSynchronizer = this.deps.pathSynchronizer
        if (workspaceIndexer == null || pathSynchronizer == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Workspace cross-file indexing services are not initialized.'
            )
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return {
                outcome: 'unsupported',
                reason: 'MATLAB find_implementations requires MATLAB.indexWorkspace to be enabled.',
                implementationIds: [],
                files: [],
                ...EMPTY_IMPLEMENTATION_DIAGNOSTICS
            }
        }

        options?.onAttempt?.()

        const inheritNestedImports = await implementationImportPolicy(this.deps.renameEnvProvider)

        const { canonicalUri } = await guard.prepare()

        // Flush open documents before the workspace barrier so open versions and @Class siblings
        // settle before workspace reconciliation captures mutationEpoch.
        await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

        // Await single-flight workspace indexing barrier
        const timeoutMs = resolveWorkspaceIndexTimeoutMs(this.deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)
        let wsState: WorkspaceIndexState
        try {
            wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
        } catch (err: unknown) {
            if (err instanceof ResponseError) throw err
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }

        if (wsState.state === 'failed') {
            throw new ResponseError(
                ErrorCodes.InternalError,
                wsState.error ?? 'Workspace indexing failed.'
            )
        }
        if (wsState.state === 'idle') {
            return {
                outcome: 'unsupported',
                reason: 'Workspace indexing is disabled or unsupported by the client.',
                implementationIds: [],
                files: [],
                ...EMPTY_IMPLEMENTATION_DIAGNOSTICS
            }
        }

        await this.deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())

        const { tracker, entry, pathEpoch } = await guard.track()
        const implDeps: ImplementationDependencies = {
            fileInfoIndex: this.deps.fileInfoIndex,
            trackedView: tracker,
            documentManager,
            documentIndexer: this.deps.documentIndexer,
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            indexer: this.deps.indexer,
            externalMetadataProvider: this.deps.externalMetadataProvider,
            workspaceIndexTimeoutMs: timeoutMs,
            inheritNestedImports
        }

        const snapshot = captureWorkspaceAnalysisSnapshot(implDeps, {
            workspaceState: wsState,
            pathEpoch
        })

        guard.onValidate(() => {
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, implDeps)) {
                throw new ConsistencyInvalidatedError('Workspace changed during implementation analysis.')
            }
        })
        const { position: selectedPosition, entity: preselectedTargetEntity } = params.target.kind === 'name'
            ? this.selectNamedNavigationTarget(canonicalUri, params.target.selector, entry, tracker)
            : { position: params.target.position, entity: undefined }

        const evalOutcome = await evaluateImplementations(
            canonicalUri,
            selectedPosition,
            wsState,
            config,
            pathEpoch,
            snapshot,
            implDeps
        )

        const { diagnostics } = evalOutcome
        if (evalOutcome.outcome === 'analyzed' && evalOutcome.target.kind === 'unresolved_external_class') {
            return {
                outcome: 'analyzed',
                limitations: evalOutcome.limitations,
                implementationIds: [],
                files: [],
                ...diagnostics
            }
        }

        // Materialize target identity
        const builder = new NavigationFileBuilder()
        let wireTarget: ImplementationTarget | undefined
        let targetEntityKind: NavigationEntitySpec['entityKind'] | undefined

        if (evalOutcome.target.kind === 'external') {
            wireTarget = {
                kind: 'external',
                externalTarget: evalOutcome.target.externalTarget
            }
        } else if (preselectedTargetEntity != null) {
            const targetEntry = tracker.getEntry(preselectedTargetEntity.uri)
            const targetSource = builder.pinSource(preselectedTargetEntity.uri, targetEntry)
            const id = targetSource != null ? builder.addEntity(preselectedTargetEntity, targetSource) : null
            if (id == null) {
                throw new UnverifiedResultError(`Selected target "${preselectedTargetEntity.namePath}" lacks committed source evidence.`)
            }
            wireTarget = { kind: 'entity', entityId: id }
            targetEntityKind = preselectedTargetEntity.entityKind
        } else if (evalOutcome.target.kind === 'local') {
            const declLoc = evalOutcome.target.declarationLocation
            const declUri = toCanonicalFileUri(declLoc.uri)
            const declEntry = tracker.getEntry(declUri)
            const materializedTarget = materializeExactSymbolEntityForLocation(declLoc, tracker.getPhysicalFile(declUri), {
                expectedKinds: evalOutcome.target.expectedKinds
            })
            if (materializedTarget != null) {
                const declSource = builder.pinSource(declUri, declEntry)
                const id = declSource != null ? builder.addEntity(materializedTarget, declSource) : null
                if (id == null) {
                    throw new UnverifiedResultError(`Selected target at "${declUri}" lacks committed source evidence.`)
                }
                wireTarget = { kind: 'entity', entityId: id }
                targetEntityKind = materializedTarget.entityKind
            } else if (evalOutcome.outcome !== 'unsupported') {
                throw new UnverifiedResultError(`Selected target at "${declUri}" could not be aligned with a unique physical symbol.`)
            }
        }

        if (evalOutcome.outcome === 'unsupported') {
            const { reason } = evalOutcome
            if (wireTarget == null) {
                return {
                    outcome: 'unsupported', reason, implementationIds: [], files: [], ...diagnostics
                }
            }
            return {
                outcome: 'unsupported',
                target: wireTarget,
                reason,
                implementationIds: [],
                files: builder.buildFiles(),
                ...diagnostics
            }
        }

        if (wireTarget == null || (wireTarget.kind === 'entity' && targetEntityKind !== 'symbol')) {
            throw new UnverifiedResultError('Selected implementation target lacks a verified physical symbol or committed source evidence.')
        }

        const failedFilesSet = new Set(diagnostics.failedFiles)
        const limitations = new Set(evalOutcome.limitations)
        // Materialize unique physical implementation symbols (never creating variable bindings)
        const matchedEntities: Array<{ readonly uri: string, readonly entity: SymbolNavigationEntitySpec, readonly entry: Readonly<FileIndexEntry> }> = []

        for (const site of evalOutcome.sites) {
            const siteUri = toCanonicalFileUri(site.location.uri)
            const siteEntry = tracker.getEntry(siteUri)
            if (siteEntry == null || buildCommittedSource(siteEntry, canonicalFileKey(siteUri)) == null) {
                failedFilesSet.add(siteUri)
                limitations.add('unverified_implementation')
                continue
            }
            const entity = materializeExactSymbolEntityForLocation(site.location, tracker.getPhysicalFile(siteUri), {
                expectedKinds: site.expectedKinds,
                allowSection: false
            })
            if (entity == null || entity.entityKind !== 'symbol') {
                limitations.add('unverified_implementation')
                continue
            }
            matchedEntities.push({ uri: siteUri, entity, entry: siteEntry })
        }

        matchedEntities.sort((a, b) => {
            if (a.uri !== b.uri) {
                return a.uri < b.uri ? -1 : 1
            }
            const selCmp = compareRanges(a.entity.selectionRange, b.entity.selectionRange)
            if (selCmp !== 0) {
                return selCmp
            }
            const rngCmp = compareRanges(a.entity.range, b.entity.range)
            if (rngCmp !== 0) {
                return rngCmp
            }
            return a.entity.namePath < b.entity.namePath ? -1 : (a.entity.namePath > b.entity.namePath ? 1 : 0)
        })

        const implementationIds: string[] = []
        const seenImplIds = new Set<string>()
        for (const item of matchedEntities) {
            const source = builder.pinSource(item.uri, item.entry)
            const id = source != null ? builder.addEntity(item.entity, source) : null
            if (id == null) {
                failedFilesSet.add(item.uri)
                limitations.add('unverified_implementation')
                continue
            }
            if (!seenImplIds.has(id)) {
                seenImplIds.add(id)
                implementationIds.push(id)
            }
        }

        return {
            outcome: 'analyzed',
            limitations: Array.from(limitations).sort(),
            target: wireTarget,
            implementationIds,
            files: builder.buildFiles(),
            ...diagnostics,
            failedFiles: Array.from(failedFilesSet).sort()
        }
    }

    async resolveOutgoingCalls (
        params: OutgoingParams,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<OutgoingResult> {
        return await this.runBoundAnalysis(params.target, documentManager, options, async guard => {
            await this.connect(guard, RequestType.Definition)
            return await this.runSingleOutgoingCallsAttempt(params, documentManager, guard, options)
        })
    }

    private async runSingleOutgoingCallsAttempt (
        params: OutgoingParams,
        documentManager: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt,
        options?: BoundAnalysisOptions
    ): Promise<OutgoingResult> {
        options?.onAttempt?.()

        if (this.definitionProvider == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'DefinitionProvider is not configured on MatlabNavigationSession.'
            )
        }

        const { canonicalUri, openDoc: initialOpenDoc, syncedClassFolders } = await guard.prepare()
        const { tracker, entry: pinnedEntry } = await guard.track()

        let usedWorkingDirectory = false
        let initialWorkingDirectory: string | null = null
        const getSynchronizedWorkingDirectory = async (): Promise<string | null> => {
            if (!usedWorkingDirectory) {
                usedWorkingDirectory = true
                if (this.deps.pathSynchronizer != null && typeof this.deps.pathSynchronizer.getSynchronizedWorkingDirectory === 'function') {
                    initialWorkingDirectory = await this.deps.pathSynchronizer.getSynchronizedWorkingDirectory()
                } else {
                    initialWorkingDirectory = null
                }
            }
            return initialWorkingDirectory
        }

        // Select physical caller (and optional distinct linked prototype)
        let physicalUri = canonicalUri
        let physicalOpenDoc: TextDocument | null = initialOpenDoc
        let physicalEntry: Readonly<FileIndexEntry> | undefined
        let physicalEntity: NavigationEntitySpec | undefined
        let prototypeEntity: NavigationEntitySpec | undefined
        let prototypeEntry: Readonly<FileIndexEntry> | undefined
        let targetFunctionDeclRange: Range | null = null
        const extraSyncedFolders = [...syncedClassFolders]

        if (params.target.kind === 'script') {
            const script = tracker.getPhysicalFile(canonicalUri)
            if (!isScriptEntry(pinnedEntry) || script == null) {
                return makeUnsupportedOutgoingResult(
                    `Target file "${canonicalUri}" is not a MATLAB script; select a named function, method, or constructor instead.`
                )
            }

            physicalEntry = pinnedEntry
            physicalEntity = script.fileEntity
        } else {
            const selected = this.selectNamedNavigationTarget(canonicalUri, params.target.selector, pinnedEntry, tracker)

            if (selected.entity.entityKind !== 'symbol') {
                return makeUnsupportedOutgoingResult(
                    `Outgoing calls are not supported on "${selected.entity.namePath}"; select a function, method, constructor, or script.`
                )
            }

            const symKind = selected.entity.symbolKind
            if (symKind === SymbolKind.Class) {
                return makeUnsupportedOutgoingResult(
                    `Outgoing calls are not supported on classdef declaration "${selected.entity.name}"; select a method or constructor instead.`
                )
            }
            if (symKind !== SymbolKind.Function && symKind !== SymbolKind.Method && symKind !== SymbolKind.Constructor) {
                return makeUnsupportedOutgoingResult(
                    `Outgoing calls are not supported on "${selected.entity.namePath}"; select a function, method, constructor, or script.`
                )
            }

            // Check whether the selected symbol is a method prototype in a classdef methods block
            const classScope = pinnedEntry?.codeInfo?.globalScopeInfo.classScope
            let matchedPrototype = false
            if (classScope != null) {
                for (const [methodName, methodInfo] of classScope.functionScopes.entries()) {
                    const proto = methodInfo.prototypeDeclaration
                    if (
                        proto != null &&
                        canonicalFileKey(proto.uri) === canonicalFileKey(canonicalUri) &&
                        areRangesEqual(proto.declarationNameId.range, selected.entity.selectionRange)
                    ) {
                        matchedPrototype = true
                        const concreteScope = methodInfo.functionScopeInfo
                        if (concreteScope == null) {
                            return makeUnsupportedOutgoingResult(
                                `Method prototype "${methodName}" has no concrete executable body to inspect for outgoing calls.`
                            )
                        }
                        const concreteUri = toCanonicalFileUri(getScopeUri(concreteScope))
                        const concreteOpenDoc = findOpenDocumentByUri(documentManager, concreteUri) ?? null

                        // Lazily index concrete body file before pinning if it lives in a second file
                        if (canonicalFileKey(concreteUri) !== canonicalFileKey(canonicalUri)) {
                            if (concreteOpenDoc != null) {
                                if (typeof this.deps.documentIndexer.ensureDocumentParsed === 'function') {
                                    await this.deps.documentIndexer.ensureDocumentParsed(concreteOpenDoc)
                                } else {
                                    await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(concreteOpenDoc)
                                }
                            } else {
                                const rawExisting = this.deps.fileInfoIndex.getEntry(concreteUri)
                                if (buildCommittedSource(rawExisting, canonicalFileKey(concreteUri)) == null) {
                                    if (typeof this.deps.indexer.ensureClosedFileIndexedFromDisk === 'function') {
                                        const idxRes = await this.deps.indexer.ensureClosedFileIndexedFromDisk(concreteUri)
                                        if (idxRes.status === 'stale') {
                                            throw new ConsistencyInvalidatedError(`Concrete method body "${concreteUri}" changed while indexing.`)
                                        }
                                    } else if (typeof this.deps.indexer.indexFileFromDisk === 'function') {
                                        await this.deps.indexer.indexFileFromDisk(concreteUri)
                                    } else if (typeof this.deps.indexer.indexFile === 'function') {
                                        await this.deps.indexer.indexFile(concreteUri)
                                    }
                                }
                            }
                        }

                        const concreteEntry = tracker.getEntry(concreteUri)
                        const concreteEntity = materializeExactSymbolEntityForLocation(
                            Location.create(concreteUri, concreteScope.declarationNameId.range),
                            tracker.getPhysicalFile(concreteUri),
                            {
                                expectedKinds: new Set([SymbolKind.Function, SymbolKind.Method, SymbolKind.Constructor]),
                                allowSection: false
                            }
                        )
                        if (concreteEntity == null || concreteEntity.entityKind !== 'symbol' || concreteEntry == null) {
                            throw new UnverifiedResultError(`Concrete method body for "${methodName}" in "${concreteUri}" could not be verified.`)
                        }

                        physicalUri = concreteUri
                        physicalOpenDoc = concreteOpenDoc
                        physicalEntry = concreteEntry
                        physicalEntity = concreteEntity
                        prototypeEntity = selected.entity
                        prototypeEntry = pinnedEntry
                        targetFunctionDeclRange = concreteScope.declarationNameId.range
                        break
                    }
                }
            }

            if (!matchedPrototype) {
                physicalEntry = pinnedEntry
                physicalEntity = selected.entity
                targetFunctionDeclRange = selected.entity.selectionRange
            }
        }

        if (physicalEntry == null || physicalEntity == null) {
            throw new UnverifiedResultError(`Selected caller in "${physicalUri}" lacks committed parse evidence.`)
        }

        const session = await this.definitionProvider.prepareTargetSession(
            physicalUri,
            physicalOpenDoc,
            documentManager,
            {
                trackedView: tracker,
                skipInitialTargetPreparation: true,
                preSyncedClassFolders: extraSyncedFolders,
                skipBuiltinFallback: true
            }
        )

        let callerCtx = session.primaryOwnedScopes[0]
        if (targetFunctionDeclRange != null) {
            const matchedCtx = session.primaryOwnedScopes.find(
                ctx => ctx.scope instanceof MatlabFunctionScopeInfo &&
                    areRangesEqual(ctx.scope.declarationNameId.range, targetFunctionDeclRange)
            )
            if (matchedCtx == null) {
                throw new UnverifiedResultError(`Selected callable "${physicalEntity.namePath}" could not be aligned with an executable scope in "${physicalUri}".`)
            }
            callerCtx = matchedCtx
        } else {
            const globalCtx = session.primaryOwnedScopes.find(ctx => ctx.scope instanceof MatlabGlobalScopeInfo)
            if (globalCtx == null) {
                throw new UnverifiedResultError(`Script "${physicalUri}" lacks an executable global scope.`)
            }
            callerCtx = globalCtx
        }

        const preparedCaller: PreparedOutgoingCaller = {
            scope: callerCtx.scope,
            scopeKey: callerCtx.scopeKey,
            parentFunctionScopes: callerCtx.parentFunctionScopes,
            callerKind: classifyCallerKind(callerCtx.scope, callerCtx.parentFunctionScopes),
            callerLabel: buildCallerQualifiedName(session.codeInfo, callerCtx.scope, callerCtx.parentFunctionScopes),
            callerEntity: physicalEntity,
            callerEntry: physicalEntry,
            ...(prototypeEntity != null && prototypeEntry != null
                ? { prototypeEntity, prototypeEntry }
                : {})
        }

        const runResolver = new MatlabRunResolver({
            pathResolver: this.deps.pathResolver,
            lookupEntry: async (uri: string) => await session.ensureFileIndexed(uri),
            isUriInWorkspace: session.isUriInWorkspace,
            allowExternal: true,
            requireCommittedSourceEvidence: true
        })

        try {
            return await analyzeOutgoingCalls({
                caller: preparedCaller,
                session,
                trackedView: tracker,
                runResolver,
                getSynchronizedWorkingDirectory
            })
        } finally {
            if (usedWorkingDirectory) {
                const current = await this.deps.pathSynchronizer?.getSynchronizedWorkingDirectory?.() ?? null
                if (current !== initialWorkingDirectory) {
                    guard.onValidate(() => { throw new ConsistencyInvalidatedError('Working directory changed during outgoing calls analysis.') })
                }
            }
        }
    }
}
