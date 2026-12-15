// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, Position, Range, ResponseError, SymbolKind } from 'vscode-languageserver'
import { buildCommittedSource, sameSourceRevision } from './CommittedSource'
import {
    FileIndexEntry,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    TrackedFileInfoView
} from './FileInfoIndex'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    buildPhysicalFileSymbolTree,
    computeContainerNameFromChain,
    computeQualifiedSegmentsFromChain,
    formatNamePathSegments,
    formatQualifiedSegments,
    parseMatlabPathContext,
    PhysicalSymbolNode,
    SymbolPathSegment
} from './MatlabSymbolTree'
import {
    BindingNavigationEntity,
    DefinitionCandidateV6,
    DefinitionV6Result,
    FileNavigationEntity,
    NavigationDeclarationRole,
    NavigationEntity,
    NavigationSourceRecord,
    SectionNavigationEntity,
    SymbolNavigationEntity
} from '../providers/navigation/MatlabNavigationProtocol'
import {
    DefinitionCandidateInfo,
    DefinitionWithStatusResult
} from '../providers/navigation/DefinitionProvider'
import {
    canonicalFileKey,
    toCanonicalFileUri
} from '../utils/CanonicalUriUtils'
import { areRangesEqual } from '../utils/RangeUtils'

export interface PrepareDefinitionSessionOptions {
    readonly trackedView?: TrackedFileInfoView
    readonly skipInitialTargetPreparation?: boolean
    readonly preSyncedClassFolders?: readonly string[]
}

export interface SemanticDefinitionSite {
    readonly kind: 'symbol' | 'binding' | 'file'
    readonly uri: string
    readonly range: Range
    readonly branchRank: number
    readonly bindingKind?: 'variable' | 'field'
    readonly bindingName?: string
    readonly linkedMethodKey?: string
    readonly declarationRole?: NavigationDeclarationRole
}

export type NavigationEntityWithoutId =
    | Omit<SymbolNavigationEntity, 'id'>
    | Omit<BindingNavigationEntity, 'id'>
    | Omit<FileNavigationEntity, 'id'>
    | Omit<SectionNavigationEntity, 'id'>

export interface MaterializedNavigationEntitySpec {
    readonly source: NavigationSourceRecord
    readonly entity: NavigationEntityWithoutId
    readonly branchRank: number
    readonly linkedMethodKey?: string
    readonly isPrototypeOfLinkedMethod?: boolean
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

export function comparePositions (a: Position, b: Position): number {
    if (a.line !== b.line) {
        return a.line - b.line
    }
    return a.character - b.character
}

export function compareRanges (a: Range, b: Range): number {
    const startCmp = comparePositions(a.start, b.start)
    if (startCmp !== 0) {
        return startCmp
    }
    return comparePositions(a.end, b.end)
}

/**
 * Computes the full verified analysis-text range in UTF-16 LSP coordinates.
 * Matches MATLAB analysis line semantics (trailing empty line after a final `\n` is excluded).
 */
export function computeFullAnalysisRange (normalizedSourceText: string): Range {
    const lines = normalizedSourceText.split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') {
        lines.pop()
    }
    const endLine = Math.max(0, lines.length - 1)
    const endChar = lines[endLine]?.length ?? 0
    return Range.create(0, 0, endLine, endChar)
}

interface FlattenedPhysicalNode {
    readonly chain: readonly PhysicalSymbolNode[]
    readonly leaf: PhysicalSymbolNode
    readonly namePathSegments: readonly SymbolPathSegment[]
    readonly namePath: string
    readonly qualifiedName?: string
    readonly containerName: string
    readonly declarationRole: NavigationDeclarationRole
    readonly linkedMethodKey?: string
}

function nodeToPathSegment (node: PhysicalSymbolNode): SymbolPathSegment {
    return node.overloadIndex != null
        ? { name: node.symbol.name, overloadIndex: node.overloadIndex }
        : { name: node.symbol.name }
}

