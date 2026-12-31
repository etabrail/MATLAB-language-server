// Copyright 2022 - 2026 The MathWorks, Inc.

import ReadLeases from '../lifecycle/ReadLeases'
import { Range } from 'vscode-languageserver'
import type PhysicalFileAnalysis from './PhysicalFileAnalysis'
import Logger from '../logging/Logger'
import {
    canonicalFileKey,
    CanonicalFolderContainment,
    classifyCanonicalFileKey,
    getAssociatedClassdefUriFromClassFolder,
    PreparedCanonicalFolderKey,
    prepareCanonicalFolderKey,
    toCanonicalFileUri
} from '../utils/CanonicalUriUtils'

// NOTE: Things like "variable definitions" and "function references" refer
// to whether the *first component* of an identifier, not the entity
// referred to by the identifier as a whole, is a variable or function

/**
 * Representation of a conditional block's keyword ranges from computeCodeData
 */
interface RawConditionalBlock {
    range: RangeArray
    startKeywordRange: RangeArray
    endKeywordRange: RangeArray
    middleKeywordRanges: RangeArray[]
}

/**
 * Representation of a file's code data
 */
export interface CodeInfo {
    package: string | string[]
    sections: RawSectionInfo[]
    classReferences: RawNamedRange[]
    globalScope: GlobalScope
    conditionalBlocks: RawConditionalBlock[]
    hasClassInfo: boolean
    classDefFolder?: string
    errorInfo?: string
}

/**
 * Representation of the global scope of a file
 */
interface GlobalScope {
    variableDefinitions: RawIdentifier[]
    variableReferences: RawIdentifier[]
    functionOrUnboundReferences: RawFunctionOrUnboundIdentifier[]
    globals: string[]
    /**
     * Optional scalar ClassDefinition struct (NOT an array/cell).
     * Absent on non-class files AND on @ClassFolder supplementary method files
     * even when hasClassInfo === true.
     */
    classScope?: ClassDefinition
    functionScopes: FunctionDefinition[]
}

interface NamedScope {
    declarationNameId: RawNamedRange
    range: RangeArray
    isPublic: boolean
}

/**
 * Representation of a class definition
 */
interface ClassDefinition extends NamedScope {
    baseClasses: RawNamedRange[]
    propertiesBlocks: RawNamedRange[]
    enumerationsBlocks: RawNamedRange[]
    methodsBlocks: RawNamedRange[]
    eventsBlocks: RawNamedRange[]
    properties: RawScopedNamedRange[]
    enumerations: RawScopedNamedRange[]
    nestedScopes: FunctionDefinition[]
}

/**
 * Representation of a function
 */
interface RawArgumentsBlock {
    range: RangeArray
}

interface FunctionDefinition extends NamedScope {
    isPrototype: boolean
    variableDefinitions: RawIdentifier[]
    variableReferences: RawIdentifier[]
    functionOrUnboundReferences: RawFunctionOrUnboundIdentifier[]
    globals: string[]
    nestedScopes: FunctionDefinition[]
    isConstructor: boolean
    isStaticMethod: boolean
    inputArgs: string[]
    outputArgs: string[]
    argumentsBlocks: RawArgumentsBlock[]
}

/** ** Define "Raw" interfaces to define the structure coming from `computeCodeData` ****/
type RangeArray = [startLine: number, startCharacter: number, endLine: number, endCharacter: number]

interface RawNamedRange {
    name: string
    range: RangeArray
}

interface RawIdentifier extends RawNamedRange {
    components: RawNamedRange[]
}

interface RawFunctionOrUnboundIdentifier extends RawIdentifier {
    firstArgIdName?: string
}

interface RawScopedNamedRange extends RawNamedRange {
    isPublic: boolean
}

interface RawSectionInfo {
    name: string | string[]
    range: RangeArray
    isExplicit: boolean
}

/**
 * Parsed conditional block with LSP ranges
 */
export interface ConditionalBlockInfo {
    range: Range
    startKeywordRange: Range
    endKeywordRange: Range
    middleKeywordRanges: Range[]
}

/** ** Define standard interfaces which adhere to LSP ranges ****/

/**
 * Represents a range associated with a name
 */
export interface NamedRange {
    name: string
    range: Range
}

export interface Identifier extends NamedRange {
    components: NamedRange[]
}

export interface FunctionOrUnboundIdentifier extends Identifier {
    firstArgIdName?: string
}

export interface ScopedNamedRange extends NamedRange {
    isPublic: boolean
}

export interface SectionInfo extends NamedRange {
    isExplicit: boolean
}

export type FileIndexStatus = 'ok' | 'error' | 'skippedSizeLimit'
export type FileLifecycleState = 'open' | 'closed'

export interface IndexWriteToken {
    readonly canonicalKey: string
    readonly generation: number
    readonly source: FileLifecycleState
    readonly version?: number
}

export interface FileIndexEntry {
    readonly canonicalKey: string
    uri: string
    lifecycleState: FileLifecycleState
    generation: number
    /** Preserved across disk reindexing to detect an intervening editor session. */
    lastClosedGeneration?: number
    openVersion?: number
    indexedOpenVersion?: number
    status?: FileIndexStatus
    codeInfo?: MatlabCodeInfo
    rawCodeInfo?: CodeInfo
    normalizedSourceText?: string
    rawByteSha256?: string
    associatedClassKey?: string
    errorInfo?: string
}

/**
 * Typed read-tracking facade over `FileInfoIndex` used by authoritative navigation
 * analysis sessions so every intermediate semantic dependency (including delegated
 * resolvers) is pinned on first read and checked for consistency before returning.
 */
export interface TrackedFileInfoView {
    getEntry: (uri: string) => Readonly<FileIndexEntry> | undefined
    getEntryByCanonicalKey: (canonicalKey: string) => Readonly<FileIndexEntry> | undefined
    getCodeInfo: (uri: string) => MatlabCodeInfo | undefined
    getPhysicalFile: (uri: string) => PhysicalFileAnalysis | undefined
    recordClassFolderDependency: (classDefFolderUri: string) => void
    getClassFolderEntries: (classDefFolderUri: string) => ReadonlyArray<Readonly<FileIndexEntry>>
}

export interface ClearFolderOptions {
    preserveOpen?: boolean
}

export type FileIndexEntriesByFolder = ReadonlyMap<PreparedCanonicalFolderKey, ReadonlyArray<Readonly<FileIndexEntry>>>
export type FileIndexFolderLookup = (folder: PreparedCanonicalFolderKey) => ReadonlyArray<Readonly<FileIndexEntry>>

function matchesCanonicalFolder (
    entry: Readonly<FileIndexEntry>,
    folder: PreparedCanonicalFolderKey,
    includeExact: boolean
): boolean {
    const containment: CanonicalFolderContainment = classifyCanonicalFileKey(entry.canonicalKey, folder)
    return containment === 'descendant' || (includeExact && containment === 'exact')
}

interface ClassFileContribution {
    readonly canonicalKey: string
    readonly uri: string
    readonly rawCodeInfo: CodeInfo
    readonly generation: number
    readonly rawByteSha256?: string
}

interface ClassAggregateState {
    classInfo?: MatlabClassInfo
    readonly contributions: Map<string, ClassFileContribution>
    readonly invalidated: boolean
}

type ClassScopeInspection =
    | { kind: 'absent' }
    | { kind: 'present', classScope: ClassDefinition }
    | { kind: 'invalid', message: string }

