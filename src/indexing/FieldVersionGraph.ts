// Copyright 2026 The MathWorks, Inc.

import { Range } from 'vscode-languageserver'
import { SymbolSourceRecord } from './CommittedSource'
import {
    FieldPathUnresolvedCandidate,
    FieldPathUnresolvedKind,
    UsageDimension
} from './FieldCandidates'
import { FieldCoverageResult, ShapeDimension } from './FieldCoverage'
import { CellEntries } from './FieldCellKeys'
import { FieldOccurrence, FieldPathOccurrence } from './FieldOccurrences'
import FileInfoIndex from './FileInfoIndex'
import { ExternalClassMetadataProvider } from './ClassHierarchyIndex'
import PathResolver from '../providers/navigation/PathResolver'
import { BoundScopeFieldIR, FieldExpr } from './FieldPathExtractor'
import { FieldStaticValue } from './FieldControlFlow'
import { CooperativeCancellation, GraphNodeBudgetExceededError } from './FieldCancellation'

// ============================================================================
// Public Response & Engine Types
// ============================================================================

export interface UnsupportedFieldAnalysis {
    readonly outcome: 'unsupported'
    readonly reason: string
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface SelectedField {
    readonly uri: string
    readonly range: Range
    readonly rootVariable: string
    readonly segments: readonly string[]
    readonly enclosingScope: string
    readonly origins: readonly string[]
}

export interface FieldAnalysis<D> extends FieldCoverageResult<D> {
    readonly outcome: 'analyzed'
    readonly query: SelectedField
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly unresolvedCandidates: readonly FieldPathUnresolvedCandidate[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface FieldPathUsageAnalysis extends FieldAnalysis<UsageDimension> {
    readonly producers: readonly FieldPathOccurrence[]
    readonly readers: readonly FieldPathOccurrence[]
    readonly existenceChecks: readonly FieldPathOccurrence[]
}

export type StructFieldPresence = 'always' | 'conditional' | 'never'
export type StructFieldConsumption = 'required' | 'optional' | 'never'

export interface ShapeCounts {
    uri: string
    producers: number
    readers: number
    existenceChecks: number
}

export type FieldSourceCounts = Readonly<ShapeCounts>

export type StructShapeSiteMode = 'sampled' | 'counts'

export interface StructShapeSites<TSite> {
    readonly producers: readonly TSite[]
    readonly readers: readonly TSite[]
    readonly existenceChecks: readonly TSite[]
}

export type StructShapeFieldNode<TSites, TCounts> = TSites & {
    readonly produced: StructFieldPresence
    readonly consumed: StructFieldConsumption
    readonly hasExistenceCheck: boolean
    readonly status: 'complete' | 'partial'
    readonly truncatedByDepth?: boolean
    readonly omittedBySource?: readonly TCounts[]
    readonly children: Readonly<Record<string, StructShapeFieldNode<TSites, TCounts>>>
}

export type AnalyzedShapeNode = StructShapeFieldNode<StructShapeSites<FieldOccurrence>, FieldSourceCounts>

export interface StructShapeAnalysis extends FieldAnalysis<ShapeDimension> {
    readonly maxDepth: number
    readonly siteMode: StructShapeSiteMode
    readonly truncatedByDepth: boolean
    readonly fields: Readonly<Record<string, AnalyzedShapeNode>>
}

export interface FieldPathEngineDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly pathResolver: PathResolver
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly pathEpoch: number
    readonly isUriInWorkspace: (uri: string) => boolean
    readonly inheritNestedImports: boolean
}

// ============================================================================
// Internal Directed Value-Version Graph
// ============================================================================

// Suspend the parent while computing a child. A chain of copies, writes
// and returns can be much deeper than the resulting field tree.
export type Traversal<T, Result = T> = Generator<Traversal<T>, Result, T>

export function runTraversal<T> (step: Traversal<T>): T {
    const parents: Array<Traversal<T>> = []
    let next = step.next()
    while (true) {
        if (next.done !== true) {
            parents.push(step)
            step = next.value
            next = step.next()
        } else {
            const parent = parents.pop()
            if (parent == null) return next.value
            step = parent
            next = step.next(next.value)
        }
    }
}

export async function runTraversalAsync<T> (
    step: Traversal<T>,
    cancel?: CooperativeCancellation
): Promise<T> {
    const parents: Array<Traversal<T>> = []
    let next = step.next()
    while (true) {
        if (cancel != null) {
            await cancel.checkpoint()
        }
        if (next.done !== true) {
            parents.push(step)
            step = next.value
            next = step.next()
        } else {
            const parent = parents.pop()
            if (parent == null) return next.value
            step = parent
            next = step.next(next.value)
        }
    }
}

export interface CallBindingFrame {
    readonly frameId: number
    readonly calleeScopeKey: string
    readonly callerArgs: readonly VersionSet[]
    readonly omittedArgIndices?: ReadonlySet<number>
    readonly callSiteUri: string
    readonly callSiteRange: Range
    readonly isConditional: boolean
    readonly isUnspecializedLocalHelper: boolean
    readonly retIdsByOutput: Map<number, VersionId>
    readonly symOutsByOutput: Map<number, VersionSet>
}

export interface SubstFrame {
    readonly frameId: number
    readonly binding: CallBindingFrame
    readonly parent: SubstFrame | null
    readonly depth: number
    readonly chainKey: string
}

export function pushSubstFrame (parent: SubstFrame | null, binding: CallBindingFrame): SubstFrame {
    return {
        frameId: binding.frameId,
        binding,
        parent,
        depth: (parent?.depth ?? 0) + 1,
        chainKey: parent == null ? String(binding.frameId) : `${parent.chainKey}>${binding.frameId}`
    }
}

export interface LazyCallArgEdge {
    readonly frame: CallBindingFrame
    readonly paramId: VersionId
    readonly isConditional: boolean
    readonly specializedOnly: boolean
}

export interface LazyMergeMeta {
    readonly mergeId: VersionId
    readonly dstVs: VersionSet
    readonly srcVs: VersionSet
    readonly mode: 'fill_missing' | 'overwrite'
    readonly dstVar: string
    readonly srcRootName: string
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly enclosingScope: string
    readonly enclosingScopeKey: string
    readonly conditional: boolean
    readonly viaHelper?: string
}

export type VersionId = string
export type VersionSet = ReadonlySet<VersionId>
type BindInputs = (versions: VersionSet) => Traversal<VersionSet, { readonly set: VersionSet, readonly changed: boolean }>

/** Cells retain row-major source order. Linear MATLAB indexing is column-major. */
export interface CellLayout {
    readonly rows: number
    readonly columns: number
    readonly slots: readonly VersionSet[]
    readonly entries?: CellEntries
}

export function readCellSlots (layout: CellLayout, indices: readonly FieldExpr[], counters: ReadonlySet<string>): VersionSet | null {
    if (indices.length !== 1 && indices.length !== 2) return null
    const dimensions = indices.length === 1 ? [layout.slots.length] : [layout.rows, layout.columns]
    const selectors: Array<number | null> = []
    for (const [n, index] of indices.entries()) {
        if (index.kind === 'var' && counters.has(index.name)) {
            selectors.push(null)
        } else if (index.kind === 'literal' && index.numericValue != null &&
            Number.isInteger(index.numericValue) && index.numericValue > 0 && index.numericValue <= dimensions[n]) {
            selectors.push(index.numericValue - 1)
        } else return null
    }
    const elements = new Set<VersionId>()
    let hasEmptySlot = false
    for (const [idx, slot] of layout.slots.entries()) {
        const r = Math.floor(idx / layout.columns)
        const c = idx % layout.columns
        const coords = selectors.length === 1 ? [r + c * layout.rows] : [r, c]
        if (selectors.every((v, i) => v == null || v === coords[i])) {
            if (slot.size === 0) {
                hasEmptySlot = true
            } else {
                for (const id of slot) elements.add(id)
            }
        }
    }
    if (hasEmptySlot && elements.size > 0) {
        return null
    }
    return elements
}

export type PathScope =
    | { readonly kind: 'exact', readonly path: readonly string[] }
    | { readonly kind: 'subtree', readonly path: readonly string[] }
    | { readonly kind: 'all' }

type UnknownOriginClass =
    | 'independent_external_api'
    | 'dependent_external_api'
    | 'unbound_param'
    | 'aggregate_element'
    | 'opaque_expr'

export type ValueVersionNode =
    | {
        readonly kind: 'struct_literal'
        readonly id: VersionId
        readonly uri: string
        readonly range: Range
        readonly shape: 'scalar' | 'non_scalar' | 'unknown_cell'
        readonly checkAtCall?: readonly string[]
        readonly scalarCheckBases?: ReadonlyArray<{ readonly versions: VersionSet, readonly prefix: readonly string[] }>
        readonly closedKeys?: boolean
        readonly fields: ReadonlyMap<string, VersionSet>
        readonly literals?: ReadonlyMap<string, FieldStaticValue>
        readonly fieldWrites: ReadonlyMap<string, FieldPathOccurrence>
        readonly label: string
    }
    | {
        readonly kind: 'param'
        readonly id: VersionId
        readonly scopeKey: string
        readonly paramIndex: number
        readonly label: string
    }
    | {
        readonly kind: 'copy'
        readonly id: VersionId
        readonly from: VersionSet
        readonly cellInput?: boolean
        readonly structPaths?: ReadonlySet<string>
        readonly nonScalarReplica?: boolean
        readonly uri: string
        readonly range: Range
    }
    | {
        readonly kind: 'project'
        readonly id: VersionId
        readonly base: VersionSet
        readonly prefix: readonly string[]
        readonly uri: string
        readonly range: Range
    }
    | {
        readonly kind: 'write'
        readonly id: VersionId
        readonly prev: VersionSet
        readonly path: readonly string[]
        readonly occurrence: FieldPathOccurrence
        readonly siteId?: string
        readonly nonScalarReplica?: boolean
        readonly rhs: VersionSet
    }
    | {
        readonly kind: 'kill'
        readonly id: VersionId
        readonly prev: VersionSet
        readonly path: readonly string[]
        readonly uri: string
        readonly range: Range
        readonly reason: string
    }
    | {
        readonly kind: 'dynamic_write'
        readonly id: VersionId
        readonly prev: VersionSet
        readonly sourceVersions: VersionSet
        readonly keyExpr: string
        readonly uri: string
        readonly range: Range
        readonly pathScope: PathScope
        readonly kindTag: FieldPathUnresolvedKind
        readonly reason: string
    }
    | {
        readonly kind: 'dynamic_kill'
        readonly id: VersionId
        readonly prev: VersionSet
        readonly keyExpr: string
        readonly uri: string
        readonly range: Range
        readonly pathScope: PathScope
        readonly reason: string
    }
    | {
        readonly kind: 'dynamic_project'
        readonly id: VersionId
        readonly base: VersionSet
        readonly keyExpr: string
        readonly uri: string
        readonly range: Range
        readonly pathScope: PathScope
        readonly reason: string
    }
    | {
        readonly kind: 'call_return'
        readonly id: VersionId
        readonly callSiteId: string
        readonly calleeScopeKey: string
        readonly outputIndex: number
        readonly body: VersionSet
        readonly label: string
        readonly lazyBinding?: CallBindingFrame
        readonly callerForwardInputs?: VersionSet
    }
    | {
        readonly kind: 'branch_join'
        readonly id: VersionId
        readonly branches: readonly VersionSet[]
        readonly hasAbsentBranch?: boolean
        readonly unmodeledAlternative?: boolean
    }
    | {
        readonly kind: 'merge'
        readonly id: VersionId
        readonly dst: VersionSet
        readonly src: VersionSet
        readonly mode: 'fill_missing' | 'overwrite'
        readonly uri: string
        readonly range: Range
        readonly expression: string
        readonly enclosingScope: string
    }
    | {
        readonly kind: 'persistent'
        readonly id: VersionId
        readonly scopeKey: string
        readonly varName: string
        readonly mode: 'init_once' | 'mutated'
        readonly singleton?: boolean
        readonly ownDictionary?: boolean
        readonly init: VersionSet
        readonly label: string
    }
    | {
        readonly kind: 'unknown'
        readonly id: VersionId
        readonly uri: string
        readonly range: Range
        readonly originClass: UnknownOriginClass
        readonly nonCell?: boolean
        readonly numericProduct?: boolean
        readonly stream?: boolean
        readonly cell?: CellLayout
        readonly cellSlot?: number
        readonly elements?: VersionSet
        readonly payload?: VersionSet
        readonly indexedMember?: readonly string[]
        readonly elementTransfer?: 'slot' | 'read' | 'slice'
        readonly fieldNames?: readonly string[]
        readonly missingNamesSource?: { readonly dst: VersionSet, readonly src: VersionSet }
        readonly container?: VersionSet
        readonly inputVersions: VersionSet
        readonly reason: string
    }

export interface NodeTaint {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly pathScope: PathScope
    readonly kind: FieldPathUnresolvedKind
    readonly role: 'producer' | 'reader' | 'existence_check' | 'all'
    readonly reason: string
    readonly onlyForScopeKey?: string
    readonly elementTransfer?: boolean
}

export interface RecordedAccessVisit {
    readonly baseVersions: VersionSet
    readonly conditional: boolean
    enforcesPresence?: boolean
}

export interface RecordedAccess {
    readonly siteKey: string
    readonly role: 'reader' | 'existence_check'
    readonly path: readonly string[]
    readonly occurrence: FieldPathOccurrence
    readonly rootVarName: string
    readonly onlyForFormalQueryScope?: string
    readonly visits: RecordedAccessVisit[]
}

export interface FieldReceiver {
    readonly rootVarName: string
    /** Dotted prefix already projected into the receiver versions. */
    readonly basePath?: readonly string[]
}

export function fieldReceiver (base: FieldExpr | undefined): FieldReceiver {
    if (base?.kind === 'dotted_access') {
        return { rootVarName: base.rootName, basePath: base.path }
    }
    return { rootVarName: base?.kind === 'var' ? base.name : '<expr>' }
}

export interface RecordedCursorSite extends FieldReceiver {
    readonly range: Range
    /** Path relative to the recorded versions. */
    readonly path: readonly string[]
    readonly enclosingScope: string
    readonly scopeKey: string
    readonly cursorKind: 'read' | 'write' | 'struct_key' | 'rmfield_key' | 'isfield_key' | 'helper_key' | 'unsupported'
    readonly versions: VersionSet
    readonly unsupportedReason?: string
}

export interface RecordedStructCursorSite {
    readonly range: Range
    readonly rootVarName: string
    readonly prefixPath: readonly string[]
    readonly enclosingScope: string
    readonly scopeKey: string
    readonly cursorKind: 'param' | 'output' | 'var_read' | 'var_write' | 'dotted_root' | 'dotted_segment' | 'unsupported'
    readonly guardedValues?: VersionSet
    readonly versions: VersionSet
    readonly unsupportedReason?: string
}

export interface PendingStructMerge {
    readonly mergeId: VersionId
    readonly dstVs: VersionSet
    readonly srcVs: VersionSet
    readonly mode: 'fill_missing' | 'overwrite'
    readonly dstVar: string
    readonly srcRootName: string
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly enclosingScope: string
    readonly enclosingScopeKey: string
    readonly conditional: boolean
    readonly viaHelper?: string
    wasInstantiated: boolean
    wasLazilyInstantiated?: boolean
}

export interface UnmodeledLoopTarget {
    readonly headers: VersionSet
    readonly prefix: readonly string[]
}

export interface UnlinkedAccessRecord {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly role: 'producer' | 'reader' | 'existence_check' | 'all'
    readonly isDynamic: boolean
    readonly possibleKeys?: readonly string[]
    readonly directMember?: boolean
    readonly path: readonly string[]
    readonly baseVersions: VersionSet
    readonly kind?: FieldPathUnresolvedKind
    readonly unmodeledLoopHeaders?: VersionSet
    readonly unmodeledLoopPrefix?: readonly string[]
    readonly reason: string
}

export interface ScopeSummary {
    readonly hasCallerEvalMutation: boolean
    readonly hasBaseEvalMutation: boolean
    readonly signature: string
}

export interface FieldSolverPassResult {
    readonly graph: VersionGraph
    readonly summaries: Map<string, ScopeSummary>
    readonly callEdgeSigs: Set<string>
    readonly recordedAccesses: RecordedAccess[]
    readonly matchingCursors: RecordedFieldCursor[]
    readonly cursorMapTruncated: boolean
    readonly unlinkedAccesses: UnlinkedAccessRecord[]
    readonly unspecializedLocalHelperScopes: Set<string>
    readonly changed: boolean
    readonly dirtyScopes: Set<string>
    readonly persistentGuardChanged: boolean
    readonly paramFactsChanged?: boolean
    readonly canFinishAfterFirstPass: boolean
}

// Overloadable MATLAB operator methods where parameter 0 may be a non-class operand (e.g., `structVal + obj`).
export const OVERLOADABLE_OPERATOR_METHODS = new Set([
    'plus', 'minus', 'uminus', 'uplus', 'times', 'mtimes', 'rdivide', 'ldivide', 'mrdivide', 'mldivide',
    'power', 'mpower', 'lt', 'gt', 'le', 'ge', 'ne', 'eq', 'and', 'or', 'xor', 'not', 'colon',
    'ctranspose', 'transpose', 'horzcat', 'vertcat', 'cat', 'subsref', 'subsasgn', 'subsindex'
])

// Conservative allowlist of stateless external MATLAB/IO constructors that have no hidden
// global/persistent dependency when called without struct arguments.
export const INDEPENDENT_STATELESS_EXTERNAL_APIS = new Set([
    'jsondecode',
    'readstruct',
    'ver',
    'dir',
    'whos'
])

export const HARMLESS_PURE_EXTERNAL_BUILTINS = new Set([
    'string', 'char', 'double', 'single', 'logical', 'int8', 'uint8', 'int16', 'uint16',
    'int32', 'uint32', 'int64', 'uint64', 'zeros', 'ones', 'nan', 'inf', 'true', 'false',
    'numel', 'length', 'size', 'isempty', 'isscalar', 'isstruct', 'isstring', 'ischar',
    'isnumeric', 'isinteger', 'isfinite', 'isnan', 'isreal', 'islogical', 'ismissing', 'ismember', 'isvector', 'isrow', 'iscolumn', 'ismatrix', 'isinf',
    'any', 'all', 'randi', 'categorical', 'exp', 'log', 'typecast', 'complex', 'strings', 'string.empty', 'char.empty', 'sparse',
    'issparse', 'iscell', 'nnz', 'sin', 'cos', 'atan2', 'hypot', 'conv', 'upfirdn', 'rcosdesign', 'xor', 'cast', 'linspace',
    'isequal', 'isequaln', 'intmax', 'sum', 'mean', 'abs', 'real', 'imag', 'max', 'min', 'log10', 'sqrt',
    'rand', 'randn', 'randperm', 'prod', 'floor', 'ceil', 'round', 'fix', 'mod', 'rem', 'sprintf', 'fprintf',
    'strcmp', 'strcmpi', 'strlength',
    'fileread', 'error', 'rethrow', 'warning', 'assert',
    'nargin', 'nargout', 'exist', 'class', 'isa', 'disp', 'tic', 'toc'
])

/** Pure builtins that preserve cell arrays when given cell-array inputs. */
export const CELL_PRESERVING_EXTERNAL_BUILTINS: ReadonlySet<string> = new Set([
    'sort', 'unique', 'lower', 'upper', 'strtrim', 'fullfile', 'fileparts'
])

const PRODUCER_PRESENCE_TAINT_KINDS: ReadonlySet<FieldPathUnresolvedKind> = new Set([
    'dynamic_field_access',
    'dynamic_rmfield',
    'dynamic_setfield_getfield',
    'non_scalar_indexing',
    'eval_or_assignin_taint',
    'mutated_persistent_storage',
    'nested_shared_mutation'
])

export const STRUCT_INTROSPECTION_TAINT_KINDS: ReadonlySet<FieldPathUnresolvedKind> = new Set([
    'fieldnames_introspection',
    'dynamic_field_access',
    'dynamic_rmfield',
    'dynamic_setfield_getfield'
])

export const ESCAPE_TAINT_KINDS: ReadonlySet<FieldPathUnresolvedKind> = new Set([
    'eval_or_assignin_taint',
    'unresolved_call_edge',
    'nested_shared_mutation',
    'mutated_persistent_storage',
    'non_scalar_indexing'
])

export const MAX_FIXED_POINT_ITERS = 8
export const MAX_ENUMERATED_FIELDS_PER_RECEIVER = 1024
// Count distinct consumer contexts separately from reconstructed fields.
// The multipath compiler traverses about 75,000 contexts for 285 paths.
export const MAX_SHAPE_VISITS = 100_000
export const MAX_PRODUCED_SHAPE_VISITS = 40_000
export const MAX_MATERIALIZED_FIELD_NODES = 50_000
export const MAX_TRAVERSAL_PREFIX_DEPTH = 16
export const MAX_SAME_NODE_ACTIVE_STACK = 4
export const MAX_SCOPE_UNROLL_STEPS = 256
export const MAX_WORKSPACE_UNROLL_STEPS = 2_048
export const MAX_SCOPE_LOOP_ITERS = 64
export const EAGER_INSTANTIATE_NODE_LIMIT = 128
export const MAX_TOTAL_EAGER_CLONE_NODES = 150_000
export const MAX_LAZY_CALL_DEPTH = 32
export const MAX_WORKSPACE_GRAPH_NODES = 1_000_000

// ============================================================================
// Path Utilities
// ============================================================================

export function pathToKey (path: readonly string[]): string {
    return path.join('.')
}

export function isPathPrefix (prefix: readonly string[], full: readonly string[]): boolean {
    if (prefix.length > full.length) {
        return false
    }
    for (let i = 0; i < prefix.length; i++) {
        if (prefix[i] !== full[i]) {
            return false
        }
    }
    return true
}

export function pathsEqual (a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && isPathPrefix(a, b)
}

export function pathsOverlap (a: readonly string[], b: readonly string[]): boolean {
    return isPathPrefix(a, b) || isPathPrefix(b, a)
}

export function pathScopeOverlaps (scope: PathScope, path: readonly string[]): boolean {
    return scope.kind === 'all' || pathsOverlap(scope.path, path)
}

export function taintAppliesToPath (taint: NodeTaint, scopeKey: string, path: readonly string[]): boolean {
    return (taint.onlyForScopeKey == null || taint.onlyForScopeKey === scopeKey) &&
        pathScopeOverlaps(taint.pathScope, path)
}

type MergeVersionNode = Extract<ValueVersionNode, { readonly kind: 'merge' }>
type MergeSideLabel = 'Destination' | 'Source'

interface MergePrecedence {
    readonly primary: VersionSet
    readonly secondary: VersionSet
    readonly primaryLabel: MergeSideLabel
}

export function getMergePrecedence (node: MergeVersionNode): MergePrecedence {
    return node.mode === 'fill_missing'
        ? { primary: node.dst, secondary: node.src, primaryLabel: 'Destination' }
        : { primary: node.src, secondary: node.dst, primaryLabel: 'Source' }
}

export function unknownMergePresenceReason (
    label: MergeSideLabel,
    topKey: string,
    expression: string
): string {
    return `${label} presence of top-level key "${topKey}" in ${expression} is statically unknown.`
}

type DynamicMutationNode = Extract<ValueVersionNode, { readonly kind: 'dynamic_write' | 'dynamic_kill' }>

export function dynamicMutationUnresolvedKind (node: DynamicMutationNode): FieldPathUnresolvedKind {
    return node.kind === 'dynamic_write' ? node.kindTag : 'dynamic_rmfield'
}

export function unknownOriginUnresolvedKind (originClass: UnknownOriginClass): FieldPathUnresolvedKind {
    if (originClass === 'aggregate_element') {
        return 'non_scalar_indexing'
    }
    if (originClass === 'dependent_external_api') {
        return 'unresolved_call_edge'
    }
    return 'unknown_origin_access'
}

export function popActiveNode (counts: Map<VersionId, number>, nodeId: VersionId, prevCount: number): void {
    if (prevCount === 0) {
        counts.delete(nodeId)
    } else {
        counts.set(nodeId, prevCount)
    }
}

export function unionSets<T> (...sets: Array<ReadonlySet<T>>): Set<T> {
    const out = new Set<T>()
    for (const s of sets) {
        for (const v of s) {
            out.add(v)
        }
    }
    return out
}

export function setsEqual<T> (a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
    if (a === b) {
        return true
    }
    if (a.size !== b.size) {
        return false
    }
    for (const v of a) {
        if (!b.has(v)) {
            return false
        }
    }
    return true
}

export function rangeSpanSize (r: Range): number {
    return (r.end.line - r.start.line) * 100_000 + (r.end.character - r.start.character)
}

// ============================================================================
// Version Graph Container
// ============================================================================

type VersionPathStep =
    | { id: VersionId, path: readonly string[], dynamic: boolean, frame: SubstFrame | null }
    | { activeKey: string, completedKey: string, previousDepth: number }

/**
 * Walk value versions in depth-first order without using one call frame per assignment.
 * Leave a marker below each node's children so cycle limits apply only to the active path.
 */
export class VersionPathStack {
    private readonly pending: VersionPathStep[] = []
    private readonly activeCounts = new Map<string, number>()

