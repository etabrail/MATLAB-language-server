// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    SymbolKind
} from 'vscode-languageserver'
import {
    ClosedSymbolSourceRecord,
    OpenSymbolSourceRecord,
    SymbolSourceRecord
} from '../../indexing/CommittedSource'
import type { StructShapeSiteMode } from '../../indexing/FieldPathEngine'
import type { SymbolMatchMode, SymbolQueryParams, SymbolQueryScope, SymbolSelector } from '../../indexing/MatlabSymbolCatalog'
import { SymbolPathSegment } from '../../indexing/MatlabSymbolTree'
import {
    ReferenceMatchSource,
    ReferenceSymbolScope,
    UnresolvedCandidateInfo
} from '../../indexing/CrossFileReferenceEngine'
import {
    HierarchyCycleInfo,
    UnresolvedSuperclassInfo
} from '../../indexing/ClassHierarchyIndex'
import { ExternalTarget } from './ExternalTarget'
import { toCanonicalFileUri } from '../../utils/CanonicalUriUtils'

export type NavigationSourceRecord = SymbolSourceRecord
export type OpenNavigationSourceRecord = OpenSymbolSourceRecord
export type ClosedNavigationSourceRecord = ClosedSymbolSourceRecord

export type NamedNavigationMatchMode = 'exact' | 'suffix'

export type NamedNavigationSelector = Exclude<SymbolSelector, { kind: 'all' }> & {
    readonly matchMode: NamedNavigationMatchMode
}

export interface BoundPositionTarget {
    readonly kind: 'position'
    readonly source: NavigationSourceRecord
    readonly position: Position
}

export interface BoundNameTarget {
    readonly kind: 'name'
    readonly source: NavigationSourceRecord
    readonly selector: NamedNavigationSelector
}

export type BoundSymbolTarget = BoundPositionTarget | BoundNameTarget

export type PlanMutationParams =
    | { readonly operation: 'rename', readonly target: BoundSymbolTarget, readonly newName: string }
    | { readonly operation: 'safeDelete', readonly target: BoundSymbolTarget }

export interface BoundScriptTarget {
    readonly kind: 'script'
    readonly source: NavigationSourceRecord
}

export type OutgoingTarget = BoundNameTarget | BoundScriptTarget

export interface OutgoingParams {
    readonly target: OutgoingTarget
}

export type OutgoingCallsCompletenessStatus = 'complete' | 'partial' | 'unsupported'

export type OutgoingCallEdgeKind =
    | 'direct_call'
    | 'constructor'
    | 'superclass_call'
    | 'function_handle'
    | 'arguments_validator'
    | 'dynamic_literal_call'

export type OutgoingCallTargetKind =
    | 'function'
    | 'local_function'
    | 'nested_function'
    | 'private_function'
    | 'method'
    | 'static_method'
    | 'constructor'
    | 'class'
    | 'script'
    | 'builtin'
    | 'unknown'

export type OutgoingCallerKind =
    | 'function'
    | 'local_function'
    | 'nested_function'
    | 'method'
    | 'static_method'
    | 'constructor'
    | 'script'

export type OutgoingCallUnresolvedKind =
    | 'untyped_receiver'
    | 'indirect_handle_call'
    | 'dynamic_dispatch'
    | 'eval_taint'
    | 'ambiguous'
    | 'release_ambiguous'
    | 'unsupported'
    | 'not_found'
    | 'unverified_target'

export type CallTarget =
    | {
        readonly kind: 'entity'
        readonly entityId: string
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalTarget
    }

export interface CallEdge {
    readonly target: CallTarget
    readonly targetKind: OutgoingCallTargetKind
    readonly edgeKind: OutgoingCallEdgeKind
    readonly isVirtualDispatch: boolean
}

export interface ResolvedCallSite {
    readonly range: Range
    readonly expression: string
    readonly kind: 'resolved'
    readonly edges: readonly CallEdge[]
}

export interface UnresolvedCallSite {
    readonly range: Range
    readonly expression: string
    readonly kind: 'unresolved'
    readonly issue: OutgoingCallUnresolvedKind
    readonly reason: string
    readonly candidates: readonly DefinitionCandidateV6[]
}

export type CallSite = ResolvedCallSite | UnresolvedCallSite