function computeDeclarationRoleForNode (
    node: PhysicalSymbolNode,
    codeInfo: MatlabCodeInfo,
    isExternalClassMethodFile: boolean
): { role: NavigationDeclarationRole, linkedMethodKey?: string } {
    if (node.isPrototype) {
        const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
        const classKey = classdef != null ? canonicalFileKey(classdef.parentScope.codeInfo.uri) : canonicalFileKey(codeInfo.uri)
        return {
            role: 'prototype',
            linkedMethodKey: `${classKey}::${node.symbol.name}`
        }
    }
    if (node.symbol.kind === SymbolKind.Method) {
        const classInfo: MatlabClassInfo | undefined = codeInfo.globalScopeInfo.classScope ?? codeInfo.associatedClassInfo
        const methodInfo = classInfo?.functionScopes.get(node.symbol.name)
        const classdefUri = classInfo?.classdefInfo?.parentScope.codeInfo.uri
        const linkedMethodKey = classdefUri != null ? `${canonicalFileKey(classdefUri)}::${node.symbol.name}` : undefined
        if (isExternalClassMethodFile || methodInfo?.prototypeDeclaration != null) {
            return {
                role: 'implementation',
                linkedMethodKey
            }
        }
    }
    return { role: 'definition' }
}

export function flattenPhysicalSymbolTree (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null
): FlattenedPhysicalNode[] {
    const uri = toCanonicalFileUri(codeInfo.uri)
    const pathContext = parseMatlabPathContext(uri)
    const isExternalClassMethodFile = pathContext.classFolder != null && !pathContext.isClassdefFile
    const roots = buildPhysicalFileSymbolTree(codeInfo, sourceIndex)
    const out: FlattenedPhysicalNode[] = []

    const visit = (nodes: readonly PhysicalSymbolNode[], ancestors: readonly PhysicalSymbolNode[]): void => {
        for (const node of nodes) {
            const chain = [...ancestors, node]
            const segments = chain.map(nodeToPathSegment)
            const namePath = formatNamePathSegments(segments)
            const structuredQual = computeQualifiedSegmentsFromChain(pathContext, chain)
            const qualifiedName = structuredQual != null ? formatQualifiedSegments(structuredQual) : undefined
            const containerName = computeContainerNameFromChain(pathContext, chain)
            const { role, linkedMethodKey } = computeDeclarationRoleForNode(node, codeInfo, isExternalClassMethodFile)
            out.push({
                chain,
                leaf: node,
                namePathSegments: segments,
                namePath,
                qualifiedName,
                containerName,
                declarationRole: role,
                linkedMethodKey
            })
            if (node.children.length > 0) {
                visit(node.children, chain)
            }
        }
    }

    visit(roots, [])
    return out
}

export function buildFileNavigationEntity (
    uri: string,
    normalizedSourceText: string
): Omit<FileNavigationEntity, 'id'> {
    const canonicalUri = toCanonicalFileUri(uri)
    const pathContext = parseMatlabPathContext(canonicalUri)
    const fullRange = computeFullAnalysisRange(normalizedSourceText)
    const containerName = pathContext.isPrivate ? 'private' : pathContext.packageParts.join('.')
    const qualifiedName = !pathContext.isPrivate && pathContext.packageParts.length > 0
        ? `${pathContext.packageParts.join('.')}.${pathContext.fileStem}`
        : undefined
    return {
        entityKind: 'file',
        uri: canonicalUri,
        name: pathContext.fileStem,
        namePath: pathContext.fileStem,
        containerName,
        symbolKind: SymbolKind.File,
        range: fullRange,
        selectionRange: fullRange,
        ...(qualifiedName != null ? { qualifiedName } : {})
    }
}

