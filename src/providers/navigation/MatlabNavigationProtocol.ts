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
import type { ReferenceCandidateDiagnostic, ReferenceSymbolScope } from '../../indexing/ReferenceSearchTypes'
import type { ReferenceRole } from '../../indexing/ReferenceOccurrences'
import type { ImplementationDiagnostics, ImplementationLimitation } from '../../indexing/ImplementationEngine'
import type { MatlabTestSelectionKind } from '../../indexing/MatlabTestSemantics'
import { ExternalTarget } from './ExternalTarget'
import { canonicalFileKey, toCanonicalFileUri } from '../../utils/CanonicalUriUtils'

export { UNRESOLVED_SUPERCLASS_CAUSES, UnresolvedSuperclassCause } from '../../indexing/ClassHierarchyIndex'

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
    | 'unsupported'
    | 'not_found'
    | 'unverified_target'

export const AMBIGUITY_CODES = [
    'import_scope',
    'wildcard_import',
    'inherited_member',
    'inherited_property_type'
] as const

export type AmbiguityCode = typeof AMBIGUITY_CODES[number]

export function normalizeAmbiguityCodes (codes: readonly AmbiguityCode[]): AmbiguityCode[] {
    const distinct = new Set(codes)
    if (distinct.size === 0) {
        throw new Error('Ambiguous result requires at least one cause.')
    }
    return [...distinct].sort()
}

export type OutgoingCallee =
    | {
        readonly kind: 'entity'
        readonly entityId: string
        readonly targetKind: OutgoingCallTargetKind
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalTarget
    }

export type ProvenCallEdge = OutgoingCallee & {
    readonly edgeKind: OutgoingCallEdgeKind
    readonly isVirtualDispatch: boolean
}

export interface CallEdge {
    readonly calleeId: number
    readonly edgeKind: OutgoingCallEdgeKind
    readonly isVirtualDispatch: boolean
}

export interface ResolvedCallSite {
    readonly range: Range
    readonly expression: string
    readonly edges: readonly CallEdge[]
}

export interface UnresolvedCallSite {
    readonly range: Range
    readonly expression: string
    readonly issueId: number
}

export type CallSite = ResolvedCallSite | UnresolvedCallSite

export type OutgoingIssue =
    | {
        readonly issue: 'ambiguous'
        readonly ambiguityCodes: readonly AmbiguityCode[]
        readonly candidates: readonly DefinitionCandidateV6[]
    }
    | {
        readonly issue: Exclude<OutgoingCallUnresolvedKind, 'ambiguous'>
        readonly reason: string
        readonly candidates: readonly DefinitionCandidateV6[]
    }

export type ObservedCallSite =
    | {
        readonly range: Range
        readonly expression: string
        readonly kind: 'resolved'
        readonly edges: readonly ProvenCallEdge[]
    }
    | ({
        readonly range: Range
        readonly expression: string
        readonly kind: 'unresolved'
        readonly provenEdges?: readonly ProvenCallEdge[]
    } & OutgoingIssue)

export interface AnalyzedCalls {
    readonly outcome: 'analyzed'
    readonly callerId: string
    readonly callerKind: OutgoingCallerKind
    readonly prototypeId?: string
    readonly callees: readonly OutgoingCallee[]
    readonly issues: readonly OutgoingIssue[]
    readonly sites: readonly CallSite[]
    readonly files: readonly NavigationFile[]
}

export type OutgoingResult =
    | AnalyzedCalls
    | { readonly outcome: 'unsupported', readonly reason: string }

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

export interface ImplementationsParams {
    readonly target: BoundSymbolTarget
}

export type TestImpactSeed =
    | {
        readonly kind: 'file'
        readonly sourceId: number
    }
    | {
        readonly kind: 'name'
        readonly sourceId: number
        readonly selector: NamedNavigationSelector
    }

export interface TestImpactParams {
    readonly sources: readonly NavigationSourceRecord[]
    readonly seeds: readonly TestImpactSeed[]
    readonly maxDepth: number
    readonly maxNodes: number
}

export type TestImpactUnsupportedCode = 'matlab_unavailable' | 'indexing_disabled'

export type TestImpactLimitation =
    | 'workspace_discovery'
    | 'release_unavailable'
    | 'unverified_implementation'
    | 'indexing_failed'
    | 'indexing_timeout'