export interface AnalyzedCalls {
    readonly callerId: string
    readonly callerKind: OutgoingCallerKind
    readonly prototypeId?: string
    readonly sites: readonly CallSite[]
    readonly entities: readonly NavigationEntity[]
    readonly sources: readonly NavigationSourceRecord[]
}

export type OutgoingResult =
    | (AnalyzedCalls & { readonly status: 'complete' })
    | (AnalyzedCalls & { readonly status: 'partial', readonly reason: string })
    | {
        readonly status: 'unsupported'
        readonly reason: string
        readonly sites: readonly []
        readonly entities: readonly []
        readonly sources: readonly []
    }

export interface FieldPathUsagesParams {
    readonly target: BoundPositionTarget
}

export interface StructShapeParams extends FieldPathUsagesParams {
    readonly maxDepth: number
    readonly siteMode: StructShapeSiteMode
}

export interface DefinitionV6Params {
    readonly target: BoundPositionTarget
}

export interface ReferencesParams {
    readonly target: BoundSymbolTarget
    readonly includeDeclaration: boolean
    readonly includeImports: boolean
}

export interface ImplementationsV7Params {
    readonly target: BoundSymbolTarget
}

export type NavigationDeclarationRole = 'definition' | 'prototype' | 'implementation'

interface NavigationEntityBase {
    readonly id: string
    readonly uri: string
    readonly name: string
    readonly namePath: string
    readonly containerName: string
    readonly symbolKind: SymbolKind
    readonly range: Range
    readonly selectionRange: Range
}

export interface SymbolNavigationEntity extends NavigationEntityBase {
    readonly entityKind: 'symbol'
    readonly qualifiedName?: string
    readonly overloadIndex?: number
    readonly declarationRole?: NavigationDeclarationRole
}

export interface BindingNavigationEntity extends NavigationEntityBase {
    readonly entityKind: 'binding'
}

export interface FileNavigationEntity extends NavigationEntityBase {
    readonly entityKind: 'file'
    readonly qualifiedName?: string
}

export interface SectionNavigationEntity extends NavigationEntityBase {
    readonly entityKind: 'section'
    readonly overloadIndex?: number
}

export type NavigationEntity =
    | SymbolNavigationEntity
    | BindingNavigationEntity
    | FileNavigationEntity
    | SectionNavigationEntity

export type DefinitionCandidateV6 =
    | {
        readonly kind: 'local'
        readonly label: string
        readonly entityId: string
    }
    | {
        readonly kind: 'external'
        readonly label: string
        readonly externalTarget: ExternalTarget
    }
    | {
        readonly kind: 'label'
        readonly label: string
    }

export type DefinitionV6Result =
    | {
        readonly status: 'resolved'
        readonly declarationIds: readonly string[]
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
    }
    | {
        readonly status: 'external'
        readonly externalTarget: ExternalTarget
        readonly reason: string
        readonly entities: readonly []
        readonly sources: readonly []
    }
    | {
        readonly status: 'ambiguous'
        readonly reason: string
        readonly candidates: readonly DefinitionCandidateV6[]
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
    }
    | {
        readonly status: 'unsupported'
        readonly reason: string
        readonly entities: readonly []
        readonly sources: readonly []
    }
    | {
        readonly status: 'not_found'
        readonly reason?: string
        readonly entities: readonly []
        readonly sources: readonly []
    }

export type ReferenceOwner =
    | {
        readonly kind: 'entity'
        readonly entityId: string
    }
    | {
        readonly kind: 'unresolved'
        readonly reason: string
    }

export interface ReferenceSite {
    readonly range: Range
    readonly source: ReferenceMatchSource
    readonly isDeclaration: boolean
    readonly owner: ReferenceOwner
}

export interface ReferenceFile {
    readonly revision: NavigationSourceRecord
    readonly sites: readonly ReferenceSite[]
}

export type WorkspaceCoverageCause = 'failed_files' | 'skipped_files' | 'release_unavailable' | 'workspace_discovery'

export type ReferenceCoverageCause = WorkspaceCoverageCause | 'unresolved_candidates' | 'unresolved_owners'

export type ImplementationCoverageCause = WorkspaceCoverageCause | 'unresolved_superclasses' | 'inheritance_cycles' | 'unverified_implementation'

