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
    findOpenDocumentByUri,
    runSingleCrossFileReferencesAttempt,
    UnresolvedCandidateInfo
} from './CrossFileReferenceEngine'
import {
    captureWorkspaceAnalysisSnapshot,
    isWorkspaceAnalysisSnapshotUnchanged
} from './WorkspaceAnalysisSnapshot'
import { WorkspaceIndexState } from './WorkspaceIndexer'
import MatlabSymbolCatalog from './MatlabSymbolCatalog'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    analyzeOutgoingCalls,
    buildCallerQualifiedName,
    classifyCallerKind,
    getFunctionScopeOwnerUri,
    makeUnsupportedOutgoingResult,
    PreparedOutgoingCaller
} from './OutgoingCallsEngine'
import MatlabRunResolver, { isScriptEntry } from './MatlabRunResolver'
import {
    buildDefinitionV6FromLegacyOutcome,
    buildEntityFromFlattenedNode,
    buildFileNavigationEntity,
    buildNavigationSourceRecord,
    comparePositions,
    compareRanges,
    computeFullAnalysisRange,
    flattenPhysicalSymbolTree,
    materializeEntityForResolvedLocation,
    materializeExactSymbolEntityForLocation,
    NavigationEntityTableBuilder,
    NavigationEntityWithoutId,
    orderDeclarationEntitySpecs
} from './MatlabDefinitionResolver'
import ConfigurationManager from '../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../lifecycle/MatlabLifecycleManager'
import LifecycleNotificationHelper from '../lifecycle/LifecycleNotificationHelper'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import DefinitionProvider, { DefinitionDependencies } from '../providers/navigation/DefinitionProvider'
import {
    evaluateImplementationsSingleAttempt,
    ImplementationDependencies
} from '../providers/navigation/ImplementationProvider'
import PathResolver from '../providers/navigation/PathResolver'
import {
    BoundPositionTarget,
    BoundScriptTarget,
    BoundSymbolTarget,
    createTargetSelectionError,
    DefinitionV6Params,
    DefinitionV6Result,
    ImplementationsV7Params,
    ImplementationsV7Result,
    ImplementationTargetV7,
    NamedNavigationSelector,
    NavigationSourceRecord,
    OutgoingParams,
    OutgoingResult,
    ReferenceOccurrenceOwnerV6,
    ReferenceOccurrenceV6,
    ReferencesV6Params,
    ReferencesV6Result,
    SymbolNavigationEntity
} from '../providers/navigation/MatlabNavigationProtocol'
import { RequestType, reportTelemetry } from './SymbolSearchService'
import { ActionErrorConditions } from '../logging/TelemetryUtils'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    getAssociatedClassdefUriFromClassFolder,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { areRangesEqual } from '../utils/RangeUtils'

const MAX_CONSISTENCY_ATTEMPTS = 2
const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000

export interface NavigationSessionDependencies extends DefinitionDependencies {
    readonly readDiskBytes?: (fsPath: string) => Promise<Buffer>
    readonly workspaceIndexTimeoutMs?: number
}

interface PinnedFileEntryState {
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
    readonly strictCommittedSourceOnly = true
    private readonly pinnedByKey = new Map<string, PinnedFileEntryState>()
    private readonly pinnedClassFolders = new Map<string, { readonly folderUri: string, readonly memberKeys: readonly string[] }>()
    private invalidatedReason: string | null = null

    constructor (
        private readonly fileInfoIndex: FileInfoIndex,
        private readonly pathSynchronizer: PathSynchronizer | undefined,
        private readonly pathResolver: PathResolver,
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly initialPathEpoch: number,
        private readonly initialResolverCacheEpoch: number,
        private readonly initialSessionRevision: string | null,
        private readonly boundInputKey?: string
    ) {}