const INVALID_CLASSDEF_REASON = 'Associated classdef file is missing or invalid.'

/** ** Define conversion helper functions ****/

// These helper functions convert from "Raw" interfaces (which use
// simple arrays for ranges) to standard interfaces (which use LSP
// Range objects).

function convertRange (rangeArr: RangeArray): Range {
    return Range.create(rangeArr[0], rangeArr[1], rangeArr[2], rangeArr[3])
}

function convertNamedRange (rawNamedRange: RawNamedRange): NamedRange {
    return {
        name: rawNamedRange.name,
        range: convertRange(rawNamedRange.range)
    }
}

function convertIdentifier (rawIdentifier: RawIdentifier): Identifier {
    return {
        name: rawIdentifier.name,
        range: convertRange(rawIdentifier.range),
        components: (rawIdentifier.components ?? []).map(convertNamedRange)
    }
}

function convertFunctionOrUnboundIdentifier (rawFunctionOrUnboundIdentifier: RawFunctionOrUnboundIdentifier): FunctionOrUnboundIdentifier {
    return {
        name: rawFunctionOrUnboundIdentifier.name,
        range: convertRange(rawFunctionOrUnboundIdentifier.range),
        components: (rawFunctionOrUnboundIdentifier.components ?? []).map(convertNamedRange),
        firstArgIdName: rawFunctionOrUnboundIdentifier.firstArgIdName
    }
}

function convertScopedNamedRange (rawScopedNamedRange: RawScopedNamedRange): ScopedNamedRange {
    return {
        name: rawScopedNamedRange.name,
        range: convertRange(rawScopedNamedRange.range),
        isPublic: rawScopedNamedRange.isPublic
    }
}

function normalizeRawSectionName (rawName: unknown): string {
    if (typeof rawName === 'string') {
        return rawName.trim()
    }
    if (Array.isArray(rawName)) {
        return rawName
            .filter((part): part is string => typeof part === 'string')
            .map(part => part.trim())
            .filter(part => part.length > 0)
            .join(' ')
    }
    return ''
}

function convertSectionInfo (rawSectionInfo: RawSectionInfo): SectionInfo {
    const range = convertRange(rawSectionInfo.range)
    const normalized = normalizeRawSectionName(rawSectionInfo.name)
    const name = (rawSectionInfo.isExplicit && normalized.length === 0)
        ? `Section (line ${range.start.line + 1})`
        : normalized
    return {
        name,
        range,
        isExplicit: rawSectionInfo.isExplicit
    }
}

/**
 * Inspects optional scalar globalScope.classScope, explicitly distinguishing
 * valid absence from malformed non-object/array payloads.
 * Phase 0 R2 confirmed classScope is a scalar struct on classdef files and
 * omitted completely on non-class files and supplementary @ClassFolder files.
 */
function inspectScalarClassScope (rawGlobalScope?: GlobalScope): ClassScopeInspection {
    if (rawGlobalScope == null || rawGlobalScope.classScope === undefined) {
        return { kind: 'absent' }
    }
    const classScope: unknown = rawGlobalScope.classScope
    if (classScope === null || Array.isArray(classScope) || typeof classScope !== 'object') {
        return {
            kind: 'invalid',
            message: 'Malformed globalScope.classScope: expected optional scalar struct object.'
        }
    }
    return { kind: 'present', classScope: classScope as ClassDefinition }
}

/**
 * Serves as a lifecycle-safe, canonically keyed cache of data extracted from MATLAB files
 * with monotonic per-file generations and atomic @Class aggregate rebuilding.
 */
class FileInfoIndex {
    private readonly entriesByKey = new Map<string, FileIndexEntry>()
    private readonly classAggregatesByClassdefKey = new Map<string, ClassAggregateState>()
    private nextGeneration = 1
    private contentRevision = 0
    private changedFileKey?: string
    private lastOtherRevision = 0

    /** Omit the key when a mutation can affect an aggregate or multiple entries. */
    private advanceRevision (key?: string): void {
        ReadLeases.revoke()
        if (key !== this.changedFileKey) {
            this.changedFileKey = key
            this.lastOtherRevision = this.contentRevision
        }
        this.contentRevision++
    }

    /** Return a key only when every intervening revision affects that file alone. */
    getSingleChangedFileSince (revision: number): string | undefined {
        return revision >= this.lastOtherRevision && revision < this.contentRevision ? this.changedFileKey : undefined
    }

    private allocateGeneration (): number {
        ReadLeases.revoke()
        return this.nextGeneration++
    }

    /**
     * Monotonic content revision incremented synchronously on every index mutation
     * (lifecycle change, disk invalidation, token-checked commit, non-ok mark,
     * deletion, folder clear, or @Class aggregate rebuild/invalidation).
     */
    getContentRevision (): number {
        return this.contentRevision
    }

    private getOrCreateEntry (uri: string, initialLifecycle: FileLifecycleState = 'closed'): FileIndexEntry {
        const canonicalKey = canonicalFileKey(uri)
        const canonicalUri = toCanonicalFileUri(uri)
        let entry = this.entriesByKey.get(canonicalKey)
        if (entry == null) {
            entry = {
                canonicalKey,
                uri: canonicalUri,
                lifecycleState: initialLifecycle,
                generation: this.allocateGeneration()
            }
            this.entriesByKey.set(canonicalKey, entry)
            this.advanceRevision()
        } else {
            entry.uri = canonicalUri
        }
        return entry
    }

    private isTokenCurrent (entry: FileIndexEntry | undefined, token: IndexWriteToken): boolean {
        return entry != null &&
            entry.canonicalKey === token.canonicalKey &&
            entry.generation === token.generation &&
            entry.lifecycleState === token.source
    }

    /**
     * Marks a document as open in the editor, bumping its lifecycle generation so any
     * stale in-flight disk or prior-session parse cannot commit.
     */
    markDocumentOpen (uri: string, version?: number): IndexWriteToken {
        const entry = this.getOrCreateEntry(uri, 'open')
        entry.lifecycleState = 'open'
        entry.openVersion = version
        entry.indexedOpenVersion = undefined
        entry.rawByteSha256 = undefined
        entry.generation = this.allocateGeneration()
        this.advanceRevision(entry.canonicalKey)
        return {
            canonicalKey: entry.canonicalKey,
            generation: entry.generation,
            source: 'open',
            version
        }
    }

    /**
     * Marks an open document as changed, bumping its lifecycle generation immediately.
     */
    markDocumentChanged (uri: string, version?: number): IndexWriteToken {
        const entry = this.getOrCreateEntry(uri, 'open')
        entry.lifecycleState = 'open'
        entry.openVersion = version
        entry.rawByteSha256 = undefined
        entry.generation = this.allocateGeneration()
        this.advanceRevision(entry.canonicalKey)
        return {
            canonicalKey: entry.canonicalKey,
            generation: entry.generation,
            source: 'open',
            version
        }
    }

    /**
     * Marks a document as closed in the editor, bumping its lifecycle generation so any
     * in-flight open-buffer parse is rejected, and returns a write token for disk re-indexing.
     */
    markDocumentClosed (uri: string): IndexWriteToken {
        const entry = this.getOrCreateEntry(uri, 'closed')
        entry.lifecycleState = 'closed'
        entry.openVersion = undefined
        entry.indexedOpenVersion = undefined
        entry.rawByteSha256 = undefined
        entry.generation = this.allocateGeneration()
        entry.lastClosedGeneration = entry.generation
        this.advanceRevision(entry.canonicalKey)
        return {
            canonicalKey: entry.canonicalKey,
            generation: entry.generation,
            source: 'closed'
        }
    }