export type ReferencesResult =
    | {
        readonly status: 'complete'
        readonly targetEntityId: string
        readonly symbolScope: ReferenceSymbolScope
        readonly entities: readonly NavigationEntity[]
        readonly files: readonly ReferenceFile[]
        readonly failedFiles: readonly []
        readonly skippedFiles: readonly []
        readonly unresolvedCandidates: readonly []
    }
    | {
        readonly status: 'partial'
        readonly targetEntityId: string
        readonly symbolScope: ReferenceSymbolScope
        readonly coverageCauses: readonly ReferenceCoverageCause[]
        readonly entities: readonly NavigationEntity[]
        readonly files: readonly ReferenceFile[]
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedCandidates: readonly UnresolvedCandidateInfo[]
    }
    | {
        readonly status: 'unsupported'
        readonly reason: string
        readonly entities: readonly []
        readonly files: readonly []
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedCandidates: readonly UnresolvedCandidateInfo[]
    }
    | {
        readonly status: 'unsupported'
        readonly targetEntityId: string
        readonly symbolScope?: ReferenceSymbolScope
        readonly reason: string
        readonly entities: readonly NavigationEntity[]
        readonly files: readonly [{ readonly revision: NavigationSourceRecord, readonly sites: readonly [] }]
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedCandidates: readonly UnresolvedCandidateInfo[]
    }

export type ImplementationTargetV7 =
    | {
        readonly kind: 'entity'
        readonly entityId: string
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalTarget
    }

export type ImplementationsV7Result =
    | {
        readonly status: 'complete'
        readonly target: ImplementationTargetV7
        readonly implementationIds: readonly string[]
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
        readonly failedFiles: readonly []
        readonly skippedFiles: readonly []
        readonly unresolvedSuperclasses: readonly []
        readonly cycles: readonly []
    }
    | {
        readonly status: 'partial'
        readonly target: ImplementationTargetV7
        readonly coverageCauses: readonly ImplementationCoverageCause[]
        readonly implementationIds: readonly string[]
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[]
        readonly cycles: readonly HierarchyCycleInfo[]
    }
    | {
        readonly status: 'partial'
        readonly coverageCauses: readonly ImplementationCoverageCause[]
        readonly implementationIds: readonly []
        readonly entities: readonly []
        readonly sources: readonly []
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[]
        readonly cycles: readonly HierarchyCycleInfo[]
    }
    | {
        readonly status: 'unsupported'
        readonly reason: string
        readonly implementationIds: readonly []
        readonly entities: readonly []
        readonly sources: readonly []
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[]
        readonly cycles: readonly HierarchyCycleInfo[]
    }
    | {
        readonly status: 'unsupported'
        readonly target: ImplementationTargetV7
        readonly reason: string
        readonly implementationIds: readonly []
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedSuperclasses: readonly UnresolvedSuperclassInfo[]
        readonly cycles: readonly HierarchyCycleInfo[]
    }

export type TargetSelectionErrorReason = 'target_not_found' | 'target_ambiguous' | 'target_incomplete'

export interface TargetSelectionCandidateSummary {
    readonly label: string
    readonly uri: string
}

export interface TargetSelectionFailedFile {
    readonly uri: string
    readonly reason: string
}

export interface TargetSelectionErrorData {
    readonly reason: TargetSelectionErrorReason
    readonly message: string
    readonly candidates?: readonly TargetSelectionCandidateSummary[]
    readonly failedFiles?: readonly TargetSelectionFailedFile[]
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const LSP_INT32_MIN = -2147483648
const LSP_INT32_MAX = 2147483647

function isPlainObject (value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidParams (method: string, detail: string): never {
    throw new ResponseError(ErrorCodes.InvalidParams, `Invalid ${method} params: ${detail}`)
}

function assertExactKeys (
    obj: Record<string, unknown>,
    expected: readonly string[],
    method: string,
    context: string
): void {
    const actualKeys = Object.keys(obj)
    if (actualKeys.length !== expected.length) {
        invalidParams(
            method,
            `${context} keys [${actualKeys.sort().join(', ')}] do not match exact protocol keys [${[...expected].sort().join(', ')}].`
        )
    }
    for (const key of expected) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) {
            invalidParams(method, `${context} is missing required key "${key}".`)
        }
    }
}

