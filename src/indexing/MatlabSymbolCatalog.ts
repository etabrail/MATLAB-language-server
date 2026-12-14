// Copyright 2026 The MathWorks, Inc.

import { Range, SymbolInformation, SymbolKind } from 'vscode-languageserver'
import FileInfoIndex from './FileInfoIndex'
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
    SymbolPathSegment,
    SymbolQualifiedSegmentsWire,
    toWireQualifiedSegments
} from './MatlabSymbolTree'
import { dirnameNormalizedPath, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

export type SymbolQueryCompletenessStatus = 'complete' | 'partial' | 'unsupported'
export type SymbolQueryScopeKind = 'workspace' | 'directory' | 'file'
export type SymbolQueryView = 'physical' | 'logical'
export type SymbolMatchMode = 'exact' | 'suffix' | 'substring' | 'anchoredSubstring'
export type SymbolDeclarationRole = 'definition' | 'prototype' | 'implementation'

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

export interface SymbolSourceRecord {
    readonly uri: string
    readonly generation: number
    readonly lifecycleState: 'open' | 'closed'
    readonly openVersion?: number
    readonly rawByteSha256?: string
}

export interface CatalogSymbolRecord {
    readonly id: string
    readonly name: string
    readonly overloadIndex?: number
    readonly kind: SymbolKind
    readonly uri: string
    readonly namePathSegments: readonly SymbolPathSegment[]
    readonly namePath: string
    readonly qualifiedName?: string
    readonly qualifiedSegments?: SymbolQualifiedSegmentsWire
    readonly containerName: string
    readonly range: Range
    readonly selectionRange: Range
    readonly role: SymbolDeclarationRole
    readonly isPrivateFolder: boolean
    readonly lexicalParentId?: string
    readonly lexicalChildIds?: readonly string[]
    readonly logicalOwnerId?: string
    readonly logicalMemberIds?: readonly string[]
    readonly implementationId?: string
    readonly prototypeId?: string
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
    logicalOwnerId?: string
    allLogicalMemberIds?: string[]
    implementationId?: string
    prototypeId?: string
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
            const entry = input.fileInfoIndex.getEntryByCanonicalKey(key)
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
            const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
            const needsSourceIndex =
                classdef != null &&
                classdef.eventsBlocks.length > 0 &&
                entry.normalizedSourceText != null &&
                entry.normalizedSourceText.length > 0
            const sourceIndex = needsSourceIndex && entry.normalizedSourceText != null
                ? new SourceIndex(entry.normalizedSourceText)
                : null

            const tree = buildPhysicalFileSymbolTree(codeInfo, sourceIndex)
            const ctx = parseMatlabPathContext(codeInfo.uri)
            const fsPath = tryGetNormalizedFsPath(codeInfo.uri)
            const dirKey = fsPath != null ? normalizeDirKey(dirnameNormalizedPath(fsPath)) : null

            sourcesByUri.set(codeInfo.uri, {
                uri: codeInfo.uri,
                generation: entry.generation,
                lifecycleState: entry.lifecycleState,
                ...(entry.lifecycleState === 'open' && entry.indexedOpenVersion != null
                    ? { openVersion: entry.indexedOpenVersion }
                    : {}),
                ...(entry.rawByteSha256 != null ? { rawByteSha256: entry.rawByteSha256 } : {})
            })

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

        // Wire logical class ownership and prototype <-> implementation links strictly within eligible files.
        const atClassClassdefsByDir = new Map<string, InternalCatalogRecord>()
        const allClassdefs: InternalCatalogRecord[] = []
        for (const rec of rawRecords) {
            if (rec.kind === SymbolKind.Class && rec.lexicalParentId == null) {
                allClassdefs.push(rec)
                for (const childId of rec.allLexicalChildIds) {
                    const childRec = recordById.get(childId)
                    if (childRec != null) {
                        childRec.logicalOwnerId = rec.id
                    }
                }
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
                        rec.logicalOwnerId = ownerClass.id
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
                                rec.prototypeId = inlineRec.id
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

        // Expand children up to `depth` hops and close upward/peer ID references.
        const includedIds = new Set<string>()
        const expandedIds = new Set<string>()

        const expand = (id: string, remainingDepth: number): void => {
            includedIds.add(id)
            if (remainingDepth <= 0) {
                return
            }
            const rec = this.recordById.get(id)
            if (rec == null) {
                return
            }
            expandedIds.add(id)
            const childrenToExpand = (options.view === 'logical' && rec.allLogicalMemberIds != null)
                ? rec.allLogicalMemberIds
                : rec.allLexicalChildIds
            for (const childId of childrenToExpand) {
                expand(childId, remainingDepth - 1)
            }
        }

        for (const rootId of matchedRootIds) {
            expand(rootId, depth)
        }

        // Referential closure over upward and peer links without expanding context-only nodes.
        const closureQueue: string[] = Array.from(includedIds)
        while (closureQueue.length > 0) {
            const currentId = closureQueue.pop() as string
            const rec = this.recordById.get(currentId)
            if (rec == null) {
                continue
            }
            const linkedIds = [
                rec.lexicalParentId,
                rec.logicalOwnerId,
                rec.implementationId,
                rec.prototypeId
            ]
            for (const linkedId of linkedIds) {
                if (linkedId != null && !includedIds.has(linkedId) && this.recordById.has(linkedId)) {
                    includedIds.add(linkedId)
                    closureQueue.push(linkedId)
                }
            }
        }

        const emittedSymbols: CatalogSymbolRecord[] = []
        const referencedUris = new Set<string>()

        for (const rec of this.records) {
            if (!includedIds.has(rec.id)) {
                continue
            }
            referencedUris.add(rec.uri)
            const isExpanded = expandedIds.has(rec.id)
            const emitLogicalMembers = isExpanded && options.view === 'logical' && rec.allLogicalMemberIds != null
            const emitLexicalChildren = isExpanded && (
                (options.view === 'physical' || rec.allLogicalMemberIds == null) ||
                rec.allLexicalChildIds.every(cid => includedIds.has(cid))
            )

            emittedSymbols.push({
                id: rec.id,
                name: rec.name,
                ...(rec.overloadIndex != null ? { overloadIndex: rec.overloadIndex } : {}),
                kind: rec.kind,
                uri: rec.uri,
                namePathSegments: rec.namePathSegments,
                namePath: rec.namePath,
                ...(rec.qualifiedName != null ? { qualifiedName: rec.qualifiedName } : {}),
                ...(rec.structuredQualifiedSegments != null
                    ? { qualifiedSegments: toWireQualifiedSegments(rec.structuredQualifiedSegments) }
                    : {}),
                containerName: rec.containerName,
                range: rec.range,
                selectionRange: rec.selectionRange,
                role: rec.role,
                isPrivateFolder: rec.isPrivateFolder,
                ...(rec.lexicalParentId != null ? { lexicalParentId: rec.lexicalParentId } : {}),
                ...(emitLexicalChildren ? { lexicalChildIds: [...rec.allLexicalChildIds] } : {}),
                ...(rec.logicalOwnerId != null ? { logicalOwnerId: rec.logicalOwnerId } : {}),
                ...(emitLogicalMembers && rec.allLogicalMemberIds != null
                    ? { logicalMemberIds: [...rec.allLogicalMemberIds] }
                    : {}),
                ...(rec.implementationId != null ? { implementationId: rec.implementationId } : {}),
                ...(rec.prototypeId != null ? { prototypeId: rec.prototypeId } : {})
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