export function buildEntityFromFlattenedNode (
    uri: string,
    flat: FlattenedPhysicalNode
): Omit<SymbolNavigationEntity, 'id'> | Omit<SectionNavigationEntity, 'id'> {
    const canonicalUri = toCanonicalFileUri(uri)
    if (flat.leaf.symbol.kind === SymbolKind.Module) {
        const normalizedName = typeof flat.leaf.symbol.name === 'string' && flat.leaf.symbol.name.trim().length > 0
            ? flat.leaf.symbol.name.trim()
            : `Section (line ${flat.leaf.symbol.range.start.line + 1})`
        const normalizedNamePath = typeof flat.namePath === 'string' && flat.namePath.trim().length > 0
            ? flat.namePath.trim()
            : normalizedName
        return {
            entityKind: 'section',
            uri: canonicalUri,
            name: normalizedName,
            namePath: normalizedNamePath,
            containerName: flat.containerName,
            symbolKind: SymbolKind.Module,
            range: flat.leaf.symbol.range,
            selectionRange: flat.leaf.symbol.selectionRange,
            ...(flat.leaf.overloadIndex != null ? { overloadIndex: flat.leaf.overloadIndex } : {})
        }
    }
    return {
        entityKind: 'symbol',
        uri: canonicalUri,
        name: flat.leaf.symbol.name,
        namePath: flat.namePath,
        containerName: flat.containerName,
        symbolKind: flat.leaf.symbol.kind,
        range: flat.leaf.symbol.range,
        selectionRange: flat.leaf.symbol.selectionRange,
        ...(flat.qualifiedName != null ? { qualifiedName: flat.qualifiedName } : {}),
        ...(flat.leaf.overloadIndex != null ? { overloadIndex: flat.leaf.overloadIndex } : {}),
        declarationRole: flat.declarationRole
    }
}

function isRangeContainedIn (inner: Range, outer: Range): boolean {
    return comparePositions(outer.start, inner.start) <= 0 && comparePositions(inner.end, outer.end) <= 0
}

function compareRangeSpan (a: Range, b: Range): number {
    const aLines = a.end.line - a.start.line
    const bLines = b.end.line - b.start.line
    if (aLines !== bLines) {
        return aLines - bLines
    }
    const aChars = a.end.character - a.start.character
    const bChars = b.end.character - b.start.character
    return aChars - bChars
}

function findEnclosingPhysicalCallableOrClass (
    flattened: readonly FlattenedPhysicalNode[],
    range: Range
): FlattenedPhysicalNode | null {
    let best: FlattenedPhysicalNode | null = null
    for (const node of flattened) {
        if (
            node.leaf.symbol.kind === SymbolKind.Function ||
            node.leaf.symbol.kind === SymbolKind.Method ||
            node.leaf.symbol.kind === SymbolKind.Constructor ||
            node.leaf.symbol.kind === SymbolKind.Class
        ) {
            if (isRangeContainedIn(range, node.leaf.symbol.range)) {
                if (
                    best == null ||
                    (isRangeContainedIn(node.leaf.symbol.range, best.leaf.symbol.range) && !areRangesEqual(node.leaf.symbol.range, best.leaf.symbol.range)) ||
                    (!isRangeContainedIn(best.leaf.symbol.range, node.leaf.symbol.range) && compareRangeSpan(node.leaf.symbol.range, best.leaf.symbol.range) < 0)
                ) {
                    best = node
                }
            }
        }
    }
    return best
}

function extractTextSlice (sourceIndex: SourceIndex, range: Range): string {
    const startOffset = sourceIndex.positionToOffset(range.start)
    const endOffset = sourceIndex.positionToOffset(range.end)
    if (startOffset < 0 || endOffset < startOffset || endOffset > sourceIndex.text.length) {
        return ''
    }
    return sourceIndex.text.slice(startOffset, endOffset)
}

