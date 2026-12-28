// Copyright 2026 The MathWorks, Inc.

import { Range, SymbolInformation, SymbolKind } from 'vscode-languageserver'
import { buildCommittedSource, matchesIndexedFile, SymbolSourceRecord } from './CommittedSource'
import FileInfoIndex, { FileIndexEntry, MatlabCodeInfo, TrackedFileInfoView } from './FileInfoIndex'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    buildPhysicalFileSymbolTree,
    CALLABLE_KINDS,
    MatlabPathContext,
    PhysicalSymbolNode,
    PhysicalSymbolPathInfo,
    parseMatlabPathContext,
    StructuredQualifiedSegments,
    SymbolPathSegment,
    visitPhysicalSymbolTree
} from './MatlabSymbolTree'
import { canonicalFileKey, dirnameNormalizedPath, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

export type SymbolQueryLimitation = 'workspace_discovery' | 'indexing_failed' | 'indexing_timeout'
export type SymbolQueryUnsupportedCode = 'matlab_unavailable' | 'indexing_disabled' | 'outside_workspace' | 'not_indexed'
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

export interface CatalogSymbolRecord {
    readonly id: string
    readonly name: string
    readonly overloadIndex?: number
    readonly kind: SymbolKind
    readonly namePath: string
    readonly qualifiedName?: string
    readonly containerName: string
    readonly range: Range
    readonly selectionRange: Range
    readonly childIds?: readonly string[]
}

export interface SymbolQueryFile {
    readonly revision: SymbolSourceRecord
    readonly symbols: readonly CatalogSymbolRecord[]
}

export interface UnsupportedSymbolQueryResult {
    readonly outcome: 'unsupported'
    readonly scopeKind: SymbolQueryScopeKind
    readonly view: SymbolQueryView
    readonly code: SymbolQueryUnsupportedCode
}

export type SymbolQueryResult = AnalyzedSymbolQueryResult | UnsupportedSymbolQueryResult

export interface AnalyzedSymbolQueryResult {
    readonly outcome: 'analyzed'
    readonly limitations: readonly SymbolQueryLimitation[]
    readonly scopeKind: SymbolQueryScopeKind
    readonly view: SymbolQueryView
    readonly matchedRootIds: readonly string[]
    readonly files: readonly SymbolQueryFile[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface BuildMatlabSymbolCatalogInput {
    readonly eligibleKeys: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly fileInfoIndex: FileInfoIndex
    readonly trackedView?: TrackedFileInfoView
}

export interface ExecuteSymbolCatalogQueryOptions {
    readonly limitations?: ReadonlySet<SymbolQueryLimitation>
    readonly scopeKind: SymbolQueryScopeKind
    readonly view: SymbolQueryView
    readonly selector: SymbolSelector
    readonly includeKinds?: readonly SymbolKind[]
    readonly excludeKinds?: readonly SymbolKind[]
    readonly depth: number
    /** When set (e.g. file-scoped logical class query), only declarations physically in this canonical key may match as roots. */
    readonly rootFileKey?: string
}

interface FileDeclaration {
    readonly node: PhysicalSymbolNode
    readonly path: PhysicalSymbolPathInfo
    readonly parent?: number
}

interface FileDeclarations {
    readonly ctx: MatlabPathContext
    readonly nodes: readonly FileDeclaration[]
}

interface InternalCatalogRecord {
    fileOffset: number
    readonly canonicalKey: string
    readonly source: SymbolSourceRecord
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
    readonly topLevel: boolean
    readonly lexicalChildren: InternalCatalogRecord[]
    logicalMembers?: InternalCatalogRecord[]
    hasImplementation?: boolean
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
    if (a.source.uri !== b.source.uri) {
        return compareStrings(a.source.uri, b.source.uri)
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
    if (!substring) {
        // Compare whole components from the right. A method name can itself contain a dot.
        let end = dotQuery.length
        for (let i = numComps - 1; i >= 0; i--) {
            const name = dotComponents[i].name
            end -= name.length
            if (end < 0 || !dotQuery.startsWith(name, end)) return false
            if (end === 0) return !anchored || i === 0
            if (dotQuery[--end] !== '.') return false
        }
        return false
    }

    const startLimit = anchored ? 1 : numComps
    for (let start = 0; start < startLimit; start++) {
        if (start === numComps - 1) {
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

/** Apply the same structured selector to catalog records and physical declarations. */
export function matchesNamedSelector (
    rec: Pick<InternalCatalogRecord, 'namePathSegments' | 'structuredQualifiedSegments' | 'isPrivateFolder'>,
    selector: Exclude<SymbolSelector, { kind: 'all' }>
): boolean {
    switch (selector.kind) {
        case 'namePath':
            return matchesNamePathSelector(rec.namePathSegments, selector.segments, selector.matchMode)
        case 'qualifiedName': {
            if (matchesQualifiedSelector(rec.structuredQualifiedSegments, selector)) {
                return true
            }
            // Symbols without structured qualified segments (script sections with `.` in their
            // titles, `private/` symbols including `get.Prop` and nested helpers) fall back to
            // matching `[headSegment, ...localSegments]` against `rec.namePathSegments`.
            if (rec.structuredQualifiedSegments == null && rec.namePathSegments.length > 0) {
                const headSeg: SymbolPathSegment = selector.overloadIndex != null
                    ? { name: selector.qualifiedPath, overloadIndex: selector.overloadIndex }
                    : { name: selector.qualifiedPath }
                const patternSegments: SymbolPathSegment[] = [
                    headSeg,
                    ...(selector.localSegments ?? [])
                ]
                return matchesNamePathSelector(rec.namePathSegments, patternSegments, selector.matchMode)
            }
            return false
        }
    }
}

/**
 * Computed, snapshot-scoped MATLAB symbol catalog built over `FileInfoIndex` and
 * `MatlabSymbolTree`. Owns MATLAB qualification, logical `@Class` ownership,
 * prototype-to-implementation linking, exact selector matching, and file diagnostics.
 */
export default class MatlabSymbolCatalog {
    private static readonly declarations = new WeakMap<MatlabCodeInfo, FileDeclarations>()
    private readonly records: readonly InternalCatalogRecord[]
    private recordsByFile?: Map<string, InternalCatalogRecord[]>
    private readonly failedFiles: readonly string[]
    private readonly skippedFiles: readonly string[]

    private constructor (
        records: readonly InternalCatalogRecord[],
        failedFiles: readonly string[],
        skippedFiles: readonly string[]
    ) {
        this.records = records
        this.failedFiles = failedFiles
        this.skippedFiles = skippedFiles
    }

    private recordsInFile (key: string): readonly InternalCatalogRecord[] {
        if (this.recordsByFile == null) {
            this.recordsByFile = new Map()
            for (const record of this.records) {
                const group = this.recordsByFile.get(record.canonicalKey)
                if (group == null) this.recordsByFile.set(record.canonicalKey, [record])
                else group.push(record)
            }
        }
        return this.recordsByFile.get(key) ?? []
    }

    private static fileDeclarations (
        codeInfo: MatlabCodeInfo,
        entry: Readonly<FileIndexEntry>,
        uri: string
    ): FileDeclarations {
        const cached = this.declarations.get(codeInfo)
        if (cached != null) return cached

        const text = entry.normalizedSourceText
        const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
        const sourceIndex = classdef != null && classdef.eventsBlocks.length > 0 && text != null && text.length > 0
            ? SourceIndex.forNormalizedText(entry, text)
            : null
        const tree = buildPhysicalFileSymbolTree(codeInfo, sourceIndex)
        const ctx = parseMatlabPathContext(uri)
        const nodes: FileDeclaration[] = []
        visitPhysicalSymbolTree<number>(tree, ctx, (node, path, parent) => {
            nodes.push({ node, path, parent })
            return nodes.length - 1
        })

        // Class aggregates can link declarations across files. Only reuse independent parses.
        const file = { ctx, nodes }
        if (codeInfo.associatedClassInfo == null) this.declarations.set(codeInfo, file)
        return file
    }

    /** Replace an independent file while preserving the previous catalog's records and links. */
    withUpdatedFile (fileInfoIndex: FileInfoIndex, key: string): MatlabSymbolCatalog | undefined {
        const replacement = MatlabSymbolCatalog.build({
            fileInfoIndex, eligibleKeys: new Set([key]), failedFiles: [], skippedFiles: []
        }).records
        if (replacement.length === 0 || replacement[0].pathContext.classFolder != null) return undefined

        const uri = replacement[0].source.uri
        const start = this.fileStart(uri)
        if (this.records[start]?.canonicalKey !== key || this.records[start].source.uri !== uri) return undefined
        let after = start + 1
        while (this.records[after]?.source.uri === uri) after++
        const records = this.records.slice(0, start).concat(replacement, this.records.slice(after))
        return new MatlabSymbolCatalog(records, this.failedFiles, this.skippedFiles)
    }

    private fileStart (uri: string): number {
        let start = 0
        let end = this.records.length
        while (start < end) {
            const mid = Math.floor((start + end) / 2)
            if (this.records[mid].source.uri < uri) start = mid + 1
            else end = mid
        }
        return start
    }

    static build (input: BuildMatlabSymbolCatalogInput): MatlabSymbolCatalog {
        const failed = new Map(input.failedFiles.map(uri => [canonicalFileKey(uri), toCanonicalFileUri(uri)]))
        const skipped = new Map(input.skippedFiles.map(uri => [canonicalFileKey(uri), toCanonicalFileUri(uri)]))
        const rawRecords: InternalCatalogRecord[] = []
        const parentRecordByChild = new Map<InternalCatalogRecord, InternalCatalogRecord>()

        const sortedKeys = Array.from(input.eligibleKeys).sort(compareStrings)
        for (const key of sortedKeys) {
            // Workspace diagnostics account for open edits newer than the last indexed version.
            if (failed.has(key) || skipped.has(key)) {
                continue
            }
            const entry = input.trackedView != null
                ? input.trackedView.getEntryByCanonicalKey(key)
                : input.fileInfoIndex.getEntryByCanonicalKey(key)
            const sourceRecord = buildCommittedSource(entry, key)
            if (entry == null || (sourceRecord == null && !matchesIndexedFile(entry, key))) {
                const rawTarget = key.startsWith('file:')
                    ? key.slice('file:'.length)
                    : key.startsWith('uri:')
                        ? key.slice('uri:'.length)
                        : key.startsWith('raw:')
                            ? key.slice('raw:'.length)
                            : key
                failed.set(key, toCanonicalFileUri(rawTarget))
                continue
            }
            if (entry.status === 'skippedSizeLimit') {
                skipped.set(key, entry.uri)
                continue
            }
            const codeInfo = entry.codeInfo
            if (sourceRecord == null || codeInfo == null) {
                failed.set(key, entry.uri)
                continue
            }

            const { ctx, nodes } = this.fileDeclarations(codeInfo, entry, sourceRecord.uri)
            const fsPath = ctx.classFolder == null ? null : tryGetNormalizedFsPath(sourceRecord.uri)
            const dirKey = fsPath != null ? normalizeDirKey(dirnameNormalizedPath(fsPath)) : null
            const offset = rawRecords.length

            for (const { node, path, parent } of nodes) {
                const record: InternalCatalogRecord = {
                    fileOffset: 0,
                    canonicalKey: entry.canonicalKey,
                    source: sourceRecord,
                    dirKey,
                    pathContext: ctx,
                    name: node.symbol.name,
                    ...(node.overloadIndex != null ? { overloadIndex: node.overloadIndex } : {}),
                    kind: node.symbol.kind,
                    namePathSegments: path.namePathSegments,
                    namePath: path.namePath,
                    ...(path.structuredQualifiedSegments != null ? { structuredQualifiedSegments: path.structuredQualifiedSegments } : {}),
                    ...(path.qualifiedName != null ? { qualifiedName: path.qualifiedName } : {}),
                    containerName: path.containerName,
                    range: node.symbol.range,
                    selectionRange: node.symbol.selectionRange,
                    role: node.isPrototype ? 'prototype' : 'definition',
                    isPrivateFolder: ctx.isPrivate,
                    topLevel: parent == null,
                    lexicalChildren: []
                }
                rawRecords.push(record)
                if (parent != null) {
                    parentRecordByChild.set(record, rawRecords[offset + parent])
                }
            }
        }

        rawRecords.sort(compareRecords)

        // Keep links in catalog order. Only the wire response needs child IDs.
        let start = 0
        for (let i = 0; i < rawRecords.length; i++) {
            const rec = rawRecords[i]
            if (rec.source.uri !== rawRecords[start].source.uri) start = i
            rec.fileOffset = i - start
            const parentRec = parentRecordByChild.get(rec)
            parentRec?.lexicalChildren.push(rec)
        }

        // Wire logical class ownership and prototype -> implementation links strictly within eligible files.
        const atClassClassdefsByDir = new Map<string, InternalCatalogRecord>()
        const allClassdefs: InternalCatalogRecord[] = []
        for (const rec of rawRecords) {
            if (rec.kind === SymbolKind.Class && rec.topLevel) {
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
        const externalImplsByClass = new Map<InternalCatalogRecord, InternalCatalogRecord[]>()
        for (const rec of rawRecords) {
            if (
                rec.topLevel &&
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
                        let impls = externalImplsByClass.get(ownerClass)
                        if (impls == null) {
                            impls = []
                            externalImplsByClass.set(ownerClass, impls)
                        }
                        impls.push(rec)

                        // Link to exact case-sensitive prototype declaration in the same `@Class` classdef, if present.
                        for (const inlineRec of ownerClass.lexicalChildren) {
                            if (
                                inlineRec.role === 'prototype' &&
                                inlineRec.name === rec.name &&
                                inlineRec.hasImplementation !== true
                            ) {
                                inlineRec.hasImplementation = true
                                break
                            }
                        }
                    }
                }
            }
        }

        // Assemble deterministic `logicalMembers` on every classdef (inline non-superseded + sorted external impls).
        for (const cls of allClassdefs) {
            const logicalMembers = cls.lexicalChildren.filter(member => member.hasImplementation !== true)
            const extImpls = externalImplsByClass.get(cls)
            if (extImpls != null) {
                extImpls.sort(compareRecords)
                for (const impl of extImpls) {
                    logicalMembers.push(impl)
                }
            }
            cls.logicalMembers = logicalMembers
        }

        return new MatlabSymbolCatalog(
            rawRecords,
            Array.from(failed.values()).sort(compareStrings),
            Array.from(skipped.values()).sort(compareStrings)
        )
    }

    query (options: ExecuteSymbolCatalogQueryOptions): AnalyzedSymbolQueryResult {
        const includeSet = options.includeKinds != null ? new Set<SymbolKind>(options.includeKinds) : null
        const excludeSet = options.excludeKinds != null ? new Set<SymbolKind>(options.excludeKinds) : null
        const depth = Math.max(0, options.depth)

        // IDs are positions in this snapshot. Walk consecutive matches directly and
        // locate sparse matches or cross-file children by their file and local offset.
        let next = 0
        const idFor = (record: InternalCatalogRecord): string => {
            if (this.records[next] !== record) next = this.fileStart(record.source.uri) + record.fileOffset
            return `s${next++}`
        }

        const matchedRootIds: string[] = []
        const maxRemainingDepth = new Map<InternalCatalogRecord, number>()
        const candidates = options.rootFileKey == null ? this.records : this.recordsInFile(options.rootFileKey)
        // Unqualified records still need the name-path matcher for private functions and dotted names.
        const exactName = options.selector.kind === 'qualifiedName' && options.selector.matchMode === 'exact' &&
            (options.selector.localSegments?.length ?? 0) === 0
            ? options.selector.qualifiedPath
            : undefined
        for (const rec of candidates) {
            if (exactName != null && rec.qualifiedName != null && rec.qualifiedName !== exactName) continue
            if (
                options.view === 'logical' &&
                options.rootFileKey == null &&
                rec.role === 'prototype' &&
                rec.hasImplementation === true
            ) {
                continue
            }
            if (excludeSet?.has(rec.kind) === true) {
                continue
            }
            if (includeSet != null && !includeSet.has(rec.kind)) {
                continue
            }
            const matches = options.selector.kind === 'all'
                ? options.selector.topLevelOnly !== true || rec.topLevel
                : matchesNamedSelector(rec, options.selector)
            if (!matches) {
                continue
            }
            matchedRootIds.push(idFor(rec))
            maxRemainingDepth.set(rec, depth)
        }

        // Map iteration visits appended children after all roots. The first visit has the most depth left.
        for (const [rec, remainingDepth] of maxRemainingDepth) {
            if (remainingDepth <= 0) continue
            for (const child of this.selectedChildren(rec, options.view)) {
                if (!maxRemainingDepth.has(child)) {
                    maxRemainingDepth.set(child, remainingDepth - 1)
                }
            }
        }

        const emittedFiles: Array<{ revision: SymbolSourceRecord, symbols: CatalogSymbolRecord[] }> = []
        const groupIndexByKey = new Map<string, number>()

        // Roots already follow catalog order. Expansion can append children from other files.
        const selected = maxRemainingDepth.size === matchedRootIds.length
            ? maxRemainingDepth.keys()
            : options.rootFileKey == null
                ? this.records
                : Array.from(maxRemainingDepth.keys()).sort(compareRecords)
        for (const rec of selected) {
            const remDepth = maxRemainingDepth.get(rec)
            if (remDepth === undefined) {
                continue
            }
            let groupIndex = groupIndexByKey.get(rec.canonicalKey)
            if (groupIndex === undefined) {
                groupIndex = emittedFiles.length
                groupIndexByKey.set(rec.canonicalKey, groupIndex)
                emittedFiles.push({ revision: rec.source, symbols: [] })
            }
            emittedFiles[groupIndex].symbols.push({
                id: idFor(rec),
                name: rec.name,
                ...(rec.overloadIndex != null ? { overloadIndex: rec.overloadIndex } : {}),
                kind: rec.kind,
                namePath: rec.namePath,
                ...(rec.qualifiedName != null ? { qualifiedName: rec.qualifiedName } : {}),
                containerName: rec.containerName,
                range: rec.range,
                selectionRange: rec.selectionRange,
                ...(remDepth > 0 ? { childIds: this.selectedChildren(rec, options.view).map(idFor) } : {})
            })
        }

        return {
            outcome: 'analyzed',
            limitations: Array.from(options.limitations ?? []),
            scopeKind: options.scopeKind,
            view: options.view,
            matchedRootIds,
            files: emittedFiles,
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
            if (rec.role === 'prototype' && rec.hasImplementation === true) {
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
                    rec.source.uri,
                    rec.containerName
                )
            )
        }
        return results
    }

    private selectedChildren (rec: InternalCatalogRecord, view: SymbolQueryView): readonly InternalCatalogRecord[] {
        return (view === 'logical' && rec.logicalMembers != null)
            ? rec.logicalMembers
            : rec.lexicalChildren
    }
}
