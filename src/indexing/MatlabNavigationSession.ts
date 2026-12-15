// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import {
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
    createTargetSelectionError,
    DefinitionV6Params,
    DefinitionV6Result,
    ImplementationsV7Params,
    ImplementationsV7Result,
    ImplementationTargetV7,
    NamedNavigationSelector,
    NamedReferenceTarget,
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

export class BoundInputStaleError extends Error {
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

/**
 * Owns v7 source-bound navigation sessions, targeted dependency tracking, committed-source
 * verification, entity/source closure construction, and the single 2-attempt server budget.
 */
export default class MatlabNavigationSession {
    private readonly readDiskBytes: (fsPath: string) => Promise<Buffer>

    constructor (
        private readonly deps: NavigationSessionDependencies,
        private readonly definitionProvider?: DefinitionProvider
    ) {
        this.readDiskBytes = deps.readDiskBytes ?? (async (fsPath: string) => await fs.readFile(fsPath))
    }

    /**
     * Verifies that the current live source state (open buffer or on-disk raw bytes)
     * matches the exact bound `source` record without opening closed files.
     */
    async verifyBoundSourceMatchesCurrent (
        source: NavigationSourceRecord,
        documentManager: TextDocuments<TextDocument>
    ): Promise<TextDocument | null> {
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
    verifyCommittedEntryMatchesBoundSource (
        entry: Readonly<FileIndexEntry> | undefined,
        source: NavigationSourceRecord
    ): asserts entry is Readonly<FileIndexEntry> {
        const canonicalUri = toCanonicalFileUri(source.uri)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
            if (entry?.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    entry.errorInfo ?? `Failed to index target file "${canonicalUri}".`
                )
            }
            const detail = entry?.status === 'skippedSizeLimit'
                ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                : (entry?.errorInfo ?? `Target file "${canonicalUri}" lacks committed parse evidence.`)
            throw new ResponseError(LSPErrorCodes.RequestFailed, detail)
        }