function inferBindingKindAndName (
    sourceIndex: SourceIndex,
    range: Range,
    codeInfo: MatlabCodeInfo
): { bindingKind: 'variable' | 'field', name: string } {
    const slice = extractTextSlice(sourceIndex, range).trim()
    const startOffset = sourceIndex.positionToOffset(range.start)
    let cursor = startOffset - 1
    while (cursor >= 0 && (sourceIndex.text[cursor] === ' ' || sourceIndex.text[cursor] === '\t')) {
        cursor -= 1
    }
    const precededByDot = cursor >= 0 && sourceIndex.text[cursor] === '.' &&
        !(cursor >= 2 && sourceIndex.text.slice(cursor - 2, cursor + 1) === '...')
    if (precededByDot) {
        return {
            bindingKind: 'field',
            name: slice.length > 0 ? slice : 'field'
        }
    }

    // Also inspect variable definitions across global, function, nested-function, and class method scopes
    const checkFunctionScope = (fnScope: MatlabFunctionScopeInfo): 'field' | null => {
        for (const varInfo of fnScope.variables.values()) {
            for (const def of varInfo.definitions) {
                for (let i = 1; i < def.components.length; i++) {
                    if (areRangesEqual(def.components[i].range, range)) {
                        return 'field'
                    }
                }
            }
        }
        for (const nestedInfo of fnScope.functionScopes.values()) {
            if (nestedInfo.functionScopeInfo != null && checkFunctionScope(nestedInfo.functionScopeInfo) === 'field') {
                return 'field'
            }
        }
        return null
    }
    const checkGlobalScope = (): 'field' | null => {
        for (const varInfo of codeInfo.globalScopeInfo.variables.values()) {
            for (const def of varInfo.definitions) {
                for (let i = 1; i < def.components.length; i++) {
                    if (areRangesEqual(def.components[i].range, range)) {
                        return 'field'
                    }
                }
            }
        }
        for (const fnInfo of codeInfo.globalScopeInfo.functionScopes.values()) {
            if (fnInfo.functionScopeInfo != null && checkFunctionScope(fnInfo.functionScopeInfo) === 'field') {
                return 'field'
            }
        }
        const classScope = codeInfo.globalScopeInfo.classScope
        if (classScope != null) {
            for (const methodInfo of classScope.functionScopes.values()) {
                if (methodInfo.functionScopeInfo != null && checkFunctionScope(methodInfo.functionScopeInfo) === 'field') {
                    return 'field'
                }
            }
        }
        return null
    }
    if (checkGlobalScope() === 'field') {
        return { bindingKind: 'field', name: slice.length > 0 ? slice : 'field' }
    }
    return {
        bindingKind: 'variable',
        name: slice.length > 0 ? slice : 'variable'
    }
}

export function buildBindingNavigationEntity (
    uri: string,
    range: Range,
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex,
    flattened: readonly FlattenedPhysicalNode[]
): Omit<BindingNavigationEntity, 'id'> {
    const canonicalUri = toCanonicalFileUri(uri)
    const { bindingKind, name } = inferBindingKindAndName(sourceIndex, range, codeInfo)
    const enclosing = findEnclosingPhysicalCallableOrClass(flattened, range)
    const containerName = enclosing != null ? enclosing.namePath : parseMatlabPathContext(canonicalUri).fileStem
    const namePath = containerName.length > 0 ? `${containerName}/${name}` : name
    return {
        entityKind: 'binding',
        uri: canonicalUri,
        name,
        namePath,
        containerName,
        symbolKind: bindingKind === 'field' ? SymbolKind.Field : SymbolKind.Variable,
        range,
        selectionRange: range
    }
}

function isScriptSentinelRange (range: Range): boolean {
    return range.start.line === 0 &&
        range.start.character === 0 &&
        range.end.line === 0 &&
        range.end.character === 0
}