    /**
     * Invalidates closed-file generation when a filesystem mutation is observed.
     * Open documents keep their authoritative editor state and generation untouched.
     */
    invalidateForDiskMutation (uri: string): IndexWriteToken | null {
        const canonicalKey = canonicalFileKey(uri)
        const existing = this.entriesByKey.get(canonicalKey)
        if (existing != null && existing.lifecycleState === 'open') {
            return null
        }

        const entry = this.getOrCreateEntry(uri, 'closed')
        entry.lifecycleState = 'closed'
        entry.rawByteSha256 = undefined
        entry.generation = this.allocateGeneration()
        this.advanceRevision(entry.canonicalKey)
        return {
            canonicalKey: entry.canonicalKey,
            generation: entry.generation,
            source: 'closed'
        }
    }

    /**
     * Acquires a generation-checked write token for indexing a closed file from disk.
     * Returns null if the file is currently open in the editor (open buffers take priority).
     */
    beginDiskIndex (uri: string): IndexWriteToken | null {
        const canonicalKey = canonicalFileKey(uri)
        const existing = this.entriesByKey.get(canonicalKey)
        if (existing != null && existing.lifecycleState === 'open') {
            return null
        }

        const entry = this.getOrCreateEntry(uri, 'closed')
        return {
            canonicalKey: entry.canonicalKey,
            generation: entry.generation,
            source: 'closed'
        }
    }

    /**
     * Commits parsed CodeInfo if the optional write token is still current.
     * Rejected writes never mutate cache state or shared @Class aggregates.
     */
    commitCodeInfo (
        uri: string,
        rawCodeInfo: CodeInfo,
        token?: IndexWriteToken,
        normalizedSourceText?: string,
        rawByteSha256?: string
    ): MatlabCodeInfo | null {
        const canonicalKey = canonicalFileKey(uri)
        const canonicalUri = toCanonicalFileUri(uri)

        let entry: FileIndexEntry
        if (token != null) {
            const existing = this.entriesByKey.get(canonicalKey)
            if (!this.isTokenCurrent(existing, token)) {
                return null
            }
            entry = existing as FileIndexEntry
            entry.uri = canonicalUri
        } else {
            entry = this.getOrCreateEntry(uri, 'closed')
            entry.generation = this.allocateGeneration()
        }

        const classScopeInspection = inspectScalarClassScope(rawCodeInfo.globalScope)
        if (classScopeInspection.kind === 'invalid') {
            Logger.error(`${classScopeInspection.message} (${canonicalUri})`)
            this.markFileFailed(uri, classScopeInspection.message, token)
            return null
        }

        const previousClassKey = entry.associatedClassKey
        const nextClassKey = this.resolveAssociatedClassKey(canonicalUri, rawCodeInfo)

        if (nextClassKey != null) {
            const existingAggregate = this.classAggregatesByClassdefKey.get(nextClassKey)
            const candidateContributions = new Map<string, ClassFileContribution>()
            if (existingAggregate != null) {
                for (const [memberKey, contribution] of existingAggregate.contributions.entries()) {
                    if (memberKey === canonicalKey) {
                        continue
                    }
                    const memberEntry = this.entriesByKey.get(memberKey)
                    if (this.isRetainableClassMember(memberEntry, contribution)) {
                        candidateContributions.set(memberKey, contribution)
                    }
                }
            }
            candidateContributions.set(canonicalKey, {
                canonicalKey,
                uri: canonicalUri,
                rawCodeInfo,
                generation: entry.generation,
                rawByteSha256
            })

            const lostClassdefOnReparse = canonicalKey === nextClassKey &&
                classScopeInspection.kind !== 'present'
            if (this.shouldInvalidateClassAggregate(nextClassKey, candidateContributions, existingAggregate, lostClassdefOnReparse)) {
                entry.rawCodeInfo = rawCodeInfo
                entry.normalizedSourceText = normalizedSourceText
                entry.rawByteSha256 = undefined
                entry.status = 'error'
                entry.errorInfo = INVALID_CLASSDEF_REASON
                entry.codeInfo = undefined
                entry.associatedClassKey = nextClassKey
                entry.indexedOpenVersion = entry.lifecycleState === 'open'
                    ? (token?.version ?? entry.openVersion)
                    : undefined

                this.classAggregatesByClassdefKey.set(nextClassKey, {
                    classInfo: undefined,
                    contributions: candidateContributions,
                    invalidated: true
                })
                for (const memberKey of candidateContributions.keys()) {
                    const memberEntry = this.entriesByKey.get(memberKey)
                    if (memberEntry != null) {
                        memberEntry.codeInfo = undefined
                        memberEntry.rawByteSha256 = undefined
                        memberEntry.status = 'error'
                        memberEntry.errorInfo = INVALID_CLASSDEF_REASON
                    }
                }

                if (previousClassKey != null && previousClassKey !== nextClassKey) {
                    const prevWasClassdef = previousClassKey === canonicalKey
                    this.removeContributionAndRebuildClass(previousClassKey, canonicalKey, prevWasClassdef, INVALID_CLASSDEF_REASON)
                }

                this.advanceRevision()
                return null
            }

            // Build into local objects first so any parse/construction error leaves live state untouched.
            const { nextClassInfo, nextCodeInfos } = this.buildClassAggregate(candidateContributions)
            const parsedCodeInfo = nextCodeInfos.get(canonicalKey) ?? null

            entry.rawCodeInfo = rawCodeInfo
            entry.normalizedSourceText = normalizedSourceText
            entry.rawByteSha256 = rawByteSha256
            entry.status = 'ok'
            entry.errorInfo = undefined
            entry.associatedClassKey = nextClassKey
            entry.indexedOpenVersion = entry.lifecycleState === 'open'
                ? (token?.version ?? entry.openVersion)
                : undefined

            this.classAggregatesByClassdefKey.set(nextClassKey, {
                classInfo: nextClassInfo,
                contributions: candidateContributions,
                invalidated: false
            })
            for (const [memberKey, parsed] of nextCodeInfos.entries()) {
                const memberEntry = this.entriesByKey.get(memberKey)
                const contribution = candidateContributions.get(memberKey)
                if (memberEntry != null && contribution != null && (this.isRetainableClassMember(memberEntry, contribution) || memberKey === canonicalKey)) {
                    if (memberEntry.generation === contribution.generation && memberEntry.rawByteSha256 == null) {
                        memberEntry.rawByteSha256 = contribution.rawByteSha256
                    }
                    memberEntry.codeInfo = parsed
                    memberEntry.status = 'ok'
                    memberEntry.errorInfo = undefined
                }
            }

            if (previousClassKey != null && previousClassKey !== nextClassKey) {
                const prevWasClassdef = previousClassKey === canonicalKey
                this.removeContributionAndRebuildClass(previousClassKey, canonicalKey, prevWasClassdef, INVALID_CLASSDEF_REASON)
            }

            this.advanceRevision()
            return parsedCodeInfo
        }

        const parsedCodeInfo = new MatlabCodeInfo(canonicalUri, rawCodeInfo, undefined)

        entry.rawCodeInfo = rawCodeInfo
        entry.normalizedSourceText = normalizedSourceText
        entry.rawByteSha256 = rawByteSha256
        entry.status = 'ok'
        entry.errorInfo = undefined
        entry.associatedClassKey = undefined
        entry.indexedOpenVersion = entry.lifecycleState === 'open'
            ? (token?.version ?? entry.openVersion)
            : undefined
        entry.codeInfo = parsedCodeInfo

        if (previousClassKey != null) {
            const prevWasClassdef = previousClassKey === canonicalKey
            this.removeContributionAndRebuildClass(previousClassKey, canonicalKey, prevWasClassdef, INVALID_CLASSDEF_REASON)
        } else if (this.classAggregatesByClassdefKey.has(canonicalKey)) {
            this.removeContributionAndRebuildClass(canonicalKey, canonicalKey, true, INVALID_CLASSDEF_REASON)
        }

        this.advanceRevision(previousClassKey == null ? canonicalKey : undefined)
        return parsedCodeInfo
    }