        const record = buildNavigationSourceRecord(entry)
        if (record == null) {
            throw new ResponseError(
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

    /**
     * Prepares a bound source record using its actual open or closed lifecycle (never opening closed files),
     * and guarantees both current source and committed parse match the bound source record.
     */
    async prepareBoundSource (
        source: NavigationSourceRecord,
        documentManager: TextDocuments<TextDocument>
    ): Promise<{ canonicalUri: string, openDoc: TextDocument | null, entry: Readonly<FileIndexEntry>, syncedClassFolders: string[] }> {
        const canonicalUri = toCanonicalFileUri(source.uri)

        // Snapshot scalars before the first await. The index updates its entries in place.
        const initialEntry = this.deps.fileInfoIndex.getEntry(canonicalUri)
        const initialOpenGeneration = initialEntry?.lifecycleState === 'open' ? initialEntry.generation : undefined
        const lastClosedGeneration = initialEntry?.lastClosedGeneration
        const openDoc = await this.verifyBoundSourceMatchesCurrent(source, documentManager)

        const recheckSource = async (): Promise<Readonly<FileIndexEntry> | undefined> => {
            await this.verifyBoundSourceMatchesCurrent(source, documentManager)
            const current = this.deps.fileInfoIndex.getEntry(canonicalUri)
            if (
                current?.lastClosedGeneration !== lastClosedGeneration ||
                (initialOpenGeneration != null && current?.generation !== initialOpenGeneration)
            ) {
                throw new BoundInputStaleError(
                    `Bound document "${canonicalUri}" underwent a lifecycle transition during preparation.`
                )
            }
            return current
        }

        let syncedClassFolders: string[]
        try {
            syncedClassFolders = await this.prepareBoundIndex(canonicalUri, source, openDoc, documentManager)
        } catch (error) {
            // A close or deletion can make parsing fail. Report stale input before an indexing error.
            await recheckSource()
            throw error
        }

        const entry = await recheckSource()
        this.verifyCommittedEntryMatchesBoundSource(entry, source)
        return { canonicalUri, openDoc, entry, syncedClassFolders }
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
                    throw new ResponseError(
                        LSPErrorCodes.RequestFailed,
                        `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                    )
                }
                throw new ResponseError(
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
                        throw new ResponseError(
                            LSPErrorCodes.RequestFailed,
                            `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                        )
                    }
                    if (idxRes.status !== 'ok') {
                        throw new ResponseError(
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

    /**
     * Prepares a bound input target using its actual open or closed lifecycle (never opening closed files),
     * and guarantees both current source and committed parse match the bound source record.
     */
    async prepareBoundTarget (
        target: BoundPositionTarget,
        documentManager: TextDocuments<TextDocument>
    ): Promise<{ canonicalUri: string, openDoc: TextDocument | null, entry: Readonly<FileIndexEntry>, syncedClassFolders: string[] }> {
        return await this.prepareBoundSource(target.source, documentManager)
    }

    /**
     * Executes `matlab/definitionWithStatus` (v6) with exact bound-input enforcement,
     * targeted semantic read tracking, and at most two server attempts.
     */
    async resolveDefinitionV6 (
        params: DefinitionV6Params,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionV6Result> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        let lastConsistencyReason = 'Semantic dependencies changed during definition resolution.'

        for (let attempt = 1; attempt <= MAX_CONSISTENCY_ATTEMPTS; attempt++) {
            try {
                return await this.runSingleDefinitionAttempt(params.target, documentManager)
            } catch (err) {
                if (err instanceof BoundInputStaleError) {
                    // Bound input mismatch or mutation is ALWAYS terminal; never retry or rebind.
                    throw new ResponseError(LSPErrorCodes.ContentModified, err.message)
                }
                if (err instanceof ConsistencyInvalidatedError) {
                    lastConsistencyReason = err.message
                    if (attempt < MAX_CONSISTENCY_ATTEMPTS) {
                        continue
                    }
                    throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
                }
                // Cancellation, preparation errors, RequestFailed, InvalidParams, InternalError keep original cause.
                throw err
            }
        }

        throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
    }

    private async runSingleDefinitionAttempt (
        target: BoundPositionTarget,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionV6Result> {
        const initialSessionRevision = typeof this.deps.matlabLifecycleManager.getEstablishedSessionRevision === 'function'
            ? this.deps.matlabLifecycleManager.getEstablishedSessionRevision()
            : null

        // 1. Prepare and verify bound target using its real open/closed lifecycle
        const { canonicalUri, openDoc, syncedClassFolders } = await this.prepareBoundTarget(target, documentManager)

        // 2. Ensure MATLAB path is synchronized before pinning epochs for this attempt
        let initialPathEpoch = this.deps.pathSynchronizer?.getPathEpoch() ?? 0
        if (this.deps.pathSynchronizer != null && typeof this.deps.pathSynchronizer.ensurePathReady === 'function') {
            try {
                initialPathEpoch = await this.deps.pathSynchronizer.ensurePathReady()
            } catch (err) {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `MATLAB path synchronization failed: ${String(err)}`
                )
            }
        }
        const initialResolverCacheEpoch = typeof this.deps.pathResolver.getCacheEpoch === 'function'
            ? this.deps.pathResolver.getCacheEpoch()
            : 0

        // 3. Create targeted read tracker and pin the prepared input entry
        const tracker = new NavigationReadTracker(
            this.deps.fileInfoIndex,
            this.deps.pathSynchronizer,
            this.deps.pathResolver,
            this.deps.matlabLifecycleManager,
            initialPathEpoch,
            initialResolverCacheEpoch,
            initialSessionRevision,
            canonicalFileKey(canonicalUri)
        )
        const pinnedTargetEntry = tracker.getEntry(canonicalUri)
        this.verifyCommittedEntryMatchesBoundSource(pinnedTargetEntry, target.source)

        // 4. Prepare semantic definition session using the tracked read view (no synthetic open document!)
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

        // 5. Resolve definition at the bound position
        const legacyOutcome = await session.resolveAtPosition(target.position)

        // 6. Build closed v6 entity + source result from pinned committed state
        const built = buildDefinitionV6FromLegacyOutcome(
            legacyOutcome,
            tracker,
            session.isUriInWorkspace
        )

        // 7. Re-verify bound input against current live source AND verify all pinned dependencies
        //    BEFORE deciding whether any missing-source error was caused by concurrent mutation.
        await this.verifyBoundSourceMatchesCurrent(target.source, documentManager)
        const consistency = tracker.checkConsistency()
        if (!consistency.consistent) {
            if (consistency.kind === 'bound_input') {
                throw new BoundInputStaleError(consistency.reason)
            }
            throw new ConsistencyInvalidatedError(consistency.reason)
        }

        if ('missingSourceUris' in built) {
            throw new ResponseError(
                LSPErrorCodes.RequestFailed,
                `Resolved declaration lacks committed source evidence for: ${built.missingSourceUris.join(', ')}.`
            )
        }

        return built.result
    }

    /**
     * Executes `matlab/referencesWithStatus` (protocol v6) for either a source-bound position
     * or a file-scoped named selector, returning occurrences, physical owners, target entity,
     * and committed source records within one shared 2-attempt server budget.
     */
    async resolveReferencesV6 (
        params: ReferencesV6Params,
        documentManager: TextDocuments<TextDocument>
    ): Promise<ReferencesV6Result> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.References, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        if (this.deps.workspaceIndexer == null || this.deps.pathSynchronizer == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Workspace cross-file indexing services are not initialized.'
            )
        }

        let lastConsistencyReason = 'Workspace or semantic dependencies changed during reference analysis.'

        for (let attempt = 1; attempt <= MAX_CONSISTENCY_ATTEMPTS; attempt++) {
            try {
                return await this.runSingleReferencesAttempt(params, documentManager)
            } catch (err) {
                if (err instanceof BoundInputStaleError) {
                    // Stale bound input is always terminal; never retry or rebind.
                    throw new ResponseError(LSPErrorCodes.ContentModified, err.message)
                }
                if (err instanceof ConsistencyInvalidatedError) {
                    lastConsistencyReason = err.message
                    if (attempt < MAX_CONSISTENCY_ATTEMPTS) {
                        continue
                    }
                    throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
                }
                throw err
            }
        }

        throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
    }

    private async prepareNamedNavigationFile (
        target: NamedReferenceTarget,
        documentManager: TextDocuments<TextDocument>
    ): Promise<{ canonicalUri: string, entry: Readonly<FileIndexEntry> | undefined }> {
        const canonicalUri = toCanonicalFileUri(target.uri)

        if (this.deps.workspaceIndexer != null && typeof this.deps.workspaceIndexer.awaitPendingMutations === 'function') {
            await this.deps.workspaceIndexer.awaitPendingMutations()
        }

        const openDoc = findOpenDocumentByUri(documentManager, canonicalUri)
        if (openDoc != null) {
            if (typeof this.deps.documentIndexer.ensureDocumentParsed === 'function') {
                await this.deps.documentIndexer.ensureDocumentParsed(openDoc)
            } else {
                await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(openDoc)
            }
        } else {
            const existing = this.deps.fileInfoIndex.getEntry(canonicalUri)
            if (existing == null || existing.status !== 'ok' || buildNavigationSourceRecord(existing) == null) {
                if (typeof this.deps.indexer.ensureClosedFileIndexedFromDisk === 'function') {
                    const idxRes = await this.deps.indexer.ensureClosedFileIndexedFromDisk(canonicalUri)
                    if (idxRes.status === 'stale') {
                        throw new ConsistencyInvalidatedError(`File "${canonicalUri}" changed while indexing for named selection.`)
                    }
                } else if (typeof this.deps.indexer.indexFileFromDisk === 'function') {
                    await this.deps.indexer.indexFileFromDisk(canonicalUri)
                } else if (typeof this.deps.indexer.indexFile === 'function') {
                    await this.deps.indexer.indexFile(canonicalUri)
                }
            }
        }

        // Flush open documents and sync @Class siblings if target resides in an @Class folder
        if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
        } else if (typeof this.deps.documentIndexer.ensureAllOpenDocumentsIndexed === 'function') {
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
        }

        const preparedEntry = this.deps.fileInfoIndex.getEntry(canonicalUri)
        const classDefFolder = preparedEntry?.codeInfo?.classDefFolder ??
            (() => {
                const assoc = getAssociatedClassdefUriFromClassFolder(canonicalUri)
                if (assoc == null) {
                    return undefined
                }
                const lastSlash = assoc.lastIndexOf('/')
                return lastSlash > 0 ? assoc.slice(0, lastSlash) : undefined
            })()
        if (classDefFolder != null && this.deps.workspaceIndexer != null) {
            if (typeof this.deps.workspaceIndexer.indexClassFolderSiblings === 'function') {
                await this.deps.workspaceIndexer.indexClassFolderSiblings(classDefFolder, { doNotJoinActiveWorkspaceScan: true })
            } else if (typeof this.deps.indexer.indexFolders === 'function') {
                await this.deps.indexer.indexFolders([classDefFolder])
            }
        }

        return {
            canonicalUri,
            entry: this.deps.fileInfoIndex.getEntry(canonicalUri)
        }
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
        documentManager: TextDocuments<TextDocument>
    ): Promise<ReferencesV6Result> {
        const initialSessionRevision = typeof this.deps.matlabLifecycleManager.getEstablishedSessionRevision === 'function'
            ? this.deps.matlabLifecycleManager.getEstablishedSessionRevision()
            : null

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

        let canonicalUri: string
        let selectedPosition: Position
        let preselectedTargetEntity: NavigationEntityWithoutId | null = null
        let boundInputKey: string | undefined

        if (params.target.kind === 'position') {
            const prepared = await this.prepareBoundTarget(params.target, documentManager)
            canonicalUri = prepared.canonicalUri
            selectedPosition = params.target.position
            boundInputKey = canonicalFileKey(canonicalUri)
        } else {
            const prepared = await this.prepareNamedNavigationFile(params.target, documentManager)
            canonicalUri = prepared.canonicalUri
            selectedPosition = Position.create(0, 0)
        }

        // Ensure MATLAB path is synchronized BEFORE pinning initialPathEpoch so cold-start
        // path initialization (0 -> 1) does not self-invalidate attempt 1.
        let initialPathEpoch = pathSynchronizer.getPathEpoch()
        if (typeof pathSynchronizer.ensurePathReady === 'function') {
            try {
                initialPathEpoch = await pathSynchronizer.ensurePathReady()
            } catch (err) {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `MATLAB path synchronization failed: ${String(err)}`
                )
            }
        }
        const initialResolverCacheEpoch = typeof this.deps.pathResolver.getCacheEpoch === 'function'
            ? this.deps.pathResolver.getCacheEpoch()
            : 0
        const tracker = new NavigationReadTracker(
            this.deps.fileInfoIndex,
            pathSynchronizer,
            this.deps.pathResolver,
            this.deps.matlabLifecycleManager,
            initialPathEpoch,
            initialResolverCacheEpoch,
            initialSessionRevision,
            boundInputKey
        )
        const pinnedTargetEntry = tracker.getEntry(canonicalUri)
        if (params.target.kind === 'position') {
            this.verifyCommittedEntryMatchesBoundSource(pinnedTargetEntry, params.target.source)
        } else {
            try {
                const selected = this.selectNamedNavigationTarget(canonicalUri, params.target.selector, pinnedTargetEntry, tracker)
                selectedPosition = selected.position
                preselectedTargetEntity = selected.entity
            } catch (err) {
                const consistency = tracker.checkConsistency()
                if (!consistency.consistent) {
                    if (consistency.kind === 'bound_input') {
                        throw new BoundInputStaleError(consistency.reason)
                    }
                    throw new ConsistencyInvalidatedError(consistency.reason)
                }
                throw err
            }
        }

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
            // Re-check bound input first: if the bound input itself changed, fail terminally without retry!
            if (params.target.kind === 'position') {
                await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
            }
            throw new ConsistencyInvalidatedError(attemptOutcome.reason)
        }

