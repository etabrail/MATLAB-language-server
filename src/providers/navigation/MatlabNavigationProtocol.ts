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
} from '../../indexing/MatlabSymbolCatalog'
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

export type NamedNavigationSelector =
    | {
        readonly kind: 'namePath'
        readonly segments: readonly SymbolPathSegment[]
        readonly matchMode: NamedNavigationMatchMode
    }
    | {
        readonly kind: 'qualifiedName'
        readonly qualifiedPath: string
        readonly matchMode: NamedNavigationMatchMode
        readonly overloadIndex?: number
        readonly localSegments?: readonly SymbolPathSegment[]
    }

export interface BoundPositionTarget {
    readonly kind: 'position'
    readonly source: NavigationSourceRecord
    readonly position: Position
}

export type MutationTarget = BoundPositionTarget | {
    readonly kind: 'name'
    readonly source: NavigationSourceRecord
    readonly selector: NamedNavigationSelector
}

export type PlanMutationParams =
    | { readonly operation: 'rename', readonly target: MutationTarget, readonly newName: string }
    | { readonly operation: 'safeDelete', readonly target: MutationTarget }

export interface NamedReferenceTarget {
    readonly kind: 'name'
    readonly uri: string
    readonly selector: NamedNavigationSelector
}

export interface BoundScriptTarget {
    readonly kind: 'script'
    readonly source: NavigationSourceRecord
}

export type OutgoingTarget = NamedReferenceTarget | BoundScriptTarget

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

export type NavigationReferenceTarget = BoundPositionTarget | NamedReferenceTarget
export type NavigationTarget = NavigationReferenceTarget

export interface DefinitionV6Params {
    readonly target: BoundPositionTarget
}

export interface ReferencesV6Params {
    readonly target: NavigationReferenceTarget
    readonly includeDeclaration: boolean
    readonly includeImports: boolean
}