export function materializeEntityForResolvedLocation (
    location: Location,
    entry: Readonly<FileIndexEntry>,
    branchRank: number
): MaterializedNavigationEntitySpec | null {
    const source = buildCommittedSource(entry, canonicalFileKey(location.uri))
    if (source == null || entry.codeInfo == null || entry.normalizedSourceText == null) {
        return null
    }
    const canonicalUri = source.uri
    const sourceIndex = new SourceIndex(entry.normalizedSourceText)

    // Script sentinel (0,0)-(0,0) -> explicit file entity with full verified analysis range
    if (isScriptSentinelRange(location.range)) {
        const classScope = entry.codeInfo.globalScopeInfo.classScope
        const pathCtx = parseMatlabPathContext(canonicalUri)
        const primaryFn = entry.codeInfo.globalScopeInfo.functionScopes.get(pathCtx.fileStem)
        if (classScope == null && primaryFn == null) {
            return {
                source,
                entity: buildFileNavigationEntity(canonicalUri, entry.normalizedSourceText),
                branchRank
            }
        }
    }

    const flattened = flattenPhysicalSymbolTree(entry.codeInfo, sourceIndex)

    // 1. Match catalog symbol by exact selectionRange (ignoring explicit sections so declarations never bind to a section)
    const exactMatch = flattened.find(
        f => f.leaf.symbol.kind !== SymbolKind.Module && areRangesEqual(f.leaf.symbol.selectionRange, location.range)
    )
    if (exactMatch != null) {
        return {
            source,
            entity: buildEntityFromFlattenedNode(canonicalUri, exactMatch),
            branchRank,
            linkedMethodKey: exactMatch.linkedMethodKey,
            isPrototypeOfLinkedMethod: exactMatch.declarationRole === 'prototype'
        }
    }

    // 2. Match catalog symbol by full range (in case a resolver returned the declaration's full range)
    const fullRangeMatch = flattened.find(
        f => f.leaf.symbol.kind !== SymbolKind.Module && areRangesEqual(f.leaf.symbol.range, location.range)
    )
    if (fullRangeMatch != null) {
        return {
            source,
            entity: buildEntityFromFlattenedNode(canonicalUri, fullRangeMatch),
            branchRank,
            linkedMethodKey: fullRangeMatch.linkedMethodKey,
            isPrototypeOfLinkedMethod: fullRangeMatch.declarationRole === 'prototype'
        }
    }

    // 3. Otherwise this is a local-variable or struct-field write binding with exact identifier/component range
    return {
        source,
        entity: buildBindingNavigationEntity(canonicalUri, location.range, entry.codeInfo, sourceIndex, flattened),
        branchRank
    }
}

export interface MaterializeExactSymbolOptions {
    readonly expectedKinds?: ReadonlySet<SymbolKind>
    readonly allowSection?: boolean
}

/**
 * Matches a concrete physical symbol declaration in `entry` by physical file, exact range,
 * and optional expected `SymbolKind`s without ever falling back to a synthetic variable/field
 * binding. Requires a unique match (returns `null` if unmatched or ambiguous).
 */
export function materializeExactSymbolEntityForLocation (
    location: Location,
    entry: Readonly<FileIndexEntry> | undefined,
    options: MaterializeExactSymbolOptions = {}
): Omit<SymbolNavigationEntity, 'id'> | Omit<SectionNavigationEntity, 'id'> | null {
    if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
        return null
    }
    const canonicalUri = toCanonicalFileUri(entry.codeInfo.uri)
    if (canonicalFileKey(canonicalUri) !== canonicalFileKey(location.uri)) {
        return null
    }

    const allowSection = options.allowSection === true
    const expectedKinds = options.expectedKinds
    const sourceIndex = new SourceIndex(entry.normalizedSourceText)
    const flattened = flattenPhysicalSymbolTree(entry.codeInfo, sourceIndex).filter(f => {
        if (!allowSection && f.leaf.symbol.kind === SymbolKind.Module) {
            return false
        }
        if (expectedKinds != null && !expectedKinds.has(f.leaf.symbol.kind)) {
            return false
        }
        return true
    })

    const selectionMatches = flattened.filter(f => areRangesEqual(f.leaf.symbol.selectionRange, location.range))
    if (selectionMatches.length === 1) {
        return buildEntityFromFlattenedNode(canonicalUri, selectionMatches[0])
    }
    if (selectionMatches.length > 1) {
        return null
    }

    const fullRangeMatches = flattened.filter(f => areRangesEqual(f.leaf.symbol.range, location.range))
    if (fullRangeMatches.length === 1) {
        return buildEntityFromFlattenedNode(canonicalUri, fullRangeMatches[0])
    }
    return null
}

