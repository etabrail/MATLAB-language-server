// Copyright 2026 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'
import Logger from '../logging/Logger'
import { buildCommittedSource, matchesIndexedFile, SymbolSourceRecord } from './CommittedSource'
import { FieldCandidates, FieldPathUnresolvedCandidate, FieldPathUnresolvedKind, UsageDimension } from './FieldCandidates'
import { FieldCoverage, FieldCoverageResult, ShapeDimension, WorkspaceCoverage } from './FieldCoverage'
import { classifyEvalWorkspaceCall, FieldCallAnalysis } from './FieldCallAnalysis'
import { FieldKeyFacts } from './FieldKeyFacts'
import { CellEntries, projectedKeys } from './FieldCellKeys'
import { FieldStructGuards } from './FieldStructGuards'
import { FieldNumericFacts } from './FieldNumericFacts'
import { CellPayloads, persistentCellChannels, PersistentCellFlow } from './PersistentCellFlow'
import { MemoizedValue } from './MemoizedValue'
import { registerSingletonCells } from './SingletonCellFlow'
import { FieldNameLoops } from './FieldNameLoops'
import { callbackTable, onlyCallbackRows } from './FieldCallbackRows'
import { FieldMatchRole, FieldOccurrence, FieldOccurrences, FieldOccurrenceSyntaxKind, FieldPathOccurrence, KeyedFieldOccurrence } from './FieldOccurrences'
import FileInfoIndex, { MatlabClassdefInfo, MatlabFunctionScopeInfo } from './FileInfoIndex'
import { ExternalClassMetadataProvider } from './ClassHierarchyIndex'
import PathResolver from '../providers/navigation/PathResolver'
import {
    AssignLhsTarget,
    BoundScopeFieldIR,
    collectVarMentionsInStmts,
    collectWrittenVarsInStmts,
    deriveStructLiteralShape,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    findSafeLoopKeyAlias,
    getCachedOrExtractFileFieldPathIR,
    isTrackableLocalVar,
    isProvenNonCellValueExpr,
    isValidMatlabFieldName,
    KeyLiteralItem,
    KeyTargetSpec,
    parseStaticRowStringArrayLiterals,
    ScopeFieldIR,
    SuffixVarMentionIndex
} from './FieldPathExtractor'
import {
    ALWAYS_THROW_OUTCOME,
    alwaysThrowsOutcome,
    analyzeOrderedBranches,
    evaluateLogicalExpr,
    FALSE_LOGICAL_OUTCOME,
    FieldBlockExecutionResult,
    FieldStaticValue,
    LogicalOutcome,
    staticFieldValue,
    someAssignmentTargetExpr,
    TRUE_LOGICAL_OUTCOME,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'
import {
    analyzeForLoopIteration,
    executeFieldLoop,
    isEmptyNumericLiteralExpr,
    LoopExecutionResult,
    LoopKeySubstitution
} from './FieldLoopExecution'
import { FieldBlockExecution, FieldScopeEvaluator } from './FieldScopeEvaluator'
import {
    ClassNameResolutionDeps,
    resolveStaticReceiverClass
} from './StaticReceiverTypeResolver'
import { ScopedVisitContext } from './MatlabSourceRecovery'
import {
    canonicalFileKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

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

interface ShapeCounts {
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

type AnalyzedShapeNode = StructShapeFieldNode<StructShapeSites<FieldOccurrence>, FieldSourceCounts>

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
type Traversal<T, Result = T> = Generator<Traversal<T>, Result, T>

function runTraversal<T> (step: Traversal<T>): T {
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

type VersionId = string
type VersionSet = ReadonlySet<VersionId>
type BindInputs = (versions: VersionSet) => Traversal<VersionSet, { readonly set: VersionSet, readonly changed: boolean }>

/** Cells retain row-major source order. Linear MATLAB indexing is column-major. */
interface CellLayout {
    readonly rows: number
    readonly columns: number
    readonly slots: readonly VersionSet[]
    readonly entries?: CellEntries
}

function readCellSlots (layout: CellLayout, indices: readonly FieldExpr[], counters: ReadonlySet<string>): VersionSet | null {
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
    for (const [idx, slot] of layout.slots.entries()) {
        const r = Math.floor(idx / layout.columns)
        const c = idx % layout.columns
        const coords = selectors.length === 1 ? [r + c * layout.rows] : [r, c]
        if (selectors.every((v, i) => v == null || v === coords[i])) {
            for (const id of slot) elements.add(id)
        }
    }
    return elements
}

type PathScope =
    | { readonly kind: 'exact', readonly path: readonly string[] }
    | { readonly kind: 'subtree', readonly path: readonly string[] }
    | { readonly kind: 'all' }

type UnknownOriginClass =
    | 'independent_external_api'
    | 'dependent_external_api'
    | 'unbound_param'
    | 'aggregate_element'
    | 'opaque_expr'

type ValueVersionNode =
    | {
        readonly kind: 'struct_literal'
        readonly id: VersionId
        readonly uri: string
        readonly range: Range
        readonly shape: 'scalar' | 'non_scalar' | 'unknown_cell'
        readonly checkAtCall?: readonly string[]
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

interface NodeTaint {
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

interface RecordedAccessVisit {
    readonly baseVersions: VersionSet
    readonly conditional: boolean
    enforcesPresence?: boolean
}

interface RecordedAccess {
    readonly siteKey: string
    readonly role: 'reader' | 'existence_check'
    readonly path: readonly string[]
    readonly occurrence: FieldPathOccurrence
    readonly rootVarName: string
    readonly onlyForFormalQueryScope?: string
    readonly visits: RecordedAccessVisit[]
}

interface FieldReceiver {
    readonly rootVarName: string
    /** Dotted prefix already projected into the receiver versions. */
    readonly basePath?: readonly string[]
}

function fieldReceiver (base: FieldExpr | undefined): FieldReceiver {
    if (base?.kind === 'dotted_access') {
        return { rootVarName: base.rootName, basePath: base.path }
    }
    return { rootVarName: base?.kind === 'var' ? base.name : '<expr>' }
}

interface RecordedCursorSite extends FieldReceiver {
    readonly range: Range
    /** Path relative to the recorded versions. */
    readonly path: readonly string[]
    readonly enclosingScope: string
    readonly scopeKey: string
    readonly cursorKind: 'read' | 'write' | 'struct_key' | 'rmfield_key' | 'isfield_key' | 'helper_key' | 'unsupported'
    readonly versions: VersionSet
    readonly unsupportedReason?: string
}

interface RecordedStructCursorSite {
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

interface PendingStructMerge {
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
}

interface UnmodeledLoopTarget {
    readonly headers: VersionSet
    readonly prefix: readonly string[]
}

interface UnlinkedAccessRecord {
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

interface ScopeSummary {
    readonly hasCallerEvalMutation: boolean
    readonly hasBaseEvalMutation: boolean
    readonly signature: string
}

interface FieldSolverPassResult {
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
    readonly canFinishAfterFirstPass: boolean
}

// Overloadable MATLAB operator methods where parameter 0 may be a non-class operand (e.g., `structVal + obj`).
const OVERLOADABLE_OPERATOR_METHODS = new Set([
    'plus', 'minus', 'uminus', 'uplus', 'times', 'mtimes', 'rdivide', 'ldivide', 'mrdivide', 'mldivide',
    'power', 'mpower', 'lt', 'gt', 'le', 'ge', 'ne', 'eq', 'and', 'or', 'xor', 'not', 'colon',
    'ctranspose', 'transpose', 'horzcat', 'vertcat', 'cat', 'subsref', 'subsasgn', 'subsindex'
])

// Conservative allowlist of stateless external MATLAB/IO constructors that have no hidden
// global/persistent dependency when called without struct arguments.
const INDEPENDENT_STATELESS_EXTERNAL_APIS = new Set([
    'jsondecode',
    'readstruct',
    'ver',
    'dir',
    'whos'
])

const HARMLESS_PURE_EXTERNAL_BUILTINS = new Set([
    'string', 'char', 'double', 'single', 'logical', 'int8', 'uint8', 'int16', 'uint16',
    'int32', 'uint32', 'int64', 'uint64', 'zeros', 'ones', 'nan', 'inf', 'true', 'false',
    'numel', 'length', 'size', 'isempty', 'isscalar', 'isstruct', 'isstring', 'ischar',
    'isnumeric', 'isinteger', 'isfinite', 'isnan', 'isreal', 'islogical', 'ismissing', 'ismember', 'isvector', 'isrow', 'iscolumn', 'ismatrix', 'isinf',
    'any', 'all', 'randi', 'categorical', 'exp', 'log', 'typecast', 'complex', 'strings', 'string.empty', 'char.empty', 'sparse',
    'issparse', 'iscell', 'nnz', 'sin', 'cos', 'atan2', 'hypot', 'conv', 'upfirdn', 'rcosdesign', 'xor', 'cast', 'linspace',
    'isequal', 'isequaln', 'intmax', 'sum', 'mean', 'abs', 'real', 'imag', 'max', 'min', 'log10', 'sqrt',
    'rand', 'randn', 'randperm', 'prod', 'floor', 'ceil', 'round', 'fix', 'mod', 'rem', 'sprintf', 'fprintf',
    'strcmp', 'strcmpi', 'sort', 'unique', 'lower', 'upper', 'strtrim', 'strlength',
    'fileread', 'fullfile', 'fileparts', 'error', 'rethrow', 'warning', 'assert',
    'nargin', 'nargout', 'exist', 'class', 'isa', 'disp', 'tic', 'toc'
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

const STRUCT_INTROSPECTION_TAINT_KINDS: ReadonlySet<FieldPathUnresolvedKind> = new Set([
    'fieldnames_introspection',
    'dynamic_field_access',
    'dynamic_rmfield',
    'dynamic_setfield_getfield'
])

const ESCAPE_TAINT_KINDS: ReadonlySet<FieldPathUnresolvedKind> = new Set([
    'eval_or_assignin_taint',
    'unresolved_call_edge',
    'nested_shared_mutation',
    'mutated_persistent_storage',
    'non_scalar_indexing'
])

const MAX_FIXED_POINT_ITERS = 8
const MAX_SHAPE_FIELDS = 1024
// Count distinct consumer contexts separately from reconstructed fields.
// The multipath compiler traverses about 75,000 contexts for 285 paths.
const MAX_SHAPE_VISITS = 100_000
const MAX_PRODUCED_SHAPE_VISITS = 40_000
const MAX_MATERIALIZED_FIELD_NODES = 50_000
const MAX_TRAVERSAL_PREFIX_DEPTH = 16
const MAX_SAME_NODE_ACTIVE_STACK = 4
const MAX_SCOPE_UNROLL_STEPS = 256
const MAX_WORKSPACE_UNROLL_STEPS = 2_048
const MAX_SCOPE_LOOP_ITERS = 64

// ============================================================================
// Path Utilities
// ============================================================================

function pathToKey (path: readonly string[]): string {
    return path.join('.')
}

function isPathPrefix (prefix: readonly string[], full: readonly string[]): boolean {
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

function pathsEqual (a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && isPathPrefix(a, b)
}

function pathsOverlap (a: readonly string[], b: readonly string[]): boolean {
    return isPathPrefix(a, b) || isPathPrefix(b, a)
}

function pathScopeOverlaps (scope: PathScope, path: readonly string[]): boolean {
    return scope.kind === 'all' || pathsOverlap(scope.path, path)
}

function taintAppliesToPath (taint: NodeTaint, scopeKey: string, path: readonly string[]): boolean {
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

function getMergePrecedence (node: MergeVersionNode): MergePrecedence {
    return node.mode === 'fill_missing'
        ? { primary: node.dst, secondary: node.src, primaryLabel: 'Destination' }
        : { primary: node.src, secondary: node.dst, primaryLabel: 'Source' }
}

function unknownMergePresenceReason (
    label: MergeSideLabel,
    topKey: string,
    expression: string
): string {
    return `${label} presence of top-level key "${topKey}" in ${expression} is statically unknown.`
}

type DynamicMutationNode = Extract<ValueVersionNode, { readonly kind: 'dynamic_write' | 'dynamic_kill' }>

function dynamicMutationUnresolvedKind (node: DynamicMutationNode): FieldPathUnresolvedKind {
    return node.kind === 'dynamic_write' ? node.kindTag : 'dynamic_rmfield'
}

function unknownOriginUnresolvedKind (originClass: UnknownOriginClass): FieldPathUnresolvedKind {
    if (originClass === 'aggregate_element') {
        return 'non_scalar_indexing'
    }
    if (originClass === 'dependent_external_api') {
        return 'unresolved_call_edge'
    }
    return 'unknown_origin_access'
}

function popActiveNode (counts: Map<VersionId, number>, nodeId: VersionId, prevCount: number): void {
    if (prevCount === 0) {
        counts.delete(nodeId)
    } else {
        counts.set(nodeId, prevCount)
    }
}

function unionSets<T> (...sets: Array<ReadonlySet<T>>): Set<T> {
    const out = new Set<T>()
    for (const s of sets) {
        for (const v of s) {
            out.add(v)
        }
    }
    return out
}

function setsEqual<T> (a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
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

function rangeSpanSize (r: Range): number {
    return (r.end.line - r.start.line) * 100_000 + (r.end.character - r.start.character)
}

// ============================================================================
// Version Graph Container
// ============================================================================

type VersionPathStep =
    | { id: VersionId, path: readonly string[], dynamic: boolean }
    | { id: VersionId, completedKey: string, previousDepth: number }

/**
 * Walk value versions in depth-first order without using one call frame per assignment.
 * Leave a marker below each node's children so cycle limits apply only to the active path.
 */
class VersionPathStack {
    private readonly pending: VersionPathStep[] = []
    private readonly activeCounts = new Map<VersionId, number>()

    push (versions: VersionSet, path: readonly string[], dynamic = false): void {
        if (versions.size === 0) return
        // Reverse each group to visit the versions in insertion order.
        const ids = Array.from(versions)
        for (let i = ids.length - 1; i >= 0; i--) {
            this.pending.push({ id: ids[i], path, dynamic })
        }
    }

    enter (id: VersionId, key: string): boolean {
        const previousDepth = this.activeCounts.get(id) ?? 0
        if (previousDepth >= MAX_SAME_NODE_ACTIVE_STACK) return false
        this.activeCounts.set(id, previousDepth + 1)
        this.pending.push({ id, completedKey: key, previousDepth })
        return true
    }

    pop (): VersionPathStep | undefined {
        const step = this.pending.pop()
        if (step != null && 'completedKey' in step) {
            if (step.previousDepth === 0) {
                this.activeCounts.delete(step.id)
            } else {
                this.activeCounts.set(step.id, step.previousDepth)
            }
        }
        return step
    }
}

class VersionGraph {
    private nextId = 1
    readonly nodes = new Map<VersionId, ValueVersionNode>()
    readonly nodeTaints = new Map<VersionId, NodeTaint[]>()
    readonly paramNodes = new Map<string, VersionId>() // `${scopeKey}::param::${idx}` -> VersionId
    readonly paramIncomingArgs = new Map<VersionId, Set<VersionId>>()
    readonly primitiveArguments = new Set<VersionId>()
    readonly paramDefaultBranches = new Map<VersionId, { readonly scopeKey: string, readonly paramIndex: number, readonly defaultVs: VersionSet }>()
    readonly payloadParameters = new Set<VersionId>()
    readonly dictionaryMembers = new Map<string, Set<VersionId>>()
    readonly recursiveVisits = new Map<Range, RecursiveVisit>()
    readonly excludedKeys = new Map<Range, readonly string[]>()
    readonly paramIncomingEdgeConditional = new Map<VersionId, Map<VersionId, boolean>>()
    readonly paramIncomingEdgeFromSpecializedOnly = new Map<VersionId, Map<VersionId, boolean>>()
    readonly symbolicOutputInstances = new Map<VersionId, Map<VersionId, boolean>>()
    readonly persistentNodes = new Map<string, VersionId>() // `${scopeKey}::pers::${varName}` -> VersionId
    // Most versions have one consumer. Allocate a set only when the value branches.
    private readonly forwardAdj = new Map<VersionId, VersionId | Set<VersionId>>()
    private readonly pathPresenceMemo = new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>()
    private readonly knownKeysMemo = new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>()
    private readonly projectNonScalarFalseMemo = new Set<string>()

    // A further fixed-point pass consumes only summaries and call edges.
    // Drop the previous graph before allocating the next set of instances.
    discardVersions (): void {
        this.nodes.clear()
        this.forwardAdj.clear()
        this.nodeTaints.clear()
        this.paramDefaultBranches.clear()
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
        const value = this.singleValue(versions)
        return value?.kind === 'unknown' ? value.cell : undefined
    }

    singleValue (versions: VersionSet): ValueVersionNode | undefined {
        const seen = new Set<VersionId>()
        while (versions.size === 1) {
            const id: VersionId = versions.values().next().value as VersionId
            if (seen.has(id)) break
            seen.add(id)
            const node = this.nodes.get(id)
            if (node?.kind === 'copy') versions = node.from
            else if (node?.kind === 'call_return') versions = node.body
            else return node
        }
        return undefined
    }

    /** Join possible payloads from a preallocated cell, without treating a
     * missing element or the allocation itself as a struct producer. */
    cellContents (versions: VersionSet): VersionSet | undefined {
        const pending = [...versions]
        const seen = new Set<VersionId>()
        const values = new Set<VersionId>()
        while (pending.length > 0) {
            const id = pending.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            const node = this.nodes.get(id)
            if (node?.kind === 'copy') pending.push(...node.from)
            else if (node?.kind === 'call_return') pending.push(...node.body)
            else if (node?.kind === 'branch_join') {
                for (const branch of node.branches) pending.push(...branch)
            } else if (node?.kind === 'unknown' && node.elements != null) {
                for (const v of node.elements) values.add(v)
            } else return undefined
        }
        return values
    }

    /** Read a linear cell subscript in each returning branch, in MATLAB column order. */
    cellElement (versions: VersionSet, index: number): VersionSet | undefined {
        const pending = [...versions]
        const seen = new Set<VersionId>()
        const values = new Set<VersionId>()
        let found = false
        while (pending.length > 0) {
            const id = pending.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            const node = this.nodes.get(id)
            if (node?.kind === 'copy') pending.push(...node.from)
            else if (node?.kind === 'call_return') pending.push(...node.body)
            else if (node?.kind === 'branch_join') {
                for (const branch of node.branches) pending.push(...branch)
            } else if (node?.kind === 'unknown' && node.cell != null) {
                const { rows, columns, slots } = node.cell
                if (index < 0 || index >= slots.length) continue
                const slot = slots[(index % rows) * columns + Math.floor(index / rows)]
                found = true
                for (const v of slot) values.add(v)
            } else return undefined
        }
        return found ? values : undefined
    }

    /** A struct used as a value argument to struct() does not expand the constructor.
     * A cell, an unknown parameter or a result with no known origin can expand it. */
    isNonCellValue (versions: VersionSet, localScopes?: ReadonlyMap<string, BoundScopeFieldIR>): boolean {
        return this.checkValue(versions, [], false, localScopes ?? this.finalScopes)
    }

    private finalScopes?: ReadonlyMap<string, BoundScopeFieldIR>

    isPrimitiveField (versions: VersionSet, path: readonly string[]): boolean {
        return this.checkValue(versions, path, true, this.finalScopes)
    }

    private checkValue (
        versions: VersionSet, prefix: readonly string[], primitive: boolean, localScopes?: ReadonlyMap<string, BoundScopeFieldIR>,
        seen = new Set<string>()
    ): boolean {
        if (versions.size === 0) return false
        const pending = new VersionPathStack()
        const active = new Set<string>()
        pending.push(versions, prefix)
        for (let step = pending.pop(); step != null; step = pending.pop()) {
            if ('completedKey' in step) {
                active.delete(step.completedKey)
                seen.add(step.completedKey)
                continue
            }
            const { id, path } = step
            const key = id + '|' + pathToKey(path)
            if (seen.has(key)) continue
            if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || active.has(key) || !pending.enter(id, key)) return false
            active.add(key)
            const node = this.nodes.get(id)
            if (node?.kind === 'copy') {
                if (!primitive && node.structPaths?.has(pathToKey(path)) === true) continue
                pending.push(node.from, path)
            } else if (node?.kind === 'call_return' && node.body.size > 0) pending.push(node.body, path)
            // Versions include cells and unknown values. An absent branch
            // either supplies a primitive or cannot return this output.
            else if (node?.kind === 'branch_join' && node.unmodeledAlternative !== true) {
                for (const branch of node.branches) pending.push(branch, path)
            } else if (node?.kind === 'param' && (localScopes != null || this.payloadParameters.has(id))) {
                const scope = localScopes?.get(node.scopeKey)
                // This proof covers the indexed workspace. Unbound formals remain open.
                if (!this.payloadParameters.has(id) && (scope == null || scope.hasCallerWorkspaceMutation || scope.isScriptGlobal)) return false
                const args = this.paramIncomingArgs.get(id)
                if (args == null || args.size === 0) {
                    if (!this.primitiveArguments.has(id)) return false
                } else pending.push(args, path)
            } else if (node?.kind === 'project') pending.push(node.base, [...node.prefix, ...path])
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
                pending.push(field, path.slice(1))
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
                    pending.push(node.rhs, path.slice(node.path.length))
                } else if (!isPathPrefix(path, node.path)) pending.push(node.prev, path)
                else if (primitive) return false
            } else if (node?.kind === 'dynamic_write' && !pathScopeOverlaps(node.pathScope, path)) {
                pending.push(node.prev, path)
            } else if (!primitive && node?.kind === 'unknown' && node.elementTransfer === 'read' && node.inputVersions.size > 0) {
                pending.push(node.inputVersions, ['{}', ...path])
            } else if (!primitive && node?.kind === 'unknown' && node.cell != null && path[0] === '{}') {
                for (const slot of node.cell.slots) pending.push(slot, path.slice(1))
            } else if (node?.kind === 'unknown' && node.container != null && path.length === 0) {
                // Parenthesis indexing preserves the class of an array.
                pending.push(node.container, [])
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
    resolveConstructors (scopes: ReadonlyMap<string, BoundScopeFieldIR>): void {
        // All arguments are bound. Share completed non-cell proofs only
        // within this pass. An incomplete walk cannot validate its parent.
        this.finalScopes = scopes
        const nonCell = new Set<string>()
        for (const [id, node] of this.nodes) {
            if (node.kind !== 'struct_literal' || node.shape !== 'unknown_cell' || node.checkAtCall == null) continue
            if (!node.checkAtCall.every(k => {
                const ids = node.fields.get(k)
                return ids != null && (ids.size === 0 || this.checkValue(ids, [], false, scopes, nonCell))
            })) continue
            this.nodes.set(id, { ...node, shape: 'scalar' })
            const taints = this.nodeTaints.get(id)
            if (taints != null) this.nodeTaints.set(id, taints.filter(t => t.kind !== 'non_scalar_indexing' || t.range !== node.range))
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
                for (const b of node.body) {
                    this.addEdge(b, node.id)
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
        seen?: Set<string>
    ): 'always' | 'conditional' | 'never' | 'unknown' {
        return this.getPathPresence(vs, [key], seen)
    }

    getPathPresence (
        vs: VersionSet,
        path: readonly string[],
        seen?: Set<string>
    ): 'always' | 'conditional' | 'never' | 'unknown' {
        const inProgress = seen ?? new Set<string>()
        return this.getPathPresenceInner(vs, path, inProgress, new Map()).val
    }

    private getPathPresenceInner (
        vs: VersionSet,
        path: readonly string[],
        inProgress: Set<string>,
        activeNodeCounts: Map<VersionId, number>,
        witnessOnly = false
    ): { readonly val: 'always' | 'conditional' | 'never' | 'unknown', readonly hitCycle: boolean } {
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
        const nodeOutcomes: Array<'always' | 'conditional' | 'never' | 'unknown'> = []
        let anyCycle = false
        for (const id of vs) {
            const memoKey = (witnessOnly ? 'witness:' : '') + `${id}|${pathKey}`
            const cached = this.pathPresenceMemo.get(memoKey)
            if (cached != null) {
                nodeOutcomes.push(cached)
                continue
            }
            const curStackCount = activeNodeCounts.get(id) ?? 0
            if (inProgress.has(memoKey) || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
                nodeOutcomes.push('unknown')
                anyCycle = true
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
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind)
            ) === true) {
                this.pathPresenceMemo.set(memoKey, 'unknown')
                nodeOutcomes.push('unknown')
                continue
            }

            inProgress.add(memoKey)
            activeNodeCounts.set(id, curStackCount + 1)
            let nodeVal: 'always' | 'conditional' | 'never' | 'unknown' = 'unknown'
            let nodeCycle = false
            try {
                switch (node.kind) {
                    case 'struct_literal': {
                        if (node.shape !== 'scalar') {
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
                            const sub = this.getPathPresenceInner(child, path.slice(1), inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, path) || isPathPrefix(path, node.path)) {
                            nodeVal = 'always'
                        } else if (isPathPrefix(node.path, path)) {
                            const sub = this.getPathPresenceInner(node.rhs, path.slice(node.path.length), inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            const sub = this.getPathPresenceInner(node.prev, path, inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, path)) {
                            nodeVal = 'never'
                        } else {
                            const sub = this.getPathPresenceInner(node.prev, path, inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'copy': {
                        const sub = this.getPathPresenceInner(node.from, path, inProgress, activeNodeCounts, witnessOnly)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'project': {
                        const sub = this.getPathPresenceInner(node.base, [...node.prefix, ...path], inProgress, activeNodeCounts, witnessOnly)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'call_return': {
                        const sub = this.getPathPresenceInner(node.body, path, inProgress, activeNodeCounts, witnessOnly)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'branch_join': {
                        const brOutcomes: Array<'always' | 'conditional' | 'never' | 'unknown'> = []
                        for (const br of node.branches) {
                            const sub = this.getPathPresenceInner(br, path, inProgress, activeNodeCounts, witnessOnly)
                            brOutcomes.push(sub.val)
                            if (sub.hitCycle) {
                                nodeCycle = true
                            }
                        }
                        if (node.hasAbsentBranch === true) {
                            brOutcomes.push('never')
                        }
                        nodeVal = combineOutcomes(brOutcomes)
                        break
                    }
                    case 'merge': {
                        const topKey = path[0]
                        const dTopRes = this.getPathPresenceInner(node.dst, [topKey], inProgress, activeNodeCounts)
                        const sTopRes = this.getPathPresenceInner(node.src, [topKey], inProgress, activeNodeCounts)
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
                                const sub = this.getPathPresenceInner(primary, path, inProgress, activeNodeCounts, witnessOnly)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (pTop === 'never') {
                                const sub = this.getPathPresenceInner(secondary, path, inProgress, activeNodeCounts, witnessOnly)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (pTop === 'conditional') {
                                const subP = this.getPathPresenceInner(primary, path, inProgress, activeNodeCounts, witnessOnly)
                                const subS = this.getPathPresenceInner(secondary, path, inProgress, activeNodeCounts, witnessOnly)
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
                            const sub = this.getPathPresenceInner(node.init, path, inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            nodeVal = 'unknown'
                        }
                        break
                    }
                    case 'param': {
                        const incoming = this.paramIncomingArgs.get(node.id)
                        if (incoming != null && incoming.size > 0) {
                            const sub = this.getPathPresenceInner(incoming, path, inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            nodeVal = 'unknown'
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill':
                    case 'dynamic_project':
                        nodeVal = 'unknown'
                        break
                    case 'unknown':
                        if (node.cell != null || node.payload != null) {
                            const sub = this.getPathPresenceInner(node.payload ?? node.inputVersions, path, inProgress, activeNodeCounts, witnessOnly)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else nodeVal = node.numericProduct === true ? 'never' : 'unknown'
                        break
                }
            } finally {
                inProgress.delete(memoKey)
                popActiveNode(activeNodeCounts, id, curStackCount)
            }
            if (!nodeCycle) {
                this.pathPresenceMemo.set(memoKey, nodeVal)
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
            let remaining = MAX_SHAPE_FIELDS
            for (const prefix of paths) {
                if (remaining === 0) break
                if (prefix.length >= MAX_TRAVERSAL_PREFIX_DEPTH) continue
                const keys = this.collectKnownTopLevelKeys(source, prefix)
                for (const key of keys.keys) {
                    // A partial object can still have individually proven members.
                    if (!keys.isComplete) {
                        const proof = this.getPathPresenceInner(source, [...prefix, key], new Set(), new Map(), true)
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

    hasParamDependency (vs: VersionSet): boolean {
        const seen = new Set<VersionId>()
        const stack: VersionId[] = [...vs]
        while (stack.length > 0) {
            const id = stack.pop() as VersionId
            if (seen.has(id)) {
                continue
            }
            seen.add(id)
            const node = this.nodes.get(id)
            if (node == null) {
                continue
            }
            switch (node.kind) {
                case 'param':
                    return true
                case 'copy':
                    for (const dep of node.from) stack.push(dep)
                    break
                case 'project':
                case 'dynamic_project':
                    for (const dep of node.base) stack.push(dep)
                    break
                case 'write':
                    for (const dep of node.prev) stack.push(dep)
                    for (const dep of node.rhs) stack.push(dep)
                    break
                case 'kill':
                case 'dynamic_kill':
                    for (const dep of node.prev) stack.push(dep)
                    break
                case 'dynamic_write':
                    for (const dep of node.prev) stack.push(dep)
                    for (const dep of node.sourceVersions) stack.push(dep)
                    break
                case 'struct_literal':
                    for (const fv of node.fields.values()) {
                        for (const dep of fv) stack.push(dep)
                    }
                    break
                case 'call_return':
                    for (const dep of node.body) stack.push(dep)
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const dep of br) stack.push(dep)
                    }
                    break
                case 'merge':
                    for (const dep of node.dst) stack.push(dep)
                    for (const dep of node.src) stack.push(dep)
                    break
                case 'persistent':
                    if (node.mode === 'mutated') return true
                    for (const dep of node.init) stack.push(dep)
                    break
                case 'unknown':
                    if (node.missingNamesSource != null) {
                        for (const dep of node.missingNamesSource.dst) stack.push(dep)
                        for (const dep of node.missingNamesSource.src) stack.push(dep)
                    }
                    if (node.originClass !== 'independent_external_api') {
                        for (const dep of node.inputVersions) stack.push(dep)
                    }
                    break
            }
        }
        return false
    }

    missingFieldNames (src: VersionSet, dst: VersionSet): string[] | undefined {
        if (src.size === 0 || dst.size === 0 || this.hasParamDependency(src) || this.hasParamDependency(dst)) return
        const source = this.collectKnownTopLevelKeys(src)
        if (!source.isComplete) return
        const missing: string[] = []
        for (const key of source.keys) {
            const presence = this.getTopLevelKeyPresence(dst, key)
            if (presence === 'always') continue
            if (presence !== 'never' || this.getTopLevelKeyPresence(src, key) !== 'always') return
            missing.push(key)
        }
        return missing
    }

    collectKnownTopLevelKeys (
        vs: VersionSet,
        prefix: readonly string[] = [],
        seen?: Set<string>
    ): { readonly keys: Set<string>, readonly isComplete: boolean } {
        const inProgress = seen ?? new Set<string>()
        const res = this.collectKnownTopLevelKeysInner(vs, prefix, inProgress, new Map())
        return { keys: new Set(res.keys), isComplete: res.isComplete }
    }

    private collectKnownTopLevelKeysInner (
        vs: VersionSet,
        prefix: readonly string[],
        inProgress: Set<string>,
        activeNodeCounts: Map<VersionId, number>
    ): { readonly keys: Set<string>, readonly isComplete: boolean, readonly hitCycle: boolean } {
        if (prefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            return { keys: new Set(), isComplete: false, hitCycle: true }
        }
        const keys = new Set<string>()
        let isComplete = true
        let anyCycle = false
        const prefixKey = pathToKey(prefix)

        for (const id of vs) {
            const visitKey = `${id}|${prefixKey}`
            const cached = this.knownKeysMemo.get(visitKey)
            if (cached != null) {
                for (const k of cached.keys) {
                    keys.add(k)
                }
                if (!cached.isComplete) {
                    isComplete = false
                }
                continue
            }
            const curStackCount = activeNodeCounts.get(id) ?? 0
            if (inProgress.has(visitKey) || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
                isComplete = false
                anyCycle = true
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
                PRODUCER_PRESENCE_TAINT_KINDS.has(t.kind)
            ) === true) {
                nodeComplete = false
            }

            inProgress.add(visitKey)
            activeNodeCounts.set(id, curStackCount + 1)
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
                        if (node.shape !== 'scalar') {
                            nodeComplete = false
                        }
                        if (prefix.length === 0) {
                            for (const k of node.fields.keys()) {
                                nodeKeys.add(k)
                            }
                        } else {
                            const child = node.fields.get(prefix[0])
                            if (child != null && child.size > 0) {
                                mergeSub(this.collectKnownTopLevelKeysInner(child, prefix.slice(1), inProgress, activeNodeCounts))
                            }
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, prefix)) {
                            mergeSub(this.collectKnownTopLevelKeysInner(node.rhs, [], inProgress, activeNodeCounts))
                        } else if (isPathPrefix(node.path, prefix)) {
                            mergeSub(this.collectKnownTopLevelKeysInner(node.rhs, prefix.slice(node.path.length), inProgress, activeNodeCounts))
                        } else if (isPathPrefix(prefix, node.path)) {
                            mergeSub(this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts))
                            const rel = node.path.slice(prefix.length)
                            if (rel.length > 0) {
                                nodeKeys.add(rel[0])
                            }
                        } else {
                            mergeSub(this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts))
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, prefix)) {
                            // Killed completely
                        } else if (isPathPrefix(prefix, node.path)) {
                            const rel = node.path.slice(prefix.length)
                            const prevSub = this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts)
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
                            mergeSub(this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts))
                        }
                        break
                    }
                    case 'copy':
                        mergeSub(this.collectKnownTopLevelKeysInner(node.from, prefix, inProgress, activeNodeCounts))
                        break
                    case 'project':
                        mergeSub(this.collectKnownTopLevelKeysInner(node.base, [...node.prefix, ...prefix], inProgress, activeNodeCounts))
                        break
                    case 'call_return':
                        mergeSub(this.collectKnownTopLevelKeysInner(node.body, prefix, inProgress, activeNodeCounts))
                        break
                    case 'branch_join':
                        for (const br of node.branches) {
                            mergeSub(this.collectKnownTopLevelKeysInner(br, prefix, inProgress, activeNodeCounts))
                        }
                        break
                    case 'merge': {
                        if (prefix.length === 0) {
                            mergeSub(this.collectKnownTopLevelKeysInner(node.dst, [], inProgress, activeNodeCounts))
                            mergeSub(this.collectKnownTopLevelKeysInner(node.src, [], inProgress, activeNodeCounts))
                        } else {
                            const k = prefix[0]
                            const { primary, secondary } = getMergePrecedence(node)
                            const pP = this.getTopLevelKeyPresence(primary, k)
                            if (pP !== 'never') {
                                mergeSub(this.collectKnownTopLevelKeysInner(primary, prefix, inProgress, activeNodeCounts))
                            }
                            if (pP !== 'always') {
                                mergeSub(this.collectKnownTopLevelKeysInner(secondary, prefix, inProgress, activeNodeCounts))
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
                        mergeSub(this.collectKnownTopLevelKeysInner(node.init, prefix, inProgress, activeNodeCounts))
                        break
                    case 'param': {
                        const incoming = this.paramIncomingArgs.get(node.id)
                        if (incoming != null && incoming.size > 0) {
                            mergeSub(this.collectKnownTopLevelKeysInner(incoming, prefix, inProgress, activeNodeCounts))
                        } else {
                            nodeComplete = false
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill':
                    case 'dynamic_project':
                        nodeComplete = false
                        if (node.kind !== 'dynamic_project') {
                            mergeSub(this.collectKnownTopLevelKeysInner(node.prev, prefix, inProgress, activeNodeCounts))
                        }
                        break
                    case 'unknown':
                        if (node.cell != null || node.payload != null) mergeSub(this.collectKnownTopLevelKeysInner(node.payload ?? node.inputVersions, prefix, inProgress, activeNodeCounts))
                        else nodeComplete = nodeComplete && node.numericProduct === true
                        break
                }
            } finally {
                inProgress.delete(visitKey)
                popActiveNode(activeNodeCounts, id, curStackCount)
            }

            if (!nodeCycle) {
                this.knownKeysMemo.set(visitKey, { keys: nodeKeys, isComplete: nodeComplete })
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

    canProjectAsNonScalar (baseSet: VersionSet, prefix: readonly string[]): boolean {
        const stack = new VersionPathStack()
        const inProgress = new Set<string>()
        stack.push(baseSet, prefix)
        for (let step = stack.pop(); step != null; step = stack.pop()) {
            if ('completedKey' in step) {
                // Only a fully checked subtree can establish a scalar result.
                inProgress.delete(step.completedKey)
                this.projectNonScalarFalseMemo.add(step.completedKey)
                continue
            }

            const { id, path } = step
            if (path.length === 0 || path.length > MAX_TRAVERSAL_PREFIX_DEPTH) return true
            const key = `${id}|${pathToKey(path)}`
            if (this.projectNonScalarFalseMemo.has(key)) continue
            const node = this.nodes.get(id)
            if (node == null) continue
            if (inProgress.has(key) || !stack.enter(id, key)) return true
            inProgress.add(key)

            switch (node.kind) {
                case 'struct_literal': {
                    if (node.shape !== 'scalar') return true
                    const child = node.fields.get(path[0])
                    if (child != null) stack.push(child, path.slice(1))
                    break
                }
                case 'write':
                    if (isPathPrefix(node.path, path)) {
                        stack.push(node.rhs, path.slice(node.path.length))
                    } else if (isPathPrefix(path, node.path)) {
                        return true
                    } else {
                        stack.push(node.prev, path)
                    }
                    break
                case 'kill':
                    if (isPathPrefix(node.path, path)) break
                    if (isPathPrefix(path, node.path)) return true
                    stack.push(node.prev, path)
                    break
                case 'copy':
                    stack.push(node.from, path)
                    break
                case 'project':
                    stack.push(node.base, [...node.prefix, ...path])
                    break
                case 'call_return':
                    stack.push(node.body, path)
                    break
                case 'branch_join':
                    for (let i = node.branches.length - 1; i >= 0; i--) stack.push(node.branches[i], path)
                    break
                case 'merge':
                    // Symbolic summaries are still being built. Check both inputs independently of caller order.
                    stack.push(node.src, path)
                    stack.push(node.dst, path)
                    break
                case 'persistent':
                    if (node.mode === 'mutated') return true
                    stack.push(node.init, path)
                    break
                case 'dynamic_write':
                    if (pathScopeOverlaps(node.pathScope, path)) return true
                    stack.push(node.prev, path)
                    break
                case 'param':
                case 'dynamic_kill':
                case 'dynamic_project':
                case 'unknown':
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
                if (anyChanged) {
                    resolvedShape = node.checkAtCall?.every(k => {
                        const value = nextFields.get(k)
                        return value != null && (value.size === 0 || this.isNonCellValue(value))
                    }) === true
                    res = new Set([this.addNode({
                        ...node, id: this.allocId('sl_i'), fields: nextFields, shape: resolvedShape ? 'scalar' : node.shape
                    })])
                }
                break
            }
            case 'call_return': {
                const b = yield * bindInputs(node.body)
                if (b.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('ret_i'), callSiteId: `${callSiteId}>${node.callSiteId}`, body: b.set })])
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
                                res = slot
                                break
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
                        const payload = node.payload == null ? undefined : (yield * bindInputs(node.payload)).set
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

// ============================================================================
// Workspace Field-Path Analyzer
// ============================================================================

type EmptyNumericState = 'exact' | 'absent'

/** Owns field-version bindings separately from definite assignment, empty-numeric, and unmodeled-loop facts using copy-on-write maps. */
class FieldVarEnv {
    private versions: Map<string, VersionSet>
    private assigned: Set<string>
    private emptyNumeric: Map<string, EmptyNumericState>
    private unmodeledLoopInputs: Map<string, VersionSet>
    private versionsShared: boolean
    private assignedShared: boolean
    private emptyNumericShared: boolean
    private unmodeledLoopInputsShared: boolean

    private constructor (
        versions: Map<string, VersionSet>,
        assigned: Set<string>,
        emptyNumeric: Map<string, EmptyNumericState>,
        unmodeledLoopInputs: Map<string, VersionSet>,
        versionsShared = false,
        assignedShared = false,
        emptyNumericShared = false,
        unmodeledLoopInputsShared = false
    ) {
        this.versions = versions
        this.assigned = assigned
        this.emptyNumeric = emptyNumeric
        this.unmodeledLoopInputs = unmodeledLoopInputs
        this.versionsShared = versionsShared
        this.assignedShared = assignedShared
        this.emptyNumericShared = emptyNumericShared
        this.unmodeledLoopInputsShared = unmodeledLoopInputsShared
    }

    static empty (): FieldVarEnv {
        return new FieldVarEnv(new Map(), new Set(), new Map(), new Map())
    }

    static fromParts (
        versions: Map<string, VersionSet>,
        assigned: Set<string>,
        emptyNumeric: Map<string, EmptyNumericState> = new Map(),
        unmodeledLoopInputs: Map<string, VersionSet> = new Map()
    ): FieldVarEnv {
        return new FieldVarEnv(versions, assigned, emptyNumeric, unmodeledLoopInputs)
    }

    clone (): FieldVarEnv {
        this.versionsShared = true
        this.assignedShared = true
        this.emptyNumericShared = true
        this.unmodeledLoopInputsShared = true
        return new FieldVarEnv(
            this.versions,
            this.assigned,
            this.emptyNumeric,
            this.unmodeledLoopInputs,
            true,
            true,
            true,
            true
        )
    }

    private ensureOwnVersions (): Map<string, VersionSet> {
        if (this.versionsShared) {
            this.versions = new Map(this.versions)
            this.versionsShared = false
        }
        return this.versions
    }

    private ensureOwnAssigned (): Set<string> {
        if (this.assignedShared) {
            this.assigned = new Set(this.assigned)
            this.assignedShared = false
        }
        return this.assigned
    }

    private ensureOwnEmptyNumeric (): Map<string, EmptyNumericState> {
        if (this.emptyNumericShared) {
            this.emptyNumeric = new Map(this.emptyNumeric)
            this.emptyNumericShared = false
        }
        return this.emptyNumeric
    }

    private ensureOwnUnmodeledLoopInputs (): Map<string, VersionSet> {
        if (this.unmodeledLoopInputsShared) {
            this.unmodeledLoopInputs = new Map(this.unmodeledLoopInputs)
            this.unmodeledLoopInputsShared = false
        }
        return this.unmodeledLoopInputs
    }

    getVersions (name: string): VersionSet | undefined {
        return this.versions.get(name)
    }

    hasVersions (name: string): boolean {
        return this.versions.has(name)
    }

    getEmptyNumeric (name: string): EmptyNumericState | undefined {
        return this.emptyNumeric.get(name)
    }

    emptyNumericKeys (): IterableIterator<string> {
        return this.emptyNumeric.keys()
    }

    deleteEmptyNumeric (name: string): void {
        if (this.emptyNumeric.has(name)) {
            this.ensureOwnEmptyNumeric().delete(name)
        }
    }

    getUnmodeledLoopInputs (name: string): VersionSet | undefined {
        return this.unmodeledLoopInputs.get(name)
    }

    unmodeledLoopInputKeys (): IterableIterator<string> {
        return this.unmodeledLoopInputs.keys()
    }

    deleteUnmodeledLoopInputs (name: string): void {
        if (this.unmodeledLoopInputs.has(name)) {
            this.ensureOwnUnmodeledLoopInputs().delete(name)
        }
    }

    isDefinitelyAssigned (name: string): boolean {
        return this.assigned.has(name)
    }

    hasBinding (name: string): boolean {
        return this.versions.has(name) || this.assigned.has(name)
    }

    versionKeys (): IterableIterator<string> {
        return this.versions.keys()
    }

    versionEntries (): IterableIterator<[string, VersionSet]> {
        return this.versions.entries()
    }

    assignedCount (): number {
        return this.assigned.size
    }

    assignedNames (): ReadonlySet<string> {
        return this.assigned
    }

    /** Records a definite variable value, clearing struct versions when the value is non-struct. */
    assign (name: string, versions: VersionSet | null, emptyState?: EmptyNumericState, unmodeledInputs?: VersionSet): void {
        if (!this.assigned.has(name)) {
            this.ensureOwnAssigned().add(name)
        }
        if (versions != null && versions.size > 0) {
            this.ensureOwnVersions().set(name, versions)
        } else if (this.versions.has(name)) {
            this.ensureOwnVersions().delete(name)
        }
        if (emptyState != null) {
            this.ensureOwnEmptyNumeric().set(name, emptyState)
        } else if (this.emptyNumeric.has(name)) {
            this.ensureOwnEmptyNumeric().delete(name)
        }
        if (unmodeledInputs != null && unmodeledInputs.size > 0) {
            this.ensureOwnUnmodeledLoopInputs().set(name, unmodeledInputs)
        } else if (this.unmodeledLoopInputs.has(name)) {
            this.ensureOwnUnmodeledLoopInputs().delete(name)
        }
    }

    /** Sets field versions for an existing dynamic mutation result without changing assignment status. */
    replaceVersions (name: string, versions: VersionSet): void {
        this.ensureOwnVersions().set(name, versions)
        this.deleteEmptyNumeric(name)
        this.deleteUnmodeledLoopInputs(name)
    }

    /** Removes both assignment knowledge and struct versions (explicit clear or shadowing). */
    clear (name: string): void {
        if (this.versions.has(name)) {
            this.ensureOwnVersions().delete(name)
        }
        if (this.assigned.has(name)) {
            this.ensureOwnAssigned().delete(name)
        }
        this.deleteEmptyNumeric(name)
        this.deleteUnmodeledLoopInputs(name)
    }

    /** Discards definite assignment facts when workspace-wide mutation may remove locals. */
    clearAllAssigned (): void {
        if (this.assigned.size > 0) {
            this.assigned = new Set()
            this.assignedShared = false
        }
        if (this.emptyNumeric.size > 0) {
            this.emptyNumeric = new Map()
            this.emptyNumericShared = false
        }
        if (this.unmodeledLoopInputs.size > 0) {
            this.unmodeledLoopInputs = new Map()
            this.unmodeledLoopInputsShared = false
        }
    }

    /** Records an unknown loop variable binding on an unmodeled serial `for` exit. */
    clearLoopVar (name: string): void {
        this.assign(name, null)
    }

    /** Records a proven empty numeric loop variable binding on a zero-visit serial `for` exit. */
    bindEmptyLoopVar (name: string): void {
        this.assign(name, null, 'exact')
    }

    /** Records the header versions that fed an unmodeled serial `for` loop element. */
    bindUnmodeledLoopVar (name: string, inputs: VersionSet): void {
        this.assign(name, null, undefined, inputs)
    }

    /** Binds a caught exception object without inheriting any prior struct value. */
    bindCatchVar (name: string): void {
        this.assign(name, null)
    }
}

function proveExactScalarStructNode (graph: VersionGraph, rootId: VersionId, proven: Set<VersionId>): boolean {
    const visiting = new Set<VersionId>()
    const stack: Array<{ readonly id: VersionId, readonly leaving: boolean }> = [{ id: rootId, leaving: false }]
    for (let frame = stack.pop(); frame != null; frame = stack.pop()) {
        const { id, leaving } = frame
        if (leaving) {
            visiting.delete(id)
            proven.add(id)
            continue
        }
        if (proven.has(id)) {
            continue
        }
        if (visiting.has(id) || (graph.nodeTaints.get(id)?.length ?? 0) > 0) {
            return false
        }
        const node = graph.nodes.get(id)
        if (node == null) {
            return false
        }
        switch (node.kind) {
            case 'struct_literal':
                if (node.shape !== 'scalar') {
                    return false
                }
                proven.add(id)
                break
            case 'copy':
                if (node.from.size === 0) {
                    return false
                }
                visiting.add(id)
                stack.push({ id, leaving: true })
                for (const parentId of node.from) {
                    stack.push({ id: parentId, leaving: false })
                }
                break
            case 'branch_join':
                if (node.hasAbsentBranch === true || node.branches.length === 0) {
                    return false
                }
                visiting.add(id)
                stack.push({ id, leaving: true })
                for (const branch of node.branches) {
                    if (branch.size === 0) {
                        return false
                    }
                    for (const parentId of branch) {
                        stack.push({ id: parentId, leaving: false })
                    }
                }
                break
            case 'write':
                // Only ordinary dotted writes preserve scalarity of an already-proven scalar struct.
                if (
                    (node.occurrence.syntaxKind !== 'dotted_write' && node.occurrence.syntaxKind !== 'helper_write') ||
                    node.prev.size === 0
                ) {
                    return false
                }
                visiting.add(id)
                stack.push({ id, leaving: true })
                for (const parentId of node.prev) {
                    stack.push({ id: parentId, leaving: false })
                }
                break
            default:
                return false
        }
    }
    return proven.has(rootId)
}

function resolveExactScalarStructValue (graph: VersionGraph, versions: VersionSet): VersionSet | null {
    if (versions.size === 0) {
        return null
    }
    const proven = new Set<VersionId>()
    for (const id of versions) {
        if (!proveExactScalarStructNode(graph, id, proven)) {
            return null
        }
    }
    return versions
}

function containsAbsentBranch (graph: VersionGraph, versions: VersionSet): boolean {
    const seen = new Set<VersionId>()
    const stack = Array.from(versions)
    for (let id = stack.pop(); id != null; id = stack.pop()) {
        if (seen.has(id)) {
            continue
        }
        seen.add(id)
        const node = graph.nodes.get(id)
        if (node == null) {
            continue
        }
        if (node.kind === 'copy') {
            for (const parentId of node.from) {
                stack.push(parentId)
            }
        } else if (node.kind === 'write') {
            for (const parentId of node.prev) {
                stack.push(parentId)
            }
        } else if (node.kind === 'branch_join') {
            if (node.hasAbsentBranch === true) {
                return true
            }
            for (const branch of node.branches) {
                for (const parentId of branch) {
                    stack.push(parentId)
                }
            }
        }
    }
    return false
}

function collectNonAbsentScalarBranches (
    graph: VersionGraph,
    versions: VersionSet,
    visiting: Set<VersionId>,
    okIds: Set<VersionId>,
    proven: Set<VersionId>,
    out: VersionSet[]
): boolean {
    if (versions.size === 0) {
        return false
    }
    const pushUnique = (vs: VersionSet): void => {
        if (!out.some(existing => setsEqual(existing, vs))) {
            out.push(vs)
        }
    }
    for (const id of versions) {
        if (okIds.has(id)) {
            continue
        }
        if (visiting.has(id) || (graph.nodeTaints.get(id)?.length ?? 0) > 0) {
            return false
        }
        // Keep complete subgraphs intact so shape walks starting at a copy node retain the edge.
        if (!containsAbsentBranch(graph, new Set([id]))) {
            if (!proveExactScalarStructNode(graph, id, proven)) {
                return false
            }
            okIds.add(id)
            pushUnique(new Set([id]))
            continue
        }
        const node = graph.nodes.get(id)
        if (node == null) {
            return false
        }
        switch (node.kind) {
            case 'copy':
                visiting.add(id)
                if (!collectNonAbsentScalarBranches(graph, node.from, visiting, okIds, proven, out)) {
                    visiting.delete(id)
                    return false
                }
                visiting.delete(id)
                okIds.add(id)
                break
            case 'branch_join':
                if (node.branches.length === 0) {
                    return false
                }
                visiting.add(id)
                for (const branch of node.branches) {
                    if (!collectNonAbsentScalarBranches(graph, branch, visiting, okIds, proven, out)) {
                        visiting.delete(id)
                        return false
                    }
                }
                visiting.delete(id)
                okIds.add(id)
                break
            default:
                return false
        }
    }
    return out.length > 0
}

function resolveScalarStructWithoutAbsent (graph: VersionGraph, versions: VersionSet): VersionSet | null {
    const branches: VersionSet[] = []
    if (!collectNonAbsentScalarBranches(graph, versions, new Set(), new Set(), new Set(), branches)) {
        return null
    }
    if (branches.length === 1) {
        return branches[0]
    }
    const joinId = graph.addNode({
        kind: 'branch_join',
        id: graph.allocId('join'),
        branches
    })
    return new Set([joinId])
}

function joinEnvs (envs: readonly FieldVarEnv[], graph: VersionGraph): FieldVarEnv {
    if (envs.length === 0) {
        return FieldVarEnv.empty()
    }
    if (envs.length === 1) {
        return envs[0].clone()
    }
    const joinedAssigned = new Set<string>(envs[0].assignedNames())
    for (let i = 1; i < envs.length; i++) {
        for (const name of joinedAssigned) {
            if (!envs[i].isDefinitelyAssigned(name)) {
                joinedAssigned.delete(name)
            }
        }
    }
    const allVars = new Set<string>()
    for (const e of envs) {
        for (const k of e.versionKeys()) {
            allVars.add(k)
        }
        for (const k of e.emptyNumericKeys()) {
            allVars.add(k)
        }
    }
    const joinedVersions = new Map<string, VersionSet>()
    // A local can be unassigned on one path and primitive on every path
    // where a value exists. Keep the throw edge separate from its value.
    for (const e of envs) {
        for (const name of e.assignedNames()) {
            if (!joinedAssigned.has(name) && !allVars.has(name)) joinedVersions.set(name, new Set())
        }
    }
    const joinedEmptyNumeric = new Map<string, EmptyNumericState>()
    for (const v of allVars) {
        // Fast path: if every incoming env carries the exact same non-empty VersionSet and empty state,
        // reuse it directly instead of allocating a fresh duplicate branch_join node!
        const firstVs = envs[0].getVersions(v)
        const firstEmp = envs[0].getEmptyNumeric(v)
        if (
            firstVs != null &&
            firstVs.size > 0 &&
            envs.every(e => {
                const cur = e.getVersions(v)
                return cur != null && setsEqual(cur, firstVs) && e.getEmptyNumeric(v) === firstEmp
            })
        ) {
            joinedVersions.set(v, firstVs)
            if (firstEmp != null) {
                joinedEmptyNumeric.set(v, firstEmp)
            }
            continue
        }

        const distinctBranches: VersionSet[] = []
        let hasAbsentBranch = false
        let anyBranchHasAbsent = false
        let allAbsentAreEmpty = true
        let allExactEmpty = true
        let hasAnyExactEmpty = false

        const addBranchSet = (bSet: VersionSet): void => {
            if (bSet.size === 0) {
                hasAbsentBranch = true
                anyBranchHasAbsent = true
                return
            }
            // Retain nested branch_join nodes directly so intermediate join identity and node-local
            // taints (try_catch_ambiguous, loop_carried_taint) are never bypassed or discarded;
            // convergence signatures normalize nested joins read-only instead.
            if (!distinctBranches.some(b => setsEqual(b, bSet))) {
                distinctBranches.push(bSet)
            }
        }

        for (const e of envs) {
            const vs = e.getVersions(v)
            const emp = e.getEmptyNumeric(v)
            if (vs == null || vs.size === 0) {
                hasAbsentBranch = true
                anyBranchHasAbsent = true
                if (emp === 'exact') {
                    hasAnyExactEmpty = true
                } else {
                    allExactEmpty = false
                    allAbsentAreEmpty = false
                }
            } else {
                allExactEmpty = false
                if (containsAbsentBranch(graph, vs)) {
                    anyBranchHasAbsent = true
                    if (emp !== 'absent') {
                        allAbsentAreEmpty = false
                    }
                }
                addBranchSet(vs)
            }
        }
        if (distinctBranches.length === 1 && !hasAbsentBranch) {
            joinedVersions.set(v, distinctBranches[0])
            if (anyBranchHasAbsent && allAbsentAreEmpty) {
                joinedEmptyNumeric.set(v, 'absent')
            }
        } else if (distinctBranches.length > 0) {
            const joinId = graph.addNode({
                kind: 'branch_join',
                id: graph.allocId('join'),
                branches: distinctBranches,
                hasAbsentBranch: hasAbsentBranch || undefined,
                unmodeledAlternative: (hasAbsentBranch && envs.some(e => e.getUnmodeledLoopInputs(v) != null)) || undefined
            })
            joinedVersions.set(v, new Set([joinId]))
            if (anyBranchHasAbsent && allAbsentAreEmpty) {
                joinedEmptyNumeric.set(v, 'absent')
            }
        } else if (allExactEmpty && hasAnyExactEmpty) {
            joinedEmptyNumeric.set(v, 'exact')
        } else if (envs.some(e => e.getVersions(v)?.size === 0)) {
            joinedVersions.set(v, new Set())
        }
    }
    const joinedUnmodeledLoopInputs = new Map<string, VersionSet>()
    const unmodeledVars = new Set<string>()
    for (const e of envs) {
        for (const k of e.unmodeledLoopInputKeys()) {
            unmodeledVars.add(k)
        }
    }
    for (const v of unmodeledVars) {
        let merged: Set<VersionId> | null = null
        for (const e of envs) {
            const inputs = e.getUnmodeledLoopInputs(v)
            if (inputs != null && inputs.size > 0) {
                if (merged == null) {
                    merged = new Set(inputs)
                } else {
                    for (const id of inputs) {
                        merged.add(id)
                    }
                }
            }
        }
        if (merged != null && merged.size > 0) {
            joinedUnmodeledLoopInputs.set(v, merged)
        }
    }
    return FieldVarEnv.fromParts(joinedVersions, joinedAssigned, joinedEmptyNumeric, joinedUnmodeledLoopInputs)
}

interface ScopeLoopRuntime {
    readonly mandatoryThrow: Error
    readonly iterGraph: VersionGraph
    readonly fieldCalls: FieldCallAnalysis
    readonly evalExpr: (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv) => VersionSet
    readonly evalEmptyNumericKind: (expr: FieldExpr, curEnv: FieldVarEnv) => EmptyNumericState | undefined
    readonly evalLogicalExpr: (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv) => LogicalOutcome
    readonly execStmts: (
        stmts: readonly FieldStmt[],
        startEnv: FieldVarEnv,
        conditional: boolean,
        captureThrowPoints: boolean
    ) => FieldBlockExecutionResult<FieldVarEnv>
    readonly computeEnvVarSig: (vs: VersionSet | undefined) => { readonly sig: string, readonly truncated: boolean }
    readonly hasWorkspaceUnrollBudget: () => boolean
    readonly consumeWorkspaceUnrollStep: () => void
}

/** Owns per-invocation key substitutions, handler destinations, loop counters, and loop runner wiring. */
class ScopeExecutionState {
    private static readonly MAX_LOOP_ITERS = 4
    activeKeySubst: ReadonlyMap<string, KeyLiteralItem> | null
    activeLambdaParams: ReadonlySet<string> = new Set()
    readonly scalarCounters = new Set<string>()
    activeEnforcingIsfields: ReadonlySet<FieldExpr> | null = null
    activeEnforcedVisits: RecordedAccessVisit[] | null = null
    activeThrowEnvs: FieldVarEnv[] | null = null
    readonly specializedKeyParamNames: Set<string>
    private readonly keyListParamNames: ReadonlySet<string>
    private readonly outputParamSet: ReadonlySet<string>
    private readonly suffixMentionIndexes = new Map<readonly FieldStmt[], SuffixVarMentionIndex>()
    private scopeUnrollSteps = 0
    private scopeLoopIters = 0

    constructor (
        private readonly sc: BoundScopeFieldIR,
        initialKeySubst: ReadonlyMap<string, KeyLiteralItem> | null,
        private readonly keyListSubst: ReadonlyMap<string, readonly KeyLiteralItem[]> | null,
        private readonly isUnspecializedLocalHelper: boolean
    ) {
        this.activeKeySubst = initialKeySubst
        this.specializedKeyParamNames = new Set<string>(
            isUnspecializedLocalHelper
                ? sc.keyParamIndices
                    .map(idx => sc.inputParams[idx])
                    .filter((n): n is string => n != null)
                : []
        )
        this.outputParamSet = new Set(sc.outputParams.filter((name): name is string => name != null))
        this.keyListParamNames = new Set(
            sc.keyListParamIndices
                .map(index => sc.inputParams[index])
                .filter((name): name is string => name != null)
        )
    }

    hasLaterMention (stmts: readonly FieldStmt[], statementIndex: number, name: string): boolean {
        let index = this.suffixMentionIndexes.get(stmts)
        if (index == null) {
            index = new SuffixVarMentionIndex(stmts)
            this.suffixMentionIndexes.set(stmts, index)
        }
        return index.hasAfter(statementIndex, name)
    }

    resolveSafeLoopKeyAlias (
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        body: readonly FieldStmt[],
        loopVar: string,
        fieldCalls: FieldCallAnalysis
    ): { readonly aliasVar: string, readonly assignStmtIdx: number, readonly builtinName: 'char' | 'string' } | null {
        const alias = findSafeLoopKeyAlias(body, loopVar, {
            shadowedBuiltins: this.sc.shadowedBuiltins,
            hasWildcardImport: this.sc.hasWildcardImport,
            nestedMutatedVars: this.sc.nestedMutatedVars,
            persistentVars: this.sc.persistentVars,
            globalVars: this.sc.globalVars,
            outputParams: this.sc.outputParams
        })
        if (
            alias == null ||
            this.hasLaterMention(stmts, stmtIdx, alias.aliasVar) ||
            fieldCalls.isBuiltinShadowedInWorkspace(this.sc, alias.builtinName)
        ) {
            return null
        }
        return alias
    }

    withThrowEnvs<R> (throwEnvs: FieldVarEnv[] | null, fn: () => R): R {
        const prev = this.activeThrowEnvs
        this.activeThrowEnvs = throwEnvs
        try {
            return fn()
        } finally {
            this.activeThrowEnvs = prev
        }
    }

    withLambdaParams<R> (params: readonly string[], fn: () => R): R {
        const prevLambdaParams = this.activeLambdaParams
        if (params.length > 0) {
            const nextLambdaParams = new Set(prevLambdaParams)
            for (const p of params) {
                nextLambdaParams.add(p)
            }
            this.activeLambdaParams = nextLambdaParams
        }
        try {
            return this.withThrowEnvs(null, fn)
        } finally {
            this.activeLambdaParams = prevLambdaParams
        }
    }

    withEnforcingIsfields<R> (
        enforcingNodes: ReadonlySet<FieldExpr> | null,
        visits: RecordedAccessVisit[] | null,
        fn: () => R
    ): R {
        const prevEnforcing = this.activeEnforcingIsfields
        const prevVisits = this.activeEnforcedVisits
        this.activeEnforcingIsfields = enforcingNodes != null && enforcingNodes.size > 0 ? enforcingNodes : null
        this.activeEnforcedVisits = visits
        try {
            return fn()
        } finally {
            this.activeEnforcingIsfields = prevEnforcing
            this.activeEnforcedVisits = prevVisits
        }
    }

    private buildKeySubstitution (
        stmt: Extract<FieldStmt, { kind: 'loop' }>,
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        staticKeys: readonly KeyLiteralItem[] | null,
        fieldCalls: FieldCallAnalysis
    ): LoopKeySubstitution | null {
        if (staticKeys == null || staticKeys.length < 1 || stmt.loopVar == null) {
            return null
        }
        const bodyWritten = new Set<string>()
        collectWrittenVarsInStmts(stmt.body, bodyWritten)
        if (
            bodyWritten.has(stmt.loopVar) ||
            !isTrackableLocalVar(this.sc, stmt.loopVar) ||
            this.outputParamSet.has(stmt.loopVar)
        ) {
            return null
        }
        const safeAlias = this.resolveSafeLoopKeyAlias(stmts, stmtIdx, stmt.body, stmt.loopVar, fieldCalls)
        return {
            keys: staticKeys,
            safeAliasVars: safeAlias != null ? [safeAlias.aliasVar] : [],
            withKeySubst: (keyItem, fn) => {
                const iterMap = new Map<string, KeyLiteralItem>(this.activeKeySubst ?? [])
                if (stmt.loopVar != null) {
                    iterMap.set(stmt.loopVar, keyItem)
                }
                if (safeAlias != null) {
                    iterMap.set(safeAlias.aliasVar, keyItem)
                }
                const prevKeySubst = this.activeKeySubst
                this.activeKeySubst = iterMap
                try {
                    return fn()
                } finally {
                    this.activeKeySubst = prevKeySubst
                }
            }
        }
    }

    private withUnspecializedLoopVars<R> (
        stmt: Extract<FieldStmt, { kind: 'loop' }>,
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        fieldCalls: FieldCallAnalysis,
        fn: () => R
    ): R {
        const tempSpecKeyVars: string[] = []
        if (
            this.isUnspecializedLocalHelper &&
            stmt.loopKind === 'for' &&
            stmt.isParfor !== true &&
            stmt.loopVar != null &&
            stmt.iterOrCondExpr?.kind === 'var' &&
            this.keyListParamNames.has(stmt.iterOrCondExpr.name)
        ) {
            if (!this.specializedKeyParamNames.has(stmt.loopVar)) {
                this.specializedKeyParamNames.add(stmt.loopVar)
                tempSpecKeyVars.push(stmt.loopVar)
            }
            const unspecAlias = this.resolveSafeLoopKeyAlias(stmts, stmtIdx, stmt.body, stmt.loopVar, fieldCalls)
            if (unspecAlias != null && !this.specializedKeyParamNames.has(unspecAlias.aliasVar)) {
                this.specializedKeyParamNames.add(unspecAlias.aliasVar)
                tempSpecKeyVars.push(unspecAlias.aliasVar)
            }
        }
        try {
            return fn()
        } finally {
            for (const tv of tempSpecKeyVars) {
                this.specializedKeyParamNames.delete(tv)
            }
        }
    }

    /** Track resets along each arm. A branch-local value need not exist on
     * every path, but each read must follow a reset on its own path. */
    private iterationLocals (stmt: Extract<FieldStmt, { kind: 'loop' }>): Set<string> {
        const locals = new Set<string>()
        if (stmt.loopKind !== 'for' || stmt.loopVar == null || this.sc.hasCallerWorkspaceMutation) return locals
        const written = new Set<string>()
        collectWrittenVarsInStmts(stmt.body, written)
        const carried = new Set<string>()
        const visit = (body: readonly FieldStmt[], fresh: Set<string>): Set<string> => {
            for (const item of body) {
                const reads = new Set<string>()
                if (item.kind === 'branch') {
                    collectVarMentionsInStmts([{ ...item, branches: item.branches.map(b => ({ ...b, body: [] })) }], reads)
                } else if (item.kind === 'loop' && item.loopKind === 'for') {
                    collectVarMentionsInStmts([{ ...item, body: [] }], reads)
                } else collectVarMentionsInStmts([item], reads)
                const prior = [...reads].filter(v => written.has(v) && !fresh.has(v))
                for (const name of prior) carried.add(name)
                if (item.kind === 'branch') {
                    const arms = item.branches.map(b => visit(b.body, new Set(fresh)))
                    if (!item.hasElseOrOtherwise) arms.push(fresh)
                    fresh = new Set([...arms[0]].filter(v => arms.every(arm => arm.has(v))))
                    continue
                }
                if (item.kind === 'loop' && item.loopKind === 'for' && item.loopVar != null) {
                    const inner = visit(item.body, new Set([...fresh, item.loopVar]))
                    // The nested loop may execute zero times.
                    for (const v of fresh) if (!inner.has(v)) fresh.delete(v)
                    continue
                }
                if (item.kind !== 'assign' && item.kind !== 'multi_assign') {
                    const otherWrites = new Set<string>()
                    collectWrittenVarsInStmts([item], otherWrites)
                    for (const name of otherWrites) {
                        fresh.delete(name)
                        carried.add(name)
                    }
                    continue
                }
                for (const target of item.kind === 'assign' ? [item.lhs] : item.targets) {
                    const v = target.kind === 'var' ? target.name : 'rootName' in target ? target.rootName : undefined
                    if (v == null) continue
                    if (!prior.includes(v) && isTrackableLocalVar(this.sc, v) &&
                        (target.kind === 'var' || (target.kind === 'dotted' && fresh.has(v)))) {
                        fresh.add(v)
                        locals.add(v)
                    } else {
                        fresh.delete(v)
                        carried.add(v)
                    }
                }
            }
            return fresh
        }
        visit(stmt.body, new Set([stmt.loopVar]))
        for (const v of carried) locals.delete(v)
        // A straight-line sweep can overwrite a member and then publish
        // a fresh cell. Reject a dependency on any prior iteration, including
        // one carried through an intermediate variable or a second write.
        const defined = new Set([stmt.loopVar])
        const independent = new Set<string>()
        const indexed = new Set<string>()
        for (const item of stmt.body) {
            if (item.kind !== 'assign') return locals
            const lhs = item.lhs
            const slot = lhs.kind === 'indexed' && lhs.indexKind === 'brace' && lhs.staticPrefix.length === 0 &&
                lhs.trailingStatic.length === 0 && !lhs.hasTrailingDynamic && lhs.indexExprs.length === 1 &&
                lhs.indexExprs[0].kind === 'var' && lhs.indexExprs[0].name === stmt.loopVar
            const member = lhs.kind === 'indexed' && lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 &&
                lhs.trailingStatic.length === 1 && !lhs.hasTrailingDynamic && lhs.indexExprs.length === 1 &&
                lhs.indexExprs[0].kind === 'var' && lhs.indexExprs[0].name === stmt.loopVar
            if (lhs.kind !== 'var' && lhs.kind !== 'dotted' && !slot && !member) return locals
            const name = lhs.kind === 'var' ? lhs.name : lhs.rootName
            if (!isTrackableLocalVar(this.sc, name) || (defined.has(name) && !(member && indexed.has(name)))) return locals
            if (member) indexed.add(name)
            const reads = new Set<string>()
            collectVarMentionsInStmts([{ kind: 'expr', expr: item.rhs, range: item.range }], reads)
            for (const v of reads) if ((written.has(v) && !defined.has(v)) || indexed.has(v)) return locals
            if (lhs.kind !== 'var') independent.add(name)
            defined.add(name)
        }
        for (const v of independent) locals.add(v)
        return locals
    }

    private loopWriteScope (stmt: Extract<FieldStmt, { kind: 'loop' }>, name: string): PathScope {
        let prefix: string[] | undefined
        for (const item of stmt.body) {
            const written = new Set<string>()
            collectWrittenVarsInStmts([item], written)
            if (!written.has(name)) continue
            if (item.kind !== 'assign' || item.lhs.kind !== 'dotted' || item.lhs.rootName !== name) return { kind: 'all' }
            const fields = item.lhs.path
            if (prefix == null) prefix = [...fields]
            else while (prefix.length > 0 && !isPathPrefix(prefix, fields)) prefix.pop()
        }
        return prefix != null && prefix.length > 0 ? { kind: 'subtree', path: prefix } : { kind: 'all' }
    }

    private hasLoopEnvChanged (
        prevEnv: FieldVarEnv,
        nextEnv: FieldVarEnv,
        computeEnvVarSig: ScopeLoopRuntime['computeEnvVarSig']
    ): { readonly changed: boolean, readonly hitDepthCap: boolean } {
        let envChanged = prevEnv.assignedCount() !== nextEnv.assignedCount()
        if (!envChanged) {
            for (const name of prevEnv.assignedNames()) {
                if (!nextEnv.isDefinitelyAssigned(name)) {
                    envChanged = true
                    break
                }
            }
        }
        if (!envChanged) {
            const emptyVars = new Set<string>([...prevEnv.emptyNumericKeys(), ...nextEnv.emptyNumericKeys()])
            for (const name of emptyVars) {
                if (prevEnv.getEmptyNumeric(name) !== nextEnv.getEmptyNumeric(name)) {
                    envChanged = true
                    break
                }
            }
        }
        if (!envChanged) {
            const unmodeledVars = new Set<string>([...prevEnv.unmodeledLoopInputKeys(), ...nextEnv.unmodeledLoopInputKeys()])
            for (const name of unmodeledVars) {
                const prevIn = prevEnv.getUnmodeledLoopInputs(name)
                const nextIn = nextEnv.getUnmodeledLoopInputs(name)
                if (prevIn == null && nextIn == null) {
                    continue
                }
                if (prevIn == null || nextIn == null || !setsEqual(prevIn, nextIn)) {
                    envChanged = true
                    break
                }
            }
        }
        let hitDepthCap = false
        const allVars = new Set<string>([...prevEnv.versionKeys(), ...nextEnv.versionKeys()])
        for (const v of allVars) {
            const sPrev = computeEnvVarSig(prevEnv.getVersions(v))
            const sNext = computeEnvVarSig(nextEnv.getVersions(v))
            if (sNext.truncated) {
                hitDepthCap = true
            }
            if (sPrev.sig !== sNext.sig) {
                envChanged = true
            }
        }
        return { changed: envChanged, hitDepthCap }
    }

    executeLoop (
        stmt: Extract<FieldStmt, { kind: 'loop' }>,
        stmts: readonly FieldStmt[],
        stmtIdx: number,
        entryEnv: FieldVarEnv,
        incomingConditional: boolean,
        captureThrowPoints: boolean,
        runtime: ScopeLoopRuntime
    ): LoopExecutionResult<FieldVarEnv> {
        const { iterGraph, fieldCalls } = runtime
        const loopFacts = analyzeForLoopIteration(
            stmt,
            varName => {
                const prev = stmts[stmtIdx - 1]
                if (prev?.kind === 'assign' && prev.lhs.kind === 'var' && prev.lhs.name === varName &&
                    isTrackableLocalVar(this.sc, varName) && !this.sc.hasCallerWorkspaceMutation) {
                    return parseStaticRowStringArrayLiterals(prev.rhs)
                }
                return this.keyListSubst?.get(varName) ?? null
            }
        )
        const keySubstitution = this.buildKeySubstitution(stmt, stmts, stmtIdx, loopFacts.staticKeys, fieldCalls)
        return executeFieldLoop<FieldVarEnv, VersionSet>({
            statement: stmt,
            entryEnv,
            incomingConditional,
            captureThrowPoints,
            unroll: {
                facts: loopFacts,
                keySubstitution,
                canConsumeUnrollStep: () =>
                    this.scopeUnrollSteps < MAX_SCOPE_UNROLL_STEPS &&
                    runtime.hasWorkspaceUnrollBudget(),
                consumeUnrollStep: () => {
                    this.scopeUnrollSteps += 1
                    runtime.consumeWorkspaceUnrollStep()
                }
            },
            budgets: {
                canContinueLoopIter: () => this.scopeLoopIters < MAX_SCOPE_LOOP_ITERS,
                consumeLoopIter: () => {
                    this.scopeLoopIters += 1
                },
                maxIterations: ScopeExecutionState.MAX_LOOP_ITERS
            },
            ops: {
                cloneEnv: env => env.clone(),
                joinEnvs: envs => joinEnvs(envs, iterGraph),
                deleteVars: (targetEnv, vars) => {
                    for (const v of vars) {
                        targetEnv.clear(v)
                    }
                },
                clearLoopVar: (targetEnv, loopVar) => {
                    targetEnv.clearLoopVar(loopVar)
                },
                bindEmptyLoopVar: (targetEnv, loopVar) => {
                    if (isTrackableLocalVar(this.sc, loopVar)) {
                        targetEnv.bindEmptyLoopVar(loopVar)
                    } else {
                        targetEnv.clearLoopVar(loopVar)
                    }
                },
                bindUnmodeledLoopVar: (targetEnv, loopVar, input) => {
                    targetEnv.bindUnmodeledLoopVar(loopVar, input)
                },
                bindLoopVar: (targetEnv, loopVar, value) => {
                    const cpId = iterGraph.addNode({
                        kind: 'copy',
                        id: iterGraph.allocId('copy'),
                        from: value,
                        uri: this.sc.uri,
                        range: stmt.range
                    })
                    targetEnv.assign(loopVar, new Set([cpId]))
                },
                evaluateForHeader: (expr, conditional, targetEnv, facts) => {
                    const headerEmpty = runtime.evalEmptyNumericKind(expr, targetEnv)
                    let headerVs: VersionSet
                    try {
                        headerVs = runtime.evalExpr(expr, conditional, targetEnv)
                    } catch (error) {
                        if (error !== runtime.mandatoryThrow) {
                            throw error
                        }
                        return { kind: 'always_throws' }
                    }
                    // MATLAB iterates over columns. Every column of a literal of
                    // primitives has the same layout for brace indexing.
                    if (expr.kind === 'cell_literal' && expr.dimensions != null && expr.dimensions.columns > 0 &&
                        iterGraph.cellLayout(headerVs)?.slots.every(slot => slot.size === 0) === true) {
                        const scalar = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('column'),
                            uri: this.sc.uri,
                            range: expr.range,
                            originClass: 'aggregate_element',
                            inputVersions: new Set(),
                            reason: 'Primitive cell column.',
                            cell: { rows: expr.dimensions.rows, columns: 1, slots: Array.from({ length: expr.dimensions.rows }, () => new Set()) }
                        })
                        return { kind: 'exact', count: expr.dimensions.columns, canThrow: false, scalarValue: new Set([scalar]) }
                    }
                    if (facts.count.kind === 'exact') {
                        if (facts.count.value === 0) {
                            return {
                                kind: 'known_empty',
                                canThrow: false,
                                emptyNumeric: isEmptyNumericLiteralExpr(expr) || (expr.kind === 'composite' && expr.integerRange != null)
                            }
                        }
                        return { kind: 'exact', count: facts.count.value, canThrow: false }
                    }
                    if (headerEmpty === 'exact') {
                        return { kind: 'known_empty', canThrow: false, emptyNumeric: true }
                    }
                    if (headerVs.size === 0) {
                        return { kind: 'unknown', canThrow: false }
                    }
                    const scalarValue = resolveExactScalarStructValue(iterGraph, headerVs)
                    if (scalarValue != null) {
                        return { kind: 'exact', count: 1, canThrow: false, scalarValue }
                    }
                    if (headerEmpty === 'absent') {
                        const nonAbsentScalar = resolveScalarStructWithoutAbsent(iterGraph, headerVs)
                        if (nonAbsentScalar != null) {
                            return { kind: 'maybe_scalar', canThrow: false, scalarValue: nonAbsentScalar }
                        }
                    }
                    return { kind: 'unknown', canThrow: false, unmodeledInput: headerVs }
                },
                evaluateControlExpr: (expr, conditional, targetEnv) =>
                    runtime.evalLogicalExpr(expr, conditional, targetEnv),
                execBody: (body, startEnv, conditional, capture) => {
                    const counter = stmt.loopVar
                    if (counter == null) return runtime.execStmts(body, startEnv, conditional, capture)
                    const original = this.scalarCounters.delete(counter)
                    const written = new Set<string>()
                    collectWrittenVarsInStmts(body, written)
                    const iter = stmt.iterOrCondExpr
                    if (iter != null && 'rawText' in iter && /^\s*1\s*:/.test(iter.rawText) && !written.has(counter)) {
                        this.scalarCounters.add(counter)
                    }
                    try {
                        return runtime.execStmts(body, startEnv, conditional, capture)
                    } finally {
                        if (original) this.scalarCounters.add(counter)
                        else this.scalarCounters.delete(counter)
                    }
                },
                hasEnvChanged: (prevEnv, nextEnv) =>
                    this.hasLoopEnvChanged(prevEnv, nextEnv, runtime.computeEnvVarSig),
                onUnrollBudgetExceeded: (preLoopEnv, exitEnv) => {
                    const touchedVars = new Set<string>()
                    collectVarMentionsInStmts(stmt.body, touchedVars)
                    collectWrittenVarsInStmts(stmt.body, touchedVars)
                    const budgetReason = `Static loop unrolling exceeded aggregate budget (${MAX_SCOPE_UNROLL_STEPS} per scope / ${MAX_WORKSPACE_UNROLL_STEPS} per workspace pass); fell back to conservative loop analysis.`
                    for (const v of touchedVars) {
                        const vs = unionSets(preLoopEnv.getVersions(v) ?? new Set<VersionId>(), exitEnv.getVersions(v) ?? new Set<VersionId>())
                        if (vs.size > 0) {
                            iterGraph.addTaint(vs, {
                                uri: this.sc.uri,
                                range: stmt.range,
                                expression: v,
                                pathScope: { kind: 'all' },
                                kind: 'loop_carried_taint',
                                role: 'all',
                                reason: budgetReason
                            })
                        }
                    }
                },
                onNonConverged: (preLoopEnv, exitEnv) => {
                    const local = this.iterationLocals(stmt)
                    const allVars = new Set<string>([...preLoopEnv.versionKeys(), ...exitEnv.versionKeys()])
                    for (const v of allVars) {
                        if (local.has(v)) continue
                        const preSig = runtime.computeEnvVarSig(preLoopEnv.getVersions(v)).sig
                        const postSig = runtime.computeEnvVarSig(exitEnv.getVersions(v)).sig
                        if (preSig !== postSig) {
                            const vs = exitEnv.getVersions(v)
                            if (vs != null && vs.size > 0) {
                                iterGraph.addTaint(vs, {
                                    uri: this.sc.uri,
                                    range: stmt.range,
                                    expression: v,
                                    pathScope: this.loopWriteScope(stmt, v),
                                    kind: 'loop_carried_taint',
                                    role: 'all',
                                    reason: `Loop-carried struct value "${v}" did not converge within ${ScopeExecutionState.MAX_LOOP_ITERS} iterations.`
                                })
                            }
                        }
                    }
                },
                withUnspecializedLoopVars: fn =>
                    this.withUnspecializedLoopVars(stmt, stmts, stmtIdx, fieldCalls, fn)
            }
        })
    }
}

export interface WorkspaceFieldSolveOptions extends WorkspaceCoverage {
    readonly eligibleKeys: ReadonlySet<string>
    readonly deps: FieldPathEngineDependencies
}

export interface CachedWorkspaceFieldSolve {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly cursorsByFileKey: ReadonlyMap<string, {
        readonly usage: readonly RecordedCursorSite[]
        readonly shape: readonly RecordedStructCursorSite[]
    }>
    readonly cursorMapTruncated: boolean
    readonly hadResolverErrors: boolean
}

export interface FindFieldPathUsagesOptions extends WorkspaceFieldSolveOptions {
    readonly targetUri: string
    readonly position: Position
    readonly cachedSolve?: CachedWorkspaceFieldSolve
}

export interface DescribeStructShapeOptions extends FindFieldPathUsagesOptions {
    readonly maxDepth: number
    readonly siteMode: StructShapeSiteMode
}

const MAX_CACHED_WORKSPACE_CURSORS = 50_000

type RecordedFieldCursor = RecordedCursorSite | RecordedStructCursorSite

/**
 * Collects recorded field/struct cursors for a solver pass.
 *
 * When `dedup` is true (whole-workspace cache mode), entries sharing an exact cursor identity
 * merge their version sets in place so repeated helper specializations and unrolled loops never
 * inflate cursor storage or trigger spurious cache truncation.
 */
class CursorCollector {
    private readonly list: RecordedFieldCursor[] = []
    private readonly usageByKey = new Map<string, { readonly site: RecordedCursorSite, readonly versions: Set<VersionId> }>()
    private readonly shapeByKey = new Map<string, { readonly site: RecordedStructCursorSite, readonly versions: Set<VersionId> }>()
    private readonly paramKeysByScopeAndVar = new Map<string, Set<string>>()
    private _truncated = false

    constructor (private readonly dedup: boolean) {}

    get truncated (): boolean {
        return this._truncated
    }

    push (item: RecordedFieldCursor): void {
        if (!this.dedup) {
            this.list.push(item)
            return
        }
        if ('path' in item) {
            const r = item.range
            const key = `${item.scopeKey}\0${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}\0${item.cursorKind}\0${item.rootVarName}\0${pathToKey(item.basePath ?? [])}\0${pathToKey(item.path)}\0${item.unsupportedReason ?? ''}`
            const existing = this.usageByKey.get(key)
            if (existing != null) {
                for (const v of item.versions) existing.versions.add(v)
                return
            }
            if (this.usageByKey.size + this.shapeByKey.size >= MAX_CACHED_WORKSPACE_CURSORS) {
                this._truncated = true
                return
            }
            const versions = new Set(item.versions)
            this.usageByKey.set(key, { site: { ...item, versions }, versions })
            return
        }
        const r = item.range
        const key = `${item.scopeKey}\0${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}\0${item.cursorKind}\0${item.rootVarName}\0${pathToKey(item.prefixPath)}\0${item.unsupportedReason ?? ''}`
        const effVersions = item.guardedValues ?? item.versions
        const existing = this.shapeByKey.get(key)
        if (existing != null) {
            for (const v of effVersions) existing.versions.add(v)
            return
        }
        if (this.usageByKey.size + this.shapeByKey.size >= MAX_CACHED_WORKSPACE_CURSORS) {
            this._truncated = true
            return
        }
        const versions = new Set(effVersions)
        const site: RecordedStructCursorSite = {
            range: item.range,
            rootVarName: item.rootVarName,
            prefixPath: item.prefixPath,
            enclosingScope: item.enclosingScope,
            scopeKey: item.scopeKey,
            cursorKind: item.cursorKind,
            versions,
            ...(item.unsupportedReason != null ? { unsupportedReason: item.unsupportedReason } : {})
        }
        this.shapeByKey.set(key, { site, versions })
        if (item.cursorKind === 'param') {
            const mapKey = `${item.scopeKey}\0${item.rootVarName}`
            let keys = this.paramKeysByScopeAndVar.get(mapKey)
            if (keys == null) {
                keys = new Set<string>()
                this.paramKeysByScopeAndVar.set(mapKey, keys)
            }
            keys.add(key)
        }
    }

    rebindParam (scopeKey: string, rootVarName: string, versions: VersionSet): void {
        if (!this.dedup) {
            for (let ci = 0; ci < this.list.length; ci++) {
                const c = this.list[ci]
                if (c.cursorKind === 'param' && c.rootVarName === rootVarName && c.scopeKey === scopeKey) {
                    this.list[ci] = { ...c, versions }
                }
            }
            return
        }
        const keys = this.paramKeysByScopeAndVar.get(`${scopeKey}\0${rootVarName}`)
        if (keys == null) return
        for (const key of keys) {
            const existing = this.shapeByKey.get(key)
            if (existing != null) {
                const nextVersions = new Set(versions)
                this.shapeByKey.set(key, { site: { ...existing.site, versions: nextVersions }, versions: nextVersions })
            }
        }
    }

    toArray (): RecordedFieldCursor[] {
        if (!this.dedup) {
            return this.list
        }
        const out: RecordedFieldCursor[] = []
        for (const entry of this.usageByKey.values()) out.push(entry.site)
        for (const entry of this.shapeByKey.values()) out.push(entry.site)
        return out
    }
}

interface WorkspaceFieldGraphBuildResult<C extends RecordedFieldCursor> {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly targetIR: FileFieldPathIR
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly matchingCursors: C[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
}

type FieldGraphOutcome<C extends RecordedFieldCursor> = Pick<FindFieldPathUsagesOptions, 'failedFiles' | 'skippedFiles'> & (
    | { readonly ok: true, readonly data: WorkspaceFieldGraphBuildResult<C> }
    | { readonly ok: false, readonly reason: string }
)

type FieldCursorRequest =
    | { readonly kind: 'usage' | 'shape', readonly position: Position }
    | { readonly kind: 'all' }

/** Preserve the committed revisions of this attempt until its selected sites can be encoded. */
function fieldAnalysis<D> (
    workspace: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    selected: RecordedCursorSite | RecordedStructCursorSite,
    origins: ReadonlySet<string>,
    candidates: FieldCandidates,
    coverage: FieldCoverageResult<D>
): FieldAnalysis<D> {
    const { data, failedFiles, skippedFiles } = workspace
    if (candidates.size > 0) {
        Logger.log(`Field candidate counts ${JSON.stringify(candidates.breakdown())}`)
    }
    return {
        outcome: 'analyzed',
        ...coverage,
        query: {
            uri: data.targetIR.uri,
            range: selected.range,
            rootVariable: selected.rootVarName,
            segments: 'path' in selected ? [...(selected.basePath ?? []), ...selected.path] : selected.prefixPath,
            enclosingScope: selected.enclosingScope,
            origins: Array.from(origins).sort()
        },
        sourcesByUri: data.sourcesByUri,
        unresolvedCandidates: candidates.examples(),
        failedFiles,
        skippedFiles
    }
}

function collectEnforcingIsfieldNodes (
    condExpr: FieldExpr,
    keySubst: ReadonlyMap<string, KeyLiteralItem> | null,
    out: Set<FieldExpr>,
    negated = false
): void {
    if (!negated) {
        if (condExpr.kind === 'short_circuit' && (condExpr.operator === '||' || condExpr.operator === '|')) {
            for (const op of condExpr.operands) {
                collectEnforcingIsfieldNodes(op, keySubst, out, false)
            }
        } else if (condExpr.kind === 'unary_not') {
            collectEnforcingIsfieldNodes(condExpr.operand, keySubst, out, true)
        }
        return
    }
    if (condExpr.kind === 'short_circuit' && (condExpr.operator === '&&' || condExpr.operator === '&')) {
        for (const op of condExpr.operands) {
            collectEnforcingIsfieldNodes(op, keySubst, out, true)
        }
    } else if (condExpr.kind === 'isfield') {
        if (condExpr.literalKeys != null) {
            if (condExpr.literalKeys.length === 1) {
                out.add(condExpr)
            }
        } else if (condExpr.keyVarName != null && keySubst?.has(condExpr.keyVarName) === true) {
            out.add(condExpr)
        }
    }
}

async function checkNonStructClassReceiver (
    rootVarName: string,
    scopeKey: string,
    targetIR: FileFieldPathIR,
    deps: FieldPathEngineDependencies
): Promise<string | null> {
    if (rootVarName === '<struct>' || rootVarName === '<expr>') {
        return null
    }
    const ownedScopeContexts: ScopedVisitContext[] = targetIR.scopes.map(s => ({
        scope: s.scope,
        scopeKey: s.scopeKey,
        importTable: s.importTable,
        parentFunctionScopes: s.parentFunctionScopes,
        parentImportTables: s.parentFunctionScopes.map(
            pFn => targetIR.scopes.find(ts => ts.scope === pFn)?.importTable ?? s.importTable
        )
    }))
    const curCtx = ownedScopeContexts.find(c => c.scopeKey === scopeKey)
    if (curCtx == null) {
        return null
    }
    const classDeps: ClassNameResolutionDeps = {
        fileInfoIndex: deps.fileInfoIndex,
        pathResolver: deps.pathResolver,
        externalMetadataProvider: deps.externalMetadataProvider,
        pathEpoch: deps.pathEpoch,
        isUriInWorkspace: deps.isUriInWorkspace,
        inheritNestedImports: deps.inheritNestedImports,
        requireSingleParamForSelfReceiver: true
    }
    const receiverClass = await resolveStaticReceiverClass(
        rootVarName,
        curCtx,
        targetIR.codeInfo,
        targetIR.uri,
        targetIR.sourceIndex,
        ownedScopeContexts,
        classDeps
    )
    if (
        (receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class' || receiverClass.kind === 'primitive_type') &&
        receiverClass.qualifiedName.toLowerCase() !== 'struct'
    ) {
        return receiverClass.qualifiedName
    }
    return null
}

function sameCursorRange (a: RecordedFieldCursor, b: RecordedFieldCursor): boolean {
    return a.scopeKey === b.scopeKey &&
        a.range.start.line === b.range.start.line &&
        a.range.start.character === b.range.start.character &&
        a.range.end.line === b.range.end.line &&
        a.range.end.character === b.range.end.character
}

function findSyntaxIssueResult (
    built: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    position: Position
): UnsupportedFieldAnalysis | null {
    for (const issue of built.data.targetIR.syntaxIssues) {
        if (isPositionWithinRange(position, issue.range)) {
            return makeUnsupportedResult(
                `Target expression failed syntax recovery (${issue.reason}).`,
                built.failedFiles,
                built.skippedFiles
            )
        }
    }
    return null
}

async function validateSelectedFieldCursor (
    selected: RecordedFieldCursor,
    built: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    deps: FieldPathEngineDependencies,
    messages: {
        readonly defaultUnsupportedReason: string
        readonly nonStructMessage: (className: string) => string
    }
): Promise<UnsupportedFieldAnalysis | null> {
    if (selected.cursorKind === 'unsupported') {
        return makeUnsupportedResult(
            selected.unsupportedReason ?? messages.defaultUnsupportedReason,
            built.failedFiles,
            built.skippedFiles
        )
    }
    // Struct-literal keys (including call-site `Name=Value` argument keys) are struct field names,
    // not receiver variable lookups in the caller scope.
    if (selected.cursorKind === 'struct_key') {
        return null
    }
    const nonStructClass = await checkNonStructClassReceiver(
        selected.rootVarName,
        selected.scopeKey,
        built.data.targetIR,
        deps
    )
    if (nonStructClass != null) {
        return makeUnsupportedResult(
            messages.nonStructMessage(nonStructClass),
            built.failedFiles,
            built.skippedFiles
        )
    }
    return null
}

/**
 * Builds a cursor-independent, frozen workspace field-graph solve that can be reused across
 * repeated `findFieldPathUsages` and `describeStructShape` queries on the same immutable
 * `WorkspaceAnalysisSnapshot`.
 */
export async function buildWorkspaceFieldSolveCache (
    options: WorkspaceFieldSolveOptions
): Promise<CachedWorkspaceFieldSolve> {
    const built = await buildWorkspaceFieldGraphCore(options, null, { kind: 'all' })
    const cursorsByFileKey = new Map<string, { usage: RecordedCursorSite[], shape: RecordedStructCursorSite[] }>()
    for (const c of built.matchingCursors) {
        const sepIdx = c.scopeKey.lastIndexOf('::')
        const fileKey = sepIdx >= 0 ? c.scopeKey.slice(0, sepIdx) : c.scopeKey
        let bucket = cursorsByFileKey.get(fileKey)
        if (bucket == null) {
            bucket = { usage: [], shape: [] }
            cursorsByFileKey.set(fileKey, bucket)
        }
        if ('path' in c) {
            bucket.usage.push(c)
        } else {
            bucket.shape.push(c)
        }
    }
    built.graph.freeze()
    return {
        sourcesByUri: built.sourcesByUri,
        fileIRs: built.fileIRs,
        graph: built.graph,
        recordedAccesses: built.recordedAccesses,
        unlinkedAccesses: built.unlinkedAccesses,
        workspaceCandidates: built.workspaceCandidates,
        unspecializedLocalHelperScopes: built.unspecializedLocalHelperScopes,
        failedFiles: built.failedFiles,
        skippedFiles: built.skippedFiles,
        cursorsByFileKey,
        cursorMapTruncated: built.cursorMapTruncated,
        hadResolverErrors: built.hadResolverErrors
    }
}

async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    cursorRequest: { readonly kind: 'usage', readonly position: Position }
): Promise<FieldGraphOutcome<RecordedCursorSite>>
async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    cursorRequest: { readonly kind: 'shape', readonly position: Position }
): Promise<FieldGraphOutcome<RecordedStructCursorSite>>
async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    cursorRequest: { readonly kind: 'usage' | 'shape', readonly position: Position }
): Promise<FieldGraphOutcome<RecordedFieldCursor>> {
    const canonicalTargetUri = toCanonicalFileUri(options.targetUri)
    const targetKey = canonicalFileKey(canonicalTargetUri)

    if (!options.eligibleKeys.has(targetKey)) {
        return {
            ok: false,
            failedFiles: options.failedFiles,
            skippedFiles: options.skippedFiles,
            reason: `Target file is excluded from indexed workspace analysis: ${canonicalTargetUri}`
        }
    }

    // Fast path: reuse an immutable snapshot-keyed workspace field solve without re-running fixed-point propagation
    const cached = options.cachedSolve
    if (cached != null && !cached.cursorMapTruncated) {
        const targetIR = cached.fileIRs.get(targetKey)
        if (targetIR == null) {
            return {
                ok: false,
                failedFiles: cached.failedFiles,
                skippedFiles: cached.skippedFiles,
                reason: `Target file lacks a verified indexed source: ${canonicalTargetUri}`
            }
        }
        const bucket = cached.cursorsByFileKey.get(targetKey)
        const matchingCursors: RecordedFieldCursor[] = []
        if (bucket != null) {
            const list = cursorRequest.kind === 'usage' ? bucket.usage : bucket.shape
            for (const c of list) {
                if (isPositionWithinRange(cursorRequest.position, c.range)) {
                    matchingCursors.push(c)
                }
            }
        }
        return {
            ok: true,
            failedFiles: cached.failedFiles,
            skippedFiles: cached.skippedFiles,
            data: {
                sourcesByUri: cached.sourcesByUri,
                targetIR,
                graph: cached.graph,
                recordedAccesses: cached.recordedAccesses,
                matchingCursors,
                unlinkedAccesses: cached.unlinkedAccesses,
                workspaceCandidates: cached.workspaceCandidates.clone(),
                unspecializedLocalHelperScopes: cached.unspecializedLocalHelperScopes
            }
        }
    }

    const core = await buildWorkspaceFieldGraphCore(options, targetKey, cursorRequest)
    const targetIR = core.fileIRs.get(targetKey)
    if (targetIR == null) {
        return {
            ok: false,
            failedFiles: core.failedFiles,
            skippedFiles: core.skippedFiles,
            reason: `Target file lacks a verified indexed source: ${canonicalTargetUri}`
        }
    }
    return {
        ok: true,
        failedFiles: core.failedFiles,
        skippedFiles: core.skippedFiles,
        data: {
            sourcesByUri: core.sourcesByUri,
            targetIR,
            graph: core.graph,
            recordedAccesses: core.recordedAccesses,
            matchingCursors: core.matchingCursors,
            unlinkedAccesses: core.unlinkedAccesses,
            workspaceCandidates: core.workspaceCandidates,
            unspecializedLocalHelperScopes: core.unspecializedLocalHelperScopes
        }
    }
}

interface WorkspaceFieldGraphCoreResult {
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly matchingCursors: RecordedFieldCursor[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly workspaceCandidates: FieldCandidates
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly cursorMapTruncated: boolean
    readonly hadResolverErrors: boolean
}

async function buildWorkspaceFieldGraphCore (
    options: WorkspaceFieldSolveOptions,
    targetKey: string | null,
    cursorRequest: FieldCursorRequest
): Promise<WorkspaceFieldGraphCoreResult> {
    const { eligibleKeys, deps } = options

    // 1. Extract cached FileFieldPathIR for every eligible indexed workspace file
    const fileIRs = new Map<string, FileFieldPathIR>()
    const allScopesByKey = new Map<string, ScopeFieldIR>()
    const workspaceCandidates = new FieldCandidates()
    const workspaceResolvableNamesLower = new Set<string>()

    const sourcesByUri = new Map<string, SymbolSourceRecord>()
    const failed = new Map(options.failedFiles.map(uri => [canonicalFileKey(uri), uri]))
    const skipped = new Map(options.skippedFiles.map(uri => [canonicalFileKey(uri), uri]))

    for (const key of eligibleKeys) {
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null || !matchesIndexedFile(entry, key)) {
            if (!skipped.has(key) && !failed.has(key)) {
                failed.set(key, key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : key)
            }
            continue
        }
        const entryFsPath = tryGetNormalizedFsPath(entry.uri) ?? entry.uri
        const baseMatch = /([^/\\]+)\.m$/i.exec(entryFsPath)
        if (baseMatch != null) {
            workspaceResolvableNamesLower.add(baseMatch[1].toLowerCase())
        }
        if (entry.status === 'skippedSizeLimit') {
            skipped.set(key, entry.uri)
            failed.delete(key)
            continue
        }
        // Capture proof with the graph input, before asynchronous call resolution can change the index.
        const source = buildCommittedSource(entry, key)
        const sourceText = entry.normalizedSourceText
        if (source == null || sourceText == null || entry.codeInfo == null) {
            if (!skipped.has(key)) failed.set(key, entry.uri)
            continue
        }
        const ir = getCachedOrExtractFileFieldPathIR(entry.codeInfo, sourceText, entryFsPath, deps.inheritNestedImports)
        sourcesByUri.set(ir.uri, source)
        fileIRs.set(key, ir)
        for (const sc of ir.scopes) {
            allScopesByKey.set(sc.scopeKey, sc)
            if (sc.isPrimaryFunction || (sc.isClassMethod && sc.isStaticMethod)) {
                workspaceResolvableNamesLower.add(sc.shortName.toLowerCase())
            }
        }
        for (const issue of ir.syntaxIssues) {
            workspaceCandidates.add({
                uri: issue.uri,
                range: issue.range,
                expression: issue.expression,
                category: 'all',
                kind: 'unsupported_syntax',
                reason: issue.reason
            }, 'unlinked')
        }
    }

    const coverage = {
        failedFiles: Array.from(failed.values()).sort(),
        skippedFiles: Array.from(skipped.values()).sort()
    }
    if (targetKey != null && !fileIRs.has(targetKey)) {
        return {
            sourcesByUri,
            fileIRs,
            graph: new VersionGraph(),
            recordedAccesses: [],
            matchingCursors: [],
            unlinkedAccesses: [],
            workspaceCandidates,
            unspecializedLocalHelperScopes: new Set(),
            ...coverage,
            cursorMapTruncated: false,
            hadResolverErrors: false
        }
    }

    // 2. Resolve calls, select specialized or ordinary statements, and evaluate definite throws.
    const fieldCalls = await FieldCallAnalysis.create(fileIRs, allScopesByKey, workspaceResolvableNamesLower, deps)
    const keyFacts = new FieldKeyFacts(fieldCalls, fileIRs)
    const numericFacts = new FieldNumericFacts(fieldCalls)
    const structGuards = new FieldStructGuards(fieldCalls)
    const fieldLoops = new FieldNameLoops(fieldCalls)
    const cellFlows = new Map<string, Pick<PersistentCellFlow, 'bind'>>()
    const memoized = new MemoizedValue(fieldCalls, keyFacts)
    const singletonFactories = new Set<string>()
    for (const file of fileIRs.values()) registerSingletonCells(file, fieldCalls, memoized, cellFlows, singletonFactories)
    for (const sc of fieldCalls.boundScopes.values()) {
        if (sc.persistentVars.size > 0 && sc.hasVarargin && sc.hasVarargout) {
            cellFlows.set(sc.scopeKey, new PersistentCellFlow(sc, fieldCalls, memoized))
        }
    }

    // 3. Joint Bounded Fixed-Point Construction of Directed Value-Version Graph & Summaries
    //    Use a deterministic single-pass graph per iteration while tracking convergence by
    //    structural summary & call-edge signatures (not ephemeral node IDs).
    let summaries = new Map<string, ScopeSummary>()
    let prevCallEdgeSigs = new Set<string>()
    const scopeCallerEvalTainted = new Set<string>()
    const scopeBaseEvalTainted = new Set<string>()
    const persistentArgDependentGuards = new Set<string>()
    const helperCalledUnspecialized = new Set<string>()

    const collectFlattenedBranchJoinIds = (
        g: VersionGraph,
        joinNode: Extract<ValueVersionNode, { kind: 'branch_join' }>,
        outIds: Set<VersionId>,
        seenJoins: Set<VersionId> = new Set()
    ): boolean => {
        let hasAbsent = joinNode.hasAbsentBranch === true
        seenJoins.add(joinNode.id)
        for (const br of joinNode.branches) {
            if (br.size === 0) {
                hasAbsent = true
                continue
            }
            for (const bid of br) {
                const bNode = g.nodes.get(bid)
                if (bNode?.kind === 'branch_join') {
                    if (!seenJoins.has(bid)) {
                        if (collectFlattenedBranchJoinIds(g, bNode, outIds, seenJoins)) {
                            hasAbsent = true
                        }
                    }
                } else {
                    outIds.add(bid)
                }
            }
        }
        return hasAbsent
    }

    const describeVersionSetSig = (g: VersionGraph, vs: VersionSet, depth = 0, memo: Map<string, string> = new Map()): string => {
        if (vs.size === 0 || depth > 3) {
            return ''
        }
        const parts: string[] = []
        for (const id of vs) {
            const mKey = `${id}|${depth}`
            const cached = memo.get(mKey)
            if (cached != null) {
                if (cached.length > 0) {
                    parts.push(cached)
                }
                continue
            }
            const n = g.nodes.get(id)
            if (n == null) {
                continue
            }
            memo.set(mKey, '')
            let sig = ''
            switch (n.kind) {
                case 'struct_literal':
                    sig = `sl:${n.label}:${Array.from(n.fields.keys()).sort().join(',')}`
                    break
                case 'param':
                    sig = `p:${n.scopeKey}:${n.paramIndex}`
                    break
                case 'write':
                    sig = `w:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1, memo)})`
                    break
                case 'kill':
                    sig = `k:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1, memo)})`
                    break
                case 'copy':
                    sig = `c(${describeVersionSetSig(g, n.from, depth + 1, memo)})`
                    break
                case 'project':
                    sig = `pr:${n.prefix.join('.')}(${describeVersionSetSig(g, n.base, depth + 1, memo)})`
                    break
                case 'call_return':
                    sig = `r:${n.calleeScopeKey}:${n.outputIndex}(${describeVersionSetSig(g, n.body, depth + 1, memo)})`
                    break
                case 'persistent':
                    sig = `ps:${n.varName}:${n.mode}(${describeVersionSetSig(g, n.init, depth + 1, memo)})`
                    break
                case 'branch_join': {
                    const flatIds = new Set<VersionId>()
                    const flatHasAbsent = collectFlattenedBranchJoinIds(g, n, flatIds)
                    const flatSigs = Array.from(flatIds).map(fid => describeVersionSetSig(g, new Set([fid]), depth + 1, memo))
                    sig = `bj${flatHasAbsent ? ':abs' : ''}[${Array.from(new Set(flatSigs)).sort().join('|')}]`
                    break
                }
                case 'merge':
                    sig = `mg:${n.mode}(${describeVersionSetSig(g, n.dst, depth + 1, memo)}|${describeVersionSetSig(g, n.src, depth + 1, memo)})`
                    break
                case 'dynamic_write':
                    sig = `dw:${n.keyExpr}`
                    break
                case 'dynamic_kill':
                    sig = `dk:${n.keyExpr}`
                    break
                case 'dynamic_project':
                    sig = `dp:${n.keyExpr}`
                    break
                case 'unknown':
                    sig = `u:${n.originClass}`
                    break
            }
            memo.set(mKey, sig)
            if (sig.length > 0) {
                parts.push(sig)
            }
        }
        return Array.from(new Set(parts)).sort().join(';')
    }

    const runFixedPointIteration = (): FieldSolverPassResult => {
        const initialCallerTaintCount = scopeCallerEvalTainted.size
        const initialBaseTaintCount = scopeBaseEvalTainted.size
        const initialPersistentGuardCount = persistentArgDependentGuards.size
        // A new unspecialized call only invalidates work which already
        // assumed that the helper was exclusively specialized.
        const suppressedCallees = new Set<string>()
        const iterGraph = new VersionGraph()
        const payloads = new CellPayloads(label => {
            const id = iterGraph.getOrCreateParam(label, 0, label)
            iterGraph.payloadParameters.add(id)
            return id
        },
        (param, values) => iterGraph.linkCallArgToParam(param, values, true))
        const nextSummaries = new Map<string, ScopeSummary>()
        const iterCallEdgeSigs = new Set<string>()
        const iterAccesses: RecordedAccess[] = []
        const finishEnumerations: Array<() => void> = []
        const iterAccessesBySiteKey = new Map<string, RecordedAccess>()
        const recordAccessVisit = (
            siteKey: string,
            role: 'reader' | 'existence_check',
            baseVersions: VersionSet,
            path: readonly string[],
            occurrence: FieldPathOccurrence,
            rootVarName: string,
            conditional: boolean,
            onlyForFormalQueryScope?: string
        ): RecordedAccessVisit => {
            const visit: RecordedAccessVisit = { baseVersions, conditional }
            const existing = iterAccessesBySiteKey.get(siteKey)
            if (existing != null) {
                existing.visits.push(visit)
                return visit
            }
            const created: RecordedAccess = {
                siteKey,
                role,
                path,
                occurrence,
                rootVarName,
                onlyForFormalQueryScope,
                visits: [visit]
            }
            iterAccessesBySiteKey.set(siteKey, created)
            iterAccesses.push(created)
            return visit
        }
        const iterCursors = new CursorCollector(cursorRequest.kind === 'all')
        const iterUnlinked: UnlinkedAccessRecord[] = []
        const iterPendingMerges: PendingStructMerge[] = []
        const iterPendingMergesById = new Map<VersionId, PendingStructMerge>()
        const iterUnspecializedHelpers = new Set<string>()
        const dirtyScopes = new Set<string>()
        let changed = false
        let iterUnrollSteps = 0
        const mandatoryThrow = new Error('Mandatory operand evaluation terminated')

        const versionSetSigMemo = new Map<string, string>()
        const envVarSigNodeMemo = new Map<string, string>()
        const truncatedEnvVarSigKeys = new Set<string>()
        // Pre-compute symbolic output summaries in the current iterGraph on demand (memoized per scopeKey)
        const currentIterSummaries = new Map<string, { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean }>()

        const evaluateScope = (
            sc: BoundScopeFieldIR,
            argBindings: readonly VersionSet[] | null,
            keySubst: ReadonlyMap<string, KeyLiteralItem> | null,
            keyListSubst: ReadonlyMap<string, readonly KeyLiteralItem[]> | null,
            helperContext: { readonly helperName: string, readonly callSiteUri: string, readonly callSiteRange: Range, readonly callSiteExpr: string } | null,
            callStack: ReadonlySet<string>,
            specializationDepth: number,
            callSiteConditional = false,
            switchInput?: { expr: FieldExpr, value: FieldStaticValue, emptyRest?: boolean }
        ): { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean } => {
            const recordTarget = (cursorRequest.kind === 'all' || sc.fileKey === targetKey) && switchInput == null
            const hasKeySpecParams = sc.keyParamIndices.length > 0 || sc.keyListParamIndices.length > 0 || keyFacts.domains.fallback(sc) != null
            const isUnspecializedLocalHelper =
                helperContext == null &&
                hasKeySpecParams &&
                !sc.isPrimaryFunction &&
                !sc.isClassMethod &&
                !sc.isScriptGlobal &&
                !helperCalledUnspecialized.has(sc.scopeKey)
            if (isUnspecializedLocalHelper) {
                iterUnspecializedHelpers.add(sc.scopeKey)
            }
            const scopeState = new ScopeExecutionState(sc, keySubst, keyListSubst, isUnspecializedLocalHelper)
            const unwrapUnknown = (start: VersionSet | undefined): Extract<ValueVersionNode, { kind: 'unknown' }> | undefined => {
                let ids = start
                const seen = new Set<VersionId>()
                while (ids?.size === 1) {
                    const id = [...ids][0]
                    if (seen.has(id)) break
                    seen.add(id)
                    const node = iterGraph.nodes.get(id)
                    if (node?.kind === 'unknown') return node
                    if (node?.kind === 'copy') ids = node.from
                    else if (node?.kind === 'call_return') ids = node.body
                    else break
                }
                return undefined
            }
            const resolveFieldNamesNode = (
                expr: FieldExpr | undefined,
                env: FieldVarEnv
            ): Extract<ValueVersionNode, { kind: 'unknown' }> | undefined => {
                if (expr?.kind === 'indexed_access' && expr.indexKind === 'brace' && expr.base.kind === 'var' &&
                    expr.trailingSegments.length === 0 && expr.indexExprs.length === 1 &&
                    ['literal', 'var'].includes(expr.indexExprs[0].kind)) {
                    return unwrapUnknown(env.getVersions(expr.base.name))
                }
                if (expr?.kind === 'var') {
                    const elem = unwrapUnknown(env.getVersions(expr.name))
                    if (elem?.originClass === 'aggregate_element' && elem.elementTransfer === 'read' && elem.inputVersions.size === 1) {
                        return unwrapUnknown(elem.inputVersions)
                    }
                }
                return undefined
            }
            const namesAt = (expr: FieldExpr | undefined, env: FieldVarEnv): readonly string[] | undefined => {
                const known = keyFacts.get(expr)
                if (known != null) return known
                return resolveFieldNamesNode(expr, env)?.fieldNames
            }
            const missingNamesAt = (expr: FieldExpr | undefined, env: FieldVarEnv): readonly string[] | undefined => {
                const node = resolveFieldNamesNode(expr, env)
                if (node?.missingNamesSource == null || node.fieldNames == null) return undefined
                return node.fieldNames.every(isValidMatlabFieldName) ? node.fieldNames : undefined
            }
            const keyAt = (expr: FieldExpr | undefined, env: FieldVarEnv): KeyLiteralItem | undefined => {
                if (expr == null) return undefined
                const subst = expr.kind === 'var' ? scopeState.activeKeySubst?.get(expr.name) : undefined
                if (subst != null) return subst
                const keys = namesAt(expr, env)
                return keys?.length === 1 ? { key: keys[0], range: expr.range } : undefined
            }
            const emitUnlinkedHere = !isUnspecializedLocalHelper
            const env = FieldVarEnv.empty()
            const returnExitEnvs: FieldVarEnv[] = []
            let callerEvalMutated = sc.hasCallerWorkspaceMutation
            let baseEvalMutated = sc.hasBaseWorkspaceMutation

            const shouldRecordUsageCursor = (range: Range): boolean => {
                if (!recordTarget) return false
                if (cursorRequest.kind === 'all') return !iterCursors.truncated
                return cursorRequest.kind === 'usage' && isPositionWithinRange(cursorRequest.position, range)
            }
            const shouldRecordStructCursor = (range: Range): boolean => {
                if (!recordTarget || helperContext != null) return false
                if (cursorRequest.kind === 'all') return !iterCursors.truncated
                return cursorRequest.kind === 'shape' && isPositionWithinRange(cursorRequest.position, range)
            }

            // Initialize formal input parameters
            const isGuaranteedSelfReceiver =
                sc.isClassMethod &&
                !sc.isStaticMethod &&
                !sc.isConstructor &&
                !OVERLOADABLE_OPERATOR_METHODS.has(sc.shortName) &&
                !sc.hasRepeatingArgs &&
                sc.inputParams.length === 1 &&
                sc.inputParams[0] != null &&
                sc.inputParams[0] !== 'varargin'
            for (let k = 0; k < sc.inputParams.length; k++) {
                const pName = sc.inputParams[k]
                if (pName == null) {
                    continue
                }
                if (argBindings != null) {
                    env.assign(pName, argBindings[k] != null ? new Set(argBindings[k]) : null)
                } else if (isGuaranteedSelfReceiver && k === 0) {
                    // First parameter of a non-static, non-constructor classdef method is a class instance, not a plain struct.
                    const objId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('cls_recv'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'independent_external_api',
                        inputVersions: new Set(),
                        reason: `Instance method receiver "${pName}" in ${sc.qualifiedName} is a class instance.`
                    })
                    env.assign(pName, new Set([objId]))
                } else {
                    const paramId = iterGraph.getOrCreateParam(sc.scopeKey, k, `${sc.qualifiedName}#param[${k}](${pName})`)
                    env.assign(pName, new Set([paramId]))
                }
                const paramRange = sc.inputParamRanges[k]
                if (paramRange != null) {
                    if (shouldRecordStructCursor(paramRange)) {
                        iterCursors.push({
                            range: paramRange,
                            rootVarName: pName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'param',
                            versions: env.getVersions(pName) ?? new Set()
                        })
                    }
                }
            }
            if (sc.isConstructor && sc.outputParams.length > 0 && sc.outputParams[0] != null) {
                const ctorObjName = sc.outputParams[0]
                if (!env.hasBinding(ctorObjName)) {
                    const ctorObjId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('cls_ctor'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'independent_external_api',
                        inputVersions: new Set(),
                        reason: `Constructor output "${ctorObjName}" in ${sc.qualifiedName} is a class instance.`
                    })
                    env.assign(ctorObjName, new Set([ctorObjId]))
                }
            }

            const retainedCells = persistentCellChannels(sc)
            // Initialize persistent variables
            for (const [pName, cls] of sc.persistentClassifications.entries()) {
                const channel = retainedCells.get(pName)
                if (channel != null) {
                    env.assign(pName, new Set([iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('retained_cells'),
                        originClass: 'aggregate_element',
                        elementTransfer: 'slot',
                        inputVersions: new Set([payloads.bind(channel, undefined)]),
                        uri: sc.uri,
                        range: sc.range,
                        reason: 'Persistent cell with known publications.'
                    })]))
                    continue
                }
                const persId = iterGraph.addNode({
                    kind: 'persistent',
                    id: iterGraph.allocId('pers'),
                    scopeKey: sc.scopeKey,
                    varName: pName,
                    mode: cls.mode,
                    singleton: singletonFactories.has(sc.scopeKey),
                    ownDictionary: keyFacts.fields(sc, pName) != null,
                    init: new Set(),
                    label: `${sc.qualifiedName}#persistent(${pName})`
                })
                if (cls.mode === 'mutated') {
                    iterGraph.addTaint(new Set([persId]), {
                        uri: sc.uri,
                        range: sc.range,
                        expression: `persistent ${pName}`,
                        pathScope: { kind: 'all' },
                        kind: 'mutated_persistent_storage',
                        role: 'all',
                        reason: `Persistent variable "${pName}" in ${sc.qualifiedName} is mutated outside a single init-once guard.`
                    })
                }
                env.assign(pName, new Set([persId]))
            }

            // Initialize global variables conservatively as unknown
            for (const gName of sc.globalVars) {
                if (!env.hasBinding(gName)) {
                    const gId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('glob'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'opaque_expr',
                        inputVersions: new Set(),
                        reason: `Global variable "${gName}" may be read or mutated across workspaces.`
                    })
                    env.assign(gName, new Set([gId]))
                }
            }

            // Helper: apply post-statement dynamic mutation versions to all tracked variables in `targetEnv`
            // without retroactively tainting historical versions created before the eval/load/clear/base-mutation!
            const applyWorkspaceDynamicMutation = (
                targetEnv: FieldVarEnv,
                mutationRange: Range,
                mutationExpr: string,
                mutationReason: string,
                options?: { readonly onlyScriptOrGlobal?: boolean, readonly mayReadPreState?: boolean }
            ): void => {
                const onlyScriptOrGlobal = options?.onlyScriptOrGlobal === true
                const mayReadPreState = options?.mayReadPreState === true
                for (const [vName, vs] of Array.from(targetEnv.versionEntries())) {
                    if (vs.size === 0) {
                        continue
                    }
                    if (onlyScriptOrGlobal && !sc.isScriptGlobal && !sc.globalVars.has(vName)) {
                        continue
                    }
                    if (mayReadPreState) {
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: mutationRange,
                            expression: mutationExpr,
                            pathScope: { kind: 'all' },
                            kind: 'eval_or_assignin_taint',
                            role: 'reader',
                            reason: mutationReason
                        })
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: mutationRange,
                            expression: mutationExpr,
                            pathScope: { kind: 'all' },
                            kind: 'eval_or_assignin_taint',
                            role: 'existence_check',
                            reason: mutationReason
                        })
                    }
                    const dynId = iterGraph.addNode({
                        kind: 'dynamic_write',
                        id: iterGraph.allocId('dyn_ws'),
                        prev: vs,
                        sourceVersions: new Set(),
                        keyExpr: mutationExpr,
                        uri: sc.uri,
                        range: mutationRange,
                        pathScope: { kind: 'all' },
                        kindTag: 'eval_or_assignin_taint',
                        reason: mutationReason
                    })
                    targetEnv.replaceVersions(vName, new Set([dynId]))
                }
                for (const vName of Array.from(targetEnv.emptyNumericKeys())) {
                    if (!onlyScriptOrGlobal || sc.isScriptGlobal || sc.globalVars.has(vName)) {
                        targetEnv.deleteEmptyNumeric(vName)
                    }
                }
                for (const vName of Array.from(targetEnv.unmodeledLoopInputKeys())) {
                    if (!onlyScriptOrGlobal || sc.isScriptGlobal || sc.globalVars.has(vName)) {
                        targetEnv.deleteUnmodeledLoopInputs(vName)
                    }
                }
                if (!onlyScriptOrGlobal || sc.isScriptGlobal) {
                    targetEnv.clearAllAssigned()
                }
            }

            // Attach nested-shared mutation taints at scope exit (nested closures can mutate shared vars on any call).
            // Eval/assignin/run/load/clear mutations are applied inline at statement/call points (non-retroactive).
            const attachScopeTaints = (targetEnv: FieldVarEnv): void => {
                for (const mutVar of sc.nestedMutatedVars) {
                    const vs = targetEnv.getVersions(mutVar)
                    if (vs != null && vs.size > 0) {
                        iterGraph.addTaint(vs, {
                            uri: sc.uri,
                            range: sc.range,
                            expression: mutVar,
                            pathScope: { kind: 'all' },
                            kind: 'nested_shared_mutation',
                            role: 'all',
                            reason: `Shared variable "${mutVar}" is mutated inside a nested function in ${sc.qualifiedName}.`
                        })
                    }
                }
            }

            const getVarVersions = (curEnv: FieldVarEnv, name: string, range: Range): VersionSet => {
                const existing = curEnv.getVersions(name)
                if (existing != null && existing.size > 0) {
                    return existing
                }
                // Uninitialized or inherited/external identifier
                const unkId = iterGraph.addNode({
                    kind: 'unknown',
                    id: iterGraph.allocId('unk_var'),
                    uri: sc.uri,
                    range,
                    originClass: 'opaque_expr',
                    inputVersions: new Set(),
                    reason: `Variable "${name}" has no statically proven prior assignment in ${sc.qualifiedName}.`
                })
                return new Set([unkId])
            }

            const rangeKey = (r: Range): string =>
                `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`

            const makeAccessSiteKey = (
                effUri: string,
                effRange: Range,
                role: 'producer' | 'reader' | 'existence_check',
                syntaxKind: FieldOccurrenceSyntaxKind,
                sourceSiteRange: Range,
                path: readonly string[]
            ): string => {
                const callCtx = helperContext != null
                    ? `${helperContext.callSiteUri}|${rangeKey(helperContext.callSiteRange)}|${helperContext.helperName}`
                    : ''
                return `${effUri}|${rangeKey(effRange)}|${sc.scopeKey}|${rangeKey(sourceSiteRange)}|${callCtx}|${role}|${syntaxKind}|${pathToKey(path)}`
            }

            const unmodeledLoopBase = (curEnv: FieldVarEnv, rootVarName: string | undefined): VersionSet | undefined => {
                if (rootVarName == null || scopeState.activeKeySubst?.has(rootVarName) === true || scopeState.activeLambdaParams.has(rootVarName)) {
                    return undefined
                }
                return curEnv.getUnmodeledLoopInputs(rootVarName)
            }

            const unmodeledLoopTargetForBase = (baseExpr: FieldExpr, curEnv: FieldVarEnv): UnmodeledLoopTarget | undefined => {
                let cur: FieldExpr = baseExpr
                const suffixSegs: string[] = []
                while (cur.kind === 'indexed_access' || cur.kind === 'orderfields') {
                    if (cur.kind === 'indexed_access') {
                        const segs: string[] = []
                        for (const seg of cur.trailingSegments) {
                            if (seg.kind !== 'static') {
                                suffixSegs.length = 0
                                segs.length = 0
                                break
                            }
                            segs.push(seg.name)
                        }
                        suffixSegs.unshift(...segs)
                    }
                    cur = cur.base
                }
                let rootName: string | undefined
                let prefix: readonly string[] = []
                if (cur.kind === 'var') {
                    rootName = cur.name
                } else if (cur.kind === 'dotted_access') {
                    rootName = cur.rootName
                    prefix = cur.path
                } else if (cur.kind === 'call' && cur.calleeComponents.length >= 1) {
                    rootName = cur.calleeComponents[0].name
                    prefix = cur.calleeComponents.slice(1).map(c => c.name)
                }
                const headers = unmodeledLoopBase(curEnv, rootName)
                if (headers == null || headers.size === 0) {
                    return undefined
                }
                return {
                    headers,
                    prefix: suffixSegs.length > 0 ? [...prefix, ...suffixSegs] : prefix
                }
            }

            const unmodeledLoopTargetFromVar = (curEnv: FieldVarEnv, rootVarName: string | undefined): UnmodeledLoopTarget | undefined => {
                const headers = unmodeledLoopBase(curEnv, rootVarName)
                return headers != null && headers.size > 0 ? { headers, prefix: [] } : undefined
            }

            const unmodeledLoopRecordFields = (target: UnmodeledLoopTarget | undefined): Pick<UnlinkedAccessRecord, 'unmodeledLoopHeaders' | 'unmodeledLoopPrefix'> =>
                target != null
                    ? {
                            unmodeledLoopHeaders: target.headers,
                            unmodeledLoopPrefix: target.prefix.length > 0 ? target.prefix : undefined
                        }
                    : {}

            const unmodeledLoopInputsForValue = (expr: FieldExpr, curEnv: FieldVarEnv): VersionSet | undefined => {
                let cur: FieldExpr = expr
                while (cur.kind === 'orderfields') {
                    cur = cur.base
                }
                return cur.kind === 'var' ? unmodeledLoopBase(curEnv, cur.name) : undefined
            }

            const resolveFieldCallKeyPath = (
                expr: Extract<FieldExpr, { kind: 'setfield' | 'getfield' }>,
                keyArgExprs: readonly FieldExpr[]
            ): {
                readonly items: readonly KeyLiteralItem[]
                readonly path: readonly string[]
                readonly lastKey: KeyLiteralItem
                readonly viaSubst: boolean
            } | null => {
                let items: readonly KeyLiteralItem[] | undefined =
                    !expr.isDynamicOrIndexed && expr.literalPath != null && expr.literalPath.length > 0
                        ? expr.literalPath
                        : undefined
                let viaSubst = false
                if (items == null && scopeState.activeKeySubst != null && keyArgExprs.length > 0) {
                    const substPath: KeyLiteralItem[] = []
                    for (const kArg of keyArgExprs) {
                        if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                            substPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
                        } else if (kArg.kind === 'var') {
                            const substItem = scopeState.activeKeySubst.get(kArg.name)
                            if (substItem == null) {
                                return null
                            }
                            substPath.push(substItem)
                            viaSubst = true
                        } else {
                            return null
                        }
                    }
                    items = substPath
                }
                if (items == null || items.length === 0 || !items.every(k => isValidMatlabFieldName(k.key))) {
                    return null
                }
                return {
                    items,
                    path: items.map(k => k.key),
                    lastKey: items[items.length - 1],
                    viaSubst
                }
            }

            const canDeferSpecializedKeyArgs = (keyArgExprs: readonly FieldExpr[], baseVs: VersionSet): boolean =>
                isUnspecializedLocalHelper &&
                keyArgExprs.length > 0 &&
                keyArgExprs.every(kArg =>
                    (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) ||
                    (kArg.kind === 'var' && scopeState.specializedKeyParamNames.has(kArg.name))
                ) &&
                hasParamDependency(baseVs)

            const recordFieldPathCursors = (
                items: readonly KeyLiteralItem[],
                path: readonly string[],
                receiver: FieldReceiver,
                cursorKind: RecordedCursorSite['cursorKind'],
                versions: VersionSet,
                viaSubst: boolean
            ): void => {
                if (viaSubst && helperContext != null) {
                    return
                }
                for (let i = 0; i < items.length; i++) {
                    if (shouldRecordUsageCursor(items[i].range)) {
                        iterCursors.push({
                            range: items[i].range,
                            ...receiver,
                            path: path.slice(0, i + 1),
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind,
                            versions
                        })
                    }
                }
            }

            const emitAccess = (
                role: 'reader' | 'existence_check',
                baseVersions: VersionSet,
                path: readonly string[],
                rootVarName: string,
                occRange: Range,
                exprText: string,
                syntaxKind: FieldOccurrenceSyntaxKind,
                conditional: boolean,
                sourceSiteRange: Range = occRange,
                unmodeledTarget?: UnmodeledLoopTarget,
                linkedEnumeration = false
            ): RecordedAccessVisit => {
                const effUri = helperContext?.callSiteUri ?? sc.uri
                const effRange = helperContext?.callSiteRange ?? occRange
                const effExpr = helperContext?.callSiteExpr ?? exprText
                const effKind: FieldOccurrenceSyntaxKind = helperContext != null
                    ? (role === 'reader' ? 'helper_read' : 'helper_existence_check')
                    : syntaxKind
                const occ: FieldPathOccurrence = {
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    enclosingScope: sc.qualifiedName,
                    syntaxKind: effKind,
                    matchRole: 'exact',
                    conditional,
                    viaHelper: helperContext?.helperName
                }
                const visit = recordAccessVisit(
                    makeAccessSiteKey(effUri, effRange, role, effKind, sourceSiteRange, path),
                    role,
                    baseVersions,
                    path,
                    occ,
                    rootVarName,
                    conditional
                )
                // The dynamic site already carries the uncertainty. A concrete
                // instance of that site belongs only to the supplying argument.
                if (linkedEnumeration) return visit
                const fromUnmodeled = unmodeledTarget != null
                const label = role === 'reader' ? 'Read' : 'Existence check'
                iterUnlinked.push({
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    role,
                    isDynamic: false,
                    path,
                    baseVersions,
                    ...unmodeledLoopRecordFields(unmodeledTarget),
                    reason: fromUnmodeled
                        ? `${label} "${effExpr}" through unmodeled serial for-loop element.`
                        : `Unlinked ${label.toLowerCase()} "${effExpr}".`
                })
                return visit
            }

            const recordPossibleThrow = (targetEnv: FieldVarEnv): void => {
                if (scopeState.activeThrowEnvs != null) {
                    scopeState.activeThrowEnvs.push(targetEnv.clone())
                }
            }

            const evalExpr = (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv, suppressBaseRead = false): VersionSet => {
                const result = evalExprBody(expr, conditional, curEnv, suppressBaseRead)
                if (expr.kind !== 'var' && expr.kind !== 'call' && expr.kind !== 'unary_not' && fieldCalls.mayThrowExprSelf(sc, expr)) {
                    recordPossibleThrow(curEnv)
                }
                return result
            }

            const selectedFields = new WeakMap<VersionSet, { name: string, values: Map<string, VersionSet> }>()
            const bindStructs = (env: FieldVarEnv, facts: ReturnType<FieldStructGuards['after']>, range: Range): void => {
                if (facts.length === 0) return
                const paths = new Map<string, Set<string>>()
                for (const fact of facts) {
                    const known = paths.get(fact.name) ?? new Set<string>()
                    known.add(pathToKey(fact.path))
                    paths.set(fact.name, known)
                }
                for (const [name, structPaths] of paths) {
                    const from = env.getVersions(name)
                    if (from == null || from.size === 0 || !isTrackableLocalVar(sc, name)) continue
                    const id = iterGraph.addNode({
                        kind: 'copy', id: iterGraph.allocId('validated_struct'), from, structPaths, uri: sc.uri, range
                    })
                    env.assign(name, new Set([id]))
                }
            }
            const validatedValues = new Set<VersionId>()
            const structVectors = new Set<VersionId>()
            const emptyReplicas = new Set<VersionId>()
            const replicas = new Set<VersionId>()
            const isVectorView = (versions: VersionSet, replicated = false): boolean => {
                const stack = [...versions]
                let guarded = false
                const seen = new Set<VersionId>()
                while (stack.length > 0) {
                    const id = stack.pop() as VersionId
                    if ((replicated ? replicas : structVectors).has(id)) {
                        guarded = true
                        continue
                    }
                    if (seen.has(id)) continue
                    seen.add(id)
                    const node = iterGraph.nodes.get(id)
                    if (node?.kind === 'copy') stack.push(...node.from)
                    else if (node?.kind === 'branch_join' && node.unmodeledAlternative !== true) {
                        for (const branch of node.branches) stack.push(...branch)
                    } else if (replicated || !emptyReplicas.has(id)) return false
                }
                return guarded
            }
            // Calls in this evaluation can share the same substituted value graph.
            // Each call still records its own argument edges and return nodes.
            const boundOutputs = new Map<string, VersionSet[]>()
            const cacheHits = new Map<FieldExpr, VersionSet>()
            const comparedSlices = new Set<FieldExpr>()
            const callbackRows = new WeakMap<FieldExpr, VersionSet>()
            const projectedCells = new Map<VersionId, { layout: CellLayout, keys: string[] }>()
            const recordComparedSlices = (args: readonly FieldExpr[], numeric = false): void => {
                for (const arg of args.slice(0, 2)) {
                    const values = numeric && arg.kind === 'composite' ? arg.subExprs : [arg]
                    for (const v of values) {
                        if (v.kind === 'indexed_access' && v.indexKind === 'paren' && v.trailingSegments.length === 0 &&
                            (!numeric || v.base.kind === 'dotted_access' || v.indexExprs.some(e => e.kind === 'composite' && e.rawText.trim() === ':')) &&
                            (v.base.kind === 'var' || v.base.kind === 'dotted_access')) comparedSlices.add(v)
                    }
                }
            }
            const refineNonStruct = (env: FieldVarEnv, arg: Extract<FieldExpr, { kind: 'var' }>): void => {
                const from = env.getVersions(arg.name)
                if (from == null || from.size === 0) return
                const id = iterGraph.addNode({ kind: 'copy', id: iterGraph.allocId('validated'), uri: sc.uri, range: arg.range, from })
                validatedValues.add(id)
                env.assign(arg.name, new Set([id]))
            }
            const immediateCallbacks = new Set<FieldExpr>()
            const testClass = sc.scope instanceof MatlabFunctionScopeInfo && sc.scope.parentScope instanceof MatlabClassdefInfo &&
                sc.scope.parentScope.baseClasses.some(b => b.name === 'matlab.unittest.TestCase')
                ? sc.scope.parentScope
                : null
            const markImmediateCallback = (callee: string, args: readonly FieldExpr[]): FieldExpr | undefined => {
                const callback = args[0]
                // TestCase assertions call their literal zero-argument handle
                // synchronously. Its body still receives ordinary call analysis.
                if (testClass == null || sc.inputParams[0] !== 'testCase' || callback?.kind !== 'anonymous_func' ||
                    callback.params.length !== 0 || callback.bodyExpr.kind !== 'call') return
                const method = /^testCase\.((?:verify|assert)(?:Error|Warning|WarningFree))$/.exec(callee)?.[1]
                if (method == null || testClass.classInfo.functionScopes.has(method)) return
                immediateCallbacks.add(callback)
                // A warning-free qualification forwards the handle's output.
                // Keep other assertions and replaced receivers opaque.
                if (method.endsWith('WarningFree') && args.length === 1 && isGuaranteedSelfReceiver) {
                    const writes = new Set<string>()
                    collectWrittenVarsInStmts(sc.statements, writes)
                    if (!writes.has('testCase')) return callback.bodyExpr
                }
            }
            const evalExprBody = (expr: FieldExpr, conditional: boolean, curEnv: FieldVarEnv, suppressBaseRead = false): VersionSet => {
                switch (expr.kind) {
                    case 'literal':
                        return new Set()
                    case 'var': {
                        if (scopeState.activeLambdaParams.has(expr.name)) return curEnv.getVersions(expr.name) ?? new Set()
                        if (scopeState.activeKeySubst?.has(expr.name) === true) {
                            return new Set()
                        }
                        if (
                            !curEnv.hasBinding(expr.name) &&
                            !sc.localVarNames.has(expr.name) &&
                            !sc.globalVars.has(expr.name) &&
                            !sc.persistentVars.has(expr.name)
                        ) {
                            const resolvedBare = fieldCalls.getBound(sc, expr.name)
                            if (resolvedBare != null && resolvedBare !== 'external' && resolvedBare !== 'ambiguous' && resolvedBare !== 'unavailable') {
                                const outs = evalCallExpr({
                                    kind: 'call',
                                    calleeName: expr.name,
                                    calleeComponents: [{ name: expr.name, range: expr.range }],
                                    args: [],
                                    isCommandSyntax: false,
                                    range: expr.range,
                                    rawText: expr.name
                                }, conditional, curEnv, 1)
                                return outs[0] ?? new Set()
                            }
                        }
                        // A definite non-struct value has no version. Keep it distinct from an unbound input.
                        const primitive = (curEnv.isDefinitelyAssigned(expr.name) && !curEnv.hasVersions(expr.name)) ||
                            (curEnv.getVersions(expr.name)?.size === 0 && sc.localVarNames.has(expr.name) && !sc.hasCallerWorkspaceMutation)
                        const varVs = !suppressBaseRead && primitive &&
                            curEnv.getUnmodeledLoopInputs(expr.name) == null && isTrackableLocalVar(sc, expr.name)
                            ? new Set<VersionId>()
                            : getVarVersions(curEnv, expr.name, expr.range)
                        if (
                            !curEnv.isDefinitelyAssigned(expr.name) &&
                            !sc.globalVars.has(expr.name) &&
                            !sc.persistentVars.has(expr.name)
                        ) {
                            recordPossibleThrow(curEnv)
                        }
                        if (
                            curEnv.hasBinding(expr.name) ||
                            sc.localVarNames.has(expr.name) ||
                            sc.globalVars.has(expr.name) ||
                            sc.persistentVars.has(expr.name)
                        ) {
                            if (shouldRecordStructCursor(expr.range)) {
                                iterCursors.push({
                                    range: expr.range,
                                    rootVarName: expr.name,
                                    prefixPath: [],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'var_read',
                                    guardedValues: cacheHits.get(expr),
                                    versions: varVs
                                })
                            }
                        }
                        return varVs
                    }
                    case 'dotted_access': {
                        const rootVs = getVarVersions(curEnv, expr.rootName, expr.componentRanges[0])
                        if (shouldRecordStructCursor(expr.componentRanges[0])) {
                            iterCursors.push({
                                range: expr.componentRanges[0],
                                rootVarName: expr.rootName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'dotted_root',
                                versions: rootVs
                            })
                        }
                        // Record cursor site for each field segment in the dotted chain!
                        for (let i = 0; i < expr.path.length; i++) {
                            const componentRange = expr.componentRanges[i + 1]
                            if (!shouldRecordUsageCursor(componentRange) && !shouldRecordStructCursor(componentRange)) continue
                            const prefixPath = expr.path.slice(0, i + 1)
                            if (shouldRecordUsageCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: expr.rootName,
                                    path: prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'read',
                                    versions: rootVs
                                })
                            }
                            if (shouldRecordStructCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: expr.rootName,
                                    prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'dotted_segment',
                                    versions: rootVs
                                })
                            }
                        }
                        if (!suppressBaseRead) {
                            emitAccess(
                                'reader',
                                rootVs,
                                expr.path,
                                expr.rootName,
                                expr.componentRanges[expr.componentRanges.length - 1],
                                expr.rawText,
                                'dotted_read',
                                conditional,
                                undefined,
                                unmodeledLoopTargetFromVar(curEnv, expr.rootName)
                            )
                        }
                        return iterGraph.projectVersions(rootVs, expr.path, sc.uri, expr.range)
                    }
                    case 'dynamic_field': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const loop = fieldLoops.get(expr)
                        if (loop != null && expr.base.kind === 'var') {
                            const owner = expr.base.name
                            if (loop.recursive && helperContext == null) {
                                const visit = { read: expr.range, names: loop.names.range }
                                iterGraph.recursiveVisits.set(visit.read, visit)
                                iterGraph.recursiveVisits.set(visit.names, visit)
                            }
                            const visitFields = (source: VersionSet, path: readonly string[], key: string): void => {
                                const full = [...path, key]
                                emitAccess('reader', source, full, owner, expr.range, expr.rawText, 'helper_read', true, expr.range, undefined, true)
                                emitAccess('existence_check', source, full, owner, loop.names.range, loop.names.rawText, 'helper_existence_check',
                                    true, loop.names.range, undefined, true)
                            }
                            const concrete = !hasParamDependency(baseVs) && baseVs.size > 0
                            const known = concrete ? iterGraph.collectKnownTopLevelKeys(baseVs) : undefined
                            if (known?.isComplete === true && !loop.recursive) {
                                const values = new Set<VersionId>()
                                for (const key of known.keys) {
                                    visitFields(baseVs, [], key)
                                    for (const id of iterGraph.projectVersions(baseVs, [key], sc.uri, expr.range)) values.add(id)
                                }
                                return values
                            }
                            // Callers may be analyzed later. Bind each concrete value separately,
                            // retaining the original uncertainty for dynamic and recursive inputs.
                            finishEnumerations.push(() => iterGraph.visitEnumeratedFields(baseVs, loop.recursive, (source, path, key) => {
                                visitFields(source, path, key)
                                if (loop.recursive && [...baseVs].some(id => iterGraph.nodes.get(id)?.kind === 'param')) {
                                    visitFields(baseVs, path, key)
                                }
                            }))
                        }
                        // Check parametric key substitution!
                        const subst = keyAt(expr.keyExpr, curEnv)
                        const choices = subst == null
                            ? keyFacts.selector(sc, expr.keyExpr) ?? keyFacts.domains.names(sc, expr.keyExpr) ?? missingNamesAt(expr.keyExpr, curEnv)
                            : undefined
                        if (choices != null) {
                            const result = new Set<VersionId>()
                            const values = new Map<string, VersionSet>()
                            for (const key of choices) {
                                emitAccess('reader', baseVs, [key], fieldReceiver(expr.base).rootVarName,
                                    expr.keyRange, expr.rawText, 'helper_read', true, expr.range,
                                    unmodeledLoopTargetForBase(expr.base, curEnv))
                                const projected = iterGraph.projectVersions(baseVs, [key], sc.uri, expr.range)
                                values.set(key, projected)
                                for (const id of projected) result.add(id)
                            }
                            if (expr.keyExpr.kind === 'var') selectedFields.set(result, { name: expr.keyExpr.name, values })
                            return result
                        }
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return new Set()
                            }
                            const receiver = fieldReceiver(expr.base)
                            if (helperContext == null) {
                                if (shouldRecordUsageCursor(subst.range)) {
                                    iterCursors.push({
                                        range: subst.range,
                                        ...receiver,
                                        path: [subst.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'helper_key',
                                        versions: baseVs
                                    })
                                }
                            }
                            emitAccess(
                                'reader',
                                baseVs,
                                [subst.key],
                                receiver.rootVarName,
                                subst.range,
                                expr.rawText,
                                'helper_read',
                                conditional,
                                expr.range,
                                unmodeledLoopTargetForBase(expr.base, curEnv)
                            )
                            return iterGraph.projectVersions(baseVs, [subst.key], sc.uri, expr.range)
                        }
                        if (expr.keyVarName != null && scopeState.specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                            // Handled by per-call-site specialization; do not taint symbolic struct params when no unspecialized call exists
                            return new Set()
                        }
                        evalExpr(expr.keyExpr, conditional, curEnv)
                        if (shouldRecordUsageCursor(expr.keyRange)) {
                            iterCursors.push({
                                range: expr.keyRange,
                                rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                path: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'unsupported',
                                versions: baseVs,
                                unsupportedReason: `Dynamic field selector "${expr.rawText}" cannot be statically targeted.`
                            })
                        }
                        const excluded = keyFacts.excluded.get(expr)
                        if (excluded != null) iterGraph.excludedKeys.set(expr.range, excluded)
                        const reason = `Dynamic field read "${expr.rawText}".`
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'dynamic_field_access',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere) {
                            const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: true,
                                possibleKeys: namesAt(expr.keyExpr, curEnv) ?? keyFacts.argumentNames(sc, expr.keyExpr),
                                directMember: true,
                                path: [],
                                baseVersions: baseVs,
                                ...unmodeledLoopRecordFields(unmodeledTarget),
                                reason
                            })
                        }
                        const dynProj = iterGraph.addNode({
                            kind: 'dynamic_project',
                            id: iterGraph.allocId('dynproj'),
                            base: baseVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            reason
                        })
                        return new Set([dynProj])
                    }
                    case 'indexed_access': {
                        if (expr.indexKind === 'paren') {
                            const body = markImmediateCallback(expr.rawText.split('(', 1)[0].trim(), expr.indexExprs)
                            if (body != null && expr.trailingSegments.length === 0) return evalExpr(body, conditional, curEnv)
                        }
                        if (isGuaranteedSelfReceiver && expr.indexKind === 'paren' && expr.trailingSegments.length === 0 &&
                            expr.base.kind === 'dotted_access' && expr.base.rootName === sc.inputParams[0] &&
                            !scopeState.activeLambdaParams.has(expr.base.rootName) && expr.base.path.length === 1) {
                            const method = fieldCalls.privateStaticCall(sc, expr.base.path[0])
                            if (method != null) {
                                const call = {
                                    kind: 'call' as const,
                                    calleeName: method.qualifiedName,
                                    calleeComponents: [],
                                    args: expr.indexExprs,
                                    isCommandSyntax: false,
                                    range: expr.range,
                                    rawText: expr.rawText
                                }
                                return evalCallExprUnchecked(call, conditional, curEnv, 1, method)[0]
                            }
                        }
                        const handle = fieldCalls.handle(sc, expr)
                        if (handle != null) {
                            return evalCallExprUnchecked({
                                kind: 'call',
                                calleeName: handle.qualifiedName,
                                calleeComponents: [],
                                args: expr.indexExprs,
                                isCommandSyntax: false,
                                range: expr.range,
                                rawText: expr.rawText
                            }, true, curEnv, 1, handle)[0]
                        }
                        // A method on a formal receiver is parsed as indexing.
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && expr.base.kind === 'dotted_access' &&
                            expr.base.rootName === 'testCase' && sc.inputParams.includes(expr.base.rootName) &&
                            /^(verify|assert|assume|fatalAssert)Equal$/.test(expr.base.path.join('.'))) {
                            recordComparedSlices(expr.indexExprs)
                        }
                        const taintNamedIndexArg = (idx: FieldExpr, idxVs: VersionSet): void => {
                            if (idx.kind === 'name_value_arg' && idxVs.size > 0) {
                                const taintBase = {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' as const },
                                    kind: 'unresolved_call_edge' as const,
                                    reason: `Struct value passed via named argument "${idx.rawText}" to unmodeled method/handle call "${expr.rawText}".`
                                }
                                iterGraph.addTaint(idxVs, { ...taintBase, role: 'reader' })
                                iterGraph.addTaint(idxVs, { ...taintBase, role: 'existence_check' })
                            }
                        }
                        const baseVs = evalExpr(expr.base, conditional, curEnv)
                        for (const idx of expr.indexExprs) {
                            const idxVs = evalExpr(idx, conditional, curEnv)
                            taintNamedIndexArg(idx, idxVs)
                        }
                        // A direct slice passed to a read-only comparison has no
                        // field selector. Its index expressions still run above.
                        if (comparedSlices.has(expr)) return baseVs
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && expr.base.kind === 'var' &&
                            expr.indexExprs.length === 1 && isVectorView(baseVs)) return baseVs
                        // A static selection on a function result has no intervening array index.
                        if (expr.base.kind === 'call' && expr.indexKind === 'paren' && expr.indexExprs.length === 0 &&
                            expr.trailingSegments.length > 0 && expr.trailingSegments.every(s => s.kind === 'static') &&
                            typeof fieldCalls.getBound(sc, expr.base.calleeName) === 'object') {
                            const path = expr.trailingSegments.map(s => s.name)
                            const range = expr.trailingSegments[path.length - 1].range
                            emitAccess('reader', baseVs, path, '<expr>', range, expr.rawText, 'dotted_read', conditional)
                            return iterGraph.projectVersions(baseVs, path, sc.uri, range)
                        }
                        if (expr.indexKind === 'brace' && expr.trailingSegments.length === 0) {
                            const channel = expr.base.kind === 'var' ? retainedCells.get(expr.base.name) : undefined
                            if (channel != null && expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'var') {
                                return new Set([payloads.bind(channel, undefined)])
                            }
                            const layout = iterGraph.cellLayout(baseVs)
                            if (layout != null) {
                                const values = readCellSlots(layout, expr.indexExprs, scopeState.scalarCounters)
                                if (values != null) return values
                                // A logical mask selects one record only when the projection
                                // belongs to this exact cell version and the match is unique.
                                const mask = expr.indexExprs[0]
                                if (expr.indexExprs.length === 1 && mask.kind === 'call' && mask.calleeName === 'strcmp' &&
                                    mask.args.length === 2 && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'strcmp')) {
                                    const [names, key] = mask.args
                                    const ids = names.kind === 'var' ? curEnv.getVersions(names.name) : undefined
                                    const source = ids != null ? iterGraph.singleValue(ids) : undefined
                                    const projected = source != null ? projectedCells.get(source.id) : undefined
                                    if (projected?.layout === layout && key.kind === 'literal' && key.stringValue != null) {
                                        const i = projected.keys.indexOf(key.stringValue)
                                        if (i >= 0 && i === projected.keys.lastIndexOf(key.stringValue)) return layout.slots[i]
                                    }
                                }
                            }
                            const index = expr.indexExprs[0]
                            if (keyFacts.canBindSlots(sc) && expr.base.kind === 'var' && expr.base.name === 'varargin' &&
                                expr.indexExprs.length === 1 && index?.kind === 'literal' && index.numericValue != null &&
                                Number.isInteger(index.numericValue) && index.numericValue > 0 && baseVs.size === 1) {
                                const formal = iterGraph.nodes.get([...baseVs][0])
                                if (formal?.kind === 'param' && formal.scopeKey === sc.scopeKey &&
                                    formal.paramIndex === sc.inputParams.length - 1) {
                                    // Bind a constant varargin subscript independently of the other slots.
                                    const slot = formal.paramIndex + index.numericValue
                                    return new Set([iterGraph.getOrCreateParam(sc.scopeKey, slot,
                                        sc.qualifiedName + '#varargin{' + String(index.numericValue) + '}')])
                                }
                            }
                        }
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && baseVs.size === 0) return new Set()
                        if (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && baseVs.size > 0 &&
                            [...baseVs].every(id => validatedValues.has(id))) return new Set()
                        let hasDynamic = false
                        const staticTrail: string[] = []
                        for (const seg of expr.trailingSegments) {
                            if (seg.kind === 'static') {
                                staticTrail.push(seg.name)
                                if (shouldRecordUsageCursor(seg.range)) {
                                    iterCursors.push({
                                        range: seg.range,
                                        rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                        path: staticTrail,
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'unsupported',
                                        versions: baseVs,
                                        unsupportedReason: `Non-scalar indexed field access "${expr.rawText}" is not supported as a static target.`
                                    })
                                }
                            } else if (seg.kind === 'dynamic') {
                                hasDynamic = true
                                evalExpr(seg.keyExpr, conditional, curEnv)
                            } else {
                                for (const idx of seg.indexExprs) {
                                    const idxVs = evalExpr(idx, conditional, curEnv)
                                    taintNamedIndexArg(idx, idxVs)
                                }
                            }
                        }
                        // An individual cell and a flattened array preserve
                        // the fields of the element. Keep uncertainty about
                        // the container itself and about arbitrary subscripts.
                        const index = expr.indexExprs[0]
                        const scalarSlot = (index?.kind === 'literal' && index.numericValue != null) ||
                            (index?.kind === 'var' && scopeState.scalarCounters.has(index.name))
                        const elementTransfer = expr.indexExprs.length === 1 &&
                            ((expr.indexKind === 'brace' && scalarSlot && expr.trailingSegments.length === staticTrail.length) ||
                                (expr.indexKind === 'paren' && expr.trailingSegments.length === 0 && /\(\s*:\s*\)$/.test(expr.rawText)))
                        const payload = elementTransfer && expr.indexKind === 'brace' ? iterGraph.cellContents(baseVs) : undefined
                        const reason = hasDynamic
                            ? `Indexed dynamic field access "${expr.rawText}".`
                            : `Non-scalar indexed access "${expr.rawText}".`
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            elementTransfer,
                            pathScope: { kind: 'all' },
                            kind: 'non_scalar_indexing',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere && (hasDynamic || staticTrail.length > 0)) {
                            const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: hasDynamic,
                                directMember: hasDynamic && expr.indexKind === 'paren' && expr.trailingSegments.length === 1,
                                path: staticTrail,
                                baseVersions: baseVs,
                                ...unmodeledLoopRecordFields(unmodeledTarget),
                                reason
                            })
                        }
                        const unkElem = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('agg_elem'),
                            payload,
                            elementTransfer: elementTransfer ? (expr.indexKind === 'brace' ? 'read' : 'slice') : undefined,
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'aggregate_element',
                            container: expr.indexKind === 'paren' && expr.trailingSegments.length === 0 ? baseVs : undefined,
                            cellSlot: expr.indexKind === 'brace' && expr.trailingSegments.length === 0 &&
                                expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'literal' &&
                                expr.indexExprs[0].numericValue != null && Number.isInteger(expr.indexExprs[0].numericValue)
                                ? expr.indexExprs[0].numericValue - 1
                                : undefined,
                            inputVersions: baseVs,
                            reason
                        })
                        const last = expr.trailingSegments[staticTrail.length - 1]
                        if (elementTransfer && last?.kind === 'static') {
                            const source = new Set([unkElem])
                            const range = last.range
                            emitAccess('reader', source, staticTrail, fieldReceiver(expr.base).rootVarName, range, expr.rawText, 'dotted_read', true)
                            return iterGraph.projectVersions(source, staticTrail, sc.uri, range)
                        }
                        return new Set([unkElem])
                    }
                    case 'struct_conversion': {
                        const convVs = evalExpr(expr.valueExpr, conditional, curEnv)
                        const unkId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('struct_conv'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: convVs.size > 0 ? 'dependent_external_api' : 'opaque_expr',
                            inputVersions: convVs,
                            reason: expr.reason
                        })
                        return new Set([unkId])
                    }
                    case 'struct_literal': {
                        const isNonCell = (value: FieldExpr): boolean => {
                            if (value.kind === 'struct_literal') return true
                            if (numericFacts.proves(sc, value)) return true
                            if (value.kind === 'indexed_access' && value.indexKind === 'brace' &&
                                value.base.kind === 'var' && value.trailingSegments.length === 0) {
                                const source = curEnv.getVersions(value.base.name)
                                const layout = source == null ? undefined : iterGraph.cellLayout(source)
                                const slots = layout == null ? null : readCellSlots(layout, value.indexExprs, scopeState.scalarCounters)
                                return slots != null && (slots.size === 0 || iterGraph.isNonCellValue(slots))
                            }
                            const ids = value.kind === 'var' ? curEnv.getVersions(value.name) : undefined
                            return (ids != null && (iterGraph.isNonCellValue(ids) ||
                                (ids.size > 0 && [...ids].every(id => validatedValues.has(id))))) ||
                                isProvenNonCellValueExpr(value, name => fieldCalls.getBound(sc, name) === 'external' &&
                                    !fieldCalls.isBuiltinShadowedInWorkspace(sc, name))
                        }
                        const shape = expr.shape === 'unknown_cell'
                            ? deriveStructLiteralShape(expr.operands, isNonCell)
                            : expr
                        const fields = new Map<string, VersionSet>()
                        const fieldWrites = new Map<string, FieldPathOccurrence>()
                        let literals: Map<string, FieldStaticValue> | undefined
                        const slId = iterGraph.allocId('sl')

                        let hasDynamicKey = false
                        for (const operand of expr.operands) {
                            evalExpr(operand.keyExpr, conditional, curEnv)
                            const valVs = operand.valueExpr != null
                                ? evalExpr(operand.valueExpr, conditional, curEnv)
                                : new Set<VersionId>()
                            const knownKey = operand.knownKey
                            if (knownKey == null) {
                                hasDynamicKey = true
                                continue
                            }
                            if (!isValidMatlabFieldName(knownKey.key) || operand.valueExpr == null) {
                                continue
                            }
                            const literal = staticFieldValue(operand.valueExpr)
                            if (literal != null && operand.valueWrapper === 'direct') {
                                literals ??= new Map()
                                literals.set(knownKey.key, literal)
                            }
                            fields.set(knownKey.key, [...valVs].every(id => validatedValues.has(id)) ? new Set() : valVs)
                            fieldWrites.set(knownKey.key, {
                                uri: sc.uri,
                                range: knownKey.range,
                                expression: expr.rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: 'struct_literal',
                                matchRole: 'exact',
                                conditional,
                                originLabel: `${sc.qualifiedName}#struct`
                            })
                        }

                        const traceable = (value: FieldExpr): boolean => value.kind === 'var' || value.kind === 'dotted_access' ||
                            value.kind === 'call' || value.kind === 'indexed_access'
                        const checkAtCall = shape.shape === 'unknown_cell' &&
                            fields.size === expr.operands.length && expr.operands.every(op => op.valueExpr != null &&
                                (op.valueWrapper !== 'direct' || traceable(op.valueExpr) || isNonCell(op.valueExpr)))
                            ? expr.operands.flatMap(op => op.valueWrapper === 'direct' && op.valueExpr != null &&
                                traceable(op.valueExpr) && op.knownKey != null && !isNonCell(op.valueExpr)
                                ? [op.knownKey.key]
                                : [])
                            : undefined
                        iterGraph.addNode({
                            kind: 'struct_literal',
                            id: slId,
                            checkAtCall,
                            closedKeys: !hasDynamicKey && fields.size === expr.operands.length,
                            uri: sc.uri,
                            range: expr.range,
                            shape: shape.shape,
                            literals: fields.size === expr.operands.length ? literals : undefined,
                            fields,
                            fieldWrites,
                            label: `${sc.qualifiedName}#struct@${expr.range.start.line + 1}`
                        })

                        // Register cursor sites directly on StructLiteralVersion.fields/fieldWrites (not synthetic WriteVersion!)
                        for (const operand of expr.operands) {
                            const knownKey = operand.knownKey
                            if (knownKey == null || !isValidMatlabFieldName(knownKey.key)) {
                                continue
                            }
                            if (shouldRecordUsageCursor(knownKey.range)) {
                                iterCursors.push({
                                    range: knownKey.range,
                                    rootVarName: '<struct>',
                                    path: [knownKey.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'struct_key',
                                    versions: new Set([slId])
                                })
                            }
                        }

                        if (shape.shape !== 'scalar') {
                            iterGraph.addTaint(new Set([slId]), {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'all',
                                reason: shape.shapeReason ?? 'struct(...) literal is not provably scalar.'
                            })
                        }
                        if (hasDynamicKey) {
                            iterGraph.addTaint(new Set([slId]), {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'dynamic_field_access',
                                role: 'producer',
                                reason: `Dynamic field key in struct(...) literal "${expr.rawText}".`
                            })
                        }
                        return new Set([slId])
                    }
                    case 'isfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const receiver = fieldReceiver(expr.base)
                        const isEnforcedNode = scopeState.activeEnforcingIsfields?.has(expr) === true
                        if (expr.literalKeys != null) {
                            for (const lk of expr.literalKeys) {
                                // Skip legal MATLAB probes of impossible field names (e.g. "", "__proto__", "1bad")
                                if (!isValidMatlabFieldName(lk.key)) {
                                    continue
                                }
                                if (shouldRecordUsageCursor(lk.range)) {
                                    iterCursors.push({
                                        range: lk.range,
                                        ...receiver,
                                        path: [lk.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'isfield_key',
                                        versions: baseVs
                                    })
                                }
                                const visit = emitAccess(
                                    'existence_check',
                                    baseVs,
                                    [lk.key],
                                    receiver.rootVarName,
                                    lk.range,
                                    expr.rawText,
                                    'isfield_literal',
                                    conditional,
                                    expr.range,
                                    unmodeledLoopTargetForBase(expr.base, curEnv)
                                )
                                if (isEnforcedNode && scopeState.activeEnforcedVisits != null) {
                                    scopeState.activeEnforcedVisits.push(visit)
                                }
                            }
                        } else {
                            const subst = keyAt(expr.dynamicKey, curEnv)
                            const choices = expr.dynamicKey != null && subst == null
                                ? keyFacts.selector(sc, expr.dynamicKey) ?? keyFacts.domains.names(sc, expr.dynamicKey)
                                : undefined
                            if (choices != null && expr.dynamicKey != null) {
                                for (const key of choices) {
                                    emitAccess('existence_check', baseVs, [key], fieldReceiver(expr.base).rootVarName,
                                        expr.dynamicKey.range, expr.rawText, 'helper_existence_check', true, expr.range,
                                        unmodeledLoopTargetForBase(expr.base, curEnv))
                                }
                            } else if (subst != null) {
                                if (isValidMatlabFieldName(subst.key)) {
                                    if (helperContext == null) {
                                        if (shouldRecordUsageCursor(subst.range)) {
                                            iterCursors.push({
                                                range: subst.range,
                                                ...receiver,
                                                path: [subst.key],
                                                enclosingScope: sc.qualifiedName,
                                                scopeKey: sc.scopeKey,
                                                cursorKind: 'helper_key',
                                                versions: baseVs
                                            })
                                        }
                                    }
                                    const visit = emitAccess(
                                        'existence_check',
                                        baseVs,
                                        [subst.key],
                                        receiver.rootVarName,
                                        subst.range,
                                        expr.rawText,
                                        'isfield_literal',
                                        conditional,
                                        expr.range,
                                        unmodeledLoopTargetForBase(expr.base, curEnv)
                                    )
                                    if (isEnforcedNode && scopeState.activeEnforcedVisits != null) {
                                        scopeState.activeEnforcedVisits.push(visit)
                                    }
                                }
                            } else if (expr.keyVarName != null && scopeState.specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                                // Handled by per-call-site specialization; skip symbolic taint when no unspecialized call exists
                            } else {
                                if (expr.dynamicKey != null) {
                                    evalExpr(expr.dynamicKey, conditional, curEnv)
                                }
                                const reason = `Dynamic isfield check "${expr.rawText}".`
                                iterGraph.addTaint(baseVs, {
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    pathScope: { kind: 'all' },
                                    kind: 'dynamic_field_access',
                                    role: 'existence_check',
                                    reason
                                })
                                if (emitUnlinkedHere) {
                                    const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                                    iterUnlinked.push({
                                        uri: sc.uri,
                                        range: expr.range,
                                        expression: expr.rawText,
                                        role: 'existence_check',
                                        isDynamic: true,
                                        possibleKeys: namesAt(expr.dynamicKey, curEnv),
                                        directMember: true,
                                        path: [],
                                        baseVersions: baseVs,
                                        ...unmodeledLoopRecordFields(unmodeledTarget),
                                        reason
                                    })
                                }
                            }
                        }
                        return new Set()
                    }
                    case 'fieldnames': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        let fieldNames = expr.base.kind === 'var' ? keyFacts.fields(sc, expr.base.name) : undefined
                        if (fieldNames == null && baseVs.size > 0 && !hasParamDependency(baseVs)) {
                            const keys = iterGraph.collectKnownTopLevelKeys(baseVs)
                            if (keys.isComplete) fieldNames = [...keys.keys]
                        }
                        const reason = `fieldnames(...) introspection "${expr.rawText}".`
                        const excluded = keyFacts.excluded.get(expr)
                        if (excluded != null) {
                            iterGraph.excludedKeys.set(expr.range, excluded)
                            for (const name of excluded) {
                                emitAccess('existence_check', baseVs, [name], fieldReceiver(expr.base).rootVarName,
                                    expr.range, expr.rawText, 'helper_existence_check', true)
                            }
                        }
                        const first = sc.statements[0]
                        const selection = first?.kind === 'assign' && first.rhs === expr && first.lhs.kind === 'var'
                            ? keySubst?.get(first.lhs.name)
                            : undefined
                        const allowed = selection != null ? [selection.key] : keyFacts.checkedFields.get(expr)
                        if (allowed != null || (fieldLoops.enumerated(expr) && fieldNames != null && !hasParamDependency(baseVs))) {
                            for (const name of allowed ?? fieldNames ?? []) {
                                emitAccess('existence_check', baseVs, [name], fieldReceiver(expr.base).rootVarName,
                                    expr.range, expr.rawText, 'helper_existence_check', true)
                            }
                        } else {
                            iterGraph.addTaint(baseVs, {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'fieldnames_introspection',
                                role: 'existence_check',
                                reason
                            })
                            if (emitUnlinkedHere) {
                                const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    role: 'existence_check',
                                    isDynamic: true,
                                    path: [],
                                    baseVersions: baseVs,
                                    possibleKeys: fieldNames,
                                    directMember: true,
                                    kind: unmodeledTarget != null ? 'fieldnames_introspection' : undefined,
                                    ...unmodeledLoopRecordFields(unmodeledTarget),
                                    reason
                                })
                            }
                        }
                        const namesId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('fieldnames_ret'),
                            fieldNames,
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'independent_external_api',
                            inputVersions: new Set(),
                            reason: 'fieldnames(...) returns a cell array of field names, not a struct.'
                        })
                        return new Set([namesId])
                    }
                    case 'rmfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const receiver = fieldReceiver(expr.base)
                        if (expr.literalKeys != null) {
                            let curVs = baseVs
                            for (const lk of expr.literalKeys) {
                                if (!isValidMatlabFieldName(lk.key)) {
                                    continue
                                }
                                // Cursor on rmfield key selects pre-kill `(prev, [key])`!
                                if (shouldRecordUsageCursor(lk.range)) {
                                    iterCursors.push({
                                        range: lk.range,
                                        ...receiver,
                                        path: [lk.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'rmfield_key',
                                        versions: curVs
                                    })
                                }
                                const killReason = `Field "${lk.key}" removed by ${expr.rawText}.`
                                const killId = iterGraph.addNode({
                                    kind: 'kill',
                                    id: iterGraph.allocId('kill'),
                                    prev: curVs,
                                    path: [lk.key],
                                    uri: sc.uri,
                                    range: expr.range,
                                    reason: killReason
                                })
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: expr.range,
                                    expression: expr.rawText,
                                    role: 'producer',
                                    isDynamic: false,
                                    path: [lk.key],
                                    baseVersions: curVs,
                                    kind: 'unknown_origin_access',
                                    reason: killReason
                                })
                                curVs = new Set([killId])
                            }
                            return curVs
                        }
                        const subst = keyAt(expr.dynamicKey, curEnv)
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return baseVs
                            }
                            if (helperContext == null) {
                                if (shouldRecordUsageCursor(subst.range)) {
                                    iterCursors.push({
                                        range: subst.range,
                                        ...receiver,
                                        path: [subst.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'helper_key',
                                        versions: baseVs
                                    })
                                }
                            }
                            const killReason = `Field "${subst.key}" removed via helper ${expr.rawText}.`
                            const killId = iterGraph.addNode({
                                kind: 'kill',
                                id: iterGraph.allocId('kill'),
                                prev: baseVs,
                                path: [subst.key],
                                uri: sc.uri,
                                range: expr.range,
                                reason: killReason
                            })
                            if (emitUnlinkedHere) {
                                iterUnlinked.push({
                                    uri: helperContext?.callSiteUri ?? sc.uri,
                                    range: helperContext?.callSiteRange ?? expr.range,
                                    expression: helperContext?.callSiteExpr ?? expr.rawText,
                                    role: 'producer',
                                    isDynamic: false,
                                    path: [subst.key],
                                    baseVersions: baseVs,
                                    kind: 'unknown_origin_access',
                                    reason: killReason
                                })
                            }
                            return new Set([killId])
                        }
                        if (expr.keyVarName != null && scopeState.specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                            return baseVs
                        }
                        if (expr.dynamicKey != null) {
                            evalExpr(expr.dynamicKey, conditional, curEnv)
                        }
                        const reason = `Dynamic rmfield "${expr.rawText}".`
                        const dynKill = iterGraph.addNode({
                            kind: 'dynamic_kill',
                            id: iterGraph.allocId('dynkill'),
                            prev: baseVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            reason
                        })
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'producer',
                                isDynamic: true,
                                possibleKeys: namesAt(expr.dynamicKey, curEnv),
                                directMember: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_rmfield',
                                reason
                            })
                        }
                        return new Set([dynKill])
                    }
                    case 'setfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        // Always evaluate all key/index subexpressions so reads like `setfield(s, k.a, 1)` are never lost
                        const keyArgExprs = expr.allArgs.slice(1, Math.max(1, expr.allArgs.length - 1))
                        for (const kArg of keyArgExprs) {
                            evalExpr(kArg, conditional, curEnv)
                        }
                        const valVs = expr.valueExpr != null ? evalExpr(expr.valueExpr, conditional, curEnv) : new Set<VersionId>()

                        // Resolve static path either directly from literalPath or via keySubst
                        const resolvedKeyPath = resolveFieldCallKeyPath(expr, keyArgExprs)
                        if (resolvedKeyPath != null) {
                            const { items, path, lastKey, viaSubst } = resolvedKeyPath
                            const occ: FieldPathOccurrence = {
                                uri: viaSubst ? (helperContext?.callSiteUri ?? sc.uri) : sc.uri,
                                range: viaSubst ? (helperContext?.callSiteRange ?? lastKey.range) : lastKey.range,
                                expression: viaSubst ? (helperContext?.callSiteExpr ?? expr.rawText) : expr.rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: viaSubst ? 'helper_write' : 'setfield_literal',
                                matchRole: 'exact',
                                conditional,
                                originLabel: sc.qualifiedName,
                                viaHelper: viaSubst ? helperContext?.helperName : undefined
                            }
                            const wrId = iterGraph.addNode({
                                kind: 'write',
                                id: iterGraph.allocId('wr_sf'),
                                prev: baseVs,
                                path,
                                occurrence: occ,
                                siteId: viaSubst
                                    ? makeAccessSiteKey(occ.uri, occ.range, 'producer', occ.syntaxKind, expr.range, path)
                                    : undefined,
                                rhs: valVs
                            })
                            recordFieldPathCursors(
                                items,
                                path,
                                fieldReceiver(expr.base),
                                viaSubst ? 'helper_key' : 'write',
                                new Set([wrId]),
                                viaSubst
                            )
                            iterUnlinked.push({
                                uri: occ.uri,
                                range: occ.range,
                                expression: occ.expression,
                                role: 'producer',
                                isDynamic: false,
                                path,
                                baseVersions: baseVs,
                                kind: 'unknown_origin_access',
                                reason: `Unlinked setfield write "${occ.expression}".`
                            })
                            return new Set([wrId])
                        }
                        if (canDeferSpecializedKeyArgs(keyArgExprs, baseVs)) {
                            return baseVs
                        }
                        const reason = expr.dynamicReason ?? `Dynamic or indexed setfield "${expr.rawText}".`
                        const dynWr = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dynwr_sf'),
                            prev: baseVs,
                            sourceVersions: valVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            kindTag: 'dynamic_setfield_getfield',
                            reason
                        })
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'producer',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_setfield_getfield',
                                reason
                            })
                        }
                        return new Set([dynWr])
                    }
                    case 'getfield': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        // Always evaluate all key/index subexpressions so reads like `getfield(s, k.a)` are never lost
                        const keyArgExprs = expr.allArgs.slice(1)
                        for (const kArg of keyArgExprs) {
                            evalExpr(kArg, conditional, curEnv)
                        }
                        const receiver = fieldReceiver(expr.base)

                        const resolvedKeyPath = resolveFieldCallKeyPath(expr, keyArgExprs)
                        if (resolvedKeyPath != null) {
                            const { items, path, lastKey, viaSubst } = resolvedKeyPath
                            recordFieldPathCursors(
                                items,
                                path,
                                receiver,
                                viaSubst ? 'helper_key' : 'read',
                                baseVs,
                                viaSubst
                            )
                            emitAccess(
                                'reader',
                                baseVs,
                                path,
                                receiver.rootVarName,
                                lastKey.range,
                                expr.rawText,
                                viaSubst ? 'helper_read' : 'getfield_literal',
                                conditional,
                                expr.range,
                                unmodeledLoopTargetForBase(expr.base, curEnv)
                            )
                            return iterGraph.projectVersions(baseVs, path, sc.uri, expr.range)
                        }
                        if (canDeferSpecializedKeyArgs(keyArgExprs, baseVs)) {
                            return new Set()
                        }
                        const reason = expr.dynamicReason ?? `Dynamic or indexed getfield "${expr.rawText}".`
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'dynamic_setfield_getfield',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere) {
                            const unmodeledTarget = unmodeledLoopTargetForBase(expr.base, curEnv)
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_setfield_getfield',
                                ...unmodeledLoopRecordFields(unmodeledTarget),
                                reason
                            })
                        }
                        const dynProj = iterGraph.addNode({
                            kind: 'dynamic_project',
                            id: iterGraph.allocId('dynproj_gf'),
                            base: baseVs,
                            keyExpr: expr.rawText,
                            uri: sc.uri,
                            range: expr.range,
                            pathScope: { kind: 'all' },
                            reason
                        })
                        return new Set([dynProj])
                    }
                    case 'orderfields': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv)
                        for (let i = 1; i < expr.allArgs.length; i++) {
                            evalExpr(expr.allArgs[i], conditional, curEnv)
                        }
                        const cpId = iterGraph.addNode({
                            kind: 'copy',
                            id: iterGraph.allocId('ord'),
                            from: baseVs,
                            uri: sc.uri,
                            range: expr.range
                        })
                        return new Set([cpId])
                    }
                    case 'call': {
                        return evalCallExpr(expr, conditional, curEnv, 0)[0] ?? new Set()
                    }
                    case 'name_value_arg': {
                        return evalExpr(expr.valueExpr, conditional, curEnv)
                    }
                    case 'anonymous_func': {
                        // Capture free variables at handle-creation time and evaluate inline body reads!
                        const capturedSet = new Set<VersionId>()
                        for (const capVar of expr.capturedVars) {
                            const cv = curEnv.getVersions(capVar)
                            if (cv != null) {
                                for (const id of cv) {
                                    capturedSet.add(id)
                                }
                            }
                        }
                        const lambdaEnv = expr.params.length > 0 ? curEnv.clone() : curEnv
                        for (const p of expr.params) {
                            lambdaEnv.clear(p)
                        }
                        const row = callbackRows.get(expr)
                        if (row != null) lambdaEnv.assign(expr.params[0], row)
                        scopeState.withLambdaParams(expr.params, () => {
                            try {
                                evalExpr(expr.bodyExpr, true, lambdaEnv)
                            } catch (error) {
                                if (error !== mandatoryThrow) {
                                    throw error
                                }
                            }
                        })
                        // If handle is stored/escaped (returned as a value), attach conservative capture taint
                        const unkHandle = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('anon_fn'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'opaque_expr',
                            inputVersions: capturedSet,
                            reason: `Anonymous function handle "${expr.rawText}" captures struct state for deferred invocation.`
                        })
                        if (capturedSet.size > 0 && !immediateCallbacks.has(expr)) {
                            iterGraph.addTaint(capturedSet, {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'unresolved_call_edge',
                                role: 'reader',
                                reason: `Anonymous function "${expr.rawText}" captures struct variables; deferred invocation is modeled conservatively.`
                            })
                        }
                        return new Set([unkHandle])
                    }
                    case 'cell_literal': {
                        const inputs = new Set<VersionId>()
                        const slots: VersionSet[] = []
                        for (const el of expr.elements) {
                            const ev = evalExpr(el, conditional, curEnv)
                            slots.push(ev)
                            for (const id of ev) {
                                inputs.add(id)
                            }
                        }
                        const cellId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cell'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'aggregate_element',
                            inputVersions: inputs,
                            cell: expr.dimensions == null ? undefined : { ...expr.dimensions, slots, entries: { scope: sc, values: expr.elements } },
                            reason: 'Cell array literal.'
                        })
                        return new Set([cellId])
                    }
                    case 'short_circuit':
                    case 'unary_not': {
                        const outcome = evalLogicalExpr(expr, conditional, curEnv)
                        if (alwaysThrowsOutcome(outcome)) {
                            throw mandatoryThrow
                        }
                        return new Set()
                    }
                    case 'composite': {
                        const inputs = new Set<VersionId>()
                        const arithmetic = expr.arithmetic?.every(op => !workspaceResolvableNamesLower.has(op) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, op)) === true
                        if (arithmetic) recordComparedSlices(expr.subExprs, true)
                        // A vertical concatenation of known cell blocks retains
                        // the row order and boundaries of every component.
                        const vertical = expr.subExprs.length > 1 && expr.rawText.startsWith('[') &&
                            expr.subExprs.every(e => e.kind === 'call' && e.args.length === 0) &&
                            expr.rawText.replace(/\.\.\.[^\n]*\n/g, '').replace(/\s/g, '') ===
                                '[' + expr.subExprs.map(e => e.kind === 'call' ? e.calleeName + '()' : '').join(';') + ']' &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'vertcat')
                        const blocks: CellLayout[] = []
                        for (const sub of expr.subExprs) {
                            const sv = evalExpr(sub, conditional, curEnv)
                            if (vertical) {
                                const layout = iterGraph.cellLayout(sv)
                                if (layout != null) blocks.push(layout)
                            }
                            for (const id of sv) {
                                inputs.add(id)
                            }
                        }
                        if (vertical && blocks.length === expr.subExprs.length && blocks.every(b => b.columns === blocks[0].columns)) {
                            const cell = {
                                columns: blocks[0].columns,
                                rows: blocks.reduce((count, b) => count + b.rows, 0),
                                slots: blocks.flatMap(b => b.slots)
                            }
                            return new Set([iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('cell_stack'),
                                cell,
                                inputVersions: inputs,
                                uri: sc.uri,
                                range: expr.range,
                                originClass: 'aggregate_element',
                                reason: 'Vertical cell concatenation.'
                            })])
                        }
                        if (expr.subExprs.length === 1 && /^\w+\s*\(\s*:\s*\)\s*\.?'$/.test(expr.rawText) &&
                            isVectorView(inputs)) return inputs
                        if (arithmetic) {
                            for (const sub of expr.subExprs) {
                                if (sub.kind === 'var' && isTrackableLocalVar(sc, sub.name)) refineNonStruct(curEnv, sub)
                            }
                        }
                        const numericRange = /^\s*[-+]?\w+\s*:\s*[-+]?\w+\s*$/.test(expr.rawText) &&
                            !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'colon')
                        if (arithmetic || ((expr.isProvenNonCellScalar || numericRange) && [...inputs].every(id => validatedValues.has(id)))) {
                            return new Set()
                        }
                        const compId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('comp'),
                            container: /^\s*\[\s*[\w.]+(?:\s*[,;]\s*[\w.]+)+\s*\]\s*$/.test(expr.rawText) &&
                                !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'horzcat') && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'vertcat')
                                ? inputs
                                : undefined,
                            nonCell: expr.isProvenNonCellScalar,
                            numericProduct: expr.isProvenNonCellScalar &&
                                /^\s*\w+(?:\([^()]*\))?\s*\.\*/.test(expr.rawText) &&
                                !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'times'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'opaque_expr',
                            inputVersions: inputs,
                            reason: `Composite expression "${expr.rawText.slice(0, 80)}".`
                        })
                        return new Set([compId])
                    }
                    case 'unsupported': {
                        const unkId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('unsup'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'opaque_expr',
                            inputVersions: new Set(),
                            reason: expr.reason
                        })
                        return new Set([unkId])
                    }
                }
            }

            const evalLogicalExpr = (
                expr: FieldExpr,
                conditional: boolean,
                curEnv: FieldVarEnv
            ): LogicalOutcome => {
                return evaluateLogicalExpr(
                    expr,
                    conditional,
                    (other, otherConditional) => {
                        if (other.kind === 'literal') {
                            return UNKNOWN_LOGICAL_OUTCOME
                        }
                        if (switchInput?.emptyRest != null && other.kind === 'call' && other.calleeName === 'isempty' &&
                            other.args.length === 1 && other.args[0].kind === 'var' && other.args[0].name === 'varargin' &&
                            fieldCalls.getBound(sc, 'isempty') === 'external' && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'isempty')) {
                            return switchInput.emptyRest ? TRUE_LOGICAL_OUTCOME : FALSE_LOGICAL_OUTCOME
                        }
                        try {
                            evalExpr(other, otherConditional, curEnv)
                        } catch (error) {
                            if (error !== mandatoryThrow) {
                                throw error
                            }
                            recordPossibleThrow(curEnv)
                            return ALWAYS_THROW_OUTCOME
                        }
                        return UNKNOWN_LOGICAL_OUTCOME
                    },
                    unaryExpr => {
                        if (fieldCalls.mayThrowExprSelf(sc, unaryExpr)) {
                            recordPossibleThrow(curEnv)
                        }
                    }
                )
            }

            const propagateCalleeWorkspaceMutations = (
                callee: BoundScopeFieldIR,
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                curEnv: FieldVarEnv,
                mutatedCaller: boolean,
                mutatedBase: boolean
            ): void => {
                if (mutatedCaller) {
                    if (!scopeCallerEvalTainted.has(sc.scopeKey)) {
                        scopeCallerEvalTainted.add(sc.scopeKey)
                        changed = true
                        dirtyScopes.add(sc.scopeKey)
                    }
                    callerEvalMutated = true
                    applyWorkspaceDynamicMutation(
                        curEnv,
                        callExpr.range,
                        callExpr.rawText,
                        `Callee "${callee.qualifiedName}" executes evalin/assignin('caller', ...).`,
                        { mayReadPreState: true }
                    )
                }
                if (mutatedBase) {
                    if (!scopeBaseEvalTainted.has(sc.scopeKey)) {
                        scopeBaseEvalTainted.add(sc.scopeKey)
                        changed = true
                        dirtyScopes.add(sc.scopeKey)
                    }
                    baseEvalMutated = true
                    if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                        applyWorkspaceDynamicMutation(
                            curEnv,
                            callExpr.range,
                            callExpr.rawText,
                            `Callee "${callee.qualifiedName}" executes evalin/assignin('base', ...).`,
                            { onlyScriptOrGlobal: true, mayReadPreState: true }
                        )
                    }
                }
            }

            const boundCapturedInput = (arg: FieldExpr): boolean => {
                if (arg.kind === 'struct_literal') {
                    return !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'struct') &&
                        arg.originalCall?.args.every(boundCapturedInput) === true
                }
                return arg.kind !== 'call' || (fieldCalls.getBound(sc, arg.calleeName) === 'external' &&
                    !fieldCalls.isBuiltinShadowedInWorkspace(sc, arg.calleeName))
            }

            const evalCallExprUnchecked = (
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                conditional: boolean,
                curEnv: FieldVarEnv,
                minOutputs: number,
                method?: BoundScopeFieldIR
            ): VersionSet[] => {
                const resolved = method ?? fieldCalls.getBound(sc, callExpr.calleeName) ?? 'external'
                if (resolved === 'external') {
                    const first = callExpr.args[0]
                    if (callExpr.calleeName === 'feval' && first?.kind === 'literal' && first.stringValue != null &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'feval')) {
                        const fn = fieldCalls.getBound(sc, first.stringValue)
                        if (typeof fn === 'object') {
                            return evalCallExprUnchecked({ ...callExpr, calleeName: first.stringValue, args: callExpr.args.slice(1) },
                                conditional, curEnv, minOutputs, fn)
                        }
                    }
                    const body = markImmediateCallback(callExpr.calleeName, callExpr.args)
                    if (body != null && minOutputs <= 1) return [evalExpr(body, conditional, curEnv)]
                }
                const assertion = resolved === 'external' && callExpr.calleeComponents.length === 2 &&
                    callExpr.calleeComponents[0].name === 'testCase' &&
                    /^(verify|assert|assume|fatalAssert)/.test(callExpr.calleeComponents[1].name)
                if (assertion && /Equal$/.test(callExpr.calleeName)) recordComparedSlices(callExpr.args)
                if (resolved === 'external' && /^(isfinite|isnan|isinf|double|single|all|any|abs)$/.test(callExpr.calleeName) &&
                    !fieldCalls.isBuiltinShadowedInWorkspace(sc, callExpr.calleeName)) recordComparedSlices(callExpr.args, true)
                const argVersions: VersionSet[] = []
                if (resolved === 'external' && callExpr.calleeName === 'cellfun' && minOutputs <= 1 && callExpr.args[1]?.kind === 'var') {
                    const rows = curEnv.getVersions(callExpr.args[1].name)
                    const layout = rows == null ? undefined : iterGraph.cellLayout(rows)
                    if (layout?.entries != null && layout.slots.length > 0 && layout.slots.length <= MAX_SCOPE_UNROLL_STEPS &&
                        layout.slots.every(slot => {
                            const value = iterGraph.singleValue(slot)
                            return value?.kind === 'struct_literal' && value.shape === 'scalar'
                        })) {
                        const keys = projectedKeys(callExpr, layout.entries, sc, fieldCalls)
                        if (keys != null) {
                            // Evaluate the callback on all records. Its character results
                            // do not carry arbitrary fields from their source records.
                            const callback = callExpr.args[0]
                            callbackRows.set(callback, unionSets(...layout.slots))
                            evalExpr(callback, conditional, curEnv)
                            callbackRows.delete(callback)
                            recordPossibleThrow(curEnv)
                            const id = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('cell_keys'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'independent_external_api',
                                inputVersions: new Set(),
                                reason: 'Cell array of literal keys.'
                            })
                            projectedCells.set(id, { layout, keys })
                            return [new Set([id])]
                        }
                    }
                }
                const boundTables = new Set<number>()
                for (const [index, a] of callExpr.args.entries()) {
                    if (a.kind === 'anonymous_func' && a.params.length > 0 && typeof resolved === 'object') {
                        callbackRows.delete(a)
                        const table = callbackTable(resolved, index)
                        const layout = table == null ? undefined : iterGraph.cellLayout(argVersions[table])
                        if (layout != null && table != null) {
                            const columns = Array.from({ length: layout.columns }, () => new Set<VersionId>())
                            layout.slots.forEach((slot, i) => {
                                for (const id of slot) columns[i % layout.columns].add(id)
                            })
                            if (fieldCalls.getBound(resolved, 'size') === 'external' &&
                                !fieldCalls.isBuiltinShadowedInWorkspace(resolved, 'size') &&
                                onlyCallbackRows(resolved, table, index, columns.map(c => c.size === 0))) boundTables.add(table)
                            callbackRows.set(a, new Set([iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('row'),
                                uri: sc.uri,
                                range: a.range,
                                originClass: 'aggregate_element',
                                cell: { rows: 1, columns: columns.length, slots: columns },
                                inputVersions: unionSets(...columns),
                                reason: 'Callback receives one row of the cell table.'
                            })]))
                        }
                    }
                    const ids = evalExpr(a, conditional, curEnv)
                    argVersions.push(ids.size > 0 && [...ids].every(id => validatedValues.has(id)) ? new Set<VersionId>() : ids)
                }
                const outCount = Math.max(1, minOutputs)
                if (fieldCalls.classifyBoundCallEffect(sc, callExpr) === 'possible_throw') {
                    recordPossibleThrow(curEnv)
                }

                if (resolved === 'ambiguous' || resolved === 'unavailable') {
                    const allInputs = unionSets(...argVersions)
                    const reason = resolved === 'ambiguous'
                        ? `Ambiguous call target "${callExpr.calleeName}" (conflicting imports).`
                        : `Selected workspace target "${callExpr.calleeName}" has no analyzed body.`
                    iterGraph.addTaint(allInputs, {
                        uri: sc.uri,
                        range: callExpr.range,
                        expression: callExpr.rawText,
                        pathScope: { kind: 'all' },
                        kind: 'unresolved_call_edge',
                        role: 'all',
                        reason
                    })
                    return Array.from({ length: outCount }, () => new Set([
                        iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('ambig_ret'),
                            uri: sc.uri,
                            range: callExpr.range,
                            // The verified factory has a single no-argument constructor
                            // and initializes its private store with an empty struct.
                            originClass: resolved === 'unavailable' && singletonFactories.has(sc.scopeKey) && callExpr.args.length === 0
                                ? 'independent_external_api'
                                : 'dependent_external_api',
                            inputVersions: allInputs,
                            reason
                        })
                    ]))
                }

                if (resolved === 'external') {
                    const lowerName = callExpr.calleeName.toLowerCase()
                    const allInputs = unionSets(...argVersions)
                    if (lowerName === 'randstream') {
                        const stream = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('stream'),
                            stream: !fieldCalls.isBuiltinShadowedInWorkspace(sc, callExpr.calleeName),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'independent_external_api',
                            inputVersions: new Set(),
                            reason: 'RandStream returns a class instance.'
                        })
                        return [new Set([stream])]
                    }

                    // Inline non-retroactive dynamic workspace mutations (`eval`/`evalc`/`evalin`/`assignin`/`run`)
                    const captured = callExpr.capturedCall
                    if (captured != null && minOutputs <= 1 && typeof fieldCalls.getBound(sc, captured.calleeName) === 'object' &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'evalc') && captured.args.every(boundCapturedInput)) {
                        evalCallExpr(captured, conditional, curEnv, 0)
                        return [new Set()]
                    }
                    const evalTarget = !sc.shadowedBuiltins.has(lowerName)
                        ? classifyEvalWorkspaceCall(callExpr.calleeName, callExpr.args)
                        : null
                    if (evalTarget != null) {
                        const mutReason = `${lowerName}(...) executes or mutates dynamic workspace state.`
                        if (evalTarget === 'base') {
                            baseEvalMutated = true
                            scopeBaseEvalTainted.add(sc.scopeKey)
                            if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                                applyWorkspaceDynamicMutation(curEnv, callExpr.range, callExpr.rawText, mutReason, {
                                    onlyScriptOrGlobal: true,
                                    mayReadPreState: lowerName === 'evalin'
                                })
                            }
                        } else {
                            if (evalTarget === 'caller_or_dynamic') {
                                callerEvalMutated = true
                                scopeCallerEvalTainted.add(sc.scopeKey)
                            }
                            applyWorkspaceDynamicMutation(curEnv, callExpr.range, callExpr.rawText, mutReason, {
                                mayReadPreState: lowerName !== 'assignin'
                            })
                        }
                        return Array.from({ length: outCount }, () => new Set([
                            iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('eval_ret'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'opaque_expr',
                                inputVersions: allInputs,
                                reason: mutReason
                            })
                        ]))
                    }

                    // The recursive projection already records the field reads.
                    // Encoding its result returns text with no record aliases.
                    if (lowerName === 'jsonencode' && callExpr.args.length === 1 &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)) {
                        const input = callExpr.args[0]
                        const visitor = input.kind === 'call' ? fieldCalls.getBound(sc, input.calleeName) : undefined
                        if (typeof visitor === 'object' && fieldLoops.visitsFields(visitor)) return [new Set()]
                    }
                    if (lowerName === 'cell' && !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)) {
                        return [new Set([iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cell_alloc'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'aggregate_element',
                            inputVersions: new Set(),
                            elements: new Set(),
                            reason: 'Preallocated cell array.'
                        })])]
                    }
                    // Harmless pure MATLAB scalar/validation builtins (e.g. `isstruct(cfg)`, `isscalar(cfg)`, `numel(x)`)
                    if (HARMLESS_PURE_EXTERNAL_BUILTINS.has(lowerName) ||
                        (lowerName === 'repmat' && (argVersions[0]?.size === 0 ||
                            /^repmat\(\s*\(\s*1\s*:\s*[A-Za-z]\w*\s*\)\s*\.?'\s*,/.test(callExpr.rawText)))) {
                        return Array.from({ length: outCount }, () => new Set())
                    }

                    // Dimensions affect the layout, but only the first argument supplies elements.
                    // Retain aggregate uncertainty for queries about a particular element.
                    if ((lowerName === 'repmat' || lowerName === 'reshape') && argVersions.length >= 2 &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, lowerName)) {
                        const input = argVersions[0]
                        if (input.size === 0) return [new Set()]
                        if (isVectorView(input)) return [input]
                        const template = iterGraph.singleValue(input)
                        if (lowerName === 'repmat' && template?.kind === 'struct_literal' &&
                            template.shape === 'scalar' && template.fields.size > 0) {
                            const id = iterGraph.addNode({
                                kind: 'copy', id: iterGraph.allocId('replica'), from: input, uri: sc.uri, range: callExpr.range
                            })
                            replicas.add(id)
                            return [new Set([id])]
                        }
                        const array = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('array'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'aggregate_element',
                            container: input,
                            inputVersions: input,
                            reason: lowerName + ' preserves element values.'
                        })
                        const first = callExpr.args[0]
                        if (first?.kind === 'struct_literal' && first.operands.length === 0) emptyReplicas.add(array)
                        return [new Set([array])]
                    }

                    // Independent stateless external constructor allowlist (`jsondecode(fileread(...))`)
                    // ONLY when NO tracked struct/unknown argument flows in!
                    if (INDEPENDENT_STATELESS_EXTERNAL_APIS.has(lowerName) && allInputs.size === 0) {
                        return Array.from({ length: outCount }, () => new Set([
                            iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('indep_ext'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'independent_external_api',
                                inputVersions: new Set(),
                                reason: `Stateless external API call "${callExpr.calleeName}".`
                            })
                        ]))
                    }

                    // TestCase assertion methods (`testCase.verifyEqual(a, b)`): read-only verification calls,
                    // NOT unknown struct mutations!
                    if (assertion) {
                        return Array.from({ length: outCount }, () => new Set())
                    }

                    // Channel constructors return new System objects. Keep
                    // uncertain input reads, but do not alias a struct argument
                    // with the object returned by the constructor.
                    const newObject = (callExpr.calleeName === 'comm.RicianChannel' || callExpr.calleeName === 'comm.RayleighChannel') &&
                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, callExpr.calleeName)
                    if (allInputs.size > 0) {
                        const reason = `External or unindexed call "${callExpr.calleeName}" receives struct arguments.`
                        iterGraph.addTaint(allInputs, {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'unresolved_call_edge',
                            role: 'reader',
                            reason
                        })
                        iterGraph.addTaint(allInputs, {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'unresolved_call_edge',
                            role: 'existence_check',
                            reason
                        })
                        if (newObject) return [new Set()]
                        return Array.from({ length: outCount }, () => new Set([
                            iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('dep_ext'),
                                uri: sc.uri,
                                range: callExpr.range,
                                originClass: 'dependent_external_api',
                                inputVersions: allInputs,
                                reason
                            })
                        ]))
                    }

                    if (newObject) return [new Set()]
                    // Zero-struct-arg external call NOT on stateless allowlist -> opaque_expr (cannot assume disjoint!)
                    return Array.from({ length: outCount }, () => new Set([
                        iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('ext_opaque'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'opaque_expr',
                            inputVersions: new Set(),
                            reason: `External call "${callExpr.calleeName}" is outside the stateless allowlist.`
                        })
                    ]))
                }

                // Resolved workspace callee `resolved`!
                const callee = resolved
                const omittedArgIndices = new Set<number>()
                // Bind MATLAB R2021a+ `arguments` name-value struct parameters (Name=Value, 'Name', Value, or scalar struct)
                if (callee.nameValueParams.length > 0) {
                    const nvParam = callee.nameValueParams[callee.nameValueParams.length - 1]
                    const nvIdx = nvParam.paramIndex
                    const resolveNvField = (rawName: string): string | null => {
                        if (rawName.length === 0) {
                            return null
                        }
                        const exactCase = nvParam.fields.find(f => f.fieldName === rawName)
                        if (exactCase != null) {
                            return exactCase.fieldName
                        }
                        const lower = rawName.toLowerCase()
                        const ciMatches = new Set<string>()
                        for (const f of nvParam.fields) {
                            if (f.fieldName.toLowerCase() === lower) {
                                ciMatches.add(f.fieldName)
                            }
                        }
                        if (ciMatches.size === 1) {
                            return Array.from(ciMatches)[0]
                        }
                        if (ciMatches.size > 1) {
                            return null
                        }
                        // Prefix matching is unsound when `opts.?Class` expansions can introduce additional fields
                        if (nvParam.classPropertyExpansions.length > 0) {
                            return null
                        }
                        const prefixMatches = new Set<string>()
                        for (const f of nvParam.fields) {
                            if (f.fieldName.toLowerCase().startsWith(lower)) {
                                prefixMatches.add(f.fieldName)
                            }
                        }
                        return prefixMatches.size === 1 ? Array.from(prefixMatches)[0] : null
                    }

                    const nvFields = new Map<string, VersionSet>()
                    const nvFieldWrites = new Map<string, FieldPathOccurrence>()
                    const nvCursorPlaceholders = new Map<string, Omit<RecordedCursorSite, 'versions'>>()
                    const dynamicSources = new Set<VersionId>()
                    let hasDynamicNv = false
                    let directStructVs: VersionSet | null = null
                    let positionalProvidedCount = Math.min(callExpr.args.length, nvIdx)

                    if (callee.hasRepeatingArgs || callee.hasVarargin) {
                        // Variable-length positional args before `opts`: bind explicit `Name=Value` args cleanly,
                        // and conservatively taint any positional arg at or past `firstRepeatingParamIndex` (or `nvIdx`).
                        const repeatingBoundary = callee.firstRepeatingParamIndex ?? nvIdx
                        let positionalCount = 0
                        for (let aIdx = 0; aIdx < callExpr.args.length; aIdx++) {
                            const arg = callExpr.args[aIdx]
                            const aVs = argVersions[aIdx] ?? new Set<VersionId>()
                            if (arg.kind === 'name_value_arg') {
                                const canonicalField = resolveNvField(arg.name)
                                if (canonicalField != null) {
                                    nvFields.set(canonicalField, aVs)
                                    nvFieldWrites.set(canonicalField, {
                                        uri: sc.uri,
                                        range: arg.nameRange,
                                        enclosingScope: sc.qualifiedName,
                                        expression: arg.rawText,
                                        syntaxKind: 'struct_literal',
                                        matchRole: 'exact',
                                        conditional,
                                        originLabel: sc.qualifiedName
                                    })
                                    if (shouldRecordUsageCursor(arg.nameRange)) {
                                        nvCursorPlaceholders.set(canonicalField, {
                                            range: arg.nameRange,
                                            rootVarName: nvParam.paramName,
                                            path: [canonicalField],
                                            enclosingScope: sc.qualifiedName,
                                            scopeKey: sc.scopeKey,
                                            cursorKind: 'struct_key'
                                        })
                                    } else {
                                        nvCursorPlaceholders.delete(canonicalField)
                                    }
                                } else {
                                    hasDynamicNv = true
                                    for (const id of aVs) dynamicSources.add(id)
                                }
                            } else {
                                const posIdx = positionalCount
                                positionalCount += 1
                                if (posIdx >= repeatingBoundary) {
                                    hasDynamicNv = true
                                    for (const id of aVs) dynamicSources.add(id)
                                }
                            }
                        }
                        positionalProvidedCount = Math.min(positionalCount, nvIdx)
                    } else {
                        // Omitted optional positional arguments may precede `Name=Value` arguments:
                        // start NV parsing at `min(nvIdx, firstNvIdx)` and mark skipped positional slots omitted.
                        const firstNvIdx = callExpr.args.findIndex(a => a.kind === 'name_value_arg')
                        const nvStartIdx = firstNvIdx >= 0 ? Math.min(nvIdx, firstNvIdx) : nvIdx
                        positionalProvidedCount = Math.min(callExpr.args.length, nvStartIdx)
                        const trailingArgs = callExpr.args.slice(nvStartIdx)
                        const trailingVs = argVersions.slice(nvStartIdx)
                        if (
                            trailingArgs.length === 1 &&
                            trailingArgs[0].kind !== 'name_value_arg' &&
                            !(trailingArgs[0].kind === 'literal' && trailingArgs[0].scalarType === 'string')
                        ) {
                            // MATLAB allows passing a scalar struct directly in place of name-value pairs (`f(x, s)`)
                            directStructVs = trailingVs[0] ?? new Set<VersionId>()
                        } else {
                            let t = 0
                            while (t < trailingArgs.length) {
                                const arg = trailingArgs[t]
                                if (arg.kind === 'name_value_arg') {
                                    const valVs = trailingVs[t] ?? new Set<VersionId>()
                                    const canonicalField = resolveNvField(arg.name)
                                    if (canonicalField != null) {
                                        nvFields.set(canonicalField, valVs)
                                        nvFieldWrites.set(canonicalField, {
                                            uri: sc.uri,
                                            range: arg.nameRange,
                                            enclosingScope: sc.qualifiedName,
                                            expression: arg.rawText,
                                            syntaxKind: 'struct_literal',
                                            matchRole: 'exact',
                                            conditional,
                                            originLabel: sc.qualifiedName
                                        })
                                        if (shouldRecordUsageCursor(arg.nameRange)) {
                                            nvCursorPlaceholders.set(canonicalField, {
                                                range: arg.nameRange,
                                                rootVarName: nvParam.paramName,
                                                path: [canonicalField],
                                                enclosingScope: sc.qualifiedName,
                                                scopeKey: sc.scopeKey,
                                                cursorKind: 'struct_key'
                                            })
                                        } else {
                                            nvCursorPlaceholders.delete(canonicalField)
                                        }
                                    } else {
                                        hasDynamicNv = true
                                        for (const id of valVs) dynamicSources.add(id)
                                    }
                                    t += 1
                                } else if (
                                    arg.kind === 'literal' &&
                                    arg.scalarType === 'string' &&
                                    arg.stringValue != null &&
                                    t + 1 < trailingArgs.length &&
                                    trailingArgs[t + 1].kind !== 'name_value_arg'
                                ) {
                                    const valVs = trailingVs[t + 1] ?? new Set<VersionId>()
                                    const keyRange = arg.innerRange ?? arg.range
                                    const canonicalField = resolveNvField(arg.stringValue)
                                    if (canonicalField != null) {
                                        nvFields.set(canonicalField, valVs)
                                        nvFieldWrites.set(canonicalField, {
                                            uri: sc.uri,
                                            range: keyRange,
                                            enclosingScope: sc.qualifiedName,
                                            expression: `${arg.stringValue}`,
                                            syntaxKind: 'struct_literal',
                                            matchRole: 'exact',
                                            conditional,
                                            originLabel: sc.qualifiedName
                                        })
                                        if (shouldRecordUsageCursor(keyRange)) {
                                            nvCursorPlaceholders.set(canonicalField, {
                                                range: keyRange,
                                                rootVarName: nvParam.paramName,
                                                path: [canonicalField],
                                                enclosingScope: sc.qualifiedName,
                                                scopeKey: sc.scopeKey,
                                                cursorKind: 'struct_key'
                                            })
                                        } else {
                                            nvCursorPlaceholders.delete(canonicalField)
                                        }
                                    } else {
                                        hasDynamicNv = true
                                        for (const id of valVs) dynamicSources.add(id)
                                    }
                                    t += 2
                                } else {
                                    hasDynamicNv = true
                                    const aVs = trailingVs[t] ?? new Set<VersionId>()
                                    for (const id of aVs) dynamicSources.add(id)
                                    t += 1
                                }
                            }
                        }
                    }

                    let nvOverrideSet: VersionSet
                    if (directStructVs != null) {
                        nvOverrideSet = directStructVs
                    } else {
                        const nvSlId = iterGraph.addNode({
                            kind: 'struct_literal',
                            id: iterGraph.allocId('nv_call'),
                            closedKeys: !hasDynamicNv && nvParam.classPropertyExpansions.length === 0,
                            uri: sc.uri,
                            range: callExpr.range,
                            shape: 'scalar',
                            fields: nvFields,
                            fieldWrites: nvFieldWrites,
                            label: `${sc.qualifiedName}#nvCall(${callee.qualifiedName})@${callExpr.range.start.line + 1}`
                        })
                        nvOverrideSet = new Set([nvSlId])
                        if (hasDynamicNv) {
                            const dynNvId = iterGraph.addNode({
                                kind: 'dynamic_write',
                                id: iterGraph.allocId('dyn_nv'),
                                prev: nvOverrideSet,
                                sourceVersions: dynamicSources,
                                keyExpr: callExpr.rawText,
                                uri: sc.uri,
                                range: callExpr.range,
                                pathScope: { kind: 'all' },
                                kindTag: 'dynamic_field_access',
                                reason: `Dynamic, repeating, or unrecognized name-value argument in "${callExpr.rawText}" cannot be statically resolved.`
                            })
                            nvOverrideSet = new Set([dynNvId])
                        }
                        for (const placeholder of nvCursorPlaceholders.values()) {
                            iterCursors.push({ ...placeholder, versions: nvOverrideSet })
                        }
                    }

                    // Mark positional slots [positionalProvidedCount .. nvIdx - 1] explicitly omitted
                    for (let k = positionalProvidedCount; k < nvIdx; k++) {
                        omittedArgIndices.add(k)
                    }
                    const nextArgVersions: VersionSet[] = argVersions.slice(0, positionalProvidedCount)
                    while (nextArgVersions.length < nvIdx) {
                        nextArgVersions.push(new Set())
                    }
                    nextArgVersions.push(nvOverrideSet)
                    argVersions.splice(0, argVersions.length, ...nextArgVersions)
                } else {
                    for (let k = argVersions.length; k < callee.inputParams.length; k++) {
                        omittedArgIndices.add(k)
                    }
                }
                const rest = callee.inputParams.length - 1
                if (callee.inputParams[rest] === 'varargin') {
                    const slots = argVersions.splice(rest)
                    argVersions.push(new Set([iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('args'),
                        uri: sc.uri,
                        range: callExpr.range,
                        originClass: 'aggregate_element',
                        cell: { rows: 1, columns: slots.length, slots },
                        inputVersions: unionSets(...slots),
                        reason: 'Variable-length input argument list.'
                    })]))
                    argVersions.push(...slots)
                }
                const callSiteId = `${sc.scopeKey}@${callExpr.range.start.line}:${callExpr.range.start.character}->${callee.scopeKey}`
                const checked = keyFacts.membershipKeys.get(callExpr)
                if (checked != null) {
                    const receiver = fieldReceiver(callExpr.args[0])
                    for (const name of checked) {
                        emitAccess('existence_check', argVersions[0], [name], receiver.rootVarName,
                            callExpr.range, callExpr.rawText, 'helper_existence_check', true)
                    }
                }
                const publication = memoized.publications.get(callExpr)
                if (publication != null) payloads.bind(publication.channel, undefined, curEnv.getVersions(publication.value) ?? new Set())
                const direct = memoized.directReads.get(callExpr)
                const retained = new Map<number, Set<VersionId>>()
                cellFlows.get(callee.scopeKey)?.bind(callExpr.args, keyFacts, (channel, transfer, key) => {
                    if (transfer.direction === 'input') {
                        const values = argVersions[transfer.index]
                        if (values != null) payloads.bind(channel, key, values)
                    } else {
                        const param = payloads.bind(channel, key)
                        const ids = retained.get(transfer.index) ?? new Set<VersionId>()
                        ids.add(param)
                        retained.set(transfer.index, ids)
                    }
                })

                // Cycle check
                if (callStack.has(callee.scopeKey)) {
                    const allInputs = unionSets(...argVersions)
                    const reason = `Recursive call cycle involving "${callee.qualifiedName}".`
                    iterGraph.addTaint(allInputs, {
                        uri: sc.uri,
                        range: callExpr.range,
                        expression: callExpr.rawText,
                        pathScope: { kind: 'all' },
                        kind: 'recursive_cycle',
                        role: 'all',
                        reason
                    })
                    return Array.from({ length: outCount }, () => {
                        const cycleId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cycle_ret'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'dependent_external_api',
                            inputVersions: allInputs,
                            reason
                        })
                        iterGraph.addTaint(new Set([cycleId]), {
                            uri: sc.uri,
                            range: callExpr.range,
                            expression: callExpr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'recursive_cycle',
                            role: 'all',
                            reason
                        })
                        return new Set([cycleId])
                    })
                }

                // Parametric 1-level literal-key / static key-list helper specialization (e.g., `getField`, `copyConfiguredKnobs`, `resolveNumericAxis`)
                const fallback = keyFacts.domains.fallbackKey(callee, callExpr)
                if ((callee.keyParamIndices.length > 0 || callee.keyListParamIndices.length > 0 || fallback != null) && specializationDepth < 1) {
                    const literalSubst = new Map<string, KeyLiteralItem>()
                    if (fallback != null) literalSubst.set(...fallback)
                    const listSubst = new Map<string, readonly KeyLiteralItem[]>()
                    let allKeyParamsLiteral = true
                    for (const kIdx of callee.keyParamIndices) {
                        const kParamName = callee.inputParams[kIdx]
                        const kArgExpr = callExpr.args[kIdx]
                        if (
                            kParamName != null &&
                            kArgExpr != null &&
                            kArgExpr.kind === 'literal' &&
                            kArgExpr.scalarType === 'string' &&
                            kArgExpr.stringValue != null
                        ) {
                            literalSubst.set(kParamName, {
                                key: kArgExpr.stringValue,
                                range: kArgExpr.innerRange ?? kArgExpr.range
                            })
                        } else {
                            allKeyParamsLiteral = false
                            break
                        }
                    }
                    if (allKeyParamsLiteral) {
                        for (const klIdx of callee.keyListParamIndices) {
                            const klParamName = callee.inputParams[klIdx]
                            const klArgExpr = callExpr.args[klIdx]
                            const parsedList = klArgExpr != null ? parseStaticRowStringArrayLiterals(klArgExpr) : null
                            if (klParamName != null && parsedList != null && parsedList.length > 0) {
                                listSubst.set(klParamName, parsedList)
                            } else {
                                allKeyParamsLiteral = false
                                break
                            }
                        }
                    }

                    if (allKeyParamsLiteral && (literalSubst.size > 0 || listSubst.size > 0)) {
                        // Always link non-key caller arguments to callee's symbolic ParamVersion nodes so
                        // formal producer queries inside primary or mixed helpers see specialized callers.
                        // Mark edges as specializedOnly when the callee's unspecialized body carries dynamic
                        // taints so forward consumption walks from specialized callers stay isolated!
                        const calleeSuppressesUnspecialized =
                            !callee.isPrimaryFunction &&
                            !callee.isClassMethod &&
                            !callee.isScriptGlobal &&
                            !helperCalledUnspecialized.has(callee.scopeKey)
                        if (!isUnspecializedLocalHelper) {
                            if (calleeSuppressesUnspecialized) suppressedCallees.add(callee.scopeKey)
                            const specializedOnly = !calleeSuppressesUnspecialized
                            for (let k = 0; k < Math.min(argVersions.length, callee.inputParams.length); k++) {
                                const pName = callee.inputParams[k]
                                if (
                                    pName != null &&
                                    !callee.keyParamIndices.includes(k) &&
                                    !callee.keyListParamIndices.includes(k) &&
                                    argVersions[k].size > 0
                                ) {
                                    const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                                    iterGraph.linkCallArgToParam(paramId, argVersions[k], conditional, specializedOnly)
                                    const edgeSig = `${callSiteId}|${k}|${conditional ? '1' : '0'}|${specializedOnly ? 's' : 'u'}|${describeVersionSetSig(iterGraph, argVersions[k], 0, versionSetSigMemo)}`
                                    iterCallEdgeSigs.add(edgeSig)
                                    if (!prevCallEdgeSigs.has(edgeSig)) {
                                        changed = true
                                        dirtyScopes.add(callee.scopeKey)
                                    }
                                }
                            }
                        }

                        // Record cursor sites on the literal key argument(s) at the call site!
                        const recordSpecializedKeyCursor = (
                            item: KeyLiteralItem,
                            targetSpec: KeyTargetSpec | undefined,
                            paramKindLabel: string
                        ): void => {
                            if (!shouldRecordUsageCursor(item.range)) {
                                return
                            }
                            // Bind cursor strictly to the uniquely proven struct parameter + prefix; never guess arg 0!
                            if (targetSpec == null || targetSpec === 'ambiguous') {
                                iterCursors.push({
                                    range: item.range,
                                    rootVarName: '<expr>',
                                    path: [item.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'unsupported',
                                    versions: new Set(),
                                    unsupportedReason: `Helper ${paramKindLabel} parameter in "${callee.qualifiedName}" targets multiple or non-parameter structs and cannot be uniquely bound at the call site.`
                                })
                                return
                            }
                            const structArgIdx = targetSpec.paramIndex
                            iterCursors.push({
                                range: item.range,
                                ...fieldReceiver(callExpr.args[structArgIdx]),
                                path: [...targetSpec.prefix, item.key],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'helper_key',
                                versions: argVersions[structArgIdx] ?? new Set<VersionId>()
                            })
                        }
                        for (const kIdx of callee.keyParamIndices) {
                            const kArgExpr = callExpr.args[kIdx]
                            if (kArgExpr?.kind === 'literal' && kArgExpr.stringValue != null && isValidMatlabFieldName(kArgExpr.stringValue)) {
                                recordSpecializedKeyCursor(
                                    { key: kArgExpr.stringValue, range: kArgExpr.innerRange ?? kArgExpr.range },
                                    callee.keyTargetSpecByKeyParam.get(kIdx),
                                    'key'
                                )
                            }
                        }
                        for (const klIdx of callee.keyListParamIndices) {
                            const klParamName = callee.inputParams[klIdx]
                            const items = klParamName != null ? listSubst.get(klParamName) : undefined
                            if (items == null) {
                                continue
                            }
                            const targetSpec = callee.keyListTargetSpecByParam.get(klIdx)
                            for (const item of items) {
                                recordSpecializedKeyCursor(item, targetSpec, 'key-list')
                            }
                        }

                        const nextStack = new Set(callStack)
                        nextStack.add(callee.scopeKey)
                        const specRes = evaluateScope(
                            callee,
                            argVersions,
                            literalSubst.size > 0 ? literalSubst : null,
                            listSubst.size > 0 ? listSubst : null,
                            {
                                helperName: callee.qualifiedName,
                                callSiteUri: sc.uri,
                                callSiteRange: callExpr.range,
                                callSiteExpr: callExpr.rawText
                            },
                            nextStack,
                            specializationDepth + 1,
                            conditional
                        )
                        propagateCalleeWorkspaceMutations(
                            callee,
                            callExpr,
                            curEnv,
                            specRes.callerEvalMutated,
                            specRes.baseEvalMutated
                        )
                        return Array.from({ length: Math.max(outCount, specRes.outputs.length) }, (_, r) => {
                            const body = specRes.outputs[r] ?? new Set()
                            if (body.size === 0) {
                                return new Set()
                            }
                            const retId = iterGraph.addNode({
                                kind: 'call_return',
                                id: iterGraph.allocId('ret_spec'),
                                callSiteId,
                                calleeScopeKey: callee.scopeKey,
                                outputIndex: r,
                                body,
                                label: `${callee.qualifiedName}#out[${r}]`
                            })
                            return new Set([retId])
                        })
                    }
                }

                // Normal workspace call: link caller arg versions -> callee ParamVersion nodes!
                if (!isUnspecializedLocalHelper) {
                    if (callee.keyParamIndices.length > 0 || callee.keyListParamIndices.length > 0 || keyFacts.domains.fallback(callee) != null) {
                        if (!helperCalledUnspecialized.has(callee.scopeKey)) {
                            helperCalledUnspecialized.add(callee.scopeKey)
                            changed = true
                            dirtyScopes.add(callee.scopeKey)
                        }
                    }
                    for (let k = 0; k < argVersions.length; k++) {
                        if (omittedArgIndices.has(k)) {
                            continue
                        }
                        const pName = callee.hasVarargin && k > rest ? 'varargin{' + String(k - rest) + '}' : callee.inputParams[k]
                        if (pName != null) {
                            const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                            if (argVersions[k].size === 0) {
                                iterGraph.primitiveArguments.add(paramId)
                                continue
                            }
                            iterGraph.linkCallArgToParam(paramId, argVersions[k], conditional, boundTables.has(k))
                            const edgeSig = `${callSiteId}|${k}|${conditional ? '1' : '0'}|${describeVersionSetSig(iterGraph, argVersions[k], 0, versionSetSigMemo)}`
                            iterCallEdgeSigs.add(edgeSig)
                            if (!prevCallEdgeSigs.has(edgeSig)) {
                                changed = true
                                dirtyScopes.add(callee.scopeKey)
                            }
                        }
                    }
                }

                // A switch on an unchanged argument or one of its literal fields
                // selects the return layout for this call. Keep the generic summary
                // for other callers.
                let summaryKey = callee.scopeKey
                let selector: typeof switchInput
                if (!callee.hasCallerWorkspaceMutation) {
                    const branch = callee.statements.find(s => s.kind === 'branch' && s.switchExpr != null)
                    const test = branch?.kind === 'branch' ? branch.switchExpr : undefined
                    if ((test?.kind === 'var' && callee.hasVarargout) || (test?.kind === 'dotted_access' && test.path.length === 1)) {
                        const name = test.kind === 'var' ? test.name : test.rootName
                        const input = callee.inputParams.indexOf(name)
                        const record = test.kind === 'dotted_access' && argVersions[input] != null
                            ? iterGraph.singleValue(argVersions[input])
                            : undefined
                        const literal = test.kind === 'var'
                            ? staticFieldValue(callExpr.args[input])
                            : record?.kind === 'struct_literal' && record.shape === 'scalar'
                                ? record.literals?.get(test.path[0])
                                : undefined
                        const writes = new Set<string>()
                        collectWrittenVarsInStmts(callee.statements, writes)
                        if (literal != null && !writes.has(name) && isTrackableLocalVar(callee, name)) {
                            const emptyRest = callee.hasVarargin && !writes.has('varargin') &&
                                !callExpr.args.some(arg => arg.kind === 'indexed_access' && arg.indexKind === 'brace')
                                ? callExpr.args.length === rest
                                : undefined
                            selector = { expr: test, value: literal, emptyRest }
                            summaryKey += '|switch:' + JSON.stringify([literal, emptyRest])
                        }
                    }
                }
                let curCalleeSummary = currentIterSummaries.get(summaryKey)
                if (curCalleeSummary == null) {
                    const nextStack = new Set(callStack)
                    nextStack.add(callee.scopeKey)
                    curCalleeSummary = evaluateScope(callee, null, null, null, null, nextStack, specializationDepth, false, selector)
                    currentIterSummaries.set(summaryKey, curCalleeSummary)
                }

                // Propagate caller-workspace and base-workspace eval/assignin mutations inline at this call point!
                const prevSummary = summaries.get(callee.scopeKey)
                propagateCalleeWorkspaceMutations(
                    callee,
                    callExpr,
                    curEnv,
                    callee.hasCallerWorkspaceMutation || prevSummary?.hasCallerEvalMutation === true || curCalleeSummary.callerEvalMutated,
                    callee.hasBaseWorkspaceMutation || prevSummary?.hasBaseEvalMutation === true || curCalleeSummary.baseEvalMutated
                )
                // Outputs of a single invocation share bindings. Keep the return
                // wrappers distinct, but instantiate their common dependencies once.
                const bindings = new Map<VersionId, VersionSet>()
                // Omitted arguments carry caller-specific locations. For complete
                // bindings, match the summary, control flow, arity and exact inputs.
                let shared: VersionSet[] | undefined
                if (omittedArgIndices.size === 0 && argVersions.length >= callee.inputParams.length && argVersions.some(vs => vs.size > 0)) {
                    const key = JSON.stringify([summaryKey, conditional, outCount, argVersions.map(vs => [...vs])])
                    shared = boundOutputs.get(key)
                    if (shared == null) {
                        shared = []
                        boundOutputs.set(key, shared)
                    }
                }
                return Array.from({ length: outCount }, (_, r) => {
                    const restOutput = callee.outputParams.length - 1
                    const variableOutput = callee.outputParams[restOutput] === 'varargout' && r >= restOutput
                    const outputIndex = variableOutput ? restOutput : r
                    const symOut = curCalleeSummary?.outputs[outputIndex]
                    if (symOut == null || symOut.size === 0) {
                        return new Set()
                    }
                    const instantiated = shared?.[outputIndex] ?? iterGraph.instantiateForCallSite(
                        symOut,
                        callee.scopeKey,
                        argVersions,
                        callSiteId,
                        sc.uri,
                        callExpr.range,
                        bindings,
                        (origMergeId, clonedMergeId, clonedDst, clonedSrc) => {
                            if (isUnspecializedLocalHelper) {
                                return
                            }
                            const origPending = iterPendingMergesById.get(origMergeId)
                            if (origPending == null) {
                                return
                            }
                            origPending.wasInstantiated = true
                            const clonedPending: PendingStructMerge = {
                                mergeId: clonedMergeId,
                                dstVs: clonedDst,
                                srcVs: clonedSrc,
                                mode: origPending.mode,
                                dstVar: origPending.dstVar,
                                srcRootName: origPending.srcRootName,
                                uri: origPending.uri,
                                range: origPending.range,
                                expression: origPending.expression,
                                enclosingScope: origPending.enclosingScope,
                                enclosingScopeKey: origPending.enclosingScopeKey,
                                conditional: origPending.conditional || conditional,
                                viaHelper: origPending.viaHelper ?? callee.qualifiedName,
                                wasInstantiated: false
                            }
                            iterPendingMerges.push(clonedPending)
                            iterPendingMergesById.set(clonedMergeId, clonedPending)
                        },
                        omittedArgIndices
                    )
                    if (shared != null) shared[outputIndex] = instantiated
                    const result = variableOutput ? iterGraph.cellElement(instantiated, r - restOutput) ?? instantiated : instantiated
                    const stored = retained.get(variableOutput ? r - restOutput : r)
                    if (stored != null && r === 1) {
                        const hit = memoized.hit(callExpr)
                        if (hit != null) cacheHits.set(hit, stored)
                    }
                    const body = direct != null && r === 1
                        ? new Set([payloads.bind(direct, undefined)])
                        : stored == null ? result : unionSets(result, stored)
                    if (body.size === 0) {
                        return new Set()
                    }
                    const retId = iterGraph.addNode({
                        kind: 'call_return',
                        id: iterGraph.allocId('ret'),
                        callSiteId,
                        calleeScopeKey: callee.scopeKey,
                        outputIndex: r,
                        body,
                        label: `${callee.qualifiedName}#out[${r}]`
                    })
                    for (const origOutId of symOut) {
                        if (!instantiated.has(origOutId)) {
                            iterGraph.linkSymbolicOutputInstance(origOutId, retId, conditional)
                        }
                    }
                    return new Set([retId])
                })
            }

            const evalCallExpr = (
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                conditional: boolean,
                curEnv: FieldVarEnv,
                minOutputs: number
            ): VersionSet[] => {
                const outputs = evalCallExprUnchecked(callExpr, conditional, curEnv, minOutputs)
                if (fieldCalls.isDirectAlwaysThrowExpr(sc, callExpr)) {
                    throw mandatoryThrow
                }
                return outputs
            }

            const evalEmptyNumericKind = (expr: FieldExpr, curEnv: FieldVarEnv): EmptyNumericState | undefined => {
                if (isEmptyNumericLiteralExpr(expr)) {
                    return 'exact'
                }
                if (expr.kind === 'var' && scopeState.activeKeySubst?.has(expr.name) !== true && !scopeState.activeLambdaParams.has(expr.name)) {
                    if (
                        !isTrackableLocalVar(sc, expr.name) ||
                        (!curEnv.hasBinding(expr.name) && !sc.localVarNames.has(expr.name))
                    ) {
                        return undefined
                    }
                    return curEnv.getEmptyNumeric(expr.name)
                }
                return undefined
            }

            const applyAssignTarget = (
                lhs: AssignLhsTarget,
                rhsVs: VersionSet,
                rawText: string,
                conditional: boolean,
                curEnv: FieldVarEnv,
                emptyState?: EmptyNumericState,
                unmodeledInputs?: VersionSet,
                rhs?: FieldExpr
            ): void => {
                switch (lhs.kind) {
                    case 'discard':
                        return
                    case 'var': {
                        const trackedEmptyState = isTrackableLocalVar(sc, lhs.name) ? emptyState : undefined
                        if (
                            rhsVs.size === 0 ||
                            trackedEmptyState === 'exact' ||
                            (unmodeledInputs != null && unmodeledInputs.size > 0)
                        ) {
                            curEnv.assign(lhs.name, null, trackedEmptyState, unmodeledInputs)
                            if (shouldRecordStructCursor(lhs.range)) {
                                iterCursors.push({
                                    range: lhs.range,
                                    rootVarName: lhs.name,
                                    prefixPath: [],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'var_write',
                                    versions: new Set()
                                })
                            }
                            return
                        }
                        // Copy-on-assign value semantics!
                        const cpId = iterGraph.addNode({
                            kind: 'copy',
                            id: iterGraph.allocId('copy'),
                            from: rhsVs,
                            uri: sc.uri,
                            range: lhs.range
                        })
                        const nextSet = new Set([cpId])
                        curEnv.assign(lhs.name, nextSet, trackedEmptyState)
                        if (shouldRecordStructCursor(lhs.range)) {
                            iterCursors.push({
                                range: lhs.range,
                                rootVarName: lhs.name,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'var_write',
                                versions: nextSet
                            })
                        }
                        return
                    }
                    case 'dotted': {
                        recordPossibleThrow(curEnv)
                        let prevVs = curEnv.getVersions(lhs.rootName) ?? new Set<VersionId>()
                        const receiver = iterGraph.singleValue(prevVs)
                        // Updating a RandStream property preserves the handle.
                        if (receiver?.kind === 'unknown' && receiver.stream === true && lhs.path.length === 1) return
                        if (
                            prevVs.size === 0 &&
                            (sc.isScriptGlobal || sc.parentScopeKey != null || sc.globalVars.has(lhs.rootName))
                        ) {
                            const preUnkId = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('pre_wr'),
                                uri: sc.uri,
                                range: lhs.componentRanges[0],
                                originClass: 'opaque_expr',
                                inputVersions: new Set(),
                                reason: `Variable "${lhs.rootName}" in ${sc.qualifiedName} may already exist in caller/base/enclosing workspace before dotted write.`
                            })
                            prevVs = new Set([preUnkId])
                        }
                        const lastRange = lhs.componentRanges[lhs.componentRanges.length - 1]
                        const occ: FieldPathOccurrence = {
                            uri: helperContext?.callSiteUri ?? sc.uri,
                            range: helperContext?.callSiteRange ?? lastRange,
                            expression: helperContext?.callSiteExpr ?? rawText,
                            enclosingScope: sc.qualifiedName,
                            syntaxKind: helperContext != null ? 'helper_write' : 'dotted_write',
                            matchRole: 'exact',
                            conditional,
                            originLabel: sc.qualifiedName,
                            viaHelper: helperContext?.helperName
                        }
                        const wrId = iterGraph.addNode({
                            kind: 'write',
                            id: iterGraph.allocId('wr'),
                            prev: prevVs,
                            path: lhs.path,
                            occurrence: occ,
                            siteId: helperContext != null
                                ? makeAccessSiteKey(occ.uri, occ.range, 'producer', occ.syntaxKind, lhs.range, lhs.path)
                                : undefined,
                            rhs: [...rhsVs].every(id => validatedValues.has(id)) ? new Set() : rhsVs
                        })
                        const nextSet = new Set([wrId])
                        if (sc.persistentClassifications.get(lhs.rootName)?.mode === 'mutated') {
                            iterGraph.addTaint(nextSet, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'all' },
                                kind: 'mutated_persistent_storage',
                                role: 'all',
                                reason: `Persistent variable "${lhs.rootName}" in ${sc.qualifiedName} is mutated outside a single init-once guard.`
                            })
                        }
                        curEnv.assign(lhs.rootName, nextSet)
                        if (shouldRecordStructCursor(lhs.componentRanges[0])) {
                            iterCursors.push({
                                range: lhs.componentRanges[0],
                                rootVarName: lhs.rootName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'dotted_root',
                                versions: nextSet
                            })
                        }
                        for (let i = 0; i < lhs.path.length; i++) {
                            const componentRange = lhs.componentRanges[i + 1]
                            if (!shouldRecordUsageCursor(componentRange) && !shouldRecordStructCursor(componentRange)) continue
                            const prefixPath = lhs.path.slice(0, i + 1)
                            if (shouldRecordUsageCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: lhs.rootName,
                                    path: prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'write',
                                    versions: nextSet
                                })
                            }
                            if (shouldRecordStructCursor(componentRange)) {
                                iterCursors.push({
                                    range: componentRange,
                                    rootVarName: lhs.rootName,
                                    prefixPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'dotted_segment',
                                    versions: nextSet
                                })
                            }
                        }
                        const isFreshLocalStruct =
                            prevVs.size === 0 &&
                            !sc.isScriptGlobal &&
                            sc.parentScopeKey == null &&
                            !sc.globalVars.has(lhs.rootName) &&
                            !sc.persistentVars.has(lhs.rootName) &&
                            !sc.inputParams.includes(lhs.rootName)
                        iterUnlinked.push({
                            uri: occ.uri,
                            range: occ.range,
                            expression: occ.expression,
                            role: 'producer',
                            isDynamic: false,
                            path: lhs.path,
                            baseVersions: isFreshLocalStruct ? nextSet : prevVs,
                            reason: `Unlinked write "${occ.expression}".`
                        })
                        return
                    }
                    case 'dynamic_field': {
                        const prevVs = curEnv.getVersions(lhs.rootName) ?? new Set<VersionId>()
                        const subst = lhs.hasTrailingDynamicOrIndex !== true ? keyAt(lhs.keyExpr, curEnv) : undefined
                        const skipSpecializedKey = lhs.keyVarName != null && scopeState.specializedKeyParamNames.has(lhs.keyVarName) && hasParamDependency(prevVs)
                        someAssignmentTargetExpr(lhs, targetExpr => {
                            if (targetExpr === lhs.keyExpr) {
                                if (subst != null && !isValidMatlabFieldName(subst.key)) {
                                    return true
                                }
                                if (subst != null || skipSpecializedKey) {
                                    return false
                                }
                            }
                            evalExpr(targetExpr, conditional, curEnv)
                            return false
                        })
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                recordPossibleThrow(curEnv)
                                return
                            }
                            recordPossibleThrow(curEnv)
                            const fullPath = [...lhs.staticPrefix, subst.key, ...lhs.trailingStatic]
                            const occ: FieldPathOccurrence = {
                                uri: helperContext?.callSiteUri ?? sc.uri,
                                range: helperContext?.callSiteRange ?? subst.range,
                                expression: helperContext?.callSiteExpr ?? rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: 'helper_write',
                                matchRole: 'exact',
                                conditional,
                                originLabel: sc.qualifiedName,
                                viaHelper: helperContext?.helperName
                            }
                            const wrId = iterGraph.addNode({
                                kind: 'write',
                                id: iterGraph.allocId('wr_h'),
                                prev: prevVs,
                                path: fullPath,
                                occurrence: occ,
                                siteId: makeAccessSiteKey(occ.uri, occ.range, 'producer', occ.syntaxKind, lhs.range, fullPath),
                                rhs: rhsVs
                            })
                            if (helperContext == null) {
                                if (shouldRecordUsageCursor(subst.range)) {
                                    iterCursors.push({
                                        range: subst.range,
                                        rootVarName: lhs.rootName,
                                        path: fullPath,
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'helper_key',
                                        versions: new Set([wrId])
                                    })
                                }
                            }
                            curEnv.assign(lhs.rootName, new Set([wrId]))
                            return
                        }
                        if (skipSpecializedKey) {
                            return
                        }
                        recordPossibleThrow(curEnv)
                        // In dst.(k) = src.(k) each destination receives only its
                        // matching projection. The other keys retain the old value.
                        const selection = selectedFields.get(rhsVs)
                        if (lhs.keyExpr.kind === 'var' && selection?.name === lhs.keyExpr.name &&
                            lhs.hasTrailingDynamicOrIndex !== true && selection.values.size > 0 &&
                            isTrackableLocalVar(sc, lhs.keyExpr.name) && !sc.hasCallerWorkspaceMutation) {
                            const branches: VersionSet[] = []
                            for (const [key, rhs] of selection.values) {
                                const path = [...lhs.staticPrefix, key, ...lhs.trailingStatic]
                                const occurrence: FieldPathOccurrence = {
                                    uri: sc.uri,
                                    range: lhs.keyRange,
                                    expression: rawText,
                                    enclosingScope: sc.qualifiedName,
                                    syntaxKind: 'helper_write',
                                    matchRole: 'exact',
                                    conditional: conditional || selection.values.size > 1,
                                    originLabel: sc.qualifiedName
                                }
                                const id = iterGraph.addNode({
                                    kind: 'write',
                                    id: iterGraph.allocId('wr_key'),
                                    prev: prevVs,
                                    path,
                                    occurrence,
                                    rhs,
                                    siteId: makeAccessSiteKey(sc.uri, lhs.keyRange, 'producer', occurrence.syntaxKind, lhs.range, path)
                                })
                                branches.push(new Set([id]))
                            }
                            curEnv.assign(lhs.rootName, branches.length === 1
                                ? branches[0]
                                : new Set([iterGraph.addNode({
                                    kind: 'branch_join', id: iterGraph.allocId('key_join'), branches
                                })]))
                            return
                        }
                        if (shouldRecordUsageCursor(lhs.keyRange)) {
                            iterCursors.push({
                                range: lhs.keyRange,
                                rootVarName: lhs.rootName,
                                path: lhs.staticPrefix,
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'unsupported',
                                versions: prevVs,
                                unsupportedReason: `Dynamic field write "${lhs.rawText}" cannot be statically targeted.`
                            })
                        }
                        const pathScope: PathScope = lhs.staticPrefix.length > 0
                            ? { kind: 'subtree', path: lhs.staticPrefix }
                            : { kind: 'all' }
                        const reason = `Dynamic field write "${rawText}".`
                        const dynWr = iterGraph.addNode({
                            kind: 'dynamic_write',
                            id: iterGraph.allocId('dynwr'),
                            prev: prevVs,
                            sourceVersions: rhsVs,
                            keyExpr: rawText,
                            uri: sc.uri,
                            range: lhs.range,
                            pathScope,
                            kindTag: 'dynamic_field_access',
                            reason
                        })
                        curEnv.assign(lhs.rootName, new Set([dynWr]))
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                role: 'producer',
                                isDynamic: true,
                                possibleKeys: lhs.hasTrailingDynamicOrIndex !== true
                                    ? namesAt(lhs.keyExpr, curEnv)?.concat(lhs.trailingStatic)
                                    : undefined,
                                directMember: lhs.hasTrailingDynamicOrIndex !== true && lhs.trailingStatic.length === 0,
                                path: lhs.staticPrefix,
                                baseVersions: prevVs,
                                reason
                            })
                        }
                        return
                    }
                    case 'indexed': {
                        someAssignmentTargetExpr(lhs, targetExpr => {
                            evalExpr(targetExpr, conditional, curEnv)
                            return false
                        })
                        recordPossibleThrow(curEnv)
                        const prevVs = curEnv.getVersions(lhs.rootName) ?? new Set<VersionId>()
                        const channel = retainedCells.get(lhs.rootName)
                        if (channel != null) {
                            if (lhs.indexKind === 'brace') payloads.bind(channel, undefined, rhsVs)
                            return
                        }
                        const index = lhs.indexExprs[0]
                        if (lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 && !lhs.hasTrailingDynamic &&
                            lhs.trailingStatic.length === 1 && lhs.indexExprs.length === 1 &&
                            index.kind === 'var' && scopeState.scalarCounters.has(index.name) &&
                            isVectorView(prevVs, true) && iterGraph.getTopLevelKeyPresence(prevVs, lhs.trailingStatic[0]) === 'always') {
                            // A scalar update changes one element. Keep the pre-update
                            // values as possible producers for the remaining elements.
                            applyAssignTarget({ ...lhs, kind: 'dotted', path: lhs.trailingStatic }, rhsVs, rawText, true, curEnv)
                            const next = curEnv.getVersions(lhs.rootName)
                            if (next != null) {
                                for (const id of next) replicas.add(id)
                                curEnv.assign(lhs.rootName, unionSets(prevVs, next))
                            }
                            return
                        }
                        const shortRaw = rawText.replace(/\s+/g, ' ').trim()
                        if (lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 && !lhs.hasTrailingDynamic &&
                            lhs.trailingStatic.length === 0 && prevVs.size === 0 && rhsVs.size === 0 &&
                            curEnv.isDefinitelyAssigned(lhs.rootName) && curEnv.getUnmodeledLoopInputs(lhs.rootName) == null) {
                            curEnv.assign(lhs.rootName, null)
                            return
                        }
                        if (lhs.indexKind === 'brace' && /^\w+\s*\{\s*end\s*\+\s*1\s*\}$/.test(lhs.rawText.trim())) {
                            const prev = iterGraph.cellLayout(prevVs)
                            if (prev != null && prev.rows <= 1 && prev.columns < MAX_SCOPE_UNROLL_STEPS) {
                                const entries = rhs != null && prev.entries?.scope === sc
                                    ? { scope: sc, values: [...prev.entries.values, rhs] }
                                    : undefined
                                const cell = { rows: 1, columns: prev.columns + 1, slots: [...prev.slots, rhsVs], entries }
                                const id = iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('cell_append'),
                                    uri: sc.uri,
                                    range: lhs.range,
                                    originClass: 'aggregate_element',
                                    inputVersions: unionSets(prevVs, rhsVs),
                                    reason: 'Ordered cell append.',
                                    cell
                                })
                                curEnv.assign(lhs.rootName, new Set([id]))
                                return
                            }
                        }
                        const boundedRaw = shortRaw.length > 100 ? `${shortRaw.slice(0, 97)}...` : shortRaw
                        const reason = `Indexed aggregate write "${boundedRaw}".`
                        const aggInputs = unionSets(prevVs, rhsVs)
                        // A subscript on a named member cannot replace its siblings.
                        if (lhs.staticPrefix.length > 0 && !lhs.hasTrailingDynamic &&
                            lhs.trailingStatic.length === 0 && prevVs.size > 0) {
                            const id = iterGraph.addNode({
                                kind: 'dynamic_write',
                                id: iterGraph.allocId('indexed_member'),
                                prev: prevVs,
                                sourceVersions: rhsVs,
                                keyExpr: boundedRaw,
                                uri: sc.uri,
                                range: lhs.range,
                                pathScope: { kind: 'subtree', path: lhs.staticPrefix },
                                kindTag: 'non_scalar_indexing',
                                reason
                            })
                            if (emitUnlinkedHere) {
                                iterUnlinked.push({
                                    uri: sc.uri,
                                    range: lhs.range,
                                    expression: boundedRaw,
                                    role: 'producer',
                                    isDynamic: false,
                                    path: lhs.staticPrefix,
                                    baseVersions: prevVs,
                                    kind: 'non_scalar_indexing',
                                    reason
                                })
                            }
                            curEnv.assign(lhs.rootName, new Set([id]))
                            return
                        }
                        // Escaping `c` into `badCfgs{end + 1} = c`: keep rhsVs connected via aggregate_element!
                        const slot = lhs.indexExprs[0]
                        const elementTransfer = lhs.indexKind === 'brace' && lhs.staticPrefix.length === 0 &&
                            !lhs.hasTrailingDynamic && lhs.trailingStatic.length === 0 && lhs.indexExprs.length === 1 &&
                            slot.kind === 'var' && scopeState.scalarCounters.has(slot.name)
                        const previous = elementTransfer ? iterGraph.cellContents(prevVs) : undefined
                        const aggId = iterGraph.addNode({
                            elements: previous == null ? undefined : unionSets(previous, rhsVs),
                            kind: 'unknown',
                            id: iterGraph.allocId('agg_wr'),
                            elementTransfer: elementTransfer ? 'slot' : undefined,
                            nonCell: lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 && !lhs.hasTrailingDynamic &&
                                (lhs.trailingStatic.length > 0 || (prevVs.size === 0 && curEnv.isDefinitelyAssigned(lhs.rootName) &&
                                curEnv.getUnmodeledLoopInputs(lhs.rootName) == null)),
                            uri: sc.uri,
                            range: lhs.range,
                            originClass: 'aggregate_element',
                            inputVersions: aggInputs,
                            indexedMember: lhs.indexKind === 'paren' && lhs.staticPrefix.length > 0 &&
                                lhs.trailingStatic.length === 0 && !lhs.hasTrailingDynamic && rhsVs.size === 0
                                ? lhs.staticPrefix
                                : undefined,
                            container: lhs.staticPrefix.length > 0
                                ? prevVs
                                : lhs.indexKind === 'paren' && !lhs.hasTrailingDynamic && lhs.trailingStatic.length === 0
                                    ? aggInputs
                                    : undefined,
                            reason
                        })
                        if (rhsVs.size > 0 && previous == null) {
                            iterGraph.addTaint(rhsVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                elementTransfer,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'all',
                                reason
                            })
                        }
                        if (prevVs.size > 0 && (lhs.staticPrefix.length > 0 || lhs.trailingStatic.length > 0 || lhs.hasTrailingDynamic)) {
                            iterGraph.addTaint(prevVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'producer',
                                reason
                            })
                        }
                        if (emitUnlinkedHere && (lhs.staticPrefix.length > 0 || lhs.trailingStatic.length > 0 || lhs.hasTrailingDynamic)) {
                            const indexedPath = [...lhs.staticPrefix, ...lhs.trailingStatic]
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: lhs.range,
                                expression: boundedRaw,
                                role: 'producer',
                                isDynamic: lhs.hasTrailingDynamic || indexedPath.length === 0,
                                path: indexedPath,
                                baseVersions: prevVs,
                                kind: 'non_scalar_indexing',
                                reason
                            })
                        }
                        curEnv.assign(lhs.rootName, new Set([aggId]))
                        break
                    }
                    case 'unsupported':
                        recordPossibleThrow(curEnv)
                        break
                }
            }

            const hasParamDependency = (vs: VersionSet): boolean => iterGraph.hasParamDependency(vs)

            const computeEnvVarSig = (vs: VersionSet | undefined): { readonly sig: string, readonly truncated: boolean } => {
                if (vs == null || vs.size === 0) {
                    return { sig: '', truncated: false }
                }
                let truncationCount = 0
                const walkSig = (s: VersionSet, d: number): string => {
                    if (s.size === 0) {
                        return ''
                    }
                    if (d > 5) {
                        truncationCount += 1
                        return '#TRUNC'
                    }
                    const parts: string[] = []
                    for (const id of s) {
                        const mKey = `${id}|${d}`
                        const cached = envVarSigNodeMemo.get(mKey)
                        if (cached != null) {
                            if (truncatedEnvVarSigKeys.has(mKey)) {
                                truncationCount += 1
                            }
                            if (cached.length > 0) {
                                parts.push(cached)
                            }
                            continue
                        }
                        const n = iterGraph.nodes.get(id)
                        if (n == null) {
                            continue
                        }
                        envVarSigNodeMemo.set(mKey, '')
                        const truncationBefore = truncationCount
                        let sig = ''
                        switch (n.kind) {
                            case 'struct_literal':
                                sig = `sl:${n.label}:${Array.from(n.fields.entries()).map(([k, fv]) => `${k}=${walkSig(fv, d + 1)}`).sort().join(',')}`
                                break
                            case 'param':
                                sig = `p:${n.scopeKey}:${n.paramIndex}`
                                break
                            case 'write':
                                sig = `w:${n.path.join('.')}(${walkSig(n.prev, d + 1)}|${walkSig(n.rhs, d + 1)})`
                                break
                            case 'kill':
                                sig = `k:${n.path.join('.')}(${walkSig(n.prev, d + 1)})`
                                break
                            case 'copy':
                                sig = `c(${walkSig(n.from, d + 1)})`
                                break
                            case 'project':
                                sig = `pr:${n.prefix.join('.')}(${walkSig(n.base, d + 1)})`
                                break
                            case 'call_return':
                                sig = `r:${n.calleeScopeKey}:${n.outputIndex}(${walkSig(n.body, d + 1)})`
                                break
                            case 'persistent':
                                sig = `ps:${n.varName}:${n.mode}(${walkSig(n.init, d + 1)})`
                                break
                            case 'branch_join': {
                                const flatIds = new Set<VersionId>()
                                const flatHasAbsent = collectFlattenedBranchJoinIds(iterGraph, n, flatIds)
                                const flatSigs = Array.from(flatIds).map(fid => walkSig(new Set([fid]), d + 1))
                                sig = `bj${flatHasAbsent ? ':abs' : ''}[${Array.from(new Set(flatSigs)).sort().join('|')}]`
                                break
                            }
                            case 'merge':
                                sig = `mg:${n.mode}(${walkSig(n.dst, d + 1)}|${walkSig(n.src, d + 1)})`
                                break
                            case 'dynamic_write':
                                sig = `dw:${n.keyExpr}(${walkSig(n.prev, d + 1)})`
                                break
                            case 'dynamic_kill':
                                sig = `dk:${n.keyExpr}(${walkSig(n.prev, d + 1)})`
                                break
                            case 'dynamic_project':
                                sig = `dp:${n.keyExpr}(${walkSig(n.base, d + 1)})`
                                break
                            case 'unknown':
                                sig = n.missingNamesSource != null
                                    ? `u:${n.originClass}:mn(${n.fieldNames?.join(',') ?? '?'}|${walkSig(n.missingNamesSource.dst, d + 1)}|${walkSig(n.missingNamesSource.src, d + 1)})`
                                    : `u:${n.originClass}`
                                break
                        }
                        envVarSigNodeMemo.set(mKey, sig)
                        if (truncationCount > truncationBefore) {
                            truncatedEnvVarSigKeys.add(mKey)
                        }
                        if (sig.length > 0) {
                            parts.push(sig)
                        }
                    }
                    return Array.from(new Set(parts)).sort().join(';')
                }
                return { sig: walkSig(vs, 0), truncated: truncationCount > 0 }
            }

            const execStmts = (
                stmts: readonly FieldStmt[],
                startEnv: FieldVarEnv,
                conditional: boolean,
                captureThrowPoints = false
            ): FieldBlockExecutionResult<FieldVarEnv> => {
                const block = new FieldBlockExecution(startEnv, conditional, env => env.clone())
                const { returnEnvs, breakEnvs, continueEnvs, throwEnvs } = block

                const execStatement = (stmt: FieldStmt, stmtIdx: number): FieldBlockExecutionResult<FieldVarEnv> | null => {
                    switch (stmt.kind) {
                        case 'return': {
                            attachScopeTaints(block.env)
                            return block.recordReturn()
                        }
                        case 'break': {
                            return block.recordBreak()
                        }
                        case 'continue': {
                            return block.recordContinue()
                        }
                        case 'clear': {
                            recordPossibleThrow(block.env)
                            if (stmt.targets === 'all') {
                                applyWorkspaceDynamicMutation(
                                    block.env,
                                    stmt.range,
                                    stmt.rawText,
                                    `Bare "${stmt.rawText}" clears workspace variables.`,
                                    { mayReadPreState: false }
                                )
                            } else {
                                for (const v of stmt.targets) {
                                    block.env.clear(v)
                                }
                            }
                            break
                        }
                        case 'bare_load': {
                            recordPossibleThrow(block.env)
                            applyWorkspaceDynamicMutation(
                                block.env,
                                stmt.range,
                                stmt.rawText,
                                `Bare "${stmt.rawText}" injects dynamic variables into function workspace.`,
                                { mayReadPreState: false }
                            )
                            break
                        }
                        case 'syntax_error':
                            break
                        case 'expr': {
                            evalExpr(stmt.expr, block.conditional, block.env)
                            const call = stmt.expr
                            if (call.kind === 'call') {
                                bindStructs(block.env, structGuards.after(sc, call), call.range)
                            }
                            if (call.kind === 'call' && call.args[0]?.kind === 'var' && numericFacts.validatesNumeric(sc, call)) {
                                // Give the successful path its own version. Sibling branches keep the original.
                                refineNonStruct(block.env, call.args[0])
                            } else {
                                const member = numericFacts.validatedMember(sc, call)
                                if (member != null) refineNonStruct(block.env, member)
                            }
                            break
                        }
                        case 'assign': {
                            const rhsVs = evalExpr(stmt.rhs, block.conditional, block.env)
                            const lhs = stmt.lhs
                            if ((lhs.kind === 'dynamic_field' && lhs.staticPrefix.length === 0 && lhs.trailingStatic.length === 0) ||
                                (lhs.kind === 'dotted' && lhs.path.length === 1)) {
                                if (keyFacts.fields(sc, lhs.rootName) != null) {
                                    const slot = sc.scopeKey + '::' + lhs.rootName
                                    const members = iterGraph.dictionaryMembers.get(slot) ?? new Set<VersionId>()
                                    for (const id of rhsVs) members.add(id)
                                    iterGraph.dictionaryMembers.set(slot, members)
                                }
                            }
                            const emptyState = stmt.lhs.kind === 'var'
                                ? evalEmptyNumericKind(stmt.rhs, block.env)
                                : undefined
                            const unmodeledInputs = stmt.lhs.kind === 'var'
                                ? unmodeledLoopInputsForValue(stmt.rhs, block.env)
                                : undefined
                            const hit = cacheHits.get(stmt.rhs)
                            const assigned = hit == null ? rhsVs : iterGraph.cacheHit(rhsVs, hit, sc.uri, stmt.rhs.range)
                            applyAssignTarget(stmt.lhs, assigned, stmt.rawText, block.conditional, block.env, emptyState, unmodeledInputs, stmt.rhs)
                            break
                        }
                        case 'multi_assign': {
                            let outs: VersionSet[]
                            if (stmt.rhs.kind === 'call') {
                                outs = evalCallExpr(stmt.rhs, block.conditional, block.env, stmt.targets.length)
                            } else {
                                const single = evalExpr(stmt.rhs, block.conditional, block.env)
                                outs = [single]
                            }
                            for (let i = 0; i < stmt.targets.length; i++) {
                                applyAssignTarget(stmt.targets[i], outs[i] ?? new Set(), stmt.rawText, block.conditional, block.env)
                            }
                            break
                        }
                        case 'struct_merge': {
                            const dstVs = block.env.getVersions(stmt.dstVar) ?? new Set<VersionId>()
                            const srcVs = evalExpr(stmt.srcExpr, block.conditional, block.env, true)
                            recordPossibleThrow(block.env)
                            const mergeId = iterGraph.addNode({
                                kind: 'merge',
                                id: iterGraph.allocId('merge'),
                                dst: dstVs,
                                src: srcVs,
                                mode: stmt.mode,
                                uri: sc.uri,
                                range: stmt.range,
                                expression: stmt.rawText,
                                enclosingScope: sc.qualifiedName
                            })
                            block.env.assign(stmt.dstVar, new Set([mergeId]))
                            if (stmt.missingNamesOutput != null) {
                                const names = iterGraph.addNode({
                                    kind: 'unknown',
                                    id: iterGraph.allocId('missing_names'),
                                    fieldNames: iterGraph.missingFieldNames(srcVs, dstVs),
                                    missingNamesSource: { dst: dstVs, src: srcVs },
                                    uri: sc.uri,
                                    range: stmt.range,
                                    originClass: 'independent_external_api',
                                    inputVersions: new Set(),
                                    reason: 'The filtered field list contains the names copied into the destination.'
                                })
                                block.env.assign(stmt.missingNamesOutput, new Set([names]))
                            }
                            if (!isUnspecializedLocalHelper) {
                                const srcRootName = stmt.srcExpr.kind === 'var'
                                    ? stmt.srcExpr.name
                                    : (stmt.srcExpr.kind === 'dotted_access' ? stmt.srcExpr.rootName : '<expr>')
                                const pending: PendingStructMerge = {
                                    mergeId,
                                    dstVs,
                                    srcVs,
                                    mode: stmt.mode,
                                    dstVar: stmt.dstVar,
                                    srcRootName,
                                    uri: helperContext?.callSiteUri ?? sc.uri,
                                    range: helperContext?.callSiteRange ?? stmt.range,
                                    expression: helperContext?.callSiteExpr ?? stmt.rawText,
                                    enclosingScope: sc.qualifiedName,
                                    enclosingScopeKey: sc.scopeKey,
                                    conditional: block.conditional,
                                    viaHelper: helperContext?.helperName,
                                    wasInstantiated: false
                                }
                                iterPendingMerges.push(pending)
                                iterPendingMergesById.set(mergeId, pending)
                            }
                            break
                        }
                        case 'branch': {
                            if (stmt.switchExpr != null) {
                                evalExpr(stmt.switchExpr, block.conditional, block.env)
                            }
                            // Special handling: shared persistent init-once guard (`if isempty(expected) ... end`)
                            if (
                                stmt.branchKind === 'if' &&
                                stmt.branches.length === 1 &&
                                !stmt.hasElseOrOtherwise &&
                                stmt.branches[0].isEmptyPersistentGuard != null &&
                                sc.persistentClassifications.get(stmt.branches[0].isEmptyPersistentGuard)?.mode === 'init_once'
                            ) {
                                const initEnv = block.env.clone()
                                const initRes = execStmts(stmt.branches[0].body, initEnv, false, captureThrowPoints)
                                returnEnvs.push(...initRes.returnEnvs)
                                throwEnvs.push(...initRes.throwEnvs)
                                for (const [pName, cls] of sc.persistentClassifications.entries()) {
                                    if (cls.mode === 'init_once' && cls.guardVar === stmt.branches[0].isEmptyPersistentGuard) {
                                        const initVal = initRes.env.getVersions(pName)
                                        if (initVal != null && initVal.size > 0) {
                                            const guardKey = `${sc.scopeKey}|${cls.guardVar}|${pName}`
                                            const computedParamDep = hasParamDependency(initVal)
                                            if (argBindings == null && computedParamDep) {
                                                persistentArgDependentGuards.add(guardKey)
                                            }
                                            const argDep =
                                                cls.argDependent === true ||
                                                computedParamDep ||
                                                persistentArgDependentGuards.has(guardKey)
                                            const pNode = iterGraph.addNode({
                                                kind: 'persistent',
                                                id: iterGraph.allocId('pers_init'),
                                                scopeKey: sc.scopeKey,
                                                varName: pName,
                                                mode: argDep ? 'mutated' : 'init_once',
                                                init: initVal,
                                                label: `${sc.qualifiedName}#persistent(${pName})`
                                            })
                                            if (argDep) {
                                                iterGraph.addTaint(new Set([pNode]), {
                                                    uri: sc.uri,
                                                    range: stmt.range,
                                                    expression: pName,
                                                    pathScope: { kind: 'all' },
                                                    kind: 'mutated_persistent_storage',
                                                    role: 'all',
                                                    reason: `Persistent variable "${pName}" initialization depends on caller arguments (first-call order sensitive).`
                                                })
                                            }
                                            block.env.assign(pName, new Set([pNode]))
                                        }
                                    }
                                }
                                break
                            }

                            const liveBranchEnvs: FieldVarEnv[] = []
                            let numericInput: string | undefined
                            let vectorInput: string | undefined
                            const isSingleUncondIf =
                                !block.conditional &&
                                stmt.branchKind === 'if' &&
                                stmt.branches.length === 1 &&
                                !stmt.hasElseOrOtherwise
                            let branchTestEnv = block.env.clone()
                            const switchSelector = switchInput != null && stmt.switchExpr === switchInput.expr
                                ? switchInput.value
                                : staticFieldValue(stmt.switchExpr)
                            const branchAnalysis = analyzeOrderedBranches(
                                stmt,
                                () => ({ env: branchTestEnv.clone(), enforcedCandidateVisits: new Array<RecordedAccessVisit>() }),
                                (condition, context, brIdx, conditionConditional) => {
                                    const condEvalConditional = block.conditional || conditionConditional
                                    let enforcingNodes: Set<FieldExpr> | null = null
                                    let visits: RecordedAccessVisit[] | null = null
                                    if (isSingleUncondIf && brIdx === 0) {
                                        enforcingNodes = new Set<FieldExpr>()
                                        collectEnforcingIsfieldNodes(condition, scopeState.activeKeySubst, enforcingNodes, false)
                                        visits = context.enforcedCandidateVisits
                                    }
                                    const outcome = scopeState.withEnforcingIsfields(
                                        enforcingNodes,
                                        visits,
                                        () => evalLogicalExpr(condition, condEvalConditional, context.env)
                                    )
                                    branchTestEnv = context.env.clone()
                                    if (outcome.canThrow && (captureThrowPoints || alwaysThrowsOutcome(outcome))) {
                                        throwEnvs.push(context.env.clone())
                                    }
                                    return outcome
                                },
                                (body, context, brIdx, bodyConditional) => {
                                    const guard = stmt.branches[brIdx]?.condExpr
                                    if (stmt.branchKind === 'if' && guard?.kind === 'call' && guard.args[0]?.kind === 'var' &&
                                        /^(isnumeric|islogical|isinteger|isfloat|isstring|ischar)$/.test(guard.calleeName) &&
                                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, guard.calleeName)) {
                                        refineNonStruct(context.env, guard.args[0])
                                    } else if (stmt.branchKind === 'if' && guard?.kind === 'call' && guard.calleeName === 'iscell' &&
                                        guard.args.length === 1 && guard.args[0].kind === 'var' &&
                                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'iscell')) {
                                        // Preserve this condition across helper instantiation. A struct
                                        // cannot take the cell arm of a recursive encoder.
                                        const arg = guard.args[0]
                                        const from = context.env.getVersions(arg.name)
                                        if (from != null && from.size > 0 && isTrackableLocalVar(sc, arg.name)) {
                                            const id = iterGraph.addNode({
                                                kind: 'copy', id: iterGraph.allocId('cell_input'), cellInput: true, from, uri: sc.uri, range: arg.range
                                            })
                                            context.env.assign(arg.name, new Set([id]))
                                        }
                                    }
                                    const brRes = execStmts(body, context.env, block.conditional || bodyConditional, captureThrowPoints)
                                    returnEnvs.push(...brRes.returnEnvs)
                                    breakEnvs.push(...brRes.breakEnvs)
                                    continueEnvs.push(...brRes.continueEnvs)
                                    throwEnvs.push(...brRes.throwEnvs)
                                    const brStrictlyThrows =
                                        brRes.allPathsThrow &&
                                        !brRes.canFallThrough &&
                                        !brRes.hasNormalReturn &&
                                        brRes.breakEnvs.length === 0 &&
                                        brRes.continueEnvs.length === 0
                                    if (brStrictlyThrows && stmt.branchKind === 'if' && stmt.branches.length === 1 &&
                                        !stmt.hasElseOrOtherwise && guard?.kind === 'short_circuit' && guard.operator === '||' &&
                                        !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'isstruct') && !fieldCalls.isBuiltinShadowedInWorkspace(sc, 'isvector')) {
                                        const checked = (test: FieldExpr, predicate: string): string | undefined =>
                                            test.kind === 'unary_not' && test.operand.kind === 'call' && test.operand.calleeName === predicate &&
                                            test.operand.args.length === 1 && test.operand.args[0].kind === 'var'
                                                ? test.operand.args[0].name
                                                : undefined
                                        const input = checked(guard.operands[0], 'isstruct')
                                        if (input != null && isTrackableLocalVar(sc, input) &&
                                            guard.operands.some(test => checked(test, 'isvector') === input)) vectorInput = input
                                    }
                                    // A throwing guard narrows the local on this fall-through path
                                    // even when an earlier branch has already returned.
                                    if (brStrictlyThrows && stmt.branchKind === 'if' && stmt.branches.length === 1 && !stmt.hasElseOrOtherwise) {
                                        numericInput = numericFacts.guardedInput(sc, stmt.branches[0].condExpr)
                                    }
                                    if (isSingleUncondIf && brIdx === 0 && brStrictlyThrows) {
                                        for (const visit of context.enforcedCandidateVisits) {
                                            visit.enforcesPresence = true
                                        }
                                    }
                                    if (brRes.canFallThrough) {
                                        liveBranchEnvs.push(brRes.env)
                                    }
                                    return brRes
                                },
                                brRes => ({
                                    canFallThrough: brRes.canFallThrough,
                                    allPathsThrow: brRes.allPathsThrow,
                                    hasNormalReturn: brRes.hasNormalReturn,
                                    hasBreak: brRes.breakEnvs.length > 0,
                                    hasContinue: brRes.continueEnvs.length > 0,
                                    mayThrow: brRes.throwEnvs.length > 0
                                }),
                                switchSelector
                            )
                            if (branchAnalysis.fellThroughWithoutBody) {
                                liveBranchEnvs.push(branchTestEnv.clone())
                            }
                            if (!branchAnalysis.exit.canFallThrough) {
                                return block.outcome(
                                    false,
                                    !block.sawNormalReturn && branchAnalysis.exit.allPathsThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    block.sawNormalReturn || branchAnalysis.exit.hasNormalReturn
                                )
                            }
                            block.noteExit(
                                branchAnalysis.exit.hasNormalReturn,
                                branchAnalysis.exit.hasBreak || branchAnalysis.exit.hasContinue
                            )
                            block.env = joinEnvs(liveBranchEnvs, iterGraph)
                            bindStructs(block.env, structGuards.afterGuard(sc, stmt), stmt.range)
                            if (vectorInput != null) {
                                const from = block.env.getVersions(vectorInput)
                                if (from != null && from.size > 0) {
                                    const id = iterGraph.addNode({ kind: 'copy', id: iterGraph.allocId('vector'), uri: sc.uri, range: stmt.range, from })
                                    structVectors.add(id)
                                    block.env.assign(vectorInput, new Set([id]))
                                }
                            }
                            const converted = numericInput ?? numericFacts.complexOutput(sc, stmt)
                            if (converted != null) block.env.assign(converted, new Set())
                            break
                        }
                        case 'loop': {
                            const loopRes = scopeState.executeLoop(
                                stmt,
                                stmts,
                                stmtIdx,
                                block.env,
                                block.conditional,
                                captureThrowPoints,
                                loopRuntime
                            )

                            returnEnvs.push(...loopRes.returnEnvs)
                            throwEnvs.push(...loopRes.throwEnvs)
                            if (!loopRes.canFallThrough) {
                                return block.outcome(
                                    false,
                                    !block.sawNormalReturn && loopRes.allPathsThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    block.sawNormalReturn || loopRes.hasNormalReturn
                                )
                            }
                            block.env = loopRes.env
                            bindStructs(block.env, structGuards.afterLoop(sc, stmt), stmt.range)
                            block.noteExit(loopRes.hasNormalReturn)
                            break
                        }
                        case 'try_catch': {
                            const tryRes = execStmts(stmt.tryBody, block.env.clone(), true, true)
                            const exitEnvs: FieldVarEnv[] = []
                            let tryCatchHadNormalReturn = tryRes.hasNormalReturn
                            let tryCatchHadBreakOrContinue = tryRes.breakEnvs.length > 0 || tryRes.continueEnvs.length > 0
                            let tryCatchAllThrow = false
                            returnEnvs.push(...tryRes.returnEnvs)
                            breakEnvs.push(...tryRes.breakEnvs)
                            continueEnvs.push(...tryRes.continueEnvs)
                            if (tryRes.canFallThrough) {
                                exitEnvs.push(tryRes.env)
                            }
                            if (tryRes.throwEnvs.length > 0) {
                                const catchEntrySources: FieldVarEnv[] = tryRes.throwEnvs
                                const catchEntry = joinEnvs(catchEntrySources, iterGraph)
                                if (stmt.catchVar != null) {
                                    catchEntry.bindCatchVar(stmt.catchVar)
                                }
                                // Flag variables with multiple distinct throw-point versions in try/catch when ordering may be ambiguous
                                for (const [vName, vs] of catchEntry.versionEntries()) {
                                    const distinctSigs = new Set(
                                        catchEntrySources.map(e => computeEnvVarSig(e.getVersions(vName)).sig).filter(s => s.length > 0)
                                    )
                                    if (distinctSigs.size > 1 && vs.size > 0) {
                                        iterGraph.addTaint(vs, {
                                            uri: sc.uri,
                                            range: stmt.range,
                                            expression: vName,
                                            pathScope: { kind: 'all' },
                                            kind: 'try_catch_ambiguous',
                                            role: 'all',
                                            reason: `Variable "${vName}" has multiple throw-point states entering catch block.`
                                        })
                                    }
                                }
                                const catchRes = execStmts(stmt.catchBody, catchEntry, true, captureThrowPoints)
                                returnEnvs.push(...catchRes.returnEnvs)
                                breakEnvs.push(...catchRes.breakEnvs)
                                continueEnvs.push(...catchRes.continueEnvs)
                                throwEnvs.push(...catchRes.throwEnvs)
                                if (catchRes.hasNormalReturn) {
                                    tryCatchHadNormalReturn = true
                                }
                                if (catchRes.breakEnvs.length > 0 || catchRes.continueEnvs.length > 0) {
                                    tryCatchHadBreakOrContinue = true
                                }
                                if (catchRes.canFallThrough) {
                                    exitEnvs.push(catchRes.env)
                                }
                                tryCatchAllThrow =
                                    tryRes.allPathsThrow &&
                                    !tryRes.canFallThrough &&
                                    !tryRes.hasNormalReturn &&
                                    catchRes.allPathsThrow &&
                                    !catchRes.canFallThrough &&
                                    !catchRes.hasNormalReturn
                            }
                            if (exitEnvs.length === 0) {
                                return block.outcome(
                                    false,
                                    !block.sawNormalReturn && tryCatchAllThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    block.sawNormalReturn || tryCatchHadNormalReturn
                                )
                            }
                            block.noteExit(tryCatchHadNormalReturn, tryCatchHadBreakOrContinue)
                            block.env = joinEnvs(exitEnvs, iterGraph)
                            break
                        }
                    }
                    return null
                }

                return scopeState.withThrowEnvs(
                    captureThrowPoints ? throwEnvs : null,
                    () => new FieldScopeEvaluator(block, {
                        executeStatement: execStatement,
                        isMandatoryThrow: error => error === mandatoryThrow
                    }).execute(stmts)
                )
            }

            const loopRuntime: ScopeLoopRuntime = {
                mandatoryThrow,
                iterGraph,
                fieldCalls,
                evalExpr,
                evalEmptyNumericKind,
                evalLogicalExpr,
                execStmts,
                computeEnvVarSig,
                hasWorkspaceUnrollBudget: () => iterUnrollSteps < MAX_WORKSPACE_UNROLL_STEPS,
                consumeWorkspaceUnrollStep: () => {
                    iterUnrollSteps += 1
                }
            }

            // Apply MATLAB `arguments` block positional defaults and name-value struct declarations
            // after `evalExpr` is in scope so default expressions can reference earlier parameters or helpers.
            for (const posDef of sc.positionalParamDefaults) {
                if (argBindings != null) {
                    // Specialized call: only evaluate & apply default when the slot was genuinely omitted (`undefined`),
                    // never when a primitive argument (`new Set()`) was explicitly passed.
                    if (argBindings[posDef.paramIndex] != null) {
                        continue
                    }
                    const defVs = evalExpr(posDef.defaultExpr, false, env)
                    if (defVs.size > 0) {
                        env.assign(posDef.paramName, defVs)
                    }
                    continue
                }
                const defVs = evalExpr(posDef.defaultExpr, true, env)
                if (defVs.size === 0) {
                    continue
                }
                const existing = env.getVersions(posDef.paramName)
                if (existing != null && existing.size > 0) {
                    const joinedId = iterGraph.addNode({
                        kind: 'branch_join',
                        id: iterGraph.allocId('arg_def'),
                        branches: [existing, defVs]
                    })
                    iterGraph.paramDefaultBranches.set(joinedId, {
                        scopeKey: sc.scopeKey,
                        paramIndex: posDef.paramIndex,
                        defaultVs: defVs
                    })
                    const joinedSet = new Set([joinedId])
                    env.assign(posDef.paramName, joinedSet)
                    if (recordTarget && helperContext == null) {
                        iterCursors.rebindParam(sc.scopeKey, posDef.paramName, joinedSet)
                    }
                } else {
                    env.assign(posDef.paramName, defVs)
                }
            }
            for (const nvParam of sc.nameValueParams) {
                const incoming = env.getVersions(nvParam.paramName)
                const specializedSingleIncoming = argBindings != null && incoming != null
                    ? iterGraph.singleValue(incoming)
                    : undefined
                const specializedClosedIncoming =
                    specializedSingleIncoming?.kind === 'struct_literal' &&
                    specializedSingleIncoming.shape === 'scalar' &&
                    specializedSingleIncoming.closedKeys === true
                        ? specializedSingleIncoming
                        : null

                const defaultFields = new Map<string, VersionSet>()
                const defaultFieldWrites = new Map<string, FieldPathOccurrence>()
                for (const fieldDecl of nvParam.fields) {
                    if (fieldDecl.hasDefault && fieldDecl.defaultExpr != null) {
                        if (specializedClosedIncoming?.fields.has(fieldDecl.fieldName) === true) {
                            // Specialized call provably overrides this field; default expression never executes.
                            continue
                        }
                        const defaultGuaranteed = argBindings != null && (
                            incoming == null ||
                            incoming.size === 0 ||
                            (specializedClosedIncoming != null && !specializedClosedIncoming.fields.has(fieldDecl.fieldName))
                        )
                        const valVs = evalExpr(fieldDecl.defaultExpr, !defaultGuaranteed, env)
                        defaultFields.set(fieldDecl.fieldName, valVs)
                        defaultFieldWrites.set(fieldDecl.fieldName, {
                            uri: sc.uri,
                            range: fieldDecl.fieldRange,
                            enclosingScope: sc.qualifiedName,
                            expression: `${nvParam.paramName}.${fieldDecl.fieldName}`,
                            syntaxKind: 'struct_literal',
                            matchRole: 'exact',
                            conditional: false,
                            originLabel: sc.qualifiedName
                        })
                    }
                }
                const defaultStructId = iterGraph.addNode({
                    kind: 'struct_literal',
                    id: iterGraph.allocId('nv_def'),
                    closedKeys: nvParam.classPropertyExpansions.length === 0,
                    uri: sc.uri,
                    range: sc.range,
                    shape: 'scalar',
                    fields: defaultFields,
                    fieldWrites: defaultFieldWrites,
                    label: `${sc.qualifiedName}#nvDefaults(${nvParam.paramName})`
                })
                const defaultSet: VersionSet = new Set([defaultStructId])
                let optsSet: VersionSet = incoming != null && incoming.size > 0
                    ? new Set([iterGraph.addNode({
                        kind: 'merge',
                        id: iterGraph.allocId('nv_merge'),
                        mode: 'overwrite',
                        dst: defaultSet,
                        src: incoming,
                        uri: sc.uri,
                        range: sc.range,
                        enclosingScope: sc.qualifiedName,
                        expression: `arguments ${nvParam.paramName}`
                    })])
                    : defaultSet
                if (nvParam.classPropertyExpansions.length > 0) {
                    const exp = nvParam.classPropertyExpansions[0]
                    optsSet = new Set([iterGraph.addNode({
                        kind: 'dynamic_write',
                        id: iterGraph.allocId('nv_cls_exp'),
                        prev: optsSet,
                        sourceVersions: new Set(),
                        keyExpr: `${nvParam.paramName}.?${exp.className}`,
                        uri: sc.uri,
                        range: exp.range,
                        pathScope: { kind: 'all' },
                        kindTag: 'unknown_origin_access',
                        reason: `Name-value class property expansion "${nvParam.paramName}.?${exp.className}" may introduce additional fields.`
                    })])
                }
                env.assign(nvParam.paramName, optsSet)
                // Rebind header parameter cursor (if recorded) only in unspecialized target pass
                const paramRange = sc.inputParamRanges[nvParam.paramIndex]
                if (paramRange != null && recordTarget && helperContext == null) {
                    iterCursors.rebindParam(sc.scopeKey, nvParam.paramName, optsSet)
                }
                // Record cursors directly on `opts.FieldName` declarations inside the `arguments` block
                for (const fieldDecl of nvParam.fields) {
                    if (shouldRecordStructCursor(fieldDecl.rootRange)) {
                        iterCursors.push({
                            range: fieldDecl.rootRange,
                            rootVarName: nvParam.paramName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'param',
                            versions: optsSet
                        })
                    }
                    if (shouldRecordUsageCursor(fieldDecl.fieldRange)) {
                        iterCursors.push({
                            range: fieldDecl.fieldRange,
                            rootVarName: nvParam.paramName,
                            path: [fieldDecl.fieldName],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'struct_key',
                            versions: optsSet
                        })
                    }
                    if (shouldRecordStructCursor(fieldDecl.fieldRange)) {
                        iterCursors.push({
                            range: fieldDecl.fieldRange,
                            rootVarName: nvParam.paramName,
                            prefixPath: [fieldDecl.fieldName],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'dotted_segment',
                            versions: optsSet
                        })
                    }
                }
            }

            const finalRes = execStmts(sc.statements, env, helperContext != null ? callSiteConditional : false)
            returnExitEnvs.push(...finalRes.returnEnvs)
            if (finalRes.canFallThrough) {
                attachScopeTaints(finalRes.env)
                returnExitEnvs.push(finalRes.env)
            }

            const mergedExit = joinEnvs(returnExitEnvs, iterGraph)
            const outputs: VersionSet[] = sc.outputParams.map((outName, outIdx) => {
                const outRange = sc.outputParamRanges[outIdx]
                if (outName == null) {
                    return new Set<VersionId>()
                }
                const outVs = mergedExit.getVersions(outName) ?? new Set<VersionId>()
                if (outRange != null) {
                    if (returnExitEnvs.length === 0) {
                        if (shouldRecordStructCursor(outRange)) {
                            iterCursors.push({
                                range: outRange,
                                rootVarName: outName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'unsupported',
                                versions: new Set(),
                                unsupportedReason: `Function "${sc.qualifiedName}" never returns normally (always throws); output struct shape is unreachable.`
                            })
                        }
                    } else {
                        if (shouldRecordStructCursor(outRange)) {
                            iterCursors.push({
                                range: outRange,
                                rootVarName: outName,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'output',
                                versions: outVs
                            })
                        }
                    }
                }
                return outVs
            })
            return { outputs, callerEvalMutated, baseEvalMutated }
        }

        for (const sc of fieldCalls.boundScopes.values()) {
            let res = currentIterSummaries.get(sc.scopeKey)
            if (res == null) {
                res = evaluateScope(sc, null, null, null, null, new Set([sc.scopeKey]), 0, false)
                currentIterSummaries.set(sc.scopeKey, res)
            }
            const outKindsSig = res.outputs.map(o => describeVersionSetSig(iterGraph, o, 0, versionSetSigMemo)).join(',')
            const sig = `${outKindsSig}|${res.callerEvalMutated ? '1' : '0'}|${res.baseEvalMutated ? '1' : '0'}|${scopeCallerEvalTainted.has(sc.scopeKey) ? '1' : '0'}|${scopeBaseEvalTainted.has(sc.scopeKey) ? '1' : '0'}`
            const prev = summaries.get(sc.scopeKey)
            if (prev == null || prev.signature !== sig) {
                changed = true
                dirtyScopes.add(sc.scopeKey)
            }
            nextSummaries.set(sc.scopeKey, {
                hasCallerEvalMutation: res.callerEvalMutated,
                hasBaseEvalMutation: res.baseEvalMutated,
                signature: sig
            })
        }

        iterGraph.resolveConstructors(fieldCalls.boundScopes)
        for (const finish of finishEnumerations) finish()
        // Synthesize merge-local consumption AFTER all scope call edges are populated so
        // evaluation order never affects top-level key discovery or per-call-site instantiation.
        if (iterPendingMerges.length > 0) {
            for (const pm of iterPendingMerges) {
                const onlyForScope = pm.wasInstantiated ? pm.enclosingScopeKey : undefined
                const srcKeyInfo = iterGraph.collectKnownTopLevelKeys(pm.srcVs)
                for (const key of srcKeyInfo.keys) {
                    if (!isValidMatlabFieldName(key)) {
                        continue
                    }
                    if (pm.mode === 'overwrite') {
                        const occ: FieldPathOccurrence = {
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            enclosingScope: pm.enclosingScope,
                            syntaxKind: 'helper_read',
                            matchRole: 'exact',
                            // Iterating `fieldnames(src)` only reads keys present in `src` at runtime — never requires `src.<key>` to exist.
                            conditional: true,
                            viaHelper: pm.viaHelper
                        }
                        recordAccessVisit(
                            `merge|${pm.mergeId}|reader|${key}|${onlyForScope ?? ''}`,
                            'reader',
                            pm.srcVs,
                            [key],
                            occ,
                            pm.srcRootName,
                            true,
                            onlyForScope
                        )
                    } else {
                        const checkOcc: FieldPathOccurrence = {
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            enclosingScope: pm.enclosingScope,
                            syntaxKind: 'helper_existence_check',
                            matchRole: 'exact',
                            conditional: pm.conditional,
                            viaHelper: pm.viaHelper
                        }
                        recordAccessVisit(
                            `merge|${pm.mergeId}|check|${key}|${onlyForScope ?? ''}`,
                            'existence_check',
                            pm.dstVs,
                            [key],
                            checkOcc,
                            pm.dstVar,
                            pm.conditional,
                            onlyForScope
                        )
                        const dstPres = iterGraph.getTopLevelKeyPresence(pm.dstVs, key)
                        if (dstPres !== 'always') {
                            const readOcc: FieldPathOccurrence = {
                                uri: pm.uri,
                                range: pm.range,
                                expression: pm.expression,
                                enclosingScope: pm.enclosingScope,
                                syntaxKind: 'helper_read',
                                matchRole: 'exact',
                                // Iterating `fieldnames(src)` only reads keys present in `src` at runtime — never requires `src.<key>` to exist.
                                conditional: true,
                                viaHelper: pm.viaHelper
                            }
                            recordAccessVisit(
                                `merge|${pm.mergeId}|reader|${key}|${onlyForScope ?? ''}`,
                                'reader',
                                pm.srcVs,
                                [key],
                                readOcc,
                                pm.srcRootName,
                                true,
                                onlyForScope
                            )
                        }
                    }
                }
                if (!srcKeyInfo.isComplete) {
                    const reason = `Struct merge "${pm.expression}" copies fields from a source struct with statically unknown or dynamic keys.`
                    iterGraph.addTaint(pm.srcVs, {
                        uri: pm.uri,
                        range: pm.range,
                        expression: pm.expression,
                        pathScope: { kind: 'all' },
                        kind: 'fieldnames_introspection',
                        role: 'reader',
                        reason,
                        onlyForScopeKey: onlyForScope
                    })
                    if (pm.mode === 'fill_missing') {
                        iterGraph.addTaint(pm.dstVs, {
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            pathScope: { kind: 'all' },
                            kind: 'fieldnames_introspection',
                            role: 'existence_check',
                            reason,
                            onlyForScopeKey: onlyForScope
                        })
                    }
                    // Preserve equivalent unknown-origin anti-exclusion records for Wave 9a when not superseded by instantiated clones
                    if (!pm.wasInstantiated) {
                        iterUnlinked.push({
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            role: 'reader',
                            isDynamic: true,
                            path: [],
                            baseVersions: pm.srcVs,
                            kind: 'fieldnames_introspection',
                            reason
                        })
                        iterUnlinked.push({
                            uri: pm.uri,
                            range: pm.range,
                            expression: pm.expression,
                            role: 'producer',
                            isDynamic: true,
                            path: [],
                            baseVersions: new Set([pm.mergeId]),
                            kind: 'fieldnames_introspection',
                            reason
                        })
                        if (pm.mode === 'fill_missing') {
                            iterUnlinked.push({
                                uri: pm.uri,
                                range: pm.range,
                                expression: pm.expression,
                                role: 'existence_check',
                                isDynamic: true,
                                path: [],
                                baseVersions: pm.dstVs,
                                kind: 'fieldnames_introspection',
                                reason
                            })
                        }
                    }
                }
            }
        }

        let hasWorkspaceMutation = false
        for (const summary of nextSummaries.values()) {
            if (summary.hasCallerEvalMutation || summary.hasBaseEvalMutation) {
                hasWorkspaceMutation = true
                break
            }
        }
        const persistentGuardChanged = persistentArgDependentGuards.size > initialPersistentGuardCount
        const canFinishAfterFirstPass = !hasWorkspaceMutation &&
            scopeCallerEvalTainted.size === initialCallerTaintCount &&
            scopeBaseEvalTainted.size === initialBaseTaintCount &&
            !persistentGuardChanged &&
            ![...helperCalledUnspecialized].some(key => iterUnspecializedHelpers.has(key) || suppressedCallees.has(key))

        return {
            graph: iterGraph,
            summaries: nextSummaries,
            callEdgeSigs: iterCallEdgeSigs,
            recordedAccesses: iterAccesses,
            matchingCursors: iterCursors.toArray(),
            cursorMapTruncated: iterCursors.truncated,
            unlinkedAccesses: iterUnlinked,
            unspecializedLocalHelperScopes: iterUnspecializedHelpers,
            changed,
            dirtyScopes,
            persistentGuardChanged,
            canFinishAfterFirstPass
        }
    }

    const successfulCoreOutcome = (pass: FieldSolverPassResult): WorkspaceFieldGraphCoreResult => ({
        sourcesByUri,
        fileIRs,
        graph: pass.graph,
        recordedAccesses: pass.recordedAccesses,
        matchingCursors: pass.matchingCursors,
        unlinkedAccesses: pass.unlinkedAccesses,
        workspaceCandidates,
        unspecializedLocalHelperScopes: pass.unspecializedLocalHelperScopes,
        ...coverage,
        cursorMapTruncated: pass.cursorMapTruncated,
        hadResolverErrors: fieldCalls.hadResolverErrors
    })

    // Record each candidate result with its graph so a stable pass needs no extra replay.
    let lastDirty = new Set<string>()
    for (let iter = 0; iter < MAX_FIXED_POINT_ITERS; iter++) {
        const res = runFixedPointIteration()
        lastDirty = res.dirtyScopes
        summaries = res.summaries
        prevCallEdgeSigs = res.callEdgeSigs
        if (
            (iter === 0 && res.canFinishAfterFirstPass) ||
            (iter > 0 && !res.changed && !res.persistentGuardChanged)
        ) {
            return successfulCoreOutcome(res)
        }
        res.graph.discardVersions()
    }

    for (const dk of lastDirty) {
        const sc = fieldCalls.boundScopes.get(dk)
        if (sc == null) continue
        workspaceCandidates.add({
            uri: sc.uri,
            range: sc.range,
            expression: sc.qualifiedName,
            category: 'all',
            kind: 'fixed_point_not_converged',
            reason: `Fixed-point propagation did not converge within ${MAX_FIXED_POINT_ITERS} iterations for "${sc.qualifiedName}".`
        }, 'unlinked')
    }

    // Preserve one final pass when the bounded solver does not converge.
    return successfulCoreOutcome(runFixedPointIteration())
}

/** Exclude an access only when each origin is independent or already covered by the query. */
function canExcludeUnlinkedAccess (
    graph: VersionGraph,
    access: UnlinkedAccessRecord,
    isCovered: (id: VersionId) => boolean,
    selectedPath?: readonly string[]
): boolean {
    if (access.baseVersions.size === 0) return false
    const seen = new Set<string>()
    const stack = new VersionPathStack()
    // A shape consumer reads a member of the selected structure. In a.b.c the
    // receiver is a.b. An opaque result for c cannot change the identity of a.b.
    // Usage queries also include ancestor reads, so they must follow the value.
    const receiverOnly = selectedPath == null
        ? access.directMember === true || (!access.isDynamic && access.path.length > 0)
        : access.directMember === true && (access.role !== 'reader' || graph.recursiveVisits.has(access.range))
    let member = access.path
    if (receiverOnly && !access.isDynamic) member = access.path.slice(0, -1)
    else if (selectedPath != null && !access.isDynamic && access.path.length > 0 &&
        selectedPath.length > 1 && access.path[access.path.length - 1] === selectedPath[0] && selectedPath.lastIndexOf(selectedPath[0]) === 0) {
        // A read of the parent can only carry the selected field through the remaining suffix.
        member = [...access.path.slice(0, -1), ...selectedPath]
    }
    stack.push(access.baseVersions, member, access.isDynamic && !receiverOnly)
    for (let step = stack.pop(); step != null; step = stack.pop()) {
        if ('completedKey' in step) continue
        const { id, path, dynamic } = step
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH) return false
        const key = `${id}|${dynamic ? '*' : pathToKey(path)}`
        if (seen.has(key)) continue
        seen.add(key)
        const node = graph.nodes.get(id)
        if (node == null) return false
        if (isCovered(id)) continue
        if (!stack.enter(id, key)) return false

        switch (node.kind) {
            case 'struct_literal': {
                if (receiverOnly && !dynamic && path.length === 0) break
                if (receiverOnly && path[0] === '*') {
                    for (const child of node.fields.values()) stack.push(child, path.slice(1))
                } else if (dynamic || path.length === 0) {
                    const fields = Array.from(node.fields.values())
                    for (let i = fields.length - 1; i >= 0; i--) stack.push(fields[i], [], true)
                } else {
                    const child = node.fields.get(path[0])
                    if (child != null) stack.push(child, path.slice(1))
                }
                break
            }
            case 'unknown':
                if (node.payload != null) {
                    stack.push(node.payload, path, dynamic)
                    break
                }
                if (node.originClass === 'aggregate_element' && node.container?.size === 0 && node.inputVersions.size === 0) {
                    // A bound scalar slice has no tracked sources after substitution.
                    break
                }
                if (receiverOnly && !dynamic && path.length === 0 && node.container != null && node.container.size > 0) {
                    stack.push(node.container, [])
                } else if (node.originClass === 'opaque_expr' && node.container != null) {
                    stack.push(node.container, path, dynamic)
                } else if (node.originClass === 'aggregate_element' && (node.cell != null || node.nonCell === true || node.inputVersions.size > 0)) {
                    // Trace the values that enter a cell or indexed aggregate. An unbound input
                    // still prevents exclusion even if all other slots are independent.
                    if (receiverOnly && !dynamic && (node.cell != null || node.container == null)) stack.push(node.inputVersions, path)
                    else stack.push(node.inputVersions, [], true)
                } else if (node.originClass !== 'independent_external_api') return false
                break
            case 'copy':
                // An empty copy has only primitive inputs after specialization.
                stack.push(node.from, path, dynamic)
                break
            case 'project':
                if (node.base.size === 0) return false
                stack.push(node.base, [...node.prefix, ...path], dynamic)
                break
            case 'dynamic_project':
                if (node.base.size === 0) return false
                // Preserve the remaining owner path through one dynamic selection.
                // The wildcard stands for a single field, never its descendants.
                if (receiverOnly && !dynamic) stack.push(node.base, ['*', ...path])
                else stack.push(node.base, [], true)
                break
            case 'write':
                if (receiverOnly && !dynamic && path[0] === '*') {
                    stack.push(node.prev, path)
                    stack.push(node.rhs, path.slice(1), node.path.length !== 1)
                } else if (receiverOnly && !dynamic && isPathPrefix(path, node.path) && path.length < node.path.length) {
                    stack.push(node.prev, path)
                } else if (dynamic || path.length === 0) {
                    stack.push(node.rhs, [], true)
                    stack.push(node.prev, [], true)
                } else if (isPathPrefix(node.path, path)) {
                    stack.push(node.rhs, path.slice(node.path.length))
                } else {
                    if (isPathPrefix(path, node.path)) stack.push(node.rhs, [], true)
                    stack.push(node.prev, path)
                }
                break
            case 'kill':
            case 'dynamic_kill':
            case 'dynamic_write':
                if (node.prev.size === 0) return false
                if (node.kind === 'dynamic_write') {
                    if (receiverOnly && !dynamic && path[0] === '*' && node.pathScope.kind === 'all') {
                        stack.push(node.sourceVersions, path.slice(1))
                    } else if (!receiverOnly || dynamic || path.length > 0) stack.push(node.sourceVersions, [], true)
                }
                stack.push(node.prev, path, dynamic)
                break
            case 'call_return':
                if (node.body.size === 0) return false
                stack.push(node.body, path, dynamic)
                break
            case 'branch_join':
                if (node.branches.length === 0) return false
                for (let i = node.branches.length - 1; i >= 0; i--) {
                    if (node.branches[i].size === 0) return false
                    stack.push(node.branches[i], path, dynamic)
                }
                break
            case 'merge':
                if (node.dst.size === 0 && node.src.size === 0) return false
                stack.push(node.src, path, dynamic)
                stack.push(node.dst, path, dynamic)
                break
            case 'persistent':
                if (node.singleton === true) break
                if (receiverOnly && !dynamic && node.ownDictionary === true) {
                    if (path.length === 0) break
                    const members = graph.dictionaryMembers.get(node.scopeKey + '::' + node.varName)
                    if (path[0] === '*' && members != null && members.size > 0) {
                        stack.push(members, path.slice(1))
                        break
                    }
                }
                if (node.mode !== 'init_once' || node.init.size === 0) return false
                stack.push(node.init, path, dynamic)
                break
            case 'param': {
                const incoming = graph.paramIncomingArgs.get(id)
                if (incoming == null && graph.primitiveArguments.has(id)) break
                if (incoming == null || incoming.size === 0) return false
                // Literal-key calls have their own instantiated reads. Do not
                // trace the generic selector back through those calls again.
                if (access.isDynamic && access.baseVersions.has(id)) {
                    for (const arg of incoming) {
                        if (!graph.isParamEdgeSpecializedOnly(id, arg)) stack.push(new Set([arg]), path, dynamic)
                    }
                } else stack.push(incoming, path, dynamic)
                break
            }
        }
    }
    return true
}

export async function findFieldPathUsages (
    options: FindFieldPathUsagesOptions
): Promise<FieldPathUsageAnalysis | UnsupportedFieldAnalysis> {
    const {
        position,
        workspaceDiscoveryIncomplete,
        missingReleaseEnv,
        deps
    } = options

    const built = await buildWorkspaceFieldGraph(options, { kind: 'usage', position })
    const { failedFiles, skippedFiles } = built
    if (!built.ok) {
        return makeUnsupportedResult(built.reason, failedFiles, skippedFiles)
    }

    const {
        targetIR,
        graph,
        recordedAccesses,
        matchingCursors,
        unlinkedAccesses,
        workspaceCandidates
    } = built.data

    // Fail closed immediately if cursor is directly on a syntax issue in the target file
    const syntaxIssue = findSyntaxIssueResult(built, position)
    if (syntaxIssue != null) {
        return syntaxIssue
    }

    // 4. Locate innermost cursor target at `(targetIR.uri, position)`
    if (matchingCursors.length === 0) {
        return makeUnsupportedResult(
            'No struct field access, struct(...) literal key, isfield/rmfield/setfield/getfield literal key, or literal-key helper argument found at cursor position.',
            failedFiles,
            skippedFiles
        )
    }
    matchingCursors.sort((a, b) => rangeSpanSize(a.range) - rangeSpanSize(b.range))
    const bestCursor = matchingCursors[0]
    const sameRangeCursors = matchingCursors.filter(c => sameCursorRange(c, bestCursor))
    const sameTarget = (c: RecordedCursorSite): boolean =>
        c.rootVarName === bestCursor.rootVarName &&
        pathsEqual(c.basePath ?? [], bestCursor.basePath ?? []) &&
        pathsEqual(c.path, bestCursor.path)
    if (
        bestCursor.cursorKind === 'helper_key' &&
        sameRangeCursors.some(c => c.cursorKind === 'helper_key' && !sameTarget(c))
    ) {
        return makeUnsupportedResult(
            'Literal key in unrolled loop or helper targets multiple distinct struct targets and cannot be uniquely bound.',
            failedFiles,
            skippedFiles
        )
    }
    const mergedCursorVersions = new Set<VersionId>()
    for (const c of sameRangeCursors) {
        if (c.cursorKind === bestCursor.cursorKind && sameTarget(c)) {
            for (const v of c.versions) {
                mergedCursorVersions.add(v)
            }
        }
    }
    const selected: RecordedCursorSite = { ...bestCursor, versions: mergedCursorVersions }

    const unsupportedTarget = await validateSelectedFieldCursor(selected, built, deps, {
        defaultUnsupportedReason: 'Selected target is not supported for static struct field-path analysis.',
        nonStructMessage: className =>
            `Target is an object property or method of class "${className}", not a struct field; use find_declaration or find_referencing_symbols instead.`
    })
    if (unsupportedTarget != null) {
        return unsupportedTarget
    }

    // 6. Execute Directed Value-Version Cone Queries!
    const selectedVersions = selected.versions
    const selectedPath = selected.path

    const producerItems = new FieldOccurrences('usage')
    const readerItems = new FieldOccurrences('usage')
    const existenceItems = new FieldOccurrences('usage')
    const candidates = new FieldCandidates()
    const originLabels = new Set<string>()

    // (a) Backward def-use cone for producers
    const backwardVisited = new Set<string>()
    const backwardVisitedNodes = new Set<VersionId>()
    const backProdActive = new Map<VersionId, number>()
    let backwardHasUncertainFieldPresence = false

    const walkBackwardProducers = (nodeId: VersionId, path: readonly string[]): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backProdActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            backwardHasUncertainFieldPresence = true
            candidates.add({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during backward producer walk.'
            })
            return
        }
        const memoKey = `${nodeId}|${pathToKey(path)}`
        if (backwardVisited.has(memoKey)) {
            return
        }
        backwardVisited.add(memoKey)
        backwardVisitedNodes.add(nodeId)

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return
        }

        // Check taints attached to this node
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
            if (!taintAppliesToPath(t, selected.scopeKey, path)) {
                continue
            }
            if (t.role === 'producer' || t.role === 'all') {
                candidates.add({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: t.role,
                    kind: t.kind,
                    reason: t.reason
                })
                if (t.role === 'all') {
                    backwardHasUncertainFieldPresence = true
                }
            }
        }

        const prevActive = backProdActive.get(nodeId) ?? 0
        backProdActive.set(nodeId, prevActive + 1)
        try {
            switch (node.kind) {
                case 'struct_literal': {
                    originLabels.add(node.label)
                    if (path.length === 0) {
                        for (const fw of node.fieldWrites.values()) {
                            producerItems.add({ ...fw, matchRole: 'descendant_write' })
                        }
                        return
                    }
                    const head = path[0]
                    const fw = node.fieldWrites.get(head)
                    const childVs = node.fields.get(head)
                    if (fw != null) {
                        if (path.length === 1) {
                            producerItems.add({ ...fw, matchRole: 'exact' })
                        } else if (childVs != null && childVs.size > 0) {
                            for (const c of childVs) {
                                walkBackwardProducers(c, path.slice(1))
                            }
                        } else {
                            producerItems.add({ ...fw, matchRole: 'ancestor_write' })
                        }
                    }
                    break
                }
                case 'write': {
                    if (pathsEqual(node.path, path)) {
                        originLabels.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                        producerItems.add({ ...node.occurrence, matchRole: 'exact' })
                        // STOP: exact write completely defines this path!
                        return
                    }
                    if (isPathPrefix(node.path, path)) {
                    // Ancestor write replaces the whole subtree: switch into rhs with remaining path and STOP on prev!
                        const rem = path.slice(node.path.length)
                        if (node.rhs.size > 0) {
                            for (const r of node.rhs) {
                                walkBackwardProducers(r, rem)
                            }
                        } else {
                            producerItems.add({ ...node.occurrence, matchRole: 'ancestor_write' })
                        }
                        return
                    }
                    if (isPathPrefix(path, node.path)) {
                    // Querying an intermediate struct: descendant write contributes descendant_write AND continue into prev
                        producerItems.add({ ...node.occurrence, matchRole: 'descendant_write' })
                        for (const p of node.prev) {
                            walkBackwardProducers(p, path)
                        }
                        return
                    }
                    // Disjoint write: continue into prev
                    for (const p of node.prev) {
                        walkBackwardProducers(p, path)
                    }
                    break
                }
                case 'kill': {
                    if (isPathPrefix(node.path, path)) {
                    // Killed on this branch -> STOP!
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardProducers(p, path)
                    }
                    break
                }
                case 'dynamic_write': {
                    if (pathScopeOverlaps(node.pathScope, path)) {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'producer',
                            kind: node.kindTag,
                            reason: node.reason
                        })
                    }
                    for (const p of node.prev) {
                        walkBackwardProducers(p, path)
                    }
                    break
                }
                case 'dynamic_kill': {
                    if (pathScopeOverlaps(node.pathScope, path)) {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'producer',
                            kind: 'dynamic_rmfield',
                            reason: node.reason
                        })
                    }
                    for (const p of node.prev) {
                        walkBackwardProducers(p, path)
                    }
                    break
                }
                case 'dynamic_project': {
                    backwardHasUncertainFieldPresence = true
                    candidates.add({
                        uri: node.uri,
                        range: node.range,
                        expression: node.keyExpr,
                        category: 'producer',
                        kind: 'dynamic_field_access',
                        reason: node.reason
                    })
                    break
                }
                case 'copy':
                    for (const p of node.from) {
                        walkBackwardProducers(p, path)
                    }
                    break
                case 'project':
                    for (const b of node.base) {
                        walkBackwardProducers(b, [...node.prefix, ...path])
                    }
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const b of br) {
                            walkBackwardProducers(b, path)
                        }
                    }
                    break
                case 'merge': {
                    if (path.length === 0) {
                        for (const d of node.dst) {
                            walkBackwardProducers(d, [])
                        }
                        for (const s of node.src) {
                            walkBackwardProducers(s, [])
                        }
                        break
                    }
                    const topKey = path[0]
                    const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                    const pP = graph.getTopLevelKeyPresence(primary, topKey)
                    if (pP === 'always') {
                        for (const p of primary) {
                            walkBackwardProducers(p, path)
                        }
                    } else if (pP === 'never') {
                        for (const s of secondary) {
                            walkBackwardProducers(s, path)
                        }
                    } else {
                        for (const p of primary) {
                            walkBackwardProducers(p, path)
                        }
                        for (const s of secondary) {
                            walkBackwardProducers(s, path)
                        }
                        if (pP === 'unknown') {
                            backwardHasUncertainFieldPresence = true
                            candidates.add({
                                uri: node.uri,
                                range: node.range,
                                expression: node.expression,
                                category: 'producer',
                                kind: 'fieldnames_introspection',
                                reason: unknownMergePresenceReason(primaryLabel, topKey, node.expression)
                            })
                        }
                    }
                    break
                }
                case 'call_return':
                    originLabels.add(node.label)
                    for (const b of node.body) {
                        walkBackwardProducers(b, path)
                    }
                    break
                case 'param': {
                    const incoming = graph.paramIncomingArgs.get(node.id)
                    if (incoming != null && incoming.size > 0) {
                        for (const argId of incoming) {
                            walkBackwardProducers(argId, path)
                        }
                    } else {
                        originLabels.add(node.label)
                    }
                    break
                }
                case 'persistent': {
                    originLabels.add(node.label)
                    if (node.mode === 'mutated') {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: node.label,
                            category: 'all',
                            kind: 'mutated_persistent_storage',
                            reason: `Persistent variable "${node.varName}" is mutated across invocations.`
                        })
                    }
                    for (const i of node.init) {
                        walkBackwardProducers(i, path)
                    }
                    break
                }
                case 'unknown': {
                    if (node.originClass !== 'independent_external_api') {
                        backwardHasUncertainFieldPresence = true
                        candidates.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.originClass,
                            category: 'producer',
                            kind: unknownOriginUnresolvedKind(node.originClass),
                            reason: node.reason
                        })
                        // Also trace into aggregate/dependent inputs to report possible producers while staying partial
                        for (const inp of node.inputVersions) {
                            walkBackwardProducers(inp, path)
                        }
                    }
                    break
                }
            }
        } finally {
            popActiveNode(backProdActive, nodeId, prevActive)
        }
    }

    for (const v of selectedVersions) {
        walkBackwardProducers(v, selectedPath)
    }

    // (b) Separate Backward & Forward Version-Preserving Walks for Readers & Existence Checks
    //     - Never restart from every backward producer
    //     - Stop at EVERY overlapping write/kill (ancestor, exact, OR descendant)
    //     - Never enter a BranchJoin from one branch and exit backward into another
    //     - Treat overlapping DynamicWrite/DynamicKill as non-traversable taint boundaries
    const slicePairs = new Map<VersionId, Set<string>>() // nodeId -> set of pathKeys reachable in slice
    const addToSlice = (nodeId: VersionId, path: readonly string[]): boolean => {
        const pk = pathToKey(path)
        let s = slicePairs.get(nodeId)
        if (s == null) {
            s = new Set()
            slicePairs.set(nodeId, s)
        }
        if (s.has(pk)) {
            return false
        }
        s.add(pk)
        return true
    }

    const addConsumerCandidate = (entry: Omit<FieldPathUnresolvedCandidate, 'category'>): void => {
        candidates.add({ ...entry, category: 'reader' })
        candidates.add({ ...entry, category: 'existence_check' })
    }

    // Wait for the version-preserving slice before checking whether both
    // sites of an enumerator have concrete occurrences for this exact path.
    const deferredVisits = new Map<RecursiveVisit, FieldCandidates>()
    const collectSliceNodeTaints = (nodeId: VersionId, path: readonly string[]): void => {
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
            if (!taintAppliesToPath(t, selected.scopeKey, path)) {
                continue
            }
            if (graph.excludedKeys.get(t.range)?.includes(path[0]) === true) continue
            if (t.elementTransfer === true && path.length > 0) continue
            // Forward slice taints NEVER retroactively downgrade producers!
            if (t.role === 'reader' || t.role === 'existence_check') {
                const visitor = graph.recursiveVisits.get(t.range)
                const results = visitor == null ? candidates : deferredVisits.get(visitor) ?? new FieldCandidates()
                if (visitor != null) deferredVisits.set(visitor, results)
                results.add({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: t.role,
                    kind: t.kind,
                    reason: t.reason
                })
            } else if (t.role === 'all') {
                addConsumerCandidate({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    kind: t.kind,
                    reason: t.reason
                })
            }
        }
    }

    // Separate backward version-preserving walk (only for non-write cursors so we reach the owning version anchor
    // without crossing any overlapping write/kill or bouncing across BranchJoin branches)
    const backVpVisited = new Set<string>()
    const backVpActive = new Map<VersionId, number>()
    const backVpAnchors: Array<{ readonly nodeId: VersionId, readonly path: readonly string[] }> = []

    const walkBackwardVersionPreserving = (nodeId: VersionId, path: readonly string[]): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backVpActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            addConsumerCandidate({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during version-preserving walk.'
            })
            return
        }
        const key = `${nodeId}|${pathToKey(path)}`
        if (backVpVisited.has(key)) {
            return
        }
        backVpVisited.add(key)
        addToSlice(nodeId, path)
        collectSliceNodeTaints(nodeId, path)

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return
        }

        const prevActive = backVpActive.get(nodeId) ?? 0
        backVpActive.set(nodeId, prevActive + 1)
        try {
            switch (node.kind) {
                case 'write':
                    if (pathsOverlap(node.path, path)) {
                    // Stop at EVERY overlapping write (ancestor, exact, OR descendant)!
                    // Record this node itself as a forward anchor ONLY if it is exact (the selected value's direct writer).
                        if (pathsEqual(node.path, path)) {
                            backVpAnchors.push({ nodeId, path })
                        } else if (isPathPrefix(node.path, path) && node.rhs.size > 0) {
                            const rem = path.slice(node.path.length)
                            for (const r of node.rhs) {
                                walkBackwardVersionPreserving(r, rem)
                            }
                        }
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'kill':
                    if (pathsOverlap(node.path, path)) {
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'dynamic_write':
                case 'dynamic_kill':
                    if (pathScopeOverlaps(node.pathScope, path)) {
                        addConsumerCandidate({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            kind: dynamicMutationUnresolvedKind(node),
                            reason: node.reason
                        })
                        return
                    }
                    for (const p of node.prev) {
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'copy':
                    for (const p of node.from) {
                        walkBackwardVersionPreserving(p, path)
                    }
                    break
                case 'project':
                    for (const b of node.base) {
                        walkBackwardVersionPreserving(b, [...node.prefix, ...path])
                    }
                    break
                case 'call_return':
                    for (const b of node.body) {
                        walkBackwardVersionPreserving(b, path)
                    }
                    break
                case 'param': {
                    const incoming = graph.paramIncomingArgs.get(node.id)
                    if (incoming != null && incoming.size > 0) {
                        for (const argId of incoming) {
                            walkBackwardVersionPreserving(argId, path)
                        }
                    }
                    break
                }
                case 'persistent':
                    if (node.mode === 'init_once') {
                        for (const i of node.init) {
                            walkBackwardVersionPreserving(i, path)
                        }
                    }
                    break
                case 'struct_literal':
                    if (path.length > 1) {
                        const child = node.fields.get(path[0])
                        if (child != null && child.size > 0) {
                            for (const c of child) {
                                walkBackwardVersionPreserving(c, path.slice(1))
                            }
                            break
                        }
                    }
                    backVpAnchors.push({ nodeId, path })
                    break
                case 'branch_join':
                // Walk backward into incoming branches (never bouncing forward out of sibling branches)
                    for (const br of node.branches) {
                        for (const b of br) {
                            walkBackwardVersionPreserving(b, path)
                        }
                    }
                    break
                case 'merge': {
                    if (path.length === 0) {
                        for (const d of node.dst) {
                            walkBackwardVersionPreserving(d, [])
                        }
                        for (const s of node.src) {
                            walkBackwardVersionPreserving(s, [])
                        }
                        break
                    }
                    const topKey = path[0]
                    const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                    const pP = graph.getTopLevelKeyPresence(primary, topKey)
                    if (pP === 'always') {
                        for (const p of primary) {
                            walkBackwardVersionPreserving(p, path)
                        }
                    } else if (pP === 'never') {
                        for (const s of secondary) {
                            walkBackwardVersionPreserving(s, path)
                        }
                    } else if (pP === 'conditional') {
                        for (const p of primary) {
                            walkBackwardVersionPreserving(p, path)
                        }
                        for (const s of secondary) {
                            walkBackwardVersionPreserving(s, path)
                        }
                    } else {
                        addConsumerCandidate({
                            uri: node.uri,
                            range: node.range,
                            expression: node.expression,
                            kind: 'fieldnames_introspection',
                            reason: unknownMergePresenceReason(primaryLabel, topKey, node.expression)
                        })
                    }
                    break
                }
                default:
                    break
            }
        } finally {
            popActiveNode(backVpActive, nodeId, prevActive)
        }
    }

    // Separate forward version-preserving walk
    const fwdVpVisited = new Set<string>()
    const fwdVpActive = new Map<VersionId, number>()
    const walkForwardVersionPreserving = (
        nodeId: VersionId,
        path: readonly string[],
        canCrossSymbolicOutput = true
    ): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (fwdVpActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            addConsumerCandidate({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during forward version-preserving walk.'
            })
            return
        }
        const key = `${nodeId}|${pathToKey(path)}|${canCrossSymbolicOutput ? '1' : '0'}`
        if (fwdVpVisited.has(key)) {
            return
        }
        fwdVpVisited.add(key)
        addToSlice(nodeId, path)
        collectSliceNodeTaints(nodeId, path)

        const prevActive = fwdVpActive.get(nodeId) ?? 0
        fwdVpActive.set(nodeId, prevActive + 1)
        try {
            if (canCrossSymbolicOutput) {
                const symInsts = graph.symbolicOutputInstances.get(nodeId)
                if (symInsts != null) {
                    for (const instId of symInsts.keys()) {
                        walkForwardVersionPreserving(instId, path, true)
                    }
                }
            }

            const children = graph.consumers(nodeId)
            if (children == null) {
                return
            }

            for (const childId of children) {
                const child = graph.nodes.get(childId)
                if (child == null) {
                    continue
                }
                if (child.kind === 'copy' && child.cellInput === true &&
                    (path.length > 0 ? path[0] !== '{}' : graph.isNonCellValue(new Set([nodeId])))) continue
                switch (child.kind) {
                    case 'copy':
                    case 'call_return':
                    case 'branch_join':
                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        break
                    case 'param':
                        if (
                            graph.paramIncomingArgs.get(childId)?.has(nodeId) === true &&
                            !graph.isParamEdgeSpecializedOnly(childId, nodeId)
                        ) {
                            walkForwardVersionPreserving(childId, path, false)
                        }
                        break
                    case 'persistent':
                        if (child.mode === 'init_once') {
                            walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        }
                        break
                    case 'struct_literal': {
                        // Parent struct wraps this value under one of its fields
                        for (const [fieldName, fv] of child.fields.entries()) {
                            if (fv.has(nodeId)) {
                                walkForwardVersionPreserving(childId, [fieldName, ...path], canCrossSymbolicOutput)
                            }
                        }
                        break
                    }
                    case 'project': {
                        if (isPathPrefix(child.prefix, path)) {
                            walkForwardVersionPreserving(childId, path.slice(child.prefix.length), canCrossSymbolicOutput)
                        } else if (isPathPrefix(path, child.prefix)) {
                            // Querying an intermediate struct, e.g. `cfg.jammer`, and code extracts `cfg.jammer.follower`:
                            // propagate with remaining `[]` to capture descendant accesses
                            walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput)
                        }
                        break
                    }
                    case 'write': {
                        // If this node is the RHS of `parent.k = node`, track under `[...child.path, ...path]`
                        if (child.rhs.has(nodeId) && !child.prev.has(nodeId)) {
                            walkForwardVersionPreserving(childId, [...child.path, ...path], canCrossSymbolicOutput)
                        } else if (child.prev.has(nodeId)) {
                            // STOP at EVERY overlapping write (ancestor, exact, OR descendant)!
                            if (pathsOverlap(child.path, path)) {
                                break
                            }
                            // Strictly disjoint write: version of `path` is preserved!
                            walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        }
                        break
                    }
                    case 'kill': {
                        // STOP at EVERY overlapping kill (ancestor, exact, OR descendant)!
                        if (pathsOverlap(child.path, path)) {
                            break
                        }
                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        break
                    }
                    case 'merge': {
                        if (path.length === 0) {
                            if (child.dst.has(nodeId)) {
                                walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput)
                            }
                            if (child.src.has(nodeId)) {
                                const srcKeys = graph.collectKnownTopLevelKeys(child.src)
                                if (srcKeys.isComplete) {
                                    for (const k of srcKeys.keys) {
                                        if (child.mode === 'fill_missing' && graph.getTopLevelKeyPresence(child.dst, k) === 'always') {
                                            continue
                                        }
                                        walkForwardVersionPreserving(childId, [k], canCrossSymbolicOutput)
                                    }
                                } else {
                                    walkForwardVersionPreserving(childId, [], canCrossSymbolicOutput)
                                }
                            }
                            break
                        }
                        const topKey = path[0]
                        const { primary, primaryLabel } = getMergePrecedence(child)
                        if (child.dst.has(nodeId)) {
                            if (child.mode === 'fill_missing') {
                                walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                            } else {
                                const pP = graph.getTopLevelKeyPresence(primary, topKey)
                                if (pP === 'never' || pP === 'conditional') {
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                } else if (pP === 'unknown') {
                                    addConsumerCandidate({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, child.expression)
                                    })
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                }
                            }
                        }
                        if (child.src.has(nodeId)) {
                            if (child.mode === 'overwrite') {
                                if (graph.getTopLevelKeyPresence(child.src, topKey) !== 'never') {
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                }
                            } else {
                                const pP = graph.getTopLevelKeyPresence(primary, topKey)
                                if (pP === 'never' || pP === 'conditional') {
                                    if (graph.getTopLevelKeyPresence(child.src, topKey) !== 'never') {
                                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                    }
                                } else if (pP === 'unknown') {
                                    addConsumerCandidate({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, child.expression)
                                    })
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                }
                            }
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill': {
                        const kindTag = dynamicMutationUnresolvedKind(child)
                        if (child.kind === 'dynamic_write' && child.sourceVersions.has(nodeId)) {
                            addConsumerCandidate({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                kind: kindTag,
                                reason: child.reason
                            })
                        }
                        if (child.prev.has(nodeId)) {
                            // Treat overlapping dynamic mutation as a non-traversable taint boundary; propagate over strictly disjoint mutations!
                            if (pathScopeOverlaps(child.pathScope, path)) {
                                addConsumerCandidate({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.keyExpr,
                                    kind: kindTag,
                                    reason: child.reason
                                })
                            } else {
                                walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                            }
                        }
                        break
                    }
                    case 'dynamic_project': {
                        if (pathScopeOverlaps(child.pathScope, path) && graph.excludedKeys.get(child.range)?.includes(path[0]) !== true) {
                            const visitor = graph.recursiveVisits.get(child.range)
                            const results = visitor == null ? candidates : deferredVisits.get(visitor) ?? new FieldCandidates()
                            if (visitor != null) deferredVisits.set(visitor, results)
                            results.add({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                category: 'reader',
                                kind: 'dynamic_field_access',
                                reason: child.reason
                            })
                        }
                        break
                    }
                    case 'unknown': {
                        if (child.elementTransfer != null && path.length > 0) {
                            // A slot adds a cell boundary. Braces remove it, and (:) preserves it.
                            const next = child.elementTransfer === 'read' && path[0] === '{}'
                                ? path.slice(1)
                                : child.elementTransfer === 'slot' && path[0] !== '{}' ? ['{}', ...path] : path
                            walkForwardVersionPreserving(childId, next, canCrossSymbolicOutput)
                        } else if (child.cell != null) {
                            // Exact brace reads link directly to their source versions.
                            // Follow the container as well for unmodelled uses and escapes.
                            walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                        } else if (child.originClass === 'aggregate_element' || child.originClass === 'dependent_external_api') {
                            addConsumerCandidate({
                                uri: child.uri,
                                range: child.range,
                                expression: child.originClass,
                                kind: unknownOriginUnresolvedKind(child.originClass),
                                reason: child.reason
                            })
                        }
                        break
                    }
                }
            }
        } finally {
            popActiveNode(fwdVpActive, nodeId, prevActive)
        }
    }

    // Run separate backward & forward walks starting directly at `(selectedVersions, selectedPath)`!
    for (const v of selectedVersions) {
        if (selected.cursorKind !== 'write' && selected.cursorKind !== 'struct_key') {
            walkBackwardVersionPreserving(v, selectedPath)
        }
        walkForwardVersionPreserving(v, selectedPath)
    }
    // For read/existence cursors on a leaf field, also walk forward from exact-write / struct-literal
    // anchors reached without crossing any overlapping write/kill (so sibling consumers of the exact
    // same version are discovered, while linear intermediate versions like `x = s; s.b = 2; y = s` stay isolated!)
    if (selected.cursorKind !== 'write' && selected.cursorKind !== 'struct_key') {
        for (const anchor of backVpAnchors) {
            walkForwardVersionPreserving(anchor.nodeId, anchor.path)
        }
    }

    // Only uncertainty already present in the backward cone propagates to readers and checks.
    const directCategories = candidates.categories
    const uncertainPresence = backwardHasUncertainFieldPresence &&
        (directCategories.has('producer') || directCategories.has('all'))

    // Match all recorded reader & existence-check occurrences against the version-preserving slice
    for (const acc of recordedAccesses) {
        if (acc.onlyForFormalQueryScope != null && acc.onlyForFormalQueryScope !== selected.scopeKey) {
            continue
        }
        let matchedRole: FieldMatchRole | null = null
        let matchedMandatory = false
        for (const visit of acc.visits) {
            let visitRole: FieldMatchRole | null = null
            for (const bv of visit.baseVersions) {
                const pKeys = slicePairs.get(bv)
                if (pKeys == null) {
                    continue
                }
                for (const pk of pKeys) {
                    const slicePath = pk.length === 0 ? [] : pk.split('.')
                    if (pathsEqual(slicePath, acc.path)) {
                        visitRole = 'exact'
                        break
                    } else if (isPathPrefix(slicePath, acc.path)) {
                        visitRole = 'descendant_access'
                    } else if (acc.path.length > 0 && isPathPrefix(acc.path, slicePath)) {
                        if (visitRole == null) {
                            visitRole = 'ancestor_access'
                        }
                    }
                }
                if (visitRole === 'exact') {
                    break
                }
            }
            if (visitRole != null) {
                const strictlyHigher =
                    matchedRole == null ||
                    (visitRole === 'exact' && matchedRole !== 'exact') ||
                    (visitRole === 'descendant_access' && matchedRole === 'ancestor_access')
                if (strictlyHigher) {
                    matchedRole = visitRole
                    matchedMandatory = !visit.conditional
                } else if (visitRole === matchedRole && !visit.conditional) {
                    matchedMandatory = true
                }
            }
        }
        if (matchedRole != null) {
            const occ: FieldPathOccurrence = {
                ...acc.occurrence,
                conditional: !matchedMandatory,
                matchRole: matchedRole
            }
            if (acc.role === 'reader') {
                readerItems.add(occ, acc.siteKey)
            } else {
                existenceItems.add(occ, acc.siteKey)
            }
        }
    }

    for (const [visit, findings] of deferredVisits) {
        if (![...readerItems.values()].some(r => r.range === visit.read && r.matchRole === 'exact') ||
            ![...existenceItems.values()].some(r => r.range === visit.names && r.matchRole === 'exact')) candidates.addAll(findings)
    }

    // Check path overlap before tracing the origins of an unlinked access.
    const isCovered = (id: VersionId): boolean => slicePairs.has(id) || backwardVisitedNodes.has(id)

    const targetLeaf = selectedPath[selectedPath.length - 1]
    for (const ul of unlinkedAccesses) {
        let overlaps = false
        if (ul.isDynamic) {
            if (ul.path.length === 0 && ul.possibleKeys != null && !ul.possibleKeys.some(key => selectedPath.includes(key))) continue
            overlaps = ul.path.length === 0 ||
                selectedPath.some((_, idx) => pathsOverlap(selectedPath.slice(idx), ul.path))
        } else if (ul.path.length > 0 && targetLeaf != null) {
            const ulLeaf = ul.path[ul.path.length - 1]
            overlaps =
                ulLeaf === targetLeaf ||
                selectedPath.includes(ulLeaf) ||
                ul.path.includes(targetLeaf)
        }
        if (overlaps && !canExcludeUnlinkedAccess(graph, ul, isCovered, selectedPath)) {
            candidates.add({
                uri: ul.uri,
                range: ul.range,
                expression: ul.expression,
                category: ul.role,
                kind: ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'unknown_origin_access'),
                reason: ul.reason
            }, 'unlinked')
        }
    }

    candidates.addAll(workspaceCandidates)

    const sortOccurrences = (items: FieldOccurrences): FieldPathOccurrence[] => {
        return [...items.values()].sort((a, b) => {
            const uriCmp = a.uri.localeCompare(b.uri)
            if (uriCmp !== 0) {
                return uriCmp
            }
            const lineCmp = a.range.start.line - b.range.start.line
            if (lineCmp !== 0) {
                return lineCmp
            }
            return a.range.start.character - b.range.start.character
        })
    }

    const coverage = FieldCoverage.usages(
        { failedFiles, skippedFiles, workspaceDiscoveryIncomplete, missingReleaseEnv },
        candidates,
        uncertainPresence
    )
    return {
        ...fieldAnalysis(built, selected, originLabels, candidates, coverage),
        producers: sortOccurrences(producerItems),
        readers: sortOccurrences(readerItems),
        existenceChecks: sortOccurrences(existenceItems)
    }
}

export function makeUnsupportedResult (
    reason: string,
    failedFiles: readonly string[] = [],
    skippedFiles: readonly string[] = []
): UnsupportedFieldAnalysis {
    return { outcome: 'unsupported', reason, failedFiles, skippedFiles }
}

// ============================================================================
// Wave 9b: Cross-File Struct Shape / Contract Discovery
// ============================================================================

type KilledMask = ReadonlyArray<readonly string[]>

function canonicalizeKilledMask (paths: ReadonlyArray<readonly string[]>): KilledMask {
    if (paths.length === 0) {
        return []
    }
    const sorted = [...paths].sort((a, b) => {
        if (a.length !== b.length) {
            return a.length - b.length
        }
        return pathToKey(a).localeCompare(pathToKey(b))
    })
    const minimal: Array<readonly string[]> = []
    for (const p of sorted) {
        if (minimal.some(existing => isPathPrefix(existing, p))) {
            continue
        }
        minimal.push(p)
    }
    minimal.sort((a, b) => pathToKey(a).localeCompare(pathToKey(b)))
    return minimal
}

function intersectKilledMasks (a: KilledMask, b: KilledMask): KilledMask {
    if (a.length === 0 || b.length === 0) {
        return []
    }
    const candidates: Array<readonly string[]> = []
    for (const pa of a) {
        for (const pb of b) {
            if (isPathPrefix(pa, pb)) {
                candidates.push(pb)
            } else if (isPathPrefix(pb, pa)) {
                candidates.push(pa)
            }
        }
    }
    return canonicalizeKilledMask(candidates)
}

function killedMasksEqual (a: KilledMask, b: KilledMask): boolean {
    if (a.length !== b.length) {
        return false
    }
    for (let i = 0; i < a.length; i++) {
        if (!pathsEqual(a[i], b[i])) {
            return false
        }
    }
    return true
}

function nullableKilledMasksEqual (a: KilledMask | null, b: KilledMask | null): boolean {
    if (a == null && b == null) {
        return true
    }
    if (a == null || b == null) {
        return false
    }
    return killedMasksEqual(a, b)
}

function rebaseKilledMask (mask: KilledMask, extra: readonly string[]): KilledMask {
    const out: Array<readonly string[]> = []
    for (const k of mask) {
        if (isPathPrefix(extra, k)) {
            out.push(k.slice(extra.length))
        }
    }
    return canonicalizeKilledMask(out)
}

function maskCoversPath (mask: KilledMask, path: readonly string[]): boolean {
    return mask.some(k => isPathPrefix(k, path))
}

function hasTransitiveStructProvenanceAt (
    graph: VersionGraph,
    vs: VersionSet,
    prefix: readonly string[] = [],
    seen: Set<string> = new Set(),
    activeNodeCounts: Map<VersionId, number> = new Map()
): boolean {
    if (prefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
        return true
    }
    const pKey = pathToKey(prefix)
    for (const id of vs) {
        const visitKey = `${id}|${pKey}`
        if (seen.has(visitKey)) {
            continue
        }
        const curStack = activeNodeCounts.get(id) ?? 0
        if (curStack >= MAX_SAME_NODE_ACTIVE_STACK) {
            return true
        }
        seen.add(visitKey)
        const node = graph.nodes.get(id)
        if (node == null) {
            continue
        }
        activeNodeCounts.set(id, curStack + 1)
        let found = false
        try {
            switch (node.kind) {
                case 'struct_literal':
                    if (prefix.length === 0) {
                        found = true
                    } else {
                        const child = node.fields.get(prefix[0])
                        if (child != null && child.size > 0 && hasTransitiveStructProvenanceAt(graph, child, prefix.slice(1), seen, activeNodeCounts)) {
                            found = true
                        }
                    }
                    break
                case 'write':
                    if (prefix.length === 0) {
                        found = true
                    } else if (pathsEqual(node.path, prefix)) {
                        found = hasTransitiveStructProvenanceAt(graph, node.rhs, [], seen, activeNodeCounts)
                    } else if (isPathPrefix(node.path, prefix)) {
                        found = hasTransitiveStructProvenanceAt(graph, node.rhs, prefix.slice(node.path.length), seen, activeNodeCounts)
                    } else if (isPathPrefix(prefix, node.path)) {
                        found = true
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.prev, prefix, seen, activeNodeCounts)
                    }
                    break
                case 'kill':
                    if (prefix.length === 0) {
                        found = true
                    } else if (isPathPrefix(node.path, prefix)) {
                        found = false
                    } else if (isPathPrefix(prefix, node.path)) {
                        found = true
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.prev, prefix, seen, activeNodeCounts)
                    }
                    break
                case 'merge':
                    if (prefix.length === 0) {
                        found = true
                    } else {
                        found =
                            hasTransitiveStructProvenanceAt(graph, node.dst, prefix, seen, activeNodeCounts) ||
                            hasTransitiveStructProvenanceAt(graph, node.src, prefix, seen, activeNodeCounts)
                    }
                    break
                case 'dynamic_write':
                case 'dynamic_kill':
                    if (prefix.length === 0 || pathScopeOverlaps(node.pathScope, prefix)) {
                        found = true
                    } else {
                        found = hasTransitiveStructProvenanceAt(graph, node.prev, prefix, seen, activeNodeCounts)
                    }
                    break
                case 'dynamic_project':
                    found = true
                    break
                case 'copy':
                    found = hasTransitiveStructProvenanceAt(graph, node.from, prefix, seen, activeNodeCounts)
                    break
                case 'project':
                    found = hasTransitiveStructProvenanceAt(graph, node.base, [...node.prefix, ...prefix], seen, activeNodeCounts)
                    break
                case 'call_return':
                    found = hasTransitiveStructProvenanceAt(graph, node.body, prefix, seen, activeNodeCounts)
                    break
                case 'branch_join':
                    found = node.branches.some(br => hasTransitiveStructProvenanceAt(graph, br, prefix, seen, activeNodeCounts))
                    break
                case 'persistent':
                    found = node.mode === 'mutated' || hasTransitiveStructProvenanceAt(graph, node.init, prefix, seen, activeNodeCounts)
                    break
                case 'param': {
                    const incoming = graph.paramIncomingArgs.get(id)
                    if (incoming != null && incoming.size > 0) {
                        found = hasTransitiveStructProvenanceAt(graph, incoming, prefix, seen, activeNodeCounts)
                    }
                    break
                }
                case 'unknown':
                    if (node.originClass === 'aggregate_element' || node.originClass === 'dependent_external_api') {
                        found = hasTransitiveStructProvenanceAt(graph, node.inputVersions, prefix, seen, activeNodeCounts)
                    }
                    break
            }
        } finally {
            popActiveNode(activeNodeCounts, id, curStack)
        }
        if (found) {
            return true
        }
    }
    return false
}

function hasStructSpecificNodeTaint (graph: VersionGraph, vs: VersionSet, scopeKey?: string): boolean {
    for (const id of vs) {
        for (const t of graph.nodeTaints.get(id) ?? []) {
            if (t.onlyForScopeKey != null && scopeKey != null && t.onlyForScopeKey !== scopeKey) {
                continue
            }
            if (STRUCT_INTROSPECTION_TAINT_KINDS.has(t.kind) || t.kind === 'recursive_cycle') {
                return true
            }
        }
    }
    return false
}

interface ProducedFieldAcc {
    presence: 'always' | 'conditional'
    readonly sites: KeyedFieldOccurrence[]
    readonly children: Map<string, ProducedFieldAcc>
    truncatedByDepth: boolean
    analysisLimited: boolean
    readonly unresolved: FieldCandidates
}

interface ProducedTreeAcc {
    readonly fields: Map<string, ProducedFieldAcc>
    truncatedByDepth: boolean
    analysisLimited: boolean
    readonly unresolved: FieldCandidates
    readonly origins: Set<string>
}

/**
 * An owned working tree: callers may mutate its root map, origins and unresolved findings.
 * Existing fields remain shared until copied along the path being changed.
 */
interface ProducedTreeResult {
    readonly tree: ProducedTreeAcc
    readonly hitCycle: boolean
}

interface MaterializationBudget {
    remaining: number
    exhausted: boolean
}

function chargeMaterialization (budget: MaterializationBudget, count = 1): boolean {
    if (budget.exhausted || budget.remaining < count) {
        budget.remaining = 0
        budget.exhausted = true
        return false
    }
    budget.remaining -= count
    return true
}

interface ConsumedFieldAcc {
    consumed: StructFieldConsumption
    hasExistenceCheck: boolean
    truncatedByDepth: boolean
    readonly readers: FieldOccurrences
    readonly existenceChecks: FieldOccurrences
    readonly children: Map<string, ConsumedFieldAcc>
    hasUnresolved: boolean
}

interface RecursiveVisit {
    readonly read: Range
    readonly names: Range
}

/** Follow forwarding parameters only through arguments that carry the
 * selected value. A visitor may also process unrelated fixture data. */
function visitorInputs (graph: VersionGraph, nodes: VersionSet, reachable: ReadonlySet<VersionId>): VersionSet {
    const pending = [...nodes]
    const seen = new Set<VersionId>()
    const inputs = new Set<VersionId>()
    while (pending.length > 0) {
        const id = pending.pop() as VersionId
        if (seen.has(id)) continue
        seen.add(id)
        if (graph.nodes.get(id)?.kind !== 'param') {
            inputs.add(id)
            continue
        }
        const args = [...graph.paramIncomingArgs.get(id) ?? []].filter(arg => reachable.has(arg))
        if (args.length === 0) return new Set()
        pending.push(...args)
    }
    return inputs
}

/** Match the independently reconstructed producer tree against the
 * concrete occurrences emitted at both sites of this particular loop.
 * A missing visit, a cut-off or an open input keeps the original finding. */
function coversRecursiveVisit (
    visit: RecursiveVisit,
    produced: ReadonlyMap<string, ProducedFieldAcc>,
    consumed: ReadonlyMap<string, ConsumedFieldAcc>,
    graph: VersionGraph,
    receivers: VersionSet,
    prefix: readonly string[] = []
): boolean {
    for (const [name, field] of produced) {
        const observed = consumed.get(name)
        // The function output can aggregate more callers than reach this
        // visitor. Require a definite absence at its own receiver.
        const path = [...prefix, name]
        if (field.presence === 'conditional' && receivers.size > 0 &&
            graph.getPathPresence(receivers, path) === 'never') continue
        if (observed == null || (field.sites.length === 0 && field.children.size === 0) || field.unresolved.size > 0 || field.analysisLimited ||
            field.truncatedByDepth || observed.truncatedByDepth || observed.hasUnresolved ||
            ![...observed.readers.values()].some(s => s.range === visit.read) ||
            ![...observed.existenceChecks.values()].some(s => s.range === visit.names) ||
            !coversRecursiveVisit(visit, field.children, observed.children, graph, receivers, path)) return false
    }
    return true
}

function shallowCopyProducedFieldAcc (src: ProducedFieldAcc, budget: MaterializationBudget): ProducedFieldAcc {
    chargeMaterialization(budget, 1)
    return {
        presence: src.presence,
        sites: [...src.sites],
        children: new Map(src.children),
        truncatedByDepth: src.truncatedByDepth,
        analysisLimited: src.analysisLimited,
        unresolved: src.unresolved.clone()
    }
}

function shallowCloneProducedTreeAcc (src: ProducedTreeAcc): ProducedTreeAcc {
    return {
        fields: new Map(src.fields),
        truncatedByDepth: src.truncatedByDepth,
        analysisLimited: src.analysisLimited,
        unresolved: src.unresolved.clone(),
        origins: new Set(src.origins)
    }
}

function downgradeProducedFieldMap (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    analysisLimited: boolean,
    unresolvedToAdd: FieldCandidates | readonly FieldPathUnresolvedCandidate[],
    budget: MaterializationBudget
): Map<string, ProducedFieldAcc> {
    const out = new Map<string, ProducedFieldAcc>()
    for (const [k, f] of fields.entries()) {
        if (!chargeMaterialization(budget, 1)) {
            break
        }
        const unresolved = f.unresolved.clone()
        unresolved.addAll(unresolvedToAdd)
        const children = f.children.size > 0
            ? downgradeProducedFieldMap(f.children, analysisLimited, unresolvedToAdd, budget)
            : new Map<string, ProducedFieldAcc>()
        out.set(k, {
            presence: 'conditional',
            sites: [...f.sites],
            children,
            truncatedByDepth: f.truncatedByDepth,
            analysisLimited: f.analysisLimited || analysisLimited,
            unresolved
        })
    }
    return out
}

function anyFieldTruncatedByDepth (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    seen: Set<ReadonlyMap<string, ProducedFieldAcc>> = new Set()
): boolean {
    if (seen.has(fields)) {
        return false
    }
    seen.add(fields)
    for (const f of fields.values()) {
        if (f.truncatedByDepth || (f.children.size > 0 && anyFieldTruncatedByDepth(f.children, seen))) {
            return true
        }
    }
    return false
}

function collectSurvivingProducedDiagnostics (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    outUnresolved: FieldCandidates,
    seen: Set<ReadonlyMap<string, ProducedFieldAcc>> = new Set()
): boolean {
    if (seen.has(fields)) {
        return false
    }
    seen.add(fields)
    let limited = false
    for (const f of fields.values()) {
        if (f.analysisLimited) limited = true
        outUnresolved.addAll(f.unresolved)
        if (f.children.size > 0 && collectSurvivingProducedDiagnostics(f.children, outUnresolved, seen)) {
            limited = true
        }
    }
    return limited
}

function makeEmptyProducedTree (): ProducedTreeAcc {
    return {
        fields: new Map(),
        truncatedByDepth: false,
        analysisLimited: false,
        unresolved: new FieldCandidates(),
        origins: new Set()
    }
}

function joinProducedFieldMaps (
    maps: ReadonlyArray<ReadonlyMap<string, ProducedFieldAcc>>,
    hasAbsentBranch: boolean,
    budget: MaterializationBudget
): Map<string, ProducedFieldAcc> {
    if (maps.length === 0) {
        return new Map()
    }
    if (!hasAbsentBranch && maps.every(m => m === maps[0])) {
        return new Map(maps[0])
    }
    const allKeys = new Set<string>()
    for (const m of maps) {
        for (const k of m.keys()) {
            allKeys.add(k)
        }
    }
    const out = new Map<string, ProducedFieldAcc>()
    for (const k of allKeys) {
        if (!chargeMaterialization(budget, 1)) {
            break
        }

        // Reuse unchanged leaves. Nested joins must still account for children in the materialization budget.
        const shared = maps[0].get(k)
        if (!hasAbsentBranch && shared?.presence === 'always' && shared.children.size === 0 && maps.every(m => m.get(k) === shared)) {
            out.set(k, shared)
            continue
        }

        const presentCount = maps.reduce((acc, m) => acc + (m.has(k) ? 1 : 0), 0)
        const alwaysPresent =
            !hasAbsentBranch &&
            maps.length > 0 &&
            presentCount === maps.length &&
            maps.every(m => m.get(k)?.presence === 'always')
        const sites = new FieldOccurrences('shape')
        let analysisLimited = false
        const unresolved = new FieldCandidates()
        let truncatedByDepth = false
        const childMaps: Array<ReadonlyMap<string, ProducedFieldAcc>> = []
        let childHasAbsent = hasAbsentBranch

        for (const m of maps) {
            const f = m.get(k)
            if (f == null) {
                childHasAbsent = true
                continue
            }
            sites.addKeyed(f.sites)
            if (f.analysisLimited) analysisLimited = true
            unresolved.addAll(f.unresolved)
            if (f.truncatedByDepth) {
                truncatedByDepth = true
            }
            if (f.presence === 'conditional') {
                childHasAbsent = true
            }
            childMaps.push(f.children)
        }

        const joinedChildren = joinProducedFieldMaps(childMaps, childHasAbsent, budget)
        out.set(k, {
            presence: alwaysPresent ? 'always' : 'conditional',
            sites: [...sites.keyed()],
            children: joinedChildren,
            truncatedByDepth,
            analysisLimited,
            unresolved
        })
    }
    return out
}

function joinProducedTrees (
    trees: readonly ProducedTreeAcc[],
    hasAbsentBranch: boolean,
    budget: MaterializationBudget
): ProducedTreeAcc {
    if (trees.length === 0) {
        return makeEmptyProducedTree()
    }
    if (trees.length === 1 && !hasAbsentBranch) {
        return trees[0]
    }
    let analysisLimited = false
    const unresolved = new FieldCandidates()
    const origins = new Set<string>()
    let truncatedByDepth = false
    for (const t of trees) {
        if (t.truncatedByDepth) {
            truncatedByDepth = true
        }
        if (t.analysisLimited) analysisLimited = true
        unresolved.addAll(t.unresolved)
        for (const o of t.origins) {
            origins.add(o)
        }
    }
    const fields = joinProducedFieldMaps(trees.map(t => t.fields), hasAbsentBranch, budget)
    return { fields, truncatedByDepth, analysisLimited: analysisLimited || budget.exhausted, unresolved, origins }
}

function compareShapeSites (a: FieldOccurrence, b: FieldOccurrence): number {
    if (a.conditional !== b.conditional) return a.conditional ? 1 : -1
    const byUri = a.uri.localeCompare(b.uri)
    if (byUri !== 0) return byUri
    const byLine = a.range.start.line - b.range.start.line
    if (byLine !== 0) return byLine
    const byCharacter = a.range.start.character - b.range.start.character
    if (byCharacter !== 0) return byCharacter
    return a.syntaxKind.localeCompare(b.syntaxKind)
}

const NO_SHAPE_SITES: readonly FieldOccurrence[] = []

/** Each occurrence contributes either a site or one count for its source. */
function partitionShapeSites (
    siteMode: StructShapeSiteMode,
    producers: readonly FieldOccurrence[],
    readers: Iterable<FieldOccurrence>,
    existenceChecks: Iterable<FieldOccurrence>
): Pick<AnalyzedShapeNode, 'producers' | 'readers' | 'existenceChecks' | 'omittedBySource'> {
    const omitted = new Map<string, ShapeCounts>()
    const groups = { producers, readers, existenceChecks }
    const sample = (role: keyof typeof groups, limit: number): readonly FieldOccurrence[] => {
        const selected: FieldOccurrence[] = []
        const countOmitted = (site: FieldOccurrence): void => {
            const { uri } = site
            let row = omitted.get(uri)
            if (row == null) {
                row = { uri, producers: 0, readers: 0, existenceChecks: 0 }
                omitted.set(uri, row)
            }
            row[role]++
        }
        for (const site of groups[role]) {
            if (siteMode === 'counts') {
                countOmitted(site)
                continue
            }
            let low = 0
            let high = selected.length
            while (low < high) {
                const mid = (low + high) >>> 1
                if (compareShapeSites(site, selected[mid]) < 0) {
                    high = mid
                } else {
                    low = mid + 1
                }
            }
            if (low >= limit) {
                countOmitted(site)
                continue
            }
            const displaced = selected.length === limit ? selected.pop() : undefined
            selected.splice(low, 0, site)
            if (displaced != null) {
                countOmitted(displaced)
            }
        }
        return siteMode === 'sampled' ? selected : NO_SHAPE_SITES
    }
    const sites = {
        producers: sample('producers', 3),
        readers: sample('readers', 3),
        existenceChecks: sample('existenceChecks', 2)
    }
    if (omitted.size === 0) return sites
    const omittedBySource = Array.from(omitted.values()).sort((a, b) => a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0)
    return { ...sites, omittedBySource }
}

export async function describeStructShape (
    options: DescribeStructShapeOptions
): Promise<StructShapeAnalysis | UnsupportedFieldAnalysis> {
    const {
        position,
        workspaceDiscoveryIncomplete,
        missingReleaseEnv,
        deps,
        maxDepth,
        siteMode
    } = options

    const built = await buildWorkspaceFieldGraph(options, { kind: 'shape', position })
    const { failedFiles, skippedFiles } = built
    if (!built.ok) {
        return makeUnsupportedResult(built.reason, failedFiles, skippedFiles)
    }

    const {
        targetIR,
        graph,
        recordedAccesses,
        matchingCursors,
        unlinkedAccesses,
        workspaceCandidates,
        unspecializedLocalHelperScopes
    } = built.data

    // Fail closed if cursor is directly on a syntax issue in the target file
    const syntaxIssue = findSyntaxIssueResult(built, position)
    if (syntaxIssue != null) {
        return syntaxIssue
    }

    // Reject cursors inside arguments blocks or persistent/global declaration statements,
    // EXCEPT explicitly extracted name-value struct declarations (`opts.FieldName`).
    const isNameValueDeclCursor = targetIR.scopes.some(sc =>
        sc.nameValueParams.some(nv =>
            nv.fields.some(f => isPositionWithinRange(position, f.rootRange) || isPositionWithinRange(position, f.fieldRange))
        )
    )
    if (!isNameValueDeclCursor) {
        for (const sc of targetIR.scopes) {
            for (const declRange of sc.nonStructDeclRanges) {
                if (isPositionWithinRange(position, declRange)) {
                    return makeUnsupportedResult(
                        'Cursor is inside an arguments block or persistent/global declaration rather than an executable struct variable or parameter.',
                        failedFiles,
                        skippedFiles
                    )
                }
            }
        }
    }

    // Locate innermost struct cursor target
    const cursorPriority = (kind: RecordedStructCursorSite['cursorKind']): number => {
        switch (kind) {
            case 'param': return 0
            case 'output': return 1
            case 'dotted_segment': return 2
            case 'var_write': return 3
            case 'var_read': return 4
            case 'dotted_root': return 5
            case 'unsupported': return 6
        }
    }
    if (matchingCursors.length === 0) {
        return makeUnsupportedResult(
            'No struct variable, function parameter, output parameter, or dotted struct prefix found at cursor position.',
            failedFiles,
            skippedFiles
        )
    }
    matchingCursors.sort((a, b) => {
        const spanCmp = rangeSpanSize(a.range) - rangeSpanSize(b.range)
        if (spanCmp !== 0) {
            return spanCmp
        }
        return cursorPriority(a.cursorKind) - cursorPriority(b.cursorKind)
    })
    const bestCursor = matchingCursors[0]
    const mergedStructVersions = new Set<VersionId>()
    const enumerationValues = new Set<VersionId>()
    for (const c of matchingCursors) {
        if (
            c.cursorKind === bestCursor.cursorKind &&
            c.rootVarName === bestCursor.rootVarName &&
            pathsEqual(c.prefixPath, bestCursor.prefixPath) &&
            sameCursorRange(c, bestCursor)
        ) {
            for (const v of c.guardedValues ?? c.versions) {
                mergedStructVersions.add(v)
            }
            for (const v of c.guardedValues ?? c.versions) enumerationValues.add(v)
        }
    }
    const selected: RecordedStructCursorSite = { ...bestCursor, versions: mergedStructVersions }

    const unsupportedTarget = await validateSelectedFieldCursor(selected, built, deps, {
        defaultUnsupportedReason: 'Selected target is not supported for struct shape analysis.',
        nonStructMessage: className =>
            `Target is an object of class "${className}", not a struct; use get_symbols_overview or find_declaration instead.`
    })
    if (unsupportedTarget != null) {
        return unsupportedTarget
    }

    // Read-only prefix projection: never call `graph.projectVersions(...)` here so shared
    // snapshot-cached `VersionGraph` instances stay 100% immutable across queries!
    const canProjectPrefix = selected.prefixPath.length === 0 || graph.canProjectAsNonScalar(selected.versions, selected.prefixPath)
    const projBase: VersionSet = canProjectPrefix ? selected.versions : new Set<VersionId>()
    const projPrefix: readonly string[] = canProjectPrefix ? selected.prefixPath : []

    // ========================================================================
    // Step 1: Monotone Worklist Forward Consumed Tree (Correlated Two-Mask Lattice)
    // ========================================================================
    // Keep a cell boundary distinct from a named field during forward
    // traversal. A brace read consumes exactly one boundary.
    const cellElement = '{}'
    interface ConsumedReachState {
        readonly nodeId: VersionId
        readonly currentPath: readonly string[]
        readonly consumerRelPrefix: readonly string[]
        readonly canCrossSymbolicOutput: boolean
        anyMask: KilledMask
        uncondMask: KilledMask | null
    }

    const convergedStates = new Map<string, ConsumedReachState>()
    const queue: string[] = []
    const queuedSet = new Set<string>()
    const consumedVisitedNodes = new Set<VersionId>()
    const candidates = new FieldCandidates()
    const consumedTree = new Map<string, ConsumedFieldAcc>()
    const consumedSubtreeTaints = new Map<string, FieldCandidates>()
    const escapedPaths = new Set<string>()
    interface PendingVisit {
        findings: FieldCandidates
        nodes: Set<VersionId>
        prefix: readonly string[]
    }
    const pendingVisits = new Map<RecursiveVisit, Map<string, PendingVisit>>()
    let consumedTruncatedByDepth = false
    let sawStructTaintInForward = false
    let consumedVisitCount = 0

    const addConsumedUnresolved = (cand: FieldPathUnresolvedCandidate, relScopePath?: readonly string[]): void => {
        if (relScopePath == null || relScopePath.length === 0) return candidates.add(cand)
        const key = pathToKey(relScopePath)
        const findings = consumedSubtreeTaints.get(key) ?? new FieldCandidates()
        findings.add(cand)
        consumedSubtreeTaints.set(key, findings)
    }

    const deferVisit = (st: ConsumedReachState, candidate: FieldPathUnresolvedCandidate): boolean => {
        if (selected.prefixPath.length !== 0 || st.anyMask.length !== 0) return false
        const visit = graph.recursiveVisits.get(candidate.range)
        if (visit == null) return false
        // A visitor can receive just one member of the selected result.
        // Require independent evidence for each unmasked subtree.
        const prefix = st.consumerRelPrefix
        const branches = pendingVisits.get(visit) ?? new Map<string, PendingVisit>()
        const key = pathToKey(prefix)
        const entry = branches.get(key) ?? { findings: new FieldCandidates(), nodes: new Set<VersionId>(), prefix }
        entry.nodes.add(st.nodeId)
        entry.findings.add(candidate)
        branches.set(key, entry)
        pendingVisits.set(visit, branches)
        return true
    }

    const enqueueConsumedState = (
        nodeId: VersionId,
        currentPath: readonly string[],
        consumerRelPrefix: readonly string[],
        canCrossSymbolicOutput: boolean,
        incomingAnyMask: KilledMask,
        incomingUncondMask: KilledMask | null
    ): void => {
        if (currentPath.length > MAX_TRAVERSAL_PREFIX_DEPTH || consumerRelPrefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            addConsumedUnresolved({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'reader',
                kind: 'recursive_cycle',
                reason: 'Recursive or growing-prefix struct cycle encountered during forward consumption walk.'
            }, consumerRelPrefix.slice(0, maxDepth))
            return
        }
        const canonAny = canonicalizeKilledMask(incomingAnyMask)
        const canonUncond = incomingUncondMask != null ? canonicalizeKilledMask(incomingUncondMask) : null
        const stateKey = `${nodeId}|${pathToKey(currentPath)}|${pathToKey(consumerRelPrefix)}|${canCrossSymbolicOutput ? '1' : '0'}`
        const existing = convergedStates.get(stateKey)
        if (existing == null) {
            convergedStates.set(stateKey, {
                nodeId,
                currentPath,
                consumerRelPrefix,
                canCrossSymbolicOutput,
                anyMask: canonAny,
                uncondMask: canonUncond
            })
            queue.push(stateKey)
            queuedSet.add(stateKey)
            return
        }
        const mergedAny = intersectKilledMasks(existing.anyMask, canonAny)
        let mergedUncond: KilledMask | null
        if (existing.uncondMask == null && canonUncond == null) {
            mergedUncond = null
        } else if (existing.uncondMask == null) {
            mergedUncond = canonUncond
        } else if (canonUncond == null) {
            mergedUncond = existing.uncondMask
        } else {
            mergedUncond = intersectKilledMasks(existing.uncondMask, canonUncond)
        }
        if (!killedMasksEqual(existing.anyMask, mergedAny) || !nullableKilledMasksEqual(existing.uncondMask, mergedUncond)) {
            existing.anyMask = mergedAny
            existing.uncondMask = mergedUncond
            if (!queuedSet.has(stateKey)) {
                queue.push(stateKey)
                queuedSet.add(stateKey)
            }
        }
    }

    const unmodeledLoopAccessesByHeader = new Map<VersionId, UnlinkedAccessRecord[]>()
    const unmodeledLoopOpaqueNodes = new Set<VersionId>()
    for (const ul of unlinkedAccesses) {
        if (ul.unmodeledLoopHeaders == null || ul.unmodeledLoopHeaders.size === 0) {
            continue
        }
        for (const bv of ul.unmodeledLoopHeaders) {
            let list = unmodeledLoopAccessesByHeader.get(bv)
            if (list == null) {
                list = []
                unmodeledLoopAccessesByHeader.set(bv, list)
            }
            list.push(ul)
        }
    }
    if (unmodeledLoopAccessesByHeader.size > 0) {
        // Only opaque_expr nodes feeding an actual unmodeled loop read/check are traversed.
        const seenBack = new Set<VersionId>()
        const backStack = Array.from(unmodeledLoopAccessesByHeader.keys())
        for (let id = backStack.pop(); id != null; id = backStack.pop()) {
            if (seenBack.has(id)) {
                continue
            }
            seenBack.add(id)
            const node = graph.nodes.get(id)
            if (node == null) {
                continue
            }
            if (node.kind === 'unknown' && node.originClass === 'opaque_expr') {
                unmodeledLoopOpaqueNodes.add(id)
                for (const inp of node.inputVersions) {
                    backStack.push(inp)
                }
            } else if (node.kind === 'copy') {
                for (const parentId of node.from) {
                    backStack.push(parentId)
                }
            } else if (node.kind === 'branch_join') {
                for (const br of node.branches) {
                    for (const parentId of br) {
                        backStack.push(parentId)
                    }
                }
            } else if (node.kind === 'project') {
                for (const parentId of node.base) {
                    backStack.push(parentId)
                }
            } else if (node.kind === 'write') {
                for (const parentId of node.prev) {
                    backStack.push(parentId)
                }
            } else if (node.kind === 'call_return') {
                for (const bodyId of node.body) {
                    backStack.push(bodyId)
                }
            } else if (node.kind === 'persistent') {
                for (const initId of node.init) {
                    backStack.push(initId)
                }
            } else if (node.kind === 'param') {
                const incoming = graph.paramIncomingArgs.get(id)
                if (incoming != null) {
                    for (const argId of incoming) {
                        backStack.push(argId)
                    }
                }
            }
        }
    }

    for (const v of selected.versions) {
        enqueueConsumedState(v, selected.prefixPath, [], true, [], [])
    }

    let qHead = 0
    while (qHead < queue.length) {
        const stateKey = queue[qHead]
        qHead += 1
        queuedSet.delete(stateKey)
        consumedVisitCount += 1
        if (consumedVisitCount > MAX_SHAPE_VISITS) {
            break
        }

        const st = convergedStates.get(stateKey)
        if (st == null) {
            continue
        }
        consumedVisitedNodes.add(st.nodeId)

        const unmodeledAccessesHere = unmodeledLoopAccessesByHeader.get(st.nodeId)
        if (unmodeledAccessesHere != null) {
            for (const ul of unmodeledAccessesHere) {
                const candKind = ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'non_scalar_indexing')
                const headerPath = ul.unmodeledLoopPrefix != null && ul.unmodeledLoopPrefix.length > 0
                    ? [...ul.unmodeledLoopPrefix, ...ul.path]
                    : ul.path
                if (headerPath.length === 0) {
                    escapedPaths.add(pathToKey(st.consumerRelPrefix))
                    addConsumedUnresolved({
                        uri: ul.uri,
                        range: ul.range,
                        expression: ul.expression,
                        category: ul.role,
                        kind: candKind,
                        reason: ul.reason
                    }, st.consumerRelPrefix)
                } else if (isPathPrefix(st.currentPath, headerPath)) {
                    const rel = headerPath.slice(st.currentPath.length)
                    if (rel.length === 0) {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                    }
                    if (rel.length === 0 || !maskCoversPath(st.anyMask, rel)) {
                        addConsumedUnresolved({
                            uri: ul.uri,
                            range: ul.range,
                            expression: ul.expression,
                            category: ul.role,
                            kind: candKind,
                            reason: ul.reason
                        }, [...st.consumerRelPrefix, ...rel])
                    }
                } else if (isPathPrefix(headerPath, st.currentPath)) {
                    addConsumedUnresolved({
                        uri: ul.uri,
                        range: ul.range,
                        expression: ul.expression,
                        category: ul.role,
                        kind: candKind,
                        reason: ul.reason
                    }, st.consumerRelPrefix)
                }
            }
        }

        // Check taints attached to st.nodeId
        for (const t of graph.nodeTaints.get(st.nodeId) ?? []) {
            if (t.elementTransfer === true && (st.currentPath.length > 0 || t.role === 'all')) continue
            if (!taintAppliesToPath(t, selected.scopeKey, st.currentPath)) {
                continue
            }
            if (t.role !== 'reader' && t.role !== 'existence_check' && t.role !== 'all') {
                continue
            }
            if (STRUCT_INTROSPECTION_TAINT_KINDS.has(t.kind)) {
                sawStructTaintInForward = true
            }
            if (ESCAPE_TAINT_KINDS.has(t.kind)) {
                escapedPaths.add(pathToKey(st.consumerRelPrefix))
            }
            let relScope: readonly string[] | undefined = st.consumerRelPrefix.length > 0 ? st.consumerRelPrefix : undefined
            if (t.pathScope.kind !== 'all' && isPathPrefix(st.currentPath, t.pathScope.path)) {
                const sub = t.pathScope.path.slice(st.currentPath.length)
                if (maskCoversPath(st.anyMask, sub)) {
                    continue
                }
                relScope = [...st.consumerRelPrefix, ...sub]
            }
            const candidate: FieldPathUnresolvedCandidate = {
                uri: t.uri,
                range: t.range,
                expression: t.expression,
                category: t.role === 'all' ? 'reader' : t.role,
                kind: t.kind,
                reason: t.reason
            }
            if (!deferVisit(st, candidate)) addConsumedUnresolved(candidate, relScope)
        }

        // Bridge symbolic helper outputs to their call-site-instantiated returns without breaking call-site isolation
        if (st.canCrossSymbolicOutput) {
            const symInsts = graph.symbolicOutputInstances.get(st.nodeId)
            if (symInsts != null) {
                for (const [instId, instCond] of symInsts.entries()) {
                    const nextUncond = (symInsts.size === 1 && !instCond) ? st.uncondMask : null
                    enqueueConsumedState(instId, st.currentPath, st.consumerRelPrefix, true, st.anyMask, nextUncond)
                }
            }
        }

        const children = graph.consumers(st.nodeId)
        if (children == null) {
            continue
        }
        for (const childId of children) {
            const child = graph.nodes.get(childId)
            if (child == null) {
                continue
            }
            if (child.kind === 'copy' && child.cellInput === true &&
                (st.currentPath.length > 0 ? st.currentPath[0] !== cellElement : graph.isNonCellValue(new Set([st.nodeId])))) continue
            switch (child.kind) {
                case 'copy':
                case 'call_return':
                case 'branch_join':
                    enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                    break
                case 'param':
                    if (
                        graph.paramIncomingArgs.get(childId)?.has(st.nodeId) === true &&
                        !graph.isParamEdgeSpecializedOnly(childId, st.nodeId)
                    ) {
                        const edgeCond = graph.isParamEdgeConditional(childId, st.nodeId)
                        enqueueConsumedState(
                            childId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            false,
                            st.anyMask,
                            edgeCond ? null : st.uncondMask
                        )
                    }
                    break
                case 'persistent':
                    if (child.mode === 'init_once') {
                        enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                    } else {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                        addConsumedUnresolved({
                            uri: targetIR.uri,
                            range: selected.range,
                            expression: child.label,
                            category: 'reader',
                            kind: 'mutated_persistent_storage',
                            reason: `Persistent variable "${child.varName}" is mutated across invocations.`
                        }, st.consumerRelPrefix)
                    }
                    break
                case 'struct_literal':
                    for (const [fieldName, fv] of child.fields.entries()) {
                        if (fv.has(st.nodeId)) {
                            enqueueConsumedState(
                                childId,
                                [fieldName, ...st.currentPath],
                                st.consumerRelPrefix,
                                st.canCrossSymbolicOutput,
                                st.anyMask,
                                st.uncondMask
                            )
                        }
                    }
                    break
                case 'project': {
                    if (isPathPrefix(child.prefix, st.currentPath)) {
                        enqueueConsumedState(
                            childId,
                            st.currentPath.slice(child.prefix.length),
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask
                        )
                    } else if (isPathPrefix(st.currentPath, child.prefix)) {
                        const extra = child.prefix.slice(st.currentPath.length)
                        if (maskCoversPath(st.anyMask, extra)) {
                            break
                        }
                        // The member read itself is recorded on the receiver. Numeric
                        // operations on a proven leaf cannot read any descendants.
                        if (graph.isPrimitiveField(projBase, [...projPrefix, ...st.consumerRelPrefix, ...extra])) break
                        const rebasedAny = rebaseKilledMask(st.anyMask, extra)
                        const rebasedUncond = (st.uncondMask == null || maskCoversPath(st.uncondMask, extra))
                            ? null
                            : rebaseKilledMask(st.uncondMask, extra)
                        enqueueConsumedState(
                            childId,
                            [],
                            [...st.consumerRelPrefix, ...extra],
                            st.canCrossSymbolicOutput,
                            rebasedAny,
                            rebasedUncond
                        )
                    }
                    break
                }
                case 'write': {
                    if (child.rhs.has(st.nodeId) && !child.prev.has(st.nodeId)) {
                        enqueueConsumedState(
                            childId,
                            [...child.path, ...st.currentPath],
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask
                        )
                    }
                    if (child.prev.has(st.nodeId)) {
                        if (isPathPrefix(child.path, st.currentPath)) {
                            break
                        }
                        if (isPathPrefix(st.currentPath, child.path)) {
                            const killedRel = child.path.slice(st.currentPath.length)
                            enqueueConsumedState(
                                childId,
                                st.currentPath,
                                st.consumerRelPrefix,
                                st.canCrossSymbolicOutput,
                                [...st.anyMask, killedRel],
                                st.uncondMask != null ? [...st.uncondMask, killedRel] : null
                            )
                        } else {
                            enqueueConsumedState(
                                childId,
                                st.currentPath,
                                st.consumerRelPrefix,
                                st.canCrossSymbolicOutput,
                                st.anyMask,
                                st.uncondMask
                            )
                        }
                    }
                    break
                }
                case 'kill': {
                    if (isPathPrefix(child.path, st.currentPath)) {
                        break
                    }
                    if (isPathPrefix(st.currentPath, child.path)) {
                        const killedRel = child.path.slice(st.currentPath.length)
                        enqueueConsumedState(
                            childId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            [...st.anyMask, killedRel],
                            st.uncondMask != null ? [...st.uncondMask, killedRel] : null
                        )
                    } else {
                        enqueueConsumedState(
                            childId,
                            st.currentPath,
                            st.consumerRelPrefix,
                            st.canCrossSymbolicOutput,
                            st.anyMask,
                            st.uncondMask
                        )
                    }
                    break
                }
                case 'merge': {
                    const stepMerge = (fromDst: boolean): void => {
                        const selfSet = fromDst ? child.dst : child.src
                        const otherSet = fromDst ? child.src : child.dst
                        const otherShadows = (fromDst && child.mode === 'overwrite') || (!fromDst && child.mode === 'fill_missing')
                        if (st.currentPath.length > 0) {
                            const topKey = st.currentPath[0]
                            const selfP = graph.getTopLevelKeyPresence(selfSet, topKey)
                            const otherP = graph.getTopLevelKeyPresence(otherSet, topKey)
                            if (!fromDst && selfP === 'never') {
                                return
                            }
                            if (fromDst && child.mode === 'fill_missing' && selfP === 'never' && otherP !== 'never') {
                                return
                            }
                            let nextUncond = st.uncondMask
                            if (otherShadows) {
                                if (otherP === 'always') {
                                    return
                                }
                                if (otherP === 'conditional') {
                                    nextUncond = null
                                } else if (otherP === 'unknown') {
                                    nextUncond = null
                                    sawStructTaintInForward = true
                                    addConsumedUnresolved({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        category: 'reader',
                                        kind: 'fieldnames_introspection',
                                        reason: `Presence of top-level key "${topKey}" in ${child.expression} is statically unknown.`
                                    }, st.consumerRelPrefix)
                                }
                            } else if (!fromDst && selfP === 'conditional' && otherP !== 'never') {
                                nextUncond = null
                            } else if (fromDst && selfP === 'conditional' && otherP === 'always') {
                                nextUncond = null
                            }
                            enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, nextUncond)
                            return
                        }

                        // Whole-struct propagation at currentPath === []: enforce shallow per-key ownership & conditional shadowing
                        if (!fromDst) {
                            const selfKeys = graph.collectKnownTopLevelKeys(child.src)
                            if (selfKeys.isComplete) {
                                for (const k of selfKeys.keys) {
                                    if (!isValidMatlabFieldName(k) || maskCoversPath(st.anyMask, [k])) {
                                        continue
                                    }
                                    const rebasedAny = rebaseKilledMask(st.anyMask, [k])
                                    let nextUncond: KilledMask | null = (st.uncondMask == null || maskCoversPath(st.uncondMask, [k]))
                                        ? null
                                        : rebaseKilledMask(st.uncondMask, [k])
                                    const otherP = graph.getTopLevelKeyPresence(child.dst, k)
                                    const selfP = graph.getTopLevelKeyPresence(child.src, k)
                                    if (child.mode === 'fill_missing') {
                                        if (otherP === 'always') {
                                            continue
                                        }
                                        if (otherP === 'conditional') {
                                            nextUncond = null
                                        } else if (otherP === 'unknown') {
                                            nextUncond = null
                                            sawStructTaintInForward = true
                                            addConsumedUnresolved({
                                                uri: child.uri,
                                                range: child.range,
                                                expression: child.expression,
                                                category: 'reader',
                                                kind: 'fieldnames_introspection',
                                                reason: `Presence of top-level key "${k}" in ${child.expression} is statically unknown.`
                                            }, [...st.consumerRelPrefix, k])
                                        }
                                    } else {
                                        if ((selfP === 'conditional' && otherP !== 'never') || selfP === 'unknown') {
                                            nextUncond = null
                                        }
                                    }
                                    enqueueConsumedState(
                                        childId,
                                        [k],
                                        [...st.consumerRelPrefix, k],
                                        st.canCrossSymbolicOutput,
                                        rebasedAny,
                                        nextUncond
                                    )
                                }
                                return
                            }
                            // Unknown/incomplete src keys: propagate at root while masking keys owned or shadowed by dst
                            const otherKeys = graph.collectKnownTopLevelKeys(child.dst)
                            const addedAny: Array<readonly string[]> = [...st.anyMask]
                            let addedUncond: Array<readonly string[]> | null = st.uncondMask != null ? [...st.uncondMask] : null
                            for (const ok of otherKeys.keys) {
                                const otherP = graph.getTopLevelKeyPresence(child.dst, ok)
                                if (child.mode === 'fill_missing') {
                                    if (otherP === 'always') {
                                        addedAny.push([ok])
                                        addedUncond?.push([ok])
                                    } else if (otherP === 'conditional' || otherP === 'unknown') {
                                        addedUncond?.push([ok])
                                    }
                                } else if (otherP !== 'never') {
                                    addedUncond?.push([ok])
                                }
                            }
                            if (child.mode === 'fill_missing' && !otherKeys.isComplete) {
                                sawStructTaintInForward = true
                                addedUncond = null
                                addConsumedUnresolved({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.expression,
                                    category: 'reader',
                                    kind: 'fieldnames_introspection',
                                    reason: `Other operand of ${child.expression} has statically unknown top-level keys.`
                                }, st.consumerRelPrefix)
                            }
                            enqueueConsumedState(childId, [], st.consumerRelPrefix, st.canCrossSymbolicOutput, addedAny, addedUncond)
                            return
                        }

                        // Coming from dst at currentPath === []
                        const otherKeys = graph.collectKnownTopLevelKeys(child.src)
                        const addedAny: Array<readonly string[]> = [...st.anyMask]
                        let addedUncond: Array<readonly string[]> | null = st.uncondMask != null ? [...st.uncondMask] : null
                        for (const ok of otherKeys.keys) {
                            const otherP = graph.getTopLevelKeyPresence(child.src, ok)
                            if (child.mode === 'overwrite') {
                                if (otherP === 'always') {
                                    addedAny.push([ok])
                                    addedUncond?.push([ok])
                                } else if (otherP === 'conditional' || otherP === 'unknown') {
                                    addedUncond?.push([ok])
                                }
                            } else {
                                const dstP = graph.getTopLevelKeyPresence(child.dst, ok)
                                if (dstP === 'never' && otherP !== 'never') {
                                    addedAny.push([ok])
                                    addedUncond?.push([ok])
                                } else if (dstP === 'conditional' && otherP === 'always') {
                                    addedUncond?.push([ok])
                                }
                            }
                        }
                        if (child.mode === 'overwrite' && !otherKeys.isComplete) {
                            sawStructTaintInForward = true
                            addedUncond = null
                            addConsumedUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.expression,
                                category: 'reader',
                                kind: 'fieldnames_introspection',
                                reason: `Other operand of ${child.expression} has statically unknown top-level keys.`
                            }, st.consumerRelPrefix)
                        }
                        enqueueConsumedState(childId, [], st.consumerRelPrefix, st.canCrossSymbolicOutput, addedAny, addedUncond)
                    }
                    if (child.dst.has(st.nodeId)) {
                        stepMerge(true)
                    }
                    if (child.src.has(st.nodeId)) {
                        stepMerge(false)
                    }
                    break
                }
                case 'dynamic_write':
                case 'dynamic_kill': {
                    const kindTag = dynamicMutationUnresolvedKind(child)
                    if (child.kind === 'dynamic_write' && child.sourceVersions.has(st.nodeId)) {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                        sawStructTaintInForward = true
                        addConsumedUnresolved({
                            uri: child.uri,
                            range: child.range,
                            expression: child.keyExpr,
                            category: 'reader',
                            kind: kindTag,
                            reason: child.reason
                        }, st.consumerRelPrefix)
                    }
                    if (child.prev.has(st.nodeId)) {
                        const primitiveUpdate = child.kind === 'dynamic_write' && child.kindTag === 'non_scalar_indexing' &&
                            child.sourceVersions.size === 0 && child.pathScope.kind === 'subtree' && st.currentPath.length === 0 &&
                            graph.isPrimitiveField(projBase, [...projPrefix, ...st.consumerRelPrefix, ...child.pathScope.path])
                        if (primitiveUpdate || !pathScopeOverlaps(child.pathScope, st.currentPath)) {
                            enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                        } else if (
                            child.pathScope.kind !== 'all' &&
                            isPathPrefix(st.currentPath, child.pathScope.path) &&
                            child.pathScope.path.length > st.currentPath.length
                        ) {
                            const killedRel = child.pathScope.path.slice(st.currentPath.length)
                            if (maskCoversPath(st.anyMask, killedRel)) {
                                enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                            } else {
                                sawStructTaintInForward = true
                                addConsumedUnresolved({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.keyExpr,
                                    category: 'reader',
                                    kind: kindTag,
                                    reason: child.reason
                                }, [...st.consumerRelPrefix, ...killedRel])
                                enqueueConsumedState(
                                    childId,
                                    st.currentPath,
                                    st.consumerRelPrefix,
                                    st.canCrossSymbolicOutput,
                                    [...st.anyMask, killedRel],
                                    st.uncondMask != null ? [...st.uncondMask, killedRel] : null
                                )
                            }
                        } else {
                            sawStructTaintInForward = true
                            addConsumedUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                category: 'reader',
                                kind: kindTag,
                                reason: child.reason
                            }, st.consumerRelPrefix)
                        }
                    }
                    break
                }
                case 'dynamic_project': {
                    if (pathScopeOverlaps(child.pathScope, st.currentPath)) {
                        sawStructTaintInForward = true
                        const candidate: FieldPathUnresolvedCandidate = {
                            uri: child.uri,
                            range: child.range,
                            expression: child.keyExpr,
                            category: 'reader',
                            kind: 'dynamic_field_access',
                            reason: child.reason
                        }
                        if (!deferVisit(st, candidate)) addConsumedUnresolved(candidate, st.consumerRelPrefix)
                    }
                    break
                }
                case 'unknown': {
                    if (((child.cell != null || child.elementTransfer != null) && st.currentPath.length > 0) ||
                        child.elementTransfer === 'slot') {
                        let path = st.currentPath
                        if (child.elementTransfer === 'read' && path[0] === cellElement) path = path.slice(1)
                        else if ((child.elementTransfer === 'slot' || child.cell != null) && path[0] !== cellElement) path = [cellElement, ...path]
                        enqueueConsumedState(childId, path, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                    } else if (child.cell != null || (child.indexedMember != null && st.currentPath.length === 0 &&
                        graph.isPrimitiveField(projBase, [...projPrefix, ...st.consumerRelPrefix, ...child.indexedMember]))) {
                        enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                    } else if (child.originClass === 'aggregate_element' || child.originClass === 'dependent_external_api') {
                        escapedPaths.add(pathToKey(st.consumerRelPrefix))
                        addConsumedUnresolved({
                            uri: child.uri,
                            range: child.range,
                            expression: child.originClass,
                            category: 'reader',
                            kind: unknownOriginUnresolvedKind(child.originClass),
                            reason: child.reason
                        }, st.consumerRelPrefix)
                    } else if (child.originClass === 'opaque_expr' && unmodeledLoopOpaqueNodes.has(childId)) {
                        enqueueConsumedState(childId, st.currentPath, st.consumerRelPrefix, st.canCrossSymbolicOutput, st.anyMask, st.uncondMask)
                    }
                    break
                }
            }
        }
    }

    // Index converged states by nodeId and run final sweep over recordedAccesses
    const statesByNode = new Map<VersionId, ConsumedReachState[]>()
    for (const st of convergedStates.values()) {
        let arr = statesByNode.get(st.nodeId)
        if (arr == null) {
            arr = []
            statesByNode.set(st.nodeId, arr)
        }
        arr.push(st)
    }

    // A recursive visitor needs the full descendant evidence, even when
    // the caller asks for a shallow view. Use the protocol's depth limit.
    const analysisDepth = pendingVisits.size === 0 ? maxDepth : 8
    let responseTruncated = false
    const ensureConsumedNode = (relPath: readonly string[]): ConsumedFieldAcc => {
        let curMap = consumedTree
        let curNode: ConsumedFieldAcc | undefined
        for (const seg of relPath) {
            curNode = curMap.get(seg)
            if (curNode == null) {
                curNode = {
                    consumed: 'never',
                    hasExistenceCheck: false,
                    truncatedByDepth: false,
                    readers: new FieldOccurrences('shape'),
                    existenceChecks: new FieldOccurrences('shape'),
                    children: new Map(),
                    hasUnresolved: false
                }
                curMap.set(seg, curNode)
            }
            curMap = curNode.children
        }
        return curNode as ConsumedFieldAcc
    }

    const consumedParentPaths = new Set<string>()
    for (const acc of recordedAccesses) {
        if (acc.onlyForFormalQueryScope != null && acc.onlyForFormalQueryScope !== selected.scopeKey) {
            continue
        }
        const perField = new Map<string, {
            readonly rel: readonly string[]
            anyMandatoryVisit: boolean
            anyRequiredHere: boolean
        }>()
        for (const visit of acc.visits) {
            for (const bv of visit.baseVersions) {
                const states = statesByNode.get(bv)
                if (states == null) {
                    continue
                }
                for (const st of states) {
                    if (!isPathPrefix(st.currentPath, acc.path)) {
                        continue
                    }
                    const accSuffix = acc.path.slice(st.currentPath.length)
                    if (maskCoversPath(st.anyMask, accSuffix)) {
                        continue
                    }
                    const rel = [...st.consumerRelPrefix, ...accSuffix]
                    if (rel.length === 0 || !rel.every(isValidMatlabFieldName)) {
                        continue
                    }
                    // An enumeration on a union of returned structures can
                    // visit fields that belong only to another alternative.
                    if (graph.recursiveVisits.has(acc.occurrence.range) &&
                        graph.getPathPresence(enumerationValues, [...selected.prefixPath, ...rel]) === 'never') continue
                    for (let j = 1; j < rel.length; j++) {
                        consumedParentPaths.add(pathToKey(rel.slice(0, j)))
                    }
                    const isRequiredHere =
                        st.uncondMask != null &&
                        !maskCoversPath(st.uncondMask, accSuffix) &&
                        ((!visit.conditional && acc.role === 'reader') || visit.enforcesPresence === true)
                    const relKey = pathToKey(rel)
                    let agg = perField.get(relKey)
                    if (agg == null) {
                        agg = { rel, anyMandatoryVisit: false, anyRequiredHere: false }
                        perField.set(relKey, agg)
                    }
                    if (!visit.conditional) {
                        agg.anyMandatoryVisit = true
                    }
                    if (isRequiredHere) {
                        agg.anyRequiredHere = true
                    }
                }
            }
        }
        for (const { rel, anyMandatoryVisit, anyRequiredHere } of perField.values()) {
            if (rel.length > maxDepth) {
                const capNode = ensureConsumedNode(rel.slice(0, maxDepth))
                responseTruncated = true
                if (anyRequiredHere) {
                    capNode.consumed = 'required'
                } else if (acc.role === 'reader' && capNode.consumed === 'never') {
                    capNode.consumed = 'optional'
                }
                if (acc.role === 'existence_check') {
                    capNode.hasExistenceCheck = true
                }
            }
            if (rel.length > analysisDepth) {
                ensureConsumedNode(rel.slice(0, analysisDepth)).truncatedByDepth = true
                consumedTruncatedByDepth = true
            } else {
                const targetNode = ensureConsumedNode(rel)
                if (anyRequiredHere) {
                    targetNode.consumed = 'required'
                } else if (acc.role === 'reader' && targetNode.consumed === 'never') {
                    targetNode.consumed = 'optional'
                }
                const occ: FieldPathOccurrence = {
                    ...acc.occurrence,
                    conditional: !anyMandatoryVisit
                }
                if (acc.role === 'existence_check') {
                    targetNode.hasExistenceCheck = true
                    targetNode.existenceChecks.add(occ, acc.siteKey)
                } else {
                    targetNode.readers.add(occ, acc.siteKey)
                }
            }
        }
    }

    // Attach subtree-scoped consumed taints to matching nodes
    for (const [pk, findings] of consumedSubtreeTaints) {
        const segs = pk.split('.')
        // Preserve optional reads and existence checks. A default or a
        // different caller supplies the value if this producer lacks the key.
        const target = ensureConsumedNode(segs.slice(0, analysisDepth))
        if (segs.length <= analysisDepth && target.hasExistenceCheck && target.consumed === 'optional' &&
            graph.getPathPresence(projBase, [...projPrefix, ...segs]) === 'never') {
            escapedPaths.delete(pk)
            continue
        }
        candidates.addAll(findings)
        target.hasUnresolved = true
    }
    const consumedHasEscapeTaint = escapedPaths.size > 0

    // ========================================================================
    // Step 2: Non-Struct / Scalar-Leaf Guard (on Projected Version!)
    // ========================================================================
    const hasStructProv = hasTransitiveStructProvenanceAt(graph, projBase, projPrefix)
    const hasProjStructTaint = selected.prefixPath.length === 0 && hasStructSpecificNodeTaint(graph, selected.versions, selected.scopeKey)
    if (!hasStructProv && !hasProjStructTaint && consumedTree.size === 0 && !sawStructTaintInForward) {
        return makeUnsupportedResult(
            'Target expression does not resolve to a struct value (it appears to be a scalar, array, or non-struct leaf).',
            failedFiles,
            skippedFiles
        )
    }

    // ========================================================================
    // Step 3: Memoized, Bounded, Cycle-Safe Backward Produced Tree
    // ========================================================================
    const producedMemo = new Map<string, ProducedTreeAcc>()
    const producedInProgress = new Set<string>()
    const producedActiveNodeCounts = new Map<VersionId, number>()
    const backwardVisitedNodes = new Set<VersionId>()
    const materializationBudget: MaterializationBudget = {
        remaining: MAX_MATERIALIZED_FIELD_NODES,
        exhausted: false
    }
    let producedVisitCount = 0
    let backwardHasEscapeTaint = false

    const shouldTreatValueAsStruct = (valVs: VersionSet, relPath: readonly string[]): boolean => {
        if (valVs.size === 0) {
            return false
        }
        if (hasTransitiveStructProvenanceAt(graph, valVs, [])) {
            return true
        }
        if (hasStructSpecificNodeTaint(graph, valVs, selected.scopeKey)) {
            return true
        }
        return consumedParentPaths.has(pathToKey(relPath))
    }

    const getConsumedContextSig = (relPrefix: readonly string[]): string => {
        if (consumedParentPaths.size === 0) {
            return ''
        }
        const relKey = pathToKey(relPrefix)
        const prefixDot = relKey.length === 0 ? '' : `${relKey}.`
        const matched: string[] = []
        for (const cp of consumedParentPaths) {
            if (relKey.length === 0) {
                matched.push(cp)
            } else if (cp === relKey) {
                matched.push('.')
            } else if (cp.startsWith(prefixDot)) {
                matched.push(cp.slice(prefixDot.length))
            }
        }
        if (matched.length === 0) {
            return ''
        }
        matched.sort()
        return matched.join(',')
    }

    function * overlayWriteOnProducedTree (
        base: ProducedTreeAcc,
        rel: readonly string[],
        occurrence: FieldPathOccurrence,
        siteId: string | undefined,
        rhsVs: VersionSet,
        baseDepth: number,
        parentRelPrefix: readonly string[]
    ): Traversal<ProducedTreeResult> {
        const out = base
        if (rel.length === 0) {
            return { tree: out, hitCycle: false }
        }
        const remainingBudget = analysisDepth - baseDepth
        if (remainingBudget <= 0) {
            out.truncatedByDepth = true
            return { tree: out, hitCycle: false }
        }
        const effectiveLen = Math.min(rel.length, remainingBudget)
        let curMap = out.fields
        let curField: ProducedFieldAcc | undefined
        for (let i = 0; i < effectiveLen; i++) {
            const seg = rel[i]
            if (!isValidMatlabFieldName(seg)) {
                return { tree: out, hitCycle: false }
            }
            const existing = curMap.get(seg)
            let f: ProducedFieldAcc
            if (existing == null) {
                if (!chargeMaterialization(materializationBudget, 1)) {
                    out.analysisLimited = true
                    return { tree: out, hitCycle: true }
                }
                f = {
                    presence: 'always',
                    sites: [],
                    children: new Map(),
                    truncatedByDepth: false,
                    analysisLimited: false,
                    unresolved: new FieldCandidates()
                }
                curMap.set(seg, f)
            } else {
                f = shallowCopyProducedFieldAcc(existing, materializationBudget)
                f.presence = 'always'
                curMap.set(seg, f)
                if (materializationBudget.exhausted) {
                    out.analysisLimited = true
                    return { tree: out, hitCycle: true }
                }
            }
            curField = f
            curMap = f.children
        }
        if (curField == null) {
            return { tree: out, hitCycle: false }
        }
        if (rel.length > remainingBudget) {
            curField.truncatedByDepth = true
            out.truncatedByDepth = true
            return { tree: out, hitCycle: false }
        }
        // Exact write at rel: replace prior value, children, and subtree diagnostics at this node
        curField.sites.length = 0
        curField.sites.push({ occurrence, siteId })
        curField.children.clear()
        curField.truncatedByDepth = false
        curField.analysisLimited = false
        curField.unresolved.clear()
        let hitCycle = false
        const fullRel = [...parentRelPrefix, ...rel]
        if (shouldTreatValueAsStruct(rhsVs, fullRel)) {
            const rhsRes = yield computeProducedSet(rhsVs, [], baseDepth + rel.length, fullRel)
            hitCycle = rhsRes.hitCycle
            for (const [ck, cf] of rhsRes.tree.fields.entries()) {
                curField.children.set(ck, cf)
            }
            if (rhsRes.tree.truncatedByDepth) {
                curField.truncatedByDepth = true
            }
            curField.analysisLimited = rhsRes.tree.analysisLimited
            curField.unresolved.addAll(rhsRes.tree.unresolved)
            for (const o of rhsRes.tree.origins) {
                out.origins.add(o)
            }
        }
        out.truncatedByDepth = anyFieldTruncatedByDepth(out.fields)
        return { tree: out, hitCycle }
    }

    const deletePathFromProducedTree = (base: ProducedTreeAcc, rel: readonly string[]): ProducedTreeAcc => {
        const out = base
        if (rel.length === 0) {
            out.fields.clear()
            out.truncatedByDepth = false
            return out
        }
        let curMap = out.fields
        for (let i = 0; i < rel.length - 1; i++) {
            const existing = curMap.get(rel[i])
            if (existing == null) {
                return out
            }
            const copy = shallowCopyProducedFieldAcc(existing, materializationBudget)
            curMap.set(rel[i], copy)
            curMap = copy.children
        }
        curMap.delete(rel[rel.length - 1])
        out.truncatedByDepth = anyFieldTruncatedByDepth(out.fields)
        return out
    }

    function * computeProducedNode (
        nodeId: VersionId,
        prefixPath: readonly string[],
        depth: number,
        relPrefix: readonly string[]
    ): Traversal<ProducedTreeResult> {
        if (materializationBudget.exhausted) {
            const cap = makeEmptyProducedTree()
            cap.analysisLimited = true
            return { tree: cap, hitCycle: true }
        }
        const curStackCount = producedActiveNodeCounts.get(nodeId) ?? 0
        if (prefixPath.length > MAX_TRAVERSAL_PREFIX_DEPTH || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
            const cyc = makeEmptyProducedTree()
            const reason = 'Recursive or growing-prefix struct value cycle encountered while reconstructing produced shape.'
            cyc.unresolved.add({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason
            })
            return { tree: cyc, hitCycle: true }
        }
        const memoKey = `${nodeId}|${pathToKey(prefixPath)}|${depth}|${getConsumedContextSig(relPrefix)}`

        const cached = producedMemo.get(memoKey)
        if (cached != null) {
            return { tree: shallowCloneProducedTreeAcc(cached), hitCycle: false }
        }
        if (producedInProgress.has(memoKey)) {
            const cyc = makeEmptyProducedTree()
            const reason = 'Recursive struct value cycle encountered while reconstructing produced shape.'
            cyc.unresolved.add({
                uri: targetIR.uri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason
            })
            return { tree: cyc, hitCycle: true }
        }
        producedVisitCount += 1
        if (producedVisitCount > MAX_PRODUCED_SHAPE_VISITS) {
            const cap = makeEmptyProducedTree()
            cap.analysisLimited = true
            return { tree: cap, hitCycle: true }
        }

        const node = graph.nodes.get(nodeId)
        if (node == null) {
            return { tree: makeEmptyProducedTree(), hitCycle: false }
        }

        backwardVisitedNodes.add(nodeId)
        producedInProgress.add(memoKey)
        producedActiveNodeCounts.set(nodeId, curStackCount + 1)

        let resTree = makeEmptyProducedTree()
        let hitCycle = false

        try {
            // If at depth cap, detect whether any child fields exist under prefixPath without expanding them
            if (depth >= analysisDepth) {
                const keyInfo = graph.collectKnownTopLevelKeys(new Set([nodeId]), prefixPath)
                if (keyInfo.keys.size > 0) {
                    resTree.truncatedByDepth = true
                }
            } else {
                switch (node.kind) {
                    case 'struct_literal': {
                        resTree.origins.add(node.label)
                        if (prefixPath.length > 0) {
                            const head = prefixPath[0]
                            const childVs = node.fields.get(head)
                            if (childVs != null && childVs.size > 0) {
                                const sub = yield computeProducedSet(childVs, prefixPath.slice(1), depth, relPrefix)
                                resTree = sub.tree
                                resTree.origins.add(node.label)
                                hitCycle = sub.hitCycle
                            }
                        } else {
                            for (const [k, valVs] of node.fields.entries()) {
                                if (!isValidMatlabFieldName(k)) {
                                    continue
                                }
                                if (!chargeMaterialization(materializationBudget, 1)) {
                                    resTree.analysisLimited = true
                                    hitCycle = true
                                    break
                                }
                                const fw = node.fieldWrites.get(k)
                                const fieldAcc: ProducedFieldAcc = {
                                    presence: 'always',
                                    sites: fw != null ? [{ occurrence: fw }] : [],
                                    children: new Map(),
                                    truncatedByDepth: false,
                                    analysisLimited: false,
                                    unresolved: new FieldCandidates()
                                }
                                const childRel = [...relPrefix, k]
                                if (shouldTreatValueAsStruct(valVs, childRel)) {
                                    const sub = yield computeProducedSet(valVs, [], depth + 1, childRel)
                                    if (sub.hitCycle) {
                                        hitCycle = true
                                    }
                                    for (const [ck, cf] of sub.tree.fields.entries()) {
                                        fieldAcc.children.set(ck, cf)
                                    }
                                    if (sub.tree.truncatedByDepth) {
                                        fieldAcc.truncatedByDepth = true
                                        resTree.truncatedByDepth = true
                                    }
                                    fieldAcc.analysisLimited = sub.tree.analysisLimited
                                    fieldAcc.unresolved.addAll(sub.tree.unresolved)
                                    for (const o of sub.tree.origins) {
                                        resTree.origins.add(o)
                                    }
                                }
                                resTree.fields.set(k, fieldAcc)
                            }
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, prefixPath)) {
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            const sub = yield computeProducedSet(node.rhs, [], depth, relPrefix)
                            resTree = sub.tree
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            hitCycle = sub.hitCycle
                        } else if (isPathPrefix(node.path, prefixPath)) {
                            const sub = yield computeProducedSet(node.rhs, prefixPath.slice(node.path.length), depth, relPrefix)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        } else if (isPathPrefix(prefixPath, node.path)) {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            const rel = node.path.slice(prefixPath.length)
                            const overlaid = yield overlayWriteOnProducedTree(
                                prevSub.tree,
                                rel,
                                node.occurrence,
                                node.siteId,
                                node.rhs,
                                depth,
                                relPrefix
                            )
                            resTree = overlaid.tree
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            hitCycle = prevSub.hitCycle || overlaid.hitCycle
                        } else {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            resTree = prevSub.tree
                            hitCycle = prevSub.hitCycle
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, prefixPath)) {
                            resTree = makeEmptyProducedTree()
                        } else if (isPathPrefix(prefixPath, node.path)) {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            resTree = deletePathFromProducedTree(prevSub.tree, node.path.slice(prefixPath.length))
                            hitCycle = prevSub.hitCycle
                        } else {
                            const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            resTree = prevSub.tree
                            hitCycle = prevSub.hitCycle
                        }
                        break
                    }
                    case 'dynamic_write': {
                        const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                        resTree = prevSub.tree
                        hitCycle = prevSub.hitCycle
                        // Replacing elements of an existing primitive array preserves
                        // its leaf type. Keep the indexed write visible for a query on the container.
                        const primitiveLeaf = node.kindTag === 'non_scalar_indexing' && node.pathScope.kind === 'subtree' &&
                            isPathPrefix(node.pathScope.path, prefixPath) && graph.isPrimitiveField(node.prev, node.pathScope.path)
                        if (!primitiveLeaf && pathScopeOverlaps(node.pathScope, prefixPath)) {
                            resTree.unresolved.add({
                                uri: node.uri,
                                range: node.range,
                                expression: node.keyExpr,
                                category: 'producer',
                                kind: node.kindTag,
                                reason: node.reason
                            })
                        }
                        break
                    }
                    case 'dynamic_kill': {
                        const prevSub = yield computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                        resTree = prevSub.tree
                        hitCycle = prevSub.hitCycle
                        if (pathScopeOverlaps(node.pathScope, prefixPath)) {
                            const killCand: FieldPathUnresolvedCandidate = {
                                uri: node.uri,
                                range: node.range,
                                expression: node.keyExpr,
                                category: 'producer',
                                kind: 'dynamic_rmfield',
                                reason: node.reason
                            }
                            resTree.unresolved.add(killCand)
                            if (node.pathScope.kind === 'all' || isPathPrefix(node.pathScope.path, prefixPath)) {
                                const downgraded = downgradeProducedFieldMap(resTree.fields, false, [killCand], materializationBudget)
                                resTree.fields.clear()
                                for (const [dk, df] of downgraded.entries()) {
                                    resTree.fields.set(dk, df)
                                }
                            } else if (isPathPrefix(prefixPath, node.pathScope.path)) {
                                const relKill = node.pathScope.path.slice(prefixPath.length)
                                let curMap = resTree.fields
                                for (let i = 0; i < relKill.length - 1; i++) {
                                    const existing = curMap.get(relKill[i])
                                    if (existing == null) {
                                        curMap = new Map()
                                        break
                                    }
                                    const copy = shallowCopyProducedFieldAcc(existing, materializationBudget)
                                    curMap.set(relKill[i], copy)
                                    curMap = copy.children
                                }
                                const leafKey = relKill[relKill.length - 1]
                                const leafField = curMap.get(leafKey)
                                if (leafField != null) {
                                    const copy = shallowCopyProducedFieldAcc(leafField, materializationBudget)
                                    copy.presence = 'conditional'
                                    copy.unresolved.add(killCand)
                                    const downgradedChildren = downgradeProducedFieldMap(copy.children, false, [killCand], materializationBudget)
                                    copy.children.clear()
                                    for (const [ck, cf] of downgradedChildren.entries()) {
                                        copy.children.set(ck, cf)
                                    }
                                    curMap.set(leafKey, copy)
                                }
                            }
                        }
                        break
                    }
                    case 'dynamic_project': {
                        resTree.unresolved.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'producer',
                            kind: 'dynamic_field_access',
                            reason: node.reason
                        })
                        break
                    }
                    case 'copy': {
                        const sub = yield computeProducedSet(node.from, prefixPath, depth, relPrefix)
                        resTree = sub.tree
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'project': {
                        const sub = yield computeProducedSet(node.base, [...node.prefix, ...prefixPath], depth, relPrefix)
                        resTree = sub.tree
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'call_return': {
                        const sub = yield computeProducedSet(node.body, prefixPath, depth, relPrefix)
                        resTree = sub.tree
                        resTree.origins.add(node.label)
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'branch_join': {
                        const brTrees: ProducedTreeAcc[] = []
                        for (const br of node.branches) {
                            const sub = yield computeProducedSet(br, prefixPath, depth, relPrefix)
                            if (sub.hitCycle) {
                                hitCycle = true
                            }
                            brTrees.push(sub.tree)
                        }
                        resTree = joinProducedTrees(brTrees, node.hasAbsentBranch === true, materializationBudget)
                        break
                    }
                    case 'merge': {
                        if (prefixPath.length > 0) {
                            const topKey = prefixPath[0]
                            const { primary, secondary, primaryLabel } = getMergePrecedence(node)
                            const pP = graph.getTopLevelKeyPresence(primary, topKey)
                            if (pP === 'always') {
                                const sub = yield computeProducedSet(primary, prefixPath, depth, relPrefix)
                                resTree = sub.tree
                                hitCycle = sub.hitCycle
                            } else if (pP === 'never') {
                                const sub = yield computeProducedSet(secondary, prefixPath, depth, relPrefix)
                                resTree = sub.tree
                                hitCycle = sub.hitCycle
                            } else {
                                const pSub = yield computeProducedSet(primary, prefixPath, depth, relPrefix)
                                const sSub = yield computeProducedSet(secondary, prefixPath, depth, relPrefix)
                                resTree = joinProducedTrees([pSub.tree, sSub.tree], false, materializationBudget)
                                hitCycle = pSub.hitCycle || sSub.hitCycle
                                if (pP === 'unknown') {
                                    resTree.unresolved.add({
                                        uri: node.uri,
                                        range: node.range,
                                        expression: node.expression,
                                        category: 'producer',
                                        kind: 'fieldnames_introspection',
                                        reason: unknownMergePresenceReason(primaryLabel, topKey, node.expression)
                                    })
                                }
                            }
                            break
                        }

                        // Shallow 1-level merge at prefixPath === []
                        const dSub = yield computeProducedSet(node.dst, [], depth, relPrefix)
                        const sSub = yield computeProducedSet(node.src, [], depth, relPrefix)
                        hitCycle = dSub.hitCycle || sSub.hitCycle
                        const merged = makeEmptyProducedTree()
                        merged.truncatedByDepth = dSub.tree.truncatedByDepth || sSub.tree.truncatedByDepth
                        merged.analysisLimited = dSub.tree.analysisLimited || sSub.tree.analysisLimited
                        merged.unresolved.addAll(dSub.tree.unresolved)
                        merged.unresolved.addAll(sSub.tree.unresolved)
                        for (const o of [...dSub.tree.origins, ...sSub.tree.origins]) {
                            merged.origins.add(o)
                        }
                        const primaryTree = node.mode === 'fill_missing' ? dSub.tree : sSub.tree
                        const primaryTainted = primaryTree.analysisLimited || primaryTree.unresolved.size > 0
                        const allTopKeys = new Set<string>([...dSub.tree.fields.keys(), ...sSub.tree.fields.keys()])
                        for (const k of allTopKeys) {
                            if (!isValidMatlabFieldName(k)) {
                                continue
                            }
                            const df = dSub.tree.fields.get(k)
                            const sf = sSub.tree.fields.get(k)
                            const primary = node.mode === 'fill_missing' ? df : sf
                            const fallback = node.mode === 'fill_missing' ? sf : df

                            if (primary != null && primary.presence === 'always' && !primaryTainted) {
                                // Strictly shallow: primary wins whole-value without recursive child merge!
                                merged.fields.set(k, shallowCopyProducedFieldAcc(primary, materializationBudget))
                            } else if (primary == null && fallback != null) {
                                if (!primaryTainted) {
                                    merged.fields.set(k, shallowCopyProducedFieldAcc(fallback, materializationBudget))
                                } else {
                                    // Copying keys from an unknown primary cannot delete an existing fallback key:
                                    // preserve fallback's top-level presence while marking value/children partial!
                                    const preserved = shallowCopyProducedFieldAcc(fallback, materializationBudget)
                                    preserved.analysisLimited = preserved.analysisLimited || primaryTree.analysisLimited
                                    preserved.unresolved.addAll(primaryTree.unresolved)
                                    if (preserved.children.size > 0) {
                                        const downgradedChildren = downgradeProducedFieldMap(
                                            preserved.children,
                                            primaryTree.analysisLimited,
                                            primaryTree.unresolved,
                                            materializationBudget
                                        )
                                        preserved.children.clear()
                                        for (const [ck, cf] of downgradedChildren.entries()) {
                                            preserved.children.set(ck, cf)
                                        }
                                    }
                                    merged.fields.set(k, preserved)
                                }
                            } else if (primary != null && fallback == null) {
                                merged.fields.set(k, shallowCopyProducedFieldAcc(primary, materializationBudget))
                            } else if (primary != null && fallback != null) {
                                // Primary may or may not exist: top-level key is always present if either is always,
                                // while child subtrees come exclusively from whichever operand wins at runtime!
                                if (!chargeMaterialization(materializationBudget, 1)) {
                                    break
                                }
                                const sites = new FieldOccurrences('shape')
                                sites.addKeyed(primary.sites)
                                sites.addKeyed(fallback.sites)
                                const unresolved = primary.unresolved.clone()
                                unresolved.addAll(fallback.unresolved)
                                if (primaryTainted) {
                                    unresolved.addAll(primaryTree.unresolved)
                                }
                                const children = joinProducedFieldMaps([primary.children, fallback.children], primaryTainted, materializationBudget)
                                merged.fields.set(k, {
                                    presence: (primary.presence === 'always' || fallback.presence === 'always') ? 'always' : 'conditional',
                                    sites: [...sites.keyed()],
                                    children,
                                    truncatedByDepth: primary.truncatedByDepth || fallback.truncatedByDepth,
                                    analysisLimited: primary.analysisLimited || fallback.analysisLimited || primaryTree.analysisLimited,
                                    unresolved
                                })
                            }
                        }
                        if (materializationBudget.exhausted) {
                            merged.analysisLimited = true
                        }
                        resTree = merged
                        break
                    }
                    case 'param': {
                        const incoming = graph.paramIncomingArgs.get(node.id)
                        if (incoming != null && incoming.size > 0) {
                            const argTrees: ProducedTreeAcc[] = []
                            for (const argId of incoming) {
                                const sub = yield computeProducedNode(argId, prefixPath, depth, relPrefix)
                                if (sub.hitCycle) {
                                    hitCycle = true
                                }
                                argTrees.push(sub.tree)
                            }
                            resTree = joinProducedTrees(argTrees, false, materializationBudget)
                        } else {
                            resTree.origins.add(node.label)
                            const reason = `Input parameter "${node.label}" has no statically linked callers in the indexed workspace.`
                            resTree.unresolved.add({
                                uri: targetIR.uri,
                                range: selected.range,
                                expression: node.label,
                                category: 'producer',
                                kind: 'unbound_param',
                                reason
                            })
                        }
                        break
                    }
                    case 'persistent': {
                        resTree.origins.add(node.label)
                        if (node.mode === 'mutated') {
                            backwardHasEscapeTaint = true
                            const reason = `Persistent variable "${node.varName}" is mutated across invocations.`
                            resTree.unresolved.add({
                                uri: targetIR.uri,
                                range: selected.range,
                                expression: node.label,
                                category: 'producer',
                                kind: 'mutated_persistent_storage',
                                reason
                            })
                            break
                        }
                        const sub = yield computeProducedSet(node.init, prefixPath, depth, relPrefix)
                        resTree = sub.tree
                        resTree.origins.add(node.label)
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'unknown': {
                        if ((node.cell != null && relPrefix.length > 0) || node.payload != null) {
                            const sub = yield computeProducedSet(node.payload ?? node.inputVersions, prefixPath, depth, relPrefix)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                            break
                        }
                        if (node.originClass !== 'independent_external_api') {
                            backwardHasEscapeTaint = true
                        }
                        if (node.inputVersions.size > 0) {
                            const sub = yield computeProducedSet(node.inputVersions, prefixPath, depth, relPrefix)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        }
                        resTree.unresolved.add({
                            uri: node.uri,
                            range: node.range,
                            expression: node.originClass,
                            category: 'producer',
                            kind: unknownOriginUnresolvedKind(node.originClass),
                            reason: node.reason
                        })
                        break
                    }
                }
            }

            // Apply node-level producer taints overlapping prefixPath
            for (const t of graph.nodeTaints.get(nodeId) ?? []) {
                if (!taintAppliesToPath(t, selected.scopeKey, prefixPath)) {
                    continue
                }
                if (t.role !== 'producer' && t.role !== 'all') {
                    continue
                }
                if (ESCAPE_TAINT_KINDS.has(t.kind)) {
                    backwardHasEscapeTaint = true
                }
                resTree.unresolved.add({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: 'producer',
                    kind: t.kind,
                    reason: t.reason
                })
            }
        } finally {
            producedInProgress.delete(memoKey)
            popActiveNode(producedActiveNodeCounts, nodeId, curStackCount)
        }

        // Memoization costs a root clone and only pays off when another consumer can reuse it.
        if (!hitCycle && !materializationBudget.exhausted && graph.hasMultipleConsumers(nodeId)) {
            producedMemo.set(memoKey, shallowCloneProducedTreeAcc(resTree))
        }
        return { tree: resTree, hitCycle }
    }

    function * computeProducedSet (
        vs: VersionSet,
        prefixPath: readonly string[],
        depth: number,
        relPrefix: readonly string[]
    ): Traversal<ProducedTreeResult> {
        if (vs.size === 0) {
            return { tree: makeEmptyProducedTree(), hitCycle: false }
        }
        const trees: ProducedTreeAcc[] = []
        let anyCycle = false
        for (const id of vs) {
            const sub = yield computeProducedNode(id, prefixPath, depth, relPrefix)
            if (sub.hitCycle) {
                anyCycle = true
            }
            trees.push(sub.tree)
        }
        return { tree: joinProducedTrees(trees, false, materializationBudget), hitCycle: anyCycle }
    }

    const producedRootRes = runTraversal(computeProducedSet(selected.versions, selected.prefixPath, 0, []))
    const producedTree = producedRootRes.tree

    // ========================================================================
    // Step 4: Scoped Anti-Silent-Exclusion + Workspace Completeness Downgrades
    // ========================================================================
    candidates.addAll(producedTree.unresolved)
    const subtreeLimit = collectSurvivingProducedDiagnostics(producedTree.fields, candidates)
    candidates.addAll(workspaceCandidates)
    const closedTree = producedTree.fields.size > 0 && !producedRootRes.hitCycle && !producedTree.analysisLimited &&
        !producedTree.truncatedByDepth && !consumedTruncatedByDepth && !materializationBudget.exhausted && !subtreeLimit &&
        producedTree.unresolved.size === 0 && workspaceCandidates.size === 0 && consumedVisitCount <= MAX_SHAPE_VISITS
    for (const [visit, branches] of pendingVisits) {
        for (const { findings, nodes, prefix } of branches.values()) {
            let produced: ReadonlyMap<string, ProducedFieldAcc> | undefined = producedTree.fields
            let consumed: ReadonlyMap<string, ConsumedFieldAcc> | undefined = consumedTree
            for (const key of prefix) {
                produced = produced?.get(key)?.children
                consumed = consumed?.get(key)?.children
            }
            const receivers = prefix.length === 0 ? visitorInputs(graph, nodes, consumedVisitedNodes) : new Set<VersionId>()
            if (!closedTree || produced == null || produced.size === 0 || consumed == null ||
                !coversRecursiveVisit(visit, produced, consumed, graph, receivers)) {
                if (prefix.length === 0) candidates.addAll(findings)
                else {
                    const key = pathToKey(prefix)
                    const output = consumedSubtreeTaints.get(key) ?? new FieldCandidates()
                    output.addAll(findings)
                    consumedSubtreeTaints.set(key, output)
                }
            }
        }
    }

    const isCovered = (id: VersionId): boolean => consumedVisitedNodes.has(id) || backwardVisitedNodes.has(id)
    for (const ul of unlinkedAccesses) {
        if (ul.unmodeledLoopHeaders != null && ul.unmodeledLoopHeaders.size > 0) {
            continue
        }
        let directlyReachable = false
        for (const bv of ul.baseVersions) {
            if (isCovered(bv)) {
                directlyReachable = true
                break
            }
        }
        if (directlyReachable) {
            // Directly reachable dynamic nodes & taints are already evaluated with exact
            // direction, path-scope, and kill-mask precision in Steps 1 and 3.
            continue
        }
        const escapeRelevant =
            (ul.role === 'producer' && backwardHasEscapeTaint) ||
            ((ul.role === 'reader' || ul.role === 'existence_check') && consumedHasEscapeTaint) ||
            (ul.role === 'all' && (backwardHasEscapeTaint || consumedHasEscapeTaint))
        if (!escapeRelevant || canExcludeUnlinkedAccess(graph, ul, isCovered)) {
            continue
        }
        candidates.add({
            uri: ul.uri,
            range: ul.range,
            expression: ul.expression,
            category: ul.role,
            kind: ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'unknown_origin_access'),
            reason: ul.reason
        }, 'unlinked')
    }

    // ========================================================================
    // Step 5: Assemble Unified Nested StructShapeFieldNode Tree (Capped)
    // ========================================================================
    let totalFieldCount = 0
    let hitFieldCap = false

    const mergeShapeNodes = (
        pMap: ReadonlyMap<string, ProducedFieldAcc> | undefined,
        cMap: ReadonlyMap<string, ConsumedFieldAcc> | undefined,
        depth = 1
    ): { readonly record: Record<string, AnalyzedShapeNode>, readonly anyPartial: boolean } => {
        const keySet = new Set<string>()
        if (pMap != null) {
            for (const k of pMap.keys()) {
                keySet.add(k)
            }
        }
        if (cMap != null) {
            for (const k of cMap.keys()) {
                keySet.add(k)
            }
        }
        const sortedKeys = Array.from(keySet).filter(isValidMatlabFieldName).sort()
        const record: Record<string, AnalyzedShapeNode> = {}
        let anyPartial = false

        for (const k of sortedKeys) {
            if (totalFieldCount >= MAX_SHAPE_FIELDS) {
                hitFieldCap = true
                anyPartial = true
                break
            }
            totalFieldCount += 1

            const pf = pMap?.get(k)
            const cf = cMap?.get(k)
            const childRes = mergeShapeNodes(pf?.children, cf?.children, depth + 1)
            const hidden = depth === maxDepth && ((pf?.children.size ?? 0) > 0 || (cf?.children.size ?? 0) > 0)
            if (hidden) responseTruncated = true

            const produced: StructFieldPresence = pf?.presence ?? 'never'
            const consumed: StructFieldConsumption = cf?.consumed ?? 'never'
            const hasExistenceCheck = cf?.hasExistenceCheck === true
            const nodeTruncated = hidden || pf?.truncatedByDepth === true || cf?.truncatedByDepth === true

            const rawProducers = produced === 'never' ? [] : (pf?.sites.map(entry => entry.occurrence) ?? [])
            const rawReaders = consumed === 'never' ? [] : (cf?.readers.values() ?? [])
            const rawChecks = !hasExistenceCheck ? [] : (cf?.existenceChecks.values() ?? [])

            const nodeHasProducedPartial = pf != null && (pf.analysisLimited || pf.unresolved.size > 0)
            const nodeHasConsumedPartial = cf?.hasUnresolved === true

            const nodeStatus =
                nodeHasProducedPartial || nodeHasConsumedPartial || childRes.anyPartial
                    ? 'partial'
                    : 'complete'
            if (nodeStatus === 'partial') {
                anyPartial = true
            }

            Object.defineProperty(record, k, {
                value: {
                    produced,
                    consumed,
                    hasExistenceCheck,
                    status: nodeStatus,
                    ...(nodeTruncated ? { truncatedByDepth: true } : {}),
                    ...partitionShapeSites(siteMode, rawProducers, rawReaders, rawChecks),
                    children: hidden ? {} : childRes.record
                },
                enumerable: true,
                writable: true,
                configurable: true
            })
        }
        return { record, anyPartial }
    }

    const assembled = mergeShapeNodes(producedTree.fields, consumedTree)

    const coverage = FieldCoverage.shape(
        { failedFiles, skippedFiles, workspaceDiscoveryIncomplete, missingReleaseEnv },
        candidates,
        {
            producedLimit: materializationBudget.exhausted || producedTree.analysisLimited || subtreeLimit,
            consumedLimit: consumedVisitCount > MAX_SHAPE_VISITS,
            fieldLimit: hitFieldCap,
            unspecializedHelper: unspecializedLocalHelperScopes.has(selected.scopeKey)
        }
    )
    return {
        ...fieldAnalysis(built, selected, producedTree.origins, candidates, coverage),
        maxDepth,
        siteMode,
        truncatedByDepth: responseTruncated || producedTree.truncatedByDepth || consumedTruncatedByDepth,
        fields: assembled.record
    }
}