export type TestImpactGapStage =
    | 'seed'
    | 'classification'
    | 'references'
    | 'implementations'
    | 'budget'

export type TestImpactGapCode =
    | 'unresolved_seed'
    | 'no_symbols_in_file'
    | 'seed_failed'
    | 'seed_skipped_size_limit'
    | 'unsupported_script'
    | 'unknown_class_attribute'
    | 'unknown_member_attribute'
    | 'unresolved_superclass'
    | 'hierarchy_cycle'
    | 'unknown_hierarchy_legality'
    | 'unresolved_function_test_dispatch'
    | 'unsupported_symbol'
    | 'unresolved_candidate'
    | 'unresolved_owner'
    | 'unsupported_implementation'
    | 'unverified_implementation'
    | 'max_depth_reached'
    | 'max_nodes_reached'

export interface TestImpactGapBase {
    readonly stage: TestImpactGapStage
    readonly code: TestImpactGapCode
}

export type TestImpactGap = TestImpactGapBase & (
    | { readonly seedIndex?: never, readonly entityId?: never, readonly uri?: never }
    | { readonly seedIndex: number, readonly entityId?: never, readonly uri?: never }
    | { readonly seedIndex?: never, readonly entityId: string, readonly uri?: never }
    | { readonly seedIndex?: never, readonly entityId?: never, readonly uri: string }
)

export interface TestImpactSeedResult {
    readonly seedIndex: number
    readonly rootIds: readonly string[]
}

export type TestImpactSelection = {
    readonly suiteId: string
    readonly runnable: boolean
    readonly chainIds: readonly string[]
} & (
    | { readonly kind: 'unittest_method', readonly procedure: string }
    | { readonly kind: Exclude<MatlabTestSelectionKind, 'unittest_method'>, readonly procedure?: never }
)

export type TestImpactResult =
    | {
        readonly outcome: 'unsupported'
        readonly code: TestImpactUnsupportedCode
    }
    | {
        readonly outcome: 'analyzed'
        readonly files: readonly NavigationFile[]
        readonly seedResults: readonly TestImpactSeedResult[]
        readonly selections: readonly TestImpactSelection[]
        readonly visitedSymbolCount: number
        readonly analyzedNonTestCount: number
        readonly gaps: readonly TestImpactGap[]
        readonly limitations: readonly TestImpactLimitation[]
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
    }

export type NavigationDeclarationRole = 'definition' | 'prototype' | 'implementation'

interface NavigationEntityFields {
    readonly name: string
    readonly namePath: string
    readonly containerName: string
    readonly symbolKind: SymbolKind
    readonly range: Range
    readonly selectionRange: Range
}

interface SymbolNavigationEntityFields extends NavigationEntityFields {
    readonly entityKind: 'symbol'
    readonly qualifiedName?: string
    readonly overloadIndex?: number
    readonly declarationRole?: NavigationDeclarationRole
}

interface BindingNavigationEntityFields extends NavigationEntityFields {
    readonly entityKind: 'binding'
}

interface FileNavigationEntityFields extends NavigationEntityFields {
    readonly entityKind: 'file'
    readonly qualifiedName?: string
}

interface SectionNavigationEntityFields extends NavigationEntityFields {
    readonly entityKind: 'section'
    readonly overloadIndex?: number
}

export interface SymbolNavigationEntitySpec extends SymbolNavigationEntityFields {
    readonly uri: string
}

export interface BindingNavigationEntitySpec extends BindingNavigationEntityFields {
    readonly uri: string
}

export interface FileNavigationEntitySpec extends FileNavigationEntityFields {
    readonly uri: string
}

export interface SectionNavigationEntitySpec extends SectionNavigationEntityFields {
    readonly uri: string
}

export type NavigationEntitySpec =
    | SymbolNavigationEntitySpec
    | BindingNavigationEntitySpec
    | FileNavigationEntitySpec
    | SectionNavigationEntitySpec

export interface SymbolNavigationEntity extends SymbolNavigationEntityFields {
    readonly id: string
}

export interface BindingNavigationEntity extends BindingNavigationEntityFields {
    readonly id: string
}

export interface FileNavigationEntity extends FileNavigationEntityFields {
    readonly id: string
}