/**
 * Orders resolved declaration entities according to v6 contract section 3.4:
 * 1. Prefer concrete implementation over linked prototype for the same method.
 * 2. Preserve resolution-branch priority (`branchRank`).
 * 3. Canonical URI and range ordering among equally ranked sites.
 */
export function orderDeclarationEntitySpecs (
    specs: readonly MaterializedNavigationEntitySpec[]
): MaterializedNavigationEntitySpec[] {
    // Identify linked method keys that have both an implementation and a prototype present
    const methodKeysWithImpl = new Set<string>()
    for (const spec of specs) {
        if (spec.linkedMethodKey != null && spec.isPrototypeOfLinkedMethod !== true) {
            methodKeysWithImpl.add(spec.linkedMethodKey)
        }
    }

    // Deduplicate identical physical sites without merging distinct write sites
    const seenKeys = new Set<string>()
    const deduped: MaterializedNavigationEntitySpec[] = []
    for (const spec of specs) {
        const e = spec.entity
        const key = `${e.entityKind}|${canonicalFileKey(e.uri)}|${e.range.start.line}:${e.range.start.character}-${e.range.end.line}:${e.range.end.character}|${e.selectionRange.start.line}:${e.selectionRange.start.character}-${e.selectionRange.end.line}:${e.selectionRange.end.character}|${e.namePath}`
        if (!seenKeys.has(key)) {
            seenKeys.add(key)
            deduped.push(spec)
        }
    }

    return [...deduped].sort((a, b) => {
        // Rule 1: Concrete implementation beats its linked prototype for the same method
        if (a.linkedMethodKey != null && a.linkedMethodKey === b.linkedMethodKey) {
            const aProto = a.isPrototypeOfLinkedMethod === true ? 1 : 0
            const bProto = b.isPrototypeOfLinkedMethod === true ? 1 : 0
            if (aProto !== bProto) {
                return aProto - bProto
            }
        }
        // Also demote a prototype whose concrete implementation is present in the same result set
        const aDemoted = a.linkedMethodKey != null && a.isPrototypeOfLinkedMethod === true && methodKeysWithImpl.has(a.linkedMethodKey) ? 1 : 0
        const bDemoted = b.linkedMethodKey != null && b.isPrototypeOfLinkedMethod === true && methodKeysWithImpl.has(b.linkedMethodKey) ? 1 : 0
        if (aDemoted !== bDemoted) {
            return aDemoted - bDemoted
        }

        // Rule 2: Preserve existing resolution-branch priority
        if (a.branchRank !== b.branchRank) {
            return a.branchRank - b.branchRank
        }

        // Rule 3: Canonical URI and source-range order among equally ranked sites
        const uriCmp = compareStrings(a.entity.uri, b.entity.uri)
        if (uriCmp !== 0) {
            return uriCmp
        }
        const selCmp = compareRanges(a.entity.selectionRange, b.entity.selectionRange)
        if (selCmp !== 0) {
            return selCmp
        }
        return compareRanges(a.entity.range, b.entity.range)
    })
}

export class NavigationEntityTableBuilder {
    private readonly entities: NavigationEntity[] = []
    private readonly idByKey = new Map<string, string>()
    private readonly sourcesByKey = new Map<string, NavigationSourceRecord>()
    private readonly retainedSources = new Set<NavigationSourceRecord>()
    private readonly missingSourceUris = new Set<string>()
    private nextId = 0

