// Copyright 2026 The MathWorks, Inc.

import { Range, SymbolInformation, SymbolKind } from 'vscode-languageserver'
import FileInfoIndex, { FileIndexEntry, TrackedFileInfoView } from './FileInfoIndex'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    buildPhysicalFileSymbolTree,
    CALLABLE_KINDS,
    computeContainerNameFromChain,
    computeQualifiedSegmentsFromChain,
    formatNamePathSegments,
    formatQualifiedSegments,
    MatlabPathContext,
    parseMatlabPathContext,
    PhysicalSymbolNode,
    StructuredQualifiedSegments,
    SymbolPathSegment
} from './MatlabSymbolTree'
import { dirnameNormalizedPath, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

export type SymbolQueryCompletenessStatus = 'complete' | 'partial' | 'unsupported'
export type SymbolQueryScopeKind = 'workspace' | 'directory' | 'file'
export type SymbolQueryView = 'physical' | 'logical'
export type SymbolMatchMode = 'exact' | 'suffix' | 'substring' | 'anchoredSubstring'
type SymbolDeclarationRole = 'definition' | 'prototype' | 'implementation'

export type SymbolQueryScope =
    | { readonly kind: 'workspace' }
    | { readonly kind: 'directory', readonly uri: string }
    | { readonly kind: 'file', readonly uri: string }

export type SymbolSelector =
    | { readonly kind: 'all', readonly topLevelOnly?: boolean }
    | {
        readonly kind: 'namePath'
        readonly segments: readonly SymbolPathSegment[]
        readonly matchMode: SymbolMatchMode
    }
    | {
        readonly kind: 'qualifiedName'
        readonly qualifiedPath: string
        readonly overloadIndex?: number
        readonly localSegments?: readonly SymbolPathSegment[]
        readonly matchMode: SymbolMatchMode
    }

export interface SymbolQueryParams {
    readonly scope: SymbolQueryScope
    readonly selector: SymbolSelector
    readonly view: SymbolQueryView
    readonly includeKinds?: readonly SymbolKind[]
    readonly excludeKinds?: readonly SymbolKind[]
    readonly depth: number
}

export interface OpenSymbolSourceRecord {
    readonly uri: string
    readonly lifecycleState: 'open'
    readonly openVersion: number
    readonly textUtf8Sha256: string
}

export interface ClosedSymbolSourceRecord {
    readonly uri: string
    readonly lifecycleState: 'closed'
    readonly rawByteSha256: string
}

export type SymbolSourceRecord = OpenSymbolSourceRecord | ClosedSymbolSourceRecord

export interface CatalogSymbolRecord {
    readonly id: string
    readonly name: string
    readonly overloadIndex?: number
    readonly kind: SymbolKind
    readonly uri: string
    readonly namePath: string
    readonly qualifiedName?: string
    readonly containerName: string
    readonly range: Range
    readonly selectionRange: Range
    readonly childIds?: readonly string[]
}

export interface SymbolQueryResult {
    readonly status: SymbolQueryCompletenessStatus
    readonly reason?: string
    readonly scopeKind: SymbolQueryScopeKind
    readonly view: SymbolQueryView
    readonly matchedRootIds: readonly string[]
    readonly symbols: readonly CatalogSymbolRecord[]
    readonly sources: readonly SymbolSourceRecord[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface BuildMatlabSymbolCatalogInput {
    readonly eligibleKeys: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly discoveryError?: string
    readonly fileInfoIndex: FileInfoIndex
    readonly trackedView?: TrackedFileInfoView
}

export interface ExecuteSymbolCatalogQueryOptions {
    readonly scopeKind: SymbolQueryScopeKind
    readonly view: SymbolQueryView
    readonly selector: SymbolSelector
    readonly includeKinds?: readonly SymbolKind[]
    readonly excludeKinds?: readonly SymbolKind[]
    readonly depth: number
    /** When set (e.g. file-scoped logical class query), only declarations physically in this canonical key may match as roots. */
    readonly rootFileKey?: string
}

interface InternalCatalogRecord {
    id: string
    readonly canonicalKey: string
    readonly uri: string
    readonly dirKey: string | null
    readonly pathContext: MatlabPathContext
    readonly name: string
    readonly overloadIndex?: number
    readonly kind: SymbolKind
    readonly namePathSegments: readonly SymbolPathSegment[]
    readonly namePath: string
    readonly structuredQualifiedSegments?: StructuredQualifiedSegments
    readonly qualifiedName?: string
    readonly containerName: string
    readonly range: Range
    readonly selectionRange: Range
    role: SymbolDeclarationRole
    readonly isPrivateFolder: boolean
    lexicalParentId?: string
    readonly allLexicalChildIds: string[]
    allLogicalMemberIds?: string[]
    implementationId?: string
}

interface BfsQueueEntry {
    readonly id: string
    readonly remainingDepth: number
}

export function makeUnsupportedSymbolQueryResult (
    scopeKind: SymbolQueryScopeKind,
    view: SymbolQueryView,
    reason: string
): SymbolQueryResult {
    return {
        status: 'unsupported',
        reason,
        scopeKind,
        view,
        matchedRootIds: [],
        symbols: [],
        sources: [],
        failedFiles: [],
        skippedFiles: []
    }
}

export function makePartialEmptySymbolQueryResult (
    scopeKind: SymbolQueryScopeKind,
    view: SymbolQueryView,
    reason: string,
    failedFiles: readonly string[] = [],
    skippedFiles: readonly string[] = []
): SymbolQueryResult {
    return {
        status: 'partial',
        reason,
        scopeKind,
        view,
        matchedRootIds: [],
        symbols: [],
        sources: [],
        failedFiles: [...failedFiles].sort(compareStrings),
        skippedFiles: [...skippedFiles].sort(compareStrings)
    }
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/
const LSP_INT32_MIN = -2147483648
const LSP_INT32_MAX = 2147483647

function isValidSha256Hex (value: unknown): value is string {
    return typeof value === 'string' && SHA256_HEX_REGEX.test(value)
}

function isValidLspInt32 (value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= LSP_INT32_MIN && value <= LSP_INT32_MAX
}

function buildSourceRecord (entry: FileIndexEntry, uri: string): SymbolSourceRecord | null {
    if (!isValidSha256Hex(entry.rawByteSha256)) {
        return null
    }
    if (entry.lifecycleState === 'open') {
        if (
            !isValidLspInt32(entry.indexedOpenVersion) ||
            !isValidLspInt32(entry.openVersion) ||
            entry.indexedOpenVersion !== entry.openVersion
        ) {
            return null
        }
        return {
            uri,
            lifecycleState: 'open',
            openVersion: entry.indexedOpenVersion,
            textUtf8Sha256: entry.rawByteSha256
        }
    }
    return {
        uri,
        lifecycleState: 'closed',
        rawByteSha256: entry.rawByteSha256
    }
}

function compareStrings (a: string, b: string): number {
    if (a < b) {
        return -1
    }
    if (a > b) {
        return 1
    }
    return 0
}

function normalizeDirKey (dirPath: string): string {
    return process.platform === 'win32' ? dirPath.toLowerCase() : dirPath
}

function compareRecords (a: InternalCatalogRecord, b: InternalCatalogRecord): number {
    if (a.uri !== b.uri) {
        return compareStrings(a.uri, b.uri)
    }
    if (a.range.start.line !== b.range.start.line) {
        return a.range.start.line - b.range.start.line
    }
    if (a.range.start.character !== b.range.start.character) {
        return a.range.start.character - b.range.start.character
    }
    if (a.namePath !== b.namePath) {
        return compareStrings(a.namePath, b.namePath)
    }
    return a.kind - b.kind
}

function isAnchoredMode (mode: SymbolMatchMode): boolean {
    return mode === 'exact' || mode === 'anchoredSubstring'
}

function isSubstringMode (mode: SymbolMatchMode): boolean {
    return mode === 'substring' || mode === 'anchoredSubstring'
}

function segmentMatches (
    pattern: SymbolPathSegment,
    candidate: SymbolPathSegment,
    substring: boolean
): boolean {
    if (substring) {
        if (!candidate.name.includes(pattern.name)) {
            return false
        }
    } else if (candidate.name !== pattern.name) {
        return false
    }
    if (pattern.overloadIndex != null && pattern.overloadIndex !== candidate.overloadIndex) {
        return false
    }
    return true
}

function matchesNamePathSelector (
    segments: readonly SymbolPathSegment[],
    patternSegments: readonly SymbolPathSegment[],
    matchMode: SymbolMatchMode
): boolean {
    if (patternSegments.length === 0 || segments.length < patternSegments.length) {
        return false
    }
    const anchored = isAnchoredMode(matchMode)
    if (anchored && segments.length !== patternSegments.length) {
        return false
    }
    const substring = isSubstringMode(matchMode)
    const offset = segments.length - patternSegments.length
    for (let i = 0; i < patternSegments.length; i++) {
        const useSub = substring && i === patternSegments.length - 1
        if (!segmentMatches(patternSegments[i], segments[offset + i], useSub)) {
            return false
        }
    }
    return true
}

function matchesDotComponents (
    dotQuery: string,
    dotOverloadIndex: number | undefined,
    dotComponents: readonly SymbolPathSegment[],
    anchored: boolean,
    substring: boolean
): boolean {
    if (dotComponents.length === 0 || dotQuery.length === 0) {
        return false
    }
    const lastComp = dotComponents[dotComponents.length - 1]
    if (dotOverloadIndex != null && dotOverloadIndex !== lastComp.overloadIndex) {
        return false
    }

    const numComps = dotComponents.length
    const startLimit = anchored ? 1 : numComps

    for (let start = 0; start < startLimit; start++) {
        if (!substring) {
            const candidate = dotComponents.slice(start).map(c => c.name).join('.')
            if (dotQuery === candidate) {
                return true
            }
        } else if (start === numComps - 1) {
            if (lastComp.name.includes(dotQuery)) {
                return true
            }
        } else {
            const prefix = `${dotComponents.slice(start, numComps - 1).map(c => c.name).join('.')}.`
            if (dotQuery.startsWith(prefix)) {
                const remainder = dotQuery.slice(prefix.length)
                if (remainder.length > 0 && lastComp.name.includes(remainder)) {
                    return true
                }
            }
        }
    }
    return false
}

function matchesQualifiedSelector (
    structured: StructuredQualifiedSegments | undefined,
    selector: Extract<SymbolSelector, { kind: 'qualifiedName' }>
): boolean {
    if (structured == null) {
        return false
    }
    const anchored = isAnchoredMode(selector.matchMode)
    const substring = isSubstringMode(selector.matchMode)
    const localSegments = selector.localSegments ?? []

    if (localSegments.length === 0) {
        if (structured.slashComponents.length !== 0) {
            return false
        }
        return matchesDotComponents(
            selector.qualifiedPath,
            selector.overloadIndex,
            structured.dotComponents,
            anchored,
            substring
        )
    }

    // Strict `/` boundary: qualified selector with localSegments matches only symbols with matching slashComponents.
    if (structured.slashComponents.length !== localSegments.length) {
        return false
    }

    for (let i = 0; i < localSegments.length; i++) {
        const useSub = substring && i === localSegments.length - 1
        if (!segmentMatches(localSegments[i], structured.slashComponents[i], useSub)) {
            return false
        }
    }

    return matchesDotComponents(
        selector.qualifiedPath,
        selector.overloadIndex,
        structured.dotComponents,
        anchored,
        false
    )
}

/**
 * Computed, snapshot-scoped MATLAB symbol catalog built over `FileInfoIndex` and
 * `MatlabSymbolTree`. Owns MATLAB qualification, logical `@Class` ownership,
 * prototype-to-implementation linking, exact selector matching, and tri-state completeness.
 */
export default class MatlabSymbolCatalog {
    private readonly records: readonly InternalCatalogRecord[]
    private readonly recordById: ReadonlyMap<string, InternalCatalogRecord>
    private readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    private readonly failedFiles: readonly string[]
    private readonly skippedFiles: readonly string[]
    private readonly discoveryError?: string

    private constructor (
        records: readonly InternalCatalogRecord[],
        recordById: ReadonlyMap<string, InternalCatalogRecord>,
        sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>,
        failedFiles: readonly string[],
        skippedFiles: readonly string[],
        discoveryError?: string
    ) {
        this.records = records
        this.recordById = recordById
        this.sourcesByUri = sourcesByUri
        this.failedFiles = failedFiles
        this.skippedFiles = skippedFiles
        this.discoveryError = discoveryError
    }

    static build (input: BuildMatlabSymbolCatalogInput): MatlabSymbolCatalog {
        const failedSet = new Set<string>(input.failedFiles)
        const skippedSet = new Set<string>(input.skippedFiles)
        const rawRecords: InternalCatalogRecord[] = []
        const sourcesByUri = new Map<string, SymbolSourceRecord>()
        const parentRecordByChild = new Map<InternalCatalogRecord, InternalCatalogRecord>()

        const sortedKeys = Array.from(input.eligibleKeys).sort(compareStrings)
        for (const key of sortedKeys) {
            const entry = input.trackedView != null
                ? input.trackedView.getEntryByCanonicalKey(key)
                : input.fileInfoIndex.getEntryByCanonicalKey(key)
            if (entry == null) {
                failedSet.add(key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : key)
                continue
            }
            if (entry.status === 'skippedSizeLimit') {
                skippedSet.add(entry.uri)
                continue
            }
            if (entry.status !== 'ok' || entry.codeInfo == null) {
                failedSet.add(entry.uri)
                continue
            }

            const codeInfo = entry.codeInfo
            const sourceRecord = buildSourceRecord(entry, codeInfo.uri)
            if (sourceRecord == null) {
                failedSet.add(entry.uri)
                continue
            }

            const committedText = input.trackedView != null
                ? input.trackedView.getCommittedNormalizedSourceText(entry.uri)
                : entry.normalizedSourceText
            const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
            const needsSourceIndex =
                classdef != null &&
                classdef.eventsBlocks.length > 0 &&
                committedText != null &&
                committedText.length > 0
            const sourceIndex = needsSourceIndex && committedText != null
                ? new SourceIndex(committedText)
                : null

            const tree = buildPhysicalFileSymbolTree(codeInfo, sourceIndex)
            const ctx = parseMatlabPathContext(codeInfo.uri)
            const fsPath = tryGetNormalizedFsPath(codeInfo.uri)
            const dirKey = fsPath != null ? normalizeDirKey(dirnameNormalizedPath(fsPath)) : null

            sourcesByUri.set(codeInfo.uri, sourceRecord)

            const visit = (
                node: PhysicalSymbolNode,
                ancestors: readonly PhysicalSymbolNode[],
                parentRecord: InternalCatalogRecord | undefined
            ): void => {
                const chain = [...ancestors, node]
                const namePathSegments: SymbolPathSegment[] = chain.map(n =>
                    n.overloadIndex != null
                        ? { name: n.symbol.name, overloadIndex: n.overloadIndex }
                        : { name: n.symbol.name }
                )
                const namePath = formatNamePathSegments(namePathSegments)
                const structuredQualifiedSegments = computeQualifiedSegmentsFromChain(ctx, chain)
                const qualifiedName = structuredQualifiedSegments != null
                    ? formatQualifiedSegments(structuredQualifiedSegments)
                    : undefined
                const containerName = computeContainerNameFromChain(ctx, chain)

                const record: InternalCatalogRecord = {
                    id: '',
                    canonicalKey: entry.canonicalKey,
                    uri: codeInfo.uri,
                    dirKey,
                    pathContext: ctx,
                    name: node.symbol.name,
                    ...(node.overloadIndex != null ? { overloadIndex: node.overloadIndex } : {}),
                    kind: node.symbol.kind,
                    namePathSegments,
                    namePath,
                    ...(structuredQualifiedSegments != null ? { structuredQualifiedSegments } : {}),
                    ...(qualifiedName != null ? { qualifiedName } : {}),
                    containerName,
                    range: node.symbol.range,
                    selectionRange: node.symbol.selectionRange,
                    role: node.isPrototype ? 'prototype' : 'definition',
                    isPrivateFolder: ctx.isPrivate,
                    allLexicalChildIds: []
                }
                rawRecords.push(record)
                if (parentRecord != null) {
                    parentRecordByChild.set(record, parentRecord)
                }

                for (const child of node.children) {
                    visit(child, chain, record)
                }
            }

            for (const root of tree) {
                visit(root, [], undefined)
            }
        }

        // Assign deterministic response-local IDs in canonical sorted order.
        rawRecords.sort(compareRecords)
        const recordById = new Map<string, InternalCatalogRecord>()
        for (let i = 0; i < rawRecords.length; i++) {
            rawRecords[i].id = `s${i}`
            recordById.set(rawRecords[i].id, rawRecords[i])
        }

        // Wire lexical parent/child links using assigned IDs.
        for (const rec of rawRecords) {
            const parentRec = parentRecordByChild.get(rec)
            if (parentRec != null) {
                rec.lexicalParentId = parentRec.id
                parentRec.allLexicalChildIds.push(rec.id)
            }
        }

        // Wire logical class ownership and prototype -> implementation links strictly within eligible files.
        const atClassClassdefsByDir = new Map<string, InternalCatalogRecord>()
        const allClassdefs: InternalCatalogRecord[] = []
        for (const rec of rawRecords) {
            if (rec.kind === SymbolKind.Class && rec.lexicalParentId == null) {
                allClassdefs.push(rec)
                if (
                    !rec.isPrivateFolder &&
                    rec.pathContext.isClassdefFile &&
                    rec.pathContext.classFolder === rec.name &&
                    rec.dirKey != null &&
                    !atClassClassdefsByDir.has(rec.dirKey)
                ) {
                    atClassClassdefsByDir.set(rec.dirKey, rec)
                }
            }
        }

        // External concrete `@Class/method.m` implementations (strictly case-sensitive name === fileStem).
        const externalImplsByClassId = new Map<string, InternalCatalogRecord[]>()
        for (const rec of rawRecords) {
            if (
                rec.lexicalParentId == null &&
                !rec.isPrivateFolder &&
                rec.pathContext.classFolder != null &&
                !rec.pathContext.isClassdefFile &&
                rec.name === rec.pathContext.fileStem &&
                CALLABLE_KINDS.has(rec.kind)
            ) {
                rec.role = 'implementation'
                if (rec.dirKey != null) {
                    const ownerClass = atClassClassdefsByDir.get(rec.dirKey)
                    if (ownerClass != null) {
                        let impls = externalImplsByClassId.get(ownerClass.id)
                        if (impls == null) {
                            impls = []
                            externalImplsByClassId.set(ownerClass.id, impls)
                        }
                        impls.push(rec)

                        // Link to exact case-sensitive prototype declaration in the same `@Class` classdef, if present.
                        for (const inlineId of ownerClass.allLexicalChildIds) {
                            const inlineRec = recordById.get(inlineId)
                            if (
                                inlineRec != null &&
                                inlineRec.role === 'prototype' &&
                                inlineRec.name === rec.name &&
                                inlineRec.implementationId == null
                            ) {
                                inlineRec.implementationId = rec.id
                                break
                            }
                        }
                    }
                }
            }
        }

        // Assemble deterministic `allLogicalMemberIds` on every classdef (inline non-superseded + sorted external impls).
        for (const cls of allClassdefs) {
            const logicalMembers: string[] = []
            for (const inlineId of cls.allLexicalChildIds) {
                const inlineRec = recordById.get(inlineId)
                if (inlineRec == null) {
                    continue
                }
                if (inlineRec.role === 'prototype' && inlineRec.implementationId != null) {
                    continue
                }
                logicalMembers.push(inlineId)
            }
            const extImpls = externalImplsByClassId.get(cls.id)
            if (extImpls != null) {
                extImpls.sort(compareRecords)
                for (const impl of extImpls) {
                    logicalMembers.push(impl.id)
                }
            }
            cls.allLogicalMemberIds = logicalMembers
        }

        return new MatlabSymbolCatalog(
            rawRecords,
            recordById,
            sourcesByUri,
            Array.from(failedSet).sort(compareStrings),
            Array.from(skippedSet).sort(compareStrings),
            input.discoveryError
        )
    }

    query (options: ExecuteSymbolCatalogQueryOptions): SymbolQueryResult {
        const includeSet = options.includeKinds != null ? new Set<SymbolKind>(options.includeKinds) : null
        const excludeSet = options.excludeKinds != null ? new Set<SymbolKind>(options.excludeKinds) : null
        const depth = Math.max(0, options.depth)

        const matchedRootIds: string[] = []
        for (const rec of this.records) {
            if (options.rootFileKey != null && rec.canonicalKey !== options.rootFileKey) {
                continue
            }
            if (
                options.view === 'logical' &&
                options.rootFileKey == null &&
                rec.role === 'prototype' &&
                rec.implementationId != null
            ) {
                continue
            }
            if (excludeSet?.has(rec.kind) === true) {
                continue
            }
            if (includeSet != null && !includeSet.has(rec.kind)) {
                continue
            }
            if (!this.matchesSelector(rec, options.selector)) {
                continue
            }
            matchedRootIds.push(rec.id)
        }

        // Expand matched roots up to `depth` hops along the single view-selected child relation via multi-source BFS.
        const maxRemainingDepth = new Map<string, number>()
        const bfsQueue: BfsQueueEntry[] = []
        for (const rootId of matchedRootIds) {
            if (this.recordById.has(rootId) && !maxRemainingDepth.has(rootId)) {
                maxRemainingDepth.set(rootId, depth)
                bfsQueue.push({ id: rootId, remainingDepth: depth })
            }
        }
        for (let qIdx = 0; qIdx < bfsQueue.length; qIdx++) {
            const { id, remainingDepth } = bfsQueue[qIdx]
            if (remainingDepth <= 0) {
                continue
            }
            const rec = this.recordById.get(id)
            if (rec == null) {
                continue
            }
            const nextDepth = remainingDepth - 1
            for (const childId of this.selectedChildIds(rec, options.view)) {
                if (!maxRemainingDepth.has(childId) && this.recordById.has(childId)) {
                    maxRemainingDepth.set(childId, nextDepth)
                    bfsQueue.push({ id: childId, remainingDepth: nextDepth })
                }
            }
        }

        const emittedSymbols: CatalogSymbolRecord[] = []
        const referencedUris = new Set<string>()

        for (const rec of this.records) {
            const remDepth = maxRemainingDepth.get(rec.id)
            if (remDepth === undefined) {
                continue
            }
            referencedUris.add(rec.uri)
            emittedSymbols.push({
                id: rec.id,
                name: rec.name,
                ...(rec.overloadIndex != null ? { overloadIndex: rec.overloadIndex } : {}),
                kind: rec.kind,
                uri: rec.uri,
                namePath: rec.namePath,
                ...(rec.qualifiedName != null ? { qualifiedName: rec.qualifiedName } : {}),
                containerName: rec.containerName,
                range: rec.range,
                selectionRange: rec.selectionRange,
                ...(remDepth > 0 ? { childIds: [...this.selectedChildIds(rec, options.view)] } : {})
            })
        }

        const emittedSources: SymbolSourceRecord[] = Array.from(referencedUris)
            .sort(compareStrings)
            .map(uri => this.sourcesByUri.get(uri))
            .filter((src): src is SymbolSourceRecord => src != null)

        const isPartial =
            this.discoveryError != null ||
            this.failedFiles.length > 0 ||
            this.skippedFiles.length > 0

        let reason: string | undefined
        if (isPartial) {
            const parts: string[] = []
            if (this.discoveryError != null) {
                parts.push(this.discoveryError)
            }
            if (this.failedFiles.length > 0) {
                parts.push(`${this.failedFiles.length} file(s) failed to index`)
            }
            if (this.skippedFiles.length > 0) {
                parts.push(`${this.skippedFiles.length} file(s) skipped`)
            }
            reason = parts.join('; ')
        }

        return {
            status: isPartial ? 'partial' : 'complete',
            ...(reason != null ? { reason } : {}),
            scopeKind: options.scopeKind,
            view: options.view,
            matchedRootIds,
            symbols: emittedSymbols,
            sources: emittedSources,
            failedFiles: [...this.failedFiles],
            skippedFiles: [...this.skippedFiles]
        }
    }

    /**
     * Case-insensitive substring search backing standard LSP `workspace/symbol` (e.g. VS Code Ctrl+T).
     */
    queryForStandardWorkspaceSymbol (rawQuery: string): SymbolInformation[] {
        const needle = rawQuery.trim().toLowerCase()
        const results: SymbolInformation[] = []

        for (const rec of this.records) {
            if (rec.role === 'prototype' && rec.implementationId != null) {
                continue
            }
            if (needle.length > 0) {
                const matches =
                    rec.name.toLowerCase().includes(needle) ||
                    rec.namePath.toLowerCase().includes(needle) ||
                    (rec.qualifiedName?.toLowerCase().includes(needle) ?? false)
                if (!matches) {
                    continue
                }
            }
            results.push(
                SymbolInformation.create(
                    rec.qualifiedName ?? rec.name,
                    rec.kind,
                    rec.range,
                    rec.uri,
                    rec.containerName
                )
            )
        }
        return results
    }

    private selectedChildIds (rec: InternalCatalogRecord, view: SymbolQueryView): readonly string[] {
        return (view === 'logical' && rec.allLogicalMemberIds != null)
            ? rec.allLogicalMemberIds
            : rec.allLexicalChildIds
    }

    private matchesSelector (rec: InternalCatalogRecord, selector: SymbolSelector): boolean {
        switch (selector.kind) {
            case 'all':
                return selector.topLevelOnly === true ? rec.lexicalParentId == null : true
            case 'namePath':
                return matchesNamePathSelector(rec.namePathSegments, selector.segments, selector.matchMode)
            case 'qualifiedName': {
                if (matchesQualifiedSelector(rec.structuredQualifiedSegments, selector)) {
                    return true
                }
                // Bare opaque dotted names (e.g. `get.Prop`) inside `private/` classes have no
                // qualifiedSegments, so allow unanchored single-component matching against leaf name only.
                if (
                    rec.structuredQualifiedSegments == null &&
                    rec.isPrivateFolder &&
                    !isAnchoredMode(selector.matchMode) &&
                    (selector.localSegments == null || selector.localSegments.length === 0) &&
                    rec.namePathSegments.length > 0
                ) {
                    const leafSeg = rec.namePathSegments[rec.namePathSegments.length - 1]
                    const patternSeg: SymbolPathSegment = selector.overloadIndex != null
                        ? { name: selector.qualifiedPath, overloadIndex: selector.overloadIndex }
                        : { name: selector.qualifiedPath }
                    return segmentMatches(patternSeg, leafSeg, isSubstringMode(selector.matchMode))
                }
                return false
            }
        }
    }
}