function assertAllowedKeys (
    obj: Record<string, unknown>,
    required: readonly string[],
    optional: readonly string[],
    method: string,
    context: string
): void {
    const allowed = new Set([...required, ...optional])
    for (const key of required) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) {
            invalidParams(method, `${context} is missing required key "${key}".`)
        }
    }
    for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) {
            invalidParams(method, `${context} contains unknown key "${key}".`)
        }
        if (obj[key] === null || obj[key] === undefined) {
            invalidParams(method, `${context}.${key} must not be null or undefined.`)
        }
    }
}

function parseNonEmptyCanonicalFileUri (value: unknown, method: string, context: string): string {
    if (typeof value !== 'string' || !/^file:\/\/[^/?#]*\/(?!\/)[^?#]+$/i.test(value)) {
        invalidParams(method, `${context} must be an absolute file URI without a query or fragment.`)
    }
    // A decoded separator can change the authority or split a path component.
    if (/%2f/i.test(value)) {
        invalidParams(method, `${context} must not contain encoded path separators.`)
    }
    let decoded: string
    try {
        decoded = decodeURIComponent(value)
    } catch {
        invalidParams(method, 'Malformed URI encoding.')
    }
    if (decoded.includes('\\') || Array.from(decoded).some(c => c < ' ' || c === '\x7f') || decoded.split('/').includes('..')) {
        invalidParams(method, 'Invalid file URI path.')
    }
    try {
        return toCanonicalFileUri(value)
    } catch {
        invalidParams(method, `${context} is not a valid file URI.`)
    }
}

function parseNonNegativeInt (value: unknown, method: string, context: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        invalidParams(method, `${context} must be a non-negative integer.`)
    }
    return value
}

function parseLspInt32 (value: unknown, method: string, context: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < LSP_INT32_MIN || value > LSP_INT32_MAX) {
        invalidParams(method, `${context} must be a signed 32-bit integer.`)
    }
    return value
}

function parseSha256Hex (value: unknown, method: string, context: string): string {
    if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
        invalidParams(method, `${context} must be a 64-character lowercase hexadecimal SHA-256 digest.`)
    }
    return value
}

export function parseNavigationSourceRecord (raw: unknown, method: string, context: string): NavigationSourceRecord {
    if (!isPlainObject(raw)) {
        invalidParams(method, `${context} must be an object.`)
    }
    const lifecycleState = raw.lifecycleState
    if (lifecycleState === 'open') {
        assertExactKeys(raw, ['uri', 'lifecycleState', 'openVersion', 'textUtf8Sha256'], method, context)
        const uri = parseNonEmptyCanonicalFileUri(raw.uri, method, `${context}.uri`)
        const openVersion = parseLspInt32(raw.openVersion, method, `${context}.openVersion`)
        const textUtf8Sha256 = parseSha256Hex(raw.textUtf8Sha256, method, `${context}.textUtf8Sha256`)
        return {
            uri,
            lifecycleState: 'open',
            openVersion,
            textUtf8Sha256
        }
    }
    if (lifecycleState === 'closed') {
        assertExactKeys(raw, ['uri', 'lifecycleState', 'rawByteSha256'], method, context)
        const uri = parseNonEmptyCanonicalFileUri(raw.uri, method, `${context}.uri`)
        const rawByteSha256 = parseSha256Hex(raw.rawByteSha256, method, `${context}.rawByteSha256`)
        return {
            uri,
            lifecycleState: 'closed',
            rawByteSha256
        }
    }
    invalidParams(method, `${context}.lifecycleState must be "open" or "closed".`)
}

function parsePosition (raw: unknown, method: string, context: string): Position {
    if (!isPlainObject(raw)) {
        invalidParams(method, `${context} must be an object.`)
    }
    assertExactKeys(raw, ['line', 'character'], method, context)
    const line = parseNonNegativeInt(raw.line, method, `${context}.line`)
    const character = parseNonNegativeInt(raw.character, method, `${context}.character`)
    return Position.create(line, character)
}