    push (versions: VersionSet, path: readonly string[], dynamic = false, frame: SubstFrame | null = null): void {
        if (versions.size === 0) return
        // Reverse each group to visit the versions in insertion order.
        const ids = Array.from(versions)
        for (let i = ids.length - 1; i >= 0; i--) {
            this.pending.push({ id: ids[i], path, dynamic, frame })
        }
    }

    enter (id: VersionId, key: string, frame: SubstFrame | null = null): boolean {
        const activeKey = frame == null ? id : `${id}|${frame.chainKey}`
        const previousDepth = this.activeCounts.get(activeKey) ?? 0
        if (previousDepth >= MAX_SAME_NODE_ACTIVE_STACK) return false
        this.activeCounts.set(activeKey, previousDepth + 1)
        this.pending.push({ activeKey, completedKey: key, previousDepth })
        return true
    }

    pop (): VersionPathStep | undefined {
        const step = this.pending.pop()
        if (step != null && 'completedKey' in step) {
            if (step.previousDepth === 0) {
                this.activeCounts.delete(step.activeKey)
            } else {
                this.activeCounts.set(step.activeKey, step.previousDepth)
            }
        }
        return step
    }
}

export class VersionGraph {
    private nextId = 1
    readonly nodes = new Map<VersionId, ValueVersionNode>()
    readonly nodeTaints = new Map<VersionId, NodeTaint[]>()
    readonly paramNodes = new Map<string, VersionId>() // `${scopeKey}::param::${idx}` -> VersionId
    readonly paramIncomingArgs = new Map<VersionId, Set<VersionId>>()
    readonly eagerParamIncomingArgs = new Map<VersionId, Set<VersionId>>()
    readonly primitiveArguments = new Set<VersionId>()
    readonly omittedParamCallers = new Set<VersionId>()
    readonly paramDefaultBranches = new Map<VersionId, { readonly scopeKey: string, readonly paramIndex: number, readonly defaultVs: VersionSet }>()
    readonly payloadParameters = new Set<VersionId>()
    readonly dictionaryMembers = new Map<string, Set<VersionId>>()
    readonly recursiveVisits = new Map<Range, RecursiveVisit>()
    readonly excludedKeys = new Map<Range, readonly string[]>()
    readonly paramIncomingEdgeConditional = new Map<VersionId, Map<VersionId, boolean>>()
    readonly paramIncomingEdgeFromSpecializedOnly = new Map<VersionId, Map<VersionId, boolean>>()
    readonly symbolicOutputInstances = new Map<VersionId, Map<VersionId, boolean>>()
    readonly lazyCallArgEdges = new Map<VersionId, LazyCallArgEdge[]>()
    readonly lazyOutputCallReturns = new Map<VersionId, Map<VersionId, { readonly frameId: number, readonly isConditional: boolean }>>()
    readonly mergeMetaById = new Map<VersionId, LazyMergeMeta>()
    readonly persistentNodes = new Map<string, VersionId>() // `${scopeKey}::pers::${varName}` -> VersionId
    // Most versions have one consumer. Allocate a set only when the value branches.
    private readonly forwardAdj = new Map<VersionId, VersionId | Set<VersionId>>()
    private readonly pathPresenceMemo = new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>()
    private readonly knownKeysMemo = new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>()
    private readonly projectNonScalarFalseMemo = new Set<string>()
    private readonly hasParamDepCache = new Map<VersionId, boolean>()

    constructor (readonly maxNodes: number = MAX_WORKSPACE_GRAPH_NODES) {}