    /** Validate all locations before ordering or merging declarations. Emit only the selected sources. */
    addDeclarations (
        locations: readonly Location[],
        trackedView: TrackedFileInfoView,
        options: { branchRanks?: readonly number[], primaryOnly?: boolean } = {}
    ): string[] | null {
        const specs: MaterializedNavigationEntitySpec[] = []
        for (const [index, location] of locations.entries()) {
            const uri = toCanonicalFileUri(location.uri)
            const entry = trackedView.getEntry(uri)
            const spec = entry != null
                ? materializeEntityForResolvedLocation(location, entry, options.branchRanks?.[index] ?? 0)
                : null
            const source = this.pinSource(uri, spec?.source ?? null)
            if (spec != null && source != null) {
                specs.push({ ...spec, source })
            }
        }
        if (this.missingSourceUris.size > 0) {
            return null
        }

        const ordered = orderDeclarationEntitySpecs(specs)
        const selected = options.primaryOnly === true ? ordered.slice(0, 1) : ordered
        return selected.map(spec => this.storeEntity(spec.entity, spec.source))
    }

    addEntity (
        entityWithoutId: NavigationEntityWithoutId,
        entry: Readonly<FileIndexEntry> | undefined
    ): string | null {
        const uri = entityWithoutId.uri
        const source = this.pinSource(uri, buildCommittedSource(entry, canonicalFileKey(uri)))
        return source == null ? null : this.storeEntity(entityWithoutId, source)
    }

    private storeEntity (entityWithoutId: NavigationEntityWithoutId, source: NavigationSourceRecord): string {
        this.retainedSources.add(source)
        const key = `${entityWithoutId.entityKind}|${canonicalFileKey(entityWithoutId.uri)}|${entityWithoutId.range.start.line}:${entityWithoutId.range.start.character}-${entityWithoutId.range.end.line}:${entityWithoutId.range.end.character}|${entityWithoutId.selectionRange.start.line}:${entityWithoutId.selectionRange.start.character}-${entityWithoutId.selectionRange.end.line}:${entityWithoutId.selectionRange.end.character}|${entityWithoutId.namePath}|${entityWithoutId.symbolKind}`
        const existingId = this.idByKey.get(key)
        if (existingId != null) {
            return existingId
        }

        const id = `e${this.nextId++}`
        const fullEntity = {
            id,
            ...entityWithoutId,
            uri: source.uri
        } as NavigationEntity
        this.entities.push(fullEntity)
        this.idByKey.set(key, id)
        return id
    }

    addSourceForUri (entry: Readonly<FileIndexEntry> | undefined, uri: string): NavigationSourceRecord | null {
        const source = this.pinSource(uri, buildCommittedSource(entry, canonicalFileKey(uri)))
        if (source != null) {
            this.retainedSources.add(source)
        }
        return source
    }

    /** Keep one URI and one committed revision for every file in the response. */
    private pinSource (uri: string, record: NavigationSourceRecord | null): NavigationSourceRecord | null {
        const key = canonicalFileKey(uri)
        const previous = this.sourcesByKey.get(key)
        if (record == null || (previous != null && !sameSourceRevision(previous, record))) {
            this.missingSourceUris.add(toCanonicalFileUri(uri))
            return null
        }
        if (previous != null) {
            return previous
        }
        this.sourcesByKey.set(key, record)
        return record
    }

    getMissingSourceUris (): readonly string[] {
        return Array.from(this.missingSourceUris).sort(compareStrings)
    }

    buildEntities (): NavigationEntity[] {
        return [...this.entities]
    }

    buildSources (): NavigationSourceRecord[] {
        return Array.from(this.retainedSources).sort((a, b) => compareStrings(a.uri, b.uri))
    }
}