function parseBoundPositionTarget (raw: Record<string, unknown>, method: string, context: string): BoundPositionTarget {
    assertExactKeys(raw, ['kind', 'source', 'position'], method, context)
    if (raw.kind !== 'position') {
        invalidParams(method, `${context}.kind must be "position".`)
    }
    const source = parseNavigationSourceRecord(raw.source, method, `${context}.source`)
    const position = parsePosition(raw.position, method, `${context}.position`)
    return {
        kind: 'position',
        source,
        position
    }
}

function parseSymbolPathSegment (raw: unknown, method: string, context: string): SymbolPathSegment {
    if (!isPlainObject(raw)) {
        invalidParams(method, `${context} must be an object.`)
    }
    assertAllowedKeys(raw, ['name'], ['overloadIndex'], method, context)
    if (typeof raw.name !== 'string' || raw.name.length === 0) {
        invalidParams(method, `${context}.name must be a non-empty string.`)
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'overloadIndex')) {
        const overloadIndex = parseNonNegativeInt(raw.overloadIndex, method, `${context}.overloadIndex`)
        return { name: raw.name, overloadIndex }
    }
    return { name: raw.name }
}

function parseMatchMode (raw: unknown, method: string, context: string): SymbolMatchMode {
    if (raw !== 'exact' && raw !== 'suffix' && raw !== 'substring' && raw !== 'anchoredSubstring') {
        invalidParams(method, `${context}.matchMode must be "exact", "suffix", "substring" or "anchoredSubstring".`)
    }
    return raw
}

function parseSymbolSelector (raw: unknown, method: string, context: string): SymbolSelector {
    if (!isPlainObject(raw)) {
        invalidParams(method, `${context} must be an object.`)
    }
    if (raw.kind === 'all') {
        assertAllowedKeys(raw, ['kind'], ['topLevelOnly'], method, context)
        if (raw.topLevelOnly === undefined) return { kind: 'all' }
        if (typeof raw.topLevelOnly !== 'boolean') {
            invalidParams(method, `${context}.topLevelOnly must be a boolean.`)
        }
        return { kind: 'all', topLevelOnly: raw.topLevelOnly }
    }
    if (raw.kind === 'namePath') {
        assertExactKeys(raw, ['kind', 'segments', 'matchMode'], method, context)
        if (!Array.isArray(raw.segments) || raw.segments.length === 0) {
            invalidParams(method, `${context}.segments must be a non-empty array.`)
        }
        const segments = raw.segments.map((seg, i) => parseSymbolPathSegment(seg, method, `${context}.segments[${i}]`))
        const matchMode = parseMatchMode(raw.matchMode, method, context)
        return {
            kind: 'namePath',
            segments,
            matchMode
        }
    }
    if (raw.kind === 'qualifiedName') {
        assertAllowedKeys(raw, ['kind', 'qualifiedPath', 'matchMode'], ['overloadIndex', 'localSegments'], method, context)
        if (typeof raw.qualifiedPath !== 'string' || raw.qualifiedPath.length === 0) {
            invalidParams(method, `${context}.qualifiedPath must be a non-empty string.`)
        }
        const matchMode = parseMatchMode(raw.matchMode, method, context)
        let overloadIndex: number | undefined
        if (Object.prototype.hasOwnProperty.call(raw, 'overloadIndex')) {
            overloadIndex = parseNonNegativeInt(raw.overloadIndex, method, `${context}.overloadIndex`)
        }
        let localSegments: SymbolPathSegment[] | undefined
        if (Object.prototype.hasOwnProperty.call(raw, 'localSegments')) {
            if (!Array.isArray(raw.localSegments) || raw.localSegments.length === 0) {
                invalidParams(method, `${context}.localSegments must be a non-empty array when provided.`)
            }
            localSegments = raw.localSegments.map((seg, i) => parseSymbolPathSegment(seg, method, `${context}.localSegments[${i}]`))
        }
        return {
            kind: 'qualifiedName',
            qualifiedPath: raw.qualifiedPath,
            matchMode,
            ...(overloadIndex != null ? { overloadIndex } : {}),
            ...(localSegments != null ? { localSegments } : {})
        }
    }
    invalidParams(method, `${context}.kind must be "all", "namePath" or "qualifiedName".`)
}