    // A further fixed-point pass consumes only summaries and call edges.
    // Drop the previous graph before allocating the next set of instances.
    discardVersions (): void {
        this.nodes.clear()
        this.forwardAdj.clear()
        this.nodeTaints.clear()
        this.paramNodes.clear()
        this.paramIncomingArgs.clear()
        this.eagerParamIncomingArgs.clear()
        this.primitiveArguments.clear()
        this.omittedParamCallers.clear()
        this.paramDefaultBranches.clear()
        this.payloadParameters.clear()
        this.dictionaryMembers.clear()
        this.recursiveVisits.clear()
        this.excludedKeys.clear()
        this.paramIncomingEdgeConditional.clear()
        this.paramIncomingEdgeFromSpecializedOnly.clear()
        this.symbolicOutputInstances.clear()
        this.lazyCallArgEdges.clear()
        this.lazyOutputCallReturns.clear()
        this.mergeMetaById.clear()
        this.persistentNodes.clear()
        this.clearQueryCaches()
    }

    private clearQueryCaches (): void {
        if (this.pathPresenceMemo.size > 0) {
            this.pathPresenceMemo.clear()
        }
        if (this.knownKeysMemo.size > 0) {
            this.knownKeysMemo.clear()
        }
        if (this.projectNonScalarFalseMemo.size > 0) {
            this.projectNonScalarFalseMemo.clear()
        }
        if (this.hasParamDepCache.size > 0) {
            this.hasParamDepCache.clear()
        }
    }

    private frozen = false

    freeze (): void {
        this.frozen = true
    }

    isFrozen (): boolean {
        return this.frozen
    }

    allocId (prefix: string): VersionId {
        if (this.frozen) {
            throw new Error('Cannot allocate VersionId on a frozen VersionGraph.')
        }
        const id = `${prefix}#${this.nextId}`
        this.nextId += 1
        return id
    }

    addNode (node: ValueVersionNode): VersionId {
        if (this.frozen) {
            throw new Error(`Cannot mutate frozen VersionGraph by adding node "${node.id}".`)
        }
        if (this.nodes.size >= this.maxNodes) {
            throw new GraphNodeBudgetExceededError(this.nodes.size, this.maxNodes)
        }
        this.nodes.set(node.id, node)
        this.indexNodeEdges(node)
        return node.id
    }

    private addEdge (parentId: VersionId, childId: VersionId): void {
        const existing = this.forwardAdj.get(parentId)
        if (existing == null) this.forwardAdj.set(parentId, childId)
        else if (typeof existing !== 'string') existing.add(childId)
        else if (existing !== childId) this.forwardAdj.set(parentId, new Set([existing, childId]))
    }

    consumers (id: VersionId): Iterable<VersionId> | undefined {
        const children = this.forwardAdj.get(id)
        return typeof children === 'string' ? [children] : children
    }

    hasMultipleConsumers (id: VersionId): boolean {
        return this.forwardAdj.get(id) instanceof Set
    }

    /** The hit has the origins of its publishers. A query on the raw
     * lookup still needs to reach the use inside the success branch. */
    cacheHit (raw: VersionSet, from: VersionSet, uri: string, range: Range): VersionSet {
        const id = this.addNode({ kind: 'copy', id: this.allocId('hit'), from, uri, range })
        for (const lookup of raw) this.addEdge(lookup, id)
        return new Set([id])
    }

    cellLayout (versions: VersionSet): CellLayout | undefined {
        const res = this.singleValueWithFrame(versions, null)
        if (res?.node.kind !== 'unknown' || res.node.cell == null) return undefined
        if (res.frame != null && res.node.cell.slots.some(slot => this.hasParamDependency(slot, null))) {
            return undefined
        }
        return res.node.cell
    }

    singleValue (versions: VersionSet): ValueVersionNode | undefined {
        const res = this.singleValueWithFrame(versions, null)
        return res?.frame == null ? res?.node : undefined
    }

    /**
     * Read-only single-node inspection that traverses through lazy `call_return` frames
     * and resolves `param` / `paramDefaultBranches` without detaching the active frame.
     */
    singleValueWithFrame (
        versions: VersionSet,
        initialFrame: SubstFrame | null = null
    ): { readonly node: ValueVersionNode, readonly frame: SubstFrame | null } | undefined {
        const seen = new Set<string>()
        let frame = initialFrame
        while (versions.size === 1) {
            const id: VersionId = versions.values().next().value as VersionId
            const key = frame == null ? id : `${id}|${frame.chainKey}`
            if (seen.has(key)) break
            seen.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                versions = defRes.versions
                frame = defRes.nextFrame
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) return undefined
            if (node.kind === 'copy') {
                versions = node.from
            } else if (node.kind === 'call_return') {
                if (node.lazyBinding != null) {
                    if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return undefined
                    frame = pushSubstFrame(frame, node.lazyBinding)
                }
                versions = node.body
            } else if (node.kind === 'param') {
                const pRes = this.resolveParamInFrame(node, frame)
                if (pRes.kind === 'supplied') {
                    versions = pRes.versions
                    frame = pRes.nextFrame
                } else {
                    return { node, frame }
                }
            } else {
                return { node, frame }
            }
        }
        return undefined
    }

    /** Join possible payloads from a preallocated cell, without treating a
     * missing element or the allocation itself as a struct producer. */
    cellContents (versions: VersionSet): VersionSet | undefined {
        const res = this.cellContentsWithFrame(versions, null)
        if (res == null) return undefined
        if (res.frame != null && this.hasParamDependency(res.versions, null)) {
            return undefined
        }
        return res.versions
    }

    cellContentsWithFrame (
        versions: VersionSet,
        initialFrame: SubstFrame | null = null
    ): { readonly versions: VersionSet, readonly frame: SubstFrame | null } | undefined {
        const pending: Array<{ readonly id: VersionId, readonly frame: SubstFrame | null }> =
            Array.from(versions, id => ({ id, frame: initialFrame }))
        const seen = new Set<string>()
        const values = new Set<VersionId>()
        let resultFrame: SubstFrame | null | undefined
        while (pending.length > 0) {
            const { id, frame } = pending.pop() as { readonly id: VersionId, readonly frame: SubstFrame | null }
            const key = frame == null ? id : `${id}|${frame.chainKey}`
            if (seen.has(key)) continue
            seen.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                for (const v of defRes.versions) pending.push({ id: v, frame: defRes.nextFrame })
                continue
            }
            const node = this.nodes.get(id)
            if (node?.kind === 'copy') {
                for (const f of node.from) pending.push({ id: f, frame })
            } else if (node?.kind === 'call_return') {
                if (node.lazyBinding != null) {
                    if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return undefined
                    const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                    for (const b of node.body) pending.push({ id: b, frame: nextFrame })
                } else {
                    for (const b of node.body) pending.push({ id: b, frame })
                }
            } else if (node?.kind === 'param') {
                const pRes = this.resolveParamInFrame(node, frame)
                if (pRes.kind === 'supplied') {
                    for (const v of pRes.versions) pending.push({ id: v, frame: pRes.nextFrame })
                } else {
                    return undefined
                }
            } else if (node?.kind === 'branch_join') {
                for (const branch of node.branches) {
                    for (const b of branch) pending.push({ id: b, frame })
                }
            } else if (node?.kind === 'unknown' && node.elements != null) {
                if (node.elements.size > 0) {
                    if (resultFrame === undefined) {
                        resultFrame = frame
                    } else if ((resultFrame?.chainKey ?? '') !== (frame?.chainKey ?? '')) {
                        // Branches extracted elements from distinct lazy frames; remain conservative.
                        return undefined
                    }
                    for (const v of node.elements) values.add(v)
                }
            } else return undefined
        }
        return { versions: values, frame: resultFrame ?? null }
    }

    /** Read a linear cell subscript in each returning branch, in MATLAB column order. */
    cellElement (versions: VersionSet, index: number): VersionSet | undefined {
        const res = this.cellElementWithFrame(versions, index, null)
        if (res == null) return undefined
        if (res.frame != null && this.hasParamDependency(res.versions, null)) {
            return undefined
        }
        return res.versions
    }