    /**
     * Convenience wrapper for synchronous/unconditional indexing (used by unit tests
     * and non-tokenized callers).
     */
    parseAndStoreCodeInfo (uri: string, rawCodeInfo: CodeInfo, normalizedSourceText?: string, rawByteSha256?: string): MatlabCodeInfo {
        const committed = this.commitCodeInfo(uri, rawCodeInfo, undefined, normalizedSourceText, rawByteSha256)
        if (committed == null) {
            throw new Error(`Failed to commit code info for URI: ${uri}`)
        }
        return committed
    }

    /**
     * Marks a file parse as failed and evicts any stale cached CodeInfo (and @Class contribution).
     */
    markFileFailed (uri: string, errorInfo: string, token?: IndexWriteToken): boolean {
        return this.markFileNonOk(uri, 'error', errorInfo, token)
    }

    /**
     * Marks a file as skipped due to maxFileSizeForAnalysis and evicts any stale cached CodeInfo.
     */
    markFileSkipped (uri: string, reason?: string, token?: IndexWriteToken): boolean {
        return this.markFileNonOk(uri, 'skippedSizeLimit', reason, token)
    }

    private markFileNonOk (
        uri: string,
        status: 'error' | 'skippedSizeLimit',
        errorInfo: string | undefined,
        token?: IndexWriteToken
    ): boolean {
        const canonicalKey = canonicalFileKey(uri)
        let entry: FileIndexEntry

        if (token != null) {
            const existing = this.entriesByKey.get(canonicalKey)
            if (!this.isTokenCurrent(existing, token)) {
                return false
            }
            entry = existing as FileIndexEntry
        } else {
            entry = this.getOrCreateEntry(uri, 'closed')
            entry.generation = this.allocateGeneration()
        }

        const previousClassKey = entry.associatedClassKey
        const previousWasClassdef = entry.rawCodeInfo != null &&
            inspectScalarClassScope(entry.rawCodeInfo.globalScope).kind === 'present'
        entry.status = status
        entry.errorInfo = errorInfo
        entry.codeInfo = undefined
        entry.rawCodeInfo = undefined
        entry.normalizedSourceText = undefined
        entry.rawByteSha256 = undefined
        entry.associatedClassKey = undefined
        if (entry.lifecycleState === 'open') {
            entry.indexedOpenVersion = token?.version ?? entry.openVersion
        } else {
            entry.indexedOpenVersion = undefined
        }

        if (previousClassKey != null) {
            this.removeContributionAndRebuildClass(
                previousClassKey,
                canonicalKey,
                previousWasClassdef || previousClassKey === canonicalKey,
                INVALID_CLASSDEF_REASON
            )
        } else if (this.classAggregatesByClassdefKey.has(canonicalKey)) {
            this.removeContributionAndRebuildClass(canonicalKey, canonicalKey, true, INVALID_CLASSDEF_REASON)
        }

        this.advanceRevision()
        return true
    }

    /**
     * Deletes a file entry from the index and atomically rebuilds any affected @Class aggregate.
     */
    deleteFile (uri: string): boolean {
        const canonicalKey = canonicalFileKey(uri)
        const existing = this.entriesByKey.get(canonicalKey)
        if (existing == null) {
            return false
        }

        const previousClassKey = existing.associatedClassKey
        const previousWasClassdef = existing.rawCodeInfo != null &&
            inspectScalarClassScope(existing.rawCodeInfo.globalScope).kind === 'present'
        existing.generation = this.allocateGeneration()
        this.entriesByKey.delete(canonicalKey)

        if (previousClassKey != null) {
            this.removeContributionAndRebuildClass(
                previousClassKey,
                canonicalKey,
                previousWasClassdef || previousClassKey === canonicalKey,
                INVALID_CLASSDEF_REASON
            )
        } else if (this.classAggregatesByClassdefKey.has(canonicalKey)) {
            this.removeContributionAndRebuildClass(canonicalKey, canonicalKey, true, INVALID_CLASSDEF_REASON)
        }

        this.advanceRevision()
        return true
    }

    /**
     * Deletes a file entry only if the provided write token is still current.
     */
    deleteFileIfTokenMatches (uri: string, token: IndexWriteToken): boolean {
        const canonicalKey = canonicalFileKey(uri)
        const existing = this.entriesByKey.get(canonicalKey)
        if (!this.isTokenCurrent(existing, token)) {
            return false
        }
        return this.deleteFile(uri)
    }

    /**
     * Removes cached entries inside folderUriOrPath using strict path-component boundaries,
     * atomically rebuilding any affected @Class aggregates.
     */
    clearFolder (folderUriOrPath: string, options: ClearFolderOptions = {}): string[] {
        const preserveOpen = options.preserveOpen === true
        const folderKey = prepareCanonicalFolderKey(folderUriOrPath)
        const removedKeys: string[] = []
        const removedSet = new Set<string>()
        const affectedClassKeys = new Set<string>()
        const removedClassdefKeys = new Set<string>()

        for (const [key, entry] of this.entriesByKey.entries()) {
            if (!matchesCanonicalFolder(entry, folderKey, true)) {
                continue
            }
            if (preserveOpen && entry.lifecycleState === 'open') {
                continue
            }
            if (entry.associatedClassKey != null) {
                affectedClassKeys.add(entry.associatedClassKey)
                if (
                    entry.associatedClassKey === key ||
                    (entry.rawCodeInfo != null && inspectScalarClassScope(entry.rawCodeInfo.globalScope).kind === 'present')
                ) {
                    removedClassdefKeys.add(entry.associatedClassKey)
                }
            }
            if (this.classAggregatesByClassdefKey.has(key)) {
                affectedClassKeys.add(key)
                removedClassdefKeys.add(key)
            }
            entry.generation = this.allocateGeneration()
            this.entriesByKey.delete(key)
            removedKeys.push(key)
            removedSet.add(key)
        }

        for (const classKey of affectedClassKeys) {
            const aggregate = this.classAggregatesByClassdefKey.get(classKey)
            if (aggregate == null) {
                continue
            }
            const candidateContributions = new Map<string, ClassFileContribution>()
            for (const [memberKey, contribution] of aggregate.contributions.entries()) {
                if (removedSet.has(memberKey)) {
                    continue
                }
                const memberEntry = this.entriesByKey.get(memberKey)
                if (this.isRetainableClassMember(memberEntry, contribution)) {
                    candidateContributions.set(memberKey, contribution)
                }
            }
            const shouldInvalidate = this.shouldInvalidateClassAggregate(
                classKey,
                candidateContributions,
                aggregate,
                removedClassdefKeys.has(classKey)
            )
            const invalidateReason = shouldInvalidate ? INVALID_CLASSDEF_REASON : undefined
            this.rebuildOrInvalidateClassAggregate(classKey, candidateContributions, invalidateReason)
        }

        if (removedKeys.length > 0) {
            this.advanceRevision()
        }

        return removedKeys
    }