function parseQueryScope (raw: unknown, method: string): SymbolQueryScope {
    if (!isPlainObject(raw)) invalidParams(method, 'scope must be an object.')
    if (raw.kind === 'workspace') {
        assertExactKeys(raw, ['kind'], method, 'scope')
        return { kind: 'workspace' }
    }
    if (raw.kind === 'file' || raw.kind === 'directory') {
        assertExactKeys(raw, ['kind', 'uri'], method, 'scope')
        return { kind: raw.kind, uri: parseNonEmptyCanonicalFileUri(raw.uri, method, 'scope.uri') }
    }
    invalidParams(method, 'scope.kind must be "workspace", "directory" or "file".')
}

const VALID_SYMBOL_KINDS = new Set<number>(
    (Object.values(SymbolKind) as unknown[]).filter((v): v is number => typeof v === 'number')
)

function parseKindArray (raw: unknown, method: string, field: string): SymbolKind[] {
    if (!Array.isArray(raw) || raw.some(item => !VALID_SYMBOL_KINDS.has(item))) {
        invalidParams(method, `${field} must be an array of SymbolKind integers.`)
    }
    return [...raw]
}

export function parseSymbolQueryParams (raw: unknown): SymbolQueryParams {
    const method = 'matlab/querySymbols'
    if (!isPlainObject(raw)) invalidParams(method, 'params must be an object.')
    assertAllowedKeys(raw, ['scope', 'selector', 'view', 'depth'], ['includeKinds', 'excludeKinds'], method, 'params')
    if (raw.view !== 'physical' && raw.view !== 'logical') {
        invalidParams(method, 'view must be "physical" or "logical".')
    }
    return {
        scope: parseQueryScope(raw.scope, method),
        selector: parseSymbolSelector(raw.selector, method, 'selector'),
        view: raw.view,
        depth: parseNonNegativeInt(raw.depth, method, 'depth'),
        ...(raw.includeKinds !== undefined ? { includeKinds: parseKindArray(raw.includeKinds, method, 'includeKinds') } : {}),
        ...(raw.excludeKinds !== undefined ? { excludeKinds: parseKindArray(raw.excludeKinds, method, 'excludeKinds') } : {})
    }
}

function parseBoundNameTarget (raw: Record<string, unknown>, method: string): BoundNameTarget {
    assertExactKeys(raw, ['kind', 'source', 'selector'], method, 'params.target')
    const source = parseNavigationSourceRecord(raw.source, method, 'params.target.source')
    const selector = parseSymbolSelector(raw.selector, method, 'params.target.selector')
    if (selector.kind === 'all' || (selector.matchMode !== 'exact' && selector.matchMode !== 'suffix')) {
        invalidParams(method, 'A named target requires a namePath or qualifiedName selector with exact or suffix matching.')
    }
    return { kind: 'name', source, selector: { ...selector, matchMode: selector.matchMode } }
}

function parseSymbolTarget (raw: unknown, method: string): BoundSymbolTarget {
    if (!isPlainObject(raw)) {
        invalidParams(method, 'params.target must be an object.')
    }
    if (raw.kind === 'name') {
        return parseBoundNameTarget(raw, method)
    }
    return parseBoundPositionTarget(raw, method, 'params.target')
}

function parsePositionRequest (raw: unknown, method: string, keys: string[]): BoundPositionTarget {
    if (!isPlainObject(raw) || !isPlainObject(raw.target)) {
        invalidParams(method, 'params.target must be an object.')
    }
    assertExactKeys(raw, keys, method, 'params')
    return parseBoundPositionTarget(raw.target, method, 'params.target')
}

export function parseDefinitionV6Params (raw: unknown): DefinitionV6Params {
    return { target: parsePositionRequest(raw, 'matlab/definitionWithStatus', ['target']) }
}

export function parseFieldPathUsagesParams (raw: unknown): FieldPathUsagesParams {
    return { target: parsePositionRequest(raw, 'matlab/fieldPathUsagesWithStatus', ['target']) }
}

export function parseStructShapeParams (raw: unknown): StructShapeParams {
    const method = 'matlab/structShapeWithStatus'
    const target = parsePositionRequest(raw, method, ['target', 'maxDepth', 'siteMode'])
    if (!isPlainObject(raw) || typeof raw.maxDepth !== 'number' || !Number.isInteger(raw.maxDepth) || raw.maxDepth < 1 || raw.maxDepth > 8) {
        invalidParams(method, 'maxDepth must be an integer from 1 through 8.')
    }
    if (raw.siteMode !== 'sampled' && raw.siteMode !== 'counts') {
        invalidParams(method, 'siteMode must be "sampled" or "counts".')
    }
    return { target, maxDepth: raw.maxDepth, siteMode: raw.siteMode }
}