export interface ImplementationsV7Params {
    readonly target: NavigationTarget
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

export type ReferenceOccurrenceOwnerV6 =
    | {
        readonly kind: 'entity'
        readonly entityId: string
    }
    | {
        readonly kind: 'unresolved'
        readonly reason: string
    }

export interface ReferenceOccurrenceV6 {
    readonly uri: string
    readonly range: Range
    readonly source: ReferenceMatchSource
    readonly isDeclaration: boolean
    readonly owner: ReferenceOccurrenceOwnerV6
}

export type ReferencesV6Result =
    | {
        readonly status: 'complete'
        readonly targetEntityId: string
        readonly symbolScope: ReferenceSymbolScope
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
        readonly occurrences: readonly ReferenceOccurrenceV6[]
        readonly failedFiles: readonly []
        readonly skippedFiles: readonly []
        readonly unresolvedCandidates: readonly []
    }
    | {
        readonly status: 'partial'
        readonly targetEntityId: string
        readonly symbolScope: ReferenceSymbolScope
        readonly reason: string
        readonly entities: readonly NavigationEntity[]
        readonly sources: readonly NavigationSourceRecord[]
        readonly occurrences: readonly ReferenceOccurrenceV6[]
        readonly failedFiles: readonly string[]
        readonly skippedFiles: readonly string[]
        readonly unresolvedCandidates: readonly UnresolvedCandidateInfo[]
    }
    | {
        readonly status: 'unsupported'
        readonly reason: string
        readonly entities: readonly []
        readonly sources: readonly []
        readonly occurrences: readonly []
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
        readonly sources: readonly NavigationSourceRecord[]
        readonly occurrences: readonly []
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
        readonly reason: string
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
    if (typeof value !== 'string' || value.trim().length === 0) {
        invalidParams(method, `${context} must be a non-empty file URI string.`)
    }
    if (!value.toLowerCase().startsWith('file://')) {
        invalidParams(method, `${context} must be a local file:// URI; got "${value}".`)
    }
    return toCanonicalFileUri(value)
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

function parseNamedMatchMode (raw: unknown, method: string, context: string): NamedNavigationMatchMode {
    if (raw !== 'exact' && raw !== 'suffix') {
        invalidParams(method, `${context} must be "exact" or "suffix".`)
    }
    return raw
}

function parseNamedNavigationSelector (raw: unknown, method: string, context: string): NamedNavigationSelector {
    if (!isPlainObject(raw)) {
        invalidParams(method, `${context} must be an object.`)
    }
    if (raw.kind === 'namePath') {
        assertExactKeys(raw, ['kind', 'segments', 'matchMode'], method, context)
        if (!Array.isArray(raw.segments) || raw.segments.length === 0) {
            invalidParams(method, `${context}.segments must be a non-empty array.`)
        }
        const segments = raw.segments.map((seg, i) => parseSymbolPathSegment(seg, method, `${context}.segments[${i}]`))
        const matchMode = parseNamedMatchMode(raw.matchMode, method, `${context}.matchMode`)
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
        const matchMode = parseNamedMatchMode(raw.matchMode, method, `${context}.matchMode`)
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
    invalidParams(method, `${context}.kind must be "namePath" or "qualifiedName".`)
}

function parseNamedReferenceTarget (raw: Record<string, unknown>, method: string, context: string): NamedReferenceTarget {
    assertExactKeys(raw, ['kind', 'uri', 'selector'], method, context)
    if (raw.kind !== 'name') {
        invalidParams(method, `${context}.kind must be "name".`)
    }
    const uri = parseNonEmptyCanonicalFileUri(raw.uri, method, `${context}.uri`)
    const selector = parseNamedNavigationSelector(raw.selector, method, `${context}.selector`)
    return {
        kind: 'name',
        uri,
        selector
    }
}

export function parseDefinitionV6Params (raw: unknown): DefinitionV6Params {
    const method = 'matlab/definitionWithStatus'
    if (!isPlainObject(raw)) {
        invalidParams(method, 'expected parameter object with required key "target".')
    }
    assertExactKeys(raw, ['target'], method, 'params')
    if (!isPlainObject(raw.target)) {
        invalidParams(method, 'params.target must be an object.')
    }
    return {
        target: parseBoundPositionTarget(raw.target, method, 'params.target')
    }
}

export function parseReferencesV6Params (raw: unknown): ReferencesV6Params {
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
    if (!isPlainObject(raw.target)) {
        invalidParams(method, 'params.target must be an object.')
    }
    const kind = raw.target.kind
    let target: NavigationReferenceTarget
    if (kind === 'position') {
        target = parseBoundPositionTarget(raw.target, method, 'params.target')
    } else if (kind === 'name') {
        target = parseNamedReferenceTarget(raw.target, method, 'params.target')
    } else {
        invalidParams(method, 'params.target.kind must be "position" or "name".')
    }
    return {
        target,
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
    if (!isPlainObject(raw.target)) {
        invalidParams(method, 'params.target must be an object.')
    }
    const kind = raw.target.kind
    let target: NavigationTarget
    if (kind === 'position') {
        target = parseBoundPositionTarget(raw.target, method, 'params.target')
    } else if (kind === 'name') {
        target = parseNamedReferenceTarget(raw.target, method, 'params.target')
    } else {
        invalidParams(method, 'params.target.kind must be "position" or "name".')
    }
    return { target }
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
        target = parseNamedReferenceTarget(raw.target, method, 'params.target')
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
    if (!isPlainObject(raw.target)) {
        invalidParams(method, 'target must be an object.')
    }

    const uri = isPlainObject(raw.target.source) ? raw.target.source.uri : undefined
    if (typeof uri !== 'string' || !/^file:\/\/[^/]*\/[^?#]+$/i.test(uri)) {
        invalidParams(method, 'Expected an absolute file URI without a query or fragment.')
    }
    // Validate the path before canonicalization removes traversal components.
    let decoded: string
    try {
        decoded = decodeURIComponent(uri)
    } catch {
        invalidParams(method, 'Malformed URI encoding.')
    }
    if (decoded.includes('\\') || decoded.includes('\0') || decoded.split('/').includes('..')) {
        invalidParams(method, 'Invalid file URI path.')
    }

    let target: MutationTarget
    if (raw.target.kind === 'name') {
        assertExactKeys(raw.target, ['kind', 'source', 'selector'], method, 'target')
        target = {
            kind: 'name',
            source: parseNavigationSourceRecord(raw.target.source, method, 'target.source'),
            selector: parseNamedNavigationSelector(raw.target.selector, method, 'target.selector')
        }
    } else {
        target = parseBoundPositionTarget(raw.target, method, 'target')
    }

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