    getCodeInfo (uri: string): MatlabCodeInfo | undefined {
        const entry = this.entriesByKey.get(canonicalFileKey(uri))
        if (entry == null || entry.status !== 'ok') {
            return undefined
        }
        return entry.codeInfo
    }

    hasCodeInfo (uri: string): boolean {
        return this.getCodeInfo(uri) != null
    }

    getEntry (uri: string): Readonly<FileIndexEntry> | undefined {
        return this.entriesByKey.get(canonicalFileKey(uri))
    }

    getEntryByCanonicalKey (canonicalKey: string): Readonly<FileIndexEntry> | undefined {
        return this.entriesByKey.get(canonicalKey)
    }

    /** Iterates matching entries in index order without copying the index. */
    * getEntriesWithinFolder (
        folder: PreparedCanonicalFolderKey,
        includeExact = true
    ): IterableIterator<Readonly<FileIndexEntry>> {
        for (const entry of this.entriesByKey.values()) {
            if (matchesCanonicalFolder(entry, folder, includeExact)) {
                yield entry
            }
        }
    }

    /** Stops at the first matching entry. */
    hasEntriesWithinFolder (folder: PreparedCanonicalFolderKey, includeExact = true): boolean {
        for (const entry of this.entriesByKey.values()) {
            if (matchesCanonicalFolder(entry, folder, includeExact)) {
                return true
            }
        }
        return false
    }

    /** Matches every requested folder in one index walk, preserving per-folder index order. */
    getEntriesWithinFolders (
        folders: readonly PreparedCanonicalFolderKey[],
        includeExact = true
    ): FileIndexEntriesByFolder {
        const results = new Map<PreparedCanonicalFolderKey, Array<Readonly<FileIndexEntry>>>()
        const exactFolders = new Map<string, PreparedCanonicalFolderKey[]>()
        const prefixFolders = new Map<string, PreparedCanonicalFolderKey[]>()
        const addFolder = (map: Map<string, PreparedCanonicalFolderKey[]>, key: string, folder: PreparedCanonicalFolderKey): void => {
            const matches = map.get(key)
            if (matches == null) {
                map.set(key, [folder])
            } else {
                matches.push(folder)
            }
        }
        for (const folder of folders) {
            results.set(folder, [])
            if (folder.descendantPrefix == null) {
                continue
            }
            if (includeExact) {
                addFolder(exactFolders, folder.folderKey, folder)
            }
            addFolder(prefixFolders, folder.descendantPrefix, folder)
        }

        const sep = process.platform === 'win32' ? '\\' : '/'
        for (const entry of this.entriesByKey.values()) {
            if (includeExact) {
                for (const folder of exactFolders.get(entry.canonicalKey) ?? []) {
                    if (classifyCanonicalFileKey(entry.canonicalKey, folder) === 'exact') {
                        results.get(folder)?.push(entry)
                    }
                }
            }
            for (let index = entry.canonicalKey.lastIndexOf(sep); index >= 0; index = entry.canonicalKey.lastIndexOf(sep, index - 1)) {
                const prefix = entry.canonicalKey.slice(0, index + 1)
                for (const folder of prefixFolders.get(prefix) ?? []) {
                    if (classifyCanonicalFileKey(entry.canonicalKey, folder) === 'descendant') {
                        results.get(folder)?.push(entry)
                    }
                }
            }
        }
        return results
    }

    /** Reuses multi-folder results only while the live index revision is unchanged. */
    createFolderEntryLookup (
        folders: readonly PreparedCanonicalFolderKey[],
        includeExact = true
    ): FileIndexFolderLookup {
        let revision = -1
        let entries: FileIndexEntriesByFolder = new Map()
        return folder => {
            const currentRevision = this.getContentRevision()
            if (currentRevision !== revision) {
                entries = this.getEntriesWithinFolders(folders, includeExact)
                revision = currentRevision
            }
            return entries.get(folder) ?? []
        }
    }

    getCurrentGeneration (uri: string): number | undefined {
        return this.entriesByKey.get(canonicalFileKey(uri))?.generation
    }

    getClassInfo (classdefUriOrKey: string): MatlabClassInfo | undefined {
        const aggregate = this.classAggregatesByClassdefKey.get(classdefUriOrKey) ??
            this.classAggregatesByClassdefKey.get(canonicalFileKey(classdefUriOrKey))
        if (aggregate == null || aggregate.invalidated) {
            return undefined
        }
        return aggregate.classInfo
    }

    /**
     * Returns canonical file keys of all valid contributions belonging to a classdef/@Class aggregate.
     */
    getClassContributionKeys (classdefUriOrKey: string): string[] {
        const aggregate = this.classAggregatesByClassdefKey.get(classdefUriOrKey) ??
            this.classAggregatesByClassdefKey.get(canonicalFileKey(classdefUriOrKey))
        if (aggregate == null || aggregate.invalidated) {
            return []
        }
        return Array.from(aggregate.contributions.keys())
    }

    * entries (): IterableIterator<[string, MatlabCodeInfo]> {
        for (const [key, entry] of this.entriesByKey.entries()) {
            if (entry.status === 'ok' && entry.codeInfo != null) {
                yield [key, entry.codeInfo]
            }
        }
    }

    * getAllEntries (): IterableIterator<Readonly<FileIndexEntry>> {
        for (const entry of this.entriesByKey.values()) {
            yield entry
        }
    }

    private resolveAssociatedClassKey (canonicalUri: string, rawCodeInfo: CodeInfo): string | undefined {
        if (!rawCodeInfo.hasClassInfo) {
            return undefined
        }

        if (inspectScalarClassScope(rawCodeInfo.globalScope).kind === 'present') {
            return canonicalFileKey(canonicalUri)
        }

        const classdefUri = getAssociatedClassdefUriFromClassFolder(canonicalUri, rawCodeInfo.classDefFolder)
        if (classdefUri == null) {
            Logger.error(`Unable to determine associated class URI of file with URI: ${canonicalUri}`)
            return undefined
        }

        return canonicalFileKey(classdefUri)
    }

    private hasClassdefContribution (contributions: Map<string, ClassFileContribution>): boolean {
        for (const contribution of contributions.values()) {
            if (inspectScalarClassScope(contribution.rawCodeInfo.globalScope).kind === 'present') {
                return true
            }
        }
        return false
    }

    /**
     * Centralized @Class validity invariant: whenever no valid classdef contribution
     * exists in candidateContributions, prevent publication of a valid helper-only aggregate
     * if the classdef was lost/failed/skipped, already invalidated, or previously present.
     */
    private shouldInvalidateClassAggregate (
        classKey: string,
        candidateContributions: Map<string, ClassFileContribution>,
        existingAggregate: ClassAggregateState | undefined,
        classdefLostOrFailed: boolean
    ): boolean {
        if (this.hasClassdefContribution(candidateContributions)) {
            return false
        }
        if (classdefLostOrFailed) {
            return true
        }
        if (existingAggregate?.invalidated === true) {
            return true
        }
        if (existingAggregate != null && this.hasClassdefContribution(existingAggregate.contributions)) {
            return true
        }
        const classdefEntry = this.entriesByKey.get(classKey)
        if (classdefEntry != null && (classdefEntry.status === 'error' || classdefEntry.status === 'skippedSizeLimit')) {
            return true
        }
        return false
    }