export interface SectionNavigationEntity extends SectionNavigationEntityFields {
    readonly id: string
}

export type NavigationEntity =
    | SymbolNavigationEntity
    | BindingNavigationEntity
    | FileNavigationEntity
    | SectionNavigationEntity

export interface NavigationFile {
    readonly revision: NavigationSourceRecord
    readonly entities: readonly NavigationEntity[]
}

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
        readonly files: readonly NavigationFile[]
    }
    | {
        readonly status: 'external'
        readonly externalTarget: ExternalTarget
        readonly reason: string
        readonly files: readonly []
    }
    | {
        readonly status: 'ambiguous'
        readonly ambiguityCodes: readonly AmbiguityCode[]
        readonly candidates: readonly DefinitionCandidateV6[]
        readonly files: readonly NavigationFile[]
    }
    | {
        readonly status: 'unsupported'
        readonly reason: string
        readonly files: readonly []
    }
    | {
        readonly status: 'not_found'
        readonly reason?: string
        readonly files: readonly []
    }

export const REFERENCE_OWNER_ISSUES = [
    'source_unavailable',
    'parse_error',
    'out_of_bounds',
    'ambiguous_callable',
    'ambiguous_section',
    'ambiguous_class',
    'boundary_straddle'
] as const

export type ReferenceOwnerIssue = typeof REFERENCE_OWNER_ISSUES[number]

interface ReferenceSiteBase {
    readonly span: Range
    readonly role: ReferenceRole
}

export type ReferenceSite = ReferenceSiteBase & (
    | { readonly ownerId: string }
    | { readonly ownerIssue: ReferenceOwnerIssue }
)

export interface ReferenceFile extends NavigationFile {
    readonly sites: readonly ReferenceSite[]
}

// Limitations describe gaps that cannot be inferred from the returned diagnostics or sites.
export type WorkspaceLimitation = 'release_unavailable' | 'workspace_discovery'