export function buildDefinitionV6FromLegacyOutcome (
    outcome: DefinitionWithStatusResult,
    trackedView: TrackedFileInfoView,
    isUriInWorkspace: (uri: string) => boolean
): { result: DefinitionV6Result } | { missingSourceUris: readonly string[] } {
    if (outcome.status === 'external') {
        if (outcome.externalTarget == null) {
            const reason = (outcome.reason != null && outcome.reason.trim().length > 0)
                ? outcome.reason
                : 'External declaration lacked verified target identity.'
            return {
                result: {
                    status: 'unsupported',
                    reason,
                    entities: [],
                    sources: []
                }
            }
        }
        const externalTarget = outcome.externalTarget
        const reason = (outcome.reason != null && outcome.reason.trim().length > 0)
            ? outcome.reason
            : `Symbol "${externalTarget.qualifiedName}" is declared outside the workspace.`
        return {
            result: {
                status: 'external',
                externalTarget,
                reason,
                entities: [],
                sources: []
            }
        }
    }

    if (outcome.status === 'unsupported') {
        const reason = (outcome.reason != null && outcome.reason.trim().length > 0)
            ? outcome.reason
            : 'Declaration lookup is not supported for this target.'
        return {
            result: {
                status: 'unsupported',
                reason,
                entities: [],
                sources: []
            }
        }
    }

    if (outcome.status === 'not_found') {
        const reason = (outcome.reason != null && outcome.reason.trim().length > 0) ? outcome.reason : undefined
        return {
            result: {
                status: 'not_found',
                ...(reason != null ? { reason } : {}),
                entities: [],
                sources: []
            }
        }
    }

    if (outcome.status === 'ambiguous') {
        const table = new NavigationEntityTableBuilder()
        const candidates: DefinitionCandidateV6[] = []
        const rawCandidates: readonly DefinitionCandidateInfo[] = outcome.candidates ?? []
        for (const cand of rawCandidates) {
            if (cand.kind === 'local') {
                const label = cand.label.trim().length > 0 ? cand.label : cand.uri
                if (!isUriInWorkspace(cand.uri)) {
                    throw new ResponseError(
                        ErrorCodes.InternalError,
                        `Local ambiguity candidate "${label}" points outside the workspace (${cand.uri}).`
                    )
                }
                const ids = table.addDeclarations([Location.create(cand.uri, cand.range)], trackedView)
                if (ids == null) {
                    return { missingSourceUris: table.getMissingSourceUris() }
                }
                const entityId = ids[0]
                candidates.push({
                    kind: 'local',
                    label,
                    entityId
                })
            } else if (cand.kind === 'external') {
                const label = cand.label.trim().length > 0 ? cand.label : cand.externalTarget.qualifiedName
                candidates.push({
                    kind: 'external',
                    label,
                    externalTarget: cand.externalTarget
                })
            } else {
                const label = cand.label.trim()
                if (label.length > 0) {
                    candidates.push({
                        kind: 'label',
                        label
                    })
                }
            }
        }
        const reason = (outcome.reason != null && outcome.reason.trim().length > 0)
            ? outcome.reason
            : 'Multiple conflicting declarations match this target.'
        if (candidates.length === 0) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                `Ambiguous definition outcome lacked candidate declarations: ${reason}`
            )
        }
        return {
            result: {
                status: 'ambiguous',
                reason,
                candidates,
                entities: table.buildEntities(),
                sources: table.buildSources()
            }
        }
    }

    // status === 'resolved'
    const table = new NavigationEntityTableBuilder()
    const declarationIds = table.addDeclarations(outcome.locations, trackedView, { branchRanks: outcome.locationBranchRanks })
    if (declarationIds == null) {
        return { missingSourceUris: table.getMissingSourceUris() }
    }

    if (declarationIds.length === 0) {
        return {
            result: {
                status: 'not_found',
                entities: [],
                sources: []
            }
        }
    }

    return {
        result: {
            status: 'resolved',
            declarationIds,
            entities: table.buildEntities(),
            sources: table.buildSources()
        }
    }
}