    private isRetainableClassMember (
        memberEntry: FileIndexEntry | undefined,
        contribution: ClassFileContribution
    ): boolean {
        return memberEntry != null && (
            memberEntry.status === 'ok' ||
            (
                memberEntry.status === 'error' &&
                memberEntry.errorInfo === INVALID_CLASSDEF_REASON &&
                memberEntry.generation === contribution.generation
            )
        )
    }

    private removeContributionAndRebuildClass (
        classKey: string,
        memberKey: string,
        removedWasClassdef: boolean,
        invalidateReason: string
    ): void {
        const aggregate = this.classAggregatesByClassdefKey.get(classKey)
        if (aggregate == null) {
            return
        }
        // Copy first so a build error can never mutate live aggregate contributions.
        const candidateContributions = new Map<string, ClassFileContribution>()
        for (const [existingKey, contribution] of aggregate.contributions.entries()) {
            if (existingKey === memberKey) {
                continue
            }
            const memberEntry = this.entriesByKey.get(existingKey)
            if (this.isRetainableClassMember(memberEntry, contribution)) {
                candidateContributions.set(existingKey, contribution)
            }
        }
        const shouldInvalidate = this.shouldInvalidateClassAggregate(
            classKey,
            candidateContributions,
            aggregate,
            removedWasClassdef
        )
        const reason = shouldInvalidate ? invalidateReason : undefined
        this.rebuildOrInvalidateClassAggregate(classKey, candidateContributions, reason)
    }

    private buildClassAggregate (
        contributions: Map<string, ClassFileContribution>
    ): { nextClassInfo: MatlabClassInfo, nextCodeInfos: Map<string, MatlabCodeInfo> } {
        const orderedContributions = Array.from(contributions.values()).sort((a, b) => {
            const aIsClassdef = inspectScalarClassScope(a.rawCodeInfo.globalScope).kind === 'present' ? 0 : 1
            const bIsClassdef = inspectScalarClassScope(b.rawCodeInfo.globalScope).kind === 'present' ? 0 : 1
            if (aIsClassdef !== bIsClassdef) {
                return aIsClassdef - bIsClassdef
            }
            return a.canonicalKey < b.canonicalKey ? -1 : a.canonicalKey > b.canonicalKey ? 1 : 0
        })

        const nextClassInfo = new MatlabClassInfo()
        const nextCodeInfos = new Map<string, MatlabCodeInfo>()

        for (const contribution of orderedContributions) {
            const parsed = new MatlabCodeInfo(contribution.uri, contribution.rawCodeInfo, nextClassInfo)
            nextCodeInfos.set(contribution.canonicalKey, parsed)
        }

        return { nextClassInfo, nextCodeInfos }
    }

    /**
     * Atomically rebuilds or invalidates a MatlabClassInfo aggregate from a copied
     * contribution map. When a classdef is removed/failed while helpers remain,
     * the aggregate is invalidated and surviving helpers cannot serve stale class refs.
     */
    private rebuildOrInvalidateClassAggregate (
        classKey: string,
        candidateContributions: Map<string, ClassFileContribution>,
        invalidateReasonIfNoClassdef?: string
    ): void {
        if (candidateContributions.size === 0) {
            this.classAggregatesByClassdefKey.delete(classKey)
            return
        }

        const filteredContributions = new Map<string, ClassFileContribution>()
        for (const [memberKey, contribution] of candidateContributions.entries()) {
            const memberEntry = this.entriesByKey.get(memberKey)
            if (this.isRetainableClassMember(memberEntry, contribution)) {
                filteredContributions.set(memberKey, contribution)
            }
        }

        if (filteredContributions.size === 0) {
            this.classAggregatesByClassdefKey.delete(classKey)
            this.advanceRevision()
            return
        }

        const hasValidClassdef = this.hasClassdefContribution(filteredContributions)
        if (!hasValidClassdef && invalidateReasonIfNoClassdef != null) {
            this.classAggregatesByClassdefKey.set(classKey, {
                classInfo: undefined,
                contributions: filteredContributions,
                invalidated: true
            })
            for (const memberKey of filteredContributions.keys()) {
                const memberEntry = this.entriesByKey.get(memberKey)
                if (memberEntry != null) {
                    memberEntry.codeInfo = undefined
                    memberEntry.rawByteSha256 = undefined
                    memberEntry.status = 'error'
                    memberEntry.errorInfo = invalidateReasonIfNoClassdef
                }
            }
            this.advanceRevision()
            return
        }

        const { nextClassInfo, nextCodeInfos } = this.buildClassAggregate(filteredContributions)

        this.classAggregatesByClassdefKey.set(classKey, {
            classInfo: nextClassInfo,
            contributions: filteredContributions,
            invalidated: false
        })
        for (const [memberKey, parsed] of nextCodeInfos.entries()) {
            const memberEntry = this.entriesByKey.get(memberKey)
            const contribution = filteredContributions.get(memberKey)
            if (memberEntry != null && contribution != null && this.isRetainableClassMember(memberEntry, contribution)) {
                if (memberEntry.generation === contribution.generation && memberEntry.rawByteSha256 == null) {
                    memberEntry.rawByteSha256 = contribution.rawByteSha256
                }
                memberEntry.codeInfo = parsed
                memberEntry.status = 'ok'
                memberEntry.errorInfo = undefined
            }
        }
        this.advanceRevision()
    }
}

export class MatlabCodeInfo {
    readonly package: string
    readonly sections: SectionInfo[]
    readonly classReferences: IdentifierMap<MatlabClassReferenceInfo> = new Map()
    readonly globalScopeInfo: MatlabGlobalScopeInfo
    readonly conditionalBlocks: ConditionalBlockInfo[]
    readonly classDefFolder?: string

    constructor (readonly uri: string, rawCodeInfo: CodeInfo, readonly associatedClassInfo?: MatlabClassInfo) {
        this.package = Array.isArray(rawCodeInfo.package) ? rawCodeInfo.package.join('.') : rawCodeInfo.package ?? ''
        this.classDefFolder = rawCodeInfo.classDefFolder != null && rawCodeInfo.classDefFolder.length > 0
            ? toCanonicalFileUri(rawCodeInfo.classDefFolder)
            : undefined
        this.sections = (rawCodeInfo.sections ?? []).map(convertSectionInfo)

        parseClassReferences((rawCodeInfo.classReferences ?? []).map(convertNamedRange), this.classReferences)

        this.globalScopeInfo = new MatlabGlobalScopeInfo(rawCodeInfo.globalScope, associatedClassInfo, this)

        this.conditionalBlocks = (rawCodeInfo.conditionalBlocks ?? []).map(block => ({
            range: convertRange(block.range),
            startKeywordRange: convertRange(block.startKeywordRange),
            endKeywordRange: convertRange(block.endKeywordRange),
            middleKeywordRanges: (block.middleKeywordRanges ?? []).map(convertRange)
        }))
    }
}

export class MatlabGlobalScopeInfo {
    readonly variables: IdentifierMap<MatlabVariableInfo> = new Map()
    readonly globals: Set<string>
    readonly functionOrUnboundReferences: IdentifierMap<MatlabFunctionOrUnboundReferenceInfo> = new Map()
    readonly classScope?: MatlabClassInfo
    readonly functionScopes = new Map<string, MatlabFunctionInfo>()