export function parseReferencesParams (raw: unknown): ReferencesParams {
    const method = 'matlab/referencesWithStatus'
    if (!isPlainObject(raw)) {
        invalidParams(method, 'expected parameter object with required keys "target", "includeDeclaration", and "includeImports".')
    }
    assertExactKeys(raw, ['target', 'includeDeclaration', 'includeImports'], method, 'params')
    if (typeof raw.includeDeclaration !== 'boolean') {
        invalidParams(method, 'params.includeDeclaration must be a boolean.')
    }
    if (typeof raw.includeImports !== 'boolean') {
        invalidParams(method, 'params.includeImports must be a boolean.')
    }
    return {
        target: parseSymbolTarget(raw.target, method),
        includeDeclaration: raw.includeDeclaration,
        includeImports: raw.includeImports
    }
}

export function parseImplementationsV7Params (raw: unknown): ImplementationsV7Params {
    const method = 'matlab/resolveImplementations'
    if (!isPlainObject(raw)) {
        invalidParams(method, 'expected parameter object with required key "target".')
    }
    assertExactKeys(raw, ['target'], method, 'params')
    return { target: parseSymbolTarget(raw.target, method) }
}

function parseBoundScriptTarget (raw: Record<string, unknown>, method: string, context: string): BoundScriptTarget {
    assertExactKeys(raw, ['kind', 'source'], method, context)
    if (raw.kind !== 'script') {
        invalidParams(method, `${context}.kind must be "script".`)
    }
    const source = parseNavigationSourceRecord(raw.source, method, `${context}.source`)
    return {
        kind: 'script',
        source
    }
}

export function parseOutgoingParams (raw: unknown): OutgoingParams {
    const method = 'matlab/resolveOutgoingCalls'
    if (!isPlainObject(raw)) {
        invalidParams(method, 'expected parameter object with required key "target".')
    }
    assertExactKeys(raw, ['target'], method, 'params')
    if (!isPlainObject(raw.target)) {
        invalidParams(method, 'params.target must be an object.')
    }
    const kind = raw.target.kind
    let target: OutgoingTarget
    if (kind === 'name') {
        target = parseBoundNameTarget(raw.target, method)
    } else if (kind === 'script') {
        target = parseBoundScriptTarget(raw.target, method, 'params.target')
    } else {
        invalidParams(method, 'params.target.kind must be "name" or "script".')
    }
    return { target }
}

export function parsePlanMutationParams (raw: unknown): PlanMutationParams {
    const method = 'matlab/planMutation'
    if (!isPlainObject(raw) || (raw.operation !== 'rename' && raw.operation !== 'safeDelete')) {
        invalidParams(method, 'Expected operation "rename" or "safeDelete".')
    }
    const keys = raw.operation === 'rename' ? ['operation', 'target', 'newName'] : ['operation', 'target']
    assertExactKeys(raw, keys, method, 'params')
    const target = parseSymbolTarget(raw.target, method)

    if (raw.operation === 'safeDelete') {
        return { operation: raw.operation, target }
    }
    if (typeof raw.newName !== 'string' || raw.newName.trim().length === 0) {
        invalidParams(method, 'newName must be a non-empty string.')
    }
    return { operation: raw.operation, target, newName: raw.newName }
}

export function createTargetSelectionError (
    reason: TargetSelectionErrorReason,
    message: string,
    options: {
        readonly candidates?: readonly TargetSelectionCandidateSummary[]
        readonly failedFiles?: readonly TargetSelectionFailedFile[]
    } = {}
): ResponseError<TargetSelectionErrorData> {
    const data: TargetSelectionErrorData = {
        reason,
        message,
        ...(reason === 'target_ambiguous' && options.candidates != null ? { candidates: options.candidates } : {}),
        ...(reason === 'target_incomplete' && options.failedFiles != null ? { failedFiles: options.failedFiles } : {})
    }
    return new ResponseError(LSPErrorCodes.RequestFailed, message, data)
}