    cellElementWithFrame (
        versions: VersionSet,
        index: number,
        initialFrame: SubstFrame | null = null
    ): { readonly versions: VersionSet, readonly frame: SubstFrame | null } | undefined {
        const pending: Array<{ readonly id: VersionId, readonly frame: SubstFrame | null }> =
            Array.from(versions, id => ({ id, frame: initialFrame }))
        const seen = new Set<string>()
        const values = new Set<VersionId>()
        let found = false
        let resultFrame: SubstFrame | null | undefined
        while (pending.length > 0) {
            const { id, frame } = pending.pop() as { readonly id: VersionId, readonly frame: SubstFrame | null }
            const key = frame == null ? id : `${id}|${frame.chainKey}`
            if (seen.has(key)) continue
            seen.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                for (const v of defRes.versions) pending.push({ id: v, frame: defRes.nextFrame })
                continue
            }
            const node = this.nodes.get(id)
            if (node?.kind === 'copy') {
                for (const f of node.from) pending.push({ id: f, frame })
            } else if (node?.kind === 'call_return') {
                if (node.lazyBinding != null) {
                    if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return undefined
                    const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                    for (const b of node.body) pending.push({ id: b, frame: nextFrame })
                } else {
                    for (const b of node.body) pending.push({ id: b, frame })
                }
            } else if (node?.kind === 'param') {
                const pRes = this.resolveParamInFrame(node, frame)
                if (pRes.kind === 'supplied') {
                    for (const v of pRes.versions) pending.push({ id: v, frame: pRes.nextFrame })
                } else {
                    return undefined
                }
            } else if (node?.kind === 'branch_join') {
                for (const branch of node.branches) {
                    for (const b of branch) pending.push({ id: b, frame })
                }
            } else if (node?.kind === 'unknown' && node.cell != null) {
                const { rows, columns, slots } = node.cell
                if (index < 0 || index >= slots.length) continue
                const slot = slots[(index % rows) * columns + Math.floor(index / rows)]
                if (resultFrame === undefined) {
                    resultFrame = frame
                } else if ((resultFrame?.chainKey ?? '') !== (frame?.chainKey ?? '')) {
                    // Branches extracted slots from distinct lazy frames; remain conservative.
                    return undefined
                }
                found = true
                for (const v of slot) values.add(v)
            } else return undefined
        }
        return found ? { versions: values, frame: resultFrame ?? null } : undefined
    }

    resolveParamDefaultInFrame (
        id: VersionId,
        frame: SubstFrame | null
    ): { readonly versions: VersionSet, readonly nextFrame: SubstFrame | null } | null {
        if (frame == null) return null
        const defaultSpec = this.paramDefaultBranches.get(id)
        if (defaultSpec == null || defaultSpec.scopeKey !== frame.binding.calleeScopeKey) {
            return null
        }
        const isOmitted = defaultSpec.paramIndex >= frame.binding.callerArgs.length ||
            frame.binding.omittedArgIndices?.has(defaultSpec.paramIndex) === true
        if (isOmitted) {
            return { versions: defaultSpec.defaultVs, nextFrame: frame }
        }
        return { versions: frame.binding.callerArgs[defaultSpec.paramIndex], nextFrame: frame.parent }
    }

    resolveParamInFrame (
        node: Extract<ValueVersionNode, { readonly kind: 'param' }>,
        frame: SubstFrame | null
    ): { readonly kind: 'supplied', readonly versions: VersionSet, readonly nextFrame: SubstFrame | null }
        | { readonly kind: 'omitted', readonly uri: string, readonly range: Range, readonly reason: string }
        | { readonly kind: 'unmatched' } {
        if (frame == null || node.scopeKey !== frame.binding.calleeScopeKey) {
            return { kind: 'unmatched' }
        }
        const isOmitted = node.paramIndex >= frame.binding.callerArgs.length ||
            frame.binding.omittedArgIndices?.has(node.paramIndex) === true
        if (isOmitted) {
            return {
                kind: 'omitted',
                uri: frame.binding.callSiteUri,
                range: frame.binding.callSiteRange,
                reason: `Missing argument #${node.paramIndex + 1} at call site.`
            }
        }
        return {
            kind: 'supplied',
            versions: frame.binding.callerArgs[node.paramIndex],
            nextFrame: frame.parent
        }
    }

    isResolvedScalarStructLiteral (
        node: Extract<ValueVersionNode, { readonly kind: 'struct_literal' }>,
        frame: SubstFrame | null
    ): boolean {
        if (node.shape === 'scalar') return true
        if (node.shape !== 'unknown_cell' || (node.checkAtCall == null && node.scalarCheckBases == null) || frame == null) return false
        const fieldsOk = node.checkAtCall == null || node.checkAtCall.every(k => {
            const ids = node.fields.get(k)
            return ids != null && (ids.size === 0 || this.checkValue(ids, [], false, this.finalScopes, new Set(), frame))
        })
        if (!fieldsOk) return false
        return node.scalarCheckBases == null || node.scalarCheckBases.every(b =>
            this.isScalarStructValue(b.versions, b.prefix, this.finalScopes, frame)
        )
    }

    shouldSuppressNodeTaint (
        node: ValueVersionNode | undefined,
        taint: NodeTaint,
        frame: SubstFrame | null
    ): boolean {
        return node?.kind === 'struct_literal' &&
            taint.kind === 'non_scalar_indexing' &&
            taint.range === node.range &&
            this.isResolvedScalarStructLiteral(node, frame)
    }

    resolveCellSlotInFrame (
        node: Extract<ValueVersionNode, { readonly kind: 'unknown' }>,
        frame: SubstFrame | null
    ): { readonly versions: VersionSet, readonly frame: SubstFrame | null } | undefined {
        if (node.cellSlot == null || node.inputVersions.size === 0) {
            return undefined
        }
        return this.cellElementWithFrame(node.inputVersions, node.cellSlot, frame)
    }

    resolveCellPayloadInFrame (
        node: Extract<ValueVersionNode, { readonly kind: 'unknown' }>,
        frame: SubstFrame | null
    ): { readonly versions: VersionSet, readonly frame: SubstFrame | null } | undefined {
        if (node.payload != null) {
            return { versions: node.payload, frame }
        }
        if (node.elementTransfer === 'read' && node.inputVersions.size > 0) {
            return this.cellContentsWithFrame(node.inputVersions, frame)
        }
        return undefined
    }

    /** A struct used as a value argument to struct() does not expand the constructor.
     * A cell, an unknown parameter or a result with no known origin can expand it. */
    isNonCellValue (
        versions: VersionSet,
        localScopes?: ReadonlyMap<string, BoundScopeFieldIR>,
        frame: SubstFrame | null = null
    ): boolean {
        return this.checkValue(versions, [], false, localScopes ?? this.finalScopes, new Set(), frame)
    }

    private finalScopes?: ReadonlyMap<string, BoundScopeFieldIR>
    private isScopeOpenToIndirectCalls?: (scopeKey: string) => boolean

    setScopeOpenToIndirectCalls (fn: (scopeKey: string) => boolean): void {
        this.isScopeOpenToIndirectCalls = fn
    }

    isParamOpen (node: Extract<ValueVersionNode, { kind: 'param' }>): boolean {
        return !this.payloadParameters.has(node.id) && this.isScopeOpenToIndirectCalls?.(node.scopeKey) === true
    }

    isPrimitiveField (versions: VersionSet, path: readonly string[], frame: SubstFrame | null = null): boolean {
        return this.checkValue(versions, path, true, this.finalScopes, new Set(), frame)
    }

    /** True only when every reachable value along `prefix` is a provably scalar struct. */
    isScalarStructValue (
        versions: VersionSet,
        prefix: readonly string[] = [],
        localScopes?: ReadonlyMap<string, BoundScopeFieldIR>,
        initialFrame: SubstFrame | null = null
    ): boolean {
        if (versions.size === 0) return false
        const pending = new VersionPathStack()
        const active = new Set<string>()
        const seen = new Set<string>()
        pending.push(versions, prefix, false, initialFrame)
        for (let step = pending.pop(); step != null; step = pending.pop()) {
            if ('completedKey' in step) {
                active.delete(step.completedKey)
                seen.add(step.completedKey)
                continue
            }
            const { id, path, frame } = step
            const frameKey = frame == null ? '' : frame.chainKey
            const key = frameKey.length === 0 ? `${id}|${pathToKey(path)}` : `${id}|${frameKey}|${pathToKey(path)}`
            if (seen.has(key)) continue
            if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || active.has(key) || !pending.enter(id, key, frame)) return false
            active.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                if (defRes.versions.size === 0) return false
                pending.push(defRes.versions, path, false, defRes.nextFrame)
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) return false
            const taints = this.nodeTaints.get(id)
            if (taints?.some(t =>
                t.onlyForScopeKey == null &&
                (t.role === 'producer' || t.role === 'all') &&
                (path.length === 0 || pathScopeOverlaps(t.pathScope, path)) &&
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind) &&
                !this.shouldSuppressNodeTaint(node, t, frame)
            ) === true) return false
            if (node.kind === 'struct_literal') {
                if (!this.isResolvedScalarStructLiteral(node, frame)) return false
                if (path.length === 0) continue
                const child = node.fields.get(path[0])
                if (child == null || child.size === 0) return false
                pending.push(child, path.slice(1), false, frame)
            } else if (node.kind === 'copy') {
                if (node.nonScalarReplica === true || node.from.size === 0) return false
                pending.push(node.from, path, false, frame)
            } else if (node.kind === 'project') {
                if (node.base.size === 0) return false
                pending.push(node.base, [...node.prefix, ...path], false, frame)
            } else if (node.kind === 'write') {
                if (node.nonScalarReplica === true) return false
                if (path.length === 0) {
                    if (node.occurrence.syntaxKind !== 'dotted_write' && node.occurrence.syntaxKind !== 'helper_write') return false
                    if (node.prev.size === 0) continue
                    pending.push(node.prev, [], false, frame)
                } else if (isPathPrefix(node.path, path)) {
                    if (node.rhs.size === 0) return false
                    pending.push(node.rhs, path.slice(node.path.length), false, frame)
                } else if (!isPathPrefix(path, node.path)) {
                    if (node.prev.size === 0) return false
                    pending.push(node.prev, path, false, frame)
                } else {
                    if (node.occurrence.syntaxKind !== 'dotted_write' && node.occurrence.syntaxKind !== 'helper_write') return false
                    if (node.prev.size > 0) pending.push(node.prev, path, false, frame)
                }
            } else if (node.kind === 'kill') {
                if (path.length > 0 && isPathPrefix(node.path, path)) return false
                if (node.prev.size === 0) return false
                pending.push(node.prev, path, false, frame)
            } else if (node.kind === 'branch_join') {
                if (node.hasAbsentBranch === true || node.unmodeledAlternative === true || node.branches.length === 0) return false
                for (const branch of node.branches) {
                    if (branch.size === 0) return false
                    pending.push(branch, path, false, frame)
                }
            } else if (node.kind === 'call_return' && node.body.size > 0) {
                if (node.lazyBinding != null) {
                    if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return false
                    pending.push(node.body, path, false, pushSubstFrame(frame, node.lazyBinding))
                } else {
                    pending.push(node.body, path, false, frame)
                }
            } else if (node.kind === 'param') {
                const pRes = this.resolveParamInFrame(node, frame)
                if (pRes.kind === 'supplied') {
                    if (pRes.versions.size === 0) return false
                    pending.push(pRes.versions, path, false, pRes.nextFrame)
                } else if (pRes.kind === 'omitted') {
                    return false
                } else if (localScopes != null) {
                    const scope = localScopes.get(node.scopeKey)
                    if (
                        scope == null ||
                        scope.hasSelfWorkspaceMutation ||
                        scope.hasCallerWorkspaceMutation ||
                        scope.isScriptGlobal ||
                        this.omittedParamCallers.has(id) ||
                        this.isScopeOpenToIndirectCalls?.(node.scopeKey) === true
                    ) return false
                    const args = this.paramIncomingArgs.get(id)
                    if (args == null || args.size === 0 || this.primitiveArguments.has(id)) return false
                    pending.push(args, path, false, null)
                } else {
                    return false
                }
            } else {
                return false
            }
        }
        return true
    }

    private checkValue (
        versions: VersionSet,
        prefix: readonly string[],
        primitive: boolean,
        localScopes?: ReadonlyMap<string, BoundScopeFieldIR>,
        seen = new Set<string>(),
        initialFrame: SubstFrame | null = null
    ): boolean {
        if (versions.size === 0) return false
        const pending = new VersionPathStack()
        const active = new Set<string>()
        pending.push(versions, prefix, false, initialFrame)
        for (let step = pending.pop(); step != null; step = pending.pop()) {
            if ('completedKey' in step) {
                active.delete(step.completedKey)
                seen.add(step.completedKey)
                continue
            }
            const { id, path, frame } = step
            const frameKey = frame == null ? '' : frame.chainKey
            const key = frameKey.length === 0 ? `${id}|${pathToKey(path)}` : `${id}|${frameKey}|${pathToKey(path)}`
            if (seen.has(key)) continue
            if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || active.has(key) || !pending.enter(id, key, frame)) return false
            active.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                if (defRes.versions.size === 0) continue
                pending.push(defRes.versions, path, false, defRes.nextFrame)
                continue
            }
            const node = this.nodes.get(id)
            const taints = this.nodeTaints.get(id)
            if (taints?.some(t =>
                t.onlyForScopeKey == null &&
                (t.role === 'producer' || t.role === 'all') &&
                (path.length === 0 || pathScopeOverlaps(t.pathScope, path)) &&
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind) &&
                !this.shouldSuppressNodeTaint(node, t, frame)
            ) === true) return false
            if (node?.kind === 'copy') {
                if (node.nonScalarReplica === true && path.length > 0) return false
                if (!primitive && node.structPaths?.has(pathToKey(path)) === true) continue
                pending.push(node.from, path, false, frame)
            } else if (node?.kind === 'call_return' && node.body.size > 0) {
                if (node.lazyBinding != null) {
                    if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return false
                    pending.push(node.body, path, false, pushSubstFrame(frame, node.lazyBinding))
                } else {
                    pending.push(node.body, path, false, frame)
                }
            } else if (node?.kind === 'branch_join' && node.unmodeledAlternative !== true) {
                // Versions include cells and unknown values. An absent branch
                // either supplies a primitive or cannot return this output.
                for (const branch of node.branches) pending.push(branch, path, false, frame)
            } else if (node?.kind === 'param') {
                const pRes = this.resolveParamInFrame(node, frame)
                if (pRes.kind === 'supplied') {
                    if (pRes.versions.size === 0) continue
                    pending.push(pRes.versions, path, false, pRes.nextFrame)
                } else if (pRes.kind === 'omitted') {
                    return false
                } else if (localScopes != null || this.payloadParameters.has(id)) {
                    const scope = localScopes?.get(node.scopeKey)
                    // This proof covers the indexed workspace. Unbound, escaped, omitted, or dynamically called formals remain open.
                    if (
                        !this.payloadParameters.has(id) &&
                        (
                            scope == null ||
                            scope.hasSelfWorkspaceMutation ||
                            scope.hasCallerWorkspaceMutation ||
                            scope.isScriptGlobal ||
                            this.omittedParamCallers.has(id) ||
                            this.isScopeOpenToIndirectCalls?.(node.scopeKey) === true
                        )
                    ) return false
                    const args = this.paramIncomingArgs.get(id)
                    if (args == null || args.size === 0) {
                        if (!this.primitiveArguments.has(id)) return false
                    } else pending.push(args, path, false, null)
                } else {
                    return false
                }
            } else if (node?.kind === 'project') pending.push(node.base, [...node.prefix, ...path], false, frame)
            else if (node?.kind === 'struct_literal') {
                if (path.length === 0) {
                    if (primitive) return false
                    continue
                }
                if (path[0] === '{}') return false
                const field = node.fields.get(path[0])
                // A projection on an absent field cannot supply a cell value
                // to struct(). Keep open constructors and primitive queries conservative.
                if (field == null) {
                    if (!primitive && node.closedKeys === true) continue
                    return false
                }
                pending.push(field, path.slice(1), false, frame)
            } else if (node?.kind === 'write' || node?.kind === 'kill') {
                if (path.length === 0) {
                    if (primitive) return false
                    continue
                }
                if (isPathPrefix(node.path, path)) {
                    if (node.kind === 'kill') {
                        if (primitive) return false
                        continue
                    }
                    pending.push(node.rhs, path.slice(node.path.length), false, frame)
                } else if (!isPathPrefix(path, node.path)) pending.push(node.prev, path, false, frame)
                else if (primitive) return false
            } else if (node?.kind === 'dynamic_write' && !pathScopeOverlaps(node.pathScope, path)) {
                pending.push(node.prev, path, false, frame)
            } else if (node?.kind === 'unknown' && node.cellSlot != null) {
                const slotRes = this.resolveCellSlotInFrame(node, frame)
                if (slotRes != null) {
                    if (slotRes.versions.size === 0) continue
                    pending.push(slotRes.versions, path, false, slotRes.frame)
                } else if (!primitive && node.elementTransfer === 'read' && node.inputVersions.size > 0) {
                    pending.push(node.inputVersions, ['{}', ...path], false, frame)
                } else {
                    return false
                }
            } else if (!primitive && node?.kind === 'unknown' && node.elementTransfer === 'read' && node.inputVersions.size > 0) {
                pending.push(node.inputVersions, ['{}', ...path], false, frame)
            } else if (!primitive && node?.kind === 'unknown' && node.cell != null && path[0] === '{}') {
                for (const slot of node.cell.slots) pending.push(slot, path.slice(1), false, frame)
            } else if (!primitive && node?.kind === 'unknown' && node.elements != null && path[0] === '{}') {
                if (node.elements.size > 0) pending.push(node.elements, path.slice(1), false, frame)
            } else if (node?.kind === 'unknown' && node.container != null && path.length === 0) {
                // Parenthesis indexing preserves the class of an array.
                pending.push(node.container, [], false, frame)
            } else if (node?.kind === 'unknown' && node.stream === true && path.length === 1 &&
                ['State', 'Seed', 'FullPrecision', 'Type', 'NormalTransform', 'Antithetic', 'Substream'].includes(path[0])) {
                continue
            } else if (!primitive && node?.kind === 'unknown' && (node.nonCell === true || node.stream === true) && path.length === 0) {
                continue
            } else if (primitive || node?.kind !== 'merge' || path.length > 0) {
                return false
            }
        }
        return true
    }

    /** A local helper's symbolic constructor also participates in forward walks.
     * Resolve it only after every caller has supplied its inputs. */
    resolveConstructors (
        scopes: ReadonlyMap<string, BoundScopeFieldIR>,
        isScopeOpenToIndirectCalls?: (scopeKey: string) => boolean
    ): void {
        // All arguments are bound. Share completed non-cell proofs only
        // within this pass. An incomplete walk cannot validate its parent.
        this.finalScopes = scopes
        this.isScopeOpenToIndirectCalls = isScopeOpenToIndirectCalls
        for (let pass = 0; pass < 8; pass++) {
            const nonCell = new Set<string>()
            let progressed = false
            for (const [id, node] of this.nodes) {
                if (node.kind !== 'struct_literal' || node.shape !== 'unknown_cell' ||
                    (node.checkAtCall == null && node.scalarCheckBases == null)) continue
                const fieldsOk = node.checkAtCall == null || node.checkAtCall.every(k => {
                    const ids = node.fields.get(k)
                    return ids != null && (ids.size === 0 || this.checkValue(ids, [], false, scopes, nonCell))
                })
                if (!fieldsOk) continue
                const basesOk = node.scalarCheckBases == null || node.scalarCheckBases.every(b =>
                    this.isScalarStructValue(b.versions, b.prefix, scopes, null)
                )
                if (!basesOk) continue
                this.nodes.set(id, { ...node, shape: 'scalar' })
                const taints = this.nodeTaints.get(id)
                if (taints != null) this.nodeTaints.set(id, taints.filter(t => t.kind !== 'non_scalar_indexing' || t.range !== node.range))
                progressed = true
            }
            if (!progressed) break
        }
        this.clearQueryCaches()
    }

    private indexNodeEdges (node: ValueVersionNode): void {
        switch (node.kind) {
            case 'copy':
                for (const p of node.from) {
                    this.addEdge(p, node.id)
                }
                break
            case 'project':
            case 'dynamic_project':
                for (const p of node.base) {
                    this.addEdge(p, node.id)
                }
                break
            case 'write':
                for (const p of node.prev) {
                    this.addEdge(p, node.id)
                }
                for (const r of node.rhs) {
                    this.addEdge(r, node.id)
                }
                break
            case 'kill':
            case 'dynamic_kill':
                for (const p of node.prev) {
                    this.addEdge(p, node.id)
                }
                break
            case 'dynamic_write':
                for (const p of node.prev) {
                    this.addEdge(p, node.id)
                }
                for (const s of node.sourceVersions) {
                    this.addEdge(s, node.id)
                }
                break
            case 'call_return':
                if (node.lazyBinding != null) {
                    // Omit symOut -> lazyRetId from forwardAdj so callers stay strictly isolated via FwdCallStack.
                    if (node.callerForwardInputs != null) {
                        for (const c of node.callerForwardInputs) {
                            this.addEdge(c, node.id)
                        }
                    }
                } else {
                    for (const b of node.body) {
                        this.addEdge(b, node.id)
                    }
                }
                break
            case 'branch_join':
                for (const br of node.branches) {
                    for (const p of br) {
                        this.addEdge(p, node.id)
                    }
                }
                break
            case 'merge':
                for (const p of node.dst) {
                    this.addEdge(p, node.id)
                }
                for (const s of node.src) {
                    this.addEdge(s, node.id)
                }
                break
            case 'persistent':
                for (const p of node.init) {
                    this.addEdge(p, node.id)
                }
                break
            case 'struct_literal':
                for (const fv of node.fields.values()) {
                    for (const p of fv) {
                        this.addEdge(p, node.id)
                    }
                }
                break
            case 'unknown':
                for (const inp of node.inputVersions) {
                    this.addEdge(inp, node.id)
                }
                break
            case 'param':
                break
        }
    }

    getOrCreateParam (scopeKey: string, paramIndex: number, label: string): VersionId {
        const key = `${scopeKey}::param::${paramIndex}`
        const existing = this.paramNodes.get(key)
        if (existing != null) {
            return existing
        }
        const id = this.allocId('param')
        this.paramNodes.set(key, id)
        this.addNode({ kind: 'param', id, scopeKey, paramIndex, label })
        return id
    }

    linkCallArgToParam (
        paramId: VersionId,
        argVersions: VersionSet,
        isConditional = false,
        specializedOnly = false
    ): boolean {
        let incoming = this.paramIncomingArgs.get(paramId)
        if (incoming == null) {
            incoming = new Set()
            this.paramIncomingArgs.set(paramId, incoming)
        }
        let condMap = this.paramIncomingEdgeConditional.get(paramId)
        if (condMap == null) {
            condMap = new Map()
            this.paramIncomingEdgeConditional.set(paramId, condMap)
        }
        let specOnlyMap = this.paramIncomingEdgeFromSpecializedOnly.get(paramId)
        if (specOnlyMap == null) {
            specOnlyMap = new Map()
            this.paramIncomingEdgeFromSpecializedOnly.set(paramId, specOnlyMap)
        }
        let changed = false
        for (const v of argVersions) {
            if (!incoming.has(v)) {
                incoming.add(v)
                this.addEdge(v, paramId)
                specOnlyMap.set(v, specializedOnly)
                if (!specializedOnly) {
                    condMap.set(v, isConditional)
                }
                changed = true
            } else {
                const prevSpec = specOnlyMap.get(v) === true
                const nextSpec = prevSpec && specializedOnly
                if (nextSpec !== prevSpec) {
                    specOnlyMap.set(v, nextSpec)
                    changed = true
                }
                if (!specializedOnly) {
                    const prevCond = condMap.get(v)
                    const nextCond = prevCond == null ? isConditional : (prevCond && isConditional)
                    if (nextCond !== prevCond) {
                        condMap.set(v, nextCond)
                        changed = true
                    }
                }
            }
        }
        if (changed) {
            this.clearQueryCaches()
        }
        return changed
    }

    isParamEdgeConditional (paramId: VersionId, argId: VersionId): boolean {
        return this.paramIncomingEdgeConditional.get(paramId)?.get(argId) === true
    }

    isParamEdgeSpecializedOnly (paramId: VersionId, argId: VersionId): boolean {
        return this.paramIncomingEdgeFromSpecializedOnly.get(paramId)?.get(argId) === true
    }

    linkEagerCallArgToParam (paramId: VersionId, argVersions: VersionSet): void {
        let incoming = this.eagerParamIncomingArgs.get(paramId)
        if (incoming == null) {
            incoming = new Set()
            this.eagerParamIncomingArgs.set(paramId, incoming)
        }
        for (const v of argVersions) {
            incoming.add(v)
        }
    }

    addLazyCallArgEdge (argVersions: VersionSet, edge: LazyCallArgEdge): void {
        for (const v of argVersions) {
            let list = this.lazyCallArgEdges.get(v)
            if (list == null) {
                list = []
                this.lazyCallArgEdges.set(v, list)
            }
            const dup = list.some(e =>
                e.frame.frameId === edge.frame.frameId &&
                e.paramId === edge.paramId &&
                e.isConditional === edge.isConditional &&
                e.specializedOnly === edge.specializedOnly
            )
            if (!dup) {
                list.push(edge)
            }
        }
    }

    addLazyOutputCallReturn (origIds: VersionSet, retId: VersionId, frameId: number, isConditional: boolean): void {
        for (const origId of origIds) {
            let map = this.lazyOutputCallReturns.get(origId)
            if (map == null) {
                map = new Map()
                this.lazyOutputCallReturns.set(origId, map)
            }
            const prev = map.get(retId)
            const nextCond = prev == null ? isConditional : (prev.isConditional && isConditional)
            if (prev == null || prev.isConditional !== nextCond) {
                map.set(retId, { frameId, isConditional: nextCond })
            }
        }
    }

    /**
     * Counts reachable nodes from `roots`, stopping at `limit + 1`.
     * Immediately returns `limit + 1` upon encountering any lazy `call_return` so
     * eager callers never wrap and fail to substitute a lazy child binding.
     */
    countReachable (roots: VersionSet, limit: number): number {
        if (roots.size === 0) return 0
        const seen = new Set<VersionId>()
        const stack: VersionId[] = [...roots]
        while (stack.length > 0) {
            const id = stack.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            if (seen.size > limit) return limit + 1
            const node = this.nodes.get(id)
            if (node == null) continue
            switch (node.kind) {
                case 'copy':
                    for (const f of node.from) stack.push(f)
                    break
                case 'project':
                case 'dynamic_project':
                    for (const b of node.base) stack.push(b)
                    break
                case 'write':
                    for (const p of node.prev) stack.push(p)
                    for (const r of node.rhs) stack.push(r)
                    break
                case 'kill':
                case 'dynamic_kill':
                    for (const p of node.prev) stack.push(p)
                    break
                case 'dynamic_write':
                    for (const p of node.prev) stack.push(p)
                    for (const s of node.sourceVersions) stack.push(s)
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const b of br) stack.push(b)
                    }
                    break
                case 'merge':
                    for (const d of node.dst) stack.push(d)
                    for (const s of node.src) stack.push(s)
                    break
                case 'struct_literal':
                    for (const fv of node.fields.values()) {
                        for (const f of fv) stack.push(f)
                    }
                    if (node.scalarCheckBases != null) {
                        for (const b of node.scalarCheckBases) {
                            for (const f of b.versions) stack.push(f)
                        }
                    }
                    break
                case 'call_return':
                    if (node.lazyBinding != null) {
                        return limit + 1
                    }
                    for (const b of node.body) stack.push(b)
                    break
                case 'persistent':
                    for (const i of node.init) stack.push(i)
                    break
                case 'unknown':
                    for (const i of node.inputVersions) stack.push(i)
                    if (node.cell != null) {
                        for (const sl of node.cell.slots) {
                            for (const x of sl) stack.push(x)
                        }
                    }
                    if (node.container != null) for (const x of node.container) stack.push(x)
                    if (node.elements != null) for (const x of node.elements) stack.push(x)
                    if (node.payload != null) for (const x of node.payload) stack.push(x)
                    if (node.missingNamesSource != null) {
                        for (const x of node.missingNamesSource.dst) stack.push(x)
                        for (const x of node.missingNamesSource.src) stack.push(x)
                    }
                    break
                case 'param':
                    break
            }
        }
        return seen.size
    }

    collectReachableMergeIds (roots: VersionSet): readonly VersionId[] {
        if (roots.size === 0) return []
        const seen = new Set<VersionId>()
        const merges: VersionId[] = []
        const stack: VersionId[] = [...roots]
        while (stack.length > 0) {
            const id = stack.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            const node = this.nodes.get(id)
            if (node == null) continue
            switch (node.kind) {
                case 'merge':
                    merges.push(id)
                    for (const d of node.dst) stack.push(d)
                    for (const s of node.src) stack.push(s)
                    break
                case 'copy':
                    for (const f of node.from) stack.push(f)
                    break
                case 'project':
                case 'dynamic_project':
                    for (const b of node.base) stack.push(b)
                    break
                case 'write':
                    for (const p of node.prev) stack.push(p)
                    for (const r of node.rhs) stack.push(r)
                    break
                case 'kill':
                case 'dynamic_kill':
                    for (const p of node.prev) stack.push(p)
                    break
                case 'dynamic_write':
                    for (const p of node.prev) stack.push(p)
                    for (const s of node.sourceVersions) stack.push(s)
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const b of br) stack.push(b)
                    }
                    break
                case 'struct_literal':
                    for (const fv of node.fields.values()) {
                        for (const f of fv) stack.push(f)
                    }
                    if (node.scalarCheckBases != null) {
                        for (const b of node.scalarCheckBases) {
                            for (const f of b.versions) stack.push(f)
                        }
                    }
                    break
                case 'call_return':
                    for (const b of node.body) stack.push(b)
                    break
                case 'persistent':
                    for (const i of node.init) stack.push(i)
                    break
                case 'unknown':
                    for (const i of node.inputVersions) stack.push(i)
                    if (node.cell != null) {
                        for (const sl of node.cell.slots) {
                            for (const x of sl) stack.push(x)
                        }
                    }
                    if (node.container != null) for (const x of node.container) stack.push(x)
                    if (node.elements != null) for (const x of node.elements) stack.push(x)
                    if (node.payload != null) for (const x of node.payload) stack.push(x)
                    if (node.missingNamesSource != null) {
                        for (const x of node.missingNamesSource.dst) stack.push(x)
                        for (const x of node.missingNamesSource.src) stack.push(x)
                    }
                    break
                case 'param':
                    break
            }
        }
        return merges
    }

    /**
     * Checks whether substituting `vs` under `initialFrame` can yield a non-empty VersionSet
     * (matching the exact collapse conditions of eager `instantiateForCallSite`: supplied empty
     * `param`, `paramDefaultBranches`, pruned `project`, and `unknown.cellSlot`).
     */
    canYieldNonEmpty (vs: VersionSet, initialFrame: SubstFrame | null): boolean {
        if (vs.size === 0) return false
        const stack: Array<{ readonly id: VersionId, readonly frame: SubstFrame | null }> =
            Array.from(vs, id => ({ id, frame: initialFrame }))
        const seen = new Set<string>()
        while (stack.length > 0) {
            const { id, frame } = stack.pop() as { readonly id: VersionId, readonly frame: SubstFrame | null }
            const key = frame == null ? id : `${id}|${frame.chainKey}`
            if (seen.has(key)) continue
            seen.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                for (const v of defRes.versions) stack.push({ id: v, frame: defRes.nextFrame })
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) continue
            switch (node.kind) {
                case 'param': {
                    const pRes = this.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        for (const v of pRes.versions) stack.push({ id: v, frame: pRes.nextFrame })
                    } else {
                        return true
                    }
                    break
                }
                case 'project':
                    if (this.canProjectAsNonScalar(node.base, node.prefix, frame)) {
                        return true
                    }
                    break
                case 'unknown': {
                    if (node.cellSlot != null) {
                        const slotRes = this.resolveCellSlotInFrame(node, frame)
                        if (slotRes != null) {
                            for (const v of slotRes.versions) stack.push({ id: v, frame: slotRes.frame })
                            break
                        }
                    }
                    return true
                }
                case 'call_return':
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return true
                        const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                        for (const b of node.body) stack.push({ id: b, frame: nextFrame })
                    } else {
                        for (const b of node.body) stack.push({ id: b, frame })
                    }
                    break
                default:
                    return true
            }
        }
        return false
    }

    linkSymbolicOutputInstance (origId: VersionId, instId: VersionId, isConditional = false): void {
        let instMap = this.symbolicOutputInstances.get(origId)
        if (instMap == null) {
            instMap = new Map()
            this.symbolicOutputInstances.set(origId, instMap)
        }
        const prev = instMap.get(instId)
        const next = prev == null ? isConditional : (prev && isConditional)
        if (next !== prev) {
            instMap.set(instId, next)
        }
    }

    getTopLevelKeyPresence (
        vs: VersionSet,
        key: string,
        seen?: Set<string>,
        frame: SubstFrame | null = null
    ): 'always' | 'conditional' | 'never' | 'unknown' {
        return this.getPathPresence(vs, [key], seen, frame)
    }

    getPathPresence (
        vs: VersionSet,
        path: readonly string[],
        seen?: Set<string>,
        frame: SubstFrame | null = null
    ): 'always' | 'conditional' | 'never' | 'unknown' {
        const inProgress = seen ?? new Set<string>()
        const localMemo = frame != null ? new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>() : undefined
        return runTraversal(this.getPathPresenceInner(vs, path, inProgress, new Map(), false, frame, localMemo)).val
    }

    private * getPathPresenceInner (
        vs: VersionSet,
        path: readonly string[],
        inProgress: Set<string>,
        activeNodeCounts: Map<string, number>,
        witnessOnly = false,
        frame: SubstFrame | null = null,
        localMemo?: Map<string, 'always' | 'conditional' | 'never' | 'unknown'>
    ): Traversal<{ readonly val: 'always' | 'conditional' | 'never' | 'unknown', readonly hitCycle: boolean }> {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            return { val: 'unknown', hitCycle: true }
        }
        if (path.length === 0) {
            return { val: vs.size > 0 ? 'always' : 'never', hitCycle: false }
        }
        if (vs.size === 0) {
            return { val: 'never', hitCycle: false }
        }
        const combineOutcomes = (
            outcomes: ReadonlyArray<'always' | 'conditional' | 'never' | 'unknown'>
        ): 'always' | 'conditional' | 'never' | 'unknown' => {
            if (outcomes.length === 0) {
                return 'never'
            }
            if (outcomes.some(o => o === 'unknown')) {
                // A cache miss can prove a reachable field even when the
                // value on a hit is unknown. Never upgrade the full proof.
                if (witnessOnly && outcomes.some(o => o === 'always' || o === 'conditional')) return 'conditional'
                return 'unknown'
            }
            if (outcomes.every(o => o === 'always')) {
                return 'always'
            }
            if (outcomes.every(o => o === 'never')) {
                return 'never'
            }
            return 'conditional'
        }

        const pathKey = pathToKey(path)
        const frameKey = frame == null ? '' : frame.chainKey
        const memoStore = frame == null ? this.pathPresenceMemo : (localMemo ?? new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>())
        const nodeOutcomes: Array<'always' | 'conditional' | 'never' | 'unknown'> = []
        let anyCycle = false
        for (const id of vs) {
            const activeKey = frameKey.length === 0 ? id : `${id}|${frameKey}`
            const memoKey = (witnessOnly ? 'witness:' : '') + `${activeKey}|${pathKey}`
            const cached = memoStore.get(memoKey)
            if (cached != null) {
                nodeOutcomes.push(cached)
                continue
            }
            const curStackCount = activeNodeCounts.get(activeKey) ?? 0
            if (inProgress.has(memoKey) || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
                nodeOutcomes.push('unknown')
                anyCycle = true
                continue
            }
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                inProgress.add(memoKey)
                activeNodeCounts.set(activeKey, curStackCount + 1)
                let defVal: 'always' | 'conditional' | 'never' | 'unknown' = 'never'
                let defCycle = false
                try {
                    const sub = yield this.getPathPresenceInner(defRes.versions, path, inProgress, activeNodeCounts, witnessOnly, defRes.nextFrame, memoStore)
                    defVal = sub.val
                    defCycle = sub.hitCycle
                } finally {
                    inProgress.delete(memoKey)
                    popActiveNode(activeNodeCounts, activeKey, curStackCount)
                }
                if (!defCycle) memoStore.set(memoKey, defVal)
                else anyCycle = true
                nodeOutcomes.push(defVal)
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) {
                nodeOutcomes.push('unknown')
                continue
            }
            // Check producer-affecting taints on this node overlapping path
            const taints = this.nodeTaints.get(id)
            if (taints?.some(t =>
                t.onlyForScopeKey == null &&
                (t.role === 'producer' || t.role === 'all') &&
                pathScopeOverlaps(t.pathScope, path) &&
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind) &&
                !this.shouldSuppressNodeTaint(node, t, frame)
            ) === true) {
                memoStore.set(memoKey, 'unknown')
                nodeOutcomes.push('unknown')
                continue
            }

            inProgress.add(memoKey)
            activeNodeCounts.set(activeKey, curStackCount + 1)
            let nodeVal: 'always' | 'conditional' | 'never' | 'unknown' = 'unknown'
            let nodeCycle = false
            try {
                switch (node.kind) {
                    case 'struct_literal': {
                        if (!this.isResolvedScalarStructLiteral(node, frame)) {
                            nodeVal = 'unknown'
                            break
                        }
                        const head = path[0]
                        const child = node.fields.get(head)
                        if (child == null) {
                            nodeVal = 'never'
                        } else if (path.length === 1) {
                            nodeVal = 'always'
                        } else {
                            const sub = yield this.getPathPresenceInner(child, path.slice(1), inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, path) || isPathPrefix(path, node.path)) {
                            nodeVal = 'always'
                        } else if (isPathPrefix(node.path, path)) {
                            const sub = yield this.getPathPresenceInner(node.rhs, path.slice(node.path.length), inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            const sub = yield this.getPathPresenceInner(node.prev, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, path)) {
                            nodeVal = 'never'
                        } else {
                            const sub = yield this.getPathPresenceInner(node.prev, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'copy': {
                        const sub = yield this.getPathPresenceInner(node.from, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'project': {
                        const sub = yield this.getPathPresenceInner(node.base, [...node.prefix, ...path], inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'call_return': {
                        if (node.lazyBinding != null) {
                            if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                                nodeVal = 'unknown'
                                nodeCycle = true
                                break
                            }
                            const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                            const nextMemo = frame == null ? new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>() : memoStore
                            const sub = yield this.getPathPresenceInner(node.body, path, inProgress, activeNodeCounts, witnessOnly, nextFrame, nextMemo)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            const sub = yield this.getPathPresenceInner(node.body, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'branch_join': {
                        const brOutcomes: Array<'always' | 'conditional' | 'never' | 'unknown'> = []
                        for (const br of node.branches) {
                            const sub = yield this.getPathPresenceInner(br, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                            brOutcomes.push(sub.val)
                            if (sub.hitCycle) {
                                nodeCycle = true
                            }
                        }
                        if (node.hasAbsentBranch === true) {
                            brOutcomes.push('never')
                        }
                        if (node.unmodeledAlternative === true) {
                            brOutcomes.push('unknown')
                        }
                        nodeVal = combineOutcomes(brOutcomes)
                        break
                    }
                    case 'merge': {
                        const topKey = path[0]
                        const dTopRes = yield this.getPathPresenceInner(node.dst, [topKey], inProgress, activeNodeCounts, false, frame, memoStore)
                        const sTopRes = yield this.getPathPresenceInner(node.src, [topKey], inProgress, activeNodeCounts, false, frame, memoStore)
                        nodeCycle = dTopRes.hitCycle || sTopRes.hitCycle
                        const dTop = dTopRes.val
                        const sTop = sTopRes.val
                        if (path.length === 1) {
                            if (dTop === 'always' || sTop === 'always') {
                                nodeVal = 'always'
                            } else if (dTop === 'unknown' || sTop === 'unknown') {
                                nodeVal = 'unknown'
                            } else if (dTop === 'never' && sTop === 'never') {
                                nodeVal = 'never'
                            } else {
                                nodeVal = 'conditional'
                            }
                        } else {
                            const { primary, secondary } = getMergePrecedence(node)
                            const pTop = node.mode === 'fill_missing' ? dTop : sTop
                            if (pTop === 'always') {
                                const sub = yield this.getPathPresenceInner(primary, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (pTop === 'never') {
                                const sub = yield this.getPathPresenceInner(secondary, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (pTop === 'conditional') {
                                const subP = yield this.getPathPresenceInner(primary, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                                const subS = yield this.getPathPresenceInner(secondary, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                                nodeVal = combineOutcomes([subP.val, subS.val])
                                nodeCycle = nodeCycle || subP.hitCycle || subS.hitCycle
                            } else {
                                nodeVal = 'unknown'
                            }
                        }
                        break
                    }
                    case 'persistent': {
                        if (node.mode === 'init_once') {
                            const sub = yield this.getPathPresenceInner(node.init, path, inProgress, activeNodeCounts, witnessOnly, null)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            nodeVal = 'unknown'
                        }
                        break
                    }
                    case 'param': {
                        const pRes = this.resolveParamInFrame(node, frame)
                        if (pRes.kind === 'supplied') {
                            const sub = yield this.getPathPresenceInner(pRes.versions, path, inProgress, activeNodeCounts, witnessOnly, pRes.nextFrame, pRes.nextFrame == null ? undefined : memoStore)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else if (pRes.kind === 'omitted') {
                            nodeVal = 'unknown'
                        } else if (this.isParamOpen(node)) {
                            nodeVal = 'unknown'
                        } else {
                            const incoming = this.paramIncomingArgs.get(node.id)
                            if (incoming != null && incoming.size > 0) {
                                const sub = yield this.getPathPresenceInner(incoming, path, inProgress, activeNodeCounts, witnessOnly, null)
                                const hasAbsentCaller = this.primitiveArguments.has(node.id) || this.omittedParamCallers.has(node.id)
                                nodeVal = hasAbsentCaller && sub.val === 'always' ? 'conditional' : sub.val
                                nodeCycle = sub.hitCycle
                            } else {
                                nodeVal = 'unknown'
                            }
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill':
                    case 'dynamic_project':
                        nodeVal = 'unknown'
                        break
                    case 'unknown': {
                        const slotRes = this.resolveCellSlotInFrame(node, frame)
                        if (slotRes != null) {
                            const nextMemo = slotRes.frame == null
                                ? undefined
                                : (frame == null ? new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>() : memoStore)
                            const sub = yield this.getPathPresenceInner(slotRes.versions, path, inProgress, activeNodeCounts, witnessOnly, slotRes.frame, nextMemo)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            const payloadRes = this.resolveCellPayloadInFrame(node, frame)
                            if (payloadRes != null) {
                                const nextMemo = payloadRes.frame == null
                                    ? undefined
                                    : (frame == null ? new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>() : memoStore)
                                const sub = yield this.getPathPresenceInner(payloadRes.versions, path, inProgress, activeNodeCounts, witnessOnly, payloadRes.frame, nextMemo)
                                nodeVal = sub.val
                                nodeCycle = sub.hitCycle
                            } else if (node.cell != null) {
                                const sub = yield this.getPathPresenceInner(node.inputVersions, path, inProgress, activeNodeCounts, witnessOnly, frame, memoStore)
                                nodeVal = sub.val
                                nodeCycle = sub.hitCycle
                            } else nodeVal = node.numericProduct === true ? 'never' : 'unknown'
                        }
                        break
                    }
                }
            } finally {
                inProgress.delete(memoKey)
                popActiveNode(activeNodeCounts, activeKey, curStackCount)
            }
            if (!nodeCycle) {
                memoStore.set(memoKey, nodeVal)
            } else {
                anyCycle = true
            }
            nodeOutcomes.push(nodeVal)
        }
        return { val: combineOutcomes(nodeOutcomes), hitCycle: anyCycle }
    }

    /** Keep name sets local to the actual input. Following a recursive visitor
     * into an unknown child would invent names, so stop at that child. */
    visitEnumeratedFields (
        receivers: VersionSet,
        recursive: boolean,
        visit: (source: VersionSet, prefix: readonly string[], name: string) => void
    ): void {
        const pending = [...receivers]
        const seen = new Set<VersionId>()
        // Each argument has its own shape. Repeated calls to a recursive
        // visitor must not consume the next argument's share of the limit.
        let budget = MAX_MATERIALIZED_FIELD_NODES
        while (pending.length > 0 && budget > 0) {
            const id = pending.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            const node = this.nodes.get(id)
            if (node?.kind === 'param') {
                pending.push(...this.paramIncomingArgs.get(id) ?? [])
                continue
            }
            const source = new Set([id])
            if (node?.kind === 'copy' && !this.collectKnownTopLevelKeys(source).isComplete) {
                pending.push(...node.from)
                continue
            }
            const paths: string[][] = [[]]
            let remaining = MAX_ENUMERATED_FIELDS_PER_RECEIVER
            for (const prefix of paths) {
                if (remaining === 0) break
                if (prefix.length >= MAX_TRAVERSAL_PREFIX_DEPTH) continue
                const keys = this.collectKnownTopLevelKeys(source, prefix)
                for (const key of keys.keys) {
                    // A partial object can still have individually proven members.
                    if (!keys.isComplete) {
                        const proof = runTraversal(this.getPathPresenceInner(source, [...prefix, key], new Set(), new Map(), true))
                        if (proof.val !== 'always' && proof.val !== 'conditional') continue
                    }
                    if (--budget < 0) return
                    visit(source, prefix, key)
                    if (recursive) paths.push([...prefix, key])
                    if (--remaining === 0) break
                }
            }
        }
    }

    hasNodeParamDependency (id: VersionId): boolean {
        const cached = this.hasParamDepCache.get(id)
        if (cached != null) return cached
        const dep = this.hasParamDependency(new Set([id]), null)
        this.hasParamDepCache.set(id, dep)
        return dep
    }

    hasParamDependency (vs: VersionSet, initialFrame: SubstFrame | null = null): boolean {
        const seen = new Set<string>()
        const stack: Array<{ readonly id: VersionId, readonly frame: SubstFrame | null }> =
            Array.from(vs, id => ({ id, frame: initialFrame }))
        while (stack.length > 0) {
            const { id, frame } = stack.pop() as { readonly id: VersionId, readonly frame: SubstFrame | null }
            const key = frame == null ? id : `${id}|${frame.chainKey}`
            if (seen.has(key)) {
                continue
            }
            seen.add(key)
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                for (const dep of defRes.versions) stack.push({ id: dep, frame: defRes.nextFrame })
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) {
                continue
            }
            switch (node.kind) {
                case 'param': {
                    const pRes = this.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        for (const dep of pRes.versions) stack.push({ id: dep, frame: pRes.nextFrame })
                    } else if (pRes.kind === 'omitted') {
                        // Omitted argument yields unk_missing_arg (no param dependency)
                    } else {
                        return true
                    }
                    break
                }
                case 'copy':
                    for (const dep of node.from) stack.push({ id: dep, frame })
                    break
                case 'project':
                case 'dynamic_project':
                    for (const dep of node.base) stack.push({ id: dep, frame })
                    break
                case 'write':
                    for (const dep of node.prev) stack.push({ id: dep, frame })
                    for (const dep of node.rhs) stack.push({ id: dep, frame })
                    break
                case 'kill':
                case 'dynamic_kill':
                    for (const dep of node.prev) stack.push({ id: dep, frame })
                    break
                case 'dynamic_write':
                    for (const dep of node.prev) stack.push({ id: dep, frame })
                    for (const dep of node.sourceVersions) stack.push({ id: dep, frame })
                    break
                case 'struct_literal':
                    for (const fv of node.fields.values()) {
                        for (const dep of fv) stack.push({ id: dep, frame })
                    }
                    if (node.scalarCheckBases != null) {
                        for (const b of node.scalarCheckBases) {
                            for (const dep of b.versions) stack.push({ id: dep, frame })
                        }
                    }
                    break
                case 'call_return':
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return true
                        const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                        for (const dep of node.body) stack.push({ id: dep, frame: nextFrame })
                    } else {
                        for (const dep of node.body) stack.push({ id: dep, frame })
                    }
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const dep of br) stack.push({ id: dep, frame })
                    }
                    break
                case 'merge':
                    for (const dep of node.dst) stack.push({ id: dep, frame })
                    for (const dep of node.src) stack.push({ id: dep, frame })
                    break
                case 'persistent':
                    if (node.mode === 'mutated') return true
                    for (const dep of node.init) stack.push({ id: dep, frame: null })
                    break
                case 'unknown':
                    if (node.missingNamesSource != null) {
                        for (const dep of node.missingNamesSource.dst) stack.push({ id: dep, frame })
                        for (const dep of node.missingNamesSource.src) stack.push({ id: dep, frame })
                    }
                    if (node.cell != null) {
                        for (const slot of node.cell.slots) {
                            for (const dep of slot) stack.push({ id: dep, frame })
                        }
                    }
                    if (node.container != null) {
                        for (const dep of node.container) stack.push({ id: dep, frame })
                    }
                    if (node.elements != null) {
                        for (const dep of node.elements) stack.push({ id: dep, frame })
                    }
                    if (node.payload != null) {
                        for (const dep of node.payload) stack.push({ id: dep, frame })
                    }
                    if (node.originClass !== 'independent_external_api') {
                        for (const dep of node.inputVersions) stack.push({ id: dep, frame })
                    }
                    break
            }
        }
        return false
    }

    missingFieldNames (src: VersionSet, dst: VersionSet, frame: SubstFrame | null = null): string[] | undefined {
        if (src.size === 0 || dst.size === 0 || this.hasParamDependency(src, frame) || this.hasParamDependency(dst, frame)) return
        const source = this.collectKnownTopLevelKeys(src, [], undefined, frame)
        if (!source.isComplete) return
        const missing: string[] = []
        for (const key of source.keys) {
            const presence = this.getTopLevelKeyPresence(dst, key, undefined, frame)
            if (presence === 'always') continue
            if (presence !== 'never' || this.getTopLevelKeyPresence(src, key, undefined, frame) !== 'always') return
            missing.push(key)
        }
        return missing
    }

    collectKnownTopLevelKeys (
        vs: VersionSet,
        prefix: readonly string[] = [],
        seen?: Set<string>,
        frame: SubstFrame | null = null
    ): { readonly keys: Set<string>, readonly isComplete: boolean } {
        const inProgress = seen ?? new Set<string>()
        const localMemo = frame != null ? new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>() : undefined
        const res = runTraversal(this.collectKnownTopLevelKeysInner(vs, prefix, inProgress, new Map(), frame, localMemo))
        return { keys: new Set(res.keys), isComplete: res.isComplete }
    }

    private * collectKnownTopLevelKeysInner (
        vs: VersionSet,
        prefix: readonly string[],
        inProgress: Set<string>,
        activeNodeCounts: Map<string, number>,
        frame: SubstFrame | null = null,
        localMemo?: Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>
    ): Traversal<{ readonly keys: Set<string>, readonly isComplete: boolean, readonly hitCycle: boolean }> {
        if (prefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            return { keys: new Set(), isComplete: false, hitCycle: true }
        }
        const keys = new Set<string>()
        let isComplete = true
        let anyCycle = false
        const prefixKey = pathToKey(prefix)
        const frameKey = frame == null ? '' : frame.chainKey
        const memoStore = frame == null
            ? this.knownKeysMemo
            : (localMemo ?? new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>())

        for (const id of vs) {
            const activeKey = frameKey.length === 0 ? id : `${id}|${frameKey}`
            const visitKey = `${activeKey}|${prefixKey}`
            const cached = memoStore.get(visitKey)
            if (cached != null) {
                for (const k of cached.keys) {
                    keys.add(k)
                }
                if (!cached.isComplete) {
                    isComplete = false
                }
                continue
            }
            const curStackCount = activeNodeCounts.get(activeKey) ?? 0
            if (inProgress.has(visitKey) || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
                isComplete = false
                anyCycle = true
                continue
            }
            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                inProgress.add(visitKey)
                activeNodeCounts.set(activeKey, curStackCount + 1)
                let subRes: { readonly keys: Set<string>, readonly isComplete: boolean, readonly hitCycle: boolean } =
                    { keys: new Set(), isComplete: true, hitCycle: false }
                try {
                    subRes = yield this.collectKnownTopLevelKeysInner(defRes.versions, prefix, inProgress, activeNodeCounts, defRes.nextFrame, defRes.nextFrame == null ? undefined : memoStore)
                } finally {
                    inProgress.delete(visitKey)
                    popActiveNode(activeNodeCounts, activeKey, curStackCount)
                }
                if (!subRes.hitCycle) {
                    memoStore.set(visitKey, { keys: subRes.keys, isComplete: subRes.isComplete })
                } else {
                    anyCycle = true
                }
                for (const k of subRes.keys) keys.add(k)
                if (!subRes.isComplete) isComplete = false
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) {
                isComplete = false
                continue
            }

            const nodeKeys = new Set<string>()
            let nodeComplete = true
            let nodeCycle = false
            const taints = this.nodeTaints.get(id)
            if (taints?.some(t =>
                t.onlyForScopeKey == null &&
                (t.role === 'producer' || t.role === 'all') &&
                pathScopeOverlaps(t.pathScope, prefix) &&
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind) &&
                !this.shouldSuppressNodeTaint(node, t, frame)
            ) === true) {
                nodeComplete = false
            }

            inProgress.add(visitKey)
            activeNodeCounts.set(activeKey, curStackCount + 1)
            try {
                const mergeSub = (sub: { readonly keys: ReadonlySet<string>, readonly isComplete: boolean, readonly hitCycle: boolean }): void => {
                    for (const k of sub.keys) {
                        nodeKeys.add(k)
                    }
                    if (!sub.isComplete) {
                        nodeComplete = false
                    }
                    if (sub.hitCycle) {
                        nodeCycle = true
                    }
                }

                switch (node.kind) {
                    case 'struct_literal': {
                        if (!this.isResolvedScalarStructLiteral(node, frame)) {
                            nodeComplete = false
                        }
                        if (prefix.length === 0) {
                            for (const k of node.fields.keys()) {
                                nodeKeys.add(k)
                            }
                        } else {
                            const child = node.fields.get(prefix[0])
                            if (child != null && child.size > 0) {
                                mergeSub(yield this.collectKnownTopLevelKeysInner(child, prefix.slice(1), inProgress, activeNodeCounts, frame, memoStore))
                            }
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, prefix)) {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.rhs, [], inProgress, activeNodeCounts, frame, memoStore))
                        } else if (isPathPrefix(node.path, prefix)) {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.rhs, prefix.slice(node.path.length), inProgress, activeNodeCounts, frame, memoStore))
                        } else if (isPathPrefix(prefix, node.path)) {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts, frame, memoStore))
                            const rel = node.path.slice(prefix.length)
                            if (rel.length > 0) {
                                nodeKeys.add(rel[0])
                            }
                        } else {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts, frame, memoStore))
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, prefix)) {
                            // Killed completely
                        } else if (isPathPrefix(prefix, node.path)) {
                            const rel = node.path.slice(prefix.length)
                            const prevSub = yield this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts, frame, memoStore)
                            for (const k of prevSub.keys) {
                                if (rel.length === 1 && rel[0] === k) {
                                    continue
                                }
                                nodeKeys.add(k)
                            }
                            if (!prevSub.isComplete) {
                                nodeComplete = false
                            }
                            if (prevSub.hitCycle) {
                                nodeCycle = true
                            }
                        } else {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts, frame, memoStore))
                        }
                        break
                    }
                    case 'copy':
                        mergeSub(yield this.collectKnownTopLevelKeysInner(node.from, prefix, inProgress, activeNodeCounts, frame, memoStore))
                        break
                    case 'project':
                        mergeSub(yield this.collectKnownTopLevelKeysInner(node.base, [...node.prefix, ...prefix], inProgress, activeNodeCounts, frame, memoStore))
                        break
                    case 'call_return':
                        if (node.lazyBinding != null) {
                            if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) {
                                nodeComplete = false
                                nodeCycle = true
                                break
                            }
                            const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                            const nextMemo = frame == null ? new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>() : memoStore
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.body, prefix, inProgress, activeNodeCounts, nextFrame, nextMemo))
                        } else {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.body, prefix, inProgress, activeNodeCounts, frame, memoStore))
                        }
                        break
                    case 'branch_join':
                        if (node.unmodeledAlternative === true) {
                            nodeComplete = false
                        }
                        for (const br of node.branches) {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(br, prefix, inProgress, activeNodeCounts, frame, memoStore))
                        }
                        break
                    case 'merge': {
                        if (prefix.length === 0) {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.dst, [], inProgress, activeNodeCounts, frame, memoStore))
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.src, [], inProgress, activeNodeCounts, frame, memoStore))
                        } else {
                            const k = prefix[0]
                            const { primary, secondary } = getMergePrecedence(node)
                            const pP = this.getTopLevelKeyPresence(primary, k, undefined, frame)
                            if (pP !== 'never') {
                                mergeSub(yield this.collectKnownTopLevelKeysInner(primary, prefix, inProgress, activeNodeCounts, frame, memoStore))
                            }
                            if (pP !== 'always') {
                                mergeSub(yield this.collectKnownTopLevelKeysInner(secondary, prefix, inProgress, activeNodeCounts, frame, memoStore))
                            }
                            if (pP === 'unknown') {
                                nodeComplete = false
                            }
                        }
                        break
                    }
                    case 'persistent':
                        if (node.mode === 'mutated') {
                            nodeComplete = false
                            break
                        }
                        mergeSub(yield this.collectKnownTopLevelKeysInner(node.init, prefix, inProgress, activeNodeCounts, null))
                        break
                    case 'param': {
                        const pRes = this.resolveParamInFrame(node, frame)
                        if (pRes.kind === 'supplied') {
                            if (pRes.versions.size > 0) {
                                mergeSub(yield this.collectKnownTopLevelKeysInner(pRes.versions, prefix, inProgress, activeNodeCounts, pRes.nextFrame, pRes.nextFrame == null ? undefined : memoStore))
                            }
                        } else if (pRes.kind === 'omitted') {
                            nodeComplete = false
                        } else {
                            if (this.isParamOpen(node)) {
                                nodeComplete = false
                            }
                            const incoming = this.paramIncomingArgs.get(node.id)
                            if (incoming != null && incoming.size > 0) {
                                mergeSub(yield this.collectKnownTopLevelKeysInner(incoming, prefix, inProgress, activeNodeCounts, null))
                            } else {
                                nodeComplete = false
                            }
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill':
                    case 'dynamic_project':
                        nodeComplete = false
                        if (node.kind !== 'dynamic_project') {
                            mergeSub(yield this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts, frame, memoStore))
                        }
                        break
                    case 'unknown': {
                        const slotRes = this.resolveCellSlotInFrame(node, frame)
                        if (slotRes != null) {
                            if (slotRes.versions.size > 0) {
                                const nextMemo = slotRes.frame == null
                                    ? undefined
                                    : (frame == null ? new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>() : memoStore)
                                mergeSub(yield this.collectKnownTopLevelKeysInner(slotRes.versions, prefix, inProgress, activeNodeCounts, slotRes.frame, nextMemo))
                            }
                        } else {
                            const payloadRes = this.resolveCellPayloadInFrame(node, frame)
                            if (payloadRes != null) {
                                const nextMemo = payloadRes.frame == null
                                    ? undefined
                                    : (frame == null ? new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>() : memoStore)
                                mergeSub(yield this.collectKnownTopLevelKeysInner(payloadRes.versions, prefix, inProgress, activeNodeCounts, payloadRes.frame, nextMemo))
                            } else if (node.cell != null) {
                                mergeSub(yield this.collectKnownTopLevelKeysInner(node.inputVersions, prefix, inProgress, activeNodeCounts, frame, memoStore))
                            } else nodeComplete = nodeComplete && node.numericProduct === true
                        }
                        break
                    }
                }
            } finally {
                inProgress.delete(visitKey)
                popActiveNode(activeNodeCounts, activeKey, curStackCount)
            }

            if (!nodeCycle) {
                memoStore.set(visitKey, { keys: nodeKeys, isComplete: nodeComplete })
            } else {
                anyCycle = true
            }
            for (const k of nodeKeys) {
                keys.add(k)
            }
            if (!nodeComplete) {
                isComplete = false
            }
        }
        return { keys, isComplete, hitCycle: anyCycle }
    }

    addTaint (versions: VersionSet, taint: NodeTaint, skipCacheClear = false): void {
        let added = false
        for (const id of versions) {
            let list = this.nodeTaints.get(id)
            if (list == null) {
                list = []
                this.nodeTaints.set(id, list)
            }
            const dup = list.some(t =>
                t.uri === taint.uri &&
                t.kind === taint.kind &&
                t.role === taint.role &&
                t.onlyForScopeKey === taint.onlyForScopeKey &&
                t.elementTransfer === taint.elementTransfer &&
                t.pathScope.kind === taint.pathScope.kind &&
                (t.pathScope.kind !== 'subtree' || (taint.pathScope.kind === 'subtree' && pathToKey(t.pathScope.path) === pathToKey(taint.pathScope.path))) &&
                t.range.start.line === taint.range.start.line &&
                t.range.start.character === taint.range.start.character &&
                t.reason === taint.reason
            )
            if (!dup) {
                list.push(taint)
                added = true
            }
        }
        if (added && !skipCacheClear) {
            this.clearQueryCaches()
        }
    }

    canProjectAsNonScalar (baseSet: VersionSet, prefix: readonly string[], initialFrame: SubstFrame | null = null): boolean {
        const stack = new VersionPathStack()
        const inProgress = new Set<string>()
        const localFalseMemo = new Set<string>()
        stack.push(baseSet, prefix, false, initialFrame)
        for (let step = stack.pop(); step != null; step = stack.pop()) {
            if ('completedKey' in step) {
                // Only a fully checked subtree can establish a scalar result.
                inProgress.delete(step.completedKey)
                if (step.activeKey.includes('|')) localFalseMemo.add(step.completedKey)
                else this.projectNonScalarFalseMemo.add(step.completedKey)
                continue
            }

            const { id, path, frame } = step
            if (path.length === 0 || path.length > MAX_TRAVERSAL_PREFIX_DEPTH) return true
            const frameKey = frame == null ? '' : frame.chainKey
            const key = frameKey.length === 0 ? `${id}|${pathToKey(path)}` : `${id}|${frameKey}|${pathToKey(path)}`
            if (frame == null ? this.projectNonScalarFalseMemo.has(key) : localFalseMemo.has(key)) continue
            if (inProgress.has(key) || !stack.enter(id, key, frame)) return true
            inProgress.add(key)

            const defRes = this.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                stack.push(defRes.versions, path, false, defRes.nextFrame)
                continue
            }
            const node = this.nodes.get(id)
            if (node == null) continue
            const taints = this.nodeTaints.get(id)
            if (taints?.some(t =>
                t.onlyForScopeKey == null &&
                (t.role === 'producer' || t.role === 'all') &&
                pathScopeOverlaps(t.pathScope, path) &&
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind) &&
                !this.shouldSuppressNodeTaint(node, t, frame)
            ) === true) return true

            switch (node.kind) {
                case 'struct_literal': {
                    if (!this.isResolvedScalarStructLiteral(node, frame)) return true
                    const child = node.fields.get(path[0])
                    if (child != null) stack.push(child, path.slice(1), false, frame)
                    break
                }
                case 'write':
                    if (isPathPrefix(node.path, path)) {
                        stack.push(node.rhs, path.slice(node.path.length), false, frame)
                    } else if (isPathPrefix(path, node.path)) {
                        return true
                    } else {
                        stack.push(node.prev, path, false, frame)
                    }
                    break
                case 'kill':
                    if (isPathPrefix(node.path, path)) break
                    if (isPathPrefix(path, node.path)) return true
                    stack.push(node.prev, path, false, frame)
                    break
                case 'copy':
                    if (node.nonScalarReplica === true) return true
                    stack.push(node.from, path, false, frame)
                    break
                case 'project':
                    stack.push(node.base, [...node.prefix, ...path], false, frame)
                    break
                case 'call_return':
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return true
                        stack.push(node.body, path, false, pushSubstFrame(frame, node.lazyBinding))
                    } else {
                        stack.push(node.body, path, false, frame)
                    }
                    break
                case 'branch_join':
                    if (node.unmodeledAlternative === true) return true
                    for (let i = node.branches.length - 1; i >= 0; i--) stack.push(node.branches[i], path, false, frame)
                    break
                case 'merge':
                    // Symbolic summaries are still being built. Check both inputs independently of caller order.
                    stack.push(node.src, path, false, frame)
                    stack.push(node.dst, path, false, frame)
                    break
                case 'persistent':
                    if (node.mode === 'mutated') return true
                    stack.push(node.init, path, false, null)
                    break
                case 'dynamic_write':
                    if (pathScopeOverlaps(node.pathScope, path)) return true
                    stack.push(node.prev, path, false, frame)
                    break
                case 'param': {
                    const pRes = this.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        if (pRes.versions.size > 0) {
                            stack.push(pRes.versions, path, false, pRes.nextFrame)
                        }
                        break
                    }
                    return true
                }
                case 'unknown': {
                    const slotRes = this.resolveCellSlotInFrame(node, frame)
                    if (slotRes != null) {
                        if (slotRes.versions.size > 0) {
                            stack.push(slotRes.versions, path, false, slotRes.frame)
                        }
                        break
                    }
                    return true
                }
                case 'dynamic_kill':
                case 'dynamic_project':
                    return true
            }
        }
        return false
    }

    /**
     * Projects `baseSet` along `prefix` while preserving forward `project` edges for downstream
     * consumers and keeping provably scalar/killed leaves empty (avoiding spurious external-call taint).
     */
    projectVersions (
        baseSet: VersionSet,
        prefix: readonly string[],
        uri: string,
        range: Range
    ): VersionSet {
        if (prefix.length === 0 || baseSet.size === 0) {
            return baseSet
        }
        if (!this.canProjectAsNonScalar(baseSet, prefix)) {
            return new Set()
        }
        const projId = this.addNode({
            kind: 'project',
            id: this.allocId('proj'),
            base: baseSet,
            prefix,
            uri,
            range
        })
        return new Set([projId])
    }

    /**
     * Instantiates a callee's symbolic output `VersionSet` for a specific call site by
     * substituting `ParamVersion(calleeScopeKey, k)` -> `callerArgs[k]` cleanly per call site.
     */
    instantiateForCallSite (
        rootSet: VersionSet,
        calleeScopeKey: string,
        callerArgs: readonly VersionSet[],
        callSiteId: string,
        uri: string,
        range: Range,
        memo: Map<VersionId, VersionSet> = new Map(),
        onMergeInstantiated?: (origMergeId: VersionId, clonedMergeId: VersionId, dst: VersionSet, src: VersionSet) => void,
        omittedArgIndices?: ReadonlySet<number>
    ): VersionSet {
        const visiting = new Set<VersionId>()
        const instantiate = (id: VersionId): Traversal<VersionSet> => this.instantiateNode(
            id, calleeScopeKey, callerArgs, callSiteId, uri, range, memo, visiting, bindInputs, onMergeInstantiated, omittedArgIndices
        )
        const bindInputs: BindInputs = function * (s) {
            // A single input can reuse the binding directly. Most helper
            // edges have one input, even in a large instantiated graph.
            if (s.size === 0) return { set: s, changed: false }
            const next = s.size > 1 ? new Set<VersionId>() : undefined
            let changed = false
            for (const item of s) {
                const sub = memo.get(item) ?? (yield instantiate(item))
                if (sub.size !== 1 || !sub.has(item)) {
                    changed = true
                }
                if (next == null) return { set: changed ? sub : s, changed }
                for (const x of sub) next.add(x)
            }
            return { set: changed && next != null ? next : s, changed }
        }

        const out = new Set<VersionId>()
        for (const id of rootSet) {
            const sub = memo.get(id) ?? runTraversal(instantiate(id))
            for (const item of sub) out.add(item)
        }
        return out
    }

    private * instantiateNode (
        id: VersionId,
        calleeScopeKey: string,
        callerArgs: readonly VersionSet[],
        callSiteId: string,
        uri: string,
        range: Range,
        memo: Map<VersionId, VersionSet>,
        visiting: Set<VersionId>,
        bindInputs: BindInputs,
        onMergeInstantiated?: (origMergeId: VersionId, clonedMergeId: VersionId, dst: VersionSet, src: VersionSet) => void,
        omittedArgIndices?: ReadonlySet<number>
    ): Traversal<VersionSet> {
        if (visiting.has(id)) {
            return new Set([id])
        }
        const node = this.nodes.get(id)
        if (node == null) {
            return new Set()
        }

        const defaultSpec = this.paramDefaultBranches.get(id)
        if (defaultSpec != null && defaultSpec.scopeKey === calleeScopeKey) {
            const isOmitted = defaultSpec.paramIndex >= callerArgs.length || omittedArgIndices?.has(defaultSpec.paramIndex) === true
            if (isOmitted) {
                visiting.add(id)
                const instantiatedDefault = (yield * bindInputs(defaultSpec.defaultVs)).set
                visiting.delete(id)
                memo.set(id, instantiatedDefault)
                return instantiatedDefault
            }
            const supplied = callerArgs[defaultSpec.paramIndex]
            memo.set(id, supplied)
            return supplied
        }

        if (node.kind === 'param' && node.scopeKey === calleeScopeKey) {
            const isOmitted = node.paramIndex >= callerArgs.length || omittedArgIndices?.has(node.paramIndex) === true
            const bound = isOmitted ? undefined : callerArgs[node.paramIndex]
            const res = bound != null
                ? bound
                : new Set([this.addNode({
                    kind: 'unknown',
                    id: this.allocId('unk_missing_arg'),
                    uri,
                    range,
                    originClass: 'opaque_expr',
                    inputVersions: new Set(),
                    reason: `Missing argument #${node.paramIndex + 1} at call site.`
                })])
            memo.set(id, res)
            return res
        }

        // Only clone nodes that actually depend on a ParamVersion of calleeScopeKey; otherwise share!
        visiting.add(id)
        let res: VersionSet = new Set([id])
        let resolvedShape = false
        switch (node.kind) {
            case 'copy': {
                const f = yield * bindInputs(node.from)
                if (f.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('copy_i'), from: f.set })])
                }
                break
            }
            case 'project': {
                const b = yield * bindInputs(node.base)
                if (b.changed) {
                    res = this.projectVersions(b.set, node.prefix, node.uri, node.range)
                }
                break
            }
            case 'write': {
                const p = yield * bindInputs(node.prev)
                const r = yield * bindInputs(node.rhs)
                if (p.changed || r.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('wr_i'), prev: p.set, rhs: r.set })])
                }
                break
            }
            case 'kill': {
                const p = yield * bindInputs(node.prev)
                if (p.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('kill_i'), prev: p.set })])
                }
                break
            }
            case 'dynamic_write': {
                const p = yield * bindInputs(node.prev)
                const s = yield * bindInputs(node.sourceVersions)
                if (p.changed || s.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('dynwr_i'), prev: p.set, sourceVersions: s.set })])
                }
                break
            }
            case 'dynamic_kill': {
                const p = yield * bindInputs(node.prev)
                if (p.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('dynkill_i'), prev: p.set })])
                }
                break
            }
            case 'dynamic_project': {
                const b = yield * bindInputs(node.base)
                if (b.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('dynproj_i'), base: b.set })])
                }
                break
            }
            case 'branch_join': {
                let anyChanged = false
                const nextBranches: VersionSet[] = []
                for (const br of node.branches) {
                    const nb = yield * bindInputs(br)
                    if (nb.changed) {
                        anyChanged = true
                    }
                    nextBranches.push(nb.set)
                }
                if (anyChanged) {
                    res = new Set([this.addNode({
                        kind: 'branch_join',
                        id: this.allocId('join_i'),
                        branches: nextBranches,
                        hasAbsentBranch: node.hasAbsentBranch,
                        unmodeledAlternative: node.unmodeledAlternative
                    })])
                }
                break
            }
            case 'merge': {
                const d = yield * bindInputs(node.dst)
                const s = yield * bindInputs(node.src)
                if (d.changed || s.changed) {
                    const clonedId = this.addNode({
                        ...node,
                        id: this.allocId('merge_i'),
                        dst: d.set,
                        src: s.set
                    })
                    onMergeInstantiated?.(node.id, clonedId, d.set, s.set)
                    res = new Set([clonedId])
                }
                break
            }
            case 'struct_literal': {
                let anyChanged = false
                const nextFields = new Map<string, VersionSet>()
                for (const [k, fv] of node.fields.entries()) {
                    const nf = yield * bindInputs(fv)
                    if (nf.changed) {
                        anyChanged = true
                    }
                    nextFields.set(k, nf.set)
                }
                let nextScalarCheckBases = node.scalarCheckBases
                if (node.scalarCheckBases != null) {
                    const boundBases: Array<{ readonly versions: VersionSet, readonly prefix: readonly string[] }> = []
                    for (const b of node.scalarCheckBases) {
                        const nb = yield * bindInputs(b.versions)
                        if (nb.changed) {
                            anyChanged = true
                        }
                        boundBases.push({ versions: nb.set, prefix: b.prefix })
                    }
                    nextScalarCheckBases = boundBases
                }
                if (anyChanged) {
                    const fieldsOk = node.checkAtCall == null || node.checkAtCall.every(k => {
                        const value = nextFields.get(k)
                        return value != null && (value.size === 0 || this.isNonCellValue(value))
                    })
                    const basesOk = nextScalarCheckBases == null || nextScalarCheckBases.every(b =>
                        this.isScalarStructValue(b.versions, b.prefix)
                    )
                    resolvedShape = (node.checkAtCall != null || nextScalarCheckBases != null) && fieldsOk && basesOk
                    res = new Set([this.addNode({
                        ...node,
                        id: this.allocId('sl_i'),
                        fields: nextFields,
                        scalarCheckBases: nextScalarCheckBases,
                        shape: resolvedShape ? 'scalar' : node.shape
                    })])
                }
                break
            }
            case 'call_return': {
                const b = yield * bindInputs(node.body)
                if (b.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('ret_i'), body: b.set })])
                }
                break
            }
            case 'unknown': {
                if (node.missingNamesSource != null) {
                    const d = yield * bindInputs(node.missingNamesSource.dst)
                    const s = yield * bindInputs(node.missingNamesSource.src)
                    if (d.changed || s.changed) {
                        res = new Set([this.addNode({
                            ...node,
                            id: this.allocId('unk_i'),
                            missingNamesSource: { dst: d.set, src: s.set },
                            fieldNames: this.missingFieldNames(s.set, d.set)
                        })])
                    }
                    break
                }
                if (node.inputVersions.size > 0) {
                    const inp = yield * bindInputs(node.inputVersions)
                    if (inp.changed) {
                        if (node.cellSlot != null) {
                            const slot = this.cellElement(inp.set, node.cellSlot)
                            if (slot != null) {
                                const origTaints = this.nodeTaints.get(id)
                                if (origTaints != null && origTaints.length > 0 && slot.size > 0) {
                                    res = new Set([this.addNode({
                                        kind: 'copy',
                                        id: this.allocId('slot_i'),
                                        from: slot,
                                        uri: node.uri,
                                        range: node.range
                                    })])
                                    break
                                }
                                visiting.delete(id)
                                memo.set(id, slot)
                                return slot
                            }
                        }
                        let cell: CellLayout | undefined
                        if (node.cell != null) {
                            const slots: VersionSet[] = []
                            for (const slot of node.cell.slots) slots.push((yield * bindInputs(slot)).set)
                            cell = { ...node.cell, slots }
                        }
                        const container = node.container == null ? undefined : (yield * bindInputs(node.container)).set
                        const elements = node.elements == null ? undefined : (yield * bindInputs(node.elements)).set
                        const payload = node.payload != null
                            ? (yield * bindInputs(node.payload)).set
                            : (node.elementTransfer === 'read' ? this.cellContents(inp.set) : undefined)
                        res = new Set([this.addNode({ ...node, id: this.allocId('unk_i'), inputVersions: inp.set, cell, container, elements, payload })])
                    }
                }
                break
            }
            default:
                break
        }

        // Preserve node-local taints (e.g. dynamic keys / non-scalar struct literals) onto freshly allocated clones
        if (!(res.size === 1 && res.has(id)) && res.size > 0) {
            const origTaints = this.nodeTaints.get(id)
            if (origTaints != null && origTaints.length > 0) {
                for (const t of origTaints) {
                    if (resolvedShape && node.kind === 'struct_literal' && t.kind === 'non_scalar_indexing' && t.range === node.range) continue
                    this.addTaint(res, t, true)
                }
            }
        }

        visiting.delete(id)
        memo.set(id, res)
        return res
    }
}

export type RecordedFieldCursor = RecordedCursorSite | RecordedStructCursorSite

export interface RecursiveVisit {
    readonly read: Range
    readonly names: Range
}

export function makeUnsupportedResult (
    reason: string,
    failedFiles: readonly string[] = [],
    skippedFiles: readonly string[] = []
): UnsupportedFieldAnalysis {
    return { outcome: 'unsupported', reason, failedFiles, skippedFiles }
}