    constructor (rawGlobalScopeInfo: GlobalScope, associatedClassInfo: MatlabClassInfo | undefined, readonly codeInfo: MatlabCodeInfo) {
        const classScopeInspection = inspectScalarClassScope(rawGlobalScopeInfo)
        if (classScopeInspection.kind === 'present') {
            if (associatedClassInfo == null) {
                Logger.error('No associated class info for a global scope containing a class scope')
            } else {
                associatedClassInfo.addClassdefInfo(classScopeInspection.classScope, this)
                this.classScope = associatedClassInfo
            }
        } else if (classScopeInspection.kind === 'invalid') {
            throw new Error(classScopeInspection.message)
        }

        this.globals = new Set(rawGlobalScopeInfo.globals ?? [])

        this.parseFunctions(rawGlobalScopeInfo.functionScopes ?? [], associatedClassInfo)
        parseVariableReferences((rawGlobalScopeInfo.variableReferences ?? []).map(convertIdentifier), this.variables)
        parseVariableDefinitions((rawGlobalScopeInfo.variableDefinitions ?? []).map(convertIdentifier), this.variables)
        parseFunctionOrUnboundReferences((rawGlobalScopeInfo.functionOrUnboundReferences ?? []).map(convertFunctionOrUnboundIdentifier), this.functionOrUnboundReferences)
    }

    private parseFunctions (rawFunctionScopes: FunctionDefinition[], associatedClassInfo?: MatlabClassInfo): void {
        const uriBaseName = this.codeInfo.uri.split('/').pop() ?? ''
        const fileStem = uriBaseName.replace(/\.m$/i, '')

        rawFunctionScopes.forEach((rawFunctionInfo, index) => {
            let parsedFunc: MatlabFunctionInfo

            // If this is the first function in a non-classdef file in a class folder,
            // attach it to the associated class only when its filename matches the method name
            // (MATLAB dispatches @Class files by filename) and keep a file-local MatlabFunctionInfo
            // whenever the class already owns a concrete implementation from another file.
            if (index === 0 && associatedClassInfo != null && this.classScope == null) {
                const fnName = rawFunctionInfo.declarationNameId.name
                const stemMatches = fileStem.length === 0 || fileStem === fnName
                parsedFunc = stemMatches
                    ? associatedClassInfo.addMethodInfo(rawFunctionInfo, this)
                    : new MatlabFunctionInfo(rawFunctionInfo, this, true)
            } else {
                parsedFunc = new MatlabFunctionInfo(rawFunctionInfo, this)
            }

            this.functionScopes.set(rawFunctionInfo.declarationNameId.name, parsedFunc)
        })
    }
}

export type FunctionParentScope = MatlabGlobalScopeInfo | MatlabClassdefInfo | MatlabFunctionScopeInfo

export class MatlabFunctionScopeInfo {
    readonly declarationNameId: NamedRange
    readonly range: Range
    readonly variables: IdentifierMap<MatlabVariableInfo> = new Map()
    readonly globals: Set<string>
    readonly functionOrUnboundReferences: IdentifierMap<MatlabFunctionOrUnboundReferenceInfo> = new Map()
    readonly functionScopes = new Map<string, MatlabFunctionInfo>()
    readonly inputArgs: Set<string>
    readonly outputArgs: Set<string>
    readonly argumentsBlocks: Range[]

    constructor (rawFunctionInfo: FunctionDefinition, readonly parentScope: FunctionParentScope, readonly functionInfo: MatlabFunctionInfo) {
        this.declarationNameId = convertNamedRange(rawFunctionInfo.declarationNameId)
        this.range = convertRange(rawFunctionInfo.range)
        this.globals = new Set(rawFunctionInfo.globals ?? [])
        this.inputArgs = new Set(rawFunctionInfo.inputArgs ?? [])
        this.outputArgs = new Set(rawFunctionInfo.outputArgs ?? [])
        this.argumentsBlocks = (rawFunctionInfo.argumentsBlocks ?? []).map(b => convertRange(b.range))

        this.parseFunctions(rawFunctionInfo.nestedScopes ?? [])
        parseVariableReferences((rawFunctionInfo.variableReferences ?? []).map(convertIdentifier), this.variables)
        parseVariableDefinitions((rawFunctionInfo.variableDefinitions ?? []).map(convertIdentifier), this.variables)
        parseFunctionOrUnboundReferences((rawFunctionInfo.functionOrUnboundReferences ?? []).map(convertFunctionOrUnboundIdentifier), this.functionOrUnboundReferences)
    }

    private parseFunctions (rawFunctionScopes: FunctionDefinition[]): void {
        for (const rawFunctionInfo of rawFunctionScopes) {
            const parsedFunc = new MatlabFunctionInfo(rawFunctionInfo, this)
            this.functionScopes.set(rawFunctionInfo.declarationNameId.name, parsedFunc)
        }
    }
}

export interface PrototypeDeclarationInfo {
    readonly uri: string
    readonly declarationNameId: NamedRange
    readonly range: Range
}

function getParentScopeUri (scope: FunctionParentScope): string {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return scope.codeInfo.uri
    }
    if (scope instanceof MatlabClassdefInfo) {
        return scope.parentScope.codeInfo.uri
    }
    return getParentScopeUri(scope.parentScope)
}

export class MatlabFunctionInfo {
    isPublic: boolean
    hasPrototypeInfo: boolean
    isStaticMethod: boolean
    isConstructor: boolean

    functionScopeInfo?: MatlabFunctionScopeInfo
    prototypeDeclaration?: PrototypeDeclarationInfo

    constructor (rawFunctionInfo: FunctionDefinition, parentScope: FunctionParentScope, readonly isMethod = false) {
        this.isPublic = rawFunctionInfo.isPublic
        this.hasPrototypeInfo = rawFunctionInfo.isPrototype
        this.isStaticMethod = rawFunctionInfo.isStaticMethod
        this.isConstructor = rawFunctionInfo.isConstructor

        if (rawFunctionInfo.isPrototype) {
            this.prototypeDeclaration = {
                uri: getParentScopeUri(parentScope),
                declarationNameId: convertNamedRange(rawFunctionInfo.declarationNameId),
                range: convertRange(rawFunctionInfo.range)
            }
        } else {
            this.functionScopeInfo = new MatlabFunctionScopeInfo(rawFunctionInfo, parentScope, this)
        }
    }

    addAdditionalInfo (rawFunctionInfo: FunctionDefinition, parentScope: FunctionParentScope): void {
        if (this.hasPrototypeInfo && rawFunctionInfo.isPrototype) {
            return
        }
        if (this.functionScopeInfo != null && !rawFunctionInfo.isPrototype) {
            return
        }

        if (rawFunctionInfo.isPrototype) {
            this.isPublic = rawFunctionInfo.isPublic
            this.isStaticMethod = rawFunctionInfo.isStaticMethod
            this.hasPrototypeInfo = true
            this.prototypeDeclaration = {
                uri: getParentScopeUri(parentScope),
                declarationNameId: convertNamedRange(rawFunctionInfo.declarationNameId),
                range: convertRange(rawFunctionInfo.range)
            }
        } else {
            this.functionScopeInfo = new MatlabFunctionScopeInfo(rawFunctionInfo, parentScope, this)
        }
    }
}