    private captureEntryState (canonicalKey: string, uri: string): PinnedFileEntryState {
        const entry = this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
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
        if (pinned.present !== current.present) {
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
        const currentState = this.captureEntryState(canonicalKey, uri)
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
        const entry = this.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
        return this.pinOrVerifyKey(canonicalKey, entry?.uri ?? canonicalKey)
    }

    getCodeInfo (uri: string): MatlabCodeInfo | undefined {
        const entry = this.getEntry(uri)
        return entry?.status === 'ok' ? entry.codeInfo : undefined
    }

    getCommittedNormalizedSourceText (uri: string): string | undefined {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        this.pinOrVerifyKey(key, canonicalUri)
        return this.pinnedByKey.get(key)?.normalizedSourceText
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
                    this.pinnedByKey.set(memberKey, this.captureEntryState(memberKey, entry.uri))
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
        const keys: string[] = []
        for (const entry of this.fileInfoIndex.getAllEntries()) {
            if (isPathWithinFolder(entry.uri, canonicalFolderUri)) {
                keys.push(entry.canonicalKey)
            }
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
        // Check bound input own lifecycle/generation/source changes first (terminal, never retried)
        if (this.boundInputKey != null) {
            const pinnedInput = this.pinnedByKey.get(this.boundInputKey)
            if (pinnedInput != null) {
                const currentInput = this.captureEntryState(this.boundInputKey, pinnedInput.uri)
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
            const current = this.captureEntryState(key, pinned.uri)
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
    private readonly cleanup: Array<() => void> = []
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

    private throwIfCancelled (): void {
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

    onDiscard (discard: () => void): void {
        this.cleanup.push(discard)
    }

    async run<T> (execute: (guard: BoundAnalysisAttempt) => Promise<T>): Promise<T> {
        for (let attempt = 1; ; attempt++) {
            this.validators.length = 0
            this.cleanup.length = 0
            this.tracker = undefined
            try {
                this.assertCurrent()
                this.beginSession()
                return await this.executeAttempt(execute)
            } catch (error) {
                for (const discard of this.cleanup) discard()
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

    private async executeAttempt<T> (execute: (guard: BoundAnalysisAttempt) => Promise<T>): Promise<T> {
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
        return outcome.result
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

        const record = buildNavigationSourceRecord(entry)
        if (record == null) {
            throw new SourcePreparationError(
                LSPErrorCodes.RequestFailed,
                `Target file "${canonicalUri}" lacks valid committed source evidence.`
            )
        }

        if (source.lifecycleState === 'open') {
            if (
                record.lifecycleState !== 'open' ||
                record.openVersion !== source.openVersion ||
                record.textUtf8Sha256 !== source.textUtf8Sha256
            ) {
                throw new BoundInputStaleError(
                    `Committed parse entry for "${canonicalUri}" does not match bound open source revision.`
                )
            }
            return
        }

        if (
            record.lifecycleState !== 'closed' ||
            record.rawByteSha256 !== source.rawByteSha256
        ) {
            throw new BoundInputStaleError(
                `Committed parse entry for "${canonicalUri}" does not match bound closed disk bytes.`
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
            const existingRecord = buildNavigationSourceRecord(existing)
            const alreadyMatched = existingRecord != null &&
                existingRecord.lifecycleState === 'closed' &&
                existingRecord.rawByteSha256 === source.rawByteSha256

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

export interface BoundAnalysisOptions {
    readonly cancellationToken?: CancellationToken
    readonly onAttempt?: () => void
}

export type BoundAnalysisAttempt = Pick<BoundSourceGuard, 'beginSession' | 'prepare' | 'track' | 'onValidate' | 'onDiscard'>

export default class MatlabNavigationSession {
    constructor (
        private readonly deps: NavigationSessionDependencies,
        private readonly definitionProvider?: DefinitionProvider
    ) {}

    /** Keep one target revision while retrying changes to its dependencies. */
    async runBoundAnalysis<T> (
        target: BoundSymbolTarget | BoundScriptTarget,
        documents: TextDocuments<TextDocument>,
        options: BoundAnalysisOptions | undefined,
        execute: (attempt: BoundAnalysisAttempt) => Promise<T>
    ): Promise<T> {
        return await new BoundSourceGuard(this.deps, target, documents, options?.cancellationToken).run(execute)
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

        const legacyOutcome = await session.resolveAtPosition(target.position)

        const built = buildDefinitionV6FromLegacyOutcome(
            legacyOutcome,
            tracker,
            session.isUriInWorkspace
        )

        if ('missingSourceUris' in built) {
            throw new UnverifiedResultError(`Resolved declaration lacks committed source evidence for: ${built.missingSourceUris.join(', ')}.`)
        }

        return built.result
    }

    async resolveReferencesV6 (
        params: ReferencesV6Params,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<ReferencesV6Result> {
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
    ): { position: Position, entity: NavigationEntityWithoutId } {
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

        const sourceRecord = buildNavigationSourceRecord(entry)
        if (sourceRecord == null) {
            throw createTargetSelectionError(
                'target_incomplete',
                `Cannot establish unique target in "${canonicalUri}": committed source evidence is unavailable.`,
                { failedFiles: [{ uri: canonicalUri, reason: 'Missing committed source digest or version evidence.' }] }
            )
        }

        const fileKey = canonicalFileKey(canonicalUri)
        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: new Set([fileKey]),
            failedFiles: [],
            skippedFiles: [],
            fileInfoIndex: this.deps.fileInfoIndex,
            trackedView: tracker
        })

        const queryRes = catalog.query({
            scopeKind: 'file',
            view: 'physical',
            selector,
            depth: 0
        })

        if (queryRes.status !== 'complete') {
            const reason = queryRes.reason ?? 'File scope is incomplete for named target selection.'
            const failedFiles = queryRes.failedFiles.length > 0
                ? queryRes.failedFiles.map(u => ({ uri: u, reason }))
                : [{ uri: canonicalUri, reason }]
            throw createTargetSelectionError(
                'target_incomplete',
                `Cannot establish unique target in "${canonicalUri}": ${reason}`,
                { failedFiles }
            )
        }

        const byId = new Map(queryRes.symbols.map(s => [s.id, s]))
        let matched = queryRes.matchedRootIds
            .map(id => byId.get(id))
            .filter((s): s is NonNullable<typeof s> => s != null)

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
            const exactRes = catalog.query({
                scopeKind: 'file',
                view: 'physical',
                selector: exactSelector,
                depth: 0
            })
            const exactById = new Map(exactRes.symbols.map(s => [s.id, s]))
            const exactMatched = exactRes.matchedRootIds
                .map(id => exactById.get(id))
                .filter((s): s is NonNullable<typeof s> => s != null)
            if (exactMatched.length === 1) {
                matched = exactMatched
            }
        }

        if (matched.length > 1) {
            throw createTargetSelectionError(
                'target_ambiguous',
                `Multiple symbols in "${canonicalUri}" match the requested selector.`,
                {
                    candidates: matched.map(m => ({
                        label: m.qualifiedName ?? m.namePath,
                        uri: m.uri
                    }))
                }
            )
        }

        const selected = matched[0]
        const sourceIndex = new SourceIndex(entry.normalizedSourceText)
        const flattened = flattenPhysicalSymbolTree(entry.codeInfo, sourceIndex)
        const flatMatch = flattened.find(
            f => f.namePath === selected.namePath && areRangesEqual(f.leaf.symbol.selectionRange, selected.selectionRange)
        )
        if (flatMatch == null) {
            throw createTargetSelectionError(
                'target_incomplete',
                `Selected symbol "${selected.namePath}" could not be aligned with committed physical tree in "${canonicalUri}".`,
                { failedFiles: [{ uri: canonicalUri, reason: 'Physical symbol tree mismatch.' }] }
            )
        }

        return {
            position: selected.selectionRange.start,
            entity: buildEntityFromFlattenedNode(canonicalUri, flatMatch)
        }
    }

    private resolvePhysicalOwnerForOccurrence (
        occUri: string,
        occRange: Range,
        entry: Readonly<FileIndexEntry>
    ): { kind: 'entity', entity: NavigationEntityWithoutId } | { kind: 'unresolved', reason: string } {
        if (entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
            return { kind: 'unresolved', reason: 'Committed source or AST unavailable for owner attribution.' }
        }
        if (entry.errorInfo != null && entry.errorInfo.trim().length > 0) {
            return { kind: 'unresolved', reason: `File has parse errors: ${entry.errorInfo}` }
        }

        const canonicalUri = toCanonicalFileUri(occUri)
        const fullRange = computeFullAnalysisRange(entry.normalizedSourceText)
        const containsFullRange = (outer: Range, inner: Range): boolean =>
            comparePositions(outer.start, inner.start) <= 0 && comparePositions(inner.end, outer.end) <= 0

        if (!containsFullRange(fullRange, occRange)) {
            return { kind: 'unresolved', reason: 'Occurrence range is outside committed file bounds.' }
        }

        const sourceIndex = new SourceIndex(entry.normalizedSourceText)
        const flattened = flattenPhysicalSymbolTree(entry.codeInfo, sourceIndex)

        const pickDeepest = <T extends { readonly leaf: { readonly symbol: { readonly range: Range } } }>(
            candidates: readonly T[]
        ): { status: 'unique', item: T } | { status: 'ambiguous' } | { status: 'none' } => {
            if (candidates.length === 0) {
                return { status: 'none' }
            }
            // Minimal elements under range containment: no other candidate is strictly contained inside them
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
            // Verify every other enclosing candidate genuinely encloses the chosen one (strict nesting)
            const chosen = minimal[0]
            for (const other of candidates) {
                if (other !== chosen && !containsFullRange(other.leaf.symbol.range, chosen.leaf.symbol.range)) {
                    return { status: 'ambiguous' }
                }
            }
            return { status: 'unique', item: chosen }
        }

        // Priority 1: Deepest enclosing callable (function, method, constructor)
        const callables = flattened.filter(f =>
            (
                f.leaf.symbol.kind === SymbolKind.Function ||
                f.leaf.symbol.kind === SymbolKind.Method ||
                f.leaf.symbol.kind === SymbolKind.Constructor
            ) && containsFullRange(f.leaf.symbol.range, occRange)
        )
        const bestCallable = pickDeepest(callables)
        if (bestCallable.status === 'ambiguous') {
            return { kind: 'unresolved', reason: 'Conflicting enclosing callable ranges for occurrence.' }
        }
        if (bestCallable.status === 'unique') {
            return { kind: 'entity', entity: buildEntityFromFlattenedNode(canonicalUri, bestCallable.item) }
        }

        const enclosingClasses = flattened.filter(f =>
            f.leaf.symbol.kind === SymbolKind.Class && containsFullRange(f.leaf.symbol.range, occRange)
        )

        // Priority 2: Explicit section for script-level code (never inside a callable or class)
        if (enclosingClasses.length === 0) {
            const sections = flattened.filter(f =>
                f.leaf.symbol.kind === SymbolKind.Module && containsFullRange(f.leaf.symbol.range, occRange)
            )
            const bestSection = pickDeepest(sections)
            if (bestSection.status === 'ambiguous') {
                return { kind: 'unresolved', reason: 'Conflicting enclosing script section ranges for occurrence.' }
            }
            if (bestSection.status === 'unique') {
                return { kind: 'entity', entity: buildEntityFromFlattenedNode(canonicalUri, bestSection.item) }
            }
        }

        // Priority 3: Enclosing class for class-level code outside a callable
        const bestClass = pickDeepest(enclosingClasses)
        if (bestClass.status === 'ambiguous') {
            return { kind: 'unresolved', reason: 'Conflicting enclosing class ranges for occurrence.' }
        }
        if (bestClass.status === 'unique') {
            return { kind: 'entity', entity: buildEntityFromFlattenedNode(canonicalUri, bestClass.item) }
        }

        // Priority 4: Actual file ONLY for proven top-level code (reject partial boundary straddles)
        const straddlesBoundary = flattened.some(f => {
            const k = f.leaf.symbol.kind
            if (
                k !== SymbolKind.Function &&
                k !== SymbolKind.Method &&
                k !== SymbolKind.Constructor &&
                k !== SymbolKind.Class &&
                k !== SymbolKind.Module
            ) {
                return false
            }
            const r = f.leaf.symbol.range
            const startIn = isPositionWithinRange(occRange.start, r)
            const endIn = isPositionWithinRange(occRange.end, r)
            return startIn !== endIn
        })
        if (straddlesBoundary) {
            return { kind: 'unresolved', reason: 'Occurrence straddles enclosing symbol boundary.' }
        }

        return {
            kind: 'entity',
            entity: buildFileNavigationEntity(canonicalUri, entry.normalizedSourceText)
        }
    }

    private async runSingleReferencesAttempt (
        params: ReferencesV6Params,
        documentManager: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt
    ): Promise<ReferencesV6Result> {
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

        const { detailed, targetDeclarations, allMatchedSites, snapshot } = attemptOutcome
        guard.onValidate(() => {
            if (snapshot != null && !isWorkspaceAnalysisSnapshotUnchanged(snapshot, refDeps)) {
                throw new ConsistencyInvalidatedError('Workspace changed during reference analysis.')
            }
        })
        const legacyResult = detailed.result

        // Build target entity (from preselected named symbol, or materialized from targetDeclarations)
        const table = new NavigationEntityTableBuilder()
        let targetEntityId: string | undefined

        if (preselectedTargetEntity != null) {
            const targetEntry = tracker.getEntry(preselectedTargetEntity.uri)
            const id = table.addEntity(preselectedTargetEntity, targetEntry)
            if (id == null) {
                throw new UnverifiedResultError(`Selected target "${preselectedTargetEntity.namePath}" lacks committed source evidence.`)
            }
            targetEntityId = id
        } else if (targetDeclarations.length > 0) {
            const declSpecs = []
            const entryByUri = new Map<string, Readonly<FileIndexEntry>>()
            for (const declLoc of targetDeclarations) {
                const declUri = toCanonicalFileUri(declLoc.uri)
                const declEntry = tracker.getEntry(declUri)
                const spec = declEntry != null ? materializeEntityForResolvedLocation(declLoc, declEntry, 0) : null
                if (spec != null && declEntry != null) {
                    declSpecs.push(spec)
                    entryByUri.set(spec.entity.uri, declEntry)
                }
            }
            if (declSpecs.length > 0) {
                const primary = orderDeclarationEntitySpecs(declSpecs)[0]
                const id = table.addEntity(primary.entity, entryByUri.get(primary.entity.uri))
                if (id == null) {
                    throw new UnverifiedResultError(`Selected target at "${primary.entity.uri}" lacks committed source evidence.`)
                }
                targetEntityId = id
            }
        }

        const failedFilesSet = new Set<string>((legacyResult.failedFiles ?? []).map(u => toCanonicalFileUri(u)))
        const skippedFilesSet = new Set<string>((legacyResult.skippedFiles ?? []).map(u => toCanonicalFileUri(u)))
        const unresolvedCandidates: UnresolvedCandidateInfo[] = [...(legacyResult.unresolvedCandidates ?? [])]

        // Handle unsupported target outcomes explicitly (closed targetless vs target-verified variants)
        if (legacyResult.status === 'unsupported') {
            const unsupReason = (legacyResult.reason != null && legacyResult.reason.trim().length > 0)
                ? legacyResult.reason
                : 'Reference search is not supported for this target.'

            if (targetEntityId == null) {
                return {
                    status: 'unsupported',
                    reason: unsupReason,
                    entities: [],
                    sources: [],
                    occurrences: [],
                    failedFiles: Array.from(failedFilesSet).sort(),
                    skippedFiles: Array.from(skippedFilesSet).sort(),
                    unresolvedCandidates
                }
            }

            // Prove symbolScope only when the reference engine actually classified a reference-search scope
            const provedScope = detailed.target.kind !== 'none' ? legacyResult.symbolScope : undefined
            return {
                status: 'unsupported',
                targetEntityId,
                ...(provedScope != null ? { symbolScope: provedScope } : {}),
                reason: unsupReason,
                entities: table.buildEntities(),
                sources: table.buildSources(),
                occurrences: [],
                failedFiles: Array.from(failedFilesSet).sort(),
                skippedFiles: Array.from(skippedFilesSet).sort(),
                unresolvedCandidates
            }
        }

        if (targetEntityId == null) {
            throw new UnverifiedResultError('Selected reference target lacks verified declaration or committed source evidence.')
        }

        // Materialize occurrences, filter includeDeclaration/includeImports, and assign physical owners
        const occurrences: ReferenceOccurrenceV6[] = []
        const extraPartialReasons: string[] = []

        const sortedSites = [...allMatchedSites].sort((a, b) => {
            const ua = toCanonicalFileUri(a.location.uri)
            const ub = toCanonicalFileUri(b.location.uri)
            if (ua !== ub) {
                return ua < ub ? -1 : 1
            }
            const rc = compareRanges(a.location.range, b.location.range)
            if (rc !== 0) {
                return rc
            }
            return a.source < b.source ? -1 : (a.source > b.source ? 1 : 0)
        })

        for (const site of sortedSites) {
            const occUri = toCanonicalFileUri(site.location.uri)
            const isDeclaration = targetDeclarations.some(decl =>
                canonicalFileKey(decl.uri) === canonicalFileKey(occUri) &&
                areRangesEqual(decl.range, site.location.range)
            )

            if (!params.includeDeclaration && isDeclaration) {
                continue
            }
            if (!params.includeImports && site.source === 'import') {
                continue
            }

            const occEntry = tracker.getEntry(occUri)
            if (!table.addSourceForUri(occEntry, occUri) || occEntry == null) {
                // Missing source evidence for an occurrence -> omit occurrence, record failedFile, mark partial
                failedFilesSet.add(occUri)
                extraPartialReasons.push(`Omitted reference occurrence in "${occUri}" because committed source evidence is unavailable.`)
                continue
            }

            const ownerResolution = this.resolvePhysicalOwnerForOccurrence(occUri, site.location.range, occEntry)
            let owner: ReferenceOccurrenceOwnerV6
            if (ownerResolution.kind === 'entity') {
                const ownerId = table.addEntity(ownerResolution.entity, occEntry)
                if (ownerId == null) {
                    failedFilesSet.add(occUri)
                    extraPartialReasons.push(`Omitted reference occurrence in "${occUri}" because owner source evidence is unavailable.`)
                    continue
                }
                owner = { kind: 'entity', entityId: ownerId }
            } else {
                // Keep verified occurrence with explicit unresolved owner and mark coverage partial
                owner = { kind: 'unresolved', reason: ownerResolution.reason }
                extraPartialReasons.push(ownerResolution.reason)
            }

            occurrences.push({
                uri: occUri,
                range: site.location.range,
                source: site.source,
                isDeclaration,
                owner
            })
        }

        const failedFiles = Array.from(failedFilesSet).sort()
        const skippedFiles = Array.from(skippedFilesSet).sort()
        const hasUnresolvedOwner = occurrences.some(o => o.owner.kind === 'unresolved')
        const isPartial =
            legacyResult.status === 'partial' ||
            missingReleaseEnv ||
            failedFiles.length > 0 ||
            skippedFiles.length > 0 ||
            unresolvedCandidates.length > 0 ||
            hasUnresolvedOwner ||
            extraPartialReasons.length > 0

        if (!isPartial) {
            return {
                status: 'complete',
                targetEntityId,
                symbolScope: legacyResult.symbolScope,
                entities: table.buildEntities(),
                sources: table.buildSources(),
                occurrences,
                failedFiles: [],
                skippedFiles: [],
                unresolvedCandidates: []
            }
        }

        const reasonParts: string[] = []
        if (legacyResult.reason != null && legacyResult.reason.trim().length > 0) {
            reasonParts.push(legacyResult.reason)
        }
        if (missingReleaseEnv) {
            reasonParts.push('Could not determine MATLAB release information from MVM; release-aware import precedence could not be verified as complete.')
        }
        for (const r of extraPartialReasons) {
            if (!reasonParts.includes(r)) {
                reasonParts.push(r)
            }
        }
        const finalReason = reasonParts.length > 0
            ? reasonParts.join(' ')
            : 'Reference coverage is partial due to incomplete workspace or owner evidence.'

        return {
            status: 'partial',
            targetEntityId,
            symbolScope: legacyResult.symbolScope,
            reason: finalReason,
            entities: table.buildEntities(),
            sources: table.buildSources(),
            occurrences,
            failedFiles,
            skippedFiles,
            unresolvedCandidates
        }
    }

    async resolveImplementationsV7 (
        params: ImplementationsV7Params,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<ImplementationsV7Result> {
        return await this.runBoundAnalysis(params.target, documentManager, options, async guard => {
            await this.connect(guard, RequestType.Definition)
            return await this.runSingleImplementationsAttempt(params, documentManager, guard, options)
        })
    }

    private async runSingleImplementationsAttempt (
        params: ImplementationsV7Params,
        documentManager: TextDocuments<TextDocument>,
        guard: BoundAnalysisAttempt,
        options?: BoundAnalysisOptions
    ): Promise<ImplementationsV7Result> {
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
                status: 'unsupported',
                reason: 'MATLAB find_implementations requires MATLAB.indexWorkspace to be enabled.',
                implementationIds: [],
                entities: [],
                sources: [],
                failedFiles: [],
                skippedFiles: [],
                unresolvedSuperclasses: [],
                cycles: []
            }
        }

        options?.onAttempt?.()

        // Resolve release environment BEFORE preparing and pinning target state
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

        // Await single-flight workspace indexing barrier
        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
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
                status: 'unsupported',
                reason: 'Workspace indexing is disabled or unsupported by the client.',
                implementationIds: [],
                entities: [],
                sources: [],
                failedFiles: [],
                skippedFiles: [],
                unresolvedSuperclasses: [],
                cycles: []
            }
        }

        // Flush open documents so live buffers are reflected in the workspace snapshot
        if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
        } else if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsIndexed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
        }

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

        const evalOutcome = await evaluateImplementationsSingleAttempt(
            canonicalUri,
            selectedPosition,
            wsState,
            config,
            pathEpoch,
            snapshot,
            implDeps
        )

        if (evalOutcome.target.kind === 'unresolved_external_class') {
            const partialReason = (evalOutcome.reason != null && evalOutcome.reason.trim().length > 0)
                ? evalOutcome.reason
                : 'Implementation search is partial because external superclass metadata could not be resolved.'
            const failedFiles = Array.from(new Set<string>(evalOutcome.failedFiles.map(u => toCanonicalFileUri(u)))).sort()
            const skippedFiles = Array.from(new Set<string>(evalOutcome.skippedFiles.map(u => toCanonicalFileUri(u)))).sort()
            return {
                status: 'partial',
                reason: partialReason,
                implementationIds: [],
                entities: [],
                sources: [],
                failedFiles,
                skippedFiles,
                unresolvedSuperclasses: [...evalOutcome.unresolvedSuperclasses],
                cycles: [...evalOutcome.cycles]
            }
        }

        // Materialize target identity
        const table = new NavigationEntityTableBuilder()
        let wireTarget: ImplementationTargetV7 | undefined
        let targetEntityKind: NavigationEntityWithoutId['entityKind'] | undefined

        if (evalOutcome.target.kind === 'external') {
            wireTarget = {
                kind: 'external',
                externalTarget: evalOutcome.target.externalTarget
            }
        } else if (preselectedTargetEntity != null) {
            const targetEntry = tracker.getEntry(preselectedTargetEntity.uri)
            const id = table.addEntity(preselectedTargetEntity, targetEntry)
            if (id == null) {
                throw new UnverifiedResultError(`Selected target "${preselectedTargetEntity.namePath}" lacks committed source evidence.`)
            }
            wireTarget = { kind: 'entity', entityId: id }
            targetEntityKind = preselectedTargetEntity.entityKind
        } else if (evalOutcome.target.kind === 'local') {
            const declLoc = evalOutcome.target.declarationLocation
            const declUri = toCanonicalFileUri(declLoc.uri)
            const declEntry = tracker.getEntry(declUri)
            const materializedTarget = materializeExactSymbolEntityForLocation(declLoc, declEntry, {
                expectedKinds: evalOutcome.target.expectedKinds
            })
            if (materializedTarget != null) {
                const id = table.addEntity(materializedTarget, declEntry)
                if (id == null) {
                    throw new UnverifiedResultError(`Selected target at "${declUri}" lacks committed source evidence.`)
                }
                wireTarget = { kind: 'entity', entityId: id }
                targetEntityKind = materializedTarget.entityKind
            } else if (evalOutcome.status !== 'unsupported') {
                throw new UnverifiedResultError(`Selected target at "${declUri}" could not be aligned with a unique physical symbol.`)
            }
        }

        const failedFilesSet = new Set<string>(evalOutcome.failedFiles.map(u => toCanonicalFileUri(u)))
        const skippedFilesSet = new Set<string>(evalOutcome.skippedFiles.map(u => toCanonicalFileUri(u)))
        const unresolvedSuperclasses = [...evalOutcome.unresolvedSuperclasses]
        const cycles = [...evalOutcome.cycles]

        // Unsupported exit path (targetless or target-verified)
        if (evalOutcome.status === 'unsupported') {
            const unsupReason = (evalOutcome.reason != null && evalOutcome.reason.trim().length > 0)
                ? evalOutcome.reason
                : 'Implementation lookup is not supported for this target.'

            const failedFiles = Array.from(failedFilesSet).sort()
            const skippedFiles = Array.from(skippedFilesSet).sort()

            if (wireTarget == null) {
                return {
                    status: 'unsupported',
                    reason: unsupReason,
                    implementationIds: [],
                    entities: [],
                    sources: [],
                    failedFiles,
                    skippedFiles,
                    unresolvedSuperclasses,
                    cycles
                }
            }

            return {
                status: 'unsupported',
                target: wireTarget,
                reason: unsupReason,
                implementationIds: [],
                entities: table.buildEntities(),
                sources: table.buildSources(),
                failedFiles,
                skippedFiles,
                unresolvedSuperclasses,
                cycles
            }
        }

        if (wireTarget == null || (wireTarget.kind === 'entity' && targetEntityKind !== 'symbol')) {
            throw new UnverifiedResultError('Selected implementation target lacks a verified physical symbol or committed source evidence.')
        }

        // Materialize unique physical implementation symbols (never creating variable bindings)
        const extraPartialReasons: string[] = []
        const matchedEntities: Array<{ readonly entity: Omit<SymbolNavigationEntity, 'id'>, readonly entry: Readonly<FileIndexEntry> }> = []

        for (const site of evalOutcome.sites) {
            const siteUri = toCanonicalFileUri(site.location.uri)
            const siteEntry = tracker.getEntry(siteUri)
            if (siteEntry == null || siteEntry.status !== 'ok' || buildNavigationSourceRecord(siteEntry) == null) {
                failedFilesSet.add(siteUri)
                extraPartialReasons.push(`Omitted implementation in "${siteUri}" because committed source evidence is unavailable.`)
                continue
            }
            const entity = materializeExactSymbolEntityForLocation(site.location, siteEntry, {
                expectedKinds: site.expectedKinds,
                allowSection: false
            })
            if (entity == null || entity.entityKind !== 'symbol') {
                extraPartialReasons.push(`Omitted implementation in "${siteUri}" because no unique physical symbol matched the declared range.`)
                continue
            }
            matchedEntities.push({ entity, entry: siteEntry })
        }

        matchedEntities.sort((a, b) => {
            if (a.entity.uri !== b.entity.uri) {
                return a.entity.uri < b.entity.uri ? -1 : 1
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
            const id = table.addEntity(item.entity, item.entry)
            if (id == null) {
                failedFilesSet.add(item.entity.uri)
                extraPartialReasons.push(`Omitted implementation in "${item.entity.uri}" because committed source evidence is unavailable.`)
                continue
            }
            if (!seenImplIds.has(id)) {
                seenImplIds.add(id)
                implementationIds.push(id)
            }
        }

        const failedFiles = Array.from(failedFilesSet).sort()
        const skippedFiles = Array.from(skippedFilesSet).sort()
        const isPartial =
            evalOutcome.status === 'partial' ||
            missingReleaseEnv ||
            failedFiles.length > 0 ||
            skippedFiles.length > 0 ||
            unresolvedSuperclasses.length > 0 ||
            cycles.length > 0 ||
            extraPartialReasons.length > 0

        if (!isPartial) {
            return {
                status: 'complete',
                target: wireTarget,
                implementationIds,
                entities: table.buildEntities(),
                sources: table.buildSources(),
                failedFiles: [],
                skippedFiles: [],
                unresolvedSuperclasses: [],
                cycles: []
            }
        }

        const reasonParts: string[] = []
        if (evalOutcome.reason != null && evalOutcome.reason.trim().length > 0) {
            reasonParts.push(evalOutcome.reason)
        }
        if (missingReleaseEnv) {
            reasonParts.push('Could not determine MATLAB release information from MVM; release-aware import precedence could not be verified as complete.')
        }
        for (const r of extraPartialReasons) {
            if (!reasonParts.includes(r)) {
                reasonParts.push(r)
            }
        }
        const finalReason = reasonParts.length > 0
            ? reasonParts.join(' ')
            : 'Implementation search is partial due to incomplete workspace or symbol evidence.'

        return {
            status: 'partial',
            target: wireTarget,
            reason: finalReason,
            implementationIds,
            entities: table.buildEntities(),
            sources: table.buildSources(),
            failedFiles,
            skippedFiles,
            unresolvedSuperclasses,
            cycles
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
        let physicalEntity: NavigationEntityWithoutId | undefined
        let prototypeEntity: NavigationEntityWithoutId | undefined
        let prototypeEntry: Readonly<FileIndexEntry> | undefined
        let targetFunctionDeclRange: Range | null = null
        const extraSyncedFolders = [...syncedClassFolders]

        if (params.target.kind === 'script') {
            if (!isScriptEntry(pinnedEntry) || pinnedEntry.normalizedSourceText == null) {
                return makeUnsupportedOutgoingResult(
                    `Target file "${canonicalUri}" is not a MATLAB script; select a named function, method, or constructor instead.`
                )
            }

            physicalEntry = pinnedEntry
            physicalEntity = buildFileNavigationEntity(canonicalUri, pinnedEntry.normalizedSourceText)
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
                        const concreteUri = toCanonicalFileUri(getFunctionScopeOwnerUri(concreteScope))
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
                                if (rawExisting == null || rawExisting.status !== 'ok' || buildNavigationSourceRecord(rawExisting) == null) {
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
                            concreteEntry,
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
                preSyncedClassFolders: extraSyncedFolders
            }
        )

        let callerCtx = session.primaryOwnedScopes[0]
        if (targetFunctionDeclRange != null) {
            const matchedCtx = session.primaryOwnedScopes.find(
                ctx => ctx.scope instanceof MatlabFunctionScopeInfo &&
                    areRangesEqual(ctx.scope.declarationNameId.range, targetFunctionDeclRange as Range)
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