        const { detailed, targetDeclarations, allMatchedSites, snapshot } = attemptOutcome
        const legacyResult = detailed.result

        // Build target entity (from preselected named symbol, or materialized from targetDeclarations)
        const table = new NavigationEntityTableBuilder()
        let targetEntityId: string | undefined

        if (preselectedTargetEntity != null) {
            const targetEntry = tracker.getEntry(preselectedTargetEntity.uri)
            const id = table.addEntity(preselectedTargetEntity, targetEntry)
            if (id == null) {
                await this.validateReferenceAttemptFinalConsistency(params, documentManager, snapshot, refDeps, tracker)
                throw new ResponseError(
                    LSPErrorCodes.RequestFailed,
                    `Selected target "${preselectedTargetEntity.namePath}" lacks committed source evidence.`
                )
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
                    await this.validateReferenceAttemptFinalConsistency(params, documentManager, snapshot, refDeps, tracker)
                    throw new ResponseError(
                        LSPErrorCodes.RequestFailed,
                        `Selected target at "${primary.entity.uri}" lacks committed source evidence.`
                    )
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
            await this.validateReferenceAttemptFinalConsistency(params, documentManager, snapshot, refDeps, tracker)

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
            await this.validateReferenceAttemptFinalConsistency(params, documentManager, snapshot, refDeps, tracker)
            throw new ResponseError(
                LSPErrorCodes.RequestFailed,
                'Selected reference target lacks verified declaration or committed source evidence.'
            )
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

        // Validate final consistency BEFORE returning (bound input + workspace snapshot + tracker + session)
        await this.validateReferenceAttemptFinalConsistency(params, documentManager, snapshot, refDeps, tracker)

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

    private async validateReferenceAttemptFinalConsistency (
        params: ReferencesV6Params,
        documentManager: TextDocuments<TextDocument>,
        snapshot: Parameters<typeof isWorkspaceAnalysisSnapshotUnchanged>[0] | undefined,
        refDeps: CrossFileReferencesDependencies,
        tracker: NavigationReadTracker
    ): Promise<void> {
        if (params.target.kind === 'position') {
            await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
        }

        const consistency = tracker.checkConsistency()
        if (!consistency.consistent) {
            if (consistency.kind === 'bound_input') {
                throw new BoundInputStaleError(consistency.reason)
            }
            throw new ConsistencyInvalidatedError(consistency.reason)
        }

        if (snapshot != null && !isWorkspaceAnalysisSnapshotUnchanged(snapshot, refDeps)) {
            throw new ConsistencyInvalidatedError('Workspace snapshot changed before returning reference result.')
        }
    }

    /**
     * Executes `matlab/resolveImplementations` (protocol v7) for either a source-bound position
     * or a file-scoped named selector, returning verified physical entities and committed source
     * records within one shared 2-attempt server budget.
     */
    async resolveImplementationsV7 (
        params: ImplementationsV7Params,
        documentManager: TextDocuments<TextDocument>,
        options?: { readonly onAttempt?: () => void }
    ): Promise<ImplementationsV7Result> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        if (this.deps.workspaceIndexer == null || this.deps.pathSynchronizer == null) {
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

        let lastConsistencyReason = 'Workspace or semantic dependencies changed during implementation analysis.'

        for (let attempt = 1; attempt <= MAX_CONSISTENCY_ATTEMPTS; attempt++) {
            try {
                return await this.runSingleImplementationsAttempt(params, documentManager, options)
            } catch (err) {
                if (err instanceof BoundInputStaleError) {
                    // Bound input mismatch or mutation is ALWAYS terminal; never retry or rebind.
                    throw new ResponseError(LSPErrorCodes.ContentModified, err.message)
                }
                if (err instanceof ConsistencyInvalidatedError) {
                    lastConsistencyReason = err.message
                    if (attempt < MAX_CONSISTENCY_ATTEMPTS) {
                        continue
                    }
                    throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
                }
                throw err
            }
        }

        throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
    }

    private async runSingleImplementationsAttempt (
        params: ImplementationsV7Params,
        documentManager: TextDocuments<TextDocument>,
        options?: { readonly onAttempt?: () => void }
    ): Promise<ImplementationsV7Result> {
        options?.onAttempt?.()

        const initialSessionRevision = typeof this.deps.matlabLifecycleManager.getEstablishedSessionRevision === 'function'
            ? this.deps.matlabLifecycleManager.getEstablishedSessionRevision()
            : null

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
            if (params.target.kind === 'position') {
                await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
            }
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

        let canonicalUri: string
        let selectedPosition: Position
        let preselectedTargetEntity: NavigationEntityWithoutId | null = null
        let boundInputKey: string | undefined

        if (params.target.kind === 'position') {
            const prepared = await this.prepareBoundTarget(params.target, documentManager)
            canonicalUri = prepared.canonicalUri
            selectedPosition = params.target.position
            boundInputKey = canonicalFileKey(canonicalUri)
        } else {
            const prepared = await this.prepareNamedNavigationFile(params.target, documentManager)
            canonicalUri = prepared.canonicalUri
            selectedPosition = Position.create(0, 0)
        }

        // Await single-flight workspace indexing barrier
        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
        let wsState: WorkspaceIndexState
        try {
            wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
        } catch (err: unknown) {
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
            if (params.target.kind === 'position') {
                await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
            }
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

        // Ensure MATLAB path is synchronized BEFORE pinning initialPathEpoch
        let pathEpoch = pathSynchronizer.getPathEpoch()
        if (typeof pathSynchronizer.ensurePathReady === 'function') {
            try {
                pathEpoch = await pathSynchronizer.ensurePathReady()
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
            }
        }

        const initialResolverCacheEpoch = typeof this.deps.pathResolver.getCacheEpoch === 'function'
            ? this.deps.pathResolver.getCacheEpoch()
            : 0
        const tracker = new NavigationReadTracker(
            this.deps.fileInfoIndex,
            pathSynchronizer,
            this.deps.pathResolver,
            this.deps.matlabLifecycleManager,
            pathEpoch,
            initialResolverCacheEpoch,
            initialSessionRevision,
            boundInputKey
        )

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
            workspaceEpoch: wsState.epoch,
            pathEpoch
        })

        // Re-verify bound input or perform tracked named target selection
        if (params.target.kind === 'position') {
            await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
            const pinnedTargetEntry = tracker.getEntry(canonicalUri)
            this.verifyCommittedEntryMatchesBoundSource(pinnedTargetEntry, params.target.source)
        } else {
            const pinnedTargetEntry = tracker.getEntry(canonicalUri)
            try {
                const selected = this.selectNamedNavigationTarget(canonicalUri, params.target.selector, pinnedTargetEntry, tracker)
                selectedPosition = selected.position
                preselectedTargetEntity = selected.entity
            } catch (err) {
                await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)
                throw err
            }
        }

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
            await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)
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
                await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)
                throw new ResponseError(
                    LSPErrorCodes.RequestFailed,
                    `Selected target "${preselectedTargetEntity.namePath}" lacks committed source evidence.`
                )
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
                    await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)
                    throw new ResponseError(
                        LSPErrorCodes.RequestFailed,
                        `Selected target at "${declUri}" lacks committed source evidence.`
                    )
                }
                wireTarget = { kind: 'entity', entityId: id }
                targetEntityKind = materializedTarget.entityKind
            } else if (evalOutcome.status !== 'unsupported') {
                await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)
                throw new ResponseError(
                    LSPErrorCodes.RequestFailed,
                    `Selected target at "${declUri}" could not be aligned with a unique physical symbol.`
                )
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
            await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)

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
            await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)
            throw new ResponseError(
                LSPErrorCodes.RequestFailed,
                'Selected implementation target lacks a verified physical symbol or committed source evidence.'
            )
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

        // Single unified final consistency check BEFORE returning
        await this.validateImplementationAttemptFinalConsistency(params, documentManager, snapshot, implDeps, tracker)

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

    private async validateImplementationAttemptFinalConsistency (
        params: ImplementationsV7Params,
        documentManager: TextDocuments<TextDocument>,
        snapshot: Parameters<typeof isWorkspaceAnalysisSnapshotUnchanged>[0],
        implDeps: ImplementationDependencies,
        tracker: NavigationReadTracker
    ): Promise<void> {
        if (params.target.kind === 'position') {
            await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
        }

        const consistency = tracker.checkConsistency()
        if (!consistency.consistent) {
            if (consistency.kind === 'bound_input') {
                throw new BoundInputStaleError(consistency.reason)
            }
            throw new ConsistencyInvalidatedError(consistency.reason)
        }

        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, implDeps)) {
            throw new ConsistencyInvalidatedError('Workspace snapshot changed before returning implementation result.')
        }
    }

    /**
     * Executes `matlab/resolveOutgoingCalls` (protocol v8) for either a file-scoped named
     * callable selector or a source-bound script file, supporting both `indexWorkspace` modes
     * within one shared 2-attempt server consistency budget.
     */
    async resolveOutgoingCalls (
        params: OutgoingParams,
        documentManager: TextDocuments<TextDocument>,
        options?: { readonly onAttempt?: () => void }
    ): Promise<OutgoingResult> {
        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.Definition, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        let lastConsistencyReason = 'Semantic dependencies changed during outgoing calls analysis.'

        for (let attempt = 1; attempt <= MAX_CONSISTENCY_ATTEMPTS; attempt++) {
            try {
                return await this.runSingleOutgoingCallsAttempt(params, documentManager, options)
            } catch (err) {
                if (err instanceof BoundInputStaleError) {
                    throw new ResponseError(LSPErrorCodes.ContentModified, err.message)
                }
                if (err instanceof ConsistencyInvalidatedError) {
                    lastConsistencyReason = err.message
                    if (attempt < MAX_CONSISTENCY_ATTEMPTS) {
                        continue
                    }
                    throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
                }
                throw err
            }
        }

        throw new ResponseError(LSPErrorCodes.ContentModified, lastConsistencyReason)
    }

    private async runSingleOutgoingCallsAttempt (
        params: OutgoingParams,
        documentManager: TextDocuments<TextDocument>,
        options?: { readonly onAttempt?: () => void }
    ): Promise<OutgoingResult> {
        options?.onAttempt?.()

        if (this.definitionProvider == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'DefinitionProvider is not configured on MatlabNavigationSession.'
            )
        }

        const initialSessionRevision = typeof this.deps.matlabLifecycleManager.getEstablishedSessionRevision === 'function'
            ? this.deps.matlabLifecycleManager.getEstablishedSessionRevision()
            : null

        let canonicalUri: string
        let initialOpenDoc: TextDocument | null = null
        let syncedClassFolders: string[] = []
        let boundInputKey: string | undefined

        if (params.target.kind === 'script') {
            const prepared = await this.prepareBoundSource(params.target.source, documentManager)
            canonicalUri = prepared.canonicalUri
            initialOpenDoc = prepared.openDoc
            syncedClassFolders = prepared.syncedClassFolders
            boundInputKey = canonicalFileKey(canonicalUri)
        } else {
            const prepared = await this.prepareNamedNavigationFile(params.target, documentManager)
            canonicalUri = prepared.canonicalUri
            initialOpenDoc = findOpenDocumentByUri(documentManager, canonicalUri) ?? null
            const classDefFolder = prepared.entry?.codeInfo?.classDefFolder ?? (() => {
                const assoc = getAssociatedClassdefUriFromClassFolder(canonicalUri)
                if (assoc == null) {
                    return undefined
                }
                const assocFs = tryGetNormalizedFsPath(assoc)
                return assocFs != null ? toCanonicalFileUri(dirnameNormalizedPath(assocFs)) : undefined
            })()
            if (classDefFolder != null) {
                syncedClassFolders = [classDefFolder]
            }
        }

        // Ensure MATLAB path is synchronized BEFORE pinning epochs for this attempt
        let initialPathEpoch = this.deps.pathSynchronizer?.getPathEpoch() ?? 0
        if (this.deps.pathSynchronizer != null && typeof this.deps.pathSynchronizer.ensurePathReady === 'function') {
            try {
                initialPathEpoch = await this.deps.pathSynchronizer.ensurePathReady()
            } catch (err) {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `MATLAB path synchronization failed: ${String(err)}`
                )
            }
        }
        const initialResolverCacheEpoch = typeof this.deps.pathResolver.getCacheEpoch === 'function'
            ? this.deps.pathResolver.getCacheEpoch()
            : 0

        const tracker = new NavigationReadTracker(
            this.deps.fileInfoIndex,
            this.deps.pathSynchronizer,
            this.deps.pathResolver,
            this.deps.matlabLifecycleManager,
            initialPathEpoch,
            initialResolverCacheEpoch,
            initialSessionRevision,
            boundInputKey
        )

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

        const validateConsistency = async (): Promise<void> => {
            await this.validateOutgoingAttemptFinalConsistency(
                params,
                documentManager,
                tracker,
                usedWorkingDirectory,
                initialWorkingDirectory
            )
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
            const pinnedEntry = tracker.getEntry(canonicalUri)
            this.verifyCommittedEntryMatchesBoundSource(pinnedEntry, params.target.source)

            if (!isScriptEntry(pinnedEntry) || pinnedEntry.normalizedSourceText == null) {
                await validateConsistency()
                return makeUnsupportedOutgoingResult(
                    `Target file "${canonicalUri}" is not a MATLAB script; select a named function, method, or constructor instead.`
                )
            }

            physicalEntry = pinnedEntry
            physicalEntity = buildFileNavigationEntity(canonicalUri, pinnedEntry.normalizedSourceText)
        } else {
            const pinnedEntry = tracker.getEntry(canonicalUri)
            let selected: { position: Position, entity: NavigationEntityWithoutId }
            try {
                selected = this.selectNamedNavigationTarget(canonicalUri, params.target.selector, pinnedEntry, tracker)
            } catch (err) {
                await validateConsistency()
                throw err
            }

            if (selected.entity.entityKind !== 'symbol') {
                await validateConsistency()
                return makeUnsupportedOutgoingResult(
                    `Outgoing calls are not supported on "${selected.entity.namePath}"; select a function, method, constructor, or script.`
                )
            }

            const symKind = selected.entity.symbolKind
            if (symKind === SymbolKind.Class) {
                await validateConsistency()
                return makeUnsupportedOutgoingResult(
                    `Outgoing calls are not supported on classdef declaration "${selected.entity.name}"; select a method or constructor instead.`
                )
            }
            if (symKind !== SymbolKind.Function && symKind !== SymbolKind.Method && symKind !== SymbolKind.Constructor) {
                await validateConsistency()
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
                            await validateConsistency()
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
                            await validateConsistency()
                            throw new ResponseError(
                                LSPErrorCodes.RequestFailed,
                                `Concrete method body for "${methodName}" in "${concreteUri}" could not be verified.`
                            )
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
            await validateConsistency()
            throw new ResponseError(
                LSPErrorCodes.RequestFailed,
                `Selected caller in "${physicalUri}" lacks committed parse evidence.`
            )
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
                await validateConsistency()
                throw new ResponseError(
                    LSPErrorCodes.RequestFailed,
                    `Selected callable "${physicalEntity.namePath}" could not be aligned with an executable scope in "${physicalUri}".`
                )
            }
            callerCtx = matchedCtx
        } else {
            const globalCtx = session.primaryOwnedScopes.find(ctx => ctx.scope instanceof MatlabGlobalScopeInfo)
            if (globalCtx == null) {
                await validateConsistency()
                throw new ResponseError(
                    LSPErrorCodes.RequestFailed,
                    `Script "${physicalUri}" lacks an executable global scope.`
                )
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

        let result: OutgoingResult
        try {
            result = await analyzeOutgoingCalls({
                caller: preparedCaller,
                session,
                trackedView: tracker,
                runResolver,
                getSynchronizedWorkingDirectory
            })
        } catch (err) {
            if (err instanceof ResponseError && err.code === LSPErrorCodes.RequestFailed) {
                await validateConsistency()
            }
            throw err
        }

        await validateConsistency()
        return result
    }

    private async validateOutgoingAttemptFinalConsistency (
        params: OutgoingParams,
        documentManager: TextDocuments<TextDocument>,
        tracker: NavigationReadTracker,
        usedWorkingDirectory: boolean,
        initialWorkingDirectory: string | null
    ): Promise<void> {
        // 1. Recheck synchronized working directory if used during this attempt
        let cwdChangedReason: string | null = null
        if (
            usedWorkingDirectory &&
            this.deps.pathSynchronizer != null &&
            typeof this.deps.pathSynchronizer.getSynchronizedWorkingDirectory === 'function'
        ) {
            const currentCwd = await this.deps.pathSynchronizer.getSynchronizedWorkingDirectory()
            if (currentCwd !== initialWorkingDirectory) {
                cwdChangedReason = `MATLAB synchronized working directory changed (${String(initialWorkingDirectory)} -> ${String(currentCwd)}).`
            }
        }

        // 2. Verify live bound source BEFORE interpreting any dependency invalidation so bound failures take priority
        if (params.target.kind === 'script') {
            await this.verifyBoundSourceMatchesCurrent(params.target.source, documentManager)
        }

        // 3. Synchronous tracker check AFTER the last await
        const consistency = tracker.checkConsistency()
        if (!consistency.consistent) {
            if (consistency.kind === 'bound_input') {
                throw new BoundInputStaleError(consistency.reason)
            }
            throw new ConsistencyInvalidatedError(consistency.reason)
        }

        if (cwdChangedReason != null) {
            throw new ConsistencyInvalidatedError(cwdChangedReason)
        }
    }
}