export class MatlabClassdefInfo {
    readonly declarationNameId: NamedRange
    readonly range: Range
    readonly isPublic: boolean
    readonly baseClasses: NamedRange[]
    readonly propertiesBlocks: NamedRange[]
    readonly enumerationsBlocks: NamedRange[]
    readonly methodsBlocks: NamedRange[]
    readonly eventsBlocks: NamedRange[]

    constructor (rawClassDefinition: ClassDefinition, readonly parentScope: MatlabGlobalScopeInfo, readonly classInfo: MatlabClassInfo) {
        this.declarationNameId = convertNamedRange(rawClassDefinition.declarationNameId)
        this.range = convertRange(rawClassDefinition.range)
        this.isPublic = rawClassDefinition.isPublic
        this.baseClasses = (rawClassDefinition.baseClasses ?? []).map(convertNamedRange)
        this.propertiesBlocks = (rawClassDefinition.propertiesBlocks ?? []).map(convertNamedRange)
        this.enumerationsBlocks = (rawClassDefinition.enumerationsBlocks ?? []).map(convertNamedRange)
        this.methodsBlocks = (rawClassDefinition.methodsBlocks ?? []).map(convertNamedRange)
        this.eventsBlocks = (rawClassDefinition.eventsBlocks ?? []).map(convertNamedRange)
    }
}

// May initially only have information from a file in a class folder -
// may not have come across the classdef file yet!
export class MatlabClassInfo {
    readonly properties = new Map<string, ScopedNamedRange>()
    readonly enumerations = new Map<string, ScopedNamedRange>()
    readonly functionScopes = new Map<string, MatlabFunctionInfo>()

    classdefInfo?: MatlabClassdefInfo

    addClassdefInfo (rawClassdefInfo: ClassDefinition, parentScope: MatlabGlobalScopeInfo): void {
        if (this.classdefInfo != null) {
            return
        }

        const classdefInfo = new MatlabClassdefInfo(rawClassdefInfo, parentScope, this)

        this.parseClassdefProperties((rawClassdefInfo.properties ?? []).map(convertScopedNamedRange))
        this.parseClassdefEnumerations((rawClassdefInfo.enumerations ?? []).map(convertScopedNamedRange))
        this.parseClassdefFunctions(rawClassdefInfo.nestedScopes ?? [], classdefInfo)

        this.classdefInfo = classdefInfo
    }

    addMethodInfo (rawFunctionInfo: FunctionDefinition, parentScope: FunctionParentScope): MatlabFunctionInfo {
        const methodName = rawFunctionInfo.declarationNameId.name
        let methodInfo: MatlabFunctionInfo | undefined = this.functionScopes.get(methodName)

        if (methodInfo != null) {
            if (methodInfo.functionScopeInfo != null && !rawFunctionInfo.isPrototype) {
                // Preserve the existing class method body while returning a file-local function info
                // so the duplicate file's globalScopeInfo keeps its own AST ranges and URI ownership.
                return new MatlabFunctionInfo(rawFunctionInfo, parentScope, true)
            }
            methodInfo.addAdditionalInfo(rawFunctionInfo, parentScope)
        } else {
            methodInfo = new MatlabFunctionInfo(rawFunctionInfo, parentScope, true)
            this.functionScopes.set(methodName, methodInfo)
        }

        return methodInfo
    }

    clear (): void {
        this.properties.clear()
        this.enumerations.clear()
        this.functionScopes.clear()

        this.classdefInfo = undefined
    }

    private parseClassdefFunctions (rawFunctionScopes: FunctionDefinition[], classdefInfo: MatlabClassdefInfo): void {
        for (const rawFunctionInfo of rawFunctionScopes) {
            this.addMethodInfo(rawFunctionInfo, classdefInfo)
        }
    }

    private parseClassdefProperties (properties: ScopedNamedRange[]): void {
        for (const propertyInfo of properties) {
            this.properties.set(propertyInfo.name, propertyInfo)
        }
    }

    private parseClassdefEnumerations (enums: ScopedNamedRange[]): void {
        for (const enumInfo of enums) {
            this.enumerations.set(enumInfo.name, enumInfo)
        }
    }
}

export type FunctionContainer =
    | MatlabGlobalScopeInfo
    | MatlabFunctionScopeInfo
    | MatlabClassInfo

export interface ReferenceInfo<T extends NamedRange> {
    references: T[]
}

// for Identifiers with components: first component name -> reference info
// otherwise: name -> reference info
export type IdentifierMap<T extends ReferenceInfo<NamedRange>> = Map<string, T>

function parseVariableReferences (
    references: Identifier[], variableMap: IdentifierMap<MatlabVariableInfo>
): void {
    for (const ref of references) {
        if (ref.components.length === 0) {
            continue
        }
        const variableInfo = getOrCreateIdentifierInfo(
            variableMap, ref.components[0].name, MatlabVariableInfo
        )
        variableInfo.addReference(ref)
    }
}

function parseVariableDefinitions (
    definitions: Identifier[], variableMap: IdentifierMap<MatlabVariableInfo>
): void {
    for (const def of definitions) {
        if (def.components.length === 0) {
            continue
        }
        const variableInfo = getOrCreateIdentifierInfo(
            variableMap, def.components[0].name, MatlabVariableInfo
        )
        variableInfo.addDefinition(def)
    }
}

function parseFunctionOrUnboundReferences (
    references: FunctionOrUnboundIdentifier[], functionOrUnboundReferenceMap: IdentifierMap<MatlabFunctionOrUnboundReferenceInfo>
): void {
    for (const ref of references) {
        if (ref.components.length === 0) {
            continue
        }
        const referenceInfo = getOrCreateIdentifierInfo(
            functionOrUnboundReferenceMap, ref.components[0].name, MatlabFunctionOrUnboundReferenceInfo
        )
        referenceInfo.addReference(ref)
    }
}

function parseClassReferences (
    references: NamedRange[], classReferenceMap: IdentifierMap<MatlabClassReferenceInfo>
): void {
    for (const ref of references) {
        const referenceInfo = getOrCreateIdentifierInfo(
            classReferenceMap, ref.name, MatlabClassReferenceInfo
        )
        referenceInfo.addReference(ref)
    }
}

type Constructor<T> = new () => T

function getOrCreateIdentifierInfo<T extends ReferenceInfo<NamedRange>> (
    identifierMap: IdentifierMap<T>, key: string, IdentifierInfoFactory: Constructor<T>
): T {
    let identifierInfo: T | undefined = identifierMap.get(key)
    if (identifierInfo == null) {
        identifierInfo = new IdentifierInfoFactory()
        identifierMap.set(key, identifierInfo)
    }
    return identifierInfo
}

export class MatlabVariableInfo implements ReferenceInfo<Identifier> {
    readonly definitions: Identifier[] = []
    readonly references: Identifier[] = []

    addDefinition (identifier: Identifier): void {
        this.definitions.push(identifier)
    }

    addReference (identifier: Identifier): void {
        this.references.push(identifier)
    }
}

export class MatlabFunctionOrUnboundReferenceInfo implements ReferenceInfo<FunctionOrUnboundIdentifier> {
    readonly references: FunctionOrUnboundIdentifier[] = []

    addReference (identifier: FunctionOrUnboundIdentifier): void {
        this.references.push(identifier)
    }
}

export class MatlabClassReferenceInfo implements ReferenceInfo<NamedRange> {
    readonly references: NamedRange[] = []

    addReference (reference: NamedRange): void {
        this.references.push(reference)
    }
}

export default FileInfoIndex