interface WorkspaceDiagnostics {
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

interface ReferenceDiagnostics extends WorkspaceDiagnostics {
    readonly unresolvedCandidates: readonly ReferenceCandidateDiagnostic[]
}

export function encodeReferenceCandidates (
    candidates: readonly ReferenceCandidateDiagnostic[]
): ReferenceCandidateDiagnostic[] {
    return candidates.map(({ uri, range, expression, causeCode }) => ({ uri, range, expression, causeCode }))
}

export type ReferencesResult<FileGroup extends NavigationFile = ReferenceFile> = ReferenceDiagnostics & (
    | {
        readonly outcome: 'analyzed'
        readonly limitations: readonly WorkspaceLimitation[]
        readonly targetEntityId: string
        readonly symbolScope: ReferenceSymbolScope
        readonly files: readonly FileGroup[]
    }
    | {
        readonly outcome: 'unsupported'
        readonly reason: string
        readonly files: readonly []
    }
    | {
        readonly outcome: 'unsupported'
        readonly reason: string
        readonly targetEntityId: string
        readonly symbolScope?: ReferenceSymbolScope
        readonly files: readonly FileGroup[]
    }
)

export type ImplementationTarget =
    | {
        readonly kind: 'entity'
        readonly entityId: string
    }
    | {
        readonly kind: 'external'
        readonly externalTarget: ExternalTarget
    }

export type ImplementationsResult = ImplementationDiagnostics & (
    | {
        readonly outcome: 'analyzed'
        readonly limitations: readonly ImplementationLimitation[]
        readonly target: ImplementationTarget
        readonly implementationIds: readonly string[]
        readonly files: readonly NavigationFile[]
    }
    | {
        readonly outcome: 'analyzed'
        readonly limitations: readonly ImplementationLimitation[]
        readonly implementationIds: readonly []
        readonly files: readonly []
    }
    | {
        readonly outcome: 'unsupported'
        readonly reason: string
        readonly implementationIds: readonly []
        readonly files: readonly []
    }
    | {
        readonly outcome: 'unsupported'
        readonly reason: string
        readonly target: ImplementationTarget
        readonly implementationIds: readonly []
        readonly files: readonly NavigationFile[]
    }
)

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

export function parseNonEmptyCanonicalFileUri (value: unknown, method: string, context: string): string {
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

export function parseImplementationsParams (raw: unknown): ImplementationsParams {
    const method = 'matlab/resolveImplementations'
    if (!isPlainObject(raw)) {
        invalidParams(method, 'expected parameter object with required key "target".')
    }
    assertExactKeys(raw, ['target'], method, 'params')
    return { target: parseSymbolTarget(raw.target, method) }
}

export function parseTestImpactParams (raw: unknown): TestImpactParams {
    const method = 'matlab/resolveTestImpact'
    if (!isPlainObject(raw)) {
        invalidParams(method, 'expected parameter object with required keys "sources", "seeds", "maxDepth", and "maxNodes".')
    }
    assertExactKeys(raw, ['sources', 'seeds', 'maxDepth', 'maxNodes'], method, 'params')

    if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
        invalidParams(method, 'params.sources must be a non-empty array.')
    }
    const sources: NavigationSourceRecord[] = []
    const seenSourceKeys = new Set<string>()
    for (let i = 0; i < raw.sources.length; i++) {
        const record = parseNavigationSourceRecord(raw.sources[i], method, `params.sources[${i}]`)
        const key = canonicalFileKey(record.uri)
        if (seenSourceKeys.has(key)) {
            invalidParams(method, `params.sources[${i}] duplicates canonical file "${record.uri}".`)
        }
        seenSourceKeys.add(key)
        sources.push(record)
    }

    if (!Array.isArray(raw.seeds) || raw.seeds.length === 0) {
        invalidParams(method, 'params.seeds must be a non-empty array.')
    }
    const referencedSourceIds = new Set<number>()
    const seeds: TestImpactSeed[] = []
    for (let i = 0; i < raw.seeds.length; i++) {
        const rawSeed = raw.seeds[i]
        const ctx = `params.seeds[${i}]`
        if (!isPlainObject(rawSeed)) {
            invalidParams(method, `${ctx} must be an object.`)
        }
        if (rawSeed.kind === 'file') {
            assertExactKeys(rawSeed, ['kind', 'sourceId'], method, ctx)
            const sourceId = parseNonNegativeInt(rawSeed.sourceId, method, `${ctx}.sourceId`)
            if (sourceId >= sources.length) {
                invalidParams(method, `${ctx}.sourceId ${sourceId} is out of range (sources length ${sources.length}).`)
            }
            referencedSourceIds.add(sourceId)
            seeds.push({ kind: 'file', sourceId })
        } else if (rawSeed.kind === 'name') {
            assertExactKeys(rawSeed, ['kind', 'sourceId', 'selector'], method, ctx)
            const sourceId = parseNonNegativeInt(rawSeed.sourceId, method, `${ctx}.sourceId`)
            if (sourceId >= sources.length) {
                invalidParams(method, `${ctx}.sourceId ${sourceId} is out of range (sources length ${sources.length}).`)
            }
            const selector = parseSymbolSelector(rawSeed.selector, method, `${ctx}.selector`)
            if (selector.kind === 'all' || (selector.matchMode !== 'exact' && selector.matchMode !== 'suffix')) {
                invalidParams(method, `${ctx}.selector requires a namePath or qualifiedName selector with exact or suffix matching.`)
            }
            referencedSourceIds.add(sourceId)
            seeds.push({
                kind: 'name',
                sourceId,
                selector: { ...selector, matchMode: selector.matchMode }
            })
        } else {
            invalidParams(method, `${ctx}.kind must be "file" or "name".`)
        }
    }

    for (let i = 0; i < sources.length; i++) {
        if (!referencedSourceIds.has(i)) {
            invalidParams(method, `params.sources[${i}] is not referenced by any seed.`)
        }
    }

    if (typeof raw.maxDepth !== 'number' || !Number.isInteger(raw.maxDepth) || raw.maxDepth < 0 || raw.maxDepth > 12) {
        invalidParams(method, 'params.maxDepth must be an integer from 0 through 12.')
    }
    if (typeof raw.maxNodes !== 'number' || !Number.isInteger(raw.maxNodes) || raw.maxNodes < 1 || raw.maxNodes > 1024) {
        invalidParams(method, 'params.maxNodes must be an integer from 1 through 1024.')
    }

    return {
        sources,
        seeds,
        maxDepth: raw.maxDepth,
        maxNodes: raw.maxNodes
    }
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
